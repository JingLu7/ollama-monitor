/**
 * Ollama journal line parser: turns raw `journalctl -u ollama` lines into
 * structured task events. Pure functions, no side effects.
 *
 * 迁自 parser.js（06-task A-3，执行书 §二）：逻辑零改动——正则、
 * parseInt/parseFloat、分支顺序、字段全部原样；只加类型标注。
 * 类型单一来源：TaskEvent 从 ./types.ts 导入（真后缀 .ts，禁写 .js，
 * 深度研究书 §五：写 .js 是「tsc 绿、运行时崩」陷阱）。
 */

import type { TaskEvent } from './types.ts'

/** Parse a journal line's timestamp to Unix ms. Returns null if unparseable.
 *  `now` is injectable for tests (defaults to current time; backward compatible). */
export function parseTimestamp(line: string, now: Date = new Date()): number | null {
  // Try ISO format: 2026-12-11T11:13:01+0800
  const isoMatch = line.match(/^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})([+-]\d{2})(\d{2})/)
  if (isoMatch) {
    const iso = `${isoMatch[1]}${isoMatch[2]}:${isoMatch[3]}`
    const t = Date.parse(iso)
    if (!isNaN(t)) return t
  }
  // Try Chinese month/day format: 12月 11 11:13:01 or 12月 11日 11:13:01（"日"字可选）
  // journal 跟随是实时的，行不会来自未来；若拼出的日期比现在晚超过 1 天，
  // 说明是上一年的行被错拼到今年（跨年场景），回退一年。
  const cnMatch = line.match(/^(\d{1,2})月 (\d{1,2})日? (\d{2}):(\d{2}):(\d{2})/)
  if (cnMatch) {
    const year = now.getFullYear()
    const month = parseInt(cnMatch[1]!, 10) - 1
    const day = parseInt(cnMatch[2]!, 10)
    const d = new Date(year, month, day, parseInt(cnMatch[3]!, 10), parseInt(cnMatch[4]!, 10), parseInt(cnMatch[5]!, 10))
    // 先未来回退（阈值 1 天；未来 ≤1 天视为正常，不做钳制）
    if (d.getTime() > now.getTime() + 24 * 3600 * 1000) d.setFullYear(year - 1)
    // 再进位校验：覆盖 2月30、4月31，以及回退后溢出的 2月29（如回退到非闰年）
    if (d.getMonth() !== month || d.getDate() !== day) return null
    return d.getTime()
  }
  return null
}

/** Extract the ollama log message after the process prefix. */
function extractMessage(line: string): string {
  const m = line.match(/ollama\[\d+\]:\s*(.*)$/)
  return m ? m[1]! : line
}

/**
 * P0-4 A-3-2 推理端点集合（深度研究书 §2.1 定稿，+embed 类预留）：
 * 只有 POST 且 path 命中本集合的 GIN 行才参与任务匹配（inference=true）。
 * 定稿集合写作 `/v1/messages?beta=true`；实现按「去 query 后的基路径」匹配，
 * 覆盖 query 变体（beta=true 是 ollama 当前唯一形态，去 query 匹配只放宽
 * 不收紧——非推理 GET/HEAD 与 count_tokens//api/show//api/me 等 POST 仍被排除）。
 */
const INFERENCE_ENDPOINTS = new Set([
  '/v1/chat/completions',
  '/v1/messages',
  '/api/chat',
  '/api/generate',
  '/v1/completions',
  '/api/embed',
  '/v1/embeddings',
])

/** GIN path → 是否推理端点（query 剥离后匹配基路径）。 */
function isInferenceEndpoint(path: string): boolean {
  if (path === '') return false
  const base = path.split('?')[0]!
  return INFERENCE_ENDPOINTS.has(base)
}

/** Parse one journal line into a task event object, or null if not task-relevant. */
export function parseLine(line: string, now: Date = new Date()): TaskEvent | null {
  const ts = parseTimestamp(line, now)
  const msg = extractMessage(line)
  let m: RegExpMatchArray | null

  // Task start: "slot launch_slot_: id  0 | task 106882 | processing task, is_child = 0"
  m = msg.match(/id\s+(\d+)\s*\|\s*task\s+(\d+)\s*\|\s*processing task/)
  if (m) return { ts, taskId: parseInt(m[2]!, 10), kind: 'task-start', data: { slotId: parseInt(m[1]!, 10) } }

  // New prompt: "slot   operator(): id  0 | task 106882 | new prompt, n_ctx_slot = 524288, n_keep = 4, task.n_tokens = 30"
  m = msg.match(/id\s+(\d+)\s*\|\s*task\s+(\d+)\s*\|\s*new prompt,\s*n_ctx_slot\s*=\s*(\d+),\s*n_keep\s*=\s*(\d+),\s*task\.n_tokens\s*=\s*(\d+)/)
  if (m) return {
    ts, taskId: parseInt(m[2]!, 10), kind: 'new-prompt',
    data: { slotId: parseInt(m[1]!, 10), nCtxSlot: parseInt(m[3]!, 10), nKeep: parseInt(m[4]!, 10), nTokens: parseInt(m[5]!, 10) },
  }

  // Cache hit: "slot   operator(): id  0 | task 106882 | restored context checkpoint (pos_min = ..., n_past = 210261, ...)"
  m = msg.match(/task\s+(\d+)\s*\|\s*restored context checkpoint.*n_past\s*=\s*(\d+)/)
  if (m) return { ts, taskId: parseInt(m[1]!, 10), kind: 'cache-hit', data: { nPast: parseInt(m[2]!, 10) } }

  // Cache miss: "slot   operator(): id  0 | task 106882 | forcing full prompt re-processing due to lack of cache data"
  m = msg.match(/task\s+(\d+)\s*\|\s*forcing full prompt re-processing/)
  if (m) return { ts, taskId: parseInt(m[1]!, 10), kind: 'cache-miss', data: {} }

  // Cached tokens: "slot   operator(): id  0 | task 106882 | cached n_tokens = 282756, memory_seq_rm [282756, end)"
  m = msg.match(/task\s+(\d+)\s*\|\s*cached n_tokens\s*=\s*(\d+)/)
  if (m) return { ts, taskId: parseInt(m[1]!, 10), kind: 'cached-tokens', data: { nTokens: parseInt(m[2]!, 10) } }

  // Init sampler: "slot init_sampler: id  0 | task 106882 | init sampler, took 26.10 ms, tokens: text = 213845, total = 213845"
  m = msg.match(/task\s+(\d+)\s*\|\s*init sampler, took\s+([\d.]+)\s*ms/)
  if (m) return { ts, taskId: parseInt(m[1]!, 10), kind: 'init-sampler', data: { ms: parseFloat(m[2]!) } }

  // Sampler chain: "slot launch_slot_: id  0 | task 106882 | sampler chain: logits -> ?penalties -> ..."
  m = msg.match(/task\s+(\d+)\s*\|\s*sampler chain:\s*(.+)/)
  if (m) return { ts, taskId: parseInt(m[1]!, 10), kind: 'sampler-chain', data: { chain: m[2]!.trim() } }

  // Sampler params line: "        repeat_last_n = 64, repeat_penalty = 1.000, ..."
  m = msg.match(/^\s+(repeat_last_n\s*=.*|top_k\s*=.*|mirostat\s*=.*|dry_multiplier\s*=.*)$/)
  if (m) return { ts, taskId: null, kind: 'sampler-params-line', data: { text: m[1]!.trim() } }

  // Checkpoint created: "slot create_check: id  0 | task 106882 | created context checkpoint 31 of 32 (pos_min = ..., size = 63.094 MiB)"
  m = msg.match(/task\s+(\d+)\s*\|\s*created context checkpoint\s+(\d+)\s+of\s+(\d+).*size\s*=\s*([\d.]+)\s*MiB/)
  if (m) return {
    ts, taskId: parseInt(m[1]!, 10), kind: 'checkpoint-created',
    data: { index: parseInt(m[2]!, 10), total: parseInt(m[3]!, 10), sizeMiB: parseFloat(m[4]!) },
  }

  // Checkpoint erased: "slot create_check: id  0 | task 106882 | erasing context checkpoint too close ... size = 63.094 MiB"
  m = msg.match(/task\s+(\d+)\s*\|\s*erasing context checkpoint.*size\s*=\s*([\d.]+)\s*MiB/)
  if (m) return { ts, taskId: parseInt(m[1]!, 10), kind: 'checkpoint-erased', data: { sizeMiB: parseFloat(m[2]!) } }

  // Checkpoint invalidated: "slot   operator(): id  0 | task 106882 | erased invalidated context checkpoint (pos_min = ..., n_swa = 0, ...)"
  m = msg.match(/task\s+(\d+)\s*\|\s*erased invalidated context checkpoint/)
  if (m) return { ts, taskId: parseInt(m[1]!, 10), kind: 'checkpoint-invalidated', data: {} }

  // Prompt eval (prefill): "slot print_timing: id  0 | task 106577 | prompt eval time =     525.71 ms /  1260 tokens (    0.42 ms per token,  2396.75 tokens per second)"
  m = msg.match(/task\s+(\d+)\s*\|\s*prompt eval time\s*=\s*([\d.]+)\s*ms\s*\/\s*(\d+)\s*tokens\s*\(\s*([\d.]+)\s*ms per token,\s*([\d.]+)\s*tokens per second\)/)
  if (m) return {
    ts, taskId: parseInt(m[1]!, 10), kind: 'prompt-eval',
    data: { ms: parseFloat(m[2]!), tokens: parseInt(m[3]!, 10), msPerToken: parseFloat(m[4]!), tokPerSec: parseFloat(m[5]!) },
  }

  // Eval (decode): "slot print_timing: id  0 | task 106577 |        eval time =    3132.16 ms /   300 tokens (   10.48 ms per token,    95.46 tokens per second)"
  m = msg.match(/task\s+(\d+)\s*\|\s*eval time\s*=\s*([\d.]+)\s*ms\s*\/\s*(\d+)\s*tokens\s*\(\s*([\d.]+)\s*ms per token,\s*([\d.]+)\s*tokens per second\)/)
  if (m) return {
    ts, taskId: parseInt(m[1]!, 10), kind: 'eval',
    data: { ms: parseFloat(m[2]!), tokens: parseInt(m[3]!, 10), msPerToken: parseFloat(m[4]!), tokPerSec: parseFloat(m[5]!) },
  }

  // Total: "slot print_timing: id  0 | task 106577 |       total time =    3657.87 ms /  1560 tokens"
  m = msg.match(/task\s+(\d+)\s*\|\s*total time\s*=\s*([\d.]+)\s*ms\s*\/\s*(\d+)\s*tokens/)
  if (m) return { ts, taskId: parseInt(m[1]!, 10), kind: 'total', data: { ms: parseFloat(m[2]!), tokens: parseInt(m[3]!, 10) } }

  // Live progress: "slot print_timing: id  0 | task 106577 | n_gen =    287, tg =  95.30 t/s, tg_3s =  95.63 t/s"
  m = msg.match(/task\s+(\d+)\s*\|\s*n_gen\s*=\s*(\d+),\s*tg\s*=\s*([\d.]+)\s*t\/s/)
  if (m) return { ts, taskId: parseInt(m[1]!, 10), kind: 'n-gen', data: { nGen: parseInt(m[2]!, 10), tg: parseFloat(m[3]!) } }

  // Graphs reused: "slot print_timing: id  0 | task 106577 |    graphs reused =     101505"
  m = msg.match(/task\s+(\d+)\s*\|\s*graphs reused\s*=\s*(\d+)/)
  if (m) return { ts, taskId: parseInt(m[1]!, 10), kind: 'graphs-reused', data: { count: parseInt(m[2]!, 10) } }

  // Graph reallocs: "slot print_timing: id  0 | task 106577 |   graph reallocs =          0    /     0        (same size) / (changed size)"
  m = msg.match(/task\s+(\d+)\s*\|\s*graph reallocs\s*=\s*(\d+)\s*\/\s*(\d+)/)
  if (m) return { ts, taskId: parseInt(m[1]!, 10), kind: 'graph-reallocs', data: { same: parseInt(m[2]!, 10), changed: parseInt(m[3]!, 10) } }

  // Release (task end): "slot      release: id  0 | task 106577 | stop processing: n_tokens = 219571, truncated = 0"
  m = msg.match(/task\s+(\d+)\s*\|\s*stop processing:\s*n_tokens\s*=\s*(\d+),\s*truncated\s*=\s*(\d+)/)
  if (m) return { ts, taskId: parseInt(m[1]!, 10), kind: 'release', data: { nTokens: parseInt(m[2]!, 10), truncated: m[3] === '1' } }

  // Idle: "srv  update_slots: all slots are idle"
  if (msg.includes('all slots are idle')) return { ts, taskId: null, kind: 'idle', data: {} }

  // GIN HTTP complete: "[GIN] 2026-12-11 - 11:13:01 | 200 |    4.48s |  192.168.10.239 | POST     \"/v1/chat/completions\""
  if (msg.includes('[GIN]')) {
    const parts = msg.split('|')
    if (parts.length >= 5) {
      const status = parseInt(parts[1]!.trim(), 10)
      const durStr = parts[2]!.trim()
      const ip = parts[3]!.trim()
      const methodPath = parts[4]!.trim()
      // P0-4 A-3-1 分钟时长解析（深度研究书 §3 / 执行书 §二 A-3）：gin 框架
      // 对 ≥1 分钟的请求输出 `NmNs` / `NmN.Ns`（如 `1m20s`），旧正则只认
      // `4.48s`/`3.29ms`/`123µs`，12-11 全天 20%（1957/9800）GIN 行 seconds
      // 被吞成 0。先认分钟格式（分×60 + 秒），再走原有秒/毫秒/微秒分支。
      let seconds = 0
      const minDurMatch = durStr.match(/^(\d+)m(\d+(?:\.\d+)?)s?$/)
      if (minDurMatch) {
        seconds = parseInt(minDurMatch[1]!, 10) * 60 + parseFloat(minDurMatch[2]!)
      } else {
        const durMatch = durStr.match(/^([\d.]+)(m?s|µs)$/)
        if (durMatch) {
          seconds = parseFloat(durMatch[1]!)
          if (durMatch[2] === 'ms') seconds /= 1000
          else if (durMatch[2] === 'µs') seconds /= 1_000_000
        }
      }
      const mpMatch = methodPath.match(/^(\w+)\s+"([^"]+)"/)
      const method = mpMatch ? mpMatch[1]! : ''
      const path = mpMatch ? mpMatch[2]! : ''
      if (!isNaN(status)) {
        // P0-4 A-3-2 method/path 过滤（执行书 §二 A-3，已实证在漏：生产库 18
        // 任务被挂 GET 字段）：parser 层集中判定，事件带 inference 布尔，
        // index.js 只对 inference=true 的行做任务匹配；GET/HEAD/非推理 POST
        // （count_tokens、/api/show、/api/me 等）只落原始日志。
        // 推理端点集合：深度研究书 §2.1 定稿（+embed 类预留）。
        const inference = method === 'POST' && isInferenceEndpoint(path)
        return { ts, taskId: null, kind: 'gin', data: { status, seconds, ip, method, path, inference } }
      }
    }
  }

  // Prompt memory: "srv        update:    - prompt 0x494c6300:  219571 tokens, checkpoints: 31,  7389.695 MiB"
  m = msg.match(/prompt\s+0x[0-9a-f]+:\s*(\d+)\s*tokens,\s*checkpoints:\s*(\d+),\s*([\d.]+)\s*MiB/)
  if (m) return { ts, taskId: null, kind: 'prompt-mem', data: { tokens: parseInt(m[1]!, 10), checkpoints: parseInt(m[2]!, 10), mib: parseFloat(m[3]!) } }

  return null
}

/** Parse multiple journal lines into task events. */
export function parseLines(lines: string[], now: Date = new Date()): TaskEvent[] {
  const events: TaskEvent[] = []
  for (const line of lines) {
    const event = parseLine(line, now)
    if (event !== null) events.push(event)
  }
  return events
}
