/**
 * 共享类型（单一来源）：TaskEvent / EventKind 及 21 个 data 变体。
 * 规格依据：《04-开发规格书》模块边界第 6 条「类型单一来源」；意见书 §3.2/§3.3；
 * 执行书 A-2（06-task，2026-12-14 拍板）。
 *
 * 文件头三条硬约束（执行书 A-2 / 讨论书 §六.2 / 深度研究书 §二/§五）：
 *
 * 1. `TaskRecord` / `ApiTask` 于 S3/S4 补（意见书 §6 #5 定稿：完全不写，
 *    不空占位；空类型违反「无空类型」惯例）。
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

/** 21 个日志事件 kind（意见书 §2.2 逐一枚举；需求方向「19 种」低估 2 个）。 */
export type EventKind =
  | 'task-start' | 'new-prompt' | 'cache-hit' | 'cache-miss' | 'cached-tokens'
  | 'init-sampler' | 'sampler-chain' | 'sampler-params-line'
  | 'checkpoint-created' | 'checkpoint-erased' | 'checkpoint-invalidated'
  | 'prompt-eval' | 'eval' | 'total' | 'n-gen' | 'graphs-reused' | 'graph-reallocs'
  | 'release' | 'idle' | 'gin' | 'prompt-mem'

/**
 * 任务事件判别联合：21 个 kind 各一个变体，`data` 按 kind 精确收窄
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
  | { ts: number | null; taskId: number | null; kind: 'eval'; data: { ms: number; tokens: number; msPerToken: number; tokPerSec: number } }
  | { ts: number | null; taskId: number | null; kind: 'total'; data: { ms: number; tokens: number } }
  | { ts: number | null; taskId: number | null; kind: 'n-gen'; data: { nGen: number; tg: number } }
  | { ts: number | null; taskId: number | null; kind: 'graphs-reused'; data: { count: number } }
  | { ts: number | null; taskId: number | null; kind: 'graph-reallocs'; data: { same: number; changed: number } }
  | { ts: number | null; taskId: number | null; kind: 'release'; data: { nTokens: number; truncated: boolean } }
  | { ts: number | null; taskId: number | null; kind: 'idle'; data: Record<string, never> }
  | { ts: number | null; taskId: number | null; kind: 'gin'; data: { status: number; seconds: number; ip: string; method: string; path: string; inference: boolean } }
  | { ts: number | null; taskId: number | null; kind: 'prompt-mem'; data: { tokens: number; checkpoints: number; mib: number } }
