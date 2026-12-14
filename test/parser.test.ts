// Parser 单测（vitest）：21 kind 正例 + 反例、缺陷固化、T1–T13 迁入、边界。
// 依据：执行书 A-5（06-task）；样本取自 fixtures/kinds.log（12-14 真实日志脱敏）
// 与 fixtures/defects.log。缺陷固化用例标注「当前行为，待修复」。
// T1–T13 自 test/parser.test.js（node --test）迁入（拍板 D-1，深度研究书 §四）。
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import type { TaskEvent } from '../src/types.ts'
import { parseTimestamp, parseLine, parseLines } from '../src/parser.ts'

// 判别联合收窄辅助：按 kind 收窄事件（data 随之收窄到该 kind 的精确类型）。
// strict + tsc 下访问 event.data.<字段> 必须先按 kind 收窄；判别联合无法经
// 泛型 kind 参数自动收窄（TS 限制），故用类型守卫谓词，调用处写
// `narrow(e, (x): x is Extract<TaskEvent,{kind:'gin'}> => x.kind === 'gin')`。
function narrow<K extends TaskEvent['kind']>(
  e: TaskEvent | null,
  pred: (x: TaskEvent) => x is Extract<TaskEvent, { kind: K }>,
): Extract<TaskEvent, { kind: K }> | null {
  return e !== null && pred(e) ? e : null
}
const isKind =
  <K extends TaskEvent['kind']>(kind: K) =>
  (x: TaskEvent): x is Extract<TaskEvent, { kind: K }> =>
    x.kind === kind

const here = dirname(fileURLToPath(import.meta.url))
const fixture = (name: string): string[] =>
  readFileSync(join(here, '..', 'fixtures', name), 'utf8').trimEnd().split('\n')

// 固定注入时间：所有真实样本行都是 12月 14，用 2026-12-14 12:00 本地时间，
// 避免「未来回退」分支干扰（样本行距 now 仅几小时，<1 天阈值内不回退）。
const NOW = new Date(2026, 11, 14, 12, 0, 0)
// 中文月日格式本地构造（与 CN 分支同手法），用于 T1–T13 断言。
const local = (y: number, mo: number, d: number, h: number, mi: number, s: number): number =>
  new Date(y, mo - 1, d, h, mi, s).getTime()

// kinds.log 行序（与文件一一对应，见 fixtures/kinds.log）：
// 0 task-start, 1 new-prompt, 2 cache-hit, 3 cache-miss, 4 cached-tokens,
// 5 init-sampler, 6 sampler-chain, 7 checkpoint-created, 8 checkpoint-erased,
// 9 checkpoint-invalidated, 10 prompt-eval, 11 eval, 12 total, 13 n-gen,
// 14 graphs-reused, 15 graph-reallocs, 16 release, 17 idle, 18 prompt-mem,
// 19 gin(1.61s), 20 gin(1m20s), 21 gin(1m0s), 22 gin(1m10s), 23 gin(1h2m3s),
// 24 gin(2m), 25 gin(GET 15.96ms), 26 sampler-params-line(缺陷 B 行 → null)
const KINDS = fixture('kinds.log')
const DEFECTS = fixture('defects.log')

describe('21 kind 正例（真实日志脱敏样本 → 期望事件全字段）', () => {
  it('task-start', () => {
    expect(parseLine(KINDS[0]!, NOW)).toEqual({
      ts: parseTimestamp(KINDS[0]!, NOW), taskId: 810509, kind: 'task-start', data: { slotId: 0 },
    })
  })
  it('new-prompt', () => {
    expect(parseLine(KINDS[1]!, NOW)).toEqual({
      ts: parseTimestamp(KINDS[1]!, NOW), taskId: 810509, kind: 'new-prompt',
      data: { slotId: 0, nCtxSlot: 524288, nKeep: 4, nTokens: 5522 },
    })
  })
  it('cache-hit', () => {
    expect(parseLine(KINDS[2]!, NOW)).toEqual({
      ts: parseTimestamp(KINDS[2]!, NOW), taskId: 810509, kind: 'cache-hit', data: { nPast: 2886 },
    })
  })
  it('cache-miss', () => {
    expect(parseLine(KINDS[3]!, NOW)).toEqual({
      ts: parseTimestamp(KINDS[3]!, NOW), taskId: 819140, kind: 'cache-miss', data: {},
    })
  })
  it('cached-tokens', () => {
    expect(parseLine(KINDS[4]!, NOW)).toEqual({
      ts: parseTimestamp(KINDS[4]!, NOW), taskId: 810509, kind: 'cached-tokens', data: { nTokens: 2886 },
    })
  })
  it('init-sampler', () => {
    expect(parseLine(KINDS[5]!, NOW)).toEqual({
      ts: parseTimestamp(KINDS[5]!, NOW), taskId: 810509, kind: 'init-sampler', data: { ms: 4.99 },
    })
  })
  it('sampler-chain', () => {
    const e = narrow(parseLine(KINDS[6]!, NOW), isKind('sampler-chain'))
    expect(e).not.toBeNull()
    expect(e!.taskId).toBe(106882)
    expect(e!.data.chain).toContain('logits')
    expect(e!.data.chain).toContain('dist')
  })
  it('checkpoint-created', () => {
    expect(parseLine(KINDS[7]!, NOW)).toEqual({
      ts: parseTimestamp(KINDS[7]!, NOW), taskId: 810509, kind: 'checkpoint-created',
      data: { index: 3, total: 32, sizeMiB: 63.094 },
    })
  })
  it('checkpoint-erased', () => {
    expect(parseLine(KINDS[8]!, NOW)).toEqual({
      ts: parseTimestamp(KINDS[8]!, NOW), taskId: 851792, kind: 'checkpoint-erased', data: { sizeMiB: 63.094 },
    })
  })
  it('checkpoint-invalidated', () => {
    expect(parseLine(KINDS[9]!, NOW)).toEqual({
      ts: parseTimestamp(KINDS[9]!, NOW), taskId: 810509, kind: 'checkpoint-invalidated', data: {},
    })
  })
  it('prompt-eval', () => {
    expect(parseLine(KINDS[10]!, NOW)).toEqual({
      ts: parseTimestamp(KINDS[10]!, NOW), taskId: 810509, kind: 'prompt-eval',
      data: { ms: 822.81, tokens: 2636, msPerToken: 0.31, tokPerSec: 3203.66 },
    })
  })
  it('eval（带前导空白的 decode 行）', () => {
    expect(parseLine(KINDS[11]!, NOW)).toEqual({
      ts: parseTimestamp(KINDS[11]!, NOW), taskId: 810509, kind: 'eval',
      data: { ms: 597, tokens: 73, msPerToken: 8.29, tokPerSec: 120.6 },
    })
  })
  it('total', () => {
    expect(parseLine(KINDS[12]!, NOW)).toEqual({
      ts: parseTimestamp(KINDS[12]!, NOW), taskId: 810509, kind: 'total', data: { ms: 1419.81, tokens: 2709 },
    })
  })
  it('n-gen', () => {
    expect(parseLine(KINDS[13]!, NOW)).toEqual({
      ts: parseTimestamp(KINDS[13]!, NOW), taskId: 812689, kind: 'n-gen', data: { nGen: 377, tg: 125.26 },
    })
  })
  it('graphs-reused', () => {
    expect(parseLine(KINDS[14]!, NOW)).toEqual({
      ts: parseTimestamp(KINDS[14]!, NOW), taskId: 810509, kind: 'graphs-reused', data: { count: 794360 },
    })
  })
  it('graph-reallocs', () => {
    expect(parseLine(KINDS[15]!, NOW)).toEqual({
      ts: parseTimestamp(KINDS[15]!, NOW), taskId: 810509, kind: 'graph-reallocs', data: { same: 0, changed: 0 },
    })
  })
  it('release', () => {
    expect(parseLine(KINDS[16]!, NOW)).toEqual({
      ts: parseTimestamp(KINDS[16]!, NOW), taskId: 810509, kind: 'release', data: { nTokens: 5594, truncated: false },
    })
  })
  it('idle（任意含 all slots are idle 的行，不要求 srv 前缀）', () => {
    expect(parseLine(KINDS[17]!, NOW)).toEqual({
      ts: parseTimestamp(KINDS[17]!, NOW), taskId: null, kind: 'idle', data: {},
    })
  })
  it('prompt-mem（小写指针）', () => {
    expect(parseLine(KINDS[18]!, NOW)).toEqual({
      ts: parseTimestamp(KINDS[18]!, NOW), taskId: null, kind: 'prompt-mem',
      data: { tokens: 2801, checkpoints: 3, mib: 320.89 },
    })
  })
  it('gin（秒级 1.61s，推理端点 inference=true）', () => {
    expect(parseLine(KINDS[19]!, NOW)).toEqual({
      ts: parseTimestamp(KINDS[19]!, NOW), taskId: null, kind: 'gin',
      data: { status: 200, seconds: 1.61, ip: '192.0.2.100', method: 'POST', path: '/v1/chat/completions', inference: true },
    })
  })
})

describe('gin 时长分支（04-task 分钟级已修 + 残留缺陷固化）', () => {
  const ginSec = (line: string) => narrow(parseLine(line, NOW), isKind('gin'))?.data.seconds
  it('1m20s → 80（04-task 已修分钟级，真实行）', () => {
    expect(ginSec(KINDS[20]!)).toBe(80)
  })
  it('1m0s → 60（真实行）', () => {
    expect(ginSec(KINDS[21]!)).toBe(60)
  })
  it('1m10s → 70（04-task 已修，原意见书缺陷 A 样例）', () => {
    expect(ginSec(KINDS[22]!)).toBe(70)
  })
  it('1h2m3s → 0（当前行为，残留缺陷：正则不含小时分量，待 04-task 后续批次）', () => {
    expect(ginSec(KINDS[23]!)).toBe(0)
  })
  it('2m（无秒分量）→ 0（当前行为，残留缺陷：正则要求秒分量）', () => {
    expect(ginSec(KINDS[24]!)).toBe(0)
  })
  it('GET /api/tags → inference=false（非推理端点只落原始日志）', () => {
    const e = narrow(parseLine(KINDS[25]!, NOW), isKind('gin'))
    expect(e).not.toBeNull()
    expect(e!.data.method).toBe('GET')
    expect(e!.data.inference).toBe(false)
  })
})

describe('反例（相似行 → null）', () => {
  it('task-start 无 slot id（task 1 | processing task）→ null', () => {
    expect(parseLine('12月 14 00:05:32 host ollama[1]: slot x: id | task 1 | processing task, is_child = 0', NOW)).toBeNull()
  })
  it('cache-hit 无 n_past → null', () => {
    expect(parseLine('12月 14 00:05:32 host ollama[1]: slot x: id  0 | task 1 | restored context checkpoint (pos_min = 1)', NOW)).toBeNull()
  })
  it('gin 段数 < 5 → null', () => {
    expect(parseLine('12月 14 00:05:33 host ollama[1]: [GIN] 2026/12/14 - 00:05:33 | 200 | 1.61s', NOW)).toBeNull()
  })
  it('gin status 非数字 → null', () => {
    expect(parseLine('12月 14 00:05:33 host ollama[1]: [GIN] 2026/12/14 - 00:05:33 | abc | 1.61s | 1.2.3.4 | POST "/x"', NOW)).toBeNull()
  })
  it('prompt-mem 大写指针 0x494C6300 → null（正则只认小写 [0-9a-f]）', () => {
    expect(parseLine(DEFECTS[3]!, NOW)).toBeNull()
  })
  it('idle 反例：不含 all slots are idle 的行 → null', () => {
    expect(parseLine('12月 14 00:05:33 host ollama[1]: srv  update_slots: slot 0 busy', NOW)).toBeNull()
  })
})

describe('缺陷固化（当前行为，待修复）', () => {
  it('缺陷 A 残留：GIN 1h2m3s → seconds 0（待 04-task 后续批次补小时分量）', () => {
    // 当前行为，待修复：parser 分钟正则 /^(\d+)m(\d+(?:\.\d+)?)s?$/ 不含小时分量。
    expect(narrow(parseLine(KINDS[23]!, NOW), isKind('gin'))?.data.seconds).toBe(0)
  })
  it('缺陷 B：sampler 参数行（带 ollama[] 前缀 + 缩进）→ null（extractMessage 吞空白后分支不可达，待 P2-4）', () => {
    // 当前行为，待修复：真实日志行 `ollama[4086349]:  repeat_last_n = 64...` 的
    // 前缀被 extractMessage 的 \s* 贪婪吞掉，消息不以空白开头 → 分支永不触发。
    expect(parseLine(KINDS[26]!, NOW)).toBeNull()
    expect(parseLine(DEFECTS[2]!, NOW)).toBeNull()
  })
  it('sampler-params-line 正例：无前缀带缩进行可达（对照缺陷 B）', () => {
    const e = narrow(parseLine('        repeat_last_n = 64, repeat_penalty = 1.000', NOW), isKind('sampler-params-line'))
    expect(e).not.toBeNull()
    expect(e!.taskId).toBeNull()
    expect(e!.data.text).toBe('repeat_last_n = 64, repeat_penalty = 1.000')
  })
  it('ts=null 行 → 事件仍返回但 ts 为 null（insertRawLine 会因 NOT NULL 抛错被吞）', () => {
    // 当前行为：畸形时间戳行 → 事件返回但 ts: null；index.js insertRawLine 的
    // NOT NULL 约束会抛错被 catch 吞掉，原始行静默丢失（意见书 §2.4）。
    const e = parseLine(DEFECTS[0]!, NOW)
    expect(e).not.toBeNull()
    expect(e?.ts).toBeNull()
    expect(e?.kind).toBe('task-start')
    expect(e && e.taskId).toBe(999)
  })
  it('NaN 行：init sampler took . ms → data.ms 为 NaN（parseFloat(".")，断言用 Number.isNaN）', () => {
    // JSON.stringify(NaN) → null，不能用全等比较（讨论书 §三.4 第 4 条）。
    const e = narrow(parseLine(DEFECTS[1]!, NOW), isKind('init-sampler'))
    expect(e).not.toBeNull()
    expect(Number.isNaN(e!.data.ms)).toBe(true)
  })
})

describe('T1–T13 时间戳黄金用例（自 node --test 迁入，拍板 D-1）', () => {
  it('T1 跨年：12月 31 23:59:59 @ now=2027-01-01 → 2026-12-31', () => {
    expect(parseTimestamp('12月 31 23:59:59 ollama[1]: x', new Date(2027, 0, 1, 10, 0, 0))).toBe(local(2026, 12, 31, 23, 59, 59))
  })
  it('T2 带"日"字：12月 31日 23:59:59 @ now=2027-01-01 → 2026-12-31', () => {
    expect(parseTimestamp('12月 31日 23:59:59 ollama[1]: x', new Date(2027, 0, 1, 10, 0, 0))).toBe(local(2026, 12, 31, 23, 59, 59))
  })
  it('T3 跨年首日：1月 1 00:30:00 @ now=2026-12-31 → 2026-01-01（不回退）', () => {
    expect(parseTimestamp('1月 1 00:30:00 ollama[1]: x', new Date(2026, 11, 31, 10, 0, 0))).toBe(local(2026, 1, 1, 0, 30, 0))
  })
  it('T4 同年回归：12月 11 11:13:01 @ now=2026-12-11 → 2026-12-11', () => {
    expect(parseTimestamp('12月 11 11:13:01 ollama[1]: x', new Date(2026, 11, 11, 10, 0, 0))).toBe(local(2026, 12, 11, 11, 13, 1))
  })
  it('T5 滞后 1 天：12月 10 23:00:00 @ now=2026-12-11 → 不回退', () => {
    expect(parseTimestamp('12月 10 23:00:00 ollama[1]: x', new Date(2026, 11, 11, 10, 0, 0))).toBe(local(2026, 12, 10, 23, 0, 0))
  })
  it('T6 合法补拉：6月 1 08:00:00 @ now=2026-12-11 → 不回退', () => {
    expect(parseTimestamp('6月 1 08:00:00 ollama[1]: x', new Date(2026, 11, 11, 10, 0, 0))).toBe(local(2026, 6, 1, 8, 0, 0))
  })
  it('T7 未来 <1 天边界：12月 31 23:59:59 @ now=2026-12-31 23:59:58 → 不回退', () => {
    expect(parseTimestamp('12月 31 23:59:59 ollama[1]: x', new Date(2026, 11, 31, 23, 59, 58))).toBe(local(2026, 12, 31, 23, 59, 59))
  })
  it('T8 畸形行：13月 45 10:00:00 → null', () => {
    expect(parseTimestamp('13月 45 10:00:00 ollama[1]: x', new Date(2026, 11, 11))).toBeNull()
  })
  it('T9 进位校验：2月 30 / 4月 31 / 1月 32 → null', () => {
    const now = new Date(2026, 11, 11)
    expect(parseTimestamp('2月 30 10:00:00 ollama[1]: x', now)).toBeNull()
    expect(parseTimestamp('4月 31 10:00:00 ollama[1]: x', now)).toBeNull()
    expect(parseTimestamp('1月 32 10:00:00 ollama[1]: x', now)).toBeNull()
  })
  it('T10 闰年回退溢出：2月 29 10:00:00 @ now=2028-01-01 → null（2027 非闰拒收）', () => {
    expect(parseTimestamp('2月 29 10:00:00 ollama[1]: x', new Date(2028, 0, 1, 10, 0, 0))).toBeNull()
  })
  it('T11 闰年当年：2月 29 10:00:00 @ now=2028-03-01 → 2028-02-29', () => {
    expect(parseTimestamp('2月 29 10:00:00 ollama[1]: x', new Date(2028, 2, 1, 10, 0, 0))).toBe(local(2028, 2, 29, 10, 0, 0))
  })
  it('T12 ISO 主格式：2026-12-12T11:13:01+0800 → 正确 ts', () => {
    expect(parseTimestamp('2026-12-12T11:13:01+0800 ollama[1]: x')).toBe(Date.parse('2026-12-12T11:13:01+08:00'))
  })
  it('T13 前年滞后：12月 31 23:00:00 @ now=2027-12-15 → 2026-12-31', () => {
    expect(parseTimestamp('12月 31 23:00:00 ollama[1]: x', new Date(2027, 11, 15, 10, 0, 0))).toBe(local(2026, 12, 31, 23, 0, 0))
  })
})

describe('边界（畸形行不抛异常 + parseLines 丢 null）', () => {
  it('空行 → null', () => {
    expect(parseLine('', NOW)).toBeNull()
  })
  it('乱码行 → null 不抛异常', () => {
    expect(() => parseLine('\x00\x01 garbage \xE4\xBD\xA0', NOW)).not.toThrow()
    expect(parseLine('!!!###$$$%%%^^^&&&***((()))__', NOW)).toBeNull()
  })
  it('半行（截断的 task-start）→ null', () => {
    expect(parseLine('12月 14 00:05:32 host ollama[1]: slot launch_slot_: id  0 | task', NOW)).toBeNull()
  })
  it('parseLines 混合行 → 只返回非 null 事件', () => {
    const mixed = ['', 'garbage line', KINDS[0]!, 'still garbage', KINDS[17]!]
    const events = parseLines(mixed, NOW)
    expect(events).toHaveLength(2)
    expect(events.map((e) => e.kind)).toEqual(['task-start', 'idle'])
  })
  it('parseLines 全无效行 → 空数组', () => {
    expect(parseLines(['', 'x', 'y'], NOW)).toEqual([])
  })
})
