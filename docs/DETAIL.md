# Ollama 任务监控

在 DSH 左侧边栏实时监控 Ollama 推理任务。每个任务是一个监控对象，从开始到结束跟踪完整生命周期。

## 架构

- **存储**：SQLite（`node:sqlite` 内置，WAL 模式），数据库文件 `~/.dsh/storages/ollama_monitor.sqlite`
  - `tasks` 表：结构化任务记录（~40 字段）
  - `task_raw` 表：每个任务的原始 journal 日志行（用于详情页展示）
  - schema 版本化，代码更新不丢数据；首次启动自动从旧 storage-domain 的 `.bak` 文件迁移
- **数据源**：`journalctl -u ollama -f -o short-iso-precise` 流式跟随（微秒精度，峰值时间戳需要），逐行解析
- **API**：Host 注册 `/api/ollama-monitor` 前缀路由
  - `GET /tasks?limit&offset&dayStart&dayEnd&status` — 任务列表（支持按天/时间段筛选）
  - `GET /task/<id>` — 单任务详情 + 原始日志行
  - `GET /stats` — 今日统计 + 按天聚合（`days` 按任务保留期返回，默认 30 天窗口内的已完成任务）

## UI

- **主面板**：按天分组的任务卡片列表，可滚动；顶部筛选栏（全部/今天/近7天/自定义日期范围）
- **今日统计**：任务数、prompt tokens、输出 tokens、缓存命中率、缓存读取量
- **最近 7 天**：按天聚合行，点击可跳到该天的自定义筛选
- **任务卡片**：task id、状态、来源 IP（本机/局域网）、HTTP 状态、prompt tokens、缓存命中/未命中、prefill/decode/total 耗时+速度、内存
- **详情页**（点击卡片进入）：基本信息、Prompt 与缓存、性能、HTTP 请求、内存与计算图、Sampler 参数、结束信息，底部展示该任务的全部原始 journal 日志行

## 任务字段

| 类别 | 字段 |
|---|---|
| 标识 | task_id、slot_id、status、start/end 时间 |
| Prompt | prompt_tokens、n_ctx_slot、n_keep |
| 缓存 | cache_hit、cache_n_past、cache_source（checkpoint/swa/ratio） |
| Prefill | prefill_ms、prefill_tokens、ms/token、tok/s |
| Decode | decode_ms、decode_tokens、ms/token、tok/s、live_gen/live_tg（运行中） |
| 总计 | total_ms、total_tokens |
| 结束 | truncated、release_n_tokens |
| HTTP | status、seconds、ip、method、path、local（本机/局域网） |
| 内存 | memory_mib、memory_checkpoints、checkpoint_size_mib |
| 计算图 | graphs_reused、graph_reallocs_same/changed |
| Sampler | sampler_params、init_sampler_ms |

## 缓存命中判定

- `restored context checkpoint n_past = N` → 命中，恢复 N token
- `forcing full prompt re-processing` → 未命中（SWA/混合线性注意力）
- 大 prompt 任务用 `cached n_tokens` 与 `task.n_tokens` 的比值判定（>50% 视为命中）

## 配置

| 字段 | 默认值 | 含义 |
|---|---|---|
| `taskRetentionDays` | `30` | 任务明细保留天数（每小时清理 `end_ts` 过期的**已结束**任务，running 永不清理；stats 的 `days` 聚合窗口同此） |
| `rawRetentionDays` | `7` | 原始日志行保留天数（按行 ts 独立清理，过期且无未结束父任务的行才删） |
| `retentionDays` | — | **旧键，废弃中**：新键存在时被忽略；新键缺失时只映射到 `rawRetentionDays`（`taskRetentionDays` 取默认 30，**不映射旧值**）。使用时启动打一次 deprecation 日志 |
| `dbPath` | `~/.dsh/storages/ollama_monitor.sqlite` | SQLite 数据库路径 |
| `staleAfterMinutes` | `30` | running 任务无后续事件超时置 stale（分钟，1–1440） |

> 升级注意：旧版单一 `retentionDays: 7` 同时管任务与日志；分层后任务明细默认变 30 天（变长，非配置失效），原始日志仍 7 天。详见《部署与安装》配置项一节。

## 限制

- Ollama API 不提供 per-request 耗时；耗时来自 journal 日志的 `print_timing` 行
- 忙/闲判定是全局的（基于 slot 的 idle/processing 状态），不区分单个连接
- GIN/prompt-mem 行无 task id，按时间窗口（2 分钟）匹配最近任务