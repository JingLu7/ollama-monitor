/**
 * webServer 服务最小声明（07-task A-5，执行书 §二；深度研究书 §五.2 照抄 DSH 形状）。
 *
 * 照抄 DSH 源码 `packages/host/webserver/src/index.ts` 的 register 实际签名
 * （深度研究书 §八.2 遗留 1 已核：register 返回 disposer 函数 `() => void`；
 * WebRoute = { kind: 'exact' | 'prefix', path, handler }，handler 拥有完整响应
 * 生命周期）。手写最小声明、不加依赖（1.8/1.26：DSH 包是 alpha + 扩发布面）。
 *
 * 本文件随 src/ 进 files 白名单（06 A-1 已加）。
 *
 * 实现注记（tsc 6.0.3 实测）：augment 目标必须是包名 `@deepseek-ai/cordis`
 * （cordis 4.1.0 的 lib/types/index.d.ts 是 `export * from './service.ts'` 等
 * 相对路径 re-export，augment `./context.ts` 相对路径或 src 路径都不生效）；
 * handler 参数用 `import('node:http')` 内联类型（本文件顶部 import type，
 * 不写 `import('node:http')` 表达式——tsconfig 无 types:node 时表达式形式
 * 解析失败会使整个 declare module 块静默失效）。
 */
import type { IncomingMessage, ServerResponse } from 'node:http'

declare module '@deepseek-ai/cordis' {
  interface Context {
    webServer: {
      register(route: {
        kind: 'exact' | 'prefix'
        path: string
        handler: (req: IncomingMessage, res: ServerResponse) => void | Promise<void>
      }): () => void
    }
  }
}