/**
 * journal 跟随（07-task A-4，执行书 §二）：startJournal/stopJournal/journalBuffer
 * 拆出（index.js 现状原样，02-task P0-1 重连逻辑连修复一起搬——执行日志 07:05
 * 决定「02/08 已落地的修复连修复一起搬」）。
 *
 * startJournal 抽成可替换接口（《05-测试书》测试数据卫生：集成测试不真启动
 * journalctl）：spawn 工厂经 service.spawnJournal 注入（现状默认值不变，
 * 生产恒 null → spawn('journalctl', ...)）。
 *
 * issue #13（日志重连）两件事在本文件落地：
 *  - 半行缓冲按 spawn 隔离：buffer 是 startJournal 的闭包局部变量，进程 close
 *    即随闭包丢弃，断掉时的残缺尾行不与新进程首行拼成伪完整行——残缺片段由
 *    新进程 --since 补读重新送达完整行（补读恢复）。
 *  - 重连回放去重：--since 锚点 = lastSeenTs 向下取整到秒，锚点秒内已消费过的
 *    行会被再次送达。重叠窗口 = [sinceArg 秒首, 上一进程 lastSeenTs]，窗口内按
 *    「整行原文」（`-o short-iso-precise` 行首即微秒级精确时间戳，整行相等 ⇔
 *    精确时间 + 原文都相等）为键，比「本 spawn 到达序号」与「累计已消费次数」：
 *    序号 ≤ 已消费次数 → 重放丢弃；否则放行并累计。窗口外（ts 晚于 prevLastSeenTs
 *    或无时间戳）一律放行。去重闸门在 processLine 之前（状态机、落库、SSE 副作用
 *    都碰不到被丢弃的行）。同秒同文本的两条合法消息：首进程各放行各累计，重连
 *    回放时按累计次数全部判重，净效果每条恰好消费一次（issue 原文要求）。
 */
import { spawn } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import { parseTimestamp } from '../parser.ts'

// ===== P0-1 journalctl 断连自动重连（02-task 执行书 §2.2 定稿）=====
// 重连监听挂 close 事件而非 exit：Node v26 下 spawn 失败（ENOENT/EACCES）
// 只触发 error+close、无 exit；close 全场景触发、天然单次、且在 stdio 排空后
// 触发。error 只打日志，不挂任何重连逻辑。勿改回 exit。
const RECONNECT_BASE_MS = 1000       // 退避起点 1s（指数：1s/2s/4s/…）
const RECONNECT_MAX_MS = 60_000      // 退避上限 60s
const SPAWN_FAIL_FAST_MS = 500       // spawn 后 <500ms 且 code≠0 → 本次退避直接取上限
const DOWN_RETRY_THRESHOLD = 5       // 连续重连失败 ≥5 次 → status='down'（红色警示保底）
const RECONNECT_STABLE_MS = 1000     // 新进程稳定运行 >1s → 重连成功
const SINCE_CAP_MS = 3_600_000       // --since 锚点最多回看 1h：停机超 1h 重启不补停机期
                                     // 日志——"监控从启动时刻开始"的定义使然，非 bug。
                                     // 超 1h 的部分永久丢失（不是延迟补回）。
// issue #13：回放去重账本（replayConsumed）的摊销裁剪阈值。键数超此值时按当前
// 锚点秒清一次早于锚点的键（这些键永远不会再被重放）。512 是宽裕值：1h 断档内
// 重叠窗口的行数远到不了这个量级，正常跟随更到不了。
const REPLAY_LEDGER_TRIM_THRESHOLD = 512

/** journal 状态快照（挂 /tasks 与 /stats 响应；client 警示条）。 */
export interface JournalState {
  status: 'following' | 'reconnecting' | 'down' | 'degraded'
  /** 最后成功解析行的事件 ts（ms，仅用于 --since 锚点）。 */
  lastSeenTs: number | null
  /** 断档起点：进程 close 时刻的墙钟（ms）。 */
  gapStartTs: number | null
  /** 断档终点：重连成功时刻墙钟（ms）；未恢复为 null。 */
  gapEndTs: number | null
  /** gapEndTs - gapStartTs；恢复中为 now - gapStartTs。 */
  gapMs: number | null
  /** 连续重连失败次数。 */
  retryCount: number
  /** 连续解析失败行数（parse 失败但 journal 有产出的信号）。 */
  parseFailCount: number
}

/** journal 快照（journalStateSnapshot 输出，client 消费）。 */
export interface JournalSnapshot {
  status: JournalState['status']
  lastSeenTs: number | null
  gapStartTs: number | null
  gapEndTs: number | null
  gapMs: number | null
  retryCount: number
  parseFailCount: number
}

/** spawn 工厂接口（测试注入点：service.spawnJournal）。 */
export type SpawnFn = (args: string[], options: { stdio: [string, string, string] }) => ChildProcess

/**
 * journal 生命周期管理：host service 持有一个实例（this.journal），
 * service 的 processLine/快照/清理经此对象收口。
 */
export class JournalFollower {
  /**
   * P0-1（02-task 执行书 §2.2 步骤 1）：journal 跟随生命周期状态快照。
   * 字段语义见 JournalState 接口注释（index.js:95-107 原样）。
   */
  readonly state: JournalState = {
    status: 'following',        // following | reconnecting | down | degraded
    lastSeenTs: null,           // 最后成功解析行的事件 ts（ms，仅用于 --since 锚点）
    gapStartTs: null,           // 断档起点：进程 close 时刻的墙钟（ms）
    gapEndTs: null,             // 断档终点：重连成功时刻墙钟（ms）；未恢复为 null
    gapMs: null,                // gapEndTs - gapStartTs；恢复中为 now - gapStartTs
    retryCount: 0,              // 连续重连失败次数
    parseFailCount: 0,          // 连续解析失败行数（parse 失败但 journal 有产出的信号）
  }
  /** 本次 spawn 的时刻（防风暴：spawn 后 <500ms 且 code≠0 → 退避跳 60s）。 */
  journalSpawnedAt: number | null = null
  /**
   * P0-1：spawn 工厂注入点（测试用：service.spawnJournal = fakeSpawn）。
   * 生产恒为 null → startJournal 用默认 spawn('journalctl', ...)。
   */
  spawnJournal: SpawnFn | null = null
  /** Journal follower process. */
  proc: ChildProcess | null = null
  /** P0-1：退避定时器句柄（stopJournal 时 clearTimeout，防 dispose 后再 spawn）。 */
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null
  /** P0-1：稳定运行判定定时器句柄（同 reconnectTimer，stopJournal 收口）。 */
  private stableTimer: ReturnType<typeof setTimeout> | null = null
  /**
   * issue #13：重连回放去重的「已消费次数」账本（跨 spawn 存活）。
   * key = journal 原文整行（`-o short-iso-precise` 行首即微秒级精确时间戳，
   * 整行相等 ⇔ 精确时间 + 原文都相等）；value = { ts, count }：ts 供下次
   * spawn 按 --since 锚点裁剪过期键，count = 该键累计被合法消费的次数。
   * 判定见 startJournal 内 data 闸门的注释。
   */
  private readonly replayConsumed = new Map<string, { ts: number; count: number }>()

  /** 依赖注入：service 侧提供（processLine 消费、disposed 守卫、localIps）。 */
  private readonly deps: {
    /** 处理一行 journal（service.processLine：状态机 + 落库 + raw）。 */
    processLine(line: string): void
    /** 服务已 dispose（close/定时器回调守卫）。 */
    isDisposed(): boolean
  }

  constructor(deps: { processLine(line: string): void; isDisposed(): boolean }) {
    this.deps = deps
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
  startJournal(bootTs: number): void {
    const sinceTs = this.state.lastSeenTs ?? bootTs
    const sinceArg = `@${Math.floor(Math.max(sinceTs, Date.now() - SINCE_CAP_MS) / 1000)}`
    // P2-3（15-task 拍板 #4）：`-o short-iso-precise`（微秒精度）替代 short-iso
    // （秒级）——降采样 peakTs 要带毫秒（同秒双 state 行间隔可低至 0.4s，
    // 秒级截断丢失峰值位置，深度研究书 §七.1）；parseTimestamp 已扩展可选
    // 小数秒解析（src/parser.ts）。systemd 249 实测支持（本机验证）。
    const args = ['-u', 'ollama', '--since', sinceArg, '-f', '-o', 'short-iso-precise', '--no-pager']
    const spawnFn = this.spawnJournal ?? ((a, o) => spawn('journalctl', a, o as Parameters<typeof spawn>[2]))

    // ===== issue #13-a：半行缓冲按 spawn 隔离 =====
    // buffer 是 startJournal 的**闭包局部变量**（不再是实例字段）：进程 close
    // 后闭包作废，断掉时的残缺尾行不会被新进程首行拼成伪完整行。残缺片段无需
    // 补救——新进程 --since 从锚点回读，journal 会重新送达完整行（补读恢复）。
    let buffer = ''

    // ===== issue #13-b：重连回放去重 =====
    // --since 锚点 = lastSeenTs 向下取整到秒 → 锚点秒内已消费过的行会被新进程
    // 再次送达（重放）。重叠窗口 = [sinceArg 秒首, 上一进程 lastSeenTs]：窗口内
    // 是上一进程已读过、可能被重放的行；窗口外（ts 晚于 prevLastSeenTs，或无时间
    // 戳）是断档期新产生或首见行，一律放行。窗口内按「整行原文」为键（`-o
    // short-iso-precise` 行首即微秒级精确时间戳，整行相等 ⇔ 精确时间 + 原文都相等）
    // 比「本 spawn 到达序号」与「累计已消费次数」：序号 ≤ 已消费次数 → 是重放，丢弃；
    // 否则放行并累计。同秒同文本的两条合法消息：首进程各放行各累计，重连回放时全部
    // 判重丢弃，净效果每条恰消费一次。闸门在 deps.processLine 之前，状态机/落库/SSE
    // 副作用都碰不到被丢的行。
    const sinceMs = parseInt(sinceArg.slice(1), 10) * 1000
    const prevLastSeenTs = this.state.lastSeenTs
    /** 本 spawn 内「整行原文 → 到达序号」。每次 spawn 新建（到达序号只在单进程
     *  流内有意义）；判重只与跨 spawn 的累计已消费次数比。 */
    const arrivals = new Map<string, number>()
    // 按本次锚点裁剪账本：早于 sinceMs 的键新进程根本不会重放（--since 语义），
    // 留着只会长泄漏。防风暴/长断档下账本有界。
    for (const [key, v] of this.replayConsumed) {
      if (v.ts < sinceMs) this.replayConsumed.delete(key)
    }

    this.journalSpawnedAt = Date.now()
    this.proc = spawnFn(args, { stdio: ['ignore', 'pipe', 'ignore'] })
    this.proc.stdout!.setEncoding('utf8')
    this.proc.stdout!.on('data', (chunk: string) => {
      buffer += chunk
      const lines = buffer.split('\n')
      // 残缺尾行留在 buffer：跨行消息（采样参数行等）拆成多个 chunk 时必须等
      // 下一 chunk 拼完整才处理；进程 close 时 buffer 随闭包丢弃（issue #13-a）。
      buffer = lines.pop() ?? ''
      for (const line of lines) {
        if (line.trim() === '') continue
        // issue #13-b 去重闸门：先于 processLine（状态机/落库/SSE 之前）。
        const ts = parseTimestamp(line)
        // 窗口外（无时间戳，或 ts 晚于上一进程读到的位置）→ 放行；
        // 窗口内 → 按到达序号 vs 累计已消费次数判重。
        if (ts === null || (prevLastSeenTs !== null && ts > prevLastSeenTs)) {
          if (ts !== null) this.replayConsumed.set(line, { ts, count: (this.replayConsumed.get(line)?.count ?? 0) + 1 })
          this.deps.processLine(line)
          continue
        }
        const seen = (arrivals.get(line) ?? 0) + 1
        arrivals.set(line, seen)
        const consumed = this.replayConsumed.get(line)?.count ?? 0
        if (seen <= consumed) continue // 重放：--since 重新送达的已消费行，丢弃。
        this.replayConsumed.set(line, { ts, count: consumed + 1 })
        this.deps.processLine(line)
      }
      // P0-1 步骤 4：重连成功判定之二——收到首行即结算（比 1s 稳定定时器更快）。
      // 未处于断档中时 markJournalRecovered 幂等跳过。
      if (lines.length > 0) this.markJournalRecovered()
      // issue #13：账本摊销裁剪（与 B2「内存 Map 只进不出无界增长」同类防护）。
      // 早于当前锚点秒的键永远不会再被重放（--since 锚点随 lastSeenTs 只进不退），
      // 长会话单次 spawn 内账本随消费行数无界增长——超过阈值时按当前锚点秒清一次。
      // 裁剪方向安全：未来 spawn 的锚点 ≥ 当前锚点，保留集恒 ⊇ 未来重放可能命中集。
      if (this.replayConsumed.size > REPLAY_LEDGER_TRIM_THRESHOLD) {
        const floorMs = Math.floor((this.state.lastSeenTs ?? sinceMs) / 1000) * 1000
        for (const [key, v] of this.replayConsumed) {
          if (v.ts < floorMs) this.replayConsumed.delete(key)
        }
      }
    })
    this.proc.on('error', (error: Error) => {
      // P0-1：error 只打日志，不挂任何重连逻辑——重连统一走 close（步骤 3）。
      console.error('ollama-monitor: journalctl failed:', error?.message)
    })
    // P0-1 步骤 3：重连监听挂 close 而非 exit（本执行书最重要的单点修正）。
    // spawn 失败（ENOENT/EACCES）时 exit 不触发、close 全场景触发且单次。
    // 任何非 dispose 的 close 都重连，**含 code 0**（统一规则，无静默 return；
    // 可见性由 retryCount≥5 红色警示条保底）。
    this.proc.on('close', (code: number | null, _signal: string | null) => {
      this.handleJournalClose(code, _signal)
    })
    // P0-1 步骤 4 配套：重连成功判定之一——新进程稳定运行 >1s。
    // 若收到首行会先被 stdout data 路径结算（markJournalRecovered），
    // 定时器到点时若已恢复则跳过（幂等）。单一命名定时器：每次 startJournal
    // 先清旧句柄再注册，stopJournal 统一收口（防重复调用泄漏 + dispose 后误触发）。
    if (this.stableTimer !== null) clearTimeout(this.stableTimer)
    this.stableTimer = setTimeout(() => {
      this.stableTimer = null
      if (this.deps.isDisposed()) return
      if (this.state.gapStartTs !== null) this.markJournalRecovered()
    }, RECONNECT_STABLE_MS)
  }

  /**
   * Stop the journal follower.
   * P0-1 步骤 3（深度研究 §9.3 补强，必须项）：dispose 时 cleanup effect 已先置
   * disposed=true 再 kill；kill 后必须清退避定时器与稳定定时器，否则 dispose 后
   * 定时器仍会 spawn 一次 journalctl。
   */
  stopJournal(): void {
    if (this.proc !== null) {
      try { this.proc.kill() } catch { /* ignore */ }
      this.proc = null
    }
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer)
      this.reconnectTimer = null
    }
    if (this.stableTimer !== null) {
      clearTimeout(this.stableTimer)
      this.stableTimer = null
    }
  }

  /**
   * P0-1 步骤 3：close 事件处理。dispose 路径不重连（disposed 标志已存在，
   * cleanup effect 先置 disposed=true 再 kill）；其余一律进入重连。
   */
  handleJournalClose(code: number | null, _signal: string | null): void {
    if (this.deps.isDisposed()) return
    // gap 起点 = close 时刻墙钟（不用事件 ts——NTP 回拨防护，深度研究修订 #2）。
    // ??= 防重复结算（正常不会重复：close 单次触发；防御性写法）。
    this.state.gapStartTs ??= Date.now()
    this.state.status = 'reconnecting'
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
  scheduleReconnect(code: number | null = null): void {
    this.state.retryCount += 1
    if (this.state.retryCount >= DOWN_RETRY_THRESHOLD) {
      this.state.status = 'down'
    }
    const backoff = Math.min(
      RECONNECT_BASE_MS * 2 ** (this.state.retryCount - 1),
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
      if (this.deps.isDisposed()) return
      this.startJournal(this.bootTsRef?.() ?? Date.now())
    }, delay)
  }

  /**
   * P0-1 步骤 4：重连成功结算。两个触发点（幂等）：
   *  - stdout 收到首行（data 路径，见 processLine 调用处）；
   *  - 新进程稳定运行 >1s 的定时器。
   * 结算内容：status='following'、gapEndTs=now 墙钟、gapMs 结算、retryCount=0、
   * gapStartTs=null（下次断档重新起算）。
   */
  markJournalRecovered(): void {
    const js = this.state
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
  journalStateSnapshot(): JournalSnapshot {
    const js = this.state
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

  /** bootTs 取值函数（service 注入；重连定时器回调消费）。 */
  bootTsRef: (() => number) | null = null
}