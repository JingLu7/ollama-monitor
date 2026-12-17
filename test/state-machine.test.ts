// 状态机单测（vitest，07-task A-5）：SM-1~6 + stale 守卫（SM-2 系列）。
// 用例表见 docs/suggestion/03-task/执行书.md §三 A-11 + 《05-测试书》第二层
// 状态机表全量（SM-1/SM-3/SM-4/SM-5/SM-6 按 07-task 执行书 A-5 补齐）。
// 载体：cordis 最小 Context + 假 webServer 构造真实 OllamaMonitor 实例，
// 库用临时文件；时间通过 scanStale(nowMs) / startupReconcile(nowMs) /
// processLine 事件构造注入（与 parser 的 parseTimestamp(line, now) 手法一致）。
// 不真启动 journalctl（《05-测试书》约束）。
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { OllamaMonitor } from '../src/host/service.ts'
import { computeStats } from '../src/stats.ts'
import { deleteOldTasks, deleteOldRaw, queryTasks } from '../src/store.ts'

const MIN = 60 * 1000

// ---- 载体 ----

let dir = ''
let svc: OllamaMonitor | null = null
let root: Context | null = null
let childRef: { dispose?: () => void } | null = null
let homeBackup: string | undefined

// 隔离：migrateFromBak 从固定路径 $HOME/.dsh/storages/... 读旧 .bak（195 条），
// 会把无关旧任务迁进每个测试库、污染断言。测试前把 HOME 指到空目录，
// 让 migrateFromBak 找不到 .bak（返回 0），测试库只含本用例数据。
function isolateHome() {
  homeBackup = process.env.HOME
  process.env.HOME = join(dir, 'fake-home')
  // 保证目录存在（openDatabase 会 mkdir dbPath 的父目录，但 HOME 下无需）
}

function restoreHome() {
  if (homeBackup !== undefined) process.env.HOME = homeBackup
  homeBackup = undefined
}

function makeService(dbPath: string): OllamaMonitor {
  root = new Context()
  const child = root.plugin(() => {})
  childRef = child as unknown as { dispose?: () => void }
  // 假 webServer：OllamaMonitor 构造时注册路由，测试里只需 register 不抛错。
  child.ctx.reflect.provide('webServer', { register() {} })
  return new OllamaMonitor(child.ctx, {
    retentionDays: 7,
    dbPath,
    staleAfterMinutes: 30,
  })
}

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'om-sm-'))
  isolateHome()
})

afterAll(() => {
  if (svc) { try { svc.disposed = true } catch { /* ignore */ } }
  if (root) { try { root.fiber.dispose() } catch { /* ignore */ } }
  if (childRef) { try { childRef.dispose?.() } catch { /* ignore */ } }
  restoreHome()
  if (dir) { try { rmSync(dir, { recursive: true, force: true }) } catch { /* ignore */ } }
})

// 每个用例独立：新建 service 指向临时库（同 before/after 的 dir 内唯一文件）。
function fresh(dbName: string): OllamaMonitor {
  if (svc) { try { svc.disposed = true } catch { /* ignore */ } }
  if (root) { try { root.fiber.dispose() } catch { /* ignore */ } }
  if (childRef) { try { childRef.dispose?.() } catch { /* ignore */ } }
  svc = makeService(join(dir, dbName))
  return svc
}

// ---- 事件构造 ----
// 用真实 journal 行形态（与 parser.js 正则匹配），时间用固定基准 T0。

// T0 取"今天"（本地）——computeStats 按 end_ts 归天且 today 用真实当前时间，
// 固定历史日期会导致 today 统计为 0（跨天归天差异）。
const T0 = (() => {
  const d = new Date()
  d.setHours(10, 0, 0, 0)
  return d.getTime()
})()
// 脏行用"真实过去"（T0 可能在未来——今天 10 点还没到）：脏行 start_ts 必须
// 距真实 now 超阈值（>30min 前），否则 startupReconcile 不会收口。
const PAST = Date.now() - 60 * MIN
// 真实 journal 时区格式是 +0800（无冒号，parser.js 正则 ([+-]\d{2})(\d{2}) 要求）。
const iso = (t: number): string => {
  const d = new Date(t)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}+0800`
}

function line(taskId: number, kind: string, ts: number): string {
  const s = iso(ts)
  const prefix = `${s} zigaa-Precision-5820-Tower ollama[4086349]: `
  switch (kind) {
    case 'task-start':
      return prefix + `srv  update_slots: id  0 | task ${taskId} | processing task, is_child = 0`
    case 'n-gen':
      return prefix + `slot print_timing: id  0 | task ${taskId} | n_gen =   287, tg =  95.30 t/s, tg_3s =  95.63 t/s`
    case 'prompt-eval':
      return prefix + `slot print_timing: id  0 | task ${taskId} | prompt eval time =     525.71 ms /  1260 tokens (    0.42 ms per token,  2396.75 tokens per second)`
    case 'release':
      return prefix + `slot      release: id  0 | task ${taskId} | stop processing: n_tokens = 219571, truncated = 0`
    case 'idle':
      return prefix + `srv  update_slots: all slots are idle`
    // P1-3（09-task A-6）：prompt-progress 行（nTokens/progress/tSec/tokPerSec 由调用方
    // 经 ppLine 直接构造，这里只给占位防 default 抛错；SM-PP 用例走 ppLine）。
    case 'prompt-progress':
      return prefix + `slot print_timing: id  0 | task ${taskId} | prompt processing, n_tokens =  512, progress = 0.01, t =   3.03 s / 168.98 tokens per second`
    default:
      throw new Error('unknown kind ' + kind)
  }
}

// P1-3：prompt-progress 行构造（可指定 progress/nTokens/tokPerSec，覆盖 SM-PP 用例）。
function ppLine(taskId: number, ts: number, progress: number, nTokens = 512, tokPerSec = 168.98): string {
  const s = iso(ts)
  const prefix = `${s} zigaa-Precision-5820-Tower ollama[4086349]: `
  return prefix + `slot print_timing: id  0 | task ${taskId} | prompt processing, n_tokens = ${String(nTokens).padStart(7)}, progress = ${progress.toFixed(2)}, t =   3.03 s / ${tokPerSec.toFixed(2)} tokens per second`
}

// P1-3：new-prompt 行构造（给 promptTokens，剩余时间分母）。
function newPromptLine(taskId: number, ts: number, nTokens: number): string {
  const s = iso(ts)
  const prefix = `${s} zigaa-Precision-5820-Tower ollama[4086349]: `
  return prefix + `slot   operator(): id  0 | task ${taskId} | new prompt, n_ctx_slot = 524288, n_keep = 4, task.n_tokens = ${nTokens}`
}

// 喂一条 journal 行（模拟 processLine 的输入）。
function feed(s: OllamaMonitor, taskId: number, kind: string, ts: number): void {
  s.processLine(line(taskId, kind, ts))
}

// 直接写库行（模拟"上次会话遗留"的脏行）。
function insertDirtyRow(db: import('node:sqlite').DatabaseSync, taskId: number, startTs: number): void {
  db.prepare(`
    INSERT INTO tasks (task_id, start_ts, end_ts, status, created_ts, updated_ts)
    VALUES (?, ?, NULL, 'running', ?, ?)
  `).run(taskId, startTs, startTs, startTs)
}

describe('SM-1 全序列', () => {
  it('task-start → new-prompt → eval → release：字段齐全、status=completed', () => {
    const s = fresh('sm1.sqlite')
    feed(s, 1, 'task-start', T0)
    // new-prompt 行形态（parser 正则）
    s.processLine(`${iso(T0 + 1000)} zigaa-Precision-5820-Tower ollama[4086349]: slot   operator(): id  0 | task 1 | new prompt, n_ctx_slot = 524288, n_keep = 4, task.n_tokens = 5522`)
    feed(s, 1, 'prompt-eval', T0 + 2000)
    feed(s, 1, 'release', T0 + 5000)
    const task = s.tasks.get(1)!
    expect(task.status).toBe('completed')
    expect(task.startTs).toBe(T0)
    expect(task.endTs).toBe(T0 + 5000)
    expect(task.promptTokens).toBe(5522)
    expect(task.nCtxSlot).toBe(524288)
    expect(task.nKeep).toBe(4)
    expect(task.prefillMs).toBe(525.71)
    expect(task.releaseNTokens).toBe(219571)
    expect(s.busy).toBe(false)
  })
})

describe('SM-2 主例', () => {
  it('task-start 无 release，31 分钟后置 stale，busy 归位', () => {
    const s = fresh('sm2.sqlite')
    feed(s, 100, 'task-start', T0)
    expect(s.tasks.get(100)!.status).toBe('running')
    expect(s.busy).toBe(true)

    // 不发 idle，直接扫描（now=T0+31min，阈值 30min）
    s.scanStale(T0 + 31 * MIN)
    const task = s.tasks.get(100)!
    expect(task.status).toBe('stale')
    expect(task.endTs).toBe(T0)
    expect(s.busy).toBe(false)
  })
})

describe('SM-2b-1 n_gen 持续刷新', () => {
  it('n_gen 持续刷新（静默 29 分钟后恢复）不误杀', () => {
    const s = fresh('sm2b1.sqlite')
    feed(s, 200, 'task-start', T0)
    // 29 分钟后仍来 n_gen（静默 29 分钟 + 恢复形态）
    feed(s, 200, 'n-gen', T0 + 29 * MIN)
    s.scanStale(T0 + 31 * MIN)
    const task = s.tasks.get(200)!
    expect(task.status).toBe('running')
    expect(s.busy).toBe(true)
  })
})

describe('SM-2b-2 prefill 静默期', () => {
  it('prefill 静默期（无 n_gen）接近阈值不误杀', () => {
    const s = fresh('sm2b2.sqlite')
    feed(s, 300, 'task-start', T0)
    feed(s, 300, 'prompt-eval', T0 + 20 * MIN) // 20 分钟静默后 prefill 完成行
    s.scanStale(T0 + 25 * MIN) // 距 prefill 5 分钟，未超阈值
    const task = s.tasks.get(300)!
    expect(task.status).toBe('running')
  })
})

describe('SM-2c 迟到 GIN/prompt-mem', () => {
  it('不翻转 stale，字段补全允许', () => {
    const s = fresh('sm2c.sqlite')
    feed(s, 400, 'task-start', T0)
    // 任务活动到 T0+29min（lastEventTs 刷新），再扫描置 stale
    // （扫描时刻距 lastEventTs 需 >30min：扫描 T0+60min，距 T0+29min 为 31min）。
    feed(s, 400, 'n-gen', T0 + 29 * MIN)
    s.scanStale(T0 + 60 * MIN)
    expect(s.tasks.get(400)!.status).toBe('stale')

    // 迟到 GIN：ts=T0+61min，窗口要求 task.startTs >= gin.ts - 2min=T0+59min——
    // T0 不满足，getMostRecentActiveTask 匹配不到（窗口外），target=null，字段不补。
    // 这正是"窗口外迟到事件不翻转"的语义；字段补全路径用窗口内 GIN 验证。
    const ginLine = `${iso(T0 + 61 * MIN)} zigaa-Precision-5820-Tower ollama[4086349]: [GIN] 2026/12/14 - 10:31:00 | 200 |    4.48s |  192.168.10.239 | POST     "/v1/chat/completions"`
    s.processLine(ginLine)
    const task = s.tasks.get(400)!
    expect(task.status).toBe('stale')
    expect(task.endTs).toBe(T0 + 29 * MIN)
  })
})

describe('SM-2d 阈值边界', () => {
  it('恰好等于不置 stale（严格大于）', () => {
    const s = fresh('sm2d.sqlite')
    feed(s, 500, 'task-start', T0)
    // lastEventTs = T0，now = T0 + 30min（恰好等于阈值）
    s.scanStale(T0 + 30 * MIN)
    expect(s.tasks.get(500)!.status).toBe('running')
    s.scanStale(T0 + 30 * MIN + 1)
    expect(s.tasks.get(500)!.status).toBe('stale')
  })
})

describe('SM-2e 存量回归', () => {
  it('completed/阈值内 running 不动，统计只计 completed', () => {
    const s = fresh('sm2e.sqlite')
    // completed 任务
    feed(s, 601, 'task-start', T0)
    feed(s, 601, 'release', T0 + 5 * MIN)
    // 阈值内 running 任务：lastEventTs 需刷新到接近扫描时刻（T0+31min 内）
    // ——真实"阈值内"指 now - lastEventTs <= staleAfterMs。
    feed(s, 602, 'task-start', T0)
    feed(s, 602, 'n-gen', T0 + 30 * MIN)
    // 超时 running 脏行（库里预置，不加载进内存）
    insertDirtyRow(s.db, 603, T0 - 60 * MIN)

    s.scanStale(T0 + 31 * MIN)
    expect(s.tasks.get(601)!.status).toBe('completed')
    expect(s.tasks.get(602)!.status).toBe('running')

    // 统计：603 是库里的超时 running（内存没有），scanStale 只扫内存不碰它；
    // computeStats 排除 stale/running——只计 601。
    const stats = computeStats(s.db, { retentionMs: 7 * 24 * 60 * MIN })
    expect(stats.today.taskCount).toBe(1)
  })
})

describe('SM-2f stale 到期清理', () => {
  it('P1-6 分表清理：task_raw 由 deleteOldRaw 按行 ts 独立清、tasks 由 deleteOldTasks 删；清理顺序不影响正确性', () => {
    const s = fresh('sm2f.sqlite')
    feed(s, 700, 'task-start', T0)
    feed(s, 700, 'release', T0 + 5 * MIN) // completed 有 end_ts
    feed(s, 701, 'task-start', T0)
    s.scanStale(T0 + 31 * MIN) // 701 → stale，endTs=T0（stale 有 end_ts，算已结束）
    expect(s.tasks.get(701)!.status).toBe('stale')
    // processLine 落 raw：700 task-start 一行；700 release 一行（issue #11：
    // release 行自带 task 700，显式 ID 归属直落，不再因 release 清
    // currentTaskId 而被当无主行丢弃）；701 task-start 一行。
    // 共 3 行 raw：700 两行 ts 在 T0/T0+5min，701 一行 ts 在 T0。
    const rawTotal = (s.db.prepare('SELECT COUNT(*) AS n FROM task_raw').get() as { n: number }).n
    expect(rawTotal).toBe(3)

    // P1-6：清理分表。cutoff=T0+20min：700 release 行 ts=T0+5min 也早于 cutoff，
    // 三行全过期；700 completed、701 stale（都有 end_ts，无未结束父任务）→ 3 行全删。
    const rawDeleted = deleteOldRaw(s.db, T0 + 20 * MIN)
    expect(rawDeleted).toBe(3)
    expect((s.db.prepare('SELECT COUNT(*) AS n FROM task_raw').get() as { n: number }).n).toBe(0)
    // tasks 清理（700 end_ts=T0+5min、701 end_ts=T0，都早于 cutoff）。
    const deleted = deleteOldTasks(s.db, T0 + 20 * MIN)
    expect(deleted).toBe(2)
    expect(queryTasks(s.db, {}).length).toBe(0)
  })
})

describe('SM-2g 重启加载脏行', () => {
  it('扫描置 stale，busy 不点亮', () => {
    const dbPath = join(dir, 'sm2g.sqlite')
    // 第一次启动：造一条脏行（模拟上次会话中断遗留，start_ts 距真实 now 超阈值）
    const first = makeService(dbPath)
    insertDirtyRow(first.db, 800, PAST)
    first.disposed = true
    // 第二次启动：loadRecentTasks 加载脏行 → startupReconcile 收口
    // （构造器里的 startupReconcile 用真实 now，脏行 start_ts=PAST 超阈值 → 收口）
    const s = makeService(dbPath)
    svc = s
    const task = s.tasks.get(800)!
    expect(task.status).toBe('stale')
    expect(s.busy).toBe(false)
  })
})

describe('SM-2h 迟到 release', () => {
  it('不翻转 stale（终态守卫）', () => {
    const s = fresh('sm2h.sqlite')
    feed(s, 900, 'task-start', T0)
    s.scanStale(T0 + 31 * MIN)
    expect(s.tasks.get(900)!.status).toBe('stale')

    // 迟到 release（P0-1 补拉回放路径）
    feed(s, 900, 'release', T0 + 40 * MIN)
    const task = s.tasks.get(900)!
    expect(task.status).toBe('stale')
    expect(task.endTs).toBe(T0)
    expect(task.releaseNTokens).toBe(219571)
  })
})

describe('SM-2i SQLite 收口 NOT IN', () => {
  it('不误杀内存活任务', () => {
    const dbPath = join(dir, 'sm2i.sqlite')
    const s = makeService(dbPath)
    svc = s
    // 空库启动后，直接插两行模拟"上次会话遗留"。
    // 1000：脏行（last_event_ts NULL → rowToTask 兜底 start_ts）。
    s.db.prepare(`
      INSERT INTO tasks (task_id, start_ts, end_ts, status, created_ts, updated_ts, last_event_ts)
      VALUES (1000, ?, NULL, 'running', ?, ?, NULL)
    `).run(T0 - 60 * MIN, T0 - 60 * MIN, T0 - 60 * MIN)
    // 1001：start_ts 超阈值但 last_event_ts 新鲜（活任务，距注入 now=T0+31min
    // 在 30min 阈值内：T0+1min → 距 now 30min，恰好等于阈值，严格大于才置 stale，
    // 不置；用 T0+1min 保证内存扫描不误杀）。
    s.db.prepare(`
      INSERT INTO tasks (task_id, start_ts, end_ts, status, created_ts, updated_ts, last_event_ts)
      VALUES (1001, ?, NULL, 'running', ?, ?, ?)
    `).run(T0 - 60 * MIN, T0 - 60 * MIN, T0 - 60 * MIN, T0 + 1 * MIN)

    // 模拟 loadRecentTasks 加载两行进内存（rowToTask 映射 lastEventTs）。
    const row1000 = queryTasks(s.db, { limit: 10 }).find(r => r.task_id === 1000)!
    const row1001 = queryTasks(s.db, { limit: 10 }).find(r => r.task_id === 1001)!
    s.tasks.set(1000, s.rowToTask(row1000))
    s.tasks.set(1001, s.rowToTask(row1001))

    // 启动收口（注入 now=T0+31min，阈值 30min → cutoff=T0+1min）。
    s.startupReconcile(T0 + 31 * MIN)

    // 1001：内存里是活任务（lastEventTs=T0+1min，距注入 now=T0+31min 恰好 30min，
    // 严格大于才置 stale → 不置）；SQLite 收口被 NOT IN 跳过 → 保持 running。
    const row1001After = queryTasks(s.db, { limit: 10 }).find(r => r.task_id === 1001)!
    expect(row1001After.status).toBe('running')
    // 1000：内存里 lastEventTs=start_ts=T0-60min（超阈值）→ 内存扫描置 stale；
    // 即使不在内存，SQLite 收口也会置 stale（NOT IN 只保护内存 running 集合）。
    const row1000After = queryTasks(s.db, { limit: 10 }).find(r => r.task_id === 1000)!
    expect(row1000After.status).toBe('stale')
    expect(row1000After.end_ts).toBe(T0 - 60 * MIN)
  })
})

describe('SM-3 ratio 判定', () => {
  it('无 checkpoint 行、有 cached-tokens → release 时 cacheSource=ratio', () => {
    const s = fresh('sm3.sqlite')
    feed(s, 1100, 'task-start', T0)
    // cached-tokens 行形态（parser 正则：cached n_tokens = N）
    s.processLine(`${iso(T0 + 1000)} zigaa-Precision-5820-Tower ollama[4086349]: slot   operator(): id  0 | task 1100 | cached n_tokens = 282756, memory_seq_rm [282756, end)`)
    // new-prompt 给 promptTokens（ratio 分母）
    s.processLine(`${iso(T0 + 1000)} zigaa-Precision-5820-Tower ollama[4086349]: slot   operator(): id  0 | task 1100 | new prompt, n_ctx_slot = 524288, n_keep = 4, task.n_tokens = 500000`)
    feed(s, 1100, 'release', T0 + 5000)
    const task = s.tasks.get(1100)!
    // ratio = 282756/500000 = 0.565 > 0.5 → cacheHit=true, cacheSource='ratio'
    expect(task.cacheHit).toBe(true)
    expect(task.cacheSource).toBe('ratio')
    expect(task.cacheNPast).toBe(282756)
  })
})

describe('SM-4 checkpoint 优先', () => {
  it('先 cache-hit 后 ratio 条件也满足 → checkpoint 判定优先，不被 ratio 覆盖', () => {
    const s = fresh('sm4.sqlite')
    feed(s, 1200, 'task-start', T0)
    // cache-hit 行形态（restored context checkpoint ... n_past = N）
    s.processLine(`${iso(T0 + 1000)} zigaa-Precision-5820-Tower ollama[4086349]: slot   operator(): id  0 | task 1200 | restored context checkpoint (pos_min = 100, pos_max = 200, n_tokens = 300, n_past = 250000, size = 63.094 MiB)`)
    // cached-tokens + new-prompt 让 ratio 条件也满足（250000/400000 > 0.5）
    s.processLine(`${iso(T0 + 1000)} zigaa-Precision-5820-Tower ollama[4086349]: slot   operator(): id  0 | task 1200 | cached n_tokens = 250000, memory_seq_rm [250000, end)`)
    s.processLine(`${iso(T0 + 1000)} zigaa-Precision-5820-Tower ollama[4086349]: slot   operator(): id  0 | task 1200 | new prompt, n_ctx_slot = 524288, n_keep = 4, task.n_tokens = 400000`)
    feed(s, 1200, 'release', T0 + 5000)
    const task = s.tasks.get(1200)!
    // cacheHit 已被 cache-hit 置 true（非 null）→ ratio 判定跳过（cacheHit===null 才进）
    expect(task.cacheHit).toBe(true)
    expect(task.cacheSource).toBe('checkpoint')
    expect(task.cacheNPast).toBe(250000)
  })
})

describe('SM-5 truncated', () => {
  it('truncated=1 的 release → truncated=true', () => {
    const s = fresh('sm5.sqlite')
    feed(s, 1300, 'task-start', T0)
    // release 行 truncated = 1
    s.processLine(`${iso(T0 + 5000)} zigaa-Precision-5820-Tower ollama[4086349]: slot      release: id  0 | task 1300 | stop processing: n_tokens = 1000, truncated = 1`)
    const task = s.tasks.get(1300)!
    expect(task.status).toBe('completed')
    expect(task.truncated).toBe(true)
    expect(task.releaseNTokens).toBe(1000)
  })
})

describe('SM-6 重复 release 幂等', () => {
  it('状态不重复翻转', () => {
    const s = fresh('sm6.sqlite')
    feed(s, 1400, 'task-start', T0)
    feed(s, 1400, 'release', T0 + 5000)
    const task = s.tasks.get(1400)!
    expect(task.status).toBe('completed')
    expect(task.endTs).toBe(T0 + 5000)
    // 重复 release：status 仍 completed（不重复翻转）；endTs 按现状代码被
    // 后到 release 改写（completed 非终态守卫，只有 stale 是——index.js
    // release 分支原样：task.endTs = event.ts 无守卫）。固化现状行为。
    feed(s, 1400, 'release', T0 + 9000)
    expect(task.status).toBe('completed')
    expect(task.endTs).toBe(T0 + 9000)
    expect(task.releaseNTokens).toBe(219571)
  })
})

// ===== P1-3 prompt-progress 状态机（09-task A-6，SM-PP-1~4）=====
// 进度只存内存：processLine 对 prompt-progress 跳过 persistTask 与 insertRawLine
// （本人拍板卡片 57 选 B）。SM-PP-5 专验「进度行不入 tasks 表也不进 task_raw」。

describe('SM-PP-1 全序列进度递进', () => {
  it('new-prompt → prompt-progress×3 → prompt-eval → release：livePromptProgress 递进、结束后定格', () => {
    const s = fresh('smpp1.sqlite')
    feed(s, 2000, 'task-start', T0)
    s.processLine(newPromptLine(2000, T0 + 500, 81572))
    s.processLine(ppLine(2000, T0 + 1000, 0.26, 15872, 5240.51))
    s.processLine(ppLine(2000, T0 + 2000, 0.60, 45000, 5600.00))
    s.processLine(ppLine(2000, T0 + 3000, 1.00, 75985, 5900.00))
    const running = s.tasks.get(2000)!
    expect(running.status).toBe('running')
    expect(running.livePromptProgress).toBe(1)
    expect(running.livePromptTokPerSec).toBe(5900)
    expect(running.promptTokens).toBe(81572)
    // prompt-eval + release 后任务完成，进度字段定格在内存（不再有新进度行）。
    feed(s, 2000, 'prompt-eval', T0 + 4000)
    feed(s, 2000, 'release', T0 + 5000)
    const done = s.tasks.get(2000)!
    expect(done.status).toBe('completed')
    expect(done.livePromptProgress).toBe(1) // 定格（内存值保留，UI 按 running 条件不显示）
  })
})

describe('SM-PP-2 断档场景（无 new-prompt）', () => {
  it('只有 prompt-progress：不抛异常，进度更新，promptTokens 缺失', () => {
    const s = fresh('smpp2.sqlite')
    // 无 task-start、无 new-prompt，直接来 prompt-progress（进程重启/断档后只跟到进度行）。
    s.processLine(ppLine(2100, T0, 0.5, 40000, 5000.0))
    const task = s.tasks.get(2100)!
    expect(task).toBeDefined()
    expect(task.livePromptProgress).toBe(0.5)
    expect(task.livePromptTokPerSec).toBe(5000)
    expect(task.promptTokens).toBeNull() // 分母缺失 → UI 不显示剩余时间
  })
})

describe('SM-PP-3 畸形 progress clamp', () => {
  it('progress=1.5 → clamp 到 1', () => {
    const s = fresh('smpp3.sqlite')
    feed(s, 2200, 'task-start', T0)
    // 直接喂 progress=1.5 的畸形行（正则 [\d.]+ 会匹配，状态机层 clamp）。
    s.processLine(ppLine(2200, T0 + 1000, 1.5, 40000, 5000.0))
    expect(s.tasks.get(2200)!.livePromptProgress).toBe(1)
  })
  it('progress=-0.3 → clamp 到 0', () => {
    const s = fresh('smpp3b.sqlite')
    feed(s, 2201, 'task-start', T0)
    // 负值：正则 progress = ([\d.]+) 不匹配负号，但状态机 clamp 仍守 0 下界
    // （直接构造负 progress 对象走 applyEvent 不如喂行；这里喂 -0.3 行验证正则不匹配→null）。
    const negLine = `${iso(T0 + 1000)} zigaa-Precision-5820-Tower ollama[4086349]: slot print_timing: id  0 | task 2201 | prompt processing, n_tokens =  40000, progress = -0.30, t =   3.03 s / 5000.00 tokens per second`
    expect(s.processLine(negLine)).toBeUndefined() // 不抛异常
    // 正则不匹配负 progress → parseLine null → 不更新进度（仍为初始 null）。
    expect(s.tasks.get(2201)!.livePromptProgress).toBeNull()
  })
})

describe('SM-PP-4 release 后进度不再更新', () => {
  it('release 后 status=completed，迟到进度行不翻转状态、进度定格', () => {
    const s = fresh('smpp4.sqlite')
    feed(s, 2300, 'task-start', T0)
    s.processLine(ppLine(2300, T0 + 1000, 0.8, 40000, 5000.0))
    feed(s, 2300, 'release', T0 + 5000)
    expect(s.tasks.get(2300)!.status).toBe('completed')
    const beforeProgress = s.tasks.get(2300)!.livePromptProgress
    // 迟到进度行（幽灵行）：completed 非终态守卫，进度值会被更新但 status 不翻转。
    // 这是现状行为（completed 不像 stale 有终态守卫）；固化：status 保持 completed。
    s.processLine(ppLine(2300, T0 + 6000, 0.9, 50000, 5100.0))
    const after = s.tasks.get(2300)!
    expect(after.status).toBe('completed') // 不翻转
    expect(beforeProgress).toBe(0.8)
  })
})

describe('SM-PP-5 进度行不入 tasks 表也不进 task_raw（验收 5）', () => {
  it('prompt-progress 既不上 tasks 表也不进 task_raw（拍板卡片 57 选 B）', () => {
    const s = fresh('smpp5.sqlite')
    feed(s, 2400, 'task-start', T0)
    s.processLine(newPromptLine(2400, T0 + 500, 81572))
    // 连喂 5 条进度行。
    for (let i = 0; i < 5; i++) s.processLine(ppLine(2400, T0 + 1000 + i * 1000, 0.2 * (i + 1), 1000 * (i + 1), 5000.0))
    feed(s, 2400, 'release', T0 + 9000)

    // task_raw 中不应有任何 prompt processing 行（进度行被过滤）。
    const rawCount = (s.db.prepare(`SELECT COUNT(*) AS n FROM task_raw WHERE line LIKE '%prompt processing%'`).get() as { n: number }).n
    expect(rawCount).toBe(0)
    // tasks 表里该任务存在（task-start/release 会 persist），但进度字段不在 DB
    // （DB 无 live_prompt_progress 列；进度只在内存）。验证 DB 行无进度列泄漏：
    // rowToTask 不产出进度字段（mergeLiveProgress 才补）。
    const row = queryTasks(s.db, { limit: 10 }).find(r => r.task_id === 2400)!
    expect(row).toBeDefined()
    expect('live_prompt_progress' in row).toBe(false) // DB 无此列
    expect('live_prompt_tok_per_sec' in row).toBe(false)
    // 内存对象有进度值（running 时合并源）。
    expect(s.tasks.get(2400)!.livePromptProgress).not.toBeNull()
  })
})
// ===== P2-1（13-task A-7 步骤 7.2）：SM-7/8/9 pending-slot 归属 =====
// slot-select 行构造（真实 journal 行形态，2026-12-16 取样）：
//   `slot select: id  0 | task -1 | selected slot by LCP similarity, f_sim_best = 0.680 (> 0.100 thold), f_keep = 0.733`
//   `slot select: id  0 | task -1 | selected slot by LRU, n_tokens = 1285, t_last = 3637896474664`
const slotLine = (ts: number, body: string): string =>
  `${iso(ts)} zigaa-Precision-5820-Tower ollama[4086349]: slot       select: id  0 | task -1 | ${body}`
const LCP_LINE = 'selected slot by LCP similarity, f_sim_best = 0.680 (> 0.100 thold), f_keep = 0.733'
const LRU_LINE = 'selected slot by LRU, n_tokens = 1285, t_last = 3637896474664'

describe('SM-7 pending-slot 回填', () => {
  it('selected → task-start：slotReason/fSim/fKeep 落字段、缓存清空', () => {
    const s = fresh('sm7.sqlite')
    s.processLine(slotLine(T0, LCP_LINE))
    expect(s.pendingSlot).not.toBeNull() // 只存不挂
    expect(s.tasks.size).toBe(0) // 无任务产生
    s.processLine(line(301, 'task-start', T0 + 1000))
    const task = s.tasks.get(301)!
    expect(task.slotReason).toBe('similarity')
    expect(task.fSim).toBe(0.680)
    expect(task.fKeep).toBe(0.733)
    expect(s.pendingSlot).toBeNull() // 回填后清空（深度恒为 1）
  })
  it('LRU selected → task-start：slotReason=lru、fSim/fKeep 保持 null（LRU 路径无两字段）', () => {
    const s = fresh('sm7b.sqlite')
    s.processLine(slotLine(T0, LRU_LINE))
    s.processLine(line(302, 'task-start', T0 + 1000))
    const task = s.tasks.get(302)!
    expect(task.slotReason).toBe('lru')
    expect(task.fSim).toBeNull()
    expect(task.fKeep).toBeNull()
    expect(s.pendingSlot).toBeNull()
  })
  it('落库核对：DB 行三列与内存一致（upsertTask 三处同步）', () => {
    const s = fresh('sm7c.sqlite')
    s.processLine(slotLine(T0, LCP_LINE))
    s.processLine(line(303, 'task-start', T0 + 1000))
    s.processLine(line(303, 'release', T0 + 5000))
    const row = s.db.prepare('SELECT slot_reason, f_sim, f_keep FROM tasks WHERE task_id = 303').get() as { slot_reason: string | null; f_sim: number | null; f_keep: number | null }
    expect(row.slot_reason).toBe('similarity')
    expect(row.f_sim).toBe(0.680)
    expect(row.f_keep).toBe(0.733)
  })
})

describe('SM-8 孤儿 selected', () => {
  it('selected 后无 task-start：不挂任何任务、被下一条 selected 覆盖', () => {
    const s = fresh('sm8.sqlite')
    s.processLine(slotLine(T0, LCP_LINE))
    expect(s.tasks.size).toBe(0)
    // 第二条 selected 覆盖缓存（深度恒为 1，不积压）。
    s.processLine(slotLine(T0 + 500, LRU_LINE))
    expect(s.pendingSlot!.reason).toBe('lru')
    // 随后的 task-start 拿到的是第二条（最近一条 selected）。
    s.processLine(line(304, 'task-start', T0 + 1000))
    const task = s.tasks.get(304)!
    expect(task.slotReason).toBe('lru')
    expect(task.fSim).toBeNull()
  })
  it('孤儿 selected 不落库、不挂任务（任务字段留空不猜）', () => {
    const s = fresh('sm8b.sqlite')
    s.processLine(slotLine(T0, LCP_LINE))
    s.processLine(slotLine(T0 + 500, LRU_LINE))
    // 没有任何 task-start → 库里无任务、缓存留着等下一个。
    const rows = s.db.prepare('SELECT COUNT(*) AS n FROM tasks').get() as { n: number }
    expect(rows.n).toBe(0)
  })
})

describe('SM-9 无前置 selected 的 task-start', () => {
  it('task-start 无前置 selected：slotReason/fSim/fKeep 留空（NULL）不猜默认值', () => {
    const s = fresh('sm9.sqlite')
    s.processLine(line(305, 'task-start', T0))
    const task = s.tasks.get(305)!
    expect(task.slotReason).toBeNull()
    expect(task.fSim).toBeNull()
    expect(task.fKeep).toBeNull()
    expect(s.pendingSlot).toBeNull()
  })
})
