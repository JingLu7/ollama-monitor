// P2-3（15-task 验收 2/3/4 机械核对载体）：真实 journal 近 24h 缓存行回放
// → parser 全解析、配对状态机落库、peaks/save-stats 聚合可反查原始 ts。
import { describe, it, expect } from 'vitest'
import { execSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parseLine } from '../src/parser.ts'
import { CacheSaveTracker } from '../src/cache-save.ts'
import { openDatabase, insertMetric, queryMetrics, queryCachePoolPeaks, queryCacheSaveStats } from '../src/store.ts'

// 守卫：只有近 24h 真能取到 ollama 缓存日志行才跑本测试。
// CI runner 上 journalctl 命令存在、-u ollama 也可能有输出（如 "-- No entries --"），
// 但 --since 查询返回不了缓存行；用测试本身的查询做判据最稳（issue #3）。
function cacheLinesAvailable(): string[] {
  try {
    const since = Math.floor((Date.now() - 86400 * 1000) / 1000)
    const raw = execSync(`journalctl -u ollama --since "@${since}" --no-pager -o short-iso-precise`, {
      maxBuffer: 512 * 1024 * 1024,
    }).toString('utf8')
    return raw
      .split('\n')
      .filter(
        (l) =>
          l.includes('cache state:') ||
          l.includes('prompt cache save took') ||
          l.includes('prompt cache update took') ||
          l.includes('saving prompt with length'),
      )
  } catch {
    return []
  }
}

describe('P2-3 真实 journal 回放（验收 2/3/4 机械核对）', () => {
  it('近 24h 缓存行 → parser 全解析、配对落库、聚合可反查', () => {
    const lines = cacheLinesAvailable()
    if (lines.length === 0) {
      console.log('近 24h 没有 ollama 缓存日志行（非本机/权限/单元为空），跳过')
      return
    }
    expect(lines.length).toBeGreaterThan(100)
    const now = new Date()
    const events = lines.map(l => parseLine(l, now)).filter((e): e is NonNullable<typeof e> => e !== null)
    // 正则覆盖率：缓存相关行应全部解析出事件。
    expect(events.length).toBe(lines.length)

    const dir = mkdtempSync(join(tmpdir(), 'om-replay-'))
    const db = openDatabase(join(dir, 'r.sqlite'))
    const tracker = new CacheSaveTracker(db)
    let poolCount = 0, saveTimeCount = 0, sizeCount = 0
    for (const e of events) {
      if (e.kind === 'cache-state') {
        insertMetric(db, 'cache-pool', e.ts!, { promptCount: e.data.promptCount, sizeMiB: e.data.sizeMiB, limitMiB: e.data.limitMiB })
        poolCount++
      } else if (e.kind === 'cache-save-time') { saveTimeCount++; tracker.feed(e) }
      else if (e.kind === 'cache-save-size') { sizeCount++; tracker.feed(e) }
    }
    tracker.pruneTimedOut(Date.now() + 10_000) // 全量超时清理（回放结束）。
    console.log(`回放：${poolCount} state / ${saveTimeCount} save-time / ${sizeCount} size 行`)

    // metrics 落库核对。
    const pools = queryMetrics(db, { metric: 'cache-pool', limit: 100000 })
    expect(pools.length).toBe(poolCount)
    const saves = queryMetrics(db, { metric: 'cache-save', limit: 100000 })
    expect(saves.length).toBeGreaterThan(0)
    // 每条 cache-save 字段字典全等（saveMs/updateMs/saveLength/saveSizeMiB 四字段）。
    for (const r of saves) {
      const v = JSON.parse(r.value) as Record<string, unknown>
      expect(Object.keys(v).sort()).toEqual(['saveLength', 'saveMs', 'saveSizeMiB', 'updateMs'])
    }
    // 验收 2：peaks 降采样点可反查原始 ts（peakTs 必是某条 cache-pool 行的 ts）。
    const dayStart = Date.now() - 7 * 86400_000
    const peaks = queryCachePoolPeaks(db, { dayStart, dayEnd: null })
    expect(peaks.length).toBeGreaterThan(0)
    const poolTsSet = new Set(pools.map(r => r.ts))
    for (const p of peaks) expect(poolTsSet.has(p.peakTs)).toBe(true)
    // peakTs 带毫秒验证：至少一个 peakTs 非整秒（同秒双 state 行存在时）。
    const hasMs = peaks.some(p => p.peakTs % 1000 !== 0)
    console.log(`peaks ${peaks.length} 点；peakTs 带毫秒样本：${hasMs}`)

    // 验收 3：save-stats 聚合可查（P95/配对率/冷占比）。
    const stats = queryCacheSaveStats(db, { dayStart, dayEnd: null })
    console.log(`save-stats：P95=${stats.p95Ms?.toFixed(1)}ms 配对率=${(stats.pairRate! * 100).toFixed(2)}% 冷占比=${(stats.coldRatio! * 100).toFixed(1)}%`)
    expect(stats.pairedCount).toBeGreaterThan(0)
    expect(stats.pairRate!).toBeGreaterThan(0.9) // 5s 窗口实测配对率 ~99.99%。
    db.close(); rmSync(dir, { recursive: true, force: true })
  }, 120_000)
})
