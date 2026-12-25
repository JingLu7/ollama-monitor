/**
 * P2-5（16-task 执行书 §二 A-3/A-4/A-5/A-6）：SSE 事件总线。
 *
 * 三件套：环形缓冲（deque + 条数/时间双淘汰）+ 进程内单调递增 id +
 * Set<ServerResponse> 广播器 + 全局 15 秒心跳。事件是瞬时信号，**不落库**
 * （《06》5.4；与 12-task「metrics 很小很值钱」定位一致）。
 *
 * 口径全部写死在《06-数据接口规格》第五节（16-task 执行书拍板 #1–#11）：
 * - id：进程内单调递增、从 1 开始、不复用——作用域限同一进程生命周期；
 *   字符串语义写进帧（`id: <n>`）；**不发空 id**（WHATWG §9.2.6）。
 * - 缓冲：最近 1000 条或 10 分钟取先到者，满则覆盖最旧。
 * - 续传：消费者带 Last-Event-ID → 从缓冲找 id > n 的最旧事件补发；
 *   n 过期（不在缓冲或重启）从缓冲最旧开始（B1）。
 * - 背压：`write()` 返回 false 是背压**不是写失败——不拆连接**；只在
 *   error 事件或 write 回调报错时 destroy + 移除（Node 官方文档坐实，
 *   深度研究书 §三）。落后消费者靠环形缓冲 + Last-Event-ID 重连补上。
 * - 心跳：全局一个 setInterval 15 秒遍历写 `: keepalive\n\n`（规格写死
 *   不做配置；测试用 heartbeatMs 注入快进，不真等 15 秒）。最后一个连接
 *   断开即停（#36：不让定时器无连接空转），下次接入再拉起；dispose 也清。
 */
import type { IncomingMessage, ServerResponse } from 'node:http'

/** 一条已发布事件（环形缓冲存储单元）。ts = 事件自带时间戳（去重键第三元）。 */
export interface SseEvent {
  id: number
  event: string
  data: unknown
  ts: number
}

/** 心跳间隔（ms）。《06》5.5 写死 15 秒不做配置；options.heartbeatMs 仅供测试注入。 */
export const SSE_HEARTBEAT_MS = 15_000
/** 缓冲条数上限（《06》5.4）。 */
export const SSE_BUFFER_MAX_ENTRIES = 1000
/** 缓冲时间窗（ms，《06》5.4：1000 条或 10 分钟取先到者）。 */
export const SSE_BUFFER_MAX_AGE_MS = 10 * 60 * 1000

export interface EventBusOptions {
  /** 心跳间隔注入点（仅测试快进用；缺省 15000，规格写死值）。 */
  heartbeatMs?: number
}

/**
 * SSE 事件总线。发布（processLine 只入队 + 通知）与连接管理（订阅/广播/
 * 清理/心跳）都在此类；service 侧只调 publish/emitAnomaly/addConnection/
 * dispose，不直接碰 res（执行书 A-2「processLine 只入队」）。
 */
export class EventBus {
  /** 进程内单调递增 id 计数器，从 1 开始、只增不复用（缓冲只删旧事件）。 */
  private nextId = 1
  /** 环形缓冲（数组当 deque：shift 丢最旧、push 入最新；条数 ≤1000 开销可忽略）。 */
  private buffer: SseEvent[] = []
  /** 连接集合。广播只遍历此集合（Set 广播，照 dsh-client-hmr 模式）。 */
  private connections = new Set<ServerResponse>()
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null
  private disposed = false
  private readonly heartbeatMs: number

  constructor(options: EventBusOptions = {}) {
    this.heartbeatMs = options.heartbeatMs ?? SSE_HEARTBEAT_MS
  }

  /** 当前连接数（测试/诊断用）。 */
  get connectionCount(): number {
    return this.connections.size
  }

  /** 缓冲内事件条数（测试/诊断用）。 */
  get bufferedCount(): number {
    return this.buffer.length
  }

  /** 最新已分配 id（测试/诊断用；无事件时为 0）。 */
  get lastId(): number {
    return this.nextId - 1
  }

  /** 心跳定时器是否在跑（测试/诊断用；#36：无连接时应为 false）。 */
  get heartbeatActive(): boolean {
    return this.heartbeatTimer !== null
  }

  /**
   * 发布一条事件：分配 id → 入缓冲（双淘汰）→ 广播。processLine 热路径
   * 只多做这一次「入队 + 通知」，与连接数解耦（执行书 A-2）。
   * 返回入缓冲的事件（含分配的 id）。
   */
  publish(event: string, data: unknown, ts: number): SseEvent {
    const e: SseEvent = { id: this.nextId++, event, data, ts }
    this.buffer.push(e)
    // 双淘汰（讨论书 §三-9：别只用定长数组）——先按条数、再按时间，取先到者。
    while (this.buffer.length > SSE_BUFFER_MAX_ENTRIES) this.buffer.shift()
    const cutoff = ts - SSE_BUFFER_MAX_AGE_MS
    while (this.buffer.length > 0 && this.buffer[0]!.ts < cutoff) this.buffer.shift()
    this.broadcast(e)
    return e
  }

  /**
   * SSE 连接接入：补发（Last-Event-ID）→ 写 `: connected` → 加入集合。
   * 调用方（routes.handleEventsRoute）已写好 200 + SSE 响应头。
   */
  addConnection(req: IncomingMessage, res: ServerResponse): void {
    // 打开即写注释行，让客户端/代理看到活通道（照 hmr；《06》5.5）。
    // **先于补发**：消费者最先看到 `: connected` 确认通道活着，再收补发帧。
    res.write(': connected\n\n')
    // 补发：Last-Event-ID 是任意 UTF-8 字符串（WHATWG §9.2.4）；本项目 id
    // 是整数十进制，parseInt 解析。
    // B1 语义（《06》5.3）：n 在缓冲内 → 推 id > n；n 过期（不在缓冲——被
    // 覆盖，或进程重启后计数器归零）→ 从缓冲最旧开始（消费者幂等去重）。
    // 不能只按 `id > n` 过滤：重启后新缓冲 id 从 1 起、旧 n 很大时过滤会
    // 得空集，把"从头开始"错成"什么都不推"。
    const raw = req.headers['last-event-id']
    const lastId = Array.isArray(raw) ? raw[0] : raw
    const n = lastId !== undefined ? parseInt(lastId, 10) : NaN
    let replay: SseEvent[]
    if (!Number.isInteger(n) || n <= 0) {
      replay = [...this.buffer]
    } else {
      // B1（《06》5.3）：n 在缓冲 id 集合内 → 过滤 id > n 补发；n 不在
      // （被覆盖或进程重启后计数器归零，旧 n 大于新缓冲任何 id）→ 从头
      // 开始（缓冲最旧起），消费者幂等去重。不能只比 oldest：n=3、缓冲
      // [1] 时 n > oldest 但 n 不在缓冲，必须从头开始。
      const inBuffer = this.buffer.some((e) => e.id === n)
      replay = inBuffer
        ? this.buffer.filter((e) => e.id > n)
        : [...this.buffer]
    }
    for (const e of replay) this.writeFrame(res, e)
    this.connections.add(res)
    res.on('close', () => { this.removeConnection(res) })
    res.on('error', () => { this.removeConnection(res); res.destroy() })
    // 首个连接到达才起心跳定时器（全局一个；dispose/最后一个连接离开时清，#36）。
    this.ensureHeartbeat()
  }

  /** dispose：连接全 destroy + 清空 + clearInterval（照 hmr dispose 模式）。 */
  dispose(): void {
    this.disposed = true
    for (const res of this.connections) {
      try { res.destroy() } catch { /* 已断开的连接忽略 */ }
    }
    this.connections.clear()
    this.stopHeartbeat()
  }

  // ===== 内部 =====

  /**
   * 移除连接并在集合清空时停心跳定时器（#36）。close/error/broadcast 写失败
   * 三条移除路径统一走这里：最后一个客户端断开后定时器不再整插件生命周期
   * 空转；下次 addConnection 经 ensureHeartbeat 再拉起。
   */
  private removeConnection(res: ServerResponse): void {
    this.connections.delete(res)
    if (this.connections.size === 0) this.stopHeartbeat()
  }

  private ensureHeartbeat(): void {
    if (this.disposed || this.heartbeatTimer !== null) return
    this.heartbeatTimer = setInterval(() => {
      for (const res of this.connections) {
        try { res.write(': keepalive\n\n') } catch { /* 连接已坏：close/error 事件负责移除 */ }
      }
    }, this.heartbeatMs)
  }

  private stopHeartbeat(): void {
    if (this.heartbeatTimer !== null) {
      clearInterval(this.heartbeatTimer)
      this.heartbeatTimer = null
    }
  }

  private broadcast(e: SseEvent): void {
    const frame = this.formatFrame(e)
    for (const res of this.connections) {
      // 背压不拆连接（《06》5.7 / 拍板 #7）：write()===false 只是内网缓冲
      // 满，不 destroy；只在 error 事件或 write 回调报错时拆（error 监听
      // 在 addConnection 挂，destroy 时 Node 会 emit error，此处不重复挂）。
      try {
        const ok = res.write(frame)
        if (!ok) { /* 背压：不拆连接，落后消费者靠重连 + Last-Event-ID 补上 */ }
      } catch {
        this.removeConnection(res)
        try { res.destroy() } catch { /* ignore */ }
      }
    }
  }

  private writeFrame(res: ServerResponse, e: SseEvent): void {
    try { res.write(this.formatFrame(e)) } catch { /* 连接已坏：close/error 移除 */ }
  }

  /** SSE 帧：`id:` + `event:` + `data:`（JSON 单行），空行结束（《06》五）。 */
  private formatFrame(e: SseEvent): string {
    return `id: ${e.id}\nevent: ${e.event}\ndata: ${JSON.stringify(e.data)}\n\n`
  }
}

/**
 * P2-5（16-task 执行书 A-1）：`GET /api/ollama-monitor/v1/events` 的 exact
 * 路由 handler（非 GET 405，照 hmr exact 路由口径）。响应头四件套
 * （Content-Type/Cache-Control/Connection/X-Accel-Buffering，拍板 #4）
 * 在 service 侧注册路由时写；本函数只管连接接入。
 */
export function handleEventsRoute(
  req: IncomingMessage,
  res: ServerResponse,
  bus: EventBus,
): void {
  if (req.method !== 'GET') {
    res.writeHead(405, { 'Content-Type': 'application/json', Allow: 'GET' }).end(JSON.stringify({ error: 'method not allowed' }))
    return
  }
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    'Connection': 'keep-alive',
    // 经反向代理部署时必需——nginx 默认缓冲响应体会把 SSE 事件攒住不实时
    // 下发（《06》5.6 / 深度研究书 §五；proxy_ignore_headers 会使其失效）。
    'X-Accel-Buffering': 'no',
  })
  bus.addConnection(req, res)
}
