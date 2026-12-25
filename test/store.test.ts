// store 层单测（vitest，07-task A-3）：DB-1~5、DB-7（《05-测试书》第二层；
// DB-6 跟 stats 走，见 stats.test.ts）。载体：vitest + node:sqlite mkdtemp
// 临时文件（测试数据卫生：禁碰 ~/.dsh/storages/ 生产库）。HOME 隔离手法沿用
// 03-task state-machine.test.js（migrateFromBak 读 $HOME/.dsh/storages/ 会污染
// 测试库，测试前 HOME 指空目录）。
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { openDatabase, upsertTask, queryTasks, countTasks, getTask, getRawLines, deleteOldTasks, deleteOldTasksReturningIds, deleteOldRaw, listExpiredTaskIds, insertRawLine, migrateFromBak, insertMetric, queryMetrics } from '../src/store.ts'

let dir = ''
let homeBackup: string | undefined

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'om-store-'))
  homeBackup = process.env.HOME
  process.env.HOME = join(dir, 'fake-home')
})

afterAll(() => {
  if (homeBackup !== undefined) process.env.HOME = homeBackup
  rmSync(dir, { recursive: true, force: true })
})

let dbPath = ''
function freshDb(name: string): DatabaseSync {
  dbPath = join(dir, name)
  return openDatabase(dbPath)
}

/** 造一条 completed 任务（end_ts 给定）。 */
function seedCompleted(db: DatabaseSync, taskId: number, startTs: number, endTs: number): void {
  upsertTask(db, { taskId, startTs, endTs, status: 'completed', createdTs: startTs, lastEventTs: endTs })
}

describe('DB-1 openDatabase 新建', () => {
  it('schema_version=6、四表齐全（meta/tasks/task_raw/metrics）', () => {
    const db = freshDb('db1.sqlite')
    const v = db.prepare("SELECT value FROM meta WHERE key='schema_version'").get() as { value: string } | undefined
    // issue #10：SCHEMA_VERSION 5→6（tasks 加 ollama_task_id/source_session 两列）。
    expect(v?.value).toBe('6')
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name IN ('meta','tasks','task_raw','metrics') ORDER BY name").all() as { name: string }[]
    expect(tables.map(t => t.name)).toEqual(['meta', 'metrics', 'task_raw', 'tasks'])
    db.close()
  })
})

describe('DB-2 upsertTask 两次', () => {
  it('COALESCE 语义：null 不覆盖已有值', () => {
    const db = freshDb('db2.sqlite')
    const t0 = Date.now()
    upsertTask(db, { taskId: 1, startTs: t0, status: 'running', promptTokens: 100, cacheHit: true, createdTs: t0 })
    // 第二次：promptTokens 传 null → 不覆盖（COALESCE）；cacheHit 传 false → 覆盖（非 null）。
    upsertTask(db, { taskId: 1, startTs: t0, status: 'running', promptTokens: null, cacheHit: false, createdTs: t0 })
    const row = getTask(db, 1)!
    expect(row.prompt_tokens).toBe(100)
    expect(row.cache_hit).toBe(0)
    // 非 COALESCE 列（start_ts/status/updated_ts）直接覆盖。
    upsertTask(db, { taskId: 1, startTs: t0 + 1000, status: 'completed', endTs: t0 + 2000, createdTs: t0 })
    const row2 = getTask(db, 1)!
    expect(row2.start_ts).toBe(t0 + 1000)
    expect(row2.status).toBe('completed')
    expect(row2.prompt_tokens).toBe(100)
    db.close()
  })
})

describe('DB-3 queryTasks 筛选', () => {
  it('dayStart/dayEnd/status 筛选正确（dayEnd 开区间）', () => {
    const db = freshDb('db3.sqlite')
    const base = Date.now() - 10 * 60 * 1000
    upsertTask(db, { taskId: 1, startTs: base, status: 'running', createdTs: base })
    upsertTask(db, { taskId: 2, startTs: base + 60_000, status: 'completed', endTs: base + 90_000, createdTs: base })
    upsertTask(db, { taskId: 3, startTs: base + 120_000, status: 'completed', endTs: base + 150_000, createdTs: base })
    // 全部 3 条。
    expect(queryTasks(db, {}).length).toBe(3)
    // status 过滤。
    expect(queryTasks(db, { status: 'completed' }).length).toBe(2)
    expect(queryTasks(db, { status: 'running' }).length).toBe(1)
    // dayStart/dayEnd 开区间（dayEnd 不含）。
    const mid = base + 60_000
    const inRange = queryTasks(db, { dayStart: mid, dayEnd: mid + 120_000 })
    expect(inRange.map(r => r.task_id)).toEqual([3, 2]) // start_ts DESC
    // dayEnd 恰等于 start_ts 的任务不含（开区间）。
    const edge = queryTasks(db, { dayStart: base, dayEnd: base + 60_000 })
    expect(edge.map(r => r.task_id)).toEqual([1])
    // limit/offset。
    expect(queryTasks(db, { limit: 1 }).length).toBe(1)
    expect(queryTasks(db, { limit: 2, offset: 1 }).map(r => r.task_id)).toEqual([2, 1])
    // countTasks 同 WHERE。
    expect(countTasks(db, { status: 'completed' })).toBe(2)
    expect(countTasks(db, { dayStart: mid })).toBe(2)
    db.close()
  })
})

describe('DB-4 deleteOldTasks', () => {
  it('过期任务删 tasks 行；task_raw 不级联（P1-6 改由 deleteOldRaw 按行 ts 清）；running 永不清', () => {
    const db = freshDb('db4.sqlite')
    const base = Date.now() - 60 * 60 * 1000
    seedCompleted(db, 1, base, base + 1000)
    seedCompleted(db, 2, base + 60_000, base + 61_000)
    insertRawLine(db, 1, base, 'line-a')
    insertRawLine(db, 2, base + 60_000, 'line-b')
    // 未过期（end_ts 晚于 cutoff）。
    expect(listExpiredTaskIds(db, base + 60_500)).toEqual([1])
    const deleted = deleteOldTasks(db, base + 60_500)
    expect(deleted).toBe(1)
    expect(getTask(db, 1)).toBeNull()
    expect(getTask(db, 2)).not.toBeNull()
    // P1-6：task_raw 不再级联删——任务 1 的行还在（等 deleteOldRaw 按行 ts 清）。
    expect(getRawLines(db, 1).length).toBe(1)
    expect(getRawLines(db, 2).length).toBe(1)
    // running 任务（end_ts NULL）永不清理。
    const base2 = Date.now() - 60 * 60 * 1000
    upsertTask(db, { taskId: 3, startTs: base2, status: 'running', createdTs: base2 })
    // 注意 cutoff 用 base + 60_500（任务 2 的 end_ts=base+61_000 已过期但
    // 已被第一次 deleteOldTasks 删除；此时仅剩任务 3 running，end_ts NULL）。
    expect(deleteOldTasks(db, base + 60_500)).toBe(0)
    expect(getTask(db, 3)).not.toBeNull()
    db.close()
  })
})

describe('DB-5 migrateFromBak', () => {
  it('合法 .bak 迁入；畸形文件跳过不炸', () => {
    const db = freshDb('db5.sqlite')
    const bakDir = join(dir, 'bak')
    mkdirSync(bakDir, { recursive: true })
    const base = Date.now() - 60 * 60 * 1000
    writeFileSync(join(bakDir, 'tasks.json'), JSON.stringify({
      record: {
        taskId: 500, startTs: base, endTs: base + 1000, promptTokens: 42,
        cacheHit: true, cacheNPast: 10, memoryMiB: 12.5,
      },
    }))
    // 畸形文件：JSON 解析炸 → 跳过。
    writeFileSync(join(bakDir, 'broken.json'), '{ not json')
    // 无 taskId → 跳过。
    writeFileSync(join(bakDir, 'noid.json'), JSON.stringify({ startTs: base }))
    const count = migrateFromBak(db, bakDir)
    expect(count).toBe(1)
    const row = getTask(db, 500)
    expect(row).not.toBeNull()
    expect(row!.prompt_tokens).toBe(42)
    expect(row!.status).toBe('completed')
    // v3 兜底：lastEventTs 用 startTs。
    expect(row!.last_event_ts).toBe(base)
    db.close()
  })
})

describe('DB-7 schema 迁移（v2 旧库自动加列）', () => {
  it('旧库文件（v2 无 last_event_ts）打开自动加列、数据不丢', () => {
    const dbPath7 = join(dir, 'db7.sqlite')
    // 手工造 v2 形态库：无 last_event_ts 列、无 meta 版本（模拟旧文件）。
    const raw = new DatabaseSync(dbPath7)
    raw.exec(`
      CREATE TABLE tasks (
        task_id INTEGER PRIMARY KEY,
        start_ts INTEGER NOT NULL,
        end_ts INTEGER,
        status TEXT NOT NULL DEFAULT 'running',
        prompt_tokens INTEGER,
        cache_hit INTEGER,
        cache_n_past INTEGER,
        cache_source TEXT,
        prefill_ms REAL,
        prefill_tokens INTEGER,
        prefill_ms_per_token REAL,
        prefill_tok_per_sec REAL,
        decode_ms REAL,
        decode_tokens INTEGER,
        decode_ms_per_token REAL,
        decode_tok_per_sec REAL,
        total_ms REAL,
        total_tokens INTEGER,
        truncated INTEGER,
        release_n_tokens INTEGER,
        live_gen INTEGER,
        live_tg REAL,
        http_status INTEGER,
        http_seconds REAL,
        http_ip TEXT,
        http_method TEXT,
        http_path TEXT,
        http_local INTEGER,
        memory_mib REAL,
        memory_checkpoints INTEGER,
        sampler_params TEXT,
        checkpoint_count INTEGER,
        checkpoint_size_mib REAL,
        graphs_reused INTEGER,
        graph_reallocs_same INTEGER,
        graph_reallocs_changed INTEGER,
        slot_id INTEGER,
        n_ctx_slot INTEGER,
        n_keep INTEGER,
        init_sampler_ms REAL,
        created_ts INTEGER NOT NULL,
        updated_ts INTEGER NOT NULL
      )
    `)
    raw.exec(`CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)`)
    raw.prepare('INSERT INTO tasks (task_id, start_ts, status, created_ts, updated_ts) VALUES (?, ?, ?, ?, ?)')
      .run(700, Date.now() - 60_000, 'running', Date.now() - 60_000, Date.now() - 60_000)
    raw.close()
    // openDatabase 打开 v2 库 → migrate 幂等加列 + 版本升 4（P1-6）。
    const db = openDatabase(dbPath7)
    const cols = db.prepare('PRAGMA table_info(tasks)').all() as { name: string }[]
    expect(cols.some(c => c.name === 'last_event_ts')).toBe(true)
    const row = getTask(db, 700)
    expect(row).not.toBeNull()
    expect(row!.status).toBe('running')
    expect(row!.last_event_ts).toBeNull() // 旧行无值，加载路径 rowToTask 用 start_ts 兜底
    const v = db.prepare("SELECT value FROM meta WHERE key='schema_version'").get() as { value: string }
    // issue #10：SCHEMA_VERSION 5→6，v2 旧库打开一次到位升 6。
    expect(v.value).toBe('6')
    // P2-1（13-task A-3）：v4→v5 三列（slot_reason/f_sim/f_keep）随同一次
    // migrate 落地（DB-7 具体化判据之一；连续打开两遍不重复加列见下）。
    expect(cols.some(c => c.name === 'slot_reason')).toBe(true)
    expect(cols.some(c => c.name === 'f_sim')).toBe(true)
    expect(cols.some(c => c.name === 'f_keep')).toBe(true)
    // 连续打开两次不报错、不重复加列。
    db.close()
    const db2 = openDatabase(dbPath7)
    const cols2 = db2.prepare('PRAGMA table_info(tasks)').all() as { name: string }[]
    expect(cols2.filter(c => c.name === 'last_event_ts').length).toBe(1)
    db2.close()
  })
})
// ===== P1-6（12-task）：metrics 表 / 分表清理 / 写入读取接口（执行书 §三验收）=====

describe('P1-6 验收 1：v3 旧库升 v4 → metrics 表 + 两条索引、旧数据不丢、幂等', () => {
  it('v3 库（有 tasks/task_raw 数据）open → metrics 表与索引存在、COUNT 前后一致、连开两遍不报错', () => {
    const dbPath = join(dir, 'p16-v3.sqlite')
    // 手工造 v3 形态库：meta/tasks/task_raw（无 metrics、无 idx_task_raw_ts）。
    const raw = new DatabaseSync(dbPath)
    raw.exec(`CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)`)
    raw.exec(`INSERT INTO meta VALUES ('schema_version', '3')`)
    raw.exec(`CREATE TABLE tasks (
      task_id INTEGER PRIMARY KEY, start_ts INTEGER NOT NULL, end_ts INTEGER,
      status TEXT NOT NULL DEFAULT 'running', prompt_tokens INTEGER, total_ms REAL,
      created_ts INTEGER NOT NULL, updated_ts INTEGER NOT NULL, last_event_ts INTEGER
    )`)
    raw.exec(`CREATE TABLE task_raw (
      id INTEGER PRIMARY KEY AUTOINCREMENT, task_id INTEGER NOT NULL,
      ts INTEGER NOT NULL, line TEXT NOT NULL
    )`)
    raw.exec(`INSERT INTO tasks (task_id, start_ts, end_ts, status, prompt_tokens, total_ms, created_ts, updated_ts, last_event_ts) VALUES (1, 1000, 2000, 'completed', 100, 500, 1000, 2000, 2000)`)
    raw.exec(`INSERT INTO task_raw (task_id, ts, line) VALUES (1, 1500, 'a line')`)
    raw.close()
    // 打开 → migrate 升 v4。
    const db = openDatabase(dbPath)
    // metrics 表 + 两条索引存在。
    const objs = db.prepare("SELECT name FROM sqlite_master WHERE type IN ('table','index') AND name IN ('metrics','idx_metrics_metric_ts','idx_task_raw_ts') ORDER BY name").all() as { name: string }[]
    expect(objs.map(o => o.name)).toEqual(['idx_metrics_metric_ts', 'idx_task_raw_ts', 'metrics'])
    // 旧数据不丢（迁移只加表加索引）。
    expect((db.prepare('SELECT COUNT(*) AS n FROM tasks').get() as { n: number }).n).toBe(1)
    expect((db.prepare('SELECT COUNT(*) AS n FROM task_raw').get() as { n: number }).n).toBe(1)
    const v = db.prepare("SELECT value FROM meta WHERE key='schema_version'").get() as { value: string }
    // issue #10：SCHEMA_VERSION 5→6；v3 旧库打开升 6（含 metrics 表 +
    // 三列 + 任务身份两列，迁移一次到位）。
    expect(v.value).toBe('6')
    // 连跑两遍（二次 open）不报错、数据不变（幂等）。
    db.close()
    const db2 = openDatabase(dbPath)
    expect((db2.prepare('SELECT COUNT(*) AS n FROM tasks').get() as { n: number }).n).toBe(1)
    expect((db2.prepare('SELECT COUNT(*) AS n FROM task_raw').get() as { n: number }).n).toBe(1)
    db2.close()
  })
})

describe('P1-6 验收 2a/2b：tasks 按 taskCutoff 删、task_raw 按行删除已过期且无关联未结束任务的原始日志（含孤儿行）', () => {
  it('已结束任务过期 raw 被删；running 任务 raw 不动；未过期 raw 不动', () => {
    const db = freshDb('p16-raw.sqlite')
    const base = Date.now() - 10 * 60 * 1000 // 10 分钟前
    // 已结束任务 1：raw 行很旧（过期）。
    seedCompleted(db, 1, base - 100_000, base - 90_000)
    insertRawLine(db, 1, base - 95_000, 'old line')
    // running 任务 2：raw 行也很旧（但任务未结束 → raw 不动）。
    upsertTask(db, { taskId: 2, startTs: base - 100_000, status: 'running', createdTs: base - 100_000 })
    insertRawLine(db, 2, base - 95_000, 'running old line')
    // 已结束任务 3：raw 行新（未过期 → 不动）。
    seedCompleted(db, 3, base, base + 1000)
    insertRawLine(db, 3, base + 500, 'fresh line')
    // cutoff = base - 92_000：任务 1/2 的 raw（base-95_000）过期，任务 3 的（base+500）未过期。
    const deleted = deleteOldRaw(db, base - 92_000)
    expect(deleted).toBe(1) // 只删任务 1 的一行（任务 2 running 被排除）
    expect(getRawLines(db, 1).length).toBe(0)
    expect(getRawLines(db, 2).length).toBe(1) // running 任务的 raw 不动
    expect(getRawLines(db, 3).length).toBe(1) // 未过期不动
    // tasks 行按 taskCutoff 删（deleteOldTasks 语义不变：end_ts 过期才删）。
    expect(deleteOldTasks(db, base + 500)).toBe(1) // 只删任务 1（end_ts=base-90_000）
    expect(getTask(db, 1)).toBeNull()
    expect(getTask(db, 3)).not.toBeNull() // end_ts=base+1000 未过期
    db.close()
  })
})

describe('P1-6 验收 2c + 4：insertMetric/queryMetrics 闭环、清理不碰 metrics', () => {
  it('写一条读回字段全等（value JSON 往返一致）；deleteOldTasks/deleteOldRaw 跑过 metrics 仍在', () => {
    const db = freshDb('p16-metric.sqlite')
    const base = Date.now() - 60 * 60 * 1000
    const value = { gpu: 0, pwr: 191, temp: 40, sm: 85, mem: 49, fb: 36101 }
    insertMetric(db, 'memory', base, value)
    // 读回：字段全等（value JSON 往返一致）。
    const rows = queryMetrics(db, { metric: 'memory' })
    expect(rows.length).toBe(1)
    expect(rows[0]!.metric).toBe('memory')
    expect(rows[0]!.ts).toBe(base)
    expect(JSON.parse(rows[0]!.value)).toEqual(value)
    // 时间范围过滤（dayStart/dayEnd 开区间）。
    expect(queryMetrics(db, { metric: 'memory', dayStart: base - 1 }).length).toBe(1)
    expect(queryMetrics(db, { metric: 'memory', dayEnd: base }).length).toBe(0)
    // 别的 metric 不串。
    expect(queryMetrics(db, { metric: 'cache-pool' }).length).toBe(0)
    // 清理跑过：构造过期任务 + 过期 raw + metrics，清理后 metrics 仍在。
    seedCompleted(db, 10, base - 200_000, base - 190_000)
    insertRawLine(db, 10, base - 195_000, 'old')
    insertMetric(db, 'memory', base - 195_000, { stale: true })
    deleteOldTasks(db, base - 100_000)
    deleteOldRaw(db, base - 100_000)
    expect(queryMetrics(db, { metric: 'memory' }).length).toBe(2) // 两条 metrics 都还在
    db.close()
  })
})

describe('P1-6 验收 6：task_raw 清理索引收益（idx_task_raw_ts）', () => {
  it('纯 ts 清理形态：有索引空删 ≤1ms、无索引明显慢；子查询写法（deleteOldRaw 实际形态）实测耗时记录在案', () => {
    const db = freshDb('p16-idx.sqlite')
    const base = Date.now()
    // 造数据：1 万个已结束任务，每任务 2 行 raw（共 2 万行，ts 都在近期=未过期）。
    const insTask = db.prepare('INSERT INTO tasks (task_id, start_ts, end_ts, status, created_ts, updated_ts) VALUES (?, ?, ?, ?, ?, ?)')
    const insRaw = db.prepare('INSERT INTO task_raw (task_id, ts, line) VALUES (?, ?, ?)')
    db.exec('BEGIN')
    for (let i = 0; i < 10_000; i++) {
      const ts = base - (10_000 - i) // 递增 ts，全部未过期（cutoff 用 base - 1h）
      insTask.run(i, ts, ts, 'completed', ts, ts)
      insRaw.run(i, ts, `line ${i} a`)
      insRaw.run(i, ts + 1, `line ${i} b`)
    }
    db.exec('COMMIT')
    const timeMin = (fn: () => void): number => {
      let minMs = Infinity
      for (let k = 0; k < 5; k++) {
        const t0 = performance.now()
        fn()
        minMs = Math.min(minMs, performance.now() - t0)
      }
      return minMs
    }
    // ① 纯 ts 清理形态（idx_task_raw_ts 的设计目标，深度研究书 §八"为未来纯 ts
    //    清理留路"）：有索引空删 ≤1ms（基准 ~0.03ms）。
    const pureWithIdx = timeMin(() => {
      const info = db.prepare('DELETE FROM task_raw WHERE ts < ?').run(base - 3_600_000)
      expect(Number(info.changes)).toBe(0)
    })
    expect(pureWithIdx).toBeLessThanOrEqual(1)
    // ② 无索引对照：同一 SQL 删掉 idx_task_raw_ts 后明显更慢（证明索引在起作用）。
    db.exec('DROP INDEX idx_task_raw_ts')
    const pureNoIdx = timeMin(() => {
      const info = db.prepare('DELETE FROM task_raw WHERE ts < ?').run(base - 3_600_000)
      expect(Number(info.changes)).toBe(0)
    })
    expect(pureNoIdx).toBeGreaterThan(pureWithIdx)
    // ③ deleteOldRaw 实际形态（子查询限定已结束任务）：SQLite 优化器选
    //    idx_task_raw_task_id 嵌套循环（EXPLAIN QUERY PLAN 实测），耗时与有无
    //    ts 索引无关（深度研究书 §四.2：子查询写法加索引也慢）——记录实测值，
    //    2 万行 ~5ms/小时一次可接受（执行书 §五.3 已评估）；生产 46 万行外推
    //    ~105ms/小时，仍在每小时定时器预算内。
    db.exec('CREATE INDEX IF NOT EXISTS idx_task_raw_ts ON task_raw (ts)')
    // issue #1 后 deleteOldRaw 实际形态：NOT EXISTS 未结束父任务（含孤儿行）。
    const subqueryMs = timeMin(() => {
      const info = db.prepare('DELETE FROM task_raw WHERE ts < ? AND NOT EXISTS (SELECT 1 FROM tasks t WHERE t.task_id = task_raw.task_id AND t.end_ts IS NULL)').run(base - 3_600_000)
      expect(Number(info.changes)).toBe(0)
    })
    expect(subqueryMs).toBeLessThan(50) // 2 万行 NOT EXISTS 写法 <50ms
    db.close()
  })
})

// ===== issue #1：deleteOldRaw 孤儿行清理（NOT EXISTS 未结束父任务）=====
// 旧实现 task_id IN (SELECT ... WHERE end_ts IS NOT NULL) 只匹配父任务行还在
// 的 raw 行；deleteOldTasks 删任务后其 raw 行永远匹配不到、变孤儿占磁盘。
// 新判据：ts 过期 且 NOT EXISTS 未结束父任务——孤儿行（父行已删）等价于
// "没有未结束父任务"，过期即删；running 父任务（end_ts NULL）仍受保护。
describe('issue-1 deleteOldRaw 孤儿行清理', () => {
  const rawCount = (db: DatabaseSync): number => (db.prepare('SELECT COUNT(*) AS n FROM task_raw').get() as { n: number }).n
  const countFor = (db: DatabaseSync, taskId: number): number => (db.prepare('SELECT COUNT(*) AS n FROM task_raw WHERE task_id = ?').get(taskId) as { n: number }).n

  it('最小复现（issue 原文）：任务先删后，过期孤儿 raw 由下一次清理删掉（最后一次 1 行、再清 0）', () => {
    const db = openDatabase(':memory:')
    // 按 issue 复现：taskId=1、startTs=1、endTs=2 的 completed 任务 + ts=1 的 raw。
    db.prepare(`INSERT INTO tasks (task_id, start_ts, end_ts, status, created_ts, updated_ts) VALUES (1, 1, 2, 'completed', 1, 1)`).run()
    insertRawLine(db, 1, 1, 'line')
    expect(deleteOldRaw(db, 0)).toBe(0)      // 未过期（ts=1 >= cutoff=0）
    expect(deleteOldTasks(db, 3)).toBe(1)    // 任务过期被删
    expect(deleteOldRaw(db, 4)).toBe(1)      // 孤儿行过期 → 删掉（旧实现此处返回 0）
    expect(rawCount(db)).toBe(0)             // issue 验收：最后一次应删除 1 行
    expect(deleteOldRaw(db, 4)).toBe(0)      // 重复清理：再清为 0
    expect(rawCount(db)).toBe(0)
    db.close()
  })

  it('两种保留期相等：任务删后孤儿行同轮 raw 清理即可删（deleteOldRaw 先行 + 下一轮兜底都覆盖）', () => {
    const db = freshDb('i1-equal.sqlite')
    const base = Date.now() - 10 * 60 * 1000
    // 任务与 raw 同 ts（保留期相等的退化形态：end_ts = raw ts）。
    seedCompleted(db, 1, base, base)
    insertRawLine(db, 1, base, 'line')
    // cleanupTimer 同序：deleteOldRaw 先于 deleteOldTasks——cutoff 同值。
    expect(deleteOldRaw(db, base + 1)).toBe(1) // 父任务还在、已结束、行过期 → 删
    expect(deleteOldTasks(db, base + 1)).toBe(1)
    expect(rawCount(db)).toBe(0)
    // 若顺序反过来（任务先删）：孤儿行由下一次 deleteOldRaw 兜底删掉。
    seedCompleted(db, 2, base, base)
    insertRawLine(db, 2, base, 'line2')
    expect(deleteOldTasks(db, base + 1)).toBe(1)
    expect(rawCount(db)).toBe(1)               // 任务已删、孤儿还在（本轮 raw 清理已跑过）
    expect(deleteOldRaw(db, base + 1)).toBe(1) // 下一轮兜底：孤儿过期即删
    expect(rawCount(db)).toBe(0)
    db.close()
  })

  it('raw 保留期更短（默认 7 天 < 任务 30 天）：父任务还在时孤儿不存在，过期 raw 照常删', () => {
    const db = freshDb('i1-rawshort.sqlite')
    const base = Date.now() - 10 * 60 * 1000
    // raw 行 8 天前（超 rawRetention 7 天）、任务 6 天前结束（未超 taskRetention 30 天）。
    seedCompleted(db, 1, base - 8 * 24 * 3600_000, base - 6 * 24 * 3600_000)
    insertRawLine(db, 1, base - 8 * 24 * 3600_000, 'old raw')
    // raw cutoff = 7 天前：raw 行过期、任务行还在（未过期）→ 删 raw、留任务。
    expect(deleteOldRaw(db, base - 7 * 24 * 3600_000)).toBe(1)
    expect(getTask(db, 1)).not.toBeNull()
    expect(rawCount(db)).toBe(0)
    // 任务后续过期删除（cutoff 取 base，模拟保留期已走完：end_ts=6 天前早于它）
    // → 无孤儿（raw 已清）。
    expect(deleteOldTasks(db, base)).toBe(1)
    expect(rawCount(db)).toBe(0)
    db.close()
  })

  it('无父行（历史遗留孤儿）：过期即删、未过期不动', () => {
    const db = freshDb('i1-noparent.sqlite')
    const base = Date.now() - 10 * 60 * 1000
    insertRawLine(db, 900, base - 1000, 'orphan old')   // 无父行、过期
    insertRawLine(db, 901, base + 1000, 'orphan fresh') // 无父行、未过期
    expect(deleteOldRaw(db, base)).toBe(1)
    expect(countFor(db, 900)).toBe(0)
    expect(countFor(db, 901)).toBe(1) // 未过期不动（后续过期了再删）
    expect(deleteOldRaw(db, base + 2000)).toBe(1)
    expect(countFor(db, 901)).toBe(0)
    db.close()
  })

  it('运行中任务的 raw 不受影响（含孤儿判据下仍受保护）', () => {
    const db = freshDb('i1-running.sqlite')
    const base = Date.now() - 10 * 60 * 1000
    upsertTask(db, { taskId: 2, startTs: base - 100_000, status: 'running', createdTs: base - 100_000 })
    insertRawLine(db, 2, base - 95_000, 'running old line')
    // raw 行过期，但父任务 running（end_ts NULL）→ NOT EXISTS 不成立、不删。
    expect(deleteOldRaw(db, base - 92_000)).toBe(0)
    expect(countFor(db, 2)).toBe(1)
    // 任务收口为已结束（stale 收口同路径：end_ts 非空）后，过期 raw 才删。
    upsertTask(db, { taskId: 2, startTs: base - 100_000, endTs: base - 50_000, status: 'stale', createdTs: base - 100_000 })
    expect(deleteOldRaw(db, base - 92_000)).toBe(1)
    expect(countFor(db, 2)).toBe(0)
    db.close()
  })

  it('恰好等于截止值不删（ts < cutoff 严格小于，与 deleteOldTasks 同口径）', () => {
    const db = freshDb('i1-boundary.sqlite')
    const base = Date.now() - 10 * 60 * 1000
    seedCompleted(db, 1, base, base + 1000)
    insertRawLine(db, 1, base, 'at cutoff')      // ts == cutoff → 不删
    insertRawLine(db, 1, base - 1, 'below cutoff') // ts < cutoff → 删
    expect(deleteOldRaw(db, base)).toBe(1)
    expect(countFor(db, 1)).toBe(1)
    expect(getRawLines(db, 1).map(r => r.line)).toEqual(['at cutoff'])
    db.close()
  })

  it('重复清理幂等：同一截止值连跑多次，第二次起为 0', () => {
    const db = freshDb('i1-repeat.sqlite')
    const base = Date.now() - 10 * 60 * 1000
    seedCompleted(db, 1, base, base + 1000)
    insertRawLine(db, 1, base - 5000, 'a')
    insertRawLine(db, 1, base - 4000, 'b')
    expect(deleteOldRaw(db, base)).toBe(2)
    expect(deleteOldRaw(db, base)).toBe(0)
    expect(deleteOldRaw(db, base)).toBe(0)
    // 任务删除后孤儿重复清理同样幂等（任务过期判据：end_ts < cutoff）。
    expect(deleteOldTasks(db, base + 2000)).toBe(1) // 任务 1（end_ts=base+1000）过期被删
    seedCompleted(db, 2, base, base + 1000)
    insertRawLine(db, 2, base + 500, 'c')
    expect(deleteOldTasks(db, base + 2000)).toBe(1) // 任务 2 也删 → c 成孤儿
    expect(deleteOldRaw(db, base)).toBe(0)          // 孤儿行未过期（base+500 >= base），无可删
    expect(deleteOldRaw(db, base + 600)).toBe(1)    // 孤儿行过期 → 兜底删掉
    expect(deleteOldRaw(db, base + 600)).toBe(0)    // 重复清理幂等
    expect(rawCount(db)).toBe(0)
    db.close()
  })
})

// ===== P2-1（13-task A-7 步骤 7.3）：DB-7 具体化——v4→v5 三列迁移 =====
// 判据（执行书 §三验收 2 / 深度研究书 §七）：
// ① v4 旧库（有数据）打开 → 三列存在、旧数据完整、旧字段不变；
// ② 连续打开两次不报错、不重复加列；
// ③ 旧任务三列读出为 null（UI 显示"—"不报错）；
// ④ upsertTask 带三列 → 落库正确；COALESCE null 不覆盖。
describe('P2-1 DB-7 v4→v5 三列迁移', () => {
  function makeV4Db(path: string): void {
    const raw = new DatabaseSync(path)
    raw.exec(`CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)`)
    raw.exec(`INSERT INTO meta VALUES ('schema_version', '4')`)
    // v4 形态 tasks 表：含 last_event_ts/endpoint/model（P1-4 幂等列），无三列。
    raw.exec(`CREATE TABLE tasks (
      task_id INTEGER PRIMARY KEY, start_ts INTEGER NOT NULL, end_ts INTEGER,
      status TEXT NOT NULL DEFAULT 'running', prompt_tokens INTEGER,
      cache_hit INTEGER, cache_n_past INTEGER, cache_source TEXT,
      slot_id INTEGER, created_ts INTEGER NOT NULL, updated_ts INTEGER NOT NULL,
      last_event_ts INTEGER, endpoint TEXT, model TEXT
    )`)
    raw.exec(`CREATE TABLE task_raw (
      id INTEGER PRIMARY KEY AUTOINCREMENT, task_id INTEGER NOT NULL,
      ts INTEGER NOT NULL, line TEXT NOT NULL
    )`)
    raw.exec(`INSERT INTO tasks (task_id, start_ts, end_ts, status, prompt_tokens, cache_hit, cache_n_past, cache_source, slot_id, created_ts, updated_ts, last_event_ts, endpoint, model) VALUES (1, 1000, 2000, 'completed', 100, 1, 80, 'checkpoint', 0, 1000, 2000, 2000, '/v1/chat/completions', NULL)`)
    raw.exec(`INSERT INTO task_raw (task_id, ts, line) VALUES (1, 1500, 'a line')`)
    raw.close()
  }

  it('v4 旧库（有数据）打开 → 三列存在、旧数据完整、旧字段不变', () => {
    const p = join(dir, 'p21-v4.sqlite')
    makeV4Db(p)
    const db = openDatabase(p)
    const cols = db.prepare('PRAGMA table_info(tasks)').all() as { name: string }[]
    expect(cols.some(c => c.name === 'slot_reason')).toBe(true)
    expect(cols.some(c => c.name === 'f_sim')).toBe(true)
    expect(cols.some(c => c.name === 'f_keep')).toBe(true)
    const v = db.prepare("SELECT value FROM meta WHERE key='schema_version'").get() as { value: string }
    // issue #10：SCHEMA_VERSION 5→6。
    expect(v.value).toBe('6')
    // 旧数据完整、旧字段不变。
    const row = getTask(db, 1)!
    expect(row.task_id).toBe(1)
    expect(row.prompt_tokens).toBe(100)
    expect(row.cache_hit).toBe(1)
    expect(row.cache_n_past).toBe(80)
    expect(row.cache_source).toBe('checkpoint')
    expect(row.slot_id).toBe(0)
    expect(row.endpoint).toBe('/v1/chat/completions')
    // 旧任务三列读出为 null（判据 ③：UI 显示"—"不报错）。
    expect(row.slot_reason).toBeNull()
    expect(row.f_sim).toBeNull()
    expect(row.f_keep).toBeNull()
    db.close()
  })

  it('连续打开两次不报错、不重复加列（判据 ②）', () => {
    const p = join(dir, 'p21-v4-twice.sqlite')
    makeV4Db(p)
    const db1 = openDatabase(p)
    db1.close()
    const db2 = openDatabase(p)
    const cols = db2.prepare('PRAGMA table_info(tasks)').all() as { name: string }[]
    expect(cols.filter(c => c.name === 'slot_reason').length).toBe(1)
    expect(cols.filter(c => c.name === 'f_sim').length).toBe(1)
    expect(cols.filter(c => c.name === 'f_keep').length).toBe(1)
    // 数据不丢。
    expect((db2.prepare('SELECT COUNT(*) AS n FROM tasks').get() as { n: number }).n).toBe(1)
    db2.close()
  })

  it('upsertTask 三列落库 + COALESCE null 不覆盖已有值', () => {
    const db = openDatabase(join(dir, 'p21-upsert.sqlite'))
    const t0 = Date.now()
    upsertTask(db, { taskId: 1, startTs: t0, endTs: t0 + 1000, status: 'completed', slotReason: 'similarity', fSim: 0.742, fKeep: 1.0, createdTs: t0, lastEventTs: t0 + 1000 })
    let row = getTask(db, 1)!
    expect(row.slot_reason).toBe('similarity')
    expect(row.f_sim).toBe(0.742)
    expect(row.f_keep).toBe(1.0)
    // 第二次 null 不覆盖（COALESCE 语义同现有字段）。
    upsertTask(db, { taskId: 1, startTs: t0, endTs: t0 + 1000, status: 'completed', slotReason: null, fSim: null, fKeep: null, createdTs: t0, lastEventTs: t0 + 1000 })
    row = getTask(db, 1)!
    expect(row.slot_reason).toBe('similarity')
    expect(row.f_sim).toBe(0.742)
    expect(row.f_keep).toBe(1.0)
    db.close()
  })

  it('LRU 路径任务：slot_reason=lru、f_sim/f_keep 为 NULL（LRU 无两字段）', () => {
    const db = openDatabase(join(dir, 'p21-lru.sqlite'))
    const t0 = Date.now()
    upsertTask(db, { taskId: 2, startTs: t0, endTs: t0 + 1000, status: 'completed', slotReason: 'lru', fSim: null, fKeep: null, createdTs: t0, lastEventTs: t0 + 1000 })
    const row = getTask(db, 2)!
    expect(row.slot_reason).toBe('lru')
    expect(row.f_sim).toBeNull()
    expect(row.f_keep).toBeNull()
    db.close()
  })
})

// ===== issue #2：deleteOldTasks 参数上限——直接按 end_ts 删除，行数无上限 =====
// 旧实现：先 SELECT 过期 id，再 `DELETE ... WHERE task_id IN (?, ?, ...)` 每 id
// 绑一个变量 → 过期任务 > 参数上限（SQLite ≤32766 / node:sqlite
// SQLITE_MAX_VARIABLE_NUMBER）时抛 "too many SQL variables"，清理被阻断且
// 每轮重选整批、永远删不动。新实现：单条 DELETE 只绑 cutoff 一个变量；
// deleteOldTasksReturningIds 用 DELETE RETURNING task_id 同语句返回被删 id，
// 供 cleanupTimer 删除成功后同步内存（不再先扫一遍再删）。
describe('issue-2 deleteOldTasks 参数上限', () => {
  /** issue 复现 SQL：4 万条 end_ts=2 的 completed 任务（内存库）。 */
  const seed40k = (db: DatabaseSync): void => {
    db.exec(`
      WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<40000)
      INSERT INTO tasks(task_id,start_ts,end_ts,status,created_ts,updated_ts)
      SELECT i,1,2,'completed',1,2 FROM n;
    `)
  }

  it('4 万条积压一轮删净：不再抛 too many SQL variables，changes=40000，第二轮为 0', () => {
    const db = openDatabase(':memory:')
    seed40k(db)
    // 旧实现此处抛 "too many SQL variables"（40000 个 id 各占一个变量）。
    expect(deleteOldTasks(db, 3)).toBe(40000)
    expect((db.prepare('SELECT COUNT(*) AS n FROM tasks').get() as { n: number }).n).toBe(0)
    expect(deleteOldTasks(db, 3)).toBe(0) // 重复清理幂等
    db.close()
  })

  it('issue 验收形态：4 万行 + 截止点上的任务 + running 任务——首轮删 40000、第二轮 0、另两条保留', () => {
    const db = openDatabase(':memory:')
    seed40k(db)
    // 截止点上的任务：end_ts == cutoff，end_ts < cutoff 严格小于 → 不删。
    db.prepare(`INSERT INTO tasks (task_id, start_ts, end_ts, status, created_ts, updated_ts) VALUES (99999, 1, 3, 'completed', 1, 2)`).run()
    // running 任务：end_ts NULL，永不清。
    db.prepare(`INSERT INTO tasks (task_id, start_ts, end_ts, status, created_ts, updated_ts) VALUES (100000, 2, NULL, 'running', 1, 2)`).run()
    // 首轮：删 4 万（id 1..40000），返回被删 id 供内存同步。
    const firstIds = deleteOldTasksReturningIds(db, 3)
    expect(firstIds.length).toBe(40000)
    expect(new Set(firstIds).size).toBe(40000) // 无重复 id
    expect(Math.min(...firstIds)).toBe(1)
    expect(Math.max(...firstIds)).toBe(40000)
    // 第二轮：只剩截止点任务与 running，删 0，另两条保留。
    expect(deleteOldTasks(db, 3)).toBe(0)
    expect(deleteOldTasksReturningIds(db, 3)).toEqual([])
    expect(getTask(db, 99999)).not.toBeNull()
    expect(getTask(db, 100000)).not.toBeNull()
    expect((db.prepare('SELECT COUNT(*) AS n FROM tasks').get() as { n: number }).n).toBe(2)
    db.close()
  })

  it('deleteOldTasks 与 deleteOldTasksReturningIds 判据一致：同一截止值先扫后删，id 集合与旧 listExpiredTaskIds 相同', () => {
    const db = freshDb('i2-consistent.sqlite')
    const base = Date.now() - 60 * 60 * 1000
    seedCompleted(db, 1, base, base + 1000)        // 过期 → 删
    seedCompleted(db, 2, base + 60_000, base + 61_000) // 过期 → 删
    seedCompleted(db, 3, base + 120_000, base + 150_000) // 未过期 → 留
    upsertTask(db, { taskId: 4, startTs: base, status: 'running', createdTs: base }) // running → 留
    // 旧形态：先 listExpiredTaskIds 再 deleteOldTasks（两次全量扫描）。
    const expected = listExpiredTaskIds(db, base + 60_500)
    expect(expected).toEqual([1]) // 只任务 1 过期（任务 2 end_ts=base+61_000 在 cutoff 后）
    // 新形态：一次 DELETE RETURNING，id 集合与旧扫描一致。
    expect(deleteOldTasksReturningIds(db, base + 60_500)).toEqual([1])
    // 下一截止点推进后任务 2 过期（end_ts=base+61_000 < base+62_000）→ 删。
    expect(deleteOldTasks(db, base + 62_000)).toBe(1)
    expect(getTask(db, 1)).toBeNull()
    expect(getTask(db, 2)).toBeNull()
    expect(getTask(db, 3)).not.toBeNull() // end_ts=base+150_000 未过期
    expect(getTask(db, 4)).not.toBeNull() // running 永不清
    db.close()
  })
})

// ===== issue #34：insertRawLine ts=null 显式拒写（不再靠 NOT NULL 约束抛错被吞）=====
describe('issue-34 insertRawLine ts=null 显式拒写', () => {
  const rawCount = (db: DatabaseSync): number => (db.prepare('SELECT COUNT(*) AS n FROM task_raw').get() as { n: number }).n

  it('ts=null → 拒写不抛错、记日志、库无行；正常 ts 不受影响', () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const db = freshDb('i34-null.sqlite')
    try {
      // ts=null：显式拒写（不依赖 task_raw.ts NOT NULL 约束抛错），记日志，
      // 不抛错（此前约束抛错被 fire-and-forget catch 吞掉、原始行无声丢失）。
      expect(() => insertRawLine(db, 1, null, 'weird ts line')).not.toThrow()
      expect(rawCount(db)).toBe(0)
      const skipLog = errSpy.mock.calls.find(c => String(c[0]).includes('insertRawLine skipped'))
      expect(skipLog).toBeDefined()
      expect(String(skipLog?.[1] ?? '')).toContain('weird ts line')
      // 正常 ts 不受影响：照常落库、可读回。
      insertRawLine(db, 1, 12345, 'good line')
      expect(rawCount(db)).toBe(1)
      expect(getRawLines(db, 1)).toEqual([{ ts: 12345, line: 'good line' }])
    } finally {
      errSpy.mockRestore()
      db.close()
    }
  })
})
