import test from 'node:test';
import assert from 'node:assert/strict';
import { attachmentName, binaryAttachmentType, MAX_ATTACHMENT_BODY_BYTES, MAX_REQUEST_TEXT_CHARS } from '../shared/attachments.js';
import { handleChat } from '../server/chat.js';
import { resetVertexAuthForTests } from '../server/vertex-auth.js';
import { sampleHeic, sampleJpeg, samplePdf } from './attachment-sample.js';
import { samplePng } from './image-sample.js';

const env = { GEMINI_API_KEY: 'test-key' };
const user = (id, content, files) => ({ id, role: 'user', content, status: 'complete', ...(files ? { attachments: files } : {}) });
const model = (id, content, files) => ({ id, role: 'assistant', content, status: 'complete', ...(files ? { attachments: files } : {}) });
function request(messages, files = {}, extra = {}) {
  const payload = JSON.stringify({ model: 'gemini-3.8-flash', messages, settings: { webSearch: 'off' }, ...extra });
  const headers = { Origin: 'https://site.example' };
  if (!Object.keys(files).length) return new Request('https://site.example/api/chat', { method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' }, body: payload });
  const body = new FormData();
  body.append('payload', payload);
  for (const [name, bytes] of Object.entries(files)) body.append(name, new Blob([bytes]), 'file');
  return new Request('https://site.example/api/chat', { method: 'POST', headers, body });
}
async function ask(...input) {
  let seen = null;
  const response = await handleChat(request(...input), env, async function* (_, params) {
    seen = params; yield { text: '好', candidates: [{ finishReason: 'STOP' }] };
  });
  const text = await response.text();
  return { status: response.status, contents: seen?.contents, error: response.ok ? /"type":"error"/.test(text) && text : JSON.parse(text).error.code };
}
const inline = (mimeType, bytes) => ({ inlineData: { mimeType, data: Buffer.from(bytes).toString('base64') } });

test('pictures, PDFs and text reach Gemini with their names, and the type comes from the bytes', async () => {
  const files = { a: samplePng(1), b: sampleJpeg(40, 30), c: sampleHeic(), d: samplePdf(), e: new TextEncoder().encode('月份,金额\n一月,12') };
  const list = [['a', 'lamb.pdf'], ['b', 'photo.jpg'], ['c', 'IMG_1.HEIC'], ['d', 'paper.pdf'], ['e', '账单.csv']].map(([file, name]) => ({ file, name }));
  const { contents, status } = await ask([user('u1', '看看这些', list)], files);
  assert.equal(status, 200);
  assert.deepEqual(contents, [{ role: 'user', parts: [
    { text: '[附件：lamb.pdf]' }, inline('image/png', files.a),
    { text: '[附件：photo.jpg]' }, inline('image/jpeg', files.b),
    { text: '[附件：IMG_1.HEIC]' }, inline('image/heic', files.c),
    { text: '[附件：paper.pdf]' }, inline('application/pdf', files.d),
    { text: '[附件：账单.csv]\n月份,金额\n一月,12\n[附件结束：账单.csv]' },
    { text: '看看这些' },
  ] }]);
  // A message can be files alone.
  assert.equal((await ask([user('u1', '', [{ file: 'a', name: 'a.png' }])], { a: files.a })).contents[0].parts.length, 2);
});

test('a picture the app made goes with the next user turn, also when that turn is a story action', async () => {
  const picture = samplePng(7), made = [{ file: 'a', name: '生成的图片' }];
  const turn = [{ text: '[上一条回复里的图片，由图片工具生成]' }, { text: '[附件：生成的图片]' }, inline('image/png', picture)];
  const { contents } = await ask([user('u1', '画一只羊'), model('a1', '图片', made), user('u2', '它有角吗？')], { a: picture });
  assert.deepEqual(contents.map(item => item.role), ['user', 'model', 'user']);
  assert.deepEqual(contents[1].parts, [{ text: '图片' }]);
  assert.deepEqual(contents[2].parts, [...turn, { text: '它有角吗？' }]);
  const story = await ask([user('u1', '画一只羊'), model('a1', '图片', made)], { a: picture },
    { storyRuntime: { mode: 'writing', stability: 'balanced', action: 'continue_story' } });
  assert.deepEqual(story.contents.at(-1).parts.slice(0, 3), turn);
  assert.equal(story.contents.at(-1).parts.length, 4);
});

test('a file that stays behind is named to the model, so it does not answer as if it had read it', async () => {
  const { contents } = await ask([user('u1', '总结', [{ name: 'big.pdf', omitted: 'size' }, { name: 'old.jpg', omitted: 'missing' }])]);
  assert.match(contents[0].parts[0].text, /big\.pdf.*没有发送.*大小上限/);
  assert.match(contents[0].parts[1].text, /old\.jpg.*没有发送.*不在用户的设备上/);
});

test('requests that do not add up are refused before Gemini is called', async () => {
  const png = samplePng(1), named = [{ file: 'a', name: 'a' }];
  const cases = [
    [[user('u1', '好', named)], {}, 'INVALID_REQUEST'],
    [[user('u1', '好', named)], { a: png, extra: png }, 'INVALID_REQUEST'],
    [[user('u1', '好', [...named, ...named])], { a: png }, 'INVALID_REQUEST'],
    [[user('u1', '好', [{ file: 'a' }])], { a: png }, 'INVALID_REQUEST'],
    [[user('u1', '好', [{ name: 'a', omitted: 'because' }])], {}, 'INVALID_REQUEST'],
    [[user('u1', '好', [])], {}, 'INVALID_REQUEST'],
    [[user('u1', ' ')], {}, 'INVALID_REQUEST'],
    [[user('u1', '好', Array.from({ length: 11 }, () => ({ name: 'a', omitted: 'size' })))], {}, 'INVALID_REQUEST'],
    [[user('u1', '好', named)], { a: new Uint8Array([0, 1, 2, 3, 0, 255]) }, 'FILE_UNSUPPORTED'],
    [[user('u1', '好', named)], { a: new TextEncoder().encode('字'.repeat(MAX_REQUEST_TEXT_CHARS + 1)) }, 'FILE_TOO_LARGE'],
    [[user('u1', '好', named)], { a: samplePdf(MAX_ATTACHMENT_BODY_BYTES) }, 'FILE_TOO_LARGE'],
  ];
  for (const [messages, files, code] of cases) {
    const result = await ask(messages, files);
    assert.equal(result.error, code); assert.equal(result.contents, undefined); assert.ok(result.status >= 400);
  }
  const broken = new Request('https://site.example/api/chat', { method: 'POST', headers: { 'Content-Type': 'multipart/form-data; boundary=x' }, body: 'nothing' });
  assert.equal((await handleChat(broken, env, () => assert.fail())).status, 400);
});

test('Vertex receives the same parts, and a refused file gets its own explanation on both channels', async t => {
  resetVertexAuthForTests();
  const vertexEnv = { VERTEX_PROJECT_ID: 'vertex-proj', VERTEX_LOCATION: 'global', GOOGLE_CREDENTIALS_JSON: JSON.stringify({
    type: 'authorized_user', client_id: 'id', client_secret: 'secret', refresh_token: 'refresh' }) };
  let status = 200; const bodies = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    if (String(url).includes('oauth2')) return Response.json({ access_token: 'token', expires_in: 3600 });
    bodies.push(JSON.parse(init.body));
    return status === 200 ? new Response('data: {"candidates":[{"content":{"parts":[{"text":"好"}]},"finishReason":"STOP"}]}\n\n') : new Response('{}', { status });
  });
  const png = samplePng(3), input = [[user('u1', '这是什么？', [{ file: 'a', name: 'a.png' }])], { a: png }];
  assert.match(await (await handleChat(request(...input, { apiChannel: 'vertex' }), vertexEnv)).text(), /"type":"done"/);
  assert.deepEqual(bodies[0].contents, [{ role: 'user', parts: [{ text: '[附件：a.png]' }, inline('image/png', png), { text: '这是什么？' }] }]);
  status = 400;
  assert.match(await (await handleChat(request(...input, { apiChannel: 'vertex' }), vertexEnv)).text(), /FILE_REJECTED/);
  const refuse = async () => { throw { status: 400 }; };
  assert.match(await (await handleChat(request(...input), env, refuse)).text(), /FILE_REJECTED/);
  assert.match(await (await handleChat(request([user('u1', '好')]), env, refuse)).text(), /INVALID_REQUEST/);
  resetVertexAuthForTests();
});

test('file types and names are read strictly', () => {
  const bytes = value => new TextEncoder().encode(value);
  assert.equal(binaryAttachmentType(bytes('a note about %PDF- files')), null);
  assert.equal(binaryAttachmentType(new Uint8Array([0xFF, 0xFE, ...bytes('%PDF-1.4')])), 'application/pdf');
  const avif = sampleHeic(); avif.set(bytes('ftypavif'), 4);
  assert.equal(binaryAttachmentType(avif), null);
  avif.set(bytes('ftypmif1'), 4); assert.equal(binaryAttachmentType(avif), 'image/heif');
  avif.set(bytes('mif1miaf'), 16); assert.equal(binaryAttachmentType(avif), null);
  assert.equal(attachmentName('  a\n]\u202e.pdf '), 'a ] .pdf');
  assert.equal(attachmentName(null), '附件');
  assert.equal([...attachmentName('长'.repeat(300) + '.pdf')].length, 120);
  assert.match(attachmentName('长'.repeat(300) + '.pdf'), /\.pdf$/);
});
