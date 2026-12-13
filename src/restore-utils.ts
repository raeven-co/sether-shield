// Pure text-level restore helpers, shared by content.ts and the test suite.
//
// The reply-side restore bug these exist to prevent: AI chat UIs render a
// decoy like "John Doe" with a line break, a non-breaking space, or nested
// markup between the words. An exact indexOf/includes then misses it, the
// response guard never fires, and "copy with real values" copies the decoy —
// restore silently fails. Every lookup here therefore tolerates whitespace
// variants of multi-word replacements.

export function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// Scripts written without spaces between words: a name there runs straight
// into the next word, so a word boundary would stop it ever being swept.
const CONTINUOUS_SCRIPT = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}]/u;

function needsBoundary(edge: string | undefined): boolean {
  return edge !== undefined && /[\p{L}\p{N}]/u.test(edge) && !CONTINUOUS_SCRIPT.test(edge);
}

/** Lookarounds that keep a value from matching inside a longer word or
 *  number, on the sides where it starts or ends with a letter or digit. */
function boundaries(value: string): [before: string, after: string] {
  const chars = [...value.trim()];
  return [
    needsBoundary(chars[0]) ? '(?<![\\p{L}\\p{N}_])' : '',
    needsBoundary(chars[chars.length - 1]) ? '(?![\\p{L}\\p{N}_])' : '',
  ];
}

/** Replace whole occurrences of `value` only, never the inside of a longer
 *  word or number: sweeping "John" must not turn "Johnson" into
 *  "[Name 1]son", nor "Will" rewrite "Will you". */
export function replaceWholeValue(text: string, value: string, replacement: string): string {
  if (!value) return text;
  const [before, after] = boundaries(value);
  return text.replace(new RegExp(`${before}${escapeRegex(value)}${after}`, 'gu'), () => replacement);
}

/** A replacement as a pattern. Whole occurrences only: a one-word decoy
 *  "Emma" must not match inside "Emmason" (and "Show real values" must not
 *  turn it into "Bolason"). Any whitespace run in it matches any whitespace
 *  run (including NBSP variants) in the page text. Null for empty strings. */
export function flexPattern(replacement: string): RegExp | null {
  const parts = replacement.split(/\s+/).filter(Boolean);
  if (parts.length === 0) return null;
  const [before, after] = boundaries(replacement);
  return new RegExp(before + parts.map(escapeRegex).join('[\\s\\u00a0\\u2007\\u202f]+') + after, 'gu');
}

/** True if `text` contains the replacement, tolerating whitespace variants. */
export function containsReplacement(text: string, replacement: string): boolean {
  const re = flexPattern(replacement);
  return re ? re.test(text) : false;
}

/**
 * Swap every replacement back to its original. `pairs` must already be sorted
 * longest-replacement-first so a substring replacement cannot clobber a longer
 * one. Whitespace-tolerant, for multi-word replacements the AI's renderer
 * reformatted. The original goes in literally ("$1" in it stays "$1").
 */
export function restoreWithPairs(
  text: string,
  pairs: readonly [replacement: string, original: string][],
): string {
  let out = text;
  for (const [replacement, original] of pairs) {
    const re = flexPattern(replacement);
    if (re) out = out.replace(re, () => original);
  }
  return out;
}
