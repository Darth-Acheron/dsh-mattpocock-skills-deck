/**
 * src/tracker/rooms/yunxiao/issues/read.ts —— Yunxiao Projex 工作项列表与单票详情读取路由（规格 #03）。
 *
 * 核心行为：
 *   1. getIssue 兼容纯数字（"1"）、带前缀编号（"DCIAFS-1"）与 26 位内部 ID 三种入参，
 *      对外统一暴露剥离前缀后的纯数字 Issue.key，并按 opts.comments.first 富化 Markdown 评论列表。
 *   2. listIssues 搜索 category="Req,Task,Bug" 的工作项，当搜索摘要缺失完整 description 时自动
 *      并发调用 GetWorkitem 补齐详情，确保文件头标记（DSH-ISSUE-KIND / DSH-ASSIGNEES / DSH-PARENT / DSH-BLOCKED-BY）
 *      被完整读回；并在内存支持按 state、type、labels、parentKey、keys、since 二次过滤。
 *   3. 分页与截断严格依据 hasNextYunxiaoPage(res.headers)（即 xPage < xTotalPages），
 *      忽略单页响应中恒返回 "2" 的 x-next-page。
 */

import { ERROR_KIND } from '../../../contract/vocabulary.js'
import type { ErrorKind } from '../../../contract/identity.js'
import type { BackendContext, OpContext } from '../../../contract/contexts.js'
import type { Issue, RepositoryRef } from '../../../contract/entities.js'
import type { GetOpts, ListFilter } from '../../../contract/inputs.js'
import { LIST_TRUNCATED_REASON, TRACKER_ERROR_STAGE, type IssueDetailResult, type IssueListResult } from '../../../contract/results.js'
import { PAGINATION } from '../../../contract/pagination.js'
import { fail } from '../../../kernel/preflight.js'
import { GITLAB_SLOW_READ_TIMEOUT_MS } from '../../../../shared/time-config/src/values.js'
import { failYunxiao } from '../errors.js'
import {
  classifyYunxiaoIssueInput,
  normalizeYunxiaoParentId,
  rememberYunxiaoIssueIdentity,
  resolveYunxiaoIssueKey,
} from '../model/description-markers.js'
import { enrichYunxiaoIssuesGraph } from '../graph/read.js'
import {
  deriveYunxiaoStateAndReason,
  normalizeYunxiaoIssue,
  normalizeYunxiaoLabels,
  toIsoTimestamp,
} from '../model/normalize.js'
import { requestWorkitemsSearch } from '../requests.js'
import { emitReadDegraded } from '../support/read-log.js'
import { rememberYunxiaoWorkitemDetail } from './detail-cache.js'
import {
  DEFAULT_WORKITEM_CATEGORIES,
  enrichWorkitemComments,
  enrichWorkitemListDetails,
  errMsg,
  fetchRawWorkitem,
  hasMoreYunxiaoPage,
  resolveLabelFilterConditions,
  resolveProjectRef,
  type CtxLike,
  type RawBag,
  type RepoLike,
} from './shared.js'

const COMMENTS_MAX = PAGINATION.gitlab.limitMax
const LIST_PER_PAGE = PAGINATION.gitlab.maxPerPage

function commentsWantOf(opts: GetOpts | null | undefined): number | null {
  const c = opts && opts.comments
  if (!c || typeof c.first !== 'number' || !Number.isFinite(c.first)) return null
  return Math.max(0, Math.min(COMMENTS_MAX, Math.floor(c.first)))
}

interface CompiledListFilter {
  readonly state: 'open' | 'closed' | null
  readonly type: string | null
  readonly parentKeyMode: 'any' | 'null' | 'exact'
  readonly parentKeyExact: string
  readonly wantLabels: readonly string[]
  readonly keySet: ReadonlySet<string> | null
  readonly sinceEpoch: number | null
}

/** 将一次 list 查询的过滤条件预编译为标准化结构，避免富化前后重复解析 Set 与时间戳。 */
function compileListFilter(filter: ListFilter | null | undefined, refId: string): CompiledListFilter | null {
  if (!filter) return null
  const state = filter.state === 'open' || filter.state === 'closed' ? filter.state : null
  const type = filter.type || null
  let parentKeyMode: 'any' | 'null' | 'exact' = 'any'
  let parentKeyExact = ''
  if (filter.parentKey === null) {
    parentKeyMode = 'null'
  } else if (filter.parentKey !== undefined) {
    parentKeyMode = 'exact'
    parentKeyExact = resolveYunxiaoIssueKey(refId, filter.parentKey) || String(filter.parentKey).trim()
  }
  const wantLabels = Array.isArray(filter.labels)
    ? filter.labels.map((l) => String(l || '').trim().toLowerCase()).filter(Boolean)
    : []
  const keySet = Array.isArray(filter.keys) && filter.keys.length > 0
    ? new Set(filter.keys.map((k) => resolveYunxiaoIssueKey(refId, k) || String(k || '').trim()).filter(Boolean))
    : null
  const parsedSince = typeof filter.since === 'string' && filter.since.trim() ? Date.parse(filter.since.trim()) : NaN
  const sinceEpoch = Number.isFinite(parsedSince) ? parsedSince : null
  return { state, type, parentKeyMode, parentKeyExact, wantLabels, keySet, sinceEpoch }
}

function matchesLabelNames(wantLabels: readonly string[], actualNames: Iterable<string>): boolean {
  if (wantLabels.length === 0) return true
  const actualSet = new Set(actualNames)
  for (const wl of wantLabels) {
    if (!actualSet.has(wl)) return false
  }
  return true
}

function matchesUpdatedSince(sinceEpoch: number | null, updatedIso: string | null | undefined): boolean {
  if (sinceEpoch === null || !updatedIso) return true
  const updatedEpoch = Date.parse(updatedIso)
  return !Number.isFinite(updatedEpoch) || updatedEpoch >= sinceEpoch
}

/** 在拉取正文详情前，仅基于 SearchWorkitems 摘要已自带字段筛掉明确不匹配的候选行。 */
function preFilterSearchRow(raw: RawBag, compiled: CompiledListFilter | null, refId: string): boolean {
  if (!compiled) return true
  if (compiled.state && deriveYunxiaoStateAndReason(raw).state !== compiled.state) return false
  if (compiled.keySet) {
    const rowKey =
      resolveYunxiaoIssueKey(refId, raw['serialNumber']) ||
      resolveYunxiaoIssueKey(refId, raw['id']) ||
      (typeof raw['key'] === 'string' ? raw['key'].trim() : '')
    if (rowKey && !compiled.keySet.has(rowKey)) return false
  }
  const updatedIso =
    toIsoTimestamp(raw['gmtModified'] ?? raw['updatedAt'] ?? raw['updated_at']) ||
    toIsoTimestamp(raw['gmtCreate'] ?? raw['createdAt'] ?? raw['created_at'])
  if (!matchesUpdatedSince(compiled.sinceEpoch, updatedIso)) return false
  if (compiled.wantLabels.length > 0 && Array.isArray(raw['labels'])) {
    if (!matchesLabelNames(compiled.wantLabels, normalizeYunxiaoLabels(raw).map((l) => l.name.trim().toLowerCase()))) return false
  }
  if (compiled.parentKeyMode === 'null' && normalizeYunxiaoParentId(raw['parentId'])) return false
  return true
}

/** 在正文详情与关系图谱补齐后，对完整 Issue 执行最终契约过滤。 */
function filterMatchesIssue(issue: Issue, compiled: CompiledListFilter | null): boolean {
  if (!compiled) return true
  if (compiled.state && issue.state !== compiled.state) return false
  if (compiled.type && issue.type !== compiled.type) return false
  if (compiled.parentKeyMode === 'null' && issue.parentKey !== null) return false
  if (compiled.parentKeyMode === 'exact' && issue.parentKey !== compiled.parentKeyExact) return false
  if (!matchesLabelNames(compiled.wantLabels, (issue.labels || []).map((l) => l.name.trim().toLowerCase()))) return false
  if (compiled.keySet && !compiled.keySet.has(issue.key)) return false
  if (!matchesUpdatedSince(compiled.sinceEpoch, issue.updatedAt)) return false
  return true
}

/**
 * 列出工作项（契约操作 list）：支持按标签下推服务端查询，缺失正文摘要时自动并发补齐详情。
 */
export async function listIssues(
  ctx: BackendContext,
  repo: RepositoryRef,
  filter: ListFilter | undefined,
  opCtx: OpContext,
): Promise<IssueListResult> {
  const t0 = Date.now()
  const effective = (opCtx || ctx) as CtxLike
  const proj = resolveProjectRef(repo as RepoLike)
  if (!proj) {
    emitReadDegraded(effective, 'list', 'list:repo-ref', Date.now() - t0, ERROR_KIND.NOTFOUND)
    return fail(ERROR_KIND.NOTFOUND as ErrorKind, 'list: repo.refId 缺失或格式不是 organizationId/projectId', '')
  }

  try {
    const lblFilter = await resolveLabelFilterConditions(effective, proj, filter)
    if (!lblFilter.ok) {
      emitReadDegraded(effective, 'list', 'list:transport', Date.now() - t0, lblFilter.error.kind)
      return lblFilter
    }
    if (!lblFilter.matchedAll) return { ok: true, data: [] }

    const res = await requestWorkitemsSearch(
      effective,
      proj.organizationId,
      {
        spaceId: proj.projectId,
        spaceType: 'Project',
        category: DEFAULT_WORKITEM_CATEGORIES,
        ...(lblFilter.conditions ? { conditions: lblFilter.conditions } : {}),
        page: 1,
        perPage: LIST_PER_PAGE,
        orderBy: 'gmtCreate',
        sort: 'desc',
      },
      GITLAB_SLOW_READ_TIMEOUT_MS,
    )

    if (!res.ok) {
      const failed = failYunxiao(res, res.stderr || res.stdout || 'list: SearchWorkitems 请求失败', res, effective)
      emitReadDegraded(effective, 'list', 'list:transport', Date.now() - t0, failed.error.kind)
      return failed
    }

    if (!Array.isArray(res.data)) {
      emitReadDegraded(effective, 'list', 'list:shape', Date.now() - t0, ERROR_KIND.PARSE)
      return fail(ERROR_KIND.PARSE as ErrorKind, 'list: SearchWorkitems 返回值不是数组', res.stdout)
    }

    const rawRows = (res.data as unknown[]).filter(
      (r): r is RawBag => Boolean(r) && typeof r === 'object' && !Array.isArray(r),
    )
    for (const raw of rawRows) {
      rememberYunxiaoIssueIdentity(proj.refId, { id: raw['id'], serialNumber: raw['serialNumber'] })
    }
    const compiledFilter = compileListFilter(filter, proj.refId)
    const candidateRows = rawRows.filter((raw) => preFilterSearchRow(raw, compiledFilter, proj.refId))
    const enrichedRows = await enrichWorkitemListDetails(effective, proj, candidateRows)
    const allIssues = enrichedRows.map((raw) => normalizeYunxiaoIssue(raw, repo))
    await enrichYunxiaoIssuesGraph(effective, proj, enrichedRows, allIssues, {
      extraKnownRaw: rawRows,
      degradeOnProbeError: true,
      readOp: 'list',
    })
    const filtered = allIssues.filter((iss) => filterMatchesIssue(iss, compiledFilter))

    const hasMore = hasMoreYunxiaoPage(res.headers, rawRows.length, LIST_PER_PAGE)
    const out: IssueListResult = { ok: true, data: filtered }
    if (hasMore) {
      emitReadDegraded(effective, 'list', LIST_TRUNCATED_REASON, Date.now() - t0)
      out.truncated = true
    }
    return out
  } catch (err: unknown) {
    const failed = failYunxiao(err, errMsg(err), err, effective)
    emitReadDegraded(effective, 'list', 'list:transport', Date.now() - t0, failed.error.kind)
    return failed
  }
}

/**
 * 读取单张工作项详情（契约操作 get）：支持三种票号入参并富化评论。
 */
export async function getIssue(
  ctx: BackendContext,
  repo: RepositoryRef,
  key: string,
  opts: GetOpts | undefined,
  opCtx: OpContext,
): Promise<IssueDetailResult> {
  const t0 = Date.now()
  const effective = (opCtx || ctx) as CtxLike
  const proj = resolveProjectRef(repo as RepoLike)
  if (!proj) {
    emitReadDegraded(effective, 'get', 'get:repo-ref', Date.now() - t0, ERROR_KIND.NOTFOUND)
    return fail(ERROR_KIND.NOTFOUND as ErrorKind, 'get: repo.refId 缺失或格式不是 organizationId/projectId', '')
  }
  const k = String(key == null ? '' : key).trim()
  if (!k || !classifyYunxiaoIssueInput(k)) {
    return fail(ERROR_KIND.PARSE as ErrorKind, 'get: 工作项编号不能为空或格式非法', k, TRACKER_ERROR_STAGE.INPUT_REFUSED)
  }

  try {
    const fetched = await fetchRawWorkitem(effective, proj, k)
    if (!fetched.ok) {
      emitReadDegraded(effective, 'get', 'get:transport', Date.now() - t0, fetched.error.kind)
      return { ok: false, error: fetched.error }
    }
    rememberYunxiaoWorkitemDetail(proj.refId, fetched.workitemId, fetched.raw)

    const wantComments = commentsWantOf(opts)
    await enrichWorkitemComments(effective, proj, fetched.raw, fetched.workitemId, wantComments)
    const issue = normalizeYunxiaoIssue(fetched.raw, repo)
    await enrichYunxiaoIssuesGraph(effective, proj, [fetched.raw], [issue], { readOp: 'get' })
    return { ok: true, data: issue }
  } catch (err: unknown) {
    const failed = failYunxiao(err, errMsg(err), err, effective)
    emitReadDegraded(effective, 'get', 'get:transport', Date.now() - t0, failed.error.kind)
    return failed
  }
}

export default { listIssues, getIssue }
