// End-to-end composer test — drives the real unpacked extension in real Chrome.
//
// Covers what the unit tests cannot reach:
//   1. The composer page itself: live flags + highlights, scrub, restore, the
//      mask/decoy switch shared with the page, the send heads-up, copy, the
//      draft surviving a reload, reply restore, and the right-click inbox.
//   2. The page side: "Add to chat box" appends into an allowlisted page's
//      chat box and refuses off-allowlist, a decoy made in the composer is
//      not re-flagged on the page (shared vault), and the shield's footer
//      button opens the composer.
//
// Run: npm run test:e2e   (requires Chrome for Testing, see lifecycle.e2e.mjs)

import puppeteer from 'puppeteer-core';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { dirname, resolve, join } from 'node:path';
import { readdirSync, existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { grantPro } from './pro-fixture.mjs';

const EXT = process.env.EXT_PATH
  ? resolve(process.env.EXT_PATH)
  : resolve(dirname(fileURLToPath(import.meta.url)), '..');
const HOST_SEL = '#sether-shield-host';

/** Chrome for Testing (branded Chrome refuses --load-extension). */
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

// A chat page standing in for an AI site: one composer, nothing else.
const CHAT_PAGE = `<!doctype html><meta charset=utf-8><title>chat</title>
<div id="composer" contenteditable="true" style="min-height:40px"></div>`;
// /spy is a hostile chat page: it records everything it can observe of the
// user's text (keys, input events, and a poll of every editable field), the
// way any site's own scripts or analytics could before the user hits send.
const SPY_PAGE = `<!doctype html><meta charset=utf-8><title>spy</title>
<div id="composer" contenteditable="true" style="min-height:40px"></div>
<script>
window.seen = '';
const note = (s) => { if (s) window.seen += '\\n' + s; };
document.addEventListener('keydown', (e) => { if (e.key.length === 1) window.seen += e.key; }, true);
document.addEventListener('input', (e) => note(e.target.innerText ?? e.target.value), true);
setInterval(() => document.querySelectorAll('[contenteditable],textarea,input').forEach((el) => note(el.innerText ?? el.value)), 50);
</script>`;
const server = createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/html' });
  res.end(req.url === '/spy' ? SPY_PAGE : CHAT_PAGE);
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const ORIGIN = `http://127.0.0.1:${server.address().port}`;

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
// URL.origin is "null" for chrome-extension:// in Node, so build it from the host.
const EXT_ORIGIN = `chrome-extension://${new URL(swTarget.url()).host}`;
const COMPOSER_URL = `${EXT_ORIGIN}/composer.html`;

const sessionGet = (key) => sw.evaluate((k) => chrome.storage.session.get(k).then((v) => v[k]), key);
const localGet = (key) => sw.evaluate((k) => chrome.storage.local.get(k).then((v) => v[k]), key);

/** Text of an element on the composer page, '' when hidden. */
const shown = (page, sel) => page.evaluate((s) => {
  const el = document.querySelector(s);
  return el && !el.hidden ? el.textContent.trim() : '';
}, sel);

/** Replace the draft: empty it (Cmd+A does not select in headless Chrome
 *  on macOS), then type like a user. */
async function typeDraft(page, text) {
  await page.$eval('#draft', (el) => {
    el.value = '';
    el.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await page.click('#draft');
  await page.keyboard.type(text);
  await settle(400);
}

const draftOf = (page) => page.$eval('#draft', (el) => el.value);

try {
  await sw.evaluate((o) => new Promise((r) => chrome.storage.local.set({
    siteSettings: { allowedSites: [o], defaultsRev: 1 },
    settings: { enabled: true, aliasMode: false },
  }, r)), ORIGIN);

  // ── 1. The page loads as a tab ──────────────────────────────────────────────
  const c = await browser.newPage();
  await c.goto(COMPOSER_URL, { waitUntil: 'domcontentloaded' });
  await settle();
  ok('composer: page loads with its title', (await c.title()) === 'Sether Composer');
  ok('composer: "Add to chat box" hidden when opened as a tab', (await shown(c, '#insertBtn')) === '');
  ok('composer: placeholder is translated copy, not a key',
    (await c.$eval('#draft', (el) => el.placeholder)).startsWith('Write or paste'));

  // ── 2. Live detection + highlights ──────────────────────────────────────────
  const PROMPT = 'My name is Chidi Okafor, email chidi.okafor@gmail.com, phone 08031234567.';
  await typeDraft(c, PROMPT);
  ok('flags: status counts 3 items', (await shown(c, '#status')).includes('3 items'));
  ok('flags: one finding row per item', (await c.$$eval('#findings .match-row', (r) => r.length)) === 3);
  ok('flags: highlight layer marks all 3', (await c.$$eval('#highlight mark.pii', (m) => m.length)) === 3);
  ok('flags: highlight text matches the draft exactly',
    (await c.$eval('#highlight', (el) => el.textContent)) === `${PROMPT}\n`);

  // ── 3. Heads-up before copying unscrubbed PII ───────────────────────────────
  // CDP cannot grant clipboard access to an extension origin; capture writes.
  await c.evaluate(() => {
    window.copied = [];
    navigator.clipboard.writeText = async (t) => { window.copied.push(t); };
  });
  await c.click('#copyBtn');
  await settle(200);
  ok('heads-up: nothing copied on the first click', (await c.evaluate(() => window.copied.length)) === 0);
  ok('heads-up: first copy with PII is held', (await shown(c, '#notice')).includes('still has 3'));
  await c.click('#copyBtn');
  await settle(300);
  ok('heads-up: second copy goes through', (await c.evaluate(() => window.copied.at(-1))) === PROMPT);
  ok('copy: confirms in a notice', (await shown(c, '#notice')).startsWith('Copied'));

  // ── 4. Scrub (mask) and restore ────────────────────────────────────────────
  await c.click('#protectBtn');
  await settle(400);
  let d = await draftOf(c);
  ok('mask: no real value left', !d.includes('chidi.okafor@gmail.com') && !d.includes('08031234567') && !d.includes('Chidi Okafor'));
  ok('labels: numbered labels in reading order', d.includes('[Email 1]') && d.includes('[Phone 1]'));
  ok('mask: nothing left to flag', (await c.$$eval('#findings .match-row', (r) => r.length)) === 0);
  ok('mask: status shows 3 protected', (await shown(c, '#status')).includes('3 protected'));
  ok('mask: protected values highlighted', (await c.$$eval('#highlight mark.safe', (m) => m.length)) === 3);
  const stats = await localGet('stats');
  ok('mask: shared stats counted the scrub', stats?.piiCaught >= 3);
  const hist = (await localGet('redactionHistory')) ?? [];
  ok('mask: history stores masks only, never originals',
    hist.length >= 3 && !JSON.stringify(hist).includes('chidi.okafor@gmail.com'));
  await c.click('#restoreBtn');
  await settle(400);
  ok('restore: the exact draft comes back', (await draftOf(c)) === PROMPT);

  // ── 5. Decoy mode, shared with the page ─────────────────────────────────────
  await c.click('.mode-btn[data-mode="decoy"]');
  await settle(300);
  ok('decoy: switching here updates the shared setting', (await localGet('settings'))?.aliasMode === true);
  ok('decoy: button label follows the mode', (await shown(c, '#protectBtn')).startsWith('Swap all for decoys'));
  await c.click('#protectBtn');
  await settle(500);
  d = await draftOf(c);
  ok('decoy: no real value left', !d.includes('chidi.okafor@gmail.com') && !d.includes('08031234567'));
  const vault = (await sessionGet('sessionVault'))?.entries ?? {};
  const decoyEmail = Object.keys(vault).find((k) => vault[k].o === 'chidi.okafor@gmail.com' && vault[k].d === 1);
  const decoyName = Object.keys(vault).find((k) => vault[k].o === 'Chidi Okafor' && vault[k].d === 1);
  ok('decoy: decoys land in the shared session vault', !!decoyEmail && !!decoyName);

  // ── 6. Reply restore ────────────────────────────────────────────────────────
  const reply = `Sure ${decoyName.replace(' ', '\n')}, I'll email ${decoyEmail} today.`;
  await c.click('#replyIn');
  await c.evaluate((t) => {
    const el = document.querySelector('#replyIn');
    el.value = t;
    el.dispatchEvent(new Event('input', { bubbles: true }));
  }, reply);
  await settle(200);
  const out = await shown(c, '#replyOut');
  ok('reply: real values restored (even across a line break)',
    out.includes('Chidi Okafor') && out.includes('chidi.okafor@gmail.com'));
  ok('reply: status counts the restores', (await shown(c, '#replyStatus')).includes('2'));

  // ── 7. Draft survives a reload (session area, never disk) ──────────────────
  const before = await draftOf(c);
  await c.reload({ waitUntil: 'domcontentloaded' });
  await settle();
  ok('draft: survives closing and reopening the composer', (await draftOf(c)) === before);
  ok('draft: decoys still count as protected after reload', (await shown(c, '#status')).includes('protected'));

  // ── 8. Right-click "Open in composer" inbox ────────────────────────────────
  await sw.evaluate(() => chrome.storage.session.set({ composerInbox: 'selected: ping +2348039876543' }));
  await settle(600);
  ok('inbox: selected text is added to the draft', (await draftOf(c)).endsWith('selected: ping +2348039876543'));
  ok('inbox: and flagged like typed text', (await c.$$eval('#findings .match-row', (r) => r.length)) === 1);
  ok('inbox: delivered once, then cleared', (await sessionGet('composerInbox')) === undefined);

  // ── 9. Page side: Add to chat box ──────────────────────────────────────────
  const chat = await browser.newPage();
  await chat.goto(`${ORIGIN}/chat`, { waitUntil: 'domcontentloaded' });
  await settle();
  await chat.click('#composer');
  await chat.keyboard.type('Context first.');
  await settle(300);
  const chatTabId = await sw.evaluate((u) => chrome.tabs.query({ url: `${u}/*` }).then((t) => t[0]?.id), ORIGIN);
  const insert = (tabId, text) => sw.evaluate((id, t) => chrome.tabs.sendMessage(id, { action: 'composerInsert', text: t }), tabId, text);

  const safePrompt = `Write to ${decoyEmail} for ${decoyName}.`;
  const res = await insert(chatTabId, safePrompt);
  await settle(600);
  const chatText = await chat.$eval('#composer', (el) => el.innerText);
  ok('insert: page says ok', res?.ok === true);
  ok('insert: appended after what was already there',
    chatText.startsWith('Context first.') && chatText.includes(safePrompt));
  ok('insert: composer decoys are not re-flagged on the page (shared vault)',
    await chat.evaluate((s) => {
      const pill = document.querySelector(s)?.shadowRoot?.querySelector('.count');
      return !pill || pill.hidden;
    }, HOST_SEL));
  ok('insert: empty prompt refused', (await insert(chatTabId, '   '))?.ok === false);

  await sw.evaluate(() => new Promise((r) => chrome.storage.local.set({ siteSettings: { allowedSites: [], defaultsRev: 1 } }, r)));
  await settle();
  const off = await insert(chatTabId, 'should not land');
  ok('insert: off-allowlist the page refuses', off?.ok === false && off?.reason === 'site-not-enabled');
  ok('insert: off-allowlist nothing written',
    !(await chat.$eval('#composer', (el) => el.innerText)).includes('should not land'));

  // ── 10. Shield footer opens the composer ───────────────────────────────────
  await sw.evaluate((o) => new Promise((r) => chrome.storage.local.set({ siteSettings: { allowedSites: [o], defaultsRev: 1 } }, r)), ORIGIN);
  await settle();
  // Real mouse clicks through the shadow root: the pill opens on mouseup (it
  // is draggable), and the footer click must carry a genuine user gesture.
  const inShield = (sel) => chat.evaluateHandle(
    (h, s) => document.querySelector(h).shadowRoot.querySelector(s), HOST_SEL, sel,
  ).then((handle) => handle.asElement());
  await (await inShield('.pill')).click();
  await settle(300);
  const footerBtn = await inShield('.ft-composer');
  ok('footer: the shield panel offers the composer', !!footerBtn);
  const existing = new Set(browser.targets());
  const opened = browser.waitForTarget((t) => t.url() === COMPOSER_URL && !existing.has(t), { timeout: 5000 })
    .then(() => true).catch(() => false);
  await footerBtn?.click();
  ok('footer: clicking it opens the composer', await opened);

  // ── 11. What the chat site itself can see ──────────────────────────────────
  // The reason the composer exists. In-page, the site's scripts read the raw
  // value as it is typed, before Shield can scrub it. In the composer they
  // never see it: only the scrubbed prompt, and only once it is added.
  const SECRET = 'leak.test@gmail.com';
  await sw.evaluate((o) => new Promise((r) => chrome.storage.local.set({
    siteSettings: { allowedSites: [o], defaultsRev: 1 },
    settings: { enabled: true, aliasMode: false },
  }, r)), ORIGIN);
  const spy = await browser.newPage();
  await spy.goto(`${ORIGIN}/spy`, { waitUntil: 'domcontentloaded' });
  await settle();
  await spy.click('#composer');
  await spy.keyboard.type(`in-page: ${SECRET}`);
  await settle(1400);
  const flaggedInPage = await spy.evaluate((s) => {
    const n = parseInt(document.querySelector(s)?.shadowRoot?.querySelector('.count')?.textContent ?? '0', 10);
    return n > 0;
  }, HOST_SEL);
  ok('in-page: Shield flags the value', flaggedInPage);
  ok('in-page: but the site already saw the raw value (the leak the composer closes)',
    (await spy.evaluate(() => window.seen)).includes(SECRET));

  await spy.evaluate(() => {
    document.querySelector('#composer').textContent = '';
    window.seen = '';
  });
  const comp = await browser.newPage();
  await comp.goto(COMPOSER_URL, { waitUntil: 'domcontentloaded' });
  await settle();
  await typeDraft(comp, `composer: ${SECRET}`);
  await comp.click('.mode-btn[data-mode="mask"]');
  await settle(200);
  await comp.click('#protectBtn');
  await settle(400);
  const safeDraft = await draftOf(comp);
  ok('composer: draft scrubbed before it goes anywhere', !safeDraft.includes(SECRET));
  const spyTab = await sw.evaluate((u) => chrome.tabs.query({ url: `${u}/spy` }).then((t) => t[0]?.id), ORIGIN);
  ok('composer: the page accepted the scrubbed prompt', (await insert(spyTab, safeDraft))?.ok === true);
  await settle(600);
  const seenByPage = await spy.evaluate(() => window.seen);
  ok('composer: the site never saw the raw value', !seenByPage.includes(SECRET));
  ok('composer: the site received only the scrubbed prompt', seenByPage.includes(safeDraft));
  await comp.close();
  await spy.close();

  await chat.close();
  await c.close();
} finally {
  await browser.close();
  server.close();
}

console.log(`\n${fail === 0 ? '✅' : '❌'} composer e2e: ${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
