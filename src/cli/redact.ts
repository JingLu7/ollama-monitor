/**
 * 输出脱敏（issue #29 安全约束）：默认最小必要指标，禁止输出 token、
 * API Key、Cookie、个人信息、完整请求体、未脱敏日志、含凭据的 URL。
 *
 * 两个脱敏点：
 * 1. 任务对象里的 HTTP 来源字段（httpIp/httpMethod/httpPath/httpLocal/
 *    httpStatus/httpSeconds）——原始日志与来源地址「仅用于必要的受授权
 *    诊断，默认不返回」：默认整体剔除，`--show-http` 显式开启才返回
 *    （httpIp 保留——诊断 5xx 归属需要；method/path 本身不含凭据）。
 * 2. 任务详情里的原始日志行（raw）——未脱敏日志默认不返回；`--show-raw`
 *    显式开启才返回。
 *
 * 不做关键词级「猜敏感」清洗（会漏也会误伤）；靠字段白名单/黑名单收口。
 */

/** HTTP 来源字段（Task 对象里的一组；默认全剔除）。 */
const HTTP_FIELDS = ['httpStatus', 'httpSeconds', 'httpIp', 'httpMethod', 'httpPath', 'httpLocal'] as const

/** 递归遍历 JSON 树，对每个对象节点应用 fn（数组也进）。 */
export function mapJson<T>(value: T, fn: (node: Record<string, unknown>) => Record<string, unknown>): T {
  if (Array.isArray(value)) return value.map(v => mapJson(v, fn)) as unknown as T
  if (value !== null && typeof value === 'object') {
    const node = value as Record<string, unknown>
    const mapped = fn(node)
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(mapped)) out[k] = mapJson(v, fn)
    return out as unknown as T
  }
  return value
}

/** 剔除任务对象里的 HTTP 来源字段（默认口径）。 */
export function stripHttpFields(task: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(task)) {
    if ((HTTP_FIELDS as readonly string[]).includes(k)) continue
    out[k] = v
  }
  return out
}

/** 任务列表 → 按默认口径脱敏（保留 tasks/total/busy/timestamp/journal 等信封字段）。 */
export function redactTasksBody(body: unknown, showHttp: boolean): unknown {
  if (body === null || typeof body !== 'object') return body
  const env = body as Record<string, unknown>
  const tasks = Array.isArray(env.tasks) ? env.tasks : []
  const outTasks = tasks.map(t => {
    if (t === null || typeof t !== 'object') return t
    const task = t as Record<string, unknown>
    return showHttp ? task : stripHttpFields(task)
  })
  return { ...env, tasks: outTasks }
}

/** 任务详情 → 按默认口径脱敏（raw 默认剔除；HTTP 字段按 showHttp）。 */
export function redactTaskDetail(body: unknown, showHttp: boolean, showRaw: boolean): unknown {
  if (body === null || typeof body !== 'object') return body
  const env = body as Record<string, unknown>
  const task = env.task
  const out: Record<string, unknown> = { ...env }
  if (task !== null && typeof task === 'object') {
    out.task = showHttp ? task : stripHttpFields(task as Record<string, unknown>)
  }
  if (!showRaw) delete out.raw
  return out
}

/**
 * 异常清单脱敏：detail 字段是服务端拼的中文描述，http-5xx 类含
 * 「ip=<内网地址>」——默认剔除 ip 段（保留方法/路径/状态码/时长/归属
 * 信息），`--show-http` 显式开启才原样返回。
 */
export function redactAnomaliesBody(body: unknown, showHttp: boolean): unknown {
  if (body === null || typeof body !== 'object') return body
  const env = body as Record<string, unknown>
  const anomalies = Array.isArray(env.anomalies) ? env.anomalies : []
  const out = anomalies.map(a => {
    if (a === null || typeof a !== 'object') return a
    const item = a as Record<string, unknown>
    if (showHttp || typeof item.detail !== 'string') return item
    return { ...item, detail: item.detail.replace(/\s*ip=\S+/g, '') }
  })
  return { ...env, anomalies: out }
}
