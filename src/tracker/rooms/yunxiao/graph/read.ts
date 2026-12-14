/**
 * src/tracker/rooms/yunxiao/graph/read.ts —— Yunxiao Projex 阻塞依赖关系读取、列表图谱富化与工作项存在性核验路由（规格 #04）。
 *
 * 为什么采用「原生 DEPEND_ON 关系记录 + 正文文件头 DSH-BLOCKED-BY（及可见 Blocked by: 行）」双源合并：
 *   1. 真机实测（Wayfinder #11）证实云效企业默认关系矩阵仅在 Topic -> Req 间开启 DEPEND_ON，
 *      而 Req / Task / Bug 之间的 DEPEND_ON 默认未启用；当企业开启了 DEPEND_ON 时，阻塞关系保存在
 *      ListWorkitemRelationRecords(relationType="DEPEND_ON") 中；当采用默认配置时，阻塞关系由
 *      setBlockedBy 自动回退写入成对正文标记（Blocked by: #n + <!-- DSH-BLOCKED-BY: n -->）并挂 ASSOCIATED 关联；
 *   2. ListWorkitemRelationRecords 仅返回目标工作项的 26 位 resourceId，不含目标标题与开闭状态；
 *   3. 因此读侧（getDependencies 及列表/单票图谱富化 enrichYunxiaoIssuesGraph）合并原生 DEPEND_ON 记录与
 *      正文隐藏/可见阻塞标记，逐张补齐阻塞方标题与 open/closed 状态（未知时按保守方向记为 open 以防 frontier 误放行），
 *      并通过原生 DEPENDED_BY 记录与跨页项目工作项扫描推导反向 blocking 边。
 */

import { ERROR_KIND, ISSUE_TYPE, STATE } from '../../../contract/vocabulary.js'
import type { ErrorKind, IssueType, State } from '../../../contract/identity.js'
import type { BackendContext, OpContext } from '../../../contract/contexts.js'
import type { Issue, IssueRef, RepositoryRef } from '../../../contract/entities.js'
import type { DepsOpts } from '../../../contract/inputs.js'
import { TRACKER_ERROR_STAGE, type DependenciesResult, type TrackerError } from '../../../contract/results.js'
import { PAGINATION } from '../../../contract/pagination.js'
import { fail } from '../../../kernel/preflight.js'
import { GITLAB_READ_TIMEOUT_MS, GITLAB_SLOW_READ_TIMEOUT_MS } from '../../../../shared/time-config/src/values.js'
import { classifyYunxiaoError, errMsg, failYunxiao } from '../errors.js'
import {
  classifyYunxiaoIssueInput,
  normalizeYunxiaoParentId,
  parseBlockedByFallback,
  rememberYunxiaoIssueIdentity,
  resolveYunxiaoIssueKey,
  resolveYunxiaoWorkitemId,
} from '../model/description-markers.js'
import {
  bodyOfWorkitem,
  normalizeYunxiaoIssue,
  toYunxiaoIssueRef,
} from '../model/normalize.js'
import { requestWorkitemRelationRecordsList, requestWorkitemsSearch } from '../requests.js'
import { rememberYunxiaoWorkitemDetail } from '../issues/detail-cache.js'
import {
  isYunxiaoDependOnSupported,
  probeYunxiaoDependOnCapability,
  type YunxiaoGraphReadOp,
} from './relation-capability.js'
import { emitReadDegraded } from '../support/read-log.js'
import {
  DEFAULT_WORKITEM_CATEGORIES,
  enrichWorkitemListDetails,
  extractRelationWorkitemId,
  fetchRawWorkitem,
  hasMoreYunxiaoPage,
  hydrateWorkitemDetail,
  resolveProjectRef,
  runWithLimit,
  type CtxLike,
  type RawBag,
  type RepoLike,
  type ResolvedProjectRef,
} from '../issues/shared.js'

const SCAN_PAGE_SIZE = PAGINATION.gitlab.maxPerPage
const SCAN_MAX_PAGES = PAGINATION.gitlab.mapListMaxPages
const GRAPH_CONCURRENCY = PAGINATION.gitlab.labelWriteConcurrencyMax

export { extractRelationWorkitemId }
export type { CtxLike, RawBag, RepoLike, ResolvedProjectRef }

/** 原生阻塞关系记录探测结果。 */
export interface YunxiaoNativeDependProbe {
  /** 原生关系记录中的目标工作项 26 位 ID 列表。 */
  targetIds: string[]
  /** 探测请求是否失败。 */
  probeFailed: boolean
  /** 失败原因；公共读路径用它明确失败，扫描路径用它把完整度降为 false。 */
  error?: TrackerError
}

/**
 * 核验指定工作项是否存在（供阻塞边写入与图谱校验复用）：
 *   - 存在时返回 `{ ok: true, exists: true, key, workitemId, raw }`；
 *   - 远端明确返回 not-found 时返回 `{ ok: true, exists: false }`；
 *   - 其它传输或鉴权错误如实返回 `{ ok: false, error }`。
 */
export async function checkIssueExists(
  opCtx: CtxLike | null | undefined,
  repo: RepoLike,
  rawKey: unknown,
): Promise<
  | { ok: true; exists: true; key: string; workitemId: string; raw: RawBag }
  | { ok: true; exists: false }
  | { ok: false; error: TrackerError }
> {
  const proj = resolveProjectRef(repo)
  if (!proj) {
    return fail(ERROR_KIND.NOTFOUND as ErrorKind, 'checkIssueExists: repo.refId 缺失或格式不是 organizationId/projectId', '')
  }
  const k = String(rawKey == null ? '' : rawKey).trim()
  if (!k || !classifyYunxiaoIssueInput(k)) {
    return { ok: true, exists: false }
  }
  const fetched = await fetchRawWorkitem(opCtx, proj, k)
  if (fetched.ok) {
    return { ok: true, exists: true, key: fetched.key, workitemId: fetched.workitemId, raw: fetched.raw }
  }
  if (fetched.error.kind === ERROR_KIND.NOTFOUND) {
    return { ok: true, exists: false }
  }
  return { ok: false, error: fetched.error }
}

/** 查询工作项上的原生 DEPEND_ON（或 DEPENDED_BY）关联关系记录。 */
export async function probeNativeRelationTargets(
  opCtx: CtxLike | null | undefined,
  proj: ResolvedProjectRef,
  workitemId: string,
  relationType: 'DEPEND_ON' | 'DEPENDED_BY' | 'ASSOCIATED',
): Promise<YunxiaoNativeDependProbe> {
  try {
    const res = await requestWorkitemRelationRecordsList(
      opCtx,
      proj.organizationId,
      workitemId,
      relationType,
      GITLAB_READ_TIMEOUT_MS,
    )
    if (!res.ok || !Array.isArray(res.data)) {
      const failed = failYunxiao(res, res.stderr || res.stdout || '原生关系接口没有返回有效数组', res, opCtx || undefined)
      return { targetIds: [], probeFailed: true, error: failed.error }
    }
    const targetIds: string[] = []
    for (const item of res.data) {
      const tid = extractRelationWorkitemId(item)
      if (tid && !targetIds.includes(tid)) targetIds.push(tid)
    }
    return { targetIds, probeFailed: false }
  } catch (err: unknown) {
    const failed = failYunxiao(err, errMsg(err), err, opCtx || undefined)
    return { targetIds: [], probeFailed: true, error: failed.error }
  }
}

/** 将工作项原始记录同时按纯数字票号与小写 26 位 ID 登记到字典中。 */
export function indexKnownRaw(knownRaw: Map<string, RawBag> | undefined, refId: string, raw: RawBag, explicitKey?: string): string {
  const k = explicitKey || rememberYunxiaoIssueIdentity(refId, { id: raw['id'], serialNumber: raw['serialNumber'], key: raw['key'] })
  if (knownRaw) {
    if (k) knownRaw.set(k, raw)
    const wid = typeof raw['id'] === 'string' ? raw['id'].trim() : ''
    if (wid) knownRaw.set(wid.toLowerCase(), raw)
  }
  return k
}

/**
 * 将一组目标工作项标识（纯数字 key 或 26 位 ID）逐张解析并补齐标题与开闭状态。
 * 若某张目标票无法读取，按保守方向（state: 'open'）返回，防止 Wayfinder frontier 误放行。
 */
export async function resolveIssueRefsWithState(
  opCtx: CtxLike | null | undefined,
  proj: ResolvedProjectRef,
  rawTargets: readonly string[],
  knownByKeyOrId?: Map<string, RawBag>,
): Promise<IssueRef[]> {
  const out: IssueRef[] = []
  const seenKeys = new Set<string>()

  for (const rawTarget of rawTargets) {
    const t = String(rawTarget || '').trim()
    if (!t) continue

    const cachedRaw = knownByKeyOrId?.get(t) || knownByKeyOrId?.get(t.toLowerCase())
    if (cachedRaw) {
      const effectiveRaw = await hydrateWorkitemDetail(opCtx, proj, cachedRaw)
      const k = indexKnownRaw(knownByKeyOrId, proj.refId, effectiveRaw) || t
      if (!seenKeys.has(k)) {
        seenKeys.add(k)
        out.push(toYunxiaoIssueRef(k, effectiveRaw))
      }
      continue
    }

    const fetched = await fetchRawWorkitem(opCtx, proj, t)
    if (fetched.ok) {
      rememberYunxiaoWorkitemDetail(proj.refId, fetched.workitemId, fetched.raw)
      indexKnownRaw(knownByKeyOrId, proj.refId, fetched.raw, fetched.key)
      if (!seenKeys.has(fetched.key)) {
        seenKeys.add(fetched.key)
        out.push(toYunxiaoIssueRef(fetched.key, fetched.raw))
      }
    } else {
      const fallbackKey = resolveYunxiaoIssueKey(proj.refId, t) || t
      if (!seenKeys.has(fallbackKey)) {
        seenKeys.add(fallbackKey)
        out.push({ key: fallbackKey, title: '#' + fallbackKey, state: STATE.OPEN as State, type: ISSUE_TYPE.ISSUE as IssueType })
      }
    }
  }
  return out
}

/** 列表或单票图谱富化的具名选项。 */
export interface EnrichGraphOptions {
  /** 除待富化行之外已读到的搜索摘要（用于复用标题、状态与 26 位 ID 映射）。 */
  readonly extraKnownRaw?: readonly RawBag[]
  /** 批量列表读（list / listSubIssues）置 true：单条 DEPEND_ON 探测临时失败时降级到正文 DSH-BLOCKED-BY 而不炸毁整表。 */
  readonly degradeOnProbeError?: boolean
  /** 读路径操作名（与 support/read-log.ts 白名单对齐）；仅在显式提供时写入 read.degraded 日志。 */
  readonly readOp?: YunxiaoGraphReadOp
}

/**
 * 为已归一化的工作项列表或单票补齐冷缓存下的原生 parentKey、合并原生 DEPEND_ON 记录并富化 blockedBy 的标题与开闭状态。
 * 原生父票读不出来时向上抛出；DEPEND_ON 探测失败在单票读（默认）下抛出，在批量列表读（degradeOnProbeError: true）下按真实 readOp 记降级日志并回退正文 DSH-BLOCKED-BY。
 */
export async function enrichYunxiaoIssuesGraph(
  opCtx: CtxLike | null | undefined,
  proj: ResolvedProjectRef,
  rawRows: readonly RawBag[],
  issues: Issue[],
  options?: EnrichGraphOptions,
): Promise<Issue[]> {
  if (issues.length === 0) return issues
  const degradeOnProbeError = Boolean(options?.degradeOnProbeError)
  const readOp = options?.readOp
  const knownRaw = new Map<string, RawBag>()
  for (const r of options?.extraKnownRaw || []) {
    if (r && typeof r === 'object') indexKnownRaw(knownRaw, proj.refId, r)
  }
  for (let i = 0; i < rawRows.length; i++) {
    indexKnownRaw(knownRaw, proj.refId, rawRows[i], issues[i]?.key)
  }

  // 1) 原生 parentId 优先于正文标记：冷缓存下必须补查父票；补查失败时向上抛出，不能把未知父票当成根票。
  for (let i = 0; i < issues.length; i++) {
    const iss = issues[i]
    const r = rawRows[i]
    const normParentId = iss && r ? normalizeYunxiaoParentId(r['parentId']) : null
    if (!normParentId) continue
    let pk = resolveYunxiaoIssueKey(proj.refId, normParentId) || ''
    if (!pk) {
      const fetchedParent = await fetchRawWorkitem(opCtx, proj, normParentId)
      if (!fetchedParent.ok) throw fetchedParent.error
      pk = fetchedParent.key
      indexKnownRaw(knownRaw, proj.refId, fetchedParent.raw, fetchedParent.key)
    }
    if (pk) iss.parentKey = pk
  }

  // 2) 受控并发探测每张票的原生 DEPEND_ON 关系记录，并与正文阻塞标记合并后富化阻塞方的标题与 open/closed 状态
  await runWithLimit(issues, GRAPH_CONCURRENCY, async (iss, idx) => {
    const r = rawRows[idx]
    if (!iss || !r) return
    const wid = (typeof r['id'] === 'string' && r['id'].trim()) || resolveYunxiaoWorkitemId(proj.refId, iss.key) || ''
    let nativeTargets: string[] = []
    if (wid) {
      const capability = await probeYunxiaoDependOnCapability(opCtx, proj, r, readOp)
      if (capability === 'allowed' || (capability === 'uncertain' && !degradeOnProbeError)) {
        const probeStart = Date.now()
        const probe = await probeNativeRelationTargets(opCtx, proj, wid, 'DEPEND_ON')
        if (probe.probeFailed) {
          if (degradeOnProbeError) {
            if (readOp) {
              emitReadDegraded(opCtx, readOp, readOp + ':transport', Date.now() - probeStart, classifyYunxiaoError(probe.error).kind)
            }
          } else {
            throw probe.error || new Error('原生 DEPEND_ON 关系读取失败')
          }
        } else {
          nativeTargets = probe.targetIds
        }
      }
    }
    const combined = [...nativeTargets]
    for (const bt of (iss.blockedBy || []).map((b) => b.key)) {
      if (bt && !combined.includes(bt)) combined.push(bt)
    }
    if (combined.length > 0) {
      iss.blockedBy = await resolveIssueRefsWithState(opCtx, proj, combined, knownRaw)
    }
  })
  return issues
}

/**
 * 跨页拉取项目内工作项快照并构建已知票面字典（key/id -> RawBag）与阻塞邻接表（key -> blockerKeys[]）。
 * 供 getDependencies 反向推导 blocking 边使用（setBlockedBy 的写前环检已改为从目标阻塞项出发做局部 BFS）。
 */
export async function scanProjectBlockingSnapshot(
  opCtx: CtxLike | null | undefined,
  proj: ResolvedProjectRef,
  repo?: RepoLike,
): Promise<{ knownRaw: Map<string, RawBag>; blockedByMap: Map<string, string[]>; complete: boolean }> {
  const knownRaw = new Map<string, RawBag>()
  const blockedByMap = new Map<string, string[]>()
  let complete = true
  const allEnriched: RawBag[] = []

  try {
    for (let page = 1; page <= SCAN_MAX_PAGES; page++) {
      const res = await requestWorkitemsSearch(
        opCtx,
        proj.organizationId,
        {
          spaceId: proj.projectId,
          spaceType: 'Project',
          category: DEFAULT_WORKITEM_CATEGORIES,
          page,
          perPage: SCAN_PAGE_SIZE,
          orderBy: 'gmtCreate',
          sort: 'desc',
        },
        GITLAB_SLOW_READ_TIMEOUT_MS,
      )
      if (!res.ok || !Array.isArray(res.data)) {
        return { knownRaw, blockedByMap, complete: false }
      }
      const rawRows = (res.data as unknown[]).filter(
        (r): r is RawBag => Boolean(r) && typeof r === 'object' && !Array.isArray(r),
      )
      if (rawRows.length === 0) break
      const enriched = await enrichWorkitemListDetails(opCtx, proj, rawRows)
      allEnriched.push(...enriched)
      if (!hasMoreYunxiaoPage(res.headers, rawRows.length, SCAN_PAGE_SIZE)) break
      if (page === SCAN_MAX_PAGES) complete = false
    }

    const issues = allEnriched.map((r) => normalizeYunxiaoIssue(r, repo || undefined))
    await enrichYunxiaoIssuesGraph(opCtx, proj, allEnriched, issues)
    for (let i = 0; i < issues.length; i++) {
      const issue = issues[i]
      const r = allEnriched[i]
      if (!issue.key) continue
      indexKnownRaw(knownRaw, proj.refId, r, issue.key)
      blockedByMap.set(issue.key, (issue.blockedBy || []).map((b) => b.key).filter(Boolean))
    }
  } catch {
    complete = false
  }
  return { knownRaw, blockedByMap, complete }
}

/**
 * 读取工作项的阻塞依赖关系（契约操作 getDependencies）：
 *   1. 合并原生 DEPEND_ON 关系记录与正文文件头 DSH-BLOCKED-BY（及可见 Blocked by: 行）；
 *   2. 补齐所有阻塞方（blockedBy）的纯数字票号、标题与开闭状态；
 *   3. 合并原生 DEPENDED_BY 关系记录与项目工作项快照反向扫描结果，推导反向 blocking 边。
 */
export async function getDependencies(
  ctx: BackendContext,
  repo: RepositoryRef,
  key: string,
  opts: DepsOpts | undefined,
  opCtx: OpContext,
): Promise<DependenciesResult> {
  void opts
  const effective = (opCtx || ctx) as CtxLike
  const proj = resolveProjectRef(repo as RepoLike)
  if (!proj) {
    return fail(ERROR_KIND.NOTFOUND as ErrorKind, 'getDependencies: repo.refId 缺失或格式不是 organizationId/projectId', '')
  }
  const k = String(key == null ? '' : key).trim()
  if (!k || !classifyYunxiaoIssueInput(k)) {
    return fail(
      ERROR_KIND.PARSE as ErrorKind,
      'getDependencies: 工作项编号不能为空或格式非法',
      k,
      TRACKER_ERROR_STAGE.INPUT_REFUSED,
    )
  }

  try {
    const selfFetched = await fetchRawWorkitem(effective, proj, k)
    if (!selfFetched.ok) return { ok: false, error: selfFetched.error }

    const selfKey = selfFetched.key
    const selfId = selfFetched.workitemId

    const dependOnSupported = await isYunxiaoDependOnSupported(effective, proj, selfFetched.raw)
    const nativeDependOn = dependOnSupported
      ? await probeNativeRelationTargets(effective, proj, selfId, 'DEPEND_ON')
      : { targetIds: [] as string[], probeFailed: false }
    const bodyBlockers = parseBlockedByFallback(bodyOfWorkitem(selfFetched.raw)) || []
    const combinedBlockerTargets: string[] = [...nativeDependOn.targetIds]
    for (const bk of bodyBlockers) {
      if (bk && !combinedBlockerTargets.includes(bk)) combinedBlockerTargets.push(bk)
    }

    const snapshot = await scanProjectBlockingSnapshot(effective, proj, repo)
    indexKnownRaw(snapshot.knownRaw, proj.refId, selfFetched.raw, selfKey)

    const blockedBy = await resolveIssueRefsWithState(effective, proj, combinedBlockerTargets, snapshot.knownRaw)

    const nativeDependedBy = await probeNativeRelationTargets(effective, proj, selfId, 'DEPENDED_BY')
    const reverseTargets: string[] = [...nativeDependedBy.targetIds]
    for (const [candidateKey, candidateBlockers] of snapshot.blockedByMap.entries()) {
      if (candidateKey === selfKey) continue
      if (candidateBlockers.includes(selfKey) && !reverseTargets.includes(candidateKey)) {
        reverseTargets.push(candidateKey)
      }
    }
    const blocking = await resolveIssueRefsWithState(effective, proj, reverseTargets, snapshot.knownRaw)

    const blockedByComplete = !nativeDependOn.probeFailed
    const blockingComplete = snapshot.complete && !nativeDependedBy.probeFailed
    const blockingNote = blockedByComplete && blockingComplete
      ? undefined
      : '本次阻塞关系读取不完整：未读到的关系不代表不存在，请重试后再判断 frontier。'

    return {
      ok: true,
      data: {
        blockedBy,
        blocking,
        blockedByComplete,
        blockingComplete,
        blockingSource: nativeDependedBy.targetIds.length > 0 && snapshot.complete ? 'native' : 'scan',
        ...(blockingNote ? { blockingNote } : {}),
      },
    }
  } catch (err: unknown) {
    return failYunxiao(err, errMsg(err), err, effective)
  }
}

export default { getDependencies, checkIssueExists, enrichYunxiaoIssuesGraph }
