/**
 * P2-3（15-task A-3/A-4，执行书 §二）：save/update 配对状态机 + cache-save 写入。
 *
 * 一次缓存更新的 journal 序列（实测 12-16/12-17 行序）：
 *   `updating prompt cache`（开始标记，不解析）
 *   → `saving prompt with length N, total state size = M MiB`（大小行）
 *   → `prompt cache save took X ms`（写盘耗时行）
 *   → `cache state: ...`（水位快照行，service 直写 cache-pool，不在本模块）
 *   → `prompt cache update took Y ms`（总耗时行）
 * save 与 update 是同一次更新的两个计时段（update 计时 = save + restore +
 * update 三步之和，差值 = restore 耗时，深度研究书 §七.3
 * server-context.cpp:1867），不是两种独立事件——本模块维护"待配对 save"
 * 与"待认领大小行"小状态（内存 Map，不落库），合并/残缺落库。
 *
 * 硬规则（执行书 §二 A-3/A-4 + 拍板 #2，注释写死防实现漂移）：
 * - 配对窗口 5s（工程折中，**别以为还能调大**）：update 行到达时若在 5s 内
 *   有未配对 save → 合并成一条 cache-save（saveMs + updateMs 都有值）；5s 内
 *   没等到 save 的 update → 单独落 {saveMs: null, updateMs}；save 行 5s 内
 *   没等到 update → 超时清理落 {saveMs, updateMs: null}。**两类残缺照落不
 *   丢弃**（讨论书 §二.2——丢弃会让慢保存的 saveMs 系统性缺失）。1s 窗口实测
 *   拆散 2.03% 真实配对（拆散的全是慢保存长尾）；5s 只压到 ~1.3%、不是消灭
 *   ——restore 慢的配对（update-save 差值大）配不上是上游数据源形态决定的。
 *   **判据用差值而不是间隔**（深度研究书 §三.4：差值 = restore 耗时）。
 * - 大小行关联（实测在 save 行**之前**到达）：大小行到达先暂存；save 行到达
 *   时从 5s 窗口内的暂存大小行认领（saveLength/saveSizeMiB 填进待配对条目）；
 *   认领不到（孤儿大小行）单独落一条只含 saveLength/saveSizeMiB 的 cache-save
 *   （saveMs/updateMs 为 null，执行书 A-4「否则单独落一条」口径）。
 * - 同秒双 state 行不在本模块处理（cache-state 行到达即由 service 直写
 *   cache-pool，各落一条、不去重；"当前水位"取后一条由查询层定）。
 * - 超时清理由 service cleanupTimer 编排（pruneTimedOut），与 12/14-task
 *   清理编排同构、不另起定时器。
 * - 写入走 insertMetric（cache-save），逐条、不进 P1-1 批量队列（12-task
 *   已定口径，量级小）。
 */
import type { DatabaseSync } from 'node:sqlite'
import { insertMetric } from './store.ts'
import type { TaskEvent, CacheSaveMetricValue } from './types.ts'

/** save/update 配对窗口（ms）。1s 窗口实测拆散 2.03% 真实配对（讨论书 §三）；
 *  5s 只压到 ~1.3%、不是消灭——restore 慢的配对配不上是数据源形态决定的。 */
export const SAVE_PAIR_WINDOW_MS = 5000

/** 待配对 save 条目（update 行到达时合并；超时清理时落残缺）。 */
interface PendingSave {
  /** save 行时刻（墙钟 ms，= metrics ts）。 */
  ts: number
  saveMs: number
  /** 认领自暂存大小行的字段（可选）。 */
  saveLength: number | null
  saveSizeMiB: number | null
}

/** 暂存大小行（saving prompt 行，等 save 行到达认领；5s 过期）。 */
interface StagedSize {
  ts: number
  saveLength: number
  saveSizeMiB: number
}

/** 状态机对外的写入动作（测试可注入收集器，不真写库）。 */
export interface CacheSaveWrites {
  insertCacheSave(ts: number, value: CacheSaveMetricValue): void
}

/**
 * save/update 配对状态机（service 持有一个实例；纯内存，不落库）。
 * 事件喂入顺序 = journal 行到达顺序（processLine 逐行）。
 */
export class CacheSaveTracker {
  /** 待配对 save（key = save 行 ts；恒 ≤1 个活跃 + 滞留到 prune 的超时条目）。 */
  private pending = new Map<number, PendingSave>()
  /** 暂存大小行（key = 大小行 ts；save 行到达认领或 5s 过期落孤儿）。 */
  private stagedSizes = new Map<number, StagedSize>()
  private writes: CacheSaveWrites

  constructor(db: DatabaseSync, writes?: CacheSaveWrites) {
    this.writes = writes ?? {
      insertCacheSave: (ts, value) => { insertMetric(db, 'cache-save', ts, value) },
    }
  }

  /**
   * 喂一行事件。返回 true = 产生了落库（合并/残缺/孤儿），false = 只更新
   * 状态（save 行开窗口、大小行暂存/认领）。ts 为 null 的行不处理（与
   * ModelLoadTracker.feed 同口径）。
   */
  feed(event: TaskEvent): boolean {
    if (event.ts === null) return false
    const ts = event.ts
    switch (event.kind) {
      case 'cache-save-time': {
        const { saveMs, updateMs } = event.data
        if (saveMs !== null) {
          // save 行到达：开 5s 待配对窗口，并从 5s 窗口内的暂存大小行认领
          // （实测大小行在 save 行之前到达；认领后暂存条目删除）。
          const size = this.claimStagedSize(ts)
          this.pending.set(ts, { ts, saveMs, saveLength: size?.saveLength ?? null, saveSizeMiB: size?.saveSizeMiB ?? null })
          return false
        }
        if (updateMs !== null) {
          // update 行到达：找 5s 窗口内（update.ts − save.ts ≤ 5s）最近的
          // 未配对 save。判据用差值而不是间隔（差值 = restore 耗时）。
          const entry = this.findPending(ts)
          if (entry !== null) {
            this.pending.delete(entry.ts)
            this.writes.insertCacheSave(entry.ts, {
              saveMs: entry.saveMs,
              updateMs,
              saveLength: entry.saveLength,
              saveSizeMiB: entry.saveSizeMiB,
            })
            return true
          }
          // 没等到 save（journal 追赶不全/慢保存拆散）：残缺照落不丢弃。
          this.writes.insertCacheSave(ts, { saveMs: null, updateMs, saveLength: null, saveSizeMiB: null })
          return true
        }
        return false
      }
      case 'cache-save-size': {
        // 大小行到达：先暂存（实测在 save 行之前到达，此刻没有可认领的
        // save 条目）；5s 内没有 save 行来认领 → 超时落孤儿 cache-save
        // （saveMs/updateMs 为 null，执行书 A-4「否则单独落一条」口径）。
        this.stagedSizes.set(ts, { ts, saveLength: event.data.saveLength, saveSizeMiB: event.data.saveSizeMiB })
        return false
      }
      default:
        return false
    }
  }

  /**
   * 超时清理：save 行到达后 SAVE_PAIR_WINDOW_MS 未等到 update → 落残缺
   * {saveMs, updateMs: null}、清 Map 条目（既不丢数据也不留残留）；暂存
   * 大小行同窗口过期 → 落孤儿 {saveMs: null, updateMs: null, saveLength,
   * saveSizeMiB}。由 service cleanupTimer 编排调用。返回是否落了条目
   * （测试断言用）。
   */
  pruneTimedOut(nowMs: number): boolean {
    let wrote = false
    for (const [ts, entry] of this.pending) {
      if (nowMs - ts > SAVE_PAIR_WINDOW_MS) {
        this.writes.insertCacheSave(ts, { saveMs: entry.saveMs, updateMs: null, saveLength: entry.saveLength, saveSizeMiB: entry.saveSizeMiB })
        this.pending.delete(ts)
        wrote = true
      }
    }
    for (const [ts, size] of this.stagedSizes) {
      if (nowMs - ts > SAVE_PAIR_WINDOW_MS) {
        this.writes.insertCacheSave(ts, { saveMs: null, updateMs: null, saveLength: size.saveLength, saveSizeMiB: size.saveSizeMiB })
        this.stagedSizes.delete(ts)
        wrote = true
      }
    }
    return wrote
  }

  /** 5s 窗口内（update.ts − save.ts ≤ 5s）最近的未配对 save 条目。 */
  private findPending(updateTs: number): PendingSave | null {
    let best: PendingSave | null = null
    for (const entry of this.pending.values()) {
      const diff = updateTs - entry.ts
      if (diff >= 0 && diff <= SAVE_PAIR_WINDOW_MS) {
        if (best === null || entry.ts > best.ts) best = entry
      }
    }
    return best
  }

  /** save 行到达时认领 5s 窗口内（save.ts − size.ts ≤ 5s）最近暂存大小行。 */
  private claimStagedSize(saveTs: number): StagedSize | null {
    let best: StagedSize | null = null
    for (const [ts, size] of this.stagedSizes) {
      const diff = saveTs - ts
      if (diff >= 0 && diff <= SAVE_PAIR_WINDOW_MS) {
        if (best === null || ts > best.ts) best = size
      }
    }
    if (best !== null) this.stagedSizes.delete(best.ts)
    return best
  }
}
