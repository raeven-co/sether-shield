// Popup: tabbed UI — Home (toggles, stats, history), Rules (friendly rule editor).
// All persistence via chrome.storage.local.

import {
  getSettings,
  setSettings,
  uiLanguage,
  getStats,
  getRedactionHistory,
  deleteRedactionRecord,
  clearRedactionHistory,
  loadTranslations,
  applyPageLocale,
  translate,
  getCustomRules,
  addCustomRule,
  updateCustomRule,
  deleteCustomRule,
  resetBuiltinRules,
  getSiteSettings,
  addAllowedSite,
  removeAllowedSite,
  resetAllowedSites,
  DEFAULT_ALLOWED_SITES_LIST,
  getCustomTerms,
  setCustomTerms,
  deleteCustomTerm,
  builtinNameKey,
} from './storage.js';

import type { CustomRule, StatusResponse } from './types.js';
import { openProPage, watchPro } from './pro-client.js';
import { FREE_VIEW, type ProError, type ProFeature, type ProView } from './pro-shared.js';
import { claimTry, watchTries } from './tries-client.js';
import { PRO_FEATURES, WELCOME_TRIES, formatDuration, tryViewsOf, waitLeft, type TryView, type TryViews } from './tries.js';
import { FEATURE_ICONS, TRIES_CSS, featureName, progressRing, readyWhen, tryTag, useNote, waitCard } from './tries-ui.js';
import { isRegexSafe, categoryKey } from './detector.js';
import { parseTermsFile, sampleTermsFile, type CustomTerm } from './terms.js';
import { openComposer } from './open-composer.js';

/** Import problems that drop the line, as opposed to notes on a line that imported. */
const SKIPPING_ISSUES = new Set(['termsErrTooShort', 'termsErrTooLong', 'termsErrDuplicate', 'termsErrJsonEntry']);

// ── Constants ──────────────────────────────────────────────────────────────────

const LANG_NAMES: Record<string, string> = {
  en: 'English', fr: 'Français', es: 'Español', pt: 'Português',
  de: 'Deutsch', ar: 'العربية', zh_CN: '简体中文',
};
const LANG_LABELS: Record<string, string> = {
  en: 'Language', fr: "Langue", es: 'Idioma', pt: 'Idioma',
  de: 'Sprache', ar: 'لغة', zh_CN: '语言',
};

/** Friendly rule presets — no regex visible to the user. */
const RULE_PRESETS: Record<string, { icon: string; pattern: string; flags: string; desc: string; replacement: string }> = {
  phone:   { icon: '📞', pattern: '\\+?\\d[\\d\\s\\-().]{7,}\\d', flags: 'g',  desc: 'Detects phone numbers in various formats', replacement: '[PHONE]' },
  id:      { icon: '🪪', pattern: '\\b[A-Z]{0,3}\\d{6,12}[A-Z]?\\b',   flags: 'gi', desc: 'Detects ID/reference numbers (6–12 digits)', replacement: '[ID]' },
  account: { icon: '🏦', pattern: '\\b\\d{8,18}\\b',                     flags: 'g',  desc: 'Detects account/routing numbers (8–18 digits)', replacement: '[ACCOUNT]' },
  address: { icon: '📍', pattern: '\\d+\\s+[A-Za-z]+(?:\\s+[A-Za-z]+){1,5}(?:,\\s*[A-Za-z]+)?', flags: 'g', desc: 'Detects street addresses with numbers', replacement: '[ADDRESS]' },
};

/** Locale keys for the default name of a new rule of each type. */
const PRESET_NAME_KEYS: Record<string, string> = {
  phone: 'presetPhone',
  id: 'presetId',
  account: 'presetAccount',
  address: 'presetAddress',
  keyword: 'presetKeyword',
  custom: 'presetCustom',
};

const RULE_ICONS: Record<string, string> = {
  phone: '📞', id: '🪪', account: '🏦', address: '📍', keyword: '🔤', custom: '⚙️',
};

// ── DOM Elements ──────────────────────────────────────────────────────────────

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

// Tabs
const tabBtns = document.querySelectorAll<HTMLButtonElement>('.tab-btn');
const panels  = document.querySelectorAll<HTMLElement>('.panel');

// Home
const toggle = $<HTMLInputElement>('toggle');
const stateEl = $('state');
const autoRedactToggle = $<HTMLInputElement>('autoRedactToggle');
const autoRedactState = $('autoRedactState');
const checkFilesToggle = $<HTMLInputElement>('checkFilesToggle');
const checkFilesState = $('checkFilesState');
const lblCheckFiles = $('lblCheckFiles');
const decoyModeToggle = $<HTMLInputElement>('decoyModeToggle');
const openComposerBtn = $<HTMLButtonElement>('openComposerBtn');
const decoyModeState = $('decoyModeState');
const langSelect = $<HTMLSelectElement>('langSelect');
const selectedLangName = $('selectedLangName');
const scrubbedEl = $('scrubbed');
const caughtEl = $('caught');
const historyList = $('historyList');
const historyEmpty = $('historyEmpty');
const clearHistoryBtn = $('clearHistory');
const lblProtection = $('lblProtection');
const lblLanguage = $('lblLanguage');
const lblAutoRedact = $('lblAutoRedact');
const lblDecoyMode = $('lblDecoyMode');
// Sether Pro
const proState = $('proState');
const proHint = $('proHint');
const proForm = $('proForm');
const proCode = $<HTMLInputElement>('proCode');
const proActivateBtn = $<HTMLButtonElement>('proActivateBtn');
const proGetCode = $<HTMLAnchorElement>('proGetCode');
const proActions = $('proActions');
const proCheckBtn = $<HTMLButtonElement>('proCheckBtn');
const proRemoveBtn = $<HTMLButtonElement>('proRemoveBtn');
const proMsg = $('proMsg');
const tryMeter = $('tryMeter');
const tryList = $('tryList');
const rulesMsg = $('rulesMsg');
const lblScrubbedCap = $('lblScrubbedCap');
const lblCaughtCap = $('lblCaughtCap');
const lblHistory = $('lblHistory');
const lblFooterPrivacy = $('lblFooterPrivacy');
const siteStatus = $('siteStatus');
const addThisSiteBtn = $<HTMLButtonElement>('addThisSiteBtn');

// Rules
const rulesList = $('rulesList');
const rulesEmpty = $('rulesEmpty');
const addRuleBtn = $('addRuleBtn');
const resetRulesBtn = $('resetRulesBtn');

// Sites
const sitesList = $('sitesList');
const sitesEmpty = $('sitesEmpty');
const siteUrlIn = $<HTMLInputElement>('siteUrlIn');
const addSiteBtn = $('addSiteBtn');
const addCurrentSiteBtn = $('addCurrentSiteBtn');
const resetSitesBtn = $('resetSitesBtn');

// Add Rule Overlay
const addRuleOverlay = $('addRuleOverlay');
const addRuleBack = $('addRuleBack');
const ruleNameIn = $<HTMLInputElement>('ruleNameIn');
const typeGrid = $('typeGrid');
const keywordGroup = $('keywordGroup');
const keywordIn = $<HTMLInputElement>('keywordIn');
const customGroup = $('customGroup');
const customPatternIn = $<HTMLInputElement>('customPatternIn');
const patternErr = $('patternErr');
const saveRuleBtn = $<HTMLButtonElement>('saveRuleBtn');
const ruleSaveMsg = $<HTMLDivElement>('ruleSaveMsg');

// Replacement Group Elements
const replacementGroup = $('replacementGroup');
const ruleReplacementIn = $<HTMLInputElement>('ruleReplacementIn');

// Suggestions Group Elements
const suggestionsGroup = $('suggestionsGroup');
const patternSuggestions = $('patternSuggestions');

// ── Tab Navigation ────────────────────────────────────────────────────────────

tabBtns.forEach((btn) => {
  btn.addEventListener('click', () => {
    tabBtns.forEach((b) => b.classList.remove('active'));
    panels.forEach((p) => p.classList.remove('active'));
    btn.classList.add('active');
    const target = btn.getAttribute('data-tab');
    const panel = document.getElementById(`panel${capitalize(target || 'home')}`);
    panel?.classList.add('active');
  });
});

function capitalize(s: string): string {
  return s.charAt(0).toUpperCase() + s.slice(1);
}

// ── Helpers ───────────────────────────────────────────────────────────────────

function applyEnabled(enabled: boolean): void {
  toggle.checked = enabled;
  stateEl.textContent = enabled ? translate('statusOn') : translate('statusPaused');
  stateEl.className = enabled ? 'state state-active' : 'state state-inactive';
}

function applyAutoRedact(enabled: boolean): void {
  autoRedactToggle.checked = enabled;
  autoRedactState.textContent = enabled ? translate('enabled') : translate('disabled');
  autoRedactState.className = enabled ? 'state state-active' : 'state state-inactive';
}

// ── Sether Pro ────────────────────────────────────────────────────────────────

let proView: ProView = FREE_VIEW;
/** The settings as chosen; what is shown on also needs Pro (decoys, files). */
let decoySetting = false;
let checkFilesSetting = false;

const PRO_ERRORS: Record<ProError, string> = {
  invalid: 'proErrInvalid',
  network: 'proErrNetwork',
  not_pro: 'proErrNotPro',
  failed: 'proErrFailed',
};

function formatDay(ms: number): string {
  try {
    return new Intl.DateTimeFormat(langSelect.value.replace('_', '-'), { day: 'numeric', month: 'short', year: 'numeric' })
      .format(new Date(ms));
  } catch {
    return new Date(ms).toLocaleDateString();
  }
}

function setProMessage(where: HTMLElement, text: string, tone: 'ok' | 'error' | 'info'): void {
  where.replaceChildren(text);
  where.style.color = tone === 'ok' ? 'var(--green, #10b981)' : tone === 'error' ? '#ef4444' : 'var(--text-muted)';
}

type ProNote = { text: string; tone: 'ok' | 'error' | 'info' };
/** What the user's last Pro action said. Kept until Pro itself changes. */
let proNote: ProNote | undefined;

// ── Free tries of the Pro features (tries.ts) ─────────────────────────────────

let tries: TryViews = tryViewsOf(undefined);
let tryTimer: ReturnType<typeof setInterval> | undefined;

/** Pro, or a free use of this feature ready now. */
function canUse(feature: ProFeature): boolean {
  return proView.active || tries[feature].ready;
}

/** A feature's free use is spent: the card where the user acted. In the Pro
 *  card it stands in for the trial link above it, not beside it. */
function showWait(feature: ProFeature, where: HTMLElement): void {
  if (where === proMsg) proNote = undefined;
  const card = waitCard({
    feature,
    view: tries[feature],
    t: translate,
    lang: uiLanguage(),
    compact: true,
    live: !where.closest('[role="status"], [aria-live]'),
    onTrial: () => openProPage('account'),
    onDismiss: () => {
      where.replaceChildren();
      proGetCode.hidden = proView.active;
    },
  });
  where.replaceChildren(card.el);
  where.style.color = '';
  if (where === proMsg) proGetCode.hidden = true;
  card.el.scrollIntoView({ block: 'nearest' });
}

/** Take a free use (none under Pro). Refused, the card shows in `where`;
 *  granted, the note ("Decoys: free use 2 of 5.") is returned for display. */
async function useFeature(feature: ProFeature, where: HTMLElement): Promise<{ ok: boolean; note: string | null }> {
  const res = await claimTry(feature);
  renderTries(res.tries);
  if (!res.ok) showWait(feature, where);
  return { ok: res.ok, note: useNote(feature, res, translate) };
}

/** One row of the "Try Pro free" meter, with a ticker when it is waiting. */
function tryRow(feature: ProFeature, view: TryView): { el: HTMLLIElement; tick?: () => void } {
  const row = document.createElement('li');
  row.className = 'try-row';
  const icon = document.createElement('span');
  icon.className = 'try-ico';
  icon.textContent = FEATURE_ICONS[feature];
  icon.setAttribute('aria-hidden', 'true');
  const name = document.createElement('span');
  name.className = 'try-name';
  name.textContent = featureName(feature, translate);
  const status = document.createElement('span');
  status.className = 'try-status';
  row.append(icon, name, status);

  if (view.welcomeLeft > 0) {
    const dots = document.createElement('span');
    dots.className = 'try-dots';
    dots.setAttribute('aria-hidden', 'true');
    for (let i = 0; i < WELCOME_TRIES; i++) {
      const dot = document.createElement('span');
      dot.className = i < view.welcomeLeft ? 'dot on' : 'dot';
      dots.append(dot);
    }
    const left = document.createElement('span');
    left.textContent = translate('tryStatusLeft', String(view.welcomeLeft), String(WELCOME_TRIES));
    status.append(dots, left);
    return { el: row };
  }
  if (view.ready || view.nextAt === null) {
    status.classList.add('ready');
    status.textContent = translate('tryStatusReady');
    return { el: row };
  }
  status.classList.add('wait');
  const nextAt = view.nextAt;
  const ring = progressRing('', 16);
  const time = document.createElement('span');
  time.className = 'try-time';
  time.setAttribute('aria-hidden', 'true');
  // Read once, as a time of day; the ticking wait is for the eye.
  const spoken = document.createElement('span');
  spoken.className = 'swc-sr';
  spoken.textContent = translate('tryBackAt', readyWhen(nextAt, translate, uiLanguage()));
  status.append(ring.el, time, spoken);
  const tick = (): void => {
    const now = Date.now();
    ring.set(waitLeft(view, now));
    time.textContent = formatDuration(nextAt - now, uiLanguage());
  };
  tick();
  return { el: row, tick };
}

/** The meter in the Pro card (Free only), the tags and the two toggles. */
function renderTries(views: TryViews = tries): void {
  tries = views;
  clearInterval(tryTimer);
  tryMeter.hidden = proView.active;
  if (!proView.active) {
    const rows = PRO_FEATURES.map((f) => tryRow(f, tries[f]));
    tryList.replaceChildren(...rows.map((r) => r.el));
    const ticking = rows.flatMap((r) => (r.tick ? [r.tick] : []));
    if (ticking.length) tryTimer = setInterval(() => ticking.forEach((tick) => tick()), 1000);
  }
  applyDecoyMode(decoySetting);
  applyCheckFiles(checkFilesSetting);
  renderProTags();
}

function renderPro(view: ProView, message?: ProNote): void {
  // Storing a new pass also re-renders from the storage watch: that must not
  // wipe the message the user's own click just put up.
  if (message) proNote = message;
  else if (view.active !== proView.active || view.hasCode !== proView.hasCode) proNote = undefined;
  proView = view;
  const paused = view.hasCode && !view.active && view.error !== 'invalid' && view.error !== 'not_pro';
  if (view.active && view.endsAt !== null) {
    proState.textContent = translate(view.plan === 'trial' ? 'proStateTrial' : 'proStatePro', formatDay(view.endsAt));
  } else {
    proState.textContent = translate(paused ? 'proStatePaused' : 'proStateFree');
  }
  proState.className = view.active ? 'state state-active' : 'state';
  proHint.hidden = view.active;
  proForm.hidden = view.active;
  proActions.hidden = !view.hasCode;
  if (proNote) setProMessage(proMsg, proNote.text, proNote.tone);
  else if (paused) setProMessage(proMsg, translate('proPausedNote'), 'info');
  else if (view.error && !view.active) setProMessage(proMsg, translate(PRO_ERRORS[view.error]), 'error');
  else if (!proMsg.querySelector('.swc')) proMsg.replaceChildren();
  // A spent feature's card offers the trial itself: no second link above it.
  proGetCode.hidden = view.active || proMsg.querySelector('.swc') !== null;
  renderTries();
}

/** Without Pro, each Pro feature shows its free uses: "3 free", "⏳ 23h 59m". */
function renderProTags(): void {
  const tagged: [HTMLElement, ProFeature][] = [
    [lblDecoyMode, 'decoy'],
    [lblCheckFiles, 'files'],
    [addRuleBtn, 'rules'],
    [importTermsBtn, 'watchlist'],
  ];
  for (const [node, feature] of tagged) {
    node.querySelector('.pro-tag')?.remove();
    if (proView.active) continue;
    const tag = document.createElement('span');
    tag.className = tries[feature].ready ? 'pro-tag' : 'pro-tag wait';
    tag.textContent = tryTag(tries[feature], translate, uiLanguage());
    node.append(tag);
  }
}

async function proRequest(action: 'proActivate' | 'proCheck', code?: string): Promise<void> {
  proActivateBtn.disabled = proCheckBtn.disabled = true;
  const label = action === 'proActivate' ? proActivateBtn : proCheckBtn;
  label.textContent = translate('proChecking');
  try {
    const res = (await chrome.runtime.sendMessage({ action, code })) as
      | { ok: boolean; error?: ProError; view: ProView }
      | undefined;
    if (!res) throw new Error('no answer');
    if (res.ok && res.view.active) proCode.value = '';
    renderPro(res.view, res.ok && res.view.active
      ? { text: translate('proActivated'), tone: 'ok' }
      : { text: translate(PRO_ERRORS[res.error ?? 'failed']), tone: 'error' });
  } catch {
    renderPro(proView, { text: translate('proErrFailed'), tone: 'error' });
  } finally {
    proActivateBtn.disabled = proCheckBtn.disabled = false;
    proActivateBtn.textContent = translate('proActivate');
    proCheckBtn.textContent = translate('proCheckAgain');
  }
}

function applyToggleState(stateEl: HTMLElement, on: boolean): void {
  stateEl.textContent = on ? translate('enabled') : translate('disabled');
  stateEl.className = on ? 'state state-active' : 'state state-inactive';
}

/** On with its free checks spent, the file check still holds every file (the
 *  user sends or removes it): it stays on and says when checking is back. */
function applyCheckFiles(enabled: boolean): void {
  checkFilesToggle.checked = enabled;
  const nextAt = tries.files.nextAt;
  if (enabled && !canUse('files') && nextAt !== null) {
    checkFilesState.textContent = translate('tryFilesHeldState', readyWhen(nextAt, translate, uiLanguage()));
    checkFilesState.className = 'state state-wait';
    return;
  }
  applyToggleState(checkFilesState, enabled);
}

/** On with no decoy left, labels go in instead: it shows off and says when
 *  decoys are back. The setting itself is kept. */
function applyDecoyMode(enabled: boolean): void {
  const on = enabled && canUse('decoy');
  decoyModeToggle.checked = on;
  const nextAt = tries.decoy.nextAt;
  if (enabled && !on && nextAt !== null) {
    decoyModeState.textContent = translate('tryBackAt', readyWhen(nextAt, translate, uiLanguage()));
    decoyModeState.className = 'state state-wait';
    return;
  }
  applyToggleState(decoyModeState, on);
}

function timeAgo(ts: number): string {
  const diff = Date.now() - ts;
  const mins = Math.floor(diff / 60000);
  if (mins < 1) return translate('timeJustNow');
  if (mins < 60) return translate('timeMinutesAgo', String(mins));
  const hours = Math.floor(mins / 60);
  if (hours < 24) return translate('timeHoursAgo', String(hours));
  return translate('timeDaysAgo', String(Math.floor(hours / 24)));
}

/** Static copy in popup.html, tagged data-i18n (text), data-i18n-title and
 *  data-i18n-placeholder with a key from _locales. */
function applyStaticTranslations(): void {
  document.querySelectorAll<HTMLElement>('[data-i18n]').forEach((el) => {
    el.textContent = translate(el.dataset.i18n ?? '');
  });
  document.querySelectorAll<HTMLElement>('[data-i18n-title]').forEach((el) => {
    el.title = translate(el.dataset.i18nTitle ?? '');
  });
  document.querySelectorAll<HTMLInputElement>('[data-i18n-placeholder]').forEach((el) => {
    el.placeholder = translate(el.dataset.i18nPlaceholder ?? '');
  });
}

function renderLabels(): void {
  applyPageLocale();
  applyStaticTranslations();
  lblProtection.textContent = translate('protectionLabel');
  lblLanguage.textContent = LANG_LABELS[langSelect.value] || 'Language';
  lblAutoRedact.textContent = translate('autoRedactLabel');
  lblDecoyMode.textContent = translate('decoyModeLabel');
  lblCheckFiles.textContent = translate('fileCheckLabel');
  lblScrubbedCap.textContent = translate('promptsScrubbed');
  lblCaughtCap.textContent = translate('piiCaught');
  lblHistory.textContent = translate('redactionHistory');
  clearHistoryBtn.textContent = translate('clearAll');
  lblFooterPrivacy.textContent = translate('footerPrivacy') !== 'footerPrivacy'
    ? translate('footerPrivacy')
    : '100% local, nothing leaves your browser';
  selectedLangName.textContent = LANG_NAMES[langSelect.value] || 'English';
  applyEnabled(toggle.checked);
  applyAutoRedact(autoRedactToggle.checked);
  renderPro(proView);
}

// ── History ───────────────────────────────────────────────────────────────────

async function renderHistory(): Promise<void> {
  const history = await getRedactionHistory();
  historyList.innerHTML = '';

  if (history.length === 0) {
    historyEmpty.textContent = translate('noHistory');
    historyEmpty.style.display = 'block';
    historyList.appendChild(historyEmpty);
    clearHistoryBtn.style.display = 'none';
    return;
  }

  historyEmpty.style.display = 'none';
  clearHistoryBtn.style.display = '';

  const recent = history.slice(-15).reverse();
  for (const r of recent) {
    const item = document.createElement('div');
    item.className = 'h-item';

    const info = document.createElement('div');
    info.className = 'h-info';

    const cat = document.createElement('div');
    cat.className = 'h-cat';

    const dot = document.createElement('span');
    dot.className = 'h-dot';
    cat.appendChild(dot);

    // Records store the English label; translate it here, old records included.
    const catText = document.createElement('span');
    const catKey = categoryKey(r.category) ?? builtinNameKey(r.category);
    if (!catKey) catText.style.textTransform = 'capitalize';
    catText.textContent = catKey ? translate(catKey) : r.category;
    cat.appendChild(catText);

    if (r.source === 'paste') {
      const badge = document.createElement('span');
      badge.className = 'h-badge';
      badge.textContent = '📋';
      cat.appendChild(badge);
    }

    const val = document.createElement('span');
    val.className = 'h-val';
    val.textContent = r.redactedValue;
    cat.appendChild(val);

    const meta = document.createElement('div');
    meta.className = 'h-meta';
    meta.textContent = `${sourceName(r.pageUrl)} — ${timeAgo(r.timestamp)}`;

    info.appendChild(cat);
    info.appendChild(meta);
    item.appendChild(info);

    const del = document.createElement('button');
    del.className = 'h-del';
    del.textContent = '×';
    del.addEventListener('click', async () => {
      await deleteRedactionRecord(r.id);
      await renderHistory();
    });
    item.appendChild(del);
    historyList.appendChild(item);
  }
}


function safeHostname(url: string): string {
  try { return new URL(url).hostname; } catch { return ''; }
}

/** Where a redaction happened: the site, or the composer (an extension page,
 *  whose hostname is just the extension id). */
function sourceName(url: string): string {
  return url.startsWith('chrome-extension://') ? translate('composerTitle') : safeHostname(url);
}

// ── Rules ─────────────────────────────────────────────────────────────────────

/** A shipped built-in rule name in the UI language; any other name as typed. */
function ruleDisplayName(name: string): string {
  const key = builtinNameKey(name);
  return key ? translate(key) : name;
}

function ruleTypeIcon(rule: { pattern: string; builtIn: boolean }): string {
  if (rule.pattern.includes('\\d') && rule.pattern.includes('\\s') && rule.pattern.includes('+?')) return '📞';
  for (const [key, preset] of Object.entries(RULE_PRESETS)) {
    if (rule.pattern === preset.pattern) return RULE_ICONS[key] || '📋';
  }
  return rule.builtIn ? '📋' : '⚙️';
}

async function renderRules(): Promise<void> {
  const rules = await getCustomRules();
  rulesList.innerHTML = '';

  if (rules.length === 0) {
    rulesEmpty.style.display = 'block';
    rulesList.appendChild(rulesEmpty);
    return;
  }
  rulesEmpty.style.display = 'none';

  for (const rule of rules) {
    const card = document.createElement('div');
    card.className = 'rule-card';

    const icon = document.createElement('span');
    icon.className = 'rule-icon';
    icon.textContent = ruleTypeIcon(rule);

    const body = document.createElement('div');
    body.className = 'rule-body';

    const nameEl = document.createElement('div');
    nameEl.className = 'rule-name';

    const textSpan = document.createElement('span');
    textSpan.className = 'rule-title-txt';
    textSpan.textContent = ruleDisplayName(rule.name);
    textSpan.title = textSpan.textContent;
    nameEl.appendChild(textSpan);

    if (rule.builtIn) {
      const badge = document.createElement('span');
      badge.className = 'rule-badge';
      badge.textContent = translate('badgeBuiltIn');
      nameEl.appendChild(badge);
    }

    const desc = document.createElement('div');
    desc.className = 'rule-desc';
    desc.textContent = rule.enabled ? translate('ruleActive', rule.replacement) : translate('disabled');

    body.appendChild(nameEl);
    body.appendChild(desc);

    const actions = document.createElement('div');
    actions.className = 'rule-actions';

    const sw = document.createElement('label');
    sw.className = 'switch';
    const inp = document.createElement('input');
    inp.type = 'checkbox';
    inp.checked = rule.enabled;
    inp.addEventListener('change', async () => {
      await updateCustomRule(rule.id, { enabled: inp.checked });
      notifyContentScript();
      await renderRules();
    });
    const sli = document.createElement('span');
    sli.className = 'slider';
    sw.appendChild(inp);
    sw.appendChild(sli);
    actions.appendChild(sw);

    // Edit button
    const editBtn = document.createElement('button');
    editBtn.className = 'rule-edit';
    editBtn.innerHTML = `<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M12 20h9"></path><path d="M16.5 3.5a2.121 2.121 0 0 1 3 3L7 19l-4 1 1-4L16.5 3.5z"></path></svg>`;
    editBtn.title = translate('editRule');
    // Editing a rule you have is free: fixing a typo shouldn't cost a use.
    editBtn.addEventListener('click', () => openEditRule(rule));
    actions.appendChild(editBtn);

    if (!rule.builtIn) {
      const del = document.createElement('button');
      del.className = 'rule-del';
      del.textContent = '×';
      del.addEventListener('click', async () => {
        await deleteCustomRule(rule.id);
        notifyContentScript();
        await renderRules();
      });
      actions.appendChild(del);
    }

    card.appendChild(icon);
    card.appendChild(body);
    card.appendChild(actions);
    rulesList.appendChild(card);
  }
}

function notifyContentScript(action: 'reloadRules' | 'reloadSites' = 'reloadRules'): void {
  try {
    chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
      if (tabs[0]?.id) chrome.tabs.sendMessage(tabs[0].id, { action }).catch(() => {});
    });
  } catch {}
}

// ── Add/Edit Rule Overlay ──────────────────────────────────────────────────────

let selectedType: string | null = null;
let editingRuleId: string | null = null;
/** Stored name of the rule being edited, so an untouched translated built-in
 *  name is saved back in English and keeps following the language. */
let editingRuleName = '';

addRuleBtn.addEventListener('click', () => {
  if (!canUse('rules')) {
    showWait('rules', rulesMsg);
    return;
  }
  openAddRule();
});
addRuleBack.addEventListener('click', () => closeAddRule());

function openAddRule(): void {
  editingRuleId = null;
  addRuleOverlay.classList.add('open');
  addRuleOverlay.querySelector('.aro-title')!.textContent = translate('addRuleTitle');
  saveRuleBtn.textContent = translate('saveRule');
  
  ruleNameIn.value = '';
  keywordIn.value = '';
  customPatternIn.value = '';
  ruleReplacementIn.value = '';
  selectedType = null;
  keywordGroup.style.display = 'none';
  customGroup.style.display = 'none';
  replacementGroup.style.display = 'none';
  suggestionsGroup.style.display = 'none';
  patternErr.classList.remove('show');
  customPatternIn.classList.remove('err');
  saveRuleBtn.disabled = true;
  typeGrid.querySelectorAll('.type-opt').forEach((o) => o.classList.remove('selected'));
  ruleNameIn.focus();
}

function openEditRule(rule: CustomRule): void {
  editingRuleId = rule.id;
  addRuleOverlay.classList.add('open');
  addRuleOverlay.querySelector('.aro-title')!.textContent = translate('editRuleTitle');
  saveRuleBtn.textContent = translate('saveChanges');

  editingRuleName = rule.name;
  ruleNameIn.value = ruleDisplayName(rule.name);
  ruleReplacementIn.value = rule.replacement;
  
  keywordIn.value = '';
  customPatternIn.value = '';
  patternErr.classList.remove('show');
  customPatternIn.classList.remove('err');

  // Detect type
  let detectedType = 'custom';
  if (rule.pattern.includes('\\d') && rule.pattern.includes('\\s') && rule.pattern.includes('+?')) {
    detectedType = 'phone';
  } else {
    for (const [key, preset] of Object.entries(RULE_PRESETS)) {
      if (rule.pattern === preset.pattern) {
        detectedType = key;
        break;
      }
    }
  }

  // If custom, check if it's keyword-based
  if (detectedType === 'custom' && !/[*+?^${}()|[\]\\]/.test(rule.pattern.replace(/\\./g, ''))) {
    detectedType = 'keyword';
    keywordIn.value = rule.pattern.replace(/\\(.)/g, '$1');
  } else if (detectedType === 'custom') {
    customPatternIn.value = rule.pattern;
  }

  selectedType = detectedType;
  typeGrid.querySelectorAll('.type-opt').forEach((o) => {
    o.classList.toggle('selected', o.getAttribute('data-type') === detectedType);
  });

  keywordGroup.style.display = selectedType === 'keyword' ? 'block' : 'none';
  customGroup.style.display = selectedType === 'custom' ? 'block' : 'none';
  suggestionsGroup.style.display = selectedType === 'custom' ? 'block' : 'none';
  replacementGroup.style.display = 'block';

  updateSaveState();
}

function closeAddRule(): void {
  addRuleOverlay.classList.remove('open');
  ruleSaveMsg.replaceChildren();
}

// Type picker
typeGrid.addEventListener('click', (e) => {
  const opt = (e.target as HTMLElement).closest<HTMLElement>('.type-opt');
  if (!opt) return;
  typeGrid.querySelectorAll('.type-opt').forEach((o) => o.classList.remove('selected'));
  opt.classList.add('selected');
  selectedType = opt.getAttribute('data-type');

  keywordGroup.style.display = selectedType === 'keyword' ? 'block' : 'none';
  customGroup.style.display = selectedType === 'custom' ? 'block' : 'none';
  suggestionsGroup.style.display = selectedType === 'custom' ? 'block' : 'none';
  replacementGroup.style.display = 'block';

  // Apply default replacement label and name if empty
  if (selectedType) {
    if (!ruleNameIn.value.trim()) {
      const nameKey = PRESET_NAME_KEYS[selectedType];
      ruleNameIn.value = nameKey ? translate(nameKey) : '';
    }
    if (selectedType !== 'keyword' && selectedType !== 'custom') {
      const preset = RULE_PRESETS[selectedType];
      if (preset) {
        ruleReplacementIn.value = preset.replacement;
      }
    } else if (selectedType === 'keyword') {
      ruleReplacementIn.value = '[REDACTED]';
    } else if (selectedType === 'custom') {
      ruleReplacementIn.value = '[CUSTOM]';
    }
  }

  updateSaveState();
});

// Suggestions selection click handler
patternSuggestions.addEventListener('click', (e) => {
  const chip = (e.target as HTMLElement).closest<HTMLElement>('.type-opt');
  if (!chip) return;
  
  const pattern = chip.getAttribute('data-pattern') || '';
  const name = chip.getAttribute('data-name') || '';
  const rep = chip.getAttribute('data-rep') || '';

  ruleNameIn.value = name;
  customPatternIn.value = pattern;
  ruleReplacementIn.value = rep;

  // Clear errors if any
  patternErr.classList.remove('show');
  customPatternIn.classList.remove('err');

  updateSaveState();
});

// Live validation
ruleNameIn.addEventListener('input', updateSaveState);
keywordIn.addEventListener('input', updateSaveState);
ruleReplacementIn.addEventListener('input', updateSaveState);
customPatternIn.addEventListener('input', () => {
  const p = customPatternIn.value.trim();
  if (p) {
    try {
      new RegExp(p, 'gi');
      if (isRegexSafe(p, 'gi')) {
        patternErr.classList.remove('show');
        customPatternIn.classList.remove('err');
      } else {
        patternErr.textContent = translate('patternTooComplex');
        patternErr.classList.add('show');
        customPatternIn.classList.add('err');
      }
    } catch {
      patternErr.textContent = translate('patternInvalid');
      patternErr.classList.add('show');
      customPatternIn.classList.add('err');
    }
  } else {
    patternErr.classList.remove('show');
    customPatternIn.classList.remove('err');
  }
  updateSaveState();
});

function updateSaveState(): void {
  const hasName = ruleNameIn.value.trim().length > 0;
  const hasType = selectedType !== null;
  const hasReplacement = ruleReplacementIn.value.trim().length > 0;
  let hasInput = true;

  if (selectedType === 'keyword') hasInput = keywordIn.value.trim().length > 0;
  if (selectedType === 'custom') {
    const p = customPatternIn.value.trim();
    hasInput = p.length > 0;
    try {
      new RegExp(p, 'gi');
      if (!isRegexSafe(p, 'gi')) {
        hasInput = false;
      }
    } catch {
      hasInput = false;
    }
  }
  saveRuleBtn.disabled = !(hasName && hasType && hasInput && hasReplacement);
}

saveRuleBtn.addEventListener('click', async () => {
  if (saveRuleBtn.disabled) return;

  const name = ruleNameIn.value.trim();
  const replacement = ruleReplacementIn.value.trim() || '[REDACTED]';
  let pattern = '';
  let flags = 'gi';

  if (selectedType === 'keyword') {
    const kw = keywordIn.value.trim();
    pattern = kw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    flags = 'gi';
  } else if (selectedType === 'custom') {
    pattern = customPatternIn.value.trim();
    flags = 'gi';
  } else if (selectedType) {
    const preset = RULE_PRESETS[selectedType];
    if (preset) {
      pattern = preset.pattern;
      flags = preset.flags;
    }
  }

  if (!pattern) return;

  // Saving a new rule is the use (opening the editor, and edits, are free).
  // Refused, the editor stays open with the card, so the rule is not lost.
  // The button waits for the answer: a double click must not save (or count) twice.
  saveRuleBtn.disabled = true;
  const use = editingRuleId ? { ok: true, note: null } : await useFeature('rules', ruleSaveMsg);
  if (!use.ok) {
    saveRuleBtn.disabled = false;
    return;
  }
  if (editingRuleId) {
    const keptName = name === ruleDisplayName(editingRuleName) ? editingRuleName : name;
    await updateCustomRule(editingRuleId, { name: keptName, pattern, flags, replacement });
    editingRuleId = null;
  } else {
    await addCustomRule({ name, pattern, flags, replacement, enabled: true, builtIn: false });
  }
  closeAddRule();
  notifyContentScript();
  await renderRules();
  if (use.note) setProMessage(rulesMsg, use.note, 'info');
});

// ── Initialize ────────────────────────────────────────────────────────────────

async function init(): Promise<void> {
  const settings = await getSettings();
  await loadTranslations();

  // Language
  const uiLang = (chrome.i18n.getUILanguage ? chrome.i18n.getUILanguage() : 'en').replace('-', '_');
  const selectedLang = settings.language ?? uiLang ?? 'en';
  const locales = ['en', 'fr', 'es', 'pt', 'de', 'ar', 'zh_CN'];
  let targetLocale = locales.includes(selectedLang) ? selectedLang : 'en';
  if (selectedLang.startsWith('zh')) targetLocale = 'zh_CN';
  langSelect.value = targetLocale;

  applyEnabled(settings.enabled);
  renderLabels();

  const stats = await getStats();
  scrubbedEl.textContent = String(stats.promptsScrubbed);
  caughtEl.textContent = String(stats.piiCaught);
  applyAutoRedact(!!settings.autoRedact);
  decoySetting = !!settings.aliasMode;
  checkFilesSetting = !!settings.checkFiles;
  const style = document.createElement('style');
  style.textContent = TRIES_CSS;
  document.head.append(style);
  // Renders now, and again whenever Pro starts, renews or ends.
  watchPro((view) => renderPro(view));
  // And whenever a free use is taken anywhere, or one comes back.
  watchTries((views) => renderTries(views));

  // Parallel renders
  // After loadTranslations: rendered earlier, the watchlist rows came out in
  // the browser's language instead of the one picked here.
  await Promise.all([renderRules(), renderHistory(), renderSites(), renderSiteStatus(), renderTerms()]);
}

// ── Event Listeners ───────────────────────────────────────────────────────────

// sidePanel.open() needs the click's user gesture, which an await would lose,
// so the window is resolved before the click.
let popupWindowId: number | undefined;
chrome.windows.getCurrent().then((w) => { popupWindowId = w.id; }).catch(() => {});

openComposerBtn.addEventListener('click', () => {
  void openComposer(popupWindowId).finally(() => window.close());
});

toggle.addEventListener('change', async () => {
  const settings = await getSettings();
  settings.enabled = toggle.checked;
  applyEnabled(toggle.checked);
  await setSettings(settings);
  await renderSiteStatus();
});

autoRedactToggle.addEventListener('change', async () => {
  const settings = await getSettings();
  settings.autoRedact = autoRedactToggle.checked;
  applyAutoRedact(autoRedactToggle.checked);
  await setSettings(settings);
});

// Free to switch on at any time: with no check left it holds files instead.
checkFilesToggle.addEventListener('change', async () => {
  const settings = await getSettings();
  settings.checkFiles = checkFilesSetting = checkFilesToggle.checked;
  applyCheckFiles(checkFilesToggle.checked);
  await setSettings(settings);
});

decoyModeToggle.addEventListener('change', async () => {
  if (decoyModeToggle.checked && !canUse('decoy')) {
    decoyModeToggle.checked = false;
    showWait('decoy', proMsg);
    return;
  }
  const settings = await getSettings();
  settings.aliasMode = decoySetting = decoyModeToggle.checked;
  applyDecoyMode(decoyModeToggle.checked);
  await setSettings(settings);
});

proActivateBtn.addEventListener('click', () => void proRequest('proActivate', proCode.value));
proCode.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') void proRequest('proActivate', proCode.value);
});
proCheckBtn.addEventListener('click', () => void proRequest('proCheck'));
proRemoveBtn.addEventListener('click', async () => {
  try {
    const res = (await chrome.runtime.sendMessage({ action: 'proRemove' })) as { view?: ProView } | undefined;
    renderPro(res?.view ?? FREE_VIEW, { text: translate('proRemoved'), tone: 'info' });
  } catch {
    renderPro(proView, { text: translate('proErrFailed'), tone: 'error' });
  }
});

langSelect.addEventListener('change', async () => {
  const settings = await getSettings();
  settings.language = langSelect.value;
  await setSettings(settings);
  await loadTranslations();
  renderLabels();
  await Promise.all([renderHistory(), renderRules(), renderSites(), renderTerms(), renderSiteStatus()]);
});

clearHistoryBtn.addEventListener('click', async () => {
  await clearRedactionHistory();
  await renderHistory();
});

resetRulesBtn.addEventListener('click', async () => {
  if (confirm(translate('confirmResetRules'))) {
    await resetBuiltinRules();
    notifyContentScript();
    await renderRules();
  }
});

// ── Sites Tab ──────────────────────────────────────────────────────────────────

function showSiteMsg(text: string, type: 'success' | 'error' | 'info' = 'info'): void {
  let msgEl = document.getElementById('siteFeedbackMsg');
  if (!msgEl) {
    msgEl = document.createElement('div');
    msgEl.id = 'siteFeedbackMsg';
    const panel = document.getElementById('panelSites');
    const scrollList = panel?.querySelector('.scroll-list');
    if (scrollList && panel) panel.insertBefore(msgEl, scrollList);
  }
  
  const colors: Record<string, string> = {
    success: 'background:#d1fae5;color:#065f46;',
    error: 'background:#fee2e2;color:#991b1b;',
    info: 'background:#e0e7ff;color:#3730a3;',
  };
  
  // Set initial styles
  msgEl.style.cssText = 'font-size:10px;font-weight:600;padding:6px 10px;border-radius:8px;margin-bottom:8px;transition:opacity .3s, margin .3s, padding .3s, height .3s; display:block; opacity:0; ' + colors[type];
  msgEl.textContent = text;
  
  // Clear any existing timeouts on the element
  if ((msgEl as any).timeoutId) clearTimeout((msgEl as any).timeoutId);
  if ((msgEl as any).displayTimeoutId) clearTimeout((msgEl as any).displayTimeoutId);
  
  // Force a reflow before setting opacity
  msgEl.getBoundingClientRect();
  msgEl.style.opacity = '1';
  
  (msgEl as any).timeoutId = setTimeout(() => {
    if (msgEl) {
      msgEl.style.opacity = '0';
      (msgEl as any).displayTimeoutId = setTimeout(() => {
        if (msgEl && msgEl.style.opacity === '0') {
          msgEl.style.display = 'none';
        }
      }, 300);
    }
  }, 2500);
}

async function renderSites(): Promise<void> {
  const { allowedSites } = await getSiteSettings();
  sitesList.innerHTML = '';

  if (allowedSites.length === 0) {
    sitesEmpty.style.display = 'block';
    sitesList.appendChild(sitesEmpty);
    return;
  }
  sitesEmpty.style.display = 'none';

  for (const origin of allowedSites) {
    const isDefault = DEFAULT_ALLOWED_SITES_LIST.includes(origin);

    const item = document.createElement('div');
    item.className = 'site-item';

    const originEl = document.createElement('span');
    originEl.className = 'site-origin';
    originEl.textContent = origin.replace(/^https?:\/\//, '');
    originEl.title = origin;
    item.appendChild(originEl);

    if (isDefault) {
      const badge = document.createElement('span');
      badge.className = 'site-default-badge';
      badge.textContent = translate('badgeBuiltIn');
      item.appendChild(badge);
    }

    const del = document.createElement('button');
    del.className = 'site-del';
    del.title = translate('removeSite');
    del.innerHTML = `<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>`;
    del.addEventListener('click', async () => {
      await removeAllowedSite(origin);
      notifyContentScript('reloadSites');
      await Promise.all([renderSites(), renderSiteStatus()]);
    });
    item.appendChild(del);

    sitesList.appendChild(item);
  }
}

function normalizeOrigin(raw: string): string | null {
  try {
    const url = new URL(raw.startsWith('http') ? raw : `https://${raw}`);
    return url.origin; // e.g. "https://example.com"
  } catch {
    return null;
  }
}

addSiteBtn.addEventListener('click', async () => {
  const raw = siteUrlIn.value.trim();
  if (!raw) return;
  const origin = normalizeOrigin(raw);
  if (!origin) { siteUrlIn.classList.add('err'); return; }
  siteUrlIn.classList.remove('err');
  siteUrlIn.value = '';
  const added = await addAllowedSite(origin);
  notifyContentScript('reloadSites');
  await Promise.all([renderSites(), renderSiteStatus()]);
  showSiteAddedMsg(origin, added);
});

siteUrlIn.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') addSiteBtn.click();
  else siteUrlIn.classList.remove('err');
});

addCurrentSiteBtn.addEventListener('click', async () => {
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    const url = tab?.url;
    if (!url) {
      showSiteMsg(translate('siteNoUrl'), 'error');
      return;
    }
    const origin = new URL(url).origin;
    if (origin === 'null' || origin.startsWith('chrome')) {
      showSiteMsg(translate('siteInternalPage'), 'error');
      return;
    }
    const added = await addAllowedSite(origin);
    notifyContentScript('reloadSites');
    await Promise.all([renderSites(), renderSiteStatus()]);
    showSiteAddedMsg(origin, added);
  } catch {
    showSiteMsg(translate('siteTabReadFailed'), 'error');
  }
});

function showSiteAddedMsg(origin: string, added: boolean): void {
  showSiteMsg(
    added ? `✓ ${translate('siteAdded', origin.replace(/^https?:\/\//, ''))}` : translate('siteAlreadyListed'),
    added ? 'success' : 'info',
  );
}

resetSitesBtn.addEventListener('click', async () => {
  if (confirm(translate('confirmResetSites'))) {
    await resetAllowedSites();
    notifyContentScript('reloadSites');
    await Promise.all([renderSites(), renderSiteStatus()]);
  }
});

// ── This-site status (Home tab) ───────────────────────────────────────────────
//
// The shield is opt-in per site, so the popup says whether it is on for the
// tab you are looking at, and offers to add it when it is not.

/** The active tab, when it is a page the shield can run on (http/https). */
async function activeWebTab(): Promise<{ id: number; origin: string } | null> {
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (tab?.id === undefined || !tab.url) return null;
    const url = new URL(tab.url);
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
    return { id: tab.id, origin: url.origin };
  } catch {
    return null;
  }
}

/** Whether the tab's content script answers. It does not on a page that was
 *  already open when the extension was installed or updated, until it reloads. */
async function contentScriptAnswers(tabId: number): Promise<boolean> {
  try {
    const res = (await chrome.tabs.sendMessage(tabId, { action: 'getStatus' })) as StatusResponse | undefined;
    return typeof res?.siteEnabled === 'boolean';
  } catch {
    return false;
  }
}

/** Bumped per render so a slow earlier render cannot overwrite a newer one. */
let siteStatusSeq = 0;

async function renderSiteStatus(): Promise<void> {
  const seq = ++siteStatusSeq;
  const show = (text: string, kind: 'active' | 'inactive' | 'warn', canAdd = false): void => {
    if (seq !== siteStatusSeq) return;
    siteStatus.textContent = text;
    siteStatus.className = `state state-${kind}`;
    addThisSiteBtn.hidden = !canAdd;
  };

  const tab = await activeWebTab();
  if (!tab) return show(translate('siteUnavailable'), 'inactive');
  const host = tab.origin.replace(/^https?:\/\//, '');
  const { allowedSites } = await getSiteSettings();
  if (!allowedSites.includes(tab.origin)) return show(`${host} · ${translate('siteNotProtected')}`, 'warn', true);
  if (!(await contentScriptAnswers(tab.id))) return show(`${host} · ${translate('siteReloadNeeded')}`, 'warn');
  if (!toggle.checked) return show(`${host} · ${translate('statusPaused')}`, 'inactive');
  show(`${host} · ${translate('siteProtected')}`, 'active');
}

addThisSiteBtn.addEventListener('click', async () => {
  const tab = await activeWebTab();
  if (!tab) return;
  await addAllowedSite(tab.origin);
  notifyContentScript('reloadSites');
  await Promise.all([renderSites(), renderSiteStatus()]);
});

// ── Watchlist (imported terms file) ────────────────────────────────────────────

const dlSampleBtn = document.getElementById('dlSampleBtn') as HTMLButtonElement;
const importTermsBtn = document.getElementById('importTermsBtn') as HTMLButtonElement;
const termsFileIn = document.getElementById('termsFileIn') as HTMLInputElement;
const termsList = document.getElementById('termsList') as HTMLDivElement;
const termsEmpty = document.getElementById('termsEmpty') as HTMLDivElement;
const termsMsg = document.getElementById('termsMsg') as HTMLDivElement;

const TERM_ACTION_BADGE: Record<CustomTerm['action'], { icon: string; key: string }> = {
  redact: { icon: '⬛', key: 'termRedact' },
  mask: { icon: '🛡', key: 'termMask' },
  decoy: { icon: '🎭', key: 'termDecoy' },
};

function showTermsMsg(text: string, kind: 'success' | 'error' | 'info'): void {
  termsMsg.textContent = text;
  termsMsg.style.color =
    kind === 'success' ? 'var(--green, #10b981)' : kind === 'error' ? '#ef4444' : 'var(--text-muted)';
}

async function renderTerms(): Promise<void> {
  const terms = await getCustomTerms();
  termsList.querySelectorAll('.rule-card').forEach((el) => el.remove());
  termsEmpty.style.display = terms.length === 0 ? '' : 'none';

  for (const t of terms) {
    const card = document.createElement('div');
    card.className = 'rule-card';

    const body = document.createElement('div');
    body.className = 'rule-body';
    const nameEl = document.createElement('div');
    nameEl.className = 'rule-title';
    const textSpan = document.createElement('span');
    textSpan.className = 'rule-title-txt';
    textSpan.textContent = t.term;
    textSpan.title = t.term;
    nameEl.appendChild(textSpan);
    const badge = document.createElement('span');
    badge.className = 'rule-badge';
    const action = TERM_ACTION_BADGE[t.action];
    badge.textContent = `${action.icon} ${translate(action.key)}`;
    nameEl.appendChild(badge);

    const desc = document.createElement('div');
    desc.className = 'rule-desc';
    desc.textContent = `→ ${t.replacement || translate('termAutoReplacement')}`;

    body.appendChild(nameEl);
    body.appendChild(desc);

    const actions = document.createElement('div');
    actions.className = 'rule-actions';
    const del = document.createElement('button');
    del.className = 'rule-del';
    del.textContent = '×';
    del.title = translate('removeFromWatchlist');
    del.addEventListener('click', async () => {
      await deleteCustomTerm(t.id);
      await renderTerms();
    });
    actions.appendChild(del);

    card.appendChild(body);
    card.appendChild(actions);
    termsList.appendChild(card);
  }
}

dlSampleBtn.addEventListener('click', () => {
  const blob = new Blob([sampleTermsFile()], { type: 'text/csv' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = 'sether-watchlist.csv';
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
  showTermsMsg(translate('termsSampleDownloaded'), 'info');
});

importTermsBtn.addEventListener('click', () => {
  if (!canUse('watchlist')) {
    showWait('watchlist', termsMsg);
    return;
  }
  termsFileIn.click();
});

termsFileIn.addEventListener('change', async () => {
  const file = termsFileIn.files?.[0];
  termsFileIn.value = '';
  if (!file) return;
  if (file.size > 512 * 1024) {
    showTermsMsg(translate('termsFileTooLarge'), 'error');
    return;
  }
  try {
    const content = await file.text();
    const { terms, issues } = parseTermsFile(content);
    const first = issues[0];
    const firstText = first ? translate(first.key, ...first.params) : '';
    if (terms.length === 0) {
      showTermsMsg(firstText || translate('termsNoneFound'), 'error');
      return;
    }
    // A file that imports is the use; one with nothing usable costs nothing.
    const use = await useFeature('watchlist', termsMsg);
    if (!use.ok) return;
    await setCustomTerms(terms);
    await renderTerms();
    // An unknown action or an ignored replacement still imports the line.
    const skipped = issues.filter((i) => SKIPPING_ISSUES.has(i.key)).length;
    const notes = [skipped > 0 ? translate('termsLinesSkipped', String(skipped)) : '', firstText, use.note ?? ''].filter(Boolean);
    showTermsMsg(`✓ ${[translate('termsImported', String(terms.length)), ...notes].join(' ')}`, 'success');
  } catch {
    showTermsMsg(translate('termsReadFailed'), 'error');
  }
});

init();
