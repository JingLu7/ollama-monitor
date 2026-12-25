// issue #29（Agent 化运维试点）：只读 CLI 的测试载体。
//
// 验收口径（issue「验收与交付」段）：
// - CI 不能仅断言 mock 客户端函数：启动隔离的真实 HTTP 服务/宿主测试路由，
//   调用 CLI 进程，通过 stdout 解析 JSON 并核对服务端 fixture。
// - 覆盖无记录、未知字段、404/401/403、500、连接拒绝、超时、格式错误，
//   以及分页上限、密钥/日志脱敏。
// - 默认测试不依赖本机 ollama/journalctl 或网络（《05-测试书》约束）。
//
// 载体分两层：
// 1. 进程级（CLI-1~CLI-14）：spawn `node src/cli/main.ts`（Node ≥22.18 原生
//    跑 TS，与仓库垫片双版本验证同口径；不依赖 build 产物），打真实
//    createServer 挂 dispatchRoute（生产同款分发函数）+ 冻结 fixture 库，
//    stdout 解析 JSON 核对。连接拒绝/超时/非 JSON/401/403/500/404 用
//    自定义 handler 或裸 socket 制造。
// 2. 路由/纯函数级（VER-1~3、RT-29、脱敏单测）：dispatchRoute 挂 /v1/version、
//    redact/safeAlias/resolveBaseUrl 纯函数。
//
// 只读断言（issue 要求「断言所有 CLI 查询不发推理、不调用写路由」）：
// 测试 server 记录每个请求的 method+path，CLI 跑完后断言全部是 GET 且
// path 都在只读白名单内（无写路由、无 /v1/events SSE 订阅）。
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import { OllamaMonitor, dispatchRoute } from '../src/host/service.ts'
import { upsertTask, insertAnomaly } from '../src/store.ts'
import { parseArgs, optStr, optInt, optBool } from '../src/cli/args.ts'
import { buildQuery } from '../src/cli/client.ts'
import { stripHttpFields, redactTasksBody, redactTaskDetail, redactAnomaliesBody } from '../src/cli/redact.ts'
import { resolveBaseUrl, safeAlias, DEFAULT_BASE_URL } from '../src/cli/main.ts'

const PKG_ROOT = fileURLToPath(new URL('..', import.meta.url))
const CLI_ENTRY = join(PKG_ROOT, 'src', 'cli', 'main.ts')

// ---------------------------------------------------------------------------
// 冻结 fixture（issue「本仓库特有回归」段）：跨午夜任务、running/completed/
// stale、cacheHit=null、异常与空数据；timeBy=end + status=completed 分页
// （含 2 页）、Unix 毫秒区间、cache 未知与 0 不混淆、统计分母口径。
// ---------------------------------------------------------------------------

let dir = ''
let root: Context | null = null
let svc: OllamaMonitor | null = null
let homeBackup: string | undefined

// 冻结时间轴（本地日历，vitest TZ=Asia/Shanghai）：
// 昨天 23:30 开始、今天 00:30 结束 = 跨午夜任务（timeBy=start 落昨天、
// timeBy=end 落今天——#5/#7 语义的回归锚点）。
const YESTERDAY_2330 = (() => {
  const d = new Date()
  d.setDate(d.getDate() - 1)
  d.setHours(23, 30, 0, 0)
  return d.getTime()
})()
const TODAY_0030 = (() => {
  const d = new Date()
  d.setHours(0, 30, 0, 0)
  return d.getTime()
})()
const TODAY_0900 = (() => {
  const d = new Date()
  d.setHours(9, 0, 0, 0)
  return d.getTime()
})()
const TODAY_1000 = (() => {
  const d = new Date()
  d.setHours(10, 0, 0, 0)
  return d.getTime()
})()

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'om-cli-'))
  homeBackup = process.env.HOME
  process.env.HOME = join(dir, 'fake-home')
  root = new Context()
  const child = root.plugin(() => {})
  child.ctx.reflect.provide('webServer', { register() {} })
  svc = new OllamaMonitor(child.ctx, {
    retentionDays: 7,
    dbPath: join(dir, 'cli.sqlite'),
    staleAfterMinutes: 30,
  })
  svc.stopJournal()
  // 冻结数据集（upsertTask 直插，绕开 journal；时间轴都在保留期内）：
  // 1. 跨午夜 completed（start 昨天 23:30 / end 今天 00:30）
  upsertTask(svc.db, {
    taskId: 9001, ollamaTaskId: 9001, startTs: YESTERDAY_2330, endTs: TODAY_0030,
    status: 'completed', createdTs: YESTERDAY_2330, lastEventTs: TODAY_0030,
    promptTokens: 1000, cacheHit: true, cacheNPast: 800, truncated: false,
    prefillMs: 100, prefillTokens: 1000, prefillMsPerToken: 0.1, prefillTokPerSec: 10000,
    decodeMs: 200, decodeTokens: 50, decodeMsPerToken: 4, decodeTokPerSec: 250,
    totalMs: 300, totalTokens: 1050, releaseNTokens: 1050,
    httpStatus: 200, httpSeconds: 1.5, httpIp: '192.168.10.5', httpMethod: 'POST', httpPath: '/v1/chat/completions', httpLocal: true,
    endpoint: '/v1/chat/completions', model: 'qwen4',
  })
  // 2. completed、cacheHit=null（缓存未知——与 0 不混淆的回归锚点）
  upsertTask(svc.db, {
    taskId: 9002, ollamaTaskId: 9002, startTs: TODAY_0900, endTs: TODAY_0900 + 60_000,
    status: 'completed', createdTs: TODAY_0900, lastEventTs: TODAY_0900 + 60_000,
    promptTokens: 500, cacheHit: null, cacheNPast: null, truncated: null,
    totalMs: 150, totalTokens: 80, releaseNTokens: 80,
    endpoint: '/api/chat', model: 'qwen4',
  })
  // 3. completed、cacheHit=false（缓存未命中=0，与 null 区分）
  upsertTask(svc.db, {
    taskId: 9003, ollamaTaskId: 9003, startTs: TODAY_1000, endTs: TODAY_1000 + 60_000,
    status: 'completed', createdTs: TODAY_1000, lastEventTs: TODAY_1000 + 60_000,
    promptTokens: 300, cacheHit: false, cacheNPast: 0, truncated: false,
    totalMs: 120, totalTokens: 60, releaseNTokens: 60,
    endpoint: '/api/generate', model: 'qwen4',
  })
  // 4. running（busy 锚点；lastEventTs 新鲜，不会被 startupReconcile 置 stale）
  upsertTask(svc.db, {
    taskId: 9004, ollamaTaskId: 9004, startTs: Date.now() - 5_000, endTs: null,
    status: 'running', createdTs: Date.now() - 5_000, lastEventTs: Date.now() - 1_000,
    promptTokens: 200, cacheHit: null,
  })
  // 5. stale（有 end_ts、status=stale——统计排除、timeBy=end 命中的锚点）
  upsertTask(svc.db, {
    taskId: 9005, ollamaTaskId: 9005, startTs: TODAY_0030 - 600_000, endTs: TODAY_0030 - 300_000,
    status: 'stale', createdTs: TODAY_0030 - 600_000, lastEventTs: TODAY_0030 - 300_000,
    promptTokens: 999, cacheHit: null,
  })
  // 异常：truncated（有归属）+ http-5xx 无归属（哨兵 -1，detail 含 ip=）。
  insertAnomaly(svc.db, { taskId: 9001, type: 'truncated', ts: TODAY_0030, detail: '输出被截断（truncated=1，n_tokens=1050）' })
  insertAnomaly(svc.db, { taskId: -1, type: 'http-5xx', ts: TODAY_0900, detail: 'POST /v1/chat/completions 500 ip=192.168.10.5 时长=1.2s 未关联任务' })
})

afterAll(() => {
  if (svc) { try { svc.disposed = true } catch { /* ignore */ } }
  if (root) { try { root.fiber.dispose() } catch { /* ignore */ } }
  if (homeBackup !== undefined) process.env.HOME = homeBackup
  if (dir) { try { rmSync(dir, { recursive: true, force: true }) } catch { /* ignore */ } }
})

// ---------------------------------------------------------------------------
// 测试 server：真实 createServer + dispatchRoute（生产同款分发）。
// requestLog 记录每个请求的 method+path（只读断言用）。
// ---------------------------------------------------------------------------

interface TestServer {
  server: Server
  baseUrl: string
  requestLog: { method: string; path: string }[]
  close: () => Promise<void>
}

function startServer(handler?: (req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse) => void): TestServer {
  const requestLog: { method: string; path: string }[] = []
  const server = createServer((req, res) => {
    requestLog.push({ method: req.method ?? '?', path: (req.url ?? '').split('?')[0] ?? '' })
    if (handler) { handler(req, res); return }
    dispatchRoute(req, res, {
      db: svc!.db,
      busy: svc!.busy,
      retentionMs: svc!.retentionMs,
      rowToTask: (row) => svc!.mergeLiveProgress({ ...svc!.rowToTask(row), createdAt: row.created_ts }),
      journal: () => svc!.journal.journalStateSnapshot(),
      ps: () => Promise.resolve({ available: true, models: [{ name: 'qwen4:latest', size_vram: 1000 }] }),
      version: () => ({ version: '9.9.9-test', commit: 'abc1234' }),
    })
  })
  server.listen(0, '127.0.0.1')
  return new Promise<TestServer>((resolve) => {
    server.once('listening', () => {
      const port = (server.address() as AddressInfo).port
      resolve({
        server,
        baseUrl: `http://127.0.0.1:${port}`,
        requestLog,
        close: () => new Promise<void>((r) => { server.close(() => r()) }),
      })
    })
  }) as unknown as TestServer
}

// ---------------------------------------------------------------------------
// CLI 进程调用：spawn node src/cli/main.ts，stdout 收集 + JSON 解析。
// ---------------------------------------------------------------------------

interface CliResult {
  code: number
  stdout: string
  stderr: string
  json: unknown
}

async function runCli(args: string[], env: Record<string, string> = {}, cwd?: string): Promise<CliResult> {
  return new Promise((resolve, reject) => {
    // 环境隔离：清掉宿主可能设置的 OLLAMA_MONITOR_BASE_URL（防默认值被污染）；
    // 测试传入的 env 后展开，显式覆盖。空串值会让 resolveBaseUrl 落到默认值，
    // 所以不能无脑塞空串——只在 env 未提供时清掉。
    const baseEnv: Record<string, string> = { ...process.env } as Record<string, string>
    if (env.OLLAMA_MONITOR_BASE_URL === undefined) delete baseEnv.OLLAMA_MONITOR_BASE_URL
    const child = spawn(process.execPath, [CLI_ENTRY, ...args], {
      cwd: cwd ?? PKG_ROOT,
      env: { ...baseEnv, ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (d) => { stdout += d.toString() })
    child.stderr.on('data', (d) => { stderr += d.toString() })
    const killer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error(`CLI 超时未退出（30s）：${args.join(' ')}`)) }, 30_000)
    child.on('error', (e) => { clearTimeout(killer); reject(e) })
    child.on('close', (code) => {
      clearTimeout(killer)
      let json: unknown = null
      try { json = JSON.parse(stdout) } catch { /* 非 JSON 输出（help/version 文本等）保持 null */ }

      resolve({ code: code ?? -1, stdout, stderr, json })
    })
  })
}

// ---------------------------------------------------------------------------
// 进程级用例
// ---------------------------------------------------------------------------

describe('CLI-1 capabilities / --version / --help（不连目标实例）', () => {
  it('capabilities --json：命令/参数/只读属性/API 版本/已知限制齐全，exit 0', async () => {
    const r = await runCli(['capabilities', '--json'])
    expect(r.code).toBe(0)
    const caps = r.json as {
      client: { name: string; version: string; readOnly: boolean }
      api: { version: string; prefix: string }
      commands: { name: string; readOnly: boolean; args: unknown[]; endpoints: string[] }[]
      globalArgs: { name: string }[]
      exitCodes: Record<string, string>
      knownLimits: string[]
    }
    expect(caps.client.readOnly).toBe(true)
    expect(caps.api.version).toBe('v1')
    const names = caps.commands.map(c => c.name)
    for (const want of ['status', 'tasks list', 'tasks get <id>', 'stats', 'stats by-endpoint', 'stats slow', 'models resident', 'anomalies list', 'capabilities']) {
      expect(names).toContain(want)
    }
    for (const c of caps.commands) expect(c.readOnly).toBe(true)
    expect(caps.exitCodes['0']).toContain('正常')
    expect(caps.exitCodes['2']).toContain('参数')
    expect(caps.exitCodes['4']).toContain('连接')
    expect(caps.exitCodes['5']).toContain('服务')
    expect(caps.knownLimits.length).toBeGreaterThan(0)
    // stdout 是纯 JSON（无诊断混入）。
    expect(() => JSON.parse(r.stdout)).not.toThrow()
  })

  it('--version：客户端版本（与目标实例版本分开标），exit 0', async () => {
    const r = await runCli(['--version'])
    expect(r.code).toBe(0)
    const v = r.json as { client: { name: string; version: string }; node: string }
    expect(v.client.name).toBe('ollama-monitor-cli')
    expect(typeof v.client.version).toBe('string')
    expect(v.node).toMatch(/^v\d+/)
  })

  it('--help：用法文本，exit 0；无命令：stderr 提示 + exit 2', async () => {
    const h = await runCli(['--help'])
    expect(h.code).toBe(0)
    expect(h.stdout).toContain('ollama-monitor')
    expect(h.stdout).toContain('tasks list')
    const none = await runCli([])
    expect(none.code).toBe(2)
    expect(none.stderr).toContain('--help')
  })
})

describe('CLI-2 status：三态区分 + 观测时间 + 版本', () => {
  it('有 running 任务 → inference-busy；journal/观测时间/客户端与服务端版本分开', async () => {
    const ts = await startServer()
    try {
      const r = await runCli(['status', '--json'], { OLLAMA_MONITOR_BASE_URL: ts.baseUrl })
      expect(r.code).toBe(0)
      const s = r.json as {
        target: { baseUrl: string; alias: string }
        observedAt: number
        apiVersion: string
        client: { version: string }
        server: { version: string; commit: string | null; available: boolean }
        state: string
        busy: boolean
        journal: { status: string; lastSeenTs: number | null } | null
        runningTasks: number
        totalTasks: number
      }
      expect(s.target.baseUrl).toBe(ts.baseUrl)
      expect(s.target.alias).toBe(`127.0.0.1:${new URL(ts.baseUrl).port}`)
      expect(typeof s.observedAt).toBe('number')
      expect(s.apiVersion).toBe('v1')
      expect(s.client.version).toMatch(/^\d+\.\d+\.\d+/)
      // 部署版本经 /v1/version（测试 server 注入 9.9.9-test）——不是客户端版本冒充。
      expect(s.server.available).toBe(true)
      expect(s.server.version).toBe('9.9.9-test')
      expect(s.server.commit).toBe('abc1234')
      expect(s.state).toBe('inference-busy')
      // busy 是服务进程内存态：直插 DB 的 running 行不重建内存 tasks Map，
      // busy=false 是预期；CLI 的 state 判定 = busy || 列表里有 running 任务
      // （runningTasks=1 兜住），不依赖 busy 单字段。
      expect(s.busy).toBe(false)
      expect(s.journal?.status).toBe('following')
      expect(s.runningTasks).toBe(1)
      expect(s.totalTasks).toBe(5)
      // 只读断言：全部 GET、无写路由、无 SSE 订阅。
      expectReadOnly(ts.requestLog)
    } finally { await ts.close() }
  })

  it('无 running 任务 → inference-idle（busy=false）', async () => {
    // 独立库：只放 completed 任务（无 running）。
    const root2 = new Context()
    const child = root2.plugin(() => {})
    child.ctx.reflect.provide('webServer', { register() {} })
    const svc2 = new OllamaMonitor(child.ctx, { retentionDays: 7, dbPath: join(dir, 'idle.sqlite'), staleAfterMinutes: 30 })
    svc2.stopJournal()
    upsertTask(svc2.db, { taskId: 9101, startTs: TODAY_0900, endTs: TODAY_0900 + 60_000, status: 'completed', createdTs: TODAY_0900, lastEventTs: TODAY_0900 + 60_000 })
    const requestLog: { method: string; path: string }[] = []
    const server = createServer((req, res) => {
      requestLog.push({ method: req.method ?? '?', path: (req.url ?? '').split('?')[0] ?? '' })
      dispatchRoute(req, res, {
        db: svc2.db, busy: svc2.busy, retentionMs: svc2.retentionMs,
        rowToTask: (row) => svc2.rowToTask(row),
        journal: () => svc2.journal.journalStateSnapshot(),
        version: () => ({ version: '9.9.9-test', commit: null }),
      })
    })
    server.listen(0, '127.0.0.1')
    await new Promise<void>((r) => server.once('listening', () => r()))
    const port = (server.address() as AddressInfo).port
    try {
      const r = await runCli(['status', '--json'], { OLLAMA_MONITOR_BASE_URL: `http://127.0.0.1:${port}` })
      expect(r.code).toBe(0)
      const s = r.json as { state: string; busy: boolean; runningTasks: number }
      expect(s.state).toBe('inference-idle')
      expect(s.busy).toBe(false)
      expect(s.runningTasks).toBe(0)
      expectReadOnly(requestLog)
    } finally {
      await new Promise<void>((r) => server.close(() => r()))
      svc2.disposed = true
      root2.fiber.dispose()
    }
  })

  it('running 任务不在第一页（start_ts 更旧）→ runningTasks/state 仍正确（审查修复 finding 2）', async () => {
    // 原缺口：status 只拉 limit=1（start_ts 最新 1 条）再前端 filter，
    // 较老的 running 任务被挤出第一页时 runningTasks=0、误报 inference-idle。
    // 独立库：running 任务 start_ts 最旧，两条更新的 completed 挤掉它的第一页位置。
    const root2 = new Context()
    const child = root2.plugin(() => {})
    child.ctx.reflect.provide('webServer', { register() {} })
    const svc2 = new OllamaMonitor(child.ctx, { retentionDays: 7, dbPath: join(dir, 'paged-running.sqlite'), staleAfterMinutes: 30 })
    svc2.stopJournal()
    // running：start_ts 最旧（会被更新的任务挤出 limit=1 窗口）。
    upsertTask(svc2.db, { taskId: 9201, startTs: TODAY_0900, endTs: null, status: 'running', createdTs: TODAY_0900, lastEventTs: TODAY_0900 + 60_000 })
    // 两条更新的 completed（start_ts 更晚，按 start_ts DESC 排在第一页）。
    upsertTask(svc2.db, { taskId: 9202, startTs: TODAY_0900 + 3600_000, endTs: TODAY_0900 + 3660_000, status: 'completed', createdTs: TODAY_0900 + 3600_000, lastEventTs: TODAY_0900 + 3660_000 })
    upsertTask(svc2.db, { taskId: 9203, startTs: TODAY_0900 + 7200_000, endTs: TODAY_0900 + 7260_000, status: 'completed', createdTs: TODAY_0900 + 7200_000, lastEventTs: TODAY_0900 + 7260_000 })
    const requestLog: { method: string; path: string }[] = []
    const server = createServer((req, res) => {
      requestLog.push({ method: req.method ?? '?', path: (req.url ?? '').split('?')[0] ?? '' })
      dispatchRoute(req, res, {
        db: svc2.db, busy: svc2.busy, retentionMs: svc2.retentionMs,
        rowToTask: (row) => svc2.rowToTask(row),
        journal: () => svc2.journal.journalStateSnapshot(),
        version: () => ({ version: '9.9.9-test', commit: null }),
      })
    })
    server.listen(0, '127.0.0.1')
    await new Promise<void>((r) => server.once('listening', () => r()))
    const port = (server.address() as AddressInfo).port
    try {
      const r = await runCli(['status', '--json'], { OLLAMA_MONITOR_BASE_URL: `http://127.0.0.1:${port}` })
      expect(r.code).toBe(0)
      const s = r.json as { state: string; busy: boolean; runningTasks: number; totalTasks: number }
      // runningTasks 走 status=running 过滤的全量 total，不受第一页窗口影响。
      expect(s.busy).toBe(false)
      expect(s.runningTasks).toBe(1)
      expect(s.state).toBe('inference-busy')
      expect(s.totalTasks).toBe(3)
      expectReadOnly(requestLog)
    } finally {
      await new Promise<void>((r) => server.close(() => r()))
      svc2.disposed = true
      root2.fiber.dispose()
    }
  })

  it('journal down → monitor-down；degraded → monitor-degraded（不伪装健康）', async () => {
    // 两个假 journal 快照的 server（不真启动 journalctl）。
    for (const [jStatus, wantState] of [['down', 'monitor-down'], ['reconnecting', 'monitor-down'], ['degraded', 'monitor-degraded']] as const) {
      const requestLog: { method: string; path: string }[] = []
      const server = createServer((req, res) => {
        requestLog.push({ method: req.method ?? '?', path: (req.url ?? '').split('?')[0] ?? '' })
        dispatchRoute(req, res, {
          db: svc!.db, busy: false, retentionMs: svc!.retentionMs,
          rowToTask: (row) => svc!.rowToTask(row),
          journal: () => ({ status: jStatus, lastSeenTs: null, gapStartTs: null, gapEndTs: null, gapMs: null, retryCount: 5, parseFailCount: jStatus === 'degraded' ? 3 : 0 }),
          version: () => ({ version: '9.9.9-test', commit: null }),
        })
      })
      server.listen(0, '127.0.0.1')
      await new Promise<void>((r) => server.once('listening', () => r()))
      const port = (server.address() as AddressInfo).port
      try {
        const r = await runCli(['status', '--json'], { OLLAMA_MONITOR_BASE_URL: `http://127.0.0.1:${port}` })
        expect(r.code).toBe(0)
        const s = r.json as { state: string; journal: { status: string } | null }
        expect(s.state).toBe(wantState)
        expect(s.journal?.status).toBe(jStatus)
      } finally {
        await new Promise<void>((r) => server.close(() => r()))
      }
    }
  })

  it('连接拒绝 → exit 4 + stderr 诊断（不伪装空结果）', async () => {
    // 占一个端口再关掉，制造连接拒绝。
    const tmp = createServer(() => {})
    tmp.listen(0, '127.0.0.1')
    await new Promise<void>((r) => tmp.once('listening', () => r()))
    const port = (tmp.address() as AddressInfo).port
    await new Promise<void>((r) => tmp.close(() => r()))
    const r = await runCli(['status', '--json'], { OLLAMA_MONITOR_BASE_URL: `http://127.0.0.1:${port}` })
    expect(r.code).toBe(4)
    expect(r.stderr).toContain('无法连接')
    expect(r.stdout).toBe('')
  })

  it('超时 → exit 4（超时上限生效，不挂死）', async () => {
    // server 收到请求后不响应，CLI --timeout 1000 应在 ~1s 内退出 4。
    const server = createServer(() => { /* 不响应 */ })
    server.listen(0, '127.0.0.1')
    await new Promise<void>((r) => server.once('listening', () => r()))
    const port = (server.address() as AddressInfo).port
    const t0 = Date.now()
    try {
      const r = await runCli(['status', '--json', '--timeout', '1000'], { OLLAMA_MONITOR_BASE_URL: `http://127.0.0.1:${port}` })
      expect(r.code).toBe(4)
      expect(r.stderr).toContain('无法连接')
      expect(Date.now() - t0).toBeLessThan(15_000)
    } finally {
      await new Promise<void>((r) => server.close(() => r()))
    }
  })

  it('超时覆盖响应体阶段：响应头已发、body 停滞 → --timeout 生效退出 4（审查修复 finding 1）', async () => {
    // 原缺口：getJson 在拿到响应头后就 clearTimeout，res.text() 无限挂起，
    // --timeout 只覆盖到响应头阶段。这里 server 立即写响应头（200 +
    // content-length 大于实际发送量）后停滞不发 body，CLI 应在 ~1s 内超时退出 4。
    const server = createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': '100000' })
      res.write('{"partial":') // 只发不完整 body，剩余 99991 字节永不发送
    })
    server.listen(0, '127.0.0.1')
    await new Promise<void>((r) => server.once('listening', () => r()))
    const port = (server.address() as AddressInfo).port
    const t0 = Date.now()
    try {
      const r = await runCli(['status', '--json', '--timeout', '1000'], { OLLAMA_MONITOR_BASE_URL: `http://127.0.0.1:${port}` })
      expect(r.code).toBe(4)
      expect(r.stderr).toContain('无法连接')
      expect(Date.now() - t0).toBeLessThan(15_000)
    } finally {
      server.closeAllConnections()
      await new Promise<void>((r) => server.close(() => r()))
    }
  })
})

describe('CLI-3 tasks list：分页/筛选/跨午夜/2 页/脱敏/只读', () => {
  it('timeBy=end + status=completed 分页含 2 页：total 一致、无丢行、跨午夜按 end 归今天', async () => {
    const ts = await startServer()
    try {
      // 第 1 页：limit=2（跨午夜任务 end=今天 00:30 排最前——end_ts DESC）。
      const p1 = await runCli(['tasks', 'list', '--status', 'completed', '--time-by', 'end', '--limit', '2', '--offset', '0', '--json'], { OLLAMA_MONITOR_BASE_URL: ts.baseUrl })
      expect(p1.code).toBe(0)
      const b1 = p1.json as { tasks: { taskId: number; startTs: number; endTs: number | null; status: string }[]; total: number }
      expect(b1.total).toBe(3) // completed 且 end 在窗内：9001/9002/9003（stale 9005 被 status 过滤）
      expect(b1.tasks).toHaveLength(2)
      // end_ts DESC：9003（今天 11:00）> 9002（今天 10:00）> 9001（今天 00:30，跨午夜）。
      expect(b1.tasks.map(t => t.taskId)).toEqual([9003, 9002])
      // 第 2 页：offset=2 → 剩 1 条；两页合计 = total（分页不丢行）。
      const p2 = await runCli(['tasks', 'list', '--status', 'completed', '--time-by', 'end', '--limit', '2', '--offset', '2', '--json'], { OLLAMA_MONITOR_BASE_URL: ts.baseUrl })
      expect(p2.code).toBe(0)
      const b2 = p2.json as { tasks: { taskId: number }[]; total: number }
      expect(b2.total).toBe(3)
      expect(b2.tasks).toHaveLength(1)
      const ids = [...b1.tasks.map(t => t.taskId), ...b2.tasks.map(t => t.taskId)].sort((a, b) => a - b)
      expect(ids).toEqual([9001, 9002, 9003])
      // timeBy=end 语义：9001 跨午夜（start 昨天 23:30）也命中 end 窗（end 今天
      // 00:30）——它落在第 2 页（end_ts 最早），两页合并后在列。
      expect(b2.tasks.map(t => t.taskId)).toContain(9001)
      // 只读断言。
      expectReadOnly(ts.requestLog)
    } finally { await ts.close() }
  })

  it('timeBy=start 时跨午夜任务落昨天窗（与 end 口径不同——#5 语义不回退）', async () => {
    const ts = await startServer()
    try {
      // start 窗 = 今天 00:00 起：9001（start 昨天 23:30）不应命中。
      const r = await runCli(['tasks', 'list', '--time-by', 'start', '--from', String(TODAY_0030 - 30 * 60_000), '--json'], { OLLAMA_MONITOR_BASE_URL: ts.baseUrl })
      expect(r.code).toBe(0)
      const b = r.json as { tasks: { taskId: number }[]; total: number }
      expect(b.tasks.map(t => t.taskId)).not.toContain(9001)
      expectReadOnly(ts.requestLog)
    } finally { await ts.close() }
  })

  it('cacheHit 三态不混淆：null（未知）/true/false 原样保留', async () => {
    const ts = await startServer()
    try {
      const r = await runCli(['tasks', 'list', '--json'], { OLLAMA_MONITOR_BASE_URL: ts.baseUrl })
      expect(r.code).toBe(0)
      const b = r.json as { tasks: { taskId: number; cacheHit: boolean | null }[] }
      const byId = new Map(b.tasks.map(t => [t.taskId, t]))
      expect(byId.get(9001)?.cacheHit).toBe(true)
      expect(byId.get(9002)?.cacheHit).toBe(null) // 未知 ≠ 0
      expect(byId.get(9003)?.cacheHit).toBe(false)
      expectReadOnly(ts.requestLog)
    } finally { await ts.close() }
  })

  it('默认脱敏：HTTP 来源字段不输出；--show-http 显式开启才返回', async () => {
    const ts = await startServer()
    try {
      const d = await runCli(['tasks', 'list', '--json'], { OLLAMA_MONITOR_BASE_URL: ts.baseUrl })
      const db = d.json as { tasks: Record<string, unknown>[] }
      const t9001 = db.tasks.find(t => t.taskId === 9001)
      expect(t9001).toBeDefined()
      for (const f of ['httpStatus', 'httpSeconds', 'httpIp', 'httpMethod', 'httpPath', 'httpLocal']) {
        expect(t9001).not.toHaveProperty(f)
      }
      const s = await runCli(['tasks', 'list', '--show-http', '--json'], { OLLAMA_MONITOR_BASE_URL: ts.baseUrl })
      const sb = s.json as { tasks: Record<string, unknown>[] }
      const st9001 = sb.tasks.find(t => t.taskId === 9001)
      expect(st9001).toHaveProperty('httpIp', '192.168.10.5')
      expect(st9001).toHaveProperty('httpMethod', 'POST')
      expectReadOnly(ts.requestLog)
    } finally { await ts.close() }
  })

  it('无记录 → 200 + 空列表（空结果不是失败，exit 0）', async () => {
    const ts = await startServer()
    try {
      const r = await runCli(['tasks', 'list', '--status', 'running', '--from', String(Date.now() + 3600_000), '--json'], { OLLAMA_MONITOR_BASE_URL: ts.baseUrl })
      expect(r.code).toBe(0)
      const b = r.json as { tasks: unknown[]; total: number }
      expect(b.tasks).toHaveLength(0)
      expect(b.total).toBe(0)
    } finally { await ts.close() }
  })

  it('404（不存在的任务详情）→ exit 5 + 服务端 error 文案', async () => {
    const ts = await startServer()
    try {
      const r = await runCli(['tasks', 'get', '999999', '--json'], { OLLAMA_MONITOR_BASE_URL: ts.baseUrl })
      expect(r.code).toBe(5)
      expect(r.stderr).toContain('404')
      expect(r.stdout).toBe('')
    } finally { await ts.close() }
  })

  it('非法参数（status=bogus / limit=0 / from=abc）→ exit 2，不发请求', async () => {
    const ts = await startServer()
    try {
      for (const args of [
        ['tasks', 'list', '--status', 'bogus'],
        ['tasks', 'list', '--limit', '0'],
        ['tasks', 'list', '--from', 'abc'],
        ['tasks', 'get', 'abc'],
      ]) {
        const r = await runCli([...args, '--json'], { OLLAMA_MONITOR_BASE_URL: ts.baseUrl })
        expect(r.code, args.join(' ')).toBe(2)
        expect(r.stderr.length, args.join(' ')).toBeGreaterThan(0)
      }
      expect(ts.requestLog).toHaveLength(0) // 参数错在客户端拦下，不打服务端
    } finally { await ts.close() }
  })

  it('--status stale 放行（issue #33：服务端枚举扩展后客户端不再拦截，真实打服务端并返回 stale 行）', async () => {
    const ts = await startServer()
    try {
      const r = await runCli(['tasks', 'list', '--status', 'stale', '--json'], { OLLAMA_MONITOR_BASE_URL: ts.baseUrl })
      expect(r.code).toBe(0)
      const b = r.json as { tasks: { taskId: number; status: string }[]; total: number }
      // 冻结 fixture：9005 是唯一 stale 行。
      expect(b.tasks.map(t => t.taskId)).toEqual([9005])
      expect(b.tasks.every(t => t.status === 'stale')).toBe(true)
      expect(b.total).toBe(1)
      expect(ts.requestLog).toHaveLength(1) // 真的发了请求（此前被客户端拦下不发）
      expectReadOnly(ts.requestLog)
    } finally { await ts.close() }
  })

  it('limit 上限 1000 显式可控：--limit 99999 客户端拒（服务端会 clamp，CLI 不静默）', async () => {
    const ts = await startServer()
    try {
      const r = await runCli(['tasks', 'list', '--limit', '99999', '--json'], { OLLAMA_MONITOR_BASE_URL: ts.baseUrl })
      expect(r.code).toBe(2)
      expect(r.stderr).toContain('limit')
      expect(ts.requestLog).toHaveLength(0)
    } finally { await ts.close() }
  })
})

describe('CLI-4 tasks get：详情脱敏（raw/HTTP 默认剔除）', () => {
  it('默认：无 raw、无 HTTP 字段；--show-raw/--show-http 显式开启', async () => {
    const ts = await startServer()
    try {
      const d = await runCli(['tasks', 'get', '9001', '--json'], { OLLAMA_MONITOR_BASE_URL: ts.baseUrl })
      expect(d.code).toBe(0)
      const b = d.json as { task: Record<string, unknown>; raw?: unknown }
      expect(b.task).toBeDefined()
      expect(b.task.taskId).toBe(9001)
      expect(b).not.toHaveProperty('raw')
      for (const f of ['httpStatus', 'httpIp', 'httpMethod', 'httpPath']) {
        expect(b.task).not.toHaveProperty(f)
      }
      const s = await runCli(['tasks', 'get', '9001', '--show-raw', '--show-http', '--json'], { OLLAMA_MONITOR_BASE_URL: ts.baseUrl })
      const sb = s.json as { task: Record<string, unknown>; raw?: unknown[] }
      expect(Array.isArray(sb.raw)).toBe(true)
      expect(sb.task).toHaveProperty('httpIp')
      expectReadOnly(ts.requestLog)
    } finally { await ts.close() }
  })
})

describe('CLI-5 stats / by-endpoint / slow', () => {
  it('stats：today 聚合原样（cacheHits/cacheMisses 分母口径），无时间窗参数', async () => {
    const ts = await startServer()
    try {
      const r = await runCli(['stats', '--json'], { OLLAMA_MONITOR_BASE_URL: ts.baseUrl })
      expect(r.code).toBe(0)
      const b = r.json as { today: { taskCount: number; cacheHits: number; cacheMisses: number; cacheReadTokens: number }; days: unknown[]; bySlot: unknown[] }
      // 冻结集：completed 9001/9002/9003（stale 9005 与 running 9004 不计）。
      expect(b.today.taskCount).toBe(3)
      expect(b.today.cacheHits).toBe(1) // 9001
      expect(b.today.cacheMisses).toBe(1) // 9003（9002 cacheHit=null 两边不计）
      expect(b.today.cacheReadTokens).toBe(800) // 9001 的 cache_n_past
      expectReadOnly(ts.requestLog)
    } finally { await ts.close() }
  })

  it('stats 带 from/to → 忽略并标注 note（不静默丢参数语义）', async () => {
    const ts = await startServer()
    try {
      const r = await runCli(['stats', '--from', String(TODAY_0900), '--json'], { OLLAMA_MONITOR_BASE_URL: ts.baseUrl })
      expect(r.code).toBe(0)
      const b = r.json as { note?: string; today: unknown }
      expect(b.note).toContain('无时间窗参数')
      expect(b.today).toBeDefined()
    } finally { await ts.close() }
  })

  it('by-endpoint：分母口径原样（errorRate/cacheHitRate 分母 0 → null）', async () => {
    const ts = await startServer()
    try {
      const r = await runCli(['stats', 'by-endpoint', '--json'], { OLLAMA_MONITOR_BASE_URL: ts.baseUrl })
      expect(r.code).toBe(0)
      const b = r.json as { groups: { endpoint: string; taskCount: number; errorRate: number | null; cacheHitRate: number | null }[] }
      const byEp = new Map(b.groups.map(g => [g.endpoint, g]))
      expect(byEp.get('/v1/chat/completions')?.taskCount).toBe(1)
      expect(byEp.get('/v1/chat/completions')?.errorRate).toBe(0) // httpStatus=200 → errorCount 0、httpCount 1
      expect(byEp.get('/api/chat')?.cacheHitRate).toBe(null) // 9002 cacheHit=null → 分母 0 → null（不猜 0）
      expectReadOnly(ts.requestLog)
    } finally { await ts.close() }
  })

  it('slow：total_ms 降序、limit 可控', async () => {
    const ts = await startServer()
    try {
      const r = await runCli(['stats', 'slow', '--limit', '2', '--json'], { OLLAMA_MONITOR_BASE_URL: ts.baseUrl })
      expect(r.code).toBe(0)
      const b = r.json as { tasks: { taskId: number; totalMs: number }[] }
      expect(b.tasks.length).toBeLessThanOrEqual(2)
      for (let i = 1; i < b.tasks.length; i++) {
        expect(b.tasks[i - 1]!.totalMs).toBeGreaterThanOrEqual(b.tasks[i]!.totalMs)
      }
    } finally { await ts.close() }
  })
})

describe('CLI-6 models resident：不可达不伪装空列表', () => {
  it('available:true → models 原样', async () => {
    const ts = await startServer()
    try {
      const r = await runCli(['models', 'resident', '--json'], { OLLAMA_MONITOR_BASE_URL: ts.baseUrl })
      expect(r.code).toBe(0)
      const b = r.json as { available: boolean; models: { name: string }[] }
      expect(b.available).toBe(true)
      expect(b.models[0]?.name).toBe('qwen4:latest')
    } finally { await ts.close() }
  })

  it('available:false（ollama 不可达）→ 原样透传，不是空模型列表', async () => {
    // 假 /ps：available:false（deps.ps 注入不可达形态）。
    const requestLog: { method: string; path: string }[] = []
    const server = createServer((req, res) => {
      requestLog.push({ method: req.method ?? '?', path: (req.url ?? '').split('?')[0] ?? '' })
      dispatchRoute(req, res, {
        db: svc!.db, busy: false, retentionMs: svc!.retentionMs,
        rowToTask: (row) => svc!.rowToTask(row),
        ps: () => Promise.resolve({ available: false, models: [] }),
      })
    })
    server.listen(0, '127.0.0.1')
    await new Promise<void>((r) => server.once('listening', () => r()))
    const port = (server.address() as AddressInfo).port
    try {
      const r = await runCli(['models', 'resident', '--json'], { OLLAMA_MONITOR_BASE_URL: `http://127.0.0.1:${port}` })
      expect(r.code).toBe(0)
      const b = r.json as { available: boolean; models: unknown[] }
      expect(b.available).toBe(false)
      expect(b.models).toEqual([])
      expectReadOnly(requestLog)
    } finally {
      await new Promise<void>((r) => server.close(() => r()))
    }
  })
})

describe('CLI-7 anomalies list：有界查询 + 无归属保留 + ip 脱敏', () => {
  it('默认：无归属异常保留（unattributed=true）、detail 的 ip 段剔除', async () => {
    const ts = await startServer()
    try {
      const r = await runCli(['anomalies', 'list', '--json'], { OLLAMA_MONITOR_BASE_URL: ts.baseUrl })
      expect(r.code).toBe(0)
      const b = r.json as { anomalies: { id: number; taskId: number; type: string; unattributed: boolean; detail: string }[]; total: number }
      expect(b.total).toBe(2)
      const un = b.anomalies.find(a => a.unattributed)
      expect(un).toBeDefined()
      expect(un!.taskId).toBe(-1) // 哨兵保留（无归属异常不丢）
      expect(un!.detail).not.toContain('ip=')
      expect(un!.detail).toContain('500') // 状态码等诊断信息保留
      const attr = b.anomalies.find(a => !a.unattributed)
      expect(attr).toBeDefined()
      expect(attr!.taskId).toBe(9001)
      expectReadOnly(ts.requestLog)
    } finally { await ts.close() }
  })

  it('--type 过滤 + --show-http 保留 ip 段', async () => {
    const ts = await startServer()
    try {
      const r = await runCli(['anomalies', 'list', '--type', 'http-5xx', '--show-http', '--json'], { OLLAMA_MONITOR_BASE_URL: ts.baseUrl })
      expect(r.code).toBe(0)
      const b = r.json as { anomalies: { type: string; detail: string }[] }
      expect(b.anomalies).toHaveLength(1)
      expect(b.anomalies[0]!.type).toBe('http-5xx')
      expect(b.anomalies[0]!.detail).toContain('ip=192.168.10.5')
      const bad = await runCli(['anomalies', 'list', '--type', 'bogus', '--json'], { OLLAMA_MONITOR_BASE_URL: ts.baseUrl })
      expect(bad.code).toBe(2)
    } finally { await ts.close() }
  })
})

describe('CLI-8 错误面：401/403/500/非 JSON/格式错误', () => {
  it('401/403 → exit 5 + 状态码透传', async () => {
    for (const status of [401, 403]) {
      const server = createServer((_req, res) => {
        res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify({ error: status === 401 ? 'unauthorized' : 'forbidden' }))
      })
      server.listen(0, '127.0.0.1')
      await new Promise<void>((r) => server.once('listening', () => r()))
      const port = (server.address() as AddressInfo).port
      try {
        const r = await runCli(['tasks', 'list', '--json'], { OLLAMA_MONITOR_BASE_URL: `http://127.0.0.1:${port}` })
        expect(r.code).toBe(5)
        expect(r.stderr).toContain(String(status))
      } finally {
        await new Promise<void>((r) => server.close(() => r()))
      }
    }
  })

  it('500 → exit 5 + 服务端 error 文案', async () => {
    const server = createServer((_req, res) => {
      res.writeHead(500, { 'Content-Type': 'application/json' }).end(JSON.stringify({ error: 'boom' }))
    })
    server.listen(0, '127.0.0.1')
    await new Promise<void>((r) => server.once('listening', () => r()))
    const port = (server.address() as AddressInfo).port
    try {
      const r = await runCli(['tasks', 'list', '--json'], { OLLAMA_MONITOR_BASE_URL: `http://127.0.0.1:${port}` })
      expect(r.code).toBe(5)
      expect(r.stderr).toContain('boom')
    } finally {
      await new Promise<void>((r) => server.close(() => r()))
    }
  })

  it('非 JSON 响应（格式错误）→ exit 5，不崩溃', async () => {
    const server = createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html' }).end('<html>not json</html>')
    })
    server.listen(0, '127.0.0.1')
    await new Promise<void>((r) => server.once('listening', () => r()))
    const port = (server.address() as AddressInfo).port
    try {
      const r = await runCli(['tasks', 'list', '--json'], { OLLAMA_MONITOR_BASE_URL: `http://127.0.0.1:${port}` })
      expect(r.code).toBe(5)
      expect(r.stderr).toContain('不是 JSON')
    } finally {
      await new Promise<void>((r) => server.close(() => r()))
    }
  })

  it('连接被 abrupt 关闭（裸 socket 即断）→ exit 4，不挂死', async () => {
    const net = await import('node:net')
    const server = net.createServer((sock) => { sock.destroy() })
    server.listen(0, '127.0.0.1')
    await new Promise<void>((r) => server.once('listening', () => r()))
    const port = (server.address() as AddressInfo).port
    try {
      const r = await runCli(['tasks', 'list', '--json'], { OLLAMA_MONITOR_BASE_URL: `http://127.0.0.1:${port}` })
      expect(r.code).toBe(4)
    } finally {
      await new Promise<void>((r) => server.close(() => r()))
    }
  })
})

describe('CLI-9 连接配置：--base-url / profile / 环境变量 / 默认值', () => {
  it('环境变量优先于默认值；--base-url 优先于环境变量', async () => {
    const ts = await startServer()
    try {
      // 环境变量。
      const r1 = await runCli(['status', '--json'], { OLLAMA_MONITOR_BASE_URL: ts.baseUrl })
      expect(r1.code).toBe(0)
      expect((r1.json as { target: { baseUrl: string } }).target.baseUrl).toBe(ts.baseUrl)
      // --base-url 覆盖环境变量。
      const r2 = await runCli(['status', '--json', '--base-url', ts.baseUrl], { OLLAMA_MONITOR_BASE_URL: 'http://127.0.0.1:1' })
      expect(r2.code).toBe(0)
      expect((r2.json as { target: { baseUrl: string } }).target.baseUrl).toBe(ts.baseUrl)
    } finally { await ts.close() }
  })

  it('--profile 读 $HOME/.config/ollama-monitor/profiles/<name>.json', async () => {
    const ts = await startServer()
    try {
      const profileDir = join(dir, 'fake-home', '.config', 'ollama-monitor', 'profiles')
      mkdirSync(profileDir, { recursive: true })
      writeFileSync(join(profileDir, 'test.json'), JSON.stringify({ baseUrl: ts.baseUrl }))
      const r = await runCli(['status', '--json', '--profile', 'test'])
      expect(r.code).toBe(0)
      expect((r.json as { target: { baseUrl: string } }).target.baseUrl).toBe(ts.baseUrl)
      // 不存在的 profile → exit 2 + 明确报错。
      const bad = await runCli(['status', '--json', '--profile', 'nope'])
      expect(bad.code).toBe(2)
      expect(bad.stderr).toContain('profile')
    } finally { await ts.close() }
  })

  it('resolveBaseUrl 纯函数：默认值/scheme 补全/尾斜杠/优先级', () => {
    expect(resolveBaseUrl({}, {}).baseUrl).toBe(DEFAULT_BASE_URL)
    expect(resolveBaseUrl({ 'base-url': 'example.com:8080' }, {}).baseUrl).toBe('http://example.com:8080')
    expect(resolveBaseUrl({ 'base-url': 'http://h:1/' }, {}).baseUrl).toBe('http://h:1')
    expect(resolveBaseUrl({}, { OLLAMA_MONITOR_BASE_URL: 'http://env:2' }).baseUrl).toBe('http://env:2')
    expect(resolveBaseUrl({ 'base-url': 'http://flag:3' }, { OLLAMA_MONITOR_BASE_URL: 'http://env:2' }).baseUrl).toBe('http://flag:3')
  })

  it('safeAlias：host[:port]，无路径/凭据', () => {
    expect(safeAlias('http://1.2.3.4:3080')).toBe('1.2.3.4:3080')
    expect(safeAlias('http://1.2.3.4')).toBe('1.2.3.4')
    expect(safeAlias('http://1.2.3.4:3080/api/x?y=1')).toBe('1.2.3.4:3080')
  })
})

describe('CLI-10 版本路由（/v1/version）与老宿主兼容', () => {
  it('deps.version 注入 → { version, commit, timestamp }；老路径 404', async () => {
    const ts = await startServer()
    try {
      const r = await fetch(`${ts.baseUrl}/api/ollama-monitor/v1/version`)
      expect(r.status).toBe(200)
      const b = await r.json() as { version: string; commit: string | null; timestamp: number }
      expect(b.version).toBe('9.9.9-test')
      expect(b.commit).toBe('abc1234')
      expect(typeof b.timestamp).toBe('number')
      const old = await fetch(`${ts.baseUrl}/api/ollama-monitor/version`)
      expect(old.status).toBe(404)
    } finally { await ts.close() }
  })

  it('deps.version 缺省（老宿主）→ status 命令 server.version=unknown（不冒充）', async () => {
    // 不注入 version 的 server：/v1/version 仍 200 但 version=unknown
    // （dispatchRoute 缺省分支）——CLI 报 unknown、available=true（路由在）。
    const server = createServer((req, res) => {
      dispatchRoute(req, res, {
        db: svc!.db, busy: false, retentionMs: svc!.retentionMs,
        rowToTask: (row) => svc!.rowToTask(row),
        journal: () => svc!.journal.journalStateSnapshot(),
      })
    })
    server.listen(0, '127.0.0.1')
    await new Promise<void>((r) => server.once('listening', () => r()))
    const port = (server.address() as AddressInfo).port
    try {
      const r = await runCli(['status', '--json'], { OLLAMA_MONITOR_BASE_URL: `http://127.0.0.1:${port}` })
      expect(r.code).toBe(0)
      const s = r.json as { server: { version: string; available: boolean } }
      expect(s.server.version).toBe('unknown')
      expect(s.server.available).toBe(true) // 路由可达，只是版本未知
    } finally {
      await new Promise<void>((r) => server.close(() => r()))
    }
  })

  it('老宿主 /v1/version 404 → CLI status 不失败（server.available=false）', async () => {
    // 404 形态：dispatchRoute 对未注入 version 的 /v1/version 仍返回 200+unknown；
    // 这里用「路由不存在」的真实 404（打一个不存在的 v1 路径）模拟老宿主。
    const server = createServer((req, res) => {
      // 只挂 /tasks 与 /stats 的最小子集，/v1/version 直接 404（老宿主形态）。
      const url = new URL(req.url ?? '', 'http://x')
      if (url.pathname === '/api/ollama-monitor/v1/version') {
        res.writeHead(404, { 'Content-Type': 'application/json' }).end(JSON.stringify({ error: 'not found' }))
        return
      }
      dispatchRoute(req, res, {
        db: svc!.db, busy: false, retentionMs: svc!.retentionMs,
        rowToTask: (row) => svc!.rowToTask(row),
        journal: () => svc!.journal.journalStateSnapshot(),
      })
    })
    server.listen(0, '127.0.0.1')
    await new Promise<void>((r) => server.once('listening', () => r()))
    const port = (server.address() as AddressInfo).port
    try {
      const r = await runCli(['status', '--json'], { OLLAMA_MONITOR_BASE_URL: `http://127.0.0.1:${port}` })
      expect(r.code).toBe(0)
      const s = r.json as { server: { version: string; available: boolean }; state: string }
      expect(s.server.version).toBe('unknown')
      expect(s.server.available).toBe(false)
      expect(s.state).toBeTruthy()
    } finally {
      await new Promise<void>(r => server.close(() => r()))
    }
  })
})

describe('CLI-11 只读断言：所有 CLI 查询只发 GET、不碰写路由/SSE', () => {
  const READONLY_PATHS = new Set([
    '/api/ollama-monitor/v1/tasks',
    '/api/ollama-monitor/v1/stats',
    '/api/ollama-monitor/v1/stats/by-endpoint',
    '/api/ollama-monitor/v1/stats/slow',
    '/api/ollama-monitor/v1/anomalies',
    '/api/ollama-monitor/v1/version',
    '/api/ollama-monitor/ps',
  ])
  const isReadonlyPath = (p: string): boolean =>
    READONLY_PATHS.has(p) || /^\/api\/ollama-monitor\/v1\/tasks\/\d+$/.test(p)

  it('全套命令跑一遍：请求全部 GET 且 path 在只读白名单', async () => {
    const ts = await startServer()
    try {
      const cmds = [
        ['status'], ['tasks', 'list'], ['tasks', 'get', '9001'],
        ['stats'], ['stats', 'by-endpoint'], ['stats', 'slow'],
        ['models', 'resident'], ['anomalies', 'list'],
      ]
      for (const c of cmds) {
        const r = await runCli([...c, '--json'], { OLLAMA_MONITOR_BASE_URL: ts.baseUrl })
        expect(r.code, c.join(' ')).toBe(0)
      }
      for (const req of ts.requestLog) {
        expect(req.method, `${req.method} ${req.path}`).toBe('GET')
        expect(isReadonlyPath(req.path), `path not readonly: ${req.path}`).toBe(true)
        expect(req.path).not.toContain('/events') // SSE 订阅不在 CLI 范围
      }
    } finally { await ts.close() }
  })
})

function expectReadOnly(log: { method: string; path: string }[], allowed?: Set<string>): void {
  for (const req of log) {
    expect(req.method, `${req.method} ${req.path}`).toBe('GET')
    if (allowed) expect(allowed.has(req.path), `path not readonly: ${req.path}`).toBe(true)
    expect(req.path).not.toContain('/events') // SSE 订阅不在 CLI 范围
  }
}

// ---------------------------------------------------------------------------
// 纯函数/路由级用例
// ---------------------------------------------------------------------------

describe('CLI-12 参数解析与脱敏纯函数', () => {
  it('parseArgs：--key=value / --key value / 布尔旗标 / -- 之后全位置参数', () => {
    const p = parseArgs(['tasks', 'list', '--limit=5', '--status', 'completed', '--json', '--', '--weird'])
    expect(p.positional).toEqual(['tasks', 'list', '--weird'])
    expect(p.options.limit).toBe('5')
    expect(p.options.status).toBe('completed')
    expect(p.options.json).toBe(true)
    expect(optStr(p.options, 'limit')).toBe('5')
    expect(optInt(p.options, 'limit')).toBe(5)
    expect(optInt(p.options, 'status')).toBe(null) // 非整数 → null（调用方报 usage）
    expect(optBool(p.options, 'json')).toBe(true)
    expect(optBool(p.options, 'nope')).toBe(false)
  })

  it('buildQuery：跳过 null/undefined、值编码（URLSearchParams 空格 → +）', () => {
    expect(buildQuery({ a: 1, b: null, c: undefined, d: 'x y' })).toBe('?a=1&d=x+y')
    expect(buildQuery({})).toBe('')
  })

  it('stripHttpFields/redactTasksBody：HTTP 字段剔除、信封保留', () => {
    const task = { taskId: 1, status: 'completed', httpIp: '1.2.3.4', httpMethod: 'POST', httpPath: '/x', httpStatus: 200, httpSeconds: 1, httpLocal: true }
    const stripped = stripHttpFields(task)
    expect(stripped).toEqual({ taskId: 1, status: 'completed' })
    const body = redactTasksBody({ tasks: [task], total: 1, busy: false, timestamp: 5 }, false) as { tasks: Record<string, unknown>[]; total: number }
    expect(body.tasks[0]).not.toHaveProperty('httpIp')
    expect(body.total).toBe(1)
    const shown = redactTasksBody({ tasks: [task] }, true) as { tasks: Record<string, unknown>[] }
    expect(shown.tasks[0]).toHaveProperty('httpIp')
  })

  it('redactTaskDetail：raw 默认剔除、--show-raw 保留', () => {
    const body = { task: { taskId: 1, httpIp: '1.2.3.4' }, raw: [{ ts: 1, line: 'x' }] }
    const d = redactTaskDetail(body, false, false) as { task: Record<string, unknown>; raw?: unknown }
    expect(d).not.toHaveProperty('raw')
    expect(d.task).not.toHaveProperty('httpIp')
    const s = redactTaskDetail(body, false, true) as { raw?: unknown }
    expect(s.raw).toBeDefined()
  })

  it('redactAnomaliesBody：detail 的 ip= 段默认剔除、--show-http 保留', () => {
    const body = { anomalies: [{ id: 1, detail: 'POST /x 500 ip=10.0.0.1 时长=1s' }], total: 1 }
    const d = redactAnomaliesBody(body, false) as { anomalies: { detail: string }[] }
    expect(d.anomalies[0]!.detail).not.toContain('ip=')
    expect(d.anomalies[0]!.detail).toContain('500')
    const s = redactAnomaliesBody(body, true) as { anomalies: { detail: string }[] }
    expect(s.anomalies[0]!.detail).toContain('ip=10.0.0.1')
  })
})

describe('CLI-13 存储回归：统计分母口径（stale/running/未知 cache 不进分母）', () => {
  it('computeStats 排除 stale/running；cacheHit=null 不计入命中/未命中分母', async () => {
    // 用冻结库直接打 /v1/stats 核对（CLI-5 已断言 today 聚合；这里补
    // bySlot 与 days 的存在性 + 与 queryTasks 原始行的一致性对照）。
    const ts = await startServer()
    try {
      const r = await runCli(['stats', '--json'], { OLLAMA_MONITOR_BASE_URL: ts.baseUrl })
      const b = r.json as { today: { taskCount: number }; days: { dayStart: number; taskCount: number }[]; bySlot: unknown[] }
      expect(b.days.length).toBeGreaterThan(0)
      expect(Array.isArray(b.bySlot)).toBe(true)
      // 对照原始行：completed 且 end_ts 非空的行数 = today.taskCount。
      const { queryTasks } = await import('../src/store.ts')
      const rows = queryTasks(svc!.db, { limit: 1000 })
      const completedEnded = rows.filter(t => t.status === 'completed' && t.end_ts !== null).length
      expect(b.today.taskCount).toBe(completedEnded)
    } finally { await ts.close() }
  })
})

describe('CLI-14 发布产物冒烟（lib/cli.js，build 后）', () => {
  it('lib/cli.js 存在且 --version 可跑（bin 产物）', async () => {
    const bin = join(PKG_ROOT, 'lib', 'cli.js')
    const { existsSync } = await import('node:fs')
    if (!existsSync(bin)) {
      // 未构建环境（干净检出未跑 build）跳过——CI 的 check.yml 会先 build 再 test。
      return
    }
    const r = await new Promise<{ code: number; stdout: string }>((resolve) => {
      const child = spawn(process.execPath, [bin, '--version'], { stdio: ['ignore', 'pipe', 'ignore'] })
      let out = ''
      child.stdout.on('data', (d) => { out += d.toString() })
      child.on('close', (code) => resolve({ code: code ?? -1, stdout: out }))
    })
    expect(r.code).toBe(0)
    expect(JSON.parse(r.stdout).client.name).toBe('ollama-monitor-cli')
  })
})
