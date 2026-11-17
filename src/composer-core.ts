// Pure text helpers for the Sether Composer, shared by composer.ts, the
// content script (insert into the page's chat box) and the test suite.
//
// Why the composer exists: everything the shield does on a chat site rides on
// that site's markup. ChatGPT replaced its composer and its reply markup in
// 2026-10 and Mask and reply-side Restore broke overnight (fixed in 0.5.3).
// The composer is a prompt box we own. Detection, scrubbing and reply restore
// happen on our page, so the only contact with the site is one write into its
// chat box, or none at all when the user copies.

import type { Match } from './detector.js';

/** A run of draft text, flagged when it is a detection. */
export interface Segment {
  text: string;
  match?: Match;
}

/** Split `text` into plain and flagged runs, in order, for the highlight
 *  layer. `matches` must be non-overlapping (detect() guarantees that). */
export function segmentsFor(text: string, matches: readonly Match[]): Segment[] {
  const out: Segment[] = [];
  let pos = 0;
  for (const m of [...matches].sort((a, b) => a.start - b.start)) {
    if (m.start < pos || m.end > text.length) continue;
    if (m.start > pos) out.push({ text: text.slice(pos, m.start) });
    out.push({ text: text.slice(m.start, m.end), match: m });
    pos = m.end;
  }
  if (pos < text.length) out.push({ text: text.slice(pos) });
  return out;
}

/** One span of the draft to replace. */
export interface Swap {
  start: number;
  end: number;
  replacement: string;
}

/** Apply swaps right to left so earlier offsets stay valid. Swaps that
 *  overlap one already applied are skipped rather than corrupting the text. */
export function applySwaps(text: string, swaps: readonly Swap[]): string {
  let out = text;
  let floor = Infinity;
  for (const s of [...swaps].sort((a, b) => b.start - a.start)) {
    if (s.end > floor || s.start > s.end || s.end > text.length) continue;
    out = out.slice(0, s.start) + s.replacement + out.slice(s.end);
    floor = s.start;
  }
  return out;
}

/** What the chat box should hold after the composer adds `addition`. Never
 *  overwrites: text already in the box stays, separated by a blank line. */
export function appendPrompt(existing: string, addition: string): string {
  if (!existing.trim()) return addition;
  return `${existing.replace(/\s+$/, '')}\n\n${addition}`;
}
