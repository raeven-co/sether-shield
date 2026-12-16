// What the free tries look like: the card shown when a feature's free use is
// spent, the short tag beside each Pro feature, and the note after a use.
// Shared by the page (inside its shadow root), the popup and the Composer.
// Builds DOM with textContent only: no page text reaches innerHTML.

import type { ProFeature } from './pro-shared.js';
import { WELCOME_TRIES, dayOffset, formatDuration, waitLeft, type TryResult, type TryView } from './tries.js';

type Translate = (key: string, ...subs: string[]) => string;

const NAME_KEYS: Record<ProFeature, string> = {
  decoy: 'tryFeatureDecoy',
  watchlist: 'tryFeatureWatchlist',
  rules: 'tryFeatureRules',
  files: 'tryFeatureFiles',
};
const DESC_KEYS: Record<ProFeature, string> = {
  decoy: 'tryDescDecoy',
  watchlist: 'tryDescWatchlist',
  rules: 'tryDescRules',
  files: 'tryDescFiles',
};
const WAIT_KEYS: Record<ProFeature, string> = {
  decoy: 'tryWaitDecoy',
  watchlist: 'tryWaitWatchlist',
  rules: 'tryWaitRules',
  files: 'tryWaitFiles',
};
const KEEP_KEYS: Record<ProFeature, string> = {
  decoy: 'tryKeepDecoy',
  watchlist: 'tryKeepWatchlist',
  rules: 'tryKeepRules',
  files: 'tryKeepFiles',
};
export const FEATURE_ICONS: Record<ProFeature, string> = {
  decoy: '🎭',
  watchlist: '📋',
  rules: '🧩',
  files: '🖼️',
};

export function featureName(feature: ProFeature, t: Translate): string {
  return t(NAME_KEYS[feature]);
}

/** When a wait ends, in words: "tomorrow at 2:05 PM", "today at 18:40". */
export function readyWhen(at: number, t: Translate, lang: string, now = Date.now()): string {
  const safe = <T>(make: (l: string) => T): T => {
    try {
      return make(lang);
    } catch {
      return make('en');
    }
  };
  const day = safe((l) => new Intl.RelativeTimeFormat(l, { numeric: 'auto' })).format(dayOffset(at, now), 'day');
  const time = safe((l) => new Intl.DateTimeFormat(l, { hour: 'numeric', minute: '2-digit' })).format(at);
  return t('tryWhen', day, time);
}

/** The short tag beside a Pro feature without Pro: "3 free", "free today", "⏳ 23h 59m". */
export function tryTag(view: TryView, t: Translate, lang: string, now = Date.now()): string {
  if (view.welcomeLeft === 1) return t('tryTagLeftOne');
  if (view.welcomeLeft > 0) return t('tryTagLeft', String(view.welcomeLeft));
  if (view.ready || view.nextAt === null || view.nextAt <= now) return t('tryTagToday');
  return `⏳ ${formatDuration(view.nextAt - now, lang)}`;
}

/** The note after a free use ("Decoys: 2 of 5 free uses taken."), or null under Pro. */
export function useNote(feature: ProFeature, result: TryResult, t: Translate): string | null {
  if (!result.ok || result.kind === 'pro') return null;
  const name = featureName(feature, t);
  if (result.kind === 'daily') return t('tryUsedDaily', name);
  const left = result.tries[feature].welcomeLeft;
  if (left === 0) return t('tryUsedLast', name, String(WELCOME_TRIES));
  const usedCount = String(WELCOME_TRIES - left);
  // A decoy use covers the whole prompt: say so, or six names read as six uses.
  if (feature === 'decoy') return t('tryUsedDecoy', usedCount, String(WELCOME_TRIES));
  return t('tryUsedWelcome', name, usedCount, String(WELCOME_TRIES));
}

// ── The ring ───────────────────────────────────────────────────────────────────

const SVG_NS = 'http://www.w3.org/2000/svg';
const RING_R = 26;
const RING_C = 2 * Math.PI * RING_R;
let gradientSeq = 0;

/** A ring showing the wait still ahead: full when it starts, empty when the
 *  free use is back. Returns the element and a setter (1..0). */
export function progressRing(icon: string, size = 56): { el: HTMLElement; set(left: number): void } {
  const wrap = document.createElement('div');
  wrap.className = 'swc-ring';
  wrap.style.width = wrap.style.height = `${size}px`;
  wrap.setAttribute('aria-hidden', 'true');
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 60 60');
  svg.setAttribute('width', String(size));
  svg.setAttribute('height', String(size));
  const id = `swc-grad-${++gradientSeq}`;
  const defs = document.createElementNS(SVG_NS, 'defs');
  const grad = document.createElementNS(SVG_NS, 'linearGradient');
  grad.id = id;
  for (const [attr, value] of [['x1', '0'], ['y1', '0'], ['x2', '1'], ['y2', '1']] as const) grad.setAttribute(attr, value);
  for (const [offset, color] of [['0', '#fb923c'], ['1', '#f43f5e']] as const) {
    const stop = document.createElementNS(SVG_NS, 'stop');
    stop.setAttribute('offset', offset);
    stop.setAttribute('stop-color', color);
    grad.append(stop);
  }
  defs.append(grad);
  const circle = (cls: string): SVGCircleElement => {
    const c = document.createElementNS(SVG_NS, 'circle');
    c.setAttribute('class', cls);
    c.setAttribute('cx', '30');
    c.setAttribute('cy', '30');
    c.setAttribute('r', String(RING_R));
    return c;
  };
  const arc = circle('swc-arc');
  arc.setAttribute('stroke', `url(#${id})`);
  arc.setAttribute('stroke-dasharray', RING_C.toFixed(2));
  svg.append(defs, circle('swc-track'), arc);
  wrap.append(svg);
  if (icon) {
    const ico = document.createElement('span');
    ico.className = 'swc-ico';
    ico.textContent = icon;
    wrap.append(ico);
  }
  return {
    el: wrap,
    set(left: number): void {
      arc.setAttribute('stroke-dashoffset', (RING_C * (1 - Math.min(1, Math.max(0, left)))).toFixed(2));
    },
  };
}

// ── The card ──────────────────────────────────────────────────────────────────

export interface WaitCardOptions {
  feature: ProFeature;
  view: TryView;
  t: Translate;
  /** The UI language, for the time of day and the wait ("zh-CN"). */
  lang: string;
  onTrial(): void;
  onDismiss(): void;
  /** The popup's version: no description, no example. */
  compact?: boolean;
  /** Announce the card as a live region. Off inside a container that is
   *  already one, or screen readers announce it twice. Default on. */
  live?: boolean;
  /** Name Sether Shield at the top: on a chat site the card must say whose it is. */
  brand?: boolean;
}

function text<K extends keyof HTMLElementTagNameMap>(tag: K, cls: string, content: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  node.className = cls;
  node.textContent = content;
  return node;
}

/** For decoys: the swap itself, the way the panel shows it. Made-up names. */
function decoyExample(): HTMLElement {
  const row = document.createElement('p');
  row.className = 'swc-demo';
  row.dir = 'ltr';
  row.append(text('span', 'swc-from', 'Maya Chen'), text('span', 'swc-to-arrow', '→'), text('span', 'swc-to', 'Lena Fischer'));
  return row;
}

/** The card shown when a feature's free use is spent: when it is back (the
 *  time of day, and a live "in 23h 59m"), what the feature does, what keeps
 *  working meanwhile, and the trial with what it asks. The timer stops by
 *  itself once the card leaves the page. */
export function waitCard(opts: WaitCardOptions): { el: HTMLElement; stop(): void } {
  const { feature, view, t, lang } = opts;
  const card = document.createElement('section');
  card.className = opts.compact ? 'swc swc-compact' : 'swc';
  // From the UI language, not "auto": the Latin brand line would turn an
  // Arabic card left-to-right.
  card.lang = lang;
  card.dir = /^(ar|fa|he|ur)\b/i.test(lang) ? 'rtl' : 'ltr';
  if (opts.live !== false) card.setAttribute('role', 'status');

  const ring = progressRing(FEATURE_ICONS[feature], opts.compact ? 44 : 56);
  const title = text('p', 'swc-title', t(WAIT_KEYS[feature]));
  const when = text('p', 'swc-when', view.nextAt === null ? '' : t('tryBackAt', readyWhen(view.nextAt, t, lang)));
  // The live wait is hidden from screen readers (it would be read every
  // second); "Back tomorrow at 2:05 PM" says the same once.
  const left = text('p', 'swc-left', '');
  left.setAttribute('aria-hidden', 'true');
  const head = document.createElement('div');
  head.className = 'swc-head';
  head.append(title, when, left);
  const top = document.createElement('div');
  top.className = 'swc-top';
  top.append(ring.el, head);
  if (opts.brand) card.append(text('p', 'swc-brand', 'Sether Shield'));
  card.append(top);

  if (!opts.compact) {
    if (feature === 'decoy') card.append(decoyExample());
    card.append(text('p', 'swc-show', t(DESC_KEYS[feature])));
  }
  card.append(text('p', 'swc-keep', t(KEEP_KEYS[feature])));

  const close = text('button', 'swc-close', t('dismiss'));
  close.type = 'button';
  const trial = text('button', 'swc-trial', `${t('proStartTrial')} ↗`);
  trial.type = 'button';
  close.addEventListener('click', () => opts.onDismiss());
  trial.addEventListener('click', () => opts.onTrial());
  const row = document.createElement('div');
  row.className = 'swc-row';
  row.append(close, trial);
  card.append(row, text('p', 'swc-note', t('tryTrialNote')));

  let timer: ReturnType<typeof setInterval> | undefined;
  const stop = (): void => clearInterval(timer);
  const tick = (): void => {
    const now = Date.now();
    const wait = view.nextAt === null ? 0 : view.nextAt - now;
    if (wait <= 0) {
      stop();
      ring.set(0);
      card.classList.add('swc-ready');
      title.textContent = t('tryReadyNow', featureName(feature, t));
      when.hidden = left.hidden = true;
      return;
    }
    ring.set(waitLeft(view, now));
    left.textContent = t('tryIn', formatDuration(wait, lang));
  };
  tick();
  let mounted = false;
  timer = setInterval(() => {
    if (card.isConnected) mounted = true;
    else if (mounted) return stop();
    tick();
  }, 1000);
  return { el: card, stop };
}

/** Styles for the card and the ring: orange and rose on indigo, self-contained
 *  so it reads the same on a light popup, the Composer and any chat site. */
export const TRIES_CSS = `
.swc { box-sizing: border-box; display: flex; flex-direction: column; gap: 10px; padding: 14px 14px 12px;
  border-radius: 14px; color: #f8fafc; font: 13px/1.45 system-ui, -apple-system, "Segoe UI", sans-serif;
  background: radial-gradient(120% 90% at 0% 0%, rgba(251,146,60,.22), transparent 55%), linear-gradient(160deg, #1e1b4b 0%, #312e81 100%);
  border: 1px solid rgba(251,146,60,.30); box-shadow: 0 14px 36px rgba(30,27,75,.32); text-align: start; }
.swc * { box-sizing: border-box; }
.swc p { margin: 0; }
.swc-top { display: flex; align-items: center; gap: 12px; }
.swc-ring { position: relative; flex: none; display: grid; place-items: center; }
.swc-ring svg { position: absolute; inset: 0; transform: rotate(-90deg); }
.swc-track { fill: none; stroke: rgba(255,255,255,.14); stroke-width: 5; }
.swc-arc { fill: none; stroke-width: 5; stroke-linecap: round; transition: stroke-dashoffset 1s linear; }
.swc-ico { font-size: 20px; line-height: 1; }
.swc-head { min-width: 0; display: flex; flex-direction: column; gap: 1px; }
.swc-brand { font-size: 10.5px; font-weight: 700; letter-spacing: .06em; text-transform: uppercase; color: #a5b4fc; }
.swc-brand::before { content: "🛡 "; letter-spacing: 0; }
.swc-title { font-size: 12px; font-weight: 600; color: #c7d2fe; }
.swc-when { font-size: 16px; font-weight: 700; line-height: 1.25; color: #fff; }
.swc-left { font-size: 12px; color: #cbd5e1; font-variant-numeric: tabular-nums; }
.swc-demo { display: flex; flex-wrap: wrap; align-items: baseline; gap: 4px 8px; padding: 7px 10px; border-radius: 9px;
  background: rgba(255,255,255,.07); font: 600 12.5px ui-monospace, "SF Mono", Menlo, Consolas, monospace; }
.swc-from { color: #fca5a5; text-decoration: line-through; }
.swc-to-arrow { color: #94a3b8; }
.swc-to { color: #86efac; }
.swc-show { color: #e2e8f0; }
.swc-keep { color: #86efac; font-size: 12px; }
.swc-keep::before { content: "✓ "; }
.swc-row { display: flex; gap: 8px; justify-content: flex-end; flex-wrap: wrap; }
.swc button { font: 600 12px system-ui, -apple-system, "Segoe UI", sans-serif; border-radius: 9px; padding: 7px 12px; cursor: pointer; }
.swc-trial { background: linear-gradient(135deg, #fb923c, #f43f5e); color: #fff; border: 0; }
.swc-close { background: transparent; color: #cbd5e1; border: 1px solid rgba(148,163,184,.45); }
.swc button:focus-visible { outline: 2px solid #fdba74; outline-offset: 2px; }
.swc-note { font-size: 11px; color: #a5b4fc; text-align: end; }
.swc-compact { gap: 8px; padding: 12px; }
.swc-compact .swc-when { font-size: 14px; }
.swc-compact .swc-row { flex-direction: column-reverse; align-items: stretch; }
.swc-compact .swc-note { text-align: center; }
.swc-ready { border-color: rgba(134,239,172,.55); }
.swc-ready .swc-title { color: #bbf7d0; font-size: 14px; }
.swc-sr { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; }
@media (prefers-reduced-motion: reduce) { .swc-arc { transition: none; } }
`;
