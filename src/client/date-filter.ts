/**
 * issue #5：筛选栏 → dayStart/dayEnd 查询参数的**唯一**换算点（panel 任务
 * 列表与 anomaly-list 问题清单共用，保证「任务与异常的时间边界一致」）。
 * 纯函数、不依赖 DOM，测试直接打。
 *
 * 规则（全部按浏览器本地日历，见 src/dates.ts 头注）：
 * - today：[今天 00:00, 次日 00:00)——右端用 nextDayStart 进位，不固定 +24h；
 * - week：滚动 7×24h（任务列表筛选的既有口径，issue #6 留痕，不动）；
 * - custom：起止**独立**处理——只填一端就只过滤那一端（旧代码仅填结束日期
 *   会被整体忽略）；两端都填且 start > end 为反向区间（invalid: true），
 *   调用方应忽略时间筛选并提示，不得发出倒挂窗口；
 * - all / custom 两端皆空：无时间参数（看全部）。
 */
import { dayStart } from './format.ts';
import { parseDateInput, nextDayStart } from '../dates.ts';

export interface DayFilterWindow {
  dayStart?: number;
  dayEnd?: number;
  /** 反向区间（start > end）：调用方忽略时间筛选并提示。 */
  invalid?: boolean;
}

/**
 * 统计下钻附加参数（issue #5 审查修复 finding 1）：点统计日行下钻时，在
 * 日期窗口之上附加——
 * - `timeBy=end`：按完成时间归日，与统计 days（end_ts 归天）口径一致；
 * - `status=completed`：与 computeStats 的 `status='completed'` 过滤同口径。
 *   stale 中断任务置 stale 时写 endTs=lastEventTs（service.ts scanStale），
 *   只切 timeBy=end 不排除 stale 会让下钻列表/total 比统计行多出「中断」
 *   任务（跨午夜恰是 stale 高发形态，错位在最需要它的场景可见）。
 * 生效条件：非反向区间且窗口左端恰为下钻锚点（与 panel 原判定一致）。
 * 纯函数、不依赖 DOM，测试直接打。返回 null = 不下钻（普通筛选语义）。
 */
export function buildDrillQueryParams(
  win: DayFilterWindow,
  drillDayStart: number | null,
): { timeBy: 'end'; status: 'completed' } | null {
  if (drillDayStart === null || win.invalid === true || win.dayStart !== drillDayStart) return null;
  return { timeBy: 'end', status: 'completed' };
}

export function buildDayFilterWindow(
  filter: string,
  customRange: { start: string; end: string },
  now: number,
): DayFilterWindow {
  if (filter === 'today') {
    const s = dayStart(now);
    return { dayStart: s, dayEnd: nextDayStart(s) };
  }
  if (filter === 'week') {
    return { dayStart: now - 7 * 24 * 3600 * 1000 };
  }
  if (filter === 'custom') {
    const s = customRange.start !== '' ? parseDateInput(customRange.start) : null;
    const e = customRange.end !== '' ? parseDateInput(customRange.end) : null;
    if (s === null && e === null) return {};
    if (s !== null && e !== null && s > e) return { invalid: true };
    const w: DayFilterWindow = {};
    if (s !== null) w.dayStart = s;
    if (e !== null) w.dayEnd = nextDayStart(e);
    return w;
  }
  return {};
}
