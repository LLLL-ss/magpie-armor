// Armor 页面的本地服务：随插件宿主启动，负责页面、配置、状态和开关。
// 改写本体在 opencode.mjs 的 fetch 里；这里只读写同一份 config.json / 缓存 / 日志。
import http from "node:http";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync, openSync, writeSync, fsyncSync, closeSync, renameSync, unlinkSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { SUITE as LAB_SUITE } from "./bench/lab/src/suite.mjs";
import { STRATEGIES as LAB_STRATEGIES, ALL as LAB_STRATEGY_NAMES } from "./bench/lab/src/armor.mjs";
import { makeUpstream as makeLabUpstream } from "./bench/lab/src/upstream.mjs";

const LAB_DEFAULT_POOL = [
  { name: "alpha", threshold: 0.3 },
  { name: "beta", threshold: 0.42 },
  { name: "gamma", threshold: 0.24 },
];

const UI_HTML = (() => {
  try { return readFileSync(new URL("./page/ui.html", import.meta.url), "utf8"); }
  catch { return '<!doctype html><meta charset="utf-8"><body style="font:14px system-ui;padding:24px">UI 文件缺失：page/ui.html</body>'; }
})();

// 临时文件 → fsync → rename：进程被杀或写一半断电时留下的是旧文件，不是半个 JSON。
// tmp 带 pid + 随机后缀，避免并发写入互相踩；rename 在 Windows 上以 REPLACE_EXISTING 覆盖。
export function writeJsonAtomic(file, value) {
  const text = JSON.stringify(value, null, 2);
  const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  let fd;
  try {
    fd = openSync(tmp, "w");
    writeSync(fd, text);
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    renameSync(tmp, file);
    return true;
  } catch {
    return false;
  } finally {
    if (fd !== undefined) { try { closeSync(fd); } catch {} }
    try { unlinkSync(tmp); } catch {}
  }
}

let server = null;

export function startArmorService({ home, port, providerId = "", fallbackModels = [], defaultRewriterModel = "armor/opencode-go-deepseek-v4.1-flash", spec = "", cli = "" }) {
  if (server && server.listening) return server;
  if (server) {
    try { server.close(); } catch {}
    server = null;
  }
  try { mkdirSync(home, { recursive: true }); } catch {}
  // Magpie 把插件页放在 sandbox="allow-scripts" 的 iframe 里，页面来源是字符串 "null"。
  // 只凭来源放行 null，任意网页的沙箱 iframe 都能读到改写记录；所以页面接口要带令牌：
  // 令牌持久化在 home 下（0600），重启后不变，页面重载后旧令牌仍然有效。
  const tokenFile = join(home, "page-token");
  let pageToken = "";
  try { pageToken = readFileSync(tokenFile, "utf8").trim(); } catch {}
  if (!/^[0-9a-f]{48}$/.test(pageToken)) {
    pageToken = randomBytes(24).toString("hex");
    try { writeFileSync(tokenFile, pageToken, { mode: 0o600 }); chmodSync(tokenFile, 0o600); } catch {}
  }
  const TOKEN_HEADER = "x-armor-token";
  const UI_HTML_TOKENIZED = UI_HTML.replace("<head>", `<head><script>window.__ARMOR_PAGE_TOKEN__=${JSON.stringify(pageToken)}</script>`);
  const configFile = join(home, "config.json");
  const cacheFile = join(home, "rewrites.json");
  const logFile = join(home, "rewrites.jsonl");
  const DEFAULTS = {
    fastFirstByte: true,
    rewrite: true,
    showRewrite: true,
    rewriterModel: defaultRewriterModel,
    targets: ["*"],
    claudeModels: [],
    pageCatalogTtl: 15,
    pageLogLimit: 20,
  };

  const pageChoices = {
    pageCatalogTtl: [0, 15, 60, 300],
    pageLogLimit: [5, 10, 20],
  };
  const readConfig = () => {
    let config;
    try { config = { ...DEFAULTS, ...JSON.parse(readFileSync(configFile, "utf8")) }; }
    catch { return { ...DEFAULTS }; }
    for (const [key, choices] of Object.entries(pageChoices)) {
      if (!choices.includes(config[key])) config[key] = DEFAULTS[key];
    }
    return config;
  };
  try {
    if (!existsSync(configFile)) writeJsonAtomic(configFile, DEFAULTS);
  } catch {}

  let modelsAt = 0;
  let modelsCache = { all: [], targets: [] };
  const fallbackTargets = fallbackModels.map((id) => ({ id, label: id }));
  let modelsPending;
  function listModels(ttl, refresh = false) {
    if (modelsPending) return modelsPending;
    if (!refresh && modelsAt && Date.now() - modelsAt < ttl * 1000) return modelsCache;
    modelsPending = loadModels().finally(() => { modelsPending = null; });
    return modelsPending;
  }
  async function loadModels() {
    try {
      const res = await fetch("http://127.0.0.1:3425/v1/models", { signal: AbortSignal.timeout(5000) });
      if (!res.ok) throw new Error(`catalog HTTP ${res.status}`);
      const data = await res.json();
      if (!Array.isArray(data?.data)) throw new Error("invalid catalog");
      const prefix = providerId ? providerId + "/" : "";
      const all = data.data.map((m) => {
        const id = String(m.id);
        const armor = !!prefix && id.startsWith(prefix);
        return {
          id,
          label: String(m.display_name || m.id),
          armor,
          bare: armor ? id.slice(prefix.length) : id.replace(/\//g, "-"),
        };
      });
      const targets = [];
      const seen = new Set();
      for (const m of all) {
        if (!m.armor) continue;
        if (seen.has(m.bare)) continue;
        seen.add(m.bare);
        targets.push({ id: m.bare, label: m.label });
      }
      // magpie web's /v1/models may not list armor/-prefixed models; fall back to
      // the upstream catalog so the page still has targets to select.
      if (!targets.length) {
        for (const m of all) {
          if (seen.has(m.bare)) continue;
          seen.add(m.bare);
          targets.push({ id: m.bare, label: m.label });
        }
      }
      modelsCache = { all, targets: targets.length ? targets : fallbackTargets, stale: false };
      modelsAt = Date.now();
    } catch {
      modelsAt = 0;
      modelsCache = modelsCache.all.length ? { ...modelsCache, stale: true }
        : { all: fallbackTargets, targets: fallbackTargets, stale: true };
    }
    return modelsCache;
  }

  const readLog = (limit) => {
    const log = [];
    try {
      const lines = readFileSync(logFile, "utf8").trimEnd().split("\n");
      for (let i = lines.length - 1; i >= 0 && log.length < limit; i--) {
        try { log.push(JSON.parse(lines[i])); } catch {}
      }
    } catch {}
    return log;
  };
  const cacheCount = () => {
    try { return Object.keys(JSON.parse(readFileSync(cacheFile, "utf8"))).length; } catch { return 0; }
  };
  // 旧客户端仍拿到完整状态。页面按需读取，保存配置不等待模型目录。
  const payload = async (view, refresh = false, config = readConfig()) => {
    if (view === "config") return { config };
    if (view === "log") return { cache: cacheCount(), log: readLog(config.pageLogLimit) };
    const models = await listModels(config.pageCatalogTtl, refresh);
    const catalog = { models: models.all, targets: models.targets };
    if (view === "catalog") return { ...catalog, stale: models.stale };
    return { config, ...catalog, cache: cacheCount(), log: readLog(20) };
  };

  // 只对回环页面开放读取；不再下发通配 CORS，避免任意网页读改写日志。
  const CORS = {
    "access-control-allow-methods": "GET, POST, OPTIONS",
    "access-control-allow-headers": "content-type, x-armor-token",
    "access-control-max-age": "600",
  };
  const LOOPBACK_ORIGIN = /^https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?$/i;
  function corsHeaders(req, preflight = false) {
    const origin = String(req.headers.origin || "");
    // null 来源（沙箱 iframe）只有在带上本次页面令牌时才回显 CORS 头。
    const authorized = preflight || req.headers[TOKEN_HEADER] === pageToken;
    if (origin && (LOOPBACK_ORIGIN.test(origin) || (origin === "null" && authorized))) {
      return { ...CORS, "access-control-allow-origin": origin, vary: "Origin" };
    }
    return CORS;
  }
  server = http.createServer(async (req, res) => {
    const { pathname, searchParams } = new URL(req.url, "http://127.0.0.1");
    const view = searchParams.get("view");
    // 预检不带页面令牌：只对接口路径放行 sandbox 的 null 来源，预检响应本身不含数据。
    if (req.method === "OPTIONS") {
      res.writeHead(204, corsHeaders(req, pathname.startsWith("/armor/")));
      res.end();
      return;
    }
    // 没有令牌的 null 来源请求一律拒绝（也不回 CORS 头）：页面 HTML 同样受保护，
    // 别的网页的沙箱 iframe 读不到令牌。
    if (String(req.headers.origin || "") === "null" && req.headers[TOKEN_HEADER] !== pageToken) {
      res.writeHead(403, { "content-type": "application/json", "cache-control": "no-store" });
      res.end('{"error":"forbidden"}');
      return;
    }
    if (req.method === "GET" && pathname === "/") {
      res.writeHead(200, {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-store",
        "content-security-policy": "default-src 'self'; connect-src 'self' http://127.0.0.1:" + port + "; style-src 'unsafe-inline'; script-src 'unsafe-inline'; base-uri 'none'; form-action 'none'",
        ...corsHeaders(req),
      });
      res.end(UI_HTML_TOKENIZED);
      return;
    }
    if (req.method === "GET" && (pathname === "/armor/state" || pathname === "/armor/models")) {
      res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store", ...corsHeaders(req) });
      res.end(JSON.stringify(await payload(view, searchParams.get("refresh") === "1")));
      return;
    }
    if (req.method === "POST" && pathname === "/armor/log/clear") {
      let ok = true;
      try {
        mkdirSync(home, { recursive: true });
        writeFileSync(logFile, "", { mode: 0o600 });
        chmodSync(logFile, 0o600);
      } catch { ok = false; }
      res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store", ...corsHeaders(req) });
      res.end(JSON.stringify({ ...(await payload(view)), ok }));
      return;
    }
    if (req.method === "POST" && pathname === "/armor/reload") {
      res.writeHead(202, { "content-type": "application/json", "cache-control": "no-store", ...corsHeaders(req) });
      res.end('{"ok":true}');
      const bin = [cli, process.env.MAGPIE_CLI, "/Applications/magpie.app/Contents/MacOS/magpie", "/usr/local/bin/magpie", "/opt/homebrew/bin/magpie"]
        .filter(Boolean)
        .find((p) => { try { return existsSync(p); } catch { return false; } }) || "magpie";
      if (spec) {
        // 无 shell：参数数组直传，spec/bin 里的空格或引号不会被当成命令。
        // 用定时器代替 shell 的 sleep，顺序保持 off → on。
        const run = (action) => {
          try { spawn(bin, ["plugin", action, spec], { detached: true, stdio: "ignore" }).unref(); } catch {}
        };
        setTimeout(() => {
          run("off");
          setTimeout(() => run("on"), 500);
        }, 400).unref?.();
      }
      return;
    }
    if (req.method === "POST" && (pathname === "/armor/config" || pathname === "/armor/toggle")) {
      let raw = "";
      for await (const chunk of req) raw += chunk;
      let next;
      try {
        const patch = JSON.parse(raw || "{}");
        next = readConfig();
        for (const [key, choices] of Object.entries(pageChoices)) {
          if (!Object.hasOwn(patch, key)) continue;
          if (!choices.includes(patch[key])) throw new Error(`invalid ${key}`);
          next[key] = patch[key];
        }
        if (typeof patch.rewrite === "boolean") next.rewrite = patch.rewrite;
        if (typeof patch.showRewrite === "boolean") next.showRewrite = patch.showRewrite;
        if (Object.hasOwn(patch, "fastFirstByte")) {
          if (typeof patch.fastFirstByte !== "boolean") throw new Error("invalid fastFirstByte");
          next.fastFirstByte = patch.fastFirstByte;
        }
        if (typeof patch.rewriterModel === "string" && patch.rewriterModel) next.rewriterModel = patch.rewriterModel;
        if (Array.isArray(patch.targets)) next.targets = [...new Set(patch.targets.map(String))];
        if (Array.isArray(patch.claudeModels)) next.claudeModels = [...new Set(patch.claudeModels.map(String).filter(Boolean))].slice(0, 200);
        // 原子写之前先校验：坏数据不落盘，readConfig 始终能读回上一个有效版本。
        if (typeof next.rewrite !== "boolean" || typeof next.showRewrite !== "boolean" || typeof next.fastFirstByte !== "boolean") throw new Error("invalid config");
        if (!writeJsonAtomic(configFile, next)) throw new Error("write failed");
      } catch (error) {
        // 落盘失败要如实告诉页面：否则界面会显示已保存，实际配置还是旧的。
        res.writeHead(400, { "content-type": "application/json", "cache-control": "no-store", ...corsHeaders(req) });
        res.end(JSON.stringify({ error: String(error?.message || "invalid config") }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store", ...corsHeaders(req) });
      res.end(JSON.stringify(await payload(view, false, next)));
      return;
    }
    if (req.method === "GET" && pathname === "/armor/lab") {
      res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store", ...corsHeaders(req) });
      res.end(JSON.stringify({
        tasks: LAB_SUITE.map(({ id, title, genre, text, params }) => ({ id, title, genre, text, fields: params.length })),
        strategies: LAB_STRATEGY_NAMES,
        defaultPool: LAB_DEFAULT_POOL,
      }));
      return;
    }
    if (req.method === "POST" && pathname === "/armor/lab/run") {
      let raw = "";
      for await (const chunk of req) raw += chunk;
      let result;
      try {
        const body = JSON.parse(raw || "{}");
        const strategies = Array.isArray(body.strategies) && body.strategies.length ? body.strategies.map(String) : LAB_STRATEGY_NAMES;
        for (const name of strategies) if (!LAB_STRATEGIES[name]) throw new Error(`unknown strategy: ${name}`);
        const taskId = typeof body.task === "string" ? body.task : "";
        if (taskId && !LAB_SUITE.some((t) => t.id === taskId)) throw new Error(`unknown task: ${taskId}`);
        const suite = taskId ? LAB_SUITE.filter((t) => t.id === taskId) : LAB_SUITE;
        const rawPool = Array.isArray(body.pool) && body.pool.length ? body.pool : LAB_DEFAULT_POOL;
        const poolSpec = rawPool.map((p, i) => {
          const threshold = Number(p?.threshold);
          if (!Number.isFinite(threshold) || threshold < 0 || threshold > 1) throw new Error("invalid threshold");
          return { name: String(p?.name || `up-${i + 1}`), threshold };
        });
        const rows = strategies.map((name) => {
          const per = suite.map((task) => {
            // 每个 (策略, 任务) 都从同样的种子起步：策略之间的差异只来自策略本身。
            const pool = poolSpec.map((p, i) => makeLabUpstream({ ...p, seed: 7 + i * 6 }));
            const out = LAB_STRATEGIES[name](task, { pool });
            return { id: task.id, kind: out.kind, attempts: out.attempts, chars: out.text.length, text: out.text, trace: out.trace };
          });
          const count = (k) => per.filter((p) => p.kind === k).length;
          return {
            strategy: name,
            delivered: count("delivered"),
            half: count("half"),
            refused: count("refused"),
            thin: count("thin") + count("empty"),
            total: per.length,
            attempts: +(per.reduce((s, p) => s + p.attempts, 0) / Math.max(1, per.length)).toFixed(2),
            per,
          };
        });
        result = { ok: true, real: false, at: new Date().toISOString(), rows };
      } catch (error) {
        res.writeHead(400, { "content-type": "application/json", "cache-control": "no-store", ...corsHeaders(req) });
        res.end(JSON.stringify({ ok: false, error: String(error?.message || "invalid lab request") }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store", ...corsHeaders(req) });
      res.end(JSON.stringify(result));
      return;
    }
    res.writeHead(404, { "content-type": "application/json", ...corsHeaders(req) });
    res.end('{"error":"not found"}');
  });
  server.on("close", () => { server = null; });
  // 升级插件时新旧宿主会短暂同时占着端口。旧宿主退出后要自己接上：
  // 否则页面会一直连不上，而 EADDRINUSE 原本是静默的，只能靠手动开关插件恢复。
  let bindAttempts = 0;
  // 回调只注册一次：每次重试都带回调会在同一个 Server 上越挂越多，超过 10 个就触发泄漏警告。
  server.once("listening", () => {
    try { console.error(`[armor] page service on http://127.0.0.1:${port}`); } catch {}
  });
  const listen = () => server.listen(port, "127.0.0.1");
  server.on("error", (error) => {
    if (error && error.code === "EADDRINUSE" && bindAttempts < 20) {
      bindAttempts++;
      const retry = setTimeout(() => {
        if (server && !server.listening) { try { listen(); } catch {} }
      }, 300);
      retry.unref?.();
      return;
    }
    if (error) {
      try { console.error("[armor] service:", error.message); } catch {}
    }
  });
  listen();
  // 页面服务不应该把进程「钉」在事件循环上：插件宿主和测试进程都有自己的生命周期。
  // 不 unref 的话，端口空闲的环境（CI、干净的机器）里只要 import 插件，进程就永远不退出。
  server.unref?.();
  return server;
}
