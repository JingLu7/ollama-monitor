/**
 * store 垫片聚合入口（2026-12-16 修复垫片加载失败）。
 * 把 src/store.ts 与 src/stats.ts 的导出合并成一个模块，
 * 供 tsdown 打成 lib/store.js，根垫片 store.js re-export 它。
 * 原因：cordis loader 会把 .js 里的相对 .ts import 重写成 .js 导致加载失败，
 * 垫片必须指向编译产物；产物入口需要一个同时覆盖 store+stats 的文件。
 */
export * from './store.ts'
export * from './stats.ts'
