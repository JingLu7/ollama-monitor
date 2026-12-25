# ollama-monitor（DSH bundle）

Ollama 监控面板：解析 ollama 服务端日志/接口，展示推理任务、显存、缓存池水位等，以 DSH bundle 形式接入 DeepSeek Harness。

## 结构

- `src/`：TypeScript 源码（host 采集 / parser 解析 / store 存储 / client 前端 / cli 只读 CLI），tsdown 构建到 `lib/`
- `index.js`、`parser.js`、`store.js`：DSH bundle 入口垫片（薄层，转发到 lib/ 产物）
- `src/cli/`：只读观测 CLI（issue #29）——现有 API 的薄客户端，`package.json` bin 指 `lib/cli.js`；用法见 `docs/agent-ops.md`
- `test/`：vitest 测试（`pnpm test`）
- `docs/spec/`：规格文档；`docs/suggestion/`：历史任务的意见书/执行书记录；`docs/agent-ops.md`：Agent 运维手册（CLI）
- `ops/`：交付流水线配置（delivery.json、审查脚本）

## 命令

- `pnpm run typecheck`：tsc 类型检查
- `pnpm run build`：tsdown 构建（产物 lib/）
- `pnpm test`：vitest 全量测试

## 审查要点

审查这个项目的改动时，重点看：

1. **不破坏生产**：这是正在运行的 DSH bundle，`index.js`/`lib/` 的导出结构、`cordis.patch.yml` 的接口约定不能无意改动；改动 host 采集（src/host/）要确认 journalctl/接口解析的容错分支还在。
2. **存储迁移幂等**：store 的 schema 变更必须带幂等迁移（migrate*IfMissing 模式），不能假设库是新的；SCHEMA_VERSION 变更要有回退兼容。
3. **解析器分支覆盖**：parser 的中文/英文、多种 ollama 版本日志格式都要有对应测试；新增正则要有测试用例。
4. **并发与状态机**：任务生命周期（start/release/stale）、缓存池水位的并发更新不能丢事件；SSE 事件流（src/host/events.ts）的广播要幂等、不重不漏。
5. **测试必须真跑**：改动带测试的，测试要能在干净检出下通过（不依赖外部服务、不依赖本机 ollama 在跑）；临时基线类测试要自清理。
6. **不动 docs/suggestion/ 历史记录**：那是任务台账，只读。