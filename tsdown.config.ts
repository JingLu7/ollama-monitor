/**
 * tsdown 配置（07-task A-7，深度研究书 §四.2 最小配置；2026-12-16 加 host 构建）。
 *
 * 两个构建目标：
 * - client：CJS + browser 平台 + banner/footer 包裹 __ModuleLoader__.load（exports "./client" → lib/client.js）。
 * - host：ESM + node 平台，把 src/host/service.ts 及其依赖打成单文件 lib/host.js
 *   （垫片 index.js/store.js/parser.js 指向它）。
 *   根因：cordis loader 加载 .js 垫片时会把相对 import 的 .ts 后缀重写成 .js
 *   （__rewriteRelativeImportExtension），导致去找不存在的 .js 而加载失败；
 *   所以垫片必须指向编译产物，不能让 dsh 直接 import .ts 源。
 */
import { defineConfig } from 'tsdown'

// Host 端：cordis/schemastery 由宿主运行时提供，不打进产物（external）。
// 三个入口对应三个垫片的 exports：index.js（主服务）、store.js、parser.js。
// store/parser 各自打成独立 ESM 产物，垫片 re-export 它们。
// 2026-12-25（issue #29）：加 cli 入口——src/cli/main.ts 打成单文件 lib/cli.js
// （package.json bin 指它；零依赖、ESM/node）。shebang 由 tsdown 从源文件
// 首行自动保留（DUPLICATE_SHEBANG 校验），不在 banner 里重复加。
const host = {
  entry: { host: 'src/host/service.ts', store: 'src/store-entry.ts', parser: 'src/parser.ts', cli: 'src/cli/main.ts' },
  outDir: 'lib',
  format: 'esm',
  platform: 'node',
  sourcemap: true,
  clean: false,
  deps: { neverBundle: ['@deepseek-ai/cordis', '@deepseek-ai/schemastery'] },
  output: { exports: 'named' },
  outExtensions: () => ({ js: '.js' }),
}

// Web 端：banner/footer 包裹 __ModuleLoader__.load（exports "./client" → lib/client.js）。
// 2026-12-16 修复：factory 体内必须先声明 module/exports（CJS 运行时约定），
// 否则 tsdown 生成的代码引用未定义的 exports → factory 执行 ReferenceError → 模块物化失败。
// 对齐官方 bundle 的 factory 引导：`factory:require=>{var module={exports:{}};var exports=module.exports;...}`。
const client = {
  entry: { client: 'src/client/index.ts' },
  outDir: 'lib',
  format: 'cjs',
  platform: 'browser',
  sourcemap: true,
  clean: false,
  banner: { js: `window.__ModuleLoader__.load({ id: '@local/dsh-ollama-monitor', factory: (require) => { var module = { exports: {} }; var exports = module.exports;` },
  footer: { js: 'return module.exports; } });' },
  deps: { neverBundle: ['react'] },
  output: { exports: 'named' },
  outExtensions: () => ({ js: '.js' }),
}

export default defineConfig([host, client])