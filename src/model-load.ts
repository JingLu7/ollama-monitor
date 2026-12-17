/**
 * P2-2（14-task A-3/A-4，执行书 §二）：模型加载关联状态机 + metrics 写入。
 *
 * 一次加载 = 开始锚（loading model tensors）→ 分层行（offloaded A/B）→
 * KV 双行 + 明细行 → 模板行（模型名）→ 完成锚（llama-server started，双打）。
 * 本模块维护"进行中加载"小状态（内存 Map，不落库），完成锚到达时组装
 * model-load 事件并直写 metrics；gpu-memory/sys-memory 行到达即各写一条
 * memory metric（采样点 = 行到达时刻）。
 *
 * 硬规则（执行书 §二 A-3/A-4 + 讨论书 §五修正清单，注释写死防实现漂移）：
 * - 完成锚去重：距上一条完成锚 <5s 且期间无新开始锚 → 合并取后一条
 *   durationMs，不产生新事件（双打根因 = 调度器重载确认路径再次进入等待
 *   循环，llama_server.go:1471 单处打印，不是日志 bug；实测双打间隔
 *   20~30ms、相邻加载最小间隔 28s，5s 窗口两边余量都大）。
 * - KV 双行：主 KV = 双行最大值（K+V，V>0）、indexerKvMiB = 较小值
 *   （indexer QSA K-only 缓存，llama_memory_hybrid_idx 创建）、**求和排除**
 *   （求和虚高 25% 且两 buffer 物理分开无意义；深度研究书 §二.4）。
 *   max/min 区分对打印顺序鲁棒（顺序颠倒反例单测钉死）。
 * - 模型名唯一来源 = template-selection 行，存裸名（parser 已去前缀）。
 * - 超时清理：开始锚到达后 120s 未完成 → 丢弃条目、不产生事件（覆盖最长
 *   加载 24.9s 的约 5 倍；ollama 崩溃/加载未完成场景）。
 * - 两种残缺都不猜：有完成锚无开始锚（journal 追赶不全）→ 仍落库、缺字段
 *   留 null；有开始锚无完成锚（加载未完成）→ 丢弃。
 * - gpuFreeMiB/sysFreeMiB 冗余进加载事件：来源 = 同一次加载决策内到达的
 *   gpu/system memory 行（实测在开始锚之前、同一决策内打印，故取"最近一次
 *   采样"——决策内两行几乎同时到达、跨决策间隔分钟级，不会跨决策取错）。
 * - 辅助 kind（开始锚/分层/KV/明细/模板）**不直接写 metrics**——只喂本
 *   状态机；状态机产出的 model-load 才落库（执行书 §二 A-4）。
 */
import type { DatabaseSync } from 'node:sqlite'
import { insertMetric, updateMetricValue } from './store.ts'
import type { TaskEvent, ModelLoadMetricValue, MemoryMetricValue } from './types.ts'

/** 完成锚去重窗口（ms）。实测双打间隔 20~30ms、相邻加载最小间隔 28s。 */
export const LOAD_DEDUP_WINDOW_MS = 5000
/** 开始锚超时清理窗口（ms）。实测最长加载 24.9s，取约 5 倍。 */
export const LOAD_TIMEOUT_MS = 120_000

/** 进行中加载的关联字段（完成锚到达时组装 model-load value）。 */
interface PendingLoad {
  /** 开始锚时刻（墙钟 ms）。null = 无开始锚（journal 追赶不全）。 */
  startTs: number | null
  layers: { gpu: number; total: number } | null
  /** KV 双行收集：max = 主 KV、min = indexer（求和排除）。 */
  kvMax: number | null
  kvMin: number | null
  /** 主 KV 明细行（KV 双行中较大者对应的明细）的 cells/layers。 */
  kvCells: number | null
  kvLayers: number | null
  /** 模型名（template-selection 行，裸名）。 */
  model: string | null
  /** 同一次加载决策内最近一次 gpu/system memory 采样的 free（冗余字段）。 */
  gpuFreeMiB: number | null
  sysFreeMiB: number | null
  /** 本条目是否见过开始锚（区分"有开始锚无完成锚"与"无开始锚有完成锚"）。 */
  hasStart: boolean
}

/** 最近一次 gpu/system memory 采样（跨加载保留，供冗余字段与 memory 行取用）。 */
interface LastMemorySample {
  gpuFreeMiB: number | null
  sysFreeMiB: number | null
  sysTotalMiB: number | null
  sysFreeSwapMiB: number | null
}

/** 状态机对外的写入动作（测试可注入收集器，不真写库）。 */
export interface ModelLoadWrites {
  insertModelLoad(ts: number, value: ModelLoadMetricValue): void
  insertMemory(ts: number, value: MemoryMetricValue): void
  /** 双打合并：更新已落库的 model-load value（取后一条 durationMs）。 */
  updateModelLoad(ts: number, value: ModelLoadMetricValue): void
}

/**
 * 模型加载关联状态机（service 持有一个实例；纯内存，不落库）。
 * 事件喂入顺序 = journal 行到达顺序（processLine 逐行）。
 */
export class ModelLoadTracker {
  /** 进行中加载（key = 条目序号，恒 ≤1 个活跃：一次加载序列完整后才来下一个）。 */
  private pending: PendingLoad | null = null
  /** 上一条完成锚时刻（去重窗口用）。 */
  private lastAnchorTs: number | null = null
  /** 自上一条完成锚以来到达的开始锚数（去重第二条件：期间无新开始锚）。 */
  private startsSinceAnchor = 0
  /** 双打合并中的事件（第一条锚已落库，后一条锚到达时替换其 durationMs）。 */
  private mergedEvent: { ts: number; value: ModelLoadMetricValue } | null = null
  /** 最近一次 gpu/system memory 采样（冗余字段来源）。 */
  private lastMemory: LastMemorySample = { gpuFreeMiB: null, sysFreeMiB: null, sysTotalMiB: null, sysFreeSwapMiB: null }
  /** 注入的写入动作（默认直写 DB；测试注入收集器）。 */
  private writes: ModelLoadWrites

  constructor(db: DatabaseSync, writes?: ModelLoadWrites) {
    this.writes = writes ?? {
      insertModelLoad: (ts, value) => { insertMetric(db, 'model-load', ts, value) },
      insertMemory: (ts, value) => { insertMetric(db, 'memory', ts, value) },
      updateModelLoad: (ts, value) => { updateMetricValue(db, 'model-load', ts, value) },
    }
  }

  /**
   * 喂一个 P2-2 kind 的事件。返回 true = 本事件产生了 metrics 写入
   * （model-load 或 memory）；false = 只喂状态机或丢弃。
   * ts 为 null 的事件（时间戳不可解析）：不产事件、不落库（与 anomalies
   * ts=null 不落同口径），但 gpu/sys 采样镜像不更新（无时间戳无法定位）。
   */
  feed(event: TaskEvent): boolean {
    if (event.ts === null) return false
    const ts = event.ts
    switch (event.kind) {
      case 'model-load-start': {
        // 新加载开始：上一条未完成条目（有开始锚无完成锚）丢弃不产生事件。
        // 正常路径上一条已在完成锚时出 Map；这里是超时/崩溃后的兜底。
        this.startsSinceAnchor++
        this.pending = { startTs: ts, layers: null, kvMax: null, kvMin: null, kvCells: null, kvLayers: null, model: null, gpuFreeMiB: null, sysFreeMiB: null, hasStart: true }
        return false
      }
      case 'model-load-layers': {
        if (this.pending !== null) this.pending.layers = { gpu: event.data.gpu, total: event.data.total }
        return false
      }
      case 'kv-buffer': {
        // KV 双行：max/min 收集（主 KV = max、indexer = min；求和排除）。
        if (this.pending !== null) {
          const mib = event.data.mib
          this.pending.kvMax = this.pending.kvMax === null ? mib : Math.max(this.pending.kvMax, mib)
          this.pending.kvMin = this.pending.kvMin === null ? mib : Math.min(this.pending.kvMin, mib)
        }
        return false
      }
      case 'kv-detail': {
        // 明细行：cells/layers 取主 KV 明细行（与 kvMax 同值的那条）。
        // 顺序鲁棒：按 mib 与 kvMax 比对认领；kvMax 未到时先暂存、
        // 下一个 kv-buffer/kv-detail 到达时认领（简化：明细行总紧跟对应
        // CUDA0 行，实测同毫秒打印，llama-kv-cache.cpp:280/287 配对打印）。
        if (this.pending !== null) {
          const d = event.data
          if (this.pending.kvMax === null || d.mib === this.pending.kvMax) {
            this.pending.kvCells = d.cells
            this.pending.kvLayers = d.layers
          }
        }
        return false
      }
      case 'template-selection': {
        if (this.pending !== null) this.pending.model = event.data.model
        return false
      }
      case 'model-load-anchor': {
        // 完成锚：去重判定 + 组装 + 落库 + 出 Map。
        // 去重两条件（执行书 §二 A-2/拍板 #3）：距上一条完成锚 <5s **且**
        // 期间无新开始锚（startsSinceAnchor==0）。实测双打间隔 20~30ms、
        // 相邻加载最小间隔 28s——两条件在真实数据上都远离边界。
        // 注意：第一条锚落库后 pending 已出 Map，故第二条锚进来时 pending
        // 为 null——去重判定不能依赖 pending 存在（那是"无开始锚"孤儿场景
        // 的误判来源）；startsSinceAnchor 计数才是"期间无新开始锚"的可靠
        // 判据（开始锚到达即 ++，落库后归零重计）。
        const isDup = this.lastAnchorTs !== null
          && ts - this.lastAnchorTs < LOAD_DEDUP_WINDOW_MS
          && this.startsSinceAnchor === 0
        if (isDup && this.mergedEvent !== null) {
          // 同一加载的第二条 started：合并取后一条 durationMs（执行书 §五.3
          // 拍板 #3：后一条数值略大、更接近真实完成时刻）。第一条锚已落库
          // （事件尽早可见），这里 UPDATE 已落库行的 value——ts 不变（完成
          // 锚以第一条时刻为准，第二条只更新 durationMs）。
          // 注意 model 字段：template-selection 行实测在双打**之间**到达
          // （12-16 journal 实证），第一条锚落库时 model 还是 null——这里
          // 用当前 pending（双打之间未出 Map 的条目）补上 model。
          const p = this.pending
          const value = { ...this.mergedEvent.value, durationMs: event.data.durationMs }
          if (value.model === null && p !== null) value.model = p.model
          this.mergedEvent.value = value
          this.writes.updateModelLoad(this.mergedEvent.ts, value)
          this.lastAnchorTs = ts
          return false
        }
        // 新加载的完成锚（或无开始锚的孤儿完成锚）。
        const p = this.pending
        const value: ModelLoadMetricValue = {
          durationMs: event.data.durationMs,
          model: p?.model ?? null,
          layersOffloaded: p?.layers ?? null,
          kvBufferMiB: p?.kvMax ?? null,
          indexerKvMiB: p?.kvMin ?? null,
          kvCells: p?.kvCells ?? null,
          kvLayers: p?.kvLayers ?? null,
          gpuFreeMiB: p?.gpuFreeMiB ?? this.lastMemory.gpuFreeMiB,
          sysFreeMiB: p?.sysFreeMiB ?? this.lastMemory.sysFreeMiB,
        }
        this.writes.insertModelLoad(ts, value)
        this.lastAnchorTs = ts
        this.startsSinceAnchor = 0
        // 双打合并窗口：pending **不出 Map**——template-selection 行实测在
        // 双打之间到达（12-16 journal 实证），第二条锚还要用它补 model。
        // 新开始锚到达时覆盖（上面 model-load-start 分支）、超时清理时丢弃
        // （pruneTimedOut 判 startTs）、下次完成锚落库时被整体替换。
        this.mergedEvent = { ts, value }
        return true
      }
      case 'gpu-memory': {
        // 行到达即采样：写一条 memory metric（gpu 字段齐、sys 字段取最近镜像）。
        this.lastMemory = { ...this.lastMemory, gpuFreeMiB: event.data.freeMiB }
        // 冗余字段：同一次加载决策内的采样供加载事件用（决策内 gpu 行在
        // 开始锚之前到达，见文件头注释）。
        if (this.pending !== null) this.pending.gpuFreeMiB = event.data.freeMiB
        const value: MemoryMetricValue = {
          gpuAvailableMiB: event.data.availableMiB,
          gpuFreeMiB: event.data.freeMiB,
          gpuMinimumMiB: event.data.minimumMiB,
          gpuOverheadMiB: event.data.overheadMiB,
          sysTotalMiB: this.lastMemory.sysTotalMiB ?? null,
          sysFreeMiB: this.lastMemory.sysFreeMiB,
          sysFreeSwapMiB: this.lastMemory.sysFreeSwapMiB ?? null,
        }
        this.writes.insertMemory(ts, value)
        return true
      }
      case 'sys-memory': {
        // 行到达即采样：写一条 memory metric（sys 字段齐、gpu 字段取最近镜像）。
        // 实测 sys 行与 gpu 行同毫秒到达（sched.go load() 内连续打印）。
        this.lastMemory = {
          gpuFreeMiB: this.lastMemory.gpuFreeMiB,
          sysFreeMiB: event.data.freeMiB,
          sysTotalMiB: event.data.totalMiB,
          sysFreeSwapMiB: event.data.freeSwapMiB,
        }
        if (this.pending !== null) this.pending.sysFreeMiB = event.data.freeMiB
        const value: MemoryMetricValue = {
          gpuAvailableMiB: null,
          gpuFreeMiB: null,
          gpuMinimumMiB: null,
          gpuOverheadMiB: null,
          sysTotalMiB: event.data.totalMiB,
          sysFreeMiB: event.data.freeMiB,
          sysFreeSwapMiB: event.data.freeSwapMiB,
        }
        this.writes.insertMemory(ts, value)
        return true
      }
      default:
        return false
    }
  }

  /**
   * 超时清理：开始锚到达后 LOAD_TIMEOUT_MS 未完成 → 丢弃条目、不产生事件。
   * 由 service 的 cleanupTimer 编排调用（与 12-task 清理同构，不另起定时器）。
   * 返回是否丢弃了条目（测试断言用）。
   */
  pruneTimedOut(nowMs: number): boolean {
    if (this.pending !== null && this.pending.startTs !== null && nowMs - this.pending.startTs > LOAD_TIMEOUT_MS) {
      this.pending = null
      return true
    }
    return false
  }
}
