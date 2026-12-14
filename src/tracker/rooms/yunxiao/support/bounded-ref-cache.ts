/**
 * src/tracker/rooms/yunxiao/support/bounded-ref-cache.ts —— 云效房间共用的按 (refId, itemId) 分区有上限 LRU 缓存容器。
 *
 * 设计目的：
 *   工作项详情缓存（detail-cache）与关系矩阵能力缓存（relation-capability）共用同一套
 *   「大小写不敏感复合键 + 有上限 LRU 淘汰 + 按工作区前缀清理」机制，集中在此避免两份副本漂移。
 */

export class BoundedRefCache<V> {
  private readonly maxEntries: number
  private readonly store = new Map<string, V>()
  private readonly inFlight = new Map<string, Promise<unknown>>()

  constructor(maxEntries: number) {
    this.maxEntries = Math.max(1, Math.floor(maxEntries))
  }

  /** 将 (refId, itemId) 规范化为大小写不敏感复合键；任意一端为空时返回空串。 */
  makeKey(refId: string, itemId: string): string {
    const r = String(refId || '').trim().toLowerCase()
    const id = String(itemId || '').trim().toLowerCase()
    if (!r || !id) return ''
    return r + '::' + id
  }

  /** 在途复用：同一 (refId, itemId) 的并发异步加载合并为单次执行，结束后自动清理在途登记。 */
  runInFlight<R>(refId: string, itemId: string, loader: () => Promise<R>): Promise<R> {
    const key = this.makeKey(refId, itemId)
    if (!key) return loader()
    const pending = this.inFlight.get(key)
    if (pending) return pending as Promise<R>
    let task: Promise<R> | undefined
    task = (async (): Promise<R> => {
      try {
        return await loader()
      } finally {
        if (this.inFlight.get(key) === task) this.inFlight.delete(key)
      }
    })()
    this.inFlight.set(key, task)
    return task
  }

  /** 读取条目并刷新其最近使用顺序；未命中或键非法时返回 undefined。 */
  get(refId: string, itemId: string): V | undefined {
    const key = this.makeKey(refId, itemId)
    if (!key) return undefined
    if (!this.store.has(key)) return undefined
    const value = this.store.get(key) as V
    this.store.delete(key)
    this.store.set(key, value)
    return value
  }

  /** 写入或更新条目；达到上限时淘汰最久未命中的条目。 */
  set(refId: string, itemId: string, value: V): void {
    const key = this.makeKey(refId, itemId)
    if (!key) return
    if (this.store.has(key)) {
      this.store.delete(key)
    } else if (this.store.size >= this.maxEntries) {
      const oldestKey = this.store.keys().next().value
      if (oldestKey !== undefined) this.store.delete(oldestKey)
    }
    this.store.set(key, value)
  }

  /** 主动移除单条缓存。 */
  delete(refId: string, itemId: string): void {
    const key = this.makeKey(refId, itemId)
    if (key) this.store.delete(key)
  }

  /** 清空全部缓存与在途表，或仅清空指定工作区 refId 下的缓存与在途条目。 */
  clear(refId?: string): void {
    if (!refId) {
      this.store.clear()
      this.inFlight.clear()
      return
    }
    const prefix = String(refId).trim().toLowerCase() + '::'
    for (const key of Array.from(this.store.keys())) {
      if (key.startsWith(prefix)) this.store.delete(key)
    }
    for (const key of Array.from(this.inFlight.keys())) {
      if (key.startsWith(prefix)) this.inFlight.delete(key)
    }
  }
}

export default { BoundedRefCache }
