// issue #6：统计面板两处展示口径修复的机械测试。
// ① 窗口：面板「最近 7 天」卡按今天及前 6 个自然日过滤（inRecentDays 自然日
//    口径，不是取前 7 条、不是滚动 168h）；API computeStats 保留完整保留期
//    数据不动。冻结时间 + 构造第 6/7/10 天前与缺日（稀疏）数据验证。
// ② 命中率：三态格式化 fmtCacheHitRate 与 stats.ts bySlot 同口径
//    hits/(hits+misses)——全未知 —、纯未命中 0%、混合三态 50%；days 行与
//    bySlot 行对同一样本可相互核对。
// 载体手法沿用 p21-ui.test.ts 先例：显示规则是纯函数取值逻辑，不渲染 DOM。
// 时间冻结用 vi.setSystemTime（vitest 官方 API），时区由 vitest.config.ts
// 的 TZ=Asia/Shanghai 固定（与真实 journal 一致，CI 上亦同）。
import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openDatabase, upsertTask } from '../src/store.ts'
import { computeStats } from '../src/stats.ts'
import { fmtCacheHitRate, inRecentDays, dayStart } from '../src/client/format.ts'

let dir = ''
let homeBackup: string | undefined

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'om-issue6-'))
  homeBackup = process.env.HOME
  process.env.HOME = join(dir, 'fake-home')
})

afterAll(() => {
  if (homeBackup !== undefined) process.env.HOME = homeBackup
  rmSync(dir, { recursive: true, force: true })
})

// 冻结时间：2026-12-17 15:30:00 +08:00（一个普通工作日下午，非日界）。
const FROZEN = new Date(2026, 11, 17, 15, 30, 0).getTime()

/** 冻结基准的「n 天前」当日 00:00（本地自然日）。 */
function dayOf(nDaysAgo: number): number {
  return dayStart(FROZEN - nDaysAgo * 24 * 60 * 60 * 1000)
}

/** 冻结基准下写入一条已完成任务（endTs 由调用方给）。 */
function seed(db: ReturnType<typeof openDatabase>, taskId: number, endTs: number, opts: { cacheHit?: boolean | null; slotId?: number | null } = {}): void {
  upsertTask(db, {
    taskId, startTs: endTs - 10_000, endTs, status: 'completed',
    promptTokens: 100, cacheHit: opts.cacheHit ?? null,
    slotId: opts.slotId ?? 0,
    createdTs: endTs - 10_000, lastEventTs: endTs,
  })
}

afterEach(() => {
  vi.useRealTimers()
})

describe('issue #6 ①：「最近 7 天」卡窗口过滤（自然日口径）', () => {
  it('第 6 天前在内、第 7/10 天前在外；稀疏缺日不改变边界', () => {
    vi.useFakeTimers()
    vi.setSystemTime(FROZEN)
    const d6 = dayOf(6), d7 = dayOf(7), d10 = dayOf(10)
    // 稀疏数据形态：第 8、9 天前无任务（缺日），days 里根本不出现这两天——
    // 验证「不能取前 7 条」：days=[今天,d1,d2,d6] 时按条数取会把 d6 之前的
    // 旧日算进来，按自然日过滤则只保留窗口内三天。
    expect(inRecentDays(d6)).toBe(true) // 第 6 天前：窗口内（今天及前 6 个自然日）
    expect(inRecentDays(d7)).toBe(false) // 第 7 天前：恰在窗口外
    expect(inRecentDays(d10)).toBe(false) // 第 10 天前：窗口外
    // 今天与前 5 天全在内。
    for (let n = 0; n <= 5; n++) expect(inRecentDays(dayOf(n))).toBe(true)
    // 未来日不在（防御：dayStart 不会大于今天，但口径写死上界）。
    expect(inRecentDays(dayOf(0) + 24 * 60 * 60 * 1000)).toBe(false)
  })

  it('日界边界：昨天 23:59:59 在内、今天 00:00 在内、前天 00:00-1ms 在外', () => {
    vi.useFakeTimers()
    vi.setSystemTime(FROZEN)
    const today0 = dayOf(0)
    expect(inRecentDays(today0 - 1)).toBe(true) // 昨天 23:59:59.999 → 归昨天，窗口内
    expect(inRecentDays(today0)).toBe(true) // 今天 00:00
    expect(inRecentDays(today0 - 6 * 24 * 60 * 60 * 1000 - 1)).toBe(false) // 第 7 天前 23:59:59.999
    expect(inRecentDays(today0 - 6 * 24 * 60 * 60 * 1000)).toBe(true) // 第 6 天前 00:00
  })

  it('稀疏 days 过滤后只剩窗口内日期（对拍：前 7 条做法会多含窗口外旧日）', () => {
    vi.useFakeTimers()
    vi.setSystemTime(FROZEN)
    // 构造 days 形态：今天、第 2 天、第 6 天、第 7 天、第 10 天前（第 8/9 天缺日）。
    const days = [dayOf(0), dayOf(2), dayOf(6), dayOf(7), dayOf(10)].sort((a, b) => b - a)
    const filtered = days.filter(d => inRecentDays(d))
    expect(filtered).toEqual([dayOf(0), dayOf(2), dayOf(6)])
    // 「取前 7 条」的错误做法对照：窗口内只有 3 天（今天、第 2、第 6 天前），
    // 若按条数补足前 7 条就会把窗口外的旧日（第 7、10 天前）带进来——
    // 自然日过滤不受条数影响，稀疏缺日也不会让窗口变形。
    const sparse = [dayOf(0), dayOf(2), dayOf(6), dayOf(7), dayOf(10)]
    expect(sparse.filter(d => inRecentDays(d))).toHaveLength(3) // 自然日口径：窗口内 3 条
    expect(sparse.slice(0, 7)).toEqual(sparse) // 前 7 条做法：条数不足 7 全收，窗口外旧日混入
    // 满窗对照：窗口内 7 天 + 窗口外旧日，过滤后仍是 7 条且不含窗口外。
    const many = [dayOf(0), dayOf(1), dayOf(2), dayOf(3), dayOf(4), dayOf(5), dayOf(6), dayOf(7)]
    const kept = many.filter(d => inRecentDays(d))
    expect(kept).toHaveLength(7)
    expect(kept).not.toContain(dayOf(7))
  })

  it('API 不动：computeStats 仍返回完整保留期（第 7/10 天前的日也在 days）', () => {
    vi.useFakeTimers()
    vi.setSystemTime(FROZEN)
    const db = openDatabase(join(dir, 'api-untouched.sqlite'))
    seed(db, 1, dayOf(0) + 60 * 60 * 1000)
    seed(db, 2, dayOf(6) + 60 * 60 * 1000)
    seed(db, 3, dayOf(7) + 60 * 60 * 1000)
    seed(db, 4, dayOf(10) + 60 * 60 * 1000)
    const stats = computeStats(db, { retentionMs: 30 * 24 * 60 * 60 * 1000 })
    const dayStarts = stats.days.map(d => d.dayStart)
    expect(dayStarts).toContain(dayOf(0))
    expect(dayStarts).toContain(dayOf(6))
    expect(dayStarts).toContain(dayOf(7)) // API 保留：面板侧才过滤
    expect(dayStarts).toContain(dayOf(10))
    // 面板侧过滤后只剩窗口内。
    expect(stats.days.filter(d => inRecentDays(d.dayStart)).map(d => d.dayStart))
      .toEqual([dayOf(0), dayOf(6)])
    db.close()
  })
})

describe('issue #6 ②：命中率三态格式化（与 bySlot 同口径）', () => {
  it('全未知 → —；纯未命中 → 0%；混合三态 → 50%', () => {
    // 全未知（cache_hit=null 三条）：分母 hits+misses=0 → —（旧口径会显示 0%）。
    expect(fmtCacheHitRate({ cacheHits: 0, cacheMisses: 0 })).toBe('—')
    // 纯未命中：0/1 → 0%。
    expect(fmtCacheHitRate({ cacheHits: 0, cacheMisses: 1 })).toBe('0%')
    // 混合三态（命中 1、未命中 1、未知 1）：1/(1+1) → 50%（旧口径 1/3 → 33%）。
    expect(fmtCacheHitRate({ cacheHits: 1, cacheMisses: 1 })).toBe('50%')
    // 常规：2 命中 2 未命中 → 50%；全命中 → 100%。
    expect(fmtCacheHitRate({ cacheHits: 2, cacheMisses: 2 })).toBe('50%')
    expect(fmtCacheHitRate({ cacheHits: 3, cacheMisses: 0 })).toBe('100%')
  })

  it('今日卡与每日行共用同一格式化：同一样本两处显示一致', () => {
    // 今日统计卡与「最近 7 天」日行都走 fmtCacheHitRate——同输入必同输出。
    const day = { cacheHits: 1, cacheMisses: 1, taskCount: 3 } // taskCount 含 1 条未知
    const today = { cacheHits: 1, cacheMisses: 1, taskCount: 3 }
    expect(fmtCacheHitRate(day)).toBe(fmtCacheHitRate(today))
    // 未知单列计数 = taskCount − hits − misses（日行「未知N」徽标的取值）。
    expect(day.taskCount - day.cacheHits - day.cacheMisses).toBe(1)
  })
})

describe('issue #6 ③：days 行与 bySlot 行对同一任务级样本可相互核对', () => {
  it('同日 slot 命中/未命中/未知各 1：日行 50% = bySlot 任务级 50%', () => {
    vi.useFakeTimers()
    vi.setSystemTime(FROZEN)
    const db = openDatabase(join(dir, 'cross-check.sqlite'))
    const t = dayOf(0) + 60 * 60 * 1000
    seed(db, 1, t, { cacheHit: true, slotId: 0 })
    seed(db, 2, t + 1000, { cacheHit: false, slotId: 0 })
    seed(db, 3, t + 2000, { cacheHit: null, slotId: 0 })
    const stats = computeStats(db, { retentionMs: 30 * 24 * 60 * 60 * 1000 })
    const day = stats.days.find(d => d.dayStart === dayOf(0))!
    const s0 = stats.bySlot.find(s => s.slotId === 0)!
    // 日行与 slot 行同源同口径：taskCount 3、命中 1、未命中 1、未知 1。
    expect(day.taskCount).toBe(3)
    expect(day.cacheHits).toBe(1)
    expect(day.cacheMisses).toBe(1)
    expect(s0.taskCount).toBe(3)
    expect(s0.cacheHitRate).toBe(0.5)
    // 面板格式化后两处显示一致（日行「命中 50%」= slot 行「任务级命中率 50%」）。
    expect(fmtCacheHitRate(day)).toBe((s0.cacheHitRate! * 100).toFixed(0) + '%')
    expect(fmtCacheHitRate(day)).toBe('50%')
    // 全未知日：日行 — 且 slot 行率 null（两处都显示 —）。
    const db2 = openDatabase(join(dir, 'cross-check2.sqlite'))
    seed(db2, 10, dayOf(1) + 60 * 60 * 1000, { cacheHit: null, slotId: 0 })
    seed(db2, 11, dayOf(1) + 2 * 60 * 60 * 1000, { cacheHit: null, slotId: 0 })
    const st2 = computeStats(db2, { retentionMs: 30 * 24 * 60 * 60 * 1000 })
    const day2 = st2.days.find(d => d.dayStart === dayOf(1))!
    expect(fmtCacheHitRate(day2)).toBe('—')
    expect(st2.bySlot[0]!.cacheHitRate).toBeNull()
    db.close(); db2.close()
  })
})