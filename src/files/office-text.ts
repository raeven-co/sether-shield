// The text of Word, Excel and PowerPoint files (.docx, .xlsx, .pptx).
//
// Office files are ZIP archives of XML. This reads the archive with the
// browser's own DecompressionStream (no library) and pulls the text out in
// reading order: paragraphs on their own lines, table and sheet cells split
// by tabs, so the detector sees the same shape a person would paste.
// The text then goes through the Composer like any prompt.

interface ZipEntry {
  name: string;
  method: number;
  compressedSize: number;
  localOffset: number;
}

/** The archive's table of contents (central directory). Throws on a file
 *  that is not a ZIP, or one that is encrypted or uses ZIP64. */
export function zipEntries(bytes: Uint8Array): ZipEntry[] {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let eocd = -1;
  for (let i = bytes.length - 22; i >= Math.max(0, bytes.length - 65_557); i--) {
    if (view.getUint32(i, true) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error('not a zip archive');
  const count = view.getUint16(eocd + 10, true);
  let at = view.getUint32(eocd + 16, true);
  const entries: ZipEntry[] = [];
  for (let n = 0; n < count; n++) {
    if (at + 46 > bytes.length || view.getUint32(at, true) !== 0x02014b50) throw new Error('damaged zip archive');
    const flags = view.getUint16(at + 8, true);
    if (flags & 1) throw new Error('encrypted');
    const nameLen = view.getUint16(at + 28, true);
    const extraLen = view.getUint16(at + 30, true);
    const commentLen = view.getUint16(at + 32, true);
    entries.push({
      name: new TextDecoder().decode(bytes.subarray(at + 46, at + 46 + nameLen)),
      method: view.getUint16(at + 10, true),
      compressedSize: view.getUint32(at + 20, true),
      localOffset: view.getUint32(at + 42, true),
    });
    at += 46 + nameLen + extraLen + commentLen;
  }
  return entries;
}

/** One file out of the archive, as text. */
export async function zipText(bytes: Uint8Array, entry: ZipEntry): Promise<string> {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const at = entry.localOffset;
  if (view.getUint32(at, true) !== 0x04034b50) throw new Error('damaged zip archive');
  const start = at + 30 + view.getUint16(at + 26, true) + view.getUint16(at + 28, true);
  const data = bytes.slice(start, start + entry.compressedSize);
  if (entry.method === 0) return new TextDecoder().decode(data);
  if (entry.method !== 8) throw new Error('unsupported compression');
  const stream = new Blob([data]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
  return new Response(stream).text();
}

const W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
const A = 'http://schemas.openxmlformats.org/drawingml/2006/main';
const S = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';

function parseXml(xml: string): Document {
  const doc = new DOMParser().parseFromString(xml, 'application/xml');
  if (doc.getElementsByTagName('parsererror').length) throw new Error('damaged document');
  return doc;
}

/** Word: paragraphs in document order (body, tables, text boxes, content
 *  controls). Table rows become tab-separated cells; tracked deletions and
 *  field codes are left out, as Word shows them. */
export function wordXmlText(xml: string): string {
  const doc = parseXml(xml);

  const paragraph = (p: Element): string[] => {
    let line = '';
    const boxes: string[] = [];
    const walk = (node: Element): void => {
      for (const child of Array.from(node.children)) {
        if (child.namespaceURI === W) {
          const name = child.localName;
          if (name === 't') { line += child.textContent ?? ''; continue; }
          if (name === 'tab') { line += '\t'; continue; }
          if (name === 'br' || name === 'cr') { line += '\n'; continue; }
          if (name === 'delText' || name === 'instrText') continue;
          if (name === 'txbxContent') { boxes.push(...blocks(child)); continue; }
        }
        walk(child);
      }
    };
    walk(p);
    return [line, ...boxes];
  };

  const blocks = (el: Element): string[] => {
    const lines: string[] = [];
    for (const child of Array.from(el.children)) {
      if (child.namespaceURI === W && child.localName === 'p') lines.push(...paragraph(child));
      else if (child.namespaceURI === W && child.localName === 'tbl') {
        for (const tr of Array.from(child.children).filter((c) => c.localName === 'tr')) {
          const cells = Array.from(tr.children).filter((c) => c.localName === 'tc');
          lines.push(cells.map((tc) => blocks(tc).join(' ').trim()).join('\t'));
        }
      } else lines.push(...blocks(child));
    }
    return lines;
  };

  return blocks(doc.documentElement).join('\n');
}

/** PowerPoint: one slide's paragraphs. */
export function slideXmlText(xml: string): string {
  const doc = parseXml(xml);
  return Array.from(doc.getElementsByTagNameNS(A, 'p'))
    .map((p) => Array.from(p.getElementsByTagNameNS(A, 't')).map((t) => t.textContent ?? '').join(''))
    .filter((line) => line.trim())
    .join('\n');
}

/** Excel: one sheet, rows on lines, cells split by tabs. */
export function sheetXmlText(xml: string, shared: readonly string[]): string {
  const doc = parseXml(xml);
  const rows: string[] = [];
  for (const row of Array.from(doc.getElementsByTagNameNS(S, 'row'))) {
    const cells: string[] = [];
    for (const c of Array.from(row.getElementsByTagNameNS(S, 'c'))) {
      const type = c.getAttribute('t');
      const v = c.getElementsByTagNameNS(S, 'v')[0]?.textContent ?? '';
      if (type === 's') cells.push(shared[Number(v)] ?? '');
      else if (type === 'inlineStr') cells.push(Array.from(c.getElementsByTagNameNS(S, 't')).map((t) => t.textContent ?? '').join(''));
      else cells.push(v);
    }
    if (cells.some((x) => x.trim())) rows.push(cells.join('\t'));
  }
  return rows.join('\n');
}

function sharedStrings(xml: string): string[] {
  const doc = parseXml(xml);
  return Array.from(doc.getElementsByTagNameNS(S, 'si')).map((si) =>
    Array.from(si.getElementsByTagNameNS(S, 't')).map((t) => t.textContent ?? '').join(''),
  );
}

/** Natural order for numbered parts: slide2 before slide10. */
function byNumber(a: string, b: string): number {
  const n = (s: string): number => Number(/(\d+)\.xml$/.exec(s)?.[1] ?? 0);
  return n(a) - n(b) || a.localeCompare(b);
}

export type OfficeKind = 'docx' | 'xlsx' | 'pptx';

/** All the text of an Office file, in reading order. */
export async function officeText(bytes: Uint8Array, kind: OfficeKind): Promise<string> {
  const entries = zipEntries(bytes);
  const read = (name: string): Promise<string> | null => {
    const e = entries.find((x) => x.name === name);
    return e ? zipText(bytes, e) : null;
  };
  const parts: string[] = [];
  if (kind === 'docx') {
    const names = entries.map((e) => e.name);
    const order = [
      ...names.filter((n) => /^word\/header\d*\.xml$/.test(n)).sort(byNumber),
      'word/document.xml',
      ...names.filter((n) => /^word\/(footnotes|endnotes|comments)\.xml$/.test(n)),
      ...names.filter((n) => /^word\/footer\d*\.xml$/.test(n)).sort(byNumber),
    ];
    for (const name of order) {
      const xml = await read(name);
      if (xml) parts.push(wordXmlText(xml));
    }
  } else if (kind === 'pptx') {
    const slides = entries.map((e) => e.name).filter((n) => /^ppt\/slides\/slide\d+\.xml$/.test(n)).sort(byNumber);
    for (const name of slides) parts.push(slideXmlText(await zipText(bytes, entries.find((e) => e.name === name)!)));
  } else {
    const shared = await read('xl/sharedStrings.xml');
    const strings = shared ? sharedStrings(shared) : [];
    const sheets = entries.map((e) => e.name).filter((n) => /^xl\/worksheets\/sheet\d+\.xml$/.test(n)).sort(byNumber);
    for (const name of sheets) parts.push(sheetXmlText(await zipText(bytes, entries.find((e) => e.name === name)!), strings));
  }
  return parts.map((p) => p.trim()).filter(Boolean).join('\n\n');
}
