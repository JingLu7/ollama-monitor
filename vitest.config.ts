import { defineConfig } from 'vitest/config'

// 最小配置（执行书 A-1：vitest 原生支持 TS/ESM）。
// include 只收 test/**/*.test.ts：07-task A-5 后测试载体统一 vitest
// （03/04/05 的 node --test .js 四件已迁 .ts，test 脚本收敛纯 vitest run）。
export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    // 测试用固定基准 T0（本地"今天 10 点"）构造 journal 行，行内时区硬编码 +0800
    // （parser.js 正则要求）。CI 的 ubuntu runner 是 UTC，不固定时区会跨天归天错位
    // （issue #3：全新检出 10 项失败）。固定 Asia/Shanghai 与真实 journal 一致。
    env: { TZ: 'Asia/Shanghai' },
  },
})
