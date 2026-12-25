/**
 * HTTP 路由分发（07-task A-4，执行书 §二）：dispatchRoute + parseListParams +
 * deprecationHeaders 原样搬（index.js:825-975，05-task 已按「将来原样搬进
 * routes.ts」形状写，零改写）。handleRoute 调用点留 service.ts。
 *
 * 不做：不引入 /v1/ 新路由（05 已落地，只搬）。
 */
import type { DatabaseSync } from 'node:sqlite'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { countTasks, getRawLines, getTask, queryTasks, queryAnomaliesWithUpstream, countAnomalies, ANOMALY_TASK_ID_UNATTRIBUTED, queryGpuSamples, queryMetrics, queryCachePoolPeaks, queryCacheSaveStats, getCurrentTaskInstance } from '../store.ts'
import { computeStats, queryByEndpoint, querySlowTasks } from '../stats.ts'
import type { TaskRow, AnomalyType } from '../types.ts'
import { handleEventsRoute, type EventBus } from './events.ts'

// P0-6 (05-task 执行书 A-3): v1 列表 limit 上限（《06》通用约定）。
const V1_LIMIT_MAX = 1000
// P0-6 (05-task 执行书 A-3): v1 status 过滤参数枚举。issue #33：《06》status
// 枚举为 running/completed/stale（P0-2 已落地 stale），补齐 'stale'——此前
// ?status=stale 被 400 拒绝，v1 比旧路径（宽松放行）还严，契约不一致。
const V1_STATUS_VALUES = new Set(['running', 'completed', 'stale'])
// P1-5 (11-task 《06》四.2): anomalies type 枚举（三类，单值过滤；多值留二期）。
const V1_ANOMALY_TYPES = new Set(['truncated', 'swa-reprocess', 'http-5xx'])
// P1-4 (10-task 《06》二): slow 榜 limit 默认/上限（执行书 A-4：默认 20、上限
// 1000；by-endpoint 无 limit）。by-endpoint/slow 共用参数校验，拦四类非法值。
const SLOW_LIMIT_DEFAULT = 20
const SLOW_LIMIT_MAX = 1000
// P2-2 (14-task 《06》GET /v1/metrics): metric 名枚举（与 /v1/export/metrics
// 参数行一致；store 层不做白名单，路由层校验）。
const V1_METRIC_VALUES = new Set(['memory', 'cache-pool', 'cache-save', 'model-load'])

/**
 * issue #4：严格整数字符串解析（v1 与各严格路由的参数校验统一入口）。
 *
 * 背景（#4 复现）：parseInt('1.5')/parseInt('2abc')/parseInt('1e3') 都返回
 * 前缀整数，后缀静默丢失——客户端拿到错误的时间窗/分页却无法察觉。修法按
 * issue 建议：先验证**完整十进制字符串**（^[+-]?\d+$，不接受小数/科学计数法/
 * 尾随字符/空串/前导空格；URLSearchParams 已做 %xx 解码与 + → 空格），再转
 * 数字，最后验证 Number.isSafeInteger（防超精度值静默漂移；超安全整数的输入
 * 长度必 ≥17 位，而时间戳毫秒 ≤14 位，不会误伤合法时间戳）。
 *
 * 空串/缺省由调用方区分：本函数对空串抛 invalid（缺省分支在调用处用
 * `?? 默认值` 或 null 判断处理，不落到这里）。
 */
function parseStrictInt(raw: string, field: string): number {
  if (!/^[+-]?\d+$/.test(raw)) throw new Error(`invalid ${field}`)
  const n = Number(raw)
  if (!Number.isSafeInteger(n)) throw new Error(`invalid ${field}`)
  return n
}

/**
 * P1-4 (10-task A-4，《06》二参数校验)：by-endpoint/slow/cache 共用的时间窗参数
 * 解析（v1 严格路由）。dayStart/dayEnd 传了但非严格整数 → 抛 Error（message
 * 即 {error} 文案，调用方回 400）。未传则 null（该侧不过滤）。危害描述按深度
 * 研究书 §三：拦 NaN 无意义 500 + 防负/零/超限 limit 静默全表或空表。
 * issue #4：parseInt 换 parseStrictInt（1.5/2abc/1e3/空串/超安全整数不再被
 * 前缀截断放行）。
 */
function parseDayParams(searchParams: URLSearchParams): { dayStart: number | null; dayEnd: number | null } {
  const rawDayStart = searchParams.get('dayStart')
  const rawDayEnd = searchParams.get('dayEnd')
  const dayStart = rawDayStart !== null ? parseStrictInt(rawDayStart, 'dayStart') : null
  const dayEnd = rawDayEnd !== null ? parseStrictInt(rawDayEnd, 'dayEnd') : null
  return { dayStart, dayEnd }
}

/**
 * P1-4 (10-task A-4)：slow 榜 limit 解析。拦四类——非严格整数（#4：小数/
 * 科学计数法/尾随字符/空串/超安全整数，原来 parseInt 前缀截断后放行）、
 * 负数（LIMIT -1 = 静默全表）、零（LIMIT 0 = 静默空表）、超上限（拖垮响应，
 * clamp）。非法值抛 Error → 调用方回 400。不继承旧路由 parseInt 不校验的
 * 毛病（index.js:433 现状 NaN 直接进 SQL）。
 */
function parseSlowLimit(searchParams: URLSearchParams): number {
  const raw = searchParams.get('limit')
  if (raw === null) return SLOW_LIMIT_DEFAULT
  const limit = parseStrictInt(raw, 'limit')
  if (limit < 1) throw new Error('invalid limit')
  // 超上限 clamp 到上限（与 v1 列表 limit clamp 1000 同口径，《06》通用约定）。
  return Math.min(limit, SLOW_LIMIT_MAX)
}

/**
 * P0-6 (05-task 执行书 A-3-4 / 讨论书 §四.2 修正 5): Deprecation/Sunset 头集中
 * 框架。本任务恒不发送任何弃用头（R2 定死）；将来启用时先按《06》修订后格式
 * 实现——RFC 9745 要求 `Deprecation: @<unix秒>`（结构化日期），RFC 8594 要求
 * `Sunset: <HTTP-date>`。集中一处，不散落。
 */
export function deprecationHeaders(): Record<string, string> {
  return {}
}

/** dispatchRoute 的依赖注入（service 侧构造；测试可注入假库）。 */
export interface RouteDeps {
  db: DatabaseSync
  busy: boolean
  retentionMs: number
  rowToTask(row: TaskRow): unknown
  /** P0-1 步骤 5：journal 快照取数函数。可缺省（routes.test 等纯分发调用方不注入）。 */
  journal?: () => unknown
  /**
   * 2026-12-16：GPU 采集快照取数函数（/gpu 路由）。可缺省——缺省时 /gpu
   * 返回空镜像（routes.test 等纯分发调用方不注入）。返回 { state, latest, meta }。
   */
  gpu?: () => { state: unknown; latest: unknown; meta: unknown }
  /**
   * P2-2（14-task A-6 / 拍板 #2）：当前驻留快照取数函数（/ps 路由，host 代理
   * ollama /api/ps）。可缺省——缺省时 /ps 返回 { available: false }（ollama
   * 不可达同口径）。返回 { available, models }。
   */
  ps?: () => Promise<{ available: boolean; models: unknown[] }>
  /**
   * P2-5（16-task 执行书 A-1）：SSE 事件总线（/v1/events 路由，exact、
   * 非 GET 405）。可缺省——缺省时 /v1/events 返回 501（routes.test 等纯
   * 分发调用方不注入；生产路径 service.ts 恒注入）。
   */
  events?: EventBus
  /**
   * issue #29：目标实例标识（/v1/version 路由）。可缺省——缺省时该路由
   * version/commit 报 unknown（老客户端兼容；生产路径 service.ts 恒注入）。
   * 语义：**部署版本**，不是客户端 checkout 版本（《agent-ops》约束）。
   */
  version?: () => { version: string; commit: string | null }
}

/**
 * P0-6 (05-task 执行书 A-2/A-3/A-4): 纯路由分发函数（形状约束：不掺 Service
 * 状态，将来原样搬进 src/host/routes.ts）。
 *
 * 前缀归一：剥前导 `/api/ollama-monitor`，再剥可选 `/v1` 段，得到 sub
 * （`/tasks`、`/task/<id>`、`/tasks/<id>`、`/stats`，或空/未知）。
 * 剥完为空或未知 → 404。
 *
 * 版本开关 `versioned`（是否剥掉了 /v1）——v1 与旧路径的差异**只允许 3 处**
 * 走这个开关（讨论书 §四.2 修正 3 实现纪律）：
 *   ① 列表响应加 `total`（A-4）；
 *   ② 参数校验（v1 严格 400 / 旧路径宽松现状）（A-3）；
 *   ③ 404 响应体（v1 `{error}` + Content-Type / 旧路径空 body）（A-3）。
 * 另有两处拍板说明的预期内差异：500 响应头补 Cache-Control（A-3-3）、
 * rowToTask 新增 createdAt（A-6，新旧都补）。除此之外 v1 无任何其他行为差异。
 */
export function dispatchRoute(req: IncomingMessage, res: ServerResponse, deps: RouteDeps): void {
  const { db, busy, retentionMs, rowToTask } = deps
  // P0-1 步骤 5：journal 快照取数函数。deps.journal 可缺省（routes.test.js 等
  // 纯分发调用方不注入）→ 缺省时不挂 journal 字段，响应结构与旧版一致。
  const journalSnapshot = typeof deps.journal === 'function' ? deps.journal : null
  const withJournal = (body: unknown) => (journalSnapshot !== null ? { ...(body as object), journal: journalSnapshot() } : body)
  const url = new URL(req.url ?? '', 'http://localhost')
  const send = (data: unknown) => {
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'Access-Control-Allow-Origin': '*' })
    res.end(JSON.stringify(data))
  }
  // A-3-3: 500 分支补 Cache-Control: no-store（《06》「所有响应 no-store」既有
  // 缺口，拍板说明的唯一预期内旧路径变化；不触碰响应体）。
  const sendError = (status: number, data: unknown) => {
    res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }).end(JSON.stringify(data))
  }
  // A-3-2: 404 响应体走版本开关——v1 带 {error} body，旧路径维持现状空 body。
  const notFound = (versioned: boolean) => {
    if (versioned) {
      res.writeHead(404, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...deprecationHeaders() })
        .end(JSON.stringify({ error: 'task not found' }))
    } else {
      res.writeHead(404).end()
    }
  }

  // A-2-1: 前缀归一。剥 /api/ollama-monitor 与可选 /v1 段。
  let rest = url.pathname
  if (rest === '/api/ollama-monitor' || rest.startsWith('/api/ollama-monitor/')) {
    rest = rest.slice('/api/ollama-monitor'.length) || '/'
  }
  let versioned = false
  if (rest === '/v1' || rest.startsWith('/v1/')) {
    versioned = true
    rest = rest.slice(3) || '/'
  }
  // 剥完为空（/v1、/v1/）→ 404。
  if (rest === '' || rest === '/') { notFound(versioned); return }

  if (rest === '/tasks') {
    // ---- 列表 ----
    // A-3-1: v1 参数校验（旧路径维持宽松现状）。
    let limit: number, offset: number, dayStart: number | null, dayEnd: number | null, status: string | null, timeBy: 'start' | 'end'
    try {
      ;({ limit, offset, dayStart, dayEnd, status, timeBy } = parseListParams(url.searchParams, versioned))
    } catch (e) {
      sendError(400, { error: e instanceof Error ? e.message : String(e) })
      return
    }
    try {
      const rows = queryTasks(db, { limit, offset, dayStart, dayEnd, status, timeBy })
      const body: Record<string, unknown> = { tasks: rows.map(r => rowToTask(r)), busy, timestamp: Date.now() }
      // A-4: total 只出现在 v1（两段式：COUNT 与分页同 WHERE）。
      if (versioned) body.total = countTasks(db, { dayStart, dayEnd, status, timeBy })
      // P0-1 步骤 5：journal 字段挂 /tasks 响应（v1 与旧路径都挂——《06》
      // 「只增字段不算破坏」；P0-6 落地时字段随 v1 走，不挖坑）。
      send(withJournal(body))
    } catch (error) {
      sendError(500, { error: error instanceof Error ? error.message : String(error) })
    }
    return
  }

  if (rest === '/stats') {
    try {
      const stats = computeStats(db, { retentionMs })
      // P0-1 步骤 5：journal 字段挂 /stats 响应（与 /tasks 同源快照）。
      send(withJournal({ ...stats, busy, timestamp: Date.now() }))
    } catch (error) {
      sendError(500, { error: error instanceof Error ? error.message : String(error) })
    }
    return
  }

  // 2026-12-16：GET /gpu —— NVIDIA 显卡即时快照（dmon 内存镜像 + 静态元数据
  // + 采集状态）。deps.gpu 缺省时返回空镜像（纯分发调用方不注入）。
  if (rest === '/gpu') {
    try {
      const snap = typeof deps.gpu === 'function' ? deps.gpu() : { state: null, latest: [], meta: [] }
      send({ ...snap, busy, timestamp: Date.now() })
    } catch (error) {
      sendError(500, { error: error instanceof Error ? error.message : String(error) })
    }
    return
  }

  // 2026-12-16：GET /gpu/history?gpu=<n>&dayStart=&dayEnd=&limit= —— 单卡历史
  // 采样序列（时间升序）。gpu 缺省 0（单卡机）；dayStart/dayEnd 可选时间窗；
  // limit 缺省 86400（一天每秒一条）。非法参数抛 Error → 400。
  // issue #4：参数校验从 parseInt 前缀截断改 parseStrictInt 严格整数——
  // 本路由非法参数本就 400（非宽松基线），小数/科学计数法/尾随字符/空串/
  // 超安全整数不再被静默截断放行（如 limit=1.5 原来被当 1 放行）。
  if (rest === '/gpu/history') {
    let gpu: number, dayStart: number | null, dayEnd: number | null, limit: number
    try {
      gpu = parseStrictInt(url.searchParams.get('gpu') ?? '0', 'gpu')
      if (gpu < 0) throw new Error('invalid gpu')
      const rawDayStart = url.searchParams.get('dayStart')
      const rawDayEnd = url.searchParams.get('dayEnd')
      dayStart = rawDayStart !== null ? parseStrictInt(rawDayStart, 'dayStart') : null
      dayEnd = rawDayEnd !== null ? parseStrictInt(rawDayEnd, 'dayEnd') : null
      const rawLimit = url.searchParams.get('limit')
      limit = rawLimit !== null ? parseStrictInt(rawLimit, 'limit') : 86400
      if (limit < 1) throw new Error('invalid limit')
      limit = Math.min(limit, 86400 * 7)
    } catch (e) {
      sendError(400, { error: e instanceof Error ? e.message : String(e) })
      return
    }
    try {
      const samples = queryGpuSamples(db, gpu, { dayStart, dayEnd, limit })
      send({ gpu, samples, timestamp: Date.now() })
    } catch (error) {
      sendError(500, { error: error instanceof Error ? error.message : String(error) })
    }
    return
  }

  // P2-2（14-task A-6 / 拍板 #2）：GET /ps —— 当前驻留快照（host 代理 ollama
  // 官方 /api/ps）。挂旧路径（面板用，非 v1 新增接口语义——与 /gpu 同例：
  // 即时快照路由开旧路径）。deps.ps 缺省 → { available: false }（ollama 不可达
  // 同口径）。响应 { available, models, timestamp }。
  if (rest === '/ps') {
    const psFn = typeof deps.ps === 'function' ? deps.ps : null
    if (psFn === null) {
      send({ available: false, models: [], timestamp: Date.now() })
      return
    }
    // 异步代理（/api/ps 一次调用）；失败/超时由 service 侧归一 available:false。
    void psFn().then(
      (snap) => send({ available: snap.available, models: snap.models, timestamp: Date.now() }),
      () => send({ available: false, models: [], timestamp: Date.now() }),
    )
    return
  }

  // P2-2（14-task，执行书 §二 步骤 0.2 /《06》GET /v1/metrics）：面板时序查询。
  // 挂 v1 体系（新接口一律挂 v1），旧路径不开。metric 必填、枚举同
  // /v1/export/metrics（memory/cache-pool/cache-save/model-load）；dayStart ts≥、
  // dayEnd ts< 开区间（queryMetrics 同口径）；非法参数 400。响应 { metric,
  // points: [{ts, value}] }，points 按 ts 升序（queryMetrics ORDER BY ts ASC）。
  // value 为字段字典定义的 JSON 对象（store 层返回 JSON 字符串，这里 parse）。
  if (rest === '/metrics') {
    if (!versioned) { notFound(versioned); return }
    let metric: string, dayStart: number | null, dayEnd: number | null
    try {
      const rawMetric = url.searchParams.get('metric')
      if (rawMetric === null || !V1_METRIC_VALUES.has(rawMetric)) throw new Error('invalid metric')
      metric = rawMetric
      const rawDayStart = url.searchParams.get('dayStart')
      const rawDayEnd = url.searchParams.get('dayEnd')
      dayStart = rawDayStart !== null ? parseStrictInt(rawDayStart, 'dayStart') : null
      dayEnd = rawDayEnd !== null ? parseStrictInt(rawDayEnd, 'dayEnd') : null
    } catch (e) {
      sendError(400, { error: e instanceof Error ? e.message : String(e) })
      return
    }
    try {
      const rows = queryMetrics(db, { metric, dayStart, dayEnd })
      const points = rows.map(r => ({ ts: r.ts, value: JSON.parse(r.value) as unknown }))
      send({ metric, points, timestamp: Date.now() })
    } catch (error) {
      sendError(500, { error: error instanceof Error ? error.message : String(error) })
    }
    return
  }

  // P2-3（15-task A-5/A-6，执行书 §二）：GET /v1/cache/peaks 水位折线降采样。
  // 挂 v1 体系（新接口一律挂 v1），旧路径不开。dayStart 必填（ts ≥，折线
  // 7 天窗口起点）、dayEnd 可选（ts < 开区间）；响应 { peaks: [{hourStart,
  // peakTs, promptCount, sizeMiB, limitMiB}] }，peakTs 带毫秒（拍板 #4，
  // 降采样点可反查原始 ts——验收 2）。queryMetrics 默认 limit=1000 会截断
  // 7 天 cache-pool ~1.2 万行，聚合必须下推 SQL（store.queryCachePoolPeaks）。
  if (rest === '/cache/peaks') {
    if (!versioned) { notFound(versioned); return }
    let dayStart: number | null, dayEnd: number | null
    try {
      ;({ dayStart, dayEnd } = parseDayParams(url.searchParams))
      if (dayStart === null) throw new Error('dayStart required')
    } catch (e) {
      sendError(400, { error: e instanceof Error ? e.message : String(e) })
      return
    }
    try {
      const peaks = queryCachePoolPeaks(db, { dayStart, dayEnd })
      send({ peaks, timestamp: Date.now() })
    } catch (error) {
      sendError(500, { error: error instanceof Error ? error.message : String(error) })
    }
    return
  }

  // P2-3（15-task A-5/A-6，执行书 §二）：GET /v1/cache/save-stats 保存耗时
  // 统计（P95 卡片 + 配对率 + 冷保存占比小字，拍板 #5/#6）。挂 v1 体系，
  // 旧路径不开。dayStart 必填、dayEnd 可选；响应 { stats: { p95Ms, pairedCount,
  // totalCount, pairRate, coldRatio, coldCount } }。P95 排除 saveMs=null 的
  // 行（讨论书 §三-8）；配对率 <99% 时 UI 提示（防 P95 系统性低估长尾）。
  if (rest === '/cache/save-stats') {
    if (!versioned) { notFound(versioned); return }
    let dayStart: number | null, dayEnd: number | null
    try {
      ;({ dayStart, dayEnd } = parseDayParams(url.searchParams))
      if (dayStart === null) throw new Error('dayStart required')
    } catch (e) {
      sendError(400, { error: e instanceof Error ? e.message : String(e) })
      return
    }
    try {
      const stats = queryCacheSaveStats(db, { dayStart, dayEnd })
      send({ stats, timestamp: Date.now() })
    } catch (error) {
      sendError(500, { error: error instanceof Error ? error.message : String(error) })
    }
    return
  }

  // P1-4（10-task 《06》二）：GET /v1/stats/by-endpoint 按端点统计。
  // 挂 v1 体系（需求方向「新接口一律挂 v1」）；旧路径不开——本接口是 v1 新增，
  // 无前缀别名。聚合口径全部写死在 queryByEndpoint（stats.ts）。
  if (rest === '/stats/by-endpoint') {
    if (!versioned) { notFound(versioned); return }
    let dayStart: number | null, dayEnd: number | null
    try {
      ;({ dayStart, dayEnd } = parseDayParams(url.searchParams))
    } catch (e) {
      sendError(400, { error: e instanceof Error ? e.message : String(e) })
      return
    }
    try {
      const groups = queryByEndpoint(db, { dayStart, dayEnd })
      send({ groups, timestamp: Date.now() })
    } catch (error) {
      sendError(500, { error: error instanceof Error ? error.message : String(error) })
    }
    return
  }

  // P1-4（10-task 《06》二）：GET /v1/stats/slow 慢请求榜。挂 v1 体系，旧路径
  // 不开。limit 默认 20 上限 1000，拦四类非法值（parseSlowLimit）。
  if (rest === '/stats/slow') {
    if (!versioned) { notFound(versioned); return }
    let limit: number, dayStart: number | null, dayEnd: number | null
    try {
      limit = parseSlowLimit(url.searchParams)
      ;({ dayStart, dayEnd } = parseDayParams(url.searchParams))
    } catch (e) {
      sendError(400, { error: e instanceof Error ? e.message : String(e) })
      return
    }
    try {
      const tasks = querySlowTasks(db, { limit, dayStart, dayEnd })
      send({ tasks, timestamp: Date.now() })
    } catch (error) {
      sendError(500, { error: error instanceof Error ? error.message : String(error) })
    }
    return
  }

  // P1-5（11-task 《06》四.3）：GET /v1/anomalies 异常清单。
  // 挂 v1 体系（需求方向「挂到 05-task 的 v1 体系」）；旧路径不开——本接口是
  // v1 新增，无前缀别名（与《06》「新接口一律挂 v1」一致）。
  if (rest === '/anomalies') {
    if (!versioned) { notFound(versioned); return }
    // 参数校验（v1 严格，与 /tasks 同口径）：limit 默认 100 上限 1000、offset
    // 默认 0、type 单值枚举、dayStart/dayEnd 严格整数（issue #4：小数/科学
    // 计数法/尾随字符/空串/超安全整数 → 400，不再前缀截断放行）。
    let limit: number, offset: number, dayStart: number | null, dayEnd: number | null, type: AnomalyType | null
    try {
      const rawLimit = url.searchParams.get('limit') ?? '100'
      const rawOffset = url.searchParams.get('offset') ?? '0'
      const rawType = url.searchParams.get('type')
      const rawDayStart = url.searchParams.get('dayStart')
      const rawDayEnd = url.searchParams.get('dayEnd')
      limit = parseStrictInt(rawLimit, 'limit')
      if (limit < 1) throw new Error('invalid limit')
      if (limit > V1_LIMIT_MAX) limit = V1_LIMIT_MAX
      offset = parseStrictInt(rawOffset, 'offset')
      if (offset < 0) throw new Error('invalid offset')
      dayStart = rawDayStart !== null ? parseStrictInt(rawDayStart, 'dayStart') : null
      dayEnd = rawDayEnd !== null ? parseStrictInt(rawDayEnd, 'dayEnd') : null
      if (rawType !== null && !V1_ANOMALY_TYPES.has(rawType)) throw new Error('invalid type')
      type = rawType as AnomalyType | null
    } catch (e) {
      sendError(400, { error: e instanceof Error ? e.message : String(e) })
      return
    }
    try {
      // issue #10 审查修复：anomalies.task_id 存**内部实例 id**（service.ts
      // recordAnomalies 经 instanceIdOf 落库），但 API 输出的 taskId 必须归一
      // 为**上游 id**——与 SSE anomaly 事件、Task 对象口径一致（《06》taskId
      // 语义加注：实例 id 不进 API 输出），否则同一异常在列表与 SSE 两处 id
      // 不一致、anomaly 点击链路依赖详情路由的实例 id 兜底才碰巧能打开。
      // join 取 ollama_task_id；任务行已被保留期清理删掉时（LEFT JOIN 落
      // null）回退实例 id——历史实例 id 单调递增、不会被新任务复用（新实例
      // 只取 max+1），回退值不会指错任务。
      const rows = queryAnomaliesWithUpstream(db, { limit, offset, type, dayStart, dayEnd })
      // total = 带同样过滤条件的 count（《06》四.3 计数复用列表 total，与列表
      // 同源；近似值语义同通用约定）。不另建聚合表或缓存。
      const total = countAnomalies(db, { type, dayStart, dayEnd })
      send({
        anomalies: rows.map(r => ({
          id: r.id,
          taskId: r.upstream_task_id ?? r.task_id,
          type: r.type,
          ts: r.ts,
          detail: r.detail,
          // taskId=-1 哨兵（《06》四.4）：UI 置灰不可点、标"未关联任务"。
          unattributed: r.task_id === ANOMALY_TASK_ID_UNATTRIBUTED,
        })),
        total,
        timestamp: Date.now(),
      })
    } catch (error) {
      sendError(500, { error: error instanceof Error ? error.message : String(error) })
    }
    return
  }

  // P2-5（16-task 执行书 A-1 /《06》五）：GET /v1/events —— SSE 事件流。
  // 挂 v1 体系（新接口一律挂 v1），旧路径不开。exact 路由语义在 handleEventsRoute
  // （非 GET 405、SSE 四头含 X-Accel-Buffering、打开写 : connected、
  // Last-Event-ID 补发）。deps.events 缺省 → 501（纯分发调用方不注入）。
  if (rest === '/events') {
    if (!versioned) { notFound(versioned); return }
    const bus = deps.events
    if (bus === undefined) {
      sendError(501, { error: 'events not available' })
      return
    }
    handleEventsRoute(req, res, bus)
    return
  }

  // issue #29（Agent 化运维试点）：GET /v1/version —— 目标实例版本与观测
  // 信息。挂 v1 体系（新接口一律挂 v1），旧路径不开。CLI 的 status 命令
  // 靠它区分「客户端版本」与「目标实例部署版本」（无法得知必须显式标
  // unknown，不能用客户端 checkout 冒充部署版本——《agent-ops》约束）。
  // deps.version 缺省（老宿主/纯分发调用方）→ version/commit 报 unknown。
  if (rest === '/version') {
    if (!versioned) { notFound(versioned); return }
    const info = typeof deps.version === 'function' ? deps.version() : { version: 'unknown', commit: null }
    send({ ...info, timestamp: Date.now() })
    return
  }

  // A-2-3: 详情分支——单数 /task/<id> 与复数 /tasks/<id> 映射同一 handler。
  // 判定顺序保持现状语义：不放宽匹配（放宽会互相吞）。
  let taskId: number | null = null
  let idStr: string | null = null
  if (rest.startsWith('/task/')) {
    idStr = rest.slice('/task/'.length)
  } else if (rest.startsWith('/tasks/')) {
    idStr = rest.slice('/tasks/'.length)
  }
  if (idStr !== null) {
    // issue #35：v1 详情路径段严格整数——parseInt 前缀截断会把 /v1/tasks/12abc
    // 当 task 12、/v1/tasks/1.5 当 task 1 放行，消费者拿错任务却以为查的就是
    // 自己传的 id（与 issue #4 在查询参数上立的「v1 严格、非法 400」原则相悖）。
    // versioned 时路径段走 parseStrictInt（'taskId' 口径同参数校验），非法 →
    // 400 {error}；旧路径维持宽松现状（双轨口径一致：与参数校验的
    // v1 严格/旧宽松同一开关）。
    if (versioned) {
      try {
        taskId = parseStrictInt(idStr, 'taskId')
      } catch {
        sendError(400, { error: 'invalid taskId' })
        return
      }
    } else {
      taskId = parseInt(idStr, 10)
      if (isNaN(taskId)) { notFound(versioned); return }
    }
    try {
      // issue #10（任务身份）：URL 里的 taskId 优先按**上游 id**解释（列表/
      // anomaly 点击链路都是上游 id）——先取该上游 id 的当前实例（task_id
      // 最大）；查不到再按**实例 id**直查（anomalies 表存实例 id，旧实例可能
      // 已不是当前实例、或上游 id 已被新实例占用导致歧义时兜底）。两者都
      // 查不到 → 404（与旧行为一致）。
      let row = getCurrentTaskInstance(db, taskId)
      if (row === null) row = getTask(db, taskId)
      if (row === null) { notFound(versioned); return }
      const raw = getRawLines(db, row.task_id)
      send({ task: rowToTask(row), raw: raw.map(r => ({ ts: r.ts, line: r.line })) })
    } catch (error) {
      sendError(500, { error: error instanceof Error ? error.message : String(error) })
    }
    return
  }

  notFound(versioned)
}

/**
 * P0-6 (05-task 执行书 A-3-1): 列表参数解析。
 * versioned=false（旧路径）：维持现状宽松行为（limit=abc → NaN 进 SQL → 500；
 * limit=-5 → 静默全表；limit=1.5 → parseInt 前缀截断成 1），守住验收口径 1
 * 与《06》「旧路径维持宽松现状」。
 * versioned=true（v1）：严格校验——limit 非严格整数/NaN/负数/0/空串/超安全
 * 整数 → 400（issue #4：小数 1.5、科学计数法 1e3、尾随字符 2abc 不再被
 * parseInt 前缀截断放行）；> 1000 → clamp（《06》上限）；offset 同 limit 口径
 * （负数 → 400，超上限不 clamp——超大 offset 自然空集，无资源风险）；
 * dayStart/dayEnd 传了但非严格整数 → 400（空串同样 400：URLSearchParams 的
 * `dayStart=` 返回 ''，缺省才是 null）；status 非 running/completed/stale →
 * 400（issue #33：枚举对齐《06》；未来路线图新增再同步扩展）；timeBy 非
 * start/end → 400（issue #5，v1 严格）。
 * 返回 { error } 形式的 400 由调用方处理；本函数抛 Error（message 即 {error} 文案）。
 */
export function parseListParams(searchParams: URLSearchParams, versioned: boolean): { limit: number; offset: number; dayStart: number | null; dayEnd: number | null; status: string | null; timeBy: 'start' | 'end' } {
  const rawLimit = searchParams.get('limit') ?? '100'
  const rawOffset = searchParams.get('offset') ?? '0'
  const rawDayStart = searchParams.get('dayStart')
  const rawDayEnd = searchParams.get('dayEnd')
  const rawStatus = searchParams.get('status')
  const rawTimeBy = searchParams.get('timeBy')

  // issue #5：时间窗列切换（start=按开始时间【默认，原语义】/ end=按完成
  // 时间）。统计 days 按 end_ts 归天，跨午夜任务从统计下钻用 end 才能与
  // 统计计数对齐。注意 end 不排除 stale（stale 有 end_ts）：要与统计
  // computeStats（status='completed'）计数对齐须另带 status=completed，
  // 面板下钻即如此（src/client/date-filter.ts buildDrillQueryParams）。
  // v1 严格：非 start/end → 400；旧路径宽松：缺省/非法值都
  // 归默认 start（与旧路径「未知参数忽略」现状一致，不破坏既有消费方）。
  let timeBy: 'start' | 'end' = 'start'
  if (rawTimeBy !== null) {
    if (rawTimeBy !== 'start' && rawTimeBy !== 'end') {
      if (versioned) throw new Error('invalid timeBy')
    } else {
      timeBy = rawTimeBy
    }
  }

  if (versioned) {
    // v1 严格：完整十进制字符串校验（issue #4），缺省走上面的 ?? 默认值。
    let limit = parseStrictInt(rawLimit, 'limit')
    if (limit < 1) throw new Error('invalid limit')
    if (limit > V1_LIMIT_MAX) limit = V1_LIMIT_MAX
    const offset = parseStrictInt(rawOffset, 'offset')
    if (offset < 0) throw new Error('invalid offset')
    const dayStart = rawDayStart !== null ? parseStrictInt(rawDayStart, 'dayStart') : null
    const dayEnd = rawDayEnd !== null ? parseStrictInt(rawDayEnd, 'dayEnd') : null
    if (rawStatus !== null && !V1_STATUS_VALUES.has(rawStatus)) throw new Error('invalid status')
    return { limit, offset, dayStart, dayEnd, status: rawStatus, timeBy }
  }

  // 旧路径：维持宽松现状（parseInt 前缀截断、NaN 进 SQL、负 limit 全表）。
  let limit = parseInt(rawLimit, 10)
  const offset = parseInt(rawOffset, 10)
  const dayStart = rawDayStart !== null ? parseInt(rawDayStart, 10) : null
  const dayEnd = rawDayEnd !== null ? parseInt(rawDayEnd, 10) : null
  return { limit, offset, dayStart, dayEnd, status: rawStatus, timeBy }
}