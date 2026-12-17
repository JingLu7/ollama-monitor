/**
 * 右栏 GPU 卡片（2026-12-16 新增）：轮询 /api/ollama-monitor/gpu，展示每张
 * NVIDIA 卡的基本信息（卡名、显存、利用率、功率、温度）。
 *
 * 仿现有轮询惯例（panel.ts POLL_MS=2000）：2s 拉一次即时快照。
 * 布局：独立列，宽度固定 240px，窄屏（<900px）隐藏让位给任务列表。
 */
import * as React from 'react'
import { fmtNum } from './format.ts'
import { S } from './styles.ts'
import { GpuHistoryPanel } from './gpu-history.ts'

const h = React.createElement

const API_GPU = '/api/ollama-monitor/gpu';
const GPU_POLL_MS = 2000;

interface GpuSampleClient { gpu: number; pwr: number | null; temp: number | null; sm: number | null; mem: number | null; fb: number | null }
interface GpuMetaClient { gpu: number; name: string; memTotalMiB: number; powerLimitW: number | null }
interface GpuSnapshotClient {
  state: { status: string } | null
  latest: GpuSampleClient[]
  meta: GpuMetaClient[]
}

/** 显存占用条：used/total 比例 + 颜色分级。 */
function MemBar({ usedMiB, totalMiB }: { usedMiB: number; totalMiB: number }) {
  if (totalMiB <= 0) return null;
  const pct = Math.min(100, Math.round((usedMiB / totalMiB) * 100));
  const color = pct >= 90 ? 'var(--dsw-alias-state-error-primary)'
    : pct >= 70 ? 'var(--dsw-alias-state-warn-primary)'
    : 'var(--dsw-alias-brand-primary)';
  return h('span', { style: { display: 'block', marginTop: 4 } },
    h('span', { style: {
      display: 'block', height: 4, borderRadius: 2,
      background: 'var(--dsw-alias-border-l1)', overflow: 'hidden',
    } },
      h('span', { style: { display: 'block', height: '100%', width: `${pct}%`, background: color } }),
    ),
    h('span', { style: { fontSize: 11, color: 'var(--dsw-alias-label-secondary)' } },
      `${fmtNum(usedMiB)} / ${fmtNum(totalMiB)} MiB (${pct}%)`),
  );
}

/** 单卡信息行：label + value。 */
function GpuRow({ label, value }: { label: string; value: React.ReactNode }) {
  return h('div', { style: { display: 'flex', justifyContent: 'space-between', padding: '2px 0', fontSize: 12 } },
    h('span', { style: { color: 'var(--dsw-alias-label-secondary)' } }, label),
    h('span', { style: { color: 'var(--dsw-alias-label-primary)', fontWeight: 500 } }, value),
  );
}

/** 单张 GPU 卡片。 */
function GpuCard({ meta, sample }: { meta: GpuMetaClient | undefined; sample: GpuSampleClient | undefined }) {
  const name = meta?.name ?? `GPU ${sample?.gpu ?? '?'}`;
  return h('div', { style: { ...S.card, cursor: 'default', marginBottom: 12 } },
    h('div', { style: S.sectionTitle }, name),
    sample ? h(React.Fragment, null,
      // 显存
      h(MemBar, {
        usedMiB: sample.fb ?? 0,
        totalMiB: meta?.memTotalMiB ?? 0,
      }),
      h('div', { style: { marginTop: 8 } },
        h(GpuRow, { label: 'GPU 利用率', value: sample.sm !== null ? `${sample.sm}%` : '—' }),
        h(GpuRow, { label: '显存控制器', value: sample.mem !== null ? `${sample.mem}%` : '—' }),
        h(GpuRow, { label: '功率', value: sample.pwr !== null ? `${sample.pwr.toFixed(0)} W` : '—' }),
        meta?.powerLimitW != null ? h(GpuRow, { label: '功率上限', value: `${meta.powerLimitW.toFixed(0)} W` }) : null,
        h(GpuRow, { label: '温度', value: sample.temp !== null ? `${sample.temp}°C` : '—' }),
      ),
    ) : h('div', { style: { fontSize: 12, color: 'var(--dsw-alias-label-secondary)' } }, '等待采样…'),
  );
}

/**
 * 右栏 GPU 列：轮询 /gpu，按 meta∪latest 的卡序号并集渲染卡片。
 * 采集状态异常（reconnecting/down）时顶部提示条（仿 journalWarning 语义，
 * 文案只说"采集断档"不说"显卡故障"）。
 */
export function GpuSidebar() {
  const [snap, setSnap] = React.useState<GpuSnapshotClient | null>(null);

  React.useEffect(() => {
    let alive = true;
    const tick = () => {
      fetch(API_GPU, { cache: 'no-store' })
        .then(r => r.ok ? r.json() : null)
        .then((d: GpuSnapshotClient | null) => { if (alive && d) setSnap(d); })
        .catch(() => { /* 轮询失败静默，下一轮再试 */ });
    };
    tick();
    const poll = setInterval(tick, GPU_POLL_MS);
    return () => { alive = false; clearInterval(poll); };
  }, []);

  // 卡序号并集：meta 有但 latest 还没有（dmon 未产出）也要占位。
  const gpuIds = React.useMemo(() => {
    const ids = new Set<number>();
    for (const m of snap?.meta ?? []) ids.add(m.gpu);
    for (const s of snap?.latest ?? []) ids.add(s.gpu);
    return [...ids].sort((a, b) => a - b);
  }, [snap]);

  const status = snap?.state?.status;
  const degraded = status === 'reconnecting' || status === 'down';

  return h('div', { style: {
    width: 240, flex: 'none', overflowY: 'auto',
    display: 'flex', flexDirection: 'column',
  } },
    h('div', { style: { fontSize: 13, fontWeight: 600, color: 'var(--dsw-alias-label-primary)', marginBottom: 12 } },
      '显卡状态'),
    degraded ? h('div', { style: {
      marginBottom: 12, padding: '6px 10px', borderRadius: 6, fontSize: 11,
      border: '1px solid var(--dsw-alias-state-warn-primary)',
      color: 'var(--dsw-alias-state-warn-primary)',
    } }, status === 'down' ? 'GPU 采集已中断' : 'GPU 采集重连中…') : null,
    gpuIds.length === 0
      ? h('div', { style: { fontSize: 12, color: 'var(--dsw-alias-label-secondary)' } },
          snap === null ? '加载中…' : '未检测到 NVIDIA 显卡')
      : gpuIds.map(id => h(GpuCard, {
          key: id,
          meta: snap?.meta.find(m => m.gpu === id),
          sample: snap?.latest.find(s => s.gpu === id),
        })),
    // 2026-12-16：历史曲线（指标/时间窗切换 + SVG 折线），挂在即时卡片下方。
    h(GpuHistoryPanel),
  );
}