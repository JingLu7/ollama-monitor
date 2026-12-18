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

/**
 * 行尾 CR 剥离（issue #3）：Windows 检出下若 fixture/日志行带尾部 \r
 * （core.autocrlf / gitattributes 未钉死时 w/crlf），JS 正则的 `$`（无 m
 * 标志）不匹配 \r 结尾——`(.*)$`、`…$` 等锚点全部失配，SS-1/2/3/7 等用例
 * 曾因此失败。journal 生产链路行来自 journalctl stdout（LF），不受影响；
 * 此处在 parseLine/parseTimestamp 入口统一剥掉尾部 \r，让 parser 对
 * LF/CRLF 两种来源都给出相同结果（parseLines 逐行委托，同样覆盖）。
 */
function stripTrailingCR(line: string): string {
  return line.endsWith('\r') ? line.slice(0, -1) : line
}

/** Parse a journal line's timestamp to Unix ms. Returns null if unparseable.
 *  `now` is injectable for tests (defaults to current time; backward compatible).
 *
 *  P2-3（15-task 拍板 #4）：journal 跟随改用 `-o short-iso-precise`（微秒精度，
 *  如 `2026-12-16T23:46:31.986259+0800`）——降采样 peakTs 要带毫秒（同秒双
 *  state 行间隔可低至 0.4s，秒级截断丢失峰值位置，深度研究书 §七.1），
 *  short-iso 秒级精度不够。ISO 分支扩展可选小数秒捕获组：`.986259` → 986ms
 *  （Date.parse 接受 `.986259` 微秒部分、截断到毫秒；无小数部分的旧格式行
 *  行为不变——回归对比 compare.test.ts 全等）。 */
export function parseTimestamp(line: string, now: Date = new Date()): number | null {
  line = stripTrailingCR(line)
  // Try ISO format: 2026-12-11T11:13:01+0800（可选小数秒 .986259）
  const isoMatch = line.match(/^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(\.\d+)?([+-]\d{2})(\d{2})/)
  if (isoMatch) {
    const iso = `${isoMatch[1]}${isoMatch[2] ?? ''}${isoMatch[3]}:${isoMatch[4]}`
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
  line = stripTrailingCR(line)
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

  // Prompt progress (prefill live, P1-3 / 09-task A-2): "slot print_timing: id  0 | task 143478 | prompt processing, n_tokens =  282982, progress = 1.00, t =  53.58 s / 5281.30 tokens per second"
  // 分支放 prompt-eval 之前（意见书 §3.1/§7.1：锚点不同无碰撞，按日志时序进度行先出现）。
  // progress 是 prefill 阶段内进度（0–1，非任务完成度）；tSec 备用（状态机/UI 不消费）；
  // tokPerSec 是累计平均速度 R（深度研究书 §三）。taskId 用 parseInt（task 0 是合法值，
  // 状态机/service 侧一律 taskId !== null 严格比较，禁真值判断，深度研究书 §五）。
  m = msg.match(/task\s+(\d+)\s*\|\s*prompt processing,\s*n_tokens\s*=\s*(\d+),\s*progress\s*=\s*([\d.]+),\s*t\s*=\s*([\d.]+)\s*s\s*\/\s*([\d.]+)\s*tokens per second/)
  if (m) return {
    ts, taskId: parseInt(m[1]!, 10), kind: 'prompt-progress',
    data: { nTokens: parseInt(m[2]!, 10), progress: parseFloat(m[3]!), tSec: parseFloat(m[4]!), tokPerSec: parseFloat(m[5]!) },
  }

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
        // P1-5（11-task 阶段 1，《06》四.5）：gin 事件附带原始时长字符串
        // （durStr 原文 trim）。http_seconds=0 不代表真实 0 时长——parser 时长
        // 正则解析不了复合时长（1h2m3s、裸 2m 等）会落 0，anomalies 的 detail
        // 记原始字符串规避歧义。只加字段、不改任何现有字段语义（逻辑零改动）。
        return { ts, taskId: null, kind: 'gin', data: { status, seconds, ip, method, path, inference, durationRaw: durStr } }
      }
    }
  }

  // Prompt memory: "srv        update:    - prompt 0x494c6300:  219571 tokens, checkpoints: 31,  7389.695 MiB"
  m = msg.match(/prompt\s+0x[0-9a-f]+:\s*(\d+)\s*tokens,\s*checkpoints:\s*(\d+),\s*([\d.]+)\s*MiB/)
  if (m) return { ts, taskId: null, kind: 'prompt-mem', data: { tokens: parseInt(m[1]!, 10), checkpoints: parseInt(m[2]!, 10), mib: parseFloat(m[3]!) } }

  // P2-1（13-task A-2）：slot 选择结论行（slot-select kind，只解析两种 selected
  // 结论行）。实测行形态：
  //   `slot select: id  0 | task -1 | selected slot by LCP similarity, f_sim_best = 0.680 (> 0.100 thold), f_keep = 0.733`
  //   `slot select: id  0 | task -1 | selected slot by LRU, n_tokens = 1285, t_last = 3637896474664`
  // `task -1` 是占位前缀、**不是** taskId：本分支显式匹配 `task\s+-1` 并返回
  // taskId: null（不复用现有 `task\s+(\d+)` 模式——它实测不匹配 -1，也不得把
  // -1 收成合法 taskId），归属由状态机 pending-slot 缓存处理（A-5，selected 行
  // 在 processing task 之前到达、与任务 1:1 实测 33626/33626）。
  // slotId 从行首 `select: id N` 捕获（实测窗口内全部 id 0）。
  // 已知变体本期不解析（注释登记 + 反例单测钉死，拍板 #5/#6）：
  // - `srv find_better: ...` 候选比较行（11 万条/天 = selected 的 10 倍、全部
  //   无任务前缀、是证据不是结论；绑 P1-1 批量写后二期评估，13-task 执行书 §六）
  // - `checking sim = ...` 中间比较行（信息与 selected 行 f_sim_best 重叠）
  // - `selected slot by id (N)` 变体（二进制格式串存在、3 天窗口 0 条出现，
  //   NUM_PARALLEL=1 下不触发；解析成第三类 reason 属过度设计，拍板 #6）
  const slotPrefix = msg.match(/select:\s*id\s+(\d+)\s*\|\s*task\s+-1\s*\|\s*(.*)$/)
  if (slotPrefix) {
    const slotId = parseInt(slotPrefix[1]!, 10)
    const rest = slotPrefix[2]!
    // LCP 结论行（新版，实测 21,600 条/3 天）。括号比较段 ` (> 0.100 thold)`
    // 不得吞进数值：f_sim_best 的捕获组到 ` (` 前为止。
    m = rest.match(/^selected slot by LCP similarity, f_sim_best = ([\d.]+) \(> ([\d.]+) thold\), f_keep = ([\d.]+)/)
    if (m) return {
      ts, taskId: null, kind: 'slot-select',
      data: { reason: 'similarity', slotId, fSim: parseFloat(m[1]!), thold: parseFloat(m[2]!), fKeep: parseFloat(m[3]!) },
    }
    // LRU 结论行。**n_tokens 设可选捕获组**：旧版 ollama runner 库格式串无此
    // 字段（`selected slot by LRU, t_last = %ld`，深度研究书 §六 版本漂移），
    // 按单一格式写正则在降级/回滚时静默丢数据。
    m = rest.match(/^selected slot by LRU(?:, n_tokens = (\d+))?, t_last = (\d+)/)
    if (m) return {
      ts, taskId: null, kind: 'slot-select',
      data: { reason: 'lru', slotId, nTokens: m[1] !== undefined ? parseInt(m[1]!, 10) : null, tLast: parseInt(m[2]!, 10) },
    }
    // 前缀命中但结论行不属两种已知变体（如 checking sim 行也带同前缀）：
    // 不猜、不落字段，继续走后续分支（最终 return null，原始行也不落）。
  }

  // ===== P2-2（14-task A-2，执行书 §二）：模型加载/显存/内存 8 个 kind =====
  // 这些行全部不带 taskId（无 `task N` 前缀），**不进任务状态机**——service
  // 独立分支处理（A-4）。分支放 return null 之前；全部锚定行首（`^`），
  // 反例（offloading 分项行、creating indexer、starting llama-server、
  // reloading model）落 null，单测钉死（《05》P2-2 反例清单）。

  // 完成锚：`msg="llama-server started in 24.29 seconds"`（extractMessage 只剥
  // `ollama[N]:` 进程前缀，消息内还有 `time=... source=... ` 前缀——故本 kind
  // 及 template-selection/gpu-memory/sys-memory 三个 msg=" 行锚定 `msg="` 子串
  // 而非行首；load_tensors/llama_kv_cache 行无此内部前缀，仍锚行首）。durationMs = 浮点秒×1000 取整（05 用例口径
  // 24.29→24290）。**同一次加载双打**（实测间隔 20~30ms、数值差 0.02~0.05s；
  // 根因 = 调度器重载确认路径再次进入等待循环，llama_server.go:1471 单处打印，
  // 不是日志 bug，勿想去掉一条）——去重在状态机层：距上一完成锚 <5s 且期间
  // 无新开始锚 → 合并取后一条 durationMs（讨论书 §二.2 实测：相邻加载最小
  // 间隔 28s，5s 窗口两边余量都大）。
  m = msg.match(/msg="llama-server started in (\d+(?:\.\d+)?) seconds"/)
  if (m) return { ts, taskId: null, kind: 'model-load-anchor', data: { durationMs: Math.round(parseFloat(m[1]!) * 1000) } }

  // 开始锚：`load_tensors: loading model tensors, this can take a while... (load_mode = mmap)`。
  // 不带模型名（模型名唯一来源是 template-selection 行，讨论书 §二.2）。
  m = msg.match(/^load_tensors: loading model tensors, this can take a while/)
  if (m) return { ts, taskId: null, kind: 'model-load-start', data: {} }

  // 分层总数行：`load_tensors: offloaded 42/42 layers to GPU`（**offloaded 总数行**，
  // 不是 offloading 分项行——`offloading output layer` / `offloading 40 repeating
  // layers` 是分项、不解析，执行书 §二 A-2「已知变体，本期不解析」；实测
  // offloaded 行每加载恰 1 条不重复，讨论书 §三.2）。
  m = msg.match(/^load_tensors: offloaded (\d+)\/(\d+) layers to GPU/)
  if (m) return { ts, taskId: null, kind: 'model-load-layers', data: { gpu: parseInt(m[1]!, 10), total: parseInt(m[2]!, 10) } }

  // KV buffer 行：`llama_kv_cache:      CUDA0 KV buffer size = 10240.00 MiB`。
  // 一次加载固定双行（讨论书 §二.1 实测 18/18 配对、第一条恒大 0 例外）：
  // 大行 = 主 KV（K+V，V>0）、小行 = indexer（QSA）K-only 缓存（V=0，
  // llama_memory_hybrid_idx 创建，llama.cpp 注释"won't cache V tensors"，
  // 深度研究书 §二.3）。**取最大 = 主 KV、取较小 = indexer、求和排除**
  // （求和虚高 25% 且两 buffer 物理分开无意义，深度研究书 §二.4）——
  // max/min 区分在状态机层做（对打印顺序鲁棒），parser 只出 mib。
  m = msg.match(/^llama_kv_cache:\s+CUDA0 KV buffer size =\s+([\d.]+) MiB/)
  if (m) return { ts, taskId: null, kind: 'kv-buffer', data: { mib: parseFloat(m[1]!) } }

  // KV 明细行：`llama_kv_cache: size = 10240.00 MiB (524288 cells,  10 layers,  1/1 seqs), K (f16): 5120.00 MiB, V (f16): 5120.00 MiB`。
  // 与 kv-buffer 行配对（每 CUDA0 行紧跟一条同值明细，llama-kv-cache.cpp:280/287
  // 打印源）。cells/layers 取主 KV 明细行（主 KV 与 indexer cells 相同，
  // 深度研究书 §二.4）。**两条前缀不同**（`CUDA0 KV buffer size =` vs `size =`），
  // 正则互不吞（反例单测钉死）。
  m = msg.match(/^llama_kv_cache:\s+size =\s+([\d.]+) MiB \((\d+) cells,\s+(\d+) layers,\s+\d+\/\d+ seqs\), K \([^)]*\):\s*([\d.]+) MiB, V \([^)]*\):\s*([\d.]+) MiB/)
  if (m) return {
    ts, taskId: null, kind: 'kv-detail',
    data: { mib: parseFloat(m[1]!), cells: parseInt(m[2]!, 10), layers: parseInt(m[3]!, 10), kMiB: parseFloat(m[4]!), vMiB: parseFloat(m[5]!) },
  }

  // 模型名唯一来源：`msg="template selection" model=registry.ollama.ai/library/qwen4-35b-a3b:latest selected=...`。
  // 实测与加载次数严格 1:1、紧跟完成锚同秒到达（讨论书 §二.2 实测 10:10）。
  // 存裸名：去 registry 前缀（registry.ollama.ai/library/），取 `:` 前的名字
  // （`qwen4-35b-a3b`），与 tasks 表 model 字段口径一致。与 `loading model
  // tensors` 行都含 "model" 字样但锚点不同（`msg="template selection"` vs
  // `load_tensors: loading`），不互吞（反例单测钉死）。
  m = msg.match(/msg="template selection" model=(\S+)/)
  if (m) {
    const full = m[1]!
    const last = full.split('/').pop() ?? full
    const bare = last.split(':')[0] ?? last
    return { ts, taskId: null, kind: 'template-selection', data: { model: bare } }
  }

  // 显存采样行：`msg="gpu memory" id=0 library=CUDA available="46.5 GiB" free="47.0 GiB" minimum="457.0 MiB" overhead="0 B"`。
  // sched.go load() 内、加载前置快照（非周期采样；available = free − overhead
  // − minimum，sched.go:676-686 语义）。单位换算写死（《06》字典）：GiB→MiB
  // ×1024 取整；MiB 原样；B ÷1024 取整（仅 overhead 出现 B）。**行到达即采样**
  // （讨论书 §三.8：不为"加载时采样"单独写关联逻辑；个别加载伴随多次调度决策
  // 会多记点，属"采样点连线"语义本来含义）。**单卡恒定局限**：单卡 4090 常驻
  // 下各行值恒定（实测 20 条全 46.5/47.0 GiB），折线平线属正常不是 bug。
  m = msg.match(/msg="gpu memory" id=(\d+) library=\S+ available="([\d.]+) (GiB|MiB)" free="([\d.]+) (GiB|MiB)" minimum="([\d.]+) (MiB|B)" overhead="([\d.]+) (B|MiB)"/)
  if (m) return {
    ts, taskId: null, kind: 'gpu-memory',
    data: {
      availableMiB: toMiB(parseFloat(m[2]!), m[3]!),
      freeMiB: toMiB(parseFloat(m[4]!), m[5]!),
      minimumMiB: toMiB(parseFloat(m[6]!), m[7]!),
      overheadMiB: toMiB(parseFloat(m[8]!), m[9]!),
    },
  }

  // 内存采样行：`msg="system memory" total="15.3 GiB" free="11.2 GiB" free_swap="22.2 GiB"`。
  // 与 gpu memory 行同属一次加载决策、几乎同时到达（实测同毫秒）；两行各写
  // 一条 memory metric（采样点=行到达时刻）。free_swap 对"为什么变慢"
  // （swap 抖动）是重要信号（意见书 §二-2d）。
  m = msg.match(/msg="system memory" total="([\d.]+) (GiB|MiB)" free="([\d.]+) (GiB|MiB)" free_swap="([\d.]+) (GiB|MiB)"/)
  if (m) return {
    ts, taskId: null, kind: 'sys-memory',
    data: {
      totalMiB: toMiB(parseFloat(m[1]!), m[2]!),
      freeMiB: toMiB(parseFloat(m[3]!), m[4]!),
      freeSwapMiB: toMiB(parseFloat(m[5]!), m[6]!),
    },
  }

  // 已知变体，本期不解析（执行书 §二 A-2 注释登记 + 《05》反例单测钉死）：
  // - `load_tensors: offloading output layer to GPU` / `offloading 40 repeating
  //   layers to GPU`（分项行，只取 offloaded 总数行）；
  // - `operator(): creating indexer KV cache, size = 524288 cells`（indexer 创建
  //   行，KV 数值已由 kv-buffer 行覆盖）；
  // - `msg="starting llama-server" cmd=...`（已有调度日志归属，勿重复）；
  // - `msg="reloading model" reason=...`（与加载 1:1 辅助锚，不解析；双打根因
  //   注释见上，不需要真解析它）。

  // ===== P2-3（15-task A-2，执行书 §二）：缓存池/保存耗时 3 个 kind =====
  // 这些行全部不带有效 taskId（save took 行的 `task -1` 是占位前缀、不是
  // taskId），**不进任务状态机**——service 独立分支处理（A-4）。分支放
  // return null 之前；反例（意见书 §三.6 不互吞清单 + est 反例 + 畸形行）
  // 落 null 或正确 kind，单测钉死（《05》P2-3 反例清单）。

  // 缓存池水位快照行：`srv        update:  - cache state: 20 prompts, 7181.898 MiB (limits: 8192.000 MiB, 524288 tokens, 524288 est)`。
  // limitMiB 只取 limits 第一个数字（水位百分比唯一分母，**不得假设恒 8192**，
  // 用户可配 `--cache-ram`；拍板 #3）；token 上限（第二个数字，随模型重载变、
  // 实测 524288/262144 两变体）与 est（第三个数字，动态 token 上限、空缓存时
  // = 字节数 8589934592）**不进 data**——est 反例钉死（深度研究书 §2.4 第 3 条：
  // 不得把 8589934592 解析成"token 上限 85 亿"）。锚定 `cache state:` 子串，
  // 与 prompt-mem 行（`prompt 0x...`，同为 srv update 前缀）不互吞。
  // 同秒双 state 行 = 两次连续更新各自完成后的状态，各解析一条、不去重
  // （深度研究书 §四；"当前水位"取后一条由查询层定）。
  m = msg.match(/cache state:\s+(\d+)\s+prompts?,\s+([\d.]+)\s+MiB\s+\(limits:\s+([\d.]+)\s+MiB,\s+(\d+)\s+tokens?,\s+(\d+)\s+est\)/)
  if (m) return {
    ts, taskId: null, kind: 'cache-state',
    data: { promptCount: parseInt(m[1]!, 10), sizeMiB: parseFloat(m[2]!), limitMiB: parseFloat(m[3]!) },
  }

  // 保存耗时行两个计时段（同一 kind，按命中锚点分半段；意见书 §三.2）：
  // - save 半段：`slot  prompt_save: id  0 | task -1 | prompt cache save took 73.58 ms`
  //   → data {saveMs, updateMs: null}（`task -1` 是占位前缀、taskId 恒 null，
  //   与 slot-select 行同惯例）；
  // - update 半段：`srv  update_promp: prompt cache update took 73.67 ms`
  //   → data {saveMs: null, updateMs}。
  // update 计时 = save + restore + update 三步之和，差值 = restore 耗时
  // （深度研究书 §七.3，server-context.cpp:1867）。两半段正则互不吞
  // （`save took` vs `update took` 锚点不同，反例单测钉死）。进配对状态机
  // （5s 窗口）合并成一条 cache-save，残缺照落不丢弃（A-3）。
  m = msg.match(/prompt cache save took ([\d.]+) ms/)
  if (m) return { ts, taskId: null, kind: 'cache-save-time', data: { saveMs: parseFloat(m[1]!), updateMs: null } }
  m = msg.match(/prompt cache update took ([\d.]+) ms/)
  if (m) return { ts, taskId: null, kind: 'cache-save-time', data: { saveMs: null, updateMs: parseFloat(m[1]!) } }

  // 单次保存大小行：`srv   prompt_save:  - saving prompt with length 135995, total state size = 100.176 MiB (draft: 0.000 MiB)`。
  // saveLength/saveSizeMiB 是可选字段（cache-save value 的 saveLength/saveSizeMiB
  // 来源）。与 `cache state` 行不互吞（不同锚点，反例单测钉死）；draft 分量
  // （本机恒 0.000）不进 data。按 5s 窗口关联进配对事件；配不上单独落
  // 一条 cache-save（saveMs/updateMs 为 null，A-4）。
  m = msg.match(/saving prompt with length (\d+), total state size = ([\d.]+) MiB/)
  if (m) return { ts, taskId: null, kind: 'cache-save-size', data: { saveLength: parseInt(m[1]!, 10), saveSizeMiB: parseFloat(m[2]!) } }

  // 已知变体，本期不解析（15-task 执行书 §二 A-2 注释登记 + 《05》反例单测钉死）：
  // - `srv  update_promp: updating prompt cache`（更新开始标记，约 2300 条/天；
  //   无数据价值——计时已由 save/update took 两行覆盖，只是开始标记）；
  // - `srv          load: slot 0: prompt cache restore took N ms`（restore 耗时
  //   = update − save 差值可推算，不单独解析，防字段冗余）。

  return null
}

/**
 * 单位换算到 MiB（《06》字段字典写死）：GiB ×1024 取整；MiB 原样；B ÷1024
 * 取整（仅 gpu memory 行的 overhead 字段出现 B）。NaN 返回 null 由调用方
 * 防御（正则已保证 `[\d.]+`，理论不出 NaN；此处兜底不抛）。
 */
function toMiB(value: number, unit: string): number {
  if (unit === 'GiB') return Math.round(value * 1024)
  if (unit === 'B') return Math.round(value / 1024)
  return value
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
