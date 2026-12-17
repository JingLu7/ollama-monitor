/**
 * 共享样式令牌（07-task A-6）：S 卡片/标签/值/标题/徽标。原样迁。
 */

export const S = {
  card: {
    background: 'var(--dsw-alias-bg-layer-1)',
    border: '1px solid var(--dsw-alias-border-l1)',
    borderRadius: 8,
    padding: '10px 12px',
    marginBottom: 8,
    cursor: 'pointer',
  },
  label: { color: 'var(--dsw-alias-label-secondary)', fontSize: 12 },
  value: { color: 'var(--dsw-alias-label-primary)', fontWeight: 500, fontSize: 12 },
  sectionTitle: { fontSize: 13, fontWeight: 600, marginBottom: 8, color: 'var(--dsw-alias-label-primary)' },
  badge: (bg: string, fg: string) => ({
    fontSize: 11, padding: '1px 8px', borderRadius: 4,
    background: bg, color: fg, fontWeight: 500,
  }),
} as const;

/** API 任务对象（camelCase 直读，方案 C：无 snake 转换层）。 */
export interface ApiTaskClient {
  taskId: number
  startTs: number
  endTs: number | null
  status: 'running' | 'completed' | 'stale'
  promptTokens: number | null
  cacheHit: boolean | null
  cacheNPast: number | null
  cacheSource: string | null
  prefillMs: number | null
  prefillTokens: number | null
  prefillMsPerToken: number | null
  prefillTokPerSec: number | null
  decodeMs: number | null
  decodeTokens: number | null
  decodeMsPerToken: number | null
  decodeTokPerSec: number | null
  totalMs: number | null
  totalTokens: number | null
  truncated: boolean | null
  releaseNTokens: number | null
  liveGen: number | null
  liveTg: number | null
  // P1-3（09-task A-5）：prefill 实时进度，仅 running 任务有值（路由层
  // mergeLiveProgress 合并内存值；DB 无列、不持久化）。completed/stale 为 null。
  livePromptProgress: number | null
  livePromptTokPerSec: number | null
  httpStatus: number | null
  httpSeconds: number | null
  httpIp: string | null
  httpMethod: string | null
  httpPath: string | null
  httpLocal: boolean | null
  // P1-4（10-task A-5）：endpoint = GIN 行 path 去 query 的纯路径（与 httpPath
  // 同源）；为 null/空时卡片回退显示 httpPath（防御性 ||，空串也回退）。
  endpoint: string | null
  // P1-4（10-task A-3）：model 占位，当前版本恒 null（P2-2 起填充）。
  model: string | null
  memoryMiB: number | null
  memoryCheckpoints: number | null
  samplerParams: string | null
  checkpointCount: number | null
  checkpointSizeMiB: number | null
  graphsReused: number | null
  graphReallocsSame: number | null
  graphReallocsChanged: number | null
  slotId: number | null
  nCtxSlot: number | null
  nKeep: number | null
  initSamplerMs: number | null
  // P2-1（13-task A-6）：slot 选择三字段（pending-slot 回填的结论）。
  // 旧任务三列 NULL（迁移后常态）→ 卡片不显示徽标、详情显示"—"。
  slotReason: string | null
  fSim: number | null
  fKeep: number | null
  lastEventTs: number
  createdAt: number
}

/** /stats 响应（today + days + bySlot）。 */
export interface StatsClient {
  today: {
    taskCount: number
    promptTokens: number
    outputTokens: number
    cacheHits: number
    cacheMisses: number
    cacheReadTokens: number
    totalTokens: number
    truncated: number
  }
  days: ({
    dayStart: number
    taskCount: number
    promptTokens: number
    outputTokens: number
    cacheHits: number
    cacheMisses: number
    cacheReadTokens: number
    totalTokens: number
    truncated: number
  })[]
  // P2-1（13-task A-6，《06》bySlot 字段定义 8 字段）：按 slot 分组的缓存命中率。
  // 当前 NUM_PARALLEL=1 下只有一行 slot 0（已知数据形态不是缺陷，UI 注明）。
  // 可选字段——旧版 host 未实现时缺省，面板按空数组处理。
  bySlot?: SlotStatsClient[]
  busy: boolean
  timestamp: number
}

/** P2-1（13-task A-6）：bySlot 数组元素（《06》字段定义 8 字段写死）。 */
export interface SlotStatsClient {
  slotId: number | null
  taskCount: number
  cacheHits: number
  cacheMisses: number
  cacheHitRate: number | null
  promptTokens: number
  cacheReadTokens: number
  tokenCacheHitRate: number | null
}

/** 详情响应原始行。 */
export interface RawLineClient { ts: number; line: string }

/**
 * P1-5（11-task《06》四.3）：anomaly 对象（API 输出形态）。
 * taskId=-1（unattributed=true）= 未关联任务（无归属 5xx），UI 置灰不可点。
 * type 三档：truncated/http-5xx 归 fault（红），swa-reprocess 归 signal（蓝，
 * 语义准确：性能/配置信号不是任务故障，《06》四.2）。
 */
export interface AnomalyClient {
  id: number
  taskId: number
  type: 'truncated' | 'swa-reprocess' | 'http-5xx'
  ts: number
  detail: string | null
  unattributed: boolean
}

/** /v1/anomalies 响应。total 为带同样过滤条件的计数（与列表同源）。 */
export interface AnomaliesResponseClient {
  anomalies: AnomalyClient[]
  total: number
  timestamp: number
}