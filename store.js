/**
 * SQLite storage layer for the Ollama task monitor.
 *
 * Uses node:sqlite (built-in). WAL mode for concurrent reads.
 * Schema is versioned; migrations run on open.
 */
import { DatabaseSync } from 'node:sqlite'
import { mkdirSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

const SCHEMA_VERSION = 3

/** Create or open the SQLite database. */
export function openDatabase(dbPath) {
  mkdirSync(join(dbPath, '..'), { recursive: true })
  const db = new DatabaseSync(dbPath)
  db.exec('PRAGMA journal_mode = WAL')
  db.exec('PRAGMA synchronous = NORMAL')
  db.exec(`
    CREATE TABLE IF NOT EXISTS meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    )
  `)
  const version = getMeta(db, 'schema_version')
  if (version === null || parseInt(version, 10) < SCHEMA_VERSION) {
    migrate(db)
    setMeta(db, 'schema_version', String(SCHEMA_VERSION))
  }
  return db
}

function getMeta(db, key) {
  const row = db.prepare('SELECT value FROM meta WHERE key = ?').get(key)
  return row ? row.value : null
}

function setMeta(db, key, value) {
  db.prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)').run(key, value)
}

function migrate(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS tasks (
      task_id INTEGER PRIMARY KEY,
      start_ts INTEGER NOT NULL,
      end_ts INTEGER,
      status TEXT NOT NULL DEFAULT 'running',
      -- Prompt
      prompt_tokens INTEGER,
      -- Cache
      cache_hit INTEGER,
      cache_n_past INTEGER,
      cache_source TEXT,
      -- Prefill
      prefill_ms REAL,
      prefill_tokens INTEGER,
      prefill_ms_per_token REAL,
      prefill_tok_per_sec REAL,
      -- Decode
      decode_ms REAL,
      decode_tokens INTEGER,
      decode_ms_per_token REAL,
      decode_tok_per_sec REAL,
      -- Total
      total_ms REAL,
      total_tokens INTEGER,
      -- Truncation
      truncated INTEGER,
      -- Release
      release_n_tokens INTEGER,
      -- Live progress
      live_gen INTEGER,
      live_tg REAL,
      -- HTTP (GIN)
      http_status INTEGER,
      http_seconds REAL,
      http_ip TEXT,
      http_method TEXT,
      http_path TEXT,
      http_local INTEGER,
      -- Memory
      memory_mib REAL,
      memory_checkpoints INTEGER,
      -- Sampler params (last known)
      sampler_params TEXT,
      -- Checkpoint info
      checkpoint_count INTEGER,
      checkpoint_size_mib REAL,
      -- Graph info
      graphs_reused INTEGER,
      graph_reallocs_same INTEGER,
      graph_reallocs_changed INTEGER,
      -- Slot info
      slot_id INTEGER,
      n_ctx_slot INTEGER,
      n_keep INTEGER,
      -- Init sampler
      init_sampler_ms REAL,
      -- Created/updated timestamps
      created_ts INTEGER NOT NULL,
      updated_ts INTEGER NOT NULL,
      -- Last observed activity time (P0-2 stale 兜底；v3 新增)
      last_event_ts INTEGER
    )
  `)
  db.exec(`
    CREATE TABLE IF NOT EXISTS task_raw (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      task_id INTEGER NOT NULL,
      ts INTEGER NOT NULL,
      line TEXT NOT NULL
    )
  `)
  // v3: tasks 表加 last_event_ts 列（幂等：先查 PRAGMA，避免 duplicate column 报错）。
  // 《04-开发规格书》「新字段走迁移」约定：只加列、不改旧列语义。
  const cols = db.prepare('PRAGMA table_info(tasks)').all()
  if (!cols.some(c => c.name === 'last_event_ts')) {
    db.exec('ALTER TABLE tasks ADD COLUMN last_event_ts INTEGER')
  }
  db.exec('CREATE INDEX IF NOT EXISTS idx_tasks_start_ts ON tasks (start_ts DESC)')
  db.exec('CREATE INDEX IF NOT EXISTS idx_tasks_end_ts ON tasks (end_ts DESC)')
  db.exec('CREATE INDEX IF NOT EXISTS idx_task_raw_task_id ON task_raw (task_id)')
}

/** Insert or update a task record. */
export function upsertTask(db, task) {
  const now = Date.now()
  // SQLite does not accept booleans; normalize to 0/1/null.
  const bool = (v) => (v === null || v === undefined) ? null : (v ? 1 : 0)
  db.prepare(`
    INSERT INTO tasks (
      task_id, start_ts, end_ts, status,
      prompt_tokens,
      cache_hit, cache_n_past, cache_source,
      prefill_ms, prefill_tokens, prefill_ms_per_token, prefill_tok_per_sec,
      decode_ms, decode_tokens, decode_ms_per_token, decode_tok_per_sec,
      total_ms, total_tokens,
      truncated, release_n_tokens,
      live_gen, live_tg,
      http_status, http_seconds, http_ip, http_method, http_path, http_local,
      memory_mib, memory_checkpoints,
      sampler_params,
      checkpoint_count, checkpoint_size_mib,
      graphs_reused, graph_reallocs_same, graph_reallocs_changed,
      slot_id, n_ctx_slot, n_keep,
      init_sampler_ms,
      last_event_ts,
      created_ts, updated_ts
    ) VALUES (
      ?, ?, ?, ?,
      ?,
      ?, ?, ?,
      ?, ?, ?, ?,
      ?, ?, ?, ?,
      ?, ?,
      ?, ?,
      ?, ?,
      ?, ?, ?, ?, ?, ?,
      ?, ?,
      ?,
      ?, ?,
      ?, ?, ?,
      ?, ?, ?,
      ?,
      ?, ?, ?
    )
    ON CONFLICT(task_id) DO UPDATE SET
      start_ts = excluded.start_ts,
      end_ts = excluded.end_ts,
      status = excluded.status,
      prompt_tokens = COALESCE(excluded.prompt_tokens, tasks.prompt_tokens),
      cache_hit = COALESCE(excluded.cache_hit, tasks.cache_hit),
      cache_n_past = COALESCE(excluded.cache_n_past, tasks.cache_n_past),
      cache_source = COALESCE(excluded.cache_source, tasks.cache_source),
      prefill_ms = COALESCE(excluded.prefill_ms, tasks.prefill_ms),
      prefill_tokens = COALESCE(excluded.prefill_tokens, tasks.prefill_tokens),
      prefill_ms_per_token = COALESCE(excluded.prefill_ms_per_token, tasks.prefill_ms_per_token),
      prefill_tok_per_sec = COALESCE(excluded.prefill_tok_per_sec, tasks.prefill_tok_per_sec),
      decode_ms = COALESCE(excluded.decode_ms, tasks.decode_ms),
      decode_tokens = COALESCE(excluded.decode_tokens, tasks.decode_tokens),
      decode_ms_per_token = COALESCE(excluded.decode_ms_per_token, tasks.decode_ms_per_token),
      decode_tok_per_sec = COALESCE(excluded.decode_tok_per_sec, tasks.decode_tok_per_sec),
      total_ms = COALESCE(excluded.total_ms, tasks.total_ms),
      total_tokens = COALESCE(excluded.total_tokens, tasks.total_tokens),
      truncated = COALESCE(excluded.truncated, tasks.truncated),
      release_n_tokens = COALESCE(excluded.release_n_tokens, tasks.release_n_tokens),
      live_gen = COALESCE(excluded.live_gen, tasks.live_gen),
      live_tg = COALESCE(excluded.live_tg, tasks.live_tg),
      http_status = COALESCE(excluded.http_status, tasks.http_status),
      http_seconds = COALESCE(excluded.http_seconds, tasks.http_seconds),
      http_ip = COALESCE(excluded.http_ip, tasks.http_ip),
      http_method = COALESCE(excluded.http_method, tasks.http_method),
      http_path = COALESCE(excluded.http_path, tasks.http_path),
      http_local = COALESCE(excluded.http_local, tasks.http_local),
      memory_mib = COALESCE(excluded.memory_mib, tasks.memory_mib),
      memory_checkpoints = COALESCE(excluded.memory_checkpoints, tasks.memory_checkpoints),
      sampler_params = COALESCE(excluded.sampler_params, tasks.sampler_params),
      checkpoint_count = COALESCE(excluded.checkpoint_count, tasks.checkpoint_count),
      checkpoint_size_mib = COALESCE(excluded.checkpoint_size_mib, tasks.checkpoint_size_mib),
      graphs_reused = COALESCE(excluded.graphs_reused, tasks.graphs_reused),
      graph_reallocs_same = COALESCE(excluded.graph_reallocs_same, tasks.graph_reallocs_same),
      graph_reallocs_changed = COALESCE(excluded.graph_reallocs_changed, tasks.graph_reallocs_changed),
      slot_id = COALESCE(excluded.slot_id, tasks.slot_id),
      n_ctx_slot = COALESCE(excluded.n_ctx_slot, tasks.n_ctx_slot),
      n_keep = COALESCE(excluded.n_keep, tasks.n_keep),
      init_sampler_ms = COALESCE(excluded.init_sampler_ms, tasks.init_sampler_ms),
      last_event_ts = COALESCE(excluded.last_event_ts, tasks.last_event_ts),
      updated_ts = excluded.updated_ts
  `).run(
    task.taskId, task.startTs, task.endTs ?? null, task.status ?? 'running',
    task.promptTokens ?? null,
    bool(task.cacheHit), task.cacheNPast ?? null, task.cacheSource ?? null,
    task.prefillMs ?? null, task.prefillTokens ?? null, task.prefillMsPerToken ?? null, task.prefillTokPerSec ?? null,
    task.decodeMs ?? null, task.decodeTokens ?? null, task.decodeMsPerToken ?? null, task.decodeTokPerSec ?? null,
    task.totalMs ?? null, task.totalTokens ?? null,
    bool(task.truncated), task.releaseNTokens ?? null,
    task.liveGen ?? null, task.liveTg ?? null,
    task.httpStatus ?? null, task.httpSeconds ?? null, task.httpIp ?? null, task.httpMethod ?? null, task.httpPath ?? null, bool(task.httpLocal),
    task.memoryMiB ?? null, task.memoryCheckpoints ?? null,
    task.samplerParams ?? null,
    task.checkpointCount ?? null, task.checkpointSizeMiB ?? null,
    task.graphsReused ?? null, task.graphReallocsSame ?? null, task.graphReallocsChanged ?? null,
    task.slotId ?? null, task.nCtxSlot ?? null, task.nKeep ?? null,
    task.initSamplerMs ?? null,
    task.lastEventTs ?? null,
    task.createdTs ?? now, now,
  )
}

/** Insert a raw log line for a task. */
export function insertRawLine(db, taskId, ts, line) {
  db.prepare('INSERT INTO task_raw (task_id, ts, line) VALUES (?, ?, ?)').run(taskId, ts, line)
}

/** Query tasks with optional filters. */
export function queryTasks(db, { limit = 100, offset = 0, dayStart = null, dayEnd = null, status = null } = {}) {
  let sql = 'SELECT * FROM tasks WHERE 1=1'
  const params = []
  if (dayStart !== null) { sql += ' AND start_ts >= ?'; params.push(dayStart) }
  if (dayEnd !== null) { sql += ' AND start_ts < ?'; params.push(dayEnd) }
  if (status !== null) { sql += ' AND status = ?'; params.push(status) }
  sql += ' ORDER BY start_ts DESC LIMIT ? OFFSET ?'
  params.push(limit, offset)
  return db.prepare(sql).all(...params)
}

/**
 * P0-6: Count tasks with the same filters as queryTasks (two-stage total).
 * Same WHERE construction and parameter order as queryTasks; no limit/offset,
 * no ordering. Used by the v1 list endpoint for `total` (执行书 A-1).
 */
export function countTasks(db, { dayStart = null, dayEnd = null, status = null } = {}) {
  let sql = 'SELECT COUNT(*) FROM tasks WHERE 1=1'
  const params = []
  if (dayStart !== null) { sql += ' AND start_ts >= ?'; params.push(dayStart) }
  if (dayEnd !== null) { sql += ' AND start_ts < ?'; params.push(dayEnd) }
  if (status !== null) { sql += ' AND status = ?'; params.push(status) }
  const row = db.prepare(sql).get(...params)
  return row['COUNT(*)'] ?? 0
}

/** Get a single task by id. */
export function getTask(db, taskId) {
  return db.prepare('SELECT * FROM tasks WHERE task_id = ?').get(taskId) ?? null
}

/** Get raw lines for a task. */
export function getRawLines(db, taskId) {
  return db.prepare('SELECT ts, line FROM task_raw WHERE task_id = ? ORDER BY ts ASC').all(taskId)
}

/** Delete tasks older than cutoff. Returns count of deleted tasks. */
export function deleteOldTasks(db, cutoffTs) {
  const old = db.prepare('SELECT task_id FROM tasks WHERE end_ts IS NOT NULL AND end_ts < ?').all(cutoffTs)
  if (old.length === 0) return 0
  const ids = old.map(r => r.task_id)
  const placeholders = ids.map(() => '?').join(',')
  db.prepare(`DELETE FROM task_raw WHERE task_id IN (${placeholders})`).run(...ids)
  db.prepare(`DELETE FROM tasks WHERE task_id IN (${placeholders})`).run(...ids)
  return ids.length
}

/**
 * P0-4 A-4：列出将被保留期清理的任务 id（end_ts 非空且早于 cutoff）。
 * cleanupTimer 先调本函数拿 ids，再 deleteOldTasks 删 DB 行，最后按 ids
 * 同步清理内存 tasks Map 与 unmatched 集合（B2：内存 Map 只进不出的无界增长）。
 */
export function listExpiredTaskIds(db, cutoffTs) {
  const rows = db.prepare('SELECT task_id FROM tasks WHERE end_ts IS NOT NULL AND end_ts < ?').all(cutoffTs)
  return rows.map(r => r.task_id)
}

/** Compute daily stats from the tasks table. */
export function computeStats(db, { retentionMs }) {
  const cutoff = Date.now() - retentionMs
  // P0-2: 统计显式排除 stale 任务。用 `status = 'completed'` 而非 `!= 'stale'`——
  // 未来新增状态不会漏排除（讨论书 §3.1 第 5 条、意见书 §2.5）。
  // 与 `end_ts IS NOT NULL` 叠加：stale 有 endTs 但不计入统计。
  const rows = db.prepare(`
    SELECT start_ts, end_ts, prompt_tokens, decode_tokens, total_tokens,
           cache_hit, cache_n_past, truncated
    FROM tasks
    WHERE status = 'completed' AND end_ts IS NOT NULL AND end_ts >= ?
  `).all(cutoff)

  const todayStart = new Date(); todayStart.setHours(0, 0, 0, 0)
  const todayTs = todayStart.getTime()

  const today = emptyStats()
  const days = new Map()

  for (const row of rows) {
    const dayStart = dayStartOf(row.end_ts)
    const isToday = dayStart === todayTs

    if (isToday) accumulate(today, row)

    let day = days.get(dayStart)
    if (day === undefined) { day = emptyStats(); days.set(dayStart, day) }
    accumulate(day, row)
  }

  const dayList = [...days.entries()]
    .map(([dayStart, stats]) => ({ dayStart, ...stats }))
    .sort((a, b) => b.dayStart - a.dayStart)

  return { today, days: dayList }
}

function dayStartOf(ts) {
  const d = new Date(ts)
  d.setHours(0, 0, 0, 0)
  return d.getTime()
}

function emptyStats() {
  return { taskCount: 0, promptTokens: 0, outputTokens: 0, cacheHits: 0, cacheMisses: 0, cacheReadTokens: 0, totalTokens: 0, truncated: 0 }
}

function accumulate(stats, row) {
  stats.taskCount += 1
  stats.promptTokens += row.prompt_tokens ?? 0
  stats.outputTokens += row.decode_tokens ?? 0
  stats.totalTokens += row.total_tokens ?? 0
  if (row.cache_hit === 1) { stats.cacheHits += 1; stats.cacheReadTokens += row.cache_n_past ?? 0 }
  else if (row.cache_hit === 0) { stats.cacheMisses += 1 }
  if (row.truncated === 1) stats.truncated += 1
}

/** Migrate old .bak JSON records into SQLite. */
export function migrateFromBak(db, bakDir) {
  let files
  try { files = readdirSync(bakDir) } catch { return 0 }
  let count = 0
  for (const file of files) {
    if (!file.endsWith('.json') && !file.includes('.json.bak.')) continue
    try {
      const content = JSON.parse(readFileSync(join(bakDir, file), 'utf8'))
      const record = content.record ?? content
      if (record.taskId === undefined) continue
      upsertTask(db, {
        taskId: record.taskId,
        startTs: record.startTs ?? 0,
        endTs: record.endTs ?? null,
        status: record.endTs !== null ? 'completed' : 'running',
        promptTokens: record.promptTokens ?? null,
        cacheHit: record.cacheHit,
        cacheNPast: record.cacheNPast ?? null,
        prefillMs: record.prefillMs ?? null,
        prefillTokens: record.prefillTokens ?? null,
        prefillTokPerSec: record.prefillTokPerSec ?? null,
        decodeMs: record.decodeMs ?? null,
        decodeTokens: record.decodeTokens ?? null,
        decodeTokPerSec: record.decodeTokPerSec ?? null,
        totalMs: record.totalMs ?? null,
        totalTokens: record.totalTokens ?? null,
        truncated: record.truncated,
        httpStatus: record.httpStatus ?? null,
        httpSeconds: record.httpSeconds ?? null,
        httpIp: record.httpIp ?? null,
        httpPath: record.httpPath ?? null,
        memoryMiB: record.memoryMiB ?? null,
        memoryCheckpoints: record.memoryCheckpoints ?? null,
        liveGen: record.liveGen ?? null,
        liveTg: record.liveTg ?? null,
        // v3 新增列：旧 .bak 记录没有 lastEventTs，用 startTs 兜底
        // （深度研究书修订 #1：migrateFromBak 是 upsertTask 的第五处调用路径）。
        lastEventTs: record.lastEventTs ?? record.startTs ?? null,
        createdTs: record.startTs ?? Date.now(),
      })
      count += 1
    } catch { /* skip malformed */ }
  }
  return count
}