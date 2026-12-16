// 0.7.0 unit checks for the pure file code: OCR words to detection text and
// cover boxes, PDF text items to words, the image-only PDF writer, file kinds,
// the ZIP reader, and the text a cleaned page turns into.
// Run: node test/files.test.mjs

import { build } from 'esbuild';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { deflateRawSync } from 'node:zlib';

const dir = path.dirname(fileURLToPath(import.meta.url));
const out = await build({
  stdin: {
    contents: `
      export * from './src/files/ocr-core.ts';
      export { wordsFromItems, multiply, toMatrix } from './src/files/pdf-words.ts';
      export { imagesToPdf } from './src/files/pdf-writer.ts';
      export { fileKind, maxBytes } from './src/files/file-kind.ts';
      export { zipEntries, zipText } from './src/files/office-text.ts';
      export { textWithCovers } from './src/files/file-view.ts';
      export { detect } from './src/detector.ts';
      export { labelWord } from './src/labels.ts';
    `,
    resolveDir: path.join(dir, '..'),
    loader: 'ts',
  },
  bundle: true,
  format: 'esm',
  platform: 'node',
  write: false,
});
const m = await import('data:text/javascript;base64,' + Buffer.from(out.outputFiles[0].text).toString('base64'));

let failed = 0;
function check(name, actual, expected) {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a === e) console.log(`  ok  ${name}`);
  else {
    failed++;
    console.log(`FAIL  ${name}\n      expected ${e}\n      actual   ${a}`);
  }
}

// Tesseract TSV rows: level page block par line word left top width height conf text
const row = (line, word, left, top, width, height, text) => `5\t1\t1\t1\t${line}\t${word}\t${left}\t${top}\t${width}\t${height}\t95\t${text}`;
const TSV = [
  'level\tpage_num\tblock_num\tpar_num\tline_num\tword_num\tleft\ttop\twidth\theight\tconf\ttext',
  '4\t1\t1\t1\t1\t0\t10\t10\t500\t20\t-1\t',
  row(1, 1, 10, 10, 30, 20, 'Mail'),
  row(1, 2, 45, 10, 60, 20, 'ada.obi'),
  row(1, 3, 108, 10, 90, 20, '@example.com'),
  row(1, 4, 300, 10, 60, 20, '0803'), // far right: a table column
  row(2, 1, 10, 40, 40, 20, 'Card'),
  row(2, 2, 55, 40, 50, 20, '4111'),
  row(2, 3, 110, 40, 50, 20, '1111'),
  row(3, 1, 10, 70, 50, 20, '1111'),
  row(3, 2, 65, 70, 50, 20, '1111'),
].join('\n');

const words = m.parseTsv(TSV);
check('tsv: word rows only, in order', words.map((w) => w.text), ['Mail', 'ada.obi', '@example.com', '0803', 'Card', '4111', '1111', '1111', '1111']);
check('tsv: boxes from left/top/width/height', [words[1].x0, words[1].y0, words[1].x1, words[1].y1], [45, 10, 105, 30]);
check('tsv: lines numbered across the page', words.map((w) => w.line), [1, 1, 1, 1, 2, 2, 2, 3, 3]);

const kept = m.pageText(words, false);
check('text: the stray space before "@" is glued back', kept.text.split('\n')[0].startsWith('Mail ada.obi@example.com'), true);
check('text: a wide gap becomes a tab (table columns)', kept.text.split('\n')[0], 'Mail ada.obi@example.com\t0803');
check('text: lines kept', kept.text.split('\n').length, 3);
check('text: lines joined for wrapped values', m.pageText(words, true).text.includes('4111 1111 1111 1111'), true);

const found = m.findOnPage(words, m.detect, 2);
const types = found.map((f) => f.type);
check('find: the email across two OCR words', found.some((f) => f.type === 'EMAIL' && f.value === 'ada.obi@example.com'), true);
check('find: a card wrapped over two lines is found once', types.filter((t) => t === 'CC').length, 1);
const card = found.find((f) => f.type === 'CC');
check('find: and covered on both lines (one box per line)', card?.boxes.length, 2);
const email = found.find((f) => f.type === 'EMAIL');
check('find: the email box spans both words, padded', email && [email.boxes[0].x0, email.boxes[0].x1], [43, 200]);

// A two-column table (label | value): the next row's label is not part of a name.
const TABLE = [
  'level\tpage_num\tblock_num\tpar_num\tline_num\tword_num\tleft\ttop\twidth\theight\tconf\ttext',
  row(1, 1, 10, 10, 50, 20, 'Name'),
  row(1, 2, 200, 10, 45, 20, 'Maya'),
  row(1, 3, 250, 10, 45, 20, 'Chen'),
  row(2, 1, 10, 40, 50, 20, 'Email'),
  row(2, 2, 200, 40, 200, 20, 'maya@northstar.example'),
  row(3, 1, 10, 70, 50, 20, 'Phone'),
  row(3, 2, 200, 70, 20, 20, '+1'),
  row(3, 3, 225, 70, 110, 20, '202-555-0148'),
].join('\n');
const tableWords = m.parseTsv(TABLE);
check('text: a new table row is never joined onto the line above', m.pageText(tableWords, true).text.includes('Chen Email'), false);
const tableFound = m.findOnPage(tableWords, m.detect, 2);
check('find: a name in a table stops at the end of its cell', tableFound.filter((f) => f.type === 'NAME').map((f) => f.value), ['Maya Chen']);
check('find: no finding covers the next row\'s label', tableFound.some((f) => f.words.includes(3)), false);
check('find: the email and phone rows are still found', ['EMAIL', 'PHONE'].every((t) => tableFound.some((f) => f.type === t)), true);

// Part of a word: "email:ada@x.io" read as one word, only the address covered.
const one = [{ text: 'email:ada@x.io', x0: 0, y0: 0, x1: 140, y1: 20, line: 1 }];
const partial = m.findOnPage(one, m.detect, 0);
const pb = partial[0]?.boxes[0];
check('find: part of a word is covered in proportion', pb ? pb.x0 > 40 && pb.x0 < 60 && pb.x1 === 140 : 'none', true);

check('boxAround: one box per line', m.boxAround(words, [5, 6, 7], 1).length, 2);
check('scaleBox: scaled and clipped to the image', m.scaleBox({ x0: -5, y0: 10, x1: 90, y1: 30 }, 2, 150, 100), { x0: 0, y0: 20, x1: 150, y1: 60 });

const measure = (t, size) => t.length * size * 0.5;
const fit = m.fitText('[Email 1]', { x0: 0, y0: 0, x1: 200, y1: 20 }, measure);
check('fitText: about the original text size when it fits', fit.size, 19);
const tight = m.fitText('[Email 1]', { x0: 0, y0: 0, x1: 30, y1: 20 }, measure);
check('fitText: shrinks to the box width', tight.size <= 6 || measure(tight.text, tight.size) <= 30 * 0.96, true);

// PDF text items → words, in canvas pixels.
const vp = [1.5, 0, 0, -1.5, 0, 1188]; // scale 1.5, y flipped (US Letter 792 pt tall)
const items = [{ str: 'Call 0801 234 5678', transform: [12, 0, 0, 12, 72, 700], width: 108, hasEOL: true }];
const pw = m.wordsFromItems(items, vp, 1.5, measure);
check('pdf words: split on spaces', pw.map((w) => w.text), ['Call', '0801', '234', '5678']);
check('pdf words: x from the run origin, scaled', Math.round(pw[0].x0), 108);
check('pdf words: the run ends where the PDF says', Math.round(pw[3].x1), 108 + 162);
check('pdf words: one line', new Set(pw.map((w) => w.line)).size, 1);
check('pdf words: a bad matrix is skipped, not a crash', m.wordsFromItems([{ str: 'x', transform: [1, 2], width: 1 }], vp, 1.5, measure), []);
check('matrix: multiply', m.multiply([2, 0, 0, 2, 0, 0], [1, 0, 0, 1, 5, 7]), [2, 0, 0, 2, 10, 14]);

// The image-only PDF writer: valid structure and byte-exact xref offsets.
const jpeg = Uint8Array.from([0xff, 0xd8, 0xff, 0xd9]);
const pdf = Buffer.from(m.imagesToPdf([
  { jpeg, pixelWidth: 10, pixelHeight: 20, width: 7.5, height: 15 },
  { jpeg, pixelWidth: 10, pixelHeight: 20, width: 612, height: 792 },
]));
const text = pdf.toString('latin1');
check('pdf: header and trailer', [text.startsWith('%PDF-1.4'), text.trimEnd().endsWith('%%EOF')], [true, true]);
check('pdf: two pages', /\/Count 2\b/.test(text), true);
check('pdf: images as JPEG, nothing else', (text.match(/\/Filter \/DCTDecode/g) ?? []).length, 2);
check('pdf: no text operators (nothing to copy out)', /\bTj\b|\bTJ\b|\/Font/.test(text), false);
const startxref = Number(/startxref\n(\d+)/.exec(text)?.[1]);
check('pdf: startxref points at the xref table', text.slice(startxref, startxref + 4), 'xref');
const offsets = [...text.slice(startxref).matchAll(/^(\d{10}) 00000 n $/gm)].map((x) => Number(x[1]));
check('pdf: every xref offset lands on its object', offsets.every((o, i) => text.slice(o).startsWith(`${i + 1} 0 obj`)), true);

// File kinds.
check('kind: images', ['a.png', 'b.JPG', 'c.webp'].map((n) => m.fileKind({ name: n, type: '' })), ['image', 'image', 'image']);
check('kind: by type when the name says nothing', m.fileKind({ name: 'paste', type: 'image/png' }), 'image');
check('kind: PDF, Office, text', ['a.pdf', 'b.docx', 'c.xlsx', 'd.pptx', 'e.csv', 'f.env'].map((n) => m.fileKind({ name: n, type: '' })), ['pdf', 'docx', 'xlsx', 'pptx', 'text', 'text']);
check('kind: SVG, HEIC, ZIP are not read', ['a.svg', 'b.heic', 'c.zip'].map((n) => m.fileKind({ name: n, type: n.endsWith('svg') ? 'image/svg+xml' : '' })), [null, null, null]);
check('kind: limits', [m.maxBytes('image'), m.maxBytes('text')].map((b) => b / 1024 / 1024), [30, 5]);

// The ZIP reader (Office files).
function zipOf(name, body) {
  const data = Buffer.from(body);
  const packed = deflateRawSync(data);
  const n = Buffer.from(name);
  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(8, 8); local.writeUInt32LE(packed.length, 18); local.writeUInt16LE(n.length, 26);
  const central = Buffer.alloc(46);
  central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE(8, 10); central.writeUInt32LE(packed.length, 20); central.writeUInt16LE(n.length, 28);
  const cd = Buffer.concat([central, n]);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(1, 8); end.writeUInt16LE(1, 10); end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(30 + n.length + packed.length, 16);
  return new Uint8Array(Buffer.concat([local, n, packed, cd, end]));
}
const z = zipOf('word/document.xml', '<w:document>hello</w:document>');
const entries = m.zipEntries(z);
check('zip: lists its entries', entries.map((e) => e.name), ['word/document.xml']);
check('zip: inflates an entry', await m.zipText(z, entries[0]), '<w:document>hello</w:document>');
let notZip = '';
try { m.zipEntries(new Uint8Array(100)); } catch (e) { notZip = e.message; }
check('zip: a file that is not a ZIP says so', notZip, 'not a zip archive');

// A cleaned page as text: each cover's text once, where its first word was.
const pageWords = m.parseTsv([row(1, 1, 0, 0, 40, 20, 'Hi'), row(1, 2, 45, 0, 40, 20, 'Bola'), row(1, 3, 90, 0, 40, 20, 'Ade,'), row(1, 4, 135, 0, 60, 20, 'welcome')].join('\n'));
check('text: a two-word cover reads as its label once',
  m.textWithCovers(pageWords, [{ id: 1, words: [1, 2], boxes: [], action: 'label', text: '[Name 1]' }]), 'Hi [Name 1] welcome');
check('text: a black box reads [redacted]',
  m.textWithCovers(pageWords, [{ id: 2, words: [3], boxes: [], action: 'redact', text: '' }]), 'Hi Bola Ade, [redacted]');
check('text: a drawn area hides the words under it',
  m.textWithCovers(pageWords, [{ id: 3, words: [], boxes: [{ x0: 0, y0: 0, x1: 50, y1: 30 }], action: 'redact', text: '' }]), '[redacted] Bola Ade, welcome');

check('labels: a hand-picked value of no known kind is an Item', m.labelWord('SELECTION'), 'Item');

console.log(failed === 0 ? 'all files tests passed' : `${failed} files test(s) FAILED`);
process.exit(failed === 0 ? 0 : 1);
