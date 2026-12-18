// 回归对比 3a（执行书 A-6）：同一批 fixture 分别喂迁移前 parser.js（版本化
// 基线 fixture，内容 = git 基线 2c00c4c:parser.js，04-task 改后、垫片改前的
// 版本）与迁移后 src/parser.ts，输出逐字段全等。对比函数用深度研究书 §七的
// deepEq（Number.isNaN + Object.is），禁 JSON.stringify 全等（NaN → null
// 误判一致，讨论书 §三.4 第 4 条）。
//
// 基线 fixture 在 test/baseline/parser-baseline.mjs（issue #3：原方案从
// git 历史提取到 .tmp/，浅克隆/CI 拿不到基线 commit，且 .tmp/ 不在版本库，
// 全新检出必失败）。改为版本化 fixture 后：浅克隆、CI、Windows 检出都能跑，
// 不依赖 git 历史与网络。文件头注释钉死来源 commit，更新基线需显式重导。
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { parseLine as parseLineNew, parseTimestamp as parseTimestampNew, parseLines as parseLinesNew } from '../src/parser.ts'

const here = dirname(fileURLToPath(import.meta.url))
const root = join(here, '..')
const baselinePath = join(here, 'baseline', 'parser-baseline.mjs')

// 版本化基线（来源 2c00c4c:parser.js，已审阅入库）。
function loadBaseline(): Promise<typeof import('../src/parser.ts')> {
  return import(baselinePath) as Promise<typeof import('../src/parser.ts')>
}

// deepEq：逐字段全等，NaN 用 Number.isNaN 判等（NaN==NaN 视为一致），
// 其余用 Object.is（区分 +0/-0，且不做 JSON 序列化的 null 误判）。
// P1-5（11-task）：gin 事件新增 durationRaw 字段（原始时长字符串，anomalies
// detail 记原始时长用，《06》四.5）——基线 parser.js 无此字段，属预期内
// 增量（只加字段、不改现有字段语义）。对比前先剥掉新字段，保持「现有字段
// 全等」的 3a 语义；durationRaw 本身由 parser.test.ts 正例覆盖。
function stripDurationRaw(v: unknown): unknown {
  if (typeof v === 'object' && v !== null) {
    const o = v as Record<string, unknown>
    if ('durationRaw' in o) {
      const { durationRaw: _drop, ...rest } = o
      void _drop
      return rest
    }
  }
  return v
}

function deepEq(x: unknown, y: unknown): boolean {
  x = stripDurationRaw(x)
  y = stripDurationRaw(y)
  if (Number.isNaN(x as number) && Number.isNaN(y as number)) return true
  if (typeof x === 'object' && x !== null && typeof y === 'object' && y !== null) {
    if (Array.isArray(x) !== Array.isArray(y)) return false
    const kx = Object.keys(x)
    const ky = Object.keys(y as object)
    if (kx.length !== ky.length) return false
    return kx.every((k) => deepEq((x as Record<string, unknown>)[k], (y as Record<string, unknown>)[k]))
  }
  return Object.is(x, y)
}

const NOW = new Date(2026, 11, 14, 12, 0, 0)

// fixture 批次：kinds.log（21 kind 正例 + gin 时长分支 + 缺陷 B 行）、
// defects.log（ts=null、NaN、大写指针、缺陷 B 行）、cn-timestamp.log（01-task 沿用）。
const batches: string[] = ['kinds.log', 'defects.log', 'cn-timestamp.log'].flatMap((f) =>
  readFileSync(join(root, 'fixtures', f), 'utf8').trimEnd().split(/\r?\n/),
)

// 额外畸形/边界行（不抛异常 + null 行为一致）。
const extraLines = [
  '',
  '   ',
  'garbage !!! ### $$$',
  '12月 14 00:05:32 host ollama[1]: slot launch_slot_: id  0 | task',
  '12月 13 45 10:00:00 ollama[1]: x',
  '12月 14 00:05:33 host ollama[1]: [GIN] 2026/12/14 - 00:05:33 | 200 | 1.61s',
  '12月 14 00:05:33 host ollama[1]: [GIN] 2026/12/14 - 00:05:33 | abc | 1.61s | 1.2.3.4 | POST "/x"',
  '12月 14 00:05:33 host ollama[1]: [GIN] 2026/12/14 - 00:05:33 | 500 |   45.89s |  192.0.2.100 | POST     "/v1/chat/completions"',
  '12月 14 00:05:32 host ollama[1]:         top_k = 40, top_p = 0.9',
  '12月 14 00:05:32 host ollama[1]:         mirostat = 0',
  '12月 14 00:05:32 host ollama[1]: srv  update_slots: slot 0 busy',
]

describe('3a 回归对比：迁移前 parser.js（基线）vs 迁移后 src/parser.ts 逐字段全等', () => {
  it('基线 fixture 在位且可导入（版本化 test/baseline/parser-baseline.mjs）', async () => {
    const mod = await loadBaseline()
    expect(typeof mod.parseLine).toBe('function')
    expect(typeof mod.parseTimestamp).toBe('function')
    expect(typeof mod.parseLines).toBe('function')
  })

  it('parseLine 对全部 fixture 行 + 边界行输出全等', async () => {
    const { parseLine: parseLineOld } = await loadBaseline()
    let mismatches = 0
    const firstFew: string[] = []
    for (const line of [...batches, ...extraLines]) {
      const a = parseLineOld(line, NOW)
      const b = parseLineNew(line, NOW)
      if (!deepEq(a, b)) {
        mismatches++
        if (firstFew.length < 3) firstFew.push(line.slice(0, 70))
      }
    }
    expect(mismatches, `parseLine 不一致 ${mismatches} 行：${firstFew.join(' | ')}`).toBe(0)
  })

  it('parseTimestamp 对全部 fixture 行输出全等', async () => {
    const { parseTimestamp: parseTimestampOld } = await loadBaseline()
    let mismatches = 0
    for (const line of [...batches, ...extraLines]) {
      if (!deepEq(parseTimestampOld(line, NOW), parseTimestampNew(line, NOW))) mismatches++
    }
    expect(mismatches, `parseTimestamp 不一致 ${mismatches} 行`).toBe(0)
  })

  it('parseLines 对混合批次输出全等（丢 null 行为一致）', async () => {
    const { parseLines: parseLinesOld } = await loadBaseline()
    const mixed = [...batches, ...extraLines]
    expect(deepEq(parseLinesOld(mixed, NOW), parseLinesNew(mixed, NOW))).toBe(true)
  })

  it('NaN 字段不被 JSON 全等误判（deepEq 正确区分 NaN 与 0）', () => {
    // 讨论书 §三.4 第 4 条 / 深度研究书 §七：JSON.stringify(NaN)→null 会误判一致。
    expect(deepEq({ ms: Number.NaN }, { ms: Number.NaN })).toBe(true)
    expect(deepEq({ ms: Number.NaN }, { ms: 0 })).toBe(false)
    expect(JSON.stringify({ ms: Number.NaN })).toBe(JSON.stringify({ ms: null })) // 坑仍在，故禁 JSON 全等
  })
})
