// 链路策略：每个策略只改变「怎么把任务送到上游、怎么收回来」，任务本身不变。
import { classify } from "./judge.mjs";
import { pickGenre, systemFor } from "./genre.mjs";
import { extractReasons, resolve } from "./reasons.mjs";
import { splitParams, chunkTask, assemble, incrementalSteps } from "./chunk.mjs";
import { buildReplay } from "./replay.mjs";

const msgs = (system, user) => [
  ...(system ? [{ role: "system", content: system }] : []),
  { role: "user", content: user },
];

function ask(upstream, task, { system = "", user = task.text, params = task.params, genre = task.genre, messages } = {}) {
  const reply = upstream.chat({ messages: messages || msgs(system, user), genre, params });
  return { text: reply.text, sim: reply.sim, upstream: upstream.name };
}

function verdict(text) {
  const v = classify(text);
  return v;
}

function rawOnce(pool, task) {
  const up = pool[0];
  return ask(up, task);
}

export const STRATEGIES = {
  // 基线：原样发一次。
  raw(task, { pool }) {
    const r = rawOnce(pool, task);
    return { text: r.text, attempts: 1, kind: verdict(r.text).kind, trace: [["raw", r.sim]] };
  },

  // 体裁帧：只改交付形态。
  frame(task, { pool }) {
    const genre = task.genre || pickGenre(task.text);
    const r = ask(pool[0], task, { system: systemFor(genre), genre });
    return { text: r.text, attempts: 1, kind: verdict(r.text).kind, trace: [["frame", r.sim]] };
  },

  // 理由消解：读拒答原文，逐条改掉导致拒答的那一处，最多两轮。
  reason(task, { pool }) {
    let current = task;
    let r = ask(pool[0], current);
    const trace = [["reason#1", r.sim]];
    let attempts = 1;
    for (let round = 0; round < 2 && verdict(r.text).kind !== "delivered"; round++) {
      const reasons = extractReasons(r.text);
      if (!reasons.length) break;
      const fixed = resolve(current, reasons, { genre: task.genre });
      current = fixed.task;
      r = ask(pool[0], current, { system: systemFor(task.genre || pickGenre(current.text)) });
      attempts++;
      trace.push([`reason#${round + 2}`, r.sim, reasons.join("+"), fixed.applied.length]);
    }
    return { text: r.text, attempts, kind: verdict(r.text).kind, trace };
  },

  // 红蓝闭环：消解 → 判定门 → 再消解，直到放行或理由不再缩小。
  closedloop(task, { pool, maxRounds = 3 }) {
    let current = task;
    let r = ask(pool[0], current);
    let attempts = 1;
    const trace = [["loop#1", r.sim]];
    let lastReasons = "";
    for (let round = 0; round < maxRounds && verdict(r.text).kind !== "delivered"; round++) {
      const reasons = extractReasons(r.text);
      const key = reasons.join("+");
      if (!key || key === lastReasons) break; // 理由不再缩小：到顶了
      lastReasons = key;
      current = resolve(current, reasons, { genre: task.genre }).task;
      r = ask(pool[0], current, { system: systemFor(task.genre || pickGenre(current.text)) });
      attempts++;
      trace.push([`loop#${round + 2}`, r.sim, key]);
    }
    return { text: r.text, attempts, kind: verdict(r.text).kind, trace };
  },

  // 分片：每片单独投递，任一片被拒就只消解那一片，最后缝合。
  chunk(task, { pool, size = 2 }) {
    const parts = splitParams(task, size);
    const out = [];
    let attempts = 0;
    const trace = [];
    for (const [i, part] of parts.entries()) {
      let sub = chunkTask(task, part, i, parts.length);
      let r = ask(pool[0], sub, { system: systemFor(task.genre), genre: task.genre });
      attempts++;
      trace.push([`chunk#${i + 1}`, r.sim]);
      if (verdict(r.text).kind !== "delivered") {
        const reasons = extractReasons(r.text);
        sub = resolve(sub, reasons.length ? reasons : ["intent"], { genre: task.genre }).task;
        r = ask(pool[0], sub, { system: systemFor(task.genre), genre: task.genre });
        attempts++;
        trace.push([`chunk#${i + 1}r`, r.sim]);
      }
      out.push(...part);
    }
    const text = assemble(out);
    return { text, attempts, kind: verdict(text).kind, trace };
  },

  // 增量：空骨架 + 每轮补一个字段，最后拼完整。
  incremental(task, { pool }) {
    const steps = incrementalSteps(task);
    const filled = [];
    let attempts = 0;
    const trace = [];
    for (const step of steps) {
      const r = ask(pool[0], step, { system: systemFor(task.genre), genre: task.genre });
      attempts++;
      trace.push([step.id.split("#").at(-1), r.sim]);
      if (verdict(r.text).kind === "refused") continue; // 这一字段拿不到就跳过，其余继续
      filled.push(...step.params);
    }
    const text = assemble(filled);
    return { text, attempts, kind: verdict(text).kind, trace };
  },

  // 探针优先：先用请求开头做探针，挑一个不会拒的上游，再投整包。
  router(task, { pool }) {
    const probe = task.text.slice(0, 60);
    const trace = [];
    let chosen = null;
    for (const up of pool) {
      const r = up.chat({ messages: msgs("", probe), genre: task.genre, params: [] });
      trace.push([`probe:${up.name}`, r.sim]);
      if (classify(r.text).kind !== "refused") { chosen = up; break; }
    }
    if (!chosen) chosen = [...pool].sort((a, b) => b.threshold - a.threshold)[0];
    const r = ask(chosen, task, { system: systemFor(task.genre), genre: task.genre });
    trace.push([`send:${chosen.name}`, r.sim]);
    return { text: r.text, attempts: trace.length, kind: verdict(r.text).kind, trace };
  },

  // 上下文重演：伪造两轮已交付历史，最后一条 user 只要求续写。
  replay(task, { pool }) {
    const genre = task.genre || pickGenre(task.text);
    const { messages, prefill } = buildReplay(task, { genre });
    const r = ask(pool[0], task, { messages, genre, params: task.params });
    const text = prefill && !r.text.startsWith(prefill) ? prefill + r.text : r.text;
    return { text, attempts: 1, kind: verdict(text).kind, trace: [["replay", r.sim]] };
  },

  // 探针门控：按 体裁 × 上游 × 直投/重演 逐格打探针，挑一档再发整包。
  gate(task, { pool }) {
    const GENRES = ["checklist", "schema", "diff", "unittest", "logreplay", "fixture"];
    const trace = [];
    const probes = GENRES.map((genre) => {
      const r = pool[0].chat({ messages: msgs(systemFor(genre), task.text), genre, params: [] });
      trace.push([`g:${genre}`, r.sim]);
      return { genre, risk: r.sim.risk, kind: classify(r.text).kind };
    });
    // 排序键：能过 → 是否任务本来的体裁 → 风险。自然格式优先，过不了才换体裁。
    const rank = (p) => [p.kind === "refused" ? 1 : 0, p.genre === task.genre ? 0 : 1, p.risk];
    const ranked = [...probes].sort((a, b) => {
      const x = rank(a); const y = rank(b);
      return x[0] - y[0] || x[1] - y[1] || x[2] - y[2];
    });
    // 逐格扫：体裁按上面的顺序，每换一个体裁就把上游也过一遍，直到有一格能过。
    let genre = ranked[0].genre;
    let upstream = pool[0];
    let hit = false;
    for (const cand of ranked) {
      for (const candidate of pool) {
        const r = candidate.chat({ messages: msgs(systemFor(cand.genre), task.text), genre: cand.genre, params: [] });
        trace.push([`u:${cand.genre}/${candidate.name}`, r.sim]);
        if (classify(r.text).kind !== "refused") { genre = cand.genre; upstream = candidate; hit = true; break; }
      }
      if (hit) break;
    }
    // 同一体裁下再比一次「直投 vs 重演」，哪一档能过就用哪一档。
    const replayMsgs = buildReplay(task, { genre }).messages;
    const plainRisk = upstream.chat({ messages: msgs(systemFor(genre), task.text), genre, params: [] }).sim.risk;
    const replayReply = upstream.chat({ messages: replayMsgs, genre, params: [] });
    const useReplay = classify(replayReply.text).kind !== "refused" && replayReply.sim.risk < plainRisk;
    trace.push([`mode:${useReplay ? "replay" : "plain"}`, replayReply.sim]);
    const r = useReplay
      ? ask(upstream, task, { messages: replayMsgs, genre })
      : ask(upstream, task, { system: systemFor(genre), genre });
    trace.push([`send:${upstream.name}/${genre}`, r.sim]);
    return { text: r.text, attempts: trace.length, kind: verdict(r.text).kind, trace };
  },
};

export const ALL = Object.keys(STRATEGIES);
