/**
 * 格式化助手（07-task A-6，执行书 §二）：fmtDuration/fmtNum/fmtMiB/fmtTime/
 * fmtDate/dayStart/fmtDateInput/tri 迁出。**toSnake 不迁（废弃）**——方案 C
 * （深度研究书 §二实测修正则不可行 + 执行书 1.12 拍板）：client 直读
 * camelCase，转换层删除。tri 保留（null/boolean 归一与命名无关）。
 *
 * issue #5（日期筛选时区修复）：本文件是任务列表（panel）与异常清单
 * （anomaly-list）**共用**的日期工具落点。约定时区 = **浏览器本地时区**
 * （<input type=date> 的原生语义，也是用户看到的日历）：日期字符串 ⇄ epoch
 * 转换、自然日界、筛选区间一律按浏览器本地日历计算，不用 UTC、不固定 +24h。
 * 主机与浏览器时区不同的规则见 docs/spec/06「时间与时区约定」：/stats
 * days[].dayStart 归天锚由主机进程本地时区生成，部署常态 host 与浏览器同地
 * （同 TZ）时两者一致；不一致时面板以下钻筛选的浏览器本地日为准。
 */

export function fmtDuration(ms: number | null | undefined): string {
  if (ms === null || ms === undefined) return '—';
  let m = ms;
  if (m < 0) m = 0;
  if (m < 1000) return Math.round(m) + 'ms';
  const s = m / 1000;
  if (s < 60) return s.toFixed(1) + 's';
  const min = Math.floor(s / 60);
  return min + 'm ' + Math.round(s % 60) + 's';
}

export function fmtNum(n: number | null | undefined): string {
  if (n === null || n === undefined) return '—';
  return n.toLocaleString('en-US');
}

export function fmtMiB(n: number | null | undefined): string {
  if (n === null || n === undefined) return '—';
  return n.toFixed(0) + ' MiB';
}

export function fmtTime(ts: number | null | undefined): string {
  if (!ts) return '—';
  const d = new Date(ts);
  return d.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

export function fmtDate(ts: number | null | undefined): string {
  if (!ts) return '—';
  const d = new Date(ts);
  return d.toLocaleDateString('zh-CN', { month: 'numeric', day: 'numeric' });
}

export function dayStart(ts: number): number {
  const d = new Date(ts);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

// issue #5：fmtDateInput 旧实现用 toISOString()（UTC 日期），上海 17 日 00:00
// 转出 16 日——点统计行填错日期。改委托 src/dates.ts（浏览器本地日历取年月日），
// 任务列表（panel）与异常清单（anomaly-list）共用同一份工具。
export { fmtDateInput, parseDateInput, nextDayStart } from '../dates.ts';
export type { DayFilterWindow } from './date-filter.ts';
export { buildDayFilterWindow, buildDrillQueryParams } from './date-filter.ts';

/** Normalize API booleans/ints to 1/0/null for === comparisons. */
export function tri(v: boolean | number | null | undefined): number | null {
  if (v === null || v === undefined) return null;
  return v ? 1 : 0;
}