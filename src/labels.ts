// Numbered labels: the default replacement since 0.6.1.
//
// "Mrs Okon" becomes [Name 1], "0803…" becomes [Phone 1]. Unlike a mask
// ("A•••", which every A-name shares), a label is unique per value, so the
// reply restores without guessing, and the AI can still tell two people apart.
//
// Pure functions only: content.ts and composer.ts pass in their own vault
// lookups, and the test suite exercises these directly.

import { labelFor, ruleLabelWord } from './detector.js';

/** Shorter words where the friendly category name reads badly as a label. */
const WORDS: Record<string, string> = {
  CC: 'Card',
  IPV4: 'IP',
  IPV6: 'IP',
  // A hand-picked value no detector recognises (right-click, a clicked word).
  SELECTION: 'Item',
};

const MAX_WORD = 32;

/** "Name", "Phone", "Card", "Date of birth", or a custom rule's name. */
export function labelWord(type: string): string {
  const raw = WORDS[type] ?? ruleLabelWord(type) ?? labelFor(type);
  const spaced = raw.replace(/[[\]\n\r]/g, ' ').replace(/\s+/g, ' ').trim();
  // Rule names carry explanations in brackets ('Date of Birth (verbal, e.g.
  // "born on …")'); cut mid-way they made '[Date of Birth (verbal, e.g. "bor 1]'.
  const named = spaced.replace(/\s*\(.*$/, '') || spaced;
  const clean = named.length > MAX_WORD
    ? named.slice(0, MAX_WORD).replace(/\s+\S*$/, '') || named.slice(0, MAX_WORD)
    : named || 'Item';
  return clean.charAt(0).toUpperCase() + clean.slice(1);
}

const NUMBERED_LABEL = /^\[[^[\]\n]{1,32} \d{1,4}\]$/;

/** Whether a replacement string has the numbered-label shape. */
export function isNumberedLabel(replacement: string): boolean {
  return NUMBERED_LABEL.test(replacement);
}

/**
 * Pick a label for each distinct value, in the order given (pass matches in
 * reading order so the first name in the text is [Name 1]).
 *
 * `existing` returns the label a value already has this session, so a value
 * keeps its label across scrubs. `taken` says whether a label is already in
 * the vault. Labels handed out within one call never repeat.
 */
export function planLabels(
  items: readonly { type: string; value: string }[],
  existing: (original: string) => string | undefined,
  taken: (label: string) => boolean,
): Map<string, string> {
  const plan = new Map<string, string>();
  const claimed = new Set<string>();
  for (const item of items) {
    if (plan.has(item.value)) continue;
    const prior = existing(item.value);
    if (prior) {
      plan.set(item.value, prior);
      claimed.add(prior);
      continue;
    }
    const word = labelWord(item.type);
    let n = 1;
    let label = `[${word} ${n}]`;
    while (taken(label) || claimed.has(label)) label = `[${word} ${++n}]`;
    plan.set(item.value, label);
    claimed.add(label);
  }
  return plan;
}

/** The label a value already carries in a vault, if any. Decoys don't count. */
export function existingLabel(
  vault: Iterable<[replacement: string, entry: { original: string; decoy: boolean }]>,
  original: string,
): string | undefined {
  for (const [replacement, e] of vault) {
    if (!e.decoy && e.original === original && isNumberedLabel(replacement)) return replacement;
  }
  return undefined;
}

/**
 * True when a detection starts or ends INSIDE a label we already applied.
 * Labels carry digits, and the street-address heuristic can read
 * "[Address 2], Dr [Name 5] Close" as a street. A real value never begins
 * mid-label, so such a match is our own text, not PII.
 */
export function straddlesAppliedLabel(
  text: string,
  m: { start: number; end: number },
  isApplied: (replacement: string) => boolean,
): boolean {
  const labelsInText = /\[[^[\]\n]{1,32} \d{1,4}\]/g;
  let hit: RegExpExecArray | null;
  while ((hit = labelsInText.exec(text)) !== null) {
    const start = hit.index;
    const end = start + hit[0].length;
    if (end <= m.start) continue;
    if (start >= m.end) break;
    if (!isApplied(hit[0])) continue;
    const startsInside = m.start > start && m.start < end;
    const endsInside = m.end > start && m.end < end;
    if (startsInside || endsInside) return true;
  }
  return false;
}

/**
 * The items that will carry a numbered label, in the order given: those that
 * take one outright (plain detections in label mode) and watchlist masks that
 * clash with a mask another value already holds, here or in the vault. Plan
 * labels for these only, or a value that keeps its mask still uses up a
 * number and the next one reads [Watchlist 2] with no [Watchlist 1].
 *
 * `termMask` gives the mask a watchlist "mask" term would insert, else null.
 * `maskOwner` gives the original a mask already stands for in the vault.
 */
export function labelledItems<T extends { value: string }>(
  items: readonly T[],
  takesLabel: (item: T) => boolean,
  termMask: (item: T) => string | null,
  maskOwner: (mask: string) => string | undefined,
): T[] {
  const owners = new Map<string, string>();
  return items.filter((item) => {
    if (takesLabel(item)) return true;
    const mask = termMask(item);
    if (mask === null) return false;
    const owner = maskOwner(mask) ?? owners.get(mask);
    if (owner !== undefined && owner !== item.value) return true;
    owners.set(mask, item.value);
    return false;
  });
}
