# Agent 运维手册（只读 CLI）

> issue #29（Agent 化运维试点）：让独立 Agent 会话在用户授权后，不需要克隆项目源码、登录远端 shell 或理解服务内部实现，就能通过可安装的 CLI 获取某个真实实例的运行信息，为远程开发、故障分析及提出有证据的 Issue 提供支持。
>
> **本手册只覆盖只读观测与诊断**。写操作、服务管理面开放公网、集中资产管理平台、MCP Server 不在本次范围（issue 明文排除）。

## 1. 定位与边界

- CLI 是现有数据 API（`/api/ollama-monitor`，见[数据接口规格](spec/06-数据接口规格.md)）的**薄客户端**：不重新解析 journal、不重复计算统计、不直接访问 SQLite、不要求客户端连接 Ollama 本身。
- 所有命令只发 **GET**（只读、无写副作用），不触发任务或推理，不修改任何服务配置。
- 独立安装/分发：调用端不需要 clone 仓库、读取远端 DB/日志/env、启动服务。
- 默认输出最小必要指标；原始日志、HTTP 来源地址等仅用于必要的受授权诊断，默认不返回（`--show-raw`/`--show-http` 显式开启）。

## 2. 安装与运行

CLI 随本包分发（`package.json` 的 `bin` 指向构建产物 `lib/cli.js`）：

```bash
# 源码安装（与插件同仓）：构建后 bin 即 lib/cli.js
pnpm install --frozen-lockfile && pnpm run build
node lib/cli.js --help          # 或 pnpm link 后用 ollama-monitor

# 直接跑源码（Node ≥ 22.18，type stripping）：
node src/cli/main.ts --help
```

要求：Node ≥ 22.18（仓库垫片双版本验证口径）；无其他运行时依赖（零第三方依赖）。

## 3. 连接与配置

| 方式 | 说明 |
|---|---|
| `--base-url <url>` | 目标实例 base URL（只到 host:port，path 由命令拼）。优先级最高。 |
| `--profile <name>` | 读 `$HOME/.config/ollama-monitor/profiles/<name>.json`，内容 `{ "baseUrl": "http://..." }`。 |
| 环境变量 `OLLAMA_MONITOR_BASE_URL` | 无旗标/profile 时使用。 |
| 默认 | `http://127.0.0.1:3080`（本机 DSH web 端口）。 |

- 目标实例通过**已授权的私有网络/SSH 隧道**访问；服务端无需新增公网监听。没有授权的网络链路时 CLI 报连接失败（退出码 4），**不擅自改变生产监听或部署**。
- **凭据**：本 API 无鉴权（局域网信任环境，见[数据接口规格](spec/06-数据接口规格.md)通用约定）；CLI 不携带、不接受、不输出任何凭据（token/Key/Cookie 一律不进命令行、配置与输出）。

## 4. 命令与参数（能力以 `capabilities --json` 为准）

| 命令 | 作用 | 关键参数 |
|---|---|---|
| `status` | 监控整体状态：busy、journal 快照、三态区分、观测时间、客户端/服务端版本 | — |
| `tasks list` | 任务列表（分页/筛选） | `--limit`(≤1000) `--offset` `--status running\|completed` `--time-by start\|end` `--from` `--to`（Unix 毫秒） |
| `tasks get <id>` | 单任务详情（默认脱敏 raw/HTTP 来源） | `--show-raw` `--show-http` |
| `stats` | 今日统计 + 按天聚合 + bySlot | —（无时间窗参数，统计窗=保留期） |
| `stats by-endpoint` | 按端点统计 | `--from` `--to`（end_ts 窗口） |
| `stats slow` | 慢请求榜（total_ms 降序） | `--limit`(默认 20) `--from` `--to` |
| `models resident` | 当前模型驻留（host 代理 ollama `/api/ps`） | — |
| `anomalies list` | 异常清单（有界查询；保留无归属异常） | `--limit` `--offset` `--type truncated\|swa-reprocess\|http-5xx` `--from` `--to` |
| `capabilities` | 能力清单：命令/参数/只读属性/API 版本/已知限制 | — |
| `--version` | 客户端版本 | — |

未实现的能力不写成已支持：SSE 订阅（`/v1/events`）、批量导出、修改 Ollama 配置/模型/服务重启**不在 CLI 范围**。

## 5. 输出约定

- **stdout 只输出机器可解析 JSON**（`--json` 默认且唯一形态）；诊断、错误信息一律走 **stderr**。
- 空结果 ≠ 失败：查询成功但无记录时 exit 0、输出空列表/空统计。
- 服务请求成功 ≠ 健康：`status` 的 `state` 字段区分监控掉线（`monitor-down`）、解析降级（`monitor-degraded`）、推理中（`inference-busy`）、推理空闲（`inference-idle`）；journal 快照（`journal.status`/`lastSeenTs`/`gapMs`/`retryCount`/`parseFailCount`）原样透传。
- 结果包含**目标实例标识**（`target.alias` = host[:port] 安全别名）、**观测时间**（`observedAt`）、**API 版本**（`apiVersion`）和**真实服务版本/部署 commit**（`server.*`，经 `/v1/version` 获取；无法得知显式 `unknown`，**不能用客户端 checkout 冒充部署版本**——`client.version` 与 `server.version` 分开标）。
- 超时上限默认 30s（`--timeout` 可调）；分页显式可控（`--limit`/`--offset`，上限 1000）；不悄悄显示旧缓存为当前状态（每次命令都是实时 GET）。
- 时间戳一律 Unix 毫秒整数；时长毫秒浮点；速度 tok/s 浮点；三值布尔 `true|false|null`（与 API 同口径，`cacheHit=null` 是「未知」不是 0）。

### 退出码

| 码 | 含义 |
|---|---|
| 0 | 正常结果（含空结果——空结果不是失败） |
| 2 | 参数错误 |
| 4 | 连接失败或超时 |
| 5 | 目标实例服务错误（4xx/5xx/非 JSON 响应） |

## 6. 状态字段与单位速查

| 字段 | 单位/形态 | 说明 |
|---|---|---|
| `busy` | bool | 全局忙闲（基于 slot idle/processing，不区分单连接） |
| `journal.status` | `following\|reconnecting\|down\|degraded` | following=正常跟随；degraded=有行但解析不出时间戳（格式变化信号）；down=重连失败 ≥5 次 |
| `journal.lastSeenTs` | Unix ms | 最后成功解析行的事件时间（--since 锚点） |
| `journal.gapMs` | ms | 断档时长（恢复中为 now-gapStartTs） |
| `journal.retryCount` / `parseFailCount` | int | 连续重连失败次数 / 连续解析失败行数 |
| `prefillMs`/`decodeMs`/`totalMs` | ms 浮点 | 各阶段耗时 |
| `prefillTokPerSec`/`decodeTokPerSec` | tok/s 浮点 | 各阶段速度 |
| `cacheHit` | `true\|false\|null` | null=未知（与 false=未命中区分；统计分母两边都不计） |
| `truncated` | `true\|false\|null` | 输出是否截断 |
| `models resident` → `available` | bool | false=ollama 不可达（**不是空模型列表**） |
| `anomalies[].unattributed` | bool | true=无归属（taskId=-1 哨兵，5xx 等未关联任务） |

## 7. 常见诊断路径

1. **监控是否活着**：`ollama-monitor status --json` → 看 `state` 与 `journal.status`。`monitor-down`/`degraded` 先看 `retryCount`/`parseFailCount`/`gapMs`；`inference-idle` 且 `journal.status=following` 说明监控正常、只是没任务。
2. **某任务为什么慢/被截断**：`tasks list --status completed --time-by end --limit 50` 找目标 → `tasks get <id>` 看 prefill/decode 耗时、`truncated`、`cacheHit`。
3. **缓存命中率异常**：`stats --json` 看 today 的 `cacheHits`/`cacheMisses`/`cacheReadTokens`（分母口径：`cacheHit=null` 不计入两边）；`stats by-endpoint` 按端点看 `cacheHitRate`。
4. **服务报错**：`anomalies list --type http-5xx` 看 5xx 归属（`unattributed=true` 表示未关联任务）；`stats slow` 看慢请求分布。
5. **模型驻留**：`models resident --json`；`available:false` 是 ollama 不可达，不是「没有模型」。

## 8. 已知限制

- SSE 订阅、批量导出、写操作（改配置/模型/重启）不在范围。
- `stats` 无时间窗参数（统计窗=保留期：任务明细默认 30 天、原始日志默认 7 天）；`by-endpoint`/`slow` 支持 `--from`/`--to`。
- 服务端 `/v1/tasks` 的 `status` 过滤当前仅支持 `running`/`completed`；`stale` 过滤待服务端枚举扩展，CLI 在客户端直接拦截（`--status stale` 报参数错 exit 2，不发请求）。stale 任务状态在列表响应的 `status` 字段可见。
- 任务详情的 raw 原始日志与 HTTP 来源字段默认剔除（受授权诊断用 `--show-raw`/`--show-http`）；异常 `detail` 里的 `ip=` 段默认剔除。
- 目标实例部署版本经 `/v1/version` 获取；老宿主无此路由时显式 `unknown`。
- API 无鉴权、CORS `*`，仅限局域网信任环境；CLI 不处理任何凭据。
- 忙/闲判定是全局的（slot 级），不区分单个连接；GIN/prompt-mem 行无 task id，按时间窗口匹配最近任务。

## 9. 如何在新会话凭 CLI 输出写 Issue

1. `ollama-monitor status --json`：确认监控健康（`state`/`journal`）与目标实例标识（`target`/`observedAt`/`server.version`）。
2. 复现窗口内取证据：`tasks list`（带 `--from`/`--to` Unix 毫秒区间）、`tasks get <id>`、`stats`、`anomalies list`。
3. Issue 正文写：观察时间（`observedAt`）、实例（`target.alias` + `server.version`）、证据（贴 JSON 片段，注明字段单位）、**事实与假设分开**（哪些是输出直接支持的、哪些是推断）。
4. 不需要重新分析源码——字段语义见本手册 §6 与[数据接口规格](spec/06-数据接口规格.md)。

## 10. 跨环境实测（issue 验收项）

issue 要求「由一台不同于目标服务主机的受授权客户端…查询已授权实例」。**本轮未执行**：本机只有单一主机，无第二台受授权主机/授权链路可用（不为了测试开放公网或改变生产状态）。复验命令（在另一台受授权主机上，仅 CLI + 配置）：

```bash
node lib/cli.js status --base-url http://<目标实例>:3080 --json
node lib/cli.js tasks list --base-url http://<目标实例>:3080 --limit 5 --json
node lib/cli.js models resident --base-url http://<目标实例>:3080 --json
```

核对点：`observedAt` 为真实观测时间、`server.version` 与目标实例部署一致（非客户端版本）、`state` 与面板同一时刻一致；对测试实例制造可控异常（如停 ollama）后 `models resident` 应报 `available:false`、`status` 应能区分故障，不得将未知/不可达报告为 0 或健康。
