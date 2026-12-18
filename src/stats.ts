/**
 * 统计计算（07-task A-2，执行书 §二）：迁自 store.js:294-349 四函数
 * （computeStats/dayStartOf/emptyStats/accumulate）。模块边界 3「SQL 集中」：
 * computeStats 的 SQL 跟函数走，留 stats.ts 是《04-开发规格书》目录树既定。
 * 签名不变（`computeStats(db, { retentionMs })`）。P0-2 stale 排除语义固化：
 * `status = 'completed'` 过滤（未来新增状态不会漏排除）。
 *
 * P1-4（10-task A-4）：新增 queryByEndpoint / querySlowTasks 两个聚合查询
 * （《06》二 by-endpoint / slow）。分位数算法见 percentileOf 注释（能力探测
 * + 内存回退，兼容 Node 22/26 双垫片）。
 */
import type { DatabaseSync, SQLInputValue } from 'node:sqlite'
import type { DayStats, StatsRow, EndpointStatsGroup, SlowTask, SlotStats } from './types.ts'

/** Compute daily stats from the tasks table. */
export function computeStats(db: DatabaseSync, { retentionMs }: { retentionMs: number }): { today: DayStats; days: (DayStats & { dayStart: number })[]; bySlot: SlotStats[] } {
  const cutoff = Date.now() - retentionMs
  // P0-2: 统计显式排除 stale 任务。用 `status = 'completed'` 而非 `!= 'stale'`——
  // 未来新增状态不会漏排除（讨论书 §3.1 第 5 条、意见书 §2.5）。
  // 与 `end_ts IS NOT NULL` 叠加：stale 有 endTs 但不计入统计。
  const rows = db.prepare(`
    SELECT start_ts, end_ts, prompt_tokens, decode_tokens, total_tokens,
           cache_hit, cache_n_past, truncated, slot_id
    FROM tasks
    WHERE status = 'completed' AND end_ts IS NOT NULL AND end_ts >= ?
  `).all(cutoff) as StatsRow[]

  const todayStart = new Date(); todayStart.setHours(0, 0, 0, 0)
  const todayTs = todayStart.getTime()

  const today = emptyStats()
  const days = new Map()

  for (const row of rows) {
    const dayStart = dayStartOf(row.end_ts)
    const isToday = dayStart === todayTs

    if (isToday) accumulate(today, row)

    let day = days.get(dayStart)
    if (day === undefined) { day = emptyStats(); days.set(dayStart, day) }
    accumulate(day, row)
  }

  const dayList = [...days.entries()]
    .map(([dayStart, stats]) => ({ dayStart, ...stats }))
    .sort((a, b) => b.dayStart - a.dayStart)

  // P2-1（13-task A-4）：bySlot 聚合——同一批 rows（与 today/days 完全同
  // WHERE：保留期内已完成、排除 stale），按 slot_id 分组。NULL slot_id 归入
  // slotId=null 组（不丢任务；《06》bySlot 字段定义）。
  return { today, days: dayList, bySlot: computeBySlot(rows) }
}

function dayStartOf(ts: number | null): number {
  const d = new Date(ts ?? 0)
  d.setHours(0, 0, 0, 0)
  return d.getTime()
}

function emptyStats(): DayStats {
  return { taskCount: 0, promptTokens: 0, outputTokens: 0, cacheHits: 0, cacheMisses: 0, cacheReadTokens: 0, totalTokens: 0, truncated: 0 }
}

function accumulate(stats: DayStats, row: StatsRow): void {
  stats.taskCount += 1
  stats.promptTokens += row.prompt_tokens ?? 0
  stats.outputTokens += row.decode_tokens ?? 0
  stats.totalTokens += row.total_tokens ?? 0
  if (row.cache_hit === 1) { stats.cacheHits += 1; stats.cacheReadTokens += row.cache_n_past ?? 0 }
  else if (row.cache_hit === 0) { stats.cacheMisses += 1 }
  if (row.truncated === 1) stats.truncated += 1
}

/**
 * P2-1（13-task A-4，《06》bySlot 字段定义 8 字段写死）：按 slot 分组的缓存
 * 命中率聚合——**独立纯函数**（意见书 §三.1 最低成本形态：TS 迁移时整体搬运），
 * 输入是 computeStats 同一批 rows（同 WHERE：保留期内已完成、排除 stale、
 * 运行中不计入），口径三条与 DB-6/《06》一致：
 * - 任务级命中率 = cacheHits / (cacheHits + cacheMisses)，cache_hit=null 两边
 *   不计（taskCount 含 NULL 任务——它是"该 slot 已完成任务数"，见《06》字段表）；
 * - token 级命中率 = cacheReadTokens / promptTokens（cacheReadTokens 只累计
 *   命中任务的 cache_n_past，与 today 口径同）；
 * - 分母为 0 时率为 null（不抛 0 除）。
 * 分组键 slot_id 可空（NULL 归入 slotId=null 组，不丢任务）。输出按 slotId
 * 升序（null 组排最后），UI 直接渲染。
 * 注：当前 NUM_PARALLEL=1 下数组只有一行 slot 0（已知数据形态不是缺陷，
 * 《06》bySlot 字段定义「当前数据形态说明」）；bySlot 不挂验收（拍板 #3）。
 */
export function computeBySlot(rows: StatsRow[]): SlotStats[] {
  const groups = new Map<number | null, SlotStats>()
  for (const row of rows) {
    let g = groups.get(row.slot_id)
    if (g === undefined) {
      g = {
        slotId: row.slot_id, taskCount: 0, cacheHits: 0, cacheMisses: 0, cacheHitRate: null,
        promptTokens: 0, cacheReadTokens: 0, tokenCacheHitRate: null,
      }
      groups.set(row.slot_id, g)
    }
    g.taskCount += 1
    g.promptTokens += row.prompt_tokens ?? 0
    if (row.cache_hit === 1) { g.cacheHits += 1; g.cacheReadTokens += row.cache_n_past ?? 0 }
    else if (row.cache_hit === 0) { g.cacheMisses += 1 }
  }
  const out: SlotStats[] = []
  for (const g of groups.values()) {
    const denom = g.cacheHits + g.cacheMisses
    out.push({
      slotId: g.slotId,
      taskCount: g.taskCount,
      cacheHits: g.cacheHits,
      cacheMisses: g.cacheMisses,
      cacheHitRate: denom > 0 ? g.cacheHits / denom : null,
      promptTokens: g.promptTokens,
      cacheReadTokens: g.cacheReadTokens,
      tokenCacheHitRate: g.promptTokens > 0 ? g.cacheReadTokens / g.promptTokens : null,
    })
  }
  out.sort((a, b) => {
    if (a.slotId === null) return 1
    if (b.slotId === null) return -1
    return a.slotId - b.slotId
  })
  return out
}

// ===== P1-4 端点统计（10-task A-4，《06》二 by-endpoint / slow）=====

/**
 * SQLite 是否支持 percentile 聚合（能力探测）。
 * - Node 26+（内置新版 SQLite）：有 `percentile`/`percentile_cont`，可下推 SQL。
 * - Node 22（07-task 垫片双版本兼容目标之一）：无此函数，硬下推会抛
 *   `no such function: percentile` → 接口 500。探测后回退内存计算。
 * 执行书拍板「SQL 下推 percentile」基于 Node 26 实测（深度研究书 §二），但
 * 垫片要兼容 Node 22（07-task 双版本验证），故做能力探测：能下推则下推
 * （与拍板一致），不能则回退（保证可用）。两算法差 <0.03%（深度研究书 §二），
 * 验收手算在 Node 26 上用同一 percentile 算法比对。
 */
function sqliteHasPercentile(db: DatabaseSync): boolean {
  try {
    const row = db.prepare(`SELECT COUNT(*) AS n FROM pragma_function_list WHERE name = 'percentile'`).get() as { n: number } | undefined
    return (row?.n ?? 0) > 0
  } catch {
    return false
  }
}

/**
 * 内存分位数（linear-interp，与 SQLite percentile_cont 同算法）——Node 22
 * 无 percentile 函数时的回退路径。P 为 0–100 百分数（与 SQL 下推同语义，
 * 防"传 0.95 被当 0.95%"的静默陷阱，深度研究书 §二）。
 * linear-interp：排序后按 (n-1)*P/100 取整索引 + 小数部分线性插值，与
 * percentile_cont 完全一致（SQLite 官方语义）。
 */
function percentileInMemory(values: number[], p: number): number | null {
  if (values.length === 0) return null
  const sorted = [...values].sort((a, b) => a - b)
  const n = sorted.length
  if (n === 1) return sorted[0]!
  const rank = (n - 1) * (p / 100)
  const lo = Math.floor(rank)
  const hi = Math.ceil(rank)
  if (lo === hi) return sorted[lo]!
  const frac = rank - lo
  return sorted[lo]! + (sorted[hi]! - sorted[lo]!) * frac
}

/** by-endpoint 分组行（SQL 聚合的中间形态）。 */
type ByEndpointSqlRow = {
  endpoint: string
  taskCount: number
  errorCount: number
  httpCount: number
  p50TotalMs: number | null
  p95TotalMs: number | null
  totalMsCount: number
  cacheHits: number
  cacheMisses: number
}

/**
 * GET /v1/stats/by-endpoint 聚合（《06》二，10-task 执行书 A-4/C-1.1 口径）：
 * - 单键 endpoint 分组；model 恒 null（P2-2 起填充）。
 * - 时间窗按 end_ts（end_ts >= dayStart AND end_ts < dayEnd，开区间），与
 *   computeStats 同口径；不沿用 queryTasks（那是 start_ts）。
 * - 只统计已结束（end_ts IS NOT NULL）且 endpoint IS NOT NULL 的任务。
 * - 三个分母各不同：taskCount=该组已结束任务数；errorRate 分母=httpCount
 *   （http_status 非空）；p50/p95 分母=total_ms 非空任务数。
 * - cacheHitRate 分母=cacheHits+cacheMisses（cache_hit=null 两边不计）。
 * - 分位数：Node 26+ 下推 SQL percentile（P 用 0-100，linear-interp）；
 *   Node 22 无函数则内存回退（percentileInMemory，同算法）。
 */
export function queryByEndpoint(
  db: DatabaseSync,
  { dayStart = null, dayEnd = null }: { dayStart?: number | null; dayEnd?: number | null } = {},
): EndpointStatsGroup[] {
  const usePercentile = sqliteHasPercentile(db)
  // 时间窗按 end_ts（开区间），与 computeStats 同口径。
  let where = `WHERE end_ts IS NOT NULL AND endpoint IS NOT NULL`
  const params: SQLInputValue[] = []
  if (dayStart !== null) { where += ` AND end_ts >= ?`; params.push(dayStart) }
  if (dayEnd !== null) { where += ` AND end_ts < ?`; params.push(dayEnd) }

  let rows: ByEndpointSqlRow[]
  if (usePercentile) {
    // SQL 下推：一条 GROUP BY 出全部（percentile 的 P 传 50/95——0-100 百分数，
    // 传 0.5/0.95 会被当 0.5%/0.95% 静默算错，深度研究书 §二踩坑）。
    rows = db.prepare(`
      SELECT endpoint,
             COUNT(*) AS taskCount,
             SUM(CASE WHEN http_status IS NOT NULL AND http_status >= 400 THEN 1 ELSE 0 END) AS errorCount,
             SUM(CASE WHEN http_status IS NOT NULL THEN 1 ELSE 0 END) AS httpCount,
             percentile(total_ms, 50) AS p50TotalMs,
             percentile(total_ms, 95) AS p95TotalMs,
             COUNT(total_ms) AS totalMsCount,
             SUM(CASE WHEN cache_hit = 1 THEN 1 ELSE 0 END) AS cacheHits,
             SUM(CASE WHEN cache_hit = 0 THEN 1 ELSE 0 END) AS cacheMisses
      FROM tasks
      ${where}
      GROUP BY endpoint
    `).all(...params) as ByEndpointSqlRow[]
  } else {
    // Node 22 回退：拉该窗内任务的 total_ms 进内存，按 endpoint 分组算分位数。
    // 其余聚合（计数/错误/缓存）仍 SQL 出，只分位数内存算（数据量小，7 天保留期）。
    const agg = db.prepare(`
      SELECT endpoint,
             COUNT(*) AS taskCount,
             SUM(CASE WHEN http_status IS NOT NULL AND http_status >= 400 THEN 1 ELSE 0 END) AS errorCount,
             SUM(CASE WHEN http_status IS NOT NULL THEN 1 ELSE 0 END) AS httpCount,
             SUM(CASE WHEN cache_hit = 1 THEN 1 ELSE 0 END) AS cacheHits,
             SUM(CASE WHEN cache_hit = 0 THEN 1 ELSE 0 END) AS cacheMisses
      FROM tasks
      ${where}
      GROUP BY endpoint
    `).all(...params) as Omit<ByEndpointSqlRow, 'p50TotalMs' | 'p95TotalMs' | 'totalMsCount'>[]
    // 每组 total_ms 列表（只取非空，分位数分母=total_ms 非空任务数）。
    const totalByEp = db.prepare(`
      SELECT endpoint, total_ms FROM tasks
      ${where} AND total_ms IS NOT NULL
    `).all(...params) as { endpoint: string; total_ms: number }[]
    const totalsByEp = new Map<string, number[]>()
    for (const r of totalByEp) {
      let arr = totalsByEp.get(r.endpoint)
      if (arr === undefined) { arr = []; totalsByEp.set(r.endpoint, arr) }
      arr.push(r.total_ms)
    }
    rows = agg.map(a => {
      const totals = totalsByEp.get(a.endpoint) ?? []
      return { ...a, p50TotalMs: percentileInMemory(totals, 50), p95TotalMs: percentileInMemory(totals, 95), totalMsCount: totals.length }
    })
  }

  return rows.map(r => ({
    endpoint: r.endpoint,
    model: null,
    taskCount: r.taskCount,
    errorCount: r.errorCount,
    errorRate: r.httpCount > 0 ? r.errorCount / r.httpCount : null,
    p50TotalMs: r.p50TotalMs,
    p95TotalMs: r.p95TotalMs,
    cacheHitRate: (r.cacheHits + r.cacheMisses) > 0 ? r.cacheHits / (r.cacheHits + r.cacheMisses) : null,
  }))
}

/** slow 榜 SQL 行（snake_case 列名）。 */
type SlowSqlRow = {
  task_id: number
  /** issue #10：上游数字 taskId（ollama 侧任务 id）。slow 榜 API 输出取此值。 */
  ollama_task_id: number | null
  start_ts: number
  total_ms: number
  prompt_tokens: number | null
  decode_tok_per_sec: number | null
  endpoint: string | null
  truncated: number | null
}

/**
 * GET /v1/stats/slow 慢请求榜（《06》二，10-task 执行书 A-4）：
 * WHERE end_ts IS NOT NULL AND total_ms IS NOT NULL + end_ts 时间窗
 * ORDER BY total_ms DESC LIMIT ?。total_ms IS NULL 的任务不进榜。
 * 返回 Task 对象子集（taskId/startTs/totalMs/promptTokens/decodeTokPerSec/
 * endpoint/truncated）。
 */
export function querySlowTasks(
  db: DatabaseSync,
  { limit, dayStart = null, dayEnd = null }: { limit: number; dayStart?: number | null; dayEnd?: number | null },
): SlowTask[] {
  let sql = `
    SELECT task_id, ollama_task_id, start_ts, total_ms, prompt_tokens, decode_tok_per_sec, endpoint, truncated
    FROM tasks
    WHERE end_ts IS NOT NULL AND total_ms IS NOT NULL
  `
  const params: SQLInputValue[] = []
  if (dayStart !== null) { sql += ` AND end_ts >= ?`; params.push(dayStart) }
  if (dayEnd !== null) { sql += ` AND end_ts < ?`; params.push(dayEnd) }
  sql += ` ORDER BY total_ms DESC LIMIT ?`
  params.push(limit)
  const rows = db.prepare(sql).all(...params) as SlowSqlRow[]
  return rows.map(r => ({
    // issue #10：API 输出 taskId 取**上游 id**（ollama_task_id；旧行未回填
    // 时 ?? task_id 兜底——迁移后恒有值）。
    taskId: r.ollama_task_id ?? r.task_id,
    startTs: r.start_ts,
    totalMs: r.total_ms,
    promptTokens: r.prompt_tokens,
    decodeTokPerSec: r.decode_tok_per_sec,
    endpoint: r.endpoint,
    truncated: r.truncated === null ? null : r.truncated === 1,
  }))
}