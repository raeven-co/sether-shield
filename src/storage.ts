// Storage helpers for Sether Shield.
//
// All persistence uses chrome.storage.local ONLY. No external databases,
// no network calls. This is a deliberate architectural decision — browser
// extensions cannot securely use external databases because credentials
// would be fully exposed in the extension source.
//
// Storage schema:
// ┌──────────────────┬─────────────────────────────────────────────────────┐
// │ Key              │ Value                                               │
// ├──────────────────┼─────────────────────────────────────────────────────┤
// │ settings         │ { enabled: boolean, autoRedact?: boolean,           │
// │                  │   language?: string }                               │
// │ stats            │ { promptsScrubbed: number, piiCaught: number }      │
// │ siteSettings     │ { allowedSites: string[], defaultsRev?: number }    │
// │ redactionHistory │ RedactionRecord[] (max 500, FIFO eviction)          │
// │ customRules      │ CustomRule[] (user-defined regex rules, incl.       │
// │                  │ pre-seeded built-ins)                               │
// └──────────────────┴─────────────────────────────────────────────────────┘
//
// CRITICAL: redactionHistory stores ONLY masked values (e.g. "j•••@g•••.com"),
// NEVER the original sensitive data.

import type {
  RedactionRecord,
  SiteSettings,
  Settings,
  Stats,
  CustomRule,
} from './types.js';
import type { CustomTerm } from './terms.js';
import { LOCALES } from './locales.js';

// ── Settings ──────────────────────────────────────────────────────────────────

export async function getSettings(): Promise<Settings> {
  return new Promise((resolve) => {
    chrome.storage.local.get('settings', (v) => {
      resolve({ enabled: true, autoRedact: false, ...v?.settings });
    });
  });
}

export async function setSettings(settings: Settings): Promise<void> {
  return new Promise((resolve) => {
    chrome.storage.local.set({ settings }, resolve);
  });
}

// ── Stats ─────────────────────────────────────────────────────────────────────

export async function getStats(): Promise<Stats> {
  return new Promise((resolve) => {
    chrome.storage.local.get('stats', (v) => {
      resolve(v?.stats ?? { promptsScrubbed: 0, piiCaught: 0 });
    });
  });
}

export async function bumpStats(piiCaught: number): Promise<void> {
  const stats = await getStats();
  return new Promise((resolve) => {
    chrome.storage.local.set({
      stats: {
        promptsScrubbed: stats.promptsScrubbed + 1,
        piiCaught: stats.piiCaught + piiCaught,
      },
    }, resolve);
  });
}

// ── Per-site allowlist (opt-IN model) ─────────────────────────────────────────
//
// Design decision: OPT-IN model.
// The shield activates ONLY on origins explicitly listed in allowedSites.
// Default list contains major AI chat platforms.

const DEFAULT_ALLOWED_SITES = [
  'https://chatgpt.com',
  'https://chat.openai.com',
  'https://claude.ai',
  'https://gemini.google.com',
  'https://chat.deepseek.com',
  'https://www.perplexity.ai',
  'https://copilot.microsoft.com',
  'https://poe.com',
  'https://character.ai',
  'https://huggingface.co',
  'https://chat.mistral.ai',
  'https://grok.x.ai',
  'https://grok.com',
];

export const DEFAULT_ALLOWED_SITES_LIST = DEFAULT_ALLOWED_SITES;

/** Bumped whenever a stored allowlist needs a one-time fix-up (see below). */
const SITE_DEFAULTS_REV = 1;

/** One-time fix-ups to a stored allowlist. Each runs once, guarded by
 *  defaultsRev, so a site the user removes afterwards stays removed.
 *  Rev 1: grok.x.ai now redirects to x.ai marketing and Grok chat lives at
 *  grok.com, so anyone protecting the old origin gets the new one too. */
function migrateSiteSettings(stored: SiteSettings): SiteSettings {
  const sites = [...stored.allowedSites];
  const grokOld = sites.indexOf('https://grok.x.ai');
  if (grokOld >= 0 && !sites.includes('https://grok.com')) sites.splice(grokOld + 1, 0, 'https://grok.com');
  return { ...stored, allowedSites: sites, defaultsRev: SITE_DEFAULTS_REV };
}

export async function getSiteSettings(): Promise<SiteSettings> {
  return new Promise((resolve) => {
    chrome.storage.local.get('siteSettings', (v) => {
      const stored = v?.siteSettings as SiteSettings | undefined;
      if (stored?.allowedSites) {
        if ((stored.defaultsRev ?? 0) >= SITE_DEFAULTS_REV) {
          resolve(stored);
          return;
        }
        const migrated = migrateSiteSettings(stored);
        chrome.storage.local.set({ siteSettings: migrated }, () => resolve(migrated));
        return;
      }
      // First run or legacy — seed defaults
      const defaults: SiteSettings = { allowedSites: [...DEFAULT_ALLOWED_SITES], defaultsRev: SITE_DEFAULTS_REV };
      chrome.storage.local.set({ siteSettings: defaults }, () => resolve(defaults));
    });
  });
}

export async function setSiteSettings(siteSettings: SiteSettings): Promise<void> {
  return new Promise((resolve) => {
    chrome.storage.local.set({ siteSettings }, resolve);
  });
}

export async function isSiteEnabled(origin: string): Promise<boolean> {
  const settings = await getSiteSettings();
  return settings.allowedSites.includes(origin);
}

export async function addAllowedSite(origin: string): Promise<boolean> {
  const settings = await getSiteSettings();
  if (settings.allowedSites.includes(origin)) {
    return false; // already exists
  }
  settings.allowedSites.push(origin);
  await setSiteSettings(settings);
  return true; // newly added
}

export async function removeAllowedSite(origin: string): Promise<void> {
  const settings = await getSiteSettings();
  settings.allowedSites = settings.allowedSites.filter((s) => s !== origin);
  await setSiteSettings(settings);
}

export async function resetAllowedSites(): Promise<void> {
  await setSiteSettings({ allowedSites: [...DEFAULT_ALLOWED_SITES], defaultsRev: SITE_DEFAULTS_REV });
}

// ── Redaction history ─────────────────────────────────────────────────────────

export async function getRedactionHistory(): Promise<RedactionRecord[]> {
  return new Promise((resolve) => {
    chrome.storage.local.get('redactionHistory', (v) => {
      resolve(v?.redactionHistory ?? []);
    });
  });
}

/** Store a redaction record. NEVER pass the original sensitive value.
 *  Only store the masked/redacted version (e.g. "j•••@g•••.com"). */
export async function addRedactionRecord(
  record: Omit<RedactionRecord, 'id'>,
): Promise<void> {
  const history = await getRedactionHistory();
  const id = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  history.push({ ...record, id });
  // FIFO eviction: keep at most 500 records
  if (history.length > 500) history.splice(0, history.length - 500);
  return new Promise((resolve) => {
    chrome.storage.local.set({ redactionHistory: history }, resolve);
  });
}

export async function deleteRedactionRecord(id: string): Promise<void> {
  const history = await getRedactionHistory();
  const filtered = history.filter((r) => r.id !== id);
  return new Promise((resolve) => {
    chrome.storage.local.set({ redactionHistory: filtered }, resolve);
  });
}

export async function clearRedactionHistory(): Promise<void> {
  return new Promise((resolve) => {
    chrome.storage.local.set({ redactionHistory: [] }, resolve);
  });
}

// ── Feature 2: Custom redaction rules ─────────────────────────────────────────

/** Pre-seeded built-in rules. Users can disable but not delete these. */
const BUILTIN_RULES: CustomRule[] = [
  {
    id: 'builtin-national-id',
    name: 'National Identification Number',
    pattern: '\\b[A-Za-z]{2}\\s?\\d{6}\\s?[A-Za-z0-9]\\b|\\b\\d{3}-\\d{2}-\\d{4}\\b',
    flags: 'gi',
    replacement: '[NATIONAL-ID]',
    enabled: true,
    builtIn: true,
  },
  {
    id: 'builtin-tax-id',
    name: 'Employer ID / Tax Number',
    pattern: '\\b\\d{2}-\\d{7}\\b',
    flags: 'g',
    replacement: '[TAX-ID]',
    enabled: true,
    builtIn: true,
  },
  {
    id: 'builtin-dob-verbal',
    name: 'Date of Birth (verbal, e.g. "born on January 5, 1990")',
    pattern: '\\bborn\\s+(?:on\\s+)?(?:January|February|March|April|May|June|July|August|September|October|November|December|Jan|Feb|Mar|Apr|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\\s+\\d{1,2}(?:st|nd|rd|th)?(?:,?\\s+\\d{4})?\\b',
    flags: 'gi',
    replacement: '[DOB]',
    enabled: true,
    builtIn: true,
  },
  {
    id: 'builtin-bank-account',
    name: 'Bank Account Number (8–18 digits)',
    pattern: '\\b\\d{8,18}\\b',
    flags: 'g',
    replacement: '[ACCOUNT]',
    enabled: false,
    builtIn: true,
  },
  {
    id: 'builtin-drivers-license',
    name: "Driver's License / Permit ID",
    pattern: '\\b[A-Za-z]\\d{4}-\\d{5}-\\d{5}\\b|\\b(?=.*\\d)[A-Za-z0-9]{6,12}\\b',
    flags: 'gi',
    replacement: '[LICENSE-ID]',
    enabled: false,
    builtIn: true,
  },
  {
    id: 'builtin-api-key-assign',
    name: 'API Key / Password Assignment',
    pattern: '\\b(?:key|token|secret|password|passwd|pwd)\\s*[:=]\\s*["\']?[A-Za-z0-9_\\-]{16,64}["\']?\\b',
    flags: 'gi',
    replacement: '[API-KEY]',
    enabled: true,
    builtIn: true,
  },
];

/** Locale keys for the shipped built-in rule names, by rule id. */
const BUILTIN_NAME_KEYS: Record<string, string> = {
  'builtin-national-id': 'ruleNationalId',
  'builtin-tax-id': 'ruleTaxId',
  'builtin-dob-verbal': 'ruleDobVerbal',
  'builtin-bank-account': 'ruleBankAccount',
  'builtin-drivers-license': 'ruleDriversLicense',
  'builtin-api-key-assign': 'ruleApiKeyAssign',
};

/** Locale key for a shipped built-in rule name, else undefined. Rule names are
 *  stored in English, so an unchanged built-in name follows the UI language
 *  while a name the user typed is shown as typed. */
export function builtinNameKey(name: string): string | undefined {
  const shipped = BUILTIN_RULES.find((r) => r.name === name);
  return shipped ? BUILTIN_NAME_KEYS[shipped.id] : undefined;
}

export async function getCustomRules(): Promise<CustomRule[]> {
  return new Promise((resolve) => {
    chrome.storage.local.get('customRules', (v) => {
      let stored: CustomRule[] = v?.customRules ?? [];
      let updated = false;

      // Migrate existing stored driver's license rule if it uses the old pattern
      stored = stored.map((r) => {
        if (
          r.id === 'builtin-drivers-license' &&
          r.pattern === '\\b[A-Za-z]\\d{4}-\\d{5}-\\d{5}\\b|\\b[A-Za-z0-9]{6,12}\\b'
        ) {
          updated = true;
          return {
            ...r,
            pattern: '\\b[A-Za-z]\\d{4}-\\d{5}-\\d{5}\\b|\\b(?=.*\\d)[A-Za-z0-9]{6,12}\\b',
          };
        }
        return r;
      });

      if (updated) {
        chrome.storage.local.set({ customRules: stored });
      }

      // Merge built-ins: add any missing built-in IDs
      const storedIds = new Set(stored.map((r) => r.id));
      const merged = [...stored];
      for (const builtin of BUILTIN_RULES) {
        if (!storedIds.has(builtin.id)) {
          merged.unshift(builtin);
        }
      }
      resolve(merged);
    });
  });
}

export async function setCustomRules(rules: CustomRule[]): Promise<void> {
  return new Promise((resolve) => {
    chrome.storage.local.set({ customRules: rules }, resolve);
  });
}

export async function addCustomRule(rule: Omit<CustomRule, 'id'>): Promise<CustomRule> {
  const rules = await getCustomRules();
  const newRule: CustomRule = {
    ...rule,
    id: `custom-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
  };
  rules.push(newRule);
  await setCustomRules(rules);
  return newRule;
}

export async function updateCustomRule(id: string, updates: Partial<CustomRule>): Promise<void> {
  const rules = await getCustomRules();
  const idx = rules.findIndex((r) => r.id === id);
  if (idx >= 0) {
    rules[idx] = { ...rules[idx]!, ...updates };
    await setCustomRules(rules);
  }
}

export async function deleteCustomRule(id: string): Promise<void> {
  const rules = await getCustomRules();
  // Built-in rules cannot be deleted — only disabled
  const filtered = rules.filter((r) => r.id !== id || r.builtIn);
  await setCustomRules(filtered);
}

export async function resetBuiltinRules(): Promise<void> {
  return new Promise((resolve) => {
    chrome.storage.local.get('customRules', (v) => {
      const stored: CustomRule[] = v?.customRules ?? [];
      // Keep only user-created rules
      const userRules = stored.filter((r) => !r.builtIn && !r.id.startsWith('builtin-'));
      chrome.storage.local.set({ customRules: userRules }, () => resolve());
    });
  });
}



// ── Watchlist terms (imported from a user file) ───────────────────────────────
//
// Deliberate exception to "never store originals": watchlist terms ARE the
// user's own sensitive values, imported explicitly so future prompts stay
// protected across restarts. Local-only; this extension makes zero network
// calls. The popup states this next to the import button.

export async function getCustomTerms(): Promise<CustomTerm[]> {
  return new Promise((resolve) => {
    chrome.storage.local.get('customTerms', (v) => {
      resolve((v?.customTerms as CustomTerm[] | undefined) ?? []);
    });
  });
}

export async function setCustomTerms(terms: CustomTerm[]): Promise<void> {
  return new Promise((resolve) => {
    chrome.storage.local.set({ customTerms: terms }, () => resolve());
  });
}

export async function deleteCustomTerm(id: string): Promise<void> {
  const terms = await getCustomTerms();
  await setCustomTerms(terms.filter((t) => t.id !== id));
}

export async function clearCustomTerms(): Promise<void> {
  await setCustomTerms([]);
}

// ── Session vault persistence ─────────────────────────────────────────────────
//
// chrome.storage.session is held in MEMORY by the browser (never written to
// disk) and cleared when the browser closes — the same lifetime the in-page
// vault was meant to have, but it survives tab reloads and SPA navigations.
// That is the fix for "restore stopped working after the page refreshed":
// before this, the replacement→original map lived in content-script memory
// and died with the document, stranding every decoy already sent to the AI.
//
// The background service worker grants content scripts access via
// setAccessLevel('TRUSTED_AND_UNTRUSTED_CONTEXTS') — without that call this
// area is invisible here and these helpers quietly no-op (memory-only mode).

interface VaultRecord {
  /** replacement → { original, type, decoy? } for everything swapped in this
   *  session. `d` marks decoys (as opposed to masks / placeholders). */
  entries: Record<string, { o: string; t: string; d?: 1 }>;
}

export interface SessionVaultEntry {
  original: string;
  type: string;
  decoy: boolean;
}

export const VAULT_KEY = 'sessionVault';
const VAULT_MAX_ENTRIES = 2000;

export async function loadSessionVault(): Promise<Map<string, SessionVaultEntry>> {
  const out = new Map<string, SessionVaultEntry>();
  try {
    const area = chrome.storage?.session;
    if (!area) return out;
    const v = await area.get(VAULT_KEY);
    const rec = v?.[VAULT_KEY] as VaultRecord | undefined;
    if (rec?.entries) {
      for (const [replacement, e] of Object.entries(rec.entries)) {
        if (typeof e?.o === 'string') {
          out.set(replacement, { original: e.o, type: e.t ?? 'DEFAULT', decoy: e.d === 1 });
        }
      }
    }
  } catch {
    /* session area unavailable — memory-only mode */
  }
  return out;
}

/** Merge `entries` into the stored vault. Every tab and the composer write
 *  here, each holding only the entries it has seen, so overwriting the record
 *  would drop the others' decoys and strand their restores. Stored entries
 *  win on a collision (first writer wins, as in-page). Past the cap the
 *  oldest go first, so a fresh decoy is never the one that cannot restore. */
export async function saveSessionVault(entries: ReadonlyMap<string, SessionVaultEntry>): Promise<void> {
  try {
    const area = chrome.storage?.session;
    if (!area) return;
    const v = await area.get(VAULT_KEY);
    const stored = (v?.[VAULT_KEY] as VaultRecord | undefined)?.entries ?? {};
    const merged: VaultRecord['entries'] = { ...stored };
    for (const [replacement, e] of entries) {
      if (replacement in merged) continue;
      merged[replacement] = e.decoy ? { o: e.original, t: e.type, d: 1 } : { o: e.original, t: e.type };
    }
    const keys = Object.keys(merged);
    for (const old of keys.slice(0, Math.max(0, keys.length - VAULT_MAX_ENTRIES))) delete merged[old];
    await area.set({ [VAULT_KEY]: { entries: merged } satisfies VaultRecord });
  } catch {
    /* session area unavailable — memory-only mode */
  }
}

// ── Composer draft + inbox (session area: memory-only, never disk) ───────────
//
// The draft holds the user's unscrubbed prompt, so it gets the vault's
// lifetime: it survives closing the side panel, and dies with the browser.
// The inbox carries text sent from a page (right-click → Open in composer)
// into the composer, which takes it and clears it.

/** A file held on a page for the Composer: { tabId, windowId, at }. The file
 *  itself stays in that tab; the Composer asks the tab for it. */
export const FILE_PENDING_KEY = 'composerFilePending';

const DRAFT_KEY = 'composerDraft';
export const INBOX_KEY = 'composerInbox';

export async function getComposerDraft(): Promise<string> {
  try {
    const v = await chrome.storage?.session?.get(DRAFT_KEY);
    return typeof v?.[DRAFT_KEY] === 'string' ? v[DRAFT_KEY] : '';
  } catch {
    return '';
  }
}

export async function setComposerDraft(text: string): Promise<void> {
  try {
    await chrome.storage?.session?.set({ [DRAFT_KEY]: text });
  } catch {
    /* session area unavailable — draft lives in the page only */
  }
}

/** What the inbox holds: the text, and the window it was sent from. A plain
 *  string (no window) is for whichever composer takes it first. */
interface InboxEntry {
  text: string;
  windowId?: number;
}

function inboxEntry(raw: unknown): InboxEntry | null {
  if (typeof raw === 'string') return raw ? { text: raw } : null;
  const e = raw as Partial<InboxEntry> | null | undefined;
  if (typeof e?.text !== 'string' || !e.text) return null;
  return { text: e.text, windowId: typeof e.windowId === 'number' ? e.windowId : undefined };
}

/** Read and clear the inbox. Empty string when nothing is waiting. Text sent
 *  from one window is left for the composer in that window: with a composer
 *  open in two windows, a right-click must not land in both. */
export async function takeComposerInbox(windowId?: number): Promise<string> {
  try {
    const area = chrome.storage?.session;
    if (!area) return '';
    const v = await area.get(INBOX_KEY);
    const entry = inboxEntry(v?.[INBOX_KEY]);
    if (!entry) return '';
    if (entry.windowId !== undefined && windowId !== undefined && entry.windowId !== windowId) return '';
    await area.remove(INBOX_KEY);
    return entry.text;
  } catch {
    return '';
  }
}

export async function putComposerInbox(text: string, windowId?: number): Promise<void> {
  try {
    const entry: InboxEntry = windowId === undefined ? { text } : { text, windowId };
    await chrome.storage?.session?.set({ [INBOX_KEY]: entry });
  } catch {
    /* session area unavailable — the composer opens empty */
  }
}

// ── Translation Loader (dynamic i18n override) ────────────────────────────────

let cachedMessages: Record<string, string> = {};
let loadedLocale = 'en';

/** The loaded language as a BCP 47 tag ("zh-CN"), for Intl dates and numbers. */
export function uiLanguage(): string {
  return loadedLocale.replace('_', '-');
}

/** Resolve a BCP-47-ish tag ("fr", "zh-CN", "pt_BR") to a locale we ship, else "en". */
function resolveLocale(lang: string): string {
  const tag = lang.replace('-', '_');
  if (tag in LOCALES) return tag;
  const base = tag.split('_')[0];
  if (base === 'zh') return 'zh_CN';
  // Match on the base tag so "pt_BR" -> "pt", "de_AT" -> "de".
  const match = Object.keys(LOCALES).find((l) => l.split('_')[0] === base);
  return match ?? 'en';
}

export async function loadTranslations(): Promise<void> {
  // Seed English first so a failure below still renders real copy, never raw keys.
  cachedMessages = { ...LOCALES['en'] };
  loadedLocale = 'en';
  try {
    const settings = await getSettings();
    const uiLang = chrome.i18n.getUILanguage ? chrome.i18n.getUILanguage() : 'en';
    const target = resolveLocale(settings.language ?? uiLang ?? 'en');
    // Layer the target over English so a key missing from a translation falls back
    // to English copy rather than disappearing.
    cachedMessages = { ...LOCALES['en'], ...LOCALES[target] };
    loadedLocale = target;
  } catch {
    // Storage or chrome.i18n unavailable — English seed above stands.
  }
}

/** Give an extension page (popup, composer) the loaded language and its
 *  direction: Arabic laid out left to right put "%" and numbers at the wrong
 *  ends. Never call from the content script: the page is the site's. */
export function applyPageLocale(): void {
  document.documentElement.lang = loadedLocale.replace('_', '-');
  document.documentElement.dir = loadedLocale === 'ar' ? 'rtl' : 'ltr';
}

export function translate(key: string, ...subs: string[]): string {
  let msgStr = cachedMessages[key];
  if (!msgStr) {
    try {
      const fallback = chrome.i18n.getMessage(key, subs);
      if (fallback) return fallback;
    } catch {}
    return key;
  }
  
  // Function replacers: a substitution can be user text (a rule's
  // replacement label), where "$&" or "$1" must stay literal.
  for (let i = 0; i < subs.length; i++) {
    const s = subs[i] || '';
    msgStr = msgStr.replace(`$${i + 1}`, () => s);
    msgStr = msgStr.replace(`$COUNT$`, () => s);
  }
  return msgStr;
}
