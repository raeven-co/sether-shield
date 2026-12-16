// Free tries of the Pro features. Pure: no chrome.* (the background worker
// keeps the one copy of the state; see background.ts and tries-client.ts).
//
// Without Pro, each Pro feature works 5 times free, then once every 24 hours,
// counted from the last free use. Pro and the trial are unlimited. Everything
// stays on this device: Free still never contacts Sether.

import type { ProFeature } from './pro-shared.js';

export const PRO_FEATURES: readonly ProFeature[] = ['decoy', 'watchlist', 'rules', 'files'];
/** Free uses of each Pro feature before the daily allowance starts. */
export const WELCOME_TRIES = 5;
/** A free use comes back this long after the last one. */
export const TRY_EVERY_MS = 24 * 3_600_000;
/** chrome.storage.local key. Written only by the background worker. */
export const TRIES_STORAGE_KEY = 'proTries';

/** What is stored per feature. */
export interface TryRecord {
  /** Free uses taken of the first WELCOME_TRIES. */
  used: number;
  /** Time of the last free use (ms), or null. */
  last: number | null;
}

export type TryState = Partial<Record<ProFeature, TryRecord>>;

/** What a page shows and allows for one feature. */
export interface TryView {
  /** Free uses left of the first WELCOME_TRIES. */
  welcomeLeft: number;
  /** A free use can be taken right now. */
  ready: boolean;
  /** When the next free use is ready (ms); null while ready. */
  nextAt: number | null;
  /** When the current wait started (ms), for a progress ring; null while ready. */
  since: number | null;
}

export type TryViews = Record<ProFeature, TryView>;

/** How a use was granted: Pro (nothing counted), one of the first five, or the daily one. */
export type TryKind = 'pro' | 'welcome' | 'daily';

export type TryResult =
  | { ok: true; kind: TryKind; tries: TryViews }
  | { ok: false; tries: TryViews };

export function isProFeature(value: unknown): value is ProFeature {
  return typeof value === 'string' && (PRO_FEATURES as readonly string[]).includes(value);
}

/** A stored record made safe: storage can hold anything. */
export function recordOf(state: unknown, feature: ProFeature): TryRecord {
  const raw = state && typeof state === 'object' ? (state as Record<string, unknown>)[feature] : undefined;
  const r = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const used = typeof r.used === 'number' && Number.isFinite(r.used) ? Math.min(WELCOME_TRIES, Math.max(0, Math.floor(r.used))) : 0;
  const last = typeof r.last === 'number' && Number.isFinite(r.last) && r.last > 0 ? r.last : null;
  return { used, last };
}

export function tryViewOf(state: unknown, feature: ProFeature, now = Date.now()): TryView {
  const { used, last } = recordOf(state, feature);
  const welcomeLeft = WELCOME_TRIES - used;
  const ready: TryView = { welcomeLeft, ready: true, nextAt: null, since: null };
  if (welcomeLeft > 0 || last === null) return ready;
  // A clock set back puts the last use in the future. Waiting for real time to
  // catch up could lock the feature for days, so it counts as ready. (The
  // count is local by design: it is an allowance, not a lock.)
  if (last > now) return ready;
  const nextAt = last + TRY_EVERY_MS;
  return now >= nextAt ? ready : { welcomeLeft, ready: false, nextAt, since: last };
}

export function tryViewsOf(state: unknown, now = Date.now()): TryViews {
  return Object.fromEntries(PRO_FEATURES.map((f) => [f, tryViewOf(state, f, now)])) as TryViews;
}

/** Take one free use. Returns the new state, or null when none is ready. */
export function takeTry(state: unknown, feature: ProFeature, now = Date.now()): { state: TryState; kind: 'welcome' | 'daily' } | null {
  const view = tryViewOf(state, feature, now);
  if (!view.ready) return null;
  const { used } = recordOf(state, feature);
  const next: TryState = {};
  for (const f of PRO_FEATURES) next[f] = recordOf(state, f);
  next[feature] = { used: Math.min(WELCOME_TRIES, used + 1), last: now };
  return { state: next, kind: view.welcomeLeft > 0 ? 'welcome' : 'daily' };
}

/** A wait in the given language, largest units first: "23h 59m", or "59m 12s"
 *  in the last hour. Never negative. */
export function formatDuration(ms: number, lang: string): string {
  const total = Math.max(0, Math.ceil(ms / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const unit = (name: 'hour' | 'minute' | 'second', n: number): string => {
    try {
      return new Intl.NumberFormat(lang, { style: 'unit', unit: name, unitDisplay: 'narrow' }).format(n);
    } catch {
      return new Intl.NumberFormat('en', { style: 'unit', unit: name, unitDisplay: 'narrow' }).format(n);
    }
  };
  if (h > 0) return `${unit('hour', h)} ${unit('minute', m)}`;
  if (m > 0) return `${unit('minute', m)} ${unit('second', s)}`;
  return unit('second', s);
}

/** Calendar days from `now` to `at`, in local time: 0 today, 1 tomorrow. */
export function dayOffset(at: number, now = Date.now()): number {
  const day = (ms: number): number => {
    const d = new Date(ms);
    return Date.UTC(d.getFullYear(), d.getMonth(), d.getDate());
  };
  return Math.round((day(at) - day(now)) / 86_400_000);
}

/** When the soonest waiting feature is ready again (ms), or null if none waits. */
export function nextReadyAt(views: TryViews): number | null {
  const times = PRO_FEATURES.map((f) => views[f].nextAt).filter((t): t is number => t !== null);
  return times.length ? Math.min(...times) : null;
}

/** Share of the 24 h wait still ahead (1..0), for a ring that runs down. */
export function waitLeft(view: TryView, now = Date.now()): number {
  if (view.ready || view.since === null || view.nextAt === null) return 0;
  return Math.min(1, Math.max(0, (view.nextAt - now) / (view.nextAt - view.since)));
}
