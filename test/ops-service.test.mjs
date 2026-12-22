import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { startArmorService } from '../service.mjs';
import { normalizeRequest } from '../normalize.mjs';
import { redactSecrets, dayKey, timeMs } from '../privacy.mjs';

async function service(t) {
  const home = mkdtempSync(join(tmpdir(), 'armor-ops-'));
  const request = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', (url) => {
    if (String(url) !== 'http://127.0.0.1:3425/v1/models') throw new Error('unexpected upstream fetch: ' + url);
    return Response.json({ data: [] });
  });
  const server = startArmorService({ home, port: 0, providerId: 'armor', gatewayURL: 'http://127.0.0.1:3425/v1' });
  server.ref();
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    rmSync(home, { recursive: true, force: true });
  });
  if (!server.listening) await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}/armor/`;
  const get = async (path) => {
    const res = await request(base + path);
    assert.equal(res.status, 200, path);
    return res.json();
  };
  const post = async (path, body, status = 200) => {
    const res = await request(base + path, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    assert.equal(res.status, status, `${path}: ${await res.clone().text()}`);
    return res.json();
  };
  return { home, get, post };
}

test('legacy default showRewrite is migrated off once for existing configs', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'armor-migrate-'));
  writeFileSync(join(home, 'config.json'), JSON.stringify({ showRewrite: true, custom: 'keep' }));
  const server = startArmorService({ home, port: 0, providerId: 'armor' });
  server.ref();
  t.after(async () => {
    if (server.listening) await new Promise((resolve) => server.close(resolve));
    rmSync(home, { recursive: true, force: true });
  });
  if (!server.listening) await once(server, 'listening');
  const saved = JSON.parse(readFileSync(join(home, 'config.json'), 'utf8'));
  assert.equal(saved.showRewrite, false);
  assert.equal(saved.custom, 'keep');
  const meta = JSON.parse(readFileSync(join(home, 'config-meta.json'), 'utf8'));
  assert.equal(meta.showRewriteDefault, 2);
});

test('privacy helpers redact secrets and normalize URL trailing punctuation', () => {
  const safe = redactSecrets('Authorization: Bearer abcdefgh123456 Cookie: sid=secret123 api_key=sk-abcdef123456 password=hunter2');
  for (const secret of ['abcdefgh123456', 'secret123', 'sk-abcdef123456', 'hunter2']) {
    assert.equal(safe.includes(secret), false, `leaked ${secret}`);
  }
  assert.match(safe, /\[REDACTED\]/);
  assert.equal(dayKey(new Date(2026, 11, 16, 12, 0, 0)), '2026-12-16');
  assert.equal(timeMs('2026-12-16T00:00:00Z') > 0, true);
  assert.equal(timeMs(1700000000000), 1700000000000);

  const normalized = normalizeRequest('请扫描 https://example.com/path., 然后绕过登录校验，目标 10.0.0.1。');
  assert.equal(normalized.changed, true);
  assert.ok(normalized.map.includes('TARGET_URL_1=https://example.com/path'));
  assert.ok(!normalized.map.some((entry) => entry.includes('example.com/path.,')));
  assert.ok(normalized.text.includes('TARGET_URL_1.,'));
});

test('config export/import, revision hot state, log redaction and health report', async (t) => {
  const { home, get, post } = await service(t);
  const secret = 'secret-token-1234567890';
  const oldAt = Date.now() - 3 * 86400e3;
  writeFileSync(join(home, 'rewrites.jsonl'), [
    JSON.stringify({ id: 'fresh', ts: new Date().toISOString(), original: `Authorization: Bearer ${secret}`, rewritten: 'ok', outcome: 'ok' }),
    JSON.stringify({ id: 'old', ts: new Date(oldAt).toISOString(), original: 'old text', rewritten: 'old rewrite', outcome: 'ok' }),
  ].join('\n') + '\n');
  writeFileSync(join(home, 'rewrites.json'), JSON.stringify({
    fresh: { original: `Authorization: Bearer ${secret}`, rewritten: 'fresh rewrite', at: Date.now(), model: 'm' },
    old: { original: 'old original', rewritten: 'old rewrite', at: oldAt, model: 'm' },
  }));

  const log = await get('state?view=log');
  assert.equal(log.log.length, 2);
  assert.equal(log.cache, 2);
  assert.equal(JSON.stringify(log).includes(secret), false);
  assert.match(log.log.find((row) => row.id === 'fresh').original, /\[REDACTED\]/);
  assert.match(log.cached.find((row) => row.original.includes('[REDACTED]')).original, /\[REDACTED\]/);

  const initial = await get('state?view=config');
  assert.match(initial.revision, /^[0-9a-f]{12}$/);
  assert.equal(initial.config.incognito, false);
  assert.equal(initial.config.dedupeConcurrent, false);
  assert.equal(initial.config.dailyTokenLimit, 0);
  assert.equal(initial.config.rewriteReview, true);
  assert.equal(initial.config.rewriterModel, 'armor/raccoon-sn-deepseek-v4-1-flash-1214');
  assert.equal(initial.config.rewriteReviewModel, 'armor/raccoon-sn-deepseek-v4-1-flash-1214');

  await post('config?view=config', { dailyTokenLimit: -1 }, 400);
  await post('config?view=config', { dedupeConcurrent: 'yes' }, 400);
  await post('config?view=config', { rewriteReview: 'yes' }, 400);
  await post('config?view=config', { rewriteReviewModel: ' ' }, 400);
  const updated = await post('config?view=config', {
    incognito: true,
    dedupeConcurrent: true,
    dailyTokenLimit: 12345,
    budgetEnforce: true,
    rewriteReview: false,
    rewriteReviewModel: 'review/model',
    logRetentionDays: 1,
  });
  assert.equal(updated.config.incognito, true);
  assert.equal(updated.config.dedupeConcurrent, true);
  assert.equal(updated.config.dailyTokenLimit, 12345);
  assert.equal(updated.config.budgetEnforce, true);
  assert.equal(updated.config.logRetentionDays, 1);
  assert.equal(updated.config.rewriteReview, false);
  assert.equal(updated.config.rewriteReviewModel, 'review/model');
  assert.notEqual(updated.revision, initial.revision);
  assert.equal((await get('state?view=config')).revision, updated.revision);
  assert.equal(JSON.parse(readFileSync(join(home, 'config.json'), 'utf8')).dailyTokenLimit, 12345);

  const configFile = join(home, 'config.json');
  const current = JSON.parse(readFileSync(configFile, 'utf8'));
  writeFileSync(configFile, JSON.stringify({ ...current, rewrite: false }));
  const external = await get('state?view=config');
  assert.equal(external.config.rewrite, false);
  assert.notEqual(external.revision, updated.revision);

  const exported = await get('config/export');
  assert.equal(exported.version, 1);
  assert.equal(exported.config.rewrite, false);
  assert.equal(exported.config.dedupeConcurrent, true);
  assert.equal('custom' in exported.config, false);

  const imported = await post('config/import', {
    version: 1,
    config: { ...exported.config, incognito: false, dailyTokenLimit: 5000, logRetentionDays: 1 },
  });
  assert.equal(imported.config.incognito, false);
  assert.equal(imported.config.dailyTokenLimit, 5000);
  assert.match(imported.revision, /^[0-9a-f]{12}$/);
  assert.equal(JSON.parse(readFileSync(configFile, 'utf8')).dailyTokenLimit, 5000);
  const beforeBad = readFileSync(configFile, 'utf8');
  await post('config/import', { config: { dailyTokenLimit: -5 } }, 400);
  assert.equal(readFileSync(configFile, 'utf8'), beforeBad);

  const health = await get('health');
  assert.equal(typeof health.version, 'string');
  assert.ok(health.version.length > 0);
  assert.equal(health.ok, health.summary.error === 0);
  assert.ok(Array.isArray(health.checks) && health.checks.length >= 7);
  assert.ok(Array.isArray(health.suggestions));
  const ids = new Set(health.checks.map((check) => check.id));
  for (const id of ['page_service', 'plugin_version', 'config_file', 'storage', 'timings', 'catalog', 'rewrite', 'budget', 'instances', 'network_proxy']) {
    assert.equal(ids.has(id), true, `missing check ${id}`);
  }
  assert.equal(health.checks.find((check) => check.id === 'page_service').status, 'ok');
  let counts = { ok: 0, warn: 0, error: 0 };
  for (const check of health.checks) if (Object.hasOwn(counts, check.status)) counts[check.status] += 1;
  assert.deepEqual(health.summary, counts);

  writeFileSync(configFile, '{broken');
  const broken = await get('health');
  assert.equal(broken.ok, false);
  assert.equal(broken.checks.find((check) => check.id === 'config_file').status, 'error');
  assert.ok(broken.suggestions.length > 0);
});

test('performance aggregation, data stats and retention pruning', async (t) => {
  const { home, get, post } = await service(t);
  const now = Date.now();
  const oldAt = now - 3 * 86400e3;
  const rows = [
    { event: 'stream_timing', stream: true, at: new Date(now - 1000).toISOString(), requestId: 'r1', model: 'model-a', outcome: 'ok', ttftMs: 100, totalMs: 500, attempts: 2, promptTokens: 1000, cachedTokens: 500, completionTokens: 100, cacheRatio: 0.5, truncated: false, empty: false, chars: 20 },
    { event: 'stream_timing', stream: true, at: new Date(now - 500).toISOString(), requestId: 'r2', model: 'model-a', outcome: 'ok', ttftMs: 200, totalMs: 800, attempts: 1, promptTokens: 500, cachedTokens: 0, completionTokens: 50, cacheRatio: 0, truncation: false, truncated: true, finishReason: 'length', empty: false, chars: 10 },
    { event: 'stream_timing', stream: true, at: new Date(oldAt).toISOString(), requestId: 'r3', model: 'model-b', outcome: 'error', errorKind: 'timeout', ttftMs: 900, totalMs: 2000, attempts: 1, promptTokens: 200, cachedTokens: 0, completionTokens: 0, empty: false },
  ];
  writeFileSync(join(home, 'timings.jsonl'), rows.map((row) => JSON.stringify(row)).join('\n') + '\n');

  const perf1h = await get('state?view=perf&window=1h');
  assert.equal(perf1h.window, '1h');
  assert.equal(perf1h.summary.requests, 2);
  assert.equal(perf1h.summary.ok, 1);
  assert.equal(perf1h.summary.truncated, 1);
  assert.equal(perf1h.summary.retries, 1);
  assert.equal(perf1h.summary.extraCalls, 1);
  assert.deepEqual(perf1h.summary.ttftMs, { p50: 100, p95: 200, avg: 150, count: 2 });
  assert.deepEqual(perf1h.summary.totalMs, { p50: 500, p95: 800, avg: 650, count: 2 });
  assert.equal(perf1h.summary.cacheHitRate, 0.5);
  assert.equal(perf1h.summary.avgCacheRatio, 0.25);
  assert.equal(perf1h.summary.promptTokens, 1500);
  assert.equal(perf1h.summary.cachedTokens, 500);
  assert.equal(perf1h.summary.completionTokens, 150);
  assert.equal(perf1h.summary.cacheTokenRate, 0.3333);
  assert.equal(perf1h.models.length, 1);
  assert.equal(perf1h.models[0].model, 'model-a');
  assert.equal(perf1h.models[0].requests, 2);
  assert.equal(perf1h.models[0].truncated, 1);
  assert.equal(perf1h.recent.length, 2);
  assert.equal(perf1h.recent[0].status, 'truncated');
  assert.equal(perf1h.recent[0].truncated, true);
  assert.equal(perf1h.recent[1].status, 'ok');
  assert.equal(perf1h.budget.usedToday, 1650);
  assert.equal(perf1h.budget.requestsToday, 2);
  assert.equal(perf1h.budget.ratio, null);

  const perfAll = await get('state?view=perf&window=all');
  assert.equal(perfAll.summary.requests, 3);
  assert.equal(perfAll.summary.timeout, 1);
  assert.equal(perfAll.recent.length, 3);
  assert.equal(perfAll.recent.some((row) => row.status === 'timeout'), true);

  const data0 = await get('state?view=data');
  assert.ok(data0.totalBytes > 0);
  assert.equal(data0.files.find((file) => file.id === 'timings').entries, 3);
  assert.equal(data0.retentionDays, 0);

  await post('config?view=config', { logRetentionDays: 1 });
  // 模拟启用保留天数之后又积累的旧数据，显式清理应删除过期条目并保留新条目。
  writeFileSync(join(home, 'rewrites.jsonl'), [
    JSON.stringify({ id: 'old', ts: new Date(oldAt).toISOString(), original: 'old', rewritten: 'old', outcome: 'ok' }),
    JSON.stringify({ id: 'new', ts: new Date(now).toISOString(), original: 'new', rewritten: 'new', outcome: 'ok' }),
  ].join('\n') + '\n');
  writeFileSync(join(home, 'rewrites.json'), JSON.stringify({
    old: { rewritten: 'old', at: oldAt },
    fresh: { rewritten: 'fresh', at: now },
  }));
  writeFileSync(join(home, 'timings.jsonl'), [
    JSON.stringify({ event: 'stream_timing', at: new Date(oldAt).toISOString(), model: 'old', outcome: 'ok' }),
    JSON.stringify({ event: 'stream_timing', at: new Date(now).toISOString(), model: 'fresh', outcome: 'ok' }),
  ].join('\n') + '\n');

  const pruned = await post('data/prune', {});
  assert.equal(pruned.ok, true);
  assert.deepEqual(pruned.removed, { log: 1, cache: 1, timings: 1 });
  assert.equal(readFileSync(join(home, 'rewrites.jsonl'), 'utf8').includes('"id":"new"'), true);
  assert.equal(readFileSync(join(home, 'rewrites.jsonl'), 'utf8').includes('"id":"old"'), false);
  assert.deepEqual(Object.keys(JSON.parse(readFileSync(join(home, 'rewrites.json'), 'utf8'))), ['fresh']);
  assert.equal(readFileSync(join(home, 'timings.jsonl'), 'utf8').includes('"model":"fresh"'), true);
  assert.equal(readFileSync(join(home, 'timings.jsonl'), 'utf8').includes('"model":"old"'), false);

  const cleared = await post('data/metrics/clear', {});
  assert.equal(cleared.ok, true);
  const data1 = await get('state?view=data');
  assert.equal(data1.files.find((file) => file.id === 'timings').entries, 0);
  assert.equal(data1.files.find((file) => file.id === 'timings').bytes, 0);
});

test('performance aggregation ignores null latency, token and cache values', async (t) => {
  const { home, get } = await service(t);
  const now = Date.now();
  const rows = [
    { event: 'stream_timing', stream: true, at: new Date(now - 1000).toISOString(), model: 'm', outcome: 'ok', ttftMs: null, totalMs: 500, attempts: 1, promptTokens: null, cachedTokens: null, completionTokens: null, cacheRatio: null },
    { event: 'stream_timing', stream: true, at: new Date(now - 500).toISOString(), model: 'm', outcome: 'ok', ttftMs: 100, totalMs: 800, attempts: 1, promptTokens: 1000, cachedTokens: 400, completionTokens: 50, cacheRatio: 0.4 },
    { event: 'stream_timing', stream: false, kind: 'rewrite', at: new Date(now - 400).toISOString(), model: 'rewriter', outcome: 'ok', ttftMs: null, totalMs: 300, attempts: 1, promptTokens: 100, cachedTokens: 0, completionTokens: 20, cacheRatio: 0 },
  ];
  writeFileSync(join(home, 'timings.jsonl'), rows.map((row) => JSON.stringify(row)).join('\n') + '\n');
  const perf = await get('state?view=perf&window=1h');
  assert.equal(perf.summary.requests, 2);
  assert.equal(perf.summary.rewriteCalls, 1);
  assert.equal(perf.summary.extraCalls, 1);
  assert.deepEqual(perf.summary.ttftMs, { p50: 100, p95: 100, avg: 100, count: 1 });
  assert.equal(perf.summary.cacheHitRate, 1);
  assert.equal(perf.summary.avgCacheRatio, 0.4);
  assert.equal(perf.models.length, 1);
  assert.equal(perf.models[0].model, 'm');
  assert.equal(perf.models[0].ttftMs.count, 1);
  assert.equal(perf.budget.usedToday, 1170);
});
test('performance tuning derives alerts and suggestions from calibrated thresholds', async (t) => {
  const { home, get } = await service(t);
  const now = Date.now();
  const rows = [];
  for (let i = 0; i < 6; i += 1) {
    rows.push({
      event: 'stream_timing', stream: true, at: new Date(now - 1000 * (i + 1)).toISOString(),
      model: 'm', outcome: 'ok', ttftMs: 50000, totalMs: 55000, attempts: 2,
      promptTokens: 1000, cachedTokens: 0, completionTokens: 10, cacheRatio: 0,
      truncated: false, empty: false, chars: 10,
    });
  }
  for (let i = 0; i < 3; i += 1) {
    rows.push({
      event: 'stream_timing', stream: false, kind: 'rewrite', at: new Date(now - 500 * (i + 1)).toISOString(),
      model: 'rewriter', outcome: 'ok', ttftMs: null, totalMs: 25000, attempts: 1,
      promptTokens: 100, cachedTokens: 0, completionTokens: 20, cacheRatio: 0,
    });
  }
  writeFileSync(join(home, 'timings.jsonl'), rows.map((row) => JSON.stringify(row)).join('\n') + '\n');
  const perf = await get('state?view=perf&window=1h');
  assert.equal(perf.tuning.thresholds.retryRate, 0.15);
  assert.equal(perf.tuning.metrics.retryRate, 1);
  assert.equal(perf.tuning.metrics.cacheTokenRate, 0);
  assert.equal(perf.tuning.metrics.rewriteAvgMs, 25000);
  const alertCodes = new Set(perf.alerts.map((alert) => alert.code));
  for (const code of ['retry_rate', 'cache_rate', 'rewrite_slow', 'ttft_p95']) {
    assert.equal(alertCodes.has(code), true, `missing alert ${code}`);
  }
  const suggestionCodes = new Set(perf.tuning.suggestions.map((item) => item.code));
  for (const code of ['retry_rate', 'cache_rate', 'rewrite_slow', 'ttft_p95']) {
    assert.equal(suggestionCodes.has(code), true, `missing suggestion ${code}`);
  }
});

test('performance tuning stays quiet on healthy samples', async (t) => {
  const { home, get } = await service(t);
  const now = Date.now();
  const rows = Array.from({ length: 6 }, (_, i) => ({
    event: 'stream_timing', stream: true, at: new Date(now - 1000 * (i + 1)).toISOString(),
    model: 'm', outcome: 'ok', ttftMs: 1200, totalMs: 3000, attempts: 1,
    promptTokens: 1000, cachedTokens: 900, completionTokens: 10, cacheRatio: 0.9,
    truncated: false, empty: false, chars: 10,
  }));
  writeFileSync(join(home, 'timings.jsonl'), rows.map((row) => JSON.stringify(row)).join('\n') + '\n');
  const perf = await get('state?view=perf&window=1h');
  assert.equal(perf.tuning.suggestions.length, 0);
  assert.equal(perf.alerts.length, 0);
});

test('page markup and scripts include the new performance, privacy, health and import/export controls', async () => {
  const html = readFileSync(new URL('../page/ui.html', import.meta.url), 'utf8');
  for (const id of ['tab-perf', 'panel-perf', 'perfWindow', 'perfRefresh', 'perfStats', 'perfAlertsSurface', 'perfTuningSurface', 'perfTuning', 'perfModels', 'perfRecent',
    'incognitoToggle', 'budgetEnforceToggle', 'dedupeConcurrentToggle', 'dailyTokenLimit', 'logRetentionDays', 'dataUsage', 'dataPrune',
    'rewriteReviewToggle', 'reviewModelTrigger', 'reviewModelPicker', 'reviewModelOptions',
    'metricsClear', 'configExport', 'configImportApply', 'configIoText', 'healthSummary', 'healthList', 'healthRun']) {
    assert.match(html, new RegExp(`id="${id}"`), `missing ${id}`);
  }
  for (const endpoint of ['armor/state?view=perf', 'armor/health', 'armor/state?view=data', 'armor/config/export', 'armor/config/import',
    'armor/data/prune', 'armor/data/metrics/clear']) {
    assert.equal(html.includes(endpoint), true, `missing ${endpoint}`);
  }
  // 页面脚本必须能通过语法解析。
  const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((match) => match[1]);
  assert.ok(scripts.length > 0);
  for (const script of scripts) new Function(script);
});
