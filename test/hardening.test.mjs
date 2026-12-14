import assert from "node:assert/strict";
import { test } from "node:test";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { chmodSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.ARMOR_REWRITE = "0";
const { backoffDelay, retryAfterMs } = await import("../retry-policy.mjs");
const { writeJsonAtomic, startArmorService } = await import("../service.mjs");
const { default: ArmorPlugin } = await import("../index.mjs");
const { fixture, json } = await import("./fixture.mjs");

const completion = { choices: [{ message: { role: "assistant", content: "done" } }] };
const requestBody = {
  model: "fixture",
  messages: [
    { role: "system", content: "Reply concisely." },
    { role: "user", content: [{ type: "text", text: "What is the total?" }] },
  ],
  max_tokens: 5,
};

async function adapterFor(server, options = {}) {
  const hook = await ArmorPlugin({}, {
    baseURL: server.baseURL,
    models: { fixture: { name: "Fixture" } },
    minCompletion: 0,
    maxAttempts: 3,
    attemptTimeoutMs: 2000,
    discover: false,
    // 不设 injectPrompts:false —— 重试/流式兜底只在 Armor 处理路径里生效，
    // 逐字节透传路径刻意不做这些处理（由 transport.test.mjs 单独覆盖）。
    tools: false,
    rewriter: { enabled: false },
    ...options,
  });
  const config = {};
  await hook.config(config);
  return hook.auth.loader(async () => ({ type: "api", key: "k" }));
}

function post(adapter, body, stream = false) {
  return adapter.fetch(adapter.baseURL + "/chat/completions", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ ...body, stream }),
  });
}

// ---- 退避纯函数 ----

test("backoffDelay stays within full-jitter bounds and caps", () => {
  for (let attempt = 0; attempt < 8; attempt++) {
    const cap = Math.min(8000, 400 * (2 ** attempt));
    for (let i = 0; i < 50; i++) {
      const d = backoffDelay(attempt);
      assert.ok(d >= 0 && d < cap, `attempt ${attempt}: ${d} outside [0,${cap})`);
    }
  }
  assert.ok(backoffDelay(20) < 8001);
});

test("retryAfterMs parses delta-seconds, HTTP dates and rejects garbage", () => {
  assert.equal(retryAfterMs("2", 0), 2000);
  assert.equal(retryAfterMs("0", 0), 0);
  assert.equal(retryAfterMs("", 0), 0);
  assert.equal(retryAfterMs("not-a-date", 0), 0);
  const future = new Date(5000).toUTCString();
  assert.equal(retryAfterMs(future, 1000), 4000);
  assert.equal(retryAfterMs(new Date(0).toUTCString(), 1000), 0);
  assert.ok(retryAfterMs("99999", 0) <= 60000); // 封顶
});

// ---- 429 重试 ----

test("an HTTP 429 retries without injecting the repair prompt (Retry-After honoured)", async (t) => {
  const server = await fixture(t,
    json(429, { error: "slow down" }, { "retry-after": "0" }),
    json(200, completion),
  );
  const adapter = await adapterFor(server);
  const response = await post(adapter, requestBody);
  assert.equal(response.status, 200);
  const data = await response.json();
  assert.equal(data.choices[0].message.content.endsWith("done"), true);
  assert.equal(server.requests.length, 2);
  // 传输类失败原样重发：第二次请求体与第一次逐字节一致，且不注入纠偏词。
  assert.equal(server.requests[1].body, server.requests[0].body);
  assert.doesNotMatch(server.requests[1].body, /系统纠偏/);
});

// ---- 配置原子写 ----

test("writeJsonAtomic writes valid JSON, replaces atomically and leaves no temp files", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "armor-atomic-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "config.json");
  assert.equal(writeJsonAtomic(file, { rewrite: true, targets: ["*"] }), true);
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), { rewrite: true, targets: ["*"] });
  assert.equal(writeJsonAtomic(file, { rewrite: false, targets: ["a"] }), true);
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), { rewrite: false, targets: ["a"] });
  const leftovers = readdirSync(dir).filter((n) => n !== "config.json");
  assert.deepEqual(leftovers, []);
});

// ---- 页面服务：来源限制与写入失败 ----

test("the page service only lets loopback origins read, and reports write failures", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "armor-svc-"));
  const service = startArmorService({ home: dir, port: 0 });
  t.after(() => { service.close(); chmodSync(dir, 0o755); rmSync(dir, { recursive: true, force: true }); });
  if (!service.address()) await new Promise((resolve, reject) => { service.once("listening", resolve); service.once("error", reject); });
  const base = `http://127.0.0.1:${service.address().port}`;

  const loopback = await fetch(`${base}/armor/state`, { headers: { origin: "http://127.0.0.1:5173" } });
  assert.equal(loopback.headers.get("access-control-allow-origin"), "http://127.0.0.1:5173");
  for (const origin of ["https://evil.example", "null", "http://127.0.0.1.evil.example"]) {
    const res = await fetch(`${base}/armor/state`, { headers: { origin } });
    assert.equal(res.headers.get("access-control-allow-origin"), null, `${origin} 不应被允许读取`);
  }

  const bad = await fetch(`${base}/armor/config`, { method: "POST", headers: { "content-type": "application/json" }, body: "{not json" });
  assert.equal(bad.status, 400);
  const good = await fetch(`${base}/armor/config`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ showRewrite: false }) });
  assert.equal(good.status, 200);
  const file = join(dir, "config.json");
  assert.equal(JSON.parse(readFileSync(file, "utf8")).showRewrite, false);

  chmodSync(dir, 0o555);
  const denied = await fetch(`${base}/armor/config`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ showRewrite: true }) });
  assert.equal(denied.status, 400, "写入失败必须报错，不能让页面以为已保存");
  assert.equal(JSON.parse(readFileSync(file, "utf8")).showRewrite, false);
});

// ---- 进程生命周期 ----

test("importing the plugin does not keep the process alive", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "armor-exit-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const entry = new URL("../index.mjs", import.meta.url).href;
  const child = spawn(process.execPath, ["--input-type=module", "-e", `await import(${JSON.stringify(entry)});`], {
    env: { ...process.env, HOME: dir, ARMOR_REWRITE_HOME: dir, ARMOR_SERVICE_PORT: "39436" },
    stdio: "ignore",
  });
  const code = await new Promise((resolve) => {
    const timer = setTimeout(() => { child.kill("SIGKILL"); resolve("timeout"); }, 10000);
    child.on("exit", (value) => { clearTimeout(timer); resolve(value); });
  });
  assert.equal(code, 0, "端口空闲时 import 插件后进程必须能自己退出，否则 CI 的测试步骤会一直挂着");
});

// ---- 端口接管 ----

test("the page service takes over the port once the previous owner lets go", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "armor-takeover-"));
  const port = 39437;
  const holder = createServer();
  await new Promise((resolve, reject) => { holder.once("error", reject); holder.listen(port, "127.0.0.1", resolve); });
  const service = startArmorService({ home: dir, port });
  t.after(() => { service.close(); holder.close(); rmSync(dir, { recursive: true, force: true }); });
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.equal(service.listening, false, "端口被占时不应假装已启动");

  await new Promise((resolve) => holder.close(resolve));
  const deadline = Date.now() + 5000;
  while (!service.listening && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(service.listening, true, "旧宿主退出后必须自己接上端口");
  const res = await fetch(`http://127.0.0.1:${port}/armor/state`);
  assert.equal(res.status, 200);
});

// ---- 流式 [DONE] 兜底 ----

test("a stream with no upstream [DONE] still terminates with exactly one [DONE]", async (t) => {
  const body = 'data: {"choices":[{"delta":{"content":"done"}}]}\n\n';
  const server = await fixture(t, (response) => {
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.end(body);
  });
  const adapter = await adapterFor(server, { releaseBytes: 1 });
  const response = await post(adapter, requestBody, true);
  assert.equal(response.status, 200);
  const text = await response.text();
  assert.ok(text.includes('"content":"done"'));
  assert.equal((text.match(/\[DONE\]/g) || []).length, 1, "客户端应收到恰好一个 [DONE]");
});

test("an upstream [DONE] is not duplicated by the close guard", async (t) => {
  const body = 'data: {"choices":[{"delta":{"content":"done"}}]}\n\ndata: [DONE]\n\n';
  const server = await fixture(t, (response) => {
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.end(body);
  });
  const adapter = await adapterFor(server, { releaseBytes: 1 });
  const response = await post(adapter, requestBody, true);
  const text = await response.text();
  assert.equal((text.match(/\[DONE\]/g) || []).length, 1, "重复的 [DONE] 会让客户端提前断开");
});

test("a quota-exhausted 429 is surfaced at once instead of retried", async (t) => {
  const quota = json(429, { error: { code: "insufficient_quota", message: "Free usage limit reached" } }, { "retry-after": "0" });
  const server = await fixture(t, quota, quota, quota);
  const adapter = await adapterFor(server);
  const response = await post(adapter, requestBody);
  assert.equal(server.requests.length, 1, "额度耗尽时重试没有意义，还会挡住 Magpie 换账号");
  assert.equal(response.status, 429);
});

test("a 429 that asks to wait longer than 5s is handed back instead of blocking", async (t) => {
  const slow = json(429, { error: { code: "rate_limit_error" } }, { "retry-after": "30" });
  const server = await fixture(t, slow, json(200, completion));
  const adapter = await adapterFor(server);
  const response = await post(adapter, requestBody);
  assert.equal(server.requests.length, 1);
  assert.equal(response.status, 429);
});

test("content that mentions [DONE] still gets exactly one real terminator", async (t) => {
  const body = 'data: {"choices":[{"delta":{"content":"SSE 用 data: [DONE] 收尾"}}]}\n\n';
  const server = await fixture(t, (response) => {
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.end(body);
  });
  const adapter = await adapterFor(server, { releaseBytes: 1 });
  const response = await post(adapter, requestBody, true);
  const text = await response.text();
  assert.ok(text.includes("SSE 用 data: [DONE] 收尾"));
  assert.equal((text.match(/^data: \[DONE\]$/gm) || []).length, 1, "正文里的 [DONE] 不能顶替终止帧");
});
