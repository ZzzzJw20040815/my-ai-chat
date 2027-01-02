import {
  base64ToBytes, bytesToBase64, imageAssetPrefix, imageSizeFromBytes, imageTypeFromBytes, MAX_SOURCE_IMAGE_BYTES,
} from '../shared/image.js';
import { uniqueId } from './state.js';
import { loadImageAsset, saveImageAssets } from './storage.js';
import { consumeStream } from './stream.js';

const IMAGE_STREAM = Object.freeze({ types: ['start', 'wait', 'image', 'done', 'error'], maxBuffer: 30_000_000 });
// Pictures used in this session, by id. It also keeps a picture usable when the device refuses to store it.
const opened = new Map();

function open(record) {
  const blob = new Blob([record.data], { type: record.type });
  const entry = { record, blob, url: URL.createObjectURL(blob) };
  opened.set(record.id, entry);
  return entry;
}

/** The picture from this session or this device, or null when it is gone. */
export async function openImage(id) {
  if (opened.has(id)) return opened.get(id);
  const record = await loadImageAsset(id).catch(() => null);
  if (!record) return null;
  return opened.get(id) || open(record);
}

/** Keeps a new picture. `stored` is false when it will only last until the page closes. */
export async function keepImage(chatId, { type, data }) {
  const bytes = new Uint8Array(data);
  const record = { id: imageAssetPrefix(chatId) + uniqueId(), type, data, createdAt: new Date().toISOString() };
  open(record);
  let stored = true;
  try { await saveImageAssets([record]); } catch { stored = false; }
  return { image: { id: record.id, type, ...(imageSizeFromBytes(bytes) || {}) }, stored };
}

export function closeChatImages(chatId) {
  for (const [id, entry] of opened) {
    if (!id.startsWith(imageAssetPrefix(chatId))) continue;
    URL.revokeObjectURL(entry.url);
    opened.delete(id);
  }
}

/** Gives every picture under root its source. Pictures already opened appear at once, without a flash. */
export function mountImages(root) {
  for (const element of root.querySelectorAll('img[data-image-id]')) {
    const id = element.dataset.imageId;
    if (opened.has(id)) { element.src = opened.get(id).url; continue; }
    void openImage(id).then(entry => {
      if (entry) { element.src = entry.url; return; }
      const note = element.ownerDocument.createElement('p');
      note.className = 'image-missing'; note.textContent = '这张图片不在这台设备上。';
      element.replaceWith(note);
    });
  }
}

/** A picture over the request limit is re-encoded as JPEG, and made smaller only if that is not enough. */
export async function sourceForEdit({ blob, record }, { createCanvas = () => document.createElement('canvas') } = {}) {
  if (blob.size <= MAX_SOURCE_IMAGE_BYTES) return bytesToBase64(new Uint8Array(record.data));
  const bitmap = await createImageBitmap(blob);
  try {
    for (const [scale, quality] of [[1, .92], [1, .82], [.75, .85], [.5, .85]]) {
      const canvas = createCanvas();
      canvas.width = Math.round(bitmap.width * scale); canvas.height = Math.round(bitmap.height * scale);
      canvas.getContext('2d').drawImage(bitmap, 0, 0, canvas.width, canvas.height);
      const smaller = await new Promise(resolve => canvas.toBlob(resolve, 'image/jpeg', quality));
      if (smaller && smaller.size <= MAX_SOURCE_IMAGE_BYTES) return bytesToBase64(new Uint8Array(await smaller.arrayBuffer()));
    }
  } finally { bitmap.close?.(); }
  throw new Error('要修改的图片太大，无法发送。');
}

export async function requestImage({ prompt, source = null, signal, onStart = () => {}, fetchImpl = fetch }) {
  const response = await fetchImpl('/api/image', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ prompt, ...(source ? { image: source } : {}) }), signal,
  });
  if (!response.ok) {
    const payload = await response.json().catch(() => null);
    throw new Error(payload?.error?.message || '服务器请求失败，请重试。');
  }
  let result = null, failure = null;
  await consumeStream(response, event => {
    if (event.type === 'start') onStart();
    if (event.type === 'image') result = event.image;
    if (event.type === 'error') failure = event.message;
  }, signal, IMAGE_STREAM);
  if (failure) throw new Error(failure);
  let bytes = null;
  try { bytes = base64ToBytes(result?.data || ''); } catch { /* Reported below as an unusable picture. */ }
  const type = bytes && imageTypeFromBytes(bytes);
  if (!type) throw new Error('图片服务没有返回可用的图片，请重试。');
  return { type, data: bytes.buffer };
}

const EXTENSIONS = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp' };
/** On a phone the share sheet can save straight to Photos. Elsewhere the picture downloads as a file. */
export async function saveImageToDevice(id, { preferShare = false, nav = navigator, now = new Date() } = {}) {
  const entry = await openImage(id);
  if (!entry) return false;
  const name = `my-ai-chat-${now.toISOString().slice(0, 19).replace(/[:T]/g, '-')}.${EXTENSIONS[entry.record.type]}`;
  if (preferShare && nav.canShare) {
    const files = [new File([entry.blob], name, { type: entry.record.type })];
    if (nav.canShare({ files })) {
      try { await nav.share({ files }); return true; }
      catch (error) { if (error?.name === 'AbortError') return true; }
    }
  }
  const anchor = document.createElement('a');
  anchor.href = entry.url; anchor.download = name; anchor.hidden = true;
  document.body.append(anchor); anchor.click(); anchor.remove();
  return true;
}
