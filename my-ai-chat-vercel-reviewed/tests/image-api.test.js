import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import {
  bytesToBase64, IMAGE_MODEL, imageSizeFromBytes, imageTypeFromBytes, MAX_IMAGE_BODY_BYTES, MAX_IMAGE_PROMPT_CHARS, MAX_SOURCE_IMAGE_BYTES,
} from '../shared/image.js';
import { handleImage, IMAGE_ERROR_TEXT, IMAGE_TIMEOUT_MS } from '../server/image.js';
import { samplePng } from './image-sample.js';

const TOKEN = 'oidc-token-sentinel';
const png = samplePng();
const post = (body, headers = {}, signal) => new Request('https://site.example/api/image', {
  method: 'POST', signal,
  headers: { 'Content-Type': 'application/json', Origin: 'https://site.example', 'x-vercel-oidc-token': TOKEN, ...headers },
  body: typeof body === 'string' ? body : JSON.stringify(body),
});
const gatewayOk = () => Response.json({ data: [{ b64_json: bytesToBase64(png) }] });
async function events(response) {
  return (await response.text()).split('\n\n').filter(Boolean).map(line => JSON.parse(line.slice(5)));
}
async function outcome(body, gateway, env = {}, options) {
  const calls = [];
  const response = await handleImage(post(body), env, async (url, init) => { calls.push({ url, init, body: JSON.parse(init.body) }); return gateway(init); }, options);
  return { calls, response, events: response.ok ? await events(response) : [], error: response.ok ? null : (await response.json()).error };
}

test('a new picture uses the fixed model and the project token, and streams the picture back', async () => {
  const result = await outcome({ prompt: ' 一只小羊 ' }, gatewayOk);
  assert.equal(result.calls.length, 1);
  assert.equal(result.calls[0].url, 'https://ai-gateway.vercel.sh/v1/images/generations');
  assert.equal(result.calls[0].init.headers.Authorization, `Bearer ${TOKEN}`);
  assert.deepEqual(result.calls[0].body, { model: IMAGE_MODEL, prompt: '一只小羊', n: 1, response_format: 'b64_json' });
  assert.deepEqual(result.events.map(event => event.type), ['start', 'image', 'done']);
  assert.deepEqual(result.events[1].image, { type: 'image/png', data: bytesToBase64(png) });
  assert.match(result.response.headers.get('content-type'), /text\/event-stream/);
  assert.doesNotMatch(JSON.stringify(result.events), /token-sentinel/);
});

test('an edit sends the earlier picture with the new request', async () => {
  const data = bytesToBase64(png);
  const { calls } = await outcome({ prompt: '去掉小羊的角', image: data }, gatewayOk);
  assert.equal(calls[0].url, 'https://ai-gateway.vercel.sh/v1/images/edits');
  assert.equal(calls[0].body.model, IMAGE_MODEL);
  assert.deepEqual(calls[0].body.images, [{ image_url: `data:image/png;base64,${data}` }]);
  assert.match(calls[0].body.prompt, /Request: 去掉小羊的角$/);
});

test('callers cannot choose a model, size, count or endpoint, and bad input never reaches the gateway', async () => {
  const cases = [
    [{ prompt: 'x', model: 'other/model' }, 400, 'INVALID_REQUEST'], [{ prompt: 'x', n: 10 }, 400, 'INVALID_REQUEST'],
    [{ prompt: '  ' }, 400, 'INVALID_REQUEST'], [{}, 400, 'INVALID_REQUEST'], [[], 400, 'INVALID_REQUEST'], ['{', 400, 'INVALID_REQUEST'],
    [{ prompt: 'x', image: 'not base64!' }, 400, 'INVALID_REQUEST'], [{ prompt: 'x', image: 42 }, 400, 'INVALID_REQUEST'],
    [{ prompt: 'x', image: 'https://example.com/a.png' }, 400, 'INVALID_REQUEST'],
    [{ prompt: 'x', image: bytesToBase64(new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"/>')) }, 400, 'INVALID_REQUEST'],
    [{ prompt: 'x'.repeat(MAX_IMAGE_PROMPT_CHARS + 1) }, 400, 'PROMPT_LIMIT'],
    ['x'.repeat(MAX_IMAGE_BODY_BYTES + 1), 413, 'IMAGE_TOO_LARGE'],
  ];
  for (const [body, status, code] of cases) {
    const result = await outcome(body, gatewayOk);
    assert.equal(result.response.status, status, JSON.stringify(body).slice(0, 60));
    assert.equal(result.error.code, code);
    assert.equal(result.calls.length, 0);
  }
  assert.equal((await handleImage(post({ prompt: 'x' }, { Origin: 'https://other.example' }), {}, gatewayOk)).status, 403);
  assert.equal((await handleImage(post({ prompt: 'x' }, { 'sec-fetch-site': 'cross-site' }), {}, gatewayOk)).status, 403);
  assert.equal((await handleImage(new Request('https://site.example/api/image'), {}, gatewayOk)).status, 405);
});

test('the largest source picture still fits in one request', () => {
  const body = JSON.stringify({ prompt: '图'.repeat(MAX_IMAGE_PROMPT_CHARS), image: bytesToBase64(new Uint8Array(MAX_SOURCE_IMAGE_BYTES)) });
  assert.ok(Buffer.byteLength(body) <= MAX_IMAGE_BODY_BYTES);
  assert.ok(MAX_IMAGE_BODY_BYTES < 4_500_000);
});

test('a missing token is reported without calling the gateway', async () => {
  let called = false;
  const response = await handleImage(post({ prompt: 'x' }, { 'x-vercel-oidc-token': '' }), {}, async () => { called = true; return gatewayOk(); });
  assert.equal(response.status, 503);
  assert.equal((await response.json()).error.code, 'GATEWAY_AUTH');
  assert.equal(called, false);
});

test('each gateway failure becomes its own message, is never retried and never leaks upstream text', async () => {
  const quiet = console.error; console.error = () => {};
  try {
    const cases = [
      [402, { type: 'insufficient_funds', message: 'upstream-detail' }, 'NO_CREDITS'],
      [402, { type: 'quota_for_entity_exceeded', message: 'upstream-detail' }, 'BUDGET_REACHED'],
      [401, { type: 'authentication_error' }, 'GATEWAY_AUTH'], [403, { type: 'forbidden' }, 'GATEWAY_AUTH'],
      [404, { type: 'model_not_found' }, 'MODEL_UNAVAILABLE'], [429, { type: 'rate_limit_exceeded' }, 'RATE_LIMIT'],
      [400, { message: 'Blocked by the safety system upstream-detail' }, 'REFUSED'], [400, { message: 'bad size' }, 'NOT_ACCEPTED'],
      [504, {}, 'TIMEOUT'], [500, {}, 'SERVER_ERROR'],
    ];
    for (const [status, error, code] of cases) {
      const { calls, events: list } = await outcome({ prompt: 'x' }, () => Response.json({ error }, { status }));
      assert.equal(calls.length, 1);
      assert.deepEqual(list.at(-1), { type: 'error', code, message: IMAGE_ERROR_TEXT[code] });
      assert.doesNotMatch(JSON.stringify(list), /upstream-detail/);
    }
    assert.equal((await outcome({ prompt: 'x' }, () => Response.json({ data: [] }))).events.at(-1).code, 'REFUSED');
    assert.equal((await outcome({ prompt: 'x' }, () => { throw new TypeError('fetch failed'); })).events.at(-1).code, 'NETWORK_ERROR');
  } finally { console.error = quiet; }
});

const hang = init => new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true }));

test('a slow picture keeps the connection alive, then times out with a clear message', async () => {
  const { events: list } = await outcome({ prompt: 'x' }, hang, {}, { timeoutMs: 60, heartbeatMs: 10 });
  assert.ok(list.filter(event => event.type === 'wait').length >= 2);
  assert.equal(list.at(-1).code, 'TIMEOUT');
  const config = JSON.parse(await readFile(new URL('../vercel.json', import.meta.url), 'utf8')).functions['api/image.js'];
  assert.ok(IMAGE_TIMEOUT_MS < config.maxDuration * 1000);
  assert.equal(config.supportsCancellation, true);
});

test('stopping in the browser cancels the gateway request', async () => {
  const stop = new AbortController(); let gatewaySignal;
  const response = await handleImage(post({ prompt: 'x' }, {}, stop.signal), {}, async (_, init) => { gatewaySignal = init.signal; return hang(init); });
  const reader = response.body.getReader(); await reader.read();
  stop.abort();
  assert.equal(gatewaySignal.aborted, true);
  await reader.cancel().catch(() => {});
});

test('type and size come from the picture bytes', () => {
  assert.equal(imageTypeFromBytes(png), 'image/png');
  assert.deepEqual(imageSizeFromBytes(samplePng(1, 1536, 1024)), { width: 1536, height: 1024 });
  const jpeg = new Uint8Array([0xFF, 0xD8, 0xFF, 0xE0, 0, 4, 0, 0, 0xFF, 0xC0, 0, 17, 8, 4, 0, 6, 0, 3, 0, 0, 0, 0]);
  assert.deepEqual(imageSizeFromBytes(jpeg), { width: 1536, height: 1024 });
  const webp = (kind, body) => new Uint8Array([...Buffer.from('RIFF\0\0\0\0WEBP' + kind, 'latin1'), 0, 0, 0, 0, ...body]);
  assert.deepEqual(imageSizeFromBytes(webp('VP8X', [0, 0, 0, 0, 0xFF, 5, 0, 0xFF, 3, 0])), { width: 1536, height: 1024 });
  assert.deepEqual(imageSizeFromBytes(webp('VP8 ', [0, 0, 0, 0x9D, 1, 0x2A, 0, 6, 0, 4])), { width: 1536, height: 1024 });
  const bits = (1535 | (1023 << 14)) >>> 0;
  assert.deepEqual(imageSizeFromBytes(webp('VP8L', [0x2F, bits & 255, (bits >>> 8) & 255, (bits >>> 16) & 255, bits >>> 24, 0, 0, 0, 0, 0])), { width: 1536, height: 1024 });
  assert.equal(imageSizeFromBytes(new Uint8Array(40)), null);
});
