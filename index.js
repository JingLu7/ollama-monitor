// 垫片（2026-12-16 修复：cordis loader 会把 .js 里的相对 .ts import 重写成 .js，
// 导致直接 re-export TS 源加载失败；改为指向 tsdown 编译产物 lib/host.js）。
// 产物由 npm run build 生成（tsdown.config.ts host 目标，ESM/node，cordis/schemastery external）。
//
// cordis 插件契约（2026-12-16 二次修复）：unwrapExports 取 exports.default，
// 必须是 Service 类（类自带 cordis 注入的 apply 方法）才能被 registry.plugin 接受；
// 普通对象 { OllamaMonitor, dispatchRoute } 没有 apply → "invalid plugin"。
// 对照官方 dsh-host-webserver：`export { WebServer, WebServer as default, ... }`。
export { OllamaMonitor, OllamaMonitor as default, dispatchRoute } from './lib/host.js'
