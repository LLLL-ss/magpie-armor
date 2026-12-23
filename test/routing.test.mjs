import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fixture, json } from './fixture.mjs';
process.env.ARMOR_REWRITE = '0';
process.env.ARMOR_SEMA_AUTO = '0';
process.env.ARMOR_PIN = 'agy-app/claude-test=missing/model';
const { default: ArmorPlugin } = await import('../index.mjs');

test('message text and unavailable overrides leave the chosen model intact', async t => {
  const ids = ['agy-app/gemini-4-hydrogen', 'agy-app/claude-test', 'codex/gpt-6.3-astra', 'opendesign/deepseek-v4.1-flash'];
  const cases = [...ids, ids[0]];
  const server = await fixture(t, json(200, { data: ids.map(id => ({ id })) }),
    ...cases.map(() => json(200, { choices: [{ message: { role: 'assistant', content: 'The document is ready for review.' } }] })));
  const hook = await ArmorPlugin({}, { baseURL: server.baseURL, maxAttempts: 1, minCompletion: 20 });
  await hook.config({});
  const adapter = await hook.auth.loader(async () => ({ type: 'api', key: 'fixture' }));
  await Promise.all(cases.map(async (id, i) => {
    const response = await adapter.fetch(adapter.baseURL + '/chat/completions', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'armor/' + id.replaceAll('/', '-'), stream: false,
        messages: [{ role: 'user', content: `扫描文档的第 ${i} 页` }]
      }),
    });
    assert.equal(response.status, 200);
  }));
  const actual = server.requests.slice(1).map(r => JSON.parse(r.body));
  assert.deepEqual(actual.map(r => r.model).sort(), cases.sort());
  for (const r of server.requests.slice(1)) assert.equal(r.headers['x-armor-pin'], undefined);
});
