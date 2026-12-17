// 垫片（2026-12-16 修复：指向 tsdown 编译产物 lib/parser.js，不再直接 re-export TS 源）。
// 产物由 npm run build 生成（tsdown.config.ts host 目标 parser 入口，ESM/node）。
export { parseTimestamp, parseLine, parseLines } from './lib/parser.js'
