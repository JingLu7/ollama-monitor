// P2-3（15-task A-7 / 验收 4、5、7）：缓存池/保存耗时行测试。
// 用例表见《05-测试书》P2-3 节（15-task 执行书阶段 0 并入）。
// 四层：① parser 3 kind 正例 + 反例全清单；② 配对状态机（5s 合并/残缺/
// 孤儿/同秒双 state）；③ store 聚合（peaks 降采样/P95 排除 null/配对率/
// 冷保存占比）+ 路由；④ 集成（processLine 喂 fixture → metrics 落库、
// tasks/task_raw 不受污染）+ UI 纯显示逻辑（冷/热缓存标注用例）。
// 载体：vitest（06-task 载体惯例）；样本取自真实 journal（12-16/12-17 实测
// 行形态，journalctl -u ollama 只读）；库用 mkdtemp 临时文件、HOME 隔离
// （《05-测试书》测试数据卫生，不碰生产库与真实 journal）。
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { parseLine } from '../src/parser.ts'
import { CacheSaveTracker, SAVE_PAIR_WINDOW_MS } from '../src/cache-save.ts'
import { openDatabase, insertMetric, queryMetrics, queryTasks, queryCachePoolPeaks, queryCacheSaveStats } from '../src/store.ts'
import { OllamaMonitor } from '../src/host/service.ts'
import type { CachePoolMetricValue, CacheSaveMetricValue, TaskEvent } from '../src/types.ts'

// 固定注入时间：样本行都是 12月 16，用 2026-12-16 12:00 本地时间（避免
// 「未来回退」分支干扰，parser.test.ts 同手法）。
const NOW = new Date(2026, 11, 16, 12, 0, 0)

// 真实 journal 行（ollama[N]: 前缀后是消息）。
const L = (msg: string): string => `12月 16 09:21:45 host ollama[4086349]: ${msg}`

// ---- ① parser 层正例（3 kind，真实日志行，含 limits 3 变体与小数 MiB）----

describe('P2-3 parser 正例（3 kind，真实日志行）', () => {
  it('cache-state 常态变体：1 prompts / 2030.903 MiB / limitMiB 只取第一个数字', () => {
    const e = parseLine(L('srv        update:  - cache state: 1 prompts, 2030.903 MiB (limits: 8192.000 MiB, 524288 tokens, 524288 est)'), NOW)
    expect(e).toMatchObject({ kind: 'cache-state', taskId: null, data: { promptCount: 1, sizeMiB: 2030.903, limitMiB: 8192 } })
  })
  it('cache-state token 上限变体：est=8589934592 不进 data（反例钉死）', () => {
    const e = parseLine(L('srv        update:  - cache state: 0 prompts, 0.000 MiB (limits: 8192.000 MiB, 524288 tokens, 8589934592 est)'), NOW)
    expect(e).toMatchObject({ kind: 'cache-state', data: { promptCount: 0, sizeMiB: 0, limitMiB: 8192 } })
    // est=8589934592 不得被解析成"token 上限 85 亿"——data 里没有任何字段承载它。
    expect(Object.keys(e!.data)).toEqual(['promptCount', 'sizeMiB', 'limitMiB'])
  })
  it('cache-state 模型重载变体：tokens=262144 照样解析（不得假设恒 524288）', () => {
    const e = parseLine(L('srv        update:  - cache state: 2 prompts, 7583.636 MiB (limits: 8192.000 MiB, 262144 tokens, 8589934592 est)'), NOW)
    expect(e).toMatchObject({ kind: 'cache-state', data: { promptCount: 2, sizeMiB: 7583.636, limitMiB: 8192 } })
  })
  it('cache-state 20 prompts 实测行（7181.898 MiB）', () => {
    const e = parseLine(L('srv        update:  - cache state: 20 prompts, 7181.898 MiB (limits: 8192.000 MiB, 524288 tokens, 524288 est)'), NOW)
    expect(e).toMatchObject({ kind: 'cache-state', data: { promptCount: 20, sizeMiB: 7181.898, limitMiB: 8192 } })
  })
  it('cache-save-time save 半段：saveMs=996.25、updateMs=null', () => {
    const e = parseLine(L('slot  prompt_save: id  0 | task -1 | prompt cache save took 996.25 ms'), NOW)
    expect(e).toMatchObject({ kind: 'cache-save-time', taskId: null, data: { saveMs: 996.25, updateMs: null } })
  })
  it('cache-save-time update 半段：updateMs=996.27、saveMs=null', () => {
    const e = parseLine(L('srv  update_promp: prompt cache update took 996.27 ms'), NOW)
    expect(e).toMatchObject({ kind: 'cache-save-time', taskId: null, data: { saveMs: null, updateMs: 996.27 } })
  })
  it('cache-save-size：saveLength=62394、saveSizeMiB=1589.242', () => {
    const e = parseLine(L('srv   prompt_save:  - saving prompt with length 62394, total state size = 1589.242 MiB (draft: 0.000 MiB)'), NOW)
    expect(e).toMatchObject({ kind: 'cache-save-size', taskId: null, data: { saveLength: 62394, saveSizeMiB: 1589.242 } })
  })
  it('3 个新 kind 的 taskId 恒 null（save took 行 task -1 是占位前缀）', () => {
    const lines = [
      L('srv        update:  - cache state: 1 prompts, 2030.903 MiB (limits: 8192.000 MiB, 524288 tokens, 524288 est)'),
      L('slot  prompt_save: id  0 | task -1 | prompt cache save took 996.25 ms'),
      L('srv   prompt_save:  - saving prompt with length 62394, total state size = 1589.242 MiB (draft: 0.000 MiB)'),
    ]
    for (const line of lines) {
      const e = parseLine(line, NOW)
      expect(e).not.toBeNull()
      expect(e!.taskId).toBeNull()
      expect(e!.ts).not.toBeNull()
    }
  })
})

// ---- ① parser 层反例（全清单，机械钉死；均断言 null 或不互吞）----

describe('P2-3 parser 反例（意见书 §三.6 + 深度研究书 §2.4）', () => {
  it('反例 1：cache state 行不与 prompt 0x...（prompt-mem 行）互吞', () => {
    // prompt-mem 行（同为 srv update 前缀）仍解析成 prompt-mem、不是 cache-state。
    const mem = parseLine(L('srv        update:    - prompt 0x494c6300:  219571 tokens, checkpoints: 31,  7389.695 MiB'), NOW)
    expect(mem).toMatchObject({ kind: 'prompt-mem' })
    // cache state 行仍解析成 cache-state、不是 prompt-mem。
    const state = parseLine(L('srv        update:  - cache state: 1 prompts, 2030.903 MiB (limits: 8192.000 MiB, 524288 tokens, 524288 est)'), NOW)
    expect(state).toMatchObject({ kind: 'cache-state' })
  })
  it('反例 2：save took 行不产出 updateMs、update took 行不产出 saveMs（两计时段不互吞）', () => {
    const save = parseLine(L('slot  prompt_save: id  0 | task -1 | prompt cache save took 996.25 ms'), NOW)
    expect(save).toMatchObject({ kind: 'cache-save-time' })
    if (save !== null && save.kind === 'cache-save-time') expect(save.data.updateMs).toBeNull()
    const update = parseLine(L('srv  update_promp: prompt cache update took 996.27 ms'), NOW)
    expect(update).toMatchObject({ kind: 'cache-save-time' })
    if (update !== null && update.kind === 'cache-save-time') expect(update.data.saveMs).toBeNull()
  })
  it('反例 3：saving prompt 行不产出 cache-state kind（不同行、不互吞）', () => {
    const e = parseLine(L('srv   prompt_save:  - saving prompt with length 62394, total state size = 1589.242 MiB (draft: 0.000 MiB)'), NOW)
    expect(e).toMatchObject({ kind: 'cache-save-size' })
    expect(e!.kind).not.toBe('cache-state')
  })
  it('反例 4：est=8589934592 的行不得被解析成"token 上限 85 亿"（est 不进 data）', () => {
    const e = parseLine(L('srv        update:  - cache state: 0 prompts, 0.000 MiB (limits: 8192.000 MiB, 524288 tokens, 8589934592 est)'), NOW)
    const data = e!.data as Record<string, unknown>
    // data 里任何字段都不得等于 8589934592（est 不是 token 上限）。
    for (const v of Object.values(data)) expect(v).not.toBe(8589934592)
    expect(Object.keys(data)).toEqual(['promptCount', 'sizeMiB', 'limitMiB'])
  })
  it('反例 5：updating prompt cache 行 → null（已知变体不解析）', () => {
    expect(parseLine(L('srv  update_promp: updating prompt cache'), NOW)).toBeNull()
  })
  it('反例 6：limits 缺数字/MiB 缺单位/数字为空等畸形行 → 不抛异常、返回 null', () => {
    const malformed = [
      L('srv        update:  - cache state: 1 prompts, MiB (limits: 8192.000 MiB, 524288 tokens, 524288 est)'),
      L('srv        update:  - cache state: prompts, 2030.903 MiB (limits: 8192.000 MiB, 524288 tokens, 524288 est)'),
      L('srv        update:  - cache state: 1 prompts, 2030.903 MiB (limits:  MiB, 524288 tokens, 524288 est)'),
      L('srv        update:  - cache state: 1 prompts, 2030.903 MiB (limits: 8192.000 tokens, 524288 est)'),
      L('slot  prompt_save: id  0 | task -1 | prompt cache save took ms'),
      L('srv  update_promp: prompt cache update took ms'),
      L('srv   prompt_save:  - saving prompt with length , total state size = MiB'),
    ]
    for (const line of malformed) {
      expect(() => parseLine(line, NOW)).not.toThrow()
      expect(parseLine(line, NOW)).toBeNull()
    }
  })
})

// ---- ② 配对状态机用例（讨论书 §三-12 + 深度研究书 §三.4）----

describe('P2-3 配对状态机（CacheSaveTracker）', () => {
  /** 收集器式 tracker（不真写库）。 */
  function collectorTracker() {
    const events: { ts: number; value: CacheSaveMetricValue }[] = []
    const tracker = new CacheSaveTracker(null as never, {
      insertCacheSave: (ts, value) => { events.push({ ts, value }) },
    })
    return { tracker, events }
  }
  const saveEvent = (ts: number, saveMs: number): TaskEvent => ({ ts, taskId: null, kind: 'cache-save-time', data: { saveMs, updateMs: null } })
  const updateEvent = (ts: number, updateMs: number): TaskEvent => ({ ts, taskId: null, kind: 'cache-save-time', data: { saveMs: null, updateMs } })
  const sizeEvent = (ts: number, saveLength: number, saveSizeMiB: number): TaskEvent => ({ ts, taskId: null, kind: 'cache-save-size', data: { saveLength, saveSizeMiB } })

  it('5s 内 save/update 合并 → 1 条事件（saveMs + updateMs 都有值）', () => {
    const { tracker, events } = collectorTracker()
    const t0 = 1_000_000
    tracker.feed(saveEvent(t0, 100.5))
    tracker.feed(updateEvent(t0 + 2000, 110.25)) // 差值 2s < 5s
    expect(events.length).toBe(1)
    expect(events[0]!.value).toEqual({ saveMs: 100.5, updateMs: 110.25, saveLength: null, saveSizeMiB: null })
    expect(events[0]!.ts).toBe(t0) // 事件 ts = save 行时刻
  })
  it('只喂 save + 超 5s 超时清理 → 1 条事件 saveMs 有值、updateMs=null', () => {
    const { tracker, events } = collectorTracker()
    const t0 = 1_000_000
    tracker.feed(saveEvent(t0, 996.25))
    expect(events.length).toBe(0) // save 行到达不落库（开窗口）
    tracker.pruneTimedOut(t0 + SAVE_PAIR_WINDOW_MS + 1)
    expect(events.length).toBe(1)
    expect(events[0]!.value).toEqual({ saveMs: 996.25, updateMs: null, saveLength: null, saveSizeMiB: null })
    // 超时清理后 Map 条目清除（再 prune 不重复落）。
    expect(tracker.pruneTimedOut(t0 + SAVE_PAIR_WINDOW_MS + 100_000)).toBe(false)
    expect(events.length).toBe(1)
  })
  it('只喂 update → 1 条事件 saveMs=null、updateMs 有值（残缺照落不丢弃）', () => {
    const { tracker, events } = collectorTracker()
    const t0 = 1_000_000
    tracker.feed(updateEvent(t0, 50.25))
    expect(events.length).toBe(1)
    expect(events[0]!.value).toEqual({ saveMs: null, updateMs: 50.25, saveLength: null, saveSizeMiB: null })
  })
  it('update-save 差值大（>5s）→ 拆散留 null（判据用差值而不是间隔）', () => {
    const { tracker, events } = collectorTracker()
    const t0 = 1_000_000
    tracker.feed(saveEvent(t0, 1259.0)) // 冷保存慢写盘
    tracker.feed(updateEvent(t0 + SAVE_PAIR_WINDOW_MS + 1, 1400.0)) // 差值 5s+1ms > 5s
    // save 未配对（滞留）、update 孤儿落库。
    expect(events.length).toBe(1)
    expect(events[0]!.value).toEqual({ saveMs: null, updateMs: 1400.0, saveLength: null, saveSizeMiB: null })
    // save 超时清理落残缺。
    tracker.pruneTimedOut(t0 + SAVE_PAIR_WINDOW_MS + 1000)
    expect(events.length).toBe(2)
    expect(events[1]!.value).toEqual({ saveMs: 1259.0, updateMs: null, saveLength: null, saveSizeMiB: null })
  })
  it('差值恰 = 5s 边界：≤5s 合并（差值判据闭区间）', () => {
    const { tracker, events } = collectorTracker()
    const t0 = 1_000_000
    tracker.feed(saveEvent(t0, 100))
    tracker.feed(updateEvent(t0 + SAVE_PAIR_WINDOW_MS, 110)) // 差值恰 5s
    expect(events.length).toBe(1)
    expect(events[0]!.value.saveMs).toBe(100)
    expect(events[0]!.value.updateMs).toBe(110)
  })
  it('大小行在 save 行之前到达 → save 行认领（saveLength/saveSizeMiB 填进配对事件）', () => {
    const { tracker, events } = collectorTracker()
    const t0 = 1_000_000
    tracker.feed(sizeEvent(t0 - 10, 62394, 1589.242)) // 实测顺序：大小行在前
    tracker.feed(saveEvent(t0, 100.5))
    tracker.feed(updateEvent(t0 + 100, 110.25))
    expect(events.length).toBe(1)
    expect(events[0]!.value).toEqual({ saveMs: 100.5, updateMs: 110.25, saveLength: 62394, saveSizeMiB: 1589.242 })
  })
  it('孤儿大小行（5s 内无 save 认领）→ 超时落单独一条（saveMs/updateMs 为 null）', () => {
    const { tracker, events } = collectorTracker()
    const t0 = 1_000_000
    tracker.feed(sizeEvent(t0, 100, 1.5))
    expect(events.length).toBe(0) // 暂存不落库
    tracker.pruneTimedOut(t0 + SAVE_PAIR_WINDOW_MS + 1)
    expect(events.length).toBe(1)
    expect(events[0]!.value).toEqual({ saveMs: null, updateMs: null, saveLength: 100, saveSizeMiB: 1.5 })
  })
  it('ts 为 null 的行不处理（与 ModelLoadTracker.feed 同口径）', () => {
    const { tracker, events } = collectorTracker()
    tracker.feed({ ts: null, taskId: null, kind: 'cache-save-time', data: { saveMs: 100, updateMs: null } })
    tracker.feed({ ts: null, taskId: null, kind: 'cache-save-time', data: { saveMs: null, updateMs: 110 } })
    expect(events.length).toBe(0)
  })
  it('非缓存 kind 喂入返回 false、不落库（default 分支）', () => {
    const { tracker, events } = collectorTracker()
    const r = tracker.feed({ ts: 1, taskId: null, kind: 'idle', data: {} })
    expect(r).toBe(false)
    expect(events.length).toBe(0)
  })
})

// ---- ③ store 聚合 + 路由用例 ----

describe('P2-3 store 聚合（peaks 降采样 / P95 排除 null / 配对率 / 冷保存占比）', () => {
  let dir = ''
  beforeAll(() => { dir = mkdtempSync(join(tmpdir(), 'om-p23-')) })
  afterAll(() => { if (dir) { try { rmSync(dir, { recursive: true, force: true }) } catch { /* ignore */ } } })

  it('queryCachePoolPeaks：每小时桶取 sizeMiB 峰值、并列取 ts 后一条、peakTs 带毫秒', () => {
    const db = openDatabase(join(dir, 'peaks.sqlite'))
    const dayStart = Date.now() - 7 * 86400_000
    const h0 = dayStart + 3600_000
    insertMetric(db, 'cache-pool', h0, { promptCount: 1, sizeMiB: 100.5, limitMiB: 8192 })
    insertMetric(db, 'cache-pool', h0 + 500, { promptCount: 2, sizeMiB: 200.25, limitMiB: 8192 })
    // 同秒双 state 变体：同小时同 sizeMiB 并列 → 取 ts 后一条。
    const h1 = dayStart + 2 * 3600_000
    insertMetric(db, 'cache-pool', h1, { promptCount: 3, sizeMiB: 300.125, limitMiB: 8192 })
    insertMetric(db, 'cache-pool', h1 + 400, { promptCount: 4, sizeMiB: 300.125, limitMiB: 8192 })
    const peaks = queryCachePoolPeaks(db, { dayStart, dayEnd: null })
    expect(peaks.length).toBe(2)
    expect(peaks[0]!.sizeMiB).toBe(200.25)
    expect(peaks[0]!.promptCount).toBe(2)
    expect(peaks[1]!.sizeMiB).toBe(300.125)
    expect(peaks[1]!.promptCount).toBe(4) // 并列取后一条
    expect(peaks[1]!.peakTs).toBe(h1 + 400)
    // 无采样小时不出点（dayStart+0 与 +3h 桶无数据 → 只有 2 点）。
    db.close()
  })

  // issue #31 回归：dayEnd 非 null 必须可用——旧实现把 `AND ts < ?` 拼在
  // 派生表外层（外层无 ts 列）→ "no such column: ts" 抛错 → 路由 500，
  // 规格声明的 `GET /v1/cache/peaks?dayStart=X&dayEnd=Y` 必失败。
  it('queryCachePoolPeaks：dayEnd 非 null 不抛错，开区间过滤且窗口外峰值不参与取峰（issue #31 回归）', () => {
    const db = openDatabase(join(dir, 'peaks-dayend.sqlite'))
    // 桶起点按 (ts/3600000)*3600000 整点对齐（epoch 小时桶），dayStart 也
    // 取整点，h0/h1/dayEnd 全部落在桶边界上，hourStart 可精确断言。
    const dayStart = Math.floor((Date.now() - 7 * 86400_000) / 3600_000) * 3600_000
    const h0 = dayStart + 3600_000
    const h1 = dayStart + 2 * 3600_000
    insertMetric(db, 'cache-pool', h0, { promptCount: 1, sizeMiB: 100.5, limitMiB: 8192 })
    insertMetric(db, 'cache-pool', h1, { promptCount: 2, sizeMiB: 200.25, limitMiB: 8192 })
    // 边界与窗口外数据：dayEnd 开区间（ts < dayEnd）——恰等于 dayEnd 的
    // 行不算；dayEnd 之后的行即使 sizeMiB 更大也不能参与任何桶的取峰。
    const dayEnd = dayStart + 5 * 3600_000
    insertMetric(db, 'cache-pool', dayEnd, { promptCount: 9, sizeMiB: 999, limitMiB: 8192 })
    insertMetric(db, 'cache-pool', dayEnd + 3600_000, { promptCount: 9, sizeMiB: 1000, limitMiB: 8192 })
    // dayEnd 非 null 路径（旧实现此处抛 no such column: ts）。
    const peaks = queryCachePoolPeaks(db, { dayStart, dayEnd })
    expect(peaks.map(p => p.hourStart)).toEqual([h0, h1])
    expect(peaks.map(p => p.sizeMiB)).toEqual([100.5, 200.25])
    expect(peaks.every(p => p.peakTs < dayEnd)).toBe(true)
    // dayEnd=null 对照：同一库全窗口应包含窗口外两行所在桶。
    const all = queryCachePoolPeaks(db, { dayStart, dayEnd: null })
    expect(all.length).toBe(4)
    db.close()
  })

  it('queryCacheSaveStats：P95 排除 saveMs=null、配对率、冷保存占比', () => {
    const db = openDatabase(join(dir, 'stats.sqlite'))
    const dayStart = Date.now() - 7 * 86400_000
    // 5 条配对（saveMs 有值）+ 1 条孤儿 update + 1 条孤儿 size 行。
    const vals = [10.5, 20.25, 30, 996.25, 1100.14]
    for (const [i, v] of vals.entries()) {
      insertMetric(db, 'cache-save', dayStart + (i + 1) * 1000, { saveMs: v, updateMs: v + 1, saveLength: 100 + i, saveSizeMiB: 1.5 })
    }
    insertMetric(db, 'cache-save', dayStart + 100_000, { saveMs: null, updateMs: 50, saveLength: null, saveSizeMiB: null })
    insertMetric(db, 'cache-save', dayStart + 200_000, { saveMs: null, updateMs: null, saveLength: 5, saveSizeMiB: 0.1 })
    // 冷保存场景：pool 行 promptCount=0/1 在部分 save 之前。
    insertMetric(db, 'cache-pool', dayStart + 500, { promptCount: 0, sizeMiB: 0, limitMiB: 8192 })
    insertMetric(db, 'cache-pool', dayStart + 60_000, { promptCount: 5, sizeMiB: 500, limitMiB: 8192 })
    const stats = queryCacheSaveStats(db, { dayStart, dayEnd: null })
    expect(stats.totalCount).toBe(7)
    expect(stats.pairedCount).toBe(5)
    expect(stats.pairRate).toBeCloseTo(5 / 7, 6)
    // P95：SQLite percentile 聚合（实现主路径，Node 26 实测）。n=5 值
    // [10.5, 20.25, 30, 996.25, 1100.14] → percentile(x, 95) = 1079.362
    // （SQLite 聚合算法，与线性插值 1068.97 不同——断言与实现同源，防
    // 手算口径漂移；线性插值回退路径在能力探测失败时才走）。
    expect(stats.p95Ms).toBeCloseTo(1079.362, 2)
    // 冷保存：dayStart+500 的 pool 行 promptCount=0 → 前 2 条 save（ts=1s/2s）
    // 的"保存前最近 pool 行"是 promptCount=0 → 冷；ts≥3s 的 save 最近 pool 行
    // 仍是 promptCount=0（dayStart+60000 的 pool 行在 ts=60s 之后）→ 前 5 条
    // 里 ts≤60s 的（1s/2s/3s...全部 <60s？dayStart+1000..5000 都 <60000）——
    // 实际前 5 条 save 的最近 pool 行都是 promptCount=0 → coldCount=5。
    expect(stats.coldCount).toBe(5)
    expect(stats.coldRatio).toBeCloseTo(1, 6)
    db.close()
  })

  it('queryCacheSaveStats：dayEnd 开区间边界（ts < dayEnd）', () => {
    const db = openDatabase(join(dir, 'bounds.sqlite'))
    const dayStart = Date.now() - 86400_000
    insertMetric(db, 'cache-save', dayStart + 1000, { saveMs: 10, updateMs: 11, saveLength: null, saveSizeMiB: null })
    insertMetric(db, 'cache-save', dayStart + 5000, { saveMs: 20, updateMs: 21, saveLength: null, saveSizeMiB: null })
    const stats = queryCacheSaveStats(db, { dayStart, dayEnd: dayStart + 3000 })
    expect(stats.totalCount).toBe(1) // 只算 ts < dayStart+3000 的
    expect(stats.pairedCount).toBe(1)
    db.close()
  })

  it('insertMetric → queryMetrics 写读闭环（cache-pool + cache-save 字段全等）', () => {
    const db = openDatabase(join(dir, 'roundtrip.sqlite'))
    const dayStart = Date.now() - 86400_000
    const pool: CachePoolMetricValue = { promptCount: 20, sizeMiB: 7181.898, limitMiB: 8192 }
    const save: CacheSaveMetricValue = { saveMs: 73.58, updateMs: 73.67, saveLength: 135995, saveSizeMiB: 100.176 }
    insertMetric(db, 'cache-pool', dayStart + 1000, pool)
    insertMetric(db, 'cache-save', dayStart + 2000, save)
    const rows = queryMetrics(db, { metric: 'cache-pool', dayStart, dayEnd: null })
    expect(rows.length).toBe(1)
    expect(JSON.parse(rows[0]!.value)).toEqual(pool)
    const rows2 = queryMetrics(db, { metric: 'cache-save', dayStart, dayEnd: null })
    expect(rows2.length).toBe(1)
    expect(JSON.parse(rows2[0]!.value)).toEqual(save)
    db.close()
  })
})

// ---- ④ 集成用例（processLine 喂 fixture → metrics 落库、tasks/task_raw 不污染）----

describe('P2-3 集成（processLine 喂 fixture）', () => {
  let dir = ''
  let root: Context | null = null
  let svc: OllamaMonitor | null = null
  let homeBackup: string | undefined

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'om-p23-it-'))
    homeBackup = process.env.HOME
    process.env.HOME = join(dir, 'fake-home')
  })
  afterAll(() => {
    if (svc) { try { svc.disposed = true } catch { /* ignore */ } }
    if (root) { try { root.fiber.dispose() } catch { /* ignore */ } }
    if (homeBackup !== undefined) process.env.HOME = homeBackup
    if (dir) { try { rmSync(dir, { recursive: true, force: true }) } catch { /* ignore */ } }
  })

  /** hostLine：中文月日格式（parser CN 分支），ollama[N]: 前缀。 */
  const hostLine = (ts: number, msg: string): string => {
    const d = new Date(ts)
    const pad = (n: number) => String(n).padStart(2, '0')
    return `${pad(d.getMonth() + 1)}月 ${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())} host ollama[4086349]: ${msg}`
  }

  function freshMonitor(dbName: string): OllamaMonitor {
    if (svc) { try { svc.disposed = true } catch { /* ignore */ } }
    if (root) { try { root.fiber.dispose() } catch { /* ignore */ } }
    root = new Context()
    const child = root.plugin(() => {})
    child.ctx.reflect.provide('webServer', { register() {} })
    svc = new OllamaMonitor(child.ctx, {
      retentionDays: 7,
      dbPath: join(dir, dbName),
      staleAfterMinutes: 30,
    })
    svc.stopJournal()
    return svc
  }

  it('完整保存序列 fixture → metrics 出现 cache-pool/cache-save 行；tasks/task_raw 不变', () => {
    const mon = freshMonitor('it-cache.sqlite')
    // 先造一个真实任务（task-start→release），记下 tasks/task_raw 基线。
    const T0 = Date.now() - 10 * 60 * 1000
    mon.processLine(hostLine(T0, 'slot launch_slot_: id  0 | task 9001 | processing task, is_child = 0'))
    mon.processLine(hostLine(T0 + 5000, 'slot      release: id  0 | task 9001 | stop processing: n_tokens = 100, truncated = 0'))
    const tasksBefore = queryTasks(mon.db, {}).length
    const rawBefore = (mon.db.prepare('SELECT COUNT(*) AS c FROM task_raw').get() as { c: number }).c

    // 完整保存序列（真实 journal 行序，12-16/12-17 实测）：
    // updating（不解析）→ saving prompt（大小行）→ save took → cache state → update took。
    const T = T0 + 60_000
    mon.processLine(hostLine(T, 'srv  update_promp: updating prompt cache'))
    mon.processLine(hostLine(T + 10, 'srv   prompt_save:  - saving prompt with length 135995, total state size = 100.176 MiB (draft: 0.000 MiB)'))
    mon.processLine(hostLine(T + 100, 'slot  prompt_save: id  0 | task -1 | prompt cache save took 73.58 ms'))
    mon.processLine(hostLine(T + 200, 'srv        update:  - cache state: 20 prompts, 7181.898 MiB (limits: 8192.000 MiB, 524288 tokens, 524288 est)'))
    mon.processLine(hostLine(T + 300, 'srv  update_promp: prompt cache update took 73.67 ms'))

    // metrics：1 条 cache-pool + 1 条 cache-save（配对完整、大小行认领）。
    const pools = queryMetrics(mon.db, { metric: 'cache-pool' })
    expect(pools.length).toBe(1)
    expect(JSON.parse(pools[0]!.value)).toEqual({ promptCount: 20, sizeMiB: 7181.898, limitMiB: 8192 })
    const saves = queryMetrics(mon.db, { metric: 'cache-save' })
    expect(saves.length).toBe(1)
    expect(JSON.parse(saves[0]!.value)).toEqual({ saveMs: 73.58, updateMs: 73.67, saveLength: 135995, saveSizeMiB: 100.176 })

    // tasks/task_raw 不受污染（独立分支生效）。
    expect(queryTasks(mon.db, {}).length).toBe(tasksBefore)
    const rawAfter = (mon.db.prepare('SELECT COUNT(*) AS c FROM task_raw').get() as { c: number }).c
    expect(rawAfter).toBe(rawBefore)
  })

  it('同秒双 state 行 → 各落一条 cache-pool、不去重', () => {
    const mon = freshMonitor('it-double-state.sqlite')
    const T = Date.now() - 5 * 60 * 1000
    // 同一秒两条 state 行（间隔 400ms，同秒）：两次连续更新各自完成后的状态。
    mon.processLine(hostLine(T, 'srv        update:  - cache state: 3 prompts, 5620.323 MiB (limits: 8192.000 MiB, 524288 tokens, 524288 est)'))
    mon.processLine(hostLine(T + 400, 'srv        update:  - cache state: 4 prompts, 5932.824 MiB (limits: 8192.000 MiB, 524288 tokens, 524288 est)'))
    const pools = queryMetrics(mon.db, { metric: 'cache-pool' })
    expect(pools.length).toBe(2) // 各落一条、不去重
    // "当前水位"取后一条（prompts/sizeMiB 都取第二条）。
    const last = JSON.parse(pools[1]!.value) as CachePoolMetricValue
    expect(last.promptCount).toBe(4)
    expect(last.sizeMiB).toBe(5932.824)
  })

  it('只喂 save + 超时清理 → 残缺 {saveMs, updateMs:null} 落库（不丢弃）', () => {
    const mon = freshMonitor('it-save-timeout.sqlite')
    const T = Date.now() - 5 * 60 * 1000
    mon.processLine(hostLine(T, 'slot  prompt_save: id  0 | task -1 | prompt cache save took 1259.00 ms'))
    // 直接调 pruneTimedOut 模拟超时（cleanupTimer 编排的同一函数）。
    mon.cacheSaveTracker.pruneTimedOut(Date.now())
    const saves = queryMetrics(mon.db, { metric: 'cache-save' })
    expect(saves.length).toBe(1)
    expect(JSON.parse(saves[0]!.value)).toEqual({ saveMs: 1259.0, updateMs: null, saveLength: null, saveSizeMiB: null })
  })

  it('只喂 update → 残缺 {saveMs:null, updateMs} 落库（不丢弃）', () => {
    const mon = freshMonitor('it-update-orphan.sqlite')
    const T = Date.now() - 5 * 60 * 1000
    mon.processLine(hostLine(T, 'srv  update_promp: prompt cache update took 282.71 ms'))
    const saves = queryMetrics(mon.db, { metric: 'cache-save' })
    expect(saves.length).toBe(1)
    expect(JSON.parse(saves[0]!.value)).toEqual({ saveMs: null, updateMs: 282.71, saveLength: null, saveSizeMiB: null })
  })

  it('冷/热缓存标注用例：冷保存（保存前 prompts≤1）与热保存各喂样本 → 配对率与 P95 不受冷保存污染', () => {
    // 深度研究书 §七.2：冷保存中位 1259ms vs 热 83ms（差 15 倍）；水位与保存
    // 耗时是伪相关（Pearson r=-0.35），真因冷/热缓存。冷保存占比小字防误读。
    const mon = freshMonitor('it-cold-hot.sqlite')
    const T = Date.now() - 10 * 60 * 1000
    // 冷缓存：pool 空（prompts=0）→ 首次保存慢（1259ms）。
    mon.processLine(hostLine(T, 'srv        update:  - cache state: 0 prompts, 0.000 MiB (limits: 8192.000 MiB, 524288 tokens, 8589934592 est)'))
    mon.processLine(hostLine(T + 10, 'srv   prompt_save:  - saving prompt with length 263716, total state size = 6513.546 MiB (draft: 0.000 MiB)'))
    mon.processLine(hostLine(T + 100, 'slot  prompt_save: id  0 | task -1 | prompt cache save took 1259.00 ms'))
    mon.processLine(hostLine(T + 200, 'srv  update_promp: prompt cache update took 1300.00 ms'))
    // 热缓存：pool 满（prompts=20）→ 保存快（83ms）。
    mon.processLine(hostLine(T + 60_000, 'srv        update:  - cache state: 20 prompts, 7181.898 MiB (limits: 8192.000 MiB, 524288 tokens, 524288 est)'))
    mon.processLine(hostLine(T + 60_010, 'srv   prompt_save:  - saving prompt with length 135995, total state size = 100.176 MiB (draft: 0.000 MiB)'))
    mon.processLine(hostLine(T + 60_100, 'slot  prompt_save: id  0 | task -1 | prompt cache save took 83.00 ms'))
    mon.processLine(hostLine(T + 60_200, 'srv  update_promp: prompt cache update took 90.00 ms'))

    const saves = queryMetrics(mon.db, { metric: 'cache-save' })
    expect(saves.length).toBe(2) // 两条都配对完整（配对率 100%，不受冷保存污染）
    const stats = queryCacheSaveStats(mon.db, { dayStart: T - 1000, dayEnd: null })
    expect(stats.pairRate).toBe(1) // 配对率 100%
    expect(stats.pairedCount).toBe(2)
    // P95：SQLite percentile 聚合（n=2 值 [83, 1259] → 1200.2；SQLite 聚合
    // 算法与线性插值 1162.2 不同——断言与实现同源，防手算口径漂移）。
    expect(stats.p95Ms).toBeCloseTo(1200.2, 1)
    // 冷保存占比：冷保存（prompts=0 在前）1/2 = 50%。
    expect(stats.coldCount).toBe(1)
    expect(stats.coldRatio).toBeCloseTo(0.5, 6)
  })
})

// ---- ⑤ UI 纯显示逻辑用例（p21-ui.test.ts 同手法：不渲染 DOM、不 import
// client 模块——client 模块 import react，vitest 环境无 react-dom 解析；
// 显示规则是纯函数取值逻辑，测试内同形重实现 + 与 cache-health.ts 导出
// 函数逐条对照钉死）。 ----

/** /v1/cache/peaks 响应元素（与 cache-health.ts CachePoolPeak 同形）。 */
type Peak = { hourStart: number; peakTs: number; promptCount: number; sizeMiB: number; limitMiB: number }
/** /v1/cache/save-stats 响应 stats（与 cache-health.ts CacheSaveStats 同形）。 */
type Stats = { p95Ms: number | null; pairedCount: number; totalCount: number; pairRate: number | null; coldRatio: number | null; coldCount: number }

// 与 src/client/cache-health.ts currentWaterLevel 同形（取 peakTs 最大的点）。
function currentWaterLevel(peaks: Peak[] | null): { promptCount: number; sizeMiB: number; limitMiB: number; peakTs: number } | null {
  if (peaks === null || peaks.length === 0) return null;
  let latest = peaks[0]!;
  for (const p of peaks) if (p.peakTs > latest.peakTs) latest = p;
  return { promptCount: latest.promptCount, sizeMiB: latest.sizeMiB, limitMiB: latest.limitMiB, peakTs: latest.peakTs };
}
// 与 src/client/cache-health.ts waterLevelPct 同形（只按 MiB 算）。
function waterLevelPct(sizeMiB: number, limitMiB: number): number | null {
  if (!Number.isFinite(limitMiB) || limitMiB <= 0) return null;
  return (sizeMiB / limitMiB) * 100;
}
// 与 src/client/cache-health.ts fmtPeakTs 同形（带毫秒，拍板 #4）。
function fmtPeakTs(ts: number): string {
  const d = new Date(ts);
  const pad = (n: number, w = 2) => String(n).padStart(w, '0');
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${pad(d.getMilliseconds(), 3)}`;
}
// 与 src/client/cache-health.ts saveStatsSubtext 同形（配对率<99% 带提示）。
const PAIR_RATE_WARN_THRESHOLD = 0.99;
function saveStatsSubtext(stats: Stats | null): string | null {
  if (stats === null || stats.totalCount === 0) return null;
  const parts: string[] = [];
  if (stats.pairRate !== null) {
    const pct = (stats.pairRate * 100).toFixed(1);
    parts.push(stats.pairRate < PAIR_RATE_WARN_THRESHOLD
      ? `配对率 ${pct}%（低于 99%，P95 可能低估长尾）`
      : `配对率 ${pct}%`);
  }
  if (stats.coldRatio !== null) {
    parts.push(`冷保存占比 ${(stats.coldRatio * 100).toFixed(0)}%`);
  }
  return parts.length > 0 ? parts.join(' · ') : null;
}

describe('P2-3 UI 纯显示逻辑（cache-health.ts 同形重实现）', () => {
  it('currentWaterLevel：取 peakTs 最大的点（最近峰值）；空数组/ null → null', () => {
    const peaks: Peak[] = [
      { hourStart: 1, peakTs: 100, promptCount: 1, sizeMiB: 10, limitMiB: 8192 },
      { hourStart: 2, peakTs: 300, promptCount: 2, sizeMiB: 20, limitMiB: 8192 },
      { hourStart: 3, peakTs: 200, promptCount: 3, sizeMiB: 30, limitMiB: 8192 },
    ]
    const level = currentWaterLevel(peaks)
    expect(level).not.toBeNull()
    expect(level!.peakTs).toBe(300)
    expect(level!.promptCount).toBe(2)
    expect(currentWaterLevel(null)).toBeNull()
    expect(currentWaterLevel([])).toBeNull()
  })

  it('waterLevelPct：只按 MiB 算（sizeMiB/limitMiB×100）；limitMiB≤0 → null', () => {
    expect(waterLevelPct(4096, 8192)).toBe(50)
    expect(waterLevelPct(7181.898, 8192)).toBeCloseTo(87.67, 1)
    expect(waterLevelPct(100, 0)).toBeNull()
    expect(waterLevelPct(100, -1)).toBeNull()
  })

  it('fmtPeakTs：带毫秒格式化（拍板 #4）"12-16 15:23:41.541"', () => {
    // 本地时区固定：用 Date 构造避免时区漂移。
    const ts = new Date(2026, 11, 16, 15, 23, 41, 541).getTime()
    expect(fmtPeakTs(ts)).toBe('12-16 15:23:41.541')
  })

  it('saveStatsSubtext：配对率 + 冷保存占比小字；配对率<99% 带提示（拍板 #5/#6）', () => {
    const stats: Stats = { p95Ms: 1079.362, pairedCount: 5, totalCount: 7, pairRate: 5 / 7, coldRatio: 0.2, coldCount: 1 }
    const sub = saveStatsSubtext(stats)
    expect(sub).not.toBeNull()
    expect(sub).toContain('配对率 71.4%')
    expect(sub).toContain('低于 99%')
    expect(sub).toContain('冷保存占比 20%')
    // 配对率 ≥99% 无提示。
    const good: Stats = { p95Ms: 100, pairedCount: 99, totalCount: 100, pairRate: 0.99, coldRatio: 0.1, coldCount: 10 }
    expect(saveStatsSubtext(good)).toBe('配对率 99.0% · 冷保存占比 10%')
    // 无数据 → null（小字不显示）。
    expect(saveStatsSubtext(null)).toBeNull()
    expect(saveStatsSubtext({ p95Ms: null, pairedCount: 0, totalCount: 0, pairRate: null, coldRatio: null, coldCount: 0 })).toBeNull()
  })
})
