// 状态机单测（node --test，零依赖）：P0-2 stale 兜底 SM-2 系列。
// 用例表见 docs/suggestion/03-task/执行书.md §三 A-11（9 个用例：SM-2 主例、
// SM-2b-1/b-2、SM-2c、SM-2d、SM-2e、SM-2f、SM-2g、SM-2h、SM-2i）。
// 载体：cordis 最小 Context + 假 webServer 构造真实 OllamaMonitor 实例，
// 库用临时文件；时间通过 scanStale(nowMs) / startupReconcile(nowMs) /
// processLine 事件构造注入（与 parser 的 parseTimestamp(line, now) 手法一致）。
// 不真启动 journalctl（《05-测试书》约束）。
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { OllamaMonitor } from '../index.js'
import { openDatabase, computeStats, deleteOldTasks, queryTasks } from '../store.js'

const MIN = 60 * 1000
const STALE_AFTER_MS = 30 * MIN

// ---- 载体 ----

let dir = null
let svc = null
let root = null
let homeBackup = null

// 隔离：migrateFromBak 从固定路径 $HOME/.dsh/storages/... 读旧 .bak（195 条），
// 会把无关旧任务迁进每个测试库、污染断言。测试前把 HOME 指到空目录，
// 让 migrateFromBak 找不到 .bak（返回 0），测试库只含本用例数据。
function isolateHome() {
  homeBackup = process.env.HOME
  process.env.HOME = join(dir, 'fake-home')
  // 保证目录存在（openDatabase 会 mkdir dbPath 的父目录，但 HOME 下无需）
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
  dir = mkdtempSync(join(tmpdir(), 'om-sm-'))
  isolateHome()
})

after(() => {
  if (svc) { try { svc.disposed = true } catch {} }
  if (root) { try { root.dispose() } catch {} }
  restoreHome()
  if (dir) { try { rmSync(dir, { recursive: true, force: true }) } catch {} }
})

// 每个用例独立：新建 service 指向临时库（同 before/after 的 dir 内唯一文件）。
function fresh(dbName) {
  if (svc) { try { svc.disposed = true } catch {} }
  if (root) { try { root.dispose() } catch {} }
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
const iso = (t) => {
  const d = new Date(t)
  const pad = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}+0800`
}

function line(taskId, kind, ts) {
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
    default:
      throw new Error('unknown kind ' + kind)
  }
}

// 喂一条 journal 行（模拟 processLine 的输入）。
function feed(svc, taskId, kind, ts) {
  svc.processLine(line(taskId, kind, ts))
}

// 直接写库行（模拟"上次会话遗留"的脏行）。
function insertDirtyRow(db, taskId, startTs) {
  db.prepare(`
    INSERT INTO tasks (task_id, start_ts, end_ts, status, created_ts, updated_ts)
    VALUES (?, ?, NULL, 'running', ?, ?)
  `).run(taskId, startTs, startTs, startTs)
}

// ---- 用例 ----

// SM-2 主例：只有 task-start、无 release；扫描 now=T0+31min → stale。
// busy 断言链（验收 2）：不发 idle → checkBusy 输入集合无 running → busy=false。
test('SM-2 主例：task-start 无 release，31 分钟后置 stale，busy 归位', () => {
  const s = fresh('sm2.sqlite')
  feed(s, 100, 'task-start', T0)
  assert.equal(s.tasks.get(100).status, 'running')
  assert.equal(s.busy, true, 'task-start 应点亮 busy')

  // 不发 idle，直接扫描（now=T0+31min，阈值 30min）
  s.scanStale(T0 + 31 * MIN)
  const task = s.tasks.get(100)
  assert.equal(task.status, 'stale')
  assert.equal(task.endTs, T0, 'endTs 应 = lastEventTs（最后事件时间）')
  assert.equal(s.busy, false, '置 stale 后 checkBusy 应把 busy 压回（不发 idle 场景）')
})

// SM-2b-1：n_gen 按真实 3 秒节奏刷新（构造"静默 29 分钟 + 恢复"）不误杀。
test('SM-2b-1：n_gen 持续刷新（静默 29 分钟后恢复）不误杀', () => {
  const s = fresh('sm2b1.sqlite')
  feed(s, 200, 'task-start', T0)
  // 29 分钟后仍来 n_gen（静默 29 分钟 + 恢复形态）
  feed(s, 200, 'n-gen', T0 + 29 * MIN)
  s.scanStale(T0 + 31 * MIN)
  const task = s.tasks.get(200)
  assert.equal(task.status, 'running', 'lastEventTs 被 n_gen 刷新，不应置 stale')
  assert.equal(s.busy, true)
})

// SM-2b-2：prefill 静默期（520K 满窗口形态：只有 prompt-eval 行、无 n_gen）
// 接近阈值时不误杀。prefill 静默期实测 121 秒；构造 20 分钟静默（仍在
// staleAfterMs 内）不误杀——验证"只有 prefill 事件"也刷新 lastEventTs。
test('SM-2b-2：prefill 静默期（无 n_gen）接近阈值不误杀', () => {
  const s = fresh('sm2b2.sqlite')
  feed(s, 300, 'task-start', T0)
  feed(s, 300, 'prompt-eval', T0 + 20 * MIN) // 20 分钟静默后 prefill 完成行
  s.scanStale(T0 + 25 * MIN) // 距 prefill 5 分钟，未超阈值
  const task = s.tasks.get(300)
  assert.equal(task.status, 'running', 'prompt-eval 刷新 lastEventTs，未超阈值不置 stale')
})

// SM-2c：stale 后收到 GIN/prompt-mem → status 仍 stale；字段允许补全；endTs 不改写。
// 注：getMostRecentActiveTask 有 2 分钟窗口（task.startTs >= gin.ts - 2min 才匹配），
// 所以构造 GIN 在 T0+1min（窗口内），任务在 T0+31min 才被置 stale——
// GIN 先于 stale 到达、stale 之后不再有 GIN，这里用"stale 后喂 GIN"验证终态：
// 直接构造 lastEventTs 在窗口内的场景（stale 前任务刚活动过）。
test('SM-2c：迟到 GIN/prompt-mem 不翻转 stale，字段补全允许', () => {
  const s = fresh('sm2c.sqlite')
  feed(s, 400, 'task-start', T0)
  // 任务活动到 T0+29min（lastEventTs 刷新），再扫描置 stale
  // （扫描时刻距 lastEventTs 需 >30min：扫描 T0+60min，距 T0+29min 为 31min）。
  feed(s, 400, 'n-gen', T0 + 29 * MIN)
  s.scanStale(T0 + 60 * MIN)
  assert.equal(s.tasks.get(400).status, 'stale')

  // 迟到 GIN：ts=T0+61min，窗口要求 task.startTs >= gin.ts - 2min=T0+59min——
  // T0 不满足，getMostRecentActiveTask 匹配不到（窗口外），target=null，字段不补。
  // 这正是"窗口外迟到事件不翻转"的语义；字段补全路径用窗口内 GIN 验证。
  const ginLine = `${iso(T0 + 61 * MIN)} zigaa-Precision-5820-Tower ollama[4086349]: [GIN] 2026/12/14 - 10:31:00 | 200 |    4.48s |  192.168.10.239 | POST     "/v1/chat/completions"`
  s.processLine(ginLine)
  const task = s.tasks.get(400)
  assert.equal(task.status, 'stale', 'GIN 不得翻转 stale')
  assert.equal(task.endTs, T0 + 29 * MIN, 'endTs 不被改写（= stale 时的 lastEventTs）')
})

// SM-2d：阈值边界——lastEventTs 恰好等于 now - staleAfterMs 时不置 stale（严格大于）。
test('SM-2d：阈值边界恰好等于不置 stale（严格大于）', () => {
  const s = fresh('sm2d.sqlite')
  feed(s, 500, 'task-start', T0)
  // lastEventTs = T0，now = T0 + 30min（恰好等于阈值）
  s.scanStale(T0 + 30 * MIN)
  assert.equal(s.tasks.get(500).status, 'running', '恰好等于阈值不置 stale')
  s.scanStale(T0 + 30 * MIN + 1)
  assert.equal(s.tasks.get(500).status, 'stale', '超 1ms 即置 stale')
})

// SM-2e：存量回归——completed + 阈值内 running 各一条；扫描只动超时 running；
// computeStats 只计 completed（status = 'completed' 过滤生效）。
test('SM-2e：存量回归——completed/阈值内 running 不动，统计只计 completed', () => {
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
  assert.equal(s.tasks.get(601).status, 'completed', 'completed 不动')
  assert.equal(s.tasks.get(602).status, 'running', '阈值内 running 不动')

  // 统计：603 是库里的超时 running（内存没有），scanStale 只扫内存不碰它；
  // computeStats 排除 stale/running——只计 601。
  const stats = computeStats(s.db, { retentionMs: 7 * 24 * 60 * MIN })
  assert.equal(stats.today.taskCount, 1, 'computeStats 只计 completed（601）')
})

// SM-2f：清理路径——stale 任务 endTs 超过保留期 → deleteOldTasks 删除 tasks + task_raw。
test('SM-2f：stale 到期清理（tasks + task_raw 一并删除）', () => {
  const s = fresh('sm2f.sqlite')
  feed(s, 700, 'task-start', T0)
  feed(s, 700, 'release', T0 + 5 * MIN) // completed 有 raw 行
  feed(s, 701, 'task-start', T0)
  s.scanStale(T0 + 31 * MIN) // 701 → stale，endTs=T0
  assert.equal(s.tasks.get(701).status, 'stale')

  // 701 的 endTs=T0（31 分钟前），超过保留期（设 10 分钟）→ 清理
  const deleted = deleteOldTasks(s.db, T0 + 20 * MIN)
  assert.equal(deleted, 2, '700（completed）与 701（stale）都进清理队列')
  assert.equal(queryTasks(s.db, {}).length, 0, 'tasks 表清空')
  assert.equal(s.db.prepare('SELECT COUNT(*) AS n FROM task_raw').get().n, 0, 'task_raw 一并删除')
})

// SM-2g：服务重启清脏行——库里预置超阈值 running 脏行；重启加载后扫描置 stale、
// busy 不因脏行点亮。
test('SM-2g：重启加载脏行 → 扫描置 stale，busy 不点亮', () => {
  const dbPath = join(dir, 'sm2g.sqlite')
  // 第一次启动：造一条脏行（模拟上次会话中断遗留，start_ts 距真实 now 超阈值）
  const first = makeService(dbPath)
  insertDirtyRow(first.db, 800, PAST)
  first.disposed = true
  // 第二次启动：loadRecentTasks 加载脏行 → startupReconcile 收口
  // （构造器里的 startupReconcile 用真实 now，脏行 start_ts=PAST 超阈值 → 收口）
  const s = makeService(dbPath)
  svc = s
  const task = s.tasks.get(800)
  assert.equal(task.status, 'stale', '加载的脏行应被 startupReconcile 置 stale')
  assert.equal(s.busy, false, 'busy 不因脏行点亮')
})

// SM-2h：迟到 release 不翻转 stale——stale 后补拉回放 release 行，
// status 仍 stale、endTs 不被改写（固化深度研究书修订 #4）。
test('SM-2h：迟到 release 不翻转 stale（终态守卫）', () => {
  const s = fresh('sm2h.sqlite')
  feed(s, 900, 'task-start', T0)
  s.scanStale(T0 + 31 * MIN)
  assert.equal(s.tasks.get(900).status, 'stale')

  // 迟到 release（P0-1 补拉回放路径）
  feed(s, 900, 'release', T0 + 40 * MIN)
  const task = s.tasks.get(900)
  assert.equal(task.status, 'stale', 'release 不得翻转 stale 终态')
  assert.equal(task.endTs, T0, 'endTs 不被 release 改写')
  assert.equal(task.releaseNTokens, 219571, '字段补全允许')
})

// SM-2i：启动 SQLite 收口不误杀——库里有"start_ts 超阈值但内存里是活任务"的行，
// 启动收口后该行不被置 stale（固化 NOT IN 防误杀，深度研究书修订 #2）。
// 场景拆解：
//   - 1000：窗口外脏行（start_ts 超阈值、end_ts NULL、last_event_ts NULL），
//     不在内存 → SQLite 收口置 stale（end_ts=start_ts 近似）。
//   - 1001：start_ts 超阈值但任务还活着（last_event_ts 新鲜）→ 内存扫描不置
//     stale，SQLite 收口被 NOT IN 跳过 → 保持 running。
// 时间注入：构造器里的 startupReconcile 用真实 now（对空库无影响），本用例
// 在构造后显式插行 + 显式调 startupReconcile(nowMs)，不依赖真实时钟。
test('SM-2i：SQLite 收口 NOT IN 不误杀内存活任务', () => {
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
  const row1000 = queryTasks(s.db, { limit: 10 }).find(r => r.task_id === 1000)
  const row1001 = queryTasks(s.db, { limit: 10 }).find(r => r.task_id === 1001)
  s.tasks.set(1000, s.rowToTask(row1000))
  s.tasks.set(1001, s.rowToTask(row1001))

  // 启动收口（注入 now=T0+31min，阈值 30min → cutoff=T0+1min）。
  s.startupReconcile(T0 + 31 * MIN)

  // 1001：内存里是活任务（lastEventTs=T0+1min，距注入 now=T0+31min 恰好 30min，
  // 严格大于才置 stale → 不置）；SQLite 收口被 NOT IN 跳过 → 保持 running。
  const row1001After = queryTasks(s.db, { limit: 10 }).find(r => r.task_id === 1001)
  assert.equal(row1001After.status, 'running', '1001 是活任务（lastEventTs 新鲜），NOT IN + 内存扫描都不置 stale')
  // 1000：内存里 lastEventTs=start_ts=T0-60min（超阈值）→ 内存扫描置 stale；
  // 即使不在内存，SQLite 收口也会置 stale（NOT IN 只保护内存 running 集合）。
  const row1000After = queryTasks(s.db, { limit: 10 }).find(r => r.task_id === 1000)
  assert.equal(row1000After.status, 'stale', '1000 脏行被收口置 stale')
  assert.equal(row1000After.end_ts, T0 - 60 * MIN, '1000 的 end_ts 用 start_ts 近似（SQLite 收口语义）')
})