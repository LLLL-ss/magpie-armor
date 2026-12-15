import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { startArmorService } from '../service.mjs';

async function page(t, catalog) {
  const home = mkdtempSync(join(tmpdir(), 'armor-page-'));
  const request = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', (url) => {
    assert.equal(url, 'http://127.0.0.1:3425/v1/models');
    return catalog();
  });
  const server = startArmorService({ home, port: 0, providerId: 'armor' });
  server.ref();
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    rmSync(home, { recursive: true, force: true });
  });
  if (!server.listening) await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}/armor/`;
  const get = async path => (await request(base + path)).json();
  const post = (patch, path = 'config?view=config') => request(base + path, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(patch)
  });
  return { home, get, post };
}

test('settings and activity stay independent of the model catalog', async t => {
  let calls = 0;
  const { home, get, post } = await page(t, () => { calls++; return Response.json({ data: [] }); });
  const file = join(home, 'config.json');
  writeFileSync(file, JSON.stringify({ showRewrite: false, custom: 'keep' }));
  writeFileSync(join(home, 'rewrites.jsonl'), Array.from({ length: 25 }, (_, id) => JSON.stringify({ id })).join('\n') + '\nbroken');
  writeFileSync(join(home, 'rewrites.json'), '{"a":1,"b":2}');
  const first = await get('state?view=config');
  assert.deepEqual(Object.keys(first), ['config']);
  assert.equal(first.config.pageCatalogTtl, 15);
  assert.equal(first.config.pageLogLimit, 20);
  assert.equal(first.config.fastFirstByte, true);
  assert.equal((await (await post({ fastFirstByte: false })).json()).config.fastFirstByte, false);
  assert.equal((await get('state?view=config')).config.fastFirstByte, false);
  assert.equal((await post({ fastFirstByte: true })).status, 200);
  for (const [pageCatalogTtl, pageLogLimit] of [[0, 5], [15, 20], [60, 10], [300, 5]]) {
    const result = await (await post({ pageCatalogTtl, pageLogLimit })).json();
    assert.deepEqual(result, { config: { ...first.config, pageCatalogTtl, pageLogLimit } });
    assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), result.config);
    const activity = await get('state?view=log');
    assert.deepEqual(activity, { cache: 2, log: Array.from({ length: pageLogLimit }, (_, i) => ({ id: 24 - i })) });
  }
  const saved = readFileSync(file, 'utf8');
  for (const patch of [{ fastFirstByte: 'yes' }, { pageCatalogTtl: -1 }, { pageLogLimit: 21, pageCatalogTtl: 0 }, { pageLogLimit: '5' }]) {
    assert.equal((await post(patch)).status, 400);
    assert.equal(readFileSync(file, 'utf8'), saved);
  }
  assert.deepEqual(await (await post({}, 'log/clear?view=log')).json(), { ok: true, cache: 2, log: [] });
  assert.equal(calls, 0);
});

test('catalog shares pending work, honors cache preferences and recovers after failure', async t => {
  let calls = 0, fail = false;
  let release, started;
  const gate = new Promise(resolve => { release = resolve; });
  const pending = new Promise(resolve => { started = resolve; });
  const { get, post } = await page(t, async () => {
    calls++;
    started();
    await gate;
    return fail ? Response.json({}, { status: 503 }) : Response.json({ data: [{ id: `group/item${calls}` }] });
  });
  const path = 'models?view=catalog';
  const a = get(path);
  await pending;
  const b = get(path);
  try {
    assert.equal((await post({ pageCatalogTtl: 60 })).status, 200);
    assert.equal((await get('state?view=config')).config.pageCatalogTtl, 60);
  } finally { release(); }
  const first = await a;
  assert.deepEqual(await b, first);
  assert.deepEqual(first.targets, [{ id: 'group-item1', label: 'group/item1' }]);
  assert.deepEqual(await get(path), first);
  assert.equal(calls, 1);
  fail = true;
  assert.deepEqual(await get(path + '&refresh=1'), { ...first, stale: true });
  fail = false;
  assert.equal((await get(path)).targets[0].id, 'group-item3');
  await post({ pageCatalogTtl: 0 });
  assert.equal((await get(path)).targets[0].id, 'group-item4');
  const full = await get('state');
  assert.equal(full.targets[0].id, 'group-item5');
  assert.deepEqual(Object.keys(full).sort(), ['cache', 'config', 'log', 'models', 'targets']);
});

test('lab workbench exposes tasks, strategies and deterministic runs', async t => {
  const { get, post } = await page(t, () => Response.json({ data: [] }));
  const html = readFileSync(new URL('../page/ui.html', import.meta.url), 'utf8');
  assert.match(html, /data-tab="lab"/);
  assert.match(html, /id="panel-lab"/);

  const lab = await get('lab');
  assert.ok(lab.tasks.length >= 8);
  assert.equal(lab.tasks.find(task => task.id === 'port-map').fields, 4);
  for (const name of ['raw', 'frame', 'reason', 'closedloop', 'chunk', 'incremental', 'router', 'replay', 'gate']) {
    assert.ok(lab.strategies.includes(name), `缺少策略 ${name}`);
  }
  assert.deepEqual(lab.defaultPool.map(p => p.name), ['alpha', 'beta', 'gamma']);

  const res = await post({ strategies: ['raw', 'frame'], task: 'port-map' }, 'lab/run');
  assert.equal(res.status, 200);
  const run = await res.json();
  assert.equal(run.ok, true);
  assert.equal(run.rows.length, 2);
  for (const row of run.rows) {
    assert.equal(row.total, 1);
    assert.equal(row.per.length, 1);
    assert.equal(row.per[0].id, 'port-map');
    assert.ok(Array.isArray(row.per[0].trace) && row.per[0].trace.length >= 1);
  }
  const again = await (await post({ strategies: ['frame'], task: 'port-map' }, 'lab/run')).json();
  assert.deepEqual(again.rows[0].per[0].trace, run.rows[1].per[0].trace);

  const badStrategy = await post({ strategies: ['nope'] }, 'lab/run');
  assert.equal(badStrategy.status, 400);
  assert.equal((await badStrategy.json()).ok, false);
  assert.equal((await post({ task: 'missing' }, 'lab/run')).status, 400);
  assert.equal((await post({ pool: [{ name: 'x', threshold: 2 }] }, 'lab/run')).status, 400);
});
