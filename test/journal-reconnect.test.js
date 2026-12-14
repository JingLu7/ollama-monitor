// journal 重连单测（node --test，零依赖）：P0-1 journalctl 断连自动重连。
// 用例表见 docs/suggestion/02-task/执行书.md §2.4（8 个用例 JR-1~JR-8）。
// 载体：与 state-machine/routes 测试同构——cordis 最小 Context + 假 webServer
// 构造真实 OllamaMonitor 实例，库用临时文件，HOME 隔离（防 migrateFromBak 污染）。
//
// **不真启动 journalctl**（《05-测试书》约束）：
//  - 测试载体下 Service.init 不会自动执行（兄弟测试同依赖：routes.test.js 构造后
//    直接 disposed=true 即无 journalctl），startJournal 一律由用例显式调用；
//  - service.spawnJournal = fakeSpawn 注入假进程（EventEmitter 模拟 ChildProcess
//    的 stdout/on/kill 接口）；
//  - setTimeout 拦截记录 (fn, delay)，不真等待；Math.random 固定 0.5 使抖动
//    因子 = 1.0（delay * (0.8 + 0.5*0.4) = delay），断言延迟即基准值。
// 注意：startJournal 同时注册稳定运行定时器（delay=1000），与 JR-1 首退避同值，
// 用例用 findTimer 取"最后注册的匹配定时器"区分。
import { test, before, after, mock } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { OllamaMonitor } from '../index.js'

// ---- 载体 ----

let dir = null
let svc = null
let root = null
let homeBackup = null

function isolateHome() {
  homeBackup = process.env.HOME
  process.env.HOME = join(dir, 'fake-home')
}

function restoreHome() {
  if (homeBackup !== null) process.env.HOME = homeBackup
  homeBackup = null
}

before(() => {
  dir = mkdtempSync(join(tmpdir(), 'om-jr-'))
  isolateHome()
})

after(() => {
  if (svc) { try { svc.disposed = true; svc.stopJournal() } catch {} }
  if (root) { try { root.dispose() } catch {} }
  restoreHome()
  if (dir) { try { rmSync(dir, { recursive: true, force: true }) } catch {} }
})

// 每个用例独立 service。构造后不自动 startJournal（载体下 Service.init 不跑，
// 与 routes/state-machine 测试同约束）；用例显式 s.startJournal() 触发。
//
// journalSpawnedAt 注入说明（执行书 §2.4 JR-1 与 §2.2 步骤 2 防风暴的调和）：
// 测试同步执行，close 距 spawn 天然 <500ms，不注入则所有 close(code≠0) 都触发
// 防风暴跳 60s、退避序列断言失效。JR-1/JR-2/JR-5 在 startJournal 后把
// journalSpawnedAt 拨回 600ms 前（模拟"进程已稳定运行"），专测爬坡序列；
// JR-4/JR-7 保持默认（spawn 即死形态），专测防风暴跳 60s。
function fresh(dbName) {
  if (svc) { try { svc.disposed = true; svc.stopJournal() } catch {} }
  if (root) { try { root.dispose() } catch {} }
  root = new Context()
  const child = root.plugin(() => {})
  child.ctx.reflect.provide('webServer', { register() {} })
  svc = new OllamaMonitor(child.ctx, {
    retentionDays: 7,
    dbPath: join(dir, dbName),
    staleAfterMinutes: 30,
  })
  svc.disposed = true // 构造后默认 disposed；用例显式 startJournal 前置 false
  return svc
}

// ---- 假进程（EventEmitter 模拟 ChildProcess）----

function fakeProcess() {
  const proc = new EventEmitter()
  proc.stdout = new EventEmitter()
  proc.stdout.setEncoding = () => {}
  proc.kill = () => { proc.killed = true }
  proc.killed = false
  return proc
}

// fakeSpawn 工厂：记录每次 spawn 的参数，返回预置假进程队列（队列空则新建）。
function makeFakeSpawn(queue) {
  const calls = []
  const fn = (args, opts) => {
    calls.push({ args, opts })
    return queue.length > 0 ? queue.shift() : fakeProcess()
  }
  fn.calls = calls
  return fn
}

// setTimeout 拦截：记录 {fn, delay}，返回句柄对象；不真执行。
function captureTimers() {
  const timers = []
  const restore = mock.method(globalThis, 'setTimeout', (fn, delay) => {
    const id = { fn, delay, cleared: false }
    timers.push(id)
    return id
  })
  return { timers, restore }
}

// 按 delay 找最后注册的定时器（稳定定时器与首退避同 delay=1000 时，
// 后注册的是退避定时器——startJournal 内稳定定时器先注册）。
function findTimer(cap, delay) {
  for (let i = cap.timers.length - 1; i >= 0; i--) {
    if (cap.timers[i].delay === delay) return cap.timers[i]
  }
  return null
}

// 触发"重连退避定时器"：startJournal 每次注册稳定定时器（1000ms）会遮蔽同
// delay 的退避定时器，按 delay 找不可靠。统一策略：从后往前遍历，触发能
// 使 spawn 调用数 +1 的定时器（退避定时器回调 = startJournal；稳定定时器
// 回调有 gapStartTs 守卫不 spawn）。返回是否触发成功。
function fireReconnect(cap, spawn) {
  for (let j = cap.timers.length - 1; j >= 0; j--) {
    const before = spawn.calls.length
    cap.timers[j].fn()
    if (spawn.calls.length > before) return true
  }
  return false
}

// 真实 journal 行形态（与 parser 正则匹配）。
const iso = (t) => {
  const d = new Date(t)
  const pad = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}+0800`
}
const line = (taskId, kind, ts) => {
  const prefix = `${iso(ts)} zigaa-Precision-5820-Tower ollama[4086349]: `
  switch (kind) {
    case 'task-start':
      return prefix + `srv  update_slots: id  0 | task ${taskId} | processing task, is_child = 0`
    case 'n-gen':
      return prefix + `slot print_timing: id  0 | task ${taskId} | n_gen =   287, tg =  95.30 t/s, tg_3s =  95.63 t/s`
    case 'release':
      return prefix + `slot      release: id  0 | task ${taskId} | stop processing: n_tokens = 219571, truncated = 0`
    case 'idle':
      return prefix + `srv  update_slots: all slots are idle`
    default:
      throw new Error('unknown kind ' + kind)
  }
}

// ---- 用例 ----

// JR-1：假进程 close(code=1) → 重连被调度；退避序列 1s/2s/4s。
test('JR-1 close(code=1)：重连被调度，退避序列 1s/2s/4s', () => {
  const s = fresh('jr1.sqlite')
  s.disposed = false
  const spawn = makeFakeSpawn([])
  s.spawnJournal = spawn
  const cap = captureTimers()
  const rand = mock.method(Math, 'random', () => 0.5)
  try {
    s.startJournal()
    // 测试同步执行，close 距 spawn 天然 <500ms 会触发防风暴跳 60s；
    // 拨回 600ms 前模拟"进程已稳定运行"，专测退避爬坡序列（JR-4 专测防风暴）。
    s.journalSpawnedAt = Date.now() - 600
    assert.equal(spawn.calls.length, 1)
    // 首个进程 close(code=1) → 退避 1s（retryCount=1）。
    const p1 = s.journalProc
    p1.emit('close', 1, null)
    assert.equal(s.journalState.status, 'reconnecting')
    assert.equal(s.journalState.retryCount, 1)
    const t1 = findTimer(cap, 1000)
    assert.ok(t1 !== null, 'backoff timer 1s scheduled')
    // 触发重连 → 第二个进程；再 close → 退避 2s。
    // 用 fireReconnect（遍历找能 spawn 的退避定时器——稳定定时器同 delay 遮蔽）。
    assert.ok(fireReconnect(cap, spawn), 'reconnect timer fired')
    assert.equal(spawn.calls.length, 2)
    // 重连后 spawn 时刻刷新（startJournal 内），第二次 close 又落 <500ms 防风暴
    // 窗——再拨回 600ms 前，保持"稳定运行"语义。
    s.journalSpawnedAt = Date.now() - 600
    s.journalProc.emit('close', 1, null)
    const t2 = findTimer(cap, 2000)
    assert.ok(t2 !== null, 'backoff timer 2s scheduled')
    // 再重连 → 4s。
    assert.ok(fireReconnect(cap, spawn), 'reconnect timer 2 fired')
    assert.equal(spawn.calls.length, 3)
    s.journalSpawnedAt = Date.now() - 600
    s.journalProc.emit('close', 1, null)
    const t3 = findTimer(cap, 4000)
    assert.ok(t3 !== null, 'backoff timer 4s scheduled')
    assert.equal(s.journalState.retryCount, 3)
  } finally {
    cap.restore()
    rand.mock.restore()
    s.disposed = true
    s.stopJournal()
  }
})

// JR-2：close(code=0) **也重连**（统一规则，无静默 return）；retryCount 递增；
// retryCount≥5 时 status='down'。
test('JR-2 close(code=0) 也重连，retryCount≥5 置 down', () => {
  const s = fresh('jr2.sqlite')
  s.disposed = false
  const spawn = makeFakeSpawn([])
  s.spawnJournal = spawn
  const cap = captureTimers()
  const rand = mock.method(Math, 'random', () => 0.5)
  try {
    s.startJournal()
    // 同 JR-1：拨回 600ms 前，专测 code=0 统一重连与 down 阈值。
    s.journalSpawnedAt = Date.now() - 600
    // code=0 close → 重连（不是静默 return）。
    s.journalProc.emit('close', 0, null)
    assert.equal(s.journalState.status, 'reconnecting')
    assert.equal(s.journalState.retryCount, 1)
    assert.ok(findTimer(cap, 1000) !== null, 'backoff scheduled on code 0')
    // 连续失败到 retryCount=5 → down（每次重连后刷新 spawn 时刻，同 JR-1 注）。
    // fireReconnect 遍历找能 spawn 的退避定时器（稳定定时器同 delay 遮蔽）。
    for (let i = 1; i < 5; i++) {
      assert.ok(fireReconnect(cap, spawn), `reconnect timer ${i} fired`)
      s.journalSpawnedAt = Date.now() - 600
      s.journalProc.emit('close', 0, null)
    }
    assert.equal(s.journalState.retryCount, 5)
    assert.equal(s.journalState.status, 'down')
  } finally {
    cap.restore()
    rand.mock.restore()
    s.disposed = true
    s.stopJournal()
  }
})

// JR-3：dispose 后 close → 不重连（disposed 标志路径，cleanup effect 同序）。
test('JR-3 dispose 后 close 不重连', () => {
  const s = fresh('jr3.sqlite')
  s.disposed = false
  const spawn = makeFakeSpawn([])
  s.spawnJournal = spawn
  const cap = captureTimers()
  try {
    s.startJournal()
    const p1 = s.journalProc
    // 模拟 cleanup：先置 disposed 再 kill（与 index.js cleanup effect 同序）。
    s.disposed = true
    s.stopJournal()
    p1.emit('close', null, 'SIGTERM')
    // dispose 后 close 不进入重连：status 未变、retryCount 未增。
    assert.equal(s.journalState.retryCount, 0)
    assert.equal(s.journalState.status, 'following')
    // 无新增退避定时器（cap 里只有 startJournal 的稳定定时器）。
    assert.equal(cap.timers.filter(t => t.delay !== 1000).length, 0)
  } finally {
    cap.restore()
    s.disposed = true
    s.stopJournal()
  }
})

// JR-4：spawn 即死（<500ms close code≠0）→ 本次退避跳到 60s 上限（防风暴）；
// 对照组：稳定运行后 close 正常爬坡。
test('JR-4 spawn 即死（<500ms close≠0）退避跳 60s', () => {
  const s = fresh('jr4.sqlite')
  s.disposed = false
  const spawn = makeFakeSpawn([])
  s.spawnJournal = spawn
  const cap = captureTimers()
  const rand = mock.method(Math, 'random', () => 0.5)
  try {
    s.startJournal()
    // 立即 close（距 spawn <500ms）且 code≠0 → 跳上限。
    s.journalProc.emit('close', 1, null)
    const fast = findTimer(cap, 60000)
    assert.ok(fast !== null, 'fail-fast jumps to 60s cap')
    assert.equal(fast.delay, 60000)
    // 对照组：spawn 后 >500ms 才 close → 正常爬坡（retryCount=2 → 2s）。
    fast.fn()
    s.journalSpawnedAt = Date.now() - 600 // 伪造"已稳定运行"
    s.journalProc.emit('close', 1, null)
    const slow = findTimer(cap, 2000)
    assert.ok(slow !== null, 'normal backoff after stable run')
    assert.equal(slow.delay, 2000)
  } finally {
    cap.restore()
    rand.mock.restore()
    s.disposed = true
    s.stopJournal()
  }
})

// JR-5：重连成功 → gapEndTs 设置、status='following'、retryCount 归零、
// gapStartTs 清除（警示条件清除）。成功判定路径：首行到达（data）与
// markJournalRecovered 幂等（稳定定时器回调体的等价验证）。
test('JR-5 重连成功：gapEndTs 结算、status 归 following、警示条件清除', () => {
  const s = fresh('jr5.sqlite')
  s.disposed = false
  const spawn = makeFakeSpawn([])
  s.spawnJournal = spawn
  const cap = captureTimers()
  try {
    s.startJournal()
    // 同 JR-1：拨回 600ms 前（本用例专测重连成功结算，退避值非断言对象）。
    s.journalSpawnedAt = Date.now() - 600
    s.journalProc.emit('close', 1, null)
    assert.equal(s.journalState.status, 'reconnecting')
    assert.ok(s.journalState.gapStartTs !== null)
    // 重连成功：新进程收到首行 → 结算。
    // fireReconnect 遍历找能 spawn 的退避定时器（稳定定时器同 delay 遮蔽）。
    assert.ok(fireReconnect(cap, spawn), 'reconnect timer fired')
    assert.equal(spawn.calls.length, 2)
    const t = Date.now()
    // data chunk 带换行（journalctl 输出形态；无换行则行留 buffer 不处理——
    // 流式语义正确，测试按真实形态喂）。
    s.journalProc.stdout.emit('data', line(1, 'idle', t) + '\n')
    assert.equal(s.journalState.status, 'following')
    assert.equal(s.journalState.retryCount, 0)
    assert.ok(s.journalState.gapEndTs !== null)
    assert.ok(s.journalState.gapMs !== null && s.journalState.gapMs >= 0)
    assert.equal(s.journalState.gapStartTs, null)
    // 快照：following 且无进行中断档 → 警示条不显示（gapMs 保留结算值供
    // 展示，但 client 警示条件按 status 判定——following 即清除）。
    const snap = s.journalStateSnapshot()
    assert.equal(snap.status, 'following')
    assert.ok(snap.gapMs !== null && snap.gapMs >= 0, 'settled gapMs retained for display')
    // 稳定运行定时器路径：回调体 = disposed 守卫 + gapStartTs 非空时
    // markJournalRecovered（等价直接调用验证）。
    s.journalProc.emit('close', 1, null)
    assert.equal(s.journalState.status, 'reconnecting')
    s.markJournalRecovered()
    assert.equal(s.journalState.status, 'following')
    assert.equal(s.journalState.retryCount, 0)
    // 幂等：未断档时再调用不产生副作用。
    s.markJournalRecovered()
    assert.equal(s.journalState.status, 'following')
  } finally {
    cap.restore()
    s.disposed = true
    s.stopJournal()
  }
})

// JR-6：mock spawn 捕获参数——--since 值为 @<epoch 整数>（非 ISO）；不含 -n 0；
// 含 -f。首次启动锚点 = bootTs；重连锚点 = lastSeenTs。
test('JR-6 spawn 参数：--since @epoch 整数、无 -n 0、含 -f', () => {
  const s = fresh('jr6.sqlite')
  s.disposed = false
  const spawn = makeFakeSpawn([])
  s.spawnJournal = spawn
  const cap = captureTimers() // 拦截稳定定时器，防真 setTimeout 泄漏
  try {
    s.startJournal()
    const args = spawn.calls[0].args
    const iSince = args.indexOf('--since')
    assert.ok(iSince >= 0, 'must contain --since')
    const since = args[iSince + 1]
    assert.match(since, /^@\d+$/, '--since must be @epoch seconds, got ' + since)
    // 锚点合理性：bootTs 附近（启动时刻），epoch 秒。
    const epoch = parseInt(since.slice(1), 10)
    assert.ok(Math.abs(epoch * 1000 - s.bootTs) < 5000, 'anchor near bootTs')
    assert.ok(!args.includes('-n'), 'must NOT contain -n 0')
    assert.ok(args.includes('-f'), 'must contain -f (replay then follow)')
    assert.ok(args.includes('short-iso'), 'output format unchanged')

    // 重连后锚点 = lastSeenTs（若更新过）：手动置锚点后重新 startJournal。
    const anchor = Date.now() - 10 * 60 * 1000
    s.journalState.lastSeenTs = anchor
    s.startJournal()
    const args2 = spawn.calls[1].args
    const epoch2 = parseInt(args2[args2.indexOf('--since') + 1].slice(1), 10)
    assert.ok(Math.abs(epoch2 * 1000 - anchor) < 2000, 'reconnect anchor = lastSeenTs')
  } finally {
    cap.restore()
    s.disposed = true
    s.stopJournal()
  }
})

// JR-7：假 spawn 触发 close(code=-2)（模拟 ENOENT/spawn 失败场景）→ 重连被调度。
// 固化 close 修正：原 exit 方案下 spawn 失败无 exit 事件、此用例会失败。
test('JR-7 close(code=-2)（spawn 失败形态）重连被调度', () => {
  const s = fresh('jr7.sqlite')
  s.disposed = false
  const spawn = makeFakeSpawn([])
  s.spawnJournal = spawn
  const cap = captureTimers()
  const rand = mock.method(Math, 'random', () => 0.5)
  try {
    s.startJournal()
    // spawn 失败：error 事件 + close(code=-2)。error 只打日志。
    s.journalProc.emit('error', Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' }))
    s.journalProc.emit('close', -2, null)
    // 重连被调度：close(-2) 距 spawn <500ms 且 code≠0 → 防风暴跳 60s。
    assert.ok(findTimer(cap, 60000) !== null, 'reconnect must be scheduled on close(-2)')
    assert.equal(s.journalState.status, 'reconnecting')
  } finally {
    cap.restore()
    rand.mock.restore()
    s.disposed = true
    s.stopJournal()
  }
})

// JR-8：连续 parse 失败行 → parseFailCount 递增；成功行到达后归零。
// 失败行形态：journal 有产出但解析不出事件（非 ollama 任务行）。
test('JR-8 parseFailCount 递增，成功行归零', () => {
  const s = fresh('jr8.sqlite')
  try {
    assert.equal(s.journalState.parseFailCount, 0)
    // 非任务行（parseLine 返回 null）→ 计数递增。
    s.processLine('2026-12-15T03:00:00+0800 host kernel: some unrelated line')
    s.processLine('another garbage line')
    assert.equal(s.journalState.parseFailCount, 2)
    // 快照 status：following + parseFailCount>0 → degraded（与真断档区分）。
    const snap = s.journalStateSnapshot()
    assert.equal(snap.status, 'degraded')
    assert.equal(snap.parseFailCount, 2)
    // 成功行（可解析且 ts 非 null）→ 归零 + lastSeenTs 更新。
    // parser 的 ts 是秒级截断（--since @S 含第 S 秒全部行，深度研究 §3），
    // 断言按秒粒度。
    const t = Date.now()
    s.processLine(line(1, 'idle', t))
    assert.equal(s.journalState.parseFailCount, 0)
    assert.ok(Math.abs(s.journalState.lastSeenTs - Math.floor(t / 1000) * 1000) < 1000,
      'lastSeenTs updated to parsed ts (second-truncated)')
    assert.equal(s.journalStateSnapshot().status, 'following')
  } finally {
    s.disposed = true
    s.stopJournal()
  }
})
