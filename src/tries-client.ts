// Free tries as seen from a page, the popup or the Composer. They read the
// counts straight from storage; only the background worker takes a use, so
// two tabs can never spend the same one.

import type { ProFeature } from './pro-shared.js';
import { TRIES_STORAGE_KEY, nextReadyAt, tryViewsOf, type TryResult, type TryViews } from './tries.js';

/** Each watchTries() on this page, so a failed claim can refresh them later. */
const watchers = new Set<() => void>();
/** How long a feature reads as waiting after the worker failed to answer. */
const NO_ANSWER_WAIT_MS = 60_000;

export async function getTries(): Promise<TryViews> {
  try {
    return tryViewsOf((await chrome.storage.local.get(TRIES_STORAGE_KEY))[TRIES_STORAGE_KEY]);
  } catch {
    return tryViewsOf(undefined); // storage unavailable: nothing counted yet
  }
}

/** Use a Pro feature once. Pro is never counted; without Pro this takes one
 *  free use, or says when the next one is ready. */
export async function claimTry(feature: ProFeature): Promise<TryResult> {
  try {
    const res = (await chrome.runtime.sendMessage({ action: 'tryUse', feature })) as TryResult | undefined;
    if (res && typeof res.ok === 'boolean' && res.tries) return res;
  } catch {
    /* extension reloaded underneath a page */
  }
  // No answer: nothing was taken. The feature reads as waiting a minute, not
  // "ready", so the page does not hand out a use the worker never counted;
  // then every watcher re-reads the real counts.
  const tries = await getTries();
  const now = Date.now();
  setTimeout(() => watchers.forEach((refresh) => refresh()), NO_ANSWER_WAIT_MS + 500);
  return { ok: false, tries: { ...tries, [feature]: { ...tries[feature], ready: false, nextAt: now + NO_ANSWER_WAIT_MS, since: now } } };
}

/** Calls onChange with the counts now, whenever a use is taken anywhere, and
 *  when a waiting feature's free use comes back while this page is open.
 *  Returns a function that stops watching (listener and timer). */
export function watchTries(onChange: (tries: TryViews) => void): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;
  const refresh = async (): Promise<void> => {
    const tries = await getTries();
    if (stopped) return;
    clearTimeout(timer);
    const next = nextReadyAt(tries);
    if (next !== null) timer = setTimeout(() => void refresh(), Math.min(Math.max(next - Date.now() + 500, 500), 2 ** 31 - 1));
    onChange(tries);
  };
  const onStorage = (changes: Record<string, chrome.storage.StorageChange>, area: string): void => {
    if (area === 'local' && changes[TRIES_STORAGE_KEY]) void refresh();
  };
  try {
    chrome.storage.onChanged.addListener(onStorage);
  } catch {
    /* no storage events: the first answer stands */
  }
  const kick = (): void => void refresh();
  watchers.add(kick);
  void refresh();
  return () => {
    stopped = true;
    watchers.delete(kick);
    clearTimeout(timer);
    try {
      chrome.storage.onChanged.removeListener(onStorage);
    } catch {
      /* extension reloaded underneath a page */
    }
  };
}
