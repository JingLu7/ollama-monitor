/**
 * GPU 历史曲线（2026-12-16 新增）：轮询 /gpu/history，SVG 折线图。
 *
 * 零依赖：不引图表库，纯 SVG polyline（与项目 createElement 风格一致）。
 * 多指标切换（利用率/功率/温度/显存），时间窗切换（5m/1h/6h/24h）。
 * 数据降采样：超过 ~300 点按均值聚合，防 SVG 路径过长。
 */
import * as React from 'react'
import { S } from './styles.ts'

const h = React.createElement

const API_HISTORY = '/api/ollama-monitor/gpu/history';
// 2026-12-16：轮询间隔 1s（与 dmon 采集间隔一致，用户要求；SQLite 查询
// 走 (gpu, ts DESC) 索引 + limit，1s 一次无压力）。
const HISTORY_POLL_MS = 1000;
// 2026-12-16 下午修复：降采样上限提高到 600——24h 窗口 86400 条压到 600 点
// 每点聚合 144s（2.4 分钟粒度），比 300 点（288s）更精细；SVG 600 点路径
// 渲染无压力。5m/1h 窗口数据量小，不受影响。
const MAX_POINTS = 600;

interface GpuSampleClient { ts: number; gpu: number; pwr: number | null; temp: number | null; sm: number | null; mem: number | null; fb: number | null }

type MetricKey = 'sm' | 'pwr' | 'temp' | 'fb';
const METRICS: { key: MetricKey; label: string; unit: string; color: string }[] = [
  { key: 'sm', label: 'GPU 利用率', unit: '%', color: 'var(--dsw-alias-brand-primary)' },
  { key: 'pwr', label: '功率', unit: 'W', color: 'var(--dsw-alias-state-warn-primary)' },
  { key: 'temp', label: '温度', unit: '°C', color: 'var(--dsw-alias-state-error-primary)' },
  { key: 'fb', label: '显存', unit: 'MiB', color: 'var(--dsw-alias-state-success-primary)' },
];

type RangeKey = '5m' | '1h' | '6h' | '24h';
const RANGES: { key: RangeKey; label: string; ms: number }[] = [
  { key: '5m', label: '5分', ms: 5 * 60 * 1000 },
  { key: '1h', label: '1时', ms: 60 * 60 * 1000 },
  { key: '6h', label: '6时', ms: 6 * 60 * 60 * 1000 },
  { key: '24h', label: '24时', ms: 24 * 60 * 60 * 1000 },
];

/** 降采样：点数超过 max 时按等距均值聚合。 */
function downsample(samples: GpuSampleClient[], key: MetricKey, max: number): { ts: number; v: number }[] {
  const pts = samples
    .filter(s => s[key] !== null)
    .map(s => ({ ts: s.ts, v: s[key] as number }));
  if (pts.length <= max) return pts;
  const bucket = Math.ceil(pts.length / max);
  const out: { ts: number; v: number }[] = [];
  for (let i = 0; i < pts.length; i += bucket) {
    const slice = pts.slice(i, i + bucket);
    const avg = slice.reduce((a, p) => a + p.v, 0) / slice.length;
    out.push({ ts: slice[Math.floor(slice.length / 2)]!.ts, v: avg });
  }
  return out;
}

/** SVG 折线图。width/height 为 viewBox 坐标，实际渲染由 CSS 缩放。 */
function Sparkline({ points, color, unit, height = 80 }: {
  points: { ts: number; v: number }[]; color: string; unit: string; height?: number;
}) {
  if (points.length < 2) {
    return h('div', { style: { height, display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: 11, color: 'var(--dsw-alias-label-secondary)' } }, '数据不足');
  }
  const W = 300;
  const H = height;
  const pad = 4;
  const tsMin = points[0]!.ts;
  const tsMax = points[points.length - 1]!.ts;
  const vs = points.map(p => p.v);
  let vMin = Math.min(...vs);
  let vMax = Math.max(...vs);
  if (vMax === vMin) { vMax = vMin + 1; }
  const x = (ts: number) => pad + ((ts - tsMin) / (tsMax - tsMin || 1)) * (W - 2 * pad);
  const y = (v: number) => H - pad - ((v - vMin) / (vMax - vMin || 1)) * (H - 2 * pad);
  const path = points.map((p, i) => `${i === 0 ? 'M' : 'L'}${x(p.ts).toFixed(1)},${y(p.v).toFixed(1)}`).join(' ');
  const last = points[points.length - 1]!;
  return h('svg', {
    viewBox: `0 0 ${W} ${H}`,
    preserveAspectRatio: 'none',
    style: { width: '100%', height, display: 'block' },
  },
    // 基线
    h('line', { x1: pad, y1: H - pad, x2: W - pad, y2: H - pad, stroke: 'var(--dsw-alias-border-l1)', strokeWidth: 1 }),
    // 折线
    h('path', { d: path, fill: 'none', stroke: color, strokeWidth: 1.5, strokeLinejoin: 'round' }),
    // 末点
    h('circle', { cx: x(last.ts), cy: y(last.v), r: 2.5, fill: color }),
    // 当前值标注
    h('text', {
      x: W - pad, y: 10, textAnchor: 'end', fontSize: 10,
      fill: 'var(--dsw-alias-label-primary)', fontWeight: 600,
    }, `${last.v.toFixed(unit === 'MiB' ? 0 : 1)} ${unit}`),
    // 纵轴范围标注
    h('text', { x: pad, y: 10, fontSize: 9, fill: 'var(--dsw-alias-label-secondary)' },
      `${vMax.toFixed(unit === 'MiB' ? 0 : 1)}`),
  );
}

/** 单卡历史曲线区：指标切换 + 时间窗切换 + 折线图。 */
function GpuHistory({ gpu }: { gpu: number }) {
  const [metric, setMetric] = React.useState<MetricKey>('sm');
  const [range, setRange] = React.useState<RangeKey>('1h');
  const [samples, setSamples] = React.useState<GpuSampleClient[]>([]);

  React.useEffect(() => {
    let alive = true;
    const tick = () => {
      const ms = RANGES.find(r => r.key === range)!.ms;
      const dayStart = Date.now() - ms;
      // 2026-12-16 下午修复：limit 必须覆盖整个窗口的采样数（每秒一条），
      // 否则路由按 ts DESC LIMIT 截断只返回最新 N 条，6h/24h 窗口拿到的是
      // 和 1h 相同的最近一段数据 → 图完全一样。limit = 窗口秒数 + 10% 余量，
      // 上限 clamp 到路由允许的 86400*7。
      const limit = Math.min(Math.ceil(ms / 1000) + Math.ceil(ms / 10000), 86400 * 7);
      fetch(`${API_HISTORY}?gpu=${gpu}&dayStart=${dayStart}&limit=${limit}`, { cache: 'no-store' })
        .then(r => r.ok ? r.json() : null)
        .then((d: { samples?: GpuSampleClient[] } | null) => {
          if (alive && d?.samples) setSamples(d.samples);
        })
        .catch(() => { /* 轮询失败静默 */ });
    };
    tick();
    const poll = setInterval(tick, HISTORY_POLL_MS);
    return () => { alive = false; clearInterval(poll); };
  }, [gpu, range]);

  const active = METRICS.find(m => m.key === metric)!;
  const points = React.useMemo(() => downsample(samples, metric, MAX_POINTS), [samples, metric]);

  return h('div', { style: { ...S.card, cursor: 'default', marginBottom: 12 } },
    h('div', { style: S.sectionTitle }, `GPU ${gpu} 历史`),
    // 指标切换
    h('div', { style: { display: 'flex', gap: 4, marginBottom: 8, flexWrap: 'wrap' } },
      ...METRICS.map(m => h('button', {
        key: m.key,
        onClick: () => setMetric(m.key),
        style: {
          padding: '2px 8px', cursor: 'pointer', fontSize: 11, borderRadius: 4,
          background: metric === m.key ? 'var(--dsw-alias-brand-primary)' : 'var(--dsw-alias-bg-layer-2)',
          color: metric === m.key ? 'var(--dsw-alias-bg-base)' : 'var(--dsw-alias-label-primary)',
          border: '1px solid var(--dsw-alias-border-l1)',
        },
      }, m.label)),
    ),
    // 时间窗切换
    h('div', { style: { display: 'flex', gap: 4, marginBottom: 8 } },
      ...RANGES.map(r => h('button', {
        key: r.key,
        onClick: () => setRange(r.key),
        style: {
          padding: '2px 8px', cursor: 'pointer', fontSize: 11, borderRadius: 4,
          background: range === r.key ? 'var(--dsw-alias-bg-layer-2)' : 'transparent',
          color: range === r.key ? 'var(--dsw-alias-label-primary)' : 'var(--dsw-alias-label-secondary)',
          border: range === r.key ? '1px solid var(--dsw-alias-brand-primary)' : '1px solid transparent',
        },
      }, r.label)),
    ),
    h(Sparkline, { points, color: active.color, unit: active.unit }),
  );
}

/**
 * 历史曲线容器：轮询 /gpu 拿卡列表，每卡渲染一个 GpuHistory。
 * 挂在右栏 GPU 卡片下方（或独立区域）。
 */
export function GpuHistoryPanel() {
  const [gpus, setGpus] = React.useState<number[]>([]);

  React.useEffect(() => {
    let alive = true;
    const tick = () => {
      fetch('/api/ollama-monitor/gpu', { cache: 'no-store' })
        .then(r => r.ok ? r.json() : null)
        .then((d: { meta?: { gpu: number }[]; latest?: { gpu: number }[] } | null) => {
          if (!alive || !d) return;
          const ids = new Set<number>();
          for (const m of d.meta ?? []) ids.add(m.gpu);
          for (const s of d.latest ?? []) ids.add(s.gpu);
          setGpus([...ids].sort((a, b) => a - b));
        })
        .catch(() => { /* 静默 */ });
    };
    tick();
    const poll = setInterval(tick, 10000);
    return () => { alive = false; clearInterval(poll); };
  }, []);

  if (gpus.length === 0) return null;
  return h('div', null,
    ...gpus.map(id => h(GpuHistory, { key: id, gpu: id })),
  );
}