import { readFileSync } from "node:fs";
import { join } from "node:path";

export const DEFAULT_GATEWAY_URL = "http://127.0.0.1:3425/v1";

function formatHost(value) {
  const host = String(value || "").trim();
  if (!host || host === "0.0.0.0" || host === "::" || host === "[::]" || host === "[::0]") return "127.0.0.1";
  return host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
}

export function gatewayURLFromAddr(addr) {
  const raw = String(addr || "").trim();
  if (!raw) return "";
  const source = /^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `http://${raw}`;
  let parsed;
  try { parsed = new URL(source); } catch { return ""; }
  if (!["http:", "https:"].includes(parsed.protocol) || !parsed.hostname) return "";
  const path = parsed.pathname && parsed.pathname !== "/" ? parsed.pathname.replace(/\/+$/, "") : "/v1";
  const port = parsed.port ? `:${parsed.port}` : "";
  return `${parsed.protocol}//${formatHost(parsed.hostname)}${port}${path}`;
}

export function gatewayURLFromFile(home = process.env.HOME) {
  if (!home) return "";
  try {
    const payload = JSON.parse(readFileSync(join(home, ".config", "magpie", "gateway.json"), "utf8"));
    return gatewayURLFromAddr(payload?.addr);
  } catch {
    return "";
  }
}

export function resolveGatewayURL({ home = process.env.HOME, env = process.env } = {}) {
  const explicit = String(env.ARMOR_UPSTREAM_URL || "").trim();
  if (explicit) return explicit.replace(/\/+$/, "");
  if (env.ARMOR_UPSTREAM_HOST || env.ARMOR_UPSTREAM_PORT) {
    const host = formatHost(env.ARMOR_UPSTREAM_HOST || "127.0.0.1");
    const port = String(env.ARMOR_UPSTREAM_PORT || "3425").trim();
    return `http://${host}:${port}/v1`;
  }
  return gatewayURLFromFile(home) || DEFAULT_GATEWAY_URL;
}

export function normalizeGatewayURL(value, fallback = DEFAULT_GATEWAY_URL) {
  const raw = String(value || "").trim().replace(/\/+$/, "");
  if (!raw) return fallback;
  try {
    const parsed = new URL(raw);
    if (!["http:", "https:"].includes(parsed.protocol) || parsed.username || parsed.password || parsed.search || parsed.hash) return fallback;
    return raw;
  } catch {
    return fallback;
  }
}
