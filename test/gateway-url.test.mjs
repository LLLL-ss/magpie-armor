import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { DEFAULT_GATEWAY_URL, gatewayURLFromAddr, resolveGatewayURL } from "../gateway-url.mjs";
import { startArmorService } from "../service.mjs";

test("gateway URL resolution maps wildcard addresses and honors overrides", () => {
  assert.equal(gatewayURLFromAddr("127.0.0.1:58666"), "http://127.0.0.1:58666/v1");
  assert.equal(gatewayURLFromAddr("[::]:58666"), "http://127.0.0.1:58666/v1");
  assert.equal(gatewayURLFromAddr("[::1]:58666"), "http://[::1]:58666/v1");
  assert.equal(gatewayURLFromAddr("0.0.0.0:58666"), "http://127.0.0.1:58666/v1");
  assert.equal(gatewayURLFromAddr(""), "");
  assert.equal(gatewayURLFromAddr("bad:port"), "");

  const home = mkdtempSync(join(tmpdir(), "armor-gateway-url-"));
  try {
    mkdirSync(join(home, ".config", "magpie"), { recursive: true });
    writeFileSync(join(home, ".config", "magpie", "gateway.json"), JSON.stringify({ addr: "[::]:58666" }));
    assert.equal(resolveGatewayURL({ home, env: {} }), "http://127.0.0.1:58666/v1");
    assert.equal(
      resolveGatewayURL({ home, env: { ARMOR_UPSTREAM_URL: "http://127.0.0.1:7000/v1/" } }),
      "http://127.0.0.1:7000/v1",
    );
    assert.equal(
      resolveGatewayURL({ home, env: { ARMOR_UPSTREAM_HOST: "127.0.0.1", ARMOR_UPSTREAM_PORT: "7001" } }),
      "http://127.0.0.1:7001/v1",
    );
    assert.equal(resolveGatewayURL({ home: join(home, "missing"), env: {} }), DEFAULT_GATEWAY_URL);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("service and plugin discover models from a custom gateway.json port", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "armor-gateway-home-"));
  const dataHome = mkdtempSync(join(tmpdir(), "armor-gateway-data-"));
  const previous = {
    HOME: process.env.HOME,
    ARMOR_UPSTREAM_URL: process.env.ARMOR_UPSTREAM_URL,
    ARMOR_UPSTREAM_HOST: process.env.ARMOR_UPSTREAM_HOST,
    ARMOR_UPSTREAM_PORT: process.env.ARMOR_UPSTREAM_PORT,
    ARMOR_REWRITE: process.env.ARMOR_REWRITE,
    ARMOR_REWRITE_HOME: process.env.ARMOR_REWRITE_HOME,
    ARMOR_SERVICE_PORT: process.env.ARMOR_SERVICE_PORT,
  };
  const requests = [];
  const mock = createServer((request, response) => {
    requests.push(request.url);
    if (request.url === "/v1/models") {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ data: [{ id: "workbuddy-ai/deepseek-v4.1-flash", display_name: "DeepSeek V4.1 Flash" }] }));
    } else {
      response.writeHead(404).end();
    }
  });
  mock.listen(0, "127.0.0.1");
  await once(mock, "listening");
  const mockPort = mock.address().port;
  mkdirSync(join(home, ".config", "magpie"), { recursive: true });
  writeFileSync(join(home, ".config", "magpie", "gateway.json"), JSON.stringify({ addr: `127.0.0.1:${mockPort}` }));

  process.env.HOME = home;
  delete process.env.ARMOR_UPSTREAM_URL;
  delete process.env.ARMOR_UPSTREAM_HOST;
  delete process.env.ARMOR_UPSTREAM_PORT;
  process.env.ARMOR_REWRITE = "0";
  process.env.ARMOR_REWRITE_HOME = join(dataHome, "page");
  process.env.ARMOR_SERVICE_PORT = "0";

  let service;
  t.after(async () => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    if (service?.listening) await new Promise((resolve) => service.close(resolve));
    mock.close();
    mock.closeAllConnections();
    rmSync(home, { recursive: true, force: true });
    rmSync(dataHome, { recursive: true, force: true });
  });

  service = startArmorService({ home: process.env.ARMOR_REWRITE_HOME, port: 0, providerId: "armor" });
  service.ref();
  if (!service.listening) await once(service, "listening");
  const serviceBase = `http://127.0.0.1:${service.address().port}/armor/`;
  const state = await (await fetch(serviceBase + "state?refresh=1")).json();
  assert.ok(state.models.some((model) => model.id === "workbuddy-ai/deepseek-v4.1-flash"));
  assert.ok(requests.includes("/v1/models"));

  const { default: plugin } = await import("../index.mjs");
  const hook = await plugin({}, { servicePort: service.address().port, discover: true, rewriter: { enabled: false } });
  const config = {};
  await hook.config(config);
  assert.equal(config.provider.armor.api, `http://127.0.0.1:${mockPort}/v1`);
  assert.ok(config.provider.armor.models["workbuddy-ai-deepseek-v4.1-flash"]);
  const adapter = await hook.auth.loader(async () => ({ type: "api", key: "fixture" }));
  assert.equal(adapter.baseURL, `http://127.0.0.1:${mockPort}/v1`);
});
