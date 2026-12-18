/**
 * 共享类型（单一来源）：TaskEvent / EventKind 及 27 个 data 变体（slot-select 两变体按 reason 收窄）。
 * 规格依据：《04-开发规格书》模块边界第 6 条「类型单一来源」；意见书 §3.2/§3.3；
 * 执行书 A-2（06-task，2026-12-14 拍板）。
 *
 * 文件头三条硬约束（执行书 A-2 / 讨论书 §六.2 / 深度研究书 §二/§五）：
 *
 * 1. `TaskRecord` / `ApiTask` 于 S3/S4 补（意见书 §6 #5 定稿：完全不写，
 *    不空占位；空类型违反「无空类型」惯例）。→ 07-task A-1 已补（2026-12-15）。
 *
 * 2. **禁 `enum` / `namespace` / 构造器参数属性**。Node type stripping
 *    （strip-only 模式）只删类型标注、不做代码生成，enum 实测直接报
 *    `TypeScript enum is not supported in strip-only mode`（深度研究书 §五，
 *    Node 22.22/26 双版本实测）。本文件只用字符串字面量联合 + 类型别名。
 *
 * 3. **消费方 switch 必须用 `default: const _x: never = e` 穷尽性写法**。
 *    裸 switch 漏分支在 strict 下**不报错**（tsc 6.0.3 实测，深度研究书 §二），
 *    判别联合的「新增 kind 编译期强制处理分支」收益会落空。给 S4 的
 *    `applyEvent` 立规矩：
 *
 *    反例（漏 'b' 分支，tsc exit=0 不报错，护栏失效）：
 *      function handle(e: Ev): void {
 *        switch (e.kind) { case 'a': console.log(e.v); break }
 *      }
 *
 *    正例（漏分支时 default 处报 TS2322，护栏生效）：
 *      function handle(e: Ev): void {
 *        switch (e.kind) {
 *          case 'a': console.log(e.v); break
 *          default: { const _x: never = e; void _x }
 *        }
 *      }
 */

/** 26 个日志事件 kind（06-task 21 个 + P1-3 prompt-progress 09-task + P2-1 slot-select 13-task + P2-2 8 个 14-task + P2-3 3 个 15-task）。 */
export type EventKind =
  | 'task-start' | 'new-prompt' | 'cache-hit' | 'cache-miss' | 'cached-tokens'
  | 'init-sampler' | 'sampler-chain' | 'sampler-params-line'
  | 'checkpoint-created' | 'checkpoint-erased' | 'checkpoint-invalidated'
  | 'prompt-eval' | 'eval' | 'total' | 'n-gen' | 'graphs-reused' | 'graph-reallocs'
  | 'release' | 'idle' | 'gin' | 'prompt-mem' | 'prompt-progress' | 'slot-select'
  // P2-2（14-task A-2，执行书 §二）：模型加载/显存/内存 8 个 kind。
  // 前 6 个是加载辅助行（只喂加载关联状态机，不直接落库）；gpu-memory /
  // sys-memory 行到达即各写一条 memory metric（采样点=行到达时刻）。
  | 'model-load-anchor' | 'model-load-start' | 'model-load-layers'
  | 'kv-buffer' | 'kv-detail' | 'template-selection'
  | 'gpu-memory' | 'sys-memory'
  // P2-3（15-task A-2，执行书 §二）：缓存池/保存耗时 3 个 kind。
  // cache-state 行到达即写一条 cache-pool；cache-save-time 的 save/update
  // 半段喂配对状态机（5s 窗口）合并/残缺落库；cache-save-size 按窗口关联
  // 进配对事件（配不上单独落）。三类行都不进任务状态机、不写 tasks/task_raw。
  | 'cache-state' | 'cache-save-time' | 'cache-save-size'

/**
 * 任务事件判别联合：26 个 kind（slot-select 占两变体，共 27 个 data 变体），`data` 按 kind 精确收窄
 * （意见书 §3.2：不能是 `Record<string, unknown>`，否则 switch 分支内
 * `event.data.slotId` 等访问全是 unknown，strict 下要么到处 as 要么开 any）。
 *
 * 注：`cache-hit` 的 data 只有 `nPast`（`cacheHit=true` 是 index.js 状态机
 * 置的，parser 不管）；`release` 的 `truncated` 是 boolean（`m[3] === '1'`）；
 * `gin` 的 `seconds` 是 number（归零残留缺陷的 `0` 也是合法 number）；
 * `gin` 的 `inference` 布尔系 04-task P0-4 A-3-2 加入（推理端点过滤，
 * 深度研究书 §2.1 定稿集合），本任务按现状收录（执行日志决定 2）。
 */
export type TaskEvent =
  | { ts: number | null; taskId: number | null; kind: 'task-start'; data: { slotId: number } }
  | { ts: number | null; taskId: number | null; kind: 'new-prompt'; data: { slotId: number; nCtxSlot: number; nKeep: number; nTokens: number } }
  | { ts: number | null; taskId: number | null; kind: 'cache-hit'; data: { nPast: number } }
  | { ts: number | null; taskId: number | null; kind: 'cache-miss'; data: Record<string, never> }
  | { ts: number | null; taskId: number | null; kind: 'cached-tokens'; data: { nTokens: number } }
  | { ts: number | null; taskId: number | null; kind: 'init-sampler'; data: { ms: number } }
  | { ts: number | null; taskId: number | null; kind: 'sampler-chain'; data: { chain: string } }
  | { ts: number | null; taskId: number | null; kind: 'sampler-params-line'; data: { text: string } }
  | { ts: number | null; taskId: number | null; kind: 'checkpoint-created'; data: { index: number; total: number; sizeMiB: number } }
  | { ts: number | null; taskId: number | null; kind: 'checkpoint-erased'; data: { sizeMiB: number } }
  | { ts: number | null; taskId: number | null; kind: 'checkpoint-invalidated'; data: Record<string, never> }
  | { ts: number | null; taskId: number | null; kind: 'prompt-eval'; data: { ms: number; tokens: number; msPerToken: number; tokPerSec: number } }
  // P1-3 prefill 实时进度（09-task A-2）：prompt processing 中间行。progress 是
  // prefill 阶段内进度（0–1，非任务完成度）；tSec 备用（状态机/UI 不消费，意见书 §3.1）；
  // tokPerSec 是累计平均速度 R（深度研究书 §三：R = n_tokens/t，非瞬时）。
  | { ts: number | null; taskId: number | null; kind: 'prompt-progress'; data: { nTokens: number; progress: number; tSec: number; tokPerSec: number } }
  | { ts: number | null; taskId: number | null; kind: 'eval'; data: { ms: number; tokens: number; msPerToken: number; tokPerSec: number } }
  | { ts: number | null; taskId: number | null; kind: 'total'; data: { ms: number; tokens: number } }
  | { ts: number | null; taskId: number | null; kind: 'n-gen'; data: { nGen: number; tg: number } }
  | { ts: number | null; taskId: number | null; kind: 'graphs-reused'; data: { count: number } }
  | { ts: number | null; taskId: number | null; kind: 'graph-reallocs'; data: { same: number; changed: number } }
  | { ts: number | null; taskId: number | null; kind: 'release'; data: { nTokens: number; truncated: boolean } }
  | { ts: number | null; taskId: number | null; kind: 'idle'; data: Record<string, never> }
  // P1-5（11-task 阶段 1）：gin 附带原始时长字符串（durStr trim 原文，如
  // "2m0s"/"1h2m3s"/"4.48s"）。http_seconds 对复合时长落 0（parser 正则限制，
  // 另案卡片 55），anomalies detail 记原始字符串规避歧义（《06》四.5）。
  // 只加字段、不改现有字段语义。
  | { ts: number | null; taskId: number | null; kind: 'gin'; data: { status: number; seconds: number; ip: string; method: string; path: string; inference: boolean; durationRaw: string } }
  | { ts: number | null; taskId: number | null; kind: 'prompt-mem'; data: { tokens: number; checkpoints: number; mib: number } }
  // P2-1（13-task A-2）：slot 选择结论行。只解析两种 selected 结论行（LCP
  // similarity / LRU）；find_better / checking sim / `selected slot by id` 本期
  // 不解析（拍板 #5/#6，反例单测钉死）。行首 `task -1` 是占位前缀、**不是**
  // taskId（现有 `task\s+(\d+)` 不匹配 -1，本变体也不复用该模式），故 taskId
  // 恒 null，归属由状态机 pending-slot 缓存处理（A-5）。
  // LCP 变体：fSim/fKeep 必填；LRU 变体：nTokens 可选（旧版 ollama 无此字段，
  // 深度研究书 §六 版本漂移）、tLast 必填。两变体共用一个 kind，按 reason 收窄。
  | { ts: number | null; taskId: null; kind: 'slot-select'; data: { reason: 'similarity'; slotId: number; fSim: number; thold: number; fKeep: number } }
  | { ts: number | null; taskId: null; kind: 'slot-select'; data: { reason: 'lru'; slotId: number; nTokens: number | null; tLast: number } }
  // P2-2（14-task A-2）：模型加载/显存/内存 8 个 kind（taskId 恒 null——这些行
  // 不带 task 前缀，**不进任务状态机**，由 service 独立分支处理，执行书 §二
  // A-4：加载序列完全落在 getMostRecentActiveTask 120s 窗内，误走必污染任务）。
  // 完成锚：`llama-server started in N seconds`。同一次加载会打两条（双打根因
  // = 调度器重载确认路径再次进入等待循环，llama_server.go:1471 单处打印，
  // 不是日志 bug），去重在状态机层（<5s 且无新开始锚 → 合并取后一条）。
  | { ts: number | null; taskId: null; kind: 'model-load-anchor'; data: { durationMs: number } }
  // 开始锚：`loading model tensors, this can take a while...`（不带模型名，
  // 模型名唯一来源是 template-selection 行）。
  | { ts: number | null; taskId: null; kind: 'model-load-start'; data: Record<string, never> }
  // 分层总数行：`offloaded A/B layers to GPU`（**offloaded 不是 offloading**；
  // offloading 分项行不解析，执行书 §二 A-2「已知变体，本期不解析」）。
  | { ts: number | null; taskId: null; kind: 'model-load-layers'; data: { gpu: number; total: number } }
  // KV buffer 行：`CUDA0 KV buffer size = N MiB`。一次加载固定双行——
  // 大行 = 主 KV（K+V，V>0）、小行 = indexer（QSA）K-only 缓存（V=0，
  // llama_memory_hybrid_idx 创建）；**取最大 = 主 KV、取较小 = indexer、
  // 求和排除**（深度研究书 §二.4，llama.cpp 源码坐实）。max/min 区分由
  // 状态机层做（对打印顺序鲁棒），parser 只出 mib。
  | { ts: number | null; taskId: null; kind: 'kv-buffer'; data: { mib: number } }
  // KV 明细行：`size = N MiB (C cells, L layers, s/t seqs), K (f): x MiB, V (f): y MiB`。
  // 与 kv-buffer 行配对（每 CUDA0 行紧跟一条同值明细）；cells/layers 取主 KV
  // 明细行（主 KV 与 indexer cells 相同）。注意两条前缀不同（`CUDA0 KV buffer
  // size =` vs `size =`），正则互不吞（反例单测钉死）。
  | { ts: number | null; taskId: null; kind: 'kv-detail'; data: { mib: number; cells: number; layers: number; kMiB: number; vMiB: number } }
  // 模型名唯一来源：`template selection model=registry.ollama.ai/library/qwen4-35b-a3b:latest ...`。
  // 存裸名（去 registry 前缀，与 tasks 表 model 字段口径一致，讨论书 §二.2）。
  // 实测与加载次数严格 1:1、紧跟完成锚同秒到达。
  | { ts: number | null; taskId: null; kind: 'template-selection'; data: { model: string } }
  // 显存/内存采样行（sched.go load() 内、加载前置快照，非周期采样）。
  // available = 可分配给模型的（free − overhead − minimum，sched.go:676-686
  // 语义）；free = 物理空闲。GiB→MiB ×1024 取整；MiB 原样；B ÷1024 取整
  // （仅 overhead 出现 B）。单卡常驻下值恒定（实测 20 条全 46.5/47.0 GiB），
  // 折线平线属正常不是 bug（深度研究书 §五.4）。
  | { ts: number | null; taskId: null; kind: 'gpu-memory'; data: { availableMiB: number; freeMiB: number; minimumMiB: number; overheadMiB: number } }
  | { ts: number | null; taskId: null; kind: 'sys-memory'; data: { totalMiB: number; freeMiB: number; freeSwapMiB: number } }
  // P2-3（15-task A-2）：缓存池水位快照行。limitMiB 只取 limits 第一个数字
  // （水位百分比唯一分母，不得假设恒 8192）；token 上限（第二个数字）与
  // est（第三个数字）不进 data（拍板 #3，深度研究书 §2.4：est 空缓存时 =
  // 字节数 8589934592，不是 token 上限）。同秒双 state 行 = 两次连续更新
  // 各自完成后的状态，各解析一条、不去重（"当前水位"取后一条由查询层定）。
  | { ts: number | null; taskId: null; kind: 'cache-state'; data: { promptCount: number; sizeMiB: number; limitMiB: number } }
  // P2-3：保存/更新耗时两个计时段（同一 kind、按命中锚点分半段）。
  // save 半段 `prompt cache save took N ms` → {saveMs}；update 半段
  // `prompt cache update took N ms` → {updateMs}。update 计时 = save +
  // restore + update 三步之和，差值 = restore 耗时（深度研究书 §七.3）。
  // 进配对状态机（5s 窗口）合并成一条 cache-save，残缺照落不丢弃（A-3）。
  | { ts: number | null; taskId: null; kind: 'cache-save-time'; data: { saveMs: number | null; updateMs: number | null } }
  // P2-3：单次保存的 prompt token 数与状态大小（可选字段）。与保存耗时行
  // 同属一次更新序列、按 5s 窗口关联进配对事件；配不上单独落一条
  // cache-save（saveMs/updateMs 为 null）。saveSizeMiB 与 cache-pool.sizeMiB
  // 不是同一个数（前者单次保存状态、后者缓存池总占用），不得混用。
  | { ts: number | null; taskId: null; kind: 'cache-save-size'; data: { saveLength: number; saveSizeMiB: number } }

/**
 * P2-1（13-task A-5）：pending-slot 缓存槽——slot-select 结论行到达时只存不挂，
 * 下一条 task-start 到达时回填进任务并清空（深度恒为 1，不是队列）。
 * 归属依据：selected 行在 `processing task` **之前**到达（讨论书 §一.3 实测），
 * `getMostRecentActiveTask` 此刻必然挂到上一个任务；实测 selected 与任务开始
 * 严格 1:1 交替（33626/33626，深度研究书 §二）→ 缓存深度恒为 1、精确归属。
 * 并发前提：NUM_PARALLEL>1 时多 slot 的 selected 行交错，退化为"最近一条
 * selected 给下一个开始的任务"，可能错配（标注写进字段注释 + 《02-设计书》，
 * UI 不体现）。孤儿 selected（其后无 task-start）被下一条覆盖、不挂任务不猜。
 */
export type PendingSlotDecision =
  | { reason: 'similarity'; slotId: number; fSim: number; fKeep: number; ts: number | null }
  | { reason: 'lru'; slotId: number; nTokens: number | null; tLast: number; ts: number | null }

/**
 * 任务记录：内存对象与 DB 行共用的 camelCase 形态（07-task A-1，意见书 §9.2 +
 * 1.18 修正）。字段清单以 index.js `getOrCreateTask` 初始化对象为准逐字段核对
 * （44 个键：41 个进 TaskRecord + samplerChain/cachedTokens/createdTs 三个仅
 * 内存字段，见 MemoryTask），不凭意见书骨架抄（骨架是 12-14 写的，03-task 后
 * 已变）。
 *
 * - `status`：三值字符串字面量联合（1.18 修正：P0-2 落地 stale 后加第三值），
 *   **禁 enum**（strip-only 约束，文件头约束 2）。
 * - `lastEventTs: number` 必选（1.18 修正：getOrCreateTask 初始化为创建时刻、
 *   rowToTask 加载路径用 start_ts 兜底，两路径都保证有值）。
 * - `samplerChain` / `cachedTokens` / `createdTs` 是**仅内存字段**
 *   （《02-设计书》:78），不进 TaskRecord 类型（upsertTask 不写库、rowToTask
 *   不产出——见 host 侧 persistTask/rowToTask 的字段清单）。
 */
export type TaskRecord = {
  taskId: number
  /** 基线行为：task-start 事件 ts=null 时 startTs 被置 null（JS 无类型检查），
   *  upsertTask 传 null → start_ts INTEGER NOT NULL 约束失败 → 任务不落库（固化现状）。
   *  正常行 ts 恒为 number。 */
  startTs: number | null
  endTs: number | null
  status: 'running' | 'completed' | 'stale'
  promptTokens: number | null
  cacheHit: boolean | null
  cacheNPast: number | null
  cacheSource: string | null
  prefillMs: number | null
  prefillTokens: number | null
  prefillMsPerToken: number | null
  prefillTokPerSec: number | null
  decodeMs: number | null
  decodeTokens: number | null
  decodeMsPerToken: number | null
  decodeTokPerSec: number | null
  totalMs: number | null
  totalTokens: number | null
  truncated: boolean | null
  releaseNTokens: number | null
  liveGen: number | null
  liveTg: number | null
  httpStatus: number | null
  httpSeconds: number | null
  httpIp: string | null
  httpMethod: string | null
  httpPath: string | null
  httpLocal: boolean | null
  memoryMiB: number | null
  memoryCheckpoints: number | null
  samplerParams: string | null
  checkpointCount: number | null
  checkpointSizeMiB: number | null
  graphsReused: number | null
  graphReallocsSame: number | null
  graphReallocsChanged: number | null
  slotId: number | null
  nCtxSlot: number | null
  nKeep: number | null
  initSamplerMs: number | null
  lastEventTs: number
  /**
   * P1-4（10-task A-2）：endpoint = GIN 行 path 去 query 的纯路径，与 httpPath
   * 同源同生命周期；空串/纯 query 路径显式转 null（parser 失配 path='' 与
   * '?x=1'.split('?')[0]='' 都要兜住，不写 '' 进库）。GIN 行未匹配/非推理行
   * 到达时为 null。
   */
  endpoint: string | null
  /**
   * P1-4（10-task A-3）：model 占位列，**当前版本恒为 null**——模型名只在
   * 加载/调度行、与推理请求无可靠关联键，本任务不猜；P2-2（模型生命周期）
   * 起填充（《06》Task 对象加注、10-task 执行书 1.6）。
   */
  model: string | null
  /**
   * P2-1（13-task A-3）：slot 选择原因（'similarity'=LCP 相似度路径 /
   * 'lru'=LRU 路径），由 pending-slot 缓存回填（A-5）。旧任务无值为 null
   * （迁移后常态，UI 显示"—"不报错）。
   */
  slotReason: string | null
  /** P2-1（13-task A-3）：LCP 路径最优相似度 f_sim_best（0–1）；LRU 路径/旧任务为 null。 */
  fSim: number | null
  /** P2-1（13-task A-3）：LCP 路径保留比例 f_keep；LRU 路径/旧任务为 null。 */
  fKeep: number | null
}

/**
 * 内存任务对象 = TaskRecord + 仅内存字段（samplerChain/cachedTokens/createdTs）。
 * getOrCreateTask 的 44 键初始化对象即此形态。host service 内部用，不导出给
 * client（client 只消费 API 形态 ApiTask）。
 */
export type MemoryTask = TaskRecord & {
  samplerChain: string | null
  cachedTokens: number | null
  createdTs: number
  /**
   * issue #10（任务身份）：**内部任务实例 id**（tasks.task_id 列的真实含义，
   * 与 row.task_id 同源）。上游数字 taskId 会被 ollama 在 llama-server 重载后
   * 复用（《06》taskId 注记：实测 110 个复用 id、id=0 出现 18 次），tasks 表
   * 按实例 id 存行，同一上游 id 的多个生命周期各占一行、互不覆盖。
   * 分配规则：上游 id 首次出现 → 实例 id = 上游 id（恒等，兼容既有行为）；
   * 重启检测命中（DB 已有该上游 id 实例且已结束/超龄）→ max(task_id)+1。
   * 内存 Map 仍以**上游 id**为键（API/SSE/前端兼容）；taskInstanceId 承载
   * 实例身份（raw/anomaly/详情按实例关联）。缺省时持久化回退到 taskId。
   */
  taskInstanceId?: number
  /**
   * issue #10：**上游数字 taskId**（ollama 侧任务 id，journal 行里的 `task N`）。
   * 内存 tasks Map 以此为键；API/SSE/前端输出的 `taskId` 也取此值
   * （rowToTask 从 row.ollama_task_id 填充，缺省回退 task_id——兼容手工插行/
   * 旧路径）。持久化时 upsertTask 写入 tasks.ollama_task_id 列。
   */
  ollamaTaskId: number
  /** API 输出字段（createdAt 映射，05-task A-6）；内存对象携带，persistTask 不写库。 */
  createdAt?: number
  /**
   * P1-3 prefill 实时进度（09-task A-3）：仅内存字段，与 samplerChain/cachedTokens
   * 同类——不进 TaskRecord（DB 无列、upsertTask 不写、schema 不升版，拍板 1.3），
   * processLine 对该 kind 跳过 persistTask 与 insertRawLine（本人拍板卡片 57 选 B）。
   * 初始 null；prompt-progress 事件到达后由状态机更新（clamp 到 0–1）。
   */
  livePromptProgress: number | null
  /** prefill 累计平均速度 R（tokPerSec，深度研究书 §三：R = n_tokens/t）。同仅内存。 */
  livePromptTokPerSec: number | null
}

/**
 * API 输出的任务形态（rowToTask 实际输出，07-task A-1 逐字段核对 42 字段；
 * P2-1 13-task 起 +slotReason/fSim/fKeep 三字段）：
 * TaskRecord 全部字段 + createdAt（05-task A-6 补的 DB created_ts 映射；
 * v1.0 字段集《06-数据接口规格》41 字段 + lastEventTs——03-task P0-2 后 API
 * 实际输出含该字段，按执行书「以实现时 rowToTask 实际输出为准」收录）。
 */
export type ApiTask = TaskRecord & { createdAt: number; livePromptProgress: number | null; livePromptTokPerSec: number | null }
// 注：slotReason/fSim/fKeep 在 P2-1（13-task）进 TaskRecord 后自动随 ApiTask 输出。

/**
 * SQLite tasks 表行（snake_case 列名）。node:sqlite 的查询结果是
 * `Record<string, SQLOutputValue>`，本类型是 rowToTask/queryTasks 消费侧的
 * 收窄视图。三列可空性与表 DDL 一致（store.ts migrate）。
 */
export type TaskRow = {
  task_id: number
  /**
   * issue #10：上游数字 taskId（ollama 侧任务 id）。task_id 是内部实例 id，
   * 本列是上游 id（同一上游 id 多实例共享）。旧行迁移后回填 = task_id。
   * 可空类型（手工插行/极老库可能未回填）——消费侧 ?? task_id 兜底。
   */
  ollama_task_id: number | null
  /** issue #10：来源会话标记（监控进程 bootTs）。可空（旧行回填 created_ts）。 */
  source_session: number | null
  start_ts: number
  end_ts: number | null
  status: string
  prompt_tokens: number | null
  cache_hit: number | null
  cache_n_past: number | null
  cache_source: string | null
  prefill_ms: number | null
  prefill_tokens: number | null
  prefill_ms_per_token: number | null
  prefill_tok_per_sec: number | null
  decode_ms: number | null
  decode_tokens: number | null
  decode_ms_per_token: number | null
  decode_tok_per_sec: number | null
  total_ms: number | null
  total_tokens: number | null
  truncated: number | null
  release_n_tokens: number | null
  live_gen: number | null
  live_tg: number | null
  http_status: number | null
  http_seconds: number | null
  http_ip: string | null
  http_method: string | null
  http_path: string | null
  http_local: number | null
  memory_mib: number | null
  memory_checkpoints: number | null
  sampler_params: string | null
  checkpoint_count: number | null
  checkpoint_size_mib: number | null
  graphs_reused: number | null
  graph_reallocs_same: number | null
  graph_reallocs_changed: number | null
  slot_id: number | null
  n_ctx_slot: number | null
  n_keep: number | null
  init_sampler_ms: number | null
  created_ts: number
  updated_ts: number
  last_event_ts: number | null
  /** P1-4（10-task A-3）：endpoint 去 query 纯路径（可空）。 */
  endpoint: string | null
  /** P1-4（10-task A-3）：model 占位列（当前恒 null，P2-2 起填充）。 */
  model: string | null
  /** P2-1（13-task A-3）：slot 选择原因（v5 新增列；旧行 NULL）。 */
  slot_reason: string | null
  /** P2-1（13-task A-3）：LCP 相似度 f_sim_best（v5 新增列；旧行/ LR U 路径 NULL）。 */
  f_sim: number | null
  /** P2-1（13-task A-3）：LCP 保留比例 f_keep（v5 新增列；旧行/LRU 路径 NULL）。 */
  f_keep: number | null
}

/** task_raw 表行（getRawLines 输出）。 */
export type RawLineRow = { ts: number; line: string }

/** computeStats 消费的 tasks 表窄列集（stats.ts 内部）。 */
export type StatsRow = {
  start_ts: number
  end_ts: number | null
  prompt_tokens: number | null
  decode_tokens: number | null
  total_tokens: number | null
  cache_hit: number | null
  cache_n_past: number | null
  truncated: number | null
  /** P2-1（13-task A-4）：bySlot 分组键（slot_id 可空——NULL 归入 slotId=null 组）。 */
  slot_id: number | null
}

/** computeStats 单日聚合值（/stats 响应 today 与 days[] 元素）。 */
export type DayStats = {
  taskCount: number
  promptTokens: number
  outputTokens: number
  cacheHits: number
  cacheMisses: number
  cacheReadTokens: number
  totalTokens: number
  truncated: number
}

/**
 * P2-1（13-task A-4，《06》bySlot 字段定义 8 字段写死）：按 slot 分组的缓存
 * 命中率统计元素。口径三条与 DB-6 一致：只统计保留期内已完成任务（与
 * today/days 同 WHERE）、cache_hit=null 两边不计、分母为 0 时率为 null。
 * 当前 NUM_PARALLEL=1 下数组只有一行 slot 0（已知数据形态不是缺陷）。
 */
export type SlotStats = {
  slotId: number | null
  taskCount: number
  cacheHits: number
  cacheMisses: number
  cacheHitRate: number | null
  promptTokens: number
  cacheReadTokens: number
  tokenCacheHitRate: number | null
}

// ===== P1-5 anomalies（11-task，《06》四）=====

/**
 * anomaly 类型枚举（三类，CHECK 约束写死，《06》四.2）。checkpoint 异常类
 * （erased/invalidated）整体降级二期、本期不采（卡片 64 拍板）。
 * signal/fault 分档：swa-reprocess 归 signal（性能/配置信号，语义准确），
 * truncated/http-5xx 归 fault。
 */
export type AnomalyType = 'truncated' | 'swa-reprocess' | 'http-5xx'

/** SQLite anomalies 表行（snake_case 列名，store.ts migrate DDL 一致）。 */
export type AnomalyRow = {
  id: number
  /** 关联任务；无归属 5xx 写哨兵 -1（《06》四.4，不用 NULL）。 */
  task_id: number
  type: AnomalyType
  ts: number
  detail: string | null
}

// ===== P1-4 端点统计（10-task，《06》二 by-endpoint / slow）=====

/**
 * by-endpoint 分组行（《06》二，10-task 执行书 C-1.1 口径）。
 * - `model` 恒 null（P2-2 起填充）。
 * - 三个分母各不同：taskCount=该组已结束任务数；errorRate 分母=httpCount
 *   （http_status 非空）；p50/p95 分母=total_ms 非空任务数。
 * - errorRate/cacheHitRate 分母为 0 时 null（不抛 0 除）。
 */
export type EndpointStatsGroup = {
  endpoint: string
  model: null
  taskCount: number
  errorCount: number
  errorRate: number | null
  p50TotalMs: number | null
  p95TotalMs: number | null
  cacheHitRate: number | null
}

/** slow 榜 Task 对象子集（《06》二 slow，10-task 执行书 A-4）。 */
export type SlowTask = {
  taskId: number
  startTs: number
  totalMs: number
  promptTokens: number | null
  decodeTokPerSec: number | null
  endpoint: string | null
  truncated: boolean | null
}

// ===== P1-6 metrics 表（12-task，《06》三 metrics 容器）=====

/**
 * metrics 表行（snake_case 列名，store.ts migrate DDL 一致）。
 * 通用时序容器：metric 名（枚举由《06》GET /v1/export/metrics 参数行管，
 * store 层不做白名单）+ ts（Unix ms）+ value（JSON 字符串，字段字典见《06》）。
 * 永久保留，清理逻辑不碰（12-task 执行书 §二 A-2）。
 */
export type MetricRow = {
  id: number
  metric: string
  ts: number
  /** JSON 字符串（node:sqlite 无原生 JSON 列，与 tasks.sampler_params 同惯例）。 */
  value: string
}

// ===== P2-2 metrics value 类型（14-task，字段字典见《06-数据接口规格》§三）=====

/**
 * `model-load` metric 的 value（一次加载一条；加载关联状态机在完成锚到达时
 * 组装，字段字典《06》三）。可空字段 = 残缺不猜（journal 追赶不全留 null）。
 */
export type ModelLoadMetricValue = {
  durationMs: number
  model: string | null
  layersOffloaded: { gpu: number; total: number } | null
  /** 主 KV（K+V，V>0）= 双行最大值；求和排除。 */
  kvBufferMiB: number | null
  /** indexer（QSA）K-only 缓存 = 双行较小值；求和排除；缺失留 null。 */
  indexerKvMiB: number | null
  kvCells: number | null
  kvLayers: number | null
  /** 冗余存同一次加载决策内 gpu/system memory 行的 free（时间线单条自描述）。 */
  gpuFreeMiB: number | null
  sysFreeMiB: number | null
}

/**
 * `memory` metric 的 value（gpu/system memory 行到达即采样，各写一条）。
 * available = 可分配给模型的（free − overhead − minimum）；free = 物理空闲。
 */
export type MemoryMetricValue = {
  gpuAvailableMiB: number | null
  gpuFreeMiB: number | null
  gpuMinimumMiB: number | null
  gpuOverheadMiB: number | null
  sysTotalMiB: number | null
  sysFreeMiB: number | null
  sysFreeSwapMiB: number | null
}

// ===== P2-3 metrics value 类型（15-task，字段字典见《06-数据接口规格》§三）=====

/**
 * `cache-pool` metric 的 value（缓存池水位快照，每条 `cache state` 行一条；
 * 同秒双 state 行各落一条、不去重，"当前水位"取最新一条由查询层定）。
 * limitMiB 只取 limits 第一个数字（水位百分比唯一分母，不得假设恒 8192）；
 * token 上限与 est 不进 value（拍板 #3）。
 */
export type CachePoolMetricValue = {
  promptCount: number
  sizeMiB: number
  limitMiB: number
}

/**
 * `cache-save` metric 的 value（save/update 配对后一条；配对窗口 5s、两类
 * 残缺照落不丢弃）。saveMs/updateMs 是同一次更新的两个计时段（update 计时
 * = save + restore + update 三步之和，差值 = restore 耗时），配不上留 null。
 * saveLength/saveSizeMiB 来自 `saving prompt` 行（cache-save-size kind 关联，
 * 可选字段）；saveSizeMiB 与 cache-pool.sizeMiB 不是同一个数，不得混用。
 */
export type CacheSaveMetricValue = {
  saveMs: number | null
  updateMs: number | null
  saveLength: number | null
  saveSizeMiB: number | null
}
