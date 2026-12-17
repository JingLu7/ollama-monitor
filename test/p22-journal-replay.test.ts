// P2-2（14-task 验收 1/2）：真实 journal 回放核对（只读、机械）。
// 验收 1：ollama 重启一次 → 时间线出现 1 条加载事件（journal 2 条 started =
//   1 条事件），字段与 journal 原文逐字段核对（durationMs 取后一条锚点行、
//   layers 取 offloaded A/B、kvBufferMiB=主 KV、indexerKvMiB=较小值、model=
//   template selection 裸名）。
// 验收 2：显存折线逐采样点核对 + 单卡恒定局限声明。
// 与 parser-model-load.test.ts 的区别：那个用构造 fixture 钉死口径；这个直接
// 回放本机真实 journal（journalctl 只读），证明正则对真实日志形态成立、
// 去重在真实双打形态下成立。journal 不可用（非本机/权限）时跳过不失败。
import { describe, it, expect } from 'vitest'
import { execSync } from 'node:child_process'
import { parseLine } from '../src/parser.ts'
import { ModelLoadTracker } from '../src/model-load.ts'
import type { ModelLoadMetricValue, MemoryMetricValue } from '../src/types.ts'

// 守卫：只有近 7 天真能取到 ollama 加载日志行才跑本测试。
// CI runner 上 journalctl 命令存在、-u ollama 也可能有输出（如 "-- No entries --"），
// 但 --since 查询返回不了相关行；用测试本身的查询做判据最稳（issue #3）。
function loadLinesAvailable(): string[] {
  try {
    const since = Math.floor((Date.now() - 7 * 86400 * 1000) / 1000)
    const raw = execSync(`journalctl -u ollama --since "@${since}" --no-pager -o short-iso`, {
      maxBuffer: 512 * 1024 * 1024,
    }).toString('utf8')
    return raw
      .split('\n')
      .filter(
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
  } catch {
    return []
  }
}

describe('P2-2 真实 journal 回放（验收 1/2）', () => {
  it('近 7 天 journal → 去重后加载事件数 = 完成锚行数/2，字段全对', () => {
    const lines = loadLinesAvailable()
    if (lines.length === 0) {
      console.log('近 7 天没有 ollama 加载日志行（非本机/权限/单元为空），跳过')
      return
    }
    const now = new Date()
    const events = lines.map(l => parseLine(l, now)).filter((e): e is NonNullable<typeof e> => e !== null)

    // 正则覆盖率：P2-2 相关行应全部解析出事件（解析不出的行 = 正则漏了形态）。
    expect(events.length).toBe(lines.length)

    const anchorCount = events.filter(e => e.kind === 'model-load-anchor').length
    const startCount = events.filter(e => e.kind === 'model-load-start').length
    // 双打结构：完成锚 = 2 × 加载次数（每加载恰 2 条 started，实测 18/18 对）。
    expect(anchorCount).toBe(2 * startCount)

    const modelLoads: ModelLoadMetricValue[] = []
    const memories: MemoryMetricValue[] = []
    const tracker = new ModelLoadTracker(null as never, {
      insertModelLoad: (_ts, v) => { modelLoads.push(v) },
      insertMemory: (_ts, v) => { memories.push(v) },
      updateModelLoad: (_ts, v) => { modelLoads[modelLoads.length - 1] = v },
    })
    for (const e of events) tracker.feed(e)

    // 去重后：1 条事件/加载（验收 1 计数口径）。
    expect(modelLoads.length).toBe(startCount)
    // memory 采样：gpu/sys 行各一条（验收 2 采样点）。
    const gpuLines = events.filter(e => e.kind === 'gpu-memory').length
    const sysLines = events.filter(e => e.kind === 'sys-memory').length
    expect(memories.length).toBe(gpuLines + sysLines)

    // 字段正确性（含 model 名——验收 1 讨论书 §三.12 补充）：每个事件字段全。
    for (const ml of modelLoads) {
      expect(ml.durationMs).toBeGreaterThan(0)
      expect(ml.model).not.toBeNull() // template selection 行在双打之间到达，合并后必有名
      expect(ml.layersOffloaded).not.toBeNull()
      expect(ml.kvBufferMiB).not.toBeNull()
      expect(ml.indexerKvMiB).not.toBeNull()
      // KV 口径：主 KV > indexer（实测配对第一条恒大于第二条、0 例外）。
      expect(ml.kvBufferMiB!).toBeGreaterThan(ml.indexerKvMiB!)
      // 求和排除验证：value 里两字段分开存、不是和。
      expect(ml.kvBufferMiB! + ml.indexerKvMiB!).not.toBe(ml.kvBufferMiB!)
    }

    // 验收 2 单卡恒定局限：gpu memory 各行值恒定（实测 20 条全 46.5/47.0 GiB）。
    const gpuMems = memories.filter(m => m.gpuFreeMiB !== null)
    if (gpuMems.length > 0) {
      const first = gpuMems[0]!
      for (const m of gpuMems) {
        expect(m.gpuFreeMiB).toBe(first.gpuFreeMiB)
        expect(m.gpuAvailableMiB).toBe(first.gpuAvailableMiB)
      }
    }
    console.log(`journal 回放：${startCount} 次加载、${anchorCount} 条完成锚（去重后 ${modelLoads.length} 事件）、${memories.length} 个 memory 采样点`)
  }, 60_000)
})
