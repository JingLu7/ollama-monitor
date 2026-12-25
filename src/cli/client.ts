/**
 * CLI 的 HTTP 薄客户端（issue #29）：只发 GET、只读、不重试。
 *
 * 约定（《agent-ops》共通接口）：
 * - 所有查询走 --base-url（或环境变量/配置 profile），默认本机 DSH web
 *   端口 127.0.0.1:3080；
 * - 超时上限 30s（可配），超时/连接拒绝 → 退出码 4（连接或超时类），
 *   不伪装成空结果；
 * - stdout 只输出 JSON，诊断一律 stderr（本文件不打印任何内容）；
 * - 凭据不经过本文件：API 无鉴权（局域网信任环境），不引入任何
 *   token/密钥字段，避免「凭据进命令行明文」的口子。
 */

export interface CliClientOptions {
  /** 目标实例 base URL（含 scheme+host+port，无 path）。 */
  baseUrl: string
  /** 单次请求超时（ms）。 */
  timeoutMs: number
}

/** 错误分类：退出码映射见 main.ts。message 是给人看的一句话（不含堆栈）。 */
export class CliError extends Error {
  readonly kind: 'usage' | 'connect' | 'http' | 'badjson'
  readonly httpStatus?: number | undefined
  readonly apiError?: string | undefined
  constructor(kind: 'usage' | 'connect' | 'http' | 'badjson', message: string, httpStatus?: number, apiError?: string) {
    super(message)
    this.name = 'CliError'
    this.kind = kind
    this.httpStatus = httpStatus
    this.apiError = apiError
  }
}

/** 查询参数 → querystring（undefined/null 跳过；值原样 encodeURIComponent）。 */
export function buildQuery(params: Record<string, string | number | boolean | null | undefined>): string {
  const sp = new URLSearchParams()
  for (const [k, v] of Object.entries(params)) {
    if (v === undefined || v === null) continue
    sp.set(k, String(v))
  }
  const s = sp.toString()
  return s === '' ? '' : `?${s}`
}

/**
 * 发一次 GET 并解析 JSON。返回 { status, body }；非 2xx 抛 CliError('http')
 * （body 里的 {error} 文案透传进 message，服务端错误不吞）。
 * 网络层失败（DNS/拒绝/超时）抛 CliError('connect')；响应不是 JSON 抛
 * CliError('badjson')。
 */
export async function getJson(opts: CliClientOptions, path: string, params: Record<string, string | number | boolean | null | undefined> = {}): Promise<{ status: number; body: unknown }> {
  const url = `${opts.baseUrl.replace(/\/+$/, '')}${path}${buildQuery(params)}`
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), opts.timeoutMs)
  let res: Response
  try {
    res = await fetch(url, { signal: ctrl.signal, redirect: 'manual', headers: { accept: 'application/json' } })
  } catch (e) {
    clearTimeout(timer)
    const msg = e instanceof Error ? e.message : String(e)
    throw new CliError('connect', `无法连接目标实例 ${opts.baseUrl}：${msg}`)
  }
  // 审查修复（finding 1）：超时覆盖整个请求生命周期——响应头之后还要读
  // 响应体，目标实例发出响应头后停滞 body 时 AbortController 仍须能中止；
  // 原实现在拿到响应头就 clearTimeout，res.text() 会无限挂起，--timeout
  // 只覆盖到响应头阶段。故 clearTimeout 移到 res.text() 完成之后
  // （fetch 已 settle，abort 不再生效；finally 保证异常路径也清除）。
  let text = ''
  try {
    text = await res.text()
  } catch (e) {
    // 读取阶段被中止/连接断开 → 按 connect 类错误处理（与 fetch 失败同口径，
    // 退出码 4）；超时触发时 message 为 abort 信号错误。
    throw new CliError('connect', `无法连接目标实例 ${opts.baseUrl}：读取响应体失败：${e instanceof Error ? e.message : String(e)}`)
  } finally {
    clearTimeout(timer)
  }
  let body: unknown = null
  if (text !== '') {
    try {
      body = JSON.parse(text)
    } catch {
      throw new CliError('badjson', `目标实例返回的不是 JSON（HTTP ${res.status}）：${truncate(text)}`)
    }
  }
  if (res.status < 200 || res.status >= 300) {
    const apiError = body !== null && typeof body === 'object' && 'error' in body && typeof (body as { error: unknown }).error === 'string'
      ? (body as { error: string }).error
      : undefined
    throw new CliError('http', `目标实例返回 HTTP ${res.status}${apiError !== undefined ? `：${apiError}` : ''}`, res.status, apiError)
  }
  return { status: res.status, body }
}

function truncate(s: string, max = 200): string {
  return s.length <= max ? s : `${s.slice(0, max)}…`
}
