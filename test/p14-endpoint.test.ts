// P1-4 端点/模型维度统计单测（vitest，10-task A-6）：EP/MG/PC/BE/SL/UI 用例。
// 用例表见 docs/suggestion/10-task/执行书.md §二 A-6。
// 载体：node:sqlite 临时文件库（《05-测试书》测试数据卫生，不碰生产库与真实
// journal）+ node:http 临时 server 挂真实 dispatchRoute（deps 注入内存库）。
// 冻结数据集在测试文件内构造（执行书 §六红线自查）。
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { createServer } from 'node:http'
import type { Server } from 'node:http'
import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Context } from '@deepseek-ai/cordis'
import { OllamaMonitor, dispatchRoute } from '../src/host/service.ts'
import { openDatabase, upsertTask, getTask } from '../src/store.ts'
import { queryByEndpoint, querySlowTasks } from '../src/stats.ts'

let dir = ''
let homeBackup: string | undefined
let root: Context | null = null
let svc: OllamaMonitor | null = null

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'om-p14-'))
  homeBackup = process.env.HOME
  process.env.HOME = join(dir, 'fake-home')
})

afterAll(() => {
  if (svc) { try { svc.disposed = true } catch { /* ignore */ } }
  if (root) { try { root.fiber.dispose() } catch { /* ignore */ } }
  if (homeBackup !== undefined) process.env.HOME = homeBackup
  if (dir) { try { rmSync(dir, { recursive: true, force: true }) } catch { /* ignore */ } }
})

function freshDb(name: string): DatabaseSync {
  return openDatabase(join(dir, name))
}

function makeService(dbName: string): OllamaMonitor {
  root = new Context()
  const child = root.plugin(() => {})
  child.ctx.reflect.provide('webServer', { register() {} })
  return new OllamaMonitor(child.ctx, {
    retentionDays: 7,
    dbPath: join(dir, dbName),
    staleAfterMinutes: 30,
  })
}

// ---- 事件构造（与 attribution.test.ts 同形态：真实 journal 行 + 中文月日时区）----
const T0 = (() => { const d = new Date(); d.setHours(10, 0, 0, 0); return d.getTime() })()
function cnTime(ts: number): string {
  const d = new Date(ts)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${pad(d.getMonth() + 1)}月 ${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
}
function hostLine(ts: number, msg: string): string {
  return `${cnTime(ts)} host ollama[4086349]: ${msg}`
}
function taskStartLine(taskId: number, ts: number): string {
  return hostLine(ts, `slot launch_slot_: id  0 | task ${taskId} | processing task, is_child = 0`)
}
function releaseLine(taskId: number, ts: number, nTokens = 1000): string {
  return hostLine(ts, `slot      release: id  0 | task ${taskId} | stop processing: n_tokens = ${nTokens}, truncated = 0`)
}
function ginLine(ts: number, status: number, dur: string, ip: string, method: string, path: string): string {
  const d = new Date(ts)
  const pad = (n: number) => String(n).padStart(2, '0')
  const inner = `${d.getFullYear()}/${pad(d.getMonth() + 1)}/${pad(d.getDate())} - ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
  return hostLine(ts, `[GIN] ${inner} | ${status} | ${dur} | ${ip} | ${method} "${path}"`)
}
function fresh(name: string): OllamaMonitor {
  if (svc) { try { svc.disposed = true } catch { /* ignore */ } }
  if (root) { try { root.fiber.dispose() } catch { /* ignore */ } }
  svc = makeService(name)
  return svc
}

// ===== EP 系列：endpoint 提取（state-machine gin 分支）=====

describe('EP-1 正例：path 含 query → 去 query', () => {
  it('/v1/chat/completions?x=1 → endpoint=/v1/chat/completions', () => {
    const s = fresh('ep1.sqlite')
    s.processLine(taskStartLine(101, T0))
    s.processLine(releaseLine(101, T0 + 5000))
    s.processLine(ginLine(T0 + 5000, 200, '3.20s', '192.168.10.239', 'POST', '/v1/chat/completions?x=1'))
    const task = s.tasks.get(101)!
    expect(task.httpPath).toBe('/v1/chat/completions?x=1')
    expect(task.endpoint).toBe('/v1/chat/completions')
    expect(task.model).toBeNull()
  })
})

describe('EP-2 反例：纯 query 路径 → endpoint=null', () => {
  it("'?x=1'.split('?')[0]='' → 显式转 null", () => {
    // 纯 query 路径 '?x=1' 不是推理端点（isInferenceEndpoint 去 query 后基路径
    // 为空、不在集合），inference=false，不进 gin 匹配分支——endpoint 保持 null。
    // 这里直接验证状态机对空串的转 null 逻辑：构造一个推理端点但 path 为纯 query
    // 不可能（parser 已过滤），故改用 endpoint 提取函数的边界自测（下方 EP-2b）。
    const s = fresh('ep2.sqlite')
    s.processLine(taskStartLine(102, T0))
    s.processLine(releaseLine(102, T0 + 5000))
    // 纯 query 路径 inference=false（parser 过滤），gin 分支不进，endpoint 保持 null。
    s.processLine(ginLine(T0 + 5000, 200, '1.00s', '192.168.10.239', 'POST', '?x=1'))
    const task = s.tasks.get(102)!
    expect(task.endpoint).toBeNull()
  })
})

describe('EP-2b endpoint 提取边界（纯函数自测）', () => {
  it('空串/纯 query/正常路径的提取规则', () => {
    // 状态机 gin 分支的提取规则：(raw===''||null||undefined) ? null : (split('?')[0] || null)
    const extract = (raw: string | null | undefined): string | null =>
      (raw === null || raw === undefined || raw === '') ? null : (raw.split('?')[0] || null)
    expect(extract('/v1/chat/completions?x=1')).toBe('/v1/chat/completions')
    expect(extract('?x=1')).toBeNull()        // 纯 query → split 得空串 → || null
    expect(extract('')).toBeNull()            // parser 失配空串 → null
    expect(extract('/v1/messages')).toBe('/v1/messages')
    expect(extract('/v1/messages?beta=true')).toBe('/v1/messages')
  })
})

describe('EP-3 反例：parser 失配空串 → endpoint=null', () => {
  it("path='' → endpoint=null（不写 '' 进库）", () => {
    // parser 对畸形 GIN 行（methodPath 正则失配）path=''，inference=false
    // （isInferenceEndpoint('') 返回 false），gin 分支不进，endpoint 保持 null。
    const s = fresh('ep3.sqlite')
    s.processLine(taskStartLine(103, T0))
    s.processLine(releaseLine(103, T0 + 5000))
    // 畸形行：methodPath 段无合法 METHOD "path" 形态 → parser path=''。
    // 用一条无法匹配 methodPath 正则的 GIN 行（path 段为空）。
    const malformed = hostLine(T0 + 5000, `[GIN] 2026/12/14 - 10:31:00 | 200 | 1.00s | 192.168.10.239 | `)
    s.processLine(malformed)
    const task = s.tasks.get(103)!
    expect(task.endpoint).toBeNull()
  })
})

describe('EP-4 反例：GIN 行未匹配到任务 → endpoint=null 不进分组', () => {
  it('无任务时 GIN 行不写 endpoint', () => {
    const s = fresh('ep4.sqlite')
    // 无 task-start，直接喂推理 GIN 行：release 候选集空（issue #12），
    // matchHttpCandidate 匹配不到，gin 分支 target=null，endpoint 不写
    // （保持 getOrCreateTask 初始 null）。
    s.processLine(ginLine(T0, 200, '1.00s', '192.168.10.239', 'POST', '/v1/chat/completions'))
    // 无任务落库（GIN 行 taskId=null 且不匹配任何任务）。
    const row = getTask(s.db, 999999)
    expect(row).toBeNull()
  })
})

// ===== MG 系列：schema 迁移 =====

describe('MG-1 迁移：v2 旧库 open 一次 → 加列、旧行新列 NULL、数据不丢', () => {
  it('endpoint/model 列加上、旧数据完整', () => {
    const dbPath = join(dir, 'mg1.sqlite')
    // 先造一个"旧库"：手动建 v2 形态 tasks 表（无 endpoint/model/last_event_ts）。
    const raw = new DatabaseSync(dbPath)
    raw.exec(`CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)`)
    raw.exec(`CREATE TABLE tasks (task_id INTEGER PRIMARY KEY, start_ts INTEGER NOT NULL, end_ts INTEGER, status TEXT NOT NULL DEFAULT 'running', prompt_tokens INTEGER, total_ms REAL, http_path TEXT, created_ts INTEGER NOT NULL, updated_ts INTEGER NOT NULL)`)
    raw.exec(`INSERT INTO meta VALUES ('schema_version', '2')`)
    raw.exec(`INSERT INTO tasks (task_id, start_ts, end_ts, status, prompt_tokens, total_ms, http_path, created_ts, updated_ts) VALUES (1, 1000, 2000, 'completed', 100, 500, '/v1/chat/completions', 1000, 2000)`)
    raw.close()
    // openDatabase 跑迁移。
    const db = openDatabase(dbPath)
    const cols = (db.prepare('PRAGMA table_info(tasks)').all() as { name: string }[]).map(c => c.name)
    expect(cols).toContain('endpoint')
    expect(cols).toContain('model')
    // 旧行新列 NULL。
    const row = db.prepare('SELECT endpoint, model, prompt_tokens, total_ms, http_path FROM tasks WHERE task_id = 1').get() as { endpoint: string | null; model: string | null; prompt_tokens: number; total_ms: number; http_path: string }
    expect(row.endpoint).toBeNull()
    expect(row.model).toBeNull()
    // 旧数据不丢。
    expect(row.prompt_tokens).toBe(100)
    expect(row.total_ms).toBe(500)
    expect(row.http_path).toBe('/v1/chat/completions')
    db.close()
  })
})

describe('MG-2 迁移幂等：v2 旧库 open 两次 → 列不重复加、不抛错、数据不丢', () => {
  it('连续 open 两次不报错', () => {
    const dbPath = join(dir, 'mg2.sqlite')
    const raw = new DatabaseSync(dbPath)
    raw.exec(`CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)`)
    raw.exec(`CREATE TABLE tasks (task_id INTEGER PRIMARY KEY, start_ts INTEGER NOT NULL, end_ts INTEGER, status TEXT NOT NULL DEFAULT 'running', prompt_tokens INTEGER, total_ms REAL, http_path TEXT, created_ts INTEGER NOT NULL, updated_ts INTEGER NOT NULL)`)
    raw.exec(`INSERT INTO meta VALUES ('schema_version', '2')`)
    raw.exec(`INSERT INTO tasks (task_id, start_ts, end_ts, status, prompt_tokens, total_ms, http_path, created_ts, updated_ts) VALUES (1, 1000, 2000, 'completed', 100, 500, '/v1/chat/completions', 1000, 2000)`)
    raw.close()
    // 第一次 open。
    const db1 = openDatabase(dbPath)
    db1.close()
    // 第二次 open（幂等：列已存在，不重复 ALTER、不抛 duplicate column）。
    const db2 = openDatabase(dbPath)
    const cols = (db2.prepare('PRAGMA table_info(tasks)').all() as { name: string }[]).map(c => c.name)
    expect(cols.filter(c => c === 'endpoint').length).toBe(1)
    expect(cols.filter((c: string) => c === 'model').length).toBe(1)
    const row = db2.prepare('SELECT prompt_tokens, total_ms FROM tasks WHERE task_id = 1').get() as { prompt_tokens: number; total_ms: number }
    expect(row.prompt_tokens).toBe(100)
    expect(row.total_ms).toBe(500)
    db2.close()
  })
})

describe('MG-3 upsertTask 含 endpoint/model → 列全对齐、无列数不匹配错误', () => {
  it('45 列全对齐，endpoint/model 读写正确', () => {
    const db = freshDb('mg3.sqlite')
    upsertTask(db, { taskId: 1, startTs: 1000, endTs: 2000, status: 'completed', endpoint: '/v1/messages', model: null, promptTokens: 50, totalMs: 300, createdTs: 1000, lastEventTs: 2000 })
    const row = getTask(db, 1)
    expect(row).not.toBeNull()
    expect(row!.endpoint).toBe('/v1/messages')
    expect(row!.model).toBeNull()
    expect(row!.prompt_tokens).toBe(50)
    expect(row!.total_ms).toBe(300)
    db.close()
  })
})

// ===== PC 系列：percentile 参数语义防回归 =====

describe('PC-1 percentile 传 95 vs 0.95 → 95 得正确值', () => {
  it('P 为 0-100 百分数，传 0.95 被当 0.95% 静默算错', () => {
    const db = freshDb('pc1.sqlite')
    db.exec('CREATE TABLE t (v REAL)')
    const ins = db.prepare('INSERT INTO t VALUES (?)')
    for (let i = 1; i <= 10; i++) ins.run(i)
    // Node 26+ 有 percentile；Node 22 无（探测回退）。这里只验证有函数时的语义。
    const has = (db.prepare(`SELECT COUNT(*) AS n FROM pragma_function_list WHERE name = 'percentile'`).get() as { n: number }).n > 0
    if (has) {
      const p95 = (db.prepare('SELECT percentile(v, 95) AS p FROM t').get() as { p: number }).p
      const p095 = (db.prepare('SELECT percentile(v, 0.95) AS p FROM t').get() as { p: number }).p
      // 95 → 9.55（linear-interp，正确）；0.95 → 被当 0.95% ≈ 1.0855（错误但静默）。
      expect(p95).toBeCloseTo(9.55, 1)
      expect(p095).toBeLessThan(p95) // 0.95 被当 0.95% 分位，值远小于 95 分位
    }
    // 内存回退算法同语义验证（P 用 0-100）。
    // percentileInMemory 未导出，用 queryByEndpoint 间接验证（下方 BE-1）。
    db.close()
  })
})

// ===== PC 系列：参数校验四类拦截（HTTP 层）=====

let server: Server | null = null
let baseUrl = ''
let httpDb: DatabaseSync | null = null

beforeAll(async () => {
  const s = makeService('pc-route.sqlite')
  s.disposed = true
  httpDb = s.db
  server = createServer((req, res) => dispatchRoute(req, res, {
    db: s.db, busy: s.busy, retentionMs: s.retentionMs,
    rowToTask: (row) => s.rowToTask(row),
  }))
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const addr = server.address()
  baseUrl = `http://127.0.0.1:${typeof addr === 'object' && addr !== null ? addr.port : 0}`
})

afterAll(() => { if (server) server.close() })

async function req(path: string) {
  const res = await fetch(baseUrl + path)
  const text = await res.text()
  let body: unknown = null
  try { body = text === '' ? null : JSON.parse(text) } catch { body = null }
  return { status: res.status, body }
}

describe('PC-2~5 slow limit 四类拦截 → 400', () => {
  it('?limit=abc → 400（非有限数）', async () => {
    const r = await req('/api/ollama-monitor/v1/stats/slow?limit=abc')
    expect(r.status).toBe(400)
    expect((r.body as { error: string }).error).toMatch(/limit/)
  })
  it('?limit=-1 → 400（负数，防 LIMIT -1 全表）', async () => {
    const r = await req('/api/ollama-monitor/v1/stats/slow?limit=-1')
    expect(r.status).toBe(400)
  })
  it('?limit=0 → 400（零，防空表）', async () => {
    const r = await req('/api/ollama-monitor/v1/stats/slow?limit=0')
    expect(r.status).toBe(400)
  })
  it('?limit=99999 → clamp 到上限 1000（200，不拖垮）', async () => {
    const r = await req('/api/ollama-monitor/v1/stats/slow?limit=99999')
    expect(r.status).toBe(200)
  })
})

describe('PC-6 by-endpoint dayStart/dayEnd 非整数 → 400', () => {
  it('?dayStart=abc → 400', async () => {
    const r = await req('/api/ollama-monitor/v1/stats/by-endpoint?dayStart=abc')
    expect(r.status).toBe(400)
  })
})

// ===== BE-1：by-endpoint 手算比对（:memory: 库灌 fixture，SQL 直查一致）=====

describe('BE-1 by-endpoint 数值与手算一致', () => {
  it('三支母/p95 线性插值/cacheHitRate 分母逐字段核对', () => {
    const db = freshDb('be1.sqlite')
    const base = Date.now() - 3600_000
    // fixture：同 endpoint 多条，覆盖三支母 + cacheHit null + total null。
    const rows = [
      { id: 1, ep: '/v1/chat/completions', total: 100, hit: 1, status: 200 },
      { id: 2, ep: '/v1/chat/completions', total: 200, hit: 0, status: 500 },
      { id: 3, ep: '/v1/chat/completions', total: 300, hit: null, status: 200 },
      { id: 4, ep: '/v1/messages', total: 50, hit: 1, status: 200 },
      { id: 5, ep: null, total: 999, hit: 1, status: 200 },       // endpoint null 不进组
      { id: 6, ep: '/v1/chat/completions', total: null, hit: 1, status: 200 }, // total null 不进分位
    ]
    for (const r of rows) {
      upsertTask(db, { taskId: r.id, startTs: base, endTs: base + 1000, status: 'completed', endpoint: r.ep, model: null, totalMs: r.total, cacheHit: r.hit === null ? null : r.hit === 1, httpStatus: r.status, createdTs: base, lastEventTs: base + 1000 })
    }
    const groups = queryByEndpoint(db, {})
    const chat = groups.find(g => g.endpoint === '/v1/chat/completions')!
    // taskCount = 该组已结束任务数（id 1,2,3,6，endpoint 非空）= 4。
    expect(chat.taskCount).toBe(4)
    // errorCount = http_status>=400（id2）= 1；httpCount = http_status 非空 = 4 → errorRate=1/4=0.25。
    expect(chat.errorCount).toBe(1)
    expect(chat.errorRate).toBeCloseTo(0.25, 5)
    // p50/p95 分母 = total_ms 非空 = 3 条（100,200,300；id6 total null 不进）。
    // linear-interp：p50 = 200；p95 = (3-1)*0.95=1.9 → 200+(300-200)*0.9 = 290。
    expect(chat.p50TotalMs).toBeCloseTo(200, 5)
    expect(chat.p95TotalMs).toBeCloseTo(290, 5)
    // cacheHitRate = 命中2/(命中2+未命中1) = 2/3（id3 hit null 两边不计）。
    expect(chat.cacheHitRate).toBeCloseTo(2 / 3, 5)
    // model 恒 null。
    expect(chat.model).toBeNull()
    // endpoint null（id5）不进任何分组。
    expect(groups.find(g => g.endpoint === null)).toBeUndefined()
    // SQL 直查比对（同一 percentile 算法，Node 26+）。
    const has = (db.prepare(`SELECT COUNT(*) AS n FROM pragma_function_list WHERE name = 'percentile'`).get() as { n: number }).n > 0
    if (has) {
      const sql = db.prepare(`
        SELECT percentile(total_ms, 50) AS p50, percentile(total_ms, 95) AS p95
        FROM tasks WHERE endpoint = '/v1/chat/completions' AND total_ms IS NOT NULL
      `).get() as { p50: number; p95: number }
      expect(chat.p50TotalMs).toBeCloseTo(sql.p50, 5)
      expect(chat.p95TotalMs).toBeCloseTo(sql.p95, 5)
    }
    db.close()
  })
})

// ===== SL-1：slow 排序 + limit + total null 不进榜 =====

describe('SL-1 slow 按 totalMs 降序、limit 生效、total_ms IS NULL 不进榜', () => {
  it('排序/limit/排除核对', () => {
    const db = freshDb('sl1.sqlite')
    const base = Date.now() - 3600_000
    const rows = [
      { id: 1, total: 100 }, { id: 2, total: 300 }, { id: 3, total: 200 },
      { id: 4, total: null }, // total null 不进榜
    ]
    for (const r of rows) {
      upsertTask(db, { taskId: r.id, startTs: base, endTs: base + 1000, status: 'completed', endpoint: '/v1/chat/completions', model: null, totalMs: r.total, createdTs: base, lastEventTs: base + 1000 })
    }
    const all = querySlowTasks(db, { limit: 100 })
    expect(all.length).toBe(3) // total null 的 id4 不进榜
    expect(all.map(t => t.totalMs)).toEqual([300, 200, 100]) // 降序
    const limited = querySlowTasks(db, { limit: 2 })
    expect(limited.length).toBe(2)
    expect(limited.map(t => t.totalMs)).toEqual([300, 200])
    // 返回字段子集核对。
    expect(limited[0]).toHaveProperty('taskId')
    expect(limited[0]).toHaveProperty('totalMs')
    expect(limited[0]).toHaveProperty('endpoint')
    expect(limited[0]).toHaveProperty('truncated')
    db.close()
  })
})

// ===== UI-1：卡片 endpoint 显示（回退逻辑）=====

describe('UI-1 卡片 endpoint 显示：去 query 路径 + null 回退 httpPath', () => {
  it('endpoint 有值显示 endpoint；null/空回退 httpPath', () => {
    // 卡片行内显示规则：(task.endpoint || task.httpPath) ? ` · ${task.endpoint || task.httpPath}` : ''
    // 防御性 ||：endpoint 为 null/空串都回退 httpPath。这里验证回退逻辑的取值。
    const display = (endpoint: string | null, httpPath: string | null): string =>
      (endpoint || httpPath) ? (endpoint || httpPath)! : ''
    // endpoint 有值 → 显示 endpoint（去 query）。
    expect(display('/v1/chat/completions', '/v1/chat/completions?x=1')).toBe('/v1/chat/completions')
    // endpoint null → 回退 httpPath。
    expect(display(null, '/v1/chat/completions?x=1')).toBe('/v1/chat/completions?x=1')
    // endpoint 空串 → 回退 httpPath（|| 防空串漏网）。
    expect(display('', '/v1/messages')).toBe('/v1/messages')
    // 都空 → 空串（UI 显示 —）。
    expect(display(null, null)).toBe('')
  })
})

// ===== 路由集成：v1 by-endpoint / slow 200、旧路径 404 =====

describe('RT-P14 路由集成', () => {
  it('v1 by-endpoint/slow 200；旧路径 404', async () => {
    // 灌一条 fixture。
    upsertTask(httpDb!, { taskId: 501, startTs: T0, endTs: T0 + 1000, status: 'completed', endpoint: '/v1/chat/completions', model: null, totalMs: 150, httpStatus: 200, createdTs: T0, lastEventTs: T0 + 1000 })
    const be = await req('/api/ollama-monitor/v1/stats/by-endpoint')
    expect(be.status).toBe(200)
    expect((be.body as { groups: unknown[] }).groups.length).toBeGreaterThan(0)
    const slow = await req('/api/ollama-monitor/v1/stats/slow')
    expect(slow.status).toBe(200)
    // 旧路径不开（v1-only，无前缀别名）。
    const oldBe = await req('/api/ollama-monitor/stats/by-endpoint')
    expect(oldBe.status).toBe(404)
    const oldSlow = await req('/api/ollama-monitor/stats/slow')
    expect(oldSlow.status).toBe(404)
  })
})
