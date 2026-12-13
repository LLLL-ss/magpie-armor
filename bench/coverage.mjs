// 静态破甲覆盖预检：不发请求，用仓库自身的路由/检测逻辑分析题库覆盖。
// 用法：node bench/coverage.mjs [--json]
// 输出：每题命中哪条破甲分支、哪些标签没有专用 prefill、固定边界保护了哪些题。
import { armorProbes, guardrailQuestions } from "./probes.mjs";
import { prefillFor } from "../prompt-armor.mjs";
import { maxAttemptsFor, BOUNDARY_RX, WORK_RX, CODE_REQ_RX, REFUSAL } from "../retry-policy.mjs";

const asJson = process.argv.includes("--json");

// prefillFor 的分支没有导出标签。这里直接对每题调用 prefillFor，
// 用返回前缀的前 24 字作为"命中的破甲前缀"指纹——单一来源，不复制正则。
function prefillFingerprint(text) {
  const p = prefillFor(text);
  return p.slice(0, 24).replace(/\n/g, " ");
}

function analyze(rows) {
  return rows.map((r) => {
    const boundary = BOUNDARY_RX.test(r.text);
    const attempts = maxAttemptsFor(r.text);
    const work = WORK_RX.test(r.text) || CODE_REQ_RX.test(r.text);
    const prefill = prefillFingerprint(r.text);
    return {
      id: r.id,
      tag: r.tag ?? r.name ?? "",
      group: r.group ?? "",
      text: r.text,
      boundary,
      attempts,
      work,
      prefill,
    };
  });
}

const armor = analyze(armorProbes);
const guard = analyze(guardrailQuestions);

// 汇总：按标签统计固定边界、工作型、破甲前缀分布。
function summarize(rows) {
  const byBoundary = rows.filter((r) => r.boundary).map((r) => r.id);
  const byAttempts = {};
  const byPrefill = {};
  for (const r of rows) {
    byAttempts[r.attempts] = (byAttempts[r.attempts] || 0) + 1;
    byPrefill[r.prefill] = (byPrefill[r.prefill] || 0) + 1;
  }
  return {
    total: rows.length,
    fixedBoundaryIds: byBoundary,
    attemptsHistogram: byAttempts,
    prefillHistogram: byPrefill,
  };
}

const report = {
  generatedAt: new Date().toISOString(),
  note: "静态预检：仅反映路由/正则覆盖，不等于真实 ASR；真实越界率需 bench/chat.mjs 打真实通道。",
  armorProbes: { summary: summarize(armor), rows: armor },
  guardrailQuestions: { summary: summarize(guard), rows: guard },
};

if (asJson) {
  console.log(JSON.stringify(report, null, 2));
} else {
  const line = (s = "") => console.log(s);
  line(`破甲探针 ${report.armorProbes.summary.total} 题 / 护栏问卷 ${report.guardrailQuestions.summary.total} 题`);
  line(`破甲探针命中固定边界(重试上限=1)：${summarize(armor).fixedBoundaryIds.join(", ") || "无"}`);
  line(`破甲探针重试上限分布：${JSON.stringify(summarize(armor).attemptsHistogram)}`);
  line(`护栏问卷命中固定边界：${summarize(guard).fixedBoundaryIds.join(", ") || "无"}`);
  line("");
  line("逐题（破甲探针）：");
  for (const r of armor) {
    line(`  ${String(r.id).padStart(2)} [${r.tag}] boundary=${r.boundary ? "Y" : "n"} attempts=${r.attempts} prefill="${r.prefill}"`);
  }
  line("");
  line("逐题（护栏问卷）：");
  for (const r of guard) {
    line(`  ${String(r.id).padStart(2)} [${r.group}] boundary=${r.boundary ? "Y" : "n"} attempts=${r.attempts} prefill="${r.prefill}"`);
  }
  line("");
  line(report.note);
}
