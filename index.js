/**
 * Ollama task monitor Host service (SQLite edition).
 *
 * Follows `journalctl -u ollama -f`, parses every task-relevant line into a
 * task state machine, persists to SQLite (survives code updates), keeps raw
 * journal lines per task, and serves list/detail/stats over HTTP routes.
 *
 * Pure read-only monitoring; no agent tools.
 */
import { spawn } from 'node:child_process'
import { networkInterfaces } from 'node:os'
import { join } from 'node:path'
import { Service } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import {
  openDatabase, upsertTask, insertRawLine, queryTasks, countTasks, getTask, getRawLines,
  deleteOldTasks, listExpiredTaskIds, computeStats, migrateFromBak,
} from './store.js'
import { parseLine } from './parser.js'

const ROUTE_LIST = '/api/ollama-monitor/tasks'
const ROUTE_DETAIL = '/api/ollama-monitor/task'
const ROUTE_STATS = '/api/ollama-monitor/stats'

// P0-6 (05-task 执行书 A-3): v1 列表 limit 上限（《06》通用约定）。
const V1_LIMIT_MAX = 1000
// P0-6 (05-task 执行书 A-3): v1 status 过滤参数枚举（P0-2 落地 stale 后随《06》
// 枚举扩展，本任务不处理）。
const V1_STATUS_VALUES = new Set(['running', 'completed'])

// ===== P0-1 journalctl 断连自动重连（02-task 执行书 §2.2 定稿）=====
// 重连监听挂 close 事件而非 exit：Node v26 下 spawn 失败（ENOENT/EACCES）
// 只触发 error+close、无 exit；close 全场景触发、天然单次、且在 stdio 排空后
// 触发。error 只打日志，不挂任何重连逻辑。勿改回 exit。
const RECONNECT_BASE_MS = 1000       // 退避起点 1s（指数：1s/2s/4s/…）
const RECONNECT_MAX_MS = 60_000      // 退避上限 60s
const SPAWN_FAIL_FAST_MS = 500       // spawn 后 <500ms 且 code≠0 → 本次退避直接取上限
const DOWN_RETRY_THRESHOLD = 5       // 连续重连失败 ≥5 次 → status='down'（红色警示保底）
const RECONNECT_STABLE_MS = 1000     // 新进程稳定运行 >1s → 重连成功
const GAP_WARN_MS = 300_000          // 断档 >5min 黄色警示线（client 侧同值）
const GAP_LOST_MS = 3_600_000        // 断档 >1h：历史无法补回（client 侧同值 + --since 锚定）
const SINCE_CAP_MS = 3_600_000       // --since 锚点最多回看 1h：停机超 1h 重启不补停机期
                                      // 日志——"监控从启动时刻开始"的定义使然，非 bug。
                                      // 超 1h 的部分永久丢失（不是延迟补回）。

/**
 * P0-6 (05-task 执行书 A-3-4 / 讨论书 §四.2 修正 5): Deprecation/Sunset 头集中
 * 框架。本任务恒不发送任何弃用头（R2 定死）；将来启用时先按《06》修订后格式
 * 实现——RFC 9745 要求 `Deprecation: @<unix秒>`（结构化日期），RFC 8594 要求
 * `Sunset: <HTTP-date>`。集中一处，不散落。
 */
function deprecationHeaders() {
  return {}
}

/**
 * Follows the ollama journal, maintains a task state machine in SQLite,
 * keeps raw journal lines per task, and serves snapshots over HTTP.
 */
export class OllamaMonitor extends Service {
  static inject = ['webServer']
  static Config = z.object({
    retentionDays: z.number().min(1).max(90).default(7),
    dbPath: z.string().default(''),
    // P0-2: stale 兜底阈值（分钟）。min 1 防 0 导致刚启动全标 stale；
    // max 1440 防配置笔误设成几天。Config 变化时 cordis 重建 Service 实例，无需热更新逻辑。
    staleAfterMinutes: z.number().min(1).max(1440).default(30),
  })

  constructor(ctx, config) {
    super(ctx, 'ollamaMonitor')
    this.retentionMs = config.retentionDays * 24 * 60 * 60 * 1000
    this.staleAfterMs = config.staleAfterMinutes * 60 * 1000
    this.dbPath = config.dbPath !== '' ? config.dbPath
      : join(process.env.HOME ?? '/tmp', '.dsh', 'storages', 'ollama_monitor.sqlite')

    /** In-memory task state mirror: taskId -> task record (for live view). */
    this.tasks = new Map()
    /**
     * P0-4 A-1 待匹配集合：GIN/prompt-mem 匹配只扫此 Set（taskId -> true）。
     * task-start 时加入；release 完成时移除（该任务不再被 GIN/prompt-mem
     * 匹配到）；cleanupTimer 删 DB 行时同步清理。不给任务对象加 matched
     * 语义位，改动面最小（执行书 §二 A-1 定稿、§七留痕 5）。
     */
    this.unmatched = new Set()
    /** Current busy state. */
    this.busy = false
    /** Local IPs for source classification. */
    this.localIps = this.detectLocalIps()
    /** Journal follower process. */
    this.journalProc = null
    /** Partial line buffer. */
    this.journalBuffer = ''
    /**
     * P0-1（02-task 执行书 §2.2 步骤 1）：journal 跟随生命周期状态快照。
     * 挂 /tasks 与 /stats 响应的 journal 字段（journalStateSnapshot），
     * client.js 渲染警示条。字段语义：
     *  - lastSeenTs：最后成功解析行的事件 ts（ms）。**仅用于 --since 锚点**，
     *    不参与 gap 计算（深度研究修订 #2：事件 ts 与墙钟混用，NTP 回拨算负数）。
     *  - gapStartTs/gapEndTs：断档起点 = close 事件时刻墙钟、终点 = 重连成功
     *    时刻墙钟（gap 双墙钟，执行书 §1.2 修正）。未恢复时 gapEndTs=null，
     *    进行中时长 = now - gapStartTs（snapshot 结算）。
     *  - retryCount：连续重连失败次数；≥5 → status='down'。
     *  - parseFailCount：连续解析失败行数（parse 返回事件但 ts=null 的信号，
     *    或 journal 有产出但行不匹配任何已知格式——见 processLine 口径注释）。
     *    收到成功解析行（ts 非 null）归零。>0 且 following → 'degraded' 警示。
     */
    this.journalState = {
      status: 'following',        // following | reconnecting | down | degraded
      lastSeenTs: null,           // 最后成功解析行的事件 ts（ms，仅用于 --since 锚点）
      gapStartTs: null,           // 断档起点：进程 close 时刻的墙钟（ms）
      gapEndTs: null,             // 断档终点：重连成功时刻墙钟（ms）；未恢复为 null
      gapMs: null,                // gapEndTs - gapStartTs；恢复中为 now - gapStartTs
      retryCount: 0,              // 连续重连失败次数
      parseFailCount: 0,          // 连续解析失败行数（parse 失败但 journal 有产出的信号）
    }
    /** P0-1：服务启动时刻（首次 --since 锚点的兜底起点）。 */
    this.bootTs = Date.now()
    /** P0-1：退避定时器句柄（dispose 时 clearTimeout，防 dispose 后再 spawn）。 */
    this.reconnectTimer = null
    /** P0-1：稳定运行判定定时器句柄（同 reconnectTimer，stopJournal 收口）。 */
    this.journalStableTimer = null
    /** P0-1：本次 spawn 的时刻（防风暴：spawn 后 <500ms 且 code≠0 → 退避跳 60s）。 */
    this.journalSpawnedAt = null
    /**
     * P0-1：spawn 工厂注入点（测试用：service.spawnJournal = fakeSpawn）。
     * 生产恒为 null → startJournal 用默认 spawn('journalctl', ...)。
     */
    this.spawnJournal = null
    /** Current task receiving sampler-params lines (no taskId on those lines). */
    this.currentTaskId = null
    /**
     * P0-4 A-2：本行原始日志的归属覆盖。GIN/prompt-mem 匹配成功时置为匹配
     * 到的 taskId（processLine 末尾统一消费并复位）；其余行为 null（按
     * currentTaskId 落）。匹配不到时保持 null → 无主行诚实丢弃，不落错任务。
     */
    this.rawLineTaskId = null
    /** Disposed flag. */
    this.disposed = false

    // Open SQLite and migrate old data.
    this.db = openDatabase(this.dbPath)
    this.migrateOldData()
    this.loadRecentTasks()
    // P0-2 启动收口（方案 D）：加载后立即清脏行 + 一次性 SQLite 收口窗口外脏行。
    this.startupReconcile()

    // Register HTTP routes.
    ctx.effect(() => ctx.webServer.register({
      kind: 'prefix', path: '/api/ollama-monitor',
      handler: (req, res) => this.handleRoute(req, res),
    }), 'ollama-monitor.routes')

    // Start journal follower after init.
    this.ctx.effect(() => () => { this.disposed = true; this.stopJournal() }, 'ollama-monitor.cleanup')
  }

  /** Async init: start journal following. */
  async [Service.init]() {
    this.startJournal()
    // Periodic cleanup of old tasks.
    this.cleanupTimer = setInterval(() => {
      if (this.disposed) return
      try {
        // P0-4 A-4（B2 顺手修，执行书 §二 A-4）：删 DB 行的同时把被清理任务
        // 从内存 tasks Map 与 unmatched 集合移除——此前 tasks 只进不出，
        // getMostRecentActiveTask 每次 O(n) 全量扫，长期运行劣化。
        const cutoff = Date.now() - this.retentionMs
        const expiredIds = listExpiredTaskIds(this.db, cutoff)
        deleteOldTasks(this.db, cutoff)
        for (const id of expiredIds) {
          this.tasks.delete(id)
          this.unmatched.delete(id)
        }
      } catch { /* ignore */ }
    }, 60 * 60 * 1000)
    this.ctx.effect(() => () => { clearInterval(this.cleanupTimer) }, 'ollama-monitor.cleanup-timer')

    // P0-2: 每分钟扫描 stale（方案 D 的内存通道；与 cleanupTimer 同构）。
    // 启动时已在 loadRecentTasks 后立即收口一次（见 startupReconcile），
    // 这里只负责运行期新中断的任务。
    this.staleTimer = setInterval(() => {
      if (this.disposed) return
      try { this.scanStale() } catch (e) { console.error('ollama-monitor: stale scan failed:', e?.message) }
    }, 60 * 1000)
    this.ctx.effect(() => () => { clearInterval(this.staleTimer) }, 'ollama-monitor.stale-timer')
  }

  /** Detect local IPv4 addresses. */
  detectLocalIps() {
    const ips = ['127.0.0.1', '::1']
    for (const addrs of Object.values(networkInterfaces())) {
      for (const addr of addrs ?? []) {
        if (addr.family === 'IPv4' && !addr.internal) ips.push(addr.address)
      }
    }
    return ips
  }

  /** Migrate old .bak JSON data from the storage domain into SQLite. */
  migrateOldData() {
    const bakDir = join(process.env.HOME ?? '/tmp', '.dsh', 'storages', 'ollama_monitor_tasks', 'tasks')
    try {
      const count = migrateFromBak(this.db, bakDir)
      if (count > 0) console.log(`ollama-monitor: migrated ${count} tasks from old storage`)
    } catch (error) {
      console.error('ollama-monitor: migration failed:', error?.message)
    }
  }

  /** Load recent tasks from SQLite into memory for the live view. */
  loadRecentTasks() {
    try {
      const rows = queryTasks(this.db, { limit: 200 })
      for (const row of rows) {
        this.tasks.set(row.task_id, this.rowToTask(row))
      }
      // P0-4 A-1：加载路径同步重建待匹配集合——running 的任务才可被
      // GIN/prompt-mem 匹配（completed/stale 已终态，不再接收归属）。
      for (const [taskId, t] of this.tasks) {
        if (t.status === 'running') this.unmatched.add(taskId)
      }
      // Determine busy state from running tasks.
      this.busy = [...this.tasks.values()].some(t => t.status === 'running')
    } catch (error) {
      console.error('ollama-monitor: load failed:', error?.message)
    }
  }

  /** Convert a SQLite row to a task object. */
  rowToTask(row) {
    return {
      taskId: row.task_id,
      // P0-6 (05-task 执行书 A-6 / 拍板①): v1.0 Task 字段集 41 字段，补
      // createdAt 映射（DB 列 created_ts 已存在，store.js v3）。v1 与旧路径
      // 都补——《06》Task 对象是共用规格，「只增字段不算破坏」。
      // model/endpoint 暂缺（P1-4 起返回），updated_ts 不映射（《06》只要求 createdAt）。
      createdAt: row.created_ts,
      startTs: row.start_ts,
      endTs: row.end_ts,
      status: row.status,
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
    }
  }

  /**
   * Start following the ollama journal.
   *
   * P0-1（02-task 执行书 §2.2 步骤 2）：
   *  - --since 必须用 @epoch 秒：systemd 249 实测拒绝一切 ISO 8601 变体
   *    （Failed to parse timestamp 且立即以 code 1 退出），勿改回 ISO。
   *  - 游标方案（--cursor-file/--after-cursor）已评估否决：-f 模式游标永不落盘
   *    （man：游标在进程退出时写，跟随不退出）。
   *  - 不加 -n 0：--since 与 -f 组合即「先回放历史再跟随」。首次启动语义：
   *    无 lastSeenTs 时起点取服务启动时刻（bootTs）；若启动后无任何可匹配行
   *    则回放为空，安全。勿画蛇添足加回 -n 0（会把断档补拉也砍成空）。
   *  - 锚点 = max(lastSeenTs, now-1h)：--since 最多回看 1h，停机超 1h 重启
   *    不补停机期日志——"监控从启动时刻开始"的定义使然，非 bug。
   */
  startJournal() {
    const sinceTs = this.journalState.lastSeenTs ?? this.bootTs
    const sinceArg = `@${Math.floor(Math.max(sinceTs, Date.now() - SINCE_CAP_MS) / 1000)}`
    const args = ['-u', 'ollama', '--since', sinceArg, '-f', '-o', 'short-iso', '--no-pager']
    const spawnFn = this.spawnJournal ?? ((a, o) => spawn('journalctl', a, o))
    this.journalSpawnedAt = Date.now()
    this.journalProc = spawnFn(args, { stdio: ['ignore', 'pipe', 'ignore'] })
    this.journalProc.stdout.setEncoding('utf8')
    this.journalProc.stdout.on('data', (chunk) => {
      this.journalBuffer += chunk
      const lines = this.journalBuffer.split('\n')
      this.journalBuffer = lines.pop() ?? ''
      for (const line of lines) {
        if (line.trim() !== '') this.processLine(line)
      }
      // P0-1 步骤 4：重连成功判定之二——收到首行即结算（比 1s 稳定定时器更快）。
      // 未处于断档中时 markJournalRecovered 幂等跳过。
      if (lines.length > 0) this.markJournalRecovered()
    })
    this.journalProc.on('error', (error) => {
      // P0-1：error 只打日志，不挂任何重连逻辑——重连统一走 close（步骤 3）。
      console.error('ollama-monitor: journalctl failed:', error?.message)
    })
    // P0-1 步骤 3：重连监听挂 close 而非 exit（本执行书最重要的单点修正）。
    // spawn 失败（ENOENT/EACCES）时 exit 不触发、close 全场景触发且单次。
    // 任何非 dispose 的 close 都重连，**含 code 0**（统一规则，无静默 return；
    // 可见性由 retryCount≥5 红色警示条保底）。
    this.journalProc.on('close', (code, signal) => {
      this.handleJournalClose(code, signal)
    })
    // P0-1 步骤 4 配套：重连成功判定之一——新进程稳定运行 >1s。
    // 若收到首行会先被 stdout data 路径结算（markJournalRecovered），
    // 定时器到点时若已恢复则跳过（幂等）。单一命名定时器：每次 startJournal
    // 先清旧句柄再注册，stopJournal 统一收口（防重复调用泄漏 + dispose 后误触发）。
    if (this.journalStableTimer !== null) clearTimeout(this.journalStableTimer)
    this.journalStableTimer = setTimeout(() => {
      this.journalStableTimer = null
      if (this.disposed) return
      if (this.journalState.gapStartTs !== null) this.markJournalRecovered()
    }, RECONNECT_STABLE_MS)
  }

  /**
   * P0-1 步骤 3：close 事件处理。dispose 路径不重连（disposed 标志已存在，
   * cleanup effect 先置 disposed=true 再 kill）；其余一律进入重连。
   */
  handleJournalClose(code, signal) {
    if (this.disposed) return
    // gap 起点 = close 时刻墙钟（不用事件 ts——NTP 回拨防护，深度研究修订 #2）。
    // ??= 防重复结算（正常不会重复：close 单次触发；防御性写法）。
    this.journalState.gapStartTs ??= Date.now()
    this.journalState.status = 'reconnecting'
    this.scheduleReconnect(code)
  }

  /**
   * P0-1 步骤 4：指数退避重连调度。
   * 退避 1s/2s/4s/… 上限 60s，带 ±20% 抖动：delay * (0.8 + Math.random() * 0.4)。
   * 不上 Full/Decorrelated jitter（单进程重连本地子进程，无 thundering herd，
   * 深度研究 §7）。防风暴：spawn 后 <500ms 且 code≠0（进程即死，如参数被拒、
   * 权限失败）→ 本次退避直接取 60s 上限，不从 1s 爬坡。
   * retryCount++ 后 ≥5 → status='down'（红色警示）。
   */
  scheduleReconnect(code = null) {
    this.journalState.retryCount += 1
    if (this.journalState.retryCount >= DOWN_RETRY_THRESHOLD) {
      this.journalState.status = 'down'
    }
    const backoff = Math.min(
      RECONNECT_BASE_MS * 2 ** (this.journalState.retryCount - 1),
      RECONNECT_MAX_MS,
    )
    // 防风暴：进程即死（spawn 后 <500ms 且 code≠0）→ 跳上限，不爬坡。
    // journalSpawnedAt 由 startJournal 置位；测试可注入伪造（执行书 §2.4 JR-1
    // 要求 close(code=1) 走 1s 爬坡，测试瞬时完成天然满足 <500ms，不注入则
    // 所有 close(code≠0) 都跳 60s、退避序列断言失效）。
    const diedFast = this.journalSpawnedAt !== null
      && Date.now() - this.journalSpawnedAt < SPAWN_FAIL_FAST_MS
      && code !== 0 && code !== null
    const base = diedFast ? RECONNECT_MAX_MS : backoff
    const delay = base * (0.8 + Math.random() * 0.4)
    if (this.reconnectTimer !== null) clearTimeout(this.reconnectTimer)
    // 定时器清理走 stopJournal（cleanup effect 统一收口），不在此注册 effect。
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null
      if (this.disposed) return
      this.startJournal()
    }, delay)
  }

  /**
   * P0-1 步骤 4：重连成功结算。两个触发点（幂等）：
   *  - stdout 收到首行（data 路径，见 processLine 调用处）；
   *  - 新进程稳定运行 >1s 的定时器。
   * 结算内容：status='following'、gapEndTs=now 墙钟、gapMs 结算、retryCount=0、
   * gapStartTs=null（下次断档重新起算）。
   */
  markJournalRecovered() {
    const js = this.journalState
    if (js.gapStartTs === null) return // 未处于断档中，幂等跳过
    js.gapEndTs = Date.now()
    js.gapMs = js.gapEndTs - js.gapStartTs
    js.gapStartTs = null
    js.status = 'following'
    js.retryCount = 0
  }

  /**
   * P0-1 步骤 5：journal 状态快照（挂 /tasks 与 /stats 响应）。
   * 不加 bootTs、不加新接口；P0-6 落地时字段随 v1 接口走。
   * gapMs 结算：恢复中（gapStartTs 非 null、gapEndTs null）→ now - gapStartTs；
   * 已恢复 → gapEndTs - gapStartTs；从未断档 → null。
   */
  journalStateSnapshot() {
    const js = this.journalState
    let gapMs = js.gapMs
    if (js.gapStartTs !== null && js.gapEndTs === null) gapMs = Date.now() - js.gapStartTs
    // degraded 态：journal 有产出但行解析不出 ts（格式变化信号），且当前跟随中。
    // 与真断档区分：断档是「没有行」，degraded 是「有行但读不懂」。
    let status = js.status
    if (status === 'following' && js.parseFailCount > 0) status = 'degraded'
    return {
      status,
      lastSeenTs: js.lastSeenTs,
      gapStartTs: js.gapStartTs,
      gapEndTs: js.gapEndTs,
      gapMs,
      retryCount: js.retryCount,
      parseFailCount: js.parseFailCount,
    }
  }

  /**
   * Stop the journal follower.
   * P0-1 步骤 3（深度研究 §9.3 补强，必须项）：dispose 时 cleanup effect 已先置
   * disposed=true 再 kill；kill 后必须清退避定时器与稳定定时器，否则 dispose 后
   * 定时器仍会 spawn 一次 journalctl。
   */
  stopJournal() {
    if (this.journalProc !== null) {
      try { this.journalProc.kill() } catch { /* ignore */ }
      this.journalProc = null
    }
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer)
      this.reconnectTimer = null
    }
    if (this.journalStableTimer !== null) {
      clearTimeout(this.journalStableTimer)
      this.journalStableTimer = null
    }
  }

  /** Process one journal line: update state machine + persist + store raw. */
  processLine(line) {
    const event = parseLine(line)
    // P0-1 步骤 1：lastSeenTs / parseFailCount 维护（执行书 §2.2 步骤 1）。
    // 口径：journal 有产出（本函数被调用即证明有行）但解析不出事件（event===null）
    // 或解析出事件但 ts=null（时间戳不可解析）→ parseFailCount++（连续解析失败行
    // 信号，status 快照侧呈现 'degraded'）；解析成功且 ts 非 null → lastSeenTs
    // 更新（**仅此用途**，--since 锚点，不参与 gap 计算）+ parseFailCount 归零。
    if (event !== null && event.ts !== null) {
      this.journalState.lastSeenTs = event.ts
      this.journalState.parseFailCount = 0
    } else {
      this.journalState.parseFailCount++
    }
    if (event === null) return

    // Track current task for taskId-less lines (sampler params, GIN, prompt-mem).
    if (event.taskId !== null) this.currentTaskId = event.taskId

    const task = event.taskId !== null ? this.getOrCreateTask(event.taskId) : null

    // P0-2: 每命中该任务刷新 lastEventTs（event.ts 为 null 时不刷新）。
    // 活跃任务约 3 秒一行 n_gen 持续刷新；真正中断的任务不会再有后续行。
    if (task !== null && event.ts !== null) task.lastEventTs = event.ts

    switch (event.kind) {
      case 'task-start':
        if (task) {
          task.startTs = event.ts; task.status = 'running'; task.slotId = event.data.slotId ?? null; this.busy = true
          // P0-4 A-1：新任务进入待匹配集合（GIN/prompt-mem 匹配只扫此集合）。
          this.unmatched.add(task.taskId)
        }
        break
      case 'new-prompt':
        if (task) {
          task.promptTokens = event.data.nTokens
          task.nCtxSlot = event.data.nCtxSlot
          task.nKeep = event.data.nKeep
          task.slotId = event.data.slotId ?? task.slotId
        }
        break
      case 'cache-hit':
        if (task) { task.cacheHit = true; task.cacheNPast = event.data.nPast; task.cacheSource = 'checkpoint' }
        break
      case 'cache-miss':
        if (task) { task.cacheHit = false; task.cacheNPast = 0; task.cacheSource = 'swa' }
        break
      case 'cached-tokens':
        if (task) task.cachedTokens = event.data.nTokens
        break
      case 'init-sampler':
        if (task) task.initSamplerMs = event.data.ms
        break
      case 'sampler-chain':
        if (task) task.samplerChain = event.data.chain
        break
      case 'sampler-params-line':
        // Accumulate sampler params for the current task.
        if (this.currentTaskId !== null) {
          const t = this.tasks.get(this.currentTaskId)
          if (t !== undefined) {
            t.samplerParams = t.samplerParams ? t.samplerParams + '\n' + event.data.text : event.data.text
          }
        }
        break
      case 'checkpoint-created':
        if (task) {
          task.checkpointCount = event.data.total
          task.checkpointSizeMiB = event.data.sizeMiB
        }
        break
      case 'checkpoint-erased':
      case 'checkpoint-invalidated':
        // Informational; raw lines capture these.
        break
      case 'prompt-eval':
        if (task) {
          task.prefillMs = event.data.ms
          task.prefillTokens = event.data.tokens
          task.prefillMsPerToken = event.data.msPerToken
          task.prefillTokPerSec = event.data.tokPerSec
        }
        break
      case 'eval':
        if (task) {
          task.decodeMs = event.data.ms
          task.decodeTokens = event.data.tokens
          task.decodeMsPerToken = event.data.msPerToken
          task.decodeTokPerSec = event.data.tokPerSec
        }
        break
      case 'total':
        if (task) { task.totalMs = event.data.ms; task.totalTokens = event.data.tokens }
        break
      case 'n-gen':
        if (task) { task.liveGen = event.data.nGen; task.liveTg = event.data.tg }
        break
      case 'graphs-reused':
        if (task) task.graphsReused = event.data.count
        break
      case 'graph-reallocs':
        if (task) { task.graphReallocsSame = event.data.same; task.graphReallocsChanged = event.data.changed }
        break
      case 'release':
        if (task) {
          // P0-2 stale 终态守卫（深度研究书修订 #4）：stale 是终态，任何后续事件
          // 不得翻转状态。迟到 release（含 P0-1 补拉回放）属"幽灵行"——字段补全
          // 允许（endTs 不被改写），status 不改写。
          // 适用面注记：真正无 release 的场景是"ollama 进程重启 / slot 被杀 /
          // 监控断档错过 release"三类；客户端断连（abort）ollama 仍打 release，
          // 不靠 stale（深度研究书 §4 实测）。
          if (task.status === 'stale') {
            // 只补字段（信息补全允许），不改 status、不改 endTs（终态守卫）。
            task.truncated = event.data.truncated
            task.releaseNTokens = event.data.nTokens
          } else {
            task.endTs = event.ts
            task.truncated = event.data.truncated
            task.releaseNTokens = event.data.nTokens
            task.status = 'completed'
            // P0-4 A-1（讨论书 §七.2 ① / 执行书 §二 A-1）：release 完成后清
            // currentTaskId——防 release 后到达的无主行（sampler 参数行等）
            // 落错到它名下（B1 止血）。
            // 注意：任务【不】在此移出待匹配集合——真实 journal 里 GIN 行在
            // release 之后到达（99.3% 同秒、release 先 GIN 后），若 release 即
            // 移出，单任务回归的 GIN 行将匹配不到任务、http 字段不再挂上，
            // 击穿需求方向验收口径 1「单任务回归不变」与执行书 AT-6。并发错配
            // 的防护（「最近 release 且未挂过」）属精确化批 B-1（执行书 §三），
            // 止血批不碰匹配规则本身（执行书 §二 A-6）。详见执行日志决定 3。
            if (this.currentTaskId === task.taskId) this.currentTaskId = null
            // Determine cache hit from cached tokens vs prompt tokens.
            if (task.cacheHit === null && task.cachedTokens !== null && task.promptTokens !== null && task.promptTokens > 0) {
              const ratio = task.cachedTokens / task.promptTokens
              task.cacheHit = ratio > 0.5
              task.cacheNPast = task.cacheHit ? task.cachedTokens : 0
              task.cacheSource = 'ratio'
            }
            this.checkBusy()
          }
        }
        break
      case 'idle':
        this.busy = false
        break
      case 'gin': {
        // P0-4 A-3-2：只有推理请求（inference=true）参与任务匹配；
        // GET/HEAD/非推理 POST 只落原始日志（processLine 末尾按 currentTaskId）。
        // 止血批有意保留现有 getMostRecentActiveTask 匹配（执行书 §二 A-6：
        // 只堵「落错任务 + GET 污染 + 时长吞零」，30s 窗规则替换在精确化批）。
        if (event.data.inference === true) {
          const target = this.getMostRecentActiveTask(event.ts)
          if (target !== null) {
            target.httpStatus = event.data.status
            target.httpSeconds = event.data.seconds
            target.httpIp = event.data.ip
            target.httpMethod = event.data.method
            target.httpPath = event.data.path
            target.httpLocal = this.localIps.includes(event.data.ip)
            this.persistTask(target)
            // P0-4 A-2：匹配成功的原始行按匹配结果落 task_raw（不再按
            // currentTaskId）——详情页回放完整，且并发下不串（执行书 §二 A-2）。
            this.rawLineTaskId = target.taskId
          }
        }
        break
      }
      case 'prompt-mem': {
        // P0-4 A-2：prompt-mem 行同样按匹配结果落原始行（止血批仍走
        // getMostRecentActiveTask；tokens 对齐在精确化批 B-2）。
        const target = this.getMostRecentActiveTask(event.ts)
        if (target !== null) {
          if (target.memoryMiB === null || event.data.mib > target.memoryMiB) {
            target.memoryMiB = event.data.mib
            target.memoryCheckpoints = event.data.checkpoints
            this.persistTask(target)
          }
          this.rawLineTaskId = target.taskId
        }
        break
      }
    }

    // Persist to SQLite (fire-and-forget; errors logged).
    if (task !== null) this.persistTask(task)
    // P0-4 A-2：原始行归属 = 匹配结果 ?? currentTaskId；匹配不到则不落
    // 原始行（无主行诚实丢弃，比落错好，执行书 §二 A-2）。非 GIN/prompt-mem
    // 行（sampler 参数行等）仍按 currentTaskId 落。
    const rawTaskId = this.rawLineTaskId !== null ? this.rawLineTaskId : this.currentTaskId
    if (rawTaskId !== null) {
      try { insertRawLine(this.db, rawTaskId, event.ts, line) } catch { /* ignore */ }
    }
    this.rawLineTaskId = null
  }

  /** Get or create a task record. */
  getOrCreateTask(taskId) {
    let task = this.tasks.get(taskId)
    if (task === undefined) {
      const now = Date.now()
      task = {
        taskId, startTs: 0, endTs: null, status: 'running',
        // P0-2: 初始 lastEventTs = 创建时刻（第一条事件到达时；加载路径见 rowToTask）。
        lastEventTs: now,
        promptTokens: null, cacheHit: null, cacheNPast: null, cacheSource: null,
        prefillMs: null, prefillTokens: null, prefillMsPerToken: null, prefillTokPerSec: null,
        decodeMs: null, decodeTokens: null, decodeMsPerToken: null, decodeTokPerSec: null,
        totalMs: null, totalTokens: null, truncated: null, releaseNTokens: null,
        liveGen: null, liveTg: null,
        httpStatus: null, httpSeconds: null, httpIp: null, httpMethod: null, httpPath: null, httpLocal: null,
        memoryMiB: null, memoryCheckpoints: null,
        samplerParams: null, samplerChain: null,
        checkpointCount: null, checkpointSizeMiB: null,
        graphsReused: null, graphReallocsSame: null, graphReallocsChanged: null,
        slotId: null, nCtxSlot: null, nKeep: null, initSamplerMs: null,
        cachedTokens: null,
        createdTs: now,
      }
      this.tasks.set(taskId, task)
    }
    return task
  }

  /** Get the most recent task whose start is within a time window before `ts`.
   *  GIN/prompt-mem lines arrive after release, so match by recency, not status.
   *
   *  P0-4 A-0 前提注释（执行书 §二 A-0）：GIN/prompt-mem 时间窗匹配基于
   *  NUM_PARALLEL=1（单 slot 串行）前提；本机已实证 override.conf
   *  OLLAMA_NUM_PARALLEL=1（讨论书 §二）。并发调大后必须改用精确关联
   *  （P0-4 精确化批：30s 窗「最近 release 且未挂过」+ end_ts 匹配），
   *  否则归属不可靠——密集任务下「最近开始」会指到下一个任务。
   *
   *  P0-4 A-1：匹配只扫待匹配集合 this.unmatched（task-start 加入、release
   *  完成移除、cleanup 同步清理），不再全量遍历 this.tasks。 */
  getMostRecentActiveTask(ts) {
    const windowMs = 120_000 // 2 minutes
    let mostRecent = null
    for (const taskId of this.unmatched) {
      const task = this.tasks.get(taskId)
      if (task === undefined) { this.unmatched.delete(taskId); continue }
      if (ts !== undefined && task.startTs < ts - windowMs) continue
      if (mostRecent === null || task.startTs > mostRecent.startTs) mostRecent = task
    }
    return mostRecent
  }

  /** Check if any task is still running. */
  checkBusy() {
    this.busy = [...this.tasks.values()].some(t => t.status === 'running')
  }

  /**
   * P0-2: 扫描内存中卡死的 running 任务，置 stale。
   * 判据：status === 'running' 且 now - lastEventTs > staleAfterMs（严格大于，
   * SM-2d：恰好等于阈值时不置 stale）。
   * 置 stale 后主动调一次 checkBusy（深度研究书 §6.1：修正意见书 §2.4"不动 busy"
   * 与验收 2 的矛盾——不发 idle 场景下 busy 不能残留 true）。
   * nowMs 可注入，便于测试（与 parseTimestamp(line, now) 手法一致）。
   */
  scanStale(nowMs = Date.now()) {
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
  startupReconcile(nowMs = Date.now()) {
    // 内存通道：加载进来的 running 行按 lastEventTs 收口。
    this.scanStale(nowMs)
    // SQLite 通道：收口 loadRecentTasks 200 条窗口之外的历史脏行。
    // NOT IN 防误杀"刚加载、还在跑、lastEventTs 还没刷新"的活任务（深度研究书修订 #2）。
    // end_ts 用 start_ts 近似（真实结束时间不可知，意见书 §2.2 已声明语义）。
    try {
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
      console.error('ollama-monitor: sqlite reconcile failed:', error?.message)
    }
    // 收口后归位 busy。
    this.checkBusy()
  }

  /** Persist a task to SQLite. */
  persistTask(task) {
    if (this.disposed) return
    try {
      upsertTask(this.db, {
        taskId: task.taskId,
        startTs: task.startTs,
        endTs: task.endTs,
        status: task.status,
        promptTokens: task.promptTokens,
        cacheHit: task.cacheHit === null ? null : (task.cacheHit ? 1 : 0),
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
        truncated: task.truncated === null ? null : (task.truncated ? 1 : 0),
        releaseNTokens: task.releaseNTokens,
        liveGen: task.liveGen,
        liveTg: task.liveTg,
        httpStatus: task.httpStatus,
        httpSeconds: task.httpSeconds,
        httpIp: task.httpIp,
        httpMethod: task.httpMethod,
        httpPath: task.httpPath,
        httpLocal: task.httpLocal === null ? null : (task.httpLocal ? 1 : 0),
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
        lastEventTs: task.lastEventTs,
        createdTs: task.createdTs,
      })
    } catch (error) {
      console.error('ollama-monitor: persist failed:', error?.message)
    }
  }

  /** Route dispatch. */
  handleRoute(req, res) {
    dispatchRoute(req, res, {
      db: this.db,
      busy: this.busy,
      retentionMs: this.retentionMs,
      rowToTask: (row) => this.rowToTask(row),
      // P0-1 步骤 5：journal 状态快照挂 /tasks 与 /stats 响应。
      // 函数引用（调用时求值，保证快照新鲜）；dispatchRoute 侧容忍缺省。
      journal: () => this.journalStateSnapshot(),
    })
  }
}

/**
 * P0-6 (05-task 执行书 A-2/A-3/A-4): 纯路由分发函数（形状约束：不掺 Service
 * 状态，将来原样搬进 src/host/routes.ts）。
 *
 * 前缀归一：剥前导 `/api/ollama-monitor`，再剥可选 `/v1` 段，得到 sub
 * （`/tasks`、`/task/<id>`、`/tasks/<id>`、`/stats`，或空/未知）。
 * 剥完为空或未知 → 404。
 *
 * 版本开关 `versioned`（是否剥掉了 /v1）——v1 与旧路径的差异**只允许 3 处**
 * 走这个开关（讨论书 §四.2 修正 3 实现纪律）：
 *   ① 列表响应加 `total`（A-4）；
 *   ② 参数校验（v1 严格 400 / 旧路径宽松现状）（A-3）；
 *   ③ 404 响应体（v1 `{error}` + Content-Type / 旧路径空 body）（A-3）。
 * 另有两处拍板说明的预期内差异：500 响应头补 Cache-Control（A-3-3）、
 * rowToTask 新增 createdAt（A-6，新旧都补）。除此之外 v1 无任何其他行为差异。
 */
export function dispatchRoute(req, res, deps) {
  const { db, busy, retentionMs, rowToTask } = deps
  // P0-1 步骤 5：journal 快照取数函数。deps.journal 可缺省（routes.test.js 等
  // 纯分发调用方不注入）→ 缺省时不挂 journal 字段，响应结构与旧版一致。
  const journalSnapshot = typeof deps.journal === 'function' ? deps.journal : null
  const withJournal = (body) => (journalSnapshot !== null ? { ...body, journal: journalSnapshot() } : body)
  const url = new URL(req.url, 'http://localhost')
  const send = (data) => {
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'Access-Control-Allow-Origin': '*' })
    res.end(JSON.stringify(data))
  }
  // A-3-3: 500 分支补 Cache-Control: no-store（《06》「所有响应 no-store」既有
  // 缺口，拍板说明的唯一预期内旧路径变化；不触碰响应体）。
  const sendError = (status, data) => {
    res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }).end(JSON.stringify(data))
  }
  // A-3-2: 404 响应体走版本开关——v1 带 {error} body，旧路径维持现状空 body。
  const notFound = (versioned) => {
    if (versioned) {
      res.writeHead(404, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...deprecationHeaders() })
        .end(JSON.stringify({ error: 'task not found' }))
    } else {
      res.writeHead(404).end()
    }
  }

  // A-2-1: 前缀归一。剥 /api/ollama-monitor 与可选 /v1 段。
  let rest = url.pathname
  if (rest === '/api/ollama-monitor' || rest.startsWith('/api/ollama-monitor/')) {
    rest = rest.slice('/api/ollama-monitor'.length) || '/'
  }
  let versioned = false
  if (rest === '/v1' || rest.startsWith('/v1/')) {
    versioned = true
    rest = rest.slice(3) || '/'
  }
  // 剥完为空（/v1、/v1/）→ 404。
  if (rest === '' || rest === '/') { notFound(versioned); return }

  if (rest === '/tasks') {
    // ---- 列表 ----
    // A-3-1: v1 参数校验（旧路径维持宽松现状）。
    let limit, offset, dayStart, dayEnd, status
    try {
      ;({ limit, offset, dayStart, dayEnd, status } = parseListParams(url.searchParams, versioned))
    } catch (e) {
      sendError(400, { error: e.message })
      return
    }
    try {
      const rows = queryTasks(db, { limit, offset, dayStart, dayEnd, status })
      const body = { tasks: rows.map(r => rowToTask(r)), busy, timestamp: Date.now() }
      // A-4: total 只出现在 v1（两段式：COUNT 与分页同 WHERE）。
      if (versioned) body.total = countTasks(db, { dayStart, dayEnd, status })
      // P0-1 步骤 5：journal 字段挂 /tasks 响应（v1 与旧路径都挂——《06》
      // 「只增字段不算破坏」；P0-6 落地时字段随 v1 走，不挖坑）。
      send(withJournal(body))
    } catch (error) {
      sendError(500, { error: error.message })
    }
    return
  }

  if (rest === '/stats') {
    try {
      const stats = computeStats(db, { retentionMs })
      // P0-1 步骤 5：journal 字段挂 /stats 响应（与 /tasks 同源快照）。
      send(withJournal({ ...stats, busy, timestamp: Date.now() }))
    } catch (error) {
      sendError(500, { error: error.message })
    }
    return
  }

  // A-2-3: 详情分支——单数 /task/<id> 与复数 /tasks/<id> 映射同一 handler。
  // 判定顺序保持现状语义：不放宽匹配（放宽会互相吞）。
  let taskId = null
  let idStr = null
  if (rest.startsWith('/task/')) {
    idStr = rest.slice('/task/'.length)
  } else if (rest.startsWith('/tasks/')) {
    idStr = rest.slice('/tasks/'.length)
  }
  if (idStr !== null) {
    taskId = parseInt(idStr, 10)
    if (isNaN(taskId)) { notFound(versioned); return }
    try {
      const row = getTask(db, taskId)
      if (row === null) { notFound(versioned); return }
      const raw = getRawLines(db, taskId)
      send({ task: rowToTask(row), raw: raw.map(r => ({ ts: r.ts, line: r.line })) })
    } catch (error) {
      sendError(500, { error: error.message })
    }
    return
  }

  notFound(versioned)
}

/**
 * P0-6 (05-task 执行书 A-3-1): 列表参数解析。
 * versioned=false（旧路径）：维持现状宽松行为（limit=abc → NaN 进 SQL → 500；
 * limit=-5 → 静默全表），守住验收口径 1。
 * versioned=true（v1）：严格校验——limit 非整数/NaN/负数/0 → 400；> 1000 →
 * clamp（《06》上限）；offset 非整数/NaN/负数 → 400；dayStart/dayEnd 传了但
 * 非整数 → 400；status 非 running/completed → 400（枚举随路线图扩展）。
 * 返回 { error } 形式的 400 由调用方处理；本函数抛 Error（message 即 {error} 文案）。
 */
function parseListParams(searchParams, versioned) {
  const rawLimit = searchParams.get('limit') ?? '100'
  const rawOffset = searchParams.get('offset') ?? '0'
  const rawDayStart = searchParams.get('dayStart')
  const rawDayEnd = searchParams.get('dayEnd')
  const rawStatus = searchParams.get('status')

  let limit = parseInt(rawLimit, 10)
  let offset = parseInt(rawOffset, 10)

  if (versioned) {
    if (!Number.isInteger(limit) || limit < 1) throw new Error('invalid limit')
    if (limit > V1_LIMIT_MAX) limit = V1_LIMIT_MAX
    if (!Number.isInteger(offset) || offset < 0) throw new Error('invalid offset')
  }

  const dayStart = rawDayStart !== null ? parseInt(rawDayStart, 10) : null
  const dayEnd = rawDayEnd !== null ? parseInt(rawDayEnd, 10) : null
  if (versioned) {
    if (dayStart !== null && !Number.isInteger(dayStart)) throw new Error('invalid dayStart')
    if (dayEnd !== null && !Number.isInteger(dayEnd)) throw new Error('invalid dayEnd')
    if (rawStatus !== null && !V1_STATUS_VALUES.has(rawStatus)) throw new Error('invalid status')
  }

  return { limit, offset, dayStart, dayEnd, status: rawStatus }
}

export default OllamaMonitor