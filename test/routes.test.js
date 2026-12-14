// 路由单测（node --test，零依赖）：P0-6 API 版本化 v1。
// 用例表见 docs/suggestion/05-task/执行书.md §三 A-5（RT-1~RT-8，8 个用例）。
// 载体：node:sqlite :memory: 库（《05-测试书》测试数据卫生，不碰生产库与真实
// journal）+ node:http 临时 server 挂真实 handleRoute 同款分发
// （index.js dispatchRoute 纯分发函数，deps 注入内存库）。
// 冻结数据集在测试文件内构造（执行书 §八红线自查）。
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { OllamaMonitor, dispatchRoute } from '../index.js'
import { openDatabase, upsertTask } from '../store.js'

const PREFIX = '/api/ollama-monitor'

// ---- 载体：:memory: 库 + 真实 OllamaMonitor 实例的 handleRoute ----

let dir = null
let root = null
let svc = null
let homeBackup = null

before(() => {
  dir = mkdtempSync(join(tmpdir(), 'om-rt-'))
  // 隔离：migrateFromBak 从 $HOME/.dsh/storages/... 读旧 .bak 会污染测试库。
  homeBackup = process.env.HOME
  process.env.HOME = join(dir, 'fake-home')
})

after(() => {
  if (svc) { try { svc.disposed = true } catch {} }
  if (root) { try { root.dispose() } catch {} }
  if (homeBackup !== null) process.env.HOME = homeBackup
  if (dir) { try { rmSync(dir, { recursive: true, force: true }) } catch {} }
})

function freshMonitor(dbName) {
  if (svc) { try { svc.disposed = true } catch {} }
  if (root) { try { root.dispose() } catch {} }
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

// 冻结数据集：3 个任务（start_ts = 真实过去 3~10 分钟，避免 startupReconcile
// 置 stale——脏行时间用真实过去是 03-task 执行日志的构造修正惯例）。
const NOW0 = Date.now()
const T1 = NOW0 - 3 * 60 * 1000
const T2 = NOW0 - 5 * 60 * 1000
const T3 = NOW0 - 10 * 60 * 1000

function seed(m, dbName) {
  upsertTask(m.db, { taskId: 101, startTs: T1, endTs: null, status: 'running', createdTs: T1, lastEventTs: T1 })
  upsertTask(m.db, { taskId: 102, startTs: T2, endTs: T2 + 60000, status: 'completed', createdTs: T2, lastEventTs: T2 + 60000 })
  upsertTask(m.db, { taskId: 103, startTs: T3, endTs: T3 + 60000, status: 'completed', createdTs: T3, lastEventTs: T3 + 60000 })
}

// ---- HTTP 打点 ----

let server = null
let baseUrl = null

before(async () => {
  const m = freshMonitor('routes.sqlite')
  seed(m, 'routes.sqlite')
  server = createServer((req, res) => dispatchRoute(req, res, {
    db: m.db, busy: m.busy, retentionMs: m.retentionMs,
    rowToTask: (row) => m.rowToTask(row),
  }))
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  baseUrl = `http://127.0.0.1:${server.address().port}`
})

after(() => {
  if (server) server.close()
})

async function req(path) {
  const res = await fetch(baseUrl + path)
  const text = await res.text()
  let body = null
  try { body = text === '' ? null : JSON.parse(text) } catch { body = null }
  return { status: res.status, headers: res.headers, body, text }
}

// ---- 结构比对（验收口径 1：逐字段一致，timestamp 允许不同）----

// 预期内差异白名单（执行书 §五验收 1）：500 分支补 Cache-Control 头（A-3-3）、
// 列表/详情新增 createdAt 字段（A-6）——两处都在调用方显式断言，不混进结构 diff。
function shapeOf(x) {
  if (Array.isArray(x)) return x.map(shapeOf)
  if (x !== null && typeof x === 'object') {
    const o = {}
    for (const k of Object.keys(x).sort()) o[k] = shapeOf(x[k])
    return o
  }
  return typeof x
}

function withoutKeys(x, keys) {
  if (Array.isArray(x)) return x.map(v => withoutKeys(v, keys))
  if (x !== null && typeof x === 'object') {
    const o = {}
    for (const [k, v] of Object.entries(x)) if (!keys.includes(k)) o[k] = v
    return o
  }
  return x
}

// 旧路径列表/详情/统计的响应头（不含 500 补丁——那是预期内差异，RT-1 单独断言）。
function headersOf(res) {
  const h = {}
  for (const [k, v] of res.headers.entries()) h[k] = v
  return h
}

// ---- RT-1 旧路径回归：三个旧路径响应结构逐字段一致（仅 timestamp 允许不同）----

test('RT-1 旧路径回归：/tasks /task/<id> /stats 结构逐字段一致，仅 timestamp 不同；500 补 Cache-Control 与 createdAt 为预期内差异', async () => {
  const m = freshMonitor('rt1.sqlite')
  seed(m, 'rt1.sqlite')
  const deps = { db: m.db, busy: m.busy, retentionMs: m.retentionMs, rowToTask: (row) => m.rowToTask(row) }
  const call = (path) => new Promise((resolve) => {
    const chunks = []
    const res = new WritableMock((head) => { chunks.push(head) }, (chunk) => { if (chunk !== undefined) chunks.push(chunk) })
    dispatchRoute({ url: path }, res, deps)
    res.onFinish(() => resolve({
      status: res.statusCode,
      headers: res.headers,
      text: chunks.join(''),
    }))
  })

  // 列表
  const r1 = await call(PREFIX + '/tasks')
  const r2 = await call(PREFIX + '/tasks')
  assert.equal(r1.status, 200)
  assert.equal(r2.status, 200)
  const b1 = JSON.parse(r1.text)
  const b2 = JSON.parse(r2.text)
  // 除 timestamp 外结构逐字段一致（冻结数据集，两次请求间无写入）。
  assert.deepEqual(
    shapeOf(withoutKeys(b1, ['timestamp'])),
    shapeOf(withoutKeys(b2, ['timestamp'])),
  )
  // 内容一致（冻结数据集，两次请求间无写入）。
  assert.deepEqual(b1.tasks, b2.tasks)
  assert.deepEqual(b1.tasks.map(t => t.taskId), [101, 102, 103]) // start_ts DESC
  // 旧路径列表无 total（拍板②：total 只在 v1）。
  assert.ok(!('total' in b1), 'old list must not contain total')
  // createdAt 为预期内新增字段（A-6，新旧都补）。
  assert.ok(b1.tasks.every(t => 'createdAt' in t), 'createdAt expected in old path too')
  assert.equal(b1.tasks[0].createdAt, T1)
  // busy 相同。
  assert.equal(b1.busy, b2.busy)
  // 成功响应头带 no-store（现状保持）。
  assert.equal(r1.headers.get('cache-control'), 'no-store')

  // 详情（单数）
  const d1 = await call(PREFIX + '/task/102')
  const d2 = await call(PREFIX + '/task/102')
  assert.equal(d1.status, 200)
  const db1 = JSON.parse(d1.text)
  assert.equal(db1.task.taskId, 102)
  assert.ok(Array.isArray(db1.raw))
  assert.ok('createdAt' in db1.task, 'createdAt expected in detail too')
  assert.deepEqual(shapeOf(db1), shapeOf(JSON.parse(d2.text)))

  // stats：无增量（R11：不加 total 等新字段）。
  const s1 = await call(PREFIX + '/stats')
  assert.equal(s1.status, 200)
  const sb1 = JSON.parse(s1.text)
  assert.ok(!('total' in sb1), 'stats must not gain total')
  assert.ok('today' in sb1 && 'days' in sb1 && 'busy' in sb1 && 'timestamp' in sb1)

  // 500 补 Cache-Control：坏 SQL 触发（limit=NaN 抛 datatype mismatch）。
  const e1 = await call(PREFIX + '/tasks?limit=abc')
  assert.equal(e1.status, 500)
  assert.equal(e1.headers.get('cache-control'), 'no-store', '500 must carry Cache-Control: no-store (A-3-3, expected diff)')
  assert.ok(JSON.parse(e1.text).error)

  // 404 场景：旧路径空 body（与 v1 不同，RT-6 对照）。
  const nf = await call(PREFIX + '/task/999')
  assert.equal(nf.status, 404)
  assert.equal(nf.text, '')
})

// 简易可写响应 mock（记录 writeHead/end，收集 body）。
class WritableMock {
  #onHead
  #onEnd
  #finished = []
  statusCode = 0
  headers = new Headers()
  constructor(onHead, onEnd) { this.#onHead = onHead; this.#onEnd = onEnd }
  writeHead(status, headers) {
    this.statusCode = status
    if (headers) for (const [k, v] of Object.entries(headers)) this.headers.set(k, String(v))
    this.#onHead(null)
    return this
  }
  end(chunk) {
    this.#onEnd(chunk)
    queueMicrotask(() => { for (const fn of this.#finished) fn() })
  }
  onFinish(fn) { this.#finished.push(fn) }
}

// ---- RT-2 v1 列表 total ----

test('RT-2 v1 列表含 total = countTasks 同 WHERE 行数；空表 total=0 字段不丢', async () => {
  const r = await req(PREFIX + '/v1/tasks')
  assert.equal(r.status, 200)
  assert.equal(r.body.total, 3)
  assert.equal(r.body.tasks.length, 3)
  // 与旧路径任务集一致（同 WHERE）。
  const old = await req(PREFIX + '/tasks')
  assert.deepEqual(r.body.tasks.map(t => t.taskId).sort(), old.body.tasks.map(t => t.taskId).sort())
  // 过滤条件下 total 与当页一致。
  const f = await req(PREFIX + '/v1/tasks?status=completed')
  assert.equal(f.body.total, 2)
  assert.equal(f.body.tasks.length, 2)
  // 空表：total=0，字段在（窗口函数在此会静默丢字段，两段式任何情况返回一个数）。
  const m = freshMonitor('rt2-empty.sqlite')
  const deps = { db: m.db, busy: false, retentionMs: m.retentionMs, rowToTask: (row) => m.rowToTask(row) }
  const emptyRes = await new Promise((resolve) => {
    const chunks = []
    const res = new WritableMock(() => {}, (c) => { if (c !== undefined) chunks.push(c) })
    dispatchRoute({ url: PREFIX + '/v1/tasks' }, res, deps)
    res.onFinish(() => resolve({ status: res.statusCode, text: chunks.join('') }))
  })
  assert.equal(emptyRes.status, 200)
  const eb = JSON.parse(emptyRes.text)
  assert.ok('total' in eb, 'total field must exist on empty table')
  assert.equal(eb.total, 0)
})

// ---- RT-3 v1 详情复数 ----

test('RT-3 v1 详情：/v1/tasks/<id> 与 /v1/task/<id> 都返回 {task, raw}；不存在 id → 404 + {error}；两条路径各自断言', async () => {
  // 复数（《06》v1 形态）
  const p1 = await req(PREFIX + '/v1/tasks/102')
  assert.equal(p1.status, 200)
  assert.equal(p1.body.task.taskId, 102)
  assert.ok(Array.isArray(p1.body.raw))
  // 单数（与旧路径同形，归一到同一 handler）
  const p2 = await req(PREFIX + '/v1/task/102')
  assert.equal(p2.status, 200)
  assert.equal(p2.body.task.taskId, 102)
  assert.deepEqual(p1.body.task, p2.body.task)
  // 两条路径各自返回同一详情（防「顺手统一」破坏一边）。
  assert.deepEqual(p1.body.raw, p2.body.raw)
  // 不存在 id → 404 + {error}（两条路径各自断言）。
  const nf1 = await req(PREFIX + '/v1/tasks/999')
  assert.equal(nf1.status, 404)
  assert.deepEqual(nf1.body, { error: 'task not found' })
  const nf2 = await req(PREFIX + '/v1/task/999')
  assert.equal(nf2.status, 404)
  assert.deepEqual(nf2.body, { error: 'task not found' })
})

// ---- RT-4 v1 参数校验 ----

test('RT-4 v1 参数校验：limit=abc/-5 → 400；limit=99999 → clamp 1000；dayStart=abc → 400；offset=-1/status=bogus → 400', async () => {
  const bad = await req(PREFIX + '/v1/tasks?limit=abc')
  assert.equal(bad.status, 400)
  assert.deepEqual(bad.body, { error: 'invalid limit' })
  const neg = await req(PREFIX + '/v1/tasks?limit=-5')
  assert.equal(neg.status, 400)
  const zero = await req(PREFIX + '/v1/tasks?limit=0')
  assert.equal(zero.status, 400)
  // > 1000 → clamp 到 1000（《06》上限），正常返回。
  const big = await req(PREFIX + '/v1/tasks?limit=99999')
  assert.equal(big.status, 200)
  assert.equal(big.body.tasks.length, 3) // 数据集只有 3 条，clamp 不报错
  assert.equal(big.body.total, 3)
  const ds = await req(PREFIX + '/v1/tasks?dayStart=abc')
  assert.equal(ds.status, 400)
  assert.deepEqual(ds.body, { error: 'invalid dayStart' })
  const de = await req(PREFIX + '/v1/tasks?dayEnd=xyz')
  assert.equal(de.status, 400)
  const off = await req(PREFIX + '/v1/tasks?offset=-1')
  assert.equal(off.status, 400)
  assert.deepEqual(off.body, { error: 'invalid offset' })
  const st = await req(PREFIX + '/v1/tasks?status=bogus')
  assert.equal(st.status, 400)
  assert.deepEqual(st.body, { error: 'invalid status' })
  // 合法参数正常（completed 共 2 条，offset=0 全取）。
  const ok = await req(PREFIX + '/v1/tasks?limit=2&offset=0&status=completed')
  assert.equal(ok.status, 200)
  assert.equal(ok.body.tasks.length, 2)
  assert.equal(ok.body.total, 2)
})

// ---- RT-5 旧路径参数宽松 ----

test('RT-5 旧路径参数宽松：limit=abc 仍 500、limit=-5 仍全表，不因 v1 校验改变', async () => {
  const r1 = await req(PREFIX + '/tasks?limit=abc')
  assert.equal(r1.status, 500) // 现状基线：NaN 进 SQL 抛 datatype mismatch
  const r2 = await req(PREFIX + '/tasks?limit=-5')
  assert.equal(r2.status, 200) // 现状基线：负 LIMIT 静默返回全表
  assert.equal(r2.body.tasks.length, 3)
})

// ---- RT-6 404 响应体 ----

test('RT-6 404 响应体：v1 带 {error} + Content-Type；旧路径空 body', async () => {
  const v1 = await req(PREFIX + '/v1/tasks/999')
  assert.equal(v1.status, 404)
  assert.equal(v1.headers.get('content-type'), 'application/json')
  assert.deepEqual(v1.body, { error: 'task not found' })
  const old = await req(PREFIX + '/task/999')
  assert.equal(old.status, 404)
  assert.equal(old.text, '')
  // 详情 id 非整数：v1 也 404 带 body。
  const nan = await req(PREFIX + '/v1/tasks/abc')
  assert.equal(nan.status, 404)
  assert.deepEqual(nan.body, { error: 'task not found' })
})

// ---- RT-7 stats 无增量 ----

test('RT-7 /v1/stats 响应与旧 /stats 结构一致，无 total、无新字段', async () => {
  const v1 = await req(PREFIX + '/v1/stats')
  const old = await req(PREFIX + '/stats')
  assert.equal(v1.status, 200)
  assert.equal(old.status, 200)
  // 除 timestamp 外结构一致。
  const strip = (b) => shapeOf(withoutKeys(b, ['timestamp']))
  assert.deepEqual(strip(v1.body), strip(old.body))
  assert.ok(!('total' in v1.body), 'stats must not gain total')
})

// ---- RT-8 归一分发 ----

test('RT-8 归一分发：/v1、/v1/、/v1/unknown → 404；/api/ollama-monitor/v1/tasks/123 复数详情正确命中', async () => {
  const r1 = await req(PREFIX + '/v1')
  assert.equal(r1.status, 404)
  const r2 = await req(PREFIX + '/v1/')
  assert.equal(r2.status, 404)
  const r3 = await req(PREFIX + '/v1/unknown')
  assert.equal(r3.status, 404)
  // v1 404 也带 {error} body（走版本开关）。
  assert.deepEqual(r1.body, { error: 'task not found' })
  // 复数详情命中（123 不存在 → 404 带 body，说明进了详情 handler 而非路径未识别的裸 404）。
  const r4 = await req(PREFIX + '/v1/tasks/123')
  assert.equal(r4.status, 404)
  assert.deepEqual(r4.body, { error: 'task not found' })
  // 存在的复数详情 id 返回 200。
  const r5 = await req(PREFIX + '/v1/tasks/101')
  assert.equal(r5.status, 200)
  assert.equal(r5.body.task.taskId, 101)
})
