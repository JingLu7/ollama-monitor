// P2-1（13-task A-7 / 验收 1）：client UI 显示逻辑机械测试。
// 载体手法沿用 p14-endpoint.test.ts UI-1 先例——显示规则是纯函数取值逻辑，
// 不渲染 DOM（vitest 环境无 react-dom；真实渲染待宿主环境）。三处 UI：
// ① 卡片短徽标（panel.ts TaskCard）：slotReason → 'LCP'/'LRU'/null 不显示；
// ② 详情三行（detail.ts）：选择原因/相似度/保留比例，null 显式"—"；
// ③ per-slot 列表（panel.ts）：bySlot 元素 → 行文本，率 null → "—"。
import { describe, it, expect } from 'vitest'

// ---- ① 卡片徽标取值（与 panel.ts TaskCard 徽标分支同形）----
// panel.ts：task.slotReason !== null ? h('span', ..., task.slotReason === 'similarity' ? 'LCP' : 'LRU') : null
function cardBadge(slotReason: string | null): string | null {
  return slotReason !== null ? (slotReason === 'similarity' ? 'LCP' : 'LRU') : null
}

describe('P2-1 验收 1a：卡片短徽标显示规则', () => {
  it('similarity → LCP、lru → LRU、null → 不显示（旧任务常态）', () => {
    expect(cardBadge('similarity')).toBe('LCP')
    expect(cardBadge('lru')).toBe('LRU')
    expect(cardBadge(null)).toBeNull() // null 不显示徽标
  })
  it('tooltip 取值：similarity 显示 f_sim/f_keep 三位小数，LRU 只显原因', () => {
    const tooltip = (slotReason: string | null, fSim: number | null, fKeep: number | null): string =>
      slotReason === 'similarity'
        ? `LCP 相似度选择：f_sim=${fSim !== null ? fSim.toFixed(3) : '—'}，f_keep=${fKeep !== null ? fKeep.toFixed(3) : '—'}`
        : 'LRU 选择'
    expect(tooltip('similarity', 0.68, 0.733)).toBe('LCP 相似度选择：f_sim=0.680，f_keep=0.733')
    expect(tooltip('lru', null, null)).toBe('LRU 选择')
  })
})

// ---- ② 详情三行取值（与 detail.ts DetailRow 调用同形）----
// detail.ts：选择原因 value = similarity ? 'LCP 相似度' : lru ? 'LRU' : '—'；
// 相似度 value = fSim !== null ? fSim.toFixed(3) + (fSim<0.6 ? 提示 : '') : '—'；
// 保留比例 value = fKeep !== null ? fKeep.toFixed(3) : '—'。
// DetailRow 对 null/undefined/'' 返回 null（整行消失）——故三行显式传"—"字符串。
function detailRows(slotReason: string | null, fSim: number | null, fKeep: number | null) {
  return {
    reason: slotReason === 'similarity' ? 'LCP 相似度' : slotReason === 'lru' ? 'LRU' : '—',
    sim: fSim !== null ? fSim.toFixed(3) + (fSim < 0.6 ? '（低于 0.6 时缓存大概率不复用）' : '') : '—',
    keep: fKeep !== null ? fKeep.toFixed(3) : '—',
  }
}

describe('P2-1 验收 1b：详情三行显示规则', () => {
  it('LCP 任务：三行实值（三位小数）', () => {
    const r = detailRows('similarity', 0.68, 0.733)
    expect(r.reason).toBe('LCP 相似度')
    expect(r.sim).toBe('0.680')
    expect(r.keep).toBe('0.733')
  })
  it('f_sim < 0.6：相似度行带解读文案（步骤 6.4）', () => {
    const r = detailRows('similarity', 0.167, 0.278)
    expect(r.sim).toBe('0.167（低于 0.6 时缓存大概率不复用）')
  })
  it('f_sim ≥ 0.6：无提示文案', () => {
    const r = detailRows('similarity', 0.742, 1.0)
    expect(r.sim).toBe('0.742')
  })
  it('LRU 任务：原因 LRU、相似度/保留比例"—"（LRU 路径无两字段）', () => {
    const r = detailRows('lru', null, null)
    expect(r.reason).toBe('LRU')
    expect(r.sim).toBe('—')
    expect(r.keep).toBe('—')
  })
  it('旧任务（三列 NULL）：三行全"—"不报错（迁移后常态）', () => {
    const r = detailRows(null, null, null)
    expect(r.reason).toBe('—')
    expect(r.sim).toBe('—')
    expect(r.keep).toBe('—')
  })
})

// ---- ③ per-slot 列表行文本（与 panel.ts bySlot 渲染同形）----
function slotRowText(s: { slotId: number | null; taskCount: number; cacheHitRate: number | null; tokenCacheHitRate: number | null }): string {
  return `slot ${s.slotId ?? '—'} · ${s.taskCount} 任务 · 任务级命中率 ${s.cacheHitRate !== null ? (s.cacheHitRate * 100).toFixed(0) + '%' : '—'} · token 级命中率 ${s.tokenCacheHitRate !== null ? (s.tokenCacheHitRate * 100).toFixed(0) + '%' : '—'}`
}

describe('P2-1 验收 1c：per-slot 列表行文本', () => {
  it('正常行：slot id + 任务数 + 双口径命中率百分比', () => {
    expect(slotRowText({ slotId: 0, taskCount: 42, cacheHitRate: 0.238, tokenCacheHitRate: 0.721 }))
      .toBe('slot 0 · 42 任务 · 任务级命中率 24% · token 级命中率 72%')
  })
  it('率 null → "—"（分母 0）；slotId null → "—"', () => {
    expect(slotRowText({ slotId: null, taskCount: 1, cacheHitRate: null, tokenCacheHitRate: null }))
      .toBe('slot — · 1 任务 · 任务级命中率 — · token 级命中率 —')
  })
})

// ---- ④ issue #6：「最近 7 天」日行命中率/未知徽标显示规则 ----
// 日行与今日统计卡共用 fmtCacheHitRate（分母 hits+misses，分母 0 → —）；
// 未知单列 = taskCount − hits − misses（>0 才显示「未知N」）。
// 与 panel.ts 日行渲染同形（issue6-stats-window.test.ts 有 DB 侧交叉核对）。
import { fmtCacheHitRate } from '../src/client/format.ts'

function dayRowText(day: { dayStart: number; taskCount: number; cacheHits: number; cacheMisses: number; truncated: number }): string {
  const unknown = day.taskCount - day.cacheHits - day.cacheMisses
  return `${day.taskCount} 命中 ${fmtCacheHitRate(day)}`
    + (unknown > 0 ? ` 未知${unknown}` : '')
    + (day.truncated > 0 ? ` 截断${day.truncated}` : '')
}

describe('issue #6：最近 7 天日行显示规则', () => {
  it('混合三态：50% + 未知1（旧口径 33% 已废）', () => {
    expect(dayRowText({ dayStart: 0, taskCount: 3, cacheHits: 1, cacheMisses: 1, truncated: 0 }))
      .toBe('3 命中 50% 未知1')
  })
  it('全未知：— + 未知2（不再显示 0%）', () => {
    expect(dayRowText({ dayStart: 0, taskCount: 2, cacheHits: 0, cacheMisses: 0, truncated: 0 }))
      .toBe('2 命中 — 未知2')
  })
  it('纯未命中：0%，无未知徽标', () => {
    expect(dayRowText({ dayStart: 0, taskCount: 2, cacheHits: 0, cacheMisses: 2, truncated: 0 }))
      .toBe('2 命中 0%')
  })
  it('有截断：日行带截断徽标', () => {
    expect(dayRowText({ dayStart: 0, taskCount: 1, cacheHits: 1, cacheMisses: 0, truncated: 1 }))
      .toBe('1 命中 100% 截断1')
  })
})
