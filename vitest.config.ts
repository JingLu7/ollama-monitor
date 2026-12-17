import { defineConfig } from 'vitest/config'

// 最小配置（执行书 A-1：vitest 原生支持 TS/ESM）。
// include 只收 test/**/*.test.ts：07-task A-5 后测试载体统一 vitest
// （03/04/05 的 node --test .js 四件已迁 .ts，test 脚本收敛纯 vitest run）。
export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
  },
})
