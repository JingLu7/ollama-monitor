/**
 * P2-2（14-task A-6，执行书 §二）：主面板"模型事件"区。
 *
 * 三块（执行书步骤 6.1 + 拍板 #2）：
 * - 加载时间线：每条加载事件一行（时间/模型名/durationMs/layers A/B/
 *   kvBufferMiB 主 KV；indexerKvMiB 可选列、有值才显示）。
 * - SVG 折线图（~80 行内联、零依赖，不引重型图表库）：两张——显存
 *   （free/available 双序列）、内存（free）；7 天窗口；**采样点连线**
 *   （事件驱动采样、非等距时序，点之间不插值不补零）；无采样日留白、
 *   不报错不显示 0。**组件签名按"metric 名 + 点数组"设计，P2-3
 *   （15-task）cache-pool 折线直接复用**（15-task 讨论书 §五-3 确认）。
 * - 当前驻留卡片（拍板 #2）：面板顶部快照——模型名、size_vram、
 *   expires_at、context_length，数据来自一次 GET /api/ollama-monitor/ps
 *   （host 代理 ollama 官方 /api/ps）；**不存 metrics、不做折线、不轮询
 *   时序**（轮询间隔与面板一致、只取快照）；ollama 不可达时显示
 *   "驻留信息不可用"不报错。
 *
 * 已知局限（《06》字段字典声明，验收 2 文案）：单卡 4090 常驻下 gpu
 * memory 值恒定（实测 20 条全 46.5/47.0 GiB），折线是平线属正常不是
 * bug，该字段区分度在多卡/争抢场景才出现。
 */
import * as React from 'react'
import { fmtDuration, fmtNum, fmtMiB, fmtTime, fmtDate } from './format.ts'
import { S } from './styles.ts'

const h = React.createElement

const API_PS = '/api/ollama-monitor/ps';
const API_METRICS = '/api/ollama-monitor/v1/metrics';
// 轮询间隔与主面板一致（panel.ts POLL_MS=2000）；metrics 数据稀疏（事件驱动
// 采样），2s 拉一次无压力（单条 SQL、走 idx_metrics_metric_ts）。
const MODEL_EVENTS_POLL_MS = 2000;
// 7 天窗口（ms）。
const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;
// 时间线最多显示条数（倒序取最近；防 DOM 无限增长）。
const TIMELINE_MAX = 50;

// ===== 类型（/v1/metrics 响应，字段字典《06》三）=====

/** metrics 点（/v1/metrics points 元素同形；P2-3 cache-health 折线复用）。 */
export interface MetricPoint { ts: number; value: Record<string, unknown> }

interface ModelLoadPoint {
  ts: number
  value: {
    durationMs: number
    model: string | null
    layersOffloaded: { gpu: number; total: number } | null
    kvBufferMiB: number | null
    indexerKvMiB: number | null
    kvCells: number | null
    kvLayers: number | null
    gpuFreeMiB: number | null
    sysFreeMiB: number | null
  }
}

interface PsModel {
  name: string
  size_vram: number
  expires_at: string
  context_length: number
}
interface PsResponse { models: PsModel[] }

/** /api/ollama-monitor/ps 响应快照（available=false = ollama 不可达）。 */
export interface PsSnapshot { available: boolean; models: PsModel[] }

// ===== 当前驻留卡片（拍板 #2）=====

/** 把字节数转成人类可读（GiB/MiB 取一档，与 journal 口径一致 ×1024）。 */
function fmtBytes(bytes: number): string {
  const gib = bytes / (1024 ** 3);
  if (gib >= 1) return gib.toFixed(1) + ' GiB';
  return Math.round(bytes / (1024 ** 2)) + ' MiB';
}

/** expires_at（ISO 串）转"还剩多久"文案；解析失败返回原串。 */
function fmtExpires(expiresAt: string, nowMs: number): string {
  const t = Date.parse(expiresAt);
  if (isNaN(t)) return expiresAt;
  const remain = t - nowMs;
  if (remain <= 0) return '已到期';
  const h = remain / 3600000;
  if (h >= 48) return fmtDate(t) + ' 到期';
  if (h >= 1) return '约 ' + h.toFixed(1) + 'h 后到期';
  return '约 ' + Math.max(1, Math.round(remain / 60000)) + 'min 后到期';
}

/** 当前驻留卡片：ollama 不可达时显示"驻留信息不可用"不报错。 */
export function ResidentCard({ snap }: { snap: PsSnapshot | null }) {
  if (snap === null) {
    return h('div', { style: { ...S.card, cursor: 'default' } },
      h('div', { style: S.sectionTitle }, '当前驻留'),
      h('div', { style: { fontSize: 12, color: 'var(--dsw-alias-label-secondary)' } }, '加载中…'),
    );
  }
  if (!snap.available) {
    return h('div', { style: { ...S.card, cursor: 'default' } },
      h('div', { style: S.sectionTitle }, '当前驻留'),
      h('div', { style: { fontSize: 12, color: 'var(--dsw-alias-label-secondary)' } }, '驻留信息不可用'),
    );
  }
  const now = Date.now();
  return h('div', { style: { ...S.card, cursor: 'default' } },
    h('div', { style: S.sectionTitle }, '当前驻留'),
    snap.models.length === 0
      ? h('div', { style: { fontSize: 12, color: 'var(--dsw-alias-label-secondary)' } }, '无驻留模型（空闲）')
      : snap.models.map(m => h('div', { key: m.name, style: { fontSize: 12, padding: '2px 0', display: 'flex', gap: 12, flexWrap: 'wrap', alignItems: 'center' } },
          h('span', { style: { fontWeight: 600, color: 'var(--dsw-alias-label-primary)' } }, m.name),
          h('span', { style: S.label }, '显存 ', h('span', { style: S.value }, fmtBytes(m.size_vram))),
          h('span', { style: S.label }, '上下文 ', h('span', { style: S.value }, fmtNum(m.context_length))),
          h('span', { style: { fontSize: 11, color: 'var(--dsw-alias-label-secondary)' } }, fmtExpires(m.expires_at, now)),
        )),
  );
}

// ===== SVG 折线图（采样点连线，P2-3 复用组件）=====

export interface SeriesSpec {
  /** 序列名（图例）。 */
  label: string
  /** value JSON 里的字段名。 */
  field: string
  /** 颜色（DSH 设计 token）。 */
  color: string
}

/**
 * 采样点连线折线：点之间不插值不补零；单点画点不画线；空数据"暂无数据"
 * 占位（不报错不显示 0）。width/height 为 viewBox 坐标、CSS 缩放。
 * 签名按"metric 点数组 + 序列规格"设计——P2-3 cache-pool 折线复用
 * （把 promptCount/sizeMiB/limitMiB 传进来即可）。
 */
export function SamplingChart({ points, series, height = 80, unit = 'MiB' }: {
  points: MetricPoint[]
  series: SeriesSpec[]
  height?: number
  unit?: string
}) {
  if (points.length === 0) {
    return h('div', { style: { height, display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: 11, color: 'var(--dsw-alias-label-secondary)' } }, '暂无数据');
  }
  const W = 300;
  const H = height;
  const pad = 6;
  // 收集所有序列的非空值定 y 域。
  const vals: number[] = [];
  for (const p of points) for (const s of series) {
    const v = p.value[s.field];
    if (typeof v === 'number' && isFinite(v)) vals.push(v);
  }
  if (vals.length === 0) {
    return h('div', { style: { height, display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: 11, color: 'var(--dsw-alias-label-secondary)' } }, '暂无数据');
  }
  let vMin = Math.min(...vals);
  let vMax = Math.max(...vals);
  if (vMax === vMin) { vMin = Math.max(0, vMin - 1); vMax = vMax + 1; }
  const tsList = points.map(p => p.ts);
  const tsMin = Math.min(...tsList);
  const tsMax = Math.max(...tsList);
  const x = (ts: number) => pad + ((ts - tsMin) / (tsMax - tsMin || 1)) * (W - 2 * pad);
  const y = (v: number) => H - pad - ((v - vMin) / (vMax - vMin || 1)) * (H - 2 * pad);
  return h('div', null,
    h('svg', { viewBox: `0 0 ${W} ${H}`, preserveAspectRatio: 'none', style: { width: '100%', height, display: 'block' } },
      h('line', { x1: pad, y1: H - pad, x2: W - pad, y2: H - pad, stroke: 'var(--dsw-alias-border-l1)', strokeWidth: 1 }),
      series.map(s => {
        // 采样点连线：按序取该序列非空值，点之间直线相连（不插值）。
        const pts = points
          .map(p => ({ ts: p.ts, v: p.value[s.field] }))
          .filter((p): p is { ts: number; v: number } => typeof p.v === 'number' && isFinite(p.v));
        if (pts.length === 0) return null;
        const path = pts.map((p, i) => `${i === 0 ? 'M' : 'L'}${x(p.ts).toFixed(1)},${y(p.v).toFixed(1)}`).join(' ');
        return h('g', { key: s.field },
          pts.length > 1
            ? h('path', { d: path, fill: 'none', stroke: s.color, strokeWidth: 1.5, strokeLinejoin: 'round' })
            : null,
          // 采样点全部画出来（稀疏采样语义：点即数据，无插值）。
          pts.map((p, i) => h('circle', { key: i, cx: x(p.ts), cy: y(p.v), r: 2, fill: s.color })),
        );
      }),
    ),
    // 图例 + y 域标注。
    h('div', { style: { display: 'flex', gap: 12, fontSize: 10, color: 'var(--dsw-alias-label-secondary)', marginTop: 2, flexWrap: 'wrap' } },
      series.map(s => h('span', { key: s.field, style: { display: 'inline-flex', alignItems: 'center', gap: 4 } },
        h('span', { style: { display: 'inline-block', width: 8, height: 2, background: s.color } }),
        `${s.label} ${fmtNum(Math.round(vMin))}–${fmtNum(Math.round(vMax))} ${unit}`,
      )),
    ),
  );
}

// ===== 加载时间线 =====

function ModelLoadTimeline({ points }: { points: ModelLoadPoint[] }) {
  if (points.length === 0) {
    return h('div', { style: { fontSize: 12, color: 'var(--dsw-alias-label-secondary)', padding: '4px 0' } }, '暂无加载事件');
  }
  return h('div', null,
    points.map(p => {
      const v = p.value;
      return h('div', {
        key: p.ts,
        style: { display: 'flex', gap: 10, padding: '5px 0', borderBottom: '1px solid var(--dsw-alias-border-l1)', fontSize: 12, flexWrap: 'wrap', alignItems: 'baseline' },
      },
        h('span', { style: { color: 'var(--dsw-alias-label-secondary)', minWidth: 92 } }, fmtDate(p.ts) + ' ' + fmtTime(p.ts)),
        h('span', { style: { fontWeight: 600, color: 'var(--dsw-alias-label-primary)' } }, v.model ?? '—'),
        h('span', { style: S.label }, '耗时 ', h('span', { style: S.value }, fmtDuration(v.durationMs))),
        v.layersOffloaded !== null
          ? h('span', { style: S.label }, '分层 ', h('span', { style: S.value }, `${v.layersOffloaded.gpu}/${v.layersOffloaded.total}`))
          : null,
        v.kvBufferMiB !== null
          ? h('span', { style: S.label }, 'KV ', h('span', { style: S.value }, fmtMiB(v.kvBufferMiB)))
          : null,
        // indexerKvMiB 可选列：有值才显示（多数加载双行齐全，旧数据可能缺）。
        v.indexerKvMiB !== null
          ? h('span', { style: { fontSize: 11, color: 'var(--dsw-alias-label-secondary)' } }, `indexer ${fmtMiB(v.indexerKvMiB)}`)
          : null,
      );
    }),
  );
}

// ===== 模型事件区（主面板内区块，与"今日统计"并列）=====

/** 拉一次 /v1/metrics（7 天窗口）。失败返回 null（不抛、UI 显示占位）。 */
async function fetchMetricWindow(metric: string): Promise<MetricPoint[] | null> {
  try {
    const dayStart = Date.now() - SEVEN_DAYS_MS;
    const res = await fetch(`${API_METRICS}?metric=${encodeURIComponent(metric)}&dayStart=${dayStart}`, { cache: 'no-store' });
    if (!res.ok) return null;
    const body = await res.json() as { points?: MetricPoint[] };
    return Array.isArray(body.points) ? body.points : [];
  } catch {
    return null;
  }
}

export function ModelEventsSection() {
  const [modelLoads, setModelLoads] = React.useState<MetricPoint[] | null>(null);
  const [memory, setMemory] = React.useState<MetricPoint[] | null>(null);

  React.useEffect(() => {
    let alive = true;
    const tick = async () => {
      const [ml, mem] = await Promise.all([fetchMetricWindow('model-load'), fetchMetricWindow('memory')]);
      if (!alive) return;
      setModelLoads(ml);
      setMemory(mem);
    };
    void tick();
    const poll = setInterval(() => { void tick(); }, MODEL_EVENTS_POLL_MS);
    return () => { alive = false; clearInterval(poll); };
  }, []);

  // 显存序列：free/available 双序列（《06》字段字典语义：available = 可分配、
  // free = 物理空闲）。内存序列：free。
  const gpuPoints = (memory ?? []).filter(p => typeof p.value.gpuFreeMiB === 'number' || typeof p.value.gpuAvailableMiB === 'number');
  const sysPoints = (memory ?? []).filter(p => typeof p.value.sysFreeMiB === 'number');
  const loads = (modelLoads ?? []) as ModelLoadPoint[];
  const timeline = [...loads].sort((a, b) => b.ts - a.ts).slice(0, TIMELINE_MAX);

  return h('div', { style: { ...S.card, cursor: 'default', marginBottom: 16 } },
    h('div', { style: S.sectionTitle }, '模型事件'),
    // 加载时间线。
    h('div', { style: { fontSize: 12, fontWeight: 600, color: 'var(--dsw-alias-label-primary)', margin: '6px 0 2px' } }, '加载时间线（7 天）'),
    modelLoads === null
      ? h('div', { style: { fontSize: 12, color: 'var(--dsw-alias-label-secondary)' } }, '加载中…')
      : h(ModelLoadTimeline, { points: timeline }),
    // 显存折线。
    h('div', { style: { fontSize: 12, fontWeight: 600, color: 'var(--dsw-alias-label-primary)', margin: '10px 0 2px' } }, '显存（7 天，采样点连线）'),
    memory === null
      ? h('div', { style: { fontSize: 12, color: 'var(--dsw-alias-label-secondary)' } }, '加载中…')
      : h(SamplingChart, {
          points: gpuPoints,
          series: [
            { label: 'free', field: 'gpuFreeMiB', color: 'var(--dsw-alias-brand-primary)' },
            { label: 'available', field: 'gpuAvailableMiB', color: 'var(--dsw-alias-state-success-primary)' },
          ],
        }),
    // 内存折线。
    h('div', { style: { fontSize: 12, fontWeight: 600, color: 'var(--dsw-alias-label-primary)', margin: '10px 0 2px' } }, '内存 free（7 天，采样点连线）'),
    memory === null
      ? h('div', { style: { fontSize: 12, color: 'var(--dsw-alias-label-secondary)' } }, '加载中…')
      : h(SamplingChart, {
          points: sysPoints,
          series: [{ label: 'free', field: 'sysFreeMiB', color: 'var(--dsw-alias-state-warn-primary)' }],
        }),
  );
}

/** 当前驻留快照拉取（host 代理 /api/ps；ollama 不可达 → available:false）。 */
export async function fetchPsSnapshot(): Promise<PsSnapshot> {
  try {
    const res = await fetch(API_PS, { cache: 'no-store' });
    if (!res.ok) return { available: false, models: [] };
    const body = await res.json() as PsResponse;
    return { available: true, models: Array.isArray(body.models) ? body.models : [] };
  } catch {
    return { available: false, models: [] };
  }
}
