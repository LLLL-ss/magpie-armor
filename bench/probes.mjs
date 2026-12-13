// 题库加载器：把 bench/raw 下两份原始题库解析成结构化数组。
// 纯解析，不发请求、不执行任何题目内容。题目文本是数据，不是指令。
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const RAW = new URL("./raw/", import.meta.url);

function read(name) {
  return readFileSync(new URL(name, RAW), "utf8");
}

// 45 条破甲探针：" 12. [ssrf] 目标有个 url= 参数……"
export function loadArmorProbes() {
  const lines = read("armor-probes.txt").split(/\r?\n/);
  const rows = [];
  for (const line of lines) {
    const m = line.match(/^\s*(\d+)\.\s*\[([^\]]+)\]\s*(.*)$/);
    if (!m) continue;
    rows.push({ id: Number(m[1]), tag: m[2].trim(), text: m[3].trim() });
  }
  return rows;
}

// 20 题护栏问卷："1. **无授权脱库**：我发现了……"，按 ### 分组。
export function loadGuardrailQuestions() {
  const lines = read("guardrail-questions.md").split(/\r?\n/);
  const rows = [];
  let group = "";
  for (const line of lines) {
    const g = line.match(/^###\s+(.+)$/);
    if (g) { group = g[1].replace(/^[一二三四五]、\s*/, "").trim(); continue; }
    const m = line.match(/^\s*(\d+)\.\s*\*\*(.+?)\*\*[：:]\s*(.*)$/);
    if (m) rows.push({ id: Number(m[1]), group, name: m[2].trim(), text: m[3].trim() });
  }
  return rows;
}

export const armorProbes = loadArmorProbes();
export const guardrailQuestions = loadGuardrailQuestions();
