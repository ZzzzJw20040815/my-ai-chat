import test from 'node:test';
import assert from 'node:assert/strict';
import api from '../api/chat.js';
import { handleModels, resetServerCatalogForTests, curatedCatalog } from '../server/model-catalog.js';
import { resetVertexAuthForTests } from '../server/vertex-auth.js';
import { validateGenerationSettings } from '../server/chat.js';
import { MAX_OUTPUT_TOKENS_LIMIT } from '../shared/settings.js';
import {
  CURATED_MODELS, DEFAULT_MODEL, mergeModelCatalog, modelMetadata, normalizeDiscoveredModel,
} from '../shared/models.js';
import { createModelCatalog } from '../ui/model-catalog.js';

const MODEL = 'gemini-helium';
const LEVELS = ['minimal', 'low', 'medium', 'high', 'xhigh'];
const GEMINI_KEY = 'gemini-key-sentinel';
const ACCESS = 'access-token-sentinel';
const SECRET = 'refresh-token-sentinel';
const CREDENTIALS = {
  type: 'authorized_user', client_id: 'client-id-sentinel', client_secret: 'client-secret-sentinel', refresh_token: SECRET,
};

function withSentinels(t, location = 'global') {
  const previous = {
    GEMINI_API_KEY: process.env.GEMINI_API_KEY,
    VERTEX_PROJECT_ID: process.env.VERTEX_PROJECT_ID,
    VERTEX_LOCATION: process.env.VERTEX_LOCATION,
    GOOGLE_CREDENTIALS_JSON: process.env.GOOGLE_CREDENTIALS_JSON,
  };
  process.env.GEMINI_API_KEY = GEMINI_KEY;
  process.env.VERTEX_PROJECT_ID = 'vertex-proj';
  process.env.VERTEX_LOCATION = location;
  process.env.GOOGLE_CREDENTIALS_JSON = JSON.stringify(CREDENTIALS);
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
}

function installFetch(t) {
  resetVertexAuthForTests();
  resetServerCatalogForTests();
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (input, init = {}) => {
    const request = new Request(input, init);
    const url = request.url;
    const allowed = url.startsWith('https://generativelanguage.googleapis.com/')
      || url.startsWith('https://oauth2.googleapis.com/token')
      || url.startsWith('https://aiplatform.googleapis.com/');
    if (!allowed) throw new Error(`blocked egress ${url}`);
    const record = {
      url,
      apiKey: request.headers.get('x-goog-api-key'),
      authorization: request.headers.get('authorization'),
      project: request.headers.get('x-goog-user-project'),
      body: request.headers.get('content-type')?.includes('json') ? await request.json() : null,
    };
    calls.push(record);
    if (url.startsWith('https://oauth2.googleapis.com/token')) {
      return Response.json({ access_token: ACCESS, expires_in: 3600 });
    }
    return new Response(new ReadableStream({ start(controller) {
      controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify({
        candidates: [{ finishReason: 'STOP', content: { role: 'model', parts: [{ text: 'ok' }] } }],
      })}\n\n`));
      controller.close();
    } }), { headers: { 'Content-Type': 'text/event-stream' } });
  });
  return calls;
}

function post(body) {
  return api.fetch(new Request('https://site.example/api/chat', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: 'https://site.example' },
    body: JSON.stringify({
      model: MODEL,
      messages: [{ id: 'u1', role: 'user', content: 'hello', status: 'complete' }],
      ...body,
    }),
  }));
}

function modelCall(calls) {
  return calls.filter(call => !call.url.includes('oauth2.googleapis.com')).at(-1);
}

function memoryStorage() {
  const values = new Map();
  return {
    getItem: key => values.get(key) ?? null,
    setItem: (key, value) => values.set(key, String(value)),
  };
}

test('Gemini Helium is one curated model and a discovered copy does not replace it', () => {
  const model = modelMetadata(MODEL);
  assert.equal(DEFAULT_MODEL, 'gemini-3.1-pro-preview');
  assert.equal(model.name, 'Gemini Helium');
  assert.equal(model.id, 'gemini-helium');
  assert.equal(model.stage, 'stable');
  assert.equal(model.source, 'curated');
  assert.deepEqual(model.capabilities.thinkingLevels, LEVELS);
  assert.equal(model.capabilities.samplingOverrides, false);
  assert.equal(model.capabilities.outputTokenLimit, 65536);
  assert.equal(MAX_OUTPUT_TOKENS_LIMIT, 65536);
  assert.equal(CURATED_MODELS.filter(item => item.id === MODEL).length, 1);
  assert.equal(curatedCatalog().some(item => item.id === MODEL), true);
  const discovered = normalizeDiscoveredModel({
    id: MODEL, name: 'Gemini Helium', description: 'discovered copy', stage: 'stable', source: 'discovered',
    capabilities: { thinking: true, thinkingLevels: ['low'], outputTokenLimit: 1048576 },
  });
  const merged = mergeModelCatalog([discovered]);
  const matches = merged.filter(item => item.id === MODEL);
  assert.equal(matches.length, 1);
  assert.equal(matches[0].source, 'curated');
  assert.deepEqual(matches[0].capabilities.thinkingLevels, LEVELS);
  assert.equal(matches[0].capabilities.outputTokenLimit, 65536);
});

test('Vertex model list stays curated and still offers Gemini Helium with its thinking levels', async () => {
  resetServerCatalogForTests();
  let listed = 0;
  const response = await handleModels(new Request('https://site.example/api/models?channel=vertex', {
    headers: { Origin: 'https://site.example' },
  }), {}, { listModels: async () => { listed += 1; return [{ name: 'models/gemini-helium' }]; } });
  const payload = await response.json();
  assert.equal(response.status, 200);
  assert.deepEqual(payload.models, []);
  assert.equal(payload.catalog, 'curated');
  assert.equal(listed, 0);
  const catalog = createModelCatalog({
    storage: memoryStorage(),
    fetcher: async url => {
      assert.equal(url, '/api/models?channel=vertex');
      return Response.json(payload);
    },
  });
  assert.equal(catalog.setChannel('vertex'), true);
  const models = await catalog.refresh();
  const helium = models.filter(model => model.id === MODEL);
  assert.equal(helium.length, 1);
  assert.equal(helium[0].name, 'Gemini Helium');
  assert.equal(helium[0].source, 'curated');
  assert.deepEqual(helium[0].capabilities.thinkingLevels, LEVELS);
  const studio = createModelCatalog({
    storage: memoryStorage(),
    fetcher: async url => {
      assert.equal(url, '/api/models?refresh=1');
      return Response.json({
        models: [{
          id: MODEL, name: 'Gemini Helium', description: 'discovered copy', stage: 'stable', source: 'discovered',
          capabilities: { thinking: true, outputTokenLimit: 1048576 },
        }],
        syncedAt: new Date().toISOString(),
      });
    },
  });
  await studio.refresh({ force: true });
  const studioMatches = studio.models.filter(model => model.id === MODEL);
  assert.equal(studioMatches.length, 1);
  assert.equal(studioMatches[0].source, 'curated');
  assert.deepEqual(studioMatches[0].capabilities.thinkingLevels, LEVELS);
});

test('Helium thinking levels stay on Helium and are rejected by models that do not support them', () => {
  for (const level of LEVELS) {
    assert.deepEqual(validateGenerationSettings({ thinkingLevel: level }, MODEL), {
      thinkingConfig: { thinkingLevel: level.toUpperCase() },
    });
  }
  assert.deepEqual(validateGenerationSettings({ thinkingLevel: 'default' }, MODEL), {});
  assert.equal(JSON.stringify(validateGenerationSettings({ thinkingLevel: 'minimal' }, MODEL)).includes('thinkingBudget'), false);
  for (const id of ['gemini-4-neon', 'gemini-4-hydrogen', 'gemini-4-carbon', 'gemini-4-argon']) {
    assert.throws(() => validateGenerationSettings({ thinkingLevel: 'minimal' }, id), /INVALID_REQUEST/);
  }
  for (const id of ['gemini-4-carbon', 'gemini-4-argon']) {
    assert.throws(() => validateGenerationSettings({ thinkingLevel: 'xhigh' }, id), /INVALID_REQUEST/);
  }
  assert.deepEqual(validateGenerationSettings({ thinkingLevel: 'xhigh' }, 'gemini-4-neon'), {
    thinkingConfig: { thinkingLevel: 'XHIGH' },
  });
});

test('Helium requests use the publisher model ID and only supported thinking levels', async t => {
  withSentinels(t);
  const calls = installFetch(t);
  for (const channel of ['ai-studio', 'vertex']) {
    for (const [settings, thinking, tools] of [
      [{ thinkingLevel: 'minimal', webSearch: 'on' }, 'MINIMAL', [{ googleSearch: {} }]],
      [{ thinkingLevel: 'xhigh', webSearch: 'off' }, 'XHIGH', undefined],
      [{ thinkingLevel: 'high', webSearch: 'on' }, 'HIGH', [{ googleSearch: {} }]],
      [{ thinkingLevel: 'default', webSearch: 'on' }, undefined, [{ googleSearch: {} }]],
      [{ thinkingLevel: 'low', webSearch: 'on', story: true }, 'LOW', undefined],
    ]) {
      const before = calls.length;
      const response = await post({
        apiChannel: channel,
        settings: { thinkingLevel: settings.thinkingLevel, webSearch: settings.webSearch },
        ...(settings.story ? { storyRuntime: { mode: 'writing', stability: 'balanced' } } : {}),
      });
      assert.equal(response.status, 200, `${channel} ${settings.thinkingLevel} ${settings.webSearch}`);
      await response.text();
      const call = modelCall(calls.slice(before));
      if (channel === 'vertex') {
        assert.equal(call.url, 'https://aiplatform.googleapis.com/v1beta1/projects/vertex-proj/locations/global/publishers/google/models/gemini-helium:streamGenerateContent?alt=sse');
        assert.equal(call.authorization, `Bearer ${ACCESS}`);
        assert.equal(call.project, 'vertex-proj');
        assert.equal(call.apiKey, null);
      } else {
        assert.match(call.url, /^https:\/\/generativelanguage\.googleapis\.com\/v1beta\/models\/gemini-helium:streamGenerateContent/);
        assert.equal(call.apiKey, GEMINI_KEY);
        assert.equal(call.authorization, null);
      }
      assert.equal(call.body.generationConfig?.thinkingConfig?.thinkingLevel, thinking);
      assert.equal(JSON.stringify(call.body).includes('thinkingBudget'), false);
      assert.equal(JSON.stringify(call.body).includes('thinking_budget'), false);
      if (tools) assert.deepEqual(call.body.tools, tools);
      else assert.equal(call.body.tools, undefined);
    }
    for (const settings of [
      { thinkingLevel: 'none' },
      { maxOutputTokens: 65537 },
      { samplingOverrides: { enabled: true, temperature: 0.2, topP: 0.9, topK: 20 } },
    ]) {
      const before = calls.length;
      const response = await post({ apiChannel: channel, settings });
      assert.equal(response.status, 400, `${channel} ${JSON.stringify(settings)}`);
      assert.equal((await response.json()).error.code, 'INVALID_REQUEST');
      assert.equal(calls.length, before);
    }
    const capped = await post({ apiChannel: channel, settings: { maxOutputTokens: 65536, thinkingLevel: 'medium', webSearch: 'off' } });
    assert.equal(capped.status, 200);
    await capped.text();
    const cappedCall = modelCall(calls);
    assert.equal(cappedCall.body.generationConfig.maxOutputTokens, 65536);
    assert.equal(cappedCall.body.generationConfig.thinkingConfig.thinkingLevel, 'MEDIUM');
  }
});
