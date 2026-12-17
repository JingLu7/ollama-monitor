/**
 * NVIDIA 显卡持续采集（2026-12-16 新增，仿 JournalFollower 架构）。
 *
 * 数据源：`nvidia-smi dmon -s pucmf -d <interval> -o T`（T=trailer 模式，
 * 表头后每行带 GPU 序号，重启/多卡不串号）。每秒一行，字段：
 *   gpu pwr gtemp mtemp sm mem enc dec fb bar1 mclk pclk（-s 子集）
 * 另有启动时一次 `--query-gpu` 拿卡名/显存总量/功率上限（静态元数据，
 * dmon 不提供）。
 *
 * 与 journal.ts 同构的点：spawn 工厂注入（测试不真启动）、close 重连
 * （指数退避 + disposed 守卫）、stop 收口定时器。
 * 不同的点：dmon 是周期产出不是事件流，无 --since 锚点、无断档补拉
 * （历史就是采样序列，断一段少一段，不补）。
 *
 * 落库：gpu_samples 表（ts/gpu/pwr/temp/sm/mem/fb），由 service 注入的
 * onSample 回调消费；内存镜像 latest（每卡最新一条）供 /gpu 路由即时读。
 */
import { spawn } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'

/** 单卡一条采样（dmon 一行解析结果）。 */
export interface GpuSample {
  /** 采样墙钟（ms）。 */
  ts: number
  /** GPU 序号（dmon 首列）。 */
  gpu: number
  /** 功率（W）。 */
  pwr: number | null
  /** GPU 温度（°C）。 */
  temp: number | null
  /** SM 利用率（%）。 */
  sm: number | null
  /** 显存控制器利用率（%）。 */
  mem: number | null
  /** 帧缓冲已用（MiB）。 */
  fb: number | null
}

/** 单卡静态元数据（启动时 --query-gpu 一次）。 */
export interface GpuMeta {
  gpu: number
  name: string
  /** 显存总量（MiB）。 */
  memTotalMiB: number
  /** 功率上限（W）。 */
  powerLimitW: number | null
}

/** 采集状态快照（挂 /gpu 响应；client 警示条用，语义同 journal）。 */
export interface GpuState {
  status: 'following' | 'reconnecting' | 'down'
  /** 最后一条成功落库采样的墙钟（ms）。 */
  lastSampleTs: number | null
  /** 断档起点（进程 close 时刻墙钟）。 */
  gapStartTs: number | null
  /** 断档终点（恢复时刻；未恢复为 null）。 */
  gapEndTs: number | null
  /** 连续重连失败次数。 */
  retryCount: number
}

export type GpuSpawnFn = (args: string[], options: { stdio: [string, string, string] }) => ChildProcess

const RECONNECT_BASE_MS = 1000
const RECONNECT_MAX_MS = 60_000
const SPAWN_FAIL_FAST_MS = 500
const DOWN_RETRY_THRESHOLD = 5

/**
 * dmon 行解析（纯函数，测试直测）。表头以 # 开头跳过；空行跳过。
 *
 * 2026-12-16 下午修复：dmon 输出列集随 `-s` 子集动态变化（不是固定列序），
 * 旧实现按硬编码索引取值，换指标集就取错列（6h/24h 图异常的根因之一）。
 * 现改为**从表头行动态解析列名→索引映射**（`# gpu pwr gtemp ...`），
 * 数据行按映射取值；无表头时回退默认 `-s pum` 列序（兼容旧行为）。
 */
export function parseDmonLine(line: string, ts: number, colMap?: Map<string, number>): GpuSample | null {
  const trimmed = line.trim()
  if (trimmed === '' || trimmed.startsWith('#')) return null
  const cols = trimmed.split(/\s+/)
  if (cols.length < 2) return null
  const gpu = Number.parseInt(cols[0]!, 10)
  if (!Number.isInteger(gpu)) return null
  const num = (s: string | undefined): number | null => {
    if (s === undefined || s === '-' || s === '[N/A]' ||s === 'N/A') return null
    const n = Number.parseFloat(s)
    return Number.isFinite(n) ? n : null
  }
  // 有表头映射：按列名取；无映射：回退 `-s pum` 默认列序
  // （gpu pwr gtemp mtemp sm mem enc dec jpg ofa fb bar1 ccpm）。
  const get = (name: string, fallbackIdx: number): number | null => {
    const idx = colMap?.get(name) ?? fallbackIdx
    return num(cols[idx])
  }
  return {
    ts,
    gpu,
    pwr: get('pwr', 1),
    temp: get('gtemp', 2),
    sm: get('sm', 4),
    mem: get('mem', 5),
    fb: get('fb', 10),
  }
}

/**
 * 从 dmon 表头行解析列名→索引映射。表头形如：
 *   `# gpu    pwr  gtemp  mtemp     sm    mem    enc    dec    jpg    ofa     fb   bar1   ccpm`
 * 返回 Map（列名小写 → 列索引）；非表头行返回 null。
 * 注意 `#Time` 行（-o T 模式）第二个 token 是时间不是 gpu，调用方不应传
 * -o T（本项目已去掉），这里只按空白分割取 token。
 */
export function parseDmonHeader(line: string): Map<string, number> | null {
  const trimmed = line.trim()
  if (!trimmed.startsWith('#')) return null
  const tokens = trimmed.split(/\s+/).filter(t => t !== '#')
  if (tokens.length < 2) return null
  // 第一列必须是 gpu（Idx 行是单位说明行 `# Idx W C ...`，其首 token 非 gpu，
  // 会被下面的映射覆盖成无意义项，但数据行只按数据表头查询，不受影响；
  // 为稳妥取首张含 'gpu' 的表头）。
  const map = new Map<string, number>()
  tokens.forEach((t, i) => { if (!map.has(t.toLowerCase())) map.set(t.toLowerCase(), i) })
  return map
}

/** --query-gpu 输出解析（纯函数，测试直测）。CSV，首行表头跳过。 */
export function parseQueryGpuOutput(csv: string): GpuMeta[] {
  const out: GpuMeta[] = []
  for (const line of csv.split('\n')) {
    const trimmed = line.trim()
    if (trimmed === '' || trimmed.startsWith('#') || trimmed.startsWith('index')) continue
    // 列序：index, name, memory.total [MiB], power.limit
    const cols = trimmed.split(',').map(c => c.trim())
    if (cols.length < 3) continue
    const gpu = Number.parseInt(cols[0]!, 10)
    if (!Number.isInteger(gpu)) continue
    const memTotal = Number.parseInt(cols[2]!, 10)
    const pwrLimit = cols.length > 3 ? Number.parseFloat(cols[3]!) : NaN
    out.push({
      gpu,
      name: cols[1]!,
      memTotalMiB: Number.isFinite(memTotal) ? memTotal : 0,
      powerLimitW: Number.isFinite(pwrLimit) ? pwrLimit : null,
    })
  }
  return out
}

/**
 * dmon 跟随生命周期：host service 持有一个实例（this.gpu），
 * service 的路由/清理经此对象收口。
 */
export class GpuFollower {
  readonly state: GpuState = {
    status: 'following',
    lastSampleTs: null,
    gapStartTs: null,
    gapEndTs: null,
    retryCount: 0,
  }
  /** 每卡最新一条采样（/gpu 路由即时读；dmon 未产出时为 null）。 */
  readonly latest = new Map<number, GpuSample>()
  /** 每卡静态元数据（启动时 --query-gpu 填充）。 */
  readonly meta = new Map<number, GpuMeta>()
  /**
   * dmon 表头列名→索引映射（2026-12-16 下午修复：列集随 -s 子集动态变化，
   * 从实际表头解析，不再硬编码索引）。首行表头到达时填充。
   */
  private colMap: Map<string, number> | null = null
  /** spawn 工厂注入点（测试用）。生产恒 null → 默认 spawn('nvidia-smi', ...)。 */
  spawnGpu: GpuSpawnFn | null = null
  /** 采集间隔（秒）。 */
  readonly intervalSec: number
  proc: ChildProcess | null = null
  private buffer = ''
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null
  private spawnedAt: number | null = null

  private readonly deps: {
    /** 一条采样落库回调（service 注入：写 gpu_samples + 更新镜像）。 */
    onSample(sample: GpuSample): void
    /** 服务已 dispose。 */
    isDisposed(): boolean
  }

  constructor(deps: { onSample(sample: GpuSample): void; isDisposed(): boolean }, intervalSec = 1) {
    this.deps = deps
    this.intervalSec = intervalSec
  }

  /**
   * 启动采集：先一次性 --query-gpu 拿静态元数据（异步，不阻塞 dmon 启动），
   * 再 spawn dmon 持续跟随。
   */
  start(): void {
    this.queryMeta()
    this.startDmon()
  }

  /** 一次性查询静态元数据（卡名/显存总量/功率上限）。失败只打日志不阻断。 */
  private queryMeta(): void {
    const spawnFn = this.spawnGpu ?? ((a, o) => spawn('nvidia-smi', a, o as Parameters<typeof spawn>[2]))
    let proc: ChildProcess
    try {
      proc = spawnFn(['--query-gpu=index,name,memory.total,power.limit', '--format=csv,noheader,nounits'], { stdio: ['ignore', 'pipe', 'ignore'] })
    } catch (error) {
      console.error('ollama-monitor: gpu query failed:', error instanceof Error ? error.message : String(error))
      return
    }
    let out = ''
    proc.stdout?.setEncoding('utf8')
    proc.stdout?.on('data', (chunk: string) => { out += chunk })
    proc.on('close', () => {
      const metas = parseQueryGpuOutput(out)
      for (const m of metas) this.meta.set(m.gpu, m)
      if (metas.length > 0) console.log(`ollama-monitor: gpu meta loaded for ${metas.length} card(s)`)
    })
    proc.on('error', (error: Error) => {
      console.error('ollama-monitor: gpu query failed:', error?.message)
    })
  }

  /** spawn dmon 持续采集。重连也走这里。
   *  `-s pum`：功率+温度(p)、利用率(u)、FB 显存(m)。不加 -o T——加了会多
   *  一个 Time 列打乱列序（实测），解析器按无 Time 列的标准格式取索引。 */
  private startDmon(): void {
    const args = ['dmon', '-s', 'pum', '-d', String(this.intervalSec)]
    const spawnFn = this.spawnGpu ?? ((a, o) => spawn('nvidia-smi', a, o as Parameters<typeof spawn>[2]))
    this.spawnedAt = Date.now()
    try {
      this.proc = spawnFn(args, { stdio: ['ignore', 'pipe', 'ignore'] })
    } catch (error) {
      console.error('ollama-monitor: gpu dmon spawn failed:', error instanceof Error ? error.message : String(error))
      this.scheduleReconnect(1)
      return
    }
    this.proc.stdout!.setEncoding('utf8')
    this.proc.stdout!.on('data', (chunk: string) => {
      this.buffer += chunk
      const lines = this.buffer.split('\n')
      this.buffer = lines.pop() ?? ''
      let got = false
      for (const line of lines) {
        // 表头行（# 开头）：解析列名→索引映射（首行或列集变化时更新）。
        const trimmed = line.trim()
        if (trimmed.startsWith('#')) {
          const header = parseDmonHeader(line)
          if (header !== null && header.has('gpu')) this.colMap = header
          continue
        }
        const sample = parseDmonLine(line, Date.now(), this.colMap ?? undefined)
        if (sample === null) continue
        this.latest.set(sample.gpu, sample)
        this.deps.onSample(sample)
        got = true
      }
      if (got) this.markRecovered()
    })
    this.proc.on('error', (error: Error) => {
      // 同 journal：error 只打日志，重连统一走 close。
      console.error('ollama-monitor: gpu dmon failed:', error?.message)
    })
    this.proc.on('close', (code: number | null) => {
      this.handleClose(code)
    })
  }

  /** close 处理：dispose 路径不重连；其余进入重连（同 journal 语义）。 */
  private handleClose(code: number | null): void {
    if (this.deps.isDisposed()) return
    this.state.gapStartTs ??= Date.now()
    this.state.status = 'reconnecting'
    this.scheduleReconnect(code ?? 1)
  }

  /** 指数退避重连（1s/2s/4s/… 上限 60s，±20% 抖动；防风暴同 journal）。 */
  private scheduleReconnect(code: number): void {
    if (this.reconnectTimer !== null) clearTimeout(this.reconnectTimer)
    this.state.retryCount += 1
    if (this.state.retryCount >= DOWN_RETRY_THRESHOLD) this.state.status = 'down'
    const fastFail = this.spawnedAt !== null && Date.now() - this.spawnedAt < SPAWN_FAIL_FAST_MS && code !== 0
    let delay = Math.min(RECONNECT_BASE_MS * 2 ** (this.state.retryCount - 1), RECONNECT_MAX_MS)
    if (fastFail) delay = RECONNECT_MAX_MS
    delay = Math.round(delay * (0.8 + Math.random() * 0.4))
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null
      if (this.deps.isDisposed()) return
      this.startDmon()
    }, delay)
  }

  /** 重连成功结算（收到首行或稳定运行后；幂等）。 */
  markRecovered(): void {
    if (this.state.status === 'following' && this.state.gapStartTs === null) return
    this.state.status = 'following'
    this.state.gapEndTs = Date.now()
    this.state.gapStartTs = null
    this.state.retryCount = 0
  }

  /** 停止采集（dispose 收口：kill + 清定时器，防 dispose 后再 spawn）。 */
  stop(): void {
    if (this.proc !== null) {
      try { this.proc.kill() } catch { /* ignore */ }
      this.proc = null
    }
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer)
      this.reconnectTimer = null
    }
  }
}