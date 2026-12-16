// From words on a page (OCR'd from an image, or a PDF's own text) to the
// boxes that hide what the detector flags. Pure functions: the Composer, the
// offscreen file check and the tests all use these.
//
// Accuracy rules from the 2026-11-17 feasibility run (raeven/_research/
// 2026-11-17-ocr: 30/30 planted values covered at 1x and 2x):
//  1. OCR puts a space before "@" ("tunde.bakare @mail.dev"): glue it back.
//  2. Table cells come out joined by one space, so a phone ran on into a
//     card number: a wide gap between words becomes a tab.
//  3. A value wrapped onto the next line: detect on the text with lines kept
//     AND with lines joined, and cover both. Never join into a line that has
//     its own columns: that is the next table row, not a wrapped value (a name
//     ran on into the next row's "Email" label).
//  4. One solid box per line per finding, padded. Never a blur: blurred text
//     can be read back.

export interface Box {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

export interface PageWord extends Box {
  text: string;
  /** Lines are numbered across the page; words of one line share it. */
  line: number;
}

/** Words from Tesseract's TSV output (level-5 rows), in reading order. */
export function parseTsv(tsv: string): PageWord[] {
  const words: PageWord[] = [];
  const lineIds = new Map<string, number>();
  for (const row of tsv.split('\n')) {
    const cols = row.split('\t');
    if (cols.length < 12 || cols[0] !== '5') continue;
    const text = cols.slice(11).join('\t').trim();
    if (!text) continue;
    const key = cols.slice(1, 5).join('.');
    if (!lineIds.has(key)) lineIds.set(key, lineIds.size + 1);
    const left = Number(cols[6]);
    const top = Number(cols[7]);
    const width = Number(cols[8]);
    const height = Number(cols[9]);
    if (![left, top, width, height].every(Number.isFinite)) continue;
    words.push({ text, x0: left, y0: top, x1: left + width, y1: top + height, line: lineIds.get(key)! });
  }
  return words;
}

/** Where each word sits in the detection text. */
export interface WordSpan {
  start: number;
  end: number;
  word: number;
}

export interface PageText {
  text: string;
  spans: WordSpan[];
}

/** Tallest word per line: "a" is shorter than "A", the gap rule needs the line. */
function lineHeights(words: readonly PageWord[]): Map<number, number> {
  const heights = new Map<number, number>();
  for (const w of words) heights.set(w.line, Math.max(heights.get(w.line) ?? 0, w.y1 - w.y0));
  return heights;
}

/** A gap between two words of one line wide enough to be a column break. */
function isCellGap(w: PageWord, next: PageWord, heights: Map<number, number>): boolean {
  return next.x0 - w.x1 > (heights.get(w.line) ?? 0) * 1.2;
}

/** Lines with a column break of their own: table rows such as "Email | x@y.z". */
function linesWithCells(words: readonly PageWord[], heights: Map<number, number>): Set<number> {
  const lines = new Set<number>();
  words.forEach((w, i) => {
    const next = words[i + 1];
    if (next && next.line === w.line && isCellGap(w, next, heights)) lines.add(w.line);
  });
  return lines;
}

/** The text the detector reads, with each word's offsets. `joinLines` puts a
 *  space between lines (a value wrapped onto the next one), else a newline.
 *  A line with columns of its own starts a new row, so it is never joined. */
export function pageText(words: readonly PageWord[], joinLines: boolean): PageText {
  const heights = lineHeights(words);
  const rows = joinLines ? linesWithCells(words, heights) : new Set<number>();
  let text = '';
  const spans: WordSpan[] = [];
  words.forEach((w, i) => {
    const start = text.length;
    text += w.text;
    spans.push({ start, end: text.length, word: i });
    const next = words[i + 1];
    if (!next) return;
    if (next.line !== w.line) text += joinLines && !rows.has(next.line) ? ' ' : '\n';
    else if (w.text.endsWith('@') || next.text.startsWith('@')) text += '';
    else text += isCellGap(w, next, heights) ? '\t' : ' ';
  });
  return { text, spans };
}

/** Boxes over the characters [start, end) of the page text: one per line,
 *  padded. Part of a word ("email:jane@x.com" read as one) is covered in
 *  proportion, with half a character to spare on each side. */
export function boxesFor(range: { start: number; end: number }, page: PageText, words: readonly PageWord[], pad: number): Box[] {
  const byLine = new Map<number, Box>();
  for (const span of page.spans) {
    if (span.end <= range.start || span.start >= range.end) continue;
    const w = words[span.word];
    if (!w) continue;
    const len = Math.max(1, span.end - span.start);
    const charW = (w.x1 - w.x0) / len;
    const from = Math.max(0, range.start - span.start);
    const to = Math.min(len, range.end - span.start);
    const x0 = from === 0 ? w.x0 : w.x0 + charW * (from - 0.5);
    const x1 = to === len ? w.x1 : w.x0 + charW * (to + 0.5);
    const b = byLine.get(w.line) ?? { x0: Infinity, y0: Infinity, x1: -Infinity, y1: -Infinity };
    b.x0 = Math.min(b.x0, x0 - pad);
    b.y0 = Math.min(b.y0, w.y0 - pad);
    b.x1 = Math.max(b.x1, x1 + pad);
    b.y1 = Math.max(b.y1, w.y1 + pad);
    byLine.set(w.line, b);
  }
  return [...byLine.values()];
}

/** The words a character range touches. */
export function wordsIn(range: { start: number; end: number }, page: PageText): number[] {
  return page.spans.filter((s) => s.end > range.start && s.start < range.end).map((s) => s.word);
}

/** A detector finding on the page: what it is, where it is. */
export interface PageFinding {
  type: string;
  value: string;
  /** Indices into the page's words, ascending. */
  words: number[];
  boxes: Box[];
}

/** Run `detect` over the page with lines kept and with lines joined, and
 *  return each finding once. A finding whose words all sit inside a larger
 *  one (the first line of a wrapped value, found on the kept text) gives way
 *  to the larger, whose boxes cover it. */
export function findOnPage(
  words: readonly PageWord[],
  detect: (text: string) => readonly { type: string; value: string; start: number; end: number }[],
  pad: number,
): PageFinding[] {
  const candidates: PageFinding[] = [];
  for (const joinLines of [false, true]) {
    const page = pageText(words, joinLines);
    for (const m of detect(page.text)) {
      const idx = wordsIn(m, page);
      if (idx.length > 0) candidates.push({ type: m.type, value: m.value, words: idx, boxes: boxesFor(m, page, words, pad) });
    }
  }
  const within = (a: readonly number[], b: readonly number[]): boolean => a.every((w) => b.includes(w));
  const kept = candidates.filter((c, i) =>
    !candidates.some((o, j) => j !== i && within(c.words, o.words) && (o.words.length > c.words.length || j < i)),
  );
  return kept.sort((a, b) => (a.words[0] ?? 0) - (b.words[0] ?? 0));
}

/** One box around words (a click on a word the detector missed). */
export function boxAround(words: readonly PageWord[], indices: readonly number[], pad: number): Box[] {
  const byLine = new Map<number, Box>();
  for (const i of indices) {
    const w = words[i];
    if (!w) continue;
    const b = byLine.get(w.line) ?? { x0: Infinity, y0: Infinity, x1: -Infinity, y1: -Infinity };
    b.x0 = Math.min(b.x0, w.x0 - pad);
    b.y0 = Math.min(b.y0, w.y0 - pad);
    b.x1 = Math.max(b.x1, w.x1 + pad);
    b.y1 = Math.max(b.y1, w.y1 + pad);
    byLine.set(w.line, b);
  }
  return [...byLine.values()];
}

/** Scale and clip a box to an image of `width` x `height`. */
export function scaleBox(b: Box, scale: number, width: number, height: number): Box {
  return {
    x0: Math.max(0, Math.floor(b.x0 * scale)),
    y0: Math.max(0, Math.floor(b.y0 * scale)),
    x1: Math.min(width, Math.ceil(b.x1 * scale)),
    y1: Math.min(height, Math.ceil(b.y1 * scale)),
  };
}

/** Font size and a possibly shortened text that fit `text` inside a box.
 *  `measure(text, size)` returns the drawn width. */
export function fitText(
  text: string,
  box: Box,
  measure: (text: string, size: number) => number,
): { size: number; text: string } {
  const h = box.y1 - box.y0;
  const w = box.x1 - box.x0;
  // The box is the word's glyphs plus padding, about one font size tall:
  // a label drawn at that size matches the text around it.
  let size = Math.max(6, Math.floor(h * 0.95));
  while (size > 6 && measure(text, size) > w * 0.96) size -= 1;
  let shown = text;
  while (shown.length > 1 && measure(shown, size) > w * 0.96) shown = `${shown.slice(0, -2)}…`;
  return { size, text: shown };
}
