// journal 重连单测（vitest，07-task A-5）：P0-1 journalctl 断连自动重连。
// 用例表见 docs/suggestion/02-task/执行书.md §2.4（8 个用例 JR-1~JR-8）。
// JR-9~JR-12 为 issue #13（日志重连）新增：半行缓冲按 spawn 隔离 + 重连回放去重。
// 载体：与 state-machine/routes 测试同构——cordis 最小 Context + 假 webServer
// 构造真实 OllamaMonitor 实例，库用临时文件，HOME 隔离（防 migrateFromBak 污染）。
//
// **不真启动 journalctl**（《05-测试书》约束）：
//  - 测试载体下 Service.init 不会自动执行（兄弟测试同依赖：routes.test.ts 构造后
//    直接 disposed=true 即无 journalctl），startJournal 一律由用例显式调用；
//  - service.spawnJournal = fakeSpawn 注入假进程（EventEmitter 模拟 ChildProcess
//    的 stdout/on/kill 接口）；
//  - setTimeout 拦截记录 (fn, delay)，不真等待；Math.random 固定 0.5 使抖动
//    因子 = 1.0（delay * (0.8 + 0.5*0.4) = delay），断言延迟即基准值。
// 注意：startJournal 同时注册稳定运行定时器（delay=1000），与 JR-1 首退避同值，
// 用例用 findTimer 取"最后注册的匹配定时器"区分。
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'
import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { OllamaMonitor } from '../src/host/service.ts'
import { getRawLines } from '../src/store.ts'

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

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'om-jr-'))
  isolateHome()
})

afterAll(() => {
  if (svc) { try { svc.disposed = true; svc.stopJournal() } catch { /* ignore */ } }
  if (root) { try { root.fiber.dispose() } catch { /* ignore */ } }
  restoreHome()
  if (dir) { try { rmSync(dir, { recursive: true, force: true }) } catch { /* ignore */ } }
})

// 每个用例独立 service。构造后不自动 startJournal（载体下 Service.init 不跑，
// 与 routes/state-machine 测试同约束）；用例显式 s.startJournal() 触发。
//
// journalSpawnedAt 注入说明（执行书 §2.4 JR-1 与 §2.2 步骤 2 防风暴的调和）：
// 测试同步执行，close 距 spawn 天然 <500ms，不注入则所有 close(code≠0) 都触发
// 防风暴跳 60s、退避序列断言失效。JR-1/JR-2/JR-5 在 startJournal 后把
// journalSpawnedAt 拨回 600ms 前（模拟"进程已稳定运行"），专测爬坡序列；
// JR-4/JR-7 保持默认（spawn 即死形态），专测防风暴跳 60s。
function fresh(dbName: string): OllamaMonitor {
  if (svc) { try { svc.disposed = true; svc.stopJournal() } catch { /* ignore */ } }
  if (root) { try { root.fiber.dispose() } catch { /* ignore */ } }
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

interface FakeProc extends EventEmitter {
  stdout: EventEmitter & { setEncoding: (enc: string) => void }
  kill: () => void
  killed: boolean
}

function fakeProcess(): FakeProc {
  const proc = new EventEmitter() as FakeProc
  proc.stdout = new EventEmitter() as EventEmitter & { setEncoding: (enc: string) => void }
  proc.stdout.setEncoding = () => {}
  proc.kill = () => { proc.killed = true }
  proc.killed = false
  return proc
}

// fakeSpawn 工厂：记录每次 spawn 的参数，返回预置假进程队列（队列空则新建）。
interface FakeSpawn {
  (args: string[], opts: { stdio: [string, string, string] }): FakeProc
  calls: { args: string[]; opts: { stdio: [string, string, string] } }[]
}

function makeFakeSpawn(queue: FakeProc[]): FakeSpawn {
  const calls: { args: string[]; opts: { stdio: [string, string, string] } }[] = []
  const fn = ((args: string[], opts: { stdio: [string, string, string] }) => {
    calls.push({ args, opts })
    return queue.length > 0 ? queue.shift()! : fakeProcess()
  }) as FakeSpawn
  fn.calls = calls
  return fn
}

// setTimeout 拦截：记录 {fn, delay}，返回句柄对象；不真执行。
interface CapturedTimer { fn: () => void; delay: number; cleared: boolean }

function captureTimers() {
  const timers: CapturedTimer[] = []
  const spy = vi.spyOn(globalThis, 'setTimeout').mockImplementation(((fn: () => void, delay?: number) => {
    const id = { fn, delay: delay ?? 0, cleared: false } as CapturedTimer & { [k: symbol]: unknown }
    timers.push(id)
    return id as unknown as ReturnType<typeof setTimeout>
  }) as never)
  return { timers, restore: () => spy.mockRestore() }
}

// 按 delay 找最后注册的定时器（稳定定时器与首退避同 delay=1000 时，
// 后注册的是退避定时器——startJournal 内稳定定时器先注册）。
function findTimer(cap: { timers: CapturedTimer[] }, delay: number): CapturedTimer | null {
  for (let i = cap.timers.length - 1; i >= 0; i--) {
    const t = cap.timers[i]
    if (t !== undefined && t.delay === delay) return t
  }
  return null
}

// 触发"重连退避定时器"：startJournal 每次注册稳定定时器（1000ms）会遮蔽同
// delay 的退避定时器，按 delay 找不可靠。统一策略：从后往前遍历，触发能
// 使 spawn 调用数 +1 的定时器（退避定时器回调 = startJournal；稳定定时器
// 回调有 gapStartTs 守卫不 spawn）。返回是否触发成功。
function fireReconnect(cap: { timers: CapturedTimer[] }, spawn: FakeSpawn): boolean {
  for (let j = cap.timers.length - 1; j >= 0; j--) {
    const t = cap.timers[j]
    if (t === undefined) continue
    const before = spawn.calls.length
    t.fn()
    if (spawn.calls.length > before) return true
  }
  return false
}

// 真实 journal 行形态（与 parser 正则匹配）。
const iso = (t: number): string => {
  const d = new Date(t)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}+0800`
}
// 微秒级时间戳行（生产 `-o short-iso-precise` 形态）：issue #13 重连回放去重的
// 键 = 整行原文，行首即精确时间戳（Date 只有毫秒精度，小数秒补 000；同一
// millisecond 内不同行用不同 kind/taskId 区分——真实 journal 微秒唯一性同理）。
const isoPrecise = (t: number): string => {
  const d = new Date(t)
  const pad = (n: number, w = 2) => String(n).padStart(w, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${pad(d.getMilliseconds(), 3)}000+0800`
}
const linePrecise = (taskId: number, kind: string, ts: number): string => {
  const prefix = `${isoPrecise(ts)} zigaa-Precision-5820-Tower ollama[4086349]: `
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
const line = (taskId: number, kind: string, ts: number): string => {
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

describe('JR-1 close(code=1) 重连调度', () => {
  it('退避序列 1s/2s/4s', () => {
    const s = fresh('jr1.sqlite')
    s.disposed = false
    const spawn = makeFakeSpawn([])
    s.spawnJournal = spawn as unknown as OllamaMonitor['journal']['spawnJournal']
    const cap = captureTimers()
    const rand = vi.spyOn(Math, 'random').mockReturnValue(0.5)
    try {
      s.startJournal()
      // 测试同步执行，close 距 spawn 天然 <500ms 会触发防风暴跳 60s；
      // 拨回 600ms 前模拟"进程已稳定运行"，专测退避爬坡序列（JR-4 专测防风暴）。
      s.journalSpawnedAt = Date.now() - 600
      expect(spawn.calls.length).toBe(1)
      // 首个进程 close(code=1) → 退避 1s（retryCount=1）。
      const p1 = s.journalProc as FakeProc
      p1.emit('close', 1, null)
      expect(s.journalState.status).toBe('reconnecting')
      expect(s.journalState.retryCount).toBe(1)
      const t1 = findTimer(cap, 1000)
      expect(t1).not.toBeNull()
      // 触发重连 → 第二个进程；再 close → 退避 2s。
      // 用 fireReconnect（遍历找能 spawn 的退避定时器——稳定定时器同 delay 遮蔽）。
      expect(fireReconnect(cap, spawn)).toBe(true)
      expect(spawn.calls.length).toBe(2)
      // 重连后 spawn 时刻刷新（startJournal 内），第二次 close 又落 <500ms 防风暴
      // 窗——再拨回 600ms 前，保持"稳定运行"语义。
      s.journalSpawnedAt = Date.now() - 600
      ;(s.journalProc as FakeProc).emit('close', 1, null)
      const t2 = findTimer(cap, 2000)
      expect(t2).not.toBeNull()
      // 再重连 → 4s。
      expect(fireReconnect(cap, spawn)).toBe(true)
      expect(spawn.calls.length).toBe(3)
      s.journalSpawnedAt = Date.now() - 600
      ;(s.journalProc as FakeProc).emit('close', 1, null)
      const t3 = findTimer(cap, 4000)
      expect(t3).not.toBeNull()
      expect(s.journalState.retryCount).toBe(3)
    } finally {
      cap.restore()
      rand.mockRestore()
      s.disposed = true
      s.stopJournal()
    }
  })
})

describe('JR-2 close(code=0) 也重连', () => {
  it('retryCount≥5 置 down', () => {
    const s = fresh('jr2.sqlite')
    s.disposed = false
    const spawn = makeFakeSpawn([])
    s.spawnJournal = spawn as unknown as OllamaMonitor['journal']['spawnJournal']
    const cap = captureTimers()
    const rand = vi.spyOn(Math, 'random').mockReturnValue(0.5)
    try {
      s.startJournal()
      // 同 JR-1：拨回 600ms 前，专测 code=0 统一重连与 down 阈值。
      s.journalSpawnedAt = Date.now() - 600
      // code=0 close → 重连（不是静默 return）。
      ;(s.journalProc as FakeProc).emit('close', 0, null)
      expect(s.journalState.status).toBe('reconnecting')
      expect(s.journalState.retryCount).toBe(1)
      expect(findTimer(cap, 1000)).not.toBeNull()
      // 连续失败到 retryCount=5 → down（每次重连后刷新 spawn 时刻，同 JR-1 注）。
      // fireReconnect 遍历找能 spawn 的退避定时器（稳定定时器同 delay 遮蔽）。
      for (let i = 1; i < 5; i++) {
        expect(fireReconnect(cap, spawn)).toBe(true)
        s.journalSpawnedAt = Date.now() - 600
        ;(s.journalProc as FakeProc).emit('close', 0, null)
      }
      expect(s.journalState.retryCount).toBe(5)
      expect(s.journalState.status).toBe('down')
    } finally {
      cap.restore()
      rand.mockRestore()
      s.disposed = true
      s.stopJournal()
    }
  })
})

describe('JR-3 dispose 后 close 不重连', () => {
  it('disposed 标志路径', () => {
    const s = fresh('jr3.sqlite')
    s.disposed = false
    const spawn = makeFakeSpawn([])
    s.spawnJournal = spawn as unknown as OllamaMonitor['journal']['spawnJournal']
    const cap = captureTimers()
    try {
      s.startJournal()
      const p1 = s.journalProc as FakeProc
      // 模拟 cleanup：先置 disposed 再 kill（与 index.js cleanup effect 同序）。
      s.disposed = true
      s.stopJournal()
      p1.emit('close', null, 'SIGTERM')
      // dispose 后 close 不进入重连：status 未变、retryCount 未增。
      expect(s.journalState.retryCount).toBe(0)
      expect(s.journalState.status).toBe('following')
      // 无新增退避定时器（cap 里只有 startJournal 的稳定定时器）。
      expect(cap.timers.filter(t => t.delay !== 1000).length).toBe(0)
    } finally {
      cap.restore()
      s.disposed = true
      s.stopJournal()
    }
  })
})

describe('JR-4 spawn 即死退避跳 60s', () => {
  it('<500ms close≠0 跳上限；稳定运行后正常爬坡', () => {
    const s = fresh('jr4.sqlite')
    s.disposed = false
    const spawn = makeFakeSpawn([])
    s.spawnJournal = spawn as unknown as OllamaMonitor['journal']['spawnJournal']
    const cap = captureTimers()
    const rand = vi.spyOn(Math, 'random').mockReturnValue(0.5)
    try {
      s.startJournal()
      // 立即 close（距 spawn <500ms）且 code≠0 → 跳上限。
      ;(s.journalProc as FakeProc).emit('close', 1, null)
      const fast = findTimer(cap, 60000)
      expect(fast).not.toBeNull()
      expect(fast!.delay).toBe(60000)
      // 对照组：spawn 后 >500ms 才 close → 正常爬坡（retryCount=2 → 2s）。
      fast!.fn()
      s.journalSpawnedAt = Date.now() - 600 // 伪造"已稳定运行"
      ;(s.journalProc as FakeProc).emit('close', 1, null)
      const slow = findTimer(cap, 2000)
      expect(slow).not.toBeNull()
      expect(slow!.delay).toBe(2000)
    } finally {
      cap.restore()
      rand.mockRestore()
      s.disposed = true
      s.stopJournal()
    }
  })
})

describe('JR-5 重连成功结算', () => {
  it('gapEndTs 结算、status 归 following、警示条件清除', () => {
    const s = fresh('jr5.sqlite')
    s.disposed = false
    const spawn = makeFakeSpawn([])
    s.spawnJournal = spawn as unknown as OllamaMonitor['journal']['spawnJournal']
    const cap = captureTimers()
    try {
      s.startJournal()
      // 同 JR-1：拨回 600ms 前（本用例专测重连成功结算，退避值非断言对象）。
      s.journalSpawnedAt = Date.now() - 600
      ;(s.journalProc as FakeProc).emit('close', 1, null)
      expect(s.journalState.status).toBe('reconnecting')
      expect(s.journalState.gapStartTs).not.toBeNull()
      // 重连成功：新进程收到首行 → 结算。
      // fireReconnect 遍历找能 spawn 的退避定时器（稳定定时器同 delay 遮蔽）。
      expect(fireReconnect(cap, spawn)).toBe(true)
      expect(spawn.calls.length).toBe(2)
      const t = Date.now()
      // data chunk 带换行（journalctl 输出形态；无换行则行留 buffer 不处理——
      // 流式语义正确，测试按真实形态喂）。
      ;(s.journalProc as FakeProc).stdout.emit('data', line(1, 'idle', t) + '\n')
      expect(s.journalState.status).toBe('following')
      expect(s.journalState.retryCount).toBe(0)
      expect(s.journalState.gapEndTs).not.toBeNull()
      expect(s.journalState.gapMs).not.toBeNull()
      expect(s.journalState.gapMs!).toBeGreaterThanOrEqual(0)
      expect(s.journalState.gapStartTs).toBe(null)
      // 快照：following 且无进行中断档 → 警示条不显示（gapMs 保留结算值供
      // 展示，但 client 警示条件按 status 判定——following 即清除）。
      const snap = s.journalStateSnapshot()
      expect(snap.status).toBe('following')
      expect(snap.gapMs).not.toBeNull()
      expect(snap.gapMs!).toBeGreaterThanOrEqual(0)
      // 稳定运行定时器路径：回调体 = disposed 守卫 + gapStartTs 非空时
      // markJournalRecovered（等价直接调用验证）。
      ;(s.journalProc as FakeProc).emit('close', 1, null)
      expect(s.journalState.status).toBe('reconnecting')
      s.markJournalRecovered()
      expect(s.journalState.status).toBe('following')
      expect(s.journalState.retryCount).toBe(0)
      // 幂等：未断档时再调用不产生副作用。
      s.markJournalRecovered()
      expect(s.journalState.status).toBe('following')
    } finally {
      cap.restore()
      s.disposed = true
      s.stopJournal()
    }
  })
})

describe('JR-6 spawn 参数', () => {
  it('--since @epoch 整数、无 -n 0、含 -f', () => {
    const s = fresh('jr6.sqlite')
    s.disposed = false
    const spawn = makeFakeSpawn([])
    s.spawnJournal = spawn as unknown as OllamaMonitor['journal']['spawnJournal']
    const cap = captureTimers() // 拦截稳定定时器，防真 setTimeout 泄漏
    try {
      s.startJournal()
      const args = spawn.calls[0]!.args
      const iSince = args.indexOf('--since')
      expect(iSince).toBeGreaterThanOrEqual(0)
      const since = args[iSince + 1]!
      expect(since).toMatch(/^@\d+$/)
      // 锚点合理性：bootTs 附近（启动时刻），epoch 秒。
      const epoch = parseInt(since.slice(1), 10)
      expect(Math.abs(epoch * 1000 - s.bootTs)).toBeLessThan(5000)
      expect(args.includes('-n')).toBe(false)
      expect(args.includes('-f')).toBe(true)
      // P2-3（15-task 拍板 #4）：short-iso-precise（微秒精度）——peakTs 带毫秒。
      expect(args.includes('short-iso-precise')).toBe(true)

      // 重连后锚点 = lastSeenTs（若更新过）：手动置锚点后重新 startJournal。
      const anchor = Date.now() - 10 * 60 * 1000
      s.journalState.lastSeenTs = anchor
      s.startJournal()
      const args2 = spawn.calls[1]!.args
      const epoch2 = parseInt(args2[args2.indexOf('--since') + 1]!.slice(1), 10)
      expect(Math.abs(epoch2 * 1000 - anchor)).toBeLessThan(2000)
    } finally {
      cap.restore()
      s.disposed = true
      s.stopJournal()
    }
  })
})

describe('JR-7 close(code=-2) spawn 失败形态', () => {
  it('重连被调度', () => {
    const s = fresh('jr7.sqlite')
    s.disposed = false
    const spawn = makeFakeSpawn([])
    s.spawnJournal = spawn as unknown as OllamaMonitor['journal']['spawnJournal']
    const cap = captureTimers()
    const rand = vi.spyOn(Math, 'random').mockReturnValue(0.5)
    try {
      s.startJournal()
      // spawn 失败：error 事件 + close(code=-2)。error 只打日志。
      ;(s.journalProc as FakeProc).emit('error', Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' }))
      ;(s.journalProc as FakeProc).emit('close', -2, null)
      // 重连被调度：close(-2) 距 spawn <500ms 且 code≠0 → 防风暴跳 60s。
      expect(findTimer(cap, 60000)).not.toBeNull()
      expect(s.journalState.status).toBe('reconnecting')
    } finally {
      cap.restore()
      rand.mockRestore()
      s.disposed = true
      s.stopJournal()
    }
  })
})

describe('JR-8 parseFailCount 递增', () => {
  it('成功行归零', () => {
    const s = fresh('jr8.sqlite')
    try {
      expect(s.journalState.parseFailCount).toBe(0)
      // 非任务行（parseLine 返回 null）→ 计数递增。
      s.processLine('2026-12-15T03:00:00+0800 host kernel: some unrelated line')
      s.processLine('another garbage line')
      expect(s.journalState.parseFailCount).toBe(2)
      // 快照 status：following + parseFailCount>0 → degraded（与真断档区分）。
      const snap = s.journalStateSnapshot()
      expect(snap.status).toBe('degraded')
      expect(snap.parseFailCount).toBe(2)
      // 成功行（可解析且 ts 非 null）→ 归零 + lastSeenTs 更新。
      // parser 的 ts 是秒级截断（--since @S 含第 S 秒全部行，深度研究 §3），
      // 断言按秒粒度。
      const t = Date.now()
      s.processLine(line(1, 'idle', t))
      expect(s.journalState.parseFailCount).toBe(0)
      expect(Math.abs(s.journalState.lastSeenTs! - Math.floor(t / 1000) * 1000)).toBeLessThan(1000)
      expect(s.journalStateSnapshot().status).toBe('following')
    } finally {
      s.disposed = true
      s.stopJournal()
    }
  })
})

// ===== issue #13：半行缓冲按 spawn 隔离 + 重连回放去重 =====
//
// 去重判据（journal.ts startJournal 内 data 闸门）：
//  - 重叠窗口 = [sinceArg 秒首, 上一进程 lastSeenTs]。窗口外的行（ts 晚于
//    prevLastSeenTs，或无时间戳）是断档期新产生/首见行，一律放行；
//  - 窗口内按「整行原文」为键，比「本 spawn 到达序号」与「跨 spawn 累计已消费
//    次数」：序号 ≤ 已消费次数 → 是 --since 重放，丢弃；否则放行并累计。
// 观测点：task_raw 落库（无重复）+ SSE task-start 事件（无重复）+ processLine
// 调用 spy（消费计数）+ journalState.lastSeenTs（时间锚点不回退）。
//
// 时间基准：必须取「最近 1h 内、对齐到秒」的过去时刻。--since 锚点有 1h 回看
// 上限（SINCE_CAP_MS）——行时间戳若早于 now-1h，重连 --since 被钳到 now-1h、
// spawn 起点账本裁剪会把更早的条目删掉，「journal 会重放该行」的前提不成立，
// 重放场景失真。对齐到秒保证 floor(lastSeenTs/1000)*1000 == lastSeenTs，裁剪
// 判据 ts < sinceMs 不误伤重叠秒内的条目。
const recentBase = (): number => Math.floor((Date.now() - 60_000) / 1000) * 1000

describe('JR-9 issue#13 半行缓冲按 spawn 隔离 + 重连回放去重（主场景）', () => {
  it('A,B,半行C 后重连：A-D 各消费一次、无 raw/SSE 重复、C 完整、时间锚点不回退', () => {
    const s = fresh('jr9.sqlite')
    s.disposed = false
    const spawn = makeFakeSpawn([])
    s.spawnJournal = spawn as unknown as OllamaMonitor['journal']['spawnJournal']
    const cap = captureTimers()
    const rand = vi.spyOn(Math, 'random').mockReturnValue(0.5)
    // processLine 调用 spy：deps 注入的箭头是 `(line) => this.processLine(line)`，
    // 实例属性被覆盖后箭头在调用时才解析 this.processLine → spy 生效。
    const consumed: string[] = []
    const origProcessLine = s.processLine.bind(s)
    s.processLine = (line: string) => { consumed.push(line); origProcessLine(line) }
    try {
      s.startJournal()
      s.journalSpawnedAt = Date.now() - 600
      const p1 = s.journalProc as FakeProc

      // 基准时刻：最近 1h 内、对齐到秒的过去时刻（见文件头时间基准注）。
      const T0 = recentBase()
      // 行文本（微秒级时间戳，行首即精确时间）：
      // C 用 n-gen 而非 release——release 行完成后 service 清 currentTaskId
      // （P0-4 既有语义），release 行本身 rawLineTaskId=null → 无主不落 task_raw；
      // n-gen 行 currentTaskId 仍指向任务，正常落库，raw 断言才成立。
      const A = linePrecise(1, 'task-start', T0)
      const B = linePrecise(1, 'n-gen', T0 + 100)
      const halfC = linePrecise(1, 'n-gen', T0 + 200).slice(0, 30) // 残缺半行（无换行）
      const C = linePrecise(1, 'n-gen', T0 + 200)
      const D = linePrecise(2, 'task-start', T0 + 300)

      // 进程1：A、B 完整行 + 半行 C（无换行，留 buffer）。
      p1.stdout.emit('data', A + '\n' + B + '\n' + halfC)
      expect(s.journalState.lastSeenTs).toBe(T0 + 100) // B 的 ts；halfC 无换行不处理
      expect(consumed).toEqual([A, B])

      // 进程1 close：buffer（含 halfC）随闭包丢弃。重连。
      p1.emit('close', 1, null)
      expect(fireReconnect(cap, spawn)).toBe(true)
      expect(spawn.calls.length).toBe(2)
      const p2 = s.journalProc as FakeProc
      // --since 锚点 = lastSeenTs 向下取整到秒 → 重放 A、B、完整 C。
      const sinceArg = spawn.calls[1]!.args[spawn.calls[1]!.args.indexOf('--since') + 1]!
      const sinceSec = parseInt(sinceArg.slice(1), 10)
      expect(sinceSec).toBe(Math.floor((T0 + 100) / 1000))

      // 进程2：重放 A、B、完整 C，再新 D。
      p2.stdout.emit('data', A + '\n' + B + '\n' + C + '\n' + D + '\n')

      // A、B 被重放判重丢弃；C 完整消费（半行未消费过、计数不含它）；D 放行。
      expect(consumed).toEqual([A, B, C, D])
      // 时间锚点不回退（C 的 ts=T0+200 与 lastSeenTs 相等，D 推进）。
      expect(s.journalState.lastSeenTs).toBe(T0 + 300)

      // task_raw 无重复：task 1 的 A、B、C 各一行；task 2 的 D 一行。
      const raw1 = getRawLines(s.db, 1)
      expect(raw1.map(r => r.line)).toEqual([A, B, C])
      const raw2 = getRawLines(s.db, 2)
      expect(raw2.map(r => r.line)).toEqual([D])

      // SSE task-start 无重复：只有 task 1（A）与 task 2（D）各一条。
      // task-start 事件发布条件：event.kind==='task-start' && task!==null && ts!==null。
      const tsStarts = (s.events as unknown as { buffer: { event: string; data: unknown }[] }).buffer
        .filter(e => e.event === 'task-start')
      expect(tsStarts.length).toBe(2)
      expect(tsStarts.map(e => (e.data as { taskId: number }).taskId)).toEqual([1, 2])
    } finally {
      cap.restore()
      rand.mockRestore()
      s.processLine = origProcessLine
      s.disposed = true
      s.stopJournal()
    }
  })
})

describe('JR-10 issue#13 同秒同文本两条合法消息', () => {
  it('首进程各放行各累计，重连回放全判重，净效果每条恰消费一次', () => {
    const s = fresh('jr10.sqlite')
    s.disposed = false
    const spawn = makeFakeSpawn([])
    s.spawnJournal = spawn as unknown as OllamaMonitor['journal']['spawnJournal']
    const cap = captureTimers()
    const rand = vi.spyOn(Math, 'random').mockReturnValue(0.5)
    const consumed: string[] = []
    const origProcessLine = s.processLine.bind(s)
    s.processLine = (line: string) => { consumed.push(line); origProcessLine(line) }
    try {
      s.startJournal()
      s.journalSpawnedAt = Date.now() - 600
      const p1 = s.journalProc as FakeProc
      const T0 = recentBase() // 最近 1h 内、对齐到秒的过去时刻（见文件头时间基准注）
      // 同秒、同文本、同 taskId 的两条合法 task-start（真实 journal 微秒唯一，
      // 此处用相同微秒构造「整行原文相同」的最严苛判重场景）。
      const X = linePrecise(1, 'task-start', T0)
      // 进程1：两条都放行（ts 晚于 prevLastSeenTs=null → 窗口外）。
      p1.stdout.emit('data', X + '\n' + X + '\n')
      expect(consumed).toEqual([X, X])
      expect(s.journalState.lastSeenTs).toBe(T0)

      // close → 重连。进程2 重放两条 X（ts=T0 ≤ prevLastSeenTs=T0 → 窗口内）。
      p1.emit('close', 1, null)
      expect(fireReconnect(cap, spawn)).toBe(true)
      const p2 = s.journalProc as FakeProc
      p2.stdout.emit('data', X + '\n' + X + '\n')
      // 两条重放全判重丢弃（本 spawn 到达序号 1、2 ≤ 累计已消费 2）。
      expect(consumed).toEqual([X, X])
      // raw 落库：task-start 行 currentTaskId=1 → task_raw 两条（无去重，落库侧
      // 不去重是既有语义；去重闸门在 processLine 之前，重放行根本到不了落库）。
      expect(getRawLines(s.db, 1).length).toBe(2)
    } finally {
      cap.restore()
      rand.mockRestore()
      s.processLine = origProcessLine
      s.disposed = true
      s.stopJournal()
    }
  })
})

describe('JR-11 issue#13 连续重连（三次 spawn）', () => {
  it('每段新行放行、跨段重放全丢弃', () => {
    const s = fresh('jr11.sqlite')
    s.disposed = false
    const spawn = makeFakeSpawn([])
    s.spawnJournal = spawn as unknown as OllamaMonitor['journal']['spawnJournal']
    const cap = captureTimers()
    const rand = vi.spyOn(Math, 'random').mockReturnValue(0.5)
    const consumed: string[] = []
    const origProcessLine = s.processLine.bind(s)
    s.processLine = (line: string) => { consumed.push(line); origProcessLine(line) }
    try {
      s.startJournal()
      s.journalSpawnedAt = Date.now() - 600
      const T0 = recentBase() // 最近 1h 内、对齐到秒的过去时刻（见文件头时间基准注）
      const A = linePrecise(1, 'task-start', T0)
      const B = linePrecise(1, 'n-gen', T0 + 100)
      const C = linePrecise(1, 'release', T0 + 200)
      const D = linePrecise(2, 'task-start', T0 + 300)

      // 进程1：A、B。
      let p = s.journalProc as FakeProc
      p.stdout.emit('data', A + '\n' + B + '\n')
      expect(consumed).toEqual([A, B])

      // close → 进程2：重放 A、B + 新 C。
      p.emit('close', 1, null)
      expect(fireReconnect(cap, spawn)).toBe(true)
      p = s.journalProc as FakeProc
      p.stdout.emit('data', A + '\n' + B + '\n' + C + '\n')
      expect(consumed).toEqual([A, B, C])

      // close → 进程3：重放 B、C + 新 D（--since 锚点 = C 的秒）。
      p.emit('close', 1, null)
      expect(fireReconnect(cap, spawn)).toBe(true)
      p = s.journalProc as FakeProc
      p.stdout.emit('data', B + '\n' + C + '\n' + D + '\n')
      expect(consumed).toEqual([A, B, C, D])
      expect(s.journalState.lastSeenTs).toBe(T0 + 300)
    } finally {
      cap.restore()
      rand.mockRestore()
      s.processLine = origProcessLine
      s.disposed = true
      s.stopJournal()
    }
  })
})

describe('JR-12 issue#13 无重叠窗口（断档期新行）', () => {
  it('ts 晚于 prevLastSeenTs 的行一律放行、不误判为重复', () => {
    const s = fresh('jr12.sqlite')
    s.disposed = false
    const spawn = makeFakeSpawn([])
    s.spawnJournal = spawn as unknown as OllamaMonitor['journal']['spawnJournal']
    const cap = captureTimers()
    const rand = vi.spyOn(Math, 'random').mockReturnValue(0.5)
    const consumed: string[] = []
    const origProcessLine = s.processLine.bind(s)
    s.processLine = (line: string) => { consumed.push(line); origProcessLine(line) }
    try {
      s.startJournal()
      s.journalSpawnedAt = Date.now() - 600
      const p1 = s.journalProc as FakeProc
      const T0 = recentBase() // 最近 1h 内、对齐到秒的过去时刻（见文件头时间基准注）
      const A = linePrecise(1, 'task-start', T0)
      p1.stdout.emit('data', A + '\n')
      expect(s.journalState.lastSeenTs).toBe(T0)

      // close → 重连。进程2 只送达断档期新行 D（ts 晚于 prevLastSeenTs=T0）。
      p1.emit('close', 1, null)
      expect(fireReconnect(cap, spawn)).toBe(true)
      const p2 = s.journalProc as FakeProc
      const D = linePrecise(2, 'task-start', T0 + 5000) // 5s 后，远超窗口
      p2.stdout.emit('data', D + '\n')
      // D 在窗口外（ts > prevLastSeenTs）→ 放行，不因「整行原文未见」误判。
      expect(consumed).toEqual([A, D])
      expect(s.journalState.lastSeenTs).toBe(T0 + 5000)
    } finally {
      cap.restore()
      rand.mockRestore()
      s.processLine = origProcessLine
      s.disposed = true
      s.stopJournal()
    }
  })
})