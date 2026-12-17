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