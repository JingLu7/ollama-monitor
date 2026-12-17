// GPU 采集模块单测（2026-12-16）：dmon 行解析、query-gpu 解析、
// gpu_samples 表增删查、/gpu 与 /gpu/history 路由。
// 测试数据卫生：不真启动 nvidia-smi（spawn 工厂注入假进程）；
// SQLite 用临时文件库，不碰生产库。
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { openDatabase, insertGpuSample, queryGpuSamples, deleteOldGpuSamples } from '../src/store.ts'
import { parseDmonLine, parseDmonHeader, parseQueryGpuOutput } from '../src/host/gpu.ts'
import { dispatchRoute, type RouteDeps } from '../src/host/routes.ts'

let dir = ''
let db: DatabaseSync | null = null

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'om-gpu-'))
  db = openDatabase(join(dir, 'test.sqlite'))
})

afterAll(() => {
  if (db) { try { db.close() } catch { /* ignore */ } }
  if (dir) { try { rmSync(dir, { recursive: true, force: true }) } catch { /* ignore */ } }
})

describe('dmon 行解析（parseDmonLine）', () => {
  it('正常行解析出全部字段', () => {
    // `-s pum` 实测列序（无 -o T）：gpu pwr gtemp mtemp sm mem enc dec jpg ofa fb bar1 ccpm
    const line = '    0    197     49      -     67     37      0      0      0      0  36101      6      0'
    const s = parseDmonLine(line, 1000)
    expect(s).not.toBeNull()
    expect(s!.gpu).toBe(0)
    expect(s!.pwr).toBe(197)
    expect(s!.temp).toBe(49)
    expect(s!.sm).toBe(67)
    expect(s!.mem).toBe(37)
    expect(s!.fb).toBe(36101)
  })

  it("'-' 占位（mtemp）不影响其它字段", () => {
    const line = '    0    188     49      -     15      8      0      0      0      0  36101      6      0'
    const s = parseDmonLine(line, 1000)
    expect(s).not.toBeNull()
    expect(s!.gpu).toBe(0)
    expect(s!.pwr).toBe(188)
    expect(s!.fb).toBe(36101)
  })

  it('表头行（# 开头）返回 null', () => {
    expect(parseDmonLine('# gpu    pwr  gtemp', 1000)).toBeNull()
    expect(parseDmonLine('# Idx      W      C', 1000)).toBeNull()
  })

  it('空行返回 null', () => {
    expect(parseDmonLine('', 1000)).toBeNull()
    expect(parseDmonLine('   ', 1000)).toBeNull()
  })

  it('列不足的畸形行返回 null', () => {
    expect(parseDmonLine('0', 1000)).toBeNull()
  })

  it('带 colMap 时按列名取值（列集变化安全）', () => {
    // 模拟 `-s pu` 子集：列序 gpu pwr gtemp mtemp sm mem（无 fb 列）。
    // 旧硬编码索引会取错列；colMap 按列名取，fb 缺失 → null。
    const header = '# gpu    pwr  gtemp  mtemp     sm    mem'
    const colMap = parseDmonHeader(header)!
    const line = '    0    150     45      -     60     30'
    const s = parseDmonLine(line, 1000, colMap)
    expect(s).not.toBeNull()
    expect(s!.gpu).toBe(0)
    expect(s!.pwr).toBe(150)
    expect(s!.temp).toBe(45)
    expect(s!.sm).toBe(60)
    expect(s!.mem).toBe(30)
    expect(s!.fb).toBeNull() // 列集里没有 fb
  })

  it('无 colMap 时回退默认 -s pum 列序', () => {
    const line = '    0    197     49      -     67     37      0      0      0      0  36101      6      0'
    const s = parseDmonLine(line, 1000)
    expect(s).not.toBeNull()
    expect(s!.fb).toBe(36101)
  })
})

describe('dmon 表头解析（parseDmonHeader）', () => {
  it('解析 -s pum 表头为列名→索引映射', () => {
    const header = '# gpu    pwr  gtemp  mtemp     sm    mem    enc    dec    jpg    ofa     fb   bar1   ccpm'
    const map = parseDmonHeader(header)
    expect(map).not.toBeNull()
    expect(map!.get('gpu')).toBe(0)
    expect(map!.get('pwr')).toBe(1)
    expect(map!.get('gtemp')).toBe(2)
    expect(map!.get('sm')).toBe(4)
    expect(map!.get('mem')).toBe(5)
    expect(map!.get('fb')).toBe(10)
  })

  it('非表头行返回 null', () => {
    expect(parseDmonHeader('    0    197     49')).toBeNull()
    expect(parseDmonHeader('')).toBeNull()
  })
})

describe('query-gpu 输出解析（parseQueryGpuOutput）', () => {
  it('解析 CSV 输出为元数据数组', () => {
    const csv = '0, NVIDIA GeForce RTX 4090 D, 49140, 425.00\n'
    const metas = parseQueryGpuOutput(csv)
    expect(metas).toHaveLength(1)
    expect(metas[0]!.gpu).toBe(0)
    expect(metas[0]!.name).toBe('NVIDIA GeForce RTX 4090 D')
    expect(metas[0]!.memTotalMiB).toBe(49140)
    expect(metas[0]!.powerLimitW).toBe(425)
  })

  it('多卡解析', () => {
    const csv = '0, GPU-A, 8192, 300.00\n1, GPU-B, 16384, 350.00\n'
    const metas = parseQueryGpuOutput(csv)
    expect(metas).toHaveLength(2)
    expect(metas[1]!.name).toBe('GPU-B')
  })

  it('缺功率上限列时 powerLimitW 为 null', () => {
    const csv = '0, GPU-A, 8192\n'
    const metas = parseQueryGpuOutput(csv)
    expect(metas).toHaveLength(1)
    expect(metas[0]!.powerLimitW).toBeNull()
  })
})

describe('gpu_samples 表增删查', () => {
  it('插入后可按卡查询（时间升序）', () => {
    const baseTs = 1_700_000_000_000
    insertGpuSample(db!, { ts: baseTs + 2000, gpu: 0, pwr: 100, temp: 50, sm: 80, mem: 40, fb: 1000 })
    insertGpuSample(db!, { ts: baseTs + 1000, gpu: 0, pwr: 90, temp: 45, sm: 70, mem: 30, fb: 900 })
    const rows = queryGpuSamples(db!, 0, { dayStart: baseTs, dayEnd: baseTs + 10_000 })
    expect(rows).toHaveLength(2)
    // 时间升序
    expect(rows[0]!.ts).toBe(baseTs + 1000)
    expect(rows[1]!.ts).toBe(baseTs + 2000)
  })

  it('limit 截断取最新（DESC 后 reverse）', () => {
    const baseTs = 1_800_000_000_000
    for (let i = 0; i < 5; i++) {
      insertGpuSample(db!, { ts: baseTs + i * 1000, gpu: 1, pwr: 100 + i, temp: 50, sm: 80, mem: 40, fb: 1000 })
    }
    const rows = queryGpuSamples(db!, 1, { dayStart: baseTs, dayEnd: baseTs + 10_000, limit: 2 })
    expect(rows).toHaveLength(2)
    // limit 截断后 reverse → 取的是最新 2 条，升序
    expect(rows[0]!.ts).toBe(baseTs + 3000)
    expect(rows[1]!.ts).toBe(baseTs + 4000)
  })

  it('deleteOldGpuSamples 删除早于 cutoff 的行', () => {
    // deleteOldGpuSamples 是全表按 ts 删，共享库里其它测试插入的行也会删。
    // 用唯一 gpu 序号（99）+ 唯一时间窗隔离，只验证本用例插入的两行行为。
    const baseTs = Date.now() + 10 * 3600 * 1000
    insertGpuSample(db!, { ts: baseTs, gpu: 99, pwr: 100, temp: 50, sm: 80, mem: 40, fb: 1000 })
    insertGpuSample(db!, { ts: baseTs + 10_000, gpu: 99, pwr: 110, temp: 51, sm: 81, mem: 41, fb: 1001 })
    deleteOldGpuSamples(db!, baseTs + 5000)
    // 只查 gpu=99：cutoff 前的被删，cutoff 后的保留。
    const rows = queryGpuSamples(db!, 99, { dayStart: baseTs, dayEnd: baseTs + 100_000 })
    expect(rows).toHaveLength(1)
    expect(rows[0]!.ts).toBe(baseTs + 10_000)
  })
})

describe('/gpu 与 /gpu/history 路由', () => {
  function fakeRes() {
    const res = {
      statusCode: 0,
      headers: {} as Record<string, string>,
      body: '',
      writeHead(status: number, headers?: Record<string, string>) {
        this.statusCode = status
        if (headers) this.headers = headers
        return this
      },
      end(chunk?: string) { this.body = chunk ?? ''; return this },
    }
    return res
  }

  function makeDeps(): RouteDeps {
    return {
      db: db!,
      busy: false,
      retentionMs: 7 * 24 * 3600 * 1000,
      rowToTask: (row) => row,
      gpu: () => ({
        state: { status: 'following', lastSampleTs: 123, gapStartTs: null, gapEndTs: null, retryCount: 0 },
        latest: [{ gpu: 0, pwr: 191, temp: 40, sm: 85, mem: 49, fb: 36101, ts: 123 }],
        meta: [{ gpu: 0, name: 'RTX 4090 D', memTotalMiB: 49140, powerLimitW: 425 }],
      }),
    }
  }

  it('GET /gpu 返回快照', () => {
    const req = { url: '/api/ollama-monitor/gpu' } as never
    const res = fakeRes()
    dispatchRoute(req, res as never, makeDeps())
    expect(res.statusCode).toBe(200)
    const body = JSON.parse(res.body)
    expect(body.state.status).toBe('following')
    expect(body.latest).toHaveLength(1)
    expect(body.meta[0].name).toBe('RTX 4090 D')
  })

  it('GET /gpu/history 返回采样序列', () => {
    const baseTs = 2_000_000_000_000
    insertGpuSample(db!, { ts: baseTs, gpu: 0, pwr: 100, temp: 50, sm: 80, mem: 40, fb: 1000 })
    const req = { url: `/api/ollama-monitor/gpu/history?gpu=0&dayStart=${baseTs}&dayEnd=${baseTs + 10_000}` } as never
    const res = fakeRes()
    dispatchRoute(req, res as never, makeDeps())
    expect(res.statusCode).toBe(200)
    const body = JSON.parse(res.body)
    expect(body.gpu).toBe(0)
    expect(body.samples.length).toBeGreaterThanOrEqual(1)
  })

  it('GET /gpu/history 非法 gpu 参数回 400', () => {
    const req = { url: '/api/ollama-monitor/gpu/history?gpu=abc' } as never
    const res = fakeRes()
    dispatchRoute(req, res as never, makeDeps())
    expect(res.statusCode).toBe(400)
  })
})