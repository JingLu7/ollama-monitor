// P2-2（14-task A-7 / 验收 6 + 步骤 0.2）：/v1/metrics 面板查询接口 + /ps
// 当前驻留代理路由测试。验收 6 判据：ollama 在跑时卡片显示当前驻留模型与
// expires_at；ollama 停掉后显示"驻留信息不可用"不报错（本测试用 deps 缺省
// 模拟不可达分支——真实停服属红线不在测试里做）。
// 载体：cordis 最小 Context + 真实 OllamaMonitor.handleRoute（deps.ps 接线
// 走真实路径）；库用 mkdtemp 临时文件；HOME 隔离（《05-测试书》卫生）。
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

  it('/ps 代理 ollama /api/ps（ollama 在跑 → available:true；不在跑 → available:false 不报错）', async () => {
    // 走真实 handleRoute（deps.ps 已接线）；上一用例的 get() 助手是裸 dispatchRoute
    // 不注入 ps，故这里直接起 server 挂 svc.handleRoute。
    // issue #3：CI/全新检出上本机没有 ollama，不能硬断言 available:true。
    // 先探测 11434 是否可达，按实际可达性断言对应分支（两种都是该路由的契约）。
    let ollamaUp = false
    try {
      const ctrl = new AbortController()
      const timer = setTimeout(() => ctrl.abort(), 1500)
      try {
        const probe = await fetch('http://127.0.0.1:11434/api/ps', { signal: ctrl.signal })
        ollamaUp = probe.ok
      } finally {
        clearTimeout(timer)
      }
    } catch {
      ollamaUp = false
    }
    const r = await new Promise<{ status: number; body: unknown }>((resolve, reject) => {
      const server = createServer((req, res) => svc!.handleRoute(req, res))
      server.listen(0, async () => {
        const port = (server.address() as { port: number }).port
        try {
          const res = await fetch(`http://127.0.0.1:${port}/api/ollama-monitor/ps`)
          const body = await res.json().catch(() => null)
          resolve({ status: res.status, body })
        } catch (e) { reject(e) }
        finally { server.close() }
      })
    })
    expect(r.status).toBe(200)
    const body = r.body as { available: boolean; models: Array<Record<string, unknown>> }
    expect(body.available).toBe(ollamaUp)
    expect(Array.isArray(body.models)).toBe(true)
    if (ollamaUp) {
      console.log('/ps models:', JSON.stringify(body.models.map(m => ({ name: m.name, size_vram: m.size_vram, context_length: m.context_length }))))
    }
  })

  it('/ps deps 缺省 → available:false 不报错', async () => {
    const r = await get('/api/ollama-monitor/ps', { db: svc!.db, busy: false, retentionMs: 1, rowToTask: (x) => x })
    expect(r.status).toBe(200)
    expect((r.body as { available: boolean }).available).toBe(false)
  })
})
