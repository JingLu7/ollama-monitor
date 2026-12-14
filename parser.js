// 垫片（06-task A-4，讨论书 §六.2 本人卡片 56 定稿：直接 re-export TS 源）。
// 真后缀 .ts（Node 22.18+ type stripping 默认开启；禁写 .js，深度研究书 §五）。
// package.json exports 的 "./parser" 仍指本垫片，index.js 的
// `import { parseLine } from './parser.js'` 不改（执行书 §四 边界）。
export { parseTimestamp, parseLine, parseLines } from './src/parser.ts'
