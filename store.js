// 垫片（2026-12-16 修复：指向 tsdown 编译产物 lib/store.js，不再直接 re-export TS 源）。
// lib/store.js 由 src/store-entry.ts 构建，合并了 store.ts 与 stats.ts 的全部导出。
export {
  openDatabase, upsertTask, insertRawLine, queryTasks, countTasks, getTask,
  getRawLines, deleteOldTasks, listExpiredTaskIds, migrateFromBak,
  computeStats, queryByEndpoint, querySlowTasks,
  insertAnomaly, queryAnomalies, countAnomalies, ANOMALY_TASK_ID_UNATTRIBUTED,
} from './lib/store.js'
