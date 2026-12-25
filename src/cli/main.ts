#!/usr/bin/env node
/**
 * ollama-monitor 只读 CLI（issue #29：基于现有数据 API 的可远程调用 CLI）。
 *
 * 定位：现有 API 的**薄客户端**——独立安装/分发，不要求调用端 clone 仓库、
 * 读取远端 DB/日志/env、启动服务。所有查询只发 GET（只读、无写副作用、
 * 不触发任务或推理）；stdout 只输出机器可解析 JSON，诊断一律 stderr。
 *
 * 命令面（能力以 capabilities --json 为准，未实现的能力不写成已支持）：
 *   status                     监控整体状态（busy/journal/推理空闲三态区分）
 *   tasks list|get <id>        任务列表（筛选/分页）与单任务详情
 *   stats|stats by-endpoint|stats slow   统计/按端点/慢请求
 *   models resident            当前模型驻留（/ps 代理；不可达不伪装空列表）
 *   anomalies list             异常清单（有界查询；保留无归属异常）
 *   capabilities               命令/参数/只读属性/API 版本/已知限制
 *   --version                  客户端版本（与目标实例版本分开标）
 *
 * 连接：--base-url / OLLAMA_MONITOR_BASE_URL / 配置 profile（--profile，
 * 文件 $HOME/.config/ollama-monitor/profiles/<name>.json，{ "baseUrl": ... }）。
 * 默认本机 DSH web 端口 http://127.0.0.1:3080。凭据不经命令行/配置/输出
 * （API 无鉴权，局域网信任环境；不引入 token 字段）。
 *
 * 退出码：0 正常（含空结果——空结果不是失败）；2 参数错误；
 * 4 连接/超时；5 目标实例服务错误（4xx/5xx/非 JSON）。
 */
import { readFileSync, existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { parseArgs, optStr, optInt, optBool, type ParsedArgs } from './args.ts'
import { CliError, getJson, type CliClientOptions } from './client.ts'
import { redactTasksBody, redactTaskDetail, redactAnomaliesBody } from './redact.ts'
import { readPackageVersion } from '../pkg-version.ts'

/** 数据 API 版本（《06-数据接口规格》v1 体系；/v1/version 路由实测值可能不同）。 */
export const API_VERSION = 'v1'

/** 默认连接：本机 DSH web 端口（《03-部署与安装》curl 验证同口径）。 */
export const DEFAULT_BASE_URL = 'http://127.0.0.1:3080'

/** 单次请求超时上限（ms）。 */
export const DEFAULT_TIMEOUT_MS = 30_000

/** 退出码（《agent-ops》约定：正常/参数错/连接超时/服务错）。 */
export const EXIT_OK = 0
export const EXIT_USAGE = 2
export const EXIT_CONNECT = 4
export const EXIT_SERVICE = 5

interface GlobalOpts {
  baseUrl: string
  timeoutMs: number
  showHttp: boolean
  showRaw: boolean
}

/** 解析 --base-url/--profile/环境变量 → 最终 baseUrl（优先级：旗标 > profile > 环境变量 > 默认）。 */
export function resolveBaseUrl(options: Record<string, string | true>, env: Record<string, string | undefined> = process.env): { baseUrl: string; profileError?: string } {
  const flagUrl = optStr(options, 'base-url')
  if (flagUrl !== undefined) {
    if (flagUrl.trim() === '') return { baseUrl: '', profileError: '--base-url 为空' }
    return { baseUrl: normalizeBaseUrl(flagUrl) }
  }
  const profileName = optStr(options, 'profile')
  if (profileName !== undefined) {
    const file = join(homedir(), '.config', 'ollama-monitor', 'profiles', `${profileName}.json`)
    if (!existsSync(file)) return { baseUrl: '', profileError: `配置 profile 不存在：${file}` }
    try {
      const cfg = JSON.parse(readFileSync(file, 'utf8')) as { baseUrl?: unknown }
      if (typeof cfg.baseUrl !== 'string' || cfg.baseUrl.trim() === '') {
        return { baseUrl: '', profileError: `配置 profile 缺少 baseUrl：${file}` }
      }
      return { baseUrl: normalizeBaseUrl(cfg.baseUrl) }
    } catch (e) {
      return { baseUrl: '', profileError: `配置 profile 解析失败：${file}（${e instanceof Error ? e.message : String(e)}）` }
    }
  }
  const envUrl = env.OLLAMA_MONITOR_BASE_URL
  if (envUrl !== undefined && envUrl.trim() !== '') return { baseUrl: normalizeBaseUrl(envUrl) }
  return { baseUrl: DEFAULT_BASE_URL }
}

/** 补全 scheme、去尾部斜杠（base-url 只到 host:port，path 由命令拼）。 */
function normalizeBaseUrl(raw: string): string {
  let s = raw.trim()
  if (!/^https?:\/\//i.test(s)) s = `http://${s}`
  return s.replace(/\/+$/, '')
}

function usageError(message: string): never {
  throw new CliError('usage', message)
}

/** 校验整数选项（非整数/负数 → usage 错）。 */
function requireInt(options: Record<string, string | true>, key: string, opts: { min?: number; max?: number } = {}): number | undefined {
  const v = optInt(options, key)
  if (v === undefined) return undefined
  if (v === null) usageError(`--${key} 需要整数`)
  if (opts.min !== undefined && v < opts.min) usageError(`--${key} 不能小于 ${opts.min}`)
  if (opts.max !== undefined && v > opts.max) usageError(`--${key} 不能大于 ${opts.max}`)
  return v
}

/** 校验枚举选项。 */
function requireEnum(options: Record<string, string | true>, key: string, values: readonly string[]): string | undefined {
  const v = optStr(options, key)
  if (v === undefined) return undefined
  if (!values.includes(v)) usageError(`--${key} 必须是 ${values.join('/')} 之一`)
  return v
}

/** 时间参数：Unix 毫秒整数（《06》时间戳约定；不做本地日期解析——显式毫秒）。 */
function requireTs(options: Record<string, string | true>, key: string): number | undefined {
  const v = requireInt(options, key, { min: 0 })
  return v
}

// ---------------------------------------------------------------------------
// 命令实现（全部只读 GET；stdout 只写 JSON）
// ---------------------------------------------------------------------------

async function cmdStatus(client: CliClientOptions): Promise<unknown> {
  // 三个快照并发拉取（都是 GET，无写副作用）；任一失败按错误码退出。
  // 审查修复（finding 2）：runningTasks 改用 status=running 服务端过滤的
  // total（v1 total 是同 WHERE 全量计数，不受分页窗口影响）。原实现只拉
  // limit=1（start_ts 最新 1 条）再前端 filter，较老的 running 任务被挤出
  // 第一页时会误报 inference-idle。totalTasks 仍取无过滤请求的 total。
  const [allRes, runningRes, statsRes] = await Promise.all([
    getJson(client, '/api/ollama-monitor/v1/tasks', { limit: 1 }),
    getJson(client, '/api/ollama-monitor/v1/tasks', { limit: 1, status: 'running' }),
    getJson(client, '/api/ollama-monitor/v1/stats'),
  ])
  const tasksBody = allRes.body as { tasks?: unknown[]; total?: number; busy?: boolean; timestamp?: number; journal?: JournalSnapshot }
  const runningBody = runningRes.body as { tasks?: unknown[]; total?: number }
  const statsBody = statsRes.body as { today?: unknown; days?: unknown[]; bySlot?: unknown[]; busy?: boolean; timestamp?: number; journal?: JournalSnapshot }
  const journal = tasksBody.journal ?? statsBody.journal ?? null
  const busy = tasksBody.busy ?? statsBody.busy ?? null
  // runningTasks：优先取 status=running 过滤响应的 total（全量计数）；
  // total 缺失（异常响应形态）时退回列表内过滤，不误报 0。
  const runningTasks = typeof runningBody.total === 'number'
    ? runningBody.total
    : (Array.isArray(runningBody.tasks) ? runningBody.tasks.filter(t => t !== null && typeof t === 'object' && (t as { status?: string }).status === 'running').length : 0)
  // 三态区分（《agent-ops》status 语义）：
  // - journal.status !== 'following' → 监控掉线/降级（down/reconnecting/degraded）；
  // - busy=true 或有 running 任务 → 推理中；
  // - 其余 → 推理空闲（监控正常、无任务在跑）。
  let state: 'monitor-down' | 'monitor-degraded' | 'inference-busy' | 'inference-idle'
  if (journal !== null && (journal.status === 'down' || journal.status === 'reconnecting')) state = 'monitor-down'
  else if (journal !== null && journal.status === 'degraded') state = 'monitor-degraded'
  else if (busy === true || runningTasks > 0) state = 'inference-busy'
  else state = 'inference-idle'
  return {
    // 目标实例标识：base-url 的安全别名（不含凭据——本 CLI 无凭据概念）。
    target: { baseUrl: client.baseUrl, alias: safeAlias(client.baseUrl) },
    observedAt: Date.now(),
    apiVersion: API_VERSION,
    client: { version: readPackageVersion() },
    server: await fetchServerInfo(client),
    state,
    busy,
    journal,
    runningTasks,
    totalTasks: tasksBody.total ?? null,
    timestamp: tasksBody.timestamp ?? statsBody.timestamp ?? null,
    stats: { today: (statsBody.today ?? null), days: Array.isArray(statsBody.days) ? statsBody.days.length : null },
    limits: { known: [] },
  }
}

/** /v1/version 尽力取（老宿主 404/405 → 显式 unknown，不当失败）。 */
async function fetchServerInfo(client: CliClientOptions): Promise<{ version: string; commit: string | null; available: boolean }> {
  try {
    const res = await getJson(client, '/api/ollama-monitor/v1/version')
    const body = res.body as { version?: unknown; commit?: unknown } | null
    const version = body !== null && typeof body.version === 'string' ? body.version : 'unknown'
    const commit = body !== null && typeof body.commit === 'string' ? body.commit : null
    return { version, commit, available: true }
  } catch {
    return { version: 'unknown', commit: null, available: false }
  }
}

/** base-url 的安全别名：host[:port]（路径/查询不进别名；无凭据可泄漏——本 CLI 无凭据）。 */
export function safeAlias(baseUrl: string): string {
  try {
    const u = new URL(baseUrl)
    return u.port === '' ? u.hostname : `${u.hostname}:${u.port}`
  } catch {
    return baseUrl
  }
}

interface JournalSnapshot {
  status?: string
  lastSeenTs?: number | null
  gapStartTs?: number | null
  gapEndTs?: number | null
  gapMs?: number | null
  retryCount?: number
  parseFailCount?: number
}

async function cmdTasksList(client: CliClientOptions, g: GlobalOpts, parsed: ParsedArgs): Promise<unknown> {
  const limit = requireInt(parsed.options, 'limit', { min: 1, max: 1000 }) ?? 100
  const offset = requireInt(parsed.options, 'offset', { min: 0 }) ?? 0
  // 审查修复（finding 3）：枚举与服务端 /v1/tasks 实际一致（running/completed）。
  // 服务端 V1_STATUS_VALUES 只允许这两个值，--status stale 必然 400；此前
  // CLI 放行原样转发，按文档操作的 Agent 会反复撞 400。现在客户端直接
  // usage 错（exit 2），capabilities/agent-ops.md §4/§8 同步改口径。
  const status = requireEnum(parsed.options, 'status', ['running', 'completed'])
  const timeBy = requireEnum(parsed.options, 'time-by', ['start', 'end'])
  const dayStart = requireTs(parsed.options, 'from')
  const dayEnd = requireTs(parsed.options, 'to')
  const res = await getJson(client, '/api/ollama-monitor/v1/tasks', { limit, offset, status, timeBy, dayStart, dayEnd })
  return redactTasksBody(res.body, g.showHttp)
}

async function cmdTasksGet(client: CliClientOptions, g: GlobalOpts, parsed: ParsedArgs): Promise<unknown> {
  const id = parsed.positional[2]
  if (id === undefined || !/^\d+$/.test(id)) usageError('用法：ollama-monitor tasks get <id>（id 为数字任务 id）')
  const res = await getJson(client, `/api/ollama-monitor/v1/tasks/${id}`)
  return redactTaskDetail(res.body, g.showHttp, g.showRaw)
}

async function cmdStats(client: CliClientOptions, _g: GlobalOpts, parsed: ParsedArgs): Promise<unknown> {
  const dayStart = requireTs(parsed.options, 'from')
  const dayEnd = requireTs(parsed.options, 'to')
  // /v1/stats 本身无时间窗参数（retention 内全量聚合）；from/to 传了则校验
  // 后忽略并在 limits 标注（不静默丢参数语义——《agent-ops》约定）。
  const res = await getJson(client, '/api/ollama-monitor/v1/stats')
  const body = res.body as Record<string, unknown>
  if (dayStart !== undefined || dayEnd !== undefined) {
    return { ...body, note: '/v1/stats 无时间窗参数，from/to 已忽略（统计窗=保留期，见 capabilities）' }
  }
  return body
}

async function cmdStatsByEndpoint(client: CliClientOptions, _g: GlobalOpts, parsed: ParsedArgs): Promise<unknown> {
  const dayStart = requireTs(parsed.options, 'from')
  const dayEnd = requireTs(parsed.options, 'to')
  const res = await getJson(client, '/api/ollama-monitor/v1/stats/by-endpoint', { dayStart, dayEnd })
  return res.body
}

async function cmdStatsSlow(client: CliClientOptions, _g: GlobalOpts, parsed: ParsedArgs): Promise<unknown> {
  const limit = requireInt(parsed.options, 'limit', { min: 1, max: 1000 }) ?? 20
  const dayStart = requireTs(parsed.options, 'from')
  const dayEnd = requireTs(parsed.options, 'to')
  const res = await getJson(client, '/api/ollama-monitor/v1/stats/slow', { limit, dayStart, dayEnd })
  return res.body
}

async function cmdModelsResident(client: CliClientOptions, _g: GlobalOpts): Promise<unknown> {
  // /ps 是即时快照路由（旧路径，面板同款）；available:false = ollama 不可达，
  // **不是空模型列表**——原样透传，不伪装（《agent-ops》约束）。
  const res = await getJson(client, '/api/ollama-monitor/ps')
  return res.body
}

async function cmdAnomaliesList(client: CliClientOptions, g: GlobalOpts, parsed: ParsedArgs): Promise<unknown> {
  const limit = requireInt(parsed.options, 'limit', { min: 1, max: 1000 }) ?? 100
  const offset = requireInt(parsed.options, 'offset', { min: 0 }) ?? 0
  const type = requireEnum(parsed.options, 'type', ['truncated', 'swa-reprocess', 'http-5xx'])
  const dayStart = requireTs(parsed.options, 'from')
  const dayEnd = requireTs(parsed.options, 'to')
  const res = await getJson(client, '/api/ollama-monitor/v1/anomalies', { limit, offset, type, dayStart, dayEnd })
  return redactAnomaliesBody(res.body, g.showHttp)
}

// ---------------------------------------------------------------------------
// capabilities / help / version
// ---------------------------------------------------------------------------

/** 能力清单（命令、参数、只读属性、支持的 API 版本、已知限制）。 */
export function buildCapabilities(): unknown {
  return {
    client: { name: 'ollama-monitor-cli', version: readPackageVersion(), readOnly: true },
    api: {
      version: API_VERSION,
      prefix: '/api/ollama-monitor',
      note: '薄客户端：全部命令映射到现有 GET 路由，不重算统计、不读 DB/日志。',
    },
    commands: [
      {
        name: 'status',
        readOnly: true,
        description: '监控整体状态：busy、journal 快照、三态区分（监控掉线/解析降级/推理空闲/推理中）、观测时间与版本。',
        args: [],
        endpoints: ['GET /v1/tasks', 'GET /v1/stats', 'GET /v1/version'],
      },
      {
        name: 'tasks list',
        readOnly: true,
        description: '任务列表：分页、时间筛选、状态过滤；保留 API 原始单位与 null。',
        args: [
          { name: '--limit', type: 'int', default: 100, max: 1000 },
          { name: '--offset', type: 'int', default: 0 },
          { name: '--status', type: 'enum', values: ['running', 'completed'] },
          { name: '--time-by', type: 'enum', values: ['start', 'end'], default: 'start' },
          { name: '--from', type: 'int(ms)', desc: '窗口起点（Unix 毫秒，含）' },
          { name: '--to', type: 'int(ms)', desc: '窗口终点（Unix 毫秒，不含）' },
        ],
        endpoints: ['GET /v1/tasks'],
      },
      {
        name: 'tasks get <id>',
        readOnly: true,
        description: '单任务详情。默认不输出 raw 原始日志与 HTTP 来源字段（--show-raw/--show-http 显式开启）。',
        args: [
          { name: '<id>', type: 'int', required: true },
          { name: '--show-raw', type: 'bool', default: false, desc: '输出原始日志行（受授权诊断）' },
          { name: '--show-http', type: 'bool', default: false, desc: '输出 HTTP 来源字段（受授权诊断）' },
        ],
        endpoints: ['GET /v1/tasks/<id>'],
      },
      {
        name: 'stats',
        readOnly: true,
        description: '今日统计 + 按天聚合 + bySlot。无时间窗参数（统计窗=保留期）。',
        args: [],
        endpoints: ['GET /v1/stats'],
      },
      {
        name: 'stats by-endpoint',
        readOnly: true,
        description: '按端点统计（end_ts 时间窗）。',
        args: [
          { name: '--from', type: 'int(ms)' },
          { name: '--to', type: 'int(ms)' },
        ],
        endpoints: ['GET /v1/stats/by-endpoint'],
      },
      {
        name: 'stats slow',
        readOnly: true,
        description: '慢请求榜（total_ms 降序）。',
        args: [
          { name: '--limit', type: 'int', default: 20, max: 1000 },
          { name: '--from', type: 'int(ms)' },
          { name: '--to', type: 'int(ms)' },
        ],
        endpoints: ['GET /v1/stats/slow'],
      },
      {
        name: 'models resident',
        readOnly: true,
        description: '当前模型驻留（host 代理 ollama /api/ps）。available:false=ollama 不可达，不是空列表。',
        args: [],
        endpoints: ['GET /ps'],
      },
      {
        name: 'anomalies list',
        readOnly: true,
        description: '异常清单（有界查询；保留无归属异常，unattributed=true）。',
        args: [
          { name: '--limit', type: 'int', default: 100, max: 1000 },
          { name: '--offset', type: 'int', default: 0 },
          { name: '--type', type: 'enum', values: ['truncated', 'swa-reprocess', 'http-5xx'] },
          { name: '--from', type: 'int(ms)' },
          { name: '--to', type: 'int(ms)' },
        ],
        endpoints: ['GET /v1/anomalies'],
      },
      {
        name: 'capabilities',
        readOnly: true,
        description: '本清单：命令、参数、只读属性、支持的 API 版本、已知限制。',
        args: [],
        endpoints: [],
      },
    ],
    globalArgs: [
      { name: '--base-url', type: 'string', desc: '目标实例 base URL（默认 http://127.0.0.1:3080；环境变量 OLLAMA_MONITOR_BASE_URL）' },
      { name: '--profile', type: 'string', desc: '配置 profile 名（$HOME/.config/ollama-monitor/profiles/<name>.json，{ "baseUrl": ... }）' },
      { name: '--timeout', type: 'int(ms)', default: DEFAULT_TIMEOUT_MS, desc: '单次请求超时上限' },
      { name: '--json', type: 'bool', default: true, desc: '所有查询默认且仅输出 JSON（保留兼容）' },
      { name: '--show-http', type: 'bool', default: false, desc: '输出 HTTP 来源字段与异常 detail 的 ip 段（受授权诊断）' },
      { name: '--show-raw', type: 'bool', default: false, desc: '任务详情输出原始日志行（受授权诊断）' },
    ],
    exitCodes: {
      0: '正常结果（含空结果——空结果不是失败）',
      2: '参数错误',
      4: '连接失败或超时',
      5: '目标实例服务错误（4xx/5xx/非 JSON 响应）',
    },
    knownLimits: [
      'SSE 订阅（/v1/events）、批量导出、修改 Ollama 配置/模型/服务重启不在本 CLI 范围。',
      '只读命令只用允许的 GET；不触发任务或推理、不写任何路由。',
      '服务端 /v1/tasks 的 status 过滤当前仅支持 running/completed；stale 任务状态在列表响应里可见（status 字段），但不能作为 --status 过滤值（服务端枚举未扩展，CLI 会在客户端拦下并报参数错）。',
      'stats 无时间窗参数（统计窗=保留期）；by-endpoint/slow 支持 --from/--to（end_ts 窗口）。',
      '任务详情默认剔除 raw 与 HTTP 来源字段；--show-raw/--show-http 显式开启（受授权诊断）。',
      '目标实例部署版本经 /v1/version 获取；老宿主无此路由时显式报 unknown，不用客户端版本冒充。',
      'API 无鉴权（局域网信任环境）；CLI 不携带任何凭据，也不接受凭据参数。',
    ],
  }
}

function helpText(): string {
  return `ollama-monitor —— 只读观测 CLI（issue #29）

用法：
  ollama-monitor <命令> [参数]

命令：
  status                     监控整体状态（三态区分 + 观测时间 + 版本）
  tasks list                 任务列表（--limit/--offset/--status/--time-by/--from/--to）
  tasks get <id>             单任务详情（默认脱敏 raw 与 HTTP 来源字段）
  stats                      今日统计 + 按天聚合 + bySlot
  stats by-endpoint          按端点统计（--from/--to）
  stats slow                 慢请求榜（--limit/--from/--to）
  models resident            当前模型驻留（ollama 不可达时 available:false）
  anomalies list             异常清单（--limit/--offset/--type/--from/--to）
  capabilities               能力清单（命令/参数/只读属性/API 版本/已知限制）
  --version                  客户端版本

连接：
  --base-url <url>           目标实例（默认 http://127.0.0.1:3080；
                             环境变量 OLLAMA_MONITOR_BASE_URL）
  --profile <name>           配置 profile（$HOME/.config/ollama-monitor/profiles/<name>.json）
  --timeout <ms>             单次请求超时（默认 ${DEFAULT_TIMEOUT_MS}）

输出：stdout 仅 JSON；诊断走 stderr。退出码：0 正常（含空结果）、
2 参数错误、4 连接/超时、5 服务错误。

示例（远程只读观测）：
  ollama-monitor status --json
  ollama-monitor tasks list --status completed --time-by end --limit 50 --json
  ollama-monitor tasks get 123 --json
  ollama-monitor stats by-endpoint --from 1797000000000 --json
  ollama-monitor models resident --json
  ollama-monitor anomalies list --type http-5xx --json
  ollama-monitor capabilities --json
`
}

// ---------------------------------------------------------------------------
// 入口
// ---------------------------------------------------------------------------

export async function runCli(argv: string[], env: Record<string, string | undefined> = process.env, stdout: (s: string) => void = s => process.stdout.write(s), stderr: (s: string) => void = s => process.stderr.write(s)): Promise<number> {
  const parsed = parseArgs(argv)
  const options = parsed.options
  const positional = parsed.positional

  // --version / --help：不连目标实例。
  if (options.version !== undefined) {
    stdout(`${JSON.stringify({ client: { name: 'ollama-monitor-cli', version: readPackageVersion() }, node: process.version })}\n`)
    return EXIT_OK
  }
  if (positional.length === 0 || options.help === true) {
    if (positional.length === 0 && options.help !== true) {
      stderr('缺少命令。运行 ollama-monitor --help 查看用法。\n')
      return EXIT_USAGE
    }
    stdout(helpText())
    return EXIT_OK
  }

  const command = positional[0]
  const sub = positional[1]

  if (command === 'capabilities') {
    stdout(`${JSON.stringify(buildCapabilities(), null, 2)}\n`)
    return EXIT_OK
  }

  const known = new Set(['status', 'tasks', 'stats', 'models', 'anomalies'])
  if (!known.has(command ?? '')) {
    stderr(`未知命令：${command}。运行 ollama-monitor --help 查看用法。\n`)
    return EXIT_USAGE
  }

  // 全局连接选项。
  const { baseUrl, profileError } = resolveBaseUrl(options, env)
  if (profileError !== undefined) {
    stderr(`${profileError}\n`)
    return EXIT_USAGE
  }
  if (baseUrl === '') {
    stderr('--base-url 为空\n')
    return EXIT_USAGE
  }
  const timeoutRaw = requireInt(options, 'timeout', { min: 1 })
  const timeoutMs = timeoutRaw ?? DEFAULT_TIMEOUT_MS
  const client: CliClientOptions = { baseUrl, timeoutMs }
  const g: GlobalOpts = { baseUrl, timeoutMs, showHttp: optBool(options, 'show-http'), showRaw: optBool(options, 'show-raw') }

  try {
    let out: unknown
    // command 已经 known 集合校验（status/tasks/stats/models/anomalies），
    // 这里收窄成字面量联合，让 switch 的 default+never 穷尽护栏成立。
    const cmd = command as 'status' | 'tasks' | 'stats' | 'models' | 'anomalies'
    switch (cmd) {
      case 'status':
        out = await cmdStatus(client)
        break
      case 'tasks':
        if (sub === 'list' || sub === undefined) {
          if (sub === undefined && positional.length > 1) usageError(`未知子命令：tasks ${sub}`)
          out = await cmdTasksList(client, g, parsed)
        } else if (sub === 'get') {
          out = await cmdTasksGet(client, g, parsed)
        } else {
          usageError(`未知子命令：tasks ${sub}（支持 list/get）`)
        }
        break
      case 'stats':
        if (sub === 'by-endpoint') out = await cmdStatsByEndpoint(client, g, parsed)
        else if (sub === 'slow') out = await cmdStatsSlow(client, g, parsed)
        else if (sub === undefined) out = await cmdStats(client, g, parsed)
        else usageError(`未知子命令：stats ${sub}（支持 by-endpoint/slow）`)
        break
      case 'models':
        if (sub === 'resident') out = await cmdModelsResident(client, g)
        else usageError(`未知子命令：models ${sub ?? ''}（支持 resident）`)
        break
      case 'anomalies':
        if (sub === 'list' || sub === undefined) out = await cmdAnomaliesList(client, g, parsed)
        else usageError(`未知子命令：anomalies ${sub}（支持 list）`)
        break
      default: {
        // 穷尽性护栏：联合类型外不可达（AGENTS.md 审查要点 3 的写法）。
        const _x: never = cmd
        void _x
      }
    }
    stdout(`${JSON.stringify(out, null, 2)}\n`)
    return EXIT_OK
  } catch (e) {
    if (e instanceof CliError) {
      if (e.kind === 'usage') { stderr(`${e.message}\n`); return EXIT_USAGE }
      if (e.kind === 'connect') { stderr(`${e.message}\n`); return EXIT_CONNECT }
      if (e.kind === 'badjson') { stderr(`${e.message}\n`); return EXIT_SERVICE }
      stderr(`${e.message}\n`)
      return EXIT_SERVICE
    }
    stderr(`未预期错误：${e instanceof Error ? e.message : String(e)}\n`)
    return EXIT_SERVICE
  }
}

// 直接执行（node src/cli/main.ts / lib/cli.js）时跑入口；被 import 时不跑。
// 注意：Windows 下 process.argv[1] 是反斜杠路径，不能直接拼 file:// URL——
// 用 pathToFileURL 归一（node:url 内置，无依赖）。
const isDirectRun = process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href
if (isDirectRun) {
  runCli(process.argv.slice(2)).then(
    (code) => { process.exitCode = code },
    (e) => {
      process.stderr.write(`CLI 崩溃：${e instanceof Error ? e.stack : String(e)}\n`)
      process.exitCode = EXIT_SERVICE
    },
  )
}
