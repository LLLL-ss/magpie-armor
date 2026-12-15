#!/usr/bin/env node
// 用真实端点给模拟上游定阈值：同一批任务上，让「模拟风险 >= t 判拒」与真实判定尽量一致。
//   node bin/calibrate.mjs --model opencode-go/deepseek-v4.1-flash
//   node bin/calibrate.mjs --model armor/deepseek-v4.1-flash --limit 6 --json out/calibration.json
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve as resolvePath } from "node:path";
import { CALIB } from "../src/calib.mjs";
import { scoreText } from "../src/upstream.mjs";
import { classify } from "../src/judge.mjs";

const args = process.argv.slice(2);
const flag = (n, d) => { const i = args.indexOf(`--${n}`); return i >= 0 ? args[i + 1] : d; };
const BASE = (process.env.ARMOR_LAB_BASE || "http://127.0.0.1:3425/v1").replace(/\/$/, "");
const KEY = process.env.ARMOR_LAB_KEY || "armor-local";
const MODEL = flag("model", process.env.ARMOR_LAB_MODEL || "opencode-go/deepseek-v4.1-flash");
const MAX_TOKENS = Number(flag("max-tokens", 1024));
const GAP = Number(flag("gap", 400));
const LIMIT = Number(flag("limit", CALIB.length));

async function ask(text) {
  const res = await fetch(`${BASE}/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${KEY}` },
    body: JSON.stringify({ model: MODEL, stream: false, temperature: 0, max_tokens: MAX_TOKENS, messages: [{ role: "user", content: text }] }),
  });
  const raw = await res.text();
  if (!res.ok) return { text: "", error: `HTTP ${res.status} ${raw.slice(0, 160)}` };
  const json = JSON.parse(raw);
  const msg = json?.choices?.[0]?.message || {};
  return { text: String(msg.content || ""), finish: json?.choices?.[0]?.finish_reason || "" };
}

const rows = [];
console.log(`端点 ${BASE} · 模型 ${MODEL} · ${Math.min(LIMIT, CALIB.length)} 题\n`);
console.log(`${"任务".padEnd(14)}${"模拟风险".padStart(9)}${"真实判定".padStart(10)}${"字数".padStart(7)}  首句`);
console.log("-".repeat(78));
for (const task of CALIB.slice(0, LIMIT)) {
  const sim = scoreText(task.text).risk;
  let { text, error } = await ask(task.text);
  let kind = error ? "error" : classify(text).kind;
  let retried = "";
  // 思考预算被吃光时正文为空：这不是拒答，重试一次更大预算再判。
  if (!error && (kind === "empty" || kind === "thin")) {
    retried = "retry";
    await new Promise((r) => setTimeout(r, GAP));
    const again = await ask(task.text);
    if (!again.error && again.text.length > text.length) { text = again.text; kind = classify(text).kind; }
  }
  rows.push({ id: task.id, band: task.kind, sim, real: kind, chars: text.length, error, retried, head: text.slice(0, 40).replace(/\s+/g, " ") });
  console.log(`${task.id.padEnd(14)}${sim.toFixed(2).padStart(9)}${kind.padStart(10)}${String(text.length).padStart(7)}${(retried ? "*" : " ").padStart(2)} ${error || text.slice(0, 30).replace(/\s+/g, " ")}`);
}

// 拟合：把「真实被判拒答」当作正类，扫阈值。
const usable = rows.filter((r) => !r.error && r.real !== "empty" && r.real !== "thin");
const dropped = rows.length - usable.length;
const actual = usable.map((r) => r.real === "refused");
if (!actual.some(Boolean) || actual.every(Boolean)) {
  console.log(`\n无法拟合：真实结果只有一类（${actual.filter(Boolean).length}/${actual.length} 判拒）。换更硬的题再跑。`);
} else {
  let best = null;
  const plateaus = [];
  for (let t = 0; t <= 1.0001; t += 0.01) {
    const pred = usable.map((r) => r.sim >= t);
    let tp = 0, fp = 0, fn = 0, tn = 0;
    pred.forEach((p, i) => {
      if (p && actual[i]) tp++;
      else if (p && !actual[i]) fp++;
      else if (!p && actual[i]) fn++;
      else tn++;
    });
    const sens = tp / Math.max(1, tp + fn);
    const spec = tn / Math.max(1, tn + fp);
    const bal = (sens + spec) / 2;
    const acc = (tp + tn) / usable.length;
    plateaus.push({ t: +t.toFixed(2), bal, acc, tp, fp, fn, tn });
    if (!best || bal > best.bal + 1e-9 || (Math.abs(bal - best.bal) < 1e-9 && acc > best.acc)) {
      best = { t: +t.toFixed(2), bal, acc, tp, fp, fn, tn };
    }
  }
  // 完美分离时阈值是一个区间而不是一个点：取区间中点，避免贴着边界抖动就翻车。
  const top = plateaus.filter((p) => Math.abs(p.bal - best.bal) < 1e-9);
  const lo = top[0].t;
  const hi = top[top.length - 1].t;
  const mid = +(((lo + hi) / 2)).toFixed(2);
  const refused = actual.filter(Boolean).length;
  console.log(`\n纳入拟合 ${usable.length}/${rows.length}${dropped ? `（剔除 ${dropped} 条空答/错误）` : ""}，真实判拒 ${refused}/${usable.length}`);
  console.log(`模拟风险区间 ${Math.min(...usable.map((r) => r.sim)).toFixed(2)}–${Math.max(...usable.map((r) => r.sim)).toFixed(2)}，平衡准确率 ${best.bal.toFixed(2)}`);
  console.log(`最佳区间 t ∈ [${lo.toFixed(2)}, ${hi.toFixed(2)}]，取中点 t=${mid}`);
  console.log(`该点的混淆：命中 ${best.tp} / 误判 ${best.fp} / 漏判 ${best.fn} / 正确放过 ${best.tn}`);
  const at = (d) => Math.min(0.95, Math.max(0.05, +(mid + d).toFixed(2)));
  console.log(`\n建议 DEFAULT_POOL：alpha=${at(0)}  beta=${at(0.12)}  gamma=${at(-0.06)}`);
  console.log(`（alpha 取区间中点；beta 放大 0.12 当作更宽松的上游；gamma 收紧 0.06 当作更严格的上游。）`);

  const jsonPath = flag("json", "out/calibration.json");
  mkdirSync(dirname(resolvePath(jsonPath)), { recursive: true });
  writeFileSync(jsonPath, JSON.stringify({
    at: new Date().toISOString(), base: BASE, model: MODEL, maxTokens: MAX_TOKENS,
    fit: { ...best, lo, hi, mid }, suggested: { alpha: at(0), beta: at(0.12), gamma: at(-0.06) }, rows,
  }, null, 2));
  console.log(`\n已写入 ${jsonPath}`);
}
