export const IMAGE_MODEL = 'meta/muse-image-2.0';
export const IMAGE_MODEL_NAME = 'Muse Image 2.0';
export const IMAGE_TYPES = Object.freeze(['image/png', 'image/jpeg', 'image/webp']);
export const MAX_IMAGE_PROMPT_CHARS = 8000;
// Vercel rejects request bodies over 4.5 MB. Base64 adds a third, so the browser
// shrinks a source picture above this size before sending it back for an edit.
export const MAX_SOURCE_IMAGE_BYTES = 3_100_000;
export const MAX_IMAGE_BODY_BYTES = 4_400_000;
// What the text model sees in place of a picture, so a chat can move between both.
export const IMAGE_CONTEXT_NOTE = '[图片已由图片工具生成。这条回复只有图片，没有文字。]';

const ascii = (bytes, start, length) => String.fromCharCode(...bytes.subarray(start, start + length));

/** The type is read from the bytes. A declared type is never trusted. */
export function imageTypeFromBytes(bytes) {
  if (!(bytes instanceof Uint8Array) || bytes.length < 16) return null;
  if (bytes[0] === 0x89 && ascii(bytes, 1, 3) === 'PNG') return 'image/png';
  if (bytes[0] === 0xFF && bytes[1] === 0xD8 && bytes[2] === 0xFF) return 'image/jpeg';
  if (ascii(bytes, 0, 4) === 'RIFF' && ascii(bytes, 8, 4) === 'WEBP') return 'image/webp';
  return null;
}

function jpegSize(bytes, view) {
  let offset = 2;
  while (offset + 9 < bytes.length) {
    if (bytes[offset] !== 0xFF) return null;
    const marker = bytes[offset + 1];
    if (marker === 0xFF) { offset += 1; continue; }
    // SOF0 to SOF15 carry the size, except DHT (C4), JPG (C8) and DAC (CC).
    if (marker >= 0xC0 && marker <= 0xCF && ![0xC4, 0xC8, 0xCC].includes(marker)) {
      return { width: view.getUint16(offset + 7), height: view.getUint16(offset + 5) };
    }
    offset += 2 + view.getUint16(offset + 2);
  }
  return null;
}

function webpSize(bytes, view) {
  if (bytes.length < 30) return null;
  const chunk = ascii(bytes, 12, 4);
  if (chunk === 'VP8X') {
    return {
      width: 1 + view.getUint16(24, true) + (bytes[26] << 16),
      height: 1 + view.getUint16(27, true) + (bytes[29] << 16),
    };
  }
  if (chunk === 'VP8L') {
    const bits = view.getUint32(21, true);
    return { width: 1 + (bits & 0x3FFF), height: 1 + ((bits >>> 14) & 0x3FFF) };
  }
  if (chunk === 'VP8 ') return { width: view.getUint16(26, true) & 0x3FFF, height: view.getUint16(28, true) & 0x3FFF };
  return null;
}

/** Pixel size from the file header, so the chat can reserve room before the picture loads. */
export function imageSizeFromBytes(bytes) {
  const type = imageTypeFromBytes(bytes);
  if (!type) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const size = type === 'image/png'
    ? (bytes.length >= 24 ? { width: view.getUint32(16), height: view.getUint32(20) } : null)
    : type === 'image/jpeg' ? jpegSize(bytes, view) : webpSize(bytes, view);
  return validDimension(size?.width) && validDimension(size?.height) ? size : null;
}

export function bytesToBase64(bytes) {
  let binary = '';
  for (let start = 0; start < bytes.length; start += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(start, start + 0x8000));
  }
  return btoa(binary);
}

export function base64ToBytes(text) {
  const binary = atob(text);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index);
  return bytes;
}

const validDimension = value => Number.isInteger(value) && value > 0 && value <= 20000;
// The prefix keeps pictures apart from the wallpaper, which shares the same store.
export const validImageId = value => typeof value === 'string' && /^image:[^\s]+$/.test(value) && value.length <= 400;
export const imageAssetPrefix = chatId => `image:${chatId}:`;

export function storedImageFields(record) {
  const image = record?.image;
  if (!image || typeof image !== 'object' || !validImageId(image.id) || !IMAGE_TYPES.includes(image.type)) return {};
  const sized = validDimension(image.width) && validDimension(image.height);
  return { image: { id: image.id, type: image.type, ...(sized ? { width: image.width, height: image.height } : {}) } };
}

/** Marks a user message as a picture request. baseId is the picture it edits, or null for a new one. */
export function storedImageRequest(message) {
  const request = message?.imageRequest;
  if (message?.role !== 'user' || !request || typeof request !== 'object') return {};
  return { imageRequest: { baseId: validImageId(request.baseId) ? request.baseId : null } };
}
