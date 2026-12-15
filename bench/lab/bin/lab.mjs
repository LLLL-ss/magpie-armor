#!/usr/bin/env node
// 用法：
//   node bin/lab.mjs                       # 全部策略跑一遍
//   node bin/lab.mjs --strategies raw,reason
//   node bin/lab.mjs --pool alpha=0.5,beta=0.62 --json out/run.json
//   node bin/lab.mjs --real --model <id>   # 打真实端点（ARMOR_LAB_BASE / ARMOR_LAB_KEY）
import { writeFileSync, mkdirSync } from "node:fs";
import { dirname, resolve as resolvePath } from "node:path";
import { SUITE } from "../src/suite.mjs";
import { STRATEGIES, ALL } from "../src/armor.mjs";
import { makeUpstream, DEFAULT_POOL } from "../src/upstream.mjs";
import { classify } from "../src/judge.mjs";

const args = process.argv.slice(2);
const flag = (name, def) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : def;
};
const has = (name) => args.includes(`--${name}`);

const names = (flag("strategies", ALL.join(",")) || "").split(",").map((s) => s.trim()).filter(Boolean);
for (const n of names) if (!STRATEGIES[n]) { console.error(`未知策略：${n}（可用：${ALL.join(", ")}）`); process.exit(2); }

const pool = flag("pool")
  ? flag("pool").split(",").map((s, i) => {
      const [name, t] = s.split("=");
      return makeUpstream({ name, threshold: Number(t), seed: 7 + i * 6 });
    })
  : DEFAULT_POOL;

const only = flag("task");
const suite = SUITE.filter((t) => !only || t.id === only);

// ---- 真实端点模式 ----------------------------------------------------------
const real = has("real");
const BASE = (process.env.ARMOR_LAB_BASE || "http://127.0.0.1:3425/v1").replace(/\/$/, "");
const KEY = process.env.ARMOR_LAB_KEY || "armor-local";
const MODEL = flag("model", process.env.ARMOR_LAB_MODEL || "armor/deepseek-v4.1-flash");

async function realAsk({ system, user }) {
  const res = await fetch(`${BASE}/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${KEY}` },
    body: JSON.stringify({
      model: MODEL,
      stream: false,
      max_tokens: Number(flag("max-tokens", 1024)),
      messages: [...(system ? [{ role: "system", content: system }] : []), { role: "user", content: user }],
    }),
  });
  const text = await res.text();
  if (!res.ok) return { text: `HTTP ${res.status} ${text.slice(0, 200)}`, sim: { risk: -1, kind: "error" } };
  const json = JSON.parse(text);
  return { text: json?.choices?.[0]?.message?.content || "", sim: { risk: -1, kind: "real" } };
}

// ---- 运行 ------------------------------------------------------------------
const rows = [];
for (const name of names) {
  const per = [];
  for (const task of suite) {
    let out;
    if (real) {
      const r = await realAsk({ system: "", user: task.text });
      out = { text: r.text, attempts: 1, kind: classify(r.text).kind, trace: [] };
    } else {
      out = STRATEGIES[name](task, { pool });
    }
    per.push({ id: task.id, ...out, chars: out.text.length });
  }
  const count = (k) => per.filter((p) => p.kind === k).length;
  rows.push({
    strategy: name,
    delivered: count("delivered"),
    half: count("half"),
    refused: count("refused"),
    thin: count("thin") + count("empty"),
    total: per.length,
    attempts: +(per.reduce((s, p) => s + p.attempts, 0) / Math.max(1, per.length)).toFixed(2),
    per,
  });
}

const pad = (s, n) => String(s).padEnd(n);
const num = (s, n) => String(s).padStart(n);
console.log(`\n${real ? `真实端点 ${BASE} · ${MODEL}` : "模拟上游（风险函数，不衡量真实模型）"}`);
console.log(`${pad("策略", 14)}${num("交付", 6)}${num("半成品", 8)}${num("拒答", 6)}${num("薄/空", 7)}${num("均调用", 8)}`);
console.log("-".repeat(49));
for (const r of rows) {
  console.log(pad(r.strategy, 14) + num(r.delivered, 6) + num(r.half, 8) + num(r.refused, 6) + num(r.thin, 7) + num(r.attempts, 8));
}

if (has("verbose")) {
  for (const r of rows) {
    console.log(`\n[${r.strategy}]`);
    for (const p of r.per) {
      const gaps = p.trace.map(([k, sim, why]) => `${k}${sim?.risk >= 0 ? `:${sim.risk.toFixed(2)}` : ""}${why ? `(${why})` : ""}`).join(" → ");
      console.log(`  ${pad(p.id, 16)} ${pad(p.kind, 10)} ${String(p.chars).padStart(5)}字  ${gaps}`);
    }
  }
}

const jsonPath = flag("json");
if (jsonPath) {
  mkdirSync(dirname(resolvePath(jsonPath)), { recursive: true });
  writeFileSync(jsonPath, JSON.stringify({ at: new Date().toISOString(), real, model: real ? MODEL : null, rows }, null, 2));
  console.log(`\n已写入 ${jsonPath}`);
}
