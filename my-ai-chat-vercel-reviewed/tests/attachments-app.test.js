import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { webcrypto } from 'node:crypto';
import { JSDOM } from 'jsdom';
import { IDBFactory } from 'fake-indexeddb';
import { MAX_ATTACHMENT_BODY_BYTES } from '../shared/attachments.js';
import { base64ToBytes, bytesToBase64, imageSizeFromBytes } from '../shared/image.js';
import { backupJson, collectBackupImages, createBackup, importBackup, parseBackupText } from '../ui/backup.js';
import { packChatRequest, readAttachment, stageAttachment } from '../ui/attachments.js';
import { closeChatAssets } from '../ui/images.js';
import { officeText } from '../ui/office-text.js';
import { contextFor, createChat, createMessage } from '../ui/state.js';
import { closeChatDatabase, deleteChat, loadChatAsset, loadChats, saveChat, saveChatAssets } from '../ui/storage.js';
import { sampleHeic, sampleJpeg, samplePdf, sampleZip } from './attachment-sample.js';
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
// jsdom has no pictures. These stand-ins read the real size from the bytes, and a copy weighs what its pixels would.
globalThis.createImageBitmap = async blob => {
  const size = imageSizeFromBytes(new Uint8Array(await blob.arrayBuffer()));
  if (!size) throw new Error('Cannot decode');
  return { ...size, close() {} };
};
function installCanvas(window) {
  window.HTMLCanvasElement.prototype.getContext = () => ({ fillRect() {}, drawImage() {} });
  window.HTMLCanvasElement.prototype.toBlob = function (done, type, quality) {
    done(new Blob([sampleJpeg(this.width, this.height, { size: Math.round(this.width * this.height * quality * .25) })], { type }));
  };
}
let loads = 0;
async function openApp(indexedDB, storage, fetchMock) {
  const dom = new JSDOM(html, { url: 'https://app.example/' });
  const media = { matches: false, addEventListener() {}, removeEventListener() {} };
  installCanvas(dom.window);
  Object.assign(globalThis, {
    window: dom.window, document: dom.window.document, DOMParser: dom.window.DOMParser, Node: dom.window.Node,
    Element: dom.window.Element, HTMLElement: dom.window.HTMLElement, localStorage: storage, matchMedia: () => media,
    indexedDB, fetch: fetchMock, ResizeObserver: class { observe() {} disconnect() {} },
  });
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: dom.window.navigator });
  Object.defineProperty(globalThis, 'crypto', { configurable: true, value: webcrypto });
  await import(`../ui/app.js?attachments-app=${++loads}`);
}
const sse = list => new Response(list.map(event => `data: ${JSON.stringify(event)}\n\n`).join(''), { headers: { 'Content-Type': 'text/event-stream' } });
function backend() {
  const chats = [], images = [];
  return { chats, images, fetch: async (url, init) => {
    if (String(url).includes('/api/models')) return Response.json({ error: {} }, { status: 503 });
    if (url === '/api/credits') return Response.json({ balance: '5.00' });
    if (url === '/api/image') {
      images.push(JSON.parse(init.body));
      return sse([{ type: 'start' }, { type: 'image', image: { type: 'image/png', data: bytesToBase64(samplePng(99)) } }, { type: 'done' }]);
    }
    const form = init.body instanceof FormData ? init.body : null;
    const { messages } = JSON.parse(form ? form.get('payload') : init.body);
    // What the model would get, message by message: the text, and the bytes or the reason for each attachment.
    chats.push(await Promise.all(messages.map(async message => ({ text: message.content, files: await Promise.all((message.attachments || []).map(async item =>
      ({ name: item.name, ...(item.omitted ? { omitted: item.omitted } : { bytes: new Uint8Array(await form.get(item.file).arrayBuffer()) }) }))) }))));
    return sse([{ type: 'start' }, { type: 'delta', text: '看到了。' }, { type: 'done', notice: null }]);
  } };
}
const file = (bytes, name, type = '') => new File([bytes], name, { type });
async function attach(...files) {
  Object.defineProperty($('#fileInput'), 'files', { configurable: true, value: files });
  $('#fileInput').dispatchEvent(new window.Event('change', { bubbles: true }));
  await waitFor(() => !$('#pendingFiles .busy'), 'the files to be read');
}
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
const names = message => message.files.map(item => item.name);
const ownChat = async indexedDB => (await loadChats(indexedDB)).find(chat => !chat.demo);

test('uploaded pictures and files reach the model, and stay with the chat through follow-ups, retries, edits and a reload', async () => {
  const indexedDB = new IDBFactory(), storage = memoryStorage(), server = backend(), png = samplePng(10), pdf = samplePdf();
  await openApp(indexedDB, storage, server.fetch);
  $('#newChatButton').click();
  await attach(file(png, 'lamb.png', 'image/png'), file(pdf, 'paper.pdf', 'application/pdf'), file('a,b\n1,2', 'data.csv', 'text/csv'));
  assert.equal($$('#pendingFiles li').length, 3);
  assert.match($('#pendingFiles img').src, /^blob:/);
  assert.equal($('#sendButton').disabled, false);
  await send('这些是什么？');
  assert.equal($('#pendingFiles').hidden, true);
  assert.deepEqual(names(server.chats[0][0]), ['lamb.png', 'paper.pdf', 'data.csv']);
  assert.deepEqual(server.chats[0][0].files[0].bytes, png);
  assert.deepEqual(server.chats[0][0].files[1].bytes, pdf);
  assert.match($('.message.user').textContent, /paper\.pdf.*data\.csv.*这些是什么/s);
  assert.match($('.message.user img').src, /^blob:/);

  await send('再说详细一点');
  assert.deepEqual(names(server.chats[1][0]), ['lamb.png', 'paper.pdf', 'data.csv']);
  assert.deepEqual(names(server.chats[1][2]), []);

  $('.message.user [data-action="edit"]').click();
  assert.ok($('.edit-area .sent-files img'));
  const editor = $('.edit-area textarea');
  editor.value = '只看图片'; editor.dispatchEvent(new window.Event('input', { bubbles: true }));
  await reply(() => $('[data-action="edit-save"]').click());
  assert.equal(server.chats[2][0].text, '只看图片'); assert.equal(server.chats[2][0].files.length, 3);

  const chat = await ownChat(indexedDB);
  await closeChatDatabase(); closeChatAssets(chat.id);
  await openApp(indexedDB, storage, server.fetch);
  await waitFor(() => $('.message.user img')?.src.startsWith('blob:'), 'the saved picture');
  await send('图片里有几只羊？');
  assert.deepEqual(server.chats[3][0].files.map(item => item.bytes), server.chats[0][0].files.map(item => item.bytes));
  await closeChatDatabase();
});

test('the model sees pictures the app made, and an uploaded photo can be edited', async () => {
  const indexedDB = new IDBFactory(), server = backend();
  await openApp(indexedDB, memoryStorage(), server.fetch);
  $('#newChatButton').click(); $('#imageMode').click();
  await send('一只小羊');
  // Adding a file means asking about it, so picture mode, still on from the last request, steps aside.
  assert.equal($('#imageMode').getAttribute('aria-pressed'), 'true');
  const photo = samplePng(44);
  await attach(file(photo, 'photo.png', 'image/png'));
  assert.equal($('#imageMode').getAttribute('aria-pressed'), 'false');
  await send('两只羊有什么不同？');
  assert.deepEqual(names(server.chats[0][1]), ['生成的图片']);
  assert.deepEqual(server.chats[0][1].files[0].bytes, samplePng(99));
  assert.deepEqual(names(server.chats[0][2]), ['photo.png']);

  // Turned on afterwards, it edits the newest picture, here the uploaded one.
  $('#imageMode').click();
  await send('去掉角');
  assert.deepEqual(server.images[1], { prompt: '去掉角', image: bytesToBase64(photo) });
  // Turned on with a new photo waiting, it edits that photo.
  const second = samplePng(55);
  await attach(file(second, 'second.png', 'image/png'));
  $('#imageMode').click();
  await send('变成夜晚');
  assert.deepEqual(server.images[2], { prompt: '变成夜晚', image: bytesToBase64(second) });
  assert.match($$('.message.user').at(-1).innerHTML, /修改图片.*second\.png/s);
  // A file cannot be drawn on. Nothing is sent and nothing is lost.
  await attach(file(samplePdf(), 'paper.pdf'));
  $('#imageMode').click();
  submit('画出来');
  assert.match($('#toast').textContent, /只能附一张图片/);
  assert.equal($$('#pendingFiles li').length, 1); assert.equal($('#messageInput').value, '画出来');
  assert.equal(server.images.length, 3);
  await closeChatDatabase();
});

test('every file that cannot be used says why, and the rest still go', async () => {
  const indexedDB = new IDBFactory(), server = backend();
  await openApp(indexedDB, memoryStorage(), server.fetch);
  $('#newChatButton').click();
  await attach(file(samplePdf(5_000_000), 'huge.pdf'), file(new Uint8Array([1, 0, 2, 0, 3]), 'tool.exe'), file('', 'empty.txt'),
    file(samplePng(1), 'clip.mov', 'video/quicktime'), file(new Uint8Array([0xD0, 0xCF, 0x11, 0xE0, 0]), 'old.doc'), file('ok', 'note.txt'));
  const errors = $$('#pendingFiles p').map(item => item.textContent);
  assert.equal(errors.length, 5);
  for (const [index, expected] of [/PDF 太大（5\.0 MB）.*huge\.pdf/, /还不支持这种文件：tool\.exe/, /空文件：empty\.txt/, /音频和视频：clip\.mov/, /旧版 Office.*old\.doc/].entries()) assert.match(errors[index], expected);
  assert.equal($$('#pendingFiles li').length, 1);
  $('#pendingFiles [data-remove-file]').click();
  assert.equal($('#pendingFiles').hidden, true); assert.equal($('#sendButton').disabled, true);
  // Two files that fit alone but not together.
  await attach(file(samplePdf(2_500_000), 'one.pdf'), file(samplePdf(2_500_000), 'two.pdf'));
  assert.match($('#pendingFiles p').textContent, /超过一次 4 MB.*two\.pdf/);
  await attach(...Array.from({ length: 11 }, (_, index) => file('x', index + '.txt')));
  assert.match($('#pendingFiles p').textContent, /最多附 10 个文件，有 2 个没有加入/);
  await send('');
  assert.equal(server.chats[0][0].files.length, 10); assert.equal(server.chats[0][0].text, '');
  assert.equal($('.message.user [data-action="copy"]').disabled, true);
  assert.match((await ownChat(indexedDB)).title, /one\.pdf/);
  await closeChatDatabase();
});

test('photos are turned upright, lose their location data and shrink; other files become text Gemini can read', async () => {
  // The whole page, because a balance lookup from the test before can still be finishing.
  const { window } = new JSDOM(html);
  installCanvas(window); globalThis.document = window.document; globalThis.DOMParser = window.DOMParser;
  const text = async (bytes, name) => new TextDecoder().decode((await readAttachment(file(bytes, name))).data);
  const photo = await readAttachment(file(sampleJpeg(4032, 3024, { size: 6_000_000, exif: true }), 'IMG_1.jpg', 'image/jpeg'));
  assert.equal(photo.type, 'image/jpeg'); assert.ok(photo.width * photo.height <= 4_010_000); assert.ok(photo.data.byteLength < 1_200_000);
  const small = await readAttachment(file(sampleJpeg(400, 300, { exif: true }), 'small.jpg', 'image/jpeg'));
  assert.equal(Buffer.from(small.data).includes('Exif'), false); assert.equal(small.width, 400);
  const heic = sampleHeic();
  assert.deepEqual(await readAttachment(file(heic, 'a.heic')), { name: 'a.heic', type: 'image/heic', data: heic.buffer });
  await assert.rejects(readAttachment(file(samplePng(1).subarray(0, 12), 'cut.png', 'image/png')), /无法打开这张图片.*cut\.png/);
  assert.equal(await text(new Uint8Array([0xFF, 0xFE, 0x60, 0x4F]), 'utf16.txt'), '你');
  assert.equal(await text(new Uint8Array([0xC4, 0xE3, 0xBA, 0xC3]), 'gbk.txt'), '你好');
  assert.equal(await text('<svg xmlns="x"/>', 'icon.svg'), '<svg xmlns="x"/>');
  await assert.rejects(readAttachment(file('字'.repeat(500_001), 'long.txt')), /文字太多/);
  await assert.rejects(readAttachment(file(sampleZip({ 'a.txt': 'hi' }), 'a.zip')), /压缩包/);
  await assert.rejects(readAttachment(file(sampleZip({ 'word/document.xml': '<broken' }), 'a.docx')), /已损坏或有密码/);
  const word = await readAttachment(file(sampleZip({ 'word/document.xml': '<w:document xmlns:w="w"><w:body><w:p><w:r><w:t>计划</w:t></w:r></w:p></w:body></w:document>' }), 'plan.docx'));
  assert.equal(word.extracted, true); assert.equal(new TextDecoder().decode(word.data), '计划');
});

test('Word, Excel and PowerPoint text keeps tables, sheet names, dates and order', async () => {
  const relations = targets => '<Relationships xmlns="r">' + targets.map(([id, target]) => `<Relationship Id="${id}" Target="${target}"/>`).join('') + '</Relationships>';
  const word = sampleZip({ 'word/document.xml': `<w:document xmlns:w="w"><w:body><w:p><w:r><w:t>第一段</w:t><w:tab/><w:t>后</w:t></w:r><w:del><w:r><w:t>删掉的</w:t></w:r></w:del></w:p>
    <w:tbl><w:tr><w:tc><w:p><w:r><w:t>项目</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>价格</w:t></w:r></w:p></w:tc></w:tr></w:tbl></w:body></w:document>` }, { stored: true });
  assert.equal(await officeText(word), '第一段\t后\n项目 | 价格');
  const excel = sampleZip({
    'xl/workbook.xml': '<workbook xmlns="s" xmlns:r="rel"><sheets><sheet name="账单" r:id="r2"/><sheet name="旧" state="hidden" r:id="r1"/></sheets></workbook>',
    'xl/_rels/workbook.xml.rels': relations([['r1', 'worksheets/a.xml'], ['r2', '/xl/worksheets/b.xml']]),
    'xl/sharedStrings.xml': '<sst xmlns="s"><si><t>日期</t></si><si><r><t>羊</t></r><r><t>毛</t></r><rPh><t>ヨウ</t></rPh></si></sst>',
    'xl/styles.xml': '<styleSheet xmlns="s"><numFmts><numFmt numFmtId="164" formatCode="yyyy&quot;年&quot;m"/><numFmt numFmtId="165" formatCode="0.00&quot;days&quot;"/></numFmts><cellXfs><xf numFmtId="0"/><xf numFmtId="14"/><xf numFmtId="164"/><xf numFmtId="165"/></cellXfs></styleSheet>',
    'xl/worksheets/a.xml': '<worksheet xmlns="s"><sheetData><row><c t="b"><v>1</v></c></row></sheetData></worksheet>',
    'xl/worksheets/b.xml': `<worksheet xmlns="s"><sheetData><row><c r="A1" t="s"><v>0</v></c><c r="C1" t="s"><v>1</v></c></row>
      <row><c r="A2" s="1"><v>46389</v></c><c r="B2" s="2"><v>46389.5</v></c><c r="C2" s="3"><v>46389</v></c><c r="D2"><f>A2+1</f></c></row></sheetData></worksheet>`,
  });
  assert.equal(await officeText(excel), '## 工作表：账单\n日期\t\t羊毛\n2027-01-02\t2027-01-02 12:00:00\t46389\t=A2+1\n\n## 工作表：旧（隐藏的工作表）\nTRUE');
  const slide = text => `<p:sld xmlns:p="p" xmlns:a="a"><p:sp><a:p><a:r><a:t>${text}</a:t></a:r></a:p></p:sp></p:sld>`;
  const slides = sampleZip({
    'ppt/presentation.xml': '<p:presentation xmlns:p="p" xmlns:r="rel"><p:sldIdLst><p:sldId id="256" r:id="r2"/><p:sldId id="257" r:id="r1"/></p:sldIdLst></p:presentation>',
    'ppt/_rels/presentation.xml.rels': relations([['r1', 'slides/slide1.xml'], ['r2', 'slides/slide2.xml']]),
    'ppt/slides/slide1.xml': slide('结尾'), 'ppt/slides/slide2.xml': slide('开头'),
  });
  assert.equal(await officeText(slides), '## 第 1 页\n开头\n\n## 第 2 页\n结尾');
});

test('a long chat stays under the request limit: older pictures shrink, then old files stay behind and are named', async () => {
  const chat = createChat(); chat.id = 'big';
  const put = (bytes, name, type) => stageAttachment(chat.id, { name, type, data: bytes.buffer, ...(imageSizeFromBytes(bytes) || {}) }).attachment;
  const turn = (id, attachments) => ({ id, role: 'user', content: id, status: 'complete', attachments });
  const size = async packed => (await new Response(packed.body).arrayBuffer()).byteLength;
  const photos = Array.from({ length: 8 }, (_, index) => put(sampleJpeg(2300, 1700, { size: 900_000 }), index + '.jpg', 'image/jpeg'));
  const older = { messages: [turn('u1', photos.slice(0, 7)), { id: 'a1', role: 'assistant', content: 'ok', status: 'complete' }, turn('u2', [photos[7]])] };
  const packed = await packChatRequest(older);
  assert.equal(packed.notice, null); assert.ok(await size(packed) <= MAX_ATTACHMENT_BODY_BYTES);
  assert.equal(packed.body.get('file7').size, 900_000); assert.ok(packed.body.get('file0').size < 900_000);

  const files = [put(samplePdf(2_400_000), 'first.pdf', 'application/pdf'), put(samplePdf(2_400_000), 'second.pdf', 'application/pdf')];
  const late = await packChatRequest({ messages: [turn('u1', [files[0]]), { id: 'a1', role: 'assistant', content: 'ok', status: 'complete' }, turn('u2', [files[1]])] });
  assert.match(late.notice, /较早的附件发给模型：“first\.pdf”/); assert.doesNotMatch(late.notice, /second/);
  const sent = JSON.parse(late.body.get('payload')).messages;
  assert.deepEqual(sent[0].attachments, [{ name: 'first.pdf', omitted: 'size' }]);
  assert.deepEqual(sent[2].attachments, [{ name: 'second.pdf', file: 'file1' }]);
  assert.equal([...late.body].length, 2);
  await assert.rejects(packChatRequest({ messages: [turn('u1', files)] }), /超过了一次请求的上限/);

  // A file this device lost: fatal for the message that carries it, named and skipped further back.
  const lost = { ...files[0], id: 'file:big:gone', name: 'gone.pdf' };
  await assert.rejects(packChatRequest({ messages: [turn('u1', [lost])] }), /不在这台设备上.*gone\.pdf/);
  const skipped = await packChatRequest({ messages: [turn('u1', [lost]), { id: 'a1', role: 'assistant', content: 'ok', status: 'complete' }, { id: 'u2', role: 'user', content: '?', status: 'complete' }] });
  assert.match(skipped.notice, /gone\.pdf/); assert.equal(typeof skipped.body, 'string');
  closeChatAssets(chat.id);
});

test('attachments survive storage and backups, and go when their chat is deleted', async () => {
  const from = new IDBFactory(), to = new IDBFactory(), chat = createChat(); chat.title = 'Files'; chat.titleInitialized = true;
  const ids = { png: `image:${chat.id}:a`, pdf: `file:${chat.id}:b`, text: `file:${chat.id}:c` };
  const user = createMessage('user', ''); user.parentVariantId = null;
  user.attachments = [
    { id: ids.png, name: 'a.png', type: 'image/png', size: 90, width: 6, height: 4 }, { id: ids.pdf, name: 'b.pdf', type: 'application/pdf', size: 600 },
    { id: ids.text, name: 'c.docx', type: 'text/plain', size: 6, extracted: true },
  ];
  const kept = structuredClone(user.attachments);
  user.attachments.push({ id: 'chat-wallpaper', name: 'x', type: 'image/png', size: 1 }, { id: `image:${chat.id}:d`, name: 'x', type: 'text/html', size: 1 });
  chat.messages = [user];
  await saveChat(chat, from);
  const [saved] = await loadChats(from);
  assert.deepEqual(saved.messages[0].attachments, kept);
  assert.deepEqual(contextFor(saved, user.id)[0].attachments, kept);
  const assets = [[ids.png, 'image/png', samplePng(5)], [ids.pdf, 'application/pdf', samplePdf()], [ids.text, 'text/plain', new TextEncoder().encode('计划')]];
  await saveChatAssets(assets.map(([id, type, bytes]) => ({ id, type, data: bytes.slice().buffer })), from);
  await assert.rejects(saveChatAssets([{ id: ids.pdf, type: 'text/html', data: new ArrayBuffer(4) }], from));
  const { images } = await collectBackupImages([saved], { load: id => loadChatAsset(id, from) });
  const backup = createBackup({ chats: [saved], settings: {}, images: [...images, { id: `file:${chat.id}:bad`, type: 'application/pdf', data: 'aGVsbG8=' }] });
  assert.equal(parseBackupText(backupJson(backup)).images.length, 3);
  await importBackup(parseBackupText(backupJson(backup)), { indexedDBApi: to, storage: memoryStorage() });
  assert.deepEqual((await loadChats(to))[0].messages[0].attachments, kept);
  for (const [id,, bytes] of assets) assert.deepEqual(new Uint8Array((await loadChatAsset(id, to)).data), new Uint8Array(bytes));
  await deleteChat(chat.id, to);
  for (const [id] of assets) assert.equal(await loadChatAsset(id, to), null);
  assert.equal(base64ToBytes(images[0].data).length > 0, true);
});
