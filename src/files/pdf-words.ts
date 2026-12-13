// A PDF page's own text, turned into words with boxes in canvas pixels, the
// same shape OCR produces (ocr-core.ts), so one detection path serves both.
// Pure: the caller passes the viewport matrix and a text measurer.

import type { PageWord } from './ocr-core.js';

/** The fields of a PDF.js text item this needs. */
export interface TextItemLike {
  str: string;
  /** Text matrix [a, b, c, d, e, f] in PDF units. */
  transform: number[];
  /** Advance width of the whole run, in PDF units. */
  width: number;
  hasEOL?: boolean;
}

/** A PDF transform [a, b, c, d, e, f]. */
export type Matrix = readonly [number, number, number, number, number, number];

/** A transform from PDF.js (a plain array), or null if it is not one. */
export function toMatrix(m: readonly number[]): Matrix | null {
  if (m.length !== 6 || !m.every(Number.isFinite)) return null;
  const [a = 0, b = 0, c = 0, d = 0, e = 0, f = 0] = m;
  return [a, b, c, d, e, f];
}

/** m1 · m2, as PDF.js's Util.transform. */
export function multiply(m1: Matrix, m2: Matrix): Matrix {
  return [
    m1[0] * m2[0] + m1[2] * m2[1],
    m1[1] * m2[0] + m1[3] * m2[1],
    m1[0] * m2[2] + m1[2] * m2[3],
    m1[1] * m2[2] + m1[3] * m2[3],
    m1[0] * m2[4] + m1[2] * m2[5] + m1[4],
    m1[1] * m2[4] + m1[3] * m2[5] + m1[5],
  ];
}

/**
 * Words with boxes for a page's text items. `viewport` maps PDF units to
 * canvas pixels (PDF.js viewport.transform, which includes the scale).
 * `measure(text, px)` gives a text's width at a font size; it only sets the
 * proportions between characters, the run's real width comes from the PDF.
 * Boxes run from a little above the cap height to below the descenders, so
 * a cover hides the whole glyphs.
 */
export function wordsFromItems(
  items: readonly TextItemLike[],
  viewport: readonly number[],
  scale: number,
  measure: (text: string, px: number) => number,
): PageWord[] {
  const words: PageWord[] = [];
  const view = toMatrix(viewport);
  if (!view) return words;
  let line = 0;
  let lastBaseline = Number.NaN;
  let lastSize = 0;
  let lastEnded = true;
  for (const item of items) {
    if (!item.str || !item.str.trim()) {
      if (item.hasEOL) lastEnded = true;
      continue;
    }
    const own = toMatrix(item.transform);
    if (!own) continue;
    const tx = multiply(view, own);
    const size = Math.hypot(tx[2], tx[3]);
    if (!(size > 0)) continue;
    const left = tx[4];
    const baseline = tx[5];
    const runWidth = item.width * scale;
    const sameLine = !lastEnded && Math.abs(baseline - lastBaseline) < Math.max(size, lastSize) * 0.5;
    if (!sameLine) line += 1;
    lastBaseline = baseline;
    lastSize = size;
    lastEnded = Boolean(item.hasEOL);

    // Place each word by its share of the run's measured width.
    const total = measure(item.str, size) || item.str.length;
    const k = runWidth > 0 ? runWidth / total : 1;
    const top = baseline - size * 0.92;
    const bottom = baseline + size * 0.28;
    for (const m of item.str.matchAll(/\S+/g)) {
      const before = measure(item.str.slice(0, m.index ?? 0), size);
      const width = measure(m[0], size);
      words.push({
        text: m[0],
        x0: left + before * k,
        x1: left + (before + width) * k,
        y0: top,
        y1: bottom,
        line,
      });
    }
  }
  return words;
}
