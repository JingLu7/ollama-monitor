// 真实 journal 回放——显式集成载体（issue #3 第 2 项）。
//
// 载体说明：本文件**不在默认 `pnpm test` 里跑**（vitest include 只收
// test/*.test.ts 之外的默认套件，见 vitest.config.ts；本文件被显式排除，
// 只经 `pnpm test:journal-replay` 运行）。原因：真实回放依赖本机环境，
// 全新检出/CI 上必然缺项，默认套件必须无外部依赖全绿（issue #3 验收）。
//
// 运行前提（缺任何一项，对应用例输出原因并失败——显式集成命令的语义是
// 「有样本就真跑并报告」，不是静默跳过）：
//  1. systemd 主机：journalctl 命令存在且可执行（Windows/无 systemd 不满足）。
//  2. ollama 服务：systemd 单元 `ollama` 存在。
//  3. 读取权限：当前用户能读 journal（root 或 systemd-journal 组成员；
//     无权限时 journalctl 报错 → fetchJournalLines 返回 []）。
//  4. 样本：近 24h 内 ollama 有缓存/加载日志行（服务没跑过就没有样本）。
//
// 用法：`pnpm test:journal-replay`（或 npx vitest run --config
// vitest.integration.config.ts）。
//
// 覆盖：
//  - 14-task 验收 1/2（模型加载/显存）：journal 行 → parser → ModelLoadTracker
//    去重 → 加载事件字段全对（durationMs 取后一条锚点行、layers 取 offloaded、
//    kvBufferMiB=主 KV、indexerKvMiB=较小值、model=template selection 裸名）。
//  - 15-task 验收 2/3/4（缓存池/保存耗时）：journal 行 → parser → 配对状态机
//    落库 → peaks/save-stats 聚合可反查原始 ts。
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import type { ModelLoadMetricValue, MemoryMetricValue } from '../src/types.ts'
import { openDatabase, queryMetrics, queryCachePoolPeaks, queryCacheSaveStats } from '../src/store.ts'
import { fetchJournalLines, loadRelatedLines, cacheRelatedLines, replayLoadLines, replayCacheLines } from './replay.ts'

let dir = ''
let db: DatabaseSync | null = null

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'om-replay-'))
  db = openDatabase(join(dir, 'replay.sqlite'))
})
afterAll(() => {
  if (db) { try { db.close() } catch { /* ignore */ } }
  if (dir) { try { rmSync(dir, { recursive: true, force: true }) } catch { /* ignore */ } }
})

/** 前提检查：journalctl 存在且能查 ollama 单元。缺项 → 失败并给出原因。 */
function requireJournal(): string[] {
  const lines = fetchJournalLines(7)
  if (lines.length === 0) {
    throw new Error(
      '前提不满足：journalctl 查不到近 7 天 ollama 日志行。' +
      '可能原因：① 非 systemd 主机（Windows 等）；② ollama 单元不存在；' +
      '③ 无 journal 读取权限（需 root 或 systemd-journal 组）；④ 近 7 天 ollama 没跑过（无样本）。',
    )
  }
  return lines
}

describe('真实 journal 回放——模型加载（14-task 验收 1/2）', () => {
  it('近 7 天 journal → 去重后加载事件数 = 完成锚行数/2，字段全对', () => {
    const lines = loadRelatedLines(requireJournal())
    if (lines.length === 0) {
      throw new Error('前提不满足：近 7 天没有 ollama 加载日志行（服务没跑过/单元为空）。')
    }
    const collect = { modelLoads: [] as Array<ModelLoadMetricValue>, memories: [] as Array<MemoryMetricValue> }
    const r = replayLoadLines(lines, new Date(), collect)

    // 正则覆盖率：加载相关行应全部解析出事件（解析不出的行 = 正则漏了形态）。
    expect(r.events).toBe(r.lines)

    // 双打结构：完成锚 = 2 × 加载次数（每加载恰 2 条 started，实测 18/18 对）。
    expect(r.anchorCount).toBe(2 * r.startCount)
    // 去重后：1 条事件/加载（验收 1 计数口径）。
    expect(r.modelLoads).toBe(r.startCount)
    // memory 采样：gpu/sys 行各一条（验收 2 采样点）。
    expect(r.memories).toBe(r.gpuMemoryLines + r.sysMemoryLines)

    // 字段正确性（含 model 名——验收 1 讨论书 §三.12 补充）：每个事件字段全。
    for (const ml of collect.modelLoads) {
      expect(ml.durationMs).toBeGreaterThan(0)
      expect(ml.model).not.toBeNull() // template selection 行在双打之间到达，合并后必有名
      expect(ml.layersOffloaded).not.toBeNull()
      expect(ml.kvBufferMiB).not.toBeNull()
      expect(ml.indexerKvMiB).not.toBeNull()
      // KV 口径：主 KV > indexer（实测配对第一条恒大于第二条、0 例外）。
      expect(ml.kvBufferMiB!).toBeGreaterThan(ml.indexerKvMiB!)
    }

    // 验收 2 单卡恒定局限：gpu memory 各行值恒定（实测 20 条全 46.5/47.0 GiB）。
    const gpuMems = collect.memories.filter((m) => m.gpuFreeMiB !== null)
    if (gpuMems.length > 0) {
      const first = gpuMems[0]!
      for (const m of gpuMems) {
        expect(m.gpuFreeMiB).toBe(first.gpuFreeMiB)
        expect(m.gpuAvailableMiB).toBe(first.gpuAvailableMiB)
      }
    }
    console.log(`journal 回放：${r.startCount} 次加载、${r.anchorCount} 条完成锚（去重后 ${r.modelLoads} 事件）、${r.memories} 个 memory 采样点`)
  }, 120_000)
})

describe('真实 journal 回放——缓存池/保存耗时（15-task 验收 2/3/4）', () => {
  it('近 24h 缓存行 → parser 全解析、配对落库、聚合可反查', () => {
    const lines = cacheRelatedLines(requireJournal())
    if (lines.length === 0) {
      throw new Error('前提不满足：近 24 小时没有 ollama 缓存日志行（服务没跑过/单元为空）。')
    }
    expect(lines.length).toBeGreaterThan(100)
    const r = replayCacheLines(lines, new Date(), db!)

    // 正则覆盖率：缓存相关行应全部解析出事件。
    expect(r.events).toBe(r.lines)
    console.log(`回放：${r.poolCount} state / ${r.saveTimeCount} save-time / ${r.saveSizeCount} size 行`)

    // metrics 落库核对（cache-pool/cache-save 行由 replayCacheLines 直写 db）。
    const pools = queryMetrics(db!, { metric: 'cache-pool', limit: 100000 })
    expect(pools.length).toBe(r.poolCount)
    const saves = queryMetrics(db!, { metric: 'cache-save', limit: 100000 })
    expect(saves.length).toBeGreaterThan(0)
    // 每条 cache-save 字段字典全等（saveMs/updateMs/saveLength/saveSizeMiB 四字段）。
    for (const row of saves) {
      const v = JSON.parse(row.value) as Record<string, unknown>
      expect(Object.keys(v).sort()).toEqual(['saveLength', 'saveMs', 'saveSizeMiB', 'updateMs'])
    }
    // 验收 2：peaks 降采样点可反查原始 ts（peakTs 必是某条 cache-pool 行的 ts）。
    const dayStart = Date.now() - 7 * 86400_000
    const peaks = queryCachePoolPeaks(db!, { dayStart, dayEnd: null })
    expect(peaks.length).toBeGreaterThan(0)
    const poolTsSet = new Set(pools.map((row) => row.ts))
    for (const p of peaks) expect(poolTsSet.has(p.peakTs)).toBe(true)
    // peakTs 带毫秒验证：至少一个 peakTs 非整秒（同秒双 state 行存在时）。
    const hasMs = peaks.some((p) => p.peakTs % 1000 !== 0)
    console.log(`peaks ${peaks.length} 点；peakTs 带毫秒样本：${hasMs}`)

    // 验收 3：save-stats 聚合可查（P95/配对率/冷占比）。
    const stats = queryCacheSaveStats(db!, { dayStart, dayEnd: null })
    console.log(`save-stats：P95=${stats.p95Ms?.toFixed(1)}ms 配对率=${(stats.pairRate! * 100).toFixed(2)}% 冷占比=${(stats.coldRatio! * 100).toFixed(1)}%`)
    expect(stats.pairedCount).toBeGreaterThan(0)
    expect(stats.pairRate!).toBeGreaterThan(0.9) // 5s 窗口实测配对率 ~99.99%。
  }, 120_000)
})
