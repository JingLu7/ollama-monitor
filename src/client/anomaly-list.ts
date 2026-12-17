/**
 * P1-5（11-task 阶段 3.1，《06》四）：问题清单视图（AnomalyList）。
 * 面板内视图切换（复用现有筛选/返回逻辑，不新开路由或弹窗——执行书决策 11）。
 *
 * 口径：
 * - 计数走接口 total（/v1/anomalies?dayStart=...），不前端数列表（列表有
 *   limit，数出来是本页条数不是总数；《06》四.3）。
 * - signal/fault 分档颜色：swa-reprocess 归 signal（蓝），truncated/http-5xx
 *   归 fault（红）——分档理由是语义准确（swa 是性能/配置信号不是故障），
 *   不与 fault 同为红（执行书决策 3）。
 * - taskId=-1（unattributed）条目置灰不可点、标"未关联任务"（《06》四.4）。
 * - 点条目进任务详情复用 setSelectedTaskId（panel 侧回调；执行书决策 11）。
 * - 时间筛选复用面板 all/today/week/custom 同一 filter 状态（dayStart/dayEnd
 *   换算同 panel 任务列表口径）。
 */
import * as React from 'react'
import { fmtTime, fmtDate, dayStart } from './format.ts'
import { S, type AnomalyClient } from './styles.ts'

const h = React.createElement

const API_ANOMALIES = '/api/ollama-monitor/v1/anomalies';
const POLL_MS = 5000;
const LIMIT = 200;

/** type → 档位（signal/fault）与展示文案/颜色（《06》四.2 分档）。 */
const TYPE_META: Record<AnomalyClient['type'], { label: string; fault: boolean }> = {
  truncated: { label: '截断', fault: true },
  'swa-reprocess': { label: 'SWA 重算', fault: false },
  'http-5xx': { label: 'HTTP 5xx', fault: true },
}

/** 一条 anomaly 行。unattributed（taskId=-1）置灰不可点。 */
function AnomalyRow({ a, onClick }: { a: AnomalyClient; onClick: () => void }) {
  const meta = TYPE_META[a.type] ?? { label: a.type, fault: true }
  const clickable = !a.unattributed
  // 颜色：signal 蓝（brand-primary）、fault 红（error-primary）。
  const typeColor = meta.fault
    ? 'var(--dsw-alias-state-error-primary)'
    : 'var(--dsw-alias-brand-primary)'
  return h('div', {
    style: {
      ...S.card,
      cursor: clickable ? 'pointer' : 'default',
      opacity: clickable ? 1 : 0.55,
    },
    onClick: clickable ? onClick : undefined,
  },
    h('div', { style: { display: 'flex', alignItems: 'center', gap: 8, marginBottom: 4 } },
      h('span', { style: S.badge(typeColor, 'var(--dsw-alias-bg-base)') }, meta.label),
      h('span', { style: { fontSize: 12, fontWeight: 600, color: 'var(--dsw-alias-label-primary)' } },
        a.unattributed ? '未关联任务' : 'task ' + a.taskId),
      h('span', { style: { marginLeft: 'auto', fontSize: 11, color: 'var(--dsw-alias-label-secondary)' } },
        fmtDate(a.ts) + ' ' + fmtTime(a.ts)),
    ),
    a.detail ? h('div', { style: { fontSize: 12, color: 'var(--dsw-alias-label-secondary)', wordBreak: 'break-all' } },
      a.detail) : null,
  )
}

export function AnomalyList({ filter, customRange, onOpenTask }: {
  filter: string
  customRange: { start: string; end: string }
  onOpenTask: (taskId: number) => void
}) {
  const [anomalies, setAnomalies] = React.useState<AnomalyClient[]>([])
  const [total, setTotal] = React.useState(0)
  const listRef = React.useRef<HTMLDivElement | null>(null)

  // 轮询拉取：dayStart/dayEnd 换算与 panel 任务列表同口径（复用 filter 状态）。
  React.useEffect(() => {
    let alive = true
    const tick = () => {
      const params = new URLSearchParams()
      params.set('limit', String(LIMIT))
      const now = Date.now()
      if (filter === 'today') {
        const todayStart = dayStart(now)
        params.set('dayStart', String(todayStart))
        params.set('dayEnd', String(todayStart + 24 * 3600 * 1000))
      } else if (filter === 'week') {
        params.set('dayStart', String(now - 7 * 24 * 3600 * 1000))
      } else if (filter === 'custom' && customRange.start) {
        params.set('dayStart', String(new Date(customRange.start).getTime()))
        if (customRange.end) params.set('dayEnd', String(new Date(customRange.end).getTime() + 24 * 3600 * 1000))
      }
      fetch(`${API_ANOMALIES}?${params}`, { cache: 'no-store' })
        .then(r => r.ok ? r.json() : null)
        .then((d: { anomalies?: AnomalyClient[]; total?: number } | null) => {
          if (alive && d) { setAnomalies(d.anomalies ?? []); setTotal(d.total ?? 0) }
        })
        .catch(() => {})
    }
    tick()
    const poll = setInterval(tick, POLL_MS)
    return () => { alive = false; clearInterval(poll) }
  }, [filter, customRange])

  // 筛选切换回顶（与 panel 任务列表同口径：依赖只用 filter 字符串）。
  React.useEffect(() => {
    listRef.current?.scrollTo({ top: 0 })
  }, [filter])

  const filterLabel = filter === 'all' ? '全部' : filter === 'today' ? '今天' : filter === 'week' ? '近7天' : '自定义'

  return h('div', { style: { flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column' } },
    // 计数卡：计数走接口 total（不前端数列表，《06》四.3）。
    h('div', { style: { ...S.card, cursor: 'default', marginBottom: 12 } },
      h('div', { style: S.sectionTitle }, `问题清单（${filterLabel}）`),
      h('div', { style: { fontSize: 12, color: 'var(--dsw-alias-label-secondary)' } },
        `共 ${total} 条`,
        anomalies.length < total ? `（当前显示 ${anomalies.length} 条）` : '',
      ),
    ),
    // 列表区：独立滚动（与 panel 列表区同构）。
    h('div', { ref: listRef, style: { flex: 1, minHeight: 0, overflowY: 'auto' } },
      anomalies.length === 0
        ? h('div', { style: { padding: 24, color: 'var(--dsw-alias-label-secondary)', textAlign: 'center' } }, '该时间范围内无异常事件')
        : anomalies.map(a => h(AnomalyRow, {
            key: a.id,
            a,
            onClick: () => onOpenTask(a.taskId),
          })),
    ),
  )
}
