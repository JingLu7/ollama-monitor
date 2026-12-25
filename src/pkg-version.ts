/**
 * 包版本号运行时读取（issue #29：客户端版本与服务端版本必须同源 package.json，
 * 且不能用客户端 checkout 冒充部署版本）。
 *
 * 两个消费方：
 * - host（serverInfo → GET /v1/version）：报**目标实例**的版本；
 * - CLI（--version / capabilities）：报**客户端**的版本。
 * 两者都读同一份 package.json（同一包发布），但输出里 client/server 分开标，
 * 语义不混。
 *
 * 读取路径按运行形态回退：
 * - 构建产物 lib 下的 js → 上一级 package.json；
 * - 源码 src 下的 ts（vitest / node 直跑）→ 上两级 package.json。
 * 都找不到（异常打包形态）返回 'unknown'——显式未知，不猜。
 */
import { existsSync, readFileSync } from 'node:fs'

let cached: string | null = null

export function readPackageVersion(): string {
  if (cached !== null) return cached
  for (const rel of ['../package.json', '../../package.json']) {
    try {
      const url = new URL(rel, import.meta.url)
      if (!existsSync(url)) continue
      const pkg = JSON.parse(readFileSync(url, 'utf8')) as { version?: unknown }
      if (typeof pkg.version === 'string' && pkg.version !== '') {
        cached = pkg.version
        return cached
      }
    } catch {
      // 读不到继续试下一个路径。
    }
  }
  cached = 'unknown'
  return cached
}
