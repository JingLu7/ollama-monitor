/**
 * 状态机纯函数（07-task A-4，执行书 §二）：吸收 index.js processLine 的
 * 21 个 case 分支（现状代码原样，03/04/05 已落地的修复连修复一起搬）。
 *
 * 设计（执行书 1.27 定稿「显式可变」+ 1.16 穷尽断言）：
 * - `applyEvent(task, event, ctx)` 显式可变（现状 index.js 原地改，搬家最小
 *   改动；《04-开发规格书》模块边界 2 二选一定稿）。
 * - `ctx` 承载副作用依赖（service 侧回调）；`ApplyResult` 承载纯输出。
 * - 状态流转规则只在这里（《04》模块边界 2）。
 * - switch 必须 `default: { const _x: never = e }` 穷尽断言（1.16；types.ts
 *   文件头约束 3）。
 * - stale 终态守卫、lastEventTs 刷新、currentTaskId 清理、GIN inference 过滤、
 *   unmatched 集合维护——全部按 index.js 现状代码搬（03/04 已落地的修复连
 *   修复一起搬），不新写逻辑。
 *
 * 留在 host 的（碰 Map/DB，非纯函数）：getMostRecentActiveTask/matchHttpCandidate/
 * getOrCreateTask/rowToTask/checkBusy/scanStale/startupReconcile/persistTask——
 * 见 service.ts。
 */
import type { MemoryTask, TaskEvent, PendingSlotDecision } from './types.ts'

/**
 * applyEvent 的副作用依赖（service 侧实现，纯函数只调不碰内部状态）。
 * 签名按 index.js processLine 现状调用点逐一对应。
 */
export interface ApplyEventContext {
  /** 取/建任务记录（taskId 有值的事件）。 */
  getOrCreateTask(taskId: number): MemoryTask
  /** prompt-mem 匹配：start_ts 在 ts 前 2 分钟窗内、start_ts 最大的待匹配任务。 */
  getMostRecentActiveTask(ts: number | null): MemoryTask | null
  /**
   * issue #12（P0-4 精确化批 B-1）：GIN HTTP 归属候选匹配——从"近期 release
   * 且尚未挂 HTTP 字段"的候选集里选任务（service 侧 httpCandidates 集合，
   * 与 prompt-mem 的 unmatched 集合分离）。匹配成功即从候选集消费；
   * 歧义（时长核对不出唯一最近者）返回 null 保留未归属，不猜。
   * seconds 为 GIN 行的推理时长（秒），仅多候选时用于核对。
   */
  matchHttpCandidate(ts: number | null, seconds: number): MemoryTask | null
  /** 本地 IP 集合（httpLocal 判定）。 */
  localIps: string[]
  /** 落库（fire-and-forget，错误由 host 侧记日志）。 */
  persistTask(task: MemoryTask): void
  /** busy 归位（release 完成 / idle）。 */
  checkBusy(): void
  /**
   * P2-1（13-task A-5）：pending-slot 缓存读取（service 侧持有，深度恒为 1）。
   * slot-select 行到达只存不挂、下一条 task-start 回填并清空。缓存写入不经
   * 本接口——applyEvent 把期望终态放 result.pendingSlot，由 service 侧按
   * kind 消费（slot-select→写入；task-start→清空）。可缺省（测试注入点；
   * 缺省时 task-start 不回填，service 侧恒注入）。
   */
  getPendingSlot?(): PendingSlotDecision | null
  /**
   * issue #10（任务身份）：任务对象 → 内部实例 id（raw/anomaly 按实例关联）。
   * service 侧注入（t.taskInstanceId ?? t.taskId）；缺省（测试注入点）回退
   * t.taskId。GIN/prompt-mem 匹配到的任务原始行与异常按此落库。
   */
  rawTaskIdOf?(task: MemoryTask): number
}

/** applyEvent 纯输出：host 侧消费（rawLineTaskId 归属 + 是否需 persist）。 */
export interface ApplyResult {
  /** 本行事件的任务对象（taskId 有值时；idle/gin 等无任务行为 null）。 */
  task: MemoryTask | null
  /**
   * 原始行归属覆盖（GIN/prompt-mem 匹配成功时置为匹配任务；由 service 侧归属链消费）。
   * 显式 ID 行（event.taskId 非 null，含 release）不经过本字段——service 侧
   * 归属链「event.taskId 优先 → 本字段 → currentTaskId 回退」直落（issue #11）。
   */
  rawLineTaskId: number | null
  /** 是否需 persist（release 完成 / gin 命中 / prompt-mem 命中；host 侧按此落库）。 */
  persist: boolean
  /** busy 是否被置位/清零（host 侧同步 this.busy）。 */
  busy: boolean | null
  /**
   * P2-1（13-task A-5）：pending-slot 缓存的期望终态（host 侧消费）。
   * - slot-select 行到达：置为该行数据（host 侧写入缓存，只存不挂）。
   * - task-start 回填：置 null 且缓存非空时（host 侧清空缓存）。
   * - 其余事件：null（不动缓存）。host 侧按 kind + 缓存非空判定消费，
   *   避免无谓写。
   */
  pendingSlot: PendingSlotDecision | null
  /** P2-1：task-start 分支是否执行了回填（host 侧据此清空缓存；false=无回填）。 */
  slotBackfilled: boolean
}

/**
 * 应用一个事件到任务记录。显式可变：直接改 task 字段（与现状 index.js
 * processLine 的 21 个 case 分支一一对应）。
 *
 * 注：`currentTaskId` / `unmatched` 集合的维护不在本函数内（它们是 service
 * 侧状态，processLine 入口与 release 分支的清理逻辑留在 service.ts——
 * 见该文件 processLine 调用点注释，与 index.js 现状逐行对应）。
 */
export function applyEvent(task: MemoryTask | null, event: TaskEvent, ctx: ApplyEventContext): ApplyResult {
  const result: ApplyResult = { task, rawLineTaskId: null, persist: false, busy: null, pendingSlot: null, slotBackfilled: false }
  switch (event.kind) {
    case 'task-start':
      if (task) {
        task.startTs = event.ts
        task.status = 'running'
        task.slotId = event.data.slotId ?? null
        result.busy = true
        // P0-4 A-1：新任务进入待匹配集合（GIN/prompt-mem 匹配只扫此集合）。
        // unmatched 集合是 service 侧状态，由 service 侧 processLine 消费
        // result 后维护（见 service.ts 调用点注释）。
        // P2-1（13-task A-5）：pending-slot 回填——selected 行在 processing
        // task **之前**到达（讨论书 §一.3 实测：selected 与任务 1:1 严格交替
        // 33626/33626，深度研究书 §二），getMostRecentActiveTask 此刻必然挂到
        // 上一个任务，故不能用它；用深度 1 的 pending 缓存精确归属。
        // 回填并清空（result.pendingSlot=null 由 service 侧消费清空缓存）。
        // 无前置 selected（孤儿 task-start）：缓存为空，三字段保持 null 不猜
        // （SM-9）。并发 >1 时缓存退化为"最近一条 selected 给下一个开始的任务"，
        // 可能错配——标注在字段注释 + 《02-设计书》，UI 不体现。
        const pending = ctx.getPendingSlot?.() ?? null
        if (pending !== null) {
          task.slotReason = pending.reason
          if (pending.reason === 'similarity') {
            task.fSim = pending.fSim
            task.fKeep = pending.fKeep
          } else {
            // LRU 路径无 f_sim/f_keep（nTokens/tLast 不落列，13-task 执行书
            // A-5 步骤 5.3 只回填三列），保持 null。
            task.fSim = null
            task.fKeep = null
          }
          result.pendingSlot = null
          result.slotBackfilled = true
        }
      }
      break
    case 'new-prompt':
      if (task) {
        task.promptTokens = event.data.nTokens
        task.nCtxSlot = event.data.nCtxSlot
        task.nKeep = event.data.nKeep
        task.slotId = event.data.slotId ?? task.slotId
      }
      break
    case 'cache-hit':
      if (task) { task.cacheHit = true; task.cacheNPast = event.data.nPast; task.cacheSource = 'checkpoint' }
      break
    case 'cache-miss':
      if (task) { task.cacheHit = false; task.cacheNPast = 0; task.cacheSource = 'swa' }
      break
    case 'cached-tokens':
      if (task) task.cachedTokens = event.data.nTokens
      break
    case 'init-sampler':
      if (task) task.initSamplerMs = event.data.ms
      break
    case 'sampler-chain':
      if (task) task.samplerChain = event.data.chain
      break
    case 'sampler-params-line':
      // 无任务行为（taskId=null 的 sampler 参数行）：归属在 service 侧按
      // currentTaskId 处理（本函数不碰）。
      break
    case 'checkpoint-created':
      if (task) {
        task.checkpointCount = event.data.total
        task.checkpointSizeMiB = event.data.sizeMiB
      }
      break
    case 'checkpoint-erased':
    case 'checkpoint-invalidated':
      // Informational; raw lines capture these.
      break
    case 'prompt-progress':
      // P1-3 prefill 实时进度（09-task A-3）：只更新内存 task 对象。
      // clamp 防畸形值（progress > 1 或 < 0）进 UI 后进度条溢出（意见书 §3.5）。
      // 不置 result.persist、不调 ctx.persistTask——运行中进度只存内存（拍板 1.3）；
      // raw 行也跳过（本人拍板卡片 57 选 B）：两处跳过由 service.ts processLine
      // 按 event.kind === 'prompt-progress' 实现（本纯函数不碰 DB/raw，见该处注释）。
      if (task) {
        task.livePromptProgress = Math.min(1, Math.max(0, event.data.progress))
        task.livePromptTokPerSec = event.data.tokPerSec
      }
      break
    case 'prompt-eval':
      if (task) {
        task.prefillMs = event.data.ms
        task.prefillTokens = event.data.tokens
        task.prefillMsPerToken = event.data.msPerToken
        task.prefillTokPerSec = event.data.tokPerSec
      }
      break
    case 'eval':
      if (task) {
        task.decodeMs = event.data.ms
        task.decodeTokens = event.data.tokens
        task.decodeMsPerToken = event.data.msPerToken
        task.decodeTokPerSec = event.data.tokPerSec
      }
      break
    case 'total':
      if (task) { task.totalMs = event.data.ms; task.totalTokens = event.data.tokens }
      break
    case 'n-gen':
      if (task) { task.liveGen = event.data.nGen; task.liveTg = event.data.tg }
      break
    case 'graphs-reused':
      if (task) task.graphsReused = event.data.count
      break
    case 'graph-reallocs':
      if (task) { task.graphReallocsSame = event.data.same; task.graphReallocsChanged = event.data.changed }
      break
    case 'release':
      if (task) {
        // P0-2 stale 终态守卫（深度研究书修订 #4）：stale 是终态，任何后续事件
        // 不得翻转状态。迟到 release（含 P0-1 补拉回放）属"幽灵行"——字段补全
        // 允许（endTs 不被改写），status 不改写。
        // 适用面注记：真正无 release 的场景是"ollama 进程重启 / slot 被杀 /
        // 监控断档错过 release"三类；客户端断连（abort）ollama 仍打 release，
        // 不靠 stale（深度研究书 §4 实测）。
        if (task.status === 'stale') {
          // 只补字段（信息补全允许），不改 status、不改 endTs（终态守卫）。
          task.truncated = event.data.truncated
          task.releaseNTokens = event.data.nTokens
        } else {
          task.endTs = event.ts
          task.truncated = event.data.truncated
          task.releaseNTokens = event.data.nTokens
          task.status = 'completed'
          // P0-4 A-1（讨论书 §七.2 ① / 执行书 §二 A-1）：release 完成后清
          // currentTaskId——防 release 后到达的无主行（sampler 参数行等）
          // 落错到它名下（B1 止血）。该清理由 service 侧 processLine 消费
          // （currentTaskId 是 service 状态，不在本纯函数内）。
          // 注意：任务仍留在 prompt-mem 待匹配集合（unmatched）——真实 journal
          // 里 GIN/prompt-mem 行在 release 之后到达（99.3% 同秒、release 先
          // GIN 后），release 即移出会让 prompt-mem 匹配不到任务。GIN 的 HTTP
          // 归属走独立的 release 候选集（matchHttpCandidate，issue #12 起），
          // 不依赖 unmatched。详见执行日志决定。
          // Determine cache hit from cached tokens vs prompt tokens.
          if (task.cacheHit === null && task.cachedTokens !== null && task.promptTokens !== null && task.promptTokens > 0) {
            const ratio = task.cachedTokens / task.promptTokens
            task.cacheHit = ratio > 0.5
            task.cacheNPast = task.cacheHit ? task.cachedTokens : 0
            task.cacheSource = 'ratio'
          }
          result.busy = null // checkBusy 由 service 侧调用（release 完成路径）
          result.persist = true
          // P0-4 A-1：release 完成后 currentTaskId 清理 + unmatched 集合移除
          // 由 service 侧消费（currentTaskId/unmatched 是 service 状态）。
        }
      }
      break
    case 'idle':
      result.busy = false
      break
    case 'gin': {
      // P0-4 A-3-2：只有推理请求（inference=true）参与任务匹配；
      // GET/HEAD/非推理 POST 只落原始日志（processLine 末尾按 currentTaskId）。
      // issue #12（P0-4 精确化批 B-1）：HTTP 归属改从 release 候选集
      // （httpCandidates，service 侧 matchHttpCandidate）匹配——30s 窗按
      // end_ts 匹配、匹配成功即消费、歧义保留未归属；不再走
      // getMostRecentActiveTask（那套 start_ts 120s 窗只留给 prompt-mem，
      // tokens 对齐在精确化批 B-2）。
      if (event.data.inference === true) {
        const target = ctx.matchHttpCandidate(event.ts, event.data.seconds)
        if (target !== null) {
          target.httpStatus = event.data.status
          target.httpSeconds = event.data.seconds
          target.httpIp = event.data.ip
          target.httpMethod = event.data.method
          target.httpPath = event.data.path
          target.httpLocal = ctx.localIps.includes(event.data.ip)
          // P1-4（10-task A-2）：endpoint = path 去 query 的纯路径，与 httpPath
          // 同源同生命周期。**显式空串转 null**：parser 失配 path='' 与纯 query
          // '?x=1'.split('?')[0]='' 都不得写 '' 进库（会造出空 endpoint 分组）。
          // model 占位恒 null（P2-2 起填充，本任务不猜）。
          const rawPath = event.data.path
          target.endpoint = (rawPath === null || rawPath === undefined || rawPath === '') ? null : (rawPath.split('?')[0] || null)
          target.model = null
          ctx.persistTask(target)
          // P0-4 A-2：匹配成功的原始行按匹配结果落 task_raw（不再按
          // currentTaskId）——详情页回放完整，且并发下不串（执行书 §二 A-2）。
          // issue #10：raw 按**实例 id**关联（ctx.rawTaskIdOf；缺省回退 taskId）。
          result.rawLineTaskId = ctx.rawTaskIdOf ? ctx.rawTaskIdOf(target) : target.taskId
          result.persist = true
        }
      }
      break
    }
    case 'prompt-mem': {
      // P0-4 A-2：prompt-mem 行同样按匹配结果落原始行（止血批仍走
      // getMostRecentActiveTask——issue #12 只把 GIN 的 HTTP 归属切到
      // release 候选集；prompt-mem 的 tokens 对齐/指针去重在精确化批 B-2）。
      const target = ctx.getMostRecentActiveTask(event.ts)
      if (target !== null) {
        if (target.memoryMiB === null || event.data.mib > target.memoryMiB) {
          target.memoryMiB = event.data.mib
          target.memoryCheckpoints = event.data.checkpoints
          ctx.persistTask(target)
          result.persist = true
        }
        // issue #10：raw 按实例 id 关联（同 gin 分支）。
        result.rawLineTaskId = ctx.rawTaskIdOf ? ctx.rawTaskIdOf(target) : target.taskId
      }
      break
    }
    case 'slot-select': {
      // P2-1（13-task A-5）：slot 选择结论行——**只存不挂**。
      // 归属依据：selected 行在 processing task 之前到达（讨论书 §一.3 实测），
      // 此刻本任务还没进内存，getMostRecentActiveTask 必然挂到上一个任务；
      // 实测 selected 与任务开始严格 1:1 交替（33626/33626，深度研究书 §二）
      // → 缓存深度恒为 1、无积压。写入深度 1 的 pending-slot 缓存（service 侧
      // 持有），下一条 task-start 回填（见 task-start 分支）。
      // 孤儿 selected（其后无 task-start）：被下一条 selected 覆盖、不挂任何
      // 任务、不猜（意见书 §二.1(a)）。find_better/checking sim/by id 本期
      // 不解析（parser 不产出本 kind 以外的 slot 事件，不会覆盖已落字段）。
      if (event.data.reason === 'similarity') {
        result.pendingSlot = { reason: 'similarity', slotId: event.data.slotId, fSim: event.data.fSim, fKeep: event.data.fKeep, ts: event.ts }
      } else {
        result.pendingSlot = { reason: 'lru', slotId: event.data.slotId, nTokens: event.data.nTokens, tLast: event.data.tLast, ts: event.ts }
      }
      break
    }
    // P2-2（14-task A-4，执行书 §二）：模型加载/显存/内存 8 类行**不进任务
    // 状态机**——service.processLine 在调用本函数之前已用独立分支拦截
    // （加载关联状态机 + 直写 metrics；加载序列完全落在 getMostRecentActiveTask
    // 120s 窗内，误走必把加载耗时记到任务头上，讨论书 §三.9）。本分支是
    // default:never 穷尽断言下的显式 no-op（正常路径到不了这里；到了也不动
    // 任务、不落库）。
    case 'model-load-anchor':
    case 'model-load-start':
    case 'model-load-layers':
    case 'kv-buffer':
    case 'kv-detail':
    case 'template-selection':
    case 'gpu-memory':
    case 'sys-memory':
      break
    // P2-3（15-task A-4，执行书 §二）：缓存池/保存耗时 3 类行**不进任务
    // 状态机**——service.processLine 在调用本函数之前已用独立分支拦截
    // （cache-state 直写 cache-pool；cache-save-time/cache-save-size 喂配对
    // 状态机后写 cache-save；缓存行峰值每秒约 0.6 条，几乎任何时刻都有任务
    // 落在 getMostRecentActiveTask 120s 窗内，误走必把缓存事件挂到最近任务
    // 头上，讨论书 §三.9）。本分支是 default:never 穷尽断言下的显式 no-op
    // （正常路径到不了这里；到了也不动任务、不落库）。
    case 'cache-state':
    case 'cache-save-time':
    case 'cache-save-size':
      break
    default: {
      const _x: never = event
      void _x
    }
  }
  return result
}