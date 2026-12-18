/**
 * 任务列表分页与轮询状态机（issue #7）：纯逻辑模块，无 React 依赖。
 *
 * panel.ts 的列表轮询原来有三个问题（issue #7 复现）：
 * ① 固定 limit=200 无总量提示——同日超过 200 条时最早记录不可达；
 * ② 轮询响应乱序——alive 只防 effect 销毁，第 1 轮慢响应（3s）会覆盖
 *    第 2 轮快响应（2.1s）的结果；
 * ③ 非 2xx/异常静默保留旧数据——Host 断连时用户无从识别。
 *
 * 本模块把三件事收敛为纯函数/纯状态机（vitest 无 react-dom，沿用
 * p21-ui.test.ts「显示规则镜像为纯函数」先例，真实渲染在宿主环境）：
 * - 分页：已加载数 + total（v1 /tasks 携带）→ 加载更多按钮的可见性与
 *   下一页 offset；total 是近似值（《06》通用约定：COUNT 与分页查询之间
 *   可能有新写入），展示文案不得硬断言相等。
 * - 轮询序号：单调递增 reqId，只有最新请求的响应允许落地（乱序防护）；
 *   筛选切换时取消在途请求（AbortController）并重置分页。
 *   「加载更多」走独立闸门（review 修复）：它与轮询共用闸门时，领号后
 *   下一轮轮询（2s）就领了更大号，慢于一个轮询周期的 loadMore 响应回来
 *   即被作废——整页静默丢失、按钮点了没反应。独立闸门后轮询领号不再
 *   作废在途 loadMore，只有筛选切换/卸载（invalidate）才作废。
 * - 过期状态机：失败（非 2xx/网络异常）保留旧数据 + 记失败，可见过期
 *   提示；恢复成功后提示自动消除、上次成功时间刷新。状态只前进不回退
 *   （stale 期间任何失败不会把「过期」清掉）。
 */
import type { ApiTaskClient } from './styles.ts'
// issue #5：筛选换算收口点（与 anomaly-list 共用）；listFilterParams 委托它，
// 保证面板轮询/加载更多与异常清单的时间边界一致。
import { buildDayFilterWindow, buildDrillQueryParams } from './date-filter.ts'

// ===== 分页 =====

/** 首屏/每页条数（与旧面板 limit=200 一致；v1 上限 1000）。 */
export const PAGE_SIZE = 200;

/**
 * v1 列表响应（/api/ollama-monitor/v1/tasks）。total 只在 v1 携带
 * （《06》：v1 与旧路径差异①）；旧路径响应无此字段 → total 为 null，
 * 面板退化为「已加载 N 条」且不显示加载更多（拿不到总量无法判断还有没有）。
 */
export interface TasksListResponseClient {
  tasks?: ApiTaskClient[]
  total?: number | null
  busy?: boolean
  timestamp?: number
  journal?: import('./journal-warning.ts').JournalSnapshotClient
}

export interface PaginationState {
  /** 已加载条数（当前列表长度）。 */
  loaded: number
  /** 服务端总量（近似值；null = 旧路径/未携带）。 */
  total: number | null
  /** 下一页 offset；null = 已全部加载。 */
  nextOffset: number | null
}

/**
 * 由「本页响应 + 已加载列表」推导分页状态。
 * - total 缺失（旧路径）→ nextOffset 按「本页满页则可能还有」保守推断；
 *   total 存在且 loaded ≥ total → 加载完毕。
 * - 满页判定用响应条数（不是 loaded 增量），load-more 并发在途时也不误判。
 */
export function derivePagination(page: TasksListResponseClient | null, loaded: number, pageSize: number = PAGE_SIZE): PaginationState {
  const total = page?.total ?? null;
  const pageCount = page?.tasks?.length ?? 0;
  if (total !== null) {
    return { loaded, total, nextOffset: loaded < total ? loaded : null };
  }
  // 旧路径兜底：满页 → 可能还有下一页（offset 按已加载数推进）。
  return { loaded, total: null, nextOffset: pageCount >= pageSize ? loaded : null };
}

/**
 * 已加载数/总量展示文案。total 近似值语义（《06》）：只说「已加载 X /
 * 共约 Y」，不承诺精确相等；total 缺失只说已加载数。
 */
export function fmtLoadedCount(loaded: number, total: number | null): string {
  return total !== null ? `已加载 ${loaded} / 共约 ${total} 条` : `已加载 ${loaded} 条`;
}

/**
 * 合并两批任务（去重，primary 在前）。taskId 是面板的 key，重复会 React
 * key 冲突；轮询期间新任务插入会让 offset 窗口漂移，同一任务可能跨页
 * 重复出现，必须去重。
 * - 轮询刷新（refresh）：mergeTasks(本页新数据, 已加载)——本页是全局最新
 *   一页，排前；已加载里不在本页的都比本页旧，排后，全局仍 start_ts DESC。
 * - 加载更多（load-more）：mergeTasks(已加载, 下一页)——下一页都比已加载
 *   旧，排后。
 * 两个方向都用同一函数，调用方决定主次。
 */
export function mergeTasks(primary: ApiTaskClient[], secondary: ApiTaskClient[]): ApiTaskClient[] {
  const seen = new Set<number>();
  const out: ApiTaskClient[] = [];
  for (const t of primary) {
    if (seen.has(t.taskId)) continue;
    seen.add(t.taskId);
    out.push(t);
  }
  for (const t of secondary) {
    if (seen.has(t.taskId)) continue;
    seen.add(t.taskId);
    out.push(t);
  }
  return out;
}

// ===== 轮询序号（乱序防护）=====

/**
 * 序号闸门：每次发起请求领一个单调递增 id；响应回来时只有「仍是最新
 * id」才允许落地。issue 复现场景：第 1 轮（id=1）延迟 3s、第 2 轮
 * （id=2）2.1s 返回——第 2 轮先落地后，第 1 轮的响应因 id 过期被丢弃，
 * 不会用旧数据覆盖新数据。
 *
 * 与 AbortController 双保险：切换筛选时 abort 在途请求（省流量、快释放），
 * abort 失败/竞态下（响应已发出但 abort 晚到）序号闸门兜底。
 */
export class RequestSeq {
  #latest = 0;
  /** 领号：返回本次请求的序号（单调递增）。 */
  next(): number { return ++this.#latest }
  /** 是否仍是最新请求（响应落地前校验）。 */
  isCurrent(id: number): boolean { return id === this.#latest }
  /** 作废全部在途响应（不推荐——会让所有已领号响应失效；筛选切换用 abort+重置）。 */
  invalidate(): void { this.#latest += 1 }
}

/**
 * loadMore 响应是否允许落地（review 修复的纯函数形态，panel 与测试共用）。
 * 两个条件：
 * ① 该 loadMore 仍是独立闸门（moreSeqRef）里的最新一次——并发点击去重；
 * ② 代际戳未变——点击时快照的 epoch 与当前一致。轮询每 2s 领号（走
 *    seqRef 轮询闸门）不再影响此判定：旧实现共用闸门时，loadMore 领号后
 *    下一轮轮询领更大号，慢于一个轮询周期的响应回来 isCurrent=false 被
 *    静默丢弃（整页丢失、按钮无反应）。epoch 由筛选切换/卸载 +1，保证
 *    旧筛选的在途 loadMore 响应不落地（混排会串天）。
 */
export function isLoadMoreCurrent(seqCurrent: boolean, clickedEpoch: number, currentEpoch: number): boolean {
  return seqCurrent && clickedEpoch === currentEpoch
}

// ===== 过期/恢复状态机 =====

export interface ListFreshness {
  /** 上次成功时间（ms epoch）；null = 从未成功。 */
  lastSuccessTs: number | null
  /** 过期态：有成功历史后请求失败，旧数据仍在展示但已不是最新。 */
  stale: boolean
  /** 首次加载即失败（无旧数据可保，列表区走空态 + 错误提示）。 */
  failedNoData: boolean
  /** 连续失败次数（展示用；恢复即清零）。 */
  failCount: number
}

/** 初始 freshness（挂载时）。 */
export function initialFreshness(): ListFreshness {
  return { lastSuccessTs: null, stale: false, failedNoData: false, failCount: 0 };
}

export type ListOutcome =
  | { kind: 'ok'; now: number }
  | { kind: 'fail'; now: number };

/**
 * 过期状态机转移（纯函数）：
 * - ok：刷新 lastSuccessTs、清 stale/failedNoData、failCount 归零
 *   （恢复后提示自动消除——issue 验收「恢复后自动消除」）。
 * - fail：保留旧数据（调用方不动 tasks）。有成功历史 → stale 置位
 *   （「保留旧数据时可见过期提示」）；从未成功 → failedNoData 置位
 *   （没有旧数据可展示，不能谎称「显示的是旧数据」）。failCount +1。
 * 状态只前进：stale/failedNoData 期间再失败不清除、不回退
 * （「状态不回退」——只有 ok 能清）。
 */
export function applyListOutcome(prev: ListFreshness, outcome: ListOutcome): ListFreshness {
  if (outcome.kind === 'ok') {
    return { lastSuccessTs: outcome.now, stale: false, failedNoData: false, failCount: 0 };
  }
  return {
    lastSuccessTs: prev.lastSuccessTs,
    stale: prev.stale || prev.lastSuccessTs !== null,
    failedNoData: prev.failedNoData || prev.lastSuccessTs === null,
    failCount: prev.failCount + 1,
  };
}

/**
 * 失败提示条文案（null = 不显示）。两种形态：
 * - 过期（有旧数据）：「数据获取失败，显示的是 X 前最后一次成功的数据」；
 * - 首次即失败（无旧数据）：「数据获取失败，暂无数据」。
 * 红线口径同 journal-warning：只陈述监控数据的状态，不断言 Host/ollama 本身。
 */
export function fmtFreshnessWarning(f: ListFreshness, now: number): string | null {
  if (f.stale && f.lastSuccessTs !== null) {
    const ago = Math.max(0, Math.round((now - f.lastSuccessTs) / 1000));
    const agoText = ago < 60 ? `${ago} 秒` : ago < 3600 ? `${Math.floor(ago / 60)} 分钟` : `${Math.floor(ago / 3600)} 小时`;
    return `数据获取失败，显示的是 ${agoText}前最后一次成功的数据（连续失败 ${f.failCount} 次）`;
  }
  if (f.failedNoData) {
    return `数据获取失败，暂无数据（连续失败 ${f.failCount} 次），将自动重试`;
  }
  return null;
}

// ===== 筛选切换 =====

/**
 * 列表查询参数（轮询与「加载更多」共用同一换算点——两处分页窗口必须一致，
 * 否则翻页边界行会丢/重）。换算本体委托 buildDayFilterWindow（issue #5 收口，
 * 与 anomaly-list 共用：本地日历解析 + 日历进位，不再 new Date(str) 按 UTC、
 * 不再固定 +24h）；本函数只在其上附加列表机制参数：
 * - limit=PAGE_SIZE（v1 分页页大小）；
 * - 统计下钻锚点相符时附加 timeBy=end + status=completed（issue #5，
 *   判定收口 buildDrillQueryParams，与 computeStats 同口径）；
 * - offset 由调用方设置（轮询=0，加载更多=nextOffset）。
 * 返回 null = 反向区间（start > end）：调用方不发请求、筛选栏红字提示
 * （issue #5：不静默倒挂查询）。
 */
export function listFilterParams(
  filter: string,
  customRange: { start: string; end: string },
  now: number,
  drillDayStart: number | null = null,
): URLSearchParams | null {
  const win = buildDayFilterWindow(filter, customRange, now);
  if (win.invalid === true) return null;
  const params = new URLSearchParams();
  params.set('limit', String(PAGE_SIZE));
  if (win.dayStart !== undefined) params.set('dayStart', String(win.dayStart));
  if (win.dayEnd !== undefined) params.set('dayEnd', String(win.dayEnd));
  const drill = buildDrillQueryParams(win, drillDayStart);
  if (drill !== null) {
    params.set('timeBy', drill.timeBy);
    params.set('status', drill.status);
  }
  return params;
}
