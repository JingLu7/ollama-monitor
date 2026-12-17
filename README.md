# ollama-monitor

DSH（DeepSeek Harness）客户端插件：在 DSH 侧边栏里实时监控本机 Ollama 的推理任务。每个推理请求是一个监控对象，从开始到结束跟踪完整生命周期——prompt 大小、缓存命中、prefill/decode 速度与耗时、内存、HTTP 来源、是否截断，全部可见、可查、可导出。

**只读不改**：插件跟随 ollama 的 journal 日志、解析、存储、展示，不动 ollama 的配置、不发请求、不干预推理。

## 文档

| 文档 | 内容 |
|---|---|
| [docs/DETAIL.md](docs/DETAIL.md) | 功能速览：架构、UI、任务字段、配置、限制 |
| [docs/spec/01-说明书.md](docs/spec/01-说明书.md) | 完整说明书：定位、能力边界、数据来源与原理、验收口径 |
| [docs/spec/02-设计书.md](docs/spec/02-设计书.md) | 设计书：职责分离、数据流、解析规则 |
| [docs/spec/03-部署与安装.md](docs/spec/03-部署与安装.md) | 部署与安装：环境要求、构建、pnpm link、配置项、验证、故障排查 |
| [docs/spec/04-开发规格书.md](docs/spec/04-开发规格书.md) | 开发规格：目录结构、模块边界、事件判别联合、安全约定 |
| [docs/spec/05-测试书.md](docs/spec/05-测试书.md) | 测试书：三层测试（纯函数/存储/Host 集成）与回归清单 |
| [docs/spec/06-数据接口规格.md](docs/spec/06-数据接口规格.md) | 数据接口规格：`/api/ollama-monitor` 全部路由与字段定义 |
| [docs/spec/07-优化路线图.md](docs/spec/07-优化路线图.md) | 路线图：已定稿方案与实现状态 |

## 快速安装

当前阶段以**源码安装**为准（pnpm link 进 DSH web profile）。要点（完整步骤见[部署与安装](docs/spec/03-部署与安装.md)）：

1. 插件目录：`pnpm install --frozen-lockfile && pnpm run build`（三个入口垫片与 Web 端都引用 `lib/` 构建产物，`lib/` 不入库，**必须先构建**）。
2. profile（`~/.dsh/profiles/web`）的 package.json 声明 `link:` 依赖并 `pnpm install`；cordis.patch.yml insert 启用插件。
3. `systemctl --user restart dsh-web.service`，浏览器刷新。
4. 修改源码后需重新 `pnpm run build` 再重启——link 只同步源文件，产物不会自动更新。

## 数据接口

Host 注册 `/api/ollama-monitor` 前缀路由，新接口一律挂 `/v1/`（旧路径保留为别名）：

- `GET /api/ollama-monitor/v1/tasks` — 任务列表（筛选：limit/offset/dayStart/dayEnd/status）
- `GET /api/ollama-monitor/v1/tasks/<id>` — 单任务详情 + 原始日志行
- `GET /api/ollama-monitor/v1/stats` — 今日统计 + 按天聚合 + bySlot
- `GET /api/ollama-monitor/v1/events` — SSE 事件流（task-start/task-end/anomaly，支持 Last-Event-ID 断线续传）

字段定义与参数约定见[数据接口规格](docs/spec/06-数据接口规格.md)。

## 开发与测试

```bash
pnpm install --frozen-lockfile
pnpm run typecheck   # tsc 类型检查
pnpm run build       # tsdown 构建到 lib/
pnpm test            # vitest 全量测试（不依赖本机 ollama/journalctl，干净检出可过）
```

测试分三层（纯函数 / 存储 / Host 集成），用例编号与载体见[测试书](docs/spec/05-测试书.md)。

## 限制

- Ollama API 不提供 per-request 耗时；耗时来自 journal 日志的 `print_timing` 行。
- 忙/闲判定是全局的（基于 slot 的 idle/processing 状态），不区分单个连接。
- GIN/prompt-mem 行无 task id，按时间窗口匹配最近任务。
- 数据保留期分层：任务明细默认 30 天、原始日志默认 7 天（`taskRetentionDays`/`rawRetentionDays` 可配；旧键 `retentionDays` 废弃中，只映射日志层）。
- API 无鉴权、CORS `*`，仅限局域网信任环境。
- 仅支持 systemd 环境（数据源是 `journalctl -u ollama`）。
