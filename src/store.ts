/**
 * SQLite storage layer for the Ollama task monitor.
 *
 * Uses node:sqlite (built-in). WAL mode for concurrent reads.
 * Schema is versioned; migrations run on open.
 *
 * 迁自 store.js（07-task A-2，执行书 §二）：SQL 字符串、COALESCE 语义、
 * schema v3 迁移、幂等 ALTER 全部原样；只加类型标注（入参 DatabaseSync、
 * 出参按 types.ts 行类型）。computeStats/dayStartOf/emptyStats/accumulate
 * 四函数拆去 src/stats.ts（模块边界 3：SQL 集中，store.ts 不再含统计逻辑）。
 * 不建 schema v3（03-task 已建，只搬）；不修 upsertTask COALESCE。
 * issue #34：insertRawLine 由「ts=null 依赖 NOT NULL 约束抛错被吞」改为
 * 「显式拒写 + 记日志」（见该函数注释）。
 */
import { DatabaseSync, type SQLInputValue } from 'node:sqlite'
import { mkdirSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { TaskRow, TaskRecord, AnomalyRow, AnomalyType, MetricRow } from './types.ts'

// P1-6（12-task）：v3 → v4。卡 255 定稿 v4 留给 12-task metrics 表（11-task
// anomalies、10-task endpoint/model 都为此让号、不抢 4）；v5 留给 13-task 三列。
// P2-1（13-task A-3）：v4 → v5 正式占用（tasks 表加 slot_reason/f_sim/f_keep
// 三列，见 migrateP21SlotColumnsIfMissing）。
// issue #10（任务身份）：v5 → v6 正式占用（tasks 表加 ollama_task_id/source_session
// 两列，task_id 改承载内部实例 id；见 migrateTaskInstanceColumnsIfMissing）。
const SCHEMA_VERSION = 6

/** Create or open the SQLite database. */
export function openDatabase(dbPath: string): DatabaseSync {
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
  // P1-5：anomalies 表幂等建表每次 open 都跑（不依赖 schema_version 升级，
  // 老库 v3 也能拿到表；见 migrateAnomaliesIfMissing 注释）。
  migrateAnomaliesIfMissing(db)
  // P1-4（10-task A-3）：endpoint/model 加列幂等建列每次 open 都跑——不抢
  // SCHEMA_VERSION 版本号（11-task/10-task 当时 v4 留给 12-task metrics 表、
  // v5 留给 13-task 三列，卡 255；v4 现已由 12-task 占用）。老库 v3 升级
  // 路径也能拿到列。
  migrateP14ColumnsIfMissing(db)
  // P2-1（13-task A-3）：slot 三列幂等兜底每次 open 都跑（同 anomalies/P1-4
  // 先例）——migrate() 只在版本落后时跑一次，老库（v4 及更早）的列补全靠本
  // 函数；SCHEMA_VERSION 已升 5，新库走 migrate() 一次到位，两条路径汇合。
  migrateP21SlotColumnsIfMissing(db)
  // issue #10（任务身份）：v5→v6 两列（ollama_task_id/source_session）幂等兜底
  // 每次 open 都跑——同 P2-1 先例。老库（v5 及更早）的列补全靠本函数 +
  // migrateTaskInstancesIfMissing 重建；新库 migrate() 一次到位。
  migrateTaskInstanceColumnsIfMissing(db)
  migrateTaskInstancesIfMissing(db)
  // 2026-12-16：gpu_samples 表幂等建表（同 anomalies 先例，不抢版本号）。
  migrateGpuSamplesIfMissing(db)
  return db
}

/**
 * P1-4（10-task A-3，深度研究书 §五方案 A）：tasks 表加 endpoint/model 两列，
 * **幂等可重跑**——每个加列步骤先查 pragma_table_info 判列存在再 ALTER
 * （SQLite ADD COLUMN 二次执行抛 duplicate column，不是静默跳过；查列是防
 * 「版本号已写但列没加完」与「重复 migrate」两类事故，不是防数据丢——
 * ADD COLUMN 对旧数据天然安全、旧行新列自动 NULL）。
 *
 * 不升 SCHEMA_VERSION：v4 已留给 12-task metrics 表（卡 255）、v5 留给
 * 13-task 三列，抢号会冲突；改挂 openDatabase 每次打开都跑的幂等函数
 * （11-task anomalies 先例，执行日志 12-15 09:45）。schema_version 更新
 * 仍在 migrate 成功后（现状逻辑不动），本函数独立于版本号、重跑安全。
 */
function migrateP14ColumnsIfMissing(db: DatabaseSync): void {
  const cols = db.prepare('PRAGMA table_info(tasks)').all() as { name: string }[]
  const has = (name: string): boolean => cols.some(c => c.name === name)
  if (!has('endpoint')) db.exec('ALTER TABLE tasks ADD COLUMN endpoint TEXT')
  if (!has('model')) db.exec('ALTER TABLE tasks ADD COLUMN model TEXT')
  // by-endpoint 分组 + end_ts 过滤；slow 榜数据量小（7 天保留期）暂不加
  // total_ms 索引，量大再说（《06》10-task 执行书 A-3.3）。
  db.exec('CREATE INDEX IF NOT EXISTS idx_tasks_endpoint ON tasks (endpoint)')
}

/**
 * P2-1（13-task A-3，v4→v5）：tasks 表 slot_reason/f_sim/f_keep 三列**幂等兜底**
 * ——openDatabase 每次打开都跑（同 migrateAnomaliesIfMissing / migrateP14Columns
 * IfMissing 先例）。migrate() 只在 SCHEMA_VERSION 落后时跑一次，老库（v4 及
 * 更早）的列补全依赖本函数；SCHEMA_VERSION 已升 5，新库 migrate() 一次到位。
 *
 * 幂等：每列先查 PRAGMA table_info 再 ALTER（SQLite ADD COLUMN 重复执行抛
 * duplicate column 不是静默跳过；「迁移跑到一半被杀、重启重跑」是真实风险，
 * 深度研究书 §七）。验收判据：连续打开两次不报错、不重复加列（DB-7 具体化）。
 *
 * 范围纪律（13-task 执行书 §二 A-3 / 拍板 #1）：只加三列、不加 lcp_tokens
 * （selected LCP 行无 lcp 字段，lcp 唯一出处 find_better 行无任务前缀，降级
 * 二期）；不加索引（三列只随任务行读取）；不改旧列语义。
 */
function migrateP21SlotColumnsIfMissing(db: DatabaseSync): void {
  const cols = db.prepare('PRAGMA table_info(tasks)').all() as { name: string }[]
  const has = (name: string): boolean => cols.some(c => c.name === name)
  if (!has('slot_reason')) db.exec('ALTER TABLE tasks ADD COLUMN slot_reason TEXT')
  if (!has('f_sim')) db.exec('ALTER TABLE tasks ADD COLUMN f_sim REAL')
  if (!has('f_keep')) db.exec('ALTER TABLE tasks ADD COLUMN f_keep REAL')
}

/**
 * issue #10（任务身份，v5→v6）：tasks 表加 ollama_task_id/source_session 两列，
 * **幂等兜底**每次 open 都跑（同 migrateP21SlotColumnsIfMissing 先例）：
 * - `ollama_task_id`：上游数字 taskId（ollama 侧任务 id，journal 行里的 `task N`）。
 *   task_id 自此承载**内部实例 id**（同一上游 id 的多个生命周期各占一行）。
 *   旧行回填 ollama_task_id = task_id（旧库 task_id 即上游 id，恒等回填零信息损失）。
 * - `source_session`：来源会话标记（本监控进程启动时刻 bootTs，写入时填充）。
 *   区分「同一上游 id 在不同监控会话里的实例」；旧行回填 created_ts（近似）。
 * 幂等：先查 PRAGMA 再 ALTER（ADD COLUMN 重复执行抛 duplicate column 非静默跳过；
 * 「迁移跑到一半被杀、重启重跑」是真实风险）。验收：连续打开两次不报错、不重复加列。
 */
function migrateTaskInstanceColumnsIfMissing(db: DatabaseSync): void {
  const cols = db.prepare('PRAGMA table_info(tasks)').all() as { name: string }[]
  const has = (name: string): boolean => cols.some(c => c.name === name)
  if (!has('ollama_task_id')) db.exec('ALTER TABLE tasks ADD COLUMN ollama_task_id INTEGER')
  if (!has('source_session')) db.exec('ALTER TABLE tasks ADD COLUMN source_session INTEGER')
  // 旧行回填（幂等：只补 NULL）。旧库 task_id 即上游 id。
  db.exec('UPDATE tasks SET ollama_task_id = task_id WHERE ollama_task_id IS NULL')
  db.exec('UPDATE tasks SET source_session = created_ts WHERE source_session IS NULL')
  // 上游 id 反查索引：重启检测/按上游 id 查实例的主路径。
  db.exec('CREATE INDEX IF NOT EXISTS idx_tasks_ollama_task_id ON tasks (ollama_task_id)')
}

/**
 * issue #10（任务身份）：把 v5 及更早库的 task_id 语义从「上游 taskId」升级为
 * 「内部实例 id」。**只处理含上游 id 的旧行**——幂等且可重跑：
 * - 新库（migrate() 已建 ollama_task_id 列且新写入行已填）：所有行都有值，跳过。
 * - 旧库（v5 及更早，task_id 即上游 id）：migrateTaskInstanceColumnsIfMissing 已
 *   补列并回填 ollama_task_id = task_id；本函数再把 task_id 重编号为实例 id
 *   （ollama_task_id 保持上游 id），并同步 task_raw/anomalies 的 task_id 引用。
 *
 * 重编号规则：按 start_ts 升序，每个上游 id 的第一行保留 task_id = 上游 id
 * （恒等，兼容既有单生命周期行为与测试），其余行取 max(task_id)+1。task_raw /
 * anomalies 按「旧 task_id → 新 task_id」映射表同步改写；anomalies 哨兵 -1 不动。
 *
 * 幂等判据：meta.task_instance_remap = 'done' 后跳过。重编号本身可安全重跑
 * （映射表基于当前 task_id 与 ollama_task_id 列，重复执行结果一致）。
 *
 * issue #10 实现注记：**恒等分配下本函数实际不重编号任何行**——首见上游 id 的
 * 实例 id = 上游 id，旧行 task_id 恰等于 ollama_task_id，无需变更；仅当存在
 * 「task_id ≠ ollama_task_id」的行（理论上只可能来自手工插行/异常路径）才走
 * 重编号分支。保留本函数是为了防御该边缘形态，正常 v5→v6 升级是纯加列+回填。
 */
function migrateTaskInstancesIfMissing(db: DatabaseSync): void {
  const done = getMeta(db, 'task_instance_remap')
  if (done === 'done') return
  // 上游 id 列不存在（极老库、连 P1-4 都没有）→ 先补列再回填（兜底）。
  migrateTaskInstanceColumnsIfMissing(db)
  // 是否还有「task_id ≠ ollama_task_id」的行？没有则已是实例 id 形态，标记完成。
  const pending = db.prepare('SELECT COUNT(*) AS n FROM tasks WHERE task_id IS NOT ollama_task_id').get() as { n: number }
  if (pending.n === 0) {
    setMeta(db, 'task_instance_remap', 'done')
    return
  }
  // 旧行（task_id = ollama_task_id）重编号：按 start_ts 升序，每上游 id 首行恒等、
  // 其余取 max(task_id)+1。先算 max，避免与既有 task_id 冲突。
  const maxRow = db.prepare('SELECT COALESCE(MAX(task_id), 0) AS m FROM tasks').get() as { m: number }
  let next = maxRow.m + 1
  const rows = db.prepare('SELECT task_id, ollama_task_id, start_ts FROM tasks WHERE task_id IS NOT ollama_task_id ORDER BY start_ts ASC, task_id ASC').all() as { task_id: number; ollama_task_id: number; start_ts: number }[]
  const seen = new Set<number>()
  const remap = new Map<number, number>() // 旧 task_id → 新 task_id
  for (const r of rows) {
    const up = r.ollama_task_id
    if (!seen.has(up)) {
      seen.add(up)
      remap.set(r.task_id, r.task_id) // 首行恒等
      continue
    }
    // 冲突行：取 next 为新实例 id（同时推进 next，防多行撞同一值）。
    while (remap.has(next) || next === up) next += 1
    remap.set(r.task_id, next)
    next += 1
  }
  if (remap.size === 0) {
    setMeta(db, 'task_instance_remap', 'done')
    return
  }
  db.exec('BEGIN')
  try {
    // tasks：先全部置为负临时值再置正，避免主键冲突（新 id 可能与旧 id 重叠）。
    for (const [oldId] of remap) {
      db.prepare('UPDATE tasks SET task_id = -task_id WHERE task_id = ?').run(oldId)
    }
    for (const [oldId, newId] of remap) {
      db.prepare('UPDATE tasks SET task_id = ? WHERE task_id = ?').run(newId, -oldId)
    }
    // task_raw：按映射表同步改写（仅旧 task_id 在映射表中的行）。
    for (const [oldId, newId] of remap) {
      db.prepare('UPDATE task_raw SET task_id = ? WHERE task_id = ?').run(newId, oldId)
    }
    // anomalies：同上；哨兵 -1 不在映射表（映射表键是正整数旧 task_id），天然不动。
    for (const [oldId, newId] of remap) {
      db.prepare('UPDATE anomalies SET task_id = ? WHERE task_id = ?').run(newId, oldId)
    }
    setMeta(db, 'task_instance_remap', 'done')
    db.exec('COMMIT')
  } catch (e) {
    db.exec('ROLLBACK')
    throw e
  }
}

function getMeta(db: DatabaseSync, key: string): string | null {
  const row = db.prepare('SELECT value FROM meta WHERE key = ?').get(key) as { value: string } | undefined
  return row ? row.value : null
}

function setMeta(db: DatabaseSync, key: string, value: string): void {
  db.prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)').run(key, value)
}

function migrate(db: DatabaseSync): void {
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
      last_event_ts INTEGER,
      -- issue #10（任务身份，v6 新增）：上游数字 taskId（ollama 侧任务 id）。
      -- task_id 自此承载内部实例 id（同一上游 id 多生命周期各占一行）。
      ollama_task_id INTEGER,
      -- issue #10：来源会话标记（监控进程 bootTs；区分不同监控会话的实例）。
      source_session INTEGER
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
  const cols = db.prepare('PRAGMA table_info(tasks)').all() as { name: string }[]
  if (!cols.some(c => c.name === 'last_event_ts')) {
    db.exec('ALTER TABLE tasks ADD COLUMN last_event_ts INTEGER')
  }
  // P2-1（13-task A-3，v4→v5）：tasks 表加 slot_reason/f_sim/f_keep 三列。
  // 幂等惯例与 v3 相同（先查 PRAGMA 再 ALTER，见上）；验收判据「连续打开两次
  // 不报错、不重复加列」（深度研究书 §七）。旧行三列自动 NULL、UI 显示"—"。
  // 不加 lcp_tokens（拍板 #1，二期材料见 13-task 执行书 §六）、不加索引
  // （三列只随任务行读取、无分组/过滤查询）。
  // 注：本函数只在 SCHEMA_VERSION 落后时跑一次；老库（v4 之前）的列补全另有
  // migrateP21SlotColumnsIfMissing 每次 open 幂等兜底（10-task endpoint/model
  // 同例，见该函数注释）。
  if (!cols.some(c => c.name === 'slot_reason')) {
    db.exec('ALTER TABLE tasks ADD COLUMN slot_reason TEXT')
  }
  if (!cols.some(c => c.name === 'f_sim')) {
    db.exec('ALTER TABLE tasks ADD COLUMN f_sim REAL')
  }
  if (!cols.some(c => c.name === 'f_keep')) {
    db.exec('ALTER TABLE tasks ADD COLUMN f_keep REAL')
  }
  db.exec('CREATE INDEX IF NOT EXISTS idx_tasks_start_ts ON tasks (start_ts DESC)')
  db.exec('CREATE INDEX IF NOT EXISTS idx_tasks_end_ts ON tasks (end_ts DESC)')
  db.exec('CREATE INDEX IF NOT EXISTS idx_task_raw_task_id ON task_raw (task_id)')
  // P1-6（12-task A-1，执行书 §二 A-1）：metrics 通用时序容器表 + 两条索引。
  // - 四列：id 自增 PK（与 11-task anomalies、06 规格 SSE/导出/分页单调 id 口径
  //   一次统一）、metric（名枚举由《06》GET /v1/export/metrics 管，store 不做
  //   白名单）、ts（Unix ms，与 tasks/task_raw 一致）、value（TEXT 存 JSON，
  //   node:sqlite 无原生 JSON 列，与 tasks.sampler_params 同惯例）。
  // - idx_metrics_metric_ts (metric, ts)：导出接口按 metric + 时间范围查的主路径。
  // - idx_task_raw_ts (ts)：P1-6 把 task_raw 改按行 ts 独立清理（deleteOldRaw），
  //   深度研究书 §四实测无索引全表扫 ~105ms/次、加 ts 索引空删 ~0.03ms（快 3 个
  //   数量级）；现有 idx_task_raw_task_id (task_id) 对按 ts 清理完全无用。
  // - 永久保留：metrics 不删，清理逻辑不碰（deleteMetrics 不存在）。
  // - 迁移只加表加索引，旧库 tasks/task_raw 数据一律不动（验收 1）。
  db.exec(`
    CREATE TABLE IF NOT EXISTS metrics (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      metric TEXT NOT NULL,
      ts INTEGER NOT NULL,
      value TEXT NOT NULL
    )
  `)
  db.exec('CREATE INDEX IF NOT EXISTS idx_metrics_metric_ts ON metrics (metric, ts)')
  db.exec('CREATE INDEX IF NOT EXISTS idx_task_raw_ts ON task_raw (ts)')
  // P1-5（11-task 阶段 1，《06》四.1）：anomalies 异常事件清单独立表。
  // - 不加外键到 tasks：任务保留期清理（deleteOldTasks）删任务，anomalies 行
  //   必须独立存活，否则"任务删了异常也没了"（《06》四.1、执行书决策 9）。
  // - 唯一索引 (task_id, type, ts)：防 journal 重放（P0-1 --since 追赶重喂同一段
  //   日志）双计。SQLite 唯一索引对 NULL 不去重，故无归属 5xx 用哨兵 -1 不用
  //   NULL（《06》四.4、深度研究书 §三对照实验）。
  // - 索引 (ts DESC) 供列表、(type) 供按类筛选与计数（《06》四.1）。
  // - 版本号说明：11-task 当时 SCHEMA_VERSION 保持 3、不为 anomalies 升 4——
  //   卡 255 已定稿 v4 留给 12-task metrics 表，本任务不抢 4。v4 现已由
  //   12-task（P1-6）正式占用（SCHEMA_VERSION=4）；v5 留给 13-task 三列。
  //   建表放在 openDatabase 每次打开都调的 migrateAnomaliesIfMissing()（幂等
  //   IF NOT EXISTS），老库（v3）升级路径也能拿到表，不依赖版本升级。
}

/**
 * P1-5：anomalies 表幂等建表（CREATE TABLE/INDEX IF NOT EXISTS，连跑两遍不
 * 报错、数据不变）。不依赖 SCHEMA_VERSION 升级（版本号留给 12-task metrics，
 * 卡 255），openDatabase 每次打开都调——老库（v3）升级路径也能拿到表。
 */
function migrateAnomaliesIfMissing(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS anomalies (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      task_id INTEGER NOT NULL,
      type TEXT NOT NULL CHECK(type IN ('truncated','swa-reprocess','http-5xx')),
      ts INTEGER NOT NULL,
      detail TEXT
    )
  `)
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_anomalies_dedupe ON anomalies (task_id, type, ts)')
  db.exec('CREATE INDEX IF NOT EXISTS idx_anomalies_ts ON anomalies (ts DESC)')
  db.exec('CREATE INDEX IF NOT EXISTS idx_anomalies_type ON anomalies (type)')
}

/**
 * 2026-12-16：gpu_samples 表幂等建表（NVIDIA 显卡持续采集落库）。
 * 同 anomalies 先例：不抢 SCHEMA_VERSION 版本号，openDatabase 每次打开都调。
 * 列语义：ts=采样墙钟 ms；gpu=卡序号；pwr=W；temp=°C；sm/mem=利用率 %；
 * fb=帧缓冲已用 MiB。索引 (gpu, ts DESC) 供按卡取历史/最新。
 */
function migrateGpuSamplesIfMissing(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS gpu_samples (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ts INTEGER NOT NULL,
      gpu INTEGER NOT NULL,
      pwr REAL,
      temp REAL,
      sm REAL,
      mem REAL,
      fb INTEGER
    )
  `)
  db.exec('CREATE INDEX IF NOT EXISTS idx_gpu_samples_gpu_ts ON gpu_samples (gpu, ts DESC)')
}

/** Insert one GPU sample. */
export function insertGpuSample(
  db: DatabaseSync,
  s: { ts: number; gpu: number; pwr: number | null; temp: number | null; sm: number | null; mem: number | null; fb: number | null },
): void {
  db.prepare(`
    INSERT INTO gpu_samples (ts, gpu, pwr, temp, sm, mem, fb)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(s.ts, s.gpu, s.pwr, s.temp, s.sm, s.mem, s.fb)
}

/**
 * Query GPU samples for a card within [dayStart, dayEnd), newest first,
 * capped at `limit` rows (then reversed to chronological for the client).
 */
export function queryGpuSamples(
  db: DatabaseSync,
  gpu: number,
  opts: { dayStart?: number | null; dayEnd?: number | null; limit?: number } = {},
): { ts: number; gpu: number; pwr: number | null; temp: number | null; sm: number | null; mem: number | null; fb: number | null }[] {
  const { dayStart = null, dayEnd = null, limit = 86400 } = opts
  let sql = 'SELECT ts, gpu, pwr, temp, sm, mem, fb FROM gpu_samples WHERE gpu = ?'
  const params: SQLInputValue[] = [gpu]
  if (dayStart !== null) { sql += ' AND ts >= ?'; params.push(dayStart) }
  if (dayEnd !== null) { sql += ' AND ts < ?'; params.push(dayEnd) }
  sql += ' ORDER BY ts DESC LIMIT ?'
  params.push(limit)
  const rows = db.prepare(sql).all(...params) as {
    ts: number; gpu: number; pwr: number | null; temp: number | null
    sm: number | null; mem: number | null; fb: number | null
  }[]
  return rows.reverse()
}

/** Delete GPU samples older than cutoff. Returns count deleted. */
export function deleteOldGpuSamples(db: DatabaseSync, cutoffTs: number): number {
  const info = db.prepare('DELETE FROM gpu_samples WHERE ts < ?').run(cutoffTs)
  return Number(info.changes)
}

/** Insert or update a task record. */
export function upsertTask(
  db: DatabaseSync,
  task: Partial<Omit<TaskRecord, 'taskId' | 'startTs' | 'status' | 'lastEventTs'>> & {
    taskId: number
    startTs: number | null
    status?: TaskRecord['status']
    lastEventTs?: number | null
    createdTs?: number
    /**
     * issue #10：上游数字 taskId（ollama 侧任务 id）。写入 tasks.ollama_task_id
     * 列；缺省时回退 taskId（兼容未传该字段的旧调用方，语义 = 实例 id 即上游 id）。
     */
    ollamaTaskId?: number
    /** issue #10：来源会话标记（监控进程 bootTs）。缺省 null（手工插行/旧路径）。 */
    sourceSession?: number | null
  },
): void {
  const now = Date.now()
  // SQLite does not accept booleans; normalize to 0/1/null.
  const bool = (v: boolean | null | undefined): SQLInputValue => (v === null || v === undefined) ? null : (v ? 1 : 0)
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
      endpoint, model,
      slot_reason, f_sim, f_keep,
      ollama_task_id, source_session,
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
      ?,
      ?, ?,
      ?, ?, ?,
      ?, ?,
      ?, ?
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
      endpoint = COALESCE(excluded.endpoint, tasks.endpoint),
      model = COALESCE(excluded.model, tasks.model),
      -- P2-1（13-task A-3）：三列 COALESCE 语义同现有字段——null 不覆盖已有值。
      slot_reason = COALESCE(excluded.slot_reason, tasks.slot_reason),
      f_sim = COALESCE(excluded.f_sim, tasks.f_sim),
      f_keep = COALESCE(excluded.f_keep, tasks.f_keep),
      -- issue #10：上游 id / 来源会话——实例行身份列，冲突更新时不覆盖
      -- （同一实例的这两列恒定；COALESCE 防旧调用方缺省值抹掉已有值）。
      ollama_task_id = COALESCE(excluded.ollama_task_id, tasks.ollama_task_id),
      source_session = COALESCE(excluded.source_session, tasks.source_session),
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
    // P1-4（10-task A-3）：endpoint/model 占位——model 当前恒 null（P2-2 起
    // 填充），endpoint 由状态机 gin 分支赋值（空串已转 null）。
    task.endpoint ?? null, task.model ?? null,
    // P2-1（13-task A-3）：slot 三列（pending-slot 回填的结论字段；null 不覆盖
    // 已有值，COALESCE 语义同现有字段）。
    task.slotReason ?? null, task.fSim ?? null, task.fKeep ?? null,
    // issue #10：上游 id / 来源会话（ollamaTaskId 缺省回退 taskId——旧调用方
    // 兼容；sourceSession 缺省 null）。
    task.ollamaTaskId ?? task.taskId, task.sourceSession ?? null,
    task.createdTs ?? now, now,
  )
}

/**
 * Insert a raw log line for a task.
 *
 * issue #34：ts=null 显式拒写并记日志，不依赖 task_raw.ts 的 NOT NULL
 * 约束抛错（journal 时间戳解析失败行 event.ts=null，原行为约束抛错被
 * fire-and-forget 吞掉 → 原始行无声丢失）。口径与 service.recordAnomalies
 * 的 `event.ts===null return` 守卫一致：无时间戳的行无法参与按 ts 的排序/
 * 保留期清理（deleteOldRaw），拒写是诚实丢弃。签名保留 ts: number | null
 * 不收紧：拒写分支要在运行时判 null，收紧会让调用方守卫编译期强制、拒写
 * 分支变死代码。
 */
export function insertRawLine(db: DatabaseSync, taskId: number, ts: number | null, line: string): void {
  if (ts === null) {
    console.error('ollama-monitor: insertRawLine skipped (ts=null, raw line dropped):', line)
    return
  }
  db.prepare('INSERT INTO task_raw (task_id, ts, line) VALUES (?, ?, ?)').run(taskId, ts, line)
}

/**
 * Query tasks with optional filters.
 *
 * 排序（issue #7）：`ORDER BY start_ts DESC, task_id DESC`——task_id 是主键
 * （每行唯一），作平手裁决键让相同 start_ts 的行有确定次序：相同 start_ts
 * 的行次序确定，翻页不重不漏（平手行按 task_id 降序与整体 start_ts 降序
 * 同向）。idx_tasks_start_ts 单列索引对平手裁决的少量行排序开销可忽略，
 * 不加新索引。
 * 口径说明：此排序只保证「同一数据集内次序确定」，不保证轮询刷新期间
 * 列表窗口不漂移——upsertTask 的 ON CONFLICT 会覆盖 start_ts（task-start
 * 分支把已存在任务的 startTs 刷成 event.ts），已读行可能被上移的行挤出
 * 窗口造成短暂重叠/顺序变化，下个轮询周期收敛，client 端 mergeTasks
 * 去重兜住重复（不是数据丢失）。
 *
 * 时间窗列（issue #5）：timeBy='start'（默认，原语义）dayStart/dayEnd 过滤
 * start_ts；timeBy='end' 过滤 end_ts（完成时间筛选——统计 days 按 end_ts
 * 归天，跨午夜任务从统计下钻用 'end' 才能与统计计数对齐；运行中任务
 * end_ts 为 NULL，SQL 比较天然排除，不另写 IS NOT NULL）。只切换窗口落在
 * 哪一列，不附加「只看已完成」语义（timeBy='end' 且无时间窗时行为与默认
 * 完全一致）。
 *
 * stale 口径（审查修复 finding 1）：scanStale 置 stale 时写 endTs=
 * lastEventTs，stale 行 end_ts 会落进 timeBy='end' 窗口——而 computeStats
 * 只统计 status='completed'。store 层保持「只切列」通用语义，口径对齐由
 * 调用方负责：面板统计下钻经 buildDrillQueryParams 同时带 timeBy=end 与
 * status=completed（src/client/date-filter.ts），列表/total 与统计行同口径。
 */
export function queryTasks(
  db: DatabaseSync,
  { limit = 100, offset = 0, dayStart = null, dayEnd = null, status = null, timeBy = 'start' }: {
    limit?: number
    offset?: number
    dayStart?: number | null
    dayEnd?: number | null
    status?: string | null
    timeBy?: 'start' | 'end'
  } = {},
): TaskRow[] {
  const tsCol = timeBy === 'end' ? 'end_ts' : 'start_ts'
  let sql = 'SELECT * FROM tasks WHERE 1=1'
  const params: SQLInputValue[] = []
  if (dayStart !== null) { sql += ` AND ${tsCol} >= ?`; params.push(dayStart) }
  if (dayEnd !== null) { sql += ` AND ${tsCol} < ?`; params.push(dayEnd) }
  if (status !== null) { sql += ' AND status = ?'; params.push(status) }
  sql += ' ORDER BY start_ts DESC, task_id DESC LIMIT ? OFFSET ?'
  params.push(limit, offset)
  return db.prepare(sql).all(...params) as TaskRow[]
}

/**
 * P0-6: Count tasks with the same filters as queryTasks (two-stage total).
 * Same WHERE construction and parameter order as queryTasks; no limit/offset,
 * no ordering. Used by the v1 list endpoint for `total` (执行书 A-1).
 */
export function countTasks(
  db: DatabaseSync,
  { dayStart = null, dayEnd = null, status = null, timeBy = 'start' }: {
    dayStart?: number | null
    dayEnd?: number | null
    status?: string | null
    timeBy?: 'start' | 'end'
  } = {},
): number {
  const tsCol = timeBy === 'end' ? 'end_ts' : 'start_ts'
  let sql = 'SELECT COUNT(*) FROM tasks WHERE 1=1'
  const params: SQLInputValue[] = []
  if (dayStart !== null) { sql += ` AND ${tsCol} >= ?`; params.push(dayStart) }
  if (dayEnd !== null) { sql += ` AND ${tsCol} < ?`; params.push(dayEnd) }
  if (status !== null) { sql += ' AND status = ?'; params.push(status) }
  const row = db.prepare(sql).get(...params) as { 'COUNT(*)': number } | undefined
  return row?.['COUNT(*)'] ?? 0
}

/** Get a single task by id. */
export function getTask(db: DatabaseSync, taskId: number): TaskRow | null {
  return (db.prepare('SELECT * FROM tasks WHERE task_id = ?').get(taskId) as TaskRow | undefined) ?? null
}

/**
 * issue #10：取上游 taskId 的**当前实例**（task_id 最大 = 最近一个生命周期）。
 * 无行返回 null。加载/重启检测用。
 */
export function getCurrentTaskInstance(db: DatabaseSync, ollamaTaskId: number): TaskRow | null {
  return (db.prepare('SELECT * FROM tasks WHERE ollama_task_id = ? ORDER BY task_id DESC LIMIT 1').get(ollamaTaskId) as TaskRow | undefined) ?? null
}

/**
 * issue #10：为上游 taskId 分配新的内部实例 id。
 * 规则：取全表 max(task_id)+1（保证唯一、单调递增）。首见上游 id 不走本函数
 * （service 侧恒等分配 task_id = 上游 id）；本函数只服务「重启检测命中」的
 * 新实例。返回新实例 id（调用方负责用它建内存对象 + 落库）。
 */
export function allocateTaskInstanceId(db: DatabaseSync): number {
  const row = db.prepare('SELECT COALESCE(MAX(task_id), 0) AS m FROM tasks').get() as { m: number }
  return row.m + 1
}

// ===== P1-5 anomalies（11-task 阶段 1，《06》四）=====

/** 无归属 5xx 的 task_id 哨兵值（《06》四.4：不用 NULL——SQLite 唯一索引对
 *  NULL 不去重，哨兵 -1 与真实 task_id（正整数）不冲突，唯一索引正常去重）。 */
export const ANOMALY_TASK_ID_UNATTRIBUTED = -1

/**
 * 事件到达即写一条 anomaly（《06》四.1 写入时机：each event → one insert，
 * 不做批处理、不做"release 时统一写"）。INSERT OR IGNORE 幂等——重复写入
 * （journal 重放）被唯一索引 (task_id, type, ts) 拦下，条数不变（验收 5）。
 */
export function insertAnomaly(
  db: DatabaseSync,
  a: { taskId: number; type: AnomalyType; ts: number; detail: string | null },
): void {
  db.prepare('INSERT OR IGNORE INTO anomalies (task_id, type, ts, detail) VALUES (?, ?, ?, ?)')
    .run(a.taskId, a.type, a.ts, a.detail)
}

/** 查询 anomalies（ts 降序）。过滤条件与 countAnomalies 完全同构（total 同源）。 */
export function queryAnomalies(
  db: DatabaseSync,
  { limit = 100, offset = 0, type = null, dayStart = null, dayEnd = null }: {
    limit?: number
    offset?: number
    type?: AnomalyType | null
    dayStart?: number | null
    dayEnd?: number | null
  } = {},
): AnomalyRow[] {
  let sql = 'SELECT * FROM anomalies WHERE 1=1'
  const params: SQLInputValue[] = []
  if (type !== null) { sql += ' AND type = ?'; params.push(type) }
  if (dayStart !== null) { sql += ' AND ts >= ?'; params.push(dayStart) }
  if (dayEnd !== null) { sql += ' AND ts < ?'; params.push(dayEnd) }
  sql += ' ORDER BY ts DESC LIMIT ? OFFSET ?'
  params.push(limit, offset)
  return db.prepare(sql).all(...params) as AnomalyRow[]
}

/**
 * issue #10（审查修复）：anomalies 行 join tasks 取**上游 taskId**。
 *
 * 为什么单独一个函数而不是改 queryAnomalies：queryAnomalies 是 store 层
 * 原样行查询（anomalies.test 阶段 1/2 的 DB 层验收依赖 task_id=实例 id
 * 语义）；join 归一是**路由层 API 输出**的职责（《06》四.3 taskId 口径 =
 * 上游 id，与 SSE/Task 对象一致），放这里避免把 store 层语义搅混。
 *
 * join 语义：
 * - `LEFT JOIN tasks`：任务行被保留期清理删掉后 anomalies 行仍存活（《06》
 *   四.1 不加外键），此时 upstreamTaskId=null——调用方（routes）回退输出
 *   实例 id（任务已删，实例 id 不会被新任务复用：新实例 id 只增不减）。
 * - 上游 id 取 `ollama_task_id ?? task_id`：与 rowToTask/loadRecentTasks 同
 *   口径（ollama_task_id 列自 v6 起非空，?? 是防手工插行的兜底）。
 * - 唯一索引 (task_id, type, ts) 保证 join 不会放大行数（tasks.task_id 是主键）。
 * 过滤条件与 queryAnomalies/countAnomalies 完全同构（total 同源承诺不破）。
 */
export function queryAnomaliesWithUpstream(
  db: DatabaseSync,
  { limit = 100, offset = 0, type = null, dayStart = null, dayEnd = null }: {
    limit?: number
    offset?: number
    type?: AnomalyType | null
    dayStart?: number | null
    dayEnd?: number | null
  } = {},
): (AnomalyRow & { upstream_task_id: number | null })[] {
  let sql = `
    SELECT a.*, t.ollama_task_id AS upstream_task_id
    FROM anomalies a LEFT JOIN tasks t ON t.task_id = a.task_id
    WHERE 1=1`
  const params: SQLInputValue[] = []
  if (type !== null) { sql += ' AND a.type = ?'; params.push(type) }
  if (dayStart !== null) { sql += ' AND a.ts >= ?'; params.push(dayStart) }
  if (dayEnd !== null) { sql += ' AND a.ts < ?'; params.push(dayEnd) }
  sql += ' ORDER BY a.ts DESC LIMIT ? OFFSET ?'
  params.push(limit, offset)
  return db.prepare(sql).all(...params) as (AnomalyRow & { upstream_task_id: number | null })[]
}

/**
 * P1-5：计数复用列表同源（《06》四.3「计数不另开接口，total 即带同样过滤
 * 条件的 count」）——WHERE 构造与参数顺序和 queryAnomalies 完全一致，
 * 无 limit/offset、无排序。不另建聚合表或缓存（执行书决策 6）。
 */
export function countAnomalies(
  db: DatabaseSync,
  { type = null, dayStart = null, dayEnd = null }: {
    type?: AnomalyType | null
    dayStart?: number | null
    dayEnd?: number | null
  } = {},
): number {
  let sql = 'SELECT COUNT(*) FROM anomalies WHERE 1=1'
  const params: SQLInputValue[] = []
  if (type !== null) { sql += ' AND type = ?'; params.push(type) }
  if (dayStart !== null) { sql += ' AND ts >= ?'; params.push(dayStart) }
  if (dayEnd !== null) { sql += ' AND ts < ?'; params.push(dayEnd) }
  const row = db.prepare(sql).get(...params) as { 'COUNT(*)': number } | undefined
  return row?.['COUNT(*)'] ?? 0
}

/** Get raw lines for a task. */
export function getRawLines(db: DatabaseSync, taskId: number): { ts: number; line: string }[] {
  return db.prepare('SELECT ts, line FROM task_raw WHERE task_id = ? ORDER BY ts ASC').all(taskId) as { ts: number; line: string }[]
}

// ===== P1-6 metrics 写入/读取接口（12-task A-4，执行书 §二 A-4）=====

/**
 * 写一条 metric（value 为 JS 对象，函数内 JSON.stringify 后存 TEXT）。
 * 逐条 insert，不进 P1-1 批量队列（metrics 是采样时序、量级小，与 11-task
 * anomalies 同口径）。metric 名不做白名单（枚举由《06》GET /v1/export/metrics
 * 参数行管，P2 定义）。本任务不新增 HTTP 路由（`GET /v1/export/metrics` 是
 * P2 的事）。
 */
export function insertMetric(db: DatabaseSync, metric: string, ts: number, value: unknown): void {
  db.prepare('INSERT INTO metrics (metric, ts, value) VALUES (?, ?, ?)')
    .run(metric, ts, JSON.stringify(value))
}

/**
 * P2-2（14-task A-3）：按 (metric, ts) 更新已写入的 metric value。
 * 用途：model-load 双打去重的"合并取后一条"——第一条完成锚已落库（事件
 * 尽早可见），第二条锚（20~30ms 后）到达时把 durationMs 更新成后一条的
 * 值（执行书 §五.3 拍板 #3：合并取后一条，数值略大、更接近真实完成时刻）。
 * 只更新 value 列、不动 metric/ts；命中 0 行（ts 不存在）静默返回。
 * **不是通用 API**——只给双打合并用，别处别用（通用写仍走 insertMetric）。
 */
export function updateMetricValue(db: DatabaseSync, metric: string, ts: number, value: unknown): void {
  db.prepare('UPDATE metrics SET value = ? WHERE metric = ? AND ts = ?')
    .run(JSON.stringify(value), metric, ts)
}

/**
 * 按 metric + 时间范围查 metrics（走 idx_metrics_metric_ts 索引）。
 * dayStart（ts >=）/dayEnd（ts < 开区间）/limit 同 queryTasks 口径。
 */
export function queryMetrics(
  db: DatabaseSync,
  { metric, dayStart = null, dayEnd = null, limit = 1000 }: {
    metric: string
    dayStart?: number | null
    dayEnd?: number | null
    limit?: number
  },
): MetricRow[] {
  let sql = 'SELECT id, metric, ts, value FROM metrics WHERE metric = ?'
  const params: SQLInputValue[] = [metric]
  if (dayStart !== null) { sql += ' AND ts >= ?'; params.push(dayStart) }
  if (dayEnd !== null) { sql += ' AND ts < ?'; params.push(dayEnd) }
  sql += ' ORDER BY ts ASC LIMIT ?'
  params.push(limit)
  return db.prepare(sql).all(...params) as MetricRow[]
}

// ===== P2-3 metrics 聚合查询（15-task A-5，执行书 §二 A-5/A-6）=====
//
// 缓存健康度区的服务端聚合（queryMetrics 默认 limit=1000 会截断 7 天
// cache-pool ~1.2 万行，聚合必须下推 SQL——深度研究书 §六量级复核）。
// 全部走 idx_metrics_metric_ts (metric, ts) 索引；json_extract 取 value
// 字段（node:sqlite 实测可用，Node 22/26 双垫片同行为——value 是 TEXT 存
// JSON、无 schema 校验）。

/** 每小时水位峰值点（降采样后的折线点；peakTs 带毫秒——拍板 #4）。 */
export type CachePoolPeak = {
  /** 小时起点（本地时区整点，ms）。 */
  hourStart: number
  /** 峰值出现时刻（ms，**带毫秒**——同秒双 state 行间隔可低至 0.4s，
   *  秒级截断丢失峰值位置；journal 已改 short-iso-precise 微秒精度）。 */
  peakTs: number
  promptCount: number
  sizeMiB: number
  limitMiB: number
}

/**
 * 每小时水位峰值降采样（7 天窗口 ~170 点，意见书 §三.5 + 讨论书 §四：
 * 峰值水位比逐点更有意义）。按本地时区小时分桶，桶内取 sizeMiB 最大的
 * 一行（并列取 ts 最大 = 后打印的那条——同秒双 state 行"取后一条"口径
 * 在桶内同样成立）。无采样的小时不出点（UI 留白、不补零不显示 0）。
 * dayStart（ts ≥）/dayEnd（ts < 开区间）同 queryMetrics 口径。
 */
export function queryCachePoolPeaks(
  db: DatabaseSync,
  { dayStart, dayEnd }: { dayStart: number; dayEnd: number | null },
): CachePoolPeak[] {
  // 时间窗条件必须拼进**内层**子查询的 WHERE（issue #31）：外层派生表
  // 只输出 hourStart/peakTs/promptCount/sizeMiB/limitMiB/rn，没有 ts 列，
  // 拼在外面直接 "no such column: ts" → 路由 500。而且 dayEnd 若拼外层，
  // 窗口分桶是在未过滤的原始行上做的——最后一个小时桶里 ts ≥ dayEnd 的
  // 行仍会参与取峰，把窗口外的峰值带进来。所以 where 串与参数一并在
  // 内层组装（与 queryCacheSaveStats 的 where 拼接同构）。
  // 桶内最大 sizeMiB 的行：ROW_NUMBER 窗口函数（Node 22/26 内置 SQLite
  // ≥3.25 支持）；并列按 ts DESC 取后一条。
  const where = `metric = 'cache-pool' AND ts >= ?` + (dayEnd !== null ? ' AND ts < ?' : '')
  const params: SQLInputValue[] = dayEnd !== null ? [dayStart, dayEnd] : [dayStart]
  let sql = `
    SELECT hourStart, peakTs, promptCount, sizeMiB, limitMiB FROM (
      SELECT
        (ts / 3600000) * 3600000 AS hourStart,
        ts AS peakTs,
        CAST(json_extract(value, '$.promptCount') AS INTEGER) AS promptCount,
        CAST(json_extract(value, '$.sizeMiB') AS REAL) AS sizeMiB,
        CAST(json_extract(value, '$.limitMiB') AS REAL) AS limitMiB,
        ROW_NUMBER() OVER (
          PARTITION BY (ts / 3600000)
          ORDER BY CAST(json_extract(value, '$.sizeMiB') AS REAL) DESC, ts DESC
        ) AS rn
      FROM metrics
      WHERE ${where}
    ) WHERE rn = 1
  `
  // 外层再排序（窗口函数不保证输出顺序）。
  sql += ' ORDER BY hourStart ASC'
  return db.prepare(sql).all(...params) as CachePoolPeak[]
}

/** 保存耗时统计（P95 卡片 + 配对率 + 冷保存占比小字，拍板 #5/#6）。 */
export type CacheSaveStats = {
  /** P95（ms，7 天窗口、对 saveMs、**排除 saveMs=null 的行**——讨论书 §三-8：
   *  配对拆散的孤儿 update 不进分位，纳入会系统性低估长尾）。无数据 null。 */
  p95Ms: number | null
  /** 参与分位的行数（saveMs 非 null）。 */
  pairedCount: number
  /** 窗口内 cache-save 总行数。 */
  totalCount: number
  /** 配对率 = pairedCount / totalCount（saveMs 非 null 占比；<99% 时 UI 提示，
   *  拍板 #5——配对拆散让 P95 系统性低估长尾，要能看出来）。 */
  pairRate: number | null
  /** 冷保存占比 = 保存前 prompts≤1 的行数 / pairedCount（防用户把"水位低=
   *  保存慢"误读成因果——水位与保存耗时是伪相关，真因冷/热缓存，
   *  深度研究书 §五）。冷保存判据：save 行到达前最近一条 cache-pool 行的
   *  promptCount ≤ 1（含 0）。无配对行时 null。 */
  coldRatio: number | null
  /** 冷保存行数（saveMs 非 null 且保存前 prompts≤1）。 */
  coldCount: number
}

/**
 * 保存耗时统计（P95 + 配对率 + 冷保存占比）。dayStart（ts ≥）/dayEnd
 * （ts < 开区间）同 queryMetrics 口径。
 *
 * P95 用 SQLite percentile 聚合（Node 26 内置 SQLite 实测可用，
 * `percentile(x, 95)` 两参数语法；stats.ts hasPercentile 能力探测同惯例）；
 * 探测失败回退内存分位（percentileInMemory 同算法，linear-interp）。
 * 冷保存占比：对每条 saveMs 非 null 的 cache-save 行，找它 ts 之前最近
 * 一条 cache-pool 行的 promptCount——SQL 相关子查询（metrics 行数小、
 * 走索引，7 天 ~1.6 万行可接受）。
 */
export function queryCacheSaveStats(
  db: DatabaseSync,
  { dayStart, dayEnd }: { dayStart: number; dayEnd: number | null },
): CacheSaveStats {
  // where 子句占位符与 params 一一对应：dayStart 恒在（ts >= ?），dayEnd
  // 可选（ts < ? 开区间）。
  const where = "metric = 'cache-save' AND ts >= ?" + (dayEnd !== null ? ' AND ts < ?' : '')
  const params: SQLInputValue[] = dayEnd !== null ? [dayStart, dayEnd] : [dayStart]
  // 总量 + 配对量（saveMs 非 null）。
  const counts = db.prepare(`
    SELECT COUNT(*) AS total,
           SUM(CASE WHEN json_extract(value, '$.saveMs') IS NOT NULL THEN 1 ELSE 0 END) AS paired
    FROM metrics WHERE ${where}
  `).get(...params) as { total: number; paired: number | null }
  const totalCount = counts.total
  const pairedCount = counts.paired ?? 0
  // P95（排除 saveMs=null）：先试 SQL 下推，失败回退内存分位。
  let p95Ms: number | null = null
  try {
    const row = db.prepare(`
      SELECT percentile(CAST(json_extract(value, '$.saveMs') AS REAL), 95) AS p95
      FROM metrics WHERE ${where} AND json_extract(value, '$.saveMs') IS NOT NULL
    `).get(...params) as { p95: number | null } | undefined
    p95Ms = row?.p95 ?? null
  } catch {
    // 能力探测失败（旧 Node 无 percentile）：回退内存分位。
    const rows = db.prepare(`
      SELECT CAST(json_extract(value, '$.saveMs') AS REAL) AS saveMs
      FROM metrics WHERE ${where} AND json_extract(value, '$.saveMs') IS NOT NULL
    `).all(...params) as { saveMs: number }[]
    const vals = rows.map(r => r.saveMs).filter(v => typeof v === 'number' && isFinite(v))
    if (vals.length > 0) {
      const sorted = [...vals].sort((a, b) => a - b)
      const rank = (sorted.length - 1) * 0.95
      const lo = Math.floor(rank)
      const hi = Math.ceil(rank)
      p95Ms = lo === hi ? sorted[lo]! : sorted[lo]! + (sorted[hi]! - sorted[lo]!) * (rank - lo)
    }
  }
  // 冷保存占比：saveMs 非 null 行中，保存前最近一条 cache-pool 行
  // promptCount ≤ 1 的占比。相关子查询（每行找之前最近的 pool 行）。
  const cold = db.prepare(`
    SELECT COUNT(*) AS coldCount FROM metrics cs
    WHERE cs.metric = 'cache-save' AND cs.ts >= ? AND json_extract(cs.value, '$.saveMs') IS NOT NULL
      AND (
        SELECT CAST(json_extract(cp.value, '$.promptCount') AS INTEGER)
        FROM metrics cp
        WHERE cp.metric = 'cache-pool' AND cp.ts <= cs.ts
        ORDER BY cp.ts DESC LIMIT 1
      ) <= 1
    ${dayEnd !== null ? 'AND cs.ts < ?' : ''}
  `).all(...(dayEnd !== null ? [dayStart, dayEnd] : [dayStart])) as { coldCount: number }[]
  const coldCount = cold[0]?.coldCount ?? 0
  return {
    p95Ms,
    pairedCount,
    totalCount,
    pairRate: totalCount > 0 ? pairedCount / totalCount : null,
    coldRatio: pairedCount > 0 ? coldCount / pairedCount : null,
    coldCount,
  }
}

/**
 * Delete tasks older than cutoff. Returns count of deleted tasks.
 *
 * issue #2：删除直接按 end_ts 条件进行（不再先 SELECT 再按 id 逐个绑定 IN
 * 删除）——旧实现每个 id 占一个 SQL 变量，SQLite 参数上限（SQLite ≤32766、
 * node:sqlite 报 SQLITE_MAX_VARIABLE_NUMBER）在停机积压/缩短保留期攒出大批
 * 过期任务时抛 "too many SQL variables"，清理被阻断且下一轮仍选中整批、
 * 永远删不动。新实现单条 DELETE 只绑一个 cutoff 变量，行数无上限；返回
 * changes 即实际删除数（DELETE RETURNING task_id 同语句返回被删 id，
 * cleanupTimer 用它做内存同步，不再先扫一遍）。
 *
 * P1-6（12-task A-2）语义收窄：**只删 tasks 行，不再级联删 task_raw**。
 * task_raw 改由 deleteOldRaw 按行 ts 独立清理（过期且无未结束父任务的行才删，
 * issue #1 后含任务行已删的孤儿行）——若继续级联，任务按 taskRetentionDays
 * 删时 raw 一起走，rawRetentionDays 形同虚设（意见书 §三.2 坑 A）。
 * running 任务（end_ts NULL）永不清理。
 */
export function deleteOldTasks(db: DatabaseSync, cutoffTs: number): number {
  const info = db.prepare('DELETE FROM tasks WHERE end_ts IS NOT NULL AND end_ts < ?').run(cutoffTs)
  return Number(info.changes)
}

/**
 * issue #2：删除早于 cutoff 的任务并返回被删任务的 id（供 cleanupTimer
 * 删除成功后同步内存 tasks Map 与 unmatched 集合）。与 deleteOldTasks 同一
 * 判据（end_ts IS NOT NULL AND end_ts < ?），同一语句 DELETE RETURNING
 * task_id 返回全部被删 id——单变量绑定，行数无上限，无参数上限风险。
 *
 * 与 deleteOldTasks 分开两个函数：deleteOldTasks 是 store.js 垫片既有导出、
 * 被既有测试直接调用（签名 number 不变）；返回 id 列表的新能力由本函数承担，
 * cleanupTimer 改用本函数（一次扫描 = 删除 + 拿 id，消除旧实现
 * listExpiredTaskIds 先扫一遍再删的重复扫描）。
 */
export function deleteOldTasksReturningIds(db: DatabaseSync, cutoffTs: number): number[] {
  const rows = db.prepare('DELETE FROM tasks WHERE end_ts IS NOT NULL AND end_ts < ? RETURNING task_id').all(cutoffTs) as { task_id: number }[]
  return rows.map(r => r.task_id)
}

/**
 * P1-6（12-task A-2，执行书 §二 A-2 / 讨论书三.1 选项 A / 深度研究书 §2.3
 * 候选 C）：task_raw **按行删除已过期且没有关联未结束任务的原始日志，包括
 * 父任务已删除的孤儿行**。
 * issue #1 修正孤儿行盲区：判据从"父任务存在且已结束"改为"ts 过期 且 不存在
 * 关联的未结束任务"（NOT EXISTS）——父任务行已删的孤儿行也能被清掉。
 *
 * - 按行 ts：raw 行独立过期（rawRetentionDays 真正生效），不跟随任务删除。
 * - 未结束保护（NOT EXISTS 未结束父任务）：running 悬挂任务的 raw 行不动，
 *   等 P0-2 收口脏 running 后再进轨道——不制造"任务在、原始行先没了"的新
 *   半截数据（生产库实测 1 条卡死 47.8h 脏 running 行 202041 + 17 行 raw，
 *   若不限定未结束保护，其 raw 会先于任务消失）。父任务行已删（孤儿行）
 *   等价于"没有未结束父任务"，行 ts 过期即删（issue #1 前 deleteOldTasks
 *   删任务行后，其 raw 行永远匹配不到、变孤儿占磁盘）。
 * - 配合 A-1 的 idx_task_raw_ts (ts) 索引（深度研究书 §四：无索引全表扫
 *   ~105ms/次、加索引空删 ~0.03ms）。
 * - 固有代价（讨论书 §二.2）："任务在、raw 行先过期"是按行 ts 清理的常态，
 *   不是 bug；详情页查不到 raw 行显示"原始日志已过期清理"占位（UI 口径见
 *   《02-设计书》）。
 *
 * Returns count of deleted raw rows.
 */
export function deleteOldRaw(db: DatabaseSync, rawCutoffTs: number): number {
  const info = db.prepare(`
    DELETE FROM task_raw
    WHERE ts < ?
      AND NOT EXISTS (
        SELECT 1 FROM tasks t WHERE t.task_id = task_raw.task_id AND t.end_ts IS NULL
      )
  `).run(rawCutoffTs)
  return Number(info.changes)
}

/**
 * P0-4 A-4：列出将被保留期清理的任务 id（end_ts 非空且早于 cutoff）。
 * 保留为只读预演/观测接口；cleanupTimer 的删除+取 id 已改走
 * deleteOldTasksReturningIds（issue #2：单条 DELETE RETURNING，一次扫描，
 * 不再先扫一遍再删）。running 任务（end_ts NULL）永不被列出。
 */
export function listExpiredTaskIds(db: DatabaseSync, cutoffTs: number): number[] {
  const rows = db.prepare('SELECT task_id FROM tasks WHERE end_ts IS NOT NULL AND end_ts < ?').all(cutoffTs) as { task_id: number }[]
  return rows.map(r => r.task_id)
}

/** Migrate old .bak JSON records into SQLite. */
export function migrateFromBak(db: DatabaseSync, bakDir: string): number {
  let files: string[]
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
        // issue #10：.bak 记录只有上游 taskId（无实例概念），恒等回填——
        // 实例 id = 上游 id（首见分配），source_session 用 startTs 近似。
        ollamaTaskId: record.taskId,
        sourceSession: record.startTs ?? null,
      })
      count += 1
    } catch { /* skip malformed */ }
  }
  return count
}