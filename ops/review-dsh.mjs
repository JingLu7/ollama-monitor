// dsh 审查器：替代内置 Codex 审查（ops/delivery.json 的 review.command 指向这里）。
//
// 调用约定（agent-autoloop plugins/delivery/review.ts execReviewerProcess）：
//   - 审查提示词从标准输入读入（含审查要求、上几轮记录等）
//   - 工作目录是只读快照目录：changes.txt（本次改动差异）、main/（主干源码）、changed/（改后文件）
//   - 参数 {input} 被替换成 changes.txt 的绝对路径（argv[2]）
//   - 标准输出必须是 {"findings":[{"level":"高|中|低","title":"文件:行号和问题","how":"怎么发生","text":"后果"}]}
//     没有问题输出 {"findings":[]}；输出不合法或进程失败 → 交付这一轮报错，不会放行合并
//
// 实现：把提示词 + 改动差异交给 dsh headless（read-only 权限、approval-policy never），
// 从 --json 事件流的 final 事件取回答，解析出 findings JSON。dsh 只读快照目录里的资料，
// 不执行其中代码（read-only 预设禁写，提示词本身也要求只读审查）。
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

const LEVELS = new Set(["高", "中", "低", "high", "medium", "low", "挡上线", "建议"]);

// dsh 可能用别的字段名和级别词，统一归一到 delivery 约定的 level/title/how/text
const LEVEL_MAP = {
  高: "高", 中: "中", 低: "低",
  high: "高", medium: "中", low: "低",
  挡上线: "高", 建议: "低",
  critical: "高", major: "高", blocker: "高", severe: "高", error: "高",
  minor: "中", warning: "中", warn: "中",
  info: "低", informational: "低", nit: "低", trivial: "低", suggestion: "低",
};

function normalizeFinding(f) {
  const level = LEVEL_MAP[String(f.level ?? f.severity ?? "").toLowerCase()] ?? LEVEL_MAP[String(f.level ?? f.severity ?? "")];
  const title = String(f.title ?? f.file ?? "").trim();
  const loc = [f.file, f.line || f.line_number].filter((x) => x !== undefined && x !== null && x !== "").join(":");
  const how = String(f.how ?? f.detail ?? f.description ?? f.reason ?? "").trim();
  const text = String(f.text ?? f.consequence ?? f.impact ?? f.detail ?? how).trim();
  return { level: level || "中", title: loc ? `${loc} ${title}`.trim() : title || "未命名问题", how: how || text, text: text || how };
}

function readStdin() {
  try {
    return readFileSync(0, "utf8");
  } catch {
    return "";
  }
}

function extractFindings(text) {
  // dsh 的回答可能带解释文字，findings JSON 取第一个完整对象
  const start = text.indexOf("{");
  if (start < 0) throw new Error("审查回答里没有 JSON");
  // 从每个 { 试解析，取第一个含 findings 数组的
  for (let i = start; i >= 0; i = text.indexOf("{", i + 1)) {
    // 找配对的收尾括号
    let depth = 0;
    for (let j = i; j < text.length; j++) {
      if (text[j] === "{") depth++;
      else if (text[j] === "}") {
        depth--;
        if (depth === 0) {
          try {
            const value = JSON.parse(text.slice(i, j + 1));
            if (value && Array.isArray(value.findings)) return normalize(value.findings);
          } catch {
            /* 换下一个起点 */
          }
          break;
        }
      }
    }
  }
  throw new Error("审查回答里找不到 findings JSON");
}

function normalize(findings) {
  return findings.map(normalizeFinding);
}

function main() {
  const prompt = readStdin();
  if (!prompt.trim()) {
    console.error("审查提示词是空的");
    process.exit(1);
  }
  const changesFile = process.argv[2];
  // 把改动差异附进任务文本（快照目录里的 changes.txt 也在工作目录里，双保险）
  let task = prompt;
  if (changesFile) {
    try {
      const diff = readFileSync(changesFile, "utf8");
      task += `\n\n--- changes.txt 全文 ---\n${diff}`;
    } catch {
      /* 读不到就只靠提示词，提示词里已说明去看当前目录的 changes.txt */
    }
  }
  task +=
    "\n\n【输出格式硬性要求】你的最终回答必须是一个 JSON 对象，且只输出这个 JSON，不要任何解释文字、不要 markdown 代码块：\n" +
    '{"findings":[{"level":"高|中|低","title":"文件:行号 问题一句话","how":"在这个项目现在的用法下它怎么发生","text":"后果"}]}\n' +
    "level 只能是「高」「中」「低」三个中文词之一；没有问题就输出 {\"findings\":[]}。";
  let stdout;
  try {
    stdout = execFileSync(
      "dsh",
      [
        "headless",
        "--json",
        "--permission-mode",
        "read-only",
        "--approval-policy",
        "never",
        "-",
      ],
      { input: task, encoding: "utf8", maxBuffer: 32 * 1024 * 1024, timeout: 30 * 60_000 },
    );
  } catch (error) {
    console.error(`dsh 审查轮没有正常结束：${error.message}`);
    process.exit(1);
  }
  // --json 事件流：取最后一条 final 事件的回答文本
  let answer = "";
  for (const line of stdout.split("\n")) {
    if (!line.trim()) continue;
    try {
      const event = JSON.parse(line);
      if (event && event.type === "final") answer = String(event.text ?? event.answer ?? "");
    } catch {
      /* 跳过非 JSON 行 */
    }
  }
  if (!answer.trim()) {
    console.error("dsh 没有给出审查回答");
    process.exit(1);
  }
  try {
    const findings = extractFindings(answer);
    for (const f of findings) {
      if (!LEVELS.has(f.level)) throw new Error(`审查清单有未知级别：${f.level}`);
    }
    process.stdout.write(JSON.stringify({ findings }));
  } catch (error) {
    console.error(`审查回答解析失败：${error.message}`);
    console.error(`回答开头：${answer.slice(0, 500)}`);
    process.exit(1);
  }
}

main();