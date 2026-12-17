/**
 * 详情视图（07-task A-6，执行书 §二）：DetailView + DetailRow。
 * 同 camelCase 直读（方案 C：toSnake 废弃）+ stale 分支连修复搬（03-task
 * 三处 stale 分支：卡片/详情徽标 + decode 行 + 中断行）。
 */
import * as React from 'react'
import { fmtNum, fmtDuration, fmtMiB, fmtTime, tri } from './format.ts'
import { S, type ApiTaskClient, type RawLineClient } from './styles.ts'

const h = React.createElement

const API_DETAIL = '/api/ollama-monitor/task';

export function DetailRow({ label, value }: { label: string; value: React.ReactNode }) {
  if (value === null || value === undefined || value === '') return null;
  return h('div', { style: { display: 'flex', padding: '3px 0', borderBottom: '1px solid var(--dsw-alias-border-l1)', fontSize: 12 } },
    h('span', { style: { color: 'var(--dsw-alias-label-secondary)', minWidth: 140 } }, label),
    h('span', { style: { color: 'var(--dsw-alias-label-primary)', fontWeight: 500, flex: 1 } }, value),
  );
}

export function DetailView({ taskId, onBack }: { taskId: number; onBack: () => void }) {
  const [data, setData] = React.useState<{ task: ApiTaskClient; raw: RawLineClient[] } | null>(null);
  const [loading, setLoading] = React.useState(true);

  React.useEffect(() => {
    let alive = true;
    fetch(`${API_DETAIL}/${taskId}`, { cache: 'no-store' })
      .then(r => r.ok ? r.json() : null)
      .then((d: { task?: ApiTaskClient; raw?: RawLineClient[] } | null) => {
        if (alive) { setData(d ? { task: d.task!, raw: d.raw ?? [] } : null); setLoading(false); }
      })
      .catch(() => { if (alive) setLoading(false); });
    return () => { alive = false; };
  }, [taskId]);

  if (loading) return h('div', { style: { padding: 24, color: 'var(--dsw-alias-label-secondary)' } }, '加载中…');
  if (!data || !data.task) return h('div', { style: { padding: 24 } },
    h('button', { onClick: onBack, style: { marginBottom: 12 } }, '← 返回'),
    h('div', { style: { color: 'var(--dsw-alias-state-error-primary)' } }, '任务不存在'),
  );

  const t = data.task;
  const raw = data.raw ?? [];
  const running = t.status === 'running';
  const stale = t.status === 'stale';

  // 2026-12-16 修复：详情页内容超出面板高度时无法滚动（只有日志区能滚）。
  // 根因：DetailView 直接返回普通 div（无 overflow），而宿主面板父级
  // .mainPanel 是 overflow:hidden；列表视图有独立的 overflowY:auto 容器，
  // 详情页没有。给根容器加 height:100% + overflowY:auto，与列表视图同构。
  return h('div', { style: { height: '100%', boxSizing: 'border-box', overflowY: 'auto', padding: 16 } },
    // Back button
    h('button', {
      onClick: onBack,
      style: {
        marginBottom: 12, padding: '4px 12px', cursor: 'pointer',
        background: 'var(--dsw-alias-bg-layer-2)', border: '1px solid var(--dsw-alias-border-l1)',
        borderRadius: 6, color: 'var(--dsw-alias-label-primary)',
      },
    }, '← 返回列表'),

    // Header
    h('div', { style: { display: 'flex', alignItems: 'center', gap: 10, marginBottom: 16 } },
      h('span', { style: { fontSize: 18, fontWeight: 600, color: 'var(--dsw-alias-label-primary)' } }, 'task ' + t.taskId),
      // P0-2: 详情页同样三值徽标（卡片/详情页状态判定一致）。
      h('span', { style: S.badge(
        running ? 'var(--dsw-alias-state-warn-primary)'
          : stale ? 'var(--dsw-alias-label-secondary)' : 'var(--dsw-alias-state-success-primary)',
        'var(--dsw-alias-bg-base)') },
        running ? '运行中' : stale ? '中断' : '已完成'),
      tri(t.truncated) === 1 ? h('span', { style: S.badge('var(--dsw-alias-state-error-primary)', 'var(--dsw-alias-bg-base)') }, '截断') : null,
    ),

    // Basic info
    h('div', { style: { ...S.card, cursor: 'default', marginBottom: 12 } },
      h('div', { style: S.sectionTitle }, '基本信息'),
      h(DetailRow, { label: '开始时间', value: new Date(t.startTs).toLocaleString('zh-CN') }),
      h(DetailRow, { label: '结束时间', value: t.endTs ? new Date(t.endTs).toLocaleString('zh-CN') : null }),
      h(DetailRow, { label: '耗时', value: fmtDuration(t.totalMs) }),
      h(DetailRow, { label: 'Slot ID', value: t.slotId }),
      h(DetailRow, { label: '上下文窗口', value: t.nCtxSlot ? fmtNum(t.nCtxSlot) : null }),
      h(DetailRow, { label: 'n_keep', value: t.nKeep }),
    ),

    // Prompt & cache
    h('div', { style: { ...S.card, cursor: 'default', marginBottom: 12 } },
      h('div', { style: S.sectionTitle }, 'Prompt 与缓存'),
      h(DetailRow, { label: 'Prompt tokens', value: fmtNum(t.promptTokens) }),
      h(DetailRow, { label: '缓存命中', value: tri(t.cacheHit) === 1 ? `是 (${fmtNum(t.cacheNPast)} tok)` : tri(t.cacheHit) === 0 ? '否 (SWA)' : null }),
      h(DetailRow, { label: '缓存来源', value: t.cacheSource }),
      h(DetailRow, { label: 'Init sampler', value: t.initSamplerMs ? fmtDuration(t.initSamplerMs) : null }),
      // P2-1（13-task A-6 步骤 6.2 + 步骤 6.4）：slot 选择三行 DetailRow。
      // null 显示"—"（旧任务三列全 NULL 是迁移后常态；DetailRow 对 null 返回
      // null 会整行消失，故显式传"—"字符串——执行书 A-6 注意事项）。
      // 步骤 6.4 解读文案：f_sim < 0.6 时提示"相似度低于 0.6 时缓存大概率不复用"
      //（深度研究书 §四 实测：f_sim≥0.6 命中率 100%、0.1–0.2 桶仅 25%）。
      h(DetailRow, {
        label: '选择原因',
        value: t.slotReason === 'similarity' ? 'LCP 相似度' : t.slotReason === 'lru' ? 'LRU' : '—',
      }),
      h(DetailRow, {
        label: '相似度',
        value: t.fSim !== null
          ? t.fSim.toFixed(3) + (t.fSim < 0.6 ? '（低于 0.6 时缓存大概率不复用）' : '')
          : '—',
      }),
      h(DetailRow, { label: '保留比例', value: t.fKeep !== null ? t.fKeep.toFixed(3) : '—' }),
    ),

    // Performance
    h('div', { style: { ...S.card, cursor: 'default', marginBottom: 12 } },
      h('div', { style: S.sectionTitle }, '性能'),
      // P1-3（09-task A-5）：运行中详情也显示 prefill 实时进度（与列表口径一致，
      // 意见书 §7.4）。仅 running 且有进度行时显示；剩余时间公式与速度精度同列表。
      running && t.livePromptProgress !== null ? h(DetailRow, {
        label: 'Prefill 进度（运行中）',
        value: `${Math.round(t.livePromptProgress * 100)}%`
          + (t.livePromptTokPerSec !== null ? ` @ ${t.livePromptTokPerSec.toFixed(2)} tok/s` : '')
          + (t.promptTokens !== null && t.livePromptTokPerSec !== null && t.livePromptTokPerSec > 0
            ? ` · 还剩 ~${Math.round((1 - t.livePromptProgress) * t.promptTokens / t.livePromptTokPerSec)}s` : ''),
      }) : null,
      h(DetailRow, { label: 'Prefill 耗时', value: t.prefillMs ? fmtDuration(t.prefillMs) : null }),
      h(DetailRow, { label: 'Prefill tokens', value: t.prefillTokens ? fmtNum(t.prefillTokens) : null }),
      h(DetailRow, { label: 'Prefill 速度', value: t.prefillTokPerSec ? fmtNum(Math.round(t.prefillTokPerSec)) + ' tok/s' : null }),
      h(DetailRow, { label: 'Prefill ms/token', value: t.prefillMsPerToken ? t.prefillMsPerToken.toFixed(2) + ' ms' : null }),
      h(DetailRow, { label: 'Decode 耗时', value: t.decodeMs ? fmtDuration(t.decodeMs) : null }),
      h(DetailRow, { label: 'Decode tokens', value: t.decodeTokens ? fmtNum(t.decodeTokens) : null }),
      h(DetailRow, { label: 'Decode 速度', value: t.decodeTokPerSec ? fmtNum(Math.round(t.decodeTokPerSec)) + ' tok/s' : null }),
      h(DetailRow, { label: 'Decode ms/token', value: t.decodeMsPerToken ? t.decodeMsPerToken.toFixed(2) + ' ms' : null }),
      h(DetailRow, { label: 'Total 耗时', value: fmtDuration(t.totalMs) }),
      h(DetailRow, { label: 'Total tokens', value: fmtNum(t.totalTokens) }),
    ),

    // HTTP
    h('div', { style: { ...S.card, cursor: 'default', marginBottom: 12 } },
      h('div', { style: S.sectionTitle }, 'HTTP 请求'),
      h(DetailRow, { label: '状态码', value: t.httpStatus }),
      h(DetailRow, { label: '耗时', value: t.httpSeconds ? fmtDuration(t.httpSeconds * 1000) : null }),
      h(DetailRow, { label: '来源 IP', value: t.httpIp ? `${t.httpIp} (${tri(t.httpLocal) === 1 ? '本机' : '局域网'})` : null }),
      h(DetailRow, { label: '方法', value: t.httpMethod }),
      h(DetailRow, { label: '路径', value: t.httpPath }),
    ),

    // Memory & graphs
    h('div', { style: { ...S.card, cursor: 'default', marginBottom: 12 } },
      h('div', { style: S.sectionTitle }, '内存与计算图'),
      h(DetailRow, { label: '内存占用', value: t.memoryMiB ? fmtMiB(t.memoryMiB) : null }),
      h(DetailRow, { label: 'Checkpoints', value: t.memoryCheckpoints }),
      h(DetailRow, { label: 'Checkpoint 大小', value: t.checkpointSizeMiB ? fmtMiB(t.checkpointSizeMiB) : null }),
      h(DetailRow, { label: 'Graphs reused', value: t.graphsReused ? fmtNum(t.graphsReused) : null }),
      h(DetailRow, { label: 'Graph reallocs (same/changed)', value: t.graphReallocsSame !== null ? `${t.graphReallocsSame} / ${t.graphReallocsChanged}` : null }),
    ),

    // Sampler
    t.samplerParams ? h('div', { style: { ...S.card, cursor: 'default', marginBottom: 12 } },
      h('div', { style: S.sectionTitle }, 'Sampler 参数'),
      h('pre', { style: { fontSize: 11, color: 'var(--dsw-alias-label-secondary)', whiteSpace: 'pre-wrap', margin: 0 } }, t.samplerParams),
    ) : null,

    // Release info
    h('div', { style: { ...S.card, cursor: 'default', marginBottom: 12 } },
      h('div', { style: S.sectionTitle }, '结束信息'),
      // P0-2: stale 任务显示"中断（最后活动 HH:MM:SS）"——endTs 语义是最后可观测
      // 活动时间，不是真实结束时间（真实结束时间不可知）。
      stale ? h(DetailRow, { label: '中断', value: `最后活动 ${fmtTime(t.endTs)}` }) : null,
      h(DetailRow, { label: 'Release n_tokens', value: t.releaseNTokens ? fmtNum(t.releaseNTokens) : null }),
      h(DetailRow, { label: '截断', value: tri(t.truncated) === 1 ? '是' : tri(t.truncated) === 0 ? '否' : null }),
    ),

    // Raw journal lines
    h('div', { style: { ...S.card, cursor: 'default' } },
      h('div', { style: S.sectionTitle }, `原始日志 (${raw.length} 行)`),
      h('div', { style: {
        maxHeight: 400, overflowY: 'auto', fontSize: 11,
        fontFamily: 'monospace', color: 'var(--dsw-alias-label-secondary)',
        background: 'var(--dsw-alias-bg-layer-2)', borderRadius: 6, padding: 8,
      } },
        raw.map((r, i) => h('div', { key: i, style: { marginBottom: 2, whiteSpace: 'pre-wrap', wordBreak: 'break-all' } },
          h('span', { style: { color: 'var(--dsw-alias-label-secondary)', marginRight: 8 } }, fmtTime(r.ts)),
          r.line,
        )),
      ),
    ),
  );
}