// 集成冒烟测试（vitest，07-task A-5）：迁移后整体冒烟——
// ① processLine 喂真实行（task-start→prompt-eval→release 序列）；
// ② DB 行数与状态机一致；
// ③ dispatchRoute 经 handleRoute 打 /tasks 与 /stats 返回 200 且结构正确
//    （含 journal 字段——P0-1 快照挂响应）。
// 载体：cordis 最小 Context + 假 webServer + 真实 OllamaMonitor（与
// state-machine.test.ts 同构）；库用 mkdtemp 临时文件；HOME 隔离。
// 不真启动 journalctl（《05-测试书》约束）。
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { OllamaMonitor, dispatchRoute } from '../src/host/service.ts'
import { queryTasks } from '../src/store.ts'

let dir = ''
let svc: OllamaMonitor | null = null
let root: Context | null = null
let homeBackup: string | undefined

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'om-it-'))
  homeBackup = process.env.HOME
  process.env.HOME = join(dir, 'fake-home')
})

afterAll(() => {
  if (svc) { try { svc.disposed = true } catch { /* ignore */ } }
  if (root) { try { root.fiber.dispose() } catch { /* ignore */ } }
  if (homeBackup !== undefined) process.env.HOME = homeBackup
  if (dir) { try { rmSync(dir, { recursive: true, force: true }) } catch { /* ignore */ } }
})

// 真实 journal 行形态（与 parser 正则匹配）；+0800 无冒号（03-task 惯例）。
const T0 = (() => {
  const d = new Date()
  d.setHours(10, 0, 0, 0)
  return d.getTime()
})()
const hostLine = (ts: number, msg: string): string => {
  const d = new Date(ts)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${pad(d.getMonth() + 1)}月 ${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())} host ollama[4086349]: ${msg}`
}

describe('集成冒烟', () => {
  it('processLine 全序列 → DB 一致 → dispatchRoute /tasks /stats 200', async () => {
    root = new Context()
    const child = root.plugin(() => {})
    child.ctx.reflect.provide('webServer', { register() {} })
    svc = new OllamaMonitor(child.ctx, {
      retentionDays: 7,
      dbPath: join(dir, 'it.sqlite'),
      staleAfterMinutes: 30,
    })
    // 不真启动 journalctl：构造后 Service.init 未跑（载体下），直接停掉
    // journal 生命周期即可；**不设 disposed**——persistTask 有 disposed 守卫
    // （index.js 原样），置 true 会静默不落库。
    svc.stopJournal()

    // ① processLine 喂真实行（task-start → prompt-eval → release）。
    svc.processLine(hostLine(T0, 'slot launch_slot_: id  0 | task 7001 | processing task, is_child = 0'))
    svc.processLine(hostLine(T0 + 2000, 'slot print_timing: id  0 | task 7001 | prompt eval time =     525.71 ms /  1260 tokens (    0.42 ms per token,  2396.75 tokens per second)'))
    svc.processLine(hostLine(T0 + 5000, 'slot      release: id  0 | task 7001 | stop processing: n_tokens = 219571, truncated = 0'))

    // ② DB 行数与状态机一致。
    const task = svc.tasks.get(7001)!
    expect(task.status).toBe('completed')
    const rows = queryTasks(svc.db, {})
    expect(rows.length).toBe(1)
    expect(rows[0]!.task_id).toBe(7001)
    expect(rows[0]!.status).toBe('completed')
    expect(rows[0]!.prefill_ms).toBe(525.71)
    expect(rows[0]!.release_n_tokens).toBe(219571)

    // ③ dispatchRoute 经临时 server 打 /tasks 与 /stats（200 + 结构 + journal 字段）。
    const server = createServer((req, res) => dispatchRoute(req, res, {
      db: svc!.db,
      busy: svc!.busy,
      retentionMs: svc!.retentionMs,
      rowToTask: (row) => svc!.rowToTask(row),
      journal: () => svc!.journalStateSnapshot(),
    }))
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const addr = server.address()
    const port = typeof addr === 'object' && addr !== null ? addr.port : 0
    try {
      const r1 = await fetch(`http://127.0.0.1:${port}/api/ollama-monitor/tasks`)
      expect(r1.status).toBe(200)
      const b1 = await r1.json() as { tasks: { taskId: number }[]; busy: boolean; journal: { status: string } }
      expect(b1.tasks.map(t => t.taskId)).toEqual([7001])
      expect(b1.busy).toBe(false)
      // P0-1：journal 字段挂 /tasks 响应。
      expect(b1.journal.status).toBe('following')

      const r2 = await fetch(`http://127.0.0.1:${port}/api/ollama-monitor/stats`)
      expect(r2.status).toBe(200)
      const b2 = await r2.json() as { today: { taskCount: number }; journal: { status: string } }
      // computeStats 只计 completed：7001 今日计入。
      expect(b2.today.taskCount).toBe(1)
      expect(b2.journal.status).toBe('following')
    } finally {
      server.close()
    }
  })
})

// ===== P1-6（12-task）：清理分表编排（执行书 §三验收 2 编排层等价验证）=====
// cleanupTimer 回调体 = deleteOldRaw → deleteOldTasksReturningIds → 内存同步
// （issue #2 前为 deleteOldRaw → listExpiredTaskIds → deleteOldTasks → 内存同步，
// 两次全量扫描合并为一次 DELETE RETURNING）。定时器本体是小时级 setInterval，
// 载体下 Service.init 不跑（不真启动 journal/GPU），故以回调等价物验证分表语义：
// tasks 按 taskRetentionMs、task_raw 按 rawRetentionMs（过期且无未结束父任务
// 才删）、互不牵连。

describe('IT-5 P1-6 清理分表编排', () => {
  it('过期 completed 任务与其 raw 删除、running 任务与其 raw 不动', async () => {
    const r = new Context()
    root = r
    const child = r.plugin(() => {})
    child.ctx.reflect.provide('webServer', { register() {} })
    const s = new OllamaMonitor(child.ctx, {
      retentionDays: 7,
      dbPath: join(dir, 'it-cleanup.sqlite'),
      staleAfterMinutes: 30,
    })
    svc = s
    s.stopJournal()
    // 构造：completed 任务 1（end_ts 40 天前，超 taskRetentionDays=30 默认）
    // + running 任务 2，各带过期 raw 行（rawRetentionDays=7，旧键映射）。
    const now = Date.now()
    const old = now - 40 * 24 * 3600_000
    s.db.prepare(`INSERT INTO tasks (task_id, start_ts, end_ts, status, created_ts, updated_ts) VALUES (1, ?, ?, 'completed', ?, ?)`)
      .run(old, old + 1000, old, old)
    s.db.prepare('INSERT INTO task_raw (task_id, ts, line) VALUES (1, ?, ?)')
      .run(old, 'old line of completed task')
    s.db.prepare(`INSERT INTO tasks (task_id, start_ts, end_ts, status, created_ts, updated_ts) VALUES (2, ?, NULL, 'running', ?, ?)`)
      .run(old, old, old)
    s.db.prepare('INSERT INTO task_raw (task_id, ts, line) VALUES (2, ?, ?)')
      .run(old, 'old line of running task')
    // 清理编排等价物（与 cleanupTimer 回调同序：deleteOldRaw 先于 tasks 清理）。
    // issue #1 后 deleteOldRaw 判据为 NOT EXISTS 未结束父任务，孤儿行不再依赖
    // 顺序（任务先删、raw 下一轮兜底也能清）。issue #2 后 tasks 清理与内存同步
    // 合并为 deleteOldTasksReturningIds（单条 DELETE RETURNING：删除 + 返回被删
    // id，一次扫描；旧 listExpiredTaskIds→deleteOldTasks 两步已废弃于编排路径）。
    // issue #10：返回的 task_id 是实例 id，内存 Map 以上游 id 为键——经
    // instanceUpstream 反查（手工插行未建索引时回退 task_id，与行 ollama_task_id
    // 缺省语义一致）；内存同步与 service cleanupTimer 回调逐行同构。
    const { deleteOldTasksReturningIds, deleteOldRaw } = await import('../src/store.ts')
    deleteOldRaw(s.db, Date.now() - s.rawRetentionMs)
    const taskCutoff = Date.now() - s.taskRetentionMs
    const expiredIds = deleteOldTasksReturningIds(s.db, taskCutoff)
    for (const instanceId of expiredIds) {
      const upstreamId = s.instanceUpstream.get(instanceId) ?? instanceId
      s.tasks.delete(upstreamId)
      s.unmatched.delete(upstreamId)
      s.instanceUpstream.delete(instanceId)
      // issue #12：被清理实例的 HTTP 归属候选同步删除（与 cleanupTasks 同构）。
      s.httpCandidates.delete(instanceId)
    }
    // 断言：completed 任务 1 被删；running 任务 2 在；任务 2 的 raw 不动。
    expect(queryTasks(s.db, {}).map(t => t.task_id)).toEqual([2])
    const raw1 = s.db.prepare('SELECT COUNT(*) AS n FROM task_raw WHERE task_id = 1').get() as { n: number }
    expect(raw1.n).toBe(0) // 已结束任务的过期 raw 被删
    const raw2 = s.db.prepare('SELECT COUNT(*) AS n FROM task_raw WHERE task_id = 2').get() as { n: number }
    expect(raw2.n).toBe(1) // running 任务的 raw 不动
  })
})
// ===== P2-1（13-task A-7）：IT-7 stats 响应含 bySlot + slot-select 全链路 =====
// 判据（《05-测试书》IT-7）：构造已知样本 → 响应 bySlot 字段结构与《06》定义
// 一致（8 字段齐全）、数值与手算一致；单 slot 形态下数组只有一行 slot 0 属正常。
// 链路：selected 行（pending-slot 缓存）→ task-start 回填 → release 落库 →
// /stats 响应 bySlot + /task/<id> 详情三字段。
describe('IT-7 P2-1 slot-select 全链路 + stats bySlot', () => {
  const hostLine2 = (ts: number, msg: string): string => {
    const d = new Date(ts)
    const pad = (n: number) => String(n).padStart(2, '0')
    return `${pad(d.getMonth() + 1)}月 ${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())} host ollama[4086349]: ${msg}`
  }
  const slotLine2 = (ts: number, body: string): string =>
    hostLine2(ts, `slot       select: id  0 | task -1 | ${body}`)

  it('selected → task-start → release → /stats bySlot 结构 8 字段 + 手算一致；详情三字段', async () => {
    const r = new Context()
    root = r
    const child = r.plugin(() => {})
    child.ctx.reflect.provide('webServer', { register() {} })
    const s = new OllamaMonitor(child.ctx, {
      retentionDays: 7,
      dbPath: join(dir, 'it-p21.sqlite'),
      staleAfterMinutes: 30,
    })
    svc = s
    s.stopJournal()

    const T0 = (() => { const d = new Date(); d.setHours(11, 0, 0, 0); return d.getTime() })()
    // ① LCP selected 行（只存不挂）→ ② task-start 回填 → ③ release 落库。
    s.processLine(slotLine2(T0, 'selected slot by LCP similarity, f_sim_best = 0.680 (> 0.100 thold), f_keep = 0.733'))
    s.processLine(hostLine2(T0 + 1000, 'slot launch_slot_: id  0 | task 8001 | processing task, is_child = 0'))
    s.processLine(hostLine2(T0 + 2000, 'slot   operator(): id  0 | task 8001 | restored context checkpoint (pos_min = 0, n_past = 80, size = 1.0 MiB)'))
    s.processLine(hostLine2(T0 + 5000, 'slot      release: id  0 | task 8001 | stop processing: n_tokens = 1000, truncated = 0'))
    // 给任务 prompt_tokens（cache-hit 判定 ratio 兜底需要；这里直接走 checkpoint 命中）。
    // 注意：cache-hit 行已置 cacheHit=true、cacheNPast=80；promptTokens 由 new-prompt 给。

    const server = createServer((req, res) => dispatchRoute(req, res, {
      db: s.db,
      busy: s.busy,
      retentionMs: s.retentionMs,
      rowToTask: (row) => s.rowToTask(row),
      journal: () => s.journalStateSnapshot(),
    }))
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const addr = server.address()
    const port = typeof addr === 'object' && addr !== null ? addr.port : 0
    try {
      // /stats 响应 bySlot：结构与《06》8 字段一致、手算一致。
      const r2 = await fetch(`http://127.0.0.1:${port}/api/ollama-monitor/stats`)
      expect(r2.status).toBe(200)
      const b2 = await r2.json() as { bySlot: { slotId: number | null; taskCount: number; cacheHits: number; cacheMisses: number; cacheHitRate: number | null; promptTokens: number; cacheReadTokens: number; tokenCacheHitRate: number | null }[] }
      expect(Array.isArray(b2.bySlot)).toBe(true)
      expect(b2.bySlot.length).toBe(1) // 单 slot 形态：只有一行 slot 0（已知形态）
      const s0 = b2.bySlot[0]!
      // 8 字段齐全（《06》bySlot 字段定义写死）。
      expect(Object.keys(s0).sort()).toEqual(['cacheHitRate', 'cacheHits', 'cacheMisses', 'cacheReadTokens', 'promptTokens', 'slotId', 'taskCount', 'tokenCacheHitRate'])
      expect(s0.slotId).toBe(0)
      expect(s0.taskCount).toBe(1)
      expect(s0.cacheHits).toBe(1) // checkpoint 命中
      expect(s0.cacheMisses).toBe(0)
      expect(s0.cacheHitRate).toBe(1)
      expect(s0.cacheReadTokens).toBe(80)

      // /task/8001 详情：三字段落库（pending-slot 回填 + upsert 三处同步）。
      const r3 = await fetch(`http://127.0.0.1:${port}/api/ollama-monitor/task/8001`)
      expect(r3.status).toBe(200)
      const b3 = await r3.json() as { task: { slotReason: string | null; fSim: number | null; fKeep: number | null } }
      expect(b3.task.slotReason).toBe('similarity')
      expect(b3.task.fSim).toBe(0.680)
      expect(b3.task.fKeep).toBe(0.733)
    } finally {
      server.close()
    }
  })
})
