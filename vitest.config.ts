import { defineConfig } from 'vitest/config'

// 最小配置（执行书 A-1：vitest 原生支持 TS/ESM）。
// include 只收 test/**/*.test.ts：state-machine.test.js / routes.test.js 是
// node --test 载体（03/05-task 落地，本任务范围外，见执行日志决定 3），
// 不让 vitest 误收；parser 的 vitest 用例（含 T1–T13 迁入）与 3a 对比用例
// 都是 .test.ts，由本配置覆盖。
export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
  },
})
