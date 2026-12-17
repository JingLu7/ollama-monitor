/**
 * 日期工具（issue #5，任务与异常共用）：日期筛选的时区正确换算集中一处。
 *
 * 背景（issue #5 复现，Asia/Shanghai）：
 * - 旧 client fmtDateInput 用 toISOString() 取 UTC 日期——上海 17 日 00:00
 *   的 epoch 转出来是 16 日，点统计行填错日期；
 * - 旧 client 手选日期 `new Date('2026-12-17')` 按 JS 规范解析为 **UTC 午夜**
 *   （= 上海 08:00），当日 00:00–07:59 的任务被漏掉、窗口右端多含次日 8 小时；
 * - 旧 client 右端固定 +24h——有夏令时的时区错（纽约 3/8 只有 23 小时，
 *   +24h 落到 3/9 01:00，12/27 型 fall-back 日 25 小时则少含 1 小时）。
 *
 * 约定时区 = **浏览器（运行环境）本地时区**，即 <input type="date"> 的原生
 * 语义、也是用户看到的日历：日期字符串 ⇄ epoch 转换、自然日界、次日零点
 * 一律按本地日历计算（nextDayStart 用 setHours 进位而非加固定毫秒数）。
 * 主机与浏览器时区不同的规则见 docs/spec/06「时间与时区约定」——存储/
 * 统计归天锚（/stats days[].dayStart）由主机进程本地时区生成，部署常态
 * host 与浏览器同机同 TZ 时两者一致；不一致时面板下钻筛选以浏览器本地日
 * 为准，点统计行仍把主机生成的 dayStart 转成同地日历的日期串（fmtDateInput）。
 *
 * 本文件 host 侧只用 fmtDateInput（stats 锚点 → 日期串）与 parseDateInput
 * （API 参数校验共用 parseDateParts），client 侧全部导出；不引 react、
 * 不碰 DOM，tsdown client/host 两个构建目标都能打。
 */

/** 补零到两位。 */
function pad2(n: number): string {
  return String(n).padStart(2, '0')
}

/** epoch ms → 浏览器本地时区的 `YYYY-MM-DD`（日历年月日，按本地日历取）。 */
export function fmtDateInput(ts: number): string {
  const d = new Date(ts)
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`
}

/**
 * `YYYY-MM-DD` → 本地时区当日 00:00 的 epoch ms。
 * 显式按本地时区构造（new Date(y, m-1, d)），**不用** `new Date(str)`——
 * 后者对无时区后缀的日期串按 UTC 解析（ES 规范），是 issue #5 手选漏掉
 * 凌晨的根因。格式非法（NaN）返回 null。
 */
export function parseDateInput(s: string): number | null {
  const parts = parseDateParts(s)
  if (parts === null) return null
  const d = new Date(parts.year, parts.month - 1, parts.day)
  return Number.isNaN(d.getTime()) ? null : d.getTime()
}

/**
 * `YYYY-MM-DD` 的严格解析（parseDateInput / routes 参数校验共用）：
 * 必须是 4 位年-2 位月-2 位日、月 1–12、日 1–31，且是真实日历日
 * （2026-02-30 之类 roll-over 后对不上的拒绝）。不合法返回 null。
 */
export function parseDateParts(s: string): { year: number; month: number; day: number } | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s)
  if (m === null) return null
  const year = Number(m[1])
  const month = Number(m[2])
  const day = Number(m[3])
  if (month < 1 || month > 12 || day < 1 || day > 31) return null
  const d = new Date(year, month - 1, day)
  if (d.getFullYear() !== year || d.getMonth() !== month - 1 || d.getDate() !== day) return null
  return { year, month, day }
}

/**
 * 次日零点（本地日历，DST 安全）：当日 00:00 的 epoch +1 天后按新日历日
 * 重新取零点。**不是固定 +86400000**——spring-forward 日只有 23 小时、
 * fall-back 日 25 小时（issue #5 验收「夏令时切换」）。
 * 结果 = 包含 ts 的那个本地日历日的下一日 00:00（开区间右端）。
 */
export function nextDayStart(ts: number): number {
  const d = new Date(ts)
  d.setDate(d.getDate() + 1)
  d.setHours(0, 0, 0, 0)
  return d.getTime()
}
