/**
 * journal 断档警示条（07-task A-6，02-task §2.3 连修复一起搬）：
 * journalWarning + GAP 常量 + 类型。文案红线：只写"监控断档"，不写
 * "ollama 中断"——监控无权断言 ollama 状态（纯只读定位）。ollama 长期
 * 空闲时警示条持续悬挂是正确行为（《01-说明书》）。
 */
import { fmtDuration, fmtTime } from './format.ts'

const GAP_WARN_MS = 300000;   // 断档 >5min 黄色警示线（与 host 侧同值）
const GAP_LOST_MS = 3600000;  // 断档 >1h：历史无法补回（与 host 侧同值）

/** host /tasks 与 /stats 响应的 journal 快照（P0-1）。 */
export interface JournalSnapshotClient {
  status: string
  lastSeenTs: number | null
  gapStartTs: number | null
  gapEndTs: number | null
  gapMs: number | null
  retryCount: number
  parseFailCount: number
}

/** 警示条渲染数据；无警示返回 null。 */
export interface JournalWarning {
  color: 'warn' | 'error'
  text: string
}

/**
 * 警示条数据；无警示返回 null。分支按执行书 §2.3 表格顺序：
 *  ① gapMs > 1h → 黄 + "超过 1 小时的历史无法补回"追加文案；
 *  ② gapMs > 5min → 黄；③ down 且 retryCount ≥5 → 红；④ parseFailCount >0
 *  且 following/degraded → 黄（日志格式异常）。
 * gapMs 进行中（未恢复）由 host 快照按 now-gapStartTs 结算；区间展示：
 * 恢复中"起–现在"，已结算"起–止"。消失条件：following 且无断档 → null
 * （2 个轮询周期 ≈4s 内，验收 3b）。
 */
export function journalWarning(journal: JournalSnapshotClient | null): JournalWarning | null {
  if (!journal) return null;
  const { status, gapMs, retryCount, parseFailCount, gapStartTs, gapEndTs } = journal;
  const gapMsNum = typeof gapMs === 'number' ? gapMs : null;
  if (gapMsNum !== null && gapMsNum > GAP_WARN_MS) {
    const live = status === 'reconnecting' || status === 'down';
    const dur = fmtDuration(gapMsNum);
    const range = gapStartTs !== null && gapStartTs !== undefined
      ? (live && gapEndTs === null
        ? `${fmtTime(gapStartTs)}–现在`
        : (gapEndTs !== null && gapEndTs !== undefined
          ? `${fmtTime(gapStartTs)}–${fmtTime(gapEndTs)}`
          : fmtTime(gapStartTs)))
      : '';
    const suffix = gapMsNum > GAP_LOST_MS ? '；超过 1 小时的历史无法补回' : '';
    return { color: 'warn', text: `监控断档 ${dur}${range ? `（${range}）` : ''}，期间任务数据可能不完整${suffix}` };
  }
  if (status === 'down' && retryCount >= 5) {
    return { color: 'error', text: `journal 连接反复失败（${retryCount} 次），监控可能长期中断` };
  }
  if (parseFailCount > 0 && (status === 'following' || status === 'degraded')) {
    return { color: 'warn', text: `日志格式异常：连续 ${parseFailCount} 行无法解析，监控断档判定可能不准` };
  }
  return null;
}