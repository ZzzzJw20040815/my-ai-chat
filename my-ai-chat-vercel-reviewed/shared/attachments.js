import { IMAGE_TYPES, imageTypeFromBytes, validImageId } from './image.js';

export const PDF_TYPE = 'application/pdf';
export const TEXT_TYPE = 'text/plain';
export const ATTACHMENT_TYPES = Object.freeze([...IMAGE_TYPES, 'image/heic', 'image/heif', PDF_TYPE, TEXT_TYPE]);
export const MAX_ATTACHMENTS = 10;
// Vercel rejects request bodies over 4.5 MB. Files travel as raw bytes, next to the conversation itself.
export const MAX_ATTACHMENT_BODY_BYTES = 4_400_000;
export const MAX_MESSAGE_ATTACHMENT_BYTES = 4_000_000;
export const MAX_FILE_TEXT_CHARS = 500_000;
export const MAX_REQUEST_TEXT_CHARS = 1_000_000;

const ascii = (bytes, start, length) => String.fromCharCode(...bytes.subarray(start, start + length));
const HEIC_BRANDS = new Set(['heic', 'heix', 'heim', 'heis', 'hevc', 'hevx']);

function heifType(bytes) {
  if (bytes.length < 16 || ascii(bytes, 4, 4) !== 'ftyp') return null;
  const brand = ascii(bytes, 8, 4);
  if (HEIC_BRANDS.has(brand)) return 'image/heic';
  if (!['mif1', 'msf1'].includes(brand)) return null;
  // AVIF shares these brands, and Gemini does not read AVIF.
  const end = Math.min(bytes.length, new DataView(bytes.buffer, bytes.byteOffset).getUint32(0), 128);
  for (let offset = 16; offset + 4 <= end; offset += 4) if (HEIC_BRANDS.has(ascii(bytes, offset, 4))) return 'image/heif';
  return null;
}

/** UTF-8 text, or null for anything else. Binary files can be valid UTF-8 by accident, but they contain NUL. */
export function utf8Text(bytes) {
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    return text.includes('\0') ? null : text;
  } catch { return null; }
}

/** What Gemini can read, told from the bytes alone. Names and declared types are never trusted. */
export function binaryAttachmentType(bytes) {
  const type = imageTypeFromBytes(bytes) || heifType(bytes);
  if (type) return type;
  // Some PDFs start with a few stray bytes. A text file that only mentions the marker is still text.
  const header = ascii(bytes, 0, Math.min(bytes.length, 1024)).indexOf('%PDF-');
  return header === 0 || header > 0 && utf8Text(bytes) === null ? PDF_TYPE : null;
}

export function attachmentName(value) {
  const name = typeof value === 'string'
    ? value.replace(/[\u0000-\u001f\u007f-\u009f\u200e\u200f\u2028-\u202e\u2066-\u2069]+/g, ' ').trim() : '';
  const characters = [...(name || '附件')];
  return characters.length <= 120 ? characters.join('') : characters.slice(0, 80).join('') + '…' + characters.slice(-39).join('');
}

export const validFileId = value => typeof value === 'string' && /^file:[^\s]+$/.test(value) && value.length <= 400;
export const fileAssetPrefix = chatId => `file:${chatId}:`;
/** Pictures the page can show have image: ids, whoever made them. Everything else has file: ids. */
export const validAsset = (id, type) => validImageId(id) ? IMAGE_TYPES.includes(type)
  : validFileId(id) && ATTACHMENT_TYPES.includes(type) && !IMAGE_TYPES.includes(type);
export const isPicture = attachment => validImageId(attachment?.id);

const positive = value => Number.isInteger(value) && value > 0;
export function storedAttachments(message) {
  if (message?.role !== 'user' || !Array.isArray(message.attachments)) return {};
  const attachments = message.attachments.filter(item => item && typeof item === 'object' && validAsset(item.id, item.type))
    .slice(0, MAX_ATTACHMENTS).map(item => ({
      id: item.id, name: attachmentName(item.name), type: item.type,
      size: positive(item.size) ? item.size : 0,
      ...(positive(item.width) && positive(item.height) ? { width: item.width, height: item.height } : {}),
      ...(item.extracted === true ? { extracted: true } : {}),
    }));
  return attachments.length ? { attachments } : {};
}
