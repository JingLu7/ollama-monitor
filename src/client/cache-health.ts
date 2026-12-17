/**
 * P2-3（15-task A-6，执行书 §二）：主面板"缓存健康度"区。
 *
 * 三块（执行书步骤 6.1 + 拍板 #4/#5/#6）：
 * - 当前水位卡片：prompt 数、sizeMiB、离上限%（= sizeMiB/limitMiB×100，
 *   **只按 MiB 算**，意见书 §二.2a）；数据取最新一条 state 行（同秒取后
 *   打印的，深度研究书 §四：两次连续更新取最后一条）。
 * - 水位折线：复用 14-task 的 SamplingChart SVG 组件（~80 行内联、零依赖）；
 *   7 天窗口；**每小时峰值降采样**（意见书 §三.5 + 讨论书 §四：峰值水位比
 *   逐点更有意义，点数降到 ~170）；**峰值原始 ts 带毫秒**（拍板 #4）——
 *   悬停/标题显示"峰值出现在 12-16 15:23:41.541"；无采样日留白、不报错
 *   不显示 0。数据走 GET /v1/cache/peaks（queryMetrics 默认 limit=1000
 *   截断 7 天 ~1.2 万行，聚合下推 SQL）。
 * - 保存耗时 P95 卡片：显示"保存耗时 P95（7 天）"，数值来自 SQL 分位计算
 *   （排除 saveMs=null 的行，讨论书 §三-8）；**加"配对率 + 冷保存占比"
 *   小字**（拍板 #5/#6，深度研究书 §五.3 方案 a）：配对率 = 窗口内 saveMs
 *   非 null 的占比（低于 99% 时提示，防 P95 低估长尾）；冷保存占比 = 保存
 *   前 prompts≤1 的占比（防用户把"水位低=保存慢"误读成因果——水位与保存
 *   耗时是伪相关，真因冷/热缓存）。数据走 GET /v1/cache/save-stats。
 *
 * 与 ModelEventsSection 同构：组件自轮询（POLL_MS 一致）、fetch 失败显示
 * 占位不抛、无数据留白。
 */
import * as React from 'react'
import { fmtNum, fmtMiB } from './format.ts'
import { S } from './styles.ts'
import { SamplingChart, type MetricPoint, type SeriesSpec } from './model-events.ts'

const h = React.createElement

const API_PEAKS = '/api/ollama-monitor/v1/cache/peaks';
const API_SAVE_STATS = '/api/ollama-monitor/v1/cache/save-stats';
// 轮询间隔与主面板一致（panel.ts POLL_MS=2000）；缓存行峰值每秒约 0.6 条、
// 数据密集，2s 轮询与模型事件区同口径。
const CACHE_HEALTH_POLL_MS = 2000;
const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;
/** 配对率提示阈值（拍板 #5：低于 99% 时 UI 提示，防 P95 系统性低估长尾）。 */
const PAIR_RATE_WARN_THRESHOLD = 0.99;

/** /v1/cache/peaks 响应元素（store.queryCachePoolPeaks 同形）。 */
export interface CachePoolPeak {
  hourStart: number
  /** 峰值出现时刻（ms，带毫秒——拍板 #4）。 */
  peakTs: number
  promptCount: number
  sizeMiB: number
  limitMiB: number
}

/** /v1/cache/save-stats 响应 stats（store.queryCacheSaveStats 同形）。 */
export interface CacheSaveStats {
  p95Ms: number | null
  pairedCount: number
  totalCount: number
  pairRate: number | null
  coldRatio: number | null
  coldCount: number
}

// ===== 纯显示逻辑（可单测，不渲染 DOM——p21-ui.test.ts 同手法）=====

/**
 * 当前水位卡片取值：最新一条 state 行（同秒取后打印的——peaks 接口已按
 * 桶内 ts DESC 取后一条；"当前"取全部 peaks 中 ts 最大那条的原始水位）。
 * 折线数据是降采样峰值，当前水位要的是**最新原始 state 行**——从 peaks
 * 里取 peakTs 最大的点近似（该点即最近一小时峰值；严格"最新一条"需
 * /v1/metrics?metric=cache-pool 拉尾部，但 7 天 ~1.2 万行超 limit，故用
 * peaks 尾部点 + 最新一小时的峰值近似——同小时内的最新 state 行与峰值
 * 差异在提示文案里注明"最近峰值"语义，不假装是精确当前值）。
 * 返回 null = 无数据（UI 显示占位）。
 */
export function currentWaterLevel(peaks: CachePoolPeak[] | null): { promptCount: number; sizeMiB: number; limitMiB: number; peakTs: number } | null {
  if (peaks === null || peaks.length === 0) return null;
  let latest = peaks[0]!;
  for (const p of peaks) if (p.peakTs > latest.peakTs) latest = p;
  return { promptCount: latest.promptCount, sizeMiB: latest.sizeMiB, limitMiB:latest.limitMiB, peakTs: latest.peakTs };
}

/** 离上限百分比（只按 MiB 算，意见书 §二.2a；limitMiB ≤ 0 或缺失返回 null）。 */
export function waterLevelPct(sizeMiB: number, limitMiB: number): number | null {
  if (!Number.isFinite(limitMiB) || limitMiB <= 0) return null;
  return (sizeMiB / limitMiB) * 100;
}

/** 峰值时刻格式化（带毫秒，拍板 #4）："12-16 15:23:41.541"。 */
export function fmtPeakTs(ts: number): string {
  const d = new Date(ts);
  const pad = (n: number, w = 2) => String(n).padStart(w, '0');
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${pad(d.getMilliseconds(), 3)}`;
}

/** P95 卡片小字：配对率 + 冷保存占比（拍板 #5/#6 方案 a）。
 *  配对率低于 99% 时带提示文案（防 P95 系统性低估长尾）。
 *  返回 null = 无数据（小字不显示）。 */
export function saveStatsSubtext(stats: CacheSaveStats | null): string | null {
  if (stats === null || stats.totalCount === 0) return null;
  const parts: string[] = [];
  if (stats.pairRate !== null) {
    const pct = (stats.pairRate * 100).toFixed(1);
    parts.push(stats.pairRate < PAIR_RATE_WARN_THRESHOLD
      ? `配对率 ${pct}%（低于 99%，P95 可能低估长尾）`
      : `配对率 ${pct}%`);
  }
  if (stats.coldRatio !== null) {
    parts.push(`冷保存占比 ${(stats.coldRatio * 100).toFixed(0)}%`);
  }
  return parts.length > 0 ? parts.join(' · ') : null;
}

// ===== 数据拉取 =====

async function fetchPeaks(): Promise<CachePoolPeak[] | null> {
  try {
    const dayStart = Date.now() - SEVEN_DAYS_MS;
    const res = await fetch(`${API_PEAKS}?dayStart=${dayStart}`, { cache: 'no-store' });
    if (!res.ok) return null;
    const body = await res.json() as { peaks?: CachePoolPeak[] };
    return Array.isArray(body.peaks) ? body.peaks : [];
  } catch {
    return null;
  }
}

async function fetchSaveStats(): Promise<CacheSaveStats | null> {
  try {
    const dayStart = Date.now() - SEVEN_DAYS_MS;
    const res = await fetch(`${API_SAVE_STATS}?dayStart=${dayStart}`, { cache: 'no-store' });
    if (!res.ok) return null;
    const body = await res.json() as { stats?: CacheSaveStats };
    return body.stats ?? null;
  } catch {
    return null;
  }
}

// ===== 组件 =====

/** 当前水位卡片（prompt 数 / MiB / 离上限%）。 */
function WaterLevelCard({ level }: { level: { promptCount: number; sizeMiB: number; limitMiB: number; peakTs: number } | null }) {
  if (level === null) {
    return h('div', { style: { fontSize: 12, color: 'var(--dsw-alias-label-secondary)', padding: '4px 0' } }, '暂无水位数据');
  }
  const pct = waterLevelPct(level.sizeMiB, level.limitMiB);
  return h('div', { style: { display: 'flex', gap: 16, flexWrap: 'wrap', padding: '4px 0', alignItems: 'baseline' } },
    h('span', null,
      h('span', { style: S.label }, 'prompt 数 '),
      h('span', { style: { fontSize: 16, fontWeight: 600, color: 'var(--dsw-alias-label-primary)' } }, fmtNum(level.promptCount)),
    ),
    h('span', null,
      h('span', { style: S.label }, '水位 '),
      h('span', { style: { fontSize: 16, fontWeight: 600, color: 'var(--dsw-alias-label-primary)' } }, fmtMiB(level.sizeMiB)),
    ),
    h('span', null,
      h('span', { style: S.label }, '离上限 '),
      h('span', {
        style: {
          fontSize: 16, fontWeight: 600,
          color: pct !== null && pct >= 90 ? 'var(--dsw-alias-state-error-primary)' : 'var(--dsw-alias-label-primary)',
        },
      }, pct !== null ? `${pct.toFixed(1)}%` : '—'),
    ),
    h('span', { style: { fontSize: 11, color: 'var(--dsw-alias-label-secondary)' } }, `最近峰值 ${fmtPeakTs(level.peakTs)}`),
  );
}

/** 保存耗时 P95 卡片（+ 配对率/冷保存占比小字，拍板 #5/#6）。 */
function SaveP95Card({ stats }: { stats: CacheSaveStats | null }) {
  if (stats === null || stats.p95Ms === null) {
    return h('div', { style: { fontSize: 12, color: 'var(--dsw-alias-label-secondary)', padding: '4px 0' } }, '暂无保存耗时数据');
  }
  const sub = saveStatsSubtext(stats);
  return h('div', { style: { padding: '4px 0' } },
    h('div', { style: { display: 'flex', gap: 16, alignItems: 'baseline' } },
      h('span', { style: S.label }, '保存耗时 P95（7 天） '),
      h('span', { style: { fontSize: 16, fontWeight: 600, color: 'var(--dsw-alias-label-primary)' } }, `${stats.p95Ms.toFixed(1)} ms`),
      h('span', { style: { fontSize: 11, color: 'var(--dsw-alias-label-secondary)' } }, `（配对 ${fmtNum(stats.pairedCount)}/${fmtNum(stats.totalCount)} 条）`),
    ),
    sub !== null
      ? h('div', { style: { fontSize: 11, color: 'var(--dsw-alias-label-secondary)', marginTop: 2 } }, sub)
      : null,
  );
}

/** 缓存健康度区（主面板内区块，与"今日统计""模型事件"并列）。 */
export function CacheHealthSection() {
  const [peaks, setPeaks] = React.useState<CachePoolPeak[] | null>(null);
  const [stats, setStats] = React.useState<CacheSaveStats | null>(null);

  React.useEffect(() => {
    let alive = true;
    const tick = async () => {
      const [p, s] = await Promise.all([fetchPeaks(), fetchSaveStats()]);
      if (!alive) return;
      setPeaks(p);
      setStats(s);
    };
    void tick();
    const poll = setInterval(() => { void tick(); }, CACHE_HEALTH_POLL_MS);
    return () => { alive = false; clearInterval(poll); };
  }, []);

  const level = currentWaterLevel(peaks);
  // 折线序列：sizeMiB 单序列（峰值降采样点；limitMiB 是常量分母不上线）。
  const chartPoints: MetricPoint[] = (peaks ?? []).map(p => ({ ts: p.peakTs, value: { sizeMiB: p.sizeMiB, promptCount: p.promptCount } }));
  const series: SeriesSpec[] = [{ label: '水位峰值', field: 'sizeMiB', color: 'var(--dsw-alias-brand-primary)' }];

  return h('div', { style: { ...S.card, cursor: 'default', marginBottom: 16 } },
    h('div', { style: S.sectionTitle }, '缓存健康度'),
    // 当前水位卡片。
    h('div', { style: { fontSize: 12, fontWeight: 600, color: 'var(--dsw-alias-label-primary)', margin: '6px 0 2px' } }, '当前水位'),
    peaks === null
      ? h('div', { style: { fontSize: 12, color: 'var(--dsw-alias-label-secondary)' } }, '加载中…')
      : h(WaterLevelCard, { level }),
    // 水位折线（每小时峰值降采样，7 天窗口）。
    h('div', { style: { fontSize: 12, fontWeight: 600, color: 'var(--dsw-alias-label-primary)', margin: '10px 0 2px' } }, '水位峰值（7 天，每小时降采样）'),
    peaks === null
      ? h('div', { style: { fontSize: 12, color: 'var(--dsw-alias-label-secondary)' } }, '加载中…')
      : h(SamplingChart, { points: chartPoints, series }),
    // 保存耗时 P95 卡片。
    h('div', { style: { fontSize: 12, fontWeight: 600, color: 'var(--dsw-alias-label-primary)', margin: '10px 0 2px' } }, '保存耗时'),
    stats === null
      ? h('div', { style: { fontSize: 12, color: 'var(--dsw-alias-label-secondary)' } }, '加载中…')
      : h(SaveP95Card, { stats }),
  );
}
