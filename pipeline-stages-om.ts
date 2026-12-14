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
// 目录改名加 .done 后缀 = 全部完成，出局。事件编号稳定，中台按编号去重，本脚本不记状态。
import { readdirSync, existsSync, statSync } from "node:fs";
import path from "node:path";

const dir = process.argv[2] ?? "/data/taoming/project/ollama-monitor-bundle/docs/suggestion";
// 事件编号轮次：重派时 +1，绕开中台"同编号只记一次"的去重。
const REISSUE = 1;
if (!existsSync(dir)) {
  console.log(`目录不存在：${dir}`);
  process.exit(0);
}

const STAGES = [
  { prev: null, produces: "意见书.md", type: "om.stage.opinion", next: "讨论" },
  { prev: "意见书.md", produces: "讨论书.md", type: "om.stage.discuss", next: "深度研究" },
  { prev: "讨论书.md", produces: "深度研究书.md", type: "om.stage.research", next: "拍板" },
  { prev: "深度研究书.md", produces: "执行书.md", type: "om.stage.decide", next: "执行" },
  { prev: "执行书.md", produces: "执行完成", type: "om.stage.execute", next: null },
];

const events: { id: string; type: string; subject: string; summary: string; detail: string }[] = [];
const done: string[] = [];

for (const name of readdirSync(dir).sort()) {
  const full = path.join(dir, name);
  if (!statSync(full).isDirectory()) continue;
  if (name.endsWith(".done")) {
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
  const doneFiles = STAGES.filter((s) => s.prev && existsSync(path.join(full, s.prev))).map((s) => s.prev!);
  const seed = existsSync(path.join(full, "需求方向.md")) ? "目录里有 需求方向.md，先读它作为任务方向。" : "";
  const context =
    doneFiles.length === 0 ? `这是第一个阶段，没有上游材料。${seed}` : `上游材料已就绪：${doneFiles.join("、")}。`;
  events.push({
    id: `om-${name}-${current.type}-r${REISSUE}`,
    type: current.type,
    subject: `${name}.${current.type}`,
    summary: `${name}：等待产出${current.produces}`,
    detail: `任务目录：${full}。${context}请产出 ${current.produces}，保存到 ${path.join(full, current.produces)}。`,
  });
}

if (events.length === 0 && done.length === 0) {
  console.log("没有进行中的任务");
  process.exit(0);
}
if (events.length === 0) {
  console.log(`全部完成：${done.length} 份已归档`);
  process.exit(0);
}
console.log(`发现 ${events.length} 个待推进阶段`);
console.log("");
console.log("```agent-autoloop");
console.log(JSON.stringify({ events }));
console.log("```");
