/**
 * src/tracker/rooms/yunxiao/issues/idempotency.ts —— Yunxiao Projex 建票幂等锚回查（规格 #03）。
 *
 * 契约要求（#711）：
 *   1. 同一个 idempotencyKey 提交两次，只创建一张工作项并返回同一个纯数字 key；
 *   2. 回查唯一证据是远端工作项票面 description 文件头中的 <!-- DSH-IDEMPOTENCY-KEY: <key> -->，
 *      绝不只信本进程内存；
 *   3. 回查路径失败或近 30 分钟回查窗口内超预算拿不准时，如实返回 stage: ANCHOR_LOOKUP 失败与真实原因，
 *      绝不盲目建重复票，也不再因为历史已关闭工作项累计满 100 条而把新建票锁死。
 */

import { ERROR_KIND, STATE } from '../../../contract/vocabulary.js'
import type { ErrorKind } from '../../../contract/identity.js'
import type { Issue } from '../../../contract/entities.js'
import { TRACKER_ERROR_STAGE, type TrackerError } from '../../../contract/results.js'
import { PAGINATION } from '../../../contract/pagination.js'
import {
  anchorUnsupported,
  describeAnchorFailure,
  isAnchorHit,
  matchAnchor,
  type AnchorCandidate,
  type AnchorMatch,
} from '../../../../refresh/contract/idempotency-keys.js'
import {
  GITLAB_READ_TIMEOUT_MS,
  GITLAB_SLOW_READ_TIMEOUT_MS,
  IDEMPOTENCY_LOOKBACK_MS,
} from '../../../../shared/time-config/src/values.js'
import { asRecord, classifyYunxiaoError } from '../errors.js'
import { rememberYunxiaoIssueIdentity, withAnchor } from '../model/description-markers.js'
import { bodyOfWorkitem, deriveYunxiaoStateAndReason, normalizeYunxiaoIssue, toIsoTimestamp } from '../model/normalize.js'
import { requestWorkitemGet, requestWorkitemsSearch } from '../requests.js'
import {
  DEFAULT_WORKITEM_CATEGORIES,
  errMsg,
  hasMoreYunxiaoPage,
  needsDetailEnrichment,
  resolveProjectRef,
  runWithLimit,
  type CtxLike,
  type RawBag,
  type RepoLike,
} from './shared.js'

/** 单页 SearchWorkitems 拉取条数（复用契约分页常数）。 */
const SCAN_PER_PAGE = PAGINATION.gitlab.anchorLookupScanLimit
/** 最多翻几页摘要（覆盖最近 1000 条工作项，避免全量已关闭历史把新建票锁死）。 */
const MAX_SCAN_PAGES = PAGINATION.gitlab.mapListMaxPages
/** 最多对多少张缺失正文的未关闭候选调用 GetWorkitem（对齐 GitHub 慢路预算）。 */
const MAX_DETAIL_FETCHES = PAGINATION.github.anchorLookupBodyFetches
/** 补齐单票正文的并发上限。 */
const DETAIL_CONCURRENCY = PAGINATION.gitlab.labelWriteConcurrencyMax

/** 建票前幂等锚回查的三态返回：命中既有票、确认未建过或回查失败。 */
export type LookupByAnchorResult =
  | { ok: true; hit: false; reason: string }
  | { ok: true; hit: true; issue: Issue }
  | { ok: false; error: TrackerError }

function toCandidate(raw: RawBag, refId: string): AnchorCandidate | null {
  const key = rememberYunxiaoIssueIdentity(refId, {
    id: raw['id'],
    serialNumber: raw['serialNumber'],
    key: raw['key'],
  })
  if (!key) return null
  const body = bodyOfWorkitem(raw)
  const { state } = deriveYunxiaoStateAndReason(raw)
  return {
    key,
    body,
    state: state === STATE.CLOSED ? 'closed' : 'open',
    refId,
  }
}

/** 解析工作项创建时间（毫秒），供回查窗口边界判断；缺失或无法解析时返回 null。 */
function createdMs(raw: RawBag): number | null {
  const v = raw['gmtCreate'] ?? raw['createdAt'] ?? raw['created_at']
  if (typeof v === 'number' && Number.isFinite(v) && v > 0) return v
  const iso = toIsoTimestamp(v)
  if (!iso) return null
  const t = Date.parse(iso)
  return Number.isFinite(t) ? t : null
}

/**
 * 构造回查阶段失败对象：保留真实中文原因与 stage=anchor-lookup。
 * 为什么不经由 hintFor 覆盖 message：hintFor 见到 ERROR_KIND.UNSUPPORTED 会把原文一律改写成
 * 「这个后端没有这项能力」，导致扫描上限或参数异常被调用方误判为云效后端未实现幂等回查。
 */
function lookupFailure(
  kind: ErrorKind | null | undefined,
  message: string,
  raw: string,
): { ok: false; error: TrackerError } {
  const native = '带锚创建的回查没能做成：' + String(message || '原因不明').slice(0, 500) + '。这一次没有建票。'
  return {
    ok: false,
    error: {
      kind: kind || (ERROR_KIND.UNSUPPORTED as ErrorKind),
      message: native,
      raw: String(raw || '').slice(0, 2000),
      stage: TRACKER_ERROR_STAGE.ANCHOR_LOOKUP,
    },
  }
}

type DetailFetchItem =
  | { kind: 'ok'; row: RawBag }
  | { kind: 'gone' }
  | { kind: 'error'; errorKind: ErrorKind; message: string; raw: string }

/**
 * 仅对缺失正文的未关闭候选并发调用 GetWorkitem：
 *   - HTTP 404 视为并发删除、安全跳过；
 *   - 其它失败（网络、超时、鉴权、5xx、畸形 JSON）如实返回错误，绝不静默当成「没有锚」。
 */
async function fetchOpenCandidateDetails(
  opCtx: CtxLike | null | undefined,
  proj: { refId: string; organizationId: string },
  rows: readonly RawBag[],
): Promise<DetailFetchItem[]> {
  return runWithLimit(rows, DETAIL_CONCURRENCY, async (item): Promise<DetailFetchItem> => {
    const idOrSerial =
      (typeof item['id'] === 'string' && item['id'].trim()) ||
      (typeof item['serialNumber'] === 'string' && item['serialNumber'].trim()) ||
      ''
    if (!idOrSerial) return { kind: 'ok', row: item }
    const res = await requestWorkitemGet(opCtx, proj.organizationId, idOrSerial, GITLAB_READ_TIMEOUT_MS)
    if (!res.ok) {
      if (res.status === 404) return { kind: 'gone' }
      const rawText = res.stderr || res.stdout || '读取工作项 ' + idOrSerial + ' 详情失败'
      const verdict = classifyYunxiaoError(res, opCtx ?? undefined)
      return {
        kind: 'error',
        errorKind: verdict.kind,
        message: '补齐未关闭工作项 ' + idOrSerial + ' 正文时失败：' + rawText,
        raw: rawText,
      }
    }
    const fullBag = asRecord(res.data)
    if (!fullBag) {
      return {
        kind: 'error',
        errorKind: ERROR_KIND.PARSE as ErrorKind,
        message: '补齐未关闭工作项 ' + idOrSerial + ' 正文时返回了非法 JSON',
        raw: res.stdout,
      }
    }
    rememberYunxiaoIssueIdentity(proj.refId, {
      id: fullBag['id'] ?? item['id'],
      serialNumber: fullBag['serialNumber'] ?? item['serialNumber'],
    })
    return { kind: 'ok', row: { ...item, ...fullBag } }
  })
}

/**
 * 建票前按幂等锚回查远端工作项。
 *
 * 策略：
 *   1. 按创建时间倒序分页拉取工作项摘要（每页 SCAN_PER_PAGE 条，最多 MAX_SCAN_PAGES 页）；
 *   2. 依据摘要自带的 statusStageId 先筛掉已关闭工作项（契约 matchAnchor 规定已关闭票不命中），
 *      绝不浪费 GetWorkitem 请求，也不因历史已关闭工作项满 100 条报错；
 *   3. 未关闭候选若摘要已带正文则原地匹配；缺失正文时按 MAX_DETAIL_FETCHES 预算并发补齐；
 *   4. 仅当预算耗尽或翻满上限页且仍停留在近 IDEMPOTENCY_LOOKBACK_MS（30 分钟）回查窗口内
 *      （或无法判定创建时间）时，才如实报回查失败拦截建票，确保既不死锁也不误建重复票。
 */
export async function lookupByAnchor(
  repo: RepoLike,
  key: string,
  opCtx: CtxLike | null | undefined,
): Promise<LookupByAnchorResult> {
  const proj = resolveProjectRef(repo)
  if (!proj) {
    return lookupFailure(
      ERROR_KIND.NOTFOUND as ErrorKind,
      '这个仓库的 refId 是空的或格式不对，回查无从做起',
      String((repo && repo.refId) || ''),
    )
  }

  const nowMs = Date.now()
  const lookbackCutoffMs = nowMs - IDEMPOTENCY_LOOKBACK_MS
  let detailFetched = 0

  try {
    for (let page = 1; page <= MAX_SCAN_PAGES; page++) {
      const res = await requestWorkitemsSearch(
        opCtx,
        proj.organizationId,
        {
          spaceId: proj.projectId,
          spaceType: 'Project',
          category: DEFAULT_WORKITEM_CATEGORIES,
          page,
          perPage: SCAN_PER_PAGE,
          orderBy: 'gmtCreate',
          sort: 'desc',
        },
        GITLAB_SLOW_READ_TIMEOUT_MS,
      )

      if (!res.ok) {
        const reason = res.stderr || res.stdout || '搜索工作项列表失败'
        return lookupFailure(classifyYunxiaoError(res, opCtx ?? undefined).kind, reason, reason)
      }
      if (!Array.isArray(res.data)) {
        return lookupFailure(
          ERROR_KIND.PARSE as ErrorKind,
          '工作项列表返回的不是数组',
          res.stdout,
        )
      }

      const rawRows = (res.data as unknown[]).filter(
        (r): r is RawBag => Boolean(r) && typeof r === 'object' && !Array.isArray(r),
      )

      const pageNeedDetail: RawBag[] = []
      for (const raw of rawRows) {
        rememberYunxiaoIssueIdentity(proj.refId, {
          id: raw['id'],
          serialNumber: raw['serialNumber'],
          key: raw['key'],
        })
        if (deriveYunxiaoStateAndReason(raw).state === STATE.CLOSED) continue
        if (!needsDetailEnrichment(raw)) {
          const cand = toCandidate(raw, proj.refId)
          if (!cand) continue
          const m = matchAnchor([cand], proj.refId, key) as unknown as AnchorMatch
          if (isAnchorHit(m)) return { ok: true, hit: true, issue: normalizeYunxiaoIssue(raw, repo) }
          continue
        }
        pageNeedDetail.push(raw)
      }

      if (pageNeedDetail.length > 0) {
        const remainingBudget = Math.max(0, MAX_DETAIL_FETCHES - detailFetched)
        const toFetch = pageNeedDetail.slice(0, remainingBudget)
        const overflow = pageNeedDetail.slice(remainingBudget)

        if (toFetch.length > 0) {
          detailFetched += toFetch.length
          const outcomes = await fetchOpenCandidateDetails(opCtx, proj, toFetch)
          let firstErr: Extract<DetailFetchItem, { kind: 'error' }> | null = null
          for (const outcome of outcomes) {
            if (outcome.kind === 'gone') continue
            if (outcome.kind === 'error') {
              if (!firstErr) firstErr = outcome
              continue
            }
            const cand = toCandidate(outcome.row, proj.refId)
            if (!cand) continue
            const m = matchAnchor([cand], proj.refId, key) as unknown as AnchorMatch
            if (isAnchorHit(m)) return { ok: true, hit: true, issue: normalizeYunxiaoIssue(outcome.row, repo) }
          }
          if (firstErr) {
            return lookupFailure(firstErr.errorKind, firstErr.message, firstErr.raw)
          }
        }

        if (overflow.length > 0) {
          const oldestCheckedMs = createdMs(overflow[0])
          if (oldestCheckedMs === null || oldestCheckedMs >= lookbackCutoffMs) {
            return lookupFailure(
              ERROR_KIND.UNSUPPORTED as ErrorKind,
              '近 30 分钟内待补齐正文的未关闭工作项超过 ' +
                String(MAX_DETAIL_FETCHES) +
                ' 张（已补齐 ' +
                String(detailFetched) +
                ' 张，本页仍有 ' +
                String(overflow.length) +
                ' 张未读），这次不敢断定「还没建过」',
              JSON.stringify({
                page,
                detailFetched,
                maxDetailFetches: MAX_DETAIL_FETCHES,
                overflowCount: overflow.length,
              }),
            )
          }
          break
        }
      }

      if (rawRows.length === 0 || !hasMoreYunxiaoPage(res.headers, rawRows.length, SCAN_PER_PAGE)) {
        break
      }

      const oldestOnPageMs = createdMs(rawRows[rawRows.length - 1])
      if (detailFetched >= MAX_DETAIL_FETCHES && oldestOnPageMs !== null && oldestOnPageMs < lookbackCutoffMs) {
        break
      }

      if (page === MAX_SCAN_PAGES) {
        if (oldestOnPageMs !== null && oldestOnPageMs < lookbackCutoffMs) {
          break
        }
        return lookupFailure(
          ERROR_KIND.UNSUPPORTED as ErrorKind,
          '按创建时间倒序看完了前 ' +
            String(MAX_SCAN_PAGES * SCAN_PER_PAGE) +
            ' 张工作项仍未离开近 30 分钟回查窗口，这次不敢断定「还没建过」',
          JSON.stringify({
            pages: MAX_SCAN_PAGES,
            perPage: SCAN_PER_PAGE,
            detailFetched,
          }),
        )
      }
    }

    const miss = matchAnchor([], proj.refId, key) as unknown as AnchorMatch
    return { ok: true, hit: false, reason: miss.reason }
  } catch (err: unknown) {
    const msg = errMsg(err)
    return lookupFailure(classifyYunxiaoError(err, opCtx ?? undefined).kind, msg, msg)
  }
}

/** 生成带锚创建回查失败时的可读说明文本。 */
export function describeLookupFailure(match: AnchorMatch | null | undefined): string {
  return describeAnchorFailure(match || anchorUnsupported('回查没有做成'))
}

export { withAnchor }
export default { withAnchor, lookupByAnchor, describeLookupFailure }
