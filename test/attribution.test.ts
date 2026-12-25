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
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'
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

function releaseLine(taskId: number, ts: number, nTokens = 1000, truncated = 0): string {
  return hostLine(ts, `slot      release: id  0 | task ${taskId} | stop processing: n_tokens = ${nTokens}, truncated = ${truncated}`)
}

// 显式 ID 的计时行（真实 journal 形态；parser: `slot print_timing: ... | task N | ...`）。
function evalLine(taskId: number, ts: number): string {
  return hostLine(ts, `slot print_timing: id  0 | task ${taskId} | eval time =     800.00 ms /  100 tokens (    8.00 ms per token,   125.00 tokens per second)`)
}

function totalLine(taskId: number, ts: number, ms: number, tokens: number): string {
  return hostLine(ts, `slot print_timing: id  0 | task ${taskId} | total time =   ${ms.toFixed(2)} ms /  ${tokens} tokens`)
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
    // GIN 行到达：匹配到 104（matchHttpCandidate release 候选集，issue #12）。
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

// ---- issue #11：release 行落 task_raw（结束证据）----
// 根因：release 行自带 task N，但 P0-4 A-1 在 release 完成时清 currentTaskId，
// 旧归属链「匹配 ?? currentTaskId」把 release 行当无主行丢弃 → 详情缺结束证据。
// 修复：归属三级优先——显式 ID 行（event.taskId）→ 匹配 ID（GIN/prompt-mem）→
// currentTaskId 回退（仅上下文行）。

describe('AT-8 release 行落 task_raw（issue #11 最小复现）', () => {
  it('taskStart(7,t)+release(7,t+180000,123)：开始与结束两行都可见、ts 正确', () => {
    const s = fresh('at8.sqlite')
    const startLine = taskStartLine(7, T0)
    const relLine = releaseLine(7, T0 + 180_000, 123)
    feed(s, startLine)
    feed(s, relLine)
    const task = s.tasks.get(7)!
    expect(task.status).toBe('completed')
    expect(task.releaseNTokens).toBe(123)
    // 结束证据：开始行 + release 行都在 task_raw（issue 验收 1：两行都可见）。
    const raw = getRawLines(s.db, 7)
    expect(raw.length).toBe(2)
    expect(raw[0]!.ts).toBe(T0)
    expect(raw[0]!.line).toBe(startLine)
    expect(raw[1]!.ts).toBe(T0 + 180_000)
    expect(raw[1]!.line).toBe(relLine)
  })
})

describe('AT-9 截断 release 落 task_raw（issue #11 验收）', () => {
  it('truncated=1 的 release 行照落、任务字段照常', () => {
    const s = fresh('at9.sqlite')
    const relLine = releaseLine(106, T0 + 90_000, 500, 1)
    feed(s, taskStartLine(106, T0))
    feed(s, relLine)
    const task = s.tasks.get(106)!
    expect(task.truncated).toBe(true)
    const raw = getRawLines(s.db, 106)
    expect(raw.some(r => r.line === relLine && r.ts === T0 + 90_000)).toBe(true)
  })
})

describe('AT-10 交错任务 release 各归各（issue #11 验收）', () => {
  it('A/B 交错 + release 后到：显式 ID 行按自带 taskId 落，不串任务', () => {
    const s = fresh('at10.sqlite')
    // A 先开始后结束；B 后开始；B 的 release 最后到（journal 乱序形态）。
    const aStart = taskStartLine(9001, T0)
    const aRel = releaseLine(9001, T0 + 5 * 1000, 1200)
    const bStart = taskStartLine(9002, T0 + 6 * 1000)
    const bRel = releaseLine(9002, T0 + 9 * 1000, 3400)
    feed(s, aStart)
    feed(s, bStart)
    feed(s, aRel)
    feed(s, bRel)
    expect(s.tasks.get(9001)!.status).toBe('completed')
    expect(s.tasks.get(9002)!.status).toBe('completed')
    // A 的 raw 只有 A 的两行；B 的 raw 只有 B 的两行（release 各归各）。
    const rawA = getRawLines(s.db, 9001)
    const rawB = getRawLines(s.db, 9002)
    expect(rawA.map(r => r.line)).toEqual([aStart, aRel])
    expect(rawB.map(r => r.line)).toEqual([bStart, bRel])
  })
})

describe('AT-11 迟到 release 落 task_raw（issue #11 验收）', () => {
  it('stale 后补拉回放的 release 行照落对应任务（幽灵行补全）', () => {
    const s = fresh('at11.sqlite')
    feed(s, taskStartLine(201, T0))
    s.scanStale(T0 + 31 * 60_000) // 201 → stale（30min 阈值，scanStale 注入 now）
    expect(s.tasks.get(201)!.status).toBe('stale')
    // 迟到 release（P0-1 补拉回放路径）：stale 终态守卫不翻转 status，
    // 但字段补全 + 原始行照落（issue #11：结束证据不因迟到而丢）。
    const lateRel = releaseLine(201, T0 + 40 * 60_000, 777)
    feed(s, lateRel)
    const task = s.tasks.get(201)!
    expect(task.status).toBe('stale') // 终态守卫
    expect(task.releaseNTokens).toBe(777)
    const raw = getRawLines(s.db, 201)
    expect(raw.some(r => r.line === lateRel && r.ts === T0 + 40 * 60_000)).toBe(true)
  })
})

describe('AT-12 release 后无主行不落已完成任务（issue #11 回归护栏）', () => {
  it('release 清 currentTaskId 行为保持：后续无主参数行不挂到已完成任务', () => {
    const s = fresh('at12.sqlite')
    feed(s, taskStartLine(301, T0))
    const relLine = releaseLine(301, T0 + 5 * 1000)
    feed(s, relLine)
    expect(s.currentTaskId).toBe(null)
    // release 后到达的无主行（sampler 参数行，taskId=null）：仍诚实丢弃。
    feed(s, samplerParamsLine(T0 + 6 * 1000, 'repeat_last_n = 64, repeat_penalty = 1.000'))
    const raw = getRawLines(s.db, 301)
    expect(raw.map(r => r.line)).toEqual([
      hostLine(T0, 'slot launch_slot_: id  0 | task 301 | processing task, is_child = 0'),
      relLine,
    ])
    // 显式 ID 行在 release 之后到达（同任务迟到计时行）：仍按自带 ID 落。
    const evalL = evalLine(301, T0 + 7 * 1000)
    feed(s, evalL)
    const raw2 = getRawLines(s.db, 301)
    expect(raw2.some(r => r.line === evalL)).toBe(true)
    // total 行同理（显式 ID 优先于一切回退）。
    const totL = totalLine(301, T0 + 8 * 1000, 800, 100)
    feed(s, totL)
    expect(getRawLines(s.db, 301).some(r => r.line === totL)).toBe(true)
  })
})

// ---- AT-7 fixture 用例 (a)：两任务 release + GIN 交错各归各 ----

describe('AT-7 fixture (a) 两任务 GIN 交错', () => {
  it('release 候选集 + 时长核对各归各', () => {
    const s = fresh('at7.sqlite')
    // 任务 900001（A）：task-start→release（T0）。
    feed(s, taskStartLine(900001, T0))
    feed(s, releaseLine(900001, T0 + 5 * 1000, 1200))
    // 任务 900002（B）：task-start（T0+6s）→release（T0+9s）。
    feed(s, taskStartLine(900002, T0 + 6 * 1000))
    feed(s, releaseLine(900002, T0 + 9 * 1000, 3400))
    // GIN 交错到达：B 的 GIN（T0+9s，/api/chat 12.30s）先到；A 的 GIN
    // （T0+9s，/v1/chat/completions 4.48s）后到。此刻两任务都在候选集，
    // 首条 GIN 到达时多候选——按 GIN 时长核对：12.30s 对 B 的时长
    // （T0+9s − T0+6s = 3s）差 9.3s，对 A 的时长（T0+5s − T0 = 5s）差
    // 7.3s → 归 A（issue #12：不再按 start_ts 最大抢给 B）。
    feed(s, ginLine(T0 + 9 * 1000, 200, '12.30s', '127.0.0.1', 'POST', '/api/chat'))
    // 第二条 GIN：A 已被消费出候选集，只剩 B → 归 B。
    feed(s, ginLine(T0 + 9 * 1000, 200, '4.48s', '192.168.10.239', 'POST', '/v1/chat/completions'))

    const taskA = s.tasks.get(900001)!
    const taskB = s.tasks.get(900002)!
    // 各归各：12.30s /api/chat → A，4.48s → B。
    expect(taskA.httpSeconds).toBe(12.3)
    expect(taskA.httpStatus).toBe(200)
    expect(taskA.httpPath).toBe('/api/chat')
    expect(taskB.httpSeconds).toBe(4.48)
    expect(taskB.httpStatus).toBe(200)
    // 原始日志不串：各按匹配结果落各自名下（A-2）。
    const rawB = getRawLines(s.db, 900002)
    expect(rawB.some(r => r.line.includes('/v1/chat/completions'))).toBe(true)
    const rawA = getRawLines(s.db, 900001)
    expect(rawA.some(r => r.line.includes('/api/chat'))).toBe(true)
    // 两条 GIN 都消费后候选集清空。
    expect(s.httpCandidates.size).toBe(0)
  })
})
// ---- issue #12 验收（HA 系列）：HTTP 归属改 release 候选集匹配 ----
// 用例对应 issue #12「建议及验收」：181 秒长推理、两任务交错、重复 GIN、
// 迟到 5xx、无候选、大量历史任务、歧义保留未归属。

describe('HA-1 issue #12 复现：长推理 release 后 1s GIN 准确归属', () => {
  it('10:00:00 开始、10:03:00 release、10:03:01 GIN 200/3m1s/POST /api/chat', () => {
    const s = fresh('ha1.sqlite')
    // 旧规则（start_ts 120s 窗）在此丢失归属：release 仅过 1s、开始已 3 分钟前。
    feed(s, taskStartLine(7, T0))
    feed(s, releaseLine(7, T0 + 3 * 60 * 1000, 1500))
    feed(s, ginLine(T0 + 3 * 60 * 1000 + 1000, 200, '3m1s', '192.168.10.239', 'POST', '/api/chat'))

    const task = s.tasks.get(7)!
    expect(task.httpStatus).toBe(200)
    expect(task.httpSeconds).toBe(181)
    expect(task.httpPath).toBe('/api/chat')
    expect(task.httpMethod).toBe('POST')
    expect(task.endpoint).toBe('/api/chat')
    // 匹配成功即消费：候选集清空。
    expect(s.httpCandidates.size).toBe(0)
    // GIN 原始行按匹配结果落任务名下。
    const raw = getRawLines(s.db, 7)
    expect(raw.some(r => r.line.includes('[GIN]'))).toBe(true)
  })
})

describe('HA-2 两任务交错：较新任务不抢占较早任务的响应', () => {
  it('release 先后的两条 GIN 各归各，不被 start_ts 最大者抢走', () => {
    const s = fresh('ha2.sqlite')
    // A：T0 开始，T0+10s release；B：T0+12s 开始，T0+20s release。
    feed(s, taskStartLine(201, T0))
    feed(s, releaseLine(201, T0 + 10 * 1000))
    feed(s, taskStartLine(202, T0 + 12 * 1000))
    feed(s, releaseLine(202, T0 + 20 * 1000))
    // A 的 GIN 先到（B 仍在候选集外——未 release）：单候选 → 归 A。
    feed(s, ginLine(T0 + 11 * 1000, 200, '10.00s', '192.168.10.239', 'POST', '/api/chat'))
    // B 的 GIN 后到：候选集只剩 B → 归 B。
    feed(s, ginLine(T0 + 21 * 1000, 200, '8.00s', '192.168.10.239', 'POST', '/api/chat'))

    const taskA = s.tasks.get(201)!
    const taskB = s.tasks.get(202)!
    expect(taskA.httpSeconds).toBe(10)
    expect(taskA.httpPath).toBe('/api/chat')
    expect(taskB.httpSeconds).toBe(8)
    expect(s.httpCandidates.size).toBe(0)
  })
})

describe('HA-3 重复 GIN：已挂字段不被覆盖', () => {
  it('journal 重放/重复 GIN 行不二次归属、不覆盖旧值', () => {
    const s = fresh('ha3.sqlite')
    feed(s, taskStartLine(301, T0))
    feed(s, releaseLine(301, T0 + 5 * 1000))
    const gin = ginLine(T0 + 5 * 1000, 200, '3.20s', '192.168.10.239', 'POST', '/v1/chat/completions')
    feed(s, gin)
    const task = s.tasks.get(301)!
    expect(task.httpSeconds).toBe(3.2)
    // 重复 GIN（journal 重放）：候选已消费 → 无归属，旧值不被覆盖。
    feed(s, gin)
    expect(task.httpSeconds).toBe(3.2)
    expect(task.httpStatus).toBe(200)
    expect(s.httpCandidates.size).toBe(0)
  })
})

describe('HA-4 迟到 5xx：窗内归属、窗外无归属', () => {
  it('release 后 30s 内的 5xx 挂任务，超窗落无归属哨兵', () => {
    const s = fresh('ha4.sqlite')
    feed(s, taskStartLine(401, T0))
    feed(s, releaseLine(401, T0 + 5 * 1000))
    // 迟到 500：release 后 20s（30s 窗内）→ 归 401。
    feed(s, ginLine(T0 + 25 * 1000, 500, '1.00s', '192.0.2.100', 'POST', '/v1/chat/completions'))
    const task = s.tasks.get(401)!
    expect(task.httpStatus).toBe(500)
    // 另一任务 + 超窗 5xx：release 后 45s 到达 → 窗外无候选，不归属。
    feed(s, taskStartLine(402, T0 + 30 * 1000))
    feed(s, releaseLine(402, T0 + 32 * 1000))
    feed(s, ginLine(T0 + 77 * 1000, 502, '2.00s', '192.0.2.101', 'POST', '/api/chat'))
    const task402 = s.tasks.get(402)!
    expect(task402.httpStatus).toBe(null)
    // 超窗候选被懒淘汰：402 已不在候选集。
    expect(s.httpCandidates.has(402)).toBe(false)
  })
})

describe('HA-5 无候选：GIN 先行不建任务、不归属', () => {
  it('无任何任务时推理 GIN 行只被丢弃（无主行诚实丢弃）', () => {
    const s = fresh('ha5.sqlite')
    feed(s, ginLine(T0, 200, '1.00s', '192.168.10.239', 'POST', '/v1/chat/completions'))
    // 不建任务、不落库。
    const count = s.db.prepare('SELECT COUNT(*) AS c FROM tasks').get() as { c: number }
    expect(count.c).toBe(0)
    expect(s.httpCandidates.size).toBe(0)
  })
})

describe('HA-6 大量历史任务：候选集规模只随近期流量', () => {
  it('500 个历史任务逐条匹配消费：归属全落库、候选集不累积', () => {
    const s = fresh('ha6.sqlite')
    // 500 个历史任务：每个 T0+k*40s 开始、+20s release（总跨度 ~5.5h）。
    // 逐任务交错喂 task-start→release→GIN（release 后 5s）：每条 GIN 到达时
    // 候选集只有它自己的 release（前序已消费、后续未 release）→ 独候选
    // 直接消费，逐条匹配（批量喂会全落时长打平→歧义不归属，测不到消费）。
    for (let i = 0; i < 500; i++) {
      const start = T0 + i * 40 * 1000
      const id = 10000 + i
      feed(s, taskStartLine(id, start))
      feed(s, releaseLine(id, start + 20 * 1000))
      feed(s, ginLine(start + 25 * 1000, 200, '20.00s', '192.168.10.239', 'POST', '/api/chat'))
      // 每条 GIN 后候选集至多含当前任务的 release——规模不随历史累积。
      expect(s.httpCandidates.size).toBeLessThanOrEqual(1)
      const task = s.tasks.get(id)!
      expect(task.httpStatus).toBe(200)
      expect(task.httpSeconds).toBe(20)
      expect(task.httpPath).toBe('/api/chat')
    }
    // 全部匹配消费后候选集为空。
    expect(s.httpCandidates.size).toBe(0)
    // 再 release 一个近期任务：候选集只有它自己——规模随近期流量。
    const recentStart = T0 + 500 * 40 * 1000
    feed(s, taskStartLine(20000, recentStart))
    feed(s, releaseLine(20000, recentStart + 10 * 1000))
    expect(s.httpCandidates.size).toBe(1)
    expect(s.httpCandidates.has(20000)).toBe(true)
    feed(s, ginLine(recentStart + 11 * 1000, 200, '10.00s', '192.168.10.239', 'POST', '/api/chat'))
    expect(s.httpCandidates.size).toBe(0)
    expect(s.tasks.get(20000)!.httpStatus).toBe(200)
  })
})

describe('HA-7 歧义保留未归属', () => {
  it('多候选时长核对打平 → 不猜、不消费；次条 GIN 按剩余候选归属', () => {
    const s = fresh('ha7.sqlite')
    // 两任务时长相同（各 5s）、release 间隔 >30s 外仍同窗？——构造：
    // A：T0 开始 T0+5s release；B：T0+2s 开始 T0+7s release（时长同为 5s）。
    // 两条 GIN 都在 T0+8s 前到达 → 多候选且时长核对打平 → 保留未归属。
    feed(s, taskStartLine(701, T0))
    feed(s, releaseLine(701, T0 + 5 * 1000))
    feed(s, taskStartLine(702, T0 + 2 * 1000))
    feed(s, releaseLine(702, T0 + 7 * 1000))
    // 首条 GIN（5.00s）：两候选时长都 5s → 打平 → 未归属。
    feed(s, ginLine(T0 + 8 * 1000, 200, '5.00s', '192.168.10.239', 'POST', '/api/chat'))
    expect(s.tasks.get(701)!.httpStatus).toBe(null)
    expect(s.tasks.get(702)!.httpStatus).toBe(null)
    // 歧义不消费：两候选都还在。
    expect(s.httpCandidates.size).toBe(2)
    // 次条 GIN（时长 4.9s）：|4900-5000|=100 对两者同差 → 仍打平 → 未归属。
    feed(s, ginLine(T0 + 8 * 1000 + 500, 200, '4.90s', '192.168.10.239', 'POST', '/api/chat'))
    expect(s.tasks.get(701)!.httpStatus).toBe(null)
    expect(s.tasks.get(702)!.httpStatus).toBe(null)
    expect(s.httpCandidates.size).toBe(2)
  })

  it('时长可核对时唯一最小者消费，歧义解除', () => {
    const s = fresh('ha7b.sqlite')
    // A：T0 开始 T0+5s release（时长 5s）；B：T0+2s 开始 T0+12s release（时长 10s）。
    feed(s, taskStartLine(711, T0))
    feed(s, releaseLine(711, T0 + 5 * 1000))
    feed(s, taskStartLine(712, T0 + 2 * 1000))
    feed(s, releaseLine(712, T0 + 12 * 1000))
    // GIN 9.8s：对 B 差 0.2s、对 A 差 4.8s → 唯一最小 → 归 B。
    feed(s, ginLine(T0 + 13 * 1000, 200, '9.80s', '192.168.10.239', 'POST', '/api/chat'))
    expect(s.tasks.get(712)!.httpSeconds).toBe(9.8)
    expect(s.tasks.get(711)!.httpStatus).toBe(null)
    // B 已消费，A 独候选 → 下一条 GIN 归 A。
    feed(s, ginLine(T0 + 13 * 1000 + 500, 200, '5.00s', '192.168.10.239', 'POST', '/api/chat'))
    expect(s.tasks.get(711)!.httpSeconds).toBe(5)
    expect(s.httpCandidates.size).toBe(0)
  })
})

// ---- issue #34：ts=null 行 raw 路径显式跳过（与 recordAnomalies 同口径）----
// 根因：task_raw.ts 列 ts NOT NULL，journal 时间戳解析失败的行（degraded 态）
// event.ts=null 仍会走到 insertRawLine → NOT NULL 约束抛错被 fire-and-forget
// 吞掉，原始行无声丢失；recordAnomalies 有 `event.ts===null return` 守卫，
// raw 路径此前没有。修复：raw 落库前显式跳过 + 记日志，不依赖约束抛错。

describe('issue-34 ts=null 行 raw 路径显式跳过', () => {
  it('畸形时间戳行：raw 不落库、不依赖约束抛错、记日志，任务状态机不受影响', () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const s = fresh('i34-null.sqlite')
    try {
      // 无任务时间戳的 task-start 行（defects.log 首行形态）：journal 时间
      // 解析失败 → event.ts=null。修复前：insertRawLine NOT NULL 抛错被吞，
      // 原始行无声丢失；修复后：显式跳过 + 记日志。
      const weird = 'weird line ollama[4086349]: slot launch_slot_: id  0 | task 999 | processing task, is_child = 0'
      expect(() => feed(s, weird)).not.toThrow()
      // 任务对象仍被创建（状态机不受影响——issue 只修 raw 落库口径）。
      const task = s.tasks.get(999)
      expect(task).toBeDefined()
      expect(task!.status).toBe('running')
      // raw 不落库：task_raw 无 task 999 的行。
      expect(getRawLines(s.db, 999).length).toBe(0)
      // 拒写有日志痕迹（不静默）。
      expect(errSpy.mock.calls.some(c => String(c[0]).includes('raw line skipped (ts=null)'))).toBe(true)
    } finally {
      errSpy.mockRestore()
    }
  })

  it('同任务 ts=null 行被跳过、后续正常行照常落 raw（只跳坏行不丢好行）', () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const s = fresh('i34-mixed.sqlite')
    try {
      // 正常 task-start（ts 可解析）建立任务。
      feed(s, taskStartLine(801, T0))
      // 畸形时间戳行（同任务 id，ts=null）→ 跳过。
      const weird = 'weird line ollama[4086349]: slot launch_slot_: id  0 | task 801 | processing task, is_child = 0'
      feed(s, weird)
      // 正常 release 行（ts 可解析）→ 照常落 raw（结束证据不丢）。
      feed(s, releaseLine(801, T0 + 5 * 1000))
      const raw = getRawLines(s.db, 801)
      // 正常行落库：task-start + release 两行；畸形行不在。
      expect(raw.some(r => r.line.includes('release'))).toBe(true)
      expect(raw.some(r => r.line.includes('processing task'))).toBe(true)
      expect(raw.some(r => r.line.includes('weird line'))).toBe(false)
      expect(raw.length).toBe(2)
      // 任务状态不受畸形行影响：release 完成。
      expect(s.tasks.get(801)!.status).toBe('completed')
    } finally {
      errSpy.mockRestore()
    }
  })
})
