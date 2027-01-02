import {
  attachmentName, binaryAttachmentType, isPicture, MAX_ATTACHMENT_BODY_BYTES, MAX_FILE_TEXT_CHARS,
  MAX_MESSAGE_ATTACHMENT_BYTES, MAX_REQUEST_TEXT_CHARS, PDF_TYPE, TEXT_TYPE, utf8Text,
} from '../shared/attachments.js';
import { IMAGE_TYPES, imageSizeFromBytes } from '../shared/image.js';
import { isZip, officeText } from './office-text.js';
import { openAsset, stageAsset } from './images.js';

const MAX_ORIGINAL_BYTES = 100_000_000;
// Four megapixels keep small print readable. Gemini scales larger pictures down anyway.
const UPLOAD_COPY = Object.freeze({ pixels: 4_000_000, quality: .86 });
const KEEP_BYTES = 1_200_000;
// Each step is a smaller copy for a request that is over the limit. The saved picture never changes.
const SMALLER_COPIES = Object.freeze([
  { pixels: 2_000_000, quality: .8 }, { pixels: 1_000_000, quality: .75 }, { pixels: 400_000, quality: .7 },
]);
// What a picture can always be reduced to, used when checking whether one message can be sent at all.
const SMALLEST_PICTURE_BYTES = 200_000;
const PART_OVERHEAD = 300;

export class AttachmentError extends Error {}
const fail = message => { throw new AttachmentError(message); };
const megabytes = bytes => (bytes / 1_000_000).toFixed(bytes < 10_000_000 ? 1 : 0) + ' MB';
export const fileSize = bytes => bytes < 1000 ? `${bytes} B` : bytes < 1_000_000 ? `${Math.round(bytes / 1000)} KB` : megabytes(bytes);

async function decodePicture(blob) {
  try { return await createImageBitmap(blob); } catch { /* Older Safari versions open HEIC only through an image element. */ }
  if (typeof Image !== 'function') return null;
  const url = URL.createObjectURL(blob);
  try {
    const image = new Image();
    await new Promise((resolve, reject) => { image.onload = resolve; image.onerror = reject; image.src = url; });
    return image.naturalWidth ? image : null;
  } catch { return null; } finally { URL.revokeObjectURL(url); }
}

/** A JPEG copy. Drawing it also applies the camera's rotation and drops its metadata, such as where it was taken. */
async function jpegCopy(picture, { pixels, quality }) {
  const width = picture.naturalWidth || picture.width, height = picture.naturalHeight || picture.height;
  const scale = Math.min(1, Math.sqrt(pixels / (width * height)));
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(width * scale)); canvas.height = Math.max(1, Math.round(height * scale));
  const context = canvas.getContext('2d');
  context.fillStyle = '#fff'; context.fillRect(0, 0, canvas.width, canvas.height);
  context.drawImage(picture, 0, 0, canvas.width, canvas.height);
  const blob = await new Promise(resolve => canvas.toBlob(resolve, 'image/jpeg', quality));
  if (!blob) throw new Error('Could not encode the picture');
  return blob;
}

const contains = (bytes, text) => {
  const first = text.charCodeAt(0);
  for (let index = bytes.indexOf(first); index >= 0; index = bytes.indexOf(first, index + 1)) {
    if ([...text].every((letter, offset) => bytes[index + offset] === letter.charCodeAt(0))) return true;
  }
  return false;
};
const hasMetadata = (bytes, type) => type === 'image/webp' ? contains(bytes.subarray(0, 64), 'VP8X') && (bytes[20] & 8) > 0
  : contains(bytes.subarray(0, 65536), type === 'image/png' ? 'eXIf' : 'Exif\0');

async function readPicture(file, bytes, type) {
  const picture = await decodePicture(file);
  if (!picture) {
    // Gemini reads HEIC itself, so a browser that cannot open it still sends it, only without a preview.
    if (type && !IMAGE_TYPES.includes(type)) {
      if (bytes.length > MAX_MESSAGE_ATTACHMENT_BYTES) fail(`这个浏览器打不开 HEIC 图片，原文件又超过 4 MB：${file.name}。请先转成 JPEG。`);
      return { type, data: bytes.buffer };
    }
    return fail(`无法打开这张图片，可能已损坏或格式不支持：${file.name}`);
  }
  try {
    if (IMAGE_TYPES.includes(type) && bytes.length <= KEEP_BYTES && !hasMetadata(bytes, type)) {
      return { type, data: bytes.buffer, ...(imageSizeFromBytes(bytes) || {}) };
    }
    const data = await (await jpegCopy(picture, UPLOAD_COPY)).arrayBuffer();
    return { type: 'image/jpeg', data, ...(imageSizeFromBytes(new Uint8Array(data)) || {}) };
  } finally { picture.close?.(); }
}

function plainText(bytes) {
  const mark = bytes[0] << 8 | bytes[1];
  if (mark === 0xFFFE || mark === 0xFEFF) return new TextDecoder(mark === 0xFFFE ? 'utf-16le' : 'utf-16be').decode(bytes);
  const text = utf8Text(bytes);
  if (text !== null || bytes.includes(0)) return text;
  // Chinese text files from Windows are often GB18030.
  try { return new TextDecoder('gb18030', { fatal: true }).decode(bytes); } catch { return null; }
}

const MEDIA = /\.(?:mp4|mov|m4v|avi|mkv|webm|mp3|m4a|wav|aac|flac|ogg|opus)$/i;
const isOldOffice = bytes => [0xD0, 0xCF, 0x11, 0xE0].every((value, index) => bytes[index] === value);

/** Turns a chosen file into something Gemini can read, or explains why it cannot. */
export async function readAttachment(file) {
  const name = attachmentName(file.name);
  if (!file.size) fail(`这是一个空文件：${name}`);
  if (/^(?:audio|video)\//.test(file.type) || MEDIA.test(name)) fail(`还不支持音频和视频：${name}`);
  if (file.size > MAX_ORIGINAL_BYTES) fail(`文件太大（${megabytes(file.size)}）：${name}`);
  let bytes;
  try { bytes = new Uint8Array(await file.arrayBuffer()); } catch { return fail(`无法读取这个文件：${name}`); }
  const type = binaryAttachmentType(bytes);
  if (type === PDF_TYPE) {
    if (bytes.length > MAX_MESSAGE_ATTACHMENT_BYTES) fail(`PDF 太大（${megabytes(bytes.length)}），一次最多发送 4 MB：${name}`);
    return { name, type, data: bytes.buffer };
  }
  const textLike = /svg|text|json|xml/.test(file.type) || /\.svg$/i.test(name);
  if (type || file.type.startsWith('image/') && !textLike) return { name, ...await readPicture(file, bytes, type) };
  let text, extracted = false;
  if (isZip(bytes)) {
    try { text = await officeText(bytes); } catch { return fail(`无法打开这个文件，可能已损坏或有密码：${name}`); }
    if (text === null) fail(`还不支持压缩包和这种格式：${name}`);
    if (!text.trim()) fail(`这个文件里没有可以读取的文字：${name}`);
    extracted = true;
  } else {
    if (isOldOffice(bytes)) fail(`旧版 Office 文件或有密码的文件无法读取，请另存为 .docx、.xlsx、.pptx 或 PDF：${name}`);
    text = plainText(bytes);
    if (text === null) fail(`还不支持这种文件：${name}。可以用图片、PDF、Word、Excel、PowerPoint、文本或代码文件。`);
    if (!text.trim()) fail(`这是一个空文件：${name}`);
  }
  if (text.length > MAX_FILE_TEXT_CHARS) fail(`文字太多（${Math.ceil(text.length / 10000)} 万字，上限 50 万字）：${name}`);
  return { name, type: TEXT_TYPE, data: new TextEncoder().encode(text).buffer, ...(extracted ? { extracted } : {}) };
}

/** Opens a read file for one chat and returns what its message will store. */
export function stageAttachment(chatId, { name, type, data, width, height, extracted }) {
  const record = stageAsset(chatId, { type, data });
  return { record, attachment: {
    id: record.id, name, type, size: data.byteLength, ...(width && height ? { width, height } : {}), ...(extracted ? { extracted } : {}),
  } };
}

/** True when these attachments can travel together in one message. Pictures can still be reduced, files cannot. */
export function fitsOneMessage(attachments) {
  const bytes = attachments.reduce((total, item) => total + (isPicture(item) ? Math.min(item.size, SMALLEST_PICTURE_BYTES) : item.size), 0);
  return bytes <= MAX_MESSAGE_ATTACHMENT_BYTES;
}

const copies = new Map();
async function smallerCopy(item, step) {
  const key = item.id + '#' + step;
  if (!copies.has(key)) {
    const picture = await decodePicture(item.original);
    if (!picture) return item.blob;
    try { copies.set(key, await jpegCopy(picture, SMALLER_COPIES[step] || UPLOAD_COPY)); } finally { picture.close?.(); }
    if (copies.size > 60) copies.delete(copies.keys().next().value);
  }
  const copy = copies.get(key);
  return copy.size < item.blob.size ? copy : item.blob;
}

/**
 * Builds the chat request. Files are sent again with every message, because nothing is kept on a server.
 * Over the limit, older pictures shrink first, then the newest ones, then the oldest attachments stay behind.
 * `notice` names whatever stayed behind, so nothing is left out silently.
 */
export async function packChatRequest(payload, { limit = MAX_ATTACHMENT_BODY_BYTES } = {}) {
  const items = [], newest = payload.messages.at(-1);
  for (const message of payload.messages) for (const attachment of message.attachments || []) {
    const entry = await openAsset(attachment.id), own = message === newest;
    if (!entry && own) fail(`附件不在这台设备上，所以没有发送：${attachment.name}`);
    const item = { id: attachment.id, name: attachment.name, own, blob: entry?.blob, original: entry?.blob, omitted: entry ? null : 'missing', characters: 0 };
    if (entry?.record.type === TEXT_TYPE) item.characters = new TextDecoder().decode(entry.record.data).length;
    if (entry && isPicture(attachment) && entry.blob.size > KEEP_BYTES) item.blob = await smallerCopy(item, 'upload');
    item.picture = isPicture(attachment); item.attachment = attachment;
    items.push(item);
  }
  if (!items.length) return { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload), notice: null };

  const json = () => JSON.stringify({ ...payload, messages: payload.messages.map(({ attachments, ...message }) => attachments ? {
    ...message, attachments: attachments.map(attachment => {
      const item = items.find(candidate => candidate.attachment === attachment);
      return { name: item.name, ...(item.omitted ? { omitted: item.omitted } : { file: 'file' + items.indexOf(item) }) };
    }),
  } : message) });
  const sent = () => items.filter(item => !item.omitted);
  const conversation = new TextEncoder().encode(json()).length;
  const tooBig = () => conversation + sent().reduce((total, item) => total + item.blob.size + PART_OVERHEAD, 1000) > limit;
  const tooMuchText = () => sent().reduce((total, item) => total + item.characters, 0) > MAX_REQUEST_TEXT_CHARS;
  shrink: for (const own of [false, true]) for (const step of SMALLER_COPIES.keys()) {
    for (const item of items) {
      if (!tooBig()) break shrink;
      if (item.picture && !item.omitted && item.own === own) item.blob = await smallerCopy(item, step);
    }
  }
  for (const item of items) {
    if (!tooBig() && !tooMuchText()) break;
    if (!item.own && !item.omitted && (tooBig() || item.characters)) item.omitted = 'size';
  }
  if (tooBig() || tooMuchText()) fail('附件和对话加起来超过了一次请求的上限（约 4 MB）。请减少附件、换小一点的文件，或新建聊天。');

  const names = reason => items.filter(item => item.omitted === reason).map(item => `“${item.name}”`).join('、');
  const notice = [
    names('size') && `一次最多发送约 4 MB，所以这次没有把较早的附件发给模型：${names('size')}。`,
    names('missing') && `这些附件已经不在这台设备上，没有发给模型：${names('missing')}。`,
  ].filter(Boolean).join(' ') || null;
  if (!sent().length) return { headers: { 'Content-Type': 'application/json' }, body: json(), notice };
  const body = new FormData();
  body.append('payload', json());
  for (const item of sent()) body.append('file' + items.indexOf(item), item.blob, 'file');
  return { headers: {}, body, notice };
}
