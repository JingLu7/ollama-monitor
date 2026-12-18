// P2-2（14-task A-7 / 验收 6 + 步骤 0.2）：/v1/metrics 面板查询接口 + /ps
// 当前驻留代理路由测试。验收 6 判据：ollama 在跑时卡片显示当前驻留模型与
// expires_at；ollama 停掉后显示"驻留信息不可用"不报错（本测试用 deps 缺省
// 模拟不可达分支——真实停服属红线不在测试里做）。
// 载体：cordis 最小 Context + 真实 OllamaMonitor.handleRoute（deps.ps 接线
// 走真实路径）；库用 mkdtemp 临时文件；HOME 隔离（《05-测试书》卫生）。
// issue #3：/ps 测试不再探测本机 ollama（CI/全新检出无 ollama，硬断言
// available:true 必失败；本机有 ollama 时探测结果又随环境漂移）。改为注入
// 固定 /api/ps 响应：在线（有模型）/在线（空模型）/离线（fetch 抛错）/
// deps 缺省（available:false）四种形态全部确定性断言。
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { createServer } from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { OllamaMonitor, dispatchRoute } from '../src/host/service.ts'
import { insertMetric } from '../src/store.ts'

let dir = ''
let root: Context | null = null
let svc: OllamaMonitor | null = null
let homeBackup: string | undefined

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'om-ar-'))
  homeBackup = process.env.HOME
  process.env.HOME = join(dir, 'fake-home')
})
afterAll(() => {
  if (svc) { try { svc.disposed = true } catch { /* ignore */ } }
  if (root) { try { root.fiber.dispose() } catch { /* ignore */ } }
  if (homeBackup !== undefined) process.env.HOME = homeBackup
  if (dir) { try { rmSync(dir, { recursive: true, force: true }) } catch { /* ignore */ } }
})

function get(path: string, deps?: Parameters<typeof dispatchRoute>[2]): Promise<{ status: number; body: unknown }> {
  return new Promise((resolve, reject) => {
    const server = createServer((req, res) => dispatchRoute(req, res, deps ?? { db: svc!.db, busy: false, retentionMs: 1, rowToTask: (r) => r }))
    server.listen(0, async () => {
      const port = (server.address() as { port: number }).port
      try {
        const res = await fetch(`http://127.0.0.1:${port}${path}`)
        const body = await res.json().catch(() => null)
        resolve({ status: res.status, body })
      } catch (e) { reject(e) }
      finally { server.close() }
    })
  })
}

/** /ps 走注入 ps 的服务实例：临时替换 svc 的 fetchPsSnapshot，起 server 挂
 *  svc.handleRoute 请求 /ps。返回 { status, body }（响应带 timestamp）。 */
async function getPs(ps: (() => Promise<{ available: boolean; models: unknown[] }>) | null): Promise<{ status: number; body: { available: boolean; models: unknown[]; timestamp: number } }> {
  const orig = svc!.fetchPsSnapshot.bind(svc!)
  // 注入点：service.handleRoute 里 ps: () => this.fetchPsSnapshot()。
  // null = 恢复真实实现（不注入）；函数 = 替换成固定响应。
  if (ps === null) {
    // 不覆盖：走 service 真实接线（deps 缺省分支不经过这里，见 get() 助手）
  } else {
    svc!.fetchPsSnapshot = ps
  }
  try {
    return await new Promise((resolve, reject) => {
      const server = createServer((req, res) => svc!.handleRoute(req, res))
      server.listen(0, async () => {
        const port = (server.address() as { port: number }).port
        try {
          const res = await fetch(`http://127.0.0.1:${port}/api/ollama-monitor/ps`)
          const body = await res.json() as { available: boolean; models: unknown[]; timestamp: number }
          resolve({ status: res.status, body })
        } catch (e) { reject(e) }
        finally { server.close() }
      })
    })
  } finally {
    svc!.fetchPsSnapshot = orig
  }
}

describe('P2-2 routes', () => {
  it('/v1/metrics 正常查询 + 非法参数 400 + 旧路径 404', async () => {
    root = new Context()
    const child = root.plugin(() => {})
    child.ctx.reflect.provide('webServer', { register() {} })
    svc = new OllamaMonitor(child.ctx, { retentionDays: 7, dbPath: join(dir, 'rt.sqlite'), staleAfterMinutes: 30 })
    svc.stopJournal()
    insertMetric(svc.db, 'memory', 1000, { gpuFreeMiB: 48128 })
    insertMetric(svc.db, 'model-load', 2000, { durationMs: 24110, model: 'qwen4-35b-a3b' })

    const ok = await get('/api/ollama-monitor/v1/metrics?metric=memory')
    expect(ok.status).toBe(200)
    const body = ok.body as { metric: string; points: Array<{ ts: number; value: unknown }> }
    expect(body.metric).toBe('memory')
    expect(body.points.length).toBe(1)
    expect(body.points[0]!.value).toEqual({ gpuFreeMiB: 48128 })

    const bad = await get('/api/ollama-monitor/v1/metrics?metric=nope')
    expect(bad.status).toBe(400)
    const noMetric = await get('/api/ollama-monitor/v1/metrics')
    expect(noMetric.status).toBe(400)
    const badDay = await get('/api/ollama-monitor/v1/metrics?metric=memory&dayStart=abc')
    expect(badDay.status).toBe(400)
    const legacy = await get('/api/ollama-monitor/metrics?metric=memory')
    expect(legacy.status).toBe(404)
  })

  it('/ps 在线有模型：注入固定 /api/ps 响应 → available:true + models 透传', async () => {
    // 注入固定响应（issue #3：不依赖本机 ollama 是否在跑）。fetchPsSnapshot
    // 被替换成返回固定 { available:true, models:[...] }；handleRoute 的 ps
    // 接线（ps: () => this.fetchPsSnapshot()）走替换后的实现。
    const r = await getPs(async () => ({
      available: true,
      models: [
        { name: 'qwen4-35b-a3b:latest', size_vram: 26843545600, expires_at: '2026-12-18T04:00:00+08:00', context_length: 524288 },
      ],
    }))
    expect(r.status).toBe(200)
    expect(r.body.available).toBe(true)
    expect(r.body.models).toHaveLength(1)
    expect(r.body.models[0]).toMatchObject({
      name: 'qwen4-35b-a3b:latest',
      size_vram: 26843545600,
      expires_at: '2026-12-18T04:00:00+08:00',
      context_length: 524288,
    })
    expect(typeof r.body.timestamp).toBe('number')
  })

  it('/ps 在线空模型：available:true + models 空数组不报错', async () => {
    const r = await getPs(async () => ({ available: true, models: [] }))
    expect(r.status).toBe(200)
    expect(r.body.available).toBe(true)
    expect(r.body.models).toEqual([])
  })

  it('/ps 离线：fetch 抛错 → available:false 不报错（ollama 停掉口径）', async () => {
    const r = await getPs(async () => { throw new Error('ECONNREFUSED') })
    expect(r.status).toBe(200)
    expect(r.body.available).toBe(false)
    expect(r.body.models).toEqual([])
  })

  it('/ps deps 缺省 → available:false 不报错（dispatchRoute 无 ps 注入）', async () => {
    const r = await get('/api/ollama-monitor/ps', { db: svc!.db, busy: false, retentionMs: 1, rowToTask: (x) => x })
    expect(r.status).toBe(200)
    expect((r.body as { available: boolean }).available).toBe(false)
  })
})
