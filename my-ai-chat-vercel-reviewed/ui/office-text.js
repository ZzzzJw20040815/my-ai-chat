// Gemini does not read Word, Excel or PowerPoint files, so their text is taken out here, in the browser.
// The newer formats are ZIP archives of XML. Pictures, charts and layout are not part of the result.
const MAX_UNPACKED_BYTES = 60_000_000;
const MAX_COLUMNS = 16_384;

const ascii = bytes => String.fromCharCode(...bytes);
export const isZip = bytes => bytes.length > 22 && ascii(bytes.subarray(0, 4)) === 'PK\x03\x04';

/** Names and positions from the archive's central directory. */
function zipEntries(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let end = bytes.length - 22;
  while (end >= 0 && end > bytes.length - 65_600 && view.getUint32(end, true) !== 0x06054b50) end--;
  if (end < 0 || view.getUint32(end, true) !== 0x06054b50) throw new Error('Not a ZIP archive');
  const entries = new Map();
  let offset = view.getUint32(end + 16, true);
  for (let left = view.getUint16(end + 10, true); left > 0 && view.getUint32(offset, true) === 0x02014b50; left--) {
    const nameLength = view.getUint16(offset + 28, true);
    entries.set(new TextDecoder().decode(bytes.subarray(offset + 46, offset + 46 + nameLength)), {
      method: view.getUint16(offset + 10, true), size: view.getUint32(offset + 20, true), start: view.getUint32(offset + 42, true),
    });
    offset += 46 + nameLength + view.getUint16(offset + 30, true) + view.getUint16(offset + 32, true);
  }
  return entries;
}

function zipReader(bytes) {
  const entries = zipEntries(bytes), view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let unpacked = 0;
  const keep = size => { unpacked += size; if (unpacked > MAX_UNPACKED_BYTES) throw new Error('Archive is too large'); };
  return {
    has: name => entries.has(name),
    async xml(name) {
      const entry = entries.get(name);
      if (!entry) return null;
      const start = entry.start + 30 + view.getUint16(entry.start + 26, true) + view.getUint16(entry.start + 28, true);
      const packed = bytes.subarray(start, start + entry.size), decoder = new TextDecoder();
      let text = '';
      if (entry.method === 0) { keep(packed.length); text = decoder.decode(packed); }
      else if (entry.method === 8) {
        // Counted while it unpacks, so a tiny file cannot grow without limit.
        const reader = new Blob([packed]).stream().pipeThrough(new DecompressionStream('deflate-raw')).getReader();
        for (let part = await reader.read(); !part.done; part = await reader.read()) {
          keep(part.value.length); text += decoder.decode(part.value, { stream: true });
        }
        text += decoder.decode();
      } else throw new Error('Unsupported compression');
      const parsed = new DOMParser().parseFromString(text, 'application/xml');
      if (parsed.getElementsByTagName('parsererror').length) throw new Error('Damaged XML');
      return parsed;
    },
  };
}

const local = element => element.localName;
const childrenNamed = (element, name) => element ? [...element.children].filter(child => local(child) === name) : [];
const allNamed = (root, name) => root ? [...root.getElementsByTagNameNS('*', name)] : [];
const attribute = (element, name) => [...element.attributes].find(item => item.localName === name && item.prefix)?.value;

/** Follows the relationships of one part, for example the sheets of a workbook in their real order. */
async function relatedParts(zip, folder, part) {
  const relations = await zip.xml(`${folder}/_rels/${part}.rels`);
  return new Map(allNamed(relations, 'Relationship').map(item => {
    const target = item.getAttribute('Target') || '';
    return [item.getAttribute('Id'), target.startsWith('/') ? target.slice(1) : `${folder}/${target}`.replace(/[^/]+\/\.\.\//g, '')];
  }));
}

// Word and PowerPoint both use paragraphs (p), runs of text (t), tabs, line breaks and tables (tbl, tr, tc).
function inlineText(element) {
  let text = '';
  for (const child of element.children) {
    const name = local(child);
    if (name === 't') text += child.textContent;
    else if (name === 'tab') text += '\t';
    else if (name === 'br' || name === 'cr') text += '\n';
    // Deleted text stays in the file with tracked changes, and alternative content repeats what was already read.
    else if (!['del', 'moveFrom', 'Fallback', 'pPr', 'rPr'].includes(name)) text += inlineText(child);
  }
  return text;
}
function blockText(element, lines = []) {
  for (const child of element.children) {
    const name = local(child);
    if (name === 'p') lines.push(inlineText(child));
    else if (name === 'tbl') {
      for (const row of childrenNamed(child, 'tr')) {
        lines.push(childrenNamed(row, 'tc').map(cell => blockText(cell).join(' ').replace(/\s+/g, ' ').trim()).join(' | '));
      }
    } else if (!['del', 'moveFrom', 'Fallback'].includes(name)) blockText(child, lines);
  }
  return lines;
}

async function wordText(zip) {
  return blockText((await zip.xml('word/document.xml')).documentElement).join('\n');
}

async function slidesText(zip) {
  const show = await zip.xml('ppt/presentation.xml'), parts = await relatedParts(zip, 'ppt', 'presentation.xml');
  const slides = [];
  for (const [index, item] of allNamed(show, 'sldId').entries()) {
    const slide = await zip.xml(parts.get(attribute(item, 'id')) || '');
    if (slide) slides.push(`## 第 ${index + 1} 页\n` + blockText(slide.documentElement).filter(line => line.trim()).join('\n'));
  }
  return slides.join('\n\n');
}

const BUILT_IN_DATES = new Set([14, 15, 16, 17, 18, 19, 20, 21, 22, 27, 28, 29, 30, 31, 32, 33, 34, 35, 36, 45, 46, 47, 50, 51, 52, 53, 54, 55, 56, 57, 58]);
/** Which cell styles are dates. Excel stores a date as a plain number, which would mean nothing to the model. */
async function dateStyles(zip) {
  const styles = await zip.xml('xl/styles.xml');
  const custom = new Map(allNamed(styles, 'numFmt').map(item => [Number(item.getAttribute('numFmtId')),
    /[ymdhs]/i.test((item.getAttribute('formatCode') || '').replace(/"[^"]*"|\[[^\]]*\]|\\./g, ''))]));
  return childrenNamed(allNamed(styles, 'cellXfs')[0], 'xf').map(item => {
    const id = Number(item.getAttribute('numFmtId'));
    return custom.get(id) ?? BUILT_IN_DATES.has(id);
  });
}
function excelDate(serial, from1904) {
  const time = Math.round((serial + (from1904 ? 1462 : 0) - 25569) * 86400) * 1000;
  const date = new Date(time);
  if (Number.isNaN(time) || Number.isNaN(date.getTime())) return String(serial);
  const [day, clock] = date.toISOString().slice(0, 19).split('T');
  if (serial < 1) return clock;
  return clock === '00:00:00' ? day : `${day} ${clock}`;
}
function columnIndex(reference) {
  const letters = /^[A-Z]+/.exec(reference || '')?.[0];
  return letters ? [...letters].reduce((total, letter) => total * 26 + letter.charCodeAt(0) - 64, 0) - 1 : -1;
}
async function workbookText(zip) {
  const book = await zip.xml('xl/workbook.xml'), parts = await relatedParts(zip, 'xl', 'workbook.xml');
  const shared = allNamed(await zip.xml('xl/sharedStrings.xml'), 'si').map(item => sharedText(item));
  const dates = await dateStyles(zip);
  const from1904 = ['1', 'true'].includes(allNamed(book, 'workbookPr')[0]?.getAttribute('date1904'));
  const value = cell => {
    const type = cell.getAttribute('t'), raw = childrenNamed(cell, 'v')[0]?.textContent ?? '';
    // Files written by programs can hold a formula that was never calculated.
    const formula = childrenNamed(cell, 'f')[0]?.textContent;
    if (!raw && formula && type !== 'str') return '=' + formula;
    if (type === 's') return shared[Number(raw)] ?? '';
    if (type === 'inlineStr') return sharedText(childrenNamed(cell, 'is')[0]);
    if (type === 'b') return raw === '1' ? 'TRUE' : 'FALSE';
    if (raw && (!type || type === 'n') && dates[Number(cell.getAttribute('s') || 0)]) return excelDate(Number(raw), from1904);
    return raw;
  };
  const sheets = [];
  for (const item of allNamed(book, 'sheet')) {
    const sheet = await zip.xml(parts.get(attribute(item, 'id')) || '');
    if (!sheet) continue;
    const rows = allNamed(sheet, 'row').map(row => {
      const cells = [];
      for (const cell of childrenNamed(row, 'c')) {
        const column = columnIndex(cell.getAttribute('r'));
        cells[column >= 0 && column < MAX_COLUMNS ? column : cells.length] = value(cell).replace(/[\t\r\n]+/g, ' ');
      }
      return Array.from(cells, cell => cell ?? '').join('\t').trimEnd();
    });
    const hidden = item.getAttribute('state')?.toLowerCase().includes('hidden') ? '（隐藏的工作表）' : '';
    sheets.push(`## 工作表：${item.getAttribute('name') || ''}${hidden}\n` + rows.filter(Boolean).join('\n'));
  }
  return sheets.join('\n\n');
}
// Phonetic guides (rPh) repeat the text in another script.
function sharedText(item) {
  return item ? [...childrenNamed(item, 't'), ...childrenNamed(item, 'r').flatMap(run => childrenNamed(run, 't'))].map(part => part.textContent).join('') : '';
}

/** The text of a .docx, .xlsx or .pptx file, or null when the archive is something else. */
export async function officeText(bytes) {
  const zip = zipReader(bytes);
  if (zip.has('word/document.xml')) return wordText(zip);
  if (zip.has('xl/workbook.xml')) return workbookText(zip);
  if (zip.has('ppt/presentation.xml')) return slidesText(zip);
  return null;
}
