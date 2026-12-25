/**
 * CLI 参数解析（issue #29）：手写最小解析器，不引依赖。
 *
 * 支持形态：
 * - `--key=value` / `--key value`（值可选的布尔旗标用 `--flag`）；
 * - 位置参数（命令与子命令）；
 * - `--` 之后的全部当位置参数（不再解析选项）。
 *
 * 约定：未知选项/缺值/非法值由调用方校验并报 usage 错（退出码 2）；
 * 本文件只做机械解析，不做语义校验。
 */

export interface ParsedArgs {
  /** 位置参数（含命令名本身；argv[0]=node、argv[1]=脚本 由调用方剥掉）。 */
  positional: string[]
  /** 选项表：`--json` → true；`--limit=5` → '5'；`--from 123` → '123'。 */
  options: Record<string, string | true>
}

export function parseArgs(argv: string[]): ParsedArgs {
  const positional: string[] = []
  const options: Record<string, string | true> = {}
  let noMoreOptions = false
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i] as string
    if (noMoreOptions) { positional.push(a); continue }
    if (a === '--') { noMoreOptions = true; continue }
    if (a.startsWith('--')) {
      const eq = a.indexOf('=')
      if (eq !== -1) {
        options[a.slice(2, eq)] = a.slice(eq + 1)
      } else {
        const key = a.slice(2)
        const next = argv[i + 1]
        // 值消费规则：下一个 token 存在且不是选项（不以 - 开头）→ 当值；
        // 否则是布尔旗标。负数/纯数字允许做值（时间戳等）。
        if (next !== undefined && !next.startsWith('-')) {
          options[key] = next
          i++
        } else {
          options[key] = true
        }
      }
      continue
    }
    positional.push(a)
  }
  return { positional, options }
}

/** 取选项字符串值；未提供或布尔旗标 → undefined。 */
export function optStr(options: Record<string, string | true>, key: string): string | undefined {
  const v = options[key]
  return typeof v === 'string' ? v : undefined
}

/** 取选项整数（严格十进制；非整数返回 null，由调用方报 usage）。 */
export function optInt(options: Record<string, string | true>, key: string): number | null | undefined {
  const v = options[key]
  if (v === undefined) return undefined
  if (v === true) return null
  if (!/^[+-]?\d+$/.test(v)) return null
  const n = Number(v)
  return Number.isSafeInteger(n) ? n : null
}

/** 布尔旗标是否存在（--flag 或 --flag=true；--flag=false 视为未开）。 */
export function optBool(options: Record<string, string | true>, key: string): boolean {
  const v = options[key]
  if (v === true) return true
  if (v === 'true') return true
  if (v === 'false') return false
  return false
}
