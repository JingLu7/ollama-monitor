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
