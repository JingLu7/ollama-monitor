// P0-4 止血批验收测试（vitest，07-task A-5）：AT-1~AT-7 七用例。
// 用例表见 docs/suggestion/04-task/执行书.md §二 A-5；fixture 行形态见
// fixtures/p04-attribution.log（构造分支：本机无并发场景，12-11 全天 release
// 100% slot 0——讨论书 §三、深度研究书 §6.2，直接构造不伪造并发时段）。
//
// 载体：vitest + 真实 OllamaMonitor 实例（cordis 最小 Context + 假
// webServer，与 test/state-machine.test.ts 同构）；库用 mkdtemp 临时文件；
// HOME 隔离防空 .bak 污染（03-task 执行日志惯例）；不真启动 journalctl。
// 时间注入：事件行时间戳用固定基准 T0（今天 10 点）+ 偏移；脏行/加载路径
// 用真实过去（T0 可能在未来，03-task 执行日志惯例）。
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { OllamaMonitor } from '../src/host/service.ts'
import { parseLine } from '../src/parser.ts'
import { getRawLines } from '../src/store.ts'

// ---- 载体 ----

let dir = ''
let svc: OllamaMonitor | null = null
let root: Context | null = null
let homeBackup: string | undefined

// 隔离：migrateFromBak 从固定路径 $HOME/.dsh/storages/... 读旧 .bak 会污染
// 测试库（03-task 执行日志惯例）。测试前把 HOME 指到空目录。
function isolateHome() {
  homeBackup = process.env.HOME
  process.env.HOME = join(dir, 'fake-home')
}

function restoreHome() {
  if (homeBackup !== undefined) process.env.HOME = homeBackup
  homeBackup = undefined
}

function makeService(dbPath: string): OllamaMonitor {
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

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'om-at-'))
  isolateHome()
})

afterAll(() => {
  if (svc) { try { svc.disposed = true } catch { /* ignore */ } }
  if (root) { try { root.fiber.dispose() } catch { /* ignore */ } }
  restoreHome()
  if (dir) { try { rmSync(dir, { recursive: true, force: true }) } catch { /* ignore */ } }
})

// 每个用例独立：新建 service 指向临时库。
function fresh(dbName: string): OllamaMonitor {
  if (svc) { try { svc.disposed = true } catch { /* ignore */ } }
  if (root) { try { root.fiber.dispose() } catch { /* ignore */ } }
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
function cnTime(ts: number): string {
  const d = new Date(ts)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${pad(d.getMonth() + 1)}月 ${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
}

function hostLine(ts: number, msg: string): string {
  return `${cnTime(ts)} host ollama[4086349]: ${msg}`
}

function taskStartLine(taskId: number, ts: number): string {
  return hostLine(ts, `slot launch_slot_: id  0 | task ${taskId} | processing task, is_child = 0`)
}

function releaseLine(taskId: number, ts: number, nTokens = 1000): string {
  return hostLine(ts, `slot      release: id  0 | task ${taskId} | stop processing: n_tokens = ${nTokens}, truncated = 0`)
}

function ginLine(ts: number, status: number, dur: string, ip: string, method: string, path: string): string {
  // GIN 行内部时间戳只是展示（parser 不解析它，ts 取行首 journal 时间）。
  const d = new Date(ts)
  const pad = (n: number) => String(n).padStart(2, '0')
  const inner = `${d.getFullYear()}/${pad(d.getMonth() + 1)}/${pad(d.getDate())} - ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
  return hostLine(ts, `[GIN] ${inner} | ${status} | ${dur} | ${ip} | ${method} "${path}"`)
}

function promptMemLine(ts: number, ptr: string, tokens: number, checkpoints: number, mib: number): string {
  return hostLine(ts, `srv        update:    - prompt ${ptr}: ${tokens} tokens, checkpoints: ${checkpoints}, ${mib} MiB`)
}

function samplerParamsLine(ts: number, text: string): string {
  return hostLine(ts, `        ${text}`)
}

// 喂一条 journal 行。
function feed(s: OllamaMonitor, line: string): void {
  s.processLine(line)
}

// ---- AT-1 分钟时长（纯函数单测）----

describe('AT-1 分钟时长解析', () => {
  it('1m20s→80、2m30.5s→150.5、4.48s→4.48、123µs→0.000123', () => {
    const ts = T0
    const cases: [string, number][] = [
      ['1m20s', 80],
      ['2m30.5s', 150.5],
      ['4.48s', 4.48],
      ['123µs', 0.000123],
      ['1m0s', 60],
      ['3.29ms', 0.00329],
    ]
    for (const [dur, expectSec] of cases) {
      const line = ginLine(ts, 200, dur, '192.168.10.239', 'POST', '/v1/chat/completions')
      const ev = parseLine(line)!
      expect(ev.kind).toBe('gin')
      if (ev.kind === 'gin') expect(ev.data.seconds).toBe(expectSec)
    }
  })
})

// ---- AT-2 GET 不污染（集成喂行）----

describe('AT-2 GET 不污染', () => {
  it('release 后 30s 内 GET /api/tags 不覆盖 http_*', () => {
    const s = fresh('at2.sqlite')
    feed(s, taskStartLine(101, T0))
    feed(s, releaseLine(101, T0 + 5 * 1000))
    // 推理 POST 的 GIN（release 后同秒到达，真实节奏 99.3% 同秒）。
    feed(s, ginLine(T0 + 5 * 1000, 200, '3.20s', '192.168.10.239', 'POST', '/v1/chat/completions'))
    const task = s.tasks.get(101)!
    expect(task.httpMethod).toBe('POST')
    expect(task.httpSeconds).toBe(3.2)
    expect(task.httpStatus).toBe(200)

    // release 后 1s 插 GET /api/tags（每 30s 一条的真实节奏）。
    feed(s, ginLine(T0 + 6 * 1000, 200, '15.96ms', '192.168.10.239', 'GET', '/api/tags'))
    // http_* 保持 POST 的值。
    expect(task.httpMethod).toBe('POST')
    expect(task.httpSeconds).toBe(3.2)
    expect(task.httpStatus).toBe(200)
    expect(task.httpPath).toBe('/v1/chat/completions')

    // GET 行本身 inference=false（parser 层过滤）。
    const getEv = parseLine(ginLine(T0 + 6 * 1000, 200, '15.96ms', '192.168.10.239', 'GET', '/api/tags'))!
    if (getEv.kind === 'gin') expect(getEv.data.inference).toBe(false)

    // GET 行只落原始日志（按 currentTaskId——release 已清 currentTaskId，故
    // GET 行无主、诚实丢弃，不落任何任务）。
    const raw = getRawLines(s.db, 101)
    const getRaw = raw.filter(r => r.line.includes('/api/tags'))
    expect(getRaw.length).toBe(0)
  })
})

// ---- AT-3 非推理 POST 不抢 ----

describe('AT-3 非推理 POST 不抢', () => {
  it('POST /api/show 不覆盖 http_*', () => {
    const s = fresh('at3.sqlite')
    feed(s, taskStartLine(102, T0))
    feed(s, releaseLine(102, T0 + 5 * 1000))
    feed(s, ginLine(T0 + 5 * 1000, 200, '3.20s', '192.168.10.239', 'POST', '/v1/chat/completions'))
    const task = s.tasks.get(102)!
    expect(task.httpMethod).toBe('POST')
    expect(task.httpSeconds).toBe(3.2)

    // 非推理 POST（count_tokens / /api/show / /api/me）：inference=false。
    for (const [method, path] of [['POST', '/api/show'], ['POST', '/api/count_tokens'], ['POST', '/api/me']] as [string, string][]) {
      feed(s, ginLine(T0 + 6 * 1000, 200, '0.50ms', '192.168.10.239', method, path))
      const ev = parseLine(ginLine(T0 + 6 * 1000, 200, '0.50ms', '192.168.10.239', method, path))!
      if (ev.kind === 'gin') expect(ev.data.inference).toBe(false)
    }
    // http_* 不被覆盖。
    expect(task.httpSeconds).toBe(3.2)
    expect(task.httpPath).toBe('/v1/chat/completions')

    // 推理 POST 正例：inference=true。
    const inferEv = parseLine(ginLine(T0, 200, '1.00s', '192.168.10.239', 'POST', '/v1/chat/completions'))!
    if (inferEv.kind === 'gin') expect(inferEv.data.inference).toBe(true)
  })
})

// ---- AT-4 release 清 currentTaskId ----

describe('AT-4 release 清 currentTaskId', () => {
  it('无主行不落已 release 任务', () => {
    const s = fresh('at4.sqlite')
    feed(s, taskStartLine(103, T0))
    expect(s.currentTaskId).toBe(103)
    feed(s, releaseLine(103, T0 + 5 * 1000))
    expect(s.currentTaskId).toBe(null)

    // release 后到达的无主行（sampler 参数行，taskId=null）。
    feed(s, samplerParamsLine(T0 + 6 * 1000, 'repeat_last_n = 64, repeat_penalty = 1.000'))
    // 无主行不落 103 的 task_raw（currentTaskId 已清，无主诚实丢弃）。
    const raw = getRawLines(s.db, 103)
    const samplerRaw = raw.filter(r => r.line.includes('repeat_last_n'))
    expect(samplerRaw.length).toBe(0)
  })
})

// ---- AT-5 匹配成功落 task_raw ----

describe('AT-5 匹配成功落 task_raw', () => {
  it('GIN 行按匹配结果落任务', () => {
    const s = fresh('at5.sqlite')
    feed(s, taskStartLine(104, T0))
    feed(s, releaseLine(104, T0 + 5 * 1000))
    // GIN 行到达：匹配到 104（getMostRecentActiveTask 120s 窗）。
    feed(s, ginLine(T0 + 5 * 1000, 200, '3.20s', '192.168.10.239', 'POST', '/v1/chat/completions'))
    // task_raw 落 104 名下（含这条 GIN 行）。
    const raw = getRawLines(s.db, 104)
    const ginRaw = raw.filter(r => r.line.includes('[GIN]'))
    expect(ginRaw.length).toBeGreaterThanOrEqual(1)
    // http_* 挂上。
    const task = s.tasks.get(104)!
    expect(task.httpSeconds).toBe(3.2)
    expect(task.httpMethod).toBe('POST')
  })
})

// ---- AT-6 单任务回归 ----

describe('AT-6 单任务回归', () => {
  it('task-start→release→GIN 全流程归属不变', () => {
    const s = fresh('at6.sqlite')
    feed(s, taskStartLine(105, T0))
    feed(s, hostLine(T0 + 2 * 1000, 'slot   operator(): id  0 | task 105 | new prompt, n_ctx_slot = 524288, n_keep = 4, task.n_tokens = 5522'))
    feed(s, promptMemLine(T0 + 3 * 1000, '0x3e1fea90', 2801, 3, 320.89))
    feed(s, releaseLine(105, T0 + 5 * 1000, 5594))
    // 长请求（分钟级）：http_seconds 从 0 修正为真实值 80（预期变化）。
    feed(s, ginLine(T0 + 5 * 1000, 200, '1m20s', '192.168.10.239', 'POST', '/v1/chat/completions'))

    const task = s.tasks.get(105)!
    expect(task.status).toBe('completed')
    // http_* 挂上（单任务回归：与现状一致）。
    expect(task.httpSeconds).toBe(80)
    expect(task.httpMethod).toBe('POST')
    expect(task.httpStatus).toBe(200)
    // 原始日志归属不变：GIN 行 + prompt-mem 行都落 105 名下。
    const raw = getRawLines(s.db, 105)
    expect(raw.some(r => r.line.includes('[GIN]'))).toBe(true)
    expect(raw.some(r => r.line.includes('prompt 0x3e1fea90'))).toBe(true)
    // memoryMiB 挂上（prompt-mem 匹配）。
    expect(task.memoryMiB).toBe(320.89)
  })
})

// ---- AT-7 fixture 用例 (a)：两任务 release + GIN 交错各归各 ----

describe('AT-7 fixture (a) 两任务 GIN 交错', () => {
  it('止血批现状行为固化', () => {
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

    const taskA = s.tasks.get(900001)!
    const taskB = s.tasks.get(900002)!
    // 现状行为：匹配规则按 start_ts 最大 → 两条 GIN 都落 B（B start_ts 更大）。
    // A 的 http_* 不被填（止血批不解决并发错配，精确化批 B-1 才归回 A）。
    expect(taskA.httpSeconds).toBe(null)
    // B 挂上最后一条 GIN 的值（覆盖写语义，B3 产品语义：一任务一 HTTP）。
    expect(taskB.httpSeconds).toBe(4.48)
    expect(taskB.httpStatus).toBe(200)
    // 原始日志不串：两条 GIN 行都按匹配结果落 B 名下（A-2）。
    const rawB = getRawLines(s.db, 900002)
    expect(rawB.some(r => r.line.includes('/api/chat'))).toBe(true)
    expect(rawB.some(r => r.line.includes('/v1/chat/completions'))).toBe(true)
    const rawA = getRawLines(s.db, 900001)
    expect(rawA.some(r => r.line.includes('[GIN]'))).toBe(false)
  })
})