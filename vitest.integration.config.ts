// 真实 journal 回放——显式集成载体专用 vitest 配置（issue #3 第 2 项）。
// 默认 `pnpm test` 的 include（vitest.config.ts）不收本文件；本配置只收
// test/replay-integration.test.ts，经 `pnpm test:journal-replay` 显式运行。
// 运行前提（systemd 主机 + ollama 单元 + journal 读取权限 + 近 7/24h 有样本）
// 见 test/replay-integration.test.ts 头部说明。
import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    include: ['test/replay-integration.test.ts'],
    env: { TZ: 'Asia/Shanghai' },
  },
})
