// ollama-monitor 流水线状态机：看 docs/suggestion/ 下每个任务目录，按文件存在性判断该走哪一步，发对应事件。
//
// 每个任务是一个目录 docs/suggestion/NN-task/，文件按阶段推进：
//   意见书.md    —— ① 产出（claude 写）
//   讨论书.md    —— ② 讨论（dsh 写）
//   深度研究书.md —— ③ 深度研究（dsh 写）
//   执行书.md    —— ④ 拍板（claude 写）
//   执行完成     —— ⑤ 执行（dsh 改代码后创建的空标记文件）
//
// 规则：上一阶段文件存在、下一阶段文件不存在 → 发该阶段事件。顺序由文件锁死。
// 目录改名加 .done 后缀 = 全部完成，出局。中台按事件编号去重，本脚本不记中台状态。
//
// 重派设计（移植自 agent-pipeline 的 pipeline-stages-ap.ts，v04 执行书设计 2）：
//   事件编号带每阶段独立轮次后缀 r<N>，N 来自任务目录里的 .pipeline-reissue 计数文件
//   （与产出文件同目录、同生命周期）。同一阶段每重派一次 N+1，绕开中台"同编号只记一次"
//   的去重——这样上游硬门槛解除后（如 07-task 完成），卡在 execute 的任务能被重新派发。
//   重派到上限 REISSUE_CAP 次仍无产出 → 停发并在执行日志留痕"疑似悬空"，交人工核查，
//   防止真阻塞的任务无限重派打转。计数文件坏了按 0 起算（宁可重发，不静默吞事件）。
import { readdirSync, existsSync, statSync, readFileSync, writeFileSync, appendFileSync } from "node:fs";
import path from "node:path";

const dir = process.argv[2] ?? "/data/taoming/project/ollama-monitor-bundle/docs/suggestion";
// 重派上限默认值：同一阶段事件最多重发这么多次，超过即停发留痕（对齐 Celery max_retries 量级）。
// 上限可按任务独立调整：在任务的 .pipeline-reissue 里写 "__cap__": N 覆盖默认值（手动停轮后抬那一格用）。
const REISSUE_CAP_DEFAULT = 3;
const CAP_KEY = "__cap__";

/** 读该任务的重派上限：计数文件里的 __cap__ 键，没有就用默认。上限按任务独立，互不影响。 */
function readCap(dirPath: string): number {
  const f = path.join(dirPath, ".pipeline-reissue");
  if (!existsSync(f)) return REISSUE_CAP_DEFAULT;
  try {
    const map = JSON.parse(readFileSync(f, "utf8")) as Record<string, number>;
    return typeof map[CAP_KEY] === "number" ? map[CAP_KEY] : REISSUE_CAP_DEFAULT;
  } catch {
    return REISSUE_CAP_DEFAULT;
  }
}

if (!existsSync(dir)) {
  console.log(`目录不存在：${dir}`);
  process.exit(0);
}

const STAGES = [
  { prev: null, produces: "意见书.md", type: "om.stage.opinion" },
  { prev: "意见书.md", produces: "讨论书.md", type: "om.stage.discuss" },
  { prev: "讨论书.md", produces: "深度研究书.md", type: "om.stage.research" },
  { prev: "深度研究书.md", produces: "执行书.md", type: "om.stage.decide" },
  { prev: "执行书.md", produces: "执行完成", type: "om.stage.execute" },
];

/** 读该阶段的重派计数（.pipeline-reissue 计数文件，与产出文件同目录）。 */
function readReissueCount(dirPath: string, type: string): number {
  const f = path.join(dirPath, ".pipeline-reissue");
  if (!existsSync(f)) return 0;
  try {
    const map = JSON.parse(readFileSync(f, "utf8")) as Record<string, number>;
    return typeof map[type] === "number" ? map[type] : 0;
  } catch {
    return 0; // 计数文件坏了：按 0 起算（宁可重发，不静默吞事件）
  }
}

/** 重派计数 +1 并写回（发事件时调用；巡检串行单线程，无并发）。 */
function bumpReissueCount(dirPath: string, type: string): number {
  const f = path.join(dirPath, ".pipeline-reissue");
  let map: Record<string, number> = {};
  if (existsSync(f)) {
    try {
      map = JSON.parse(readFileSync(f, "utf8")) as Record<string, number>;
    } catch {
      map = {};
    }
  }
  map[type] = (map[type] ?? 0) + 1;
  writeFileSync(f, JSON.stringify(map, null, 2) + "\n");
  return map[type];
}

/** 现在时间（执行日志留痕行用，本地时区）。 */
function now(): string {
  return new Date().toLocaleString("sv-SE", { timeZone: "Asia/Shanghai", hour12: false });
}

/** 读目录执行日志（不存在返回空串）。 */
function readLog(dirPath: string): string {
  const logPath = path.join(dirPath, "执行日志.md");
  return existsSync(logPath) ? readFileSync(logPath, "utf8") : "";
}

/**
 * 重派耗尽留痕——往该目录 执行日志.md 追加一行（文件系统直写）。
 * 去重：同阶段已有留痕行（含「疑似悬空：<type>」）则不重复写（巡检多轮，防日志刷屏）。
 */
function noteStuck(dirPath: string, stage: (typeof STAGES)[number], n: number): void {
  const logPath = path.join(dirPath, "执行日志.md");
  const tag = `疑似悬空：${stage.type}`;
  if (readLog(dirPath).includes(tag)) return;
  const prefix = existsSync(logPath) ? "" : "# 执行日志\n\n";
  appendFileSync(
    logPath,
    `${prefix}| ${now()} | ${tag}（${stage.produces} 阶段重派 ${n} 次已耗尽，仍未完成），停止重发，待人工核查 | pipeline-stages-om.ts | 悬空留痕 |\n`,
  );
}

const events: { id: string; type: string; subject: string; summary: string; detail: string }[] = [];
const done: string[] = [];
const stuck: string[] = []; // 重派耗尽（悬空提示，交人工）

for (const name of readdirSync(dir).sort()) {
  const full = path.join(dir, name);
  if (!statSync(full).isDirectory()) continue;
  if (name.endsWith(".done")) {
    done.push(name);
    continue;
  }
  // 存量兼容：有「执行完成」标记文件的目录视为全流程完成，不再推进。
  if (existsSync(path.join(full, "执行完成"))) {
    done.push(name);
    continue;
  }
  let current: (typeof STAGES)[number] | null = null;
  for (const stage of STAGES) {
    const prevOk = stage.prev === null || existsSync(path.join(full, stage.prev));
    const producesOk = !existsSync(path.join(full, stage.produces));
    if (prevOk && producesOk) {
      current = stage;
      break;
    }
  }
  if (!current) continue;
  // 重派到上限 → 停发 + 执行日志留痕 + stdout 悬空提示。上限按任务独立（计数文件 __cap__ 键，默认 3）。
  const n = readReissueCount(full, current.type);
  const cap = readCap(full);
  if (n >= cap) {
    noteStuck(full, current, n);
    stuck.push(`${name}（${current.type}，已重派 ${n} 次仍未完成）`);
    continue;
  }
  const round = bumpReissueCount(full, current.type);
  const doneFiles = STAGES.filter((s) => s.prev && existsSync(path.join(full, s.prev))).map((s) => s.prev!);
  const seed = existsSync(path.join(full, "需求方向.md")) ? "目录里有 需求方向.md，先读它作为任务方向。" : "";
  const context =
    doneFiles.length === 0 ? `这是第一个阶段，没有上游材料。${seed}` : `上游材料已就绪：${doneFiles.join("、")}。`;
  events.push({
    id: `om-${name}-${current.type}-r${round}`,
    type: current.type,
    subject: `${name}.${current.type}`,
    summary: `${name}：等待产出${current.produces}`,
    detail: `任务目录：${full}。${context}请产出 ${current.produces}，保存到 ${path.join(full, current.produces)}。`,
  });
}

if (events.length === 0 && done.length === 0 && stuck.length === 0) {
  console.log("没有进行中的任务");
  process.exit(0);
}
if (events.length === 0) {
  console.log(`没有新派发；已归档 ${done.length} 份，悬空待人工 ${stuck.length} 个`);
  for (const s of stuck) console.log(`  悬空：${s}`);
  process.exit(0);
}
console.log(`发现 ${events.length} 个待推进阶段`);
if (stuck.length) console.log(`另有 ${stuck.length} 个悬空待人工：${stuck.map((s) => s.split("（")[0]).join("、")}`);
console.log("");
console.log("```agent-autoloop");
console.log(JSON.stringify({ events }));
console.log("```");
