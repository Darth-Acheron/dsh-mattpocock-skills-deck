/**
 * src/tracker/rooms/yunxiao/issues/detail-cache.ts —— 云效工作项完整详情的进程内有上限 LRU 缓存。
 *
 * 设计目的：
 *   云效 SearchWorkitems 摘要自带 gmtModified，唯独不返回 description；
 *   每次列表刷新对未变动的工作项重复发 GetWorkitem 会制造 2N HTTP 扇出。
 *   本模块按 (refId, workitemId) 缓存完整 GetWorkitem 返回包：
 *   - 列表富化调用 getCachedYunxiaoWorkitemDetail 时严格比对 gmtModified，摘要缺失 gmtModified 时永不命中；
 *   - 写前局部环检等无搜索摘要的场景仅允许通过 peekFreshYunxiaoWorkitemDetail 复用短新鲜窗口（SNAPSHOT_TTL_MS）内的缓存，
 *     既避免连续建边重复拉取，又防止外部修改后无限期复用旧正文漏检依赖环；
 *   - 所有云效写路径在远端修改成功后立即失效对应条目，单票 getIssue 与局部环检拉取后回填缓存。
 */

import { SNAPSHOT_TTL_MS } from '../../../../shared/time-config/src/values.js'
import { BoundedRefCache } from '../support/bounded-ref-cache.js'

type RawBag = Record<string, unknown>

const MAX_DETAIL_CACHE_ENTRIES = 1000

interface DetailCacheEntry {
  readonly gmtModified: string
  readonly cachedAt: number
  readonly raw: RawBag
}

const detailCache = new BoundedRefCache<DetailCacheEntry>(MAX_DETAIL_CACHE_ENTRIES)

/** 将 gmtModified（毫秒数、数字字符串或 ISO 字符串）归一化为可精确比对的令牌；缺失或无效时返回空串。 */
export function normalizeGmtModifiedToken(value: unknown): string {
  if (typeof value === 'number') {
    return Number.isFinite(value) && value > 0 ? String(value) : ''
  }
  if (typeof value === 'string') {
    return value.trim()
  }
  return ''
}

/**
 * 按 (refId, workitemId, gmtModified) 查询缓存的工作项详情。
 * 摘要缺少 gmtModified 或与缓存版本不一致时返回 null；命中时刷新 LRU 位置并返回浅拷贝，防止调用方原地修改污染缓存。
 */
export function getCachedYunxiaoWorkitemDetail(
  refId: string,
  workitemId: string,
  expectedGmtModified: unknown,
): RawBag | null {
  const expectedToken = normalizeGmtModifiedToken(expectedGmtModified)
  if (!expectedToken) return null

  const hit = detailCache.get(refId, workitemId)
  if (!hit || hit.gmtModified !== expectedToken) return null
  return { ...hit.raw }
}

/**
 * 按 (refId, workitemId) 读取短新鲜窗口（缺省取中央参数 SNAPSHOT_TTL_MS）内写入的详情缓存。
 * 供写前局部环检等无搜索摘要的场景使用：窗口内复用以省去连续建边的重复 GetWorkitem，超期后强制回源，
 * 避免外部网页编辑新增阻塞边后长期漏检图环或返回陈旧标题与状态。
 */
export function peekFreshYunxiaoWorkitemDetail(
  refId: string,
  workitemId: string,
  maxAge = SNAPSHOT_TTL_MS,
  now = Date.now(),
): RawBag | null {
  if (!(maxAge > 0)) return null
  const hit = detailCache.get(refId, workitemId)
  if (!hit) return null
  if (now < hit.cachedAt || now - hit.cachedAt > maxAge) return null
  return { ...hit.raw }
}

/** 将 GetWorkitem 返回包的空或缺失 description 规范为空字符串，确保无正文工作项可进入详情缓存且不重复拉取。 */
export function normalizeFetchedWorkitemDetail(bag: RawBag): RawBag {
  if (typeof bag['description'] === 'string') return bag
  if (bag['description'] == null) return { ...bag, description: '' }
  return bag
}

/**
 * 写入或更新一条完整工作项详情缓存；仅在同时具备有效 gmtModified 与字符串 description 时入库。
 * （GetWorkitem 对空正文返回 null 或省略字段时，由读出口先经 normalizeFetchedWorkitemDetail 规范化再入库。）
 * 超过上限时淘汰最久未命中的条目。
 */
export function rememberYunxiaoWorkitemDetail(
  refId: string,
  workitemId: string,
  raw: RawBag | null | undefined,
  now = Date.now(),
): void {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return
  if (typeof raw['description'] !== 'string') return

  const token = normalizeGmtModifiedToken(raw['gmtModified'])
  if (!token) return
  detailCache.set(refId, workitemId, { gmtModified: token, cachedAt: now, raw: { ...raw } })
}

/** 远端写变动成功后主动失效单条工作项详情缓存，防止同一秒内多次修改或后续步骤失败产生旧读。 */
export function invalidateYunxiaoWorkitemDetail(refId: string, workitemId: string): void {
  detailCache.delete(refId, workitemId)
}

/** 清空全部或指定 refId 的详情缓存（供测试隔离或切换工作区时使用）。 */
export function clearYunxiaoWorkitemDetailCache(refId?: string): void {
  detailCache.clear(refId)
}

export default {
  normalizeGmtModifiedToken,
  normalizeFetchedWorkitemDetail,
  getCachedYunxiaoWorkitemDetail,
  peekFreshYunxiaoWorkitemDetail,
  rememberYunxiaoWorkitemDetail,
  invalidateYunxiaoWorkitemDetail,
  clearYunxiaoWorkitemDetailCache,
}
