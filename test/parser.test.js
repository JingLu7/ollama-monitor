// Parser unit tests (node --test, zero-dependency).
// P0-5: Chinese month/day timestamp year fix — golden cases T1–T13.
// See docs/suggestion/01-task/执行书.md §2 步骤 4 for the case list.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { parseTimestamp } from '../parser.js'

// Local-time constructor helper: matches how the CN branch builds dates.
const local = (y, mo, d, h, mi, s) => new Date(y, mo - 1, d, h, mi, s).getTime()

// T1: 跨年主用例（实测无"日"字格式）：12月 31 23:59:59 在 2027-01-01 解析 → 回退到 2026。
test('T1 跨年：12月 31 23:59:59 @ now=2027-01-01 → 2026-12-31', () => {
  const now = new Date(2027, 0, 1, 10, 0, 0)
  assert.equal(parseTimestamp('12月 31 23:59:59 ollama[1]: x', now), local(2026, 12, 31, 23, 59, 59))
})

// T2: 带"日"字变体兼容（正则 日? 可选）。
test('T2 带"日"字：12月 31日 23:59:59 @ now=2027-01-01 → 2026-12-31', () => {
  const now = new Date(2027, 0, 1, 10, 0, 0)
  assert.equal(parseTimestamp('12月 31日 23:59:59 ollama[1]: x', now), local(2026, 12, 31, 23, 59, 59))
})

// T3: 跨年首日补拉：过去行一律不回退。
test('T3 跨年首日：1月 1 00:30:00 @ now=2026-12-31 → 2026-01-01（不回退）', () => {
  const now = new Date(2026, 11, 31, 10, 0, 0)
  assert.equal(parseTimestamp('1月 1 00:30:00 ollama[1]: x', now), local(2026, 1, 1, 0, 30, 0))
})

// T4: 同年回归基线（验收第 2 条）。
test('T4 同年回归：12月 11 11:13:01 @ now=2026-12-11 → 2026-12-11', () => {
  const now = new Date(2026, 11, 11, 10, 0, 0)
  assert.equal(parseTimestamp('12月 11 11:13:01 ollama[1]: x', now), local(2026, 12, 11, 11, 13, 1))
})

// T5: 滞后 1 天的过去行不回退。
test('T5 滞后 1 天：12月 10 23:00:00 @ now=2026-12-11 → 不回退', () => {
  const now = new Date(2026, 11, 11, 10, 0, 0)
  assert.equal(parseTimestamp('12月 10 23:00:00 ollama[1]: x', now), local(2026, 12, 10, 23, 0, 0))
})

// T6: 合法补拉（半年前的过去行）不回退。
test('T6 合法补拉：6月 1 08:00:00 @ now=2026-12-11 → 不回退', () => {
  const now = new Date(2026, 11, 11, 10, 0, 0)
  assert.equal(parseTimestamp('6月 1 08:00:00 ollama[1]: x', now), local(2026, 6, 1, 8, 0, 0))
})

// T7: 未来 <1 天边界（时钟漂移视为正常，不钳制不回退）。
test('T7 未来 <1 天边界：12月 31 23:59:59 @ now=2026-12-31 23:59:58 → 不回退', () => {
  const now = new Date(2026, 11, 31, 23, 59, 58)
  assert.equal(parseTimestamp('12月 31 23:59:59 ollama[1]: x', now), local(2026, 12, 31, 23, 59, 59))
})

// T8: 畸形行返回 null。
test('T8 畸形行：13月 45 10:00:00 → null', () => {
  assert.equal(parseTimestamp('13月 45 10:00:00 ollama[1]: x', new Date(2026, 11, 11)), null)
})

// T9: 进位校验（硬编码 1-31 拦不住的 2月30/4月31/1月32）。
test('T9 进位校验：2月 30 / 4月 31 / 1月 32 → null', () => {
  const now = new Date(2026, 11, 11)
  assert.equal(parseTimestamp('2月 30 10:00:00 ollama[1]: x', now), null)
  assert.equal(parseTimestamp('4月 31 10:00:00 ollama[1]: x', now), null)
  assert.equal(parseTimestamp('1月 32 10:00:00 ollama[1]: x', now), null)
})

// T10: 闰年顺序洞（M2/深度研究书 §2.2）：先回退后校验，2月 29 回退到非闰年拒收。
test('T10 闰年回退溢出：2月 29 10:00:00 @ now=2028-01-01 → null（2027 非闰拒收）', () => {
  const now = new Date(2028, 0, 1, 10, 0, 0)
  assert.equal(parseTimestamp('2月 29 10:00:00 ollama[1]: x', now), null)
})

// T11: 闰年当年合法。
test('T11 闰年当年：2月 29 10:00:00 @ now=2028-03-01 → 2028-02-29', () => {
  const now = new Date(2028, 2, 1, 10, 0, 0)
  assert.equal(parseTimestamp('2月 29 10:00:00 ollama[1]: x', now), local(2028, 2, 29, 10, 0, 0))
})

// T12: ISO 主格式不受影响。
test('T12 ISO 主格式：2026-12-12T11:13:01+0800 → 正确 ts', () => {
  assert.equal(parseTimestamp('2026-12-12T11:13:01+0800 ollama[1]: x'), Date.parse('2026-12-12T11:13:01+08:00'))
})

// T13: 前年滞后（已知限制内正确：回退一年）。
test('T13 前年滞后：12月 31 23:00:00 @ now=2027-12-15 → 2026-12-31', () => {
  const now = new Date(2027, 11, 15, 10, 0, 0)
  assert.equal(parseTimestamp('12月 31 23:00:00 ollama[1]: x', now), local(2026, 12, 31, 23, 0, 0))
})
