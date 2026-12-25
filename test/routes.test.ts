// 路由单测（vitest，07-task A-5）：P0-6 API 版本化 v1（RT-1~RT-8）。
// 用例表见 docs/suggestion/05-task/执行书.md §三 A-5。
// 载体：node:sqlite 临时文件库（《05-测试书》测试数据卫生，不碰生产库与真实
// journal）+ node:http 临时 server 挂真实 handleRoute 同款分发
// （index.js dispatchRoute 纯分发函数，deps 注入内存库）。
// 冻结数据集在测试文件内构造（执行书 §八红线自查）。
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { createServer } from 'node:http'
import type { Server } from 'node:http'
import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { OllamaMonitor, dispatchRoute } from '../src/host/service.ts'
import { upsertTask, queryTasks } from '../src/store.ts'
import { parseListParams } from '../src/host/routes.ts'

const PREFIX = '/api/ollama-monitor'

// ---- 载体：临时文件库 + 真实 OllamaMonitor 实例的 handleRoute ----

let dir = ''
let root: Context | null = null
let svc: OllamaMonitor | null = null
let homeBackup: string | undefined

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'om-rt-'))
  // 隔离：migrateFromBak 从 $HOME/.dsh/storages/... 读旧 .bak 会污染测试库。
  homeBackup = process.env.HOME
  process.env.HOME = join(dir, 'fake-home')
})

afterAll(() => {
  if (svc) { try { svc.disposed = true } catch { /* ignore */ } }
  if (root) { try { root.fiber.dispose() } catch { /* ignore */ } }
  if (homeBackup !== undefined) process.env.HOME = homeBackup
  if (dir) { try { rmSync(dir, { recursive: true, force: true }) } catch { /* ignore */ } }
})

function freshMonitor(dbName: string): OllamaMonitor {
  if (svc) { try { svc.disposed = true } catch { /* ignore */ } }
  if (root) { try { root.fiber.dispose() } catch { /* ignore */ } }
  root = new Context()
  const child = root.plugin(() => {})
  child.ctx.reflect.provide('webServer', { register() {} })
  svc = new OllamaMonitor(child.ctx, {
    retentionDays: 7,
    dbPath: join(dir, dbName),
    staleAfterMinutes: 30,
  })
  svc.disposed = true // 不跑 journalctl / 定时器（《05-测试书》约束）
  return svc
}

// 冻结数据集：4 个任务（start_ts = 真实过去 3~10 分钟，避免 startupReconcile
// 置 stale——脏行时间用真实过去是 03-task 执行日志的构造修正惯例）。
// 104 为 stale 锚点（issue #33：?status=stale 过滤的回归数据）。
const NOW0 = Date.now()
const T1 = NOW0 - 3 * 60 * 1000
const T2 = NOW0 - 5 * 60 * 1000
const T3 = NOW0 - 10 * 60 * 1000

function seed(m: OllamaMonitor): void {
  upsertTask(m.db, { taskId: 101, startTs: T1, endTs: null, status: 'running', createdTs: T1, lastEventTs: T1 })
  upsertTask(m.db, { taskId: 102, startTs: T2, endTs: T2 + 60000, status: 'completed', createdTs: T2, lastEventTs: T2 + 60000 })
  upsertTask(m.db, { taskId: 103, startTs: T3, endTs: T3 + 60000, status: 'completed', createdTs: T3, lastEventTs: T3 + 60000 })
  upsertTask(m.db, { taskId: 104, startTs: T3, endTs: T3 + 60000, status: 'stale', createdTs: T3, lastEventTs: T3 + 60000 })
}

// ---- HTTP 打点 ----

let server: Server | null = null
let baseUrl = ''

beforeAll(async () => {
  const m = freshMonitor('routes.sqlite')
  seed(m)
  server = createServer((req, res) => dispatchRoute(req, res, {
    db: m.db, busy: m.busy, retentionMs: m.retentionMs,
    rowToTask: (row) => m.rowToTask(row),
  }))
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const addr = server.address()
  baseUrl = `http://127.0.0.1:${typeof addr === 'object' && addr !== null ? addr.port : 0}`
})

afterAll(() => {
  if (server) server.close()
})

async function req(path: string) {
  const res = await fetch(baseUrl + path)
  const text = await res.text()
  let body: unknown = null
  try { body = text === '' ? null : JSON.parse(text) } catch { body = null }
  return { status: res.status, headers: res.headers, body, text }
}

// ---- 结构比对（验收口径 1：逐字段一致，timestamp 允许不同）----

// 预期内差异白名单（执行书 §五验收 1）：500 分支补 Cache-Control 头（A-3-3）、
// 列表/详情新增 createdAt 字段（A-6）——两处都在调用方显式断言，不混进结构 diff。
function shapeOf(x: unknown): unknown {
  if (Array.isArray(x)) return x.map(shapeOf)
  if (x !== null && typeof x === 'object') {
    const o: Record<string, unknown> = {}
    for (const k of Object.keys(x).sort()) o[k] = shapeOf((x as Record<string, unknown>)[k])
    return o
  }
  return typeof x
}

function withoutKeys(x: unknown, keys: string[]): unknown {
  if (Array.isArray(x)) return x.map(v => withoutKeys(v, keys))
  if (x !== null && typeof x === 'object') {
    const o: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(x)) if (!keys.includes(k)) o[k] = v
    return o
  }
  return x
}

// 简易可写响应 mock（记录 writeHead/end，收集 body）。
class WritableMock {
  #onHead: () => void
  #onEnd: (chunk?: string) => void
  #finished: (() => void)[] = []
  statusCode = 0
  headers = new Headers()
  constructor(onHead: () => void, onEnd: (chunk?: string) => void) { this.#onHead = onHead; this.#onEnd = onEnd }
  writeHead(status: number, headers?: Record<string, string>) {
    this.statusCode = status
    if (headers) for (const [k, v] of Object.entries(headers)) this.headers.set(k, String(v))
    this.#onHead()
    return this
  }
  end(chunk?: string) {
    this.#onEnd(chunk)
    queueMicrotask(() => { for (const fn of this.#finished) fn() })
  }
  onFinish(fn: () => void) { this.#finished.push(fn) }
}

// ---- RT-1 旧路径回归 ----

describe('RT-1 旧路径回归', () => {
  it('/tasks /task/<id> /stats 结构逐字段一致，仅 timestamp 不同；500 补 Cache-Control 与 createdAt 为预期内差异', async () => {
    const m = freshMonitor('rt1.sqlite')
    seed(m)
    const deps = { db: m.db, busy: m.busy, retentionMs: m.retentionMs, rowToTask: (row: unknown) => m.rowToTask(row as never) }
    const call = (path: string) => new Promise<{ status: number; headers: Headers; text: string }>((resolve) => {
      const chunks: string[] = []
      const res = new WritableMock(() => { chunks.push('') }, (chunk) => { if (chunk !== undefined) chunks.push(chunk) })
      dispatchRoute({ url: path } as never, res as never, deps as never)
      res.onFinish(() => resolve({
        status: res.statusCode,
        headers: res.headers,
        text: chunks.join(''),
      }))
    })

    // 列表
    const r1 = await call(PREFIX + '/tasks')
    const r2 = await call(PREFIX + '/tasks')
    expect(r1.status).toBe(200)
    expect(r2.status).toBe(200)
    const b1 = JSON.parse(r1.text) as { tasks: { taskId: number; createdAt: number }[]; busy: boolean; total?: number }
    const b2 = JSON.parse(r2.text) as { tasks: { taskId: number }[]; busy: boolean }
    // 除 timestamp 外结构逐字段一致（冻结数据集，两次请求间无写入）。
    expect(shapeOf(withoutKeys(b1, ['timestamp']))).toEqual(shapeOf(withoutKeys(b2, ['timestamp'])))
    // 内容一致（冻结数据集，两次请求间无写入）。
    expect(b1.tasks).toEqual(b2.tasks)
    expect(b1.tasks.map(t => t.taskId)).toEqual([101, 102, 104, 103]) // start_ts DESC，同刻按 task_id DESC
    // 旧路径列表无 total（拍板②：total 只在 v1）。
    expect('total' in b1).toBe(false)
    // createdAt 为预期内新增字段（A-6，新旧都补）。
    expect(b1.tasks.every(t => 'createdAt' in t)).toBe(true)
    expect(b1.tasks[0]!.createdAt).toBe(T1)
    // busy 相同。
    expect(b1.busy).toBe(b2.busy)
    // 成功响应头带 no-store（现状保持）。
    expect(r1.headers.get('cache-control')).toBe('no-store')

    // 详情（单数）
    const d1 = await call(PREFIX + '/task/102')
    const d2 = await call(PREFIX + '/task/102')
    expect(d1.status).toBe(200)
    const db1 = JSON.parse(d1.text) as { task: { taskId: number; createdAt: number }; raw: unknown[] }
    expect(db1.task.taskId).toBe(102)
    expect(Array.isArray(db1.raw)).toBe(true)
    expect('createdAt' in db1.task).toBe(true)
    expect(shapeOf(db1)).toEqual(shapeOf(JSON.parse(d2.text)))

    // stats：无增量（R11：不加 total 等新字段）。
    const s1 = await call(PREFIX + '/stats')
    expect(s1.status).toBe(200)
    const sb1 = JSON.parse(s1.text) as Record<string, unknown>
    expect('total' in sb1).toBe(false)
    expect('today' in sb1 && 'days' in sb1 && 'busy' in sb1 && 'timestamp' in sb1).toBe(true)

    // 500 补 Cache-Control：坏 SQL 触发（limit=NaN 抛 datatype mismatch）。
    const e1 = await call(PREFIX + '/tasks?limit=abc')
    expect(e1.status).toBe(500)
    expect(e1.headers.get('cache-control')).toBe('no-store')
    expect(JSON.parse(e1.text).error).toBeTruthy()

    // 404 场景：旧路径空 body（与 v1 不同，RT-6 对照）。
    const nf = await call(PREFIX + '/task/999')
    expect(nf.status).toBe(404)
    expect(nf.text).toBe('')
  })
})

// ---- RT-2 v1 列表 total ----

describe('RT-2 v1 列表 total', () => {
  it('total = countTasks 同 WHERE 行数；空表 total=0 字段不丢', async () => {
    const r = await req(PREFIX + '/v1/tasks')
    expect(r.status).toBe(200)
    const body = r.body as { total: number; tasks: { taskId: number }[] }
    expect(body.total).toBe(4)
    expect(body.tasks.length).toBe(4)
    // 与旧路径任务集一致（同 WHERE）。
    const old = await req(PREFIX + '/tasks')
    expect(body.tasks.map(t => t.taskId).sort()).toEqual((old.body as { tasks: { taskId: number }[] }).tasks.map(t => t.taskId).sort())
    // 过滤条件下 total 与当页一致。
    const f = await req(PREFIX + '/v1/tasks?status=completed')
    expect((f.body as { total: number }).total).toBe(2)
    expect((f.body as { tasks: unknown[] }).tasks.length).toBe(2)
    // 空表：total=0，字段在（窗口函数在此会静默丢字段，两段式任何情况返回一个数）。
    const m = freshMonitor('rt2-empty.sqlite')
    const deps = { db: m.db, busy: false, retentionMs: m.retentionMs, rowToTask: (row: unknown) => m.rowToTask(row as never) }
    const emptyRes = await new Promise<{ status: number; text: string }>((resolve) => {
      const chunks: string[] = []
      const res = new WritableMock(() => { /* head */ }, (c) => { if (c !== undefined) chunks.push(c) })
      dispatchRoute({ url: PREFIX + '/v1/tasks' } as never, res as never, deps as never)
      res.onFinish(() => resolve({ status: res.statusCode, text: chunks.join('') }))
    })
    expect(emptyRes.status).toBe(200)
    const eb = JSON.parse(emptyRes.text) as { total: number }
    expect('total' in eb).toBe(true)
    expect(eb.total).toBe(0)
  })
})

// ---- RT-3 v1 详情复数 ----

describe('RT-3 v1 详情', () => {
  it('/v1/tasks/<id> 与 /v1/task/<id> 都返回 {task, raw}；不存在 id → 404 + {error}', async () => {
    // 复数（《06》v1 形态）
    const p1 = await req(PREFIX + '/v1/tasks/102')
    expect(p1.status).toBe(200)
    expect((p1.body as { task: { taskId: number } }).task.taskId).toBe(102)
    expect(Array.isArray((p1.body as { raw: unknown[] }).raw)).toBe(true)
    // 单数（与旧路径同形，归一到同一 handler）
    const p2 = await req(PREFIX + '/v1/task/102')
    expect(p2.status).toBe(200)
    expect((p2.body as { task: { taskId: number } }).task.taskId).toBe(102)
    expect((p1.body as { task: unknown }).task).toEqual((p2.body as { task: unknown }).task)
    // 两条路径各自返回同一详情（防「顺手统一」破坏一边）。
    expect((p1.body as { raw: unknown }).raw).toEqual((p2.body as { raw: unknown }).raw)
    // 不存在 id → 404 + {error}（两条路径各自断言）。
    const nf1 = await req(PREFIX + '/v1/tasks/999')
    expect(nf1.status).toBe(404)
    expect(nf1.body).toEqual({ error: 'task not found' })
    const nf2 = await req(PREFIX + '/v1/task/999')
    expect(nf2.status).toBe(404)
    expect(nf2.body).toEqual({ error: 'task not found' })
  })
})

// ---- RT-4 v1 参数校验 ----

describe('RT-4 v1 参数校验', () => {
  it('limit=abc/-5 → 400；limit=99999 → clamp 1000；dayStart=abc → 400；offset=-1/status=bogus → 400', async () => {
    const bad = await req(PREFIX + '/v1/tasks?limit=abc')
    expect(bad.status).toBe(400)
    expect(bad.body).toEqual({ error: 'invalid limit' })
    const neg = await req(PREFIX + '/v1/tasks?limit=-5')
    expect(neg.status).toBe(400)
    const zero = await req(PREFIX + '/v1/tasks?limit=0')
    expect(zero.status).toBe(400)
    // > 1000 → clamp 到 1000（《06》上限），正常返回。
    const big = await req(PREFIX + '/v1/tasks?limit=99999')
    expect(big.status).toBe(200)
    expect((big.body as { tasks: unknown[] }).tasks.length).toBe(4)
    expect((big.body as { total: number }).total).toBe(4)
    const ds = await req(PREFIX + '/v1/tasks?dayStart=abc')
    expect(ds.status).toBe(400)
    expect(ds.body).toEqual({ error: 'invalid dayStart' })
    const de = await req(PREFIX + '/v1/tasks?dayEnd=xyz')
    expect(de.status).toBe(400)
    const off = await req(PREFIX + '/v1/tasks?offset=-1')
    expect(off.status).toBe(400)
    expect(off.body).toEqual({ error: 'invalid offset' })
    const st = await req(PREFIX + '/v1/tasks?status=bogus')
    expect(st.status).toBe(400)
    expect(st.body).toEqual({ error: 'invalid status' })
    // issue #33：status=stale 合法（《06》枚举 running/completed/stale），
    // 返回 200 且只命中 stale 行——此前被 400 拒绝，v1 比旧路径还严。
    const stale = await req(PREFIX + '/v1/tasks?status=stale')
    expect(stale.status).toBe(200)
    expect((stale.body as { tasks: { taskId: number; status: string }[] }).tasks.map(t => t.taskId)).toEqual([104])
    expect((stale.body as { tasks: { status: string }[] }).tasks.every(t => t.status === 'stale')).toBe(true)
    expect((stale.body as { total: number }).total).toBe(1)
    // 合法参数正常（completed 共 2 条，offset=0 全取）。
    const ok = await req(PREFIX + '/v1/tasks?limit=2&offset=0&status=completed')
    expect(ok.status).toBe(200)
    expect((ok.body as { tasks: unknown[] }).tasks.length).toBe(2)
    expect((ok.body as { total: number }).total).toBe(2)
  })
})

// ---- RT-5 旧路径参数宽松 ----

describe('RT-5 旧路径参数宽松', () => {
  it('limit=abc 仍 500、limit=-5 仍全表，不因 v1 校验改变', async () => {
    const r1 = await req(PREFIX + '/tasks?limit=abc')
    expect(r1.status).toBe(500) // 现状基线：NaN 进 SQL 抛 datatype mismatch
    const r2 = await req(PREFIX + '/tasks?limit=-5')
    expect(r2.status).toBe(200) // 现状基线：负 LIMIT 静默返回全表
    expect((r2.body as { tasks: unknown[] }).tasks.length).toBe(4)
  })
})

// ---- RT-6 404 响应体 ----

describe('RT-6 404 响应体', () => {
  it('v1 带 {error} + Content-Type；旧路径空 body', async () => {
    const v1 = await req(PREFIX + '/v1/tasks/999')
    expect(v1.status).toBe(404)
    expect(v1.headers.get('content-type')).toBe('application/json')
    expect(v1.body).toEqual({ error: 'task not found' })
    const old = await req(PREFIX + '/task/999')
    expect(old.status).toBe(404)
    expect(old.text).toBe('')
    // 详情 id 非整数：v1 严格（issue #35）→ 400 带 {error}；旧路径维持宽松 404。
    const nan = await req(PREFIX + '/v1/tasks/abc')
    expect(nan.status).toBe(400)
    expect(nan.body).toEqual({ error: 'invalid taskId' })
    const oldNan = await req(PREFIX + '/task/abc')
    expect(oldNan.status).toBe(404)
    expect(oldNan.text).toBe('')
  })
})

// ---- RT-6b v1 详情路径段严格整数（issue #35）----

describe('RT-6b v1 详情路径段严格（issue #35）', () => {
  it('前缀截断形态（12abc/1.5/1e3/空串/超安全整数）→ 400 {error: invalid taskId}；单复数同口径；旧路径维持宽松', async () => {
    // 12abc：原 parseInt=12 返回 task 12，现严格拒绝。
    const a = await req(PREFIX + '/v1/tasks/12abc')
    expect(a.status).toBe(400)
    expect(a.body).toEqual({ error: 'invalid taskId' })
    // 1.5：原 parseInt=1 返回 task 1，现严格拒绝。
    const b = await req(PREFIX + '/v1/tasks/1.5')
    expect(b.status).toBe(400)
    expect(b.body).toEqual({ error: 'invalid taskId' })
    // 1e3：科学计数法同口径拒绝。
    const c = await req(PREFIX + '/v1/tasks/1e3')
    expect(c.status).toBe(400)
    const d = await req(PREFIX + '/v1/tasks/')
    expect(d.status).toBe(400)
    // 超安全整数：静默漂移拒绝（parseStrictInt 的 isSafeInteger 口径）。
    const e = await req(PREFIX + '/v1/tasks/99999999999999999999')
    expect(e.status).toBe(400)
    // 单数路径同口径。
    const f = await req(PREFIX + '/v1/task/12abc')
    expect(f.status).toBe(400)
    expect(f.body).toEqual({ error: 'invalid taskId' })
    // 合法整数路径仍正常（严格校验不吞合法请求）。
    const ok = await req(PREFIX + '/v1/tasks/102')
    expect(ok.status).toBe(200)
    expect((ok.body as { task: { taskId: number } }).task.taskId).toBe(102)
    // 旧路径维持宽松现状：/task/12abc 仍前缀截断命中 task 12 语义（无 task 12
    // → 404 空 body，与改造前一致；不是 400）。
    const lenient = await req(PREFIX + '/task/12abc')
    expect(lenient.status).toBe(404)
    expect(lenient.text).toBe('')
  })
})

// ---- RT-7 stats 无增量 ----

describe('RT-7 stats 无增量', () => {
  it('/v1/stats 响应与旧 /stats 结构一致，无 total、无新字段', async () => {
    const v1 = await req(PREFIX + '/v1/stats')
    const old = await req(PREFIX + '/stats')
    expect(v1.status).toBe(200)
    expect(old.status).toBe(200)
    // 除 timestamp 外结构一致。
    const strip = (b: unknown) => shapeOf(withoutKeys(b, ['timestamp']))
    expect(strip(v1.body)).toEqual(strip(old.body))
    expect('total' in (v1.body as object)).toBe(false)
  })
})

// ---- RT-8 归一分发 ----

describe('RT-8 归一分发', () => {
  it('/v1、/v1/、/v1/unknown → 404；/api/ollama-monitor/v1/tasks/123 复数详情正确命中', async () => {
    const r1 = await req(PREFIX + '/v1')
    expect(r1.status).toBe(404)
    const r2 = await req(PREFIX + '/v1/')
    expect(r2.status).toBe(404)
    const r3 = await req(PREFIX + '/v1/unknown')
    expect(r3.status).toBe(404)
    // v1 404 也带 {error} body（走版本开关）。
    expect(r1.body).toEqual({ error: 'task not found' })
    // 复数详情命中（123 不存在 → 404 带 body，说明进了详情 handler 而非路径未识别的裸 404）。
    const r4 = await req(PREFIX + '/v1/tasks/123')
    expect(r4.status).toBe(404)
    expect(r4.body).toEqual({ error: 'task not found' })
    // 存在的复数详情 id 返回 200。
    const r5 = await req(PREFIX + '/v1/tasks/101')
    expect(r5.status).toBe(200)
    expect((r5.body as { task: { taskId: number } }).task.taskId).toBe(101)
  })
})

// ---- RT-PP mergeLiveProgress（09-task A-6，P1-3 prefill 进度合并）----
// 验收：running 任务 /tasks 响应含 livePromptProgress/livePromptTokPerSec（内存
// 合并值）；completed 任务两字段为 null（消失语义，验收 3）。
// 载体：真实 OllamaMonitor 实例的 handleRoute（service 侧 mergeLiveProgress 在
// rowToTask dep 里），内存 tasks Map 预置进度，库走临时文件。

describe('RT-PP mergeLiveProgress', () => {
  it('running 任务响应含内存进度；completed 任务两字段为 null', async () => {
    const m = freshMonitor('rtpp.sqlite')
    // 库行：101 running（T1）、102 completed（T2）。
    upsertTask(m.db, { taskId: 101, startTs: T1, endTs: null, status: 'running', createdTs: T1, lastEventTs: T1 })
    upsertTask(m.db, { taskId: 102, startTs: T2, endTs: T2 + 60000, status: 'completed', createdTs: T2, lastEventTs: T2 + 60000 })
    // 内存镜像：把两行加载进内存，再给 running 任务置进度（模拟 prompt-progress 到达）。
    for (const row of queryTasks(m.db, { limit: 10 })) m.tasks.set(row.task_id, m.rowToTask(row))
    const mem101 = m.tasks.get(101)!
    mem101.livePromptProgress = 0.42
    mem101.livePromptTokPerSec = 5281.3

    // 走真实 handleRoute（service 侧 mergeLiveProgress 包在 rowToTask dep）。
    const call = (path: string) => new Promise<{ status: number; text: string }>((resolve) => {
      const chunks: string[] = []
      const res = new WritableMock(() => { /* head */ }, (c) => { if (c !== undefined) chunks.push(c) })
      m.handleRoute({ url: path } as never, res as never)
      res.onFinish(() => resolve({ status: res.statusCode, text: chunks.join('') }))
    })

    const list = await call(PREFIX + '/tasks')
    expect(list.status).toBe(200)
    const body = JSON.parse(list.text) as { tasks: { taskId: number; livePromptProgress: number | null; livePromptTokPerSec: number | null }[] }
    const t101 = body.tasks.find(t => t.taskId === 101)!
    const t102 = body.tasks.find(t => t.taskId === 102)!
    // running：内存进度合并进响应。
    expect(t101.livePromptProgress).toBe(0.42)
    expect(t101.livePromptTokPerSec).toBe(5281.3)
    // completed：不合并（消失语义），两字段为 null。
    expect(t102.livePromptProgress).toBeNull()
    expect(t102.livePromptTokPerSec).toBeNull()

    // 详情同样合并（与列表口径一致）。
    const detail = await call(PREFIX + '/task/101')
    expect(detail.status).toBe(200)
    const db101 = JSON.parse(detail.text) as { task: { livePromptProgress: number | null; livePromptTokPerSec: number | null } }
    expect(db101.task.livePromptProgress).toBe(0.42)
    expect(db101.task.livePromptTokPerSec).toBe(5281.3)
  })
})
// ---- RT-9 v1 严格整数校验（issue #4）----
// 复现（issue 原文）：parseListParams(new URLSearchParams('limit=1.5&offset=2abc&dayStart=1e3'), true)
// 返回 limit=1、offset=2、dayStart=1——parseInt 前缀截断把小数/科学计数法/
// 尾随字符静默吞掉，客户端拿到错误时间窗和分页无法察觉。修法：完整十进制
// 字符串校验 + Number.isSafeInteger；逐字段单独传非法值，断言 400 + 对应字段
// 错误（错误在 SQL 执行前抛出 → 不进 SQL，200 结构对照即证）。
// 非法输入集：1.5（小数）、2abc（尾随字符）、1e3（科学计数法）、空串（缺省
// 与空串区分）、9007199254740993（超安全整数，精度已漂移）。

describe('RT-9 v1 严格整数校验（issue #4）', () => {
  // 非法输入 × 字段矩阵：单参数单独传，断言 400 + 对应字段错误。
  const badInputs = ['1.5', '2abc', '1e3', '', '9007199254740993']

  it('/v1/tasks：limit/offset/dayStart/dayEnd 逐字段 400，不进 SQL', async () => {
    for (const bad of badInputs) {
      for (const [field, expectErr] of [
        ['limit', 'invalid limit'],
        ['offset', 'invalid offset'],
        ['dayStart', 'invalid dayStart'],
        ['dayEnd', 'invalid dayEnd'],
      ] as const) {
        const r = await req(`${PREFIX}/v1/tasks?${field}=${bad}`)
        expect(r.status, `${field}=${bad}`).toBe(400)
        expect(r.body, `${field}=${bad}`).toEqual({ error: expectErr })
      }
    }
    // 合法对照：offset=0 全量 200（非法值不进 SQL 的旁证——同库同数据，
    // 仅把非法值换成 0 即恢复正常）。
    const ok = await req(`${PREFIX}/v1/tasks?limit=100&offset=0&dayStart=${T3}&dayEnd=${NOW0}`)
    expect(ok.status).toBe(200)
    expect((ok.body as { tasks: unknown[] }).tasks.length).toBe(4)
  })

  it('/v1/tasks 直接调用：issue 复现参数不再静默截断', () => {
    // 复现参数三字段同传（原实测 limit=1、offset=2、dayStart=1）→ v1 抛 Error。
    expect(() => parseListParams(new URLSearchParams('limit=1.5&offset=2abc&dayStart=1e3'), true))
      .toThrow('invalid limit')
    // 逐字段单传逐一断言（任一字段非法即抛，不依赖字段顺序）。
    expect(() => parseListParams(new URLSearchParams('limit=1.5'), true)).toThrow('invalid limit')
    expect(() => parseListParams(new URLSearchParams('offset=2abc'), true)).toThrow('invalid offset')
    expect(() => parseListParams(new URLSearchParams('dayStart=1e3'), true)).toThrow('invalid dayStart')
    // 合法参数（含边界）不抛。
    expect(() => parseListParams(new URLSearchParams('limit=1&offset=0&dayStart=1'), true)).not.toThrow()
  })

  it('/v1/tasks：offset=0、limit=1、limit=1001、缺省、合法时间戳行为不变', async () => {
    // limit=1 → 只取 1 条；offset=0 → 从头取（上限行为不变）。
    const l1 = await req(`${PREFIX}/v1/tasks?limit=1&offset=0`)
    expect(l1.status).toBe(200)
    expect((l1.body as { tasks: unknown[] }).tasks.length).toBe(1)
    // 缺省 limit=100/offset=0 → 全量 4 条。
    const def = await req(`${PREFIX}/v1/tasks`)
    expect(def.status).toBe(200)
    expect((def.body as { tasks: unknown[] }).tasks.length).toBe(4)
    // limit=1001 → clamp 到 1000（合法超限截断规则保留），200 全量。
    const clamp = await req(`${PREFIX}/v1/tasks?limit=1001`)
    expect(clamp.status).toBe(200)
    expect((clamp.body as { tasks: unknown[] }).tasks.length).toBe(4)
    expect((clamp.body as { total: number }).total).toBe(4)
    // 合法时间戳（真实过去毫秒）正常过滤：dayStart=T2 命中 T2/T1 两条。
    const win = await req(`${PREFIX}/v1/tasks?dayStart=${T2}`)
    expect(win.status).toBe(200)
    expect((win.body as { tasks: { taskId: number }[] }).tasks.map(t => t.taskId).sort()).toEqual([101, 102])
    // dayEnd 开区间：dayEnd=T2 排除 start_ts ≥ T2（101/102），只剩 103/104。
    const open = await req(`${PREFIX}/v1/tasks?dayEnd=${T2}`)
    expect(open.status).toBe(200)
    expect((open.body as { tasks: { taskId: number }[] }).tasks.map(t => t.taskId).sort()).toEqual([103, 104])
    // 合法负数 offset 拒绝口径不变（-1 → 400，RT-4 既有断言的补强）。
    const neg = await req(`${PREFIX}/v1/tasks?offset=-1`)
    expect(neg.status).toBe(400)
  })

  it('/v1/tasks 旧路径宽松现状不变（limit=1.5 仍前缀截断、abc 仍 500）', async () => {
    // 旧路径验收口径 1：不收紧（《06》旧路径维持宽松现状）。
    const r1 = await req(`${PREFIX}/tasks?limit=1.5`)
    expect(r1.status).toBe(200) // parseInt 前缀截断成 1 → 合法查询（现状）
    expect((r1.body as { tasks: unknown[] }).tasks.length).toBe(1)
    const r2 = await req(`${PREFIX}/tasks?limit=abc`)
    expect(r2.status).toBe(500) // NaN 进 SQL（现状基线，RT-5 已断言，此处复证）
  })

  it('/v1/anomalies：limit/offset/dayStart/dayEnd 逐字段 400', async () => {
    for (const bad of badInputs) {
      for (const [field, expectErr] of [
        ['limit', 'invalid limit'],
        ['offset', 'invalid offset'],
        ['dayStart', 'invalid dayStart'],
        ['dayEnd', 'invalid dayEnd'],
      ] as const) {
        const r = await req(`${PREFIX}/v1/anomalies?${field}=${bad}`)
        expect(r.status, `${field}=${bad}`).toBe(400)
        expect(r.body, `${field}=${bad}`).toEqual({ error: expectErr })
      }
    }
    // 合法对照：limit=1/offset=0/合法时间戳 → 200（不进 SQL 旁证）。
    const ok = await req(`${PREFIX}/v1/anomalies?limit=1&offset=0&dayStart=${T3}&dayEnd=${NOW0}`)
    expect(ok.status).toBe(200)
  })

  it('/v1/stats/slow：limit 逐字段 400；/v1/stats/by-endpoint 时间窗逐字段 400', async () => {
    for (const bad of badInputs) {
      const s = await req(`${PREFIX}/v1/stats/slow?limit=${bad}`)
      expect(s.status, `slow limit=${bad}`).toBe(400)
      expect(s.body, `slow limit=${bad}`).toEqual({ error: 'invalid limit' })
      const b = await req(`${PREFIX}/v1/stats/by-endpoint?dayStart=${bad}`)
      expect(b.status, `by-endpoint dayStart=${bad}`).toBe(400)
      expect(b.body, `by-endpoint dayStart=${bad}`).toEqual({ error: 'invalid dayStart' })
    }
    // 合法对照：slow 默认 limit、by-endpoint 合法窗口 → 200。
    const okS = await req(`${PREFIX}/v1/stats/slow?limit=20&dayStart=${T3}`)
    expect(okS.status).toBe(200)
    const okB = await req(`${PREFIX}/v1/stats/by-endpoint?dayStart=${T3}&dayEnd=${NOW0}`)
    expect(okB.status).toBe(200)
  })

  it('/v1/cache/peaks 与 /v1/cache/save-stats：dayStart/dayEnd 逐字段 400', async () => {
    for (const bad of badInputs) {
      for (const [path, field, expectErr] of [
        [`${PREFIX}/v1/cache/peaks`, 'dayStart', 'invalid dayStart'],
        [`${PREFIX}/v1/cache/save-stats`, 'dayStart', 'invalid dayStart'],
      ] as const) {
        const r = await req(`${path}?${field}=${bad}`)
        expect(r.status, `${path} ${field}=${bad}`).toBe(400)
        expect(r.body, `${path} ${field}=${bad}`).toEqual({ error: expectErr })
      }
    }
    // 合法对照（dayStart 必填）：合法毫秒 → 200。
    const ok1 = await req(`${PREFIX}/v1/cache/peaks?dayStart=${T3}`)
    expect(ok1.status).toBe(200)
    const ok2 = await req(`${PREFIX}/v1/cache/save-stats?dayStart=${T3}&dayEnd=${NOW0}`)
    expect(ok2.status).toBe(200)
  })

  it('/v1/cache/peaks：dayStart 缺省仍 400 required（缺省与空串区分，不被空串 400 吞掉）', async () => {
    // 不传 dayStart → 先过空值判断抛 'dayStart required'（非 invalid dayStart）。
    const missing = await req(`${PREFIX}/v1/cache/peaks`)
    expect(missing.status).toBe(400)
    expect(missing.body).toEqual({ error: 'dayStart required' })
    // 空串 → 严格校验抛 invalid dayStart（区分于缺省）。
    const empty = await req(`${PREFIX}/v1/cache/peaks?dayStart=`)
    expect(empty.status).toBe(400)
    expect(empty.body).toEqual({ error: 'invalid dayStart' })
  })

  it('/v1/metrics：dayStart/dayEnd 逐字段 400（metric 枚举不回归）', async () => {
    for (const bad of badInputs) {
      for (const field of ['dayStart', 'dayEnd'] as const) {
        const r = await req(`${PREFIX}/v1/metrics?metric=memory&${field}=${bad}`)
        expect(r.status, `metrics ${field}=${bad}`).toBe(400)
        expect(r.body, `metrics ${field}=${bad}`).toEqual({ error: `invalid ${field}` })
      }
    }
    // 合法对照：合法窗口 → 200（空点集也是 200）。
    const ok = await req(`${PREFIX}/v1/metrics?metric=memory&dayStart=${T3}&dayEnd=${NOW0}`)
    expect(ok.status).toBe(200)
  })

  it('/gpu/history（旧路径但严格 400 语义）：gpu/limit/dayStart/dayEnd 逐字段 400', async () => {
    for (const bad of badInputs) {
      for (const [field, expectErr] of [
        ['gpu', 'invalid gpu'],
        ['limit', 'invalid limit'],
        ['dayStart', 'invalid dayStart'],
        ['dayEnd', 'invalid dayEnd'],
      ] as const) {
        const r = await req(`${PREFIX}/gpu/history?${field}=${bad}`)
        expect(r.status, `${field}=${bad}`).toBe(400)
        expect(r.body, `${field}=${bad}`).toEqual({ error: expectErr })
      }
    }
    // 合法对照：gpu=0 缺省 + 合法窗口 + limit → 200。
    const ok = await req(`${PREFIX}/gpu/history?gpu=0&dayStart=${T3}&dayEnd=${NOW0}&limit=10`)
    expect(ok.status).toBe(200)
  })
})
