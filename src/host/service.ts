/**
 * Ollama task monitor Host service (SQLite edition).
 *
 * Follows `journalctl -u ollama -f`, parses every task-relevant line into a
 * task state machine, persists to SQLite (survives code updates), keeps raw
 * journal lines per task, and serves list/detail/stats over HTTP routes.
 *
 * Pure read-only monitoring; no agent tools.
 *
 * 迁自 index.js（07-task A-4，执行书 §二）：constructor/Service.init/
 * detectLocalIps/migrateOldData/loadRecentTasks/rowToTask/persistTask/
 * checkBusy/scanStale/startupReconcile/handleRoute 逻辑原样；processLine
 * 调用点保留（状态机入口），内部改调 applyEvent（src/state-machine.ts）。
 * journal 生命周期拆去 src/host/journal.ts（JournalFollower）。
 *
 * 不做：不引入 /v1/ 新路由（05 已落地，只搬）；prompt-mem 匹配仍走
 * getMostRecentActiveTask 止血批规则（tokens 对齐留精确化批 B-2）；不修
 * catch 吞错以外的任何行为——只把裸吞 catch 改为带前缀日志
 * （《04-开发规格书》编码规范 2「裸吞要改成带上下文日志」）。
 */
import { networkInterfaces } from 'node:os'
import { join } from 'node:path'
import { Service } from '@deepseek-ai/cordis'
import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import type { DatabaseSync } from 'node:sqlite'
import {
  openDatabase, upsertTask, insertRawLine, queryTasks,
  deleteOldTasksReturningIds, deleteOldRaw, migrateFromBak,
  insertAnomaly, ANOMALY_TASK_ID_UNATTRIBUTED,
  insertGpuSample, deleteOldGpuSamples, insertMetric,
  getCurrentTaskInstance, allocateTaskInstanceId, getTask,
} from '../store.ts'
import { parseLine } from '../parser.ts'
import { ModelLoadTracker } from '../model-load.ts'
import { CacheSaveTracker } from '../cache-save.ts'
import { applyEvent, type ApplyEventContext } from '../state-machine.ts'
import { JournalFollower, type JournalSnapshot } from './journal.ts'
import { GpuFollower, type GpuSample } from './gpu.ts'
import { dispatchRoute } from './routes.ts'
import { EventBus } from './events.ts'
import { readPackageVersion } from '../pkg-version.ts'
import type { MemoryTask, TaskEvent, TaskRecord, TaskRow, PendingSlotDecision } from '../types.ts'
import './webserver.d.ts'

// P1-6（12-task A-3，执行书 §二 A-3）：保留期拆 taskRetentionDays/rawRetentionDays。
// 三个保留期键都**不带 .default()**，默认值由 resolveRetention 映射逻辑给出
// （集中一处）：带 .default() 会让"用户没配"与"配了默认值"在解析后的 config
// 里不可区分，旧键 deprecation 判定就失效（schemastery 实测：.default(7) 会把
// 缺省的 rawRetentionDays 填成 7）。旧键 retentionDays 也不带 default：用户
// 没配时 task=30/raw=7 是"无任何配置"的自然默认，deprecation 只在用户显式配
// 了旧键且无新键时才打（执行书 §五.6：启动打一次）。
// 注意：无 .default() 的键 schemastery 类型推断为必选（ObjectT），但 cordis
// 运行时只校验用户提供的键、缺键不报错——故 OllamaConfig 类型手工标注可选
// （与运行时语义一致），测试与构造方只配旧键或只配新键都合法。
const ConfigSchema = z.object({
  retentionDays: z.number().min(1).max(90),
  taskRetentionDays: z.number().min(1).max(365),
  rawRetentionDays: z.number().min(1).max(90),
  dbPath: z.string().default(''),
  // P0-2: stale 兜底阈值（分钟）。min 1 防 0 导致刚启动全标 stale；
  // max 1440 防配置笔误设成几天。Config 变化时 cordis 重建 Service 实例，无需热更新逻辑。
  staleAfterMinutes: z.number().min(1).max(1440).default(30),
})
type OllamaConfig = {
  retentionDays?: number
  taskRetentionDays?: number
  rawRetentionDays?: number
  dbPath: string
  staleAfterMinutes: number
}

/** 保留期解析结果（天）。 */
interface ResolvedRetention {
  taskRetentionDays: number
  rawRetentionDays: number
  /** 旧键 retentionDays 被使用（存在且无新键）→ 构造时打一次 deprecation 日志。 */
  legacyUsed: boolean
}

/**
 * P1-6（12-task A-3，讨论书 §二.4 / 执行书 §五.2）：保留期映射规则，**集中
 * 一处**（不在 schema/构造/清理三处重复）：
 * - 新键存在时：taskRetentionDays、rawRetentionDays 各自生效。
 * - 旧 retentionDays 存在、新键缺失时：rawRetentionDays = retentionDays
 *   （映射）；taskRetentionDays = 30（默认，**不映射旧值**——单一保留期产物，
 *   任务明细本该留更久；用户只改一个旧键不应被悄悄改两处行为）。
 * - 都没有：task=30、raw=7（新默认）。
 * 输入用 cordis 校验后的 config（旧键超 1–90 范围已被 schema 拦下）。
 */
function resolveRetention(config: { retentionDays?: number; taskRetentionDays?: number; rawRetentionDays?: number }): ResolvedRetention {
  const task = config.taskRetentionDays
  const raw = config.rawRetentionDays
  if (task !== undefined || raw !== undefined) {
    return { taskRetentionDays: task ?? 30, rawRetentionDays: raw ?? 7, legacyUsed: false }
  }
  if (config.retentionDays !== undefined) {
    return { taskRetentionDays: 30, rawRetentionDays: config.retentionDays, legacyUsed: true }
  }
  return { taskRetentionDays: 30, rawRetentionDays: 7, legacyUsed: false }
}

/**
 * issue #12（P0-4 精确化批 B-1）：GIN HTTP 归属候选窗口（ms）。release 后
 * 30s 内到达的推理 GIN 行才参与归属匹配；B-1 定稿依据（04-task 执行书 §三）：
 * 生产回放 99.8% 配对、99.3% release 与 GIN 同秒。超出窗口的 GIN 行按无
 * 候选处理（保留未归属，不猜）。
 */
const HTTP_CANDIDATE_WINDOW_MS = 30_000

/**
 * Follows the ollama journal, maintains a task state machine in SQLite,
 * keeps raw journal lines per task, and serves snapshots over HTTP.
 */
export class OllamaMonitor extends Service {
  static inject = ['webServer']
  static Config = ConfigSchema

  /** P1-6（12-task）：任务明细保留期（ms），tasks 表清理 + stats 窗口共用。 */
  taskRetentionMs: number
  /** P1-6（12-task）：原始日志保留期（ms），task_raw 按行 ts 清理 + gpu_samples 清理共用。 */
  rawRetentionMs: number
  /**
   * P1-6 兼容保留：stats 窗口（RouteDeps.retentionMs）= taskRetentionMs
   * （computeStats 的 cutoff 走 end_ts，是任务层口径；执行书 §二 A-3
   * 「computeStats 的 retentionMs 调用点随口径改」）。保留字段名兼容既有
   * 测试注入点（retentionMs: svc.retentionMs）；新代码用 taskRetentionMs。
   */
  retentionMs: number
  staleAfterMs: number
  dbPath: string

  /**
   * In-memory task state mirror: **上游 taskId** -> 当前任务实例（issue #10）。
   * 键保持上游 id（API/SSE/前端兼容）；值的 taskInstanceId 承载内部实例 id
   * （tasks.task_id 的真实含义），ollamaTaskId 承载上游 id。同一上游 id 重启后
   * Map 条目指向新实例（旧实例行保留在 DB，见重启检测）。
   */
  tasks: Map<number, MemoryTask>
  /**
   * P0-4 A-1 待匹配集合：prompt-mem 匹配只扫此 Set（上游 taskId -> true）。
   * task-start 时加入；cleanupTimer 删 DB 行时同步清理。GIN 的 HTTP 归属
   * **不走**此集合（issue #12 起走 httpCandidates，两集合分离）。
   * issue #10：键是上游 taskId（与 tasks Map 同键空间）。
   */
  unmatched: Set<number>
  /**
   * issue #12（P0-4 精确化批 B-1）：GIN HTTP 归属候选集（**实例 id** ->
   * release 时刻 endTs）。与 unmatched 分离：release 完成时加入、匹配成功
   * 即消费、超 30s 窗淘汰、cleanupTimer 删 DB 行时同步清理。规模只随近期
   * 流量变化，不再随历史任务累积。
   * issue #10 合并：键用**实例 id**（task.taskId，与 tasks 表主键/raw/
   * anomaly 关联同口径）——tasks Map 以上游 id 为键，匹配时经 instanceUpstream
   * 反查上游 id 再查 tasks；匹配到但上游条目已指向**新实例**（同上游 id 重启
   * 换实例）→ 懒淘汰不归属，旧实例的迟到 GIN 不落到新实例名下。
   */
  httpCandidates: Map<number, number>
  /**
   * issue #10 审查修复（低风险）：**实例 id → 上游 id** 反查索引，与 tasks
   * Map 同步维护（set 时写、delete 时删）。cleanupTimer 清理被删实例时按
   * instanceId O(1) 反查上游 id 删内存条目，不再全量扫 tasks Map
   * （原 O(n×m) 反查：expiredIds 每个都线性扫一遍）。
   */
  instanceUpstream: Map<number, number>
  /** Current busy state. */
  busy = false
  /** Local IPs for source classification. */
  localIps: string[]
  /** Cordis context（Service 基类 protected ctx 的本地镜像，构造器内赋值）。 */
  private cordisCtx: Context
  /** Current task receiving sampler-params lines (no taskId on those lines). */
  currentTaskId: number | null = null
  /** Disposed flag. */
  disposed = false
  /**
   * P2-1（13-task A-5）：pending-slot 缓存（深度恒为 1，不是队列）。
   * slot-select 结论行到达只存不挂、下一条 task-start 回填进任务并清空。
   * 归属依据：selected 行在 processing task **之前**到达（讨论书 §一.3 实测，
   * 与任务 1:1 严格交替 33626/33626，深度研究书 §二）→ 精确归属。
   * 并发 >1 时多 slot 的 selected 行交错，退化为"最近一条 selected 给下一个
   * 开始的任务"、可能错配（标注在字段注释 + 《02-设计书》，UI 不体现）。
   */
  pendingSlot: PendingSlotDecision | null = null
  /**
   * P2-2（14-task A-3/A-4）：模型加载关联状态机（内存 Map、不落库）。
   * 8 类加载/显存/内存行在 processLine 独立分支喂入（不进任务状态机），
   * 完成锚到达时组装 model-load 直写 metrics；gpu/sys memory 行到达即写
   * memory metric。超时清理由 cleanupTimer 编排（pruneTimedOut）。
   */
  modelLoadTracker: ModelLoadTracker
  /**
   * P2-3（15-task A-3/A-4）：save/update 配对状态机（内存 Map、不落库）。
   * cache-save-time/cache-save-size 行在 processLine 独立分支喂入（不进任务
   * 状态机），5s 窗口合并/残缺落库直写 cache-save；cache-state 行到达即直写
   * cache-pool（不经本状态机）。超时清理由 cleanupTimer 编排（pruneTimedOut）。
   */
  cacheSaveTracker: CacheSaveTracker
  db: DatabaseSync
  bootTs: number
  private cleanupTimer: ReturnType<typeof setInterval> | null = null
  private staleTimer: ReturnType<typeof setInterval> | null = null
  /** journal 生命周期（startJournal/stopJournal/快照；02-task 重连逻辑在内）。 */
  journal: JournalFollower
  /**
   * 2026-12-16：NVIDIA 显卡持续采集（nvidia-smi dmon 跟随，仿 journal）。
   * 每条采样落 gpu_samples 表 + 更新内存镜像 latest；/gpu 路由读镜像，
   * /gpu/history 路由读表。保留期复用 cleanupTimer（与任务同 retentionMs）。
   */
  gpu: GpuFollower
  /**
   * P2-5（16-task 执行书 A-2~A-6）：SSE 事件总线——环形缓冲 + id 计数器 +
   * Set 广播 + 全局心跳。processLine 只入队 + 通知（task-start/release/
   * anomaly 三处事件源），不直接 res.write；/v1/events 路由经 RouteDeps
   * 注入（dispatchRoute）。dispose 时全清（构造器 cleanup effect）。
   */
  events: EventBus

  constructor(ctx: Context, config: OllamaConfig) {
    super(ctx, 'ollamaMonitor')
    this.cordisCtx = ctx
    // P1-6（12-task A-3）：保留期映射集中一处（resolveRetention）——新键各自
    // 生效；旧 retentionDays 映射到 raw、task 取默认 30 不映射旧值。
    const retention = resolveRetention(config)
    this.taskRetentionMs = retention.taskRetentionDays * 24 * 60 * 60 * 1000
    this.rawRetentionMs = retention.rawRetentionDays * 24 * 60 * 60 * 1000
    // 兼容字段：stats 窗口（RouteDeps.retentionMs）取任务层（taskRetentionMs）。
    // computeStats 的 cutoff 走 end_ts，是任务层口径；API 按 issue #6 保留
    // 完整保留期数据（/stats 的 days 不按面板「最近 7 天」卡截断），面板侧
    // 按今天及前 6 个自然日过滤（src/client/format.ts inRecentDays）。
    this.retentionMs = this.taskRetentionMs
    // 旧键 deprecation：启动时打一次（配置解析层，不在每小时清理里刷——
    // 深度研究书 §六.3）。cordis Config 变化时重建 Service 实例，构造即"启动"。
    if (retention.legacyUsed) {
      console.log("ollama-monitor: config key 'retentionDays' is deprecated (maps to rawRetentionDays; taskRetentionDays defaults to 30). Set taskRetentionDays/rawRetentionDays explicitly; it will be removed in two minor versions.")
    }
    this.staleAfterMs = config.staleAfterMinutes * 60 * 1000
    this.dbPath = config.dbPath !== '' ? config.dbPath
      : join(process.env.HOME ?? '/tmp', '.dsh', 'storages', 'ollama_monitor.sqlite')

    this.tasks = new Map()
    this.unmatched = new Set()
    this.httpCandidates = new Map()
    this.instanceUpstream = new Map()
    this.localIps = this.detectLocalIps()
    this.bootTs = Date.now()

    // Open SQLite and migrate old data.
    this.db = openDatabase(this.dbPath)
    // P2-2（14-task A-3）：模型加载关联状态机（依赖 db；写入走 insertMetric）。
    this.modelLoadTracker = new ModelLoadTracker(this.db)
    // P2-3（15-task A-3）：save/update 配对状态机（依赖 db；写入走 insertMetric）。
    this.cacheSaveTracker = new CacheSaveTracker(this.db)
    this.migrateOldData()
    this.loadRecentTasks()
    // P0-2 启动收口（方案 D）：加载后立即清脏行 + 一次性 SQLite 收口窗口外脏行。
    this.startupReconcile()

    // journal 生命周期对象（deps 注入 processLine/isDisposed）。
    this.journal = new JournalFollower({
      processLine: (line) => this.processLine(line),
      isDisposed: () => this.disposed,
    })
    this.journal.bootTsRef = () => this.bootTs

    // 2026-12-16：GPU 采集生命周期对象（deps 注入 onSample/isDisposed）。
    // 每条采样落库 + 更新镜像；采集间隔 1s（与 dmon -d 1 一致）。
    this.gpu = new GpuFollower({
      onSample: (sample: GpuSample) => this.persistGpuSample(sample),
      isDisposed: () => this.disposed,
    }, 1)

    // P2-5（16-task）：SSE 事件总线（环形缓冲 + 广播 + 心跳；不落库）。
    this.events = new EventBus()

    // Register HTTP routes.
    ctx.effect(() => ctx.webServer.register({
      kind: 'prefix', path: '/api/ollama-monitor',
      handler: (req, res) => this.handleRoute(req, res),
    }), 'ollama-monitor.routes')

    // Start journal follower after init.
    this.cordisCtx.effect(() => () => { this.disposed = true; this.journal.stopJournal(); this.events.dispose() }, 'ollama-monitor.cleanup')
  }

  /** Async init: start journal following. */
  async [Service.init](): Promise<void> {
    this.journal.startJournal(this.bootTs)
    // 2026-12-16：启动 GPU 采集（dmon 跟随 + 一次性元数据查询）。
    this.gpu.start()
    this.cordisCtx.effect(() => () => { this.gpu.stop() }, 'ollama-monitor.gpu-cleanup')
    // Periodic cleanup of old data.
    // P1-6（12-task A-2）：清理分表化——tasks 按 taskRetentionMs、task_raw 按
    // 行 ts（rawRetentionMs、按行删除已过期且没有关联未结束任务的原始日志，
    // 包括父任务已删除的孤儿行）、gpu_samples 随 raw 层、metrics
    // 永久保留不碰。store 只管 DB、这里只管编排（为 P1-1 留接缝）。
    // issue #1：deleteOldRaw 判据改 NOT EXISTS 未结束父任务，孤儿行可清。
    // issue #2：tasks 清理改 deleteOldTasksReturningIds 单条 DELETE RETURNING
    // （单变量绑定，大批积压不再触发 SQLite 参数上限阻断清理）。
    this.cleanupTimer = setInterval(() => {
      if (this.disposed) return
      try {
        // P1-6：task_raw 按行 ts 独立清理（过期且无未结束父任务的行才删；
        // 走 idx_task_raw_ts）。issue #1 修正：判据改为 NOT EXISTS 未结束
        // 父任务，任务行已删的孤儿行也能清掉，不再依赖调用顺序；保留
        // deleteOldRaw 先行的顺序（同轮清理语义更直白，raw 过期即走）。
        deleteOldRaw(this.db, Date.now() - this.rawRetentionMs)
        // P0-4 A-4（B2 顺手修，执行书 §二 A-4）：删 DB 行的同时把被清理任务
        // 从内存 tasks Map 与 unmatched 集合移除——此前 tasks 只进不出，
        // getMostRecentActiveTask 每次 O(n) 全量扫，长期运行劣化。
        // issue #2 + issue #10：删除+取 id+内存同步收口到 cleanupTasks，
        // 便于测试直接调用验证（定时器载体下 Service.init 不跑）。
        // issue #12：cleanupTasks 内同步清理 httpCandidates 候选集。
        this.cleanupTasks()
        // 2026-12-16：GPU 采样清理（复用 cleanupTimer，不另起定时器）。
        // P1-6 归属：随 raw 层（rawRetentionMs）——GPU 采样是短期遥测明细、
        // 与原始日志同层（见执行日志 2026-12-16 决定；执行书未涵盖此项，
        // gpu_samples 是 12-task 之后新增的表）。
        deleteOldGpuSamples(this.db, Date.now() - this.rawRetentionMs)
        // P2-2（14-task A-3）：加载关联状态机超时清理——开始锚到达后 120s
        // 未完成 → 丢弃条目、不产生事件（ollama 崩溃/加载未完成场景）。
        // 复用 cleanupTimer 不另起定时器（与 12-task 清理编排同构）；小时级
        // 粒度对 120s 窗口足够粗（丢弃只影响残缺条目的事件产出，不影响
        // 完整加载——完整加载在完成锚时已出 Map）。
        this.modelLoadTracker.pruneTimedOut(Date.now())
        // P2-3（15-task A-3）：save/update 配对状态机超时清理——save 行到达后
        // 5s 未等到 update → 落残缺 {saveMs, updateMs: null}、清 Map 条目；
        // 暂存大小行同窗口过期 → 落孤儿行。复用 cleanupTimer 不另起定时器；
        // 小时级粒度对 5s 窗口足够粗（残缺行在超时清理时才落库，配对率统计
        // 的 saveMs=null 占比不受影响——拆散配对本来就落 null）。
        this.cacheSaveTracker.pruneTimedOut(Date.now())
      } catch (error) {
        console.error('ollama-monitor: cleanup failed:', error instanceof Error ? error.message : String(error))
      }
    }, 60 * 60 * 1000)
    this.cordisCtx.effect(() => () => { if (this.cleanupTimer !== null) clearInterval(this.cleanupTimer) }, 'ollama-monitor.cleanup-timer')

    // P0-2: 每分钟扫描 stale（方案 D 的内存通道；与 cleanupTimer 同构）。
    // 启动时已在 loadRecentTasks 后立即收口一次（见 startupReconcile），
    // 这里只负责运行期新中断的任务。
    this.staleTimer = setInterval(() => {
      if (this.disposed) return
      try { this.scanStale() } catch (e) { console.error('ollama-monitor: stale scan failed:', e instanceof Error ? e.message : String(e)) }
    }, 60 * 1000)
    this.cordisCtx.effect(() => () => { if (this.staleTimer !== null) clearInterval(this.staleTimer) }, 'ollama-monitor.stale-timer')
  }

  /** Detect local IPv4 addresses. */
  detectLocalIps(): string[] {
    const ips = ['127.0.0.1', '::1']
    for (const addrs of Object.values(networkInterfaces())) {
      for (const addr of addrs ?? []) {
        if (addr.family === 'IPv4' && !addr.internal) ips.push(addr.address)
      }
    }
    return ips
  }

  /** Migrate old .bak JSON data from the storage domain into SQLite. */
  migrateOldData(): void {
    const bakDir = join(process.env.HOME ?? '/tmp', '.dsh', 'storages', 'ollama_monitor_tasks', 'tasks')
    try {
      const count = migrateFromBak(this.db, bakDir)
      if (count > 0) console.log(`ollama-monitor: migrated ${count} tasks from old storage`)
    } catch (error) {
      console.error('ollama-monitor: migration failed:', error instanceof Error ? error.message : String(error))
    }
  }

  /** Load recent tasks from SQLite into memory for the live view. */
  loadRecentTasks(): void {
    try {
      const rows = queryTasks(this.db, { limit: 200 })
      // issue #10：tasks Map 以**上游 id**为键、值指向该上游 id 的当前实例
      // （task_id 最大的行）。queryTasks 按 start_ts DESC 返回，同一上游 id 的
      // 多实例可能都在窗口内——只保留 task_id 最大者（最新生命周期）。
      const currentByUpstream = new Map<number, TaskRow>()
      for (const row of rows) {
        const up = row.ollama_task_id ?? row.task_id
        const prev = currentByUpstream.get(up)
        if (prev === undefined || row.task_id > prev.task_id) currentByUpstream.set(up, row)
      }
      for (const [upstreamId, row] of currentByUpstream) {
        const task = this.rowToTask(row)
        task.taskInstanceId = row.task_id
        this.tasks.set(upstreamId, task)
        this.indexInstance(upstreamId, row.task_id)
      }
      // P0-4 A-1：加载路径同步重建待匹配集合——running 的任务才可被
      // GIN/prompt-mem 匹配（completed/stale 已终态，不再接收归属）。
      for (const [taskId, t] of this.tasks) {
        if (t.status === 'running') this.unmatched.add(taskId)
      }
      // Determine busy state from running tasks.
      this.busy = [...this.tasks.values()].some(t => t.status === 'running')
    } catch (error) {
      console.error('ollama-monitor: load failed:', error instanceof Error ? error.message : String(error))
    }
  }

  /** Convert a SQLite row to a task object. */
  rowToTask(row: TaskRow): MemoryTask {
    return {
      // issue #10：taskId 承载**内部实例 id**（= row.task_id，与 DB 主键一致；
      // raw/anomaly/详情按此关联）。API 输出的上游 id 见 ollamaTaskId 与
      // mergeLiveProgress 的归一（API 兼容：响应 taskId 字段 = 上游 id）。
      taskId: row.task_id,
      // issue #10：上游数字 taskId（ollama 侧任务 id）。旧行未回填时 ?? task_id
      // 兜底（迁移后恒有值）。API/SSE/前端输出的 taskId 取此值。
      ollamaTaskId: row.ollama_task_id ?? row.task_id,
      // P0-6 (05-task 执行书 A-6 / 拍板①): v1.0 Task 字段集 41 字段，补
      // createdAt 映射（DB 列 created_ts 已存在，store.js v3）。v1 与旧路径
      // 都补——《06》Task 对象是共用规格，「只增字段不算破坏」。
      // model/endpoint 暂缺（P1-4 起返回），updated_ts 不映射（《06》只要求 createdAt）。
      // 注：createdAt 是 API 输出字段（ApiTask），内存对象用 createdTs 承载
      // 同源值；handleRoute 的 rowToTask 包装补 createdAt（见该处注释）。
      createdAt: row.created_ts as number,
      startTs: row.start_ts,
      endTs: row.end_ts,
      status: row.status as TaskRecord['status'],
      // P0-2: 加载路径初始 lastEventTs = row.last_event_ts；旧行该列为 NULL 时
      // 用 row.start_ts 兜底（不是加载时刻——深度研究书修订 #3：task 202041 类
      // "start_ts 很旧"的脏行若按加载时刻会算成"刚活动过"而漏判）。
      lastEventTs: row.last_event_ts ?? row.start_ts,
      promptTokens: row.prompt_tokens,
      cacheHit: row.cache_hit === null ? null : row.cache_hit === 1,
      cacheNPast: row.cache_n_past,
      cacheSource: row.cache_source,
      prefillMs: row.prefill_ms,
      prefillTokens: row.prefill_tokens,
      prefillMsPerToken: row.prefill_ms_per_token,
      prefillTokPerSec: row.prefill_tok_per_sec,
      decodeMs: row.decode_ms,
      decodeTokens: row.decode_tokens,
      decodeMsPerToken: row.decode_ms_per_token,
      decodeTokPerSec: row.decode_tok_per_sec,
      totalMs: row.total_ms,
      totalTokens: row.total_tokens,
      truncated: row.truncated === null ? null : row.truncated === 1,
      releaseNTokens: row.release_n_tokens,
      liveGen: row.live_gen,
      liveTg: row.live_tg,
      httpStatus: row.http_status,
      httpSeconds: row.http_seconds,
      httpIp: row.http_ip,
      httpMethod: row.http_method,
      httpPath: row.http_path,
      httpLocal: row.http_local === null ? null : row.http_local === 1,
      // P1-4（10-task A-3）：endpoint/model 映射（旧库无列时 row.endpoint/
      // row.model 为 undefined，?? null 归一）。
      endpoint: row.endpoint ?? null,
      model: row.model ?? null,
      memoryMiB: row.memory_mib,
      memoryCheckpoints: row.memory_checkpoints,
      samplerParams: row.sampler_params,
      checkpointCount: row.checkpoint_count,
      checkpointSizeMiB: row.checkpoint_size_mib,
      graphsReused: row.graphs_reused,
      graphReallocsSame: row.graph_reallocs_same,
      graphReallocsChanged: row.graph_reallocs_changed,
      slotId: row.slot_id,
      nCtxSlot: row.n_ctx_slot,
      nKeep: row.n_keep,
      initSamplerMs: row.init_sampler_ms,
      // P2-1（13-task A-3）：slot 三列映射（旧库无列/旧行 NULL 时 ?? null 归一，
      // 与 endpoint/model 的 P1-4 注记同例——row.endpoint 可能 undefined）。
      slotReason: row.slot_reason ?? null,
      fSim: row.f_sim ?? null,
      fKeep: row.f_keep ?? null,
      // 基线忠实迁移：rowToTask 不返回 samplerChain/cachedTokens/createdTs
      // （基线 index.js:231-283 同样不返回；这 3 个字段仅 getOrCreateTask 初始化）。
      // MemoryTask 类型要求这 3 字段存在——用 as 断言绕过（基线 JS 无类型检查，
      // rowToTask 返回对象本来就没有这 3 字段，API 输出也不含）。
    } as MemoryTask
  }

  /**
   * P1-3（09-task A-4）：把内存里的 prefill 实时进度合并进 DB 行，供 running
   * 任务的列表/详情接口显示。DB 无 live_prompt_progress 列（拍板 1.3 只存内存），
   * rowToTask 产出的对象这两个字段为 undefined；running 且内存有镜像时用内存值
   * 覆盖；completed/stale 显式置 null（验收 3「消失」语义：running 才显示，
   * 非 running 字段恒为 null，与 ApiTask 类型 `number | null` 契约一致，
   * 不让字段在响应里忽有忽无）。意见书 §7.3 定稿函数；list 与 detail 两路由共用。
   */
  mergeLiveProgress(task: MemoryTask): MemoryTask {
    // issue #10：API 输出的 taskId 取**上游 id**（前端/测试兼容；taskId 字段
    // 在 rowToTask 是实例 id，此处归一为上游 id——API 契约不变）。task 参数
    // 来自 rowToTask（ollamaTaskId=上游 id）；内存条目可能已换实例（重启
    // 检测），进度合并仍按上游 id 找当前条目。
    const upstreamId = task.ollamaTaskId ?? task.taskId
    task.taskId = upstreamId
    const mem = this.tasks.get(upstreamId)
    if (mem !== undefined && mem.status === 'running') {
      // ?? null：加载路径（loadRecentTasks→rowToTask）不产出这两字段（undefined），
      // 尚无进度行的 running 任务归一为 null，防 UI `!== null` 把 undefined 当真。
      task.livePromptProgress = mem.livePromptProgress ?? null
      task.livePromptTokPerSec = mem.livePromptTokPerSec ?? null
    } else {
      task.livePromptProgress = null
      task.livePromptTokPerSec = null
    }
    return task
  }

  /** Process one journal line: update state machine + persist + store raw. */
  processLine(line: string): void {
    const event = parseLine(line)
    // P0-1 步骤 1：lastSeenTs / parseFailCount 维护（执行书 §2.2 步骤 1）。
    // 口径：journal 有产出（本函数被调用即证明有行）但解析不出事件（event===null）
    // 或解析出事件但 ts=null（时间戳不可解析）→ parseFailCount++（连续解析失败行
    // 信号，status 快照侧呈现 'degraded'）；解析成功且 ts 非 null → lastSeenTs
    // 更新（**仅此用途**，--since 锚点，不参与 gap 计算）+ parseFailCount 归零。
    if (event !== null && event.ts !== null) {
      this.journal.state.lastSeenTs = event.ts
      this.journal.state.parseFailCount = 0
    } else {
      this.journal.state.parseFailCount++
    }
    if (event === null) return

    // P2-2（14-task A-4，执行书 §二 A-4）：模型加载/显存/内存 8 类行独立分支，
    // **不进任务状态机、不写 tasks/task_raw**——加载序列完全落在
    // getMostRecentActiveTask 的 120s 窗口内（一次加载 ~24s），误走必把加载
    // 耗时记到任务头上（讨论书 §三.9 风险具体化）。辅助 kind（开始锚/分层/
    // KV/明细/模板）只喂加载关联状态机；状态机产出的 model-load 才落库；
    // gpu-memory/sys-memory 行到达即各写一条 memory metric。
    if (
      event.kind === 'model-load-anchor' || event.kind === 'model-load-start'
      || event.kind === 'model-load-layers' || event.kind === 'kv-buffer'
      || event.kind === 'kv-detail' || event.kind === 'template-selection'
      || event.kind === 'gpu-memory' || event.kind === 'sys-memory'
    ) {
      try {
        this.modelLoadTracker.feed(event)
      } catch (error) {
        console.error('ollama-monitor: model-load metric write failed:', error instanceof Error ? error.message : String(error))
      }
      return
    }

    // P2-3（15-task A-4，执行书 §二 A-4）：缓存池/保存耗时 3 类行独立分支，
    // **不进任务状态机、不写 tasks/task_raw**——缓存行峰值每秒约 0.6 条，
    // 几乎任何时刻都有任务落在 getMostRecentActiveTask 的 120s 窗口内，
    // 误走必把缓存事件挂到最近任务头上（讨论书 §三.9）。cache-state 行到达
    // 即直写一条 cache-pool（同秒双 state 行各落一条、不去重，"当前水位"
    // 取后一条由查询层定）；cache-save-time/cache-save-size 喂配对状态机
    // （5s 窗口、残缺照落不丢弃），状态机产出才落 cache-save。
    if (
      event.kind === 'cache-state' || event.kind === 'cache-save-time'
      || event.kind === 'cache-save-size'
    ) {
      try {
        if (event.kind === 'cache-state') {
          insertMetric(this.db, 'cache-pool', event.ts!, {
            promptCount: event.data.promptCount,
            sizeMiB: event.data.sizeMiB,
            limitMiB: event.data.limitMiB,
          })
        } else {
          this.cacheSaveTracker.feed(event)
        }
      } catch (error) {
        console.error('ollama-monitor: cache metric write failed:', error instanceof Error ? error.message : String(error))
      }
      return
    }

    // Track current task for taskId-less lines (sampler params, GIN, prompt-mem).
    if (event.taskId !== null) this.currentTaskId = event.taskId

    // issue #10（任务身份）：task-start 事件做重启检测（同一上游 id 上一生命周期
    // 已结束 → 新实例）；其余事件只取/建（不触发重启检测，防迟到 GIN 等误建新实例）。
    // getOrCreateTask 第二参 eventTs 仅 task-start 传值（= 重启检测触发信号）。
    const task = event.taskId !== null
      ? this.getOrCreateTask(event.taskId, event.kind === 'task-start' ? event.ts : null)
      : null

    // issue #10（任务身份）：task-start 到达且发生了重启检测（内存条目被换成
    // 新实例）→ unmatched 集合按上游 id 维护（add 幂等，无需特殊处理；但
    // currentTaskId 若指向旧实例的上游 id 无需动——键空间是上游 id）。
    // task-start 的 SSE 发布与 unmatched 加入在下方原有逻辑（键 = 上游 id）。

    // P0-2: 每命中该任务刷新 lastEventTs（event.ts 为 null 时不刷新）。
    // 活跃任务约 3 秒一行 n_gen 持续刷新；真正中断的任务不会再有后续行。
    if (task !== null && event.ts !== null) task.lastEventTs = event.ts

    // 状态机纯函数（src/state-machine.ts）：22 个 case 分支 + stale 终态守卫
    // + P2-1 pending-slot 归属。
    const ctx: ApplyEventContext = {
      getOrCreateTask: (taskId) => this.getOrCreateTask(taskId),
      getMostRecentActiveTask: (ts) => this.getMostRecentActiveTask(ts),
      // issue #12（P0-4 精确化批 B-1）：GIN HTTP 归属候选匹配（release 候选集）。
      matchHttpCandidate: (ts, seconds) => this.matchHttpCandidate(ts, seconds),
      localIps: this.localIps,
      persistTask: (t) => this.persistTask(t),
      checkBusy: () => this.checkBusy(),
      // P2-1（13-task A-5）：pending-slot 缓存读取（service 侧持有）。
      getPendingSlot: () => this.pendingSlot,
      // issue #10（任务身份）：raw/anomaly 按**实例 id**关联（task-start 后
      // rawTaskId 取当前实例；重启检测换实例时旧实例 raw 不混入新实例）。
      // 缺省（测试注入点）回退 taskId。
      rawTaskIdOf: (t) => t.taskInstanceId ?? t.taskId,
    }
    const result = applyEvent(task, event, ctx)

    // P2-1（13-task A-5）：pending-slot 缓存消费（applyEvent 只产期望终态，
    // 缓存是 service 状态）：
    // - slot-select 行到达：写入缓存（只存不挂；孤儿 selected 被下一条覆盖、
    //   不挂任务不猜）。本行无 task、不落库。
    // - task-start 回填后：清空缓存（深度恒为 1）。
    if (event.kind === 'slot-select') {
      this.pendingSlot = result.pendingSlot
    } else if (event.kind === 'task-start' && result.slotBackfilled) {
      this.pendingSlot = null
    }

    // P0-4 A-1：task-start 只进 prompt-mem 待匹配集合（applyEvent 不碰
    // service 状态）。HTTP 归属候选在 release 完成时进 httpCandidates
    // （issue #12），task-start 不进——未结束任务的 GIN 响应尚不存在。
    // issue #10：unmatched/currentTaskId/SSE 全部用**上游 id**（task.ollamaTaskId）
    // ——键空间是上游 id，与 tasks Map 同口径；实例 id 只用于 raw/anomaly 关联
    // 与 HTTP 归属候选集（httpCandidates 键，见 release 分支）。
    if (event.kind === 'task-start' && task !== null) {
      this.unmatched.add(task.ollamaTaskId)
      this.busy = true
    }
    // P2-5（16-task 执行书 A-2）：SSE task-start 事件（E1：只带
    // taskId/startTs/slotId，不含 promptTokens——new-prompt 行在后，发出时
    // 必然没有，拍板 #1.15）。processLine 只入队 + 通知，不直接 res.write。
    // ts=null 的事件不发（与 recordAnomalies 同口径：无时间戳无法去重）。
    // issue #10：SSE taskId 输出**上游 id**（前端/测试兼容；实例 id 不进事件）。
    if (event.kind === 'task-start' && task !== null && event.ts !== null) {
      this.events.publish('task-start', {
        taskId: task.ollamaTaskId,
        startTs: task.startTs,
        slotId: task.slotId,
      }, event.ts)
    }
    // P0-4 A-1：release 完成后清 currentTaskId + checkBusy（applyEvent 不碰
    // service 状态；守卫在 applyEvent release 分支，见该文件注释）。
    // issue #10：currentTaskId 键空间是上游 id，比较/清空都用 ollamaTaskId。
    if (event.kind === 'release' && task !== null && task.status === 'completed') {
      if (this.currentTaskId === task.ollamaTaskId) this.currentTaskId = null
      this.checkBusy()
      // issue #12（P0-4 精确化批 B-1）：release 完成即进 HTTP 归属候选集
      // （taskId -> endTs）。GIN 行在 release 之后到达（99.3% 同秒），
      // 30s 窗内由 matchHttpCandidate 消费；重复 release（stale 终态守卫
      // 不拦字段补全路径）endTs 未被改写、重放同一值幂等。endTs 为空
      // （理论上不会发生，completed 必经 release 赋 endTs）时不入集。
      if (task.endTs !== null) this.httpCandidates.set(task.taskId, task.endTs)
      // P2-5（16-task 执行书 A-2）：SSE task-end 事件。totalMs/cacheHit 可空
      // 直发不做延迟攒批（拍板 #6：可空理由是"极少数缺失 + 防乱序防御"，
      // 实测 99.9%+ release 时已可用）。stale 终态守卫下迟到 release 不翻转
      // status，也不发事件（与状态机口径一致：幽灵行只补字段）。
      if (event.ts !== null) {
        this.events.publish('task-end', {
          taskId: task.ollamaTaskId,
          endTs: task.endTs,
          totalMs: task.totalMs,
          truncated: task.truncated,
          cacheHit: task.cacheHit,
        }, event.ts)
      }
    }
    // idle 归位 busy。
    if (event.kind === 'idle') this.busy = false

    // Persist to SQLite (fire-and-forget; errors logged)。
    // 现状语义（index.js:634 原样）：每个有 task 的事件都 persist 一次
    // （同步逐行写，高频日志下有性能问题，路线图 P1——07 不修）。
    // P1-3（09-task A-3）：prompt-progress 跳过 persist 与 raw 两处（本人拍板
    // 卡片 57 选 B）——进度行高频重复（峰值 14 行/秒），逐行 upsert 是写放大、
    // 无历史价值；进度只存内存，由路由层 mergeLiveProgress 合并给前端。
    const skipPersist = event.kind === 'prompt-progress'
    if (task !== null && !skipPersist) this.persistTask(task)
    // 原始行归属（issue #11，三级优先；issue #10 合并后按实例 id 落库）：
    // ① 显式 ID 行（event.taskId 非 null，如 task-start/release/eval/total）：
    //    经 instanceIdOf 解析为当前实例 id 落库。release 行自带 `task N`，
    //    而 release 完成即清 currentTaskId（P0-4 A-1，防后续无主行落错任务）
    //    ——若沿用旧链「匹配 ?? currentTaskId」，release 行会因 currentTaskId
    //    已清而变无主、被丢弃，详情缺结束证据。event.taskId 是本行自带的
    //    权威归属，优先。
    // ② 匹配成功的上下文行（GIN/prompt-mem，taskId 恒 null）：落匹配任务
    //    result.rawLineTaskId（P0-4 A-2；已是实例 id，ctx.rawTaskIdOf 转换）。
    // ③ 其余上下文行（sampler 参数行、GET 等：无显式 ID 且未匹配）：回退
    //    currentTaskId 解析的当前实例 id；为 null 则无主、诚实丢弃（不落错
    //    任务，执行书 §二 A-2）。
    // ①②互斥：带 taskId 的行不会进 GIN/prompt-mem 匹配分支，result.rawLineTaskId
    // 恒 null，两级不会同时命中。
    // P1-3：prompt-progress 同样跳过 raw（skipPersist 复用，两处都跳过）。
    // issue #10 合并（issue #11 三级链 × 实例 id 键空间）：三级都解析成
    // **实例 id** 再落 task_raw（tasks 表主键/raw/anomaly 同口径）。
    // - ① 显式 ID 行：event.taskId 是上游 id → instanceIdOf 转当前实例。
    //   重启换实例后，迟到显式行（旧实例的 release/eval 补拉等）落 DB 当前
    //   实例（= 新实例）——旧实例已结束，迟到行无法证明属于旧实例；按上游
    //   id 直落反而会把上游 id 写进新实例命名空间（恒等分配外首见即新 id）。
    // - ② 匹配结果 result.rawLineTaskId 已是实例 id（ctx.rawTaskIdOf 转换），直落。
    // - ③ currentTaskId 是上游 id（无主行归属）→ 转当前实例 id；无当前实例
    //   （任务已被清理）→ 不落（诚实丢弃）。
    let rawTaskId: number | null = event.taskId !== null
      ? this.instanceIdOf(event.taskId)
      : result.rawLineTaskId !== null
        ? result.rawLineTaskId
        : null
    if (rawTaskId === null && this.currentTaskId !== null) {
      const cur = this.tasks.get(this.currentTaskId)
      rawTaskId = cur !== undefined ? (cur.taskInstanceId ?? cur.taskId) : null
    }
    // issue #34：ts=null 的行显式跳过 raw 落库（与 recordAnomalies 的
    // `event.ts===null return` 守卫同口径）——task_raw.ts 列 NOT NULL，
    // 此前靠约束抛错被下方 catch 吞掉，原始行无声丢失；改为不依赖约束
    // 抛错，拒写时记日志（insertRawLine 内）。任务状态机/内存字段不受
    // 影响（getOrCreateTask 对 eventTs=null 有回退，SSE 发布已有 ts 守卫）。
    if (rawTaskId !== null && !skipPersist) {
      if (event.ts === null) {
        console.error('ollama-monitor: raw line skipped (ts=null):', line)
      } else {
        try { insertRawLine(this.db, rawTaskId, event.ts, line) } catch (error) {
          console.error('ollama-monitor: insertRawLine failed:', error instanceof Error ? error.message : String(error))
        }
      }
    }

    // P1-5（11-task 阶段 1.2，《06》四）：事件到达即写 anomalies（三类）。
    // 写入时机=事件到达即写（each event → one insert），不做批处理、不做
    // "release 时统一写"（三类信号到达时机不同：truncated 在 release、swa 在
    // 任务中途、5xx 在 release 之后晚到）。INSERT OR IGNORE 幂等（唯一索引
    // 去重，journal 重放条数不变）。ts=null 的事件不落（无时间戳无法去重）。
    // issue #12：传入状态机同一次匹配结果（result.rawLineTaskId）——5xx 归属
    // 与 HTTP 字段归属用同一匹配，不再二次查找。
    this.recordAnomalies(event, result.rawLineTaskId)
  }

  /**
   * P1-5：按事件类型写 anomalies（《06》四.1/四.2）。三类：
   * - truncated（fault）：release 事件 truncated=true（输出被上下文截断）。
   * - swa-reprocess（signal）：cache-miss 事件（forcing full prompt re-processing，
   *   混合线性注意力全量重算，性能/配置信号，不是任务故障）。
   * - http-5xx（fault）：GIN 事件 status ≥ 500。无归属（匹配不到任务）时
   *   task_id 写哨兵 -1（不用 NULL——SQLite 唯一索引对 NULL 不去重，《06》四.4），
   *   detail 记路径+状态码+IP+原始时长字符串；归属精度受 P0-4 时间窗匹配限制
   *   （《06》四.4 标注，不捆 P0-4 修复）。
   * detail 一句话人可读、不含敏感内容（《06》四.1）；5xx 行记原始时长字符串
   * （durationRaw），不依赖 http_seconds 数值（复合时长解析失败落 0，另案卡片 55）。
   *
   * @param rawLineTaskId 状态机同一次匹配结果（ApplyResult.rawLineTaskId）：
   *   GIN 5xx 归属与 HTTP 字段归属共用（issue #12「将同一匹配结果传给 raw
   *   和异常写入」）。非 GIN 事件恒 null。
   *   issue #10：该值是**实例 id**（state-machine 经 ctx.rawTaskIdOf 转换），
   *   anomalies 按实例关联同口径；SSE 输出需经 instanceUpstream 归一为上游 id。
   * issue #10（任务身份）：DB 写入按**实例 id**（anomalies.task_id 与 task_raw
   * 同口径，详情/异常列表按实例关联）；SSE 广播仍按**上游 id**（前端兼容）。
   */
  private recordAnomalies(event: TaskEvent, rawLineTaskId: number | null): void {
    if (event.ts === null) return
    const t = event.ts
    try {
      switch (event.kind) {
        case 'release': {
          if (event.data.truncated && event.taskId !== null) {
            const inst = this.instanceIdOf(event.taskId)
            insertAnomaly(this.db, { taskId: inst, type: 'truncated', ts: t, detail: `输出被截断（truncated=1，n_tokens=${event.data.nTokens}）` })
            // P2-5（16-task 执行书 A-2）：anomaly 事件源——在 11-task 的
            // insert 点加一行通知广播器（改动面一行，意见书 §三-8）。
            // SSE taskId 输出上游 id（前端兼容）。
            this.events.publish('anomaly', { taskId: event.taskId, type: 'truncated', detail: `输出被截断（truncated=1，n_tokens=${event.data.nTokens}）`, ts: t }, t)
          }
          break
        }
        case 'cache-miss': {
          if (event.taskId !== null) {
            const inst = this.instanceIdOf(event.taskId)
            insertAnomaly(this.db, { taskId: inst, type: 'swa-reprocess', ts: t, detail: 'SWA 全量重算（forcing full prompt re-processing，性能信号）' })
            // P2-5：anomaly 事件源（同 release 分支，一行通知）。
            this.events.publish('anomaly', { taskId: event.taskId, type: 'swa-reprocess', detail: 'SWA 全量重算（forcing full prompt re-processing，性能信号）', ts: t }, t)
          }
          break
        }
        case 'gin': {
          if (event.data.status >= 500) {
            // 归属：GIN 行无 taskId，用状态机同一次匹配结果（rawLineTaskId，
            // issue #12 起为 release 候选集匹配）——不再单独查找：匹配成功
            // 即已消费候选，二次查找只会落空或错配。非推理 5xx（inference=
            // false）不进候选匹配 → 按无归属落（与 P0-4 inference 过滤同一
            // 口径）。匹配不到 → 哨兵 -1 + detail 记路径+状态码+IP+原始时长
            // 字符串（《06》四.4 无归属 5xx 必做）。
            // issue #10：rawLineTaskId 是**实例 id**（state-machine 经
            // ctx.rawTaskIdOf 转换）——tasks Map 以上游 id 为键，经
            // instanceUpstream 反查上游 id 再取当前实例（任务已被清理时反查
            // 不到 → 无归属，同哨兵路径）。
            let target: MemoryTask | null = null
            if (rawLineTaskId !== null) {
              const upstreamId = this.instanceUpstream.get(rawLineTaskId)
              if (upstreamId !== undefined) {
                const mem = this.tasks.get(upstreamId)
                if (mem !== undefined && (mem.taskInstanceId ?? mem.taskId) === rawLineTaskId) target = mem
              }
            }
            if (target !== null) {
              // issue #10：DB 写实例 id、SSE 写上游 id。
              const inst = target.taskInstanceId ?? target.taskId
              insertAnomaly(this.db, {
                taskId: inst, type: 'http-5xx', ts: t,
                detail: `${event.data.method} ${event.data.path} ${event.data.status} ip=${event.data.ip} 时长=${event.data.durationRaw}`,
              })
              // P2-5：anomaly 事件源（http-5xx，有归属）。
              this.events.publish('anomaly', { taskId: target.ollamaTaskId, type: 'http-5xx', detail: `${event.data.method} ${event.data.path} ${event.data.status} ip=${event.data.ip} 时长=${event.data.durationRaw}`, ts: t }, t)
            } else {
              insertAnomaly(this.db, {
                taskId: ANOMALY_TASK_ID_UNATTRIBUTED, type: 'http-5xx', ts: t,
                detail: `${event.data.method} ${event.data.path} ${event.data.status} ip=${event.data.ip} 时长=${event.data.durationRaw} 未关联任务`,
              })
              // P2-5：anomaly 事件源（http-5xx，无归属——taskId 哨兵 -1 与
              // 11-task 一致，不用 null，拍板 #1）。
              this.events.publish('anomaly', { taskId: ANOMALY_TASK_ID_UNATTRIBUTED, type: 'http-5xx', detail: `${event.data.method} ${event.data.path} ${event.data.status} ip=${event.data.ip} 时长=${event.data.durationRaw} 未关联任务`, ts: t }, t)
            }
          }
          break
        }
        default:
          break
      }
    } catch (error) {
      // fire-and-forget：anomalies 写入失败不阻断主流程（与 persistTask/raw 同口径）。
      console.error('ollama-monitor: anomaly insert failed:', error instanceof Error ? error.message : String(error))
    }
  }

  /**
   * issue #10：上游 taskId → 当前实例 id（anomaly 按实例关联用）。
   * 无内存条目（任务已被清理/未加载）回退上游 id（诚实落库，宁可挂旧实例
   * 也不丢异常——与 GIN 归属「匹配不到落哨兵」同思路的宽松侧）。
   */
  private instanceIdOf(upstreamTaskId: number): number {
    const mem = this.tasks.get(upstreamTaskId)
    return mem !== undefined ? (mem.taskInstanceId ?? mem.taskId) : upstreamTaskId
  }

  /**
   * Get or create a task record.
   *
   * issue #10（任务身份）：tasks Map 以**上游 taskId**为键，值的 taskInstanceId
   * 承载内部实例 id（tasks.task_id 的真实含义）。同一上游 id 重启后不得覆盖历史：
   * - 无内存条目：查 DB 当前实例（getCurrentTaskInstance）。DB 有且**非 running**
   *   （completed/stale = 上一生命周期已结束）→ 重启检测命中，分配新实例 id
   *   （allocateTaskInstanceId = max+1）、建全新状态对象；DB 有且 running → 复用
   *   （同生命周期续跑）；DB 无 → 首见，恒等分配（实例 id = 上游 id）。
   * - 有内存条目：若条目非 running（上一生命周期已结束/置 stale）且本次是
   *   task-start 语义 → 同样重启检测（DB 当前实例非 running 才换，防重复
   *   task-start 建第三实例）；running → 直接复用。
   * 新实例字段全新（endTs/releaseNTokens/HTTP/缓存/进度不继承）。
   *
   * **重放防误判**（journal --since 追赶/断连重喂）：重放的 task-start 行 ts
   * 与已存在实例的活动时间重叠（eventTs ≤ 实例 lastEventTs）——视为同一生命
   * 周期的重复行，复用旧实例（幂等：状态机重复赋值同值、anomaly 唯一索引去重），
   * 不新建实例。真正的重启是 ollama 重载后的新时刻（eventTs > lastEventTs）。
   */
  getOrCreateTask(taskId: number, eventTs: number | null = null): MemoryTask {
    const existing = this.tasks.get(taskId)
    if (existing !== undefined) {
      // running 条目：同生命周期续跑，直接复用（重复 task-start 不新建实例）。
      if (existing.status === 'running') return existing
      // 非 running 条目：仅当本次是 task-start（eventTs 有值且调用方显式传入）
      // 才做重启检测；其余事件（迟到 GIN 等）仍复用旧对象补字段（幽灵行语义）。
      if (eventTs === null) return existing
      return this.restartOrReuse(taskId, existing, eventTs)
    }
    // 无内存条目：查 DB 当前实例。
    const cur = getCurrentTaskInstance(this.db, taskId)
    if (cur !== null && cur.status !== 'running') {
      // 重放防误判：task-start 的 ts 不晚于旧实例最后活动 → 重放，复用旧实例。
      if (eventTs !== null && eventTs <= (cur.last_event_ts ?? cur.start_ts)) {
        const task = this.rowToTask(cur)
        task.taskInstanceId = cur.task_id
        task.ollamaTaskId = cur.ollama_task_id ?? cur.task_id
        this.tasks.set(taskId, task)
        this.indexInstance(taskId, cur.task_id)
        return task
      }
      // DB 有上一生命周期且已结束 → 重启检测命中：新实例（fresh=false，max+1）。
      return this.createInstance(taskId, eventTs ?? Date.now(), false)
    }
    if (cur !== null) {
      // DB 有 running 实例（监控重启后加载路径漏接）→ 复用 DB 行。
      const task = this.rowToTask(cur)
      task.taskInstanceId = cur.task_id
      task.ollamaTaskId = cur.ollama_task_id ?? cur.task_id
      this.tasks.set(taskId, task)
      this.indexInstance(taskId, cur.task_id)
      return task
    }
    // 首见：恒等分配（实例 id = 上游 id，fresh=true）。
    return this.createInstance(taskId, eventTs ?? Date.now(), true)
  }

  /**
   * issue #10：内存条目非 running 时的重启检测。DB 当前实例（= 内存条目的持久化
   * 形态）非 running → 分配新实例；否则复用内存条目（防重复 task-start 建第三
   * 实例——DB 已是 running 说明同生命周期还在跑）。
   * 重放防误判同 getOrCreateTask：eventTs ≤ 实例最后活动 → 重放，复用旧实例。
   */
  private restartOrReuse(taskId: number, existing: MemoryTask, eventTs: number): MemoryTask {
    const cur = getCurrentTaskInstance(this.db, taskId)
    if (cur !== null && cur.status === 'running') {
      // DB 仍 running：内存条目状态滞后（如 scanStale 未及落库），复用内存条目。
      return existing
    }
    // 重放防误判：task-start ts 不晚于旧实例最后活动 → 重放，复用旧实例。
    if (cur !== null && eventTs <= (cur.last_event_ts ?? cur.start_ts)) {
      return existing
    }
    // DB 无行或已结束 → 新实例（fresh=false，max+1）。
    return this.createInstance(taskId, eventTs, false)
  }

  /**
   * issue #10：新建一个任务实例（全新状态）。实例 id 分配：
   * - `fresh=true`（首见，DB 无该上游 id 的任何行）：恒等分配（实例 id = 上游 id），
   *   兼容既有单生命周期行为与测试；
   * - `fresh=false`（重启检测命中，DB 已有该上游 id 的旧实例）：取
   *   max(task_id)+1 分配新实例 id（allocateTaskInstanceId）。
   * 内存 Map 以 taskId（上游 id）为键 set；taskInstanceId 承载实例 id。
   *
   * issue #32（恒等分配冲突回退）：fresh 恒等分配前查冲突——上游 id 撞上了历史
   * 重启实例分配的 task_id（重启 max+1 与首见恒等共用 task_id 主键、互不校验，
   * 上游计数器 later 走到已分配数字时该 id 行无本上游 id → 判首见，upsertTask
   * 走 ON CONFLICT 静默覆盖旧任务行、旧数据丢失）→ 回退 allocateTaskInstanceId
   * 取 max+1。占用者（旧实例行及其 task_raw）原样保留，经其自己的上游 id
   * 详情路径仍可达。
   */
  private createInstance(taskId: number, now: number, fresh: boolean): MemoryTask {
    // 实例 id：首见恒等；重启命中取 max+1。
    let instanceId = fresh ? taskId : allocateTaskInstanceId(this.db)
    if (fresh) {
      // issue #32：首见恒等分配前查冲突——task_id 已被**其他上游 id** 的实例
      // 占用（历史重启 max+1 分配）时不能恒等覆盖（upsertTask ON CONFLICT 会
      // 静默改写旧行、旧数据丢失）→ 回退 allocateTaskInstanceId 取 max+1。
      // 占用行无本上游 id 的实例（否则 getOrCreateTask 已先查到、不会走到首见），
      // 旧行与它的 task_raw 都原样保留，详情按占用者上游 id 仍可达。
      const occupant = getTask(this.db, instanceId)
      if (occupant !== null && (occupant.ollama_task_id ?? occupant.task_id) !== taskId) {
        console.log(`ollama-monitor: instance id ${instanceId} (upstream ${taskId}) collides with an existing task of upstream ${occupant.ollama_task_id ?? occupant.task_id}; allocating max+1 instead (issue #32)`)
        instanceId = allocateTaskInstanceId(this.db)
      }
    }
    const task: MemoryTask = {
      taskId: instanceId,
      startTs: 0, endTs: null, status: 'running',
      // P0-2: 初始 lastEventTs = 创建时刻（第一条事件到达时；加载路径见 rowToTask）。
      lastEventTs: now,
      promptTokens: null, cacheHit: null, cacheNPast: null, cacheSource: null,
      prefillMs: null, prefillTokens: null, prefillMsPerToken: null, prefillTokPerSec: null,
      decodeMs: null, decodeTokens: null, decodeMsPerToken: null, decodeTokPerSec: null,
      totalMs: null, totalTokens: null, truncated: null, releaseNTokens: null,
      liveGen: null, liveTg: null,
      // P1-3（09-task A-3）：prefill 实时进度，仅内存字段（与 liveGen/liveTg 并列；
      // DB 无列、persistTask 不写、schema 不升版，拍板 1.3）。
      livePromptProgress: null, livePromptTokPerSec: null,
      httpStatus: null, httpSeconds: null, httpIp: null, httpMethod: null, httpPath: null, httpLocal: null,
      // P1-4（10-task A-2/A-3）：endpoint 占位 null（GIN 行到达后由状态机
      // 赋值，空串转 null）；model 占位恒 null（P2-2 起填充）。
      endpoint: null, model: null,
      memoryMiB: null, memoryCheckpoints: null,
      samplerParams: null, samplerChain: null,
      checkpointCount: null, checkpointSizeMiB: null,
      graphsReused: null, graphReallocsSame: null, graphReallocsChanged: null,
      slotId: null, nCtxSlot: null, nKeep: null, initSamplerMs: null,
      // P2-1（13-task A-3）：slot 选择三字段初始化 null（pending-slot 回填前
      // 与旧任务同为 null；task-start 无前置 selected 时保持 null 不猜，SM-9）。
      slotReason: null, fSim: null, fKeep: null,
      cachedTokens: null,
      createdTs: now,
      // issue #10：实例身份字段。
      taskInstanceId: instanceId,
      ollamaTaskId: taskId,
    }
    this.tasks.set(taskId, task)
    this.indexInstance(taskId, instanceId)
    return task
  }

  /**
   * issue #12（P0-4 精确化批 B-1，04-task 执行书 §三 B-1）：GIN HTTP 归属
   * 候选匹配。候选集 httpCandidates 在 release 完成时加入（**实例 id** ->
   * endTs），只从"近期 release 且尚未挂 HTTP 字段"的任务里选：
   * - 30s 窗（HTTP_CANDIDATE_WINDOW_MS，B-1 定稿）：按 end_ts 匹配，不按
   *   start_ts——GIN 行在 release 之后到达，长推理（分钟级）的 GIN 距开始
   *   可达数分钟，旧规则（start_ts 120s 窗）把"release 仅 1 秒前"的任务排除，
   *   生产实证 http_status 长期 NULL（issue #12 复现：3m1s 请求丢归属）。
   * - 匹配成功即消费（从候选集删除）：一个任务只挂一次 HTTP 字段，重复 GIN
   *   不覆盖旧值；候选集规模随近期流量、不随历史任务累积。
   * - 多候选时按 GIN 时长核对：|seconds*1000 − (endTs − startTs)| 差值最小
   *   者胜，唯一最小才消费；打平保留未归属（不猜）。seconds ≤ 0（复合时长
   *   解析失败）时退化为最近 endTs（B-1 的近因兜底）。
   * - 懒淘汰：超过窗口、任务已不在内存、已挂过 HTTP 字段的候选随手清掉。
   * issue #10 合并：候选集键是**实例 id**（task.taskId）——tasks Map 以上游
   *   id 为键，经 instanceUpstream 反查上游 id 再查 tasks；候选实例与上游
   *   当前实例不一致（同上游 id 重启换实例）→ 懒淘汰，旧实例的迟到 GIN
   *   不落到新实例名下。
   */
  matchHttpCandidate(ts: number | null, seconds: number): MemoryTask | null {
    if (ts === null) return null
    const now = ts
    // 懒淘汰 + 收集存活候选（一次遍历完成，不另起定时器）。
    const live: { task: MemoryTask; endTs: number }[] = []
    for (const [id, endTs] of this.httpCandidates) {
      if (now - endTs > HTTP_CANDIDATE_WINDOW_MS) { this.httpCandidates.delete(id); continue }
      // issue #10：键是实例 id——反查上游 id 再查 tasks Map；条目已不是
      // 该实例（任务被清理/重启换实例）→ 候选作废。
      const upstreamId = this.instanceUpstream.get(id)
      const task = upstreamId !== undefined ? this.tasks.get(upstreamId) : undefined
      if (task === undefined || task.taskId !== id || task.httpStatus !== null) { this.httpCandidates.delete(id); continue }
      live.push({ task, endTs })
    }
    if (live.length === 0) return null
    if (live.length === 1) {
      this.httpCandidates.delete(live[0]!.task.taskId)
      return live[0]!.task
    }
    // 多候选：时长核对。seconds ≤ 0（parser 复合时长解析失败落 0）无法核对，
    // 退化为最近 endTs（B-1 近因兜底，与止血批语义同向）。
    let pick: { task: MemoryTask; endTs: number } | null = null
    if (seconds <= 0) {
      for (const c of live) if (pick === null || c.endTs > pick.endTs) pick = c
    } else {
      const durationMs = seconds * 1000
      let best: { task: MemoryTask; endTs: number } | null = null
      let bestDiff = Number.POSITIVE_INFINITY
      let tie = false
      for (const c of live) {
        const startTs = c.task.startTs
        if (startTs === null) continue
        const diff = Math.abs(durationMs - (c.endTs - startTs))
        if (diff < bestDiff) { bestDiff = diff; best = c; tie = false }
        else if (diff === bestDiff) tie = true
      }
      // 歧义（时长核对打平）保留未归属：不消费候选，宁缺勿错。
      if (best !== null && !tie) pick = best
    }
    if (pick === null) return null
    this.httpCandidates.delete(pick.task.taskId)
    return pick.task
  }

  /**
   * issue #10 审查修复（低风险）：维护实例 id → 上游 id 反查索引（与
   * tasks Map 同步）。重启换实例时同一上游 id 的旧索引项被新实例覆盖
   * （Map.set 同键覆盖）——cleanup 反查只关心当前实例，旧实例行不在内存、
   * 本就不该被 cleanup 删条目，覆盖语义正确。
   */
  private indexInstance(upstreamId: number, instanceId: number): void {
    this.instanceUpstream.set(instanceId, upstreamId)
  }

  /**
   * tasks 层保留期清理（cleanupTimer 编排的 tasks 分支，抽成方法供测试直调）：
   * - issue #2：删除+取 id 合并为一条 DELETE RETURNING
   *   （deleteOldTasksReturningIds，单变量绑定、行数无上限；旧
   *   listExpiredTaskIds→deleteOldTasks 两次全量扫描消除，且旧形态在
   *   大批积压时抛 too many SQL variables 阻断清理）。
   * - issue #10：返回的 task_id 是**实例 id**（tasks 表主键）——内存 tasks
   *   Map 以上游 id 为键，经 instanceUpstream 反查索引 O(1) 取上游 id 再删；
   *   被删的是旧实例（非当前）时索引反查不到（索引只指当前实例），跳过。
   * - issue #12：被清理实例的 HTTP 归属候选（httpCandidates 同键）同步删除；
   *   另做窗口兜底淘汰——超过 30s 窗的候选不再可能被匹配到（matchHttpCandidate
   *   到达时也会逐条懒淘汰），这里把长期无 GIN 到达的残留一并清掉，候选
   *   规模恒随近期流量、不随历史累积。
   * 返回被删实例 id 列表（测试/观测用）。
   */
  cleanupTasks(): number[] {
    const taskCutoff = Date.now() - this.taskRetentionMs
    const expiredIds = deleteOldTasksReturningIds(this.db, taskCutoff)
    for (const instanceId of expiredIds) {
      this.httpCandidates.delete(instanceId)
      const upstreamId = this.instanceUpstream.get(instanceId)
      if (upstreamId !== undefined) {
        this.tasks.delete(upstreamId)
        this.unmatched.delete(upstreamId)
        this.instanceUpstream.delete(instanceId)
      }
    }
    // issue #12：窗口兜底淘汰（长期无 GIN 到达的残留候选）。
    for (const [id, endTs] of this.httpCandidates) {
      if (Date.now() - endTs > HTTP_CANDIDATE_WINDOW_MS) this.httpCandidates.delete(id)
    }
    return expiredIds
  }

  /** Get the most recent task whose start is within a time window before `ts`.
   *  GIN/prompt-mem lines arrive after release, so match by recency, not status.
   *
   *
   * issue #12 起 GIN 的 HTTP 归属**不再走这里**（改走 matchHttpCandidate
   * 的 release 候选集），本方法只服务 prompt-mem 行；其 tokens 对齐/指针
   * 首现去重在精确化批 B-2。
   *
   *  P0-4 A-0 前提注释（执行书 §二 A-0）：时间窗匹配基于 NUM_PARALLEL=1
   *  （单 slot 串行）前提；本机已实证 override.conf OLLAMA_NUM_PARALLEL=1
   *  （讨论书 §二）。并发调大后 prompt-mem 匹配同样需精确化（B-2），否则
   *  密集任务下「最近开始」会指到下一个任务。 */
  getMostRecentActiveTask(ts: number | null): MemoryTask | null {
    const windowMs = 120_000 // 2 minutes
    let mostRecent: MemoryTask | null = null
    for (const taskId of this.unmatched) {
      const task = this.tasks.get(taskId)
      if (task === undefined) { this.unmatched.delete(taskId); continue }
      // 基线忠实迁移：JS 的 null 在比较中强制转 0（null < X → 0 < X），
      // TS strict 需显式 ?? 0 保持同一运行时行为（startTs/ts 均可为 null）。
      if ((task.startTs ?? 0) < (ts ?? 0) - windowMs) continue
      if (mostRecent === null || (task.startTs ?? 0) > (mostRecent.startTs ?? 0)) mostRecent = task
    }
    return mostRecent
  }

  /** Check if any task is still running. */
  checkBusy(): void {
    this.busy = [...this.tasks.values()].some(t => t.status === 'running')
  }

  /**
   * 2026-12-16：一条 GPU 采样落库（GpuFollower.onSample 回调）。
   * fire-and-forget：落库失败只打日志不阻断采集（与 persistTask/raw 同口径）。
   * 内存镜像 latest 由 GpuFollower 自己维护（路由即时读），这里只写表。
   */
  persistGpuSample(sample: GpuSample): void {
    if (this.disposed) return
    try {
      insertGpuSample(this.db, sample)
    } catch (error) {
      console.error('ollama-monitor: gpu sample persist failed:', error instanceof Error ? error.message : String(error))
    }
  }

  /**
   * P0-2: 扫描内存中卡死的 running 任务，置 stale。
   * 判据：status === 'running' 且 now - lastEventTs > staleAfterMs（严格大于，
   * SM-2d：恰好等于阈值时不置 stale）。
   * 置 stale 后主动调一次 checkBusy（深度研究书 §6.1：修正意见书 §2.4"不动 busy"
   * 与验收 2 的矛盾——不发 idle 场景下 busy 不能残留 true）。
   * nowMs 可注入，便于测试（与 parseTimestamp(line, now) 手法一致）。
   */
  scanStale(nowMs: number = Date.now()): boolean {
    let changed = false
    for (const task of this.tasks.values()) {
      if (task.status !== 'running') continue
      if (nowMs - task.lastEventTs > this.staleAfterMs) {
        task.status = 'stale'
        // endTs = lastEventTs（最后可观测活动时间；真实结束时间不可知，意见书 §2.2）。
        task.endTs = task.lastEventTs
        changed = true
        this.persistTask(task)
      }
    }
    // 置 stale 后归位 busy（checkBusy 只认 running，自然把 busy 压回）。
    if (changed) this.checkBusy()
    return changed
  }

  /**
   * P0-2 启动收口（方案 D，讨论书 §六定稿）：
   * ① loadRecentTasks 后立即跑一次 scanStale（不等 1 分钟定时器），把加载进来的
   *    脏行当场清掉；② SQLite 一次性收口窗口外脏行（只跑一次，不是每分钟）。
   * 活的保留并复活 busy、脏的置 stale；不采用"不复活 busy"（讨论书 §3.2 风险 2）。
   */
  startupReconcile(nowMs: number = Date.now()): void {
    // 内存通道：加载进来的 running 行按 lastEventTs 收口。
    this.scanStale(nowMs)
    // SQLite 通道：收口 loadRecentTasks 200 条窗口之外的历史脏行。
    // NOT IN 防误杀"刚加载、还在跑、lastEventTs 还没刷新"的活任务（深度研究书修订 #2）。
    // end_ts 用 start_ts 近似（真实结束时间不可知，意见书 §2.2 已声明语义）。
    try {
      // issue #10：liveIds 取**实例 id**（task.taskId = 实例 id，与 DB task_id
      // 同口径；NOT IN 防误杀的是内存里还活着的实例行）。
      const liveIds = [...this.tasks.values()]
        .filter(t => t.status === 'running')
        .map(t => t.taskId)
      const cutoff = nowMs - this.staleAfterMs
      const params = [nowMs, cutoff, ...liveIds]
      const placeholders = liveIds.length > 0 ? liveIds.map(() => '?').join(',') : 'NULL'
      const sql = liveIds.length > 0
        ? `UPDATE tasks SET status='stale', end_ts=start_ts, updated_ts=? WHERE status='running' AND end_ts IS NULL AND start_ts < ? AND task_id NOT IN (${placeholders})`
        : `UPDATE tasks SET status='stale', end_ts=start_ts, updated_ts=? WHERE status='running' AND end_ts IS NULL AND start_ts < ?`
      const info = this.db.prepare(sql).run(...params)
      if (info.changes > 0) console.log(`ollama-monitor: sqlite reconcile marked ${info.changes} stale task(s)`)
    } catch (error) {
      console.error('ollama-monitor: sqlite reconcile failed:', error instanceof Error ? error.message : String(error))
    }
    // 收口后归位 busy。
    this.checkBusy()
  }

  /** Persist a task to SQLite. */
  persistTask(task: MemoryTask): void {
    if (this.disposed) return
    try {
      upsertTask(this.db, {
        // issue #10：taskId = 内部实例 id（tasks.task_id）；ollamaTaskId =
        // 上游 id（ollama_task_id 列）；sourceSession = 本监控进程 bootTs。
        taskId: task.taskId,
        ollamaTaskId: task.ollamaTaskId ?? task.taskId,
        sourceSession: this.bootTs,
        startTs: task.startTs,
        endTs: task.endTs,
        status: task.status,
        promptTokens: task.promptTokens,
        cacheHit: task.cacheHit,
        cacheNPast: task.cacheNPast,
        cacheSource: task.cacheSource,
        prefillMs: task.prefillMs,
        prefillTokens: task.prefillTokens,
        prefillMsPerToken: task.prefillMsPerToken,
        prefillTokPerSec: task.prefillTokPerSec,
        decodeMs: task.decodeMs,
        decodeTokens: task.decodeTokens,
        decodeMsPerToken: task.decodeMsPerToken,
        decodeTokPerSec: task.decodeTokPerSec,
        totalMs: task.totalMs,
        totalTokens: task.totalTokens,
        truncated: task.truncated,
        releaseNTokens: task.releaseNTokens,
        liveGen: task.liveGen,
        liveTg: task.liveTg,
        httpStatus: task.httpStatus,
        httpSeconds: task.httpSeconds,
        httpIp: task.httpIp,
        httpMethod: task.httpMethod,
        httpPath: task.httpPath,
        httpLocal: task.httpLocal,
        // P1-4（10-task A-3）：endpoint/model 写库（model 恒 null 占位）。
        endpoint: task.endpoint,
        model: task.model,
        memoryMiB: task.memoryMiB,
        memoryCheckpoints: task.memoryCheckpoints,
        samplerParams: task.samplerParams,
        checkpointCount: task.checkpointCount,
        checkpointSizeMiB: task.checkpointSizeMiB,
        graphsReused: task.graphsReused,
        graphReallocsSame: task.graphReallocsSame,
        graphReallocsChanged: task.graphReallocsChanged,
        slotId: task.slotId,
        nCtxSlot: task.nCtxSlot,
        nKeep: task.nKeep,
        initSamplerMs: task.initSamplerMs,
        // P2-1（13-task A-3）：slot 三列落库（pending-slot 回填的结论字段；
        // upsertTask COALESCE 语义——null 不覆盖已有值）。
        slotReason: task.slotReason,
        fSim: task.fSim,
        fKeep: task.fKeep,
        lastEventTs: task.lastEventTs,
        createdTs: task.createdTs,
      })
    } catch (error) {
      console.error('ollama-monitor: persist failed:', error instanceof Error ? error.message : String(error))
    }
  }

  /** Route dispatch. */
  handleRoute(req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse): void {
    dispatchRoute(req, res, {
      db: this.db,
      busy: this.busy,
      retentionMs: this.retentionMs,
      // P0-6 (05-task 执行书 A-6 / 拍板①): v1.0 Task 字段集 41 字段，补
      // createdAt 映射（DB 列 created_ts 已存在，store.js v3）。v1 与旧路径
      // 都补——《06》Task 对象是共用规格，「只增字段不算破坏」。
      // model/endpoint 暂缺（P1-4 起返回），updated_ts 不映射（《06》只要求 createdAt）。
      // P1-3（09-task A-4）：mergeLiveProgress 把内存 prefill 进度合并进 DB 行
      // （running 任务才覆盖）；list 与 detail 共用此 rowToTask dep，口径一致。
      rowToTask: (row) => this.mergeLiveProgress({ ...this.rowToTask(row), createdAt: row.created_ts }),
      // P0-1 步骤 5：journal 状态快照挂 /tasks 与 /stats 响应。
      // 函数引用（调用时求值，保证快照新鲜）；dispatchRoute 侧容忍缺省。
      journal: () => this.journal.journalStateSnapshot(),
      // 2026-12-16：GPU 采集快照挂 /gpu 响应（state + latest 镜像 + meta）。
      // 函数引用（调用时求值）；latest/meta 是 Map，转数组给 JSON。
      gpu: () => ({
        state: this.gpu.state,
        latest: [...this.gpu.latest.values()],
        meta: [...this.gpu.meta.values()],
      }),
      // P2-2（14-task A-6 / 拍板 #2）：当前驻留快照——host 代理 ollama 官方
      // GET /api/ps（一次调用、快照非时序、不存 metrics、不轮询时序）。
      // ollama 不可达（非本机/服务停）→ { available: false } 不报错（执行书
      // 步骤 6.3：卡片显示"驻留信息不可用"）。
      ps: () => this.fetchPsSnapshot(),
      // P2-5（16-task 执行书 A-1）：SSE 事件总线注入（/v1/events 路由）。
      // 函数引用语义同 journal/gpu——dispatchRoute 侧容忍缺省（501）。
      events: this.events,
      // issue #29：目标实例版本（/v1/version 路由）。报**部署版本**
      // （本包 package.json version，随构建产物走）——不是客户端 checkout
      // 版本；读不到显式 unknown（《agent-ops》约束：无法得知必须标未知）。
      version: () => ({ version: readPackageVersion(), commit: null }),
    })
  }

  /**
   * P2-2（14-task A-6 / 拍板 #2）：ollama 官方 /api/ps 代理（同步包装）。
   * 返回 { available, models }——ollama 不在本机跑/服务停/超时 → available:false。
   * 字段透传 ollama 原样（name/size_vram/expires_at/context_length，官方 API
   * 文档 docs.ollama.com/api/ps）；client 只读这四个字段。
   */
  async fetchPsSnapshot(): Promise<{ available: boolean; models: unknown[] }> {
    try {
      const ctrl = new AbortController()
      const timer = setTimeout(() => ctrl.abort(), 3000)
      try {
        const res = await fetch('http://127.0.0.1:11434/api/ps', { signal: ctrl.signal })
        if (!res.ok) return { available: false, models: [] }
        const body = await res.json() as { models?: unknown[] }
        return { available: true, models: Array.isArray(body.models) ? body.models : [] }
      } finally {
        clearTimeout(timer)
      }
    } catch {
      return { available: false, models: [] }
    }
  }

  // ===== journal 委托入口（02-task P0-1 测试注入点保留；JR 测试迁移零改写）=====
  // 字段/方法全部转发到 this.journal（JournalFollower），service 不重复持有状态。

  /** P0-1：spawn 工厂注入点（测试用：service.spawnJournal = fakeSpawn）。 */
  get spawnJournal(): JournalFollower['spawnJournal'] { return this.journal.spawnJournal }
  set spawnJournal(fn: JournalFollower['spawnJournal']) { this.journal.spawnJournal = fn }

  /** P0-1：本次 spawn 的时刻（测试可注入伪造，JR-1 防风暴调和）。 */
  get journalSpawnedAt(): number | null { return this.journal.journalSpawnedAt }
  set journalSpawnedAt(ts: number | null) { this.journal.journalSpawnedAt = ts }

  /** journal 跟随进程（测试读 journalProc.emit 模拟 close/error）。 */
  get journalProc(): JournalFollower['proc'] { return this.journal.proc }

  /** P0-1：journal 状态快照（测试直接读字段断言）。 */
  get journalState(): JournalFollower['state'] { return this.journal.state }

  /** P0-1：启动 journal 跟随（Service.init 调用；测试显式调用）。 */
  startJournal(): void { this.journal.startJournal(this.bootTs) }

  /** P0-1：停止 journal 跟随（cleanup effect 调用；测试收口）。 */
  stopJournal(): void { this.journal.stopJournal() }

  /** P0-1：重连成功结算（幂等；测试等价直接调用验证）。 */
  markJournalRecovered(): void { this.journal.markJournalRecovered() }

  /** P0-1 步骤 5：journal 状态快照（挂 /tasks 与 /stats 响应）。 */
  journalStateSnapshot(): JournalSnapshot { return this.journal.journalStateSnapshot() }
}

export { dispatchRoute } from './routes.ts'
export type { JournalSnapshot }