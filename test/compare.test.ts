// 回归对比 3a（执行书 A-6）：同一批 fixture 分别喂迁移前 parser.js（git 基线
// 2c00c4c 取出，04-task 改后、垫片改前的版本）与迁移后 src/parser.ts，输出
// 逐字段全等。对比函数用深度研究书 §七的 deepEq（Number.isNaN + Object.is），
// 禁 JSON.stringify 全等（NaN → null 误判一致，讨论书 §三.4 第 4 条）。
//
// 基线文件 .tmp/parser-baseline.js 由 `git show 2c00c4c:parser.js` 提取；
// .tmp/ 在 .gitignore，不入版本库。若基线文件缺失则跳过（不阻塞），但执行
// 阶段必须保证基线在位（A-0 已建基线 commit）。
import { describe, it, expect } from 'vitest'
import { readFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { parseLine as parseLineNew, parseTimestamp as parseTimestampNew, parseLines as parseLinesNew } from '../src/parser.ts'

const here = dirname(fileURLToPath(import.meta.url))
const root = join(here, '..')
const baselinePath = join(root, '.tmp', 'parser-baseline.js')

// 基线文件缺失时自动从 git 提取（issue #3：全新检出 CI 上 .tmp/ 不在版本库）。
// 基线 commit 2c00c4c 在版本历史里，git show 即可重建；提取失败才报缺失。
function ensureBaseline(): void {
  if (existsSync(baselinePath)) return
  try {
    mkdirSync(join(root, '.tmp'), { recursive: true })
    const content = execFileSync('git', ['show', '2c00c4c:parser.js'], {
      cwd: root,
      encoding: 'utf8',
      maxBuffer: 16 * 1024 * 1024,
    })
    writeFileSync(baselinePath, content)
  } catch {
    /* 提取不了就留给「基线文件在位」用例报错 */
  }
}
ensureBaseline()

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
  readFileSync(join(root, 'fixtures', f), 'utf8').trimEnd().split('\n'),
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
  it('基线文件在位（git 2c00c4c 提取）', () => {
    expect(existsSync(baselinePath), `.tmp/parser-baseline.js 缺失，先跑 git show 2c00c4c:parser.js`).toBe(true)
  })

  it('parseLine 对全部 fixture 行 + 边界行输出全等', async () => {
    const { parseLine: parseLineOld } = await import(baselinePath)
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
    const { parseTimestamp: parseTimestampOld } = await import(baselinePath)
    let mismatches = 0
    for (const line of [...batches, ...extraLines]) {
      if (!deepEq(parseTimestampOld(line, NOW), parseTimestampNew(line, NOW))) mismatches++
    }
    expect(mismatches, `parseTimestamp 不一致 ${mismatches} 行`).toBe(0)
  })

  it('parseLines 对混合批次输出全等（丢 null 行为一致）', async () => {
    const { parseLines: parseLinesOld } = await import(baselinePath)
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
