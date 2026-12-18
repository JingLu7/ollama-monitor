/**
 * 主面板（07-task A-6，执行书 §二）：OllamaMonitorPanel + TaskCard + StatBlock。
 * TS + createElement（`const h = React.createElement`，不引 TSX——1.9/1.10）。
 * **字段读取全部 snake→camelCase**（方案 C：toSnake 废弃，client 直读
 * camelCase——38 个 snake 字段与 40 camelCase 一一对应零失配，深度研究书 §二.2；
 * 本轮复验 client.js 实际读取面 ~40 处逐一替换）。
 * stale 三值徽标（03-task 已落地）连修复一起搬（1.48）。
 * 08-task P1-2 滚动修复（flex 两段式 + listRef + 筛选回顶 + darwin 留白）
 * 已落地（client.js:364/408/454/551），连修复一起搬（1.44 协调口径）。
 */
import * as React from 'react'
import { fmtNum, fmtDuration, fmtMiB, fmtTime, fmtDate, dayStart, fmtDateInput, buildDayFilterWindow, buildDrillQueryParams, tri, fmtCacheHitRate, inRecentDays } from './format.ts'
import { journalWarning } from './journal-warning.ts'
import { DetailView } from './detail.ts'
import { AnomalyList } from './anomaly-list.ts'
import { GpuSidebar } from './gpu-sidebar.ts'
import { ModelEventsSection, ResidentCard, fetchPsSnapshot, type PsSnapshot } from './model-events.ts'
import { CacheHealthSection } from './cache-health.ts'
import { S, type ApiTaskClient, type StatsClient } from './styles.ts'
// issue #7：列表分页/轮询状态机纯逻辑（无 React 依赖，test/issue7-list-pagination.test.ts 直测）。
import {
  PAGE_SIZE, RequestSeq, applyListOutcome, derivePagination, fmtFreshnessWarning, fmtLoadedCount,
  initialFreshness, isLoadMoreCurrent, listFilterParams, mergeTasks,
  type ListFreshness, type PaginationState, type TasksListResponseClient,
} from './list-state.ts'

const h = React.createElement

// issue #7：列表走 v1 端点（带 total，支撑「已加载 X / 共约 Y」与加载更多；
// 旧路径无 total 拿不到总量——《06》v1 与旧路径差异①）。
const API_LIST = '/api/ollama-monitor/v1/tasks';
const API_STATS = '/api/ollama-monitor/stats';
const POLL_MS = 2000;

// ===== Stat block =====

export function StatBlock({ label, value, sub }: { label: string; value: React.ReactNode; sub?: React.ReactNode }) {
  return h('div', { style: { flex: 1, minWidth: 90 } },
    h('div', { style: { fontSize: 11, color: 'var(--dsw-alias-label-secondary)', marginBottom: 2 } }, label),
    h('div', { style: { fontSize: 16, fontWeight: 600, color: 'var(--dsw-alias-label-primary)' } }, value),
    sub ? h('div', { style: { fontSize: 11, color: 'var(--dsw-alias-label-secondary)' } }, sub) : null,
  );
}

// ===== Prefill cell (list view) =====
//
// P1-3（09-task A-5）：运行中卡片 prefill 区显示实时进度（进度条 + 百分比 +
// 剩余时间 + 速度），与 decode 区 live 显示并列；任务结束回到最终值（消失语义）。
// 硬约束（意见书 §3.2 + 深度研究书 §四）：
// - 文案必带 "prefill"/"进行中" 前缀，禁止裸百分比（progress 是 prefill 阶段内
//   进度，非任务完成度）；
// - 进度区仅在有进度行时显示（running && livePromptProgress !== null；零进度行
//   短任务直接显示最终值，设计内行为）；
// - 剩余时间公式 (1-progress)×promptTokens/R（讨论书 §2.3 修正、深度研究书 §三
//   定稿；估算值 ±20%、方向随速度轨迹），promptTokens 缺失时不显示；
// - 速度透传 2 位小数（拍板 #3，与 journal 同行 R 值精确相等）。

/** 剩余时间估算（秒）；promptTokens 或 R 缺失返回 null（不显示）。 */
function estimatePrefillRemainingSec(progress: number, promptTokens: number | null, tokPerSec: number | null): number | null {
  if (promptTokens === null || tokPerSec === null || tokPerSec <= 0) return null;
  return (1 - progress) * promptTokens / tokPerSec;
}

/** prefill 区单元格：running 且有进度行 → 进度条+百分比+剩余+速度；否则最终值。 */
function PrefillCell({ task, running }: { task: ApiTaskClient; running: boolean }) {
  const hasLive = running && task.livePromptProgress !== null;
  if (hasLive) {
    const progress = task.livePromptProgress!;
    const pct = Math.round(progress * 100);
    const remaining = estimatePrefillRemainingSec(progress, task.promptTokens, task.livePromptTokPerSec);
    return h('span', { style: { display: 'inline-flex', flexDirection: 'column', gap: 2, minWidth: 160 } },
      h('span', { style: S.value },
        `prefill 进行中 ${pct}%`
        + (task.livePromptTokPerSec !== null ? ` @ ${task.livePromptTokPerSec.toFixed(2)} t/s` : '')
        + (remaining !== null ? ` · 还剩 ~${Math.round(remaining)}s` : '')),
      // 进度条：条色 DSH 设计 token，高度 3px，与卡片文本行融合（拍板 #4）。
      h('span', { style: {
        display: 'block', height: 3, borderRadius: 2,
        background: 'var(--dsw-alias-border-l1)', overflow: 'hidden',
      } },
        h('span', { style: {
          display: 'block', height: '100%', width: `${pct}%`,
          background: 'var(--dsw-alias-brand-primary)',
        } }),
      ),
    );
  }
  // 最终值（未运行 / 无进度行 / 任务结束）。
  return h('span', { style: S.value },
    fmtDuration(task.prefillMs) + ' · ' + (task.prefillTokPerSec ? fmtNum(Math.round(task.prefillTokPerSec)) + ' t/s' : '—'));
}

// ===== Task card (list view) =====

export function TaskCard({ task, onClick }: { task: ApiTaskClient; onClick: () => void }) {
  const running = task.status === 'running';
  const stale = task.status === 'stale';
  // P0-2: 三值状态徽标——running 黄色"运行中"、stale 灰色"中断"、completed 绿色"已完成"。
  // stale 灰色与"截断"红色徽标区分（执行书 A-8）。
  const statusColor = running
    ? 'var(--dsw-alias-state-warn-primary)'
    : stale ? 'var(--dsw-alias-label-secondary)' : 'var(--dsw-alias-state-success-primary)';
  const statusText = running ? '运行中' : stale ? '中断' : '已完成';

  const cacheHit = tri(task.cacheHit);
  const cacheText = cacheHit === 1
    ? `缓存命中 ${fmtNum(task.cacheNPast)} tok`
    : cacheHit === 0 ? '缓存未命中 (SWA)' : '—';
  const cacheColor = cacheHit === 1
    ? 'var(--dsw-alias-state-success-primary)'
    : cacheHit === 0 ? 'var(--dsw-alias-state-error-primary)' : 'var(--dsw-alias-label-secondary)';

  return h('div', { style: S.card, onClick },
    // Header
    h('div', { style: { display: 'flex', alignItems: 'center', gap: 8, marginBottom: 6 } },
      h('span', { style: { fontWeight: 600, fontSize: 14, color: 'var(--dsw-alias-label-primary)' } },
        'task ' + task.taskId),
      h('span', { style: S.badge(statusColor, 'var(--dsw-alias-bg-base)') }, statusText),
      tri(task.truncated) === 1 ? h('span', { style: S.badge('var(--dsw-alias-state-error-primary)', 'var(--dsw-alias-bg-base)') }, '截断') : null,
      // P2-1（13-task A-6 步骤 6.1）：slot 选择短徽标——LCP / LRU（null 不显示；
      // 旧任务三列 NULL 是迁移后常态）。tooltip 显示完整指标（f_sim / f_keep）。
      task.slotReason !== null ? h('span', {
        style: S.badge('var(--dsw-alias-brand-primary)', 'var(--dsw-alias-bg-base)'),
        title: task.slotReason === 'similarity'
          ? `LCP 相似度选择：f_sim=${task.fSim !== null ? task.fSim.toFixed(3) : '—'}，f_keep=${task.fKeep !== null ? task.fKeep.toFixed(3) : '—'}`
          : 'LRU 选择',
      }, task.slotReason === 'similarity' ? 'LCP' : 'LRU') : null,
      h('span', { style: { marginLeft: 'auto', fontSize: 11, color: 'var(--dsw-alias-label-secondary)' } },
        fmtTime(task.startTs)),
    ),
    // Source + HTTP
    h('div', { style: { fontSize: 12, color: 'var(--dsw-alias-label-secondary)', marginBottom: 4 } },
      task.httpIp ? `${task.httpIp} (${tri(task.httpLocal) === 1 ? '本机' : '局域网'})` : '—',
      task.httpStatus ? ` · ${task.httpStatus} · ${fmtDuration((task.httpSeconds ?? 0) * 1000)}` : '',
      // P1-4（10-task A-5）：卡片显示去 query 的 endpoint（更干净）；endpoint 为
      // null/空串时回退 httpPath（防御性 ||，空串也回退——规格写死空串转 null，
      // || 防空串漏网更稳），再失败显示 —。详情页 HTTP 区保留 httpPath 原样。
      (task.endpoint || task.httpPath) ? ` · ${task.endpoint || task.httpPath}` : '',
    ),
    // Prompt + cache
    h('div', { style: { display: 'flex', gap: 16, fontSize: 12, marginBottom: 4, flexWrap: 'wrap' } },
      h('span', { style: S.label }, 'prompt ', h('span', { style: S.value }, fmtNum(task.promptTokens) + ' tok')),
      h('span', { style: { color: cacheColor, fontSize: 12 } }, cacheText),
    ),
    // Timing
    h('div', { style: { display: 'flex', gap: 16, fontSize: 12, flexWrap: 'wrap' } },
      h('span', { style: S.label }, 'prefill ', h(PrefillCell, { task, running })),
      h('span', { style: S.label }, 'decode ', h('span', { style: S.value },
        // P0-2: live 显示条件按 status 判定——running 显示"进行中"；
        // stale/completed 显示最后已知 decode 值或 —（stale 不显示进行中，
        // 避免 liveGen 残留值误导为仍在推理）。
        running && task.liveGen !== null
          ? `进行中 ${fmtNum(task.liveGen)} tok @ ${task.liveTg ? task.liveTg.toFixed(1) : '—'} t/s`
          : fmtDuration(task.decodeMs) + ' · ' + (task.decodeTokPerSec ? fmtNum(Math.round(task.decodeTokPerSec)) + ' t/s' : '—'))),
      h('span', { style: S.label }, 'total ', h('span', { style: S.value }, fmtDuration(task.totalMs))),
    ),
    // Memory
    task.memoryMiB !== null ? h('div', { style: { fontSize: 11, color: 'var(--dsw-alias-label-secondary)', marginTop: 4 } },
      `内存 ${fmtMiB(task.memoryMiB)} · ${task.memoryCheckpoints} ckpt`) : null,
  );
}

// ===== Main panel =====

export function OllamaMonitorPanel() {
  const [tasks, setTasks] = React.useState<ApiTaskClient[]>([]);
  const [stats, setStats] = React.useState<StatsClient | null>(null);
  const [busy, setBusy] = React.useState(false);
  const [selectedTaskId, setSelectedTaskId] = React.useState<number | null>(null);
  const [filter, setFilter] = React.useState<string>('all'); // 'all' | 'today' | 'week' | 'custom'
  const [customRange, setCustomRange] = React.useState<{ start: string; end: string }>({ start: '', end: '' });
  // issue #5：自定义区间反向（start > end）时置 true——任务列表不查询、
  // 筛选栏红字提示；anomaly-list 同样忽略时间筛选。
  const [rangeReversed, setRangeReversed] = React.useState<boolean>(false);
  // issue #5：统计下钻标记——点「最近 7 天」某日行时置该日的 dayStart，
  // 任务列表查询改用 timeBy=end（完成时间筛选），与统计 days 按 end_ts
  // 归天对齐（跨午夜任务从统计下钻才能对上计数）；手动改筛选即清除。
  // null = 普通筛选（列表默认语义：按开始时间 start_ts）。
  const [statsDrillDayStart, setStatsDrillDayStart] = React.useState<number | null>(null);
  // P1-5（11-task 阶段 3.1）：面板内视图切换——'tasks' 任务列表（默认）/
  // 'anomalies' 问题清单。复用现有筛选栏/返回逻辑，不新开路由或弹窗
  // （执行书决策 11）。切到清单时停任务列表轮询（省 fetch）。
  const [view, setView] = React.useState<'tasks' | 'anomalies'>('tasks');
  // P0-1（02-task §2.3 步骤 1）：journal 状态快照（/tasks 与 /stats 响应都带，
  // 取任一即可；这里从列表响应读）。null = 未收到/旧版 host，不渲染警示条。
  const [journal, setJournal] = React.useState<import('./journal-warning.ts').JournalSnapshotClient | null>(null);
  // P1-2（08-task A-3）：列表区 ref，供筛选切换回顶。声明在函数体顶部、与
  // useState 并列（讨论书 §四.1）；useRef 不缺引入。
  const listRef = React.useRef<HTMLDivElement | null>(null);
  // 2026-12-16：窗口宽度（右栏 GPU 显隐用，<900px 隐藏）。SSR/首帧给
  // 默认宽，mount 后以真实值为准。
  const [windowWidth, setWindowWidth] = React.useState<number>(typeof window !== 'undefined' ? window.innerWidth : 1200);
  React.useEffect(() => {
    const onResize = () => setWindowWidth(window.innerWidth);
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);

  // Poll task list and stats
  //
  // issue #7 三处修复：
  // ① 分页：v1 /tasks 带 total → 「已加载 X / 共约 Y」+ 加载更多按钮
  //    （PAGE_SIZE=200 一页，load-more 按 offset 追加、按 taskId 去重）；
  // ② 乱序防护：RequestSeq 单调序号，只有最新请求的响应允许落地
  //    （第 1 轮慢响应 3s 不会覆盖第 2 轮 2.1s 的结果）；切换筛选
  //    abort 在途请求（AbortController）+ 分页重置。轮询与加载更多
  //    各走独立闸门（review 修复）：共用闸门时轮询 2s 一轮的领号会
  //    作废慢于一个轮询周期的 loadMore 响应，整页静默丢失；
  // ③ 过期可见：非 2xx/异常不再静默——保留旧数据 + applyListOutcome
  //    状态机置 stale/failedNoData，提示条显示上次成功时间与连续失败
  //    次数；恢复成功自动消除（状态只前进不回退）。
  const [pagination, setPagination] = React.useState<PaginationState>({ loaded: 0, total: null, nextOffset: null });
  const [freshness, setFreshness] = React.useState<ListFreshness>(initialFreshness);
  const [loadMoreInFlight, setLoadMoreInFlight] = React.useState(false);
  const [nowTs, setNowTs] = React.useState<number>(() => Date.now());
  // 跨渲染稳定：序号闸门与在途请求控制器（筛选切换/卸载时 abort）。
  const seqRef = React.useRef(new RequestSeq());
  // review 修复：loadMore 独立闸门。与轮询共用闸门时，loadMore 领号后下一轮
  // 轮询（2s）就领了更大号，慢于一个轮询周期的 loadMore 响应回来即被作废
  // ——整页静默丢失、按钮点了没反应。独立闸门后轮询领号不再作废在途
  // loadMore；筛选切换/卸载经 invalidate 作废（loadMoreEpochRef 同步 +1）。
  const moreSeqRef = React.useRef(new RequestSeq());
  // loadMore 代际戳：点击时快照当前 epoch，响应回来时不等则说明期间筛选
  // 切换/卸载过（cleanup 已 invalidate），该页属于旧筛选 → 丢弃。
  const loadMoreEpochRef = React.useRef(0);
  const listAbortRef = React.useRef<AbortController | null>(null);
  // 分页深度（已加载到第几页；0 = 只加载了第一页）。轮询刷新只刷第一页，
  // 更深页保持用户已加载的内容（mergeTasks 去重合并）。
  const pagesLoadedRef = React.useRef(0);
  // tasks 镜像 ref：轮询回调里要读「当前已加载列表」做合并与 loaded 计数，
  // setState 函数式更新拿不到合并后长度——所有 setTasks 都经 applyTasks
  // 同步镜像（已加载数 = 镜像长度，去重后）。
  const tasksRef = React.useRef<ApiTaskClient[]>([]);
  const applyTasks = React.useCallback((next: ApiTaskClient[]) => {
    tasksRef.current = next;
    setTasks(next);
  }, []);

  React.useEffect(() => {
    // P1-5：详情视图或问题清单视图时不轮询任务列表（清单有自己的轮询）。
    if (selectedTaskId !== null || view === 'anomalies') return; // Don't poll when viewing detail
    let alive = true;
    const tick = () => {
      // Build query params based on filter（issue #7：筛选参数变化即分页重置，
      // 见下方 filterKey 依赖——本 effect 重跑时 tasks/pagination 已清空；
      // issue #5：换算收口 buildDayFilterWindow，与 anomaly-list 共用同一
      // 时间边界，本地日历解析、反向区间返回 null 不发请求）。
      const params = listFilterParams(filter, customRange, Date.now(), statsDrillDayStart);
      if (params === null) {
        // 反向区间（start > end）：不发请求（保留上次列表），筛选栏红字提示。
        setRangeReversed(true);
        return;
      }
      setRangeReversed(false);
      // 轮询刷新 = 第一页（offset=0）；加载更多走独立 fetchMore（不动本请求）。
      params.set('offset', '0');
      const seq = seqRef.current.next();
      const ctrl = new AbortController();
      listAbortRef.current?.abort(); // 取消上一轮在途请求（issue 建议「切换筛选时取消旧请求」）
      listAbortRef.current = ctrl;
      fetch(`${API_LIST}?${params}`, { cache: 'no-store', signal: ctrl.signal })
        .then(r => {
          if (!r.ok) throw new Error(`list http ${r.status}`);
          return r.json() as Promise<TasksListResponseClient>;
        })
        .then((d) => {
          // 序号闸门：非最新请求的响应丢弃（乱序防护——第 1 轮 3s 慢响应
          // 晚于第 2 轮 2.1s 快响应到达时，第 1 轮已不是最新序号）。
          if (!alive || !seqRef.current.isCurrent(seq)) return;
          const page = d.tasks ?? [];
          // 已加载多页时（pagesLoaded > 1）：本页是全局最新一页，与已加载
          // 合并去重（轮询期间新任务插入会让 offset 窗口漂移，同一任务可能
          // 跨页重复）；单页时直接替换。loaded 计数 = 合并后长度（去重后）。
          const merged = pagesLoadedRef.current > 1 ? mergeTasks(page, tasksRef.current) : page;
          applyTasks(merged);
          setBusy(d.busy ?? false);
          setJournal(d.journal ?? null);
          setPagination(derivePagination(d, merged.length, PAGE_SIZE));
          setFreshness(f => applyListOutcome(f, { kind: 'ok', now: Date.now() }));
        })
        .catch(() => {
          // 非 2xx/网络异常：保留旧数据（不动 tasks），状态机记失败。
          // abort 触发的 rejection 不算失败（筛选切换/卸载是主动行为）。
          if (!alive || ctrl.signal.aborted || !seqRef.current.isCurrent(seq)) return;
          setFreshness(f => applyListOutcome(f, { kind: 'fail', now: Date.now() }));
        });
      fetch(API_STATS, { cache: 'no-store' })
        .then(r => r.ok ? r.json() : null)
        .then((d: StatsClient | null) => { if (alive && d) setStats(d); })
        .catch(() => {});
    };
    tick();
    const poll = setInterval(tick, POLL_MS);
    // 上次成功时间展示需要秒级刷新（过期提示的「X 前」随时间增长）。
    const clock = setInterval(() => { if (alive) setNowTs(Date.now()); }, 1000);
    return () => {
      alive = false;
      clearInterval(poll);
      clearInterval(clock);
      listAbortRef.current?.abort(); // 卸载/筛选切换：取消在途请求
      listAbortRef.current = null;
      // 序号作废：effect 重跑后旧请求的迟到响应一律丢弃（双保险）。
      seqRef.current.invalidate();
    };
    // statsDrillDayStart 进依赖（issue #5）：下钻锚点变化 → 查询列切换
    // （timeBy=end + status=completed），旧 effect 的在途请求经 cleanup
    // abort + 序号作废丢弃，新 effect 立即按新窗口重拉。
  }, [selectedTaskId, filter, customRange, view, statsDrillDayStart]);

  // issue #7：切换筛选重置分页——filter/customRange 变化时旧列表属于旧筛选，
  // 混排会串天；分页与「已加载」计数一并清零（在途请求由上方 effect cleanup
  // abort + 序号作废兜底）。
  React.useEffect(() => {
    // review 修复：loadMore 闸门与代际同步作废——在途「加载更多」属于旧筛选，
    // 其响应不得落地（响应侧以 epoch 不等丢弃，这里 invalidate 双保险）。
    loadMoreEpochRef.current += 1;
    moreSeqRef.current.invalidate();
    pagesLoadedRef.current = 0;
    tasksRef.current = [];
    setTasks([]);
    setPagination({ loaded: 0, total: null, nextOffset: null });
  }, [filter, customRange]);

  /** 加载更多：按当前分页深度取下一页，追加合并（taskId 去重）。 */
  const loadMore = React.useCallback(() => {
    if (loadMoreInFlight) return;
    const nextOffset = pagination.nextOffset;
    if (nextOffset === null) return;
    setLoadMoreInFlight(true);
    // issue #5：与轮询同一换算点（buildDayFilterWindow 收口）——两处分页
    // 窗口必须一致，否则翻页边界行会丢/重；下钻锚点同带（timeBy=end）。
    const params = listFilterParams(filter, customRange, Date.now(), statsDrillDayStart);
    if (params === null) {
      // 反向区间（点加载更多前用户刚改成倒挂日期）：不发请求，红字提示。
      setRangeReversed(true);
      setLoadMoreInFlight(false);
      return;
    }
    setRangeReversed(false);
    params.set('limit', String(PAGE_SIZE));
    params.set('offset', String(nextOffset));
    // review 修复：loadMore 走独立闸门（moreSeqRef），不占轮询序号——
    // 轮询每 2s 领号不再作废在途 loadMore（慢响应整页丢失的根因）。
    const seq = moreSeqRef.current.next();
    const epoch = loadMoreEpochRef.current;
    void fetch(`${API_LIST}?${params}`, { cache: 'no-store' })
      .then(r => {
        if (!r.ok) throw new Error(`list http ${r.status}`);
        return r.json() as Promise<TasksListResponseClient>;
      })
      .then((d) => {
        // 双重校验（isLoadMoreCurrent 纯函数，测试直测）：① 独立闸门内
        // 仍是最新 loadMore（并发点击去重）；② epoch 未变（筛选切换/卸载
        // 过 → 该页属于旧筛选，丢弃）。轮询领号不再影响此判定。
        if (!isLoadMoreCurrent(moreSeqRef.current.isCurrent(seq), epoch, loadMoreEpochRef.current)) return;
        const page = d.tasks ?? [];
        // 下一页都比已加载旧：已加载在前、下一页补后（taskId 去重）。
        const merged = mergeTasks(tasksRef.current, page);
        pagesLoadedRef.current += 1;
        applyTasks(merged);
        setPagination(derivePagination(d, merged.length, PAGE_SIZE));
        setFreshness(f => applyListOutcome(f, { kind: 'ok', now: Date.now() }));
      })
      .catch(() => {
        if (!isLoadMoreCurrent(moreSeqRef.current.isCurrent(seq), epoch, loadMoreEpochRef.current)) return;
        setFreshness(f => applyListOutcome(f, { kind: 'fail', now: Date.now() }));
      })
      .finally(() => setLoadMoreInFlight(false));
    // statsDrillDayStart 进依赖：下钻态下加载更多也要带 timeBy=end +
    // status=completed（与轮询 effect 同窗口），锚点变化后取页口径一致。
  }, [filter, customRange, loadMoreInFlight, pagination.nextOffset, statsDrillDayStart]);

  // P2-2（14-task A-6 / 拍板 #2）：当前驻留快照轮询（ollama /api/ps 代理）。
  // 间隔与面板一致 2s；快照语义（不存 metrics、不做折线）；ollama 不可达
  // 时 fetchPsSnapshot 返回 available:false、卡片显示"驻留信息不可用"不报错。
  const [psSnap, setPsSnap] = React.useState<PsSnapshot | null>(null);
  React.useEffect(() => {
    if (selectedTaskId !== null || view === 'anomalies') return;
    let alive = true;
    const tick = () => {
      void fetchPsSnapshot().then(s => { if (alive) setPsSnap(s); });
    };
    tick();
    const poll = setInterval(tick, POLL_MS);
    return () => { alive = false; clearInterval(poll); };
  }, [selectedTaskId, view]);

  // P1-2（08-task A-3）：筛选切换回顶。定稿写法（讨论书 §2.2 修正 + 深度研究书 §七）：
  // ① 依赖只用 filter 字符串——不依赖 customRange 对象，自定义日期每敲一键生成新
  //    对象，进依赖数组会敲一下抖一下；日期输入不触发回顶。
  // ② 回顶放 filter 变化后的 effect 而非 onClick——setFilter 异步批处理，onClick 里
  //    scrollTo 作用在旧 DOM；effect 在 commit 后跑，作用在新 filter 渲染后的容器上。
  // ③ 7 天卡点击跳筛选（setFilter('custom')）也触发 filter 变化 → 回顶，语义正确。
  // overflow-anchor 保持默认 auto，不显式设置（深度研究书 §六：本任务要稳住别跳，
  // 与宿主 TextPreview 关 none 的方向相反，勿学）。
  React.useEffect(() => {
    listRef.current?.scrollTo({ top: 0 });
  }, [filter]);

  // Group tasks by day for the list (must stay before any conditional return: hooks order).
  // 下钻态（timeBy=end 生效）标记：分组按 endTs 而非 startTs——否则跨午夜
  // 任务（D-1 日 23:00 开始、D 日 01:00 结束）会挂在「D-1 日」分组头下，
  // 与点进来的 D 日行矛盾（审查低风险 2；纯展示错位，计数不受影响）。
  // 判定与轮询 effect 同一函数（buildDrillQueryParams + buildDayFilterWindow），
  // 两处不漂移。锚点只在点日行（custom）时置位、手改筛选即清除，非 custom
  // 下锚点恒 null → 本值恒 false，与轮询判定一致。
  const drillEnd = React.useMemo(() => {
    if (statsDrillDayStart === null) return false;
    const w = buildDayFilterWindow(filter, customRange, Date.now());
    return buildDrillQueryParams(w, statsDrillDayStart) !== null;
  }, [statsDrillDayStart, filter, customRange]);

  const groupedTasks = React.useMemo(() => {
    const groups = new Map<number, ApiTaskClient[]>();
    for (const task of tasks) {
      // 下钻态按 endTs 分组（查询列同口径）；endTs 为 NULL 的行理论上进不了
      // timeBy=end 窗口（SQL NULL 比较排除），防御回退 startTs 不丢行。
      const ds = dayStart(drillEnd && task.endTs !== null ? task.endTs : task.startTs);
      if (!groups.has(ds)) groups.set(ds, []);
      groups.get(ds)!.push(task);
    }
    return [...groups.entries()].sort((a, b) => b[0] - a[0]);
  }, [tasks, drillEnd]);

  // Detail view（2026-12-17 修复：不再整页替换，中列显示详情、左右列保留）

  // P1-2（08-task A-2）：根容器 flex 两段式——头部区固定 + 列表区独立滚动。
  // 宿主依赖注释（防未来改回 vh，执行书 A-2 / 深度研究书 §三）：
  // `height:100%` 依赖宿主给面板一个**有确定高度的 flex 列父级**——安装版
  // dsh 0.2.2-rc.5 是 .mainPanel{flex:1;min-height:0}（AppFrame.module.css），
  // 仓库版旧宿主是 .centerCol 直挂；若宿主把面板父级改成 content 高度，
  // `100%` 失效需重新评估（可能回到视口单位或让宿主补 min-height:0）。
  // **不要改回 `calc(100vh - header)`**——本面板顶边不是视口顶边，vh 基准在
  // 窗口化桌面必然算错（意见书 §3.1）。
  // 顶部留白（拍板 #3）：仅 darwin 加 --dsh-frame-top-clearance；Windows 宿主
  // .frame 已 padding-top 自扣标题栏高（AppFrame.module.css:27-32），面板再加
  // 会双算，故 Windows/Linux 不加（深度研究书 §四）。darwin/Windows 行为待有
  // 对应环境补验（执行书 A-4）。
  const isDarwin = typeof document !== 'undefined'
    && document.documentElement.dataset.platform === 'darwin';
  const rootPadding = isDarwin
    ? { left: 16, right: 16, bottom: 16, paddingTop: 'calc(16px + var(--dsh-frame-top-clearance, 0px))' }
    : 16;

  // 2026-12-17：三栏布局——左（显卡+7天统计）/ 中（任务队列）/ 右（驻留+模型事件+缓存）。
  // 根容器 row；左列 240 固定、右列 280 固定、中列 flex:1 占满。
  // 窄屏降级：<1200px 隐藏左列，<900px 隐藏右列。
  return h('div', { style: {
    height: '100%',
    boxSizing: 'border-box',
    display: 'flex',
    flexDirection: 'row',
    gap: 16,
    padding: rootPadding,
  } },
    // ===== 左列：显卡状态 + 最近 7 天统计（窄屏 <1200px 隐藏）=====
    windowWidth >= 1200
      ? h('div', { style: {
          width: 240, flex: 'none', minHeight: 0,
          display: 'flex', flexDirection: 'column',
          overflowY: 'auto',
        } },
          h(GpuSidebar),
          // 7-day stats 移到左列（仅任务视图显示）
          // issue #6：「最近 7 天」卡只展示今天及前 6 个自然日（inRecentDays
          // 按自然日过滤，不是取前 7 条——稀疏日期下前 7 条会跨出窗口）。
          // API 仍返回完整保留期数据（computeStats 不动），只是面板侧过滤。
          view === 'tasks' && stats && stats.days ? (() => {
            const recentDays = stats.days.filter(d => inRecentDays(d.dayStart));
            if (recentDays.length === 0) return null;
            return h('div', { style: { ...S.card, cursor: 'default', marginTop: 12 } },
              h('div', { style: S.sectionTitle }, '最近 7 天'),
              recentDays.map(day => {
                // issue #6：命中率与 stats.ts bySlot 同口径 hits/(hits+misses)，
                // 未知（cache_hit=null）不计分母、单列显示；分母 0 显示 —。
                const unknown = day.taskCount - day.cacheHits - day.cacheMisses;
                return h('div', {
                  key: day.dayStart,
                  style: {
                    display: 'flex', gap: 8, padding: '4px 0',
                    borderBottom: '1px solid var(--dsw-alias-border-l1)',
                    fontSize: 11, flexWrap: 'wrap', cursor: 'pointer',
                  },
                  onClick: () => {
                    // issue #5：点统计日行下钻——日期串按浏览器本地日历生成
                    // （fmtDateInput 已修，不再 toISOString 跳天）；同时记录
                    // 下钻锚点，任务列表查询改用 timeBy=end 与统计归天对齐。
                    setFilter('custom');
                    setCustomRange({ start: fmtDateInput(day.dayStart), end: fmtDateInput(day.dayStart) });
                    setStatsDrillDayStart(day.dayStart);
                  },
                },
                  h('span', { style: { fontWeight: 600, color: 'var(--dsw-alias-label-primary)', minWidth: 40 } }, fmtDate(day.dayStart)),
                  h('span', { style: S.label }, `${day.taskCount}`),
                  h('span', { style: { color: 'var(--dsw-alias-state-success-primary)' } },
                    `命中 ${fmtCacheHitRate(day)}`),
                  unknown > 0 ? h('span', { style: { color: 'var(--dsw-alias-label-secondary)' } }, `未知${unknown}`) : null,
                  day.truncated > 0 ? h('span', { style: { color: 'var(--dsw-alias-state-error-primary)' } }, `截断${day.truncated}`) : null,
                );
              }),
            );
          })() : null,
        )
      : null,

    // ===== 中列：任务队列（标题 + 筛选 + 今日统计 + 列表/清单）=====
    h('div', { style: {
      flex: 1, minWidth: 0, minHeight: 0,
      display: 'flex', flexDirection: 'column',
    } },
    // ===== 头部区：flex none（标题行 + 筛选栏 + 今日统计卡）=====
    h('div', { style: { flex: 'none' } },
      // Header
      h('div', { style: { display: 'flex', alignItems: 'center', gap: 10, marginBottom: 16 } },
        h('span', { style: {
          width: 10, height: 10, borderRadius: '50%',
          background: busy ? 'var(--dsw-alias-state-warn-primary)' : 'var(--dsw-alias-state-success-primary)',
        } }),
        h('span', { style: { fontSize: 18, fontWeight: 600, color: 'var(--dsw-alias-label-primary)' } }, 'Ollama 任务监控'),
        h('span', { style: { fontSize: 13, color: 'var(--dsw-alias-label-secondary)' } }, busy ? '推理中' : '空闲'),
        // P1-5（11-task 阶段 3.1）：面板内视图切换——任务 / 问题清单。
        h('span', { style: { marginLeft: 'auto', display: 'flex', gap: 4 } },
          ...(['tasks', 'anomalies'] as const).map(v => h('button', {
            key: v,
            onClick: () => setView(v),
            style: {
              padding: '3px 10px', cursor: 'pointer', fontSize: 12, borderRadius: 6,
              background: view === v ? 'var(--dsw-alias-brand-primary)' : 'var(--dsw-alias-bg-layer-2)',
              color: view === v ? 'var(--dsw-alias-bg-base)' : 'var(--dsw-alias-label-primary)',
              border: '1px solid var(--dsw-alias-border-l1)',
            },
          }, v === 'tasks' ? '任务' : '问题清单')),
        ),
      ),

      // Filter bar
      h('div', { style: { display: 'flex', gap: 8, marginBottom: 16, alignItems: 'center', flexWrap: 'wrap' } },
        h('span', { style: { fontSize: 12, color: 'var(--dsw-alias-label-secondary)' } }, '筛选:'),
        ...(['all', 'today', 'week', 'custom'] as const).map(f => h('button', {
          key: f,
          // issue #5：手动切换筛选清除统计下钻锚点——回列表默认语义（按
          // start_ts）；点日行下钻是唯一设置 timeBy=end 的入口。
          onClick: () => { setStatsDrillDayStart(null); setFilter(f); },
          style: {
            padding: '3px 10px', cursor: 'pointer', fontSize: 12, borderRadius: 6,
            background: filter === f ? 'var(--dsw-alias-brand-primary)' : 'var(--dsw-alias-bg-layer-2)',
            color: filter === f ? 'var(--dsw-alias-bg-base)' : 'var(--dsw-alias-label-primary)',
            border: '1px solid var(--dsw-alias-border-l1)',
          },
        }, f === 'all' ? '全部' : f === 'today' ? '今天' : f === 'week' ? '近7天' : '自定义')),
        filter === 'custom' ? h('span', { style: { display: 'flex', gap: 4, alignItems: 'center' } },
          h('input', {
            type: 'date', value: customRange.start,
            onChange: e => { setStatsDrillDayStart(null); setCustomRange(r => ({ ...r, start: e.target.value })); },
            style: { fontSize: 12, padding: '2px 6px' },
          }),
          h('span', { style: { color: 'var(--dsw-alias-label-secondary)' } }, '至'),
          h('input', {
            type: 'date', value: customRange.end,
            onChange: e => { setStatsDrillDayStart(null); setCustomRange(r => ({ ...r, end: e.target.value })); },
            style: { fontSize: 12, padding: '2px 6px' },
          }),
          // issue #5：反向区间（start > end）红字提示——不静默倒挂查询。
          rangeReversed ? h('span', { style: { fontSize: 12, color: 'var(--dsw-alias-state-error-primary)' } }, '开始日期不能晚于结束日期') : null,
        ) : null,
      ),

      // P0-1 journal 断档警示条
      (() => {
        const w = journalWarning(journal);
        if (w === null) return null;
        const fg = w.color === 'error'
          ? 'var(--dsw-alias-state-error-primary)'
          : 'var(--dsw-alias-state-warn-primary)';
        return h('div', { style: {
          marginBottom: 16, padding: '8px 12px', borderRadius: 6,
          border: `1px solid ${fg}`, fontSize: 12, color: fg,
          display: 'flex', alignItems: 'center', gap: 8,
        } }, w.text);
      })(),

      // issue #7：列表数据过期/获取失败警示条（保留旧数据时可见，恢复自动消除）。
      (() => {
        const w = fmtFreshnessWarning(freshness, nowTs);
        if (w === null) return null;
        const fg = 'var(--dsw-alias-state-warn-primary)';
        return h('div', { style: {
          marginBottom: 16, padding: '8px 12px', borderRadius: 6,
          border: `1px solid ${fg}`, fontSize: 12, color: fg,
          display: 'flex', alignItems: 'center', gap: 8,
        } }, w);
      })(),

      // Today stats（仅任务视图）
      view === 'tasks' && stats ? h('div', { style: { ...S.card, cursor: 'default', marginBottom: 16 } },
        h('div', { style: S.sectionTitle }, '今日统计'),
        h('div', { style: { display: 'flex', gap: 16, flexWrap: 'wrap' } },
          h(StatBlock, { label: '任务数', value: fmtNum(stats.today.taskCount) }),
          h(StatBlock, { label: 'Prompt tokens', value: fmtNum(stats.today.promptTokens) }),
          h(StatBlock, { label: '输出 tokens', value: fmtNum(stats.today.outputTokens) }),
          // issue #6：今日命中率与 bySlot/每日行共用 fmtCacheHitRate
          // （分母 hits+misses，未知不计分母；分母 0 → —，不再显示 0%）。
          h(StatBlock, { label: '缓存命中率', value: fmtCacheHitRate(stats.today),
            sub: `命中 ${stats.today.cacheHits} · 未命中 ${stats.today.cacheMisses}` }),
          h(StatBlock, { label: '缓存读取', value: fmtNum(stats.today.cacheReadTokens) + ' tok' }),
        ),
        // 按 slot 统计
        stats.bySlot !== undefined && stats.bySlot.length > 0 ? h('div', { style: { marginTop: 8 } },
          h('div', { style: { fontSize: 11, color: 'var(--dsw-alias-label-secondary)', marginBottom: 4 } },
            `按 slot 统计（当前配置仅 1 个 slot，单行属正常）`),
          ...stats.bySlot.map(s => h('div', {
            key: s.slotId ?? 'null',
            style: { display: 'flex', gap: 12, fontSize: 12, padding: '2px 0', flexWrap: 'wrap' },
          },
            h('span', { style: S.label }, `slot ${s.slotId ?? '—'}`),
            h('span', { style: S.label }, `${fmtNum(s.taskCount)} 任务`),
            h('span', { style: S.label }, `任务级命中率 ${s.cacheHitRate !== null ? (s.cacheHitRate * 100).toFixed(0) + '%' : '—'}`),
            h('span', { style: S.label }, `token 级命中率 ${s.tokenCacheHitRate !== null ? (s.tokenCacheHitRate * 100).toFixed(0) + '%' : '—'}`),
          )),
        ) : null,
      ) : null,
    ),

    // ===== 列表区：独立滚动 =====
    // 2026-12-17 修复：selectedTaskId 时中列显示详情（左右列保留），
    // 不再整页替换 DetailView。
    selectedTaskId !== null
      ? h('div', { style: { flex: 1, minHeight: 0, overflowY: 'auto' } },
          h(DetailView, { taskId: selectedTaskId, onBack: () => setSelectedTaskId(null) }))
      : view === 'anomalies'
      ? h(AnomalyList, { filter, customRange, onOpenTask: (taskId) => setSelectedTaskId(taskId) })
      : h('div', { ref: listRef, style: { flex: 1, minHeight: 0, overflowY: 'auto' } },
          groupedTasks.length === 0
            ? h('div', { style: { padding: 24, color: 'var(--dsw-alias-label-secondary)', textAlign: 'center' } },
                freshness.failedNoData ? '数据获取失败，暂无数据（将自动重试）' : '暂无任务数据')
            : groupedTasks.map(([ds, dayTasks]) => h('div', { key: ds, style: { marginBottom: 16 } },
                h('div', { style: { fontSize: 13, fontWeight: 600, marginBottom: 8, color: 'var(--dsw-alias-label-primary)' } },
                  `${fmtDate(ds)} (${dayTasks.length})`),
                dayTasks.map(task => h(TaskCard, {
                  key: task.taskId,
                  task,
                  onClick: () => setSelectedTaskId(task.taskId),
                })),
              )),
          // issue #7：已加载数 + 加载更多（total 来自 v1 /tasks；近似值口径
          // 「共约 N 条」——《06》通用约定，COUNT 与分页之间可能有新写入）。
          groupedTasks.length > 0 || pagination.loaded > 0 ? h('div', {
            style: {
              display: 'flex', alignItems: 'center', gap: 10, padding: '8px 0 16px',
              fontSize: 12, color: 'var(--dsw-alias-label-secondary)',
            },
          },
            h('span', {}, fmtLoadedCount(pagination.loaded, pagination.total)),
            pagination.nextOffset !== null ? h('button', {
              onClick: () => loadMore(),
              disabled: loadMoreInFlight,
              style: {
                padding: '3px 12px', cursor: loadMoreInFlight ? 'default' : 'pointer',
                fontSize: 12, borderRadius: 6,
                background: 'var(--dsw-alias-bg-layer-2)',
                color: 'var(--dsw-alias-label-primary)',
                border: '1px solid var(--dsw-alias-border-l1)',
              },
            }, loadMoreInFlight ? '加载中…' : '加载更多') : null,
          ) : null,
        ),
    ), // ===== 中列结束 =====

    // ===== 右列：当前驻留 + 模型事件 + 缓存健康度（窄屏 <900px 隐藏）=====
    // 2026-12-17 修复：去掉 view==='tasks' 条件——右列始终显示（问题清单/
    // 详情页时右列内容保留，用户要求）。
    windowWidth >= 900
      ? h('div', { style: {
          width: 280, flex: 'none', minHeight: 0,
          display: 'flex', flexDirection: 'column',
          overflowY: 'auto',
        } },
          h(ResidentCard, { snap: psSnap }),
          h(ModelEventsSection),
          h(CacheHealthSection),
        )
      : null,
  );
}