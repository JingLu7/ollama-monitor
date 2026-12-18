// P1-5（11-task 阶段 1/4）异常事件清单测试：
// ① 三类事件各写一条 anomaly（truncated / swa-reprocess / http-5xx）；
// ② 无归属 5xx task_id=-1 + detail 记原始时长字符串；
// ③ 幂等：同一段日志喂两遍条数不变（含无归属 5xx 重放，验收 5）；
// ④ 清理后保留：deleteOldTasks 删任务后 anomalies 行存活（验收 6）；
// ⑤ store 层：insertAnomaly 幂等 / queryAnomalies+countAnomalies 同 WHERE /
//    type 过滤 / dayStart-dayEnd 开区间；
// ⑥ 阶段 2：GET /v1/anomalies 接口（验收 4 数据层）——结构符合《06》四.3、
//    total 同过滤、type 单值过滤、dayStart/dayEnd 开区间、limit clamp、
//    非法参数 400、旧路径 404（v1-only）；
// ⑦ issue #10 审查修复：API 输出 taskId 归一上游 id（queryAnomaliesWithUpstream
//    join 语义 + /v1/anomalies 归一 + 任务行被清理后回退实例 id）。
// 载体与 integration.test.ts 同构：mkdtemp 临时库 + HOME 隔离 + 假 webServer。
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { createServer } from 'node:http'
import type { Server } from 'node:http'
import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { OllamaMonitor, dispatchRoute } from '../src/host/service.ts'
import { insertAnomaly, queryAnomalies, queryAnomaliesWithUpstream, countAnomalies, deleteOldTasks, upsertTask, ANOMALY_TASK_ID_UNATTRIBUTED } from '../src/store.ts'
import type { DatabaseSync } from 'node:sqlite'

let dir = ''
let homeBackup: string | undefined

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'om-anom-'))
  homeBackup = process.env.HOME
  process.env.HOME = join(dir, 'fake-home')
})

afterAll(() => {
  if (homeBackup !== undefined) process.env.HOME = homeBackup
  if (dir) { try { rmSync(dir, { recursive: true, force: true }) } catch { /* ignore */ } }
})

// 真实 journal 行形态（与 parser 正则匹配）；时间用真实过去（卡 223 惯例，
// 防 startupReconcile 干扰）。
const T0 = (() => {
  const d = new Date()
  d.setHours(9, 0, 0, 0)
  return d.getTime()
})()
const hostLine = (ts: number, msg: string): string => {
  const d = new Date(ts)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${pad(d.getMonth() + 1)}月 ${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())} host ollama[4086349]: ${msg}`
}

function freshMonitor(name: string): { svc: OllamaMonitor; root: Context } {
  const root = new Context()
  const child = root.plugin(() => {})
  child.ctx.reflect.provide('webServer', { register() {} })
  const svc = new OllamaMonitor(child.ctx, {
    retentionDays: 7,
    dbPath: join(dir, `${name}.sqlite`),
    staleAfterMinutes: 30,
  })
  svc.stopJournal()
  return { svc, root }
}

describe('阶段 1：三类事件写入 anomalies', () => {
  it('验收 1：truncated / swa-reprocess / http-5xx 各一条，type 正确', () => {
    const { svc, root } = freshMonitor('three-types')
    try {
      // http-5xx：GIN 500 先于所有任务事件到达（候选集空、无归属）。
      svc.processLine(hostLine(T0 - 5000, '[GIN] 2026-12-15 - 08:59:55 | 500 |    2m0s | 192.0.2.100 | POST     "/v1/chat/completions"'))
      // truncated：task-start → release truncated=1
      svc.processLine(hostLine(T0, 'slot launch_slot_: id  0 | task 8001 | processing task, is_child = 0'))
      svc.processLine(hostLine(T0 + 1000, 'slot      release: id  0 | task 8001 | stop processing: n_tokens = 500, truncated = 1'))
      // swa-reprocess：cache-miss（forcing full prompt re-processing）
      svc.processLine(hostLine(T0 + 2000, 'slot   operator(): id  0 | task 8002 | forcing full prompt re-processing due to lack of cache data'))

      const rows = queryAnomalies(svc.db, {})
      expect(rows.length).toBe(3)
      const byType = new Map(rows.map(r => [r.type, r]))
      expect(byType.get('truncated')?.task_id).toBe(8001)
      expect(byType.get('swa-reprocess')?.task_id).toBe(8002)
      const g5xx = byType.get('http-5xx')
      expect(g5xx?.task_id).toBe(ANOMALY_TASK_ID_UNATTRIBUTED)
      // detail 记原始时长字符串（2m0s，http_seconds 会因正则缺陷落 0）
      expect(g5xx?.detail).toContain('时长=2m0s')
      expect(g5xx?.detail).toContain('未关联任务')
    } finally {
      try { svc.disposed = true } catch { /* ignore */ }
      try { root.fiber.dispose() } catch { /* ignore */ }
    }
  })

  it('http-5xx 有归属：release 后 30s 候选窗内到达时挂该任务', () => {
    const { svc, root } = freshMonitor('attributed-5xx')
    try {
      svc.processLine(hostLine(T0, 'slot launch_slot_: id  0 | task 8010 | processing task, is_child = 0'))
      svc.processLine(hostLine(T0 + 1000, 'slot      release: id  0 | task 8010 | stop processing: n_tokens = 500, truncated = 0'))
      // GIN 500 在 release 后 1s 到达（候选集 30s 窗内，issue #12）→
      // 状态机匹配 8010，异常写入与 HTTP 字段共用同一匹配结果。
      svc.processLine(hostLine(T0 + 2000, '[GIN] 2026-12-15 - 09:00:05 | 502 |    1.5s | 192.0.2.101 | POST     "/v1/chat/completions"'))
      const rows = queryAnomalies(svc.db, { type: 'http-5xx' })
      expect(rows.length).toBe(1)
      expect(rows[0]!.task_id).toBe(8010)
      expect(rows[0]!.detail).not.toContain('未关联任务')
      expect(rows[0]!.detail).toContain('时长=1.5s')
      // 匹配成功即消费：候选集清空，重复 GIN（journal 重放）不再二次归属
      // 到任务——落一条无归属哨兵行（-1 与归属行 task_id 不同、并存两行）。
      expect(svc.httpCandidates.size).toBe(0)
      svc.processLine(hostLine(T0 + 2000, '[GIN] 2026-12-15 - 09:00:05 | 502 |    1.5s | 192.0.2.101 | POST     "/v1/chat/completions"'))
      const rows2 = queryAnomalies(svc.db, { type: 'http-5xx' })
      expect(rows2.length).toBe(2)
      expect(rows2.some(r => r.task_id === 8010)).toBe(true)
      const replay = rows2.find(r => r.task_id === ANOMALY_TASK_ID_UNATTRIBUTED)
      expect(replay).toBeDefined()
      expect(replay!.detail).toContain('未关联任务')
    } finally {
      try { svc.disposed = true } catch { /* ignore */ }
      try { root.fiber.dispose() } catch { /* ignore */ }
    }
  })

  it('验收 5：同一段日志喂两遍 → 条数不变（幂等，含无归属 5xx 重放）', () => {
    const { svc, root } = freshMonitor('idempotent')
    try {
      // 无归属 5xx 重放（验收 5 核心）：候选集保持空 → 两次都落 -1，
      // 同 (task_id=-1, type, ts) 唯一索引去重不双计。
      const ginLine = hostLine(T0 - 5000, '[GIN] 2026-12-15 - 08:59:55 | 500 |    2m0s | 192.0.2.100 | POST     "/v1/chat/completions"')
      svc.processLine(ginLine)
      svc.processLine(ginLine)
      const unattr = queryAnomalies(svc.db, { type: 'http-5xx' })
      expect(unattr.length).toBe(1)
      expect(unattr[0]!.task_id).toBe(ANOMALY_TASK_ID_UNATTRIBUTED)
      expect(unattr[0]!.detail).toContain('未关联任务')
      // 混合日志重放：truncated/swa 幂等。本段不含 GIN 行（GIN 500 单独
      // 覆盖重放）——release/task-start/cache-miss 三类行重放各落同键，
      // 唯一索引去重条数不变（issue #12 后 GIN 归属走 release 候选集、
      // 匹配即消费，不再有"重放第二遍才匹配到任务"的非幂等行为）。
      const lines = [
        hostLine(T0, 'slot launch_slot_: id  0 | task 8020 | processing task, is_child = 0'),
        hostLine(T0 + 100, 'slot      release: id  0 | task 8020 | stop processing: n_tokens = 300, truncated = 1'),
        hostLine(T0 + 200, 'slot   operator(): id  0 | task 8021 | forcing full prompt re-processing due to lack of cache data'),
      ]
      for (const l of lines) svc.processLine(l)
      const first = countAnomalies(svc.db, {})
      for (const l of lines) svc.processLine(l)
      const second = countAnomalies(svc.db, {})
      expect(first).toBe(3) // 1 truncated + 1 swa + 1 无归属 5xx
      expect(second).toBe(first)
    } finally {
      try { svc.disposed = true } catch { /* ignore */ }
      try { root.fiber.dispose() } catch { /* ignore */ }
    }
  })

  it('验收 6：deleteOldTasks 删任务后 anomalies 行存活，无归属条目可展示', () => {
    const { svc, root } = freshMonitor('survive-cleanup')
    try {
      // GIN 500 放最前（unmatched 空 → 无归属 -1）
      svc.processLine(hostLine(T0 - 5000, '[GIN] 2026-12-15 - 08:59:55 | 500 |    1s | 192.0.2.100 | POST     "/v1/chat/completions"'))
      svc.processLine(hostLine(T0, 'slot launch_slot_: id  0 | task 8030 | processing task, is_child = 0'))
      svc.processLine(hostLine(T0 + 100, 'slot      release: id  0 | task 8030 | stop processing: n_tokens = 100, truncated = 1'))
      // 清理：删 T0 之前的所有任务（anomalies 无外键，应存活）
      const cutoff = T0 + 1000
      const removed = deleteOldTasks(svc.db, cutoff)
      expect(removed).toBeGreaterThanOrEqual(1)
      // tasks 表已空（8030 被删）
      const tasks = svc.db.prepare('SELECT COUNT(*) AS c FROM tasks').get() as { c: number }
      expect(tasks.c).toBe(0)
      // anomalies 存活：truncated 一条 + 无归属 5xx 一条
      const rows = queryAnomalies(svc.db, {})
      expect(rows.length).toBe(2)
      const unattr = rows.find(r => r.task_id === ANOMALY_TASK_ID_UNATTRIBUTED)
      expect(unattr).toBeDefined()
      expect(unattr!.detail).toContain('未关联任务')
    } finally {
      try { svc.disposed = true } catch { /* ignore */ }
      try { root.fiber.dispose() } catch { /* ignore */ }
    }
  })
})

describe('store 层：insertAnomaly / queryAnomalies / countAnomalies', () => {
  it('insertAnomaly 幂等：同 (task_id, type, ts) 重复插入不双计', () => {
    const { svc, root } = freshMonitor('store-idem')
    try {
      const a = { taskId: 9001, type: 'truncated' as const, ts: T0, detail: 'x' }
      insertAnomaly(svc.db, a)
      insertAnomaly(svc.db, a)
      insertAnomaly(svc.db, a)
      expect(countAnomalies(svc.db, {})).toBe(1)
    } finally {
      try { svc.disposed = true } catch { /* ignore */ }
      try { root.fiber.dispose() } catch { /* ignore */ }
    }
  })

  it('无归属哨兵 -1 幂等：两条同 (task_id=-1, type, ts) 不双计', () => {
    const { svc, root } = freshMonitor('store-sentinel')
    try {
      const a = { taskId: ANOMALY_TASK_ID_UNATTRIBUTED, type: 'http-5xx' as const, ts: T0, detail: 'y' }
      insertAnomaly(svc.db, a)
      insertAnomaly(svc.db, a)
      const rows = queryAnomalies(svc.db, {})
      expect(rows.length).toBe(1)
      expect(rows[0]!.task_id).toBe(-1)
    } finally {
      try { svc.disposed = true } catch { /* ignore */ }
      try { root.fiber.dispose() } catch { /* ignore */ }
    }
  })

  it('queryAnomalies 与 countAnomalies 同 WHERE 同源：type/dayStart/dayEnd 过滤一致', () => {
    const { svc, root } = freshMonitor('store-query')
    try {
      const db: DatabaseSync = svc.db
      insertAnomaly(db, { taskId: 1, type: 'truncated', ts: T0, detail: null })
      insertAnomaly(db, { taskId: 2, type: 'swa-reprocess', ts: T0 + 1000, detail: null })
      insertAnomaly(db, { taskId: ANOMALY_TASK_ID_UNATTRIBUTED, type: 'http-5xx', ts: T0 + 2000, detail: null })
      // 全量
      expect(queryAnomalies(db, {}).length).toBe(3)
      expect(countAnomalies(db, {})).toBe(3)
      // type 单值过滤
      expect(queryAnomalies(db, { type: 'truncated' }).length).toBe(1)
      expect(countAnomalies(db, { type: 'truncated' })).toBe(1)
      // dayStart（ts ≥）/ dayEnd（ts < 开区间）
      expect(queryAnomalies(db, { dayStart: T0 + 1000 }).length).toBe(2)
      expect(countAnomalies(db, { dayStart: T0 + 1000 })).toBe(2)
      expect(queryAnomalies(db, { dayEnd: T0 + 1000 }).length).toBe(1)
      expect(countAnomalies(db, { dayEnd: T0 + 1000 })).toBe(1)
      // 组合：type + dayStart
      expect(queryAnomalies(db, { type: 'http-5xx', dayStart: T0 + 1500 }).length).toBe(1)
      expect(countAnomalies(db, { type: 'http-5xx', dayStart: T0 + 1500 })).toBe(1)
      // ts 降序
      const rows = queryAnomalies(db, {})
      expect(rows[0]!.ts).toBe(T0 + 2000)
      expect(rows[2]!.ts).toBe(T0)
    } finally {
      try { svc.disposed = true } catch { /* ignore */ }
      try { root.fiber.dispose() } catch { /* ignore */ }
    }
  })
})

describe('阶段 2：GET /v1/anomalies 接口（验收 4 数据层）', () => {
  let server: Server | null = null
  let baseUrl = ''
  let anomSvc: OllamaMonitor | null = null
  let anomRoot: Context | null = null

  beforeAll(async () => {
    const { svc, root } = freshMonitor('route-anom')
    anomSvc = svc
    anomRoot = root
    // 冻结数据集：三类各一条 + 无归属一条
    insertAnomaly(svc.db, { taskId: 5001, type: 'truncated', ts: T0, detail: '输出被截断（truncated=1，n_tokens=100）' })
    insertAnomaly(svc.db, { taskId: 5002, type: 'swa-reprocess', ts: T0 + 1000, detail: 'SWA 全量重算' })
    insertAnomaly(svc.db, { taskId: ANOMALY_TASK_ID_UNATTRIBUTED, type: 'http-5xx', ts: T0 + 2000, detail: 'POST /v1/chat/completions 500 ip=192.0.2.100 时长=2m0s 未关联任务' })
    server = createServer((req, res) => dispatchRoute(req, res, {
      db: svc.db, busy: svc.busy, retentionMs: svc.retentionMs,
      rowToTask: (row) => svc.rowToTask(row),
    }))
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const addr = server.address()
    baseUrl = `http://127.0.0.1:${typeof addr === 'object' && addr !== null ? addr.port : 0}`
  })

  afterAll(() => {
    if (server) server.close()
    if (anomSvc) { try { anomSvc.disposed = true } catch { /* ignore */ } }
    if (anomRoot) { try { anomRoot.fiber.dispose() } catch { /* ignore */ } }
  })

  async function get(path: string) {
    const res = await fetch(baseUrl + path)
    const text = await res.text()
    let body: unknown = null
    try { body = text === '' ? null : JSON.parse(text) } catch { body = null }
    return { status: res.status, body }
  }

  it('验收 4：/v1/anomalies 结构符合《06》四.3（anomalies/total/timestamp + Anomaly 五字段）', async () => {
    const { status, body } = await get('/api/ollama-monitor/v1/anomalies')
    expect(status).toBe(200)
    const b = body as { anomalies: unknown[]; total: number; timestamp: number }
    expect(Array.isArray(b.anomalies)).toBe(true)
    expect(b.anomalies.length).toBe(3)
    expect(b.total).toBe(3)
    expect(typeof b.timestamp).toBe('number')
    // Anomaly 对象五字段（camelCase）+ unattributed 哨兵标记
    const a0 = b.anomalies[0] as Record<string, unknown>
    for (const k of ['id', 'taskId', 'type', 'ts', 'detail']) expect(k in a0).toBe(true)
    // ts 降序：最新一条（无归属 5xx）在前
    const first = b.anomalies[0] as { type: string; taskId: number; unattributed: boolean; detail: string }
    expect(first.type).toBe('http-5xx')
    expect(first.taskId).toBe(-1)
    expect(first.unattributed).toBe(true)
    expect(first.detail).toContain('未关联任务')
    expect(first.detail).toContain('时长=2m0s')
  })

  it('验收 2 数据层：total 与过滤条件一致（type/dayStart/dayEnd）', async () => {
    // type 单值过滤
    const t = await get('/api/ollama-monitor/v1/anomalies?type=truncated')
    const tb = t.body as { anomalies: unknown[]; total: number }
    expect(tb.total).toBe(1)
    expect(tb.anomalies.length).toBe(1)
    // dayStart（ts ≥）
    const ds = await get(`/api/ollama-monitor/v1/anomalies?dayStart=${T0 + 1000}`)
    const dsb = ds.body as { total: number }
    expect(dsb.total).toBe(2)
    // dayEnd（ts < 开区间）
    const de = await get(`/api/ollama-monitor/v1/anomalies?dayEnd=${T0 + 1000}`)
    const deb = de.body as { total: number }
    expect(deb.total).toBe(1)
    // 组合
    const mix = await get(`/api/ollama-monitor/v1/anomalies?type=http-5xx&dayStart=${T0 + 1500}`)
    const mixb = mix.body as { total: number; anomalies: { unattributed: boolean }[] }
    expect(mixb.total).toBe(1)
    expect(mixb.anomalies[0]!.unattributed).toBe(true)
  })

  it('limit 钳制与非法参数 400（v1 严格校验，与 /tasks 同口径）', async () => {
    // limit 超上限钳制到 1000（不报错）
    const clamp = await get('/api/ollama-monitor/v1/anomalies?limit=5000')
    expect(clamp.status).toBe(200)
    // limit 非整数/负/0 → 400
    for (const bad of ['limit=abc', 'limit=-1', 'limit=0', 'offset=abc', 'offset=-1', 'type=bogus', 'dayStart=abc', 'dayEnd=xyz']) {
      const r = await get(`/api/ollama-monitor/v1/anomalies?${bad}`)
      expect(r.status, bad).toBe(400)
      const rb = r.body as { error?: string }
      expect(typeof rb.error).toBe('string')
    }
  })

  it('旧路径 /anomalies 404（v1-only，新接口一律挂 v1）', async () => {
    const r = await get('/api/ollama-monitor/anomalies')
    expect(r.status).toBe(404)
  })
})

// ---- issue #10 审查修复：API 输出 taskId 归一上游 id ----

describe('issue #10：anomalies API taskId 归一上游 id', () => {
  it('queryAnomaliesWithUpstream：join 取 ollama_task_id；任务行被删后 upstream=null', () => {
    const { svc, root } = freshMonitor('upstream-join')
    try {
      const db: DatabaseSync = svc.db
      // 实例 7001 属上游 70（ollama_task_id=70）；实例 7002 属上游 71。
      upsertTask(db, { taskId: 7001, ollamaTaskId: 70, startTs: T0, endTs: T0 + 1000, status: 'completed', createdTs: T0, lastEventTs: T0 + 1000 })
      upsertTask(db, { taskId: 7002, ollamaTaskId: 71, startTs: T0, endTs: T0 + 1000, status: 'completed', createdTs: T0, lastEventTs: T0 + 1000 })
      insertAnomaly(db, { taskId: 7001, type: 'truncated', ts: T0 + 100, detail: null })
      insertAnomaly(db, { taskId: 7002, type: 'swa-reprocess', ts: T0 + 200, detail: null })
      insertAnomaly(db, { taskId: ANOMALY_TASK_ID_UNATTRIBUTED, type: 'http-5xx', ts: T0 + 300, detail: null })

      const rows = queryAnomaliesWithUpstream(db, {})
      expect(rows.length).toBe(3)
      const byInst = new Map(rows.map(r => [r.task_id, r]))
      expect(byInst.get(7001)!.upstream_task_id).toBe(70)
      expect(byInst.get(7002)!.upstream_task_id).toBe(71)
      // 无归属哨兵 -1：无任务行可 join → upstream=null（路由回退实例 id，
      // 但 -1 在 UI 置灰不可点，回退值不外显）。
      expect(byInst.get(ANOMALY_TASK_ID_UNATTRIBUTED)!.upstream_task_id).toBeNull()
      // 过滤条件与 queryAnomalies 同构（total 同源承诺）。
      expect(queryAnomaliesWithUpstream(db, { type: 'truncated' }).length).toBe(1)
      expect(queryAnomaliesWithUpstream(db, { dayStart: T0 + 150 }).length).toBe(2)
      expect(queryAnomaliesWithUpstream(db, { dayEnd: T0 + 150 }).length).toBe(1)

      // 任务行被保留期清理删除 → anomalies 行存活（《06》四.1 不加外键），
      // join 落 null（路由层回退输出实例 id）。
      deleteOldTasks(db, T0 + 2000)
      const after = queryAnomaliesWithUpstream(db, {})
      expect(after.length).toBe(3) // anomalies 行不因任务删除而消失
      const orphan = after.find(r => r.task_id === 7001)!
      expect(orphan.upstream_task_id).toBeNull()
    } finally {
      try { svc.disposed = true } catch { /* ignore */ }
      try { root.fiber.dispose() } catch { /* ignore */ }
    }
  })

  it('GET /v1/anomalies：存储存实例 id、API 输出归一上游 id', async () => {
    const { svc, root } = freshMonitor('upstream-route')
    let server: Server | null = null
    try {
      // 实例 8001（上游 80）与实例 8002（上游 81）各一条 truncated。
      upsertTask(svc.db, { taskId: 8001, ollamaTaskId: 80, startTs: T0, endTs: T0 + 1000, status: 'completed', createdTs: T0, lastEventTs: T0 + 1000 })
      upsertTask(svc.db, { taskId: 8002, ollamaTaskId: 81, startTs: T0, endTs: T0 + 1000, status: 'completed', createdTs: T0, lastEventTs: T0 + 1000 })
      insertAnomaly(svc.db, { taskId: 8001, type: 'truncated', ts: T0 + 100, detail: 'd1' })
      insertAnomaly(svc.db, { taskId: 8002, type: 'truncated', ts: T0 + 200, detail: 'd2' })
      // 存储层原样行：task_id 仍是实例 id（store 层语义不变）。
      const rawRows = queryAnomalies(svc.db, { type: 'truncated' })
      expect(rawRows.map(r => r.task_id).sort()).toEqual([8001, 8002])

      server = createServer((req, res) => dispatchRoute(req, res, {
        db: svc.db, busy: svc.busy, retentionMs: svc.retentionMs,
        rowToTask: (row) => svc.rowToTask(row),
      }))
      server.listen(0, '127.0.0.1')
      await once(server, 'listening')
      const addr = server.address()
      const port = typeof addr === 'object' && addr !== null ? addr.port : 0
      const res = await fetch(`http://127.0.0.1:${port}/api/ollama-monitor/v1/anomalies?type=truncated`)
      expect(res.status).toBe(200)
      const body = await res.json() as { anomalies: { taskId: number; detail: string | null }[]; total: number }
      // API 输出 taskId = 上游 id（80/81），不是实例 id（8001/8002）——
      // 与 SSE/Task 对象同口径（《06》taskId 语义加注）。
      expect(body.anomalies.map(a => a.taskId).sort()).toEqual([80, 81])
      expect(body.total).toBe(2)
    } finally {
      if (server) server.close()
      try { svc.disposed = true } catch { /* ignore */ }
      try { root.fiber.dispose() } catch { /* ignore */ }
    }
  })
})
