// 真实 journal 回放核心（issue #3 第 2 项）：从本机 systemd journal 取 ollama
// 日志行，回放给 parser/配对状态机，做 14-task 验收 1/2（模型加载）与
// 15-task 验收 2/3/4（缓存池/保存耗时）的机械核对。
//
// 设计（issue #3）：真实回放不再默认跑在 `pnpm test` 里——journalctl 依赖
// systemd 主机 + ollama 单元 + 读取权限，CI/全新检出上必然没有。回放逻辑
// 收口到本文件 + test/replay-integration.test.ts（显式集成载体，vitest
// include 之外，经 `pnpm test:journal-replay` 运行）；运行前提（服务、权限、
// 样本）与缺项处理在该载体的说明里列明。
//
// 只读：只跑 journalctl 查询 + 内存配对状态机；库表写入只发生在集成载体
// 自建的临时库（mkdtemp + 自建表），不碰任何真实库文件。
import { execFileSync } from 'node:child_process'
import type { DatabaseSync } from 'node:sqlite'
import { parseLine } from '../src/parser.ts'
import { ModelLoadTracker } from '../src/model-load.ts'
import { CacheSaveTracker } from '../src/cache-save.ts'
import { insertMetric } from '../src/store.ts'
import type { TaskEvent, ModelLoadMetricValue } from '../src/types.ts'

/** 从 journal 取近 N 天的 ollama 行（short-iso-precise）。
 *  失败（无 journalctl/无权限/无单元）返回 []，由调用方按缺项处理。 */
export function fetchJournalLines(days: number): string[] {
  try {
    const since = Math.floor((Date.now() - days * 86400 * 1000) / 1000)
    // 行尾按 /\r?\n/ 切分（issue #3：跨平台行尾兼容，与 fixture 读取同口径）。
    const raw = execFileSync('journalctl', ['-u', 'ollama', '--since', `@${since}`, '--no-pager', '-o', 'short-iso-precise'], {
      maxBuffer: 512 * 1024 * 1024,
      encoding: 'utf8',
    })
    return raw.split(/\r?\n/).filter((l) => l.trim() !== '')
  } catch {
    return []
  }
}

/** 从 journal 行里挑出加载/显存/内存相关行（14-task 验收 1/2 用）。 */
export function loadRelatedLines(lines: string[]): string[] {
  return lines.filter(
    (l) =>
      l.includes('llama-server started in') ||
      l.includes('loading model tensors') ||
      l.includes('offloaded') ||
      l.includes('KV buffer size') ||
      l.includes('llama_kv_cache: size') ||
      l.includes('template selection') ||
      l.includes('msg="gpu memory"') ||
      l.includes('msg="system memory"'),
  )
}

/** 从 journal 行里挑出缓存池/保存耗时相关行（15-task 验收 2/3/4 用）。 */
export function cacheRelatedLines(lines: string[]): string[] {
  return lines.filter(
    (l) =>
      l.includes('cache state:') ||
      l.includes('prompt cache save took') ||
      l.includes('prompt cache update took') ||
      l.includes('saving prompt with length'),
  )
}

/** 解析一批行（返回非 null 事件；ts 为 null 的行由状态机 feed 自行跳过）。 */
export function parseJournalLines(lines: string[], now: Date): TaskEvent[] {
  return lines.map((l) => parseLine(l, now)).filter((e): e is TaskEvent => e !== null)
}

/** 14-task 验收 1/2 回放结果（纯计数，断言在集成载体）。 */
export interface LoadReplayResult {
  lines: number
  events: number
  anchorCount: number
  startCount: number
  modelLoads: number
  memories: number
  gpuMemoryLines: number
  sysMemoryLines: number
}

/** 15-task 验收 2/3/4 回放结果（纯计数，断言在集成载体）。 */
export interface CacheReplayResult {
  lines: number
  events: number
  poolCount: number
  saveTimeCount: number
  saveSizeCount: number
}

/** 模型加载行回放：喂 ModelLoadTracker（writes 注入内存收集器，不落库），
 *  返回计数。双打结构（完成锚 = 2×开始锚）由集成载体断言。 */
export function replayLoadLines(
  lines: string[],
  now: Date,
  collect: {
    modelLoads: Array<ModelLoadMetricValue>
    memories: Array<Record<string, unknown>>
  },
): LoadReplayResult {
  const events = parseJournalLines(lines, now)
  const anchorCount = events.filter((e) => e.kind === 'model-load-anchor').length
  const startCount = events.filter((e) => e.kind === 'model-load-start').length
  const gpuMemoryLines = events.filter((e) => e.kind === 'gpu-memory').length
  const sysMemoryLines = events.filter((e) => e.kind === 'sys-memory').length
  const tracker = new ModelLoadTracker(null as never, {
    insertModelLoad: (_ts, v) => { collect.modelLoads.push(v) },
    insertMemory: (_ts, v) => { collect.memories.push(v) },
    updateModelLoad: (_ts, v) => { collect.modelLoads[collect.modelLoads.length - 1] = v },
  })
  for (const e of events) tracker.feed(e)
  return {
    lines: lines.length,
    events: events.length,
    anchorCount,
    startCount,
    modelLoads: collect.modelLoads.length,
    memories: collect.memories.length,
    gpuMemoryLines,
    sysMemoryLines,
  }
}

/** 缓存行回放：cache-state 与 cache-save 都直写 metrics 表（调用方给库），
 *  save-time/size 喂 CacheSaveTracker 做 5s 窗口配对，返回计数。回放结束做
 *  全量超时清理（pruneTimedOut），与 service cleanupTimer 同口径。
 *  落库走 insertMetric（与 p23 原测试/service 同口径）——queryCacheSaveStats
 *  读的就是 metrics 表，收集器不进库则聚合查不到。 */
export function replayCacheLines(
  lines: string[],
  now: Date,
  db: DatabaseSync,
): CacheReplayResult {
  const events = parseJournalLines(lines, now)
  const tracker = new CacheSaveTracker(db)
  let poolCount = 0, saveTimeCount = 0, saveSizeCount = 0
  for (const e of events) {
    if (e.kind === 'cache-state') {
      insertMetric(db, 'cache-pool', e.ts!, { promptCount: e.data.promptCount, sizeMiB: e.data.sizeMiB, limitMiB: e.data.limitMiB })
      poolCount++
    } else if (e.kind === 'cache-save-time') { saveTimeCount++; tracker.feed(e) }
    else if (e.kind === 'cache-save-size') { saveSizeCount++; tracker.feed(e) }
  }
  tracker.pruneTimedOut(Date.now() + 10_000)
  return { lines: lines.length, events: events.length, poolCount, saveTimeCount, saveSizeCount }
}
