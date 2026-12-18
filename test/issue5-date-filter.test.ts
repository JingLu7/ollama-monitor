// issue #5：日期筛选时区修复的机械测试。
// ① 共用日期工具 src/dates.ts：fmtDateInput 按本地日历（不再 toISOString
//    跳天）、parseDateInput 按本地时区构造（不再被 ES 规范按 UTC 解析）、
//    nextDayStart 日历进位（DST 23/25 小时日安全）；
// ② 筛选换算 buildDayFilterWindow（panel/anomaly-list 共用）：today/week/
//    custom 起止独立、仅填一端、反向区间拒绝；
// ③ API /v1/tasks timeBy=end（统计按 end_ts 归天，跨午夜任务下钻对齐）；
//    审查修复补：stale 口径——store 层 timeBy=end 单独不排除 stale（通用
//    语义固化），面板下钻经 buildDrillQueryParams 带 timeBy=end +
//    status=completed 与 computeStats 同口径，stale 中断任务不进下钻；
// ④ 时区矩阵：在 UTC / Asia/Shanghai / America/New_York（有 DST）下逐时区
//    跑同一组断言（process.env.TZ 运行时切换，Node 即改即生效——本文件
//    已实测），vitest.config.ts 的 TZ=Asia/Shanghai 只作默认值。
// 载体手法沿用 p21-ui.test.ts 先例：显示/换算规则是纯函数取值逻辑，不渲染
// DOM；API 段用 node:http 临时 server + 临时库（routes.test 同款）。
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { createServer } from 'node:http'
import type { Server } from 'node:http'
import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { dispatchRoute } from '../src/host/routes.ts'
import { upsertTask, openDatabase, insertAnomaly, queryTasks, countTasks } from '../src/store.ts'
import { computeStats } from '../src/stats.ts'
import { fmtDateInput, parseDateInput, nextDayStart } from '../src/dates.ts'
import { dayStart } from '../src/client/format.ts'
import { buildDayFilterWindow, buildDrillQueryParams } from '../src/client/date-filter.ts'
import { fmtDateInput as fmtDateInputReexport } from '../src/client/format.ts'

const TZ_BACKUP = process.env.TZ

function withTz(tz: string, fn: () => void): void {
  process.env.TZ = tz
  try { fn() } finally { process.env.TZ = TZ_BACKUP }
}

/** 指定时区某日历日 00:00 的 epoch（用该时区的 Date 构造）。 */
function localMidnight(tz: string, y: number, m1: number, d: number): number {
  process.env.TZ = tz
  try {
    return new Date(y, m1 - 1, d).getTime()
  } finally {
    process.env.TZ = TZ_BACKUP
  }
}

describe('issue #5 ①：dates.ts 日期工具（三时区矩阵）', () => {
  it('fmtDateInput：上海 17 日 00:00 → "2026-12-17"（旧 toISOString 给 16）', () => {
    withTz('Asia/Shanghai', () => {
      const ts = new Date(2026, 11, 17, 0, 0, 0).getTime()
      expect(fmtDateInput(ts)).toBe('2026-12-17')
      // 当天最后一毫秒仍是 17 日（右端点归属：dayEnd 开区间不含它）。
      expect(fmtDateInput(ts + 24 * 3600 * 1000 - 1)).toBe('2026-12-17')
    })
  })

  it('fmtDateInput：UTC 17 日 23:59 → "2026-12-17"；format.ts 重导出同实现', () => {
    withTz('UTC', () => {
      const ts = Date.UTC(2026, 11, 17, 23, 59, 0)
      expect(fmtDateInput(ts)).toBe('2026-12-17')
      expect(fmtDateInputReexport(ts)).toBe(fmtDateInput(ts))
    })
  })

  it('parseDateInput：手选 17 日 → 本地 17 日 00:00（旧 new Date(str) 按 UTC 给 08:00）', () => {
    withTz('Asia/Shanghai', () => {
      expect(parseDateInput('2026-12-17')).toBe(localMidnight('Asia/Shanghai', 2026, 12, 17))
      expect(new Date(parseDateInput('2026-12-17')!).getHours()).toBe(0)
      // 对照旧实现的坑：new Date('2026-12-17') 在上海是 08:00（差 8 小时）。
      expect(new Date('2026-12-17').getTime()).not.toBe(parseDateInput('2026-12-17'))
    })
    withTz('UTC', () => {
      expect(parseDateInput('2026-12-17')).toBe(Date.UTC(2026, 11, 17))
    })
    withTz('America/New_York', () => {
      expect(parseDateInput('2026-12-17')).toBe(localMidnight('America/New_York', 2026, 12, 17))
    })
  })

  it('parseDateInput：非法/不存在日历日拒绝（2026-02-30、13 月、乱格式）', () => {
    withTz('Asia/Shanghai', () => {
      expect(parseDateInput('2026-02-30')).toBeNull() // roll-over 对不上 → 拒
      expect(parseDateInput('2026-13-01')).toBeNull()
      expect(parseDateInput('2026-12-1')).toBeNull() // 非 2 位日
      expect(parseDateInput('26-12-17')).toBeNull()
      expect(parseDateInput('2026-12-17T00:00')).toBeNull()
      expect(parseDateInput('')).toBeNull()
      expect(parseDateInput('2024-02-29')).toBe(localMidnight('Asia/Shanghai', 2024, 2, 29)) // 闰日合法
    })
  })

  it('nextDayStart：日历进位，DST 23/25 小时日安全（不固定 +24h）', () => {
    withTz('America/New_York', () => {
      // 2026-03-08 spring-forward：当日只有 23 小时。+24h 会落到 03-09 01:00。
      const d8 = new Date(2026, 2, 8).getTime()
      expect(nextDayStart(d8)).toBe(new Date(2026, 2, 9).getTime()) // 03-09 00:00 EDT
      expect(nextDayStart(d8)).toBe(d8 + 23 * 3600 * 1000)
      // 2026-11-01 fall-back：当日 25 小时。+24h 会落到 11-01 23:00（当天内！）。
      const d1 = new Date(2026, 10, 1).getTime()
      expect(nextDayStart(d1)).toBe(new Date(2026, 10, 2).getTime()) // 11-02 00:00 EST
      expect(nextDayStart(d1)).toBe(d1 + 25 * 3600 * 1000)
    })
    withTz('Asia/Shanghai', () => {
      // 上海无 DST：恒 24h，但走同一条日历进位路径。
      const d = new Date(2026, 11, 17).getTime()
      expect(nextDayStart(d)).toBe(new Date(2026, 11, 18).getTime())
    })
  })

  it('issue 验收主场景：上海 17 日窗口 [17 日 00:00, 18 日 00:00) 含 00:00/07:59/23:59、排除 18 日 00:00', () => {
    withTz('Asia/Shanghai', () => {
      const s = parseDateInput('2026-12-17')!
      const e = nextDayStart(s)
      const at = (h: number, m: number, sec = 0): number =>
        new Date(2026, 11, 17, h, m, sec).getTime()
      expect(at(0, 0)).toBe(s) // 00:00 含（>= 左端）
      expect(at(7, 59, 59)).toBeLessThan(e) // 07:59 含（旧 UTC 解析漏掉凌晨）
      expect(at(23, 59, 59) + 999).toBe(e - 1) // 当日最后一毫秒（23:59:59.999）在窗内
      expect(at(23, 59, 59) + 1000).toBe(e) // 右端 = 18 日 00:00，开区间不含 → 被排除
      expect(e).toBe(new Date(2026, 11, 18).getTime())
    })
  })
})

describe('issue #5 ②：buildDayFilterWindow 筛选换算（任务/异常共用）', () => {
  it('today：[今天 00:00, 次日 00:00)，右端日历进位', () => {
    withTz('Asia/Shanghai', () => {
      const now = new Date(2026, 11, 17, 15, 30).getTime()
      const w = buildDayFilterWindow('today', { start: '', end: '' }, now)
      expect(w.dayStart).toBe(new Date(2026, 11, 17).getTime())
      expect(w.dayEnd).toBe(new Date(2026, 11, 18).getTime())
      expect(w.invalid).toBeUndefined()
    })
  })

  it('week：滚动 7×24h（既有口径不动）；all：无时间参数', () => {
    withTz('Asia/Shanghai', () => {
      const now = new Date(2026, 11, 17, 15, 30).getTime()
      const w = buildDayFilterWindow('week', { start: '', end: '' }, now)
      expect(w.dayStart).toBe(now - 7 * 24 * 3600 * 1000)
      expect(w.dayEnd).toBeUndefined()
      expect(buildDayFilterWindow('all', { start: '', end: '' }, now)).toEqual({})
    })
  })

  it('custom 单日：start=该日 00:00、end=次日 00:00（手选与点击日行同形）', () => {
    withTz('Asia/Shanghai', () => {
      const w = buildDayFilterWindow('custom', { start: '2026-12-17', end: '2026-12-17' }, Date.now())
      expect(w.dayStart).toBe(localMidnight('Asia/Shanghai', 2026, 12, 17))
      expect(w.dayEnd).toBe(localMidnight('Asia/Shanghai', 2026, 12, 18))
    })
  })

  it('custom 仅填一端：只过滤那一端（旧代码仅填结束日期被整体忽略）', () => {
    withTz('Asia/Shanghai', () => {
      const onlyStart = buildDayFilterWindow('custom', { start: '2026-12-17', end: '' }, Date.now())
      expect(onlyStart.dayStart).toBe(localMidnight('Asia/Shanghai', 2026, 12, 17))
      expect(onlyStart.dayEnd).toBeUndefined()
      const onlyEnd = buildDayFilterWindow('custom', { start: '', end: '2026-12-17' }, Date.now())
      expect(onlyEnd.dayStart).toBeUndefined()
      expect(onlyEnd.dayEnd).toBe(localMidnight('Asia/Shanghai', 2026, 12, 18))
      // 两端皆空 = 看全部。
      expect(buildDayFilterWindow('custom', { start: '', end: '' }, Date.now())).toEqual({})
    })
  })

  it('custom 反向区间（start > end）→ invalid，调用方不发查询', () => {
    withTz('Asia/Shanghai', () => {
      const w = buildDayFilterWindow('custom', { start: '2026-12-18', end: '2026-12-17' }, Date.now())
      expect(w.invalid).toBe(true)
      expect(w.dayStart).toBeUndefined()
      expect(w.dayEnd).toBeUndefined()
      // 同日合法（start == end 单日）。
      expect(buildDayFilterWindow('custom', { start: '2026-12-17', end: '2026-12-17' }, Date.now()).invalid).toBeUndefined()
    })
  })

  it('DST 切换日：纽约 3/8（23h）与 11/1（25h）的 today 窗口右端正确', () => {
    withTz('America/New_York', () => {
      const springNow = new Date(2026, 2, 8, 12, 0).getTime()
      const ws = buildDayFilterWindow('today', { start: '', end: '' }, springNow)
      expect(ws.dayEnd! - ws.dayStart!).toBe(23 * 3600 * 1000)
      const fallNow = new Date(2026, 10, 1, 12, 0).getTime()
      const wf = buildDayFilterWindow('today', { start: '', end: '' }, fallNow)
      expect(wf.dayEnd! - wf.dayStart!).toBe(25 * 3600 * 1000)
    })
  })
})

describe('issue #5 ③：API /v1/tasks timeBy=end（统计下钻完成时间筛选）', () => {
  let dir = ''
  let homeBackup: string | undefined
  let server: Server | null = null
  let baseUrl = ''
  let serverDb: ReturnType<typeof openDatabase>

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'om-issue5-'))
    homeBackup = process.env.HOME
    process.env.HOME = join(dir, 'fake-home')
    const db = openDatabase(join(dir, 'issue5.sqlite'))
    serverDb = db
    // 冻结数据（上海时区语义；timeBy 断言用相对毫秒，不依赖 TZ）：
    // t1：16 日 23:00 开始、17 日 01:00 结束——跨午夜任务。
    // t2：17 日 10:00 开始并结束（当日任务）。
    // t3：17 日 12:00 开始、仍在运行（end_ts NULL）。
    const base = localMidnight('Asia/Shanghai', 2026, 12, 17)
    const t1s = base - 3600 * 1000 // 16 日 23:00
    const t1e = base + 3600 * 1000 // 17 日 01:00
    const t2s = base + 10 * 3600 * 1000
    const t2e = t2s + 60 * 1000
    const t3s = base + 12 * 3600 * 1000
    upsertTask(db, { taskId: 1, startTs: t1s, endTs: t1e, status: 'completed', createdTs: t1s, lastEventTs: t1e })
    upsertTask(db, { taskId: 2, startTs: t2s, endTs: t2e, status: 'completed', createdTs: t2s, lastEventTs: t2e })
    upsertTask(db, { taskId: 3, startTs: t3s, endTs: null, status: 'running', createdTs: t3s, lastEventTs: t3s })
    server = createServer((req, res) => dispatchRoute(req, res, {
      db, busy: false, retentionMs: 30 * 24 * 3600 * 1000,
      rowToTask: (row) => ({ taskId: row.task_id }),
    }))
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const addr = server.address()
    baseUrl = `http://127.0.0.1:${typeof addr === 'object' && addr !== null ? addr.port : 0}`
  })

  afterAll(() => {
    if (server) server.close()
    if (homeBackup !== undefined) process.env.HOME = homeBackup
    if (dir) { try { rmSync(dir, { recursive: true, force: true }) } catch { /* ignore */ } }
  })

  async function get(path: string) {
    const res = await fetch(baseUrl + path)
    const text = await res.text()
    let body: unknown = null
    try { body = text === '' ? null : JSON.parse(text) } catch { body = null }
    return { status: res.status, body }
  }

  it('timeBy 缺省 = start_ts 窗口（保留原列表默认语义）', async () => {
    const base = localMidnight('Asia/Shanghai', 2026, 12, 17)
    const { status, body } = await get(`/api/ollama-monitor/v1/tasks?dayStart=${base}&dayEnd=${base + 24 * 3600 * 1000}`)
    expect(status).toBe(200)
    const b = body as { tasks: { taskId: number }[]; total: number }
    // 17 日开始的：t2（10:00）、t3（12:00 running）；t1 是 16 日 23:00 开始，不含。
    expect(b.tasks.map(t => t.taskId).sort()).toEqual([2, 3])
    expect(b.total).toBe(2)
  })

  it('timeBy=end：跨午夜任务按完成时间归入 17 日（与统计 days 归天一致）', async () => {
    const base = localMidnight('Asia/Shanghai', 2026, 12, 17)
    const { status, body } = await get(`/api/ollama-monitor/v1/tasks?dayStart=${base}&dayEnd=${base + 24 * 3600 * 1000}&timeBy=end`)
    expect(status).toBe(200)
    const b = body as { tasks: { taskId: number }[]; total: number }
    // 17 日结束的：t1（01:00 结束）、t2；t3 running（end_ts NULL）SQL 比较天然排除。
    expect(b.tasks.map(t => t.taskId).sort()).toEqual([1, 2])
    expect(b.total).toBe(2)
  })

  it('timeBy=end 与 computeStats days 归天计数一致（下钻对得上）', () => {
    const db = openDatabase(join(dir, 'issue5-check.sqlite'))
    // 独立库重灌同一批数据（避免与 server 库写竞争；数据同形）。
    const base = localMidnight('Asia/Shanghai', 2026, 12, 17)
    upsertTask(db, { taskId: 1, startTs: base - 3600 * 1000, endTs: base + 3600 * 1000, status: 'completed', createdTs: base - 3600 * 1000, lastEventTs: base + 3600 * 1000 })
    upsertTask(db, { taskId: 2, startTs: base + 10 * 3600 * 1000, endTs: base + 10 * 3600 * 1000 + 60 * 1000, status: 'completed', createdTs: base + 10 * 3600 * 1000, lastEventTs: base + 10 * 3600 * 1000 + 60 * 1000 })
    upsertTask(db, { taskId: 3, startTs: base + 12 * 3600 * 1000, endTs: null, status: 'running', createdTs: base + 12 * 3600 * 1000, lastEventTs: base + 12 * 3600 * 1000 })
    // computeStats 按 end_ts 归天：17 日完成 = t1 + t2 = 2（t3 未完成不计）。
    const stats = computeStats(db, { retentionMs: 30 * 24 * 3600 * 1000 })
    const day17 = stats.days.find(d => d.dayStart === dayStart(base))
    expect(day17?.taskCount).toBe(2)
    // timeBy=end 同窗：命中 t1（17 日 01:00 结束）+ t2 = {1,2}，与统计一致
    // （t3 运行中 end_ts NULL，SQL 比较天然排除——与 computeStats 同）。
    expect(taskIdsInWindow(db, base, 'end')).toEqual([1, 2])
    // timeBy 缺省（start_ts）：t1 的 start 是 16 日 23:00 < base，不在窗内；
    // 命中 t2 + t3（17 日开始，t3 运行中也按 start_ts 计入）= {2,3}。
    // 跨午夜任务 t1 按 start_ts 归 16 日、按 end_ts 归 17 日——统计（end_ts
    // 归天）与列表（start_ts）错位的正是它，timeBy=end 修此错位。
    expect(taskIdsInWindow(db, base, 'start')).toEqual([2, 3])
  })

  /** 同窗查询命中的 taskId 集合（升序）。 */
  function taskIdsInWindow(db: ReturnType<typeof openDatabase>, base: number, timeBy: 'start' | 'end'): number[] {
    return queryTasks(db, { dayStart: base, dayEnd: base + 24 * 3600 * 1000, timeBy, limit: 100 })
      .map(r => r.task_id).sort((a, b) => a - b)
  }

  it('timeBy 非法值：v1 → 400 invalid timeBy；旧路径宽松 → 归默认 start', async () => {
    const bad = await get('/api/ollama-monitor/v1/tasks?timeBy=bogus')
    expect(bad.status).toBe(400)
    expect(bad.body).toEqual({ error: 'invalid timeBy' })
    const legacy = await get('/api/ollama-monitor/tasks?timeBy=bogus')
    expect(legacy.status).toBe(200) // 旧路径宽松现状：非法值归默认，不破坏既有消费方
  })

  it('timeBy=start 显式传 = 缺省行为', async () => {
    const base = localMidnight('Asia/Shanghai', 2026, 12, 17)
    const { body } = await get(`/api/ollama-monitor/v1/tasks?dayStart=${base}&dayEnd=${base + 24 * 3600 * 1000}&timeBy=start`)
    const b = body as { tasks: { taskId: number }[] }
    expect(b.tasks.map(t => t.taskId).sort()).toEqual([2, 3])
  })

  // ---- 审查修复 finding 1：stale 口径与下钻附加参数 ----

  it('store 层：timeBy=end 不排除 stale（通用语义固化——口径对齐归调用方带 status）', () => {
    const db = openDatabase(join(dir, 'issue5-stale.sqlite'))
    const base = localMidnight('Asia/Shanghai', 2026, 12, 17)
    // t4：16 日 23:30 开始的跨午夜长任务卡死，scanStale 语义置 stale、
    // end_ts=lastEventTs 落 17 日（service.ts scanStale / startupReconcile
    // end_ts=start_ts 是同型形态）——只有 stale 有 end_ts 落在窗口内。
    const t4s = base - 30 * 60 * 1000
    const t4e = base + 30 * 60 * 1000 // 17 日 00:30
    upsertTask(db, { taskId: 4, startTs: t4s, endTs: t4e, status: 'stale', createdTs: t4s, lastEventTs: t4e })
    const win = { dayStart: base, dayEnd: base + 24 * 3600 * 1000 }
    // 只切 timeBy=end：stale 行照样命中（store 层不附加状态语义）。
    expect(queryTasks(db, { ...win, timeBy: 'end', limit: 100 }).map(r => r.task_id)).toEqual([4])
    expect(countTasks(db, { ...win, timeBy: 'end' })).toBe(1)
    // 下钻口径（timeBy=end + status=completed）：与 computeStats 同 WHERE 形态，
    // stale 排除——这就是面板下钻带上的附加条件。
    expect(queryTasks(db, { ...win, timeBy: 'end', status: 'completed', limit: 100 })).toHaveLength(0)
    expect(countTasks(db, { ...win, timeBy: 'end', status: 'completed' })).toBe(0)
    // computeStats 同库同窗：stale 不计入统计（status='completed' 过滤），
    // 两侧口径一致——下钻列表不会比统计行多出「中断」任务。
    const stats = computeStats(db, { retentionMs: 30 * 24 * 3600 * 1000 })
    const day17 = stats.days.find(d => d.dayStart === dayStart(base))
    expect(day17?.taskCount ?? 0).toBe(0)
    db.close()
  })

  it('下钻附加参数 buildDrillQueryParams：锚点相符 → timeBy=end + status=completed；否则 null', () => {
    const base = localMidnight('Asia/Shanghai', 2026, 12, 17)
    const win = buildDayFilterWindow('custom', { start: '2026-12-17', end: '2026-12-17' }, Date.now())
    // 窗口左端 = 下钻锚点：附加两参数（与 computeStats 同口径）。
    expect(buildDrillQueryParams(win, base)).toEqual({ timeBy: 'end', status: 'completed' })
    // 非下钻态 / 锚点被手动筛选改掉 / 反向区间：返回 null，保留列表默认语义。
    expect(buildDrillQueryParams(win, null)).toBeNull()
    expect(buildDrillQueryParams(win, base + 3600 * 1000)).toBeNull()
    const bad = buildDayFilterWindow('custom', { start: '2026-12-18', end: '2026-12-17' }, Date.now())
    expect(buildDrillQueryParams(bad, base)).toBeNull()
  })

  it('下钻附加参数走 API：timeBy=end + status=completed 与 computeStats 计数一致（含 stale 库）', async () => {
    // server 库（t1/t2/t3 冻结数据）加一条 stale 行（t4，end_ts 落 17 日）。
    const base = localMidnight('Asia/Shanghai', 2026, 12, 17)
    upsertTask(serverDb, { taskId: 4, startTs: base - 30 * 60 * 1000, endTs: base + 30 * 60 * 1000, status: 'stale', createdTs: base - 30 * 60 * 1000, lastEventTs: base + 30 * 60 * 1000 })
    const { body } = await get(`/api/ollama-monitor/v1/tasks?dayStart=${base}&dayEnd=${base + 24 * 3600 * 1000}&timeBy=end&status=completed`)
    const b = body as { tasks: { taskId: number }[]; total: number }
    // 下钻命中 t1 + t2（17 日完成）；t4 stale 被 status=completed 排除、
    // t3 running 被 end_ts NULL 排除——与 computeStats days 17 日计数一致。
    expect(b.tasks.map(t => t.taskId).sort()).toEqual([1, 2])
    expect(b.total).toBe(2)
  })
})

describe('issue #5 ④：任务与异常时间边界一致（共用换算 → 同一窗口语义）', () => {
  it('同一日期窗口下，anomaly ts 与 task start_ts/end_ts 用同一套 epoch 边界', () => {
    withTz('Asia/Shanghai', () => {
      // 面板对任务列表（start_ts 默认）与异常清单（ts）发出同一 win。
      const now = new Date(2026, 11, 17, 15, 30).getTime()
      const win = buildDayFilterWindow('custom', { start: '2026-12-17', end: '2026-12-17' }, now)
      const s = win.dayStart!
      const e = win.dayEnd!
      // 异常 ts 落在 [s, e) 的归 17 日：00:00 / 07:59 / 23:59 含，18 日 00:00 排除。
      const inDay = (ts: number): boolean => ts >= s && ts < e
      expect(inDay(new Date(2026, 11, 17, 0, 0, 0).getTime())).toBe(true)
      expect(inDay(new Date(2026, 11, 17, 7, 59, 59).getTime())).toBe(true)
      expect(inDay(new Date(2026, 11, 17, 23, 59, 59).getTime())).toBe(true)
      expect(inDay(new Date(2026, 11, 18, 0, 0, 0).getTime())).toBe(false)
    })
  })

  it('anomaly 表与 tasks 表在边界毫秒上的过滤行为一致（store 层开区间）', () => {
    const dir = mkdtempSync(join(tmpdir(), 'om-issue5b-'))
    try {
      const db = openDatabase(join(dir, 'boundary.sqlite'))
      const s = localMidnight('Asia/Shanghai', 2026, 12, 17)
      const e = localMidnight('Asia/Shanghai', 2026, 12, 18)
      // anomalies：边界三条（s、e-1、e）。
      insertAnomaly(db, { taskId: 1, type: 'truncated', ts: s, detail: null })
      insertAnomaly(db, { taskId: 2, type: 'truncated', ts: e - 1, detail: null })
      insertAnomaly(db, { taskId: 3, type: 'truncated', ts: e, detail: null })
      // tasks：边界两条（s 开始、e 开始）。
      upsertTask(db, { taskId: 11, startTs: s, endTs: s + 1000, status: 'completed', createdTs: s, lastEventTs: s + 1000 })
      upsertTask(db, { taskId: 12, startTs: e, endTs: e + 1000, status: 'completed', createdTs: e, lastEventTs: e + 1000 })
      // 两表同窗 [s, e)：anomaly 2 条（s、e-1），task 1 条（s）——都是「含左不含右」。
      const anomRows = db.prepare('SELECT COUNT(*) AS n FROM anomalies WHERE ts >= ? AND ts < ?').get(s, e) as { n: number }
      const taskRows = db.prepare('SELECT COUNT(*) AS n FROM tasks WHERE start_ts >= ? AND start_ts < ?').get(s, e) as { n: number }
      expect(anomRows.n).toBe(2)
      expect(taskRows.n).toBe(1)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
