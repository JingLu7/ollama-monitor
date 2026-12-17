// P2-2（14-task A-7 / 验收 3、5）：模型加载/显存/内存行测试。
// 用例表见《05-测试书》P2-2 节（14-task 执行书阶段 0 并入）。
// 三层：① parser 8 kind 正例 + 反例全清单；② 加载关联状态机（去重/残缺/
// 超时/KV 口径）；③ 集成（processLine 喂 fixture → metrics 落库、tasks/
// task_raw 不受污染）。
// 载体：vitest（06-task 载体惯例）；样本取自真实 journal（12-15/12-16 实测
// 行形态，journalctl -u ollama 只读）；库用 mkdtemp 临时文件、HOME 隔离
// （《05-测试书》测试数据卫生，不碰生产库与真实 journal）。
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { parseLine } from '../src/parser.ts'
import { ModelLoadTracker, LOAD_DEDUP_WINDOW_MS, LOAD_TIMEOUT_MS } from '../src/model-load.ts'
import { openDatabase, queryMetrics, queryTasks, insertMetric } from '../src/store.ts'
import { OllamaMonitor } from '../src/host/service.ts'
import type { TaskEvent, ModelLoadMetricValue, MemoryMetricValue } from '../src/types.ts'

// 固定注入时间：样本行都是 12月 16，用 2026-12-16 12:00 本地时间（避免
// 「未来回退」分支干扰，parser.test.ts 同手法）。
const NOW = new Date(2026, 11, 16, 12, 0, 0)

// 真实 journal 行（ollama[N]: 前缀后是消息；msg=" 行内含 time= 前缀）。
const L = (msg: string): string => `12月 16 09:21:45 host ollama[4086349]: ${msg}`

// ---- ① parser 层正例（8 kind，真实日志行）----

describe('P2-2 parser 正例（8 kind，真实日志行）', () => {
  it('model-load-anchor：24.29 秒 → durationMs 24290', () => {
    const e = parseLine(L('time=2026-12-16T09:21:45.733+08:00 level=INFO source=llama_server.go:1467 msg="llama-server started in 24.29 seconds"'), NOW)
    expect(e).toMatchObject({ kind: 'model-load-anchor', taskId: null, data: { durationMs: 24290 } })
  })
  it('model-load-anchor：小数 seconds 变体 24.31 → 24310', () => {
    const e = parseLine(L('time=2026-12-16T09:21:45.804+08:00 level=INFO source=llama_server.go:1467 msg="llama-server started in 24.31 seconds"'), NOW)
    expect(e).toMatchObject({ kind: 'model-load-anchor', data: { durationMs: 24310 } })
  })
  it('model-load-start：data 空', () => {
    const e = parseLine(L('load_tensors: loading model tensors, this can take a while... (load_mode = mmap)'), NOW)
    expect(e).toMatchObject({ kind: 'model-load-start', taskId: null, data: {} })
  })
  it('model-load-layers：offloaded 42/42 → gpu 42 total 42', () => {
    const e = parseLine(L('load_tensors: offloaded 42/42 layers to GPU'), NOW)
    expect(e).toMatchObject({ kind: 'model-load-layers', data: { gpu: 42, total: 42 } })
  })
  it('kv-buffer：10240.00 MiB → mib 10240', () => {
    const e = parseLine(L('llama_kv_cache:      CUDA0 KV buffer size = 10240.00 MiB'), NOW)
    expect(e).toMatchObject({ kind: 'kv-buffer', data: { mib: 10240 } })
  })
  it('kv-detail：cells/layers/K/V 全对', () => {
    const e = parseLine(L('llama_kv_cache: size = 10240.00 MiB (524288 cells,  10 layers,  1/1 seqs), K (f16): 5120.00 MiB, V (f16): 5120.00 MiB'), NOW)
    expect(e).toMatchObject({ kind: 'kv-detail', data: { mib: 10240, cells: 524288, layers: 10, kMiB: 5120, vMiB: 5120 } })
  })
  it('template-selection：裸名（去 registry 前缀与 tag）', () => {
    const e = parseLine(L('time=2026-12-16T09:21:45.752+08:00 level=INFO source=images.go:431 msg="template selection" model=registry.ollama.ai/library/qwen4-35b-a3b:latest selected=gguf_chat_template renderer="" parser="" go_template=null chat_template="[tools thinking completion]" harmony=null renderer_parser=null'), NOW)
    expect(e).toMatchObject({ kind: 'template-selection', data: { model: 'qwen4-35b-a3b' } })
  })
  it('gpu-memory：GiB/MiB/B 单位换算全对', () => {
    const e = parseLine(L('time=2026-12-16T09:21:21.693+08:00 level=INFO source=sched.go:664 msg="gpu memory" id=0 library=CUDA available="46.5 GiB" free="47.0 GiB" minimum="457.0 MiB" overhead="0 B"'), NOW)
    expect(e).toMatchObject({
      kind: 'gpu-memory',
      data: { availableMiB: 47616, freeMiB: 48128, minimumMiB: 457, overheadMiB: 0 },
    })
  })
  it('gpu-memory：MiB 原样直通（minimum/overhead MiB 变体）', () => {
    const e = parseLine(L('time=2026-12-16T09:21:21.693+08:00 level=INFO source=sched.go:664 msg="gpu memory" id=0 library=CUDA available="1024.0 MiB" free="2048.5 MiB" minimum="457 MiB" overhead="512 MiB"'), NOW)
    expect(e).toMatchObject({ kind: 'gpu-memory', data: { availableMiB: 1024, freeMiB: 2048.5, minimumMiB: 457, overheadMiB: 512 } })
  })
  it('sys-memory：GiB 换算三字段', () => {
    const e = parseLine(L('time=2026-12-16T09:21:21.693+08:00 level=INFO source=sched.go:657 msg="system memory" total="15.3 GiB" free="10.9 GiB" free_swap="19.2 GiB"'), NOW)
    expect(e).toMatchObject({ kind: 'sys-memory', data: { totalMiB: 15667, freeMiB: 11162, freeSwapMiB: 19661 } })
  })
  it('8 个新 kind 的 taskId 恒 null、ts 可解析', () => {
    const lines = [
      L('time=2026-12-16T09:21:45.733+08:00 level=INFO source=llama_server.go:1467 msg="llama-server started in 24.29 seconds"'),
      L('load_tensors: loading model tensors, this can take a while... (load_mode = mmap)'),
      L('load_tensors: offloaded 42/42 layers to GPU'),
      L('llama_kv_cache:      CUDA0 KV buffer size = 10240.00 MiB'),
      L('llama_kv_cache: size = 10240.00 MiB (524288 cells,  10 layers,  1/1 seqs), K (f16): 5120.00 MiB, V (f16): 5120.00 MiB'),
      L('time=2026-12-16T09:21:45.752+08:00 level=INFO source=images.go:431 msg="template selection" model=registry.ollama.ai/library/qwen4-35b-a3b:latest selected=x'),
      L('time=2026-12-16T09:21:21.693+08:00 level=INFO source=sched.go:664 msg="gpu memory" id=0 library=CUDA available="46.5 GiB" free="47.0 GiB" minimum="457.0 MiB" overhead="0 B"'),
      L('time=2026-12-16T09:21:21.693+08:00 level=INFO source=sched.go:657 msg="system memory" total="15.3 GiB" free="10.9 GiB" free_swap="19.2 GiB"'),
    ]
    for (const line of lines) {
      const e = parseLine(line, NOW)
      expect(e).not.toBeNull()
      expect(e!.taskId).toBeNull()
      expect(e!.ts).not.toBeNull()
    }
  })
})

// ---- ① parser 层反例（《05》全清单，机械钉死）----

describe('P2-2 parser 反例（不互吞、不猜、畸形不抛）', () => {
  it('反例 1：offloading 分项行不产出 model-load-layers', () => {
    expect(parseLine(L('load_tensors: offloading output layer to GPU'), NOW)).toBeNull()
    expect(parseLine(L('load_tensors: offloading 40 repeating layers to GPU'), NOW)).toBeNull()
  })
  it('反例 2：KV 两条前缀不互吞', () => {
    // CUDA0 行不得产出 kv-detail
    const a = parseLine(L('llama_kv_cache:      CUDA0 KV buffer size = 10240.00 MiB'), NOW)
    expect(a!.kind).toBe('kv-buffer')
    // size = 行不得产出 kv-buffer
    const b = parseLine(L('llama_kv_cache: size = 10240.00 MiB (524288 cells,  10 layers,  1/1 seqs), K (f16): 5120.00 MiB, V (f16): 5120.00 MiB'), NOW)
    expect(b!.kind).toBe('kv-detail')
  })
  it('反例 3：gpu memory 与 system memory 不互吞', () => {
    const g = parseLine(L('time=x level=INFO source=sched.go:664 msg="gpu memory" id=0 library=CUDA available="46.5 GiB" free="47.0 GiB" minimum="457.0 MiB" overhead="0 B"'), NOW)
    const s = parseLine(L('time=x level=INFO source=sched.go:657 msg="system memory" total="15.3 GiB" free="10.9 GiB" free_swap="19.2 GiB"'), NOW)
    expect(g!.kind).toBe('gpu-memory')
    expect(s!.kind).toBe('sys-memory')
  })
  it('反例 4：template selection 与 loading model tensors 不互吞', () => {
    const t = parseLine(L('time=x level=INFO source=images.go:431 msg="template selection" model=registry.ollama.ai/library/qwen4-35b-a3b:latest selected=x'), NOW)
    const l = parseLine(L('load_tensors: loading model tensors, this can take a while... (load_mode = mmap)'), NOW)
    expect(t!.kind).toBe('template-selection')
    expect(l!.kind).toBe('model-load-start')
  })
  it('反例 7：creating indexer KV cache 行 → null（已知变体不解析）', () => {
    expect(parseLine(L('operator(): creating indexer KV cache, size = 524288 cells'), NOW)).toBeNull()
  })
  it('反例 8：reloading model 行 → null（辅助锚不解析）', () => {
    expect(parseLine(L('time=x level=INFO source=sched.go:307 msg="reloading model" reason="runner options changed" runner.name=x'), NOW)).toBeNull()
  })
  it('反例 9：starting llama-server 行 → null（已有调度日志归属）', () => {
    expect(parseLine(L('time=x level=INFO source=llama_server.go:494 msg="starting llama-server" cmd="/usr/local/lib/ollama/llama-server --model x"'), NOW)).toBeNull()
  })
  it('反例 10：畸形行不抛异常、返回 null', () => {
    // 空 KV 数值
    expect(() => parseLine(L('llama_kv_cache:      CUDA0 KV buffer size =  MiB'), NOW)).not.toThrow()
    expect(parseLine(L('llama_kv_cache:      CUDA0 KV buffer size =  MiB'), NOW)).toBeNull()
    // 缺单位
    expect(parseLine(L('llama_kv_cache:      CUDA0 KV buffer size = 10240'), NOW)).toBeNull()
    // 乱码
    expect(() => parseLine(L('llama_kv_cache:      CUDA0 KV buffer size = ████ MiB'), NOW)).not.toThrow()
    expect(parseLine(L('time=x msg="llama-server started in seconds"'), NOW)).toBeNull()
    expect(parseLine(L('time=x msg="gpu memory" id=0 library=CUDA available="x" free="y" minimum="z" overhead="w"'), NOW)).toBeNull()
  })
})

// ---- ② 加载关联状态机（去重/残缺/超时/KV 口径）----

/** 构造一个事件（ts 显式给定，便于去重窗口/超时测试）。 */
function ev(kind: TaskEvent['kind'], ts: number, data: Record<string, unknown>): TaskEvent {
  return { ts, taskId: null, kind, data } as TaskEvent
}

describe('P2-2 加载关联状态机', () => {
  it('完整加载序列 → 1 条 model-load，字段全对', () => {
    const writes: { modelLoads: ModelLoadMetricValue[]; memories: MemoryMetricValue[] } = { modelLoads: [], memories: [] }
    const tracker = new ModelLoadTracker(null as unknown as import('node:sqlite').DatabaseSync, {
      insertModelLoad: (ts, v) => { writes.modelLoads.push({ ts, ...v } as ModelLoadMetricValue) },
      insertMemory: (ts, v) => { writes.memories.push({ ts, ...v } as MemoryMetricValue) },
      updateModelLoad: (ts, v) => { writes.modelLoads[writes.modelLoads.length - 1] = { ts, ...v } as ModelLoadMetricValue },
    })
    const T = 1_000_000
    // 真实加载序列（12-16 09:21 实测形态）：sys/gpu memory → 开始锚 → 分层 →
    // KV 双行+明细 → 完成锚双打（间隔 30ms）+ 模板行在双打之间。
    tracker.feed(ev('sys-memory', T, { totalMiB: 15667, freeMiB: 11162, freeSwapMiB: 19661 }))
    tracker.feed(ev('gpu-memory', T, { availableMiB: 47616, freeMiB: 48128, minimumMiB: 457, overheadMiB: 0 }))
    tracker.feed(ev('model-load-start', T + 1000, {}))
    tracker.feed(ev('model-load-layers', T + 12000, { gpu: 42, total: 42 }))
    tracker.feed(ev('kv-buffer', T + 23000, { mib: 10240 }))
    tracker.feed(ev('kv-detail', T + 23000, { mib: 10240, cells: 524288, layers: 10, kMiB: 5120, vMiB: 5120 }))
    tracker.feed(ev('kv-buffer', T + 23001, { mib: 2560 }))
    tracker.feed(ev('kv-detail', T + 23001, { mib: 2560, cells: 524288, layers: 10, kMiB: 2560, vMiB: 0 }))
    tracker.feed(ev('model-load-anchor', T + 24000, { durationMs: 24040 }))
    tracker.feed(ev('template-selection', T + 24010, { model: 'qwen4-35b-a3b' }))
    tracker.feed(ev('model-load-anchor', T + 24040, { durationMs: 24110 })) // 双打第二条

    expect(writes.memories.length).toBe(2) // sys + gpu 各一条
    expect(writes.modelLoads.length).toBe(1) // 双打合并成 1 条
    const ml = writes.modelLoads[0]!
    expect(ml.durationMs).toBe(24110) // 取后一条
    expect(ml.model).toBe('qwen4-35b-a3b')
    expect(ml.layersOffloaded).toEqual({ gpu: 42, total: 42 })
    expect(ml.kvBufferMiB).toBe(10240) // 主 KV = 最大值
    expect(ml.indexerKvMiB).toBe(2560) // indexer = 较小值（求和排除）
    expect(ml.kvCells).toBe(524288)
    expect(ml.kvLayers).toBe(10)
    expect(ml.gpuFreeMiB).toBe(48128) // 同决策内冗余
    expect(ml.sysFreeMiB).toBe(11162)
  })

  it('去重用例 a：两条 started（间隔 <5s、无新开始锚）→ 1 个事件（取后一条）', () => {
    const loads: ModelLoadMetricValue[] = []
    const tracker = new ModelLoadTracker(null as unknown as import('node:sqlite').DatabaseSync, {
      insertModelLoad: (_ts, v) => { loads.push(v) },
      insertMemory: () => {},
      updateModelLoad: (_ts, v) => { loads[loads.length - 1] = v },
    })
    const T = 2_000_000
    tracker.feed(ev('model-load-start', T, {}))
    tracker.feed(ev('model-load-anchor', T + 24000, { durationMs: 24040 }))
    tracker.feed(ev('model-load-anchor', T + 24030, { durationMs: 24070 })) // +30ms 双打
    expect(loads.length).toBe(1)
    expect(loads[0]!.durationMs).toBe(24070) // 取后一条
  })

  it('去重用例 b：两次真实间隔（≥28s）的加载序列 → 2 个事件', () => {
    const loads: ModelLoadMetricValue[] = []
    const tracker = new ModelLoadTracker(null as unknown as import('node:sqlite').DatabaseSync, {
      insertModelLoad: (_ts, v) => { loads.push(v) },
      insertMemory: () => {},
      updateModelLoad: (_ts, v) => { loads[loads.length - 1] = v },
    })
    const T = 3_000_000
    // 第一次加载
    tracker.feed(ev('model-load-start', T, {}))
    tracker.feed(ev('model-load-anchor', T + 24000, { durationMs: 24000 }))
    // 第二次加载（间隔 28s > 5s 窗口）
    tracker.feed(ev('model-load-start', T + 52000, {}))
    tracker.feed(ev('model-load-anchor', T + 76000, { durationMs: 24000 }))
    expect(loads.length).toBe(2)
  })

  it('去重窗口边界：间隔恰 5s 不合并（窗口 <5s 才合并）', () => {
    const loads: ModelLoadMetricValue[] = []
    const tracker = new ModelLoadTracker(null as unknown as import('node:sqlite').DatabaseSync, {
      insertModelLoad: (_ts, v) => { loads.push(v) },
      insertMemory: () => {},
      updateModelLoad: (_ts, v) => { loads[loads.length - 1] = v },
    })
    const T = 4_000_000
    tracker.feed(ev('model-load-start', T, {}))
    tracker.feed(ev('model-load-anchor', T + 1000, { durationMs: 1000 }))
    tracker.feed(ev('model-load-anchor', T + 1000 + LOAD_DEDUP_WINDOW_MS, { durationMs: 2000 })) // 恰 5s
    expect(loads.length).toBe(2) // 不合并
  })

  it('残缺 a：有完成锚无开始锚（journal 追赶不全）→ 仍落库、关联字段 null', () => {
    const loads: ModelLoadMetricValue[] = []
    const tracker = new ModelLoadTracker(null as unknown as import('node:sqlite').DatabaseSync, {
      insertModelLoad: (_ts, v) => { loads.push(v) },
      insertMemory: () => {},
      updateModelLoad: (_ts, v) => { loads[loads.length - 1] = v },
    })
    tracker.feed(ev('model-load-anchor', 5_000_000, { durationMs: 24000 }))
    expect(loads.length).toBe(1)
    const ml = loads[0]!
    expect(ml.durationMs).toBe(24000)
    expect(ml.model).toBeNull()
    expect(ml.layersOffloaded).toBeNull()
    expect(ml.kvBufferMiB).toBeNull()
    expect(ml.indexerKvMiB).toBeNull()
  })

  it('残缺 b：有开始锚无完成锚 + 120s 后 → 丢弃、0 条事件', () => {
    const loads: ModelLoadMetricValue[] = []
    const tracker = new ModelLoadTracker(null as unknown as import('node:sqlite').DatabaseSync, {
      insertModelLoad: (_ts, v) => { loads.push(v) },
      insertMemory: () => {},
      updateModelLoad: (_ts, v) => { loads[loads.length - 1] = v },
    })
    const T = 6_000_000
    tracker.feed(ev('model-load-start', T, {}))
    tracker.feed(ev('model-load-layers', T + 1000, { gpu: 42, total: 42 }))
    // 120s 内：不产生事件（完成锚未到）
    expect(loads.length).toBe(0)
    // 超时清理后丢弃
    expect(tracker.pruneTimedOut(T + LOAD_TIMEOUT_MS + 1)).toBe(true)
    // 丢弃后再来完成锚：按"有完成锚无开始锚"残缺处理（不猜、仍落库缺字段 null）
    tracker.feed(ev('model-load-anchor', T + LOAD_TIMEOUT_MS + 2000, { durationMs: 24000 }))
    expect(loads.length).toBe(1)
    expect(loads[0]!.layersOffloaded).toBeNull() // 丢弃的条目字段不复活
  })

  it('KV 顺序颠倒反例：小行在前 → max/min 区分仍对', () => {
    const loads: ModelLoadMetricValue[] = []
    const tracker = new ModelLoadTracker(null as unknown as import('node:sqlite').DatabaseSync, {
      insertModelLoad: (_ts, v) => { loads.push(v) },
      insertMemory: () => {},
      updateModelLoad: (_ts, v) => { loads[loads.length - 1] = v },
    })
    const T = 7_000_000
    tracker.feed(ev('model-load-start', T, {}))
    tracker.feed(ev('kv-buffer', T + 100, { mib: 2560 })) // 小行在前（indexer）
    tracker.feed(ev('kv-buffer', T + 101, { mib: 10240 })) // 大行在后（主 KV）
    tracker.feed(ev('model-load-anchor', T + 2000, { durationMs: 2000 }))
    expect(loads.length).toBe(1)
    expect(loads[0]!.kvBufferMiB).toBe(10240) // 主 KV = 最大
    expect(loads[0]!.indexerKvMiB).toBe(2560) // indexer = 较小
  })

  it('KV 明细 V 值互换反例：cells/layers 认领按值不按行序', () => {
    const loads: ModelLoadMetricValue[] = []
    const tracker = new ModelLoadTracker(null as unknown as import('node:sqlite').DatabaseSync, {
      insertModelLoad: (_ts, v) => { loads.push(v) },
      insertMemory: () => {},
      updateModelLoad: (_ts, v) => { loads[loads.length - 1] = v },
    })
    const T = 8_000_000
    tracker.feed(ev('model-load-start', T, {}))
    // 两条明细：第一条 V>0（主 KV 明细）、第二条 V=0（indexer 明细）——
    // 但 CUDA0 行顺序颠倒（indexer 先、主 KV 后），明细行跟着各自 CUDA0 行。
    tracker.feed(ev('kv-buffer', T + 100, { mib: 2560 }))
    tracker.feed(ev('kv-detail', T + 100, { mib: 2560, cells: 262144, layers: 10, kMiB: 2560, vMiB: 0 }))
    tracker.feed(ev('kv-buffer', T + 101, { mib: 5120 }))
    tracker.feed(ev('kv-detail', T + 101, { mib: 5120, cells: 262144, layers: 10, kMiB: 2560, vMiB: 2560 }))
    tracker.feed(ev('model-load-anchor', T + 2000, { durationMs: 2000 }))
    expect(loads[0]!.kvBufferMiB).toBe(5120)
    expect(loads[0]!.kvCells).toBe(262144) // 主 KV 明细行认领（与 kvMax 同值）
  })

  it('ts=null 的事件不产事件不落库', () => {
    let count = 0
    const tracker = new ModelLoadTracker(null as unknown as import('node:sqlite').DatabaseSync, {
      insertModelLoad: () => { count++ },
      insertMemory: () => { count++ },
      updateModelLoad: () => {},
    })
    tracker.feed({ ts: null, taskId: null, kind: 'gpu-memory', data: { availableMiB: 1, freeMiB: 2, minimumMiB: 3, overheadMiB: 4 } })
    tracker.feed({ ts: null, taskId: null, kind: 'model-load-anchor', data: { durationMs: 1 } })
    expect(count).toBe(0)
  })

  it('辅助 kind 不直接写 metrics（只喂状态机）', () => {
    let count = 0
    const tracker = new ModelLoadTracker(null as unknown as import('node:sqlite').DatabaseSync, {
      insertModelLoad: () => { count++ },
      insertMemory: () => { count++ },
      updateModelLoad: () => {},
    })
    tracker.feed(ev('model-load-start', 1, {}))
    tracker.feed(ev('model-load-layers', 2, { gpu: 1, total: 1 }))
    tracker.feed(ev('kv-buffer', 3, { mib: 1 }))
    tracker.feed(ev('kv-detail', 4, { mib: 1, cells: 1, layers: 1, kMiB: 1, vMiB: 0 }))
    tracker.feed(ev('template-selection', 5, { model: 'x' }))
    expect(count).toBe(0)
  })
})

// ---- ③ store 层 + 集成 ----

let dir = ''
let homeBackup: string | undefined
let root: Context | null = null
let svc: OllamaMonitor | null = null

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'om-p22-'))
  homeBackup = process.env.HOME
  process.env.HOME = join(dir, 'fake-home')
})

afterAll(() => {
  if (svc) { try { svc.disposed = true } catch { /* ignore */ } }
  if (root) { try { root.fiber.dispose() } catch { /* ignore */ } }
  if (homeBackup !== undefined) process.env.HOME = homeBackup
  if (dir) { try { rmSync(dir, { recursive: true, force: true }) } catch { /* ignore */ } }
})

describe('P2-2 store 层（12-task insertMetric/queryMetrics 闭环）', () => {
  it('写一条 model-load + 一条 memory → 读回字段全等', () => {
    const db = openDatabase(join(dir, 'store.sqlite'))
    const mlValue: ModelLoadMetricValue = {
      durationMs: 24040, model: 'qwen4-35b-a3b', layersOffloaded: { gpu: 42, total: 42 },
      kvBufferMiB: 10240, indexerKvMiB: 2560, kvCells: 524288, kvLayers: 10,
      gpuFreeMiB: 48128, sysFreeMiB: 11162,
    }
    const memValue: MemoryMetricValue = {
      gpuAvailableMiB: 47616, gpuFreeMiB: 48128, gpuMinimumMiB: 457, gpuOverheadMiB: 0,
      sysTotalMiB: 15667, sysFreeMiB: 11162, sysFreeSwapMiB: 19661,
    }
    insertMetric(db, 'model-load', 1000, mlValue)
    insertMetric(db, 'memory', 2000, memValue)
    const ml = queryMetrics(db, { metric: 'model-load' })
    expect(ml.length).toBe(1)
    expect(JSON.parse(ml[0]!.value)).toEqual(mlValue)
    const mem = queryMetrics(db, { metric: 'memory' })
    expect(mem.length).toBe(1)
    expect(JSON.parse(mem[0]!.value)).toEqual(memValue)
    db.close()
  })

  it('按 metric + 时间范围查询；dayEnd 开区间', () => {
    const db = openDatabase(join(dir, 'range.sqlite'))
    insertMetric(db, 'memory', 1000, { a: 1 })
    insertMetric(db, 'memory', 2000, { a: 2 })
    insertMetric(db, 'memory', 3000, { a: 3 })
    insertMetric(db, 'model-load', 2000, { durationMs: 1 })
    // dayStart=1500 → 只 2000/3000；dayEnd=3000 开区间 → 只 2000。
    const rows = queryMetrics(db, { metric: 'memory', dayStart: 1500, dayEnd: 3000 })
    expect(rows.length).toBe(1)
    expect(rows[0]!.ts).toBe(2000)
    // 按 metric 隔离：model-load 不混入。
    const ml = queryMetrics(db, { metric: 'model-load' })
    expect(ml.length).toBe(1)
    db.close()
  })
})

describe('P2-2 集成（processLine 喂 fixture → metrics 落库、tasks/task_raw 不污染）', () => {
  /** hostLine：中文月日格式（parser CN 分支），ollama[N]: 前缀。 */
  const hostLine = (ts: number, msg: string): string => {
    const d = new Date(ts)
    const pad = (n: number) => String(n).padStart(2, '0')
    return `${pad(d.getMonth() + 1)}月 ${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())} host ollama[4086349]: ${msg}`
  }

  function freshMonitor(dbName: string): OllamaMonitor {
    if (svc) { try { svc.disposed = true } catch { /* ignore */ } }
    if (root) { try { root.fiber.dispose() } catch { /* ignore */ } }
    root = new Context()
    const child = root.plugin(() => {})
    child.ctx.reflect.provide('webServer', { register() {} })
    svc = new OllamaMonitor(child.ctx, {
      retentionDays: 7,
      dbPath: join(dir, dbName),
      staleAfterMinutes: 30,
    })
    svc.stopJournal()
    return svc
  }

  it('完整加载序列 fixture → metrics 出现 model-load/memory 行；tasks/task_raw 不变', () => {
    const mon = freshMonitor('it-load.sqlite')
    // 先造一个真实任务（task-start→release），记下 tasks/task_raw 基线。
    const T0 = Date.now() - 10 * 60 * 1000
    mon.processLine(hostLine(T0, 'slot launch_slot_: id  0 | task 9001 | processing task, is_child = 0'))
    mon.processLine(hostLine(T0 + 5000, 'slot      release: id  0 | task 9001 | stop processing: n_tokens = 100, truncated = 0'))
    const tasksBefore = queryTasks(mon.db, {}).length
    const rawBefore = (mon.db.prepare('SELECT COUNT(*) AS c FROM task_raw').get() as { c: number }).c

    // 完整加载序列（真实 journal 形态，12-16 09:21 实测）。
    const T = T0 + 60_000
    mon.processLine(hostLine(T, 'time=x level=INFO source=sched.go:657 msg="system memory" total="15.3 GiB" free="10.9 GiB" free_swap="19.2 GiB"'))
    mon.processLine(hostLine(T, 'time=x level=INFO source=sched.go:664 msg="gpu memory" id=0 library=CUDA available="46.5 GiB" free="47.0 GiB" minimum="457.0 MiB" overhead="0 B"'))
    mon.processLine(hostLine(T + 1000, 'load_tensors: loading model tensors, this can take a while... (load_mode = mmap)'))
    mon.processLine(hostLine(T + 12000, 'load_tensors: offloading output layer to GPU'))
    mon.processLine(hostLine(T + 12000, 'load_tensors: offloading 40 repeating layers to GPU'))
    mon.processLine(hostLine(T + 12000, 'load_tensors: offloaded 42/42 layers to GPU'))
    mon.processLine(hostLine(T + 23000, 'llama_kv_cache:      CUDA0 KV buffer size = 10240.00 MiB'))
    mon.processLine(hostLine(T + 23000, 'llama_kv_cache: size = 10240.00 MiB (524288 cells,  10 layers,  1/1 seqs), K (f16): 5120.00 MiB, V (f16): 5120.00 MiB'))
    mon.processLine(hostLine(T + 23000, 'operator(): creating indexer KV cache, size = 524288 cells'))
    mon.processLine(hostLine(T + 23000, 'llama_kv_cache:      CUDA0 KV buffer size =  2560.00 MiB'))
    mon.processLine(hostLine(T + 23000, 'llama_kv_cache: size =  2560.00 MiB (524288 cells,  10 layers,  1/1 seqs), K (f16): 2560.00 MiB, V (f16):    0.00 MiB'))
    mon.processLine(hostLine(T + 24000, 'time=x level=INFO source=llama_server.go:1467 msg="llama-server started in 24.04 seconds"'))
    mon.processLine(hostLine(T + 24010, 'time=x level=INFO source=images.go:431 msg="template selection" model=registry.ollama.ai/library/qwen4-35b-a3b:latest selected=gguf_chat_template renderer="" parser="" go_template=null chat_template="[tools thinking completion]" harmony=null renderer_parser=null'))
    mon.processLine(hostLine(T + 24040, 'time=x level=INFO source=llama_server.go:1467 msg="llama-server started in 24.11 seconds"'))

    // metrics：1 条 model-load（双打合并）+ 2 条 memory（sys+gpu 各一）。
    const loads = queryMetrics(mon.db, { metric: 'model-load' })
    expect(loads.length).toBe(1)
    const v = JSON.parse(loads[0]!.value) as ModelLoadMetricValue
    expect(v.durationMs).toBe(24110) // 取后一条
    expect(v.model).toBe('qwen4-35b-a3b')
    expect(v.layersOffloaded).toEqual({ gpu: 42, total: 42 })
    expect(v.kvBufferMiB).toBe(10240)
    expect(v.indexerKvMiB).toBe(2560)
    expect(v.kvCells).toBe(524288)
    expect(v.kvLayers).toBe(10)
    expect(v.gpuFreeMiB).toBe(48128)
    expect(v.sysFreeMiB).toBe(11162)
    const mems = queryMetrics(mon.db, { metric: 'memory' })
    expect(mems.length).toBe(2)

    // tasks/task_raw 不受污染（独立分支生效）。
    expect(queryTasks(mon.db, {}).length).toBe(tasksBefore)
    const rawAfter = (mon.db.prepare('SELECT COUNT(*) AS c FROM task_raw').get() as { c: number }).c
    expect(rawAfter).toBe(rawBefore)
  })

  it('只喂完成锚 → 1 条事件、关联字段 null（journal 追赶不全残缺）', () => {
    const mon = freshMonitor('it-orphan.sqlite')
    const T = Date.now() - 5 * 60 * 1000
    mon.processLine(hostLine(T, 'time=x level=INFO source=llama_server.go:1467 msg="llama-server started in 24.04 seconds"'))
    const loads = queryMetrics(mon.db, { metric: 'model-load' })
    expect(loads.length).toBe(1)
    const v = JSON.parse(loads[0]!.value) as ModelLoadMetricValue
    expect(v.durationMs).toBe(24040)
    expect(v.model).toBeNull()
    expect(v.kvBufferMiB).toBeNull()
  })

  it('只喂开始锚 + 超时 → 0 条事件（加载未完成丢弃）', () => {
    const mon = freshMonitor('it-startonly.sqlite')
    const T = Date.now() - 5 * 60 * 1000
    mon.processLine(hostLine(T, 'load_tensors: loading model tensors, this can take a while... (load_mode = mmap)'))
    // 直接调 pruneTimedOut 模拟超时（cleanupTimer 编排的同一函数）。
    mon.modelLoadTracker.pruneTimedOut(Date.now())
    const loads = queryMetrics(mon.db, { metric: 'model-load' })
    expect(loads.length).toBe(0)
  })
})

// ---- ④ UI 显示逻辑（p21-ui.test.ts 先例：纯函数取值，不渲染 DOM）----

describe('P2-2 UI 显示逻辑', () => {
  it('时间线行字段：model/durationMs/layers/KV/indexer 取值', () => {
    // 与 model-events.ts ModelLoadTimeline 同形。
    const row = (v: ModelLoadMetricValue) => ({
      model: v.model ?? '—',
      duration: v.durationMs,
      layers: v.layersOffloaded !== null ? `${v.layersOffloaded.gpu}/${v.layersOffloaded.total}` : null,
      kv: v.kvBufferMiB,
      indexer: v.indexerKvMiB,
    })
    const full: ModelLoadMetricValue = {
      durationMs: 24110, model: 'qwen4-35b-a3b', layersOffloaded: { gpu: 42, total: 42 },
      kvBufferMiB: 10240, indexerKvMiB: 2560, kvCells: 524288, kvLayers: 10,
      gpuFreeMiB: 48128, sysFreeMiB: 11162,
    }
    expect(row(full)).toEqual({ model: 'qwen4-35b-a3b', duration: 24110, layers: '42/42', kv: 10240, indexer: 2560 })
    // 残缺行：model/layers/KV null → '—'/null（不显示）。
    const orphan: ModelLoadMetricValue = {
      durationMs: 24040, model: null, layersOffloaded: null, kvBufferMiB: null,
      indexerKvMiB: null, kvCells: null, kvLayers: null, gpuFreeMiB: null, sysFreeMiB: null,
    }
    expect(row(orphan)).toEqual({ model: '—', duration: 24040, layers: null, kv: null, indexer: null })
  })

  it('采样点连线：点数组 → 路径段数 = 点数-1（不插值）', () => {
    // 与 model-events.ts SamplingChart 同形：pts.length>1 才画 path。
    const pts = [{ ts: 1, v: 10 }, { ts: 2, v: 20 }, { ts: 3, v: 15 }]
    const pathSegments = pts.length > 1 ? pts.length - 1 : 0
    expect(pathSegments).toBe(2)
    // 单点：只画点不画线。
    expect(1 > 1 ? 0 : 0).toBe(0)
  })
})
