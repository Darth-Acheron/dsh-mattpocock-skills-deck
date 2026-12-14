/**
 * src/tracker/rooms/yunxiao/graph/relation-capability.ts —— 按 (refId, workitemTypeId) 缓存云效原生 DEPEND_ON 关系矩阵能力。
 *
 * 设计目的：
 *   云效默认企业关系矩阵未对 Req / Task / Bug 开启原生 DEPEND_ON（阻塞依赖），
 *   但若对列表每张工作项逐一探测 ListWorkitemRelationRecords(DEPEND_ON)，会产生 N 次无效 HTTP 请求，
 *   且任意一条超时都会炸毁整次 list 刷新。
 *   本模块复用房间已有的 requestWorkitemRelationTypes：
 *   - 同一 (refId, workitemTypeId) 首次查询通过进程内在途复用合并并发请求，只发 1 次；
 *   - 返回 200 空数组、204 空响应或 400 矩阵约束错误时明确记为禁用（disallowed），后续读写路径跳过无效 DEPEND_ON 探测；
 *   - 返回 200 非空数组时记为启用（allowed），保持原生 + 正文双源合并；
 *   - 遇到临时 5xx / 网络异常时不写入缓存，读路径按调用方真实操作名记录白名单降级日志并返回 uncertain，
 *     让批量列表刷新优雅降级到正文 DSH-BLOCKED-BY 而不放大上游故障，同时允许写路径继续尝试并从 400 回退学习能力。
 */

import { GITLAB_READ_TIMEOUT_MS } from '../../../../shared/time-config/src/values.js'
import { classifyYunxiaoError, isRelationMatrixConstraintError } from '../errors.js'
import type { CtxLike, RawBag, ResolvedProjectRef } from '../issues/shared.js'
import { requestWorkitemRelationTypes } from '../requests.js'
import { BoundedRefCache } from '../support/bounded-ref-cache.js'
import { emitReadDegraded } from '../support/read-log.js'

const MAX_CAPABILITY_CACHE_ENTRIES = 500

export type DependOnCapabilityStatus = 'allowed' | 'disallowed' | 'uncertain'

/** 支持写 read.degraded 降级日志的图谱读操作名（与 support/read-log.ts 白名单严格对齐）。 */
export type YunxiaoGraphReadOp = 'list' | 'subIssues' | 'get'

const dependOnSupportCache = new BoundedRefCache<boolean>(MAX_CAPABILITY_CACHE_ENTRIES)

/** 从工作项原始对象提取 workitemTypeId（优先 workitemType.id，兼容顶层 workitemTypeId）。 */
export function extractWorkitemTypeId(raw: RawBag | null | undefined): string {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return ''
  const wt = raw['workitemType']
  if (wt && typeof wt === 'object' && !Array.isArray(wt)) {
    const id = (wt as Record<string, unknown>)['id']
    if (typeof id === 'string' && id.trim()) return id.trim()
  }
  const flatId = raw['workitemTypeId']
  if (typeof flatId === 'string' && flatId.trim()) return flatId.trim()
  return ''
}

/** 写入或更新 (refId, workitemTypeId) 是否支持原生 DEPEND_ON 关系的能力缓存。 */
export function rememberYunxiaoDependOnSupport(refId: string, workitemTypeId: string, supported: boolean): void {
  dependOnSupportCache.set(refId, workitemTypeId, Boolean(supported))
}

/**
 * 探测工作项类型的原生 DEPEND_ON 矩阵能力（三态）：
 *   - 原始行不含 workitemTypeId 时返回 'allowed'（兼容精简夹具，交由既有探测链路处理）；
 *   - 命中缓存直接返回 'allowed' / 'disallowed'，0 次 HTTP 请求；
 *   - 临时 5xx 或网络异常时不污染缓存，仅在调用方提供了真实 readOp 时记录对应白名单降级日志，返回 'uncertain'。
 */
export async function probeYunxiaoDependOnCapability(
  opCtx: CtxLike | null | undefined,
  proj: ResolvedProjectRef,
  raw: RawBag | null | undefined,
  readOp?: YunxiaoGraphReadOp,
): Promise<DependOnCapabilityStatus> {
  const typeId = extractWorkitemTypeId(raw)
  if (!typeId) return 'allowed'

  const cached = dependOnSupportCache.get(proj.refId, typeId)
  if (cached !== undefined) return cached ? 'allowed' : 'disallowed'

  return dependOnSupportCache.runInFlight(proj.refId, typeId, async (): Promise<DependOnCapabilityStatus> => {
    const t0 = Date.now()
    try {
      const res = await requestWorkitemRelationTypes(
        opCtx,
        proj.organizationId,
        typeId,
        'DEPEND_ON',
        GITLAB_READ_TIMEOUT_MS,
      )
      if (res.ok) {
        const allowed = Array.isArray(res.data) && res.data.length > 0
        rememberYunxiaoDependOnSupport(proj.refId, typeId, allowed)
        return allowed ? 'allowed' : 'disallowed'
      }
      if (isRelationMatrixConstraintError(res)) {
        rememberYunxiaoDependOnSupport(proj.refId, typeId, false)
        return 'disallowed'
      }
      if (readOp) {
        emitReadDegraded(opCtx, readOp, readOp + ':transport', Date.now() - t0, classifyYunxiaoError(res).kind)
      }
      return 'uncertain'
    } catch (err: unknown) {
      if (readOp) {
        emitReadDegraded(opCtx, readOp, readOp + ':transport', Date.now() - t0, classifyYunxiaoError(err).kind)
      }
      return 'uncertain'
    }
  })
}

/** 布尔便捷入口（供写路径与依赖扫描使用：不写读降级日志，未明确判定 disallowed 时均允许尝试原生 DEPEND_ON）。 */
export async function isYunxiaoDependOnSupported(
  opCtx: CtxLike | null | undefined,
  proj: ResolvedProjectRef,
  raw: RawBag | null | undefined,
): Promise<boolean> {
  const status = await probeYunxiaoDependOnCapability(opCtx, proj, raw)
  return status !== 'disallowed'
}

/** 清空全部或指定 refId 的 DEPEND_ON 能力缓存与在途记录（供测试隔离使用）。 */
export function clearYunxiaoDependOnCapabilityCache(refId?: string): void {
  dependOnSupportCache.clear(refId)
}

export default {
  extractWorkitemTypeId,
  rememberYunxiaoDependOnSupport,
  probeYunxiaoDependOnCapability,
  isYunxiaoDependOnSupported,
  clearYunxiaoDependOnCapabilityCache,
}
