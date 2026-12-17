// stats 层单测（vitest，07-task A-3）：DB-6（《05-测试书》第二层）。
// 今日/按天聚合手工核算一致；cache_hit=null 不计入命中也不计入未命中；
// stale 任务不计入（status='completed' 过滤，03-task 语义固化）。
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openDatabase, upsertTask } from '../src/store.ts'
import { computeStats } from '../src/stats.ts'

let dir = ''
let homeBackup: string | undefined

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'om-stats-'))
  homeBackup = process.env.HOME
  process.env.HOME = join(dir, 'fake-home')
})

afterAll(() => {
  if (homeBackup !== undefined) process.env.HOME = homeBackup
  rmSync(dir, { recursive: true, force: true })
})

describe('DB-6 computeStats', () => {
  it('今日/按天聚合手工核算一致', () => {
    const db = openDatabase(join(dir, 'stats1.sqlite'))
    const todayStart = new Date(); todayStart.setHours(0, 0, 0, 0)
    // 今日两条 completed：一条命中、一条未命中。
    const t1 = todayStart.getTime() + 60 * 60 * 1000
    upsertTask(db, { taskId: 1, startTs: t1 - 10_000, endTs: t1, status: 'completed', promptTokens: 100, decodeTokens: 50, totalTokens: 150, cacheHit: true, cacheNPast: 80, createdTs: t1 - 10_000, lastEventTs: t1 })
    const t2 = todayStart.getTime() + 2 * 60 * 60 * 1000
    upsertTask(db, { taskId: 2, startTs: t2 - 10_000, endTs: t2, status: 'completed', promptTokens: 200, decodeTokens: 25, totalTokens: 225, cacheHit: false, cacheNPast: null, createdTs: t2 - 10_000, lastEventTs: t2 })
    const stats = computeStats(db, { retentionMs: 7 * 24 * 60 * 60 * 1000 })
    // 今日手工核算：任务 2、prompt 300、输出 75、total 375、命中 1（read 80）、未命中 1。
    expect(stats.today.taskCount).toBe(2)
    expect(stats.today.promptTokens).toBe(300)
    expect(stats.today.outputTokens).toBe(75)
    expect(stats.today.totalTokens).toBe(375)
    expect(stats.today.cacheHits).toBe(1)
    expect(stats.today.cacheReadTokens).toBe(80)
    expect(stats.today.cacheMisses).toBe(1)
    expect(stats.today.truncated).toBe(0)
    // days 数组含今日条目（dayStart 归天）。
    const todayEntry = stats.days.find(d => d.dayStart === todayStart.getTime())
    expect(todayEntry).toBeDefined()
    expect(todayEntry!.taskCount).toBe(2)
    db.close()
  })

  it('cache_hit=null 不计入命中也不计入未命中', () => {
    const db = openDatabase(join(dir, 'stats2.sqlite'))
    const todayStart = new Date(); todayStart.setHours(0, 0, 0, 0)
    const t = todayStart.getTime() + 60 * 60 * 1000
    upsertTask(db, { taskId: 3, startTs: t - 10_000, endTs: t, status: 'completed', promptTokens: 10, cacheHit: null, createdTs: t - 10_000, lastEventTs: t })
    const stats = computeStats(db, { retentionMs: 7 * 24 * 60 * 60 * 1000 })
    expect(stats.today.taskCount).toBe(1)
    expect(stats.today.cacheHits).toBe(0)
    expect(stats.today.cacheMisses).toBe(0)
    db.close()
  })

  it('stale 任务不计入（status=completed 过滤）', () => {
    const db = openDatabase(join(dir, 'stats3.sqlite'))
    const todayStart = new Date(); todayStart.setHours(0, 0, 0, 0)
    const t = todayStart.getTime() + 60 * 60 * 1000
    // stale 任务：有 endTs 但 status='stale'。
    upsertTask(db, { taskId: 4, startTs: t - 10_000, endTs: t, status: 'stale', promptTokens: 999, createdTs: t - 10_000, lastEventTs: t })
    // running 任务：endTs NULL，也不计入。
    upsertTask(db, { taskId: 5, startTs: t - 5_000, status: 'running', promptTokens: 888, createdTs: t - 5_000, lastEventTs: t })
    const stats = computeStats(db, { retentionMs: 7 * 24 * 60 * 60 * 1000 })
    expect(stats.today.taskCount).toBe(0)
    expect(stats.days.length).toBe(0)
    db.close()
  })

  it('truncated 计数（release 截断）', () => {
    const db = openDatabase(join(dir, 'stats4.sqlite'))
    const todayStart = new Date(); todayStart.setHours(0, 0, 0, 0)
    const t = todayStart.getTime() + 60 * 60 * 1000
    upsertTask(db, { taskId: 6, startTs: t - 10_000, endTs: t, status: 'completed', truncated: true, createdTs: t - 10_000, lastEventTs: t })
    const stats = computeStats(db, { retentionMs: 7 * 24 * 60 * 60 * 1000 })
    expect(stats.today.truncated).toBe(1)
    db.close()
  })
})
// ===== P2-1（13-task A-7 步骤 7.4）：DB-8 bySlot 聚合手算核对 =====
// 构造已知样本（含 NULL cache_hit、运行中任务、NULL slot_id）→ bySlot 数值
// 与手算一致；NULL cache_hit 不计分母；运行中任务不计入；slot_id NULL 归
// slotId=null 组不丢任务。
describe('DB-8 computeBySlot（bySlot 聚合手算核对）', () => {
  it('slot 0 双口径手算一致；NULL cache_hit 不计分母；运行中不计入', () => {
    const db = openDatabase(join(dir, 'stats8a.sqlite'))
    const todayStart = new Date(); todayStart.setHours(0, 0, 0, 0)
    // slot 0：3 条 completed——命中（prompt 100/read 80）、未命中（prompt 200）、
    // NULL cache_hit（prompt 50，两边不计）。
    const t1 = todayStart.getTime() + 60 * 60 * 1000
    upsertTask(db, { taskId: 1, startTs: t1 - 10_000, endTs: t1, status: 'completed', slotId: 0, promptTokens: 100, cacheHit: true, cacheNPast: 80, createdTs: t1 - 10_000, lastEventTs: t1 })
    const t2 = todayStart.getTime() + 2 * 60 * 60 * 1000
    upsertTask(db, { taskId: 2, startTs: t2 - 10_000, endTs: t2, status: 'completed', slotId: 0, promptTokens: 200, cacheHit: false, createdTs: t2 - 10_000, lastEventTs: t2 })
    const t3 = todayStart.getTime() + 3 * 60 * 60 * 1000
    upsertTask(db, { taskId: 3, startTs: t3 - 10_000, endTs: t3, status: 'completed', slotId: 0, promptTokens: 50, cacheHit: null, createdTs: t3 - 10_000, lastEventTs: t3 })
    // 运行中任务（endTs NULL）：不计入。
    upsertTask(db, { taskId: 4, startTs: t3 - 5_000, status: 'running', slotId: 0, promptTokens: 999, createdTs: t3 - 5_000, lastEventTs: t3 })
    const stats = computeStats(db, { retentionMs: 7 * 24 * 60 * 60 * 1000 })
    expect(stats.bySlot.length).toBe(1)
    const s0 = stats.bySlot[0]!
    // 手算：taskCount=3（含 NULL cache_hit）；命中 1、未命中 1、NULL 1 两边不计。
    expect(s0.slotId).toBe(0)
    expect(s0.taskCount).toBe(3)
    expect(s0.cacheHits).toBe(1)
    expect(s0.cacheMisses).toBe(1)
    expect(s0.cacheHitRate).toBe(0.5) // 1/(1+1)
    expect(s0.promptTokens).toBe(350) // 100+200+50
    expect(s0.cacheReadTokens).toBe(80)
    expect(s0.tokenCacheHitRate).toBeCloseTo(80 / 350, 10)
    db.close()
  })

  it('NULL slot_id 归 slotId=null 组不丢任务；多 slot 按 slotId 升序', () => {
    const db = openDatabase(join(dir, 'stats8b.sqlite'))
    const todayStart = new Date(); todayStart.setHours(0, 0, 0, 0)
    const t = todayStart.getTime() + 60 * 60 * 1000
    // slot 2 一条、slot 0 一条、NULL slot 一条。
    upsertTask(db, { taskId: 1, startTs: t - 10_000, endTs: t, status: 'completed', slotId: 2, promptTokens: 10, createdTs: t - 10_000, lastEventTs: t })
    upsertTask(db, { taskId: 2, startTs: t - 10_000, endTs: t, status: 'completed', slotId: 0, promptTokens: 20, createdTs: t - 10_000, lastEventTs: t })
    upsertTask(db, { taskId: 3, startTs: t - 10_000, endTs: t, status: 'completed', slotId: null, promptTokens: 30, createdTs: t - 10_000, lastEventTs: t })
    const stats = computeStats(db, { retentionMs: 7 * 24 * 60 * 60 * 1000 })
    expect(stats.bySlot.length).toBe(3)
    expect(stats.bySlot.map(s => s.slotId)).toEqual([0, 2, null]) // 升序、null 最后
    expect(stats.bySlot[2]!.taskCount).toBe(1)
    expect(stats.bySlot[2]!.promptTokens).toBe(30)
    db.close()
  })

  it('全 NULL cache_hit / 零 prompt：双口径率为 null（分母 0 不抛 0 除）', () => {
    const db = openDatabase(join(dir, 'stats8c.sqlite'))
    const todayStart = new Date(); todayStart.setHours(0, 0, 0, 0)
    const t = todayStart.getTime() + 60 * 60 * 1000
    upsertTask(db, { taskId: 1, startTs: t - 10_000, endTs: t, status: 'completed', slotId: 0, promptTokens: 0, cacheHit: null, createdTs: t - 10_000, lastEventTs: t })
    const stats = computeStats(db, { retentionMs: 7 * 24 * 60 * 60 * 1000 })
    const s0 = stats.bySlot[0]!
    expect(s0.cacheHitRate).toBeNull() // 分母 cacheHits+cacheMisses=0
    expect(s0.tokenCacheHitRate).toBeNull() // 分母 promptTokens=0
    expect(s0.taskCount).toBe(1) // taskCount 含 NULL cache_hit 任务
    db.close()
  })
})
