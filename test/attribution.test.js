// P0-4 止血批验收测试（node:test，零依赖）：AT-1~AT-7 七用例。
// 用例表见 docs/suggestion/04-task/执行书.md §二 A-5；fixture 行形态见
// fixtures/p04-attribution.log（构造分支：本机无并发场景，12-11 全天 release
// 100% slot 0——讨论书 §三、深度研究书 §6.2，直接构造不伪造并发时段）。
//
// 载体：node:test + 真实 OllamaMonitor 实例（cordis 最小 Context + 假
// webServer，与 test/state-machine.test.js 同构）；库用 mkdtemp 临时文件；
// HOME 隔离防空 .bak 污染（03-task 执行日志惯例）；不真启动 journalctl。
// 时间注入：事件行时间戳用固定基准 T0（今天 10 点）+ 偏移；脏行/加载路径
// 用真实过去（T0 可能在未来，03-task 执行日志惯例）。
//
// 载体（与执行书 A-5 一致）：node:test .js（与 test/state-machine.test.js /
// routes.test.js 同载体）。06-task 后 package.json test 脚本为「vitest run &&
// node --test 两段、显式枚举文件」，本文件已追加进 node --test 段（见执行日志
// 决定 6），两段式均跑、回归不丢。
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { OllamaMonitor } from '../index.js'
import { parseLine } from '../parser.js'
import { getRawLines } from '../store.js'

const MIN = 60 * 1000

// ---- 载体 ----

let dir = null
let svc = null
let root = null
let homeBackup = null

// 隔离：migrateFromBak 从固定路径 $HOME/.dsh/storages/... 读旧 .bak 会污染
// 测试库（03-task 执行日志惯例）。测试前把 HOME 指到空目录。
function isolateHome() {
  homeBackup = process.env.HOME
  process.env.HOME = join(dir, 'fake-home')
}

function restoreHome() {
  if (homeBackup !== null) process.env.HOME = homeBackup
  homeBackup = null
}

function makeService(dbPath) {
  root = new Context()
  const child = root.plugin(() => {})
  // 假 webServer：OllamaMonitor 构造时注册路由，测试里只需 register 不抛错。
  child.ctx.reflect.provide('webServer', { register() {} })
  return new OllamaMonitor(child.ctx, {
    retentionDays: 7,
    dbPath,
    staleAfterMinutes: 30,
  })
}

before(() => {
  dir = mkdtempSync(join(tmpdir(), 'om-at-'))
  isolateHome()
})

after(() => {
  if (svc) { try { svc.disposed = true } catch {} }
  if (root) { try { root.dispose() } catch {} }
  restoreHome()
  if (dir) { try { rmSync(dir, { recursive: true, force: true }) } catch {} }
})

// 每个用例独立：新建 service 指向临时库。
function fresh(dbName) {
  if (svc) { try { svc.disposed = true } catch {} }
  if (root) { try { root.dispose() } catch {} }
  svc = makeService(join(dir, dbName))
  return svc
}

// ---- 事件构造 ----
// 真实 journal 行形态（与 parser 正则匹配）；时区格式 +0800（无冒号，03-task
// 执行日志惯例：真实 journal 时区格式是 +0800）。

// T0 取"今天"10 点（本地）——事件行时间必须 ≤ 真实 now 附近才能被
// parseTimestamp 正确解析（中文月日分支对"未来 >1 天"会回退一年）。
const T0 = (() => {
  const d = new Date()
  d.setHours(10, 0, 0, 0)
  return d.getTime()
})()

// 中文月日格式行（与 fixtures/kinds.log 同形态）。
const CN_PREFIX = '12月 14 '
function cnTime(ts) {
  const d = new Date(ts)
  const pad = (n) => String(n).padStart(2, '0')
  return `${pad(d.getMonth() + 1)}月 ${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
}

function hostLine(ts, msg) {
  return `${cnTime(ts)} host ollama[4086349]: ${msg}`
}

function taskStartLine(taskId, ts) {
  return hostLine(ts, `slot launch_slot_: id  0 | task ${taskId} | processing task, is_child = 0`)
}

function releaseLine(taskId, ts, nTokens = 1000) {
  return hostLine(ts, `slot      release: id  0 | task ${taskId} | stop processing: n_tokens = ${nTokens}, truncated = 0`)
}

function ginLine(ts, status, dur, ip, method, path) {
  // GIN 行内部时间戳只是展示（parser 不解析它，ts 取行首 journal 时间）。
  const d = new Date(ts)
  const pad = (n) => String(n).padStart(2, '0')
  const inner = `${d.getFullYear()}/${pad(d.getMonth() + 1)}/${pad(d.getDate())} - ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
  return hostLine(ts, `[GIN] ${inner} | ${status} | ${dur} | ${ip} | ${method} "${path}"`)
}

function promptMemLine(ts, ptr, tokens, checkpoints, mib) {
  return hostLine(ts, `srv        update:    - prompt ${ptr}: ${tokens} tokens, checkpoints: ${checkpoints}, ${mib} MiB`)
}

function samplerParamsLine(ts, text) {
  return hostLine(ts, `        ${text}`)
}

// 喂一条 journal 行。
function feed(s, line) {
  s.processLine(line)
}

// ---- AT-1 分钟时长（纯函数单测）----
// `1m20s` / `2m30.5s` / `4.48s` GIN 行 → http_seconds = 80 / 150.5 / 4.48
// （固化执行书拍板 1.27 / 深度研究书 §3）。执行书验收行另列 `123µs`→0.000123。
test('AT-1 分钟时长解析：1m20s→80、2m30.5s→150.5、4.48s→4.48、123µs→0.000123', () => {
  const ts = T0
  const cases = [
    ['1m20s', 80],
    ['2m30.5s', 150.5],
    ['4.48s', 4.48],
    ['123µs', 0.000123],
    ['1m0s', 60],
    ['3.29ms', 0.00329],
  ]
  for (const [dur, expectSec] of cases) {
    const line = ginLine(ts, 200, dur, '192.168.10.239', 'POST', '/v1/chat/completions')
    const ev = parseLine(line)
    assert.equal(ev.kind, 'gin', `dur=${dur} 应解析为 gin`)
    assert.equal(ev.data.seconds, expectSec, `dur=${dur} seconds 应为 ${expectSec}`)
  }
})

// ---- AT-2 GET 不污染（集成喂行）----
// release 后 30s 内插 GET /api/tags 行 → http_* 字段保持 POST 的值；GET 行
// 只落原始日志、不进匹配分支（inference=false）。
test('AT-2 GET 不污染：release 后 30s 内 GET /api/tags 不覆盖 http_*', () => {
  const s = fresh('at2.sqlite')
  feed(s, taskStartLine(101, T0))
  feed(s, releaseLine(101, T0 + 5 * 1000))
  // 推理 POST 的 GIN（release 后同秒到达，真实节奏 99.3% 同秒）。
  feed(s, ginLine(T0 + 5 * 1000, 200, '3.20s', '192.168.10.239', 'POST', '/v1/chat/completions'))
  const task = s.tasks.get(101)
  assert.equal(task.httpMethod, 'POST')
  assert.equal(task.httpSeconds, 3.2)
  assert.equal(task.httpStatus, 200)

  // release 后 1s 插 GET /api/tags（每 30s 一条的真实节奏）。
  feed(s, ginLine(T0 + 6 * 1000, 200, '15.96ms', '192.168.10.239', 'GET', '/api/tags'))
  // http_* 保持 POST 的值。
  assert.equal(task.httpMethod, 'POST', 'GET 不得覆盖 http_method')
  assert.equal(task.httpSeconds, 3.2, 'GET 不得覆盖 http_seconds')
  assert.equal(task.httpStatus, 200)
  assert.equal(task.httpPath, '/v1/chat/completions', 'GET 不得覆盖 http_path')

  // GET 行本身 inference=false（parser 层过滤）。
  const getEv = parseLine(ginLine(T0 + 6 * 1000, 200, '15.96ms', '192.168.10.239', 'GET', '/api/tags'))
  assert.equal(getEv.data.inference, false, 'GET 行 inference 应为 false')

  // GET 行只落原始日志（按 currentTaskId——release 已清 currentTaskId，故
  // GET 行无主、诚实丢弃，不落任何任务）。
  const raw = getRawLines(s.db, 101)
  const getRaw = raw.filter(r => r.line.includes('/api/tags'))
  assert.equal(getRaw.length, 0, 'GET 行不应落任务原始日志（release 后无主）')
})

// ---- AT-3 非推理 POST 不抢 ----
// release 后 30s 内插 POST /api/show → http_* 不被覆盖（非推理 POST 也排除，
// 深度研究书 §2.1：非推理 POST 都在 release 30s 内，只过滤 method 不够）。
test('AT-3 非推理 POST 不抢：POST /api/show 不覆盖 http_*', () => {
  const s = fresh('at3.sqlite')
  feed(s, taskStartLine(102, T0))
  feed(s, releaseLine(102, T0 + 5 * 1000))
  feed(s, ginLine(T0 + 5 * 1000, 200, '3.20s', '192.168.10.239', 'POST', '/v1/chat/completions'))
  const task = s.tasks.get(102)
  assert.equal(task.httpMethod, 'POST')
  assert.equal(task.httpSeconds, 3.2)

  // 非推理 POST（count_tokens / /api/show / /api/me）：inference=false。
  for (const [method, path] of [['POST', '/api/show'], ['POST', '/api/count_tokens'], ['POST', '/api/me']]) {
    feed(s, ginLine(T0 + 6 * 1000, 200, '0.50ms', '192.168.10.239', method, path))
    const ev = parseLine(ginLine(T0 + 6 * 1000, 200, '0.50ms', '192.168.10.239', method, path))
    assert.equal(ev.data.inference, false, `${method} ${path} inference 应为 false`)
  }
  // http_* 不被覆盖。
  assert.equal(task.httpSeconds, 3.2, '非推理 POST 不得覆盖 http_seconds')
  assert.equal(task.httpPath, '/v1/chat/completions', '非推理 POST 不得覆盖 http_path')

  // 推理 POST 正例：inference=true。
  const inferEv = parseLine(ginLine(T0, 200, '1.00s', '192.168.10.239', 'POST', '/v1/chat/completions'))
  assert.equal(inferEv.data.inference, true, '推理 POST inference 应为 true')
})

// ---- AT-4 release 清 currentTaskId ----
// task A release 后喂无主行（sampler 参数行）→ currentTaskId=null；无主行
// 不落 A 的 task_raw（B1 止血：防 release 后无主行落错任务）。
test('AT-4 release 清 currentTaskId：无主行不落已 release 任务', () => {
  const s = fresh('at4.sqlite')
  feed(s, taskStartLine(103, T0))
  assert.equal(s.currentTaskId, 103, 'task-start 后 currentTaskId 应为 103')
  feed(s, releaseLine(103, T0 + 5 * 1000))
  assert.equal(s.currentTaskId, null, 'release 后 currentTaskId 应为 null')

  // release 后到达的无主行（sampler 参数行，taskId=null）。
  feed(s, samplerParamsLine(T0 + 6 * 1000, 'repeat_last_n = 64, repeat_penalty = 1.000'))
  // 无主行不落 103 的 task_raw（currentTaskId 已清，无主诚实丢弃）。
  const raw = getRawLines(s.db, 103)
  const samplerRaw = raw.filter(r => r.line.includes('repeat_last_n'))
  assert.equal(samplerRaw.length, 0, 'release 后的无主行不应落已 release 任务的 task_raw')
})

// ---- AT-5 匹配成功落 task_raw ----
// GIN 行匹配到任务 A → task_raw 落在 A 名下（详情页回放完整）；且按匹配
// 结果落、不按 currentTaskId（A-2：匹配成功的原始行按匹配到的任务写）。
test('AT-5 匹配成功落 task_raw：GIN 行按匹配结果落任务', () => {
  const s = fresh('at5.sqlite')
  feed(s, taskStartLine(104, T0))
  feed(s, releaseLine(104, T0 + 5 * 1000))
  // GIN 行到达：匹配到 104（getMostRecentActiveTask 120s 窗）。
  feed(s, ginLine(T0 + 5 * 1000, 200, '3.20s', '192.168.10.239', 'POST', '/v1/chat/completions'))
  // task_raw 落 104 名下（含这条 GIN 行）。
  const raw = getRawLines(s.db, 104)
  const ginRaw = raw.filter(r => r.line.includes('[GIN]'))
  assert.ok(ginRaw.length >= 1, 'GIN 行应落匹配任务 104 的 task_raw')
  // http_* 挂上。
  const task = s.tasks.get(104)
  assert.equal(task.httpSeconds, 3.2)
  assert.equal(task.httpMethod, 'POST')
})

// ---- AT-6 单任务回归 ----
// 单任务全流程（task-start→release→GIN）→ 原始日志归属不变（GIN/prompt-mem
// 行仍落该任务）；http_* 挂上（与现状一致）。长请求耗时从 0 修正为真实值
// 属预期变化（讨论书 §七.3 补条 2）。
test('AT-6 单任务回归：task-start→release→GIN 全流程归属不变', () => {
  const s = fresh('at6.sqlite')
  feed(s, taskStartLine(105, T0))
  feed(s, hostLine(T0 + 2 * 1000, 'slot   operator(): id  0 | task 105 | new prompt, n_ctx_slot = 524288, n_keep = 4, task.n_tokens = 5522'))
  feed(s, promptMemLine(T0 + 3 * 1000, '0x3e1fea90', 2801, 3, 320.89))
  feed(s, releaseLine(105, T0 + 5 * 1000, 5594))
  // 长请求（分钟级）：http_seconds 从 0 修正为真实值 80（预期变化）。
  feed(s, ginLine(T0 + 5 * 1000, 200, '1m20s', '192.168.10.239', 'POST', '/v1/chat/completions'))

  const task = s.tasks.get(105)
  assert.equal(task.status, 'completed')
  // http_* 挂上（单任务回归：与现状一致）。
  assert.equal(task.httpSeconds, 80, '分钟级长请求 http_seconds 应为 80（非 0）')
  assert.equal(task.httpMethod, 'POST')
  assert.equal(task.httpStatus, 200)
  // 原始日志归属不变：GIN 行 + prompt-mem 行都落 105 名下。
  const raw = getRawLines(s.db, 105)
  assert.ok(raw.some(r => r.line.includes('[GIN]')), 'GIN 行应落任务 105')
  assert.ok(raw.some(r => r.line.includes('prompt 0x3e1fea90')), 'prompt-mem 行应落任务 105')
  // memoryMiB 挂上（prompt-mem 匹配）。
  assert.equal(task.memoryMiB, 320.89)
})

// ---- AT-7 fixture 用例 (a)：两任务 release + GIN 交错各归各 ----
// 执行书 §四用例 (a)：任务 A、B 各自 task-start→release，GIN 行交错到达
// （A 的 GIN 在 B release 后到）→ 两任务 http_* 各归各、不串；原始日志不串。
// 止血批匹配规则（start_ts 120s 窗）下 B 的 start_ts 最大，两条 GIN 都会
// 匹配到 B——本用例如实固化该现状行为（A 的 http_* 不被填、GIN 原始行落
// B 名下），精确化批（B-1「最近 release 且未挂过」）才把 A 的 GIN 归回 A。
// fixture 行形态见 fixtures/p04-attribution.log 用例 (a) 段。
test('AT-7 fixture (a) 两任务 GIN 交错：止血批现状行为固化', () => {
  const s = fresh('at7.sqlite')
  // 任务 900001（A）：task-start→release（T0）。
  feed(s, taskStartLine(900001, T0))
  feed(s, releaseLine(900001, T0 + 5 * 1000, 1200))
  // 任务 900002（B）：task-start（T0+6s）→release（T0+9s）。
  feed(s, taskStartLine(900002, T0 + 6 * 1000))
  feed(s, releaseLine(900002, T0 + 9 * 1000, 3400))
  // GIN 交错到达：B 的 GIN（T0+9s，/api/chat 12.30s）先到匹配集合；
  // A 的 GIN（T0+9s，/v1/chat/completions 4.48s）后到。
  feed(s, ginLine(T0 + 9 * 1000, 200, '12.30s', '127.0.0.1', 'POST', '/api/chat'))
  feed(s, ginLine(T0 + 9 * 1000, 200, '4.48s', '192.168.10.239', 'POST', '/v1/chat/completions'))

  const taskA = s.tasks.get(900001)
  const taskB = s.tasks.get(900002)
  // 现状行为：匹配规则按 start_ts 最大 → 两条 GIN 都落 B（B start_ts 更大）。
  // A 的 http_* 不被填（止血批不解决并发错配，精确化批 B-1 才归回 A）。
  assert.equal(taskA.httpSeconds, null, '止血批现状：A 的 GIN 被 B 抢走，A http_* 为空（精确化批 B-1 修复目标）')
  // B 挂上最后一条 GIN 的值（覆盖写语义，B3 产品语义：一任务一 HTTP）。
  assert.equal(taskB.httpSeconds, 4.48, 'B 挂上后到的 GIN 值（覆盖写语义）')
  assert.equal(taskB.httpStatus, 200)
  // 原始日志不串：两条 GIN 行都按匹配结果落 B 名下（A-2）。
  const rawB = getRawLines(s.db, 900002)
  assert.ok(rawB.some(r => r.line.includes('/api/chat')), 'B 的 GIN 原始行落 B')
  assert.ok(rawB.some(r => r.line.includes('/v1/chat/completions')), 'A 的 GIN 原始行止血批落 B（现状，精确化批归回 A）')
  const rawA = getRawLines(s.db, 900001)
  assert.ok(!rawA.some(r => r.line.includes('[GIN]')), 'A 名下不应有 GIN 原始行（止血批现状）')
})
