import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { webcrypto } from 'node:crypto';
import { JSDOM } from 'jsdom';
import { IDBFactory } from 'fake-indexeddb';
import { base64ToBytes, bytesToBase64, IMAGE_CONTEXT_NOTE, validImageId } from '../shared/image.js';
import { backupJson, collectBackupImages, createBackup, importBackup, parseBackupText } from '../ui/backup.js';
import { closeChatAssets } from '../ui/images.js';
import { activeAssistantVariant, chatAssetIds, contextFor, createChat, createMessage, visibleConversationPath } from '../ui/state.js';
import { closeChatDatabase, deleteChat, loadChats, loadChatAsset, loadWallpaperAsset, saveChat, saveChatAssets, saveWallpaperAsset } from '../ui/storage.js';
import { storyMemoryConversation } from '../ui/story-memory.js';
import { samplePng } from './image-sample.js';

const html = await readFile(new URL('../ui/index.html', import.meta.url), 'utf8');
const $ = selector => document.querySelector(selector);
const $$ = selector => [...document.querySelectorAll(selector)];
async function waitFor(check, label = 'app state') {
  const started = Date.now();
  while (Date.now() - started < 4000) {
    const value = await check();
    if (value) return value;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  throw new Error('Timed out waiting for ' + label);
}
function memoryStorage() {
  const values = new Map();
  return { getItem: key => values.get(key) ?? null, setItem: (key, value) => values.set(key, String(value)), removeItem: key => values.delete(key) };
}
let loads = 0;
async function openApp(indexedDB, storage, fetchMock) {
  const dom = new JSDOM(html, { url: 'https://app.example/' });
  const media = { matches: false, addEventListener() {}, removeEventListener() {} };
  Object.assign(globalThis, {
    window: dom.window, document: dom.window.document, DOMParser: dom.window.DOMParser, Node: dom.window.Node,
    Element: dom.window.Element, HTMLElement: dom.window.HTMLElement, localStorage: storage, matchMedia: () => media,
    indexedDB, fetch: fetchMock, ResizeObserver: class { observe() {} disconnect() {} },
  });
  dom.window.confirm = () => true;
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: dom.window.navigator });
  Object.defineProperty(globalThis, 'crypto', { configurable: true, value: webcrypto });
  await import(`../ui/app.js?image-app=${++loads}`);
  return dom;
}
const sse = list => new Response(list.map(event => `data: ${JSON.stringify(event)}\n\n`).join(''), { headers: { 'Content-Type': 'text/event-stream' } });
// Every generated picture has its own color, so a request shows exactly which one it was based on.
function backend() {
  const images = [], chats = [], made = [], balanceDown = { value: false }; let next = null;
  return {
    images, chats, made, balanceDown, failNext: message => { next = message; },
    fetch: async (url, init) => {
      if (String(url).includes('/api/models')) return Response.json({ error: {} }, { status: 503 });
      if (url === '/api/credits') return balanceDown.value ? Response.json({ error: {} }, { status: 502 }) : Response.json({ balance: (5 - made.length / 100).toFixed(2) });
      const body = JSON.parse(init.body instanceof FormData ? init.body.get('payload') : init.body);
      if (url === '/api/chat') { chats.push({ ...body, files: init.body instanceof FormData ? [...init.body].filter(([name]) => name !== 'payload') : [] }); return sse([{ type: 'start' }, { type: 'delta', text: '好的。' }, { type: 'done', notice: null }]); }
      assert.equal(url, '/api/image');
      images.push(body);
      if (next) { const message = next; next = null; return sse([{ type: 'start' }, { type: 'error', code: 'NO_CREDITS', message }]); }
      const data = bytesToBase64(samplePng(made.length + 1)); made.push(data);
      return sse([{ type: 'start' }, { type: 'wait' }, { type: 'image', image: { type: 'image/png', data } }, { type: 'done' }]);
    },
  };
}
// The app announces the end of every reply, so a slow machine cannot make a test look too early.
async function reply(act) {
  $('#replyStatus').textContent = '';
  act();
  await waitFor(() => $('#replyStatus').textContent.startsWith('Reply '), 'the reply to finish');
}
function submit(text) {
  const input = $('#messageInput');
  input.value = text; input.dispatchEvent(new window.Event('input', { bubbles: true }));
  $('#composerForm').dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));
}
const send = text => reply(() => submit(text));
const clickForReply = target => reply(() => target.click());
const replyAction = (turn, name) => $(`.message.assistant:nth-of-type(${turn * 2}) [data-action="${name}"]`);
const storedChat = async indexedDB => (await loadChats(indexedDB)).find(chat => !chat.demo);

test('each request edits the picture that is showing, through retries, versions, edits, text turns and a reload', async () => {
  const indexedDB = new IDBFactory(), storage = memoryStorage(), server = backend();
  await openApp(indexedDB, storage, server.fetch);
  $('#newChatButton').click();
  assert.equal($('#imageMode').getAttribute('aria-pressed'), 'false');
  for (const id of ['#imageMode', '#imageBaseToggle']) {
    const press = new window.Event('mousedown', { bubbles: true, cancelable: true });
    $(id).dispatchEvent(press);
    assert.equal(press.defaultPrevented, true, id + ' must not take focus from the message box');
  }
  $('#imageMode').click();
  assert.equal($('#imageMode').getAttribute('aria-pressed'), 'true');
  assert.equal($('#imageBase').hidden, true);

  await send('一只小羊');
  assert.deepEqual(server.images[0], { prompt: '一只小羊' });
  assert.match($('.image-reply img').src, /^blob:/);
  assert.equal($('.image-reply img').alt, '一只小羊');
  assert.match($('.image-reply').textContent, /Muse Image 2\.0/);
  assert.equal($('#imageMode').getAttribute('aria-pressed'), 'true');
  assert.equal($('#imageBase').hidden, false);

  await send('去掉小羊的角');
  assert.deepEqual(server.images[1], { prompt: '去掉小羊的角', image: server.made[0] });

  // A retry starts again from the lamb, not from the result it replaces.
  await clickForReply(replyAction(2, 'regenerate'));
  assert.deepEqual(server.images[2], { prompt: '去掉小羊的角', image: server.made[0] });
  await send('换成晚上');
  assert.equal(server.images[3].image, server.made[2]);

  // Going back to the first version hides the night picture and edits what is on screen.
  replyAction(2, 'variant-prev').click();
  await send('加一朵花');
  assert.equal(server.images[4].image, server.made[1]);

  // Rewording a request keeps its starting picture.
  $('.message.user:nth-of-type(3) [data-action="edit"]').click();
  const editor = $('.edit-area textarea');
  editor.value = '把角变成金色'; editor.dispatchEvent(new window.Event('input', { bubbles: true }));
  await clickForReply($('[data-action="edit-save"]'));
  assert.deepEqual(server.images[5], { prompt: '把角变成金色', image: server.made[0] });

  // A new picture on request, then back to editing.
  $('#imageBaseToggle').click();
  assert.match($('#imageBaseLabel').textContent, /新图片/);
  await send('一只猫');
  assert.deepEqual(server.images[6], { prompt: '一只猫' });

  // A text turn in between stays a text turn and does not lose the picture.
  $('#imageMode').click();
  await send('猫喜欢什么？');
  assert.deepEqual(server.chats[0].messages.at(-2).content, IMAGE_CONTEXT_NOTE);
  assert.equal($('#imageMode').getAttribute('aria-pressed'), 'false');
  $('#imageMode').click();

  await closeChatDatabase();
  const chatId = (await waitFor(() => storedChat(indexedDB))).id;
  await closeChatDatabase(); closeChatAssets(chatId);
  await openApp(indexedDB, storage, server.fetch);
  await waitFor(() => $$('.image-reply img').length === 3 && $$('.image-reply img').every(image => image.src.startsWith('blob:')), 'saved pictures');
  $('#imageMode').click();
  await send('给猫戴上帽子');
  assert.equal(server.images[7].image, server.made[6]);
  await closeChatDatabase();
});

test('the page shows the Vercel balance, follows each picture, and never shows an old amount after a failed lookup', async () => {
  const indexedDB = new IDBFactory(), server = backend();
  await openApp(indexedDB, memoryStorage(), server.fetch);
  const line = () => $('#creditBalance').textContent;
  await waitFor(() => line() === 'Vercel 余额 $5.00 · 仅用于画图', 'the first balance');
  $('#newChatButton').click(); $('#imageMode').click();
  await send('一只小羊');
  await waitFor(() => line() === 'Vercel 余额 $4.99 · 仅用于画图', 'the balance after a picture');
  server.balanceDown.value = true;
  $('#creditBalance').click();
  await waitFor(() => line() === 'Vercel 余额读取失败，点按重试', 'the failed lookup');
  assert.doesNotMatch(line(), /\$/);
  // A failed lookup leaves the chat working.
  $('#imageMode').click();
  await send('你好');
  assert.equal(server.chats.length, 1);
  server.balanceDown.value = false;
  $('#creditBalance').click();
  await waitFor(() => line() === 'Vercel 余额 $4.99 · 仅用于画图', 'the balance after a retry');
  await closeChatDatabase();
});

test('a failed edit explains itself, keeps the last good picture and can be retried', async () => {
  const indexedDB = new IDBFactory(), server = backend();
  await openApp(indexedDB, memoryStorage(), server.fetch);
  $('#newChatButton').click(); $('#imageMode').click();
  await send('一只小羊');
  server.failNext('余额不足');
  await send('去掉小羊的角');
  assert.match($('.error-note').textContent, /余额不足/);
  assert.equal(replyAction(2, 'regenerate').getAttribute('aria-label'), '重试');
  await send('去掉小羊的角，再试一次');
  assert.equal(server.images[2].image, server.made[0]);

  // Without the source picture nothing is sent, so nothing is billed.
  const chat = await storedChat(indexedDB), last = chatAssetIds(chat).at(-1);
  const database = await new Promise((resolve, reject) => { const open = indexedDB.open('my-ai-chat'); open.onsuccess = () => resolve(open.result); open.onerror = reject; });
  await new Promise(resolve => { const change = database.transaction('assets', 'readwrite'); change.objectStore('assets').delete(last); change.oncomplete = resolve; });
  database.close(); closeChatAssets(chat.id);
  const before = server.images.length;
  await send('换成晚上');
  assert.equal(server.images.length, before);
  assert.match($$('.error-note').at(-1).textContent, /不在这台设备上/);
  await closeChatDatabase();
});

test('stopping leaves a retryable reply and no picture', async () => {
  const indexedDB = new IDBFactory(), server = backend(); let hold = true;
  await openApp(indexedDB, memoryStorage(), (url, init) => url === '/api/image' && hold
    ? new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(init.signal.reason))) : server.fetch(url, init));
  $('#newChatButton').click(); $('#imageMode').click();
  submit('一只小羊');
  await waitFor(() => $('.image-pending'));
  await waitFor(async () => (await storedChat(indexedDB))?.messages.at(-1)?.role === 'assistant', 'the pending reply to be saved');
  await clickForReply($('#sendButton'));
  assert.match($('.image-reply').textContent, /已停止/);
  hold = false;
  await clickForReply(replyAction(1, 'regenerate'));
  assert.ok($('.image-reply img'));
  assert.deepEqual(server.images, [{ prompt: '一只小羊' }]);
  await closeChatDatabase();
});

function pictureChat(id = 'chat-a') {
  const chat = createChat(); chat.id = id; chat.title = 'Lamb'; chat.titleInitialized = true;
  const user = createMessage('user', '一只小羊'); user.parentVariantId = null; user.imageRequest = { baseId: null };
  const reply = createMessage('assistant', '', null); reply.parentUserId = user.id;
  reply.image = { id: `image:${id}:one`, type: 'image/png', width: 6, height: 4 };
  const second = createMessage('user', '去掉角'); second.parentVariantId = reply.id; second.imageRequest = { baseId: reply.image.id };
  chat.messages = [user, reply, second];
  return chat;
}
const asset = (id, color) => ({ id, type: 'image/png', data: samplePng(color).buffer });

test('picture fields survive storage, and malformed ones are dropped', async () => {
  const indexedDB = new IDBFactory(), chat = pictureChat();
  await saveChat(chat, indexedDB);
  const [saved] = await loadChats(indexedDB);
  assert.deepEqual(activeAssistantVariant(saved.messages[1]).image, chat.messages[1].image);
  assert.deepEqual(saved.messages[2].imageRequest, chat.messages[2].imageRequest);
  chat.messages[1].image = { id: 'chat-wallpaper', type: 'image/png' }; chat.messages[2].imageRequest = { baseId: 'javascript:alert(1)' };
  await saveChat(chat, indexedDB);
  const [cleaned] = await loadChats(indexedDB);
  assert.equal(cleaned.messages[1].image, undefined);
  assert.deepEqual(cleaned.messages[2].imageRequest, { baseId: null });
  assert.equal(validImageId('image:a:b'), true);
  assert.equal(validImageId('chat-wallpaper'), false);
});

test('deleting a chat removes its pictures and nothing else', async () => {
  const indexedDB = new IDBFactory();
  await saveChat(pictureChat('chat-a'), indexedDB); await saveChat(pictureChat('chat-b'), indexedDB);
  await saveChatAssets([asset('image:chat-a:one', 1), asset('image:chat-a:two', 2), asset('image:chat-b:one', 3)], indexedDB);
  await saveWallpaperAsset(new Blob(['wall'], { type: 'image/png' }), indexedDB);
  await deleteChat('chat-a', indexedDB);
  assert.equal(await loadChatAsset('image:chat-a:one', indexedDB), null);
  assert.equal(await loadChatAsset('image:chat-a:two', indexedDB), null);
  assert.ok(await loadChatAsset('image:chat-b:one', indexedDB));
  assert.ok(await loadWallpaperAsset(indexedDB));
});

test('a backup carries its pictures, older backups still import, and bad pictures do not block chats', async () => {
  const from = new IDBFactory(), to = new IDBFactory(), chat = pictureChat(), settings = {};
  await saveChatAssets([asset('image:chat-a:one', 9)], from);
  const load = id => loadChatAsset(id, from);
  const { images, skipped } = await collectBackupImages([chat], { load });
  assert.equal(images.length, 1); assert.equal(skipped, 0);
  assert.deepEqual(await collectBackupImages([chat], { load, limit: 10 }), { images: [], skipped: 1 });
  const text = backupJson(createBackup({ chats: [chat], images: [...images, { id: 'chat-wallpaper', type: 'image/png', data: images[0].data },
    { id: 'image:chat-a:bad', type: 'image/png', data: 'PHN2Zz4=' }, { id: 'image:other:one', type: 'image/png', data: images[0].data }], settings }));
  const result = await importBackup(parseBackupText(text), { indexedDBApi: to, storage: memoryStorage() });
  assert.equal(result.added, 1);
  assert.deepEqual(new Uint8Array((await loadChatAsset('image:chat-a:one', to)).data), base64ToBytes(images[0].data));
  for (const id of ['image:chat-a:bad', 'image:other:one']) assert.equal(await loadChatAsset(id, to), null);
  assert.equal(await loadWallpaperAsset(to), null);
  assert.equal('images' in createBackup({ chats: [], settings }), false);
});

test('text replies and story memory treat a picture as a picture', () => {
  const chat = pictureChat(), text = createMessage('user', '讲讲这只羊');
  chat.messages.pop(); text.parentVariantId = chat.messages[1].id; chat.messages.push(text);
  assert.deepEqual(contextFor(chat, text.id).map(item => [item.role, item.content]),
    [['user', '一只小羊'], ['assistant', IMAGE_CONTEXT_NOTE], ['user', '讲讲这只羊']]);
  assert.deepEqual(storyMemoryConversation(chat).map(item => item.content), ['', '', '讲讲这只羊']);
  assert.equal(visibleConversationPath(chat).length, 3);
});
