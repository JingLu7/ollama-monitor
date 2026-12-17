/**
 * 格式化助手（07-task A-6，执行书 §二）：fmtDuration/fmtNum/fmtMiB/fmtTime/
 * fmtDate/dayStart/fmtDateInput/tri 迁出。**toSnake 不迁（废弃）**——方案 C
 * （深度研究书 §二实测修正则不可行 + 执行书 1.12 拍板）：client 直读
 * camelCase，转换层删除。tri 保留（null/boolean 归一与命名无关）。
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

export function fmtDateInput(ts: number): string {
  const d = new Date(ts);
  return d.toISOString().slice(0, 10);
}

/** Normalize API booleans/ints to 1/0/null for === comparisons. */
export function tri(v: boolean | number | null | undefined): number | null {
  if (v === null || v === undefined) return null;
  return v ? 1 : 0;
}

/**
 * issue #6：缓存命中率格式化——今日统计卡与「最近 7 天」每日行共用同一函数
 * （口径与 stats.ts bySlot/by-endpoint 一致）：
 * - 分母 = cacheHits + cacheMisses，cache_hit=null 两边不计（三态：命中/未命中/未知）；
 * - 分母为 0（全未知或无任务）→ '—'，不显示 0%；
 * - 全未知不再被当 0%（旧口径 cacheHits/taskCount 把未知算进分母）。
 * today 与 days 元素结构同形，直接传各自对象即可。
 */
export function fmtCacheHitRate(s: { cacheHits: number; cacheMisses: number }): string {
  const denom = s.cacheHits + s.cacheMisses;
  if (denom === 0) return '—';
  return ((s.cacheHits / denom) * 100).toFixed(0) + '%';
}

/**
 * issue #6：「最近 7 天」卡窗口过滤——今天及前 6 个自然日（7 个自然日的
 * dayStart 集合），按 dayStart 判断。不用「取前 7 条」：稀疏日期下前 7 条
 * 会跨出 7 天窗口（issue 建议修改原文）。
 * 自然日口径与滚动 168 小时区分：窗口锚点是本地今天 00:00（dayStart(now)），
 * 前推 6 天，与「近 7 天」筛选按钮的滚动 7×24h 是两种口径（后者是任务列表
 * 筛选，保持不动）。
 */
export function inRecentDays(ds: number, now: number = Date.now()): boolean {
  const today0 = dayStart(now);
  return ds >= today0 - 6 * 24 * 60 * 60 * 1000 && ds <= today0;
}