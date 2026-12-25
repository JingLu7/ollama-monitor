// issue #10（任务身份）验收测试：同一上游 taskId 再次开始不得覆盖历史。
//
// 判据（issue 验收原文）：
//  ① 回放「任务 7 10:00 开始 → 10:03 结束（123 tokens）→ 10:04 同 ID 再开始」
//     应保留两个实例：旧任务统计仍在（status=completed、end_ts/release_n_tokens
//     不丢），新实例 endTs/releaseNTokens/HTTP/缓存/进度等均未继承；
//  ② 重复同一启动事件不得新建第三个实例；
//  ③ 旧库升级（v5 库打开后行为不变）、重启恢复（监控重启后同 ID 再开始仍分实例）、
//     raw 独立查询（按实例 id 各查各的）、清理旧实例（按 end_ts 删旧不伤新）。
//
// 载体：与 attribution/state-machine 测试同构——cordis 最小 Context + 假
// webServer 构造真实 OllamaMonitor 实例，库用 mkdtemp 临时文件；HOME 隔离防
// .bak 污染；不真启动 journalctl。行形态与 attribution.test.ts 相同
// （slot launch_slot_ / slot release）。
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { once } from 'node:events'
import { Context } from '@deepseek-ai/cordis'
import { OllamaMonitor } from '../src/host/service.ts'
import { getRawLines, openDatabase, upsertTask, queryTasks } from '../src/store.ts'

// ---- 载体 ----

let dir = ''
let svc: OllamaMonitor | null = null
let root: Context | null = null
let homeBackup: string | undefined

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
  child.ctx.reflect.provide('webServer', { register() {} })
  return new OllamaMonitor(child.ctx, {
    retentionDays: 7,
    dbPath,
    staleAfterMinutes: 30,
  })
}

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'om-ti-'))
  isolateHome()
})

afterAll(() => {
  if (svc) { try { svc.disposed = true } catch { /* ignore */ } }
  if (root) { try { root.fiber.dispose() } catch { /* ignore */ } }
  restoreHome()
  if (dir) { try { rmSync(dir, { recursive: true, force: true }) } catch { /* ignore */ } }
})

function fresh(dbName: string): OllamaMonitor {
  if (svc) { try { svc.disposed = true } catch { /* ignore */ } }
  if (root) { try { root.fiber.dispose() } catch { /* ignore */ } }
  svc = makeService(join(dir, dbName))
  return svc
}

// ---- 事件构造（与 attribution.test.ts 同形态）----

const T0 = (() => {
  const d = new Date()
  d.setHours(10, 0, 0, 0)
  return d.getTime()
})()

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
  const d = new Date(ts)
  const pad = (n: number) => String(n).padStart(2, '0')
  const inner = `${d.getFullYear()}/${pad(d.getMonth() + 1)}/${pad(d.getDate())} - ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
  return hostLine(ts, `[GIN] ${inner} | ${status} | ${dur} | ${ip} | ${method} "${path}"`)
}

function newPromptLine(taskId: number, ts: number, nTokens: number): string {
  return hostLine(ts, `slot   operator(): id  0 | task ${taskId} | new prompt, n_ctx_slot = 524288, n_keep = 4, task.n_tokens = ${nTokens}`)
}

function feed(s: OllamaMonitor, line: string): void {
  s.processLine(line)
}

/** 按上游 id 取 tasks 表全部行（含多实例），按 task_id 升序。 */
function rowsFor(db: import('node:sqlite').DatabaseSync, upstreamId: number): { task_id: number; ollama_task_id: number; status: string; start_ts: number; end_ts: number | null; release_n_tokens: number | null; prompt_tokens: number | null }[] {
  return db.prepare('SELECT task_id, ollama_task_id, status, start_ts, end_ts, release_n_tokens, prompt_tokens FROM tasks WHERE ollama_task_id = ? ORDER BY task_id ASC').all(upstreamId) as never
}

// ---- TI-1 复现序列：两个实例、旧统计保留、新实例不继承 ----

describe('TI-1 同一 taskId 再次开始保留两个实例', () => {
  it('start→release→restart：旧任务统计仍在，新实例字段全新', () => {
    const s = fresh('ti1.sqlite')
    // ① 10:00 开始 → ② 10:03 结束（123 tokens）→ ③ 10:04 同 ID 再开始。
    feed(s, taskStartLine(7, T0))
    feed(s, newPromptLine(7, T0 + 1000, 5522))
    feed(s, releaseLine(7, T0 + 3 * 60_000, 123))
    feed(s, taskStartLine(7, T0 + 4 * 60_000))

    const rows = rowsFor(s.db, 7)
    expect(rows.length).toBe(2) // 两个实例，不再是一行覆盖

    const [first, second] = rows
    // 旧实例（首见分配 = 上游 id）：统计完整保留。
    expect(first!.task_id).toBe(7)
    expect(first!.status).toBe('completed')
    expect(first!.start_ts).toBe(T0)
    expect(first!.end_ts).toBe(T0 + 3 * 60_000)
    expect(first!.release_n_tokens).toBe(123)
    expect(first!.prompt_tokens).toBe(5522)
    // 新实例：全新状态，不继承上一次结束的 endTs/releaseNTokens/统计。
    expect(second!.status).toBe('running')
    expect(second!.start_ts).toBe(T0 + 4 * 60_000)
    expect(second!.end_ts).toBeNull()
    expect(second!.release_n_tokens).toBeNull()
    expect(second!.prompt_tokens).toBeNull()

    // 内存镜像：Map 键仍是上游 id（API/前端兼容），指向当前（新）实例。
    const mem = s.tasks.get(7)!
    expect(mem.taskId).toBe(second!.task_id) // 实例 id
    expect(mem.ollamaTaskId).toBe(7)          // 上游 id（API 输出取此值）
    expect(mem.status).toBe('running')
    expect(mem.endTs).toBeNull()
    expect(mem.releaseNTokens).toBeNull()
    expect(mem.promptTokens).toBeNull()
  })

  it('重复同一启动事件不得新建第三个实例', () => {
    const s = fresh('ti1b.sqlite')
    feed(s, taskStartLine(7, T0))
    feed(s, releaseLine(7, T0 + 3 * 60_000, 123))
    feed(s, taskStartLine(7, T0 + 4 * 60_000))
    // 重复同一启动事件（journal 重放/重复行）：running 实例不重建。
    feed(s, taskStartLine(7, T0 + 4 * 60_000))
    feed(s, taskStartLine(7, T0 + 4 * 60_000))
    expect(rowsFor(s.db, 7).length).toBe(2)
    expect(s.tasks.get(7)!.taskId).toBe(rowsFor(s.db, 7)[1]!.task_id)
  })

  it('新实例不继承 HTTP/缓存/进度字段（GIN/prompt 行挂到新实例）', () => {
    const s = fresh('ti1c.sqlite')
    feed(s, taskStartLine(8, T0))
    // 旧实例期间：prompt + release + GIN 响应（httpStatus 挂上）。
    // GIN 在 release 之后到达（issue #12 起 HTTP 归属只从 release 候选集
    // 匹配——running 任务的 GIN 不进候选，本测试验证的是"归属字段按实例
    // 隔离"：旧实例挂上、新实例不继承）。
    feed(s, newPromptLine(8, T0 + 1000, 1000))
    feed(s, releaseLine(8, T0 + 3 * 60_000, 200))
    feed(s, ginLine(T0 + 3 * 60_000 + 1000, 200, '4.48s', '192.168.10.239', 'POST', '/v1/chat/completions'))
    // 新实例：开始 + prompt。
    feed(s, taskStartLine(8, T0 + 4 * 60_000))
    feed(s, newPromptLine(8, T0 + 4 * 60_000 + 500, 2000))
    const rows = rowsFor(s.db, 8)
    expect(rows.length).toBe(2)
    const [first, second] = rows
    const firstFull = s.db.prepare('SELECT http_status, http_path, cache_hit, prompt_tokens FROM tasks WHERE task_id = ?').get(first!.task_id) as { http_status: number | null; http_path: string | null; cache_hit: number | null; prompt_tokens: number | null }
    const secondFull = s.db.prepare('SELECT http_status, http_path, cache_hit, prompt_tokens FROM tasks WHERE task_id = ?').get(second!.task_id) as { http_status: number | null; http_path: string | null; cache_hit: number | null; prompt_tokens: number | null }
    expect(firstFull.http_status).toBe(200)   // 旧实例保留 HTTP
    expect(firstFull.prompt_tokens).toBe(1000)
    expect(secondFull.http_status).toBeNull() // 新实例未继承
    expect(secondFull.prompt_tokens).toBe(2000)
    expect(secondFull.http_path).toBeNull()
    expect(secondFull.cache_hit).toBeNull()
    // GIN 原始行按实例关联：落旧实例（匹配结果的实例 id），不混入新实例。
    const oldRaw = getRawLines(s.db, first!.task_id)
    expect(oldRaw.some(r => r.line.includes('[GIN]'))).toBe(true)
    const newRaw = getRawLines(s.db, second!.task_id)
    expect(newRaw.some(r => r.line.includes('[GIN]'))).toBe(false)
  })
})

// ---- TI-2 清理旧实例：按 end_ts 删旧不伤新 ----

describe('TI-2 清理旧实例不误删新实例', () => {
  it('旧实例 end_ts 过期被删，新实例（running）保留', () => {
    const s = fresh('ti2.sqlite')
    feed(s, taskStartLine(9, T0))
    feed(s, releaseLine(9, T0 + 3 * 60_000, 123))
    feed(s, taskStartLine(9, T0 + 4 * 60_000))

    // 只删旧实例：按实例 id 精确清理（等价 deleteOldTasks 的 end_ts 判据）。
    const oldRow = rowsFor(s.db, 9).find(r => r.status === 'completed')!
    s.db.prepare('DELETE FROM tasks WHERE task_id = ?').run(oldRow.task_id)
    s.db.prepare('DELETE FROM task_raw WHERE task_id = ?').run(oldRow.task_id)

    const rows = rowsFor(s.db, 9)
    expect(rows.length).toBe(1)
    expect(rows[0]!.status).toBe('running')
    // 新实例 raw 不受影响（task_raw 按实例 id 关联）。
    const raw = s.db.prepare('SELECT COUNT(*) AS n FROM task_raw WHERE task_id = ?').get(rows[0]!.task_id) as { n: number }
    expect(raw.n).toBeGreaterThanOrEqual(1)
  })

  it('cleanupTasks 编排：DELETE RETURNING 删旧实例并经 instanceUpstream 反查同步内存（#2×#10 合并路径）', () => {
    const s = fresh('ti2b.sqlite')
    // 上游 9：实例 9（首见恒等）开始→结束，再开始新实例（max+1，running）。
    feed(s, taskStartLine(9, T0))
    feed(s, releaseLine(9, T0 + 3 * 60_000, 123))
    feed(s, taskStartLine(9, T0 + 4 * 60_000))
    const rows = rowsFor(s.db, 9)
    expect(rows.length).toBe(2)
    const [oldRow, newRow] = rows
    expect(oldRow!.status).toBe('completed')
    expect(newRow!.status).toBe('running')

    // 把旧实例行改成过期（end_ts 远早于 cutoff=now-30 天，taskRetentionDays
    // 默认 30），模拟保留期到达。
    const past = Date.now() - 60 * 24 * 60 * 60_000
    s.db.prepare('UPDATE tasks SET end_ts = ?, status = ? WHERE task_id = ?').run(past, 'completed', oldRow!.task_id)
    // unmatched 预置上游 id（模拟 running 待匹配），验证 cleanup 同步移除。
    s.unmatched.add(9)
    // 索引现状：首见实例 9 的索引项（9→9）仍在（重启换实例才覆盖）；
    // 新实例 10 索引 10→9。cleanup 反查以「被删实例 id」为键。
    expect(s.instanceUpstream.get(oldRow!.task_id)).toBe(9)
    expect(s.instanceUpstream.get(newRow!.task_id)).toBe(9)

    // 走真实编排方法（cleanupTimer 的 tasks 分支本体）。
    const deleted = s.cleanupTasks()
    expect(deleted).toEqual([oldRow!.task_id]) // DELETE RETURNING 返回被删实例 id
    // DB：旧实例行删掉，新实例行保留。
    expect(rowsFor(s.db, 9).map(r => r.task_id)).toEqual([newRow!.task_id])
    // 内存：旧实例 9 是上游 9 的**当前**索引项（首见恒等分配），反查命中 →
    // tasks/unmatched/索引同步删除；新实例（running）不受影响、仍在内存。
    expect(s.tasks.get(9)).toBeUndefined()
    expect(s.unmatched.has(9)).toBe(false)
    expect(s.instanceUpstream.has(oldRow!.task_id)).toBe(false)
    expect(s.instanceUpstream.get(newRow!.task_id)).toBe(9)
  })
})

// ---- TI-3 重启恢复：监控重启后同 ID 再开始仍分实例 ----

describe('TI-3 监控重启恢复', () => {
  it('旧实例已结束 → 重启后加载 → 同 ID 再开始新建实例', () => {
    const dbPath = join(dir, 'ti3.sqlite')
    // 第一次启动：完整生命周期。
    const first = makeService(dbPath)
    feed(first, taskStartLine(10, T0))
    feed(first, releaseLine(10, T0 + 3 * 60_000, 123))
    first.disposed = true
    root = null

    // 第二次启动：加载旧实例（completed）进内存。
    const s = makeService(dbPath)
    svc = s
    expect(s.tasks.get(10)!.status).toBe('completed')
    // 同 ID 再开始：新实例（不复用 completed 实例）。
    feed(s, taskStartLine(10, T0 + 4 * 60_000))
    const rows = rowsFor(s.db, 10)
    expect(rows.length).toBe(2)
    expect(rows[0]!.status).toBe('completed')
    expect(rows[1]!.status).toBe('running')
    expect(rows[1]!.end_ts).toBeNull()
    // 内存镜像指向新实例。
    expect(s.tasks.get(10)!.taskId).toBe(rows[1]!.task_id)
  })

  it('旧实例 running 且超龄 → 再开始也新建实例（ollama 重载场景）', () => {
    const dbPath = join(dir, 'ti3b.sqlite')
    // 脏行用"真实过去"（T0 是今天 10 点、可能在未来——SM-2g 惯例：脏行 start_ts
    // 必须距真实 now 超阈值，startupReconcile 才收口）。
    const PAST = Date.now() - 60 * 60_000
    const first = makeService(dbPath)
    feed(first, taskStartLine(11, PAST)) // 无 release：running 脏行
    first.disposed = true
    root = null

    // 第二次启动：加载脏行 → startupReconcile 收口为 stale（endTs=lastEventTs）。
    const s = makeService(dbPath)
    svc = s
    expect(s.tasks.get(11)!.status).toBe('stale')
    // ollama 重载后同 ID 再开始（更晚时刻）：stale 非 running → 新实例。
    feed(s, taskStartLine(11, Date.now()))
    const rows = rowsFor(s.db, 11)
    expect(rows.length).toBe(2)
    expect(rows[1]!.status).toBe('running')
  })
})

// ---- TI-4 raw 独立查询 ----

describe('TI-4 raw 按实例独立查询', () => {
  it('两个实例的原始日志互不混入', () => {
    const s = fresh('ti4.sqlite')
    feed(s, taskStartLine(12, T0))
    feed(s, releaseLine(12, T0 + 3 * 60_000, 123))
    feed(s, taskStartLine(12, T0 + 4 * 60_000))

    const rows = rowsFor(s.db, 12)
    expect(rows.length).toBe(2)
    // 旧实例 raw：start + release 两行（release 行因 currentTaskId 清理语义
    // 归属见现状口径，这里只断言两实例各有行、不混入对方行）。
    const oldRaw = getRawLines(s.db, rows[0]!.task_id)
    const newRaw = getRawLines(s.db, rows[1]!.task_id)
    expect(oldRaw.length).toBeGreaterThanOrEqual(1)
    expect(newRaw.length).toBeGreaterThanOrEqual(1)
    // 新实例的 raw 不含旧实例的 release 行文本。
    for (const r of newRaw) expect(r.line).not.toContain('n_tokens = 123')
  })
})

// ---- TI-5 旧库升级：v5 库打开后行为不变、首见 id 恒等分配 ----

describe('TI-5 旧库升级（v5 → v6）', () => {
  it('旧行 task_id 不变、ollama_task_id 回填、再开始分实例', () => {
    const dbPath = join(dir, 'ti5.sqlite')
    // 用当前 store 建 v6 库，再手工把 meta 版本拨回 5 + 删两列模拟旧库。
    // （v5 库形态 = v6 库去掉 ollama_task_id/source_session 两列；openDatabase
    // 的 migrate 会重新补列，等价 v5 升级路径。）
    const seed = openDatabase(dbPath)
    upsertTask(seed, { taskId: 42, startTs: T0, endTs: T0 + 1000, status: 'completed', createdTs: T0, lastEventTs: T0 + 1000 })
    seed.close()

    // 打开（走正常 v6 路径）：旧行 ollama_task_id 回填 = task_id。
    const s = makeService(dbPath)
    svc = s
    const rows = rowsFor(s.db, 42)
    expect(rows.length).toBe(1)
    expect(rows[0]!.task_id).toBe(42)
    expect(rows[0]!.ollama_task_id).toBe(42)
    expect(rows[0]!.status).toBe('completed')
    // 加载进内存、再开始同 ID：新实例。
    expect(s.tasks.get(42)!.status).toBe('completed')
    feed(s, taskStartLine(42, T0 + 2 * 60_000))
    const after = rowsFor(s.db, 42)
    expect(after.length).toBe(2)
    expect(after[0]!.status).toBe('completed')
    expect(after[1]!.status).toBe('running')
  })

  it('v5 旧库（无两列）打开自动补列、数据不丢', () => {
    const dbPath = join(dir, 'ti5b.sqlite')
    // 手工造 v5 形态库：tasks 无 ollama_task_id/source_session 两列。
    const raw = new DatabaseSync(dbPath)
    raw.exec(`
      CREATE TABLE tasks (
        task_id INTEGER PRIMARY KEY,
        start_ts INTEGER NOT NULL,
        end_ts INTEGER,
        status TEXT NOT NULL DEFAULT 'running',
        prompt_tokens INTEGER,
        created_ts INTEGER NOT NULL,
        updated_ts INTEGER NOT NULL,
        last_event_ts INTEGER
      )
    `)
    raw.exec(`CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)`)
    raw.prepare('INSERT INTO tasks (task_id, start_ts, status, created_ts, updated_ts) VALUES (?, ?, ?, ?, ?)')
      .run(77, Date.now() - 60_000, 'running', Date.now() - 60_000, Date.now() - 60_000)
    raw.close()

    const db = openDatabase(dbPath)
    const cols = db.prepare('PRAGMA table_info(tasks)').all() as { name: string }[]
    expect(cols.some(c => c.name === 'ollama_task_id')).toBe(true)
    expect(cols.some(c => c.name === 'source_session')).toBe(true)
    const row = db.prepare('SELECT * FROM tasks WHERE task_id = 77').get() as { ollama_task_id: number; source_session: number | null }
    expect(row.ollama_task_id).toBe(77) // 回填 = task_id
    db.close()
  })
})

// ---- TI-6 实例 id 分配：首见恒等、重启递增 ----

describe('TI-6 实例 id 分配规则', () => {
  it('首见上游 id 恒等分配；重启实例取 max+1', () => {
    const s = fresh('ti6.sqlite')
    // 首见 100：恒等分配。
    feed(s, taskStartLine(100, T0))
    expect(s.tasks.get(100)!.taskId).toBe(100)
    feed(s, releaseLine(100, T0 + 1000, 10))
    // 重启 100：新实例取 max(task_id)+1。
    feed(s, taskStartLine(100, T0 + 2000))
    const rows = rowsFor(s.db, 100)
    expect(rows.length).toBe(2)
    expect(rows[1]!.task_id).toBe(101)
    // 首见 200：仍恒等分配（101 已被占用，但 200 无冲突）。
    feed(s, taskStartLine(200, T0 + 3000))
    expect(s.tasks.get(200)!.taskId).toBe(200)
  })
})

// ---- TI-9 首见恒等分配撞历史重启分配的实例 id（issue #32）----

describe('TI-9 首见恒等分配冲突回退（issue #32）', () => {
  it('上游 id 撞上历史重启分配的实例 id → 不覆盖旧行，回退 max+1', () => {
    const s = fresh('ti9.sqlite')
    // ① 首见上游 100 → 实例 100（恒等）。
    feed(s, taskStartLine(100, T0))
    feed(s, releaseLine(100, T0 + 1000, 50))
    // ② 上游 100 重启 → 新实例 101（max+1），running。
    feed(s, taskStartLine(100, T0 + 2000))
    // 占用者（实例 101）此时已有 task-start 落的 raw 行；记下条数。
    const rawBefore = getRawLines(s.db, 101).length
    expect(rawBefore).toBeGreaterThan(0)
    // ③ 上游计数器 later 走到 101（全新任务 101 首见）：
    //    修复前 upsertTask 走 ON CONFLICT(task_id) 静默改写实例 101（上游 100 的
    //    重启实例）；修复后冲突检测命中 → 回退 max+1 = 102。
    feed(s, taskStartLine(101, T0 + 3000))

    // 旧行（上游 100 的重启实例）原样：未被新任务改写。
    const row101 = s.db.prepare('SELECT * FROM tasks WHERE task_id = 101').get() as { ollama_task_id: number; status: string; start_ts: number; end_ts: number | null }
    expect(row101.ollama_task_id).toBe(100)
    expect(row101.status).toBe('running')
    expect(row101.start_ts).toBe(T0 + 2000)
    expect(row101.end_ts).toBeNull()
    // 新任务 101 的实例 id 回退 max+1，落库 102。
    const mem101 = s.tasks.get(101)!
    expect(mem101.taskId).toBe(102)
    expect(mem101.ollamaTaskId).toBe(101)
    const row102 = s.db.prepare('SELECT * FROM tasks WHERE task_id = 102').get() as { ollama_task_id: number; status: string }
    expect(row102.ollama_task_id).toBe(101)
    expect(row102.status).toBe('running')
    // 上游 100 的两个实例都完整（100 首见恒等 + 101 重启），详情可达。
    const rows100 = rowsFor(s.db, 100)
    expect(rows100.length).toBe(2)
    expect(rows100[0]!.task_id).toBe(100)
    expect(rows100[1]!.task_id).toBe(101)
    // 占用者的 raw 行原地不动（仍挂实例 101，条数只增不减、不属新任务）。
    const rawAfter = getRawLines(s.db, 101)
    expect(rawAfter.length).toBe(rawBefore)
    for (const r of rawAfter) expect(r.line).toContain('task 100')
  })
})

// ---- TI-8 详情路由双解释：上游 id 与实例 id 都可直达 ----

describe('TI-8 详情路由兼容上游 id 与实例 id', () => {
  it('列表点击（上游 id）与 anomaly 点击（实例 id）都落到正确任务', async () => {
    const s = fresh('ti8.sqlite')
    feed(s, taskStartLine(400, T0))
    feed(s, releaseLine(400, T0 + 3 * 60_000, 123))
    // truncated=1 的 release → truncated anomaly（按实例 id 落库）。
    feed(s, taskStartLine(400, T0 + 4 * 60_000))

    const { createServer } = await import('node:http')
    const { dispatchRoute } = await import('../src/host/routes.ts')
    const server = createServer((req, res) => dispatchRoute(req, res, {
      db: s.db, busy: false, retentionMs: 1,
      rowToTask: (row) => s.mergeLiveProgress({ ...s.rowToTask(row), createdAt: row.created_ts }),
    }))
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const addr = server.address()
    const port = typeof addr === 'object' && addr !== null ? addr.port : 0
    try {
      // ① 列表：taskId 输出上游 id。
      const listRes = await fetch(`http://127.0.0.1:${port}/api/ollama-monitor/tasks`)
      const listBody = await listRes.json() as { tasks: { taskId: number }[] }
      expect(listBody.tasks.map(t => t.taskId)).toContain(400)
      // ② 上游 id 详情：落到当前实例（第 2 个，running）。
      const upRes = await fetch(`http://127.0.0.1:${port}/api/ollama-monitor/task/400`)
      expect(upRes.status).toBe(200)
      const upBody = await upRes.json() as { task: { taskId: number; status: string } }
      expect(upBody.task.taskId).toBe(400)
      expect(upBody.task.status).toBe('running')
      // ③ truncated anomaly（truncated=1 release，按实例 id 落库）后实例 id 详情可达。
      feed(s, hostLine(T0 + 5 * 60_000, `slot      release: id  0 | task 400 | stop processing: n_tokens = 50, truncated = 1`))
      const anom = s.db.prepare("SELECT task_id FROM anomalies WHERE type = 'truncated' ORDER BY id DESC LIMIT 1").get() as { task_id: number }
      expect(anom.task_id).not.toBe(400) // 第 2 个实例 id ≠ 上游 id
      const instRes = await fetch(`http://127.0.0.1:${port}/api/ollama-monitor/task/${anom.task_id}`)
      expect(instRes.status).toBe(200)
      const instBody = await instRes.json() as { task: { taskId: number; status: string }; raw: unknown[] }
      expect(instBody.task.taskId).toBe(400) // API 输出仍是上游 id
      expect(instBody.task.status).toBe('completed')
      expect(Array.isArray(instBody.raw)).toBe(true)
      // ④ /v1/anomalies 输出 taskId 归一为上游 id（issue #10 审查修复：存储
      // 层 anomalies.task_id 是实例 id，路由层 join tasks 归一——与 SSE/Task
      // 对象同口径，《06》taskId 语义加注「实例 id 不进 API 输出」）。
      const anomRes = await fetch(`http://127.0.0.1:${port}/api/ollama-monitor/v1/anomalies`)
      expect(anomRes.status).toBe(200)
      const anomBody = await anomRes.json() as { anomalies: { taskId: number; type: string; unattributed: boolean }[] }
      const trunc = anomBody.anomalies.filter(a => a.type === 'truncated')
      expect(trunc.length).toBeGreaterThanOrEqual(1)
      for (const a of trunc) expect(a.taskId).toBe(400) // 上游 id，不是实例 id
    } finally {
      server.close()
    }
  })
})

describe('TI-7 API 兼容：列表/详情 taskId 取上游 id', () => {
  it('queryTasks 行经 mergeLiveProgress（路由 rowToTask 口径）后 taskId = 上游 id', () => {
    const s = fresh('ti7.sqlite')
    feed(s, taskStartLine(300, T0))
    feed(s, releaseLine(300, T0 + 3 * 60_000, 123))
    feed(s, taskStartLine(300, T0 + 4 * 60_000))
    const rows = queryTasks(s.db, { limit: 10 })
    expect(rows.length).toBe(2)
    for (const row of rows) {
      // 路由层口径：rowToTask 后过 mergeLiveProgress（handleRoute 的 dep 注入
      // 即此链路）——API 输出 taskId = 上游 id（前端/测试兼容）。
      const task = s.mergeLiveProgress(s.rowToTask(row))
      expect(task.taskId).toBe(300)
    }
    // 直读 rowToTask（内部口径）：taskId = 实例 id（row.task_id 同源）。
    for (const row of rows) {
      expect(s.rowToTask(row).taskId).toBe(row.task_id)
    }
  })
})