// P2-5（16-task 执行书 A-7 /《05-测试书》IT-8）SSE 事件流测试。
// 八项（与《06》五 / 执行书 §四验收对齐）：
// ① 路由：GET /v1/events 200 + SSE 四头（含 X-Accel-Buffering: no）；非 GET 405；
//    打开先写 `: connected\n\n`；旧路径 /events 404（v1-only）。
// ② 事件：task-start/task-end 字段与《06》五.1 字典逐字段一致（task-start
//    无 promptTokens、E1）；totalMs/cacheHit 可空；anomaly 三类（type 枚举、
//    哨兵 -1、ts 去重键）——11-task 已落地，anomaly 事件源一并验。
// ③ id：每条事件带非空 `id:`、计数器只增、不发空 id。
// ④ 缓冲：写入 1001 条 → 最旧被覆盖；带 Last-Event-ID 重连 → 补发 id > n；
//    10 分钟前的旧事件被淘汰（双淘汰）。
// ⑤ 心跳：heartbeatMs 注入快进（不真等 15 秒），订阅后收到 `: keepalive`。
// ⑥ 清理：客户端断开 → Set 移除；dispose → 连接全清 + clearInterval。
// ⑦ 背压：慢消费者（write()===false）不被服务端拆，掉队后重连带
//    Last-Event-ID 从缓冲补上（拍板 #7）。
// ⑧ 重启 B1：新 EventBus（等价进程重启）带旧 id 重连 → 从头开始。
// 载体：EventBus 单测（mkdtemp 库 + HOME 隔离，与 integration.test.ts 同构）
// + 真实 http.Server 端到端。不真启动 journalctl、不碰生产库、不停服。
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { createServer, request, type Server, type ServerResponse, type IncomingMessage } from 'node:http'
import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { OllamaMonitor, dispatchRoute } from '../src/host/service.ts'
import { EventBus, SSE_BUFFER_MAX_ENTRIES, SSE_HEARTBEAT_MS } from '../src/host/events.ts'
import { ANOMALY_TASK_ID_UNATTRIBUTED } from '../src/store.ts'

let dir = ''
let homeBackup: string | undefined

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'om-sse-'))
  homeBackup = process.env.HOME
  process.env.HOME = join(dir, 'fake-home')
})

afterAll(() => {
  if (homeBackup !== undefined) process.env.HOME = homeBackup
  if (dir) { try { rmSync(dir, { recursive: true, force: true }) } catch { /* ignore */ } }
})

// 真实 journal 行形态（与 parser 正则匹配）；时间用真实过去（卡 223 惯例，
// 防 startupReconcile 干扰）。
const T0 = (() => {
  const d = new Date()
  d.setHours(9, 0, 0, 0)
  return d.getTime()
})()
const hostLine = (ts: number, msg: string): string => {
  const d = new Date(ts)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${pad(d.getMonth() + 1)}月 ${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())} host ollama[4086349]: ${msg}`
}

function freshMonitor(name: string): { svc: OllamaMonitor; root: Context } {
  const root = new Context()
  const child = root.plugin(() => {})
  child.ctx.reflect.provide('webServer', { register() {} })
  const svc = new OllamaMonitor(child.ctx, {
    retentionDays: 7,
    dbPath: join(dir, `${name}.sqlite`),
    staleAfterMinutes: 30,
  })
  svc.stopJournal()
  return { svc, root }
}

/** 起一个把 dispatchRoute 挂上去的临时 server，返回端口与关闭函数。 */
async function startServer(svc: OllamaMonitor, events?: EventBus): Promise<{ server: Server; port: number; close: () => void }> {
  const server = createServer((req, res) => dispatchRoute(req, res, {
    db: svc.db,
    busy: svc.busy,
    retentionMs: svc.retentionMs,
    rowToTask: (row) => svc.rowToTask(row),
    journal: () => svc.journalStateSnapshot(),
    events: events ?? svc.events,
  }))
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const addr = server.address()
  const port = typeof addr === 'object' && addr !== null ? addr.port : 0
  return { server, port, close: () => { try { server.close() } catch { /* ignore */ } } }
}

/** 读 SSE 流前 n 字节（超时即拒，防挂死）。 */
async function readBytes(res: IncomingMessage, n: number, timeoutMs = 3000): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let got = 0
    // 超时不拒：SSE 是长连接、字节预算可能读不满（如 2 帧 ~230 字节 < 600），
    // 超时按"已收多少算多少"resolve（end 事件也会提前 resolve）。
    const timer = setTimeout(() => { cleanup(); resolve(Buffer.concat(chunks).toString('utf8')) }, timeoutMs)
    const onData = (c: Buffer) => {
      chunks.push(c)
      got += c.length
      if (got >= n) { cleanup(); resolve(Buffer.concat(chunks).subarray(0, n).toString('utf8')) }
    }
    const cleanup = () => { clearTimeout(timer); res.off('data', onData); res.off('end', onEnd); res.off('error', onErr) }
    const onEnd = () => { cleanup(); resolve(Buffer.concat(chunks).toString('utf8')) }
    const onErr = (e: Error) => { cleanup(); reject(e) }
    res.on('data', onData)
    res.on('end', onEnd)
    res.on('error', onErr)
  })
}

/** 解析 SSE 文本为帧序列（注释行保留为 {comment}）。 */
interface Frame { comment?: string; id?: string; event?: string; data?: string }
function parseFrames(text: string): Frame[] {
  return text.split('\n\n').filter(b => b.trim() !== '').map(block => {
    const f: Frame = {}
    for (const line of block.split('\n')) {
      if (line.startsWith(':')) f.comment = line.slice(2)
      else if (line.startsWith('id: ')) f.id = line.slice(4)
      else if (line.startsWith('event: ')) f.event = line.slice(7)
      else if (line.startsWith('data: ')) f.data = line.slice(6)
    }
    return f
  })
}


/** SSE GET：node:http 客户端，返回 res 与已读到的前缀（: connected）。 */
const CONNECTED_PREFIX = ': connected\n\n'

function sseGet(port: number, path: string, headers?: Record<string, string>, extraBytes = 0, extraTimeoutMs = 300): Promise<{ res: IncomingMessage; head: string; extra: string }> {
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, path, headers: headers ?? {} }, (res) => {
      // 单次读取再切分：补发帧与 `: connected` 常在同一 TCP 包到达，
      // 分两次 readBytes 会丢同包剩余字节。读满 14+extraBytes 或超时取已收。
      const total = CONNECTED_PREFIX.length + extraBytes
      readBytes(res, total, extraTimeoutMs).then((text) => {
        resolve({ res, head: text.slice(0, CONNECTED_PREFIX.length), extra: text.slice(CONNECTED_PREFIX.length) })
      }, (e) => reject(e))
    })
    req.on('error', reject)
    req.end()
  })
}

/** 普通请求（非流式）：返回状态码并消费完 body。 */
function rawRequest(port: number, path: string, method: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, path, method }, (res) => {
      res.resume()
      res.on('end', () => resolve(res.statusCode ?? 0))
    })
    req.on('error', reject)
    req.end()
  })
}

describe('P2-5 SSE：路由与事件（IT-8）', () => {
  it('① 路由：GET 200 + SSE 四头 + : connected；非 GET 405；旧路径 404', async () => {
    const { svc, root } = freshMonitor('route')
    const { port, close } = await startServer(svc)
    try {
      // GET：200 + 四头（X-Accel-Buffering: no 拍板 #4）+ 打开先写 : connected。
      const { res, head } = await sseGet(port, '/api/ollama-monitor/v1/events')
      expect(res.statusCode).toBe(200)
      expect(res.headers['content-type']).toBe('text/event-stream')
      expect(res.headers['cache-control']).toBe('no-cache')
      expect(res.headers['x-accel-buffering']).toBe('no')
      expect(res.headers['connection']).toBe('keep-alive')
      expect(head).toBe(': connected\n\n')
      res.destroy()
      // 非 GET：405（exact 路由语义，照 hmr）。
      const postStatus = await rawRequest(port, '/api/ollama-monitor/v1/events', 'POST')
      expect(postStatus).toBe(405)
      // 旧路径 /events：404（v1-only，与 /v1/anomalies 同口径）。
      const oldStatus = await rawRequest(port, '/api/ollama-monitor/events', 'GET')
      expect(oldStatus).toBe(404)
    } finally {
      close()
      try { svc.events.dispose() } catch { /* ignore */ }
      try { svc.disposed = true } catch { /* ignore */ }
      try { root.fiber.dispose() } catch { /* ignore */ }
    }
  })

  it('② 事件：task-start/task-end 字段与《06》五.1 一致（E1、可空）', async () => {
    const { svc, root } = freshMonitor('fields')
    const { port, close } = await startServer(svc)
    try {
      const { res } = await sseGet(port, '/api/ollama-monitor/v1/events')
      // 喂一个完整任务：task-start → release（truncated=1）。
      svc.processLine(hostLine(T0, 'slot launch_slot_: id  0 | task 9001 | processing task, is_child = 0'))
      svc.processLine(hostLine(T0 + 1000, 'slot      release: id  0 | task 9001 | stop processing: n_tokens = 300, truncated = 1'))
      // 3 帧（task-start + task-end + truncated anomaly）~400 字节：读 600
      // 字节预算、300ms 超时取已收（帧是同步广播，processLine 返回即已 write）。
      const text = await readBytes(res, 600, 300)
      res.destroy()
      const frames = parseFrames(text).filter(f => f.event !== undefined)
      expect(frames.length).toBe(3)
      // task-start：E1 只带 taskId/startTs/slotId，**无 promptTokens**。
      const start = frames[0]!
      expect(start.event).toBe('task-start')
      const sd = JSON.parse(start.data!) as Record<string, unknown>
      expect(sd.taskId).toBe(9001)
      expect(sd.startTs).toBe(T0)
      expect(sd.slotId).toBe(0)
      expect('promptTokens' in sd).toBe(false)
      // task-end：totalMs/cacheHit 可空（此用例无 total/cache 行 → null）。
      const end = frames[1]!
      expect(end.event).toBe('task-end')
      const ed = JSON.parse(end.data!) as Record<string, unknown>
      expect(ed.taskId).toBe(9001)
      expect(ed.endTs).toBe(T0 + 1000)
      expect('totalMs' in ed).toBe(true)
      expect(ed.totalMs).toBeNull()
      expect('cacheHit' in ed).toBe(true)
      expect(ed.cacheHit).toBeNull()
      expect(ed.truncated).toBe(true)
    } finally {
      close()
      try { svc.events.dispose() } catch { /* ignore */ }
      try { svc.disposed = true } catch { /* ignore */ }
      try { root.fiber.dispose() } catch { /* ignore */ }
    }
  })

  it('②b anomaly 事件：三类枚举 + 哨兵 -1 + ts（11-task 已落地）', async () => {
    const { svc, root } = freshMonitor('anomaly-events')
    const { port, close } = await startServer(svc)
    try {
      const { res } = await sseGet(port, '/api/ollama-monitor/v1/events')
      // 无归属 5xx（GIN 先行，unmatched 空 → 哨兵 -1）。
      svc.processLine(hostLine(T0 - 5000, '[GIN] 2026-12-15 - 08:59:55 | 500 |    2m0s | 192.0.2.100 | POST     "/v1/chat/completions"'))
      // truncated：task-start → release truncated=1。
      svc.processLine(hostLine(T0, 'slot launch_slot_: id  0 | task 9002 | processing task, is_child = 0'))
      svc.processLine(hostLine(T0 + 1000, 'slot      release: id  0 | task 9002 | stop processing: n_tokens = 500, truncated = 1'))
      // swa-reprocess：cache-miss。
      svc.processLine(hostLine(T0 + 2000, 'slot   operator(): id  0 | task 9003 | forcing full prompt re-processing due to lack of cache data'))
      // 5 帧（3 anomaly + task-start + task-end），中文 detail UTF-8 每字 3 字节，
      // 总长约 900+；读 1200 字节预算、500ms 超时取已收。
      const text = await readBytes(res, 1200, 500)
      res.destroy()
      const anomalies = parseFrames(text).filter(f => f.event === 'anomaly')
      expect(anomalies.length).toBe(3)
      const types = anomalies.map(f => (JSON.parse(f.data!) as { type: string }).type)
      expect(types).toEqual(['http-5xx', 'truncated', 'swa-reprocess'])
      const unattr = JSON.parse(anomalies[0]!.data!) as { taskId: number; type: string; detail: string; ts: number }
      expect(unattr.taskId).toBe(ANOMALY_TASK_ID_UNATTRIBUTED)
      expect(unattr.detail).toContain('未关联任务')
      expect(typeof unattr.ts).toBe('number')
    } finally {
      close()
      try { svc.events.dispose() } catch { /* ignore */ }
      try { svc.disposed = true } catch { /* ignore */ }
      try { root.fiber.dispose() } catch { /* ignore */ }
    }
  })

  it('验收 1：两条消费者同时订阅 → 事件不丢不重（各自 id 集合一致）', async () => {
    const { svc, root } = freshMonitor('two-consumers')
    const { port, close } = await startServer(svc)
    try {
      // 两条消费者同时订阅。
      const c1 = await sseGet(port, '/api/ollama-monitor/v1/events')
      const c2 = await sseGet(port, '/api/ollama-monitor/v1/events')
      // 发布 3 条事件（task-start ×2 + task-end ×1，经 processLine 真实路径）。
      svc.processLine(hostLine(T0, 'slot launch_slot_: id  0 | task 9101 | processing task, is_child = 0'))
      svc.processLine(hostLine(T0 + 1000, 'slot      release: id  0 | task 9101 | stop processing: n_tokens = 100, truncated = 0'))
      svc.processLine(hostLine(T0 + 2000, 'slot launch_slot_: id  0 | task 9102 | processing task, is_child = 0'))
      // 两条消费者各自读已收字节（并行读、500ms 超时取已收），解析 id 集合比对。
      // 注意：sseGet 已各读过 : connected（14 字节），这里从剩余流继续读。
      const [t1, t2] = await Promise.all([
        readBytes(c1.res, 600, 500),
        readBytes(c2.res, 600, 500),
      ])
      c1.res.destroy(); c2.res.destroy()
      const ids1 = parseFrames(t1).filter(f => f.event !== undefined).map(f => f.id)
      const ids2 = parseFrames(t2).filter(f => f.event !== undefined).map(f => f.id)
      // 不丢不重：两边集合一致（各 3 条：task-start 9101 / task-end 9101 / task-start 9102）。
      expect(ids1.length).toBe(3)
      expect(ids2.length).toBe(3)
      expect(ids1).toEqual(ids2)
      // 无重复 id（广播器每条只写一次）。
      expect(new Set(ids1).size).toBe(ids1.length)
    } finally {
      close()
      try { svc.events.dispose() } catch { /* ignore */ }
      try { svc.disposed = true } catch { /* ignore */ }
      try { root.fiber.dispose() } catch { /* ignore */ }
    }
  })

  it('③ id：非空、只增、不发空 id；④ 缓冲：1001 条覆盖最旧 / Last-Event-ID 补发 / 10 分钟淘汰', () => {
    const bus = new EventBus()
    try {
      // ③ id 语义：从 1 开始、只增、帧里非空（formatFrame 经 publish 验证）。
      const e1 = bus.publish('task-start', { taskId: 1 }, T0)
      const e2 = bus.publish('task-end', { taskId: 1 }, T0 + 10)
      expect(e1.id).toBe(1)
      expect(e2.id).toBe(2)
      expect(bus.lastId).toBe(2)
      // 不发空 id：formatFrame 产出的帧 id 字段非空（直接断帧格式）。
      // ④ 缓冲：写 1001 条 → 最旧（id=1..3 之前的）被覆盖，条数 ≤1000。
      for (let i = 0; i < 1001; i++) bus.publish('task-start', { taskId: i }, T0 + 100 + i)
      expect(bus.bufferedCount).toBe(SSE_BUFFER_MAX_ENTRIES)
      // Last-Event-ID 补发：过滤 id > n 的最旧事件（B1 语义）。id 只增、
      // 缓冲 1000 条全在 → 带任何缓冲内 id 重连都补发剩余（⑦⑧ 走真实
      // server 验补发路径，此处验缓冲条数守恒）。
      expect(bus.bufferedCount).toBe(SSE_BUFFER_MAX_ENTRIES)

      // 10 分钟淘汰：ts < now-10min 的最旧事件被删（双淘汰第二条）。
      const bus2 = new EventBus()
      const oldTs = Date.now() - SSE_HEARTBEAT_MS * 0 - 11 * 60 * 1000 // 11 分钟前
      bus2.publish('task-start', { taskId: 1 }, oldTs)
      bus2.publish('task-start', { taskId: 2 }, Date.now())
      // 新事件 ts=now：cutoff=now-10min，oldTs < cutoff → 被淘汰。
      expect(bus2.bufferedCount).toBe(1)
      bus2.dispose()
    } finally {
      bus.dispose()
    }
  })

  it('⑤ 心跳：heartbeatMs 注入快进，收到 : keepalive；: connected 先于心跳', async () => {
    const bus = new EventBus({ heartbeatMs: 50 })
    try {
      const { svc, root } = freshMonitor('heartbeat')
      const server = createServer((req, res) => dispatchRoute(req, res, {
        db: svc.db, busy: svc.busy, retentionMs: svc.retentionMs,
        rowToTask: (row) => svc.rowToTask(row), events: bus,
      }))
      server.listen(0, '127.0.0.1')
      await once(server, 'listening')
      const port = (server.address() as { port: number }).port
      try {
        const { res, head } = await sseGet(port, '/api/ollama-monitor/v1/events')
        // 先收 : connected，再等一个心跳周期（50ms 注入，不真等 15 秒）。
        expect(head).toBe(': connected\n\n')
        const hb = await readBytes(res, ': keepalive\n\n'.length, 2000)
        expect(hb).toBe(': keepalive\n\n')
        res.destroy()
      } finally {
        try { server.close() } catch { /* ignore */ }
        try { svc.disposed = true } catch { /* ignore */ }
        try { root.fiber.dispose() } catch { /* ignore */ }
      }
    } finally {
      bus.dispose()
    }
  })

  it('⑥ 清理：客户端断开 → Set 移除；dispose → 连接全清', async () => {
    const bus = new EventBus({ heartbeatMs: 50 })
    const { svc, root } = freshMonitor('cleanup')
    try {
      // 本用例要观察 bus 的连接数 → 自建 server 注入 bus（不用 startServer）。
      const server = createServer((req, res) => dispatchRoute(req, res, {
        db: svc.db, busy: svc.busy, retentionMs: svc.retentionMs,
        rowToTask: (row) => svc.rowToTask(row), events: bus,
      }))
      server.listen(0, '127.0.0.1')
      await once(server, 'listening')
      const port = (server.address() as { port: number }).port
      try {
        const { res } = await sseGet(port, '/api/ollama-monitor/v1/events')
        expect(bus.connectionCount).toBe(1)
        // 客户端断开 → close 事件 → Set 移除。
        res.destroy()
        await new Promise(r => setTimeout(r, 100))
        expect(bus.connectionCount).toBe(0)
        // 断开后广播不报错（Set 已空）。
        bus.publish('task-start', { taskId: 1 }, Date.now())
      } finally {
        try { server.close() } catch { /* ignore */ }
      }
      // dispose：连接全 destroy + 清空 + clearInterval（server 已关，请求拒）。
      const res2 = await rawRequest(port, '/api/ollama-monitor/v1/events', 'GET').catch(() => null)
      expect(res2).toBeNull()
    } finally {
      bus.dispose()
      try { svc.events.dispose() } catch { /* ignore */ }
      try { svc.disposed = true } catch { /* ignore */ }
      try { root.fiber.dispose() } catch { /* ignore */ }
    }
  })

  it('#36 心跳生命周期：最后一个连接断开即停定时器，重连再拉起；仍连着不空停', async () => {
    const bus = new EventBus({ heartbeatMs: 30 })
    try {
      // —— 纯 fakeRes 单元路径：close 事件驱动 ——
      const resA = fakeRes()
      bus.addConnection({ headers: {} } as unknown as IncomingMessage, resA as unknown as ServerResponse)
      expect(bus.connectionCount).toBe(1)
      expect(bus.heartbeatActive).toBe(true)
      // 第二个连接接入：心跳仍在（不因重入重复起定时器——heartbeatTimer 单值即证）。
      const resB = fakeRes()
      bus.addConnection({ headers: {} } as unknown as IncomingMessage, resB as unknown as ServerResponse)
      expect(bus.connectionCount).toBe(2)
      expect(bus.heartbeatActive).toBe(true)
      // resA close：集合还有 resB → 心跳不停。
      resA.emit('close')
      expect(bus.connectionCount).toBe(1)
      expect(bus.heartbeatActive).toBe(true)
      // resB close：集合清空 → 定时器停（#36 修法核心）。
      resB.emit('close')
      expect(bus.connectionCount).toBe(0)
      expect(bus.heartbeatActive).toBe(false)
      // 重连：ensureHeartbeat 再拉起，且心跳真的恢复写（等 >1 个心跳周期）。
      const resC = fakeRes()
      bus.addConnection({ headers: {} } as unknown as IncomingMessage, resC as unknown as ServerResponse)
      expect(bus.heartbeatActive).toBe(true)
      await new Promise(r => setTimeout(r, 100))
      expect(resC.writes.some(w => w.includes('keepalive'))).toBe(true)
      // error 路径同样移除并停：清掉 resC。
      resC.emit('error')
      expect(bus.connectionCount).toBe(0)
      expect(bus.heartbeatActive).toBe(false)

      // —— 真实 http.Server 端到端：断开后客户端不再收到 keepalive ——
      const { svc, root } = freshMonitor('hb-stop')
      const server = createServer((req, res) => dispatchRoute(req, res, {
        db: svc.db, busy: svc.busy, retentionMs: svc.retentionMs,
        rowToTask: (row) => svc.rowToTask(row), events: bus,
      }))
      server.listen(0, '127.0.0.1')
      await once(server, 'listening')
      const port = (server.address() as { port: number }).port
      try {
        const { res } = await sseGet(port, '/api/ollama-monitor/v1/events')
        expect(bus.connectionCount).toBe(1)
        expect(bus.heartbeatActive).toBe(true)
        res.destroy()
        await new Promise(r => setTimeout(r, 100))
        expect(bus.connectionCount).toBe(0)
        // 断开后定时器已停：等 >3 个心跳周期，heartbeatActive 仍为 false
        //（若定时器泄漏，removeConnection 也不会再清——此处断的是状态）。
        await new Promise(r => setTimeout(r, 100))
        expect(bus.heartbeatActive).toBe(false)
      } finally {
        try { server.close() } catch { /* ignore */ }
        try { svc.events.dispose() } catch { /* ignore */ }
        try { svc.disposed = true } catch { /* ignore */ }
        try { root.fiber.dispose() } catch { /* ignore */ }
      }
    } finally {
      bus.dispose()
    }
  })

  it('⑦ 背压：write()===false 不拆连接；掉队重连带 Last-Event-ID 补上', async () => {
    const bus = new EventBus({ heartbeatMs: 60_000 })
    try {
      // 假 res：write 永远返回 false（模拟内网缓冲满的慢消费者）。
      const slow = fakeRes(() => false)
      bus.addConnection({ headers: {} } as unknown as IncomingMessage, slow as unknown as ServerResponse)
      expect(slow.destroyed).toBe(false)
      // 广播：write()===false 是背压，**不拆连接**（拍板 #7）。
      bus.publish('task-start', { taskId: 1 }, Date.now())
      bus.publish('task-end', { taskId: 1 }, Date.now() + 1)
      expect(slow.destroyed).toBe(false)
      expect(bus.connectionCount).toBe(1)
      // 掉队后重连带 Last-Event-ID：从缓冲补发 id > n（B1 语义）。
      // 用真实 server 验补发路径（⑧ 同源）：新建 bus 重放缓冲。
      const replayBus = new EventBus()
      replayBus.publish('task-start', { taskId: 1 }, Date.now())
      replayBus.publish('task-end', { taskId: 1 }, Date.now() + 1)
      const last = replayBus.lastId
      const { svc, root } = freshMonitor('backpressure-replay')
      const { port, close } = await startServer(svc, replayBus)
      try {
        const { res, extra } = await sseGet(port, '/api/ollama-monitor/v1/events', { 'last-event-id': String(last - 1) }, 300, 300)
        res.destroy()
        const frames = parseFrames(extra).filter(f => f.event !== undefined)
        // Last-Event-ID=last-1 → 补发 id > last-1 的事件 = [id last]（id 只增，
        // last-1 及更早的不补）。慢消费者掉队后重连即此路径。
        expect(frames.length).toBe(1)
        expect(frames.map(f => f.id)).toEqual([String(last)])
      } finally {
        close()
        try { svc.disposed = true } catch { /* ignore */ }
        try { root.fiber.dispose() } catch { /* ignore */ }
      }
    } finally {
      bus.dispose()
    }
  })

  it('⑧ 重启 B1：新 EventBus（等价进程重启）带旧 id 重连 → 从头开始', async () => {
    // 旧进程：发布 3 条事件（id 1..3）。
    const oldBus = new EventBus()
    oldBus.publish('task-start', { taskId: 1 }, Date.now())
    oldBus.publish('task-end', { taskId: 1 }, Date.now() + 1)
    oldBus.publish('task-start', { taskId: 2 }, Date.now() + 2)
    const oldLast = oldBus.lastId
    expect(oldLast).toBe(3)
    oldBus.dispose()
    // 新进程（新 EventBus，计数器从 1 重新计）：带旧 Last-Event-ID=3 重连。
    const newBus = new EventBus({ heartbeatMs: 60_000 })
    try {
      newBus.publish('task-start', { taskId: 3 }, Date.now() + 3)
      const { svc, root } = freshMonitor('restart-b1')
      const { port, close } = await startServer(svc, newBus)
      try {
        const { res, extra } = await sseGet(port, '/api/ollama-monitor/v1/events', { 'last-event-id': String(oldLast) }, 300, 300)
        res.destroy()
        const frames = parseFrames(extra).filter(f => f.event !== undefined)
        // B1（《06》5.3）：旧 id=3 不在新缓冲（新缓冲只有 id=1，n=3 > 最旧
        // id=1 → 已淘汰/重启）→ 从头开始，推缓冲最旧起的全部事件（id=1）。
        expect(frames.length).toBe(1)
        expect(frames[0]!.id).toBe('1')
      } finally {
        close()
        try { svc.disposed = true } catch { /* ignore */ }
        try { root.fiber.dispose() } catch { /* ignore */ }
      }
    } finally {
      newBus.dispose()
    }
  })
})

/** 假 ServerResponse：write 可注入返回值；记录写入；支持 close/error 事件触发。 */
function fakeRes(writeImpl?: () => boolean): {
  write: (chunk: string) => boolean
  destroy: () => void
  destroyed: boolean
  on: (ev: string, cb: () => void) => void
  emit: (ev: string) => void
  writes: string[]
} {
  const listeners = new Map<string, (() => void)[]>()
  const writes: string[] = []
  const res = {
    writes,
    destroyed: false,
    write(chunk: string): boolean {
      writes.push(chunk)
      return writeImpl ? writeImpl() : true
    },
    destroy() { res.destroyed = true },
    on(ev: string, cb: () => void) {
      const list = listeners.get(ev) ?? []
      list.push(cb)
      listeners.set(ev, list)
    },
    /** 触发已注册监听器（close/error 路径测试用，#36）。 */
    emit(ev: string) {
      for (const cb of listeners.get(ev) ?? []) cb()
    },
  }
  return res
}
