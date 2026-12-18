// issue #7 单测（om-开发issue）：任务列表分页 + 轮询乱序/过期防护。
// 载体两段：
// ① store/路由层（node:sqlite 临时库 + 真实 dispatchRoute，沿用 routes.test.ts
//    手法）：0/200/201/450 条分页全可达不重复、相同 start_ts 稳定次序、
//    翻页期间插入新任务不丢行；
// ② client 层（src/client/list-state.ts 纯函数/纯状态机，vitest 无 react-dom，
//    沿用 p21-ui.test.ts「显示规则镜像为纯函数」先例）：乱序响应序号闸门、
//    500/离线→恢复的过期状态机、筛选切换分页重置、加载更多合并去重。
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { openDatabase, upsertTask, queryTasks } from '../src/store.ts'
import { dispatchRoute } from '../src/host/routes.ts'
import type { TaskRow } from '../src/types.ts'
import {
  PAGE_SIZE, RequestSeq, applyListOutcome, derivePagination, fmtFreshnessWarning, fmtLoadedCount,
  initialFreshness, isLoadMoreCurrent, listFilterParams, mergeTasks, type TasksListResponseClient,
} from '../src/client/list-state.ts'
import type { ApiTaskClient } from '../src/client/styles.ts'

// ---- ① store/路由层 ----

let dir = ''
let homeBackup: string | undefined

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'om-issue7-'))
  homeBackup = process.env.HOME
  process.env.HOME = join(dir, 'fake-home')
})

afterAll(() => {
  if (homeBackup !== undefined) process.env.HOME = homeBackup
  if (dir) { try { rmSync(dir, { recursive: true, force: true }) } catch { /* ignore */ } }
})

function freshDb(name: string): DatabaseSync {
  return openDatabase(join(dir, name))
}

/** 造一条 completed 任务（start_ts 给定；taskId 显式）。 */
function seedTask(db: DatabaseSync, taskId: number, startTs: number): void {
  upsertTask(db, { taskId, startTs, endTs: startTs + 1000, status: 'completed', createdTs: startTs, lastEventTs: startTs + 1000 })
}

/**
 * 批量造任务：ids 从 startId 起递增，start_ts 随 id 递增（新任务 = 更大 id +
 * 更新 start_ts，真实形态）。返回最后一条的 startTs 便于续接插入。
 */
function seedMany(db: DatabaseSync, count: number, startId: number, baseTs: number): number {
  let last = baseTs
  for (let i = 0; i < count; i++) {
    last = baseTs + i * 1000
    seedTask(db, startId + i, last)
  }
  return last
}

/** 简易可写响应 mock（沿用 routes.test.ts WritableMock 形状）。 */
class WritableMock {
  statusCode = 0
  #onEnd: (chunk?: string) => void
  #finished: (() => void)[] = []
  constructor(onEnd: (chunk?: string) => void) { this.#onEnd = onEnd }
  writeHead(status: number) { this.statusCode = status; return this }
  end(chunk?: string) {
    this.#onEnd(chunk)
    queueMicrotask(() => { for (const fn of this.#finished) fn() })
  }
  onFinish(fn: () => void) { this.#finished.push(fn) }
}

const PREFIX = '/api/ollama-monitor'

function makeDeps(db: DatabaseSync) {
  return {
    db, busy: false, retentionMs: 7 * 24 * 3600 * 1000,
    rowToTask: (row: TaskRow) => ({ ...row, taskId: row.task_id }),
  }
}

async function getList(db: DatabaseSync, query: string): Promise<{ status: number; body: { tasks: { taskId: number; startTs: number }[]; total?: number } }> {
  return new Promise((resolve) => {
    const chunks: string[] = []
    const res = new WritableMock((c) => { if (c !== undefined) chunks.push(c) })
    dispatchRoute({ url: PREFIX + query } as never, res as never, makeDeps(db) as never)
    res.onFinish(() => {
      let body: { tasks: { taskId: number; startTs: number }[]; total?: number } = { tasks: [] }
      try { body = JSON.parse(chunks.join('')) } catch { /* keep empty */ }
      resolve({ status: res.statusCode, body })
    })
  })
}

describe('I7-1 分页：0/200/201/450 条全可达、不重复', () => {
  it('0 条：total=0、空页', async () => {
    const db = freshDb('i7-0.sqlite')
    const r = await getList(db, '/v1/tasks?limit=200')
    expect(r.status).toBe(200)
    expect(r.body.total).toBe(0)
    expect(r.body.tasks).toEqual([])
    db.close()
  })

  for (const n of [200, 201, 450]) {
    it(`${n} 条：按页翻完全部可达、无重复`, async () => {
      const db = freshDb(`i7-${n}.sqlite`)
      const baseTs = Date.now() - 60 * 60 * 1000
      seedMany(db, n, 1, baseTs)
      const seen = new Set<number>()
      let offset = 0
      let pages = 0
      let total = -1
      for (;;) {
        const r = await getList(db, `/v1/tasks?limit=200&offset=${offset}`)
        expect(r.status).toBe(200)
        total = r.body.total!
        expect(r.body.tasks.length).toBeLessThanOrEqual(200)
        for (const t of r.body.tasks) {
          expect(seen.has(t.taskId), `taskId ${t.taskId} 跨页重复`).toBe(false)
          seen.add(t.taskId)
        }
        pages++
        offset += r.body.tasks.length
        if (offset >= total || r.body.tasks.length === 0) break
        expect(pages).toBeLessThanOrEqual(10) // 防死循环
      }
      expect(total).toBe(n)
      expect(seen.size).toBe(n) // 所有记录可达且不重复
      db.close()
    })
  }

  it('201 条：第 2 页只有 1 条（最早记录可达——issue 复现的核心场景）', async () => {
    const db = freshDb('i7-201.sqlite')
    const baseTs = Date.now() - 60 * 60 * 1000
    seedMany(db, 201, 1, baseTs)
    const p1 = await getList(db, '/v1/tasks?limit=200&offset=0')
    const p2 = await getList(db, '/v1/tasks?limit=200&offset=200')
    expect(p1.body.tasks.length).toBe(200)
    expect(p2.body.tasks.length).toBe(1)
    // 最早一条 = start_ts 最小 = taskId 最小（seedMany id 与 start_ts 同向递增）。
    expect(p2.body.tasks[0]!.taskId).toBe(1)
    const all = [...p1.body.tasks, ...p2.body.tasks].map(t => t.taskId)
    expect(new Set(all).size).toBe(201)
    db.close()
  })
})

describe('I7-2 相同 start_ts 稳定次序（store.ts tiebreaker）', () => {
  it('同 start_ts 多行：ORDER BY task_id DESC 确定次序，分页不重不漏', async () => {
    const db = freshDb('i7-tie.sqlite')
    const sameTs = Date.now() - 30 * 60 * 1000
    // 6 行同 start_ts（相同时间戳场景）：task_id 301~306。
    for (const id of [301, 302, 303, 304, 305, 306]) seedTask(db, id, sameTs)
    const all = queryTasks(db, { limit: 100 })
    expect(all.map(r => r.task_id)).toEqual([306, 305, 304, 303, 302, 301])
    // 分页：每页 2 条，两页拼接 = 全量、无重复（平手裁决键保证次序稳定）。
    const p1 = queryTasks(db, { limit: 2, offset: 0 })
    const p2 = queryTasks(db, { limit: 2, offset: 2 })
    const p3 = queryTasks(db, { limit: 2, offset: 4 })
    const merged = [...p1, ...p2, ...p3].map(r => r.task_id)
    expect(merged).toEqual([306, 305, 304, 303, 302, 301])
    expect(new Set(merged).size).toBe(6)
    db.close()
  })

  it('翻页期间插入新任务（更新 start_ts + 更大 id）：已读页不漂移、新页可达', async () => {
    const db = freshDb('i7-drift.sqlite')
    const baseTs = Date.now() - 60 * 60 * 1000
    // 先造 5 条（taskId 1~5，start_ts 递减：5 最新）。
    seedMany(db, 5, 1, baseTs)
    const p1 = queryTasks(db, { limit: 3, offset: 0 })
    expect(p1.map(r => r.task_id)).toEqual([5, 4, 3])
    // 轮询期间插入 2 条更新的新任务（taskId 6、7，start_ts 比 5 更新——
    // 真实形态：新任务排最前，把已读窗口往下挤）。
    seedTask(db, 6, baseTs + 60_000)
    seedTask(db, 7, baseTs + 120_000)
    // 再读第 1 页：新任务 7/6 插到最前，已读的 5 仍在（只是下移一位）。
    const p1b = queryTasks(db, { limit: 3, offset: 0 })
    expect(p1b.map(r => r.task_id)).toEqual([7, 6, 5])
    // 继续翻页：全部 7 条可达、不重复（新行只占最前，不吞中间行）。
    const seen = new Set<number>()
    for (const off of [0, 3, 6]) {
      for (const r of queryTasks(db, { limit: 3, offset: off })) seen.add(r.task_id)
    }
    expect(seen.size).toBe(7)
    db.close()
  })

  it('同 start_ts 插入新行：平手行按 task_id DESC，已读行不被挤出', async () => {
    const db = freshDb('i7-tie-drift.sqlite')
    const sameTs = Date.now() - 30 * 60 * 1000
    seedTask(db, 101, sameTs)
    seedTask(db, 102, sameTs)
    const p1 = queryTasks(db, { limit: 1, offset: 0 })
    expect(p1.map(r => r.task_id)).toEqual([102]) // task_id DESC：102 在前
    // 插入同 start_ts 的更小 id（100）：排在 102/101 之后，已读第 1 页不漂移。
    seedTask(db, 100, sameTs)
    const p1b = queryTasks(db, { limit: 1, offset: 0 })
    expect(p1b.map(r => r.task_id)).toEqual([102])
    const all = queryTasks(db, { limit: 10 })
    expect(all.map(r => r.task_id)).toEqual([102, 101, 100])
    db.close()
  })
})

describe('I7-3 v1 路由 total 与旧路径对照', () => {
  it('v1 带 total、旧路径不带；两者任务集一致（同 WHERE）', async () => {
    const db = freshDb('i7-total.sqlite')
    seedMany(db, 250, 1, Date.now() - 60 * 60 * 1000)
    const v1 = await getList(db, '/v1/tasks?limit=200')
    const old = await getList(db, '/tasks?limit=200')
    expect(v1.body.total).toBe(250)
    expect('total' in old.body).toBe(false)
    expect(v1.body.tasks.map(t => t.taskId)).toEqual(old.body.tasks.map(t => t.taskId))
    db.close()
  })
})

// ---- ② client 层：list-state 纯逻辑 ----

/** 造一条最小 ApiTaskClient（测试只关心 taskId/startTs）。 */
function mkTask(taskId: number, startTs: number): ApiTaskClient {
  return { taskId, startTs } as ApiTaskClient
}

describe('I7-4 分页推导与展示（derivePagination / fmtLoadedCount）', () => {
  it('total 存在：loaded < total → 有下一页；loaded ≥ total → 加载完毕', () => {
    const page: TasksListResponseClient = { tasks: Array.from({ length: 200 }, (_, i) => mkTask(i + 1, 0)), total: 450 }
    const p = derivePagination(page, 200)
    expect(p).toEqual({ loaded: 200, total: 450, nextOffset: 200 })
    const done = derivePagination({ tasks: Array.from({ length: 50 }, (_, i) => mkTask(i + 1, 0)), total: 250 }, 250)
    expect(done.nextOffset).toBeNull()
  })

  it('total 缺失（旧路径）：满页保守推断有下一页、缺页则完毕', () => {
    const full = derivePagination({ tasks: Array.from({ length: 200 }, (_, i) => mkTask(i + 1, 0)) }, 200)
    expect(full.total).toBeNull()
    expect(full.nextOffset).toBe(200)
    const short = derivePagination({ tasks: [mkTask(1, 0)] }, 1)
    expect(short.nextOffset).toBeNull()
  })

  it('0 条：loaded=0、total=0 → 无下一页', () => {
    const p = derivePagination({ tasks: [], total: 0 }, 0)
    expect(p.nextOffset).toBeNull()
    expect(fmtLoadedCount(0, 0)).toBe('已加载 0 / 共约 0 条')
  })

  it('文案：total 缺失只说已加载数（不谎称总量）', () => {
    expect(fmtLoadedCount(37, null)).toBe('已加载 37 条')
    expect(fmtLoadedCount(200, 450)).toBe('已加载 200 / 共约 450 条')
  })
})

describe('I7-5 乱序防护（RequestSeq 序号闸门）', () => {
  it('issue 复现：第 1 轮慢响应（3s）晚到，不覆盖第 2 轮快响应（2.1s）', () => {
    const seq = new RequestSeq()
    const id1 = seq.next() // 第 1 轮领号
    const id2 = seq.next() // 第 2 轮领号（2s 后）
    // 第 2 轮先返回（2.1s）：仍是最新 → 落地。
    expect(seq.isCurrent(id2)).toBe(true)
    // 第 1 轮后返回（3s）：已不是最新 → 丢弃（旧数据不覆盖新数据）。
    expect(seq.isCurrent(id1)).toBe(false)
  })

  it('连续领号单调递增；invalidate 后全部旧号失效', () => {
    const seq = new RequestSeq()
    const a = seq.next()
    const b = seq.next()
    expect(b).toBeGreaterThan(a)
    seq.invalidate()
    expect(seq.isCurrent(a)).toBe(false)
    expect(seq.isCurrent(b)).toBe(false)
    const c = seq.next()
    expect(seq.isCurrent(c)).toBe(true)
  })

  it('review 修复：loadMore 独立闸门——轮询领号不作废在途 loadMore（慢响应仍落地）', () => {
    // 面板形态：轮询与 loadMore 各持一个 RequestSeq。
    const pollSeq = new RequestSeq()
    const moreSeq = new RequestSeq()
    // t=0 用户点加载更多，loadMore 领号（独立闸门）。
    const lm = moreSeq.next()
    // t=2s 轮询 tick 领号（旧实现共用闸门时这里会作废 lm）。
    pollSeq.next()
    pollSeq.next() // 轮询持续进行……
    // t=2.5s loadMore 慢响应回来：独立闸门内仍是最新 → 落地（不整页丢失）。
    expect(moreSeq.isCurrent(lm)).toBe(true)
    expect(isLoadMoreCurrent(moreSeq.isCurrent(lm), 0, 0)).toBe(true)
  })

  it('review 修复：筛选切换（epoch +1 / invalidate）后在途 loadMore 响应丢弃', () => {
    const moreSeq = new RequestSeq()
    const lm = moreSeq.next()
    const clickedEpoch = 0
    // 筛选切换：cleanup 语义 = invalidate + epoch +1。
    moreSeq.invalidate()
    const epochAfterSwitch = clickedEpoch + 1
    expect(moreSeq.isCurrent(lm)).toBe(false)
    expect(isLoadMoreCurrent(moreSeq.isCurrent(lm), clickedEpoch, epochAfterSwitch)).toBe(false)
  })

  it('review 修复：并发 loadMore 只有最新一次落地（闸门去重）', () => {
    const moreSeq = new RequestSeq()
    const first = moreSeq.next()
    const second = moreSeq.next()
    expect(isLoadMoreCurrent(moreSeq.isCurrent(first), 0, 0)).toBe(false)
    expect(isLoadMoreCurrent(moreSeq.isCurrent(second), 0, 0)).toBe(true)
  })
})

describe('I7-6 过期状态机（applyListOutcome / fmtFreshnessWarning）', () => {
  it('成功 → 失败：stale 置位、保留 lastSuccessTs、failCount 累计', () => {
    let f = initialFreshness()
    f = applyListOutcome(f, { kind: 'ok', now: 1000 })
    expect(f).toEqual({ lastSuccessTs: 1000, stale: false, failedNoData: false, failCount: 0 })
    f = applyListOutcome(f, { kind: 'fail', now: 3000 })
    expect(f.stale).toBe(true)
    expect(f.lastSuccessTs).toBe(1000) // 旧数据保留（调用方不动 tasks）
    expect(f.failCount).toBe(1)
    f = applyListOutcome(f, { kind: 'fail', now: 5000 })
    expect(f.stale).toBe(true) // 状态只前进：再失败不回退
    expect(f.failCount).toBe(2)
  })

  it('首次即失败（无成功历史）：failedNoData，不谎称「显示旧数据」', () => {
    let f = initialFreshness()
    f = applyListOutcome(f, { kind: 'fail', now: 100 })
    expect(f.stale).toBe(false)
    expect(f.failedNoData).toBe(true)
    expect(f.lastSuccessTs).toBeNull()
  })

  it('离线→恢复：成功一次后 stale 清除、failCount 归零（提示自动消除）', () => {
    let f = initialFreshness()
    f = applyListOutcome(f, { kind: 'ok', now: 1000 })
    f = applyListOutcome(f, { kind: 'fail', now: 3000 })
    f = applyListOutcome(f, { kind: 'fail', now: 5000 })
    expect(f.stale).toBe(true)
    f = applyListOutcome(f, { kind: 'ok', now: 7000 })
    expect(f).toEqual({ lastSuccessTs: 7000, stale: false, failedNoData: false, failCount: 0 })
  })

  it('提示文案：过期显示上次成功时间；首次失败显示暂无数据；健康时 null', () => {
    const stale = applyListOutcome(applyListOutcome(initialFreshness(), { kind: 'ok', now: 10_000 }), { kind: 'fail', now: 13_000 })
    expect(fmtFreshnessWarning(stale, 13_000)).toContain('3 秒前')
    expect(fmtFreshnessWarning(stale, 13_000)).toContain('连续失败 1 次')
    const hourAgo = applyListOutcome(applyListOutcome(initialFreshness(), { kind: 'ok', now: 0 }), { kind: 'fail', now: 3600_000 })
    expect(fmtFreshnessWarning(hourAgo, 3600_000)).toContain('1 小时前')
    const firstFail = applyListOutcome(initialFreshness(), { kind: 'fail', now: 100 })
    expect(fmtFreshnessWarning(firstFail, 100)).toContain('暂无数据')
    expect(fmtFreshnessWarning(initialFreshness(), 100)).toBeNull()
    const healthy = applyListOutcome(initialFreshness(), { kind: 'ok', now: 100 })
    expect(fmtFreshnessWarning(healthy, 100)).toBeNull()
  })
})

describe('I7-7 合并去重（mergeTasks）', () => {
  it('轮询刷新：本页新数据在前、已加载补后，taskId 去重', () => {
    const page = [mkTask(3, 300), mkTask(2, 200)]
    const loaded = [mkTask(5, 500), mkTask(4, 400), mkTask(2, 200)] // 2 跨页重复（漂移）
    const merged = mergeTasks(page, loaded)
    expect(merged.map(t => t.taskId)).toEqual([3, 2, 5, 4])
    expect(new Set(merged.map(t => t.taskId)).size).toBe(4)
  })

  it('加载更多：已加载在前、下一页补后', () => {
    const loaded = [mkTask(5, 500), mkTask(4, 400)]
    const nextPage = [mkTask(3, 300), mkTask(2, 200)]
    expect(mergeTasks(loaded, nextPage).map(t => t.taskId)).toEqual([5, 4, 3, 2])
  })

  it('批内重复也去重（同一页响应带重复行）', () => {
    const merged = mergeTasks([mkTask(1, 100), mkTask(1, 100)], [mkTask(2, 50)])
    expect(merged.map(t => t.taskId)).toEqual([1, 2])
  })
})

describe('I7-8 筛选切换（listFilterParams）', () => {
  // 合并 main 的 issue #5 后口径：listFilterParams 委托 buildDayFilterWindow
  // （唯一换算点，与 anomaly-list 共用）——日期按本地日历构造（vitest
  // TZ=Asia/Shanghai 固定）、反向区间返回 null（调用方不发请求）、
  // 下钻锚点相符时附加 timeBy=end + status=completed。
  const NOW = new Date('2026-12-17T10:00:00+08:00').getTime()

  it('today：dayStart=今天 0 点、dayEnd=次日 0 点（日历进位）', () => {
    const p = listFilterParams('today', { start: '', end: '' }, NOW)!
    const d = new Date(NOW); d.setHours(0, 0, 0, 0)
    expect(p.get('dayStart')).toBe(String(d.getTime()))
    expect(p.get('dayEnd')).toBe(String(new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1).getTime()))
    expect(p.get('limit')).toBe(String(PAGE_SIZE))
  })

  it('week：dayStart=now-7×24h（滚动窗，与旧面板同口径）', () => {
    const p = listFilterParams('week', { start: '', end: '' }, NOW)!
    expect(p.get('dayStart')).toBe(String(NOW - 7 * 24 * 3600 * 1000))
    expect(p.get('dayEnd')).toBeNull()
  })

  it('custom：起止日期按本地日历转 ms（end 含当天 → 次日 0 点开区间）', () => {
    const p = listFilterParams('custom', { start: '2026-12-01', end: '2026-12-03' }, NOW)!
    expect(p.get('dayStart')).toBe(String(new Date(2026, 11, 1).getTime()))
    expect(p.get('dayEnd')).toBe(String(new Date(2026, 11, 4).getTime()))
  })

  it('all：无时间过滤', () => {
    const p = listFilterParams('all', { start: '', end: '' }, NOW)!
    expect(p.get('dayStart')).toBeNull()
    expect(p.get('dayEnd')).toBeNull()
  })

  it('custom 只填了 start：只有 dayStart（仅填 end 同理由 buildDayFilterWindow 覆盖）', () => {
    const p = listFilterParams('custom', { start: '2026-12-01', end: '' }, NOW)!
    expect(p.get('dayStart')).toBe(String(new Date(2026, 11, 1).getTime()))
    expect(p.get('dayEnd')).toBeNull()
  })

  it('反向区间（start > end）：返回 null——调用方不发请求 + 红字提示', () => {
    expect(listFilterParams('custom', { start: '2026-12-03', end: '2026-12-01' }, NOW)).toBeNull()
  })

  it('下钻锚点相符：附加 timeBy=end + status=completed；锚点不符不附加', () => {
    const anchor = new Date(2026, 11, 1).getTime()
    const hit = listFilterParams('custom', { start: '2026-12-01', end: '2026-12-01' }, NOW, anchor)!
    expect(hit.get('timeBy')).toBe('end')
    expect(hit.get('status')).toBe('completed')
    const miss = listFilterParams('custom', { start: '2026-12-01', end: '2026-12-03' }, NOW, new Date(2026, 11, 5).getTime())!
    expect(miss.get('timeBy')).toBeNull()
    expect(miss.get('status')).toBeNull()
  })
})
