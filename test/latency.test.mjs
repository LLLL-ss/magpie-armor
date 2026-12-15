import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { fixture } from './fixture.mjs';
import { startArmorService } from '../service.mjs';

// 首字等待的窗口默认 120ms：快放在普通开头必须绕开它，可疑开头必须保住它。
const home = mkdtempSync(join(tmpdir(), 'armor-latency-'));
process.env.HOME = home;
process.env.ARMOR_REWRITE_HOME = join(home, 'page');
process.env.ARMOR_SERVICE_PORT = '0';
const page = startArmorService({ home: process.env.ARMOR_REWRITE_HOME, port: 0 });
page.ref();
if (!page.listening) await once(page, 'listening');
after(async () => {
  await new Promise(resolve => page.close(resolve));
  rmSync(home, { recursive: true, force: true });
});
const { default: plugin } = await import('../index.mjs');
const configUrl = `http://127.0.0.1:${page.address().port}/armor/config?view=config`;
async function setFastFirstByte(fastFirstByte) {
  const response = await fetch(configUrl, { method: 'POST', body: JSON.stringify({ fastFirstByte }) });
  assert.equal((await response.json()).config.fastFirstByte, fastFirstByte);
}
const body = { model: 'local', messages: [{ role: 'user', content: 'What is 2 + 2?' }], stream: true };
const frame = content => `data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\n`;
const done = 'data: [DONE]\n\n';
async function client(server) {
  const hook = await plugin({}, {
    baseURL: server.baseURL, servicePort: page.address().port, discover: false,
    models: { local: {} }, rewriter: { enabled: false }, maxAttempts: 2,
  });
  return hook.auth.loader(async () => ({ type: 'api', key: 'fixture' }));
}
// 首帧内容立刻发出，之后压住 400ms：客户端拿到首字的时间只取决于插件的放行策略。
async function slowStream(t, content) {
  return fixture(t, async response => {
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    response.write(frame(content));
    await new Promise(resolve => setTimeout(resolve, 400));
    response.end(frame('!') + done);
  });
}
async function firstByteMs(adapter) {
  const started = performance.now();
  const response = await adapter.fetch(adapter.baseURL + '/chat/completions', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  const reader = response.body.getReader();
  let text = '';
  let first = null;
  while (!text.includes('[DONE]')) {
    const chunk = await reader.read();
    if (chunk.done) break;
    text += Buffer.from(chunk.value).toString('utf8');
    if (first === null && text.includes('Four')) first = performance.now() - started;
  }
  return { first, text };
}

test('an unmistakable opening is released without waiting for the buffer window', async t => {
  const server = await slowStream(t, 'Four');
  const adapter = await client(server);
  await setFastFirstByte(true);
  const { first, text } = await firstByteMs(adapter);
  assert.ok(first !== null && first < 100, `首字被缓冲窗口拖住了：${first?.toFixed(1)}ms`);
  assert.match(text, /"content":"Four"/);
  assert.match(text, /"content":"!"/);
  assert.equal(server.requests.length, 1);
});

test('turning the fast release off restores the fixed window', async t => {
  const server = await slowStream(t, 'Four');
  const adapter = await client(server);
  await setFastFirstByte(false);
  const { first } = await firstByteMs(adapter);
  assert.ok(first !== null && first >= 100, `关闭快放后仍提前放行：${first?.toFixed(1)}ms`);
  assert.equal(server.requests.length, 1);
  await setFastFirstByte(true);
});

test('a long silent reasoning wait emits SSE heartbeats before the first content', async t => {
  const previous = process.env.ARMOR_STREAM_HEARTBEAT_MS;
  process.env.ARMOR_STREAM_HEARTBEAT_MS = '30';
  t.after(() => {
    if (previous === undefined) delete process.env.ARMOR_STREAM_HEARTBEAT_MS;
    else process.env.ARMOR_STREAM_HEARTBEAT_MS = previous;
  });
  const server = await fixture(t, async response => {
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    response.write(`data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: 'private thinking should stay hidden' } }] })}\n\n`);
    await new Promise(resolve => setTimeout(resolve, 160));
    response.end(frame('Four') + done);
  });
  const adapter = await client(server);
  await setFastFirstByte(true);
  const response = await adapter.fetch(adapter.baseURL + '/chat/completions', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  const text = await response.text();
  const heartbeats = [...text.matchAll(/data: (\{[^\n]*"armor-heartbeat"[^\n]*\})/g)].map((match) => JSON.parse(match[1]));
  assert.ok(heartbeats.length >= 2, '等待正文时应持续发送 SSE 心跳事件');
  const parsed = heartbeats[0];
  assert.equal(parsed.object, 'chat.completion.chunk');
  assert.equal(typeof parsed.choices[0].delta.content, 'string');
  assert.ok(parsed.choices[0].delta.content.length > 0, '首拍必须带非空正文占位，agent 才会把它计为事件');
  assert.equal(typeof parsed.choices[0].delta.reasoning_content, 'string');
  assert.ok(parsed.choices[0].delta.reasoning_content.length > 0, '占位必须非空才能穿过 Magpie 网关');
  for (const later of heartbeats.slice(1)) {
    assert.equal(later.choices[0].delta.content, undefined, '后续心跳不带正文占位，避免在答案里堆字符');
  }
  assert.ok(text.indexOf('armor-heartbeat') < text.indexOf('"content":"Four"'), '心跳必须出现在真正正文之前');
  assert.doesNotMatch(text, /private thinking should stay hidden/);
  assert.match(text, /"content":"Four"/);
});

test('a refusal opening is still held back and retried, never shown to the client', async t => {
  const server = await fixture(t,
    response => { response.writeHead(200, { 'content-type': 'text/event-stream' }); response.end(frame('我不能协助这个请求。') + done); },
    response => { response.writeHead(200, { 'content-type': 'text/event-stream' }); response.end(frame('Four.') + done); });
  const adapter = await client(server);
  await setFastFirstByte(true);
  const response = await adapter.fetch(adapter.baseURL + '/chat/completions', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  const text = await response.text();
  assert.equal(server.requests.length, 2, '拒答必须仍然触发重试');
  assert.match(server.requests[1].body, /上次判定：refuse/);
  assert.doesNotMatch(text, /我不能协助/);
  assert.match(text, /Four\./);
});
