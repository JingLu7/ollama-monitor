// P1-6（12-task）保留期配置映射测试（执行书 §三验收 3/5）。
//
// 验收 3：旧 retentionDays: 7 配置仍生效（映射到 rawRetentionDays、task 取
// 默认 30 不映射旧值）+ deprecation 日志打出。
// 验收 5：新旧键并存 → 新键优先；只有旧键 → 映射生效；清理范围不意外
// 扩大/缩小。
//
// 映射逻辑在 service 构造（resolveRetention 经 config 进 taskRetentionMs/
// rawRetentionMs），这里通过构造 OllamaMonitor 断言两个 ms 字段 + 捕获
// console.log 断言 deprecation。schema 校验经 OllamaMonitor.Config（cordis
// 同款 ~standard.validate）。
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { OllamaMonitor } from '../src/host/service.ts'

let dir = ''
let homeBackup: string | undefined
let root: Context | null = null
let svc: OllamaMonitor | null = null

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'om-cfg-'))
  homeBackup = process.env.HOME
  process.env.HOME = join(dir, 'fake-home')
})

afterAll(() => {
  if (svc) { try { svc.disposed = true } catch { /* ignore */ } }
  if (root) { try { root.fiber.dispose() } catch { /* ignore */ } }
  if (homeBackup !== undefined) process.env.HOME = homeBackup
  if (dir) { try { rmSync(dir, { recursive: true, force: true }) } catch { /* ignore */ } }
})

const DAY = 24 * 60 * 60 * 1000

/** 构造一个独立 service（每用例独立库文件），返回实例与 root。 */
function make(name: string, config: Record<string, unknown>): { svc: OllamaMonitor; root: Context } {
  const r = new Context()
  root = r
  const child = r.plugin(() => {})
  child.ctx.reflect.provide('webServer', { register() {} })
  const s = new OllamaMonitor(child.ctx, { dbPath: join(dir, `${name}.sqlite`), staleAfterMinutes: 30, ...config } as never)
  s.stopJournal()
  svc = s
  return { svc: s, root: r }
}

describe('CFG-1 验收 3：全旧键 {retentionDays: 7} → raw=7、task=30、deprecation 日志', () => {
  it('映射生效 + 启动打一次 deprecation', () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
    const { svc: s } = make('cfg1', { retentionDays: 7 })
    try {
      expect(s.rawRetentionMs).toBe(7 * DAY)
      expect(s.taskRetentionMs).toBe(30 * DAY) // 默认，不映射旧值 7
      const dep = logSpy.mock.calls.find(c => String(c[0]).includes('retentionDays') && String(c[0]).includes('deprecated'))
      expect(dep).toBeDefined()
    } finally {
      logSpy.mockRestore()
    }
  })
})

describe('CFG-2 验收 5a：全新键 → 各自生效、不打 deprecation', () => {
  it('taskRetentionDays/rawRetentionDays 独立生效', () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
    const { svc: s } = make('cfg2', { taskRetentionDays: 10, rawRetentionDays: 3 })
    try {
      expect(s.taskRetentionMs).toBe(10 * DAY)
      expect(s.rawRetentionMs).toBe(3 * DAY)
      const dep = logSpy.mock.calls.find(c => String(c[0]).includes('deprecated'))
      expect(dep).toBeUndefined()
    } finally {
      logSpy.mockRestore()
    }
  })
})

describe('CFG-3 验收 5b：新旧并存 → 新键优先、不打 deprecation', () => {
  it('新键存在时旧键被忽略', () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
    const { svc: s } = make('cfg3', { retentionDays: 7, taskRetentionDays: 10, rawRetentionDays: 5 })
    try {
      expect(s.taskRetentionMs).toBe(10 * DAY) // 新键优先，不是旧键映射
      expect(s.rawRetentionMs).toBe(5 * DAY)
      const dep = logSpy.mock.calls.find(c => String(c[0]).includes('deprecated'))
      expect(dep).toBeUndefined()
    } finally {
      logSpy.mockRestore()
    }
  })
})

describe('CFG-4 验收 5c：无任何保留期键 → 新默认 task=30/raw=7、不打 deprecation', () => {
  it('空配置取新默认', () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
    const { svc: s } = make('cfg4', {})
    try {
      expect(s.taskRetentionMs).toBe(30 * DAY)
      expect(s.rawRetentionMs).toBe(7 * DAY)
      const dep = logSpy.mock.calls.find(c => String(c[0]).includes('deprecated'))
      expect(dep).toBeUndefined()
    } finally {
      logSpy.mockRestore()
    }
  })
})

describe('CFG-5 只配一个旧键的边界：retentionDays 存在 + 只缺一个新键', () => {
  it('只缺 rawRetentionDays（有 taskRetentionDays）→ raw 取默认 7 不映射旧键', () => {
    // 执行书 §二 A-3：「新键存在时各自生效」——只要任一新键存在就算"新键存在"，
    // 旧键整体被忽略（不映射），缺的新键取各自默认。
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
    const { svc: s } = make('cfg5', { retentionDays: 7, taskRetentionDays: 10 })
    try {
      expect(s.taskRetentionMs).toBe(10 * DAY)
      expect(s.rawRetentionMs).toBe(7 * DAY) // 默认，不映射旧键 7
      const dep = logSpy.mock.calls.find(c => String(c[0]).includes('deprecated'))
      expect(dep).toBeUndefined()
    } finally {
      logSpy.mockRestore()
    }
  })
})

describe('CFG-6 schema 校验：保留期键范围拦截（cordis 同款 ~standard.validate）', () => {
  it('retentionDays 超 90 / taskRetentionDays 超 365 / rawRetentionDays 超 90 → 校验报错', () => {
    const validate = (cfg: Record<string, unknown>) =>
      (OllamaMonitor.Config as unknown as { '~standard': { validate: (v: unknown) => { issues?: unknown[]; value?: unknown } } })['~standard'].validate(cfg)
    expect(validate({ retentionDays: 91 }).issues).toBeDefined()
    expect(validate({ taskRetentionDays: 366 }).issues).toBeDefined()
    expect(validate({ rawRetentionDays: 91 }).issues).toBeDefined()
    expect(validate({ retentionDays: 7 }).issues).toBeUndefined()
    expect(validate({ taskRetentionDays: 30, rawRetentionDays: 7 }).issues).toBeUndefined()
  })
})
