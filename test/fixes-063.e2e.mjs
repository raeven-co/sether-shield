// 0.6.3 end-to-end checks, in real Chrome with the unpacked extension:
//   page:     a right-click action or the scan shortcut on a site Sether is
//             not protecting says so (and offers the Composer); paused says
//             paused; watchlist masks that clash number from 1, and the panel
//             shows exactly what Scrub all inserts
//   composer: right-clicked text lands only in the composer of its window;
//             watchlist labels number from 1
//   menus:    right-click titles follow the language chosen in Sether
//   popup:    watchlist import problems in the chosen language
// Run: npm run test:e2e   (requires Chrome for Testing, see lifecycle.e2e.mjs)

import puppeteer from 'puppeteer-core';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { dirname, resolve, join } from 'node:path';
import { readdirSync, existsSync, readFileSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { grantPro } from './pro-fixture.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const EXT = process.env.EXT_PATH ? resolve(process.env.EXT_PATH) : ROOT;

function findChrome() {
  if (process.env.CHROME_PATH) return process.env.CHROME_PATH;
  const root = join(process.env.PUPPETEER_CACHE_DIR ?? join(homedir(), '.cache', 'puppeteer'), 'chrome');
  if (!existsSync(root)) return null;
  for (const build of readdirSync(root).sort().reverse()) {
    for (const p of [
      join(root, build, 'chrome-mac-x64', 'Google Chrome for Testing.app', 'Contents', 'MacOS', 'Google Chrome for Testing'),
      join(root, build, 'chrome-mac-arm64', 'Google Chrome for Testing.app', 'Contents', 'MacOS', 'Google Chrome for Testing'),
      join(root, build, 'chrome-linux64', 'chrome'),
    ]) {
      if (existsSync(p)) return p;
    }
  }
  return null;
}
const CHROME = findChrome();
if (!CHROME) {
  console.error('Chrome for Testing not found. Run: npx @puppeteer/browsers install chrome@stable');
  process.exit(1);
}

let pass = 0;
let fail = 0;
const ok = (name, cond) => {
  if (cond) { pass++; console.log(`PASS  ${name}`); }
  else { fail++; console.log(`FAIL  ${name}`); }
};
const settle = (ms = 700) => new Promise((r) => setTimeout(r, ms));
// Set SHOT_DIR to keep screenshots of the states a person should eyeball.
const SHOT_DIR = process.env.SHOT_DIR;
const shot = (page, name) => (SHOT_DIR ? page.screenshot({ path: join(SHOT_DIR, name) }).catch(() => {}) : null);
const locale = (lang) => {
  const raw = JSON.parse(readFileSync(join(ROOT, '_locales', lang, 'messages.json'), 'utf8'));
  // Resolve named placeholders to positional ones, as gen-locales does.
  const fmt = (key, ...subs) => {
    let m = raw[key].message;
    for (const [name, ph] of Object.entries(raw[key].placeholders ?? {})) m = m.replace(`$${name}$`, ph.content);
    subs.forEach((s, i) => { m = m.replace(`$${i + 1}`, s); });
    return m;
  };
  return fmt;
};
const en = locale('en');
const fr = locale('fr');

const CHAT_PAGE = `<!doctype html><meta charset=utf-8><title>chat</title>
<div id="composer" contenteditable="true" style="min-height:40px"></div>`;
const server = createServer((_req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/html' });
  res.end(CHAT_PAGE);
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const PORT = server.address().port;
const ORIGIN = `http://127.0.0.1:${PORT}`; // on the allowlist
const OFF = `http://localhost:${PORT}`; // same page, not on the allowlist

const browser = await puppeteer.launch({
  executablePath: CHROME,
  headless: 'new',
  ignoreDefaultArgs: ['--disable-extensions'],
  args: [`--disable-extensions-except=${EXT}`, `--load-extension=${EXT}`, '--no-sandbox'],
});
const swTarget = await browser.waitForTarget((t) => t.type() === 'service_worker', { timeout: 10_000 });
const sw = await swTarget.worker();
// These checks cover Pro features: a test build trusts this test pass.
await grantPro(sw);
const EXT_ORIGIN = `chrome-extension://${new URL(swTarget.url()).host}`;
const tmp = mkdtempSync(join(tmpdir(), 'sether-063-'));

const setLocal = (obj) => sw.evaluate((o) => chrome.storage.local.set(o), obj);
const tabIdOf = (url) => sw.evaluate((u) => chrome.tabs.query({}).then((ts) => ts.find((t) => t.url === u)?.id ?? null), url);
const sendToTab = (tabId, message) => sw.evaluate((id, m) => chrome.tabs.sendMessage(id, m).catch((e) => ({ error: String(e) })), tabId, message);
const H = '#sether-shield-host >>> ';
const inRoot = (page, hostId, src) => page.evaluate((id, s) =>
  new Function('root', s)(document.getElementById(id)?.shadowRoot), hostId, src);

async function chatPage(origin) {
  const p = await browser.newPage();
  await p.goto(`${origin}/chat`, { waitUntil: 'domcontentloaded' });
  await settle(1200);
  return p;
}
/** Type into the page's box and select `word`, the way a right-click starts. */
async function typeAndSelect(page, text, word) {
  await page.click('#composer');
  await page.keyboard.type(text);
  await page.evaluate((w) => {
    const node = document.getElementById('composer').firstChild;
    const i = node.nodeValue.indexOf(w);
    const r = document.createRange();
    r.setStart(node, i);
    r.setEnd(node, i + w.length);
    getSelection().removeAllRanges();
    getSelection().addRange(r);
  }, word);
}
/** The Composer page that opens next (side panel or tab), as a Page. */
async function nextComposer(before) {
  const target = await browser.waitForTarget(
    (t) => t.url().startsWith(`${EXT_ORIGIN}/composer.html`) && !before.has(t),
    { timeout: 8000 },
  );
  return target.asPage();
}
const composerTargets = () => new Set(browser.targets().filter((t) => t.url().startsWith(`${EXT_ORIGIN}/composer.html`)));

try {
  await setLocal({
    siteSettings: { allowedSites: [ORIGIN], defaultsRev: 1 },
    settings: { enabled: true, aliasMode: false },
  });

  // ── 1. Right-click off the allowlist: a note, and a way into the Composer
  const off = await chatPage(OFF);
  const offTab = await tabIdOf(`${OFF}/chat`);
  await typeAndSelect(off, 'reach me at ola.ade@gmail.com', 'ola.ade@gmail.com');
  const res = await sendToTab(offTab, { action: 'contextAction', mode: 'redact', selectionText: 'ola.ade@gmail.com' });
  await settle(300);
  ok('off-site: the worker hears why nothing changed', res?.ok === false && res?.reason === 'site-not-enabled');
  ok('off-site: the page text is untouched', (await off.$eval('#composer', (c) => c.textContent)) === 'reach me at ola.ade@gmail.com');
  ok('off-site: a note explains Sether is off here',
     (await inRoot(off, 'sether-shield-notice', "return root?.querySelector('.t')?.textContent ?? ''")) === en('siteOffNotice'));
  ok('off-site: the note offers the Composer with the selection',
     (await inRoot(off, 'sether-shield-notice', "return root?.querySelector('.open')?.textContent ?? ''")) === en('composerOpenSelection'));
  await shot(off, 'site-off-notice.png');
  const before = composerTargets();
  await off.click('#sether-shield-notice >>> .open');
  const viaNote = await nextComposer(before);
  await settle(1200);
  ok('off-site: the Composer opens holding the selected text',
     (await viaNote.$eval('#draft', (d) => d.value)).includes('ola.ade@gmail.com'));
  ok('off-site: the note goes once used', (await off.$('#sether-shield-notice')) === null);
  await viaNote.close();

  // The scan shortcut off the allowlist says the same, with a plain Composer button.
  await sendToTab(offTab, { action: 'triggerScan' });
  await settle(300);
  ok('off-site: the scan shortcut explains too',
     (await inRoot(off, 'sether-shield-notice', "return root?.querySelector('.open')?.textContent ?? ''")) === en('composerOpen'));
  await off.close();

  // ── 2. Paused on a protected site: say paused ──────────────────────────────
  const on = await chatPage(ORIGIN);
  const onTab = await tabIdOf(`${ORIGIN}/chat`);
  await typeAndSelect(on, 'reach me at ola.ade@gmail.com', 'ola.ade@gmail.com');
  await setLocal({ settings: { enabled: false, aliasMode: false } });
  await settle(400);
  const paused = await sendToTab(onTab, { action: 'contextAction', mode: 'mask', selectionText: 'ola.ade@gmail.com' });
  await settle(300);
  ok('paused: the worker hears it was paused', paused?.reason === 'paused');
  ok('paused: the shield says so',
     (await inRoot(on, 'sether-shield-host', "return root?.querySelector('.toast.show')?.textContent ?? ''")) === en('pausedMessage'));
  ok('paused: the text is untouched', (await on.$eval('#composer', (c) => c.textContent)).includes('ola.ade@gmail.com'));
  await setLocal({ settings: { enabled: true, aliasMode: false } });
  await on.close();

  // ── 3. Watchlist masks that clash: numbered from 1, preview = result ──────
  await setLocal({
    customTerms: [
      { id: 't1', term: 'Chidi Okafor', action: 'mask', matchCase: false, wholeWord: true, enabled: true },
      { id: 't2', term: 'Chioma Okafor', action: 'mask', matchCase: false, wholeWord: true, enabled: true },
    ],
  });
  const w = await chatPage(ORIGIN);
  await w.click('#composer');
  await w.keyboard.type('Chidi Okafor owes Chioma Okafor money');
  await settle(1200);
  await w.click(`${H}.pill`);
  await settle(300);
  const previews = await inRoot(w, 'sether-shield-host',
    "return [...root.querySelectorAll('.panel.show .match-masked')].map((n) => n.textContent)");
  ok('labels: the panel numbers the clashing value from 1', JSON.stringify(previews) === JSON.stringify(['Ch•••r', '[Watchlist 1]']));
  await inRoot(w, 'sether-shield-host', "root.querySelector('.panel.show .scrub').click()");
  await settle(600);
  ok('labels: Scrub all inserts exactly what the panel showed',
     (await w.$eval('#composer', (c) => c.textContent.replace(/ /g, ' '))) === 'Ch•••r owes [Watchlist 1] money');
  await w.close();

  const comp = await browser.newPage();
  await comp.goto(`${EXT_ORIGIN}/composer.html`, { waitUntil: 'domcontentloaded' });
  await settle(800);
  await comp.$eval('#draft', (d) => { d.value = ''; d.dispatchEvent(new Event('input', { bubbles: true })); });
  await comp.click('#draft');
  await comp.keyboard.type('Chioma Okafor and Chidi Okafor again');
  await settle(500);
  const rows = await comp.$$eval('#findings .match-masked', (ns) => ns.map((n) => n.textContent));
  ok('labels: the Composer reuses the page\'s labels, never skipping a number',
     JSON.stringify(rows) === JSON.stringify(['[Watchlist 1]', 'Ch•••r']));
  await comp.$eval('#draft', (d) => { d.value = ''; d.dispatchEvent(new Event('input', { bubbles: true })); });
  await comp.close();
  await setLocal({ customTerms: [] });

  // ── 4. A right-click lands in its own window's composer only ─────────────
  const ids = await sw.evaluate(async (url) => {
    const a = await chrome.windows.create({ url });
    const b = await chrome.windows.create({ url });
    return [a.id, b.id];
  }, `${EXT_ORIGIN}/composer.html`);
  await settle(1500);
  const pages = await Promise.all(composerTargets().values().map((t) => t.asPage()));
  const byWindow = new Map();
  for (const p of pages) byWindow.set(await p.evaluate(() => chrome.windows.getCurrent().then((x) => x.id)), p);
  await sw.evaluate((id) => chrome.storage.session.set({ composerInbox: { text: 'picked in window A', windowId: id } }), ids[0]);
  await settle(800);
  const draftA = await byWindow.get(ids[0])?.$eval('#draft', (d) => d.value);
  const draftB = await byWindow.get(ids[1])?.$eval('#draft', (d) => d.value);
  ok('inbox: the composer in the right-clicked window takes the text', (draftA ?? '').includes('picked in window A'));
  ok('inbox: the composer in the other window does not', !(draftB ?? 'missing').includes('picked in window A'));
  for (const p of byWindow.values()) {
    await p.$eval('#draft', (d) => { d.value = ''; d.dispatchEvent(new Event('input', { bubbles: true })); });
  }
  await sw.evaluate((list) => Promise.all(list.map((id) => chrome.windows.remove(id))), ids);

  // ── 5. Right-click titles follow the language chosen in Sether ───────────
  await sw.evaluate(() => {
    globalThis.__menuTitles = [];
    const create = chrome.contextMenus.create.bind(chrome.contextMenus);
    chrome.contextMenus.create = (props, cb) => {
      globalThis.__menuTitles.push(props.title);
      return create(props, cb);
    };
  });
  await setLocal({ settings: { enabled: true, aliasMode: false, language: 'fr' } });
  await settle(800);
  const titles = await sw.evaluate(() => globalThis.__menuTitles);
  ok('menus: rebuilt in French when French is chosen',
     JSON.stringify(titles) === JSON.stringify(['Sether Shield', fr('ctxRedact'), fr('ctxMask'), fr('ctxDecoy'), fr('composerOpenSelection')]));

  // ── 6. Watchlist import problems in the chosen language ───────────────────
  const pop = await browser.newPage();
  await pop.goto(`${EXT_ORIGIN}/popup.html`, { waitUntil: 'networkidle0' });
  await settle(400);
  const bad = join(tmp, 'bad.csv');
  writeFileSync(bad, 'term,action\nx,decoy\n');
  await (await pop.$('#termsFileIn')).uploadFile(bad);
  await settle(600);
  ok('popup: a file with no usable rows explains why, in French',
     (await pop.$eval('#termsMsg', (m) => m.textContent)) === fr('termsErrTooShort', '2', 'x'));
  const mixed = join(tmp, 'mixed.csv');
  writeFileSync(mixed, 'term,action\nAcme Corp,obliterate\nZed Co,mask\nZed Co,decoy\n');
  await (await pop.$('#termsFileIn')).uploadFile(mixed);
  await settle(600);
  const note = await pop.$eval('#termsMsg', (m) => m.textContent);
  ok('popup: a partial import counts only the line really skipped',
     note.includes(fr('termsImported', '2')) && note.includes(fr('termsLinesSkipped', '1')));
  ok('popup: and names the first problem in French', note.includes(fr('termsErrAction', '2', 'obliterate')));
  await setLocal({ settings: { enabled: true, aliasMode: false }, customTerms: [] });
  await pop.close();
} catch (e) {
  fail++;
  console.log(`FAIL  run aborted: ${e?.stack ?? e}`);
} finally {
  rmSync(tmp, { recursive: true, force: true });
  await browser.close();
  server.close();
}

console.log(`\n${fail === 0 ? '✅' : '❌'} fixes-063 e2e: ${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
