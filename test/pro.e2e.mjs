// Sether Pro end-to-end checks (0.7.0, free tries 0.7.1), in real Chrome with
// the unpacked extension.
//
//   Free, every free use spent (tries.e2e.mjs covers the uses themselves):
//          every Pro feature shows the countdown card where it is (page,
//          right-click, popup, Composer) and nothing Pro happens; watchlist
//          decoy terms still mask; a file on a chat site is held, unchecked,
//          until the user removes it or sends it; the extension makes no
//          network request at all.
//   Pro (test build): activation from the popup against a local issuer:
//          malformed, refused, no-plan and good codes; what the request
//          carries; Pro features unlock everywhere and never take a free
//          use; renewal near the end;
//          a failed renewal keeps the pass; an expired pass pauses; a forged
//          pass is refused; Remove goes back to Free.
//   Live (production build, EXT_PATH=unzipped zip): a refused code against
//          the real sether.ai shows the right message (proves the policy
//          and the request path in the shipped build).
// Run: node test/build-test.mjs && node test/pro.e2e.mjs

import puppeteer from 'puppeteer-core';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { dirname, resolve, join } from 'node:path';
import { cpSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { deflateSync } from 'node:zlib';
import { TEST_CODE, TEST_ISSUER, grantPro, makePass } from './pro-fixture.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SOURCE = process.env.EXT_PATH ? resolve(process.env.EXT_PATH) : ROOT;
const TEST_BUILD = readFileSync(join(SOURCE, 'dist', 'background.js'), 'utf8').includes(TEST_ISSUER);

function findChrome() {
  if (process.env.CHROME_PATH) return process.env.CHROME_PATH;
  const root = join(process.env.PUPPETEER_CACHE_DIR ?? join(homedir(), '.cache', 'puppeteer'), 'chrome');
  if (!existsSync(root)) return null;
  for (const build of readdirSync(root).sort().reverse()) {
    for (const p of [
      join(root, build, 'chrome-mac-arm64', 'Google Chrome for Testing.app', 'Contents', 'MacOS', 'Google Chrome for Testing'),
      join(root, build, 'chrome-mac-x64', 'Google Chrome for Testing.app', 'Contents', 'MacOS', 'Google Chrome for Testing'),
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
const ok = (name, cond, detail) => {
  if (cond) { pass++; console.log(`PASS  ${name}`); }
  else { fail++; console.log(`FAIL  ${name}${detail === undefined ? '' : `  (${JSON.stringify(detail)})`}`); }
};
const settle = (ms = 700) => new Promise((r) => setTimeout(r, ms));
async function waitFor(check, ms = 8_000) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    if (await check()) return true;
    await settle(200);
  }
  return false;
}
const SHOT_DIR = process.env.SHOT_DIR;
const shot = (page, name) => (SHOT_DIR ? page.screenshot({ path: join(SHOT_DIR, name), fullPage: true }).catch(() => {}) : null);
const raw = JSON.parse(readFileSync(join(ROOT, '_locales', 'en', 'messages.json'), 'utf8'));
const en = (key) => raw[key].message;

// ── The extension under test ──────────────────────────────────────────────────
// A test build talks to the local issuer, which the shipped policy does not
// allow: run a copy whose policy also allows it. Nothing else changes.
const tmp = mkdtempSync(join(tmpdir(), 'sether-pro-'));
let EXT = SOURCE;
if (TEST_BUILD) {
  EXT = join(tmp, 'ext');
  for (const f of ['manifest.json', 'dist', 'vendor', '_locales', 'icons', 'popup.html', 'composer.html', 'offscreen.html']) {
    if (existsSync(join(SOURCE, f))) cpSync(join(SOURCE, f), join(EXT, f), { recursive: true });
  }
  const manifest = JSON.parse(readFileSync(join(EXT, 'manifest.json'), 'utf8'));
  manifest.content_security_policy.extension_pages = manifest.content_security_policy.extension_pages
    .replace("connect-src 'self' https://sether.ai;", `connect-src 'self' https://sether.ai ${TEST_ISSUER};`);
  writeFileSync(join(EXT, 'manifest.json'), JSON.stringify(manifest));
}

// ── Local issuer: answers like sether.ai's /api/tool-access/activate ─────────
const FREE_CODE = 'sth_' + '0f'.repeat(32);
const UNKNOWN_CODE = 'sth_' + 'ab'.repeat(32);
const issued = [];
let issuerMode = 'up'; // 'up' | 'down'
let trialPassDays = 7;
const issuer = createServer((req, res) => {
  let body = '';
  req.on('data', (c) => { body += c; });
  req.on('end', () => {
    const cors = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'authorization,content-type', 'Access-Control-Allow-Methods': 'POST' };
    if (req.method === 'OPTIONS') { res.writeHead(204, cors); res.end(); return; }
    issued.push({ method: req.method, url: req.url, headers: req.headers, body });
    const send = (status, obj) => { res.writeHead(status, { ...cors, 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };
    if (issuerMode === 'down') return send(503, { error: 'tools_update_pending' });
    if (req.url !== '/api/tool-access/activate' || req.method !== 'POST') return send(404, {});
    const code = (req.headers.authorization ?? '').replace(/^Bearer /, '');
    const lease = (p) => ({ entitlement: { payload: p.payload, signature: p.signature, key_id: p.keyId }, public_key: 'unused', server_time: new Date().toISOString() });
    if (code === TEST_CODE) return send(200, lease(makePass({ plan: 'trial', passDays: trialPassDays, endsDays: 7 })));
    if (code === FREE_CODE) return send(200, lease(makePass({ plan: 'free', passDays: 7, endsDays: 7 })));
    return send(401, { error: 'invalid_credential' });
  });
});
if (TEST_BUILD) await new Promise((r) => issuer.listen(8787, '127.0.0.1', r));

// ── A chat page with a box and an attach input ────────────────────────────────
const CHAT_PAGE = `<!doctype html><meta charset=utf-8><title>chat</title>
<div id="composer" contenteditable="true" style="min-height:40px"></div>
<input type="file" id="attach">
<script>
  window.received = [];
  document.getElementById('attach').addEventListener('change', (e) => { for (const f of e.target.files) window.received.push(f.name); });
</script>`;
const site = createServer((_req, res) => { res.writeHead(200, { 'Content-Type': 'text/html' }); res.end(CHAT_PAGE); });
await new Promise((r) => site.listen(0, '127.0.0.1', r));
const ORIGIN = `http://127.0.0.1:${site.address().port}`;

// A small PNG with an email in it is not needed: Free must not even look.
function png(width = 40, height = 20) {
  const crcTable = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
  const crc = (buf) => { let c = 0xffffffff; for (const b of buf) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
  const chunk = (type, data) => { const len = Buffer.alloc(4); len.writeUInt32BE(data.length); const td = Buffer.concat([Buffer.from(type), data]); const c = Buffer.alloc(4); c.writeUInt32BE(crc(td)); return Buffer.concat([len, td, c]); };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(width, 0); ihdr.writeUInt32BE(height, 4); ihdr[8] = 8; ihdr[9] = 2;
  const rows = Buffer.alloc((width * 3 + 1) * height, 255); for (let y = 0; y < height; y++) rows[y * (width * 3 + 1)] = 0;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(rows)), chunk('IEND', Buffer.alloc(0))]);
}
const PNG_PATH = join(tmp, 'screenshot.png');
writeFileSync(PNG_PATH, png());

const browser = await puppeteer.launch({
  executablePath: CHROME,
  headless: 'new',
  ignoreDefaultArgs: ['--disable-extensions'],
  args: [`--disable-extensions-except=${EXT}`, `--load-extension=${EXT}`, '--no-sandbox'],
});
const swTarget = await browser.waitForTarget((t) => t.type() === 'service_worker', { timeout: 10_000 });
const sw = await swTarget.worker();
const EXT_ORIGIN = `chrome-extension://${new URL(swTarget.url()).host}`;

// Every request the background worker makes (it is the only bundle allowed one).
const swRequests = [];
try {
  const cdp = await swTarget.createCDPSession();
  cdp.on('Network.requestWillBeSent', (e) => swRequests.push(e.request.url));
  await cdp.send('Network.enable');
} catch (e) {
  console.log(`note: could not watch the worker's requests (${e.message})`);
}

const setLocal = (o) => sw.evaluate((x) => chrome.storage.local.set(x), o);
const getLocal = (k) => sw.evaluate((key) => chrome.storage.local.get(key).then((r) => r[key]), k);
const H = '#sether-shield-host >>> ';
const inShadow = (page, hostId, src) => page.evaluate((id, s) => new Function('root', s)(document.getElementById(id)?.shadowRoot), hostId, src);
// The countdown card a spent feature shows, in the page's corner.
const waitTitle = (page) => inShadow(page, 'sether-shield-notice', "return root?.querySelector('.swc-title')?.textContent ?? null");
const waitLeft = (page) => inShadow(page, 'sether-shield-notice', "return root?.querySelector('.swc-left')?.textContent ?? null");
const waitWhen = (page) => inShadow(page, 'sether-shield-notice', "return root?.querySelector('.swc-when')?.textContent ?? null");
const waitTrial = (page) => inShadow(page, 'sether-shield-notice', "return root?.querySelector('.swc-trial')?.textContent ?? null");
/** A wait as the extension writes it in English: "23h 59m", "29m 59s", "12s". */
const DURATION = /^(\d{1,2}h \d{1,2}m|\d{1,2}m \d{1,2}s|\d{1,2}s)$/;
const isWaitTag = (t) => typeof t === 'string' && t.startsWith('⏳ ') && DURATION.test(t.slice(2));
/** Every Pro feature's five free uses and today's one taken: decoys 23.5 h
 *  ago (back in half an hour, so the card's wait shows seconds and ticks),
 *  the others a minute ago. */
const allSpent = () => Object.fromEntries(['decoy', 'watchlist', 'rules', 'files'].map((f) => [f, { used: 5, last: Date.now() - (f === 'decoy' ? 23.5 * 3_600_000 : 60_000) }]));

async function chatPage() {
  const p = await browser.newPage();
  await p.goto(`${ORIGIN}/chat`, { waitUntil: 'domcontentloaded' });
  await settle(1200);
  return p;
}
async function typeInto(page, text) {
  await page.click('#composer');
  await page.keyboard.type(text);
  await settle(1200);
}
const editorText = (page) => page.evaluate(() => document.getElementById('composer').innerText);
async function openPanel(page) {
  await page.click(`${H}.pill`);
  await settle(400);
}
const clickInPanel = (page, selector) => inShadow(page, 'sether-shield-host', `root.querySelector('.panel.show ${selector}')?.click()`);
async function popup() {
  const p = await browser.newPage();
  await p.goto(`${EXT_ORIGIN}/popup.html`, { waitUntil: 'networkidle0' });
  await settle(500);
  return p;
}
const text = (page, sel) => page.$eval(sel, (n) => n.textContent.trim()).catch(() => null);
// Laid out, not just un-hidden: a class's display can beat the hidden attribute.
const visible = (page, sel) => page.$eval(sel, (n) => n.getClientRects().length > 0).catch(() => false);
const hasTag = (page, sel) => page.$eval(sel, (n) => !!n.querySelector('.pro-tag')).catch(() => false);
const waitTag = (page, sel) => page.$eval(sel, (n) => n.querySelector('.pro-tag.wait')?.textContent ?? null).catch(() => null);
async function activate(pop, code) {
  await pop.$eval('#proCode', (n, v) => { n.value = v; }, code);
  await pop.click('#proActivateBtn');
  await pop.waitForFunction(() => document.getElementById('proActivateBtn').disabled === false, { timeout: 20_000 });
  await settle(300);
}

try {
  const spent = allSpent();
  await setLocal({
    siteSettings: { allowedSites: [ORIGIN], defaultsRev: 1 },
    settings: { enabled: true, aliasMode: false, checkFiles: true },
    customTerms: [{ id: 't1', term: 'Project Kestrel', action: 'decoy', matchCase: false, wholeWord: true, enabled: true }],
    proTries: spent,
  });
  await settle(300);

  // ── Free, uses spent: the page ──────────────────────────────────────────────
  const a = await chatPage();
  await typeInto(a, 'Email ada.obi@outlook.com about Project Kestrel');
  await openPanel(a);
  const decoyTag = await inShadow(a, 'sether-shield-host', "return root.querySelector('.panel.show .mode-btn[data-mode=\"decoy\"] .pro-tag.wait')?.textContent ?? null");
  ok('spent page: the panel shows when Decoy is back', isWaitTag(decoyTag), decoyTag);
  await clickInPanel(a, '.mode-btn[data-mode="decoy"]');
  await settle(300);
  ok('spent page: Decoy shows the countdown card', (await waitTitle(a)) === en('tryWaitDecoy'), await waitTitle(a));
  ok('spent page: the card says when, as a time of day', /^Back today at \d{1,2}:\d\d\s?[AP]M$|^Back tomorrow at /.test((await waitWhen(a)) ?? ''), await waitWhen(a));
  const t1 = await waitLeft(a);
  ok('spent page: and the wait, in half an hour', /^in (29|30)m \d{1,2}s$/.test(t1 ?? ''), t1);
  await settle(1300);
  ok('spent page: and it ticks', (await waitLeft(a)) !== t1, [t1, await waitLeft(a)]);
  ok('spent page: and offers the trial', (await waitTrial(a)) === `${en('proStartTrial')} ↗`, await waitTrial(a));
  ok('spent page: decoy mode was not switched on', (await getLocal('settings'))?.aliasMode === false);
  await a.evaluate(() => document.getElementById('sether-shield-notice')?.remove());
  await clickInPanel(a, '.match-suggest');
  await settle(300);
  ok('spent page: a row\'s "Pick a decoy" shows the countdown', (await waitTitle(a)) === en('tryWaitDecoy'), await waitTitle(a));
  ok('spent page: and offers no decoys', !(await inShadow(a, 'sether-shield-host', "return !!root.querySelector('.panel.show .chips')")));
  await shot(a, 'pro-free-page-notice.png');
  const accountTab = browser.waitForTarget((t) => t.url().startsWith('https://sether.ai/account'), { timeout: 5000 }).catch(() => null);
  await a.click('#sether-shield-notice >>> .swc-trial');
  const opened = await accountTab;
  ok('spent page: the trial button opens sether.ai/account', opened !== null);
  if (opened) await (await opened.page())?.close().catch(() => {});
  await a.bringToFront();
  await settle(300);
  if (!(await inShadow(a, 'sether-shield-host', "return !!root.querySelector('.panel.show')"))) await openPanel(a);
  await clickInPanel(a, '.scrub');
  await settle(800);
  const scrubbed = await editorText(a);
  ok('spent page: Scrub all uses a label, not a decoy', scrubbed.includes('[Email 1]') && !scrubbed.includes('ada.obi@outlook.com'), scrubbed);
  ok('spent page: a watchlist decoy term still never goes out in clear', !/Project Kestrel/.test(scrubbed), scrubbed);
  ok('spent page: and it is masked rather than decoyed', /•|\[Watchlist/.test(scrubbed), scrubbed);
  const triesNow = await getLocal('proTries');
  ok('spent page: no use was taken', Object.keys(spent).every((f) => triesNow?.[f]?.last === spent[f].last && triesNow[f].used === 5), triesNow);

  await a.close();

  // Right-click "Swap for a decoy"
  const b = await chatPage();
  await typeInto(b, 'Call Ngozi tomorrow');
  const tabId = await sw.evaluate((u) => chrome.tabs.query({}).then((ts) => ts.find((t) => t.url === u)?.id), `${ORIGIN}/chat`);
  await b.evaluate(() => {
    const node = document.getElementById('composer').firstChild;
    const r = document.createRange(); r.setStart(node, 5); r.setEnd(node, 10);
    getSelection().removeAllRanges(); getSelection().addRange(r);
  });
  await sw.evaluate((id) => chrome.tabs.sendMessage(id, { action: 'contextAction', mode: 'decoy', selectionText: 'Ngozi' }).catch(() => null), tabId);
  await settle(500);
  ok('spent right-click: Swap for a decoy shows the countdown', (await waitTitle(b)) === en('tryWaitDecoy'), await waitTitle(b));
  const rightClicked = await editorText(b);
  ok('spent right-click: the name is labelled instead, never left in clear', !rightClicked.includes('Ngozi') && /\[(Name|Item) \d+\]/.test(rightClicked), rightClicked);
  await shot(b, 'pro-spent-right-click.png');

  // A file on a chat site with "Check images & files" on, its free checks spent.
  // The file is read first (so a failed read stays free); then the claim refuses.
  await b.evaluate(() => document.getElementById('sether-shield-notice')?.remove());
  await (await b.$('#attach')).uploadFile(PNG_PATH);
  const heldTitle = `🛡 ${en('tryFileHeldTitle')}`;
  ok('spent file: the site does not get the file yet', (await b.evaluate(() => window.received)).length === 0, await b.evaluate(() => window.received));
  ok('spent file: the panel says Sether cannot check it now', await waitFor(async () =>
    (await inShadow(b, 'sether-shield-host', "return root.querySelector('.panel.show .fc-hd')?.textContent ?? null")) === heldTitle, 10_000));
  ok('spent file: no corner card on top of it', (await waitTitle(b)) === null);
  await shot(b, 'pro-spent-file-held.png');
  await clickInPanel(b, '.fc-remove');
  await settle(600);
  ok('spent file: Remove keeps it from the site', (await b.evaluate(() => window.received)).length === 0);
  ok('spent file: and no use was taken', (await getLocal('proTries'))?.files?.used === 5 && (await getLocal('proTries')).files.last === spent.files.last);
  await b.close();

  // ── Free, uses spent: the Composer ──────────────────────────────────────────
  const c = await browser.newPage();
  await c.goto(`${EXT_ORIGIN}/composer.html`, { waitUntil: 'networkidle0' });
  await settle(600);
  ok('spent composer: Decoy shows when it is back', isWaitTag(await waitTag(c, '#decoyModeBtn')), await waitTag(c, '#decoyModeBtn'));
  ok('spent composer: so does the attach button', isWaitTag(await waitTag(c, '#attachBtn')), await waitTag(c, '#attachBtn'));
  await c.click('#decoyModeBtn');
  await settle(300);
  ok('spent composer: Decoy shows the countdown card', (await text(c, '#notice .swc-title')) === en('tryWaitDecoy'), await text(c, '#notice'));
  ok('spent composer: with the trial button', (await text(c, '#notice .swc-trial')) === `${en('proStartTrial')} ↗`);
  ok('spent composer: the card is not a second live region', await c.$eval('#notice .swc', (n) => !n.hasAttribute('role')));
  ok('spent composer: labels stay selected', await c.$eval('.mode-btn[data-mode="mask"]', (n) => n.classList.contains('active')));
  await (await c.$('#fileIn')).uploadFile(PNG_PATH);
  await settle(800);
  ok('spent composer: a file shows the files countdown', (await text(c, '#notice .swc-title')) === en('tryWaitFiles'), await text(c, '#notice'));
  ok('spent composer: and the file view does not open', !(await visible(c, '#fileView')));
  await shot(c, 'pro-free-composer.png');
  await c.close();

  // ── Free, uses spent: the popup ─────────────────────────────────────────────
  let pop = await popup();
  ok('spent popup: Sether Pro card says Free', (await text(pop, '#proState')) === en('proStateFree'));
  ok('spent popup: explains Free never contacts Sether', (await text(pop, '#proHint')) === en('proHintFree'));
  ok('spent popup: activation code box is there', await visible(pop, '#proCode'));
  ok('spent popup: the trial link goes to sether.ai/account', await pop.$eval('#proGetCode', (n) => n.href) === 'https://sether.ai/account');
  ok('spent popup: no Check again / Remove without a code', !(await visible(pop, '#proActions')));
  ok('spent popup: the Try Pro free meter lists the four features', (await pop.$$eval('#tryList .try-row', (r) => r.length)) === 4);
  const times = await pop.$$eval('#tryList .try-status.wait .try-time', (r) => r.map((n) => n.textContent));
  ok('spent popup: each one counting down', times.length === 4 && times.every((t) => DURATION.test(t)), times);
  for (const [sel, name] of [['#lblDecoyMode', 'Decoy mode'], ['#lblCheckFiles', 'Check images & files'], ['#addRuleBtn', 'Add rule'], ['#importTermsBtn', 'Import file']]) {
    ok(`spent popup: ${name} shows when it is back`, isWaitTag(await waitTag(pop, sel)), await waitTag(pop, sel));
  }
  ok('spent popup: Check images & files stays on (files are held, not let through)', await pop.$eval('#checkFilesToggle', (n) => n.checked));
  ok('spent popup: and says until when it holds them', /^On\. Holds files until (today|tomorrow) at /.test((await text(pop, '#checkFilesState')) ?? ''), await text(pop, '#checkFilesState'));
  await pop.click('#decoyModeToggle + .slider');
  await settle(300);
  ok('spent popup: Decoy mode will not switch on', !(await pop.$eval('#decoyModeToggle', (n) => n.checked)));
  ok('spent popup: and shows the countdown', (await text(pop, '#proMsg .swc-title')) === en('tryWaitDecoy'), await text(pop, '#proMsg'));
  ok('spent popup: the setting is untouched', (await getLocal('settings'))?.aliasMode === false);
  await shot(pop, 'pro-free-popup.png');
  await pop.click('#checkFilesToggle + .slider');
  await settle(300);
  ok('spent popup: Check images & files can be switched off', (await getLocal('settings'))?.checkFiles === false);
  await pop.click('#checkFilesToggle + .slider');
  await settle(300);
  ok('spent popup: and back on, without a use', (await getLocal('settings'))?.checkFiles === true && (await getLocal('proTries'))?.files?.last === spent.files.last);
  await pop.click('.tab-btn[data-tab="rules"]');
  await settle(200);
  await pop.click('#addRuleBtn');
  await settle(300);
  ok('spent popup: Add rule does not open the editor', !(await pop.$eval('#addRuleOverlay', (n) => n.classList.contains('open'))));
  ok('spent popup: and says existing rules keep working', (await text(pop, '#rulesMsg .swc-keep')) === en('tryKeepRules'));
  const chooser = pop.waitForFileChooser({ timeout: 800 }).then(() => true, () => false);
  await pop.click('#importTermsBtn');
  ok('spent popup: Import file does not open a file picker', !(await chooser));
  ok('spent popup: and says existing terms keep protecting', (await text(pop, '#termsMsg .swc-keep')) === en('tryKeepWatchlist'));
  const termsCsv = join(tmp, 'terms.csv');
  writeFileSync(termsCsv, 'term,action\nOther Name,mask\n');
  await (await pop.$('#termsFileIn')).uploadFile(termsCsv);
  await settle(500);
  ok('spent popup: a file pushed into the input is refused too', (await getLocal('customTerms'))?.length === 1);
  await shot(pop, 'pro-free-rules.png');
  await pop.close();

  ok('free: the extension made no network request at all', swRequests.length === 0, swRequests);

  if (TEST_BUILD) {
    // ── Activation against the local issuer ─────────────────────────────────
    pop = await popup();
    await activate(pop, 'hello');
    ok('activate: a malformed code is refused at once', (await text(pop, '#proMsg')) === en('proErrInvalid'));
    ok('activate: without asking anyone', issued.length === 0);
    await activate(pop, UNKNOWN_CODE);
    ok('activate: a refused code says so', (await text(pop, '#proMsg')) === en('proErrInvalid'), await text(pop, '#proMsg'));
    ok('activate: and stores nothing', (await getLocal('pro')) === undefined);
    await activate(pop, FREE_CODE);
    ok('activate: an account without trial or Pro says so', (await text(pop, '#proMsg')) === en('proErrNotPro'), await text(pop, '#proMsg'));
    ok('activate: and stays Free', (await text(pop, '#proState')) === en('proStateFree'));
    await activate(pop, TEST_CODE);
    ok('activate: a good code turns Pro on', (await text(pop, '#proMsg')) === en('proActivated'), await text(pop, '#proMsg'));
    ok('activate: the card shows the trial end', (await text(pop, '#proState'))?.startsWith('Trial until '), await text(pop, '#proState'));
    ok('activate: the code box goes away', !(await visible(pop, '#proCode')));
    ok('activate: the trial link and hint go away', !(await visible(pop, '#proGetCode')) && !(await visible(pop, '#proHint')));
    await settle(1200);
    ok('activate: "Pro is on" stays up after the pass is stored', (await text(pop, '#proMsg')) === en('proActivated'), await text(pop, '#proMsg'));
    ok('activate: Check again and Remove appear', await visible(pop, '#proActions'));
    ok('activate: Pro marks are gone', !(await hasTag(pop, '#lblDecoyMode')) && !(await hasTag(pop, '#importTermsBtn')));
    ok('activate: Check images & files is on again (it was set)', await pop.$eval('#checkFilesToggle', (n) => n.checked));
    await shot(pop, 'pro-active-popup.png');
    const req = issued.at(-1);
    ok('request: POST to the activation endpoint', req.method === 'POST' && req.url === '/api/tool-access/activate');
    ok('request: carries the code as a bearer token', req.headers.authorization === `Bearer ${TEST_CODE}`);
    ok('request: body is the product name only', req.body === '{"product":"shield"}', req.body);
    ok('request: no cookies, no referrer', !req.headers.cookie && !req.headers.referer);
    ok('request: only the background worker called out, only to the issuer',
      swRequests.length > 0 && swRequests.every((u) => u.startsWith(`${TEST_ISSUER}/api/tool-access/activate`)), swRequests);
    await pop.close();

    // ── Pro unlocks the page and the Composer, and never takes a free use ───
    await setLocal({ proTries: {} });
    const d = await chatPage();
    await typeInto(d, 'Email ada.obi@outlook.com today');
    await openPanel(d);
    ok('pro page: no Pro mark on Decoy', !(await inShadow(d, 'sether-shield-host', "return !!root.querySelector('.panel.show .mode-btn[data-mode=\"decoy\"] .pro-tag')")));
    await clickInPanel(d, '.match-suggest');
    await settle(300);
    ok('pro page: a row\'s "Pick a decoy" offers decoys', await inShadow(d, 'sether-shield-host', "return root.querySelectorAll('.panel.show .chips .chip:not(.chip-more)').length > 0"));
    await clickInPanel(d, '.match-suggest');
    await settle(300);
    await clickInPanel(d, '.mode-btn[data-mode="decoy"]');
    await settle(400);
    ok('pro page: decoy mode switches on', (await getLocal('settings'))?.aliasMode === true);
    await clickInPanel(d, '.scrub');
    await settle(800);
    const decoyed = await editorText(d);
    ok('pro page: Scrub all puts in a decoy', !decoyed.includes('ada.obi@outlook.com') && !decoyed.includes('[Email') && /@/.test(decoyed), decoyed);
    await d.close();
    const e = await browser.newPage();
    await e.goto(`${EXT_ORIGIN}/composer.html`, { waitUntil: 'networkidle0' });
    await settle(600);
    ok('pro composer: no Pro marks', !(await hasTag(e, '#decoyModeBtn')) && !(await hasTag(e, '#attachBtn')));
    await (await e.$('#fileIn')).uploadFile(PNG_PATH);
    await settle(2500);
    ok('pro composer: a file opens in the file view', await visible(e, '#fileView'));
    await e.close();
    pop = await popup();
    await pop.click('.tab-btn[data-tab="rules"]');
    await settle(200);
    await pop.click('#addRuleBtn');
    await settle(300);
    await pop.type('#ruleNameIn', 'Order ids');
    await pop.click('.type-opt[data-type="keyword"]');
    await pop.type('#keywordIn', 'ORD-77');
    await pop.type('#ruleReplacementIn', '[order]');
    await settle(200);
    await pop.click('#saveRuleBtn');
    await settle(600);
    ok('pro popup: a new rule saves', ((await getLocal('customRules')) ?? []).some((r) => r.name === 'Order ids'));
    ok('pro popup: with no free-use note', !(await text(pop, '#rulesMsg')), await text(pop, '#rulesMsg'));
    await pop.close();
    const proTries = (await getLocal('proTries')) ?? {};
    ok('pro: decoys, a file and a new rule took no free use', Object.values(proTries).every((r) => !r?.used), proTries);
    await setLocal({ settings: { enabled: true, aliasMode: false, checkFiles: false } });

    // ── Renewal ───────────────────────────────────────────────────────────────
    const asked = issued.length;
    const nearEnd = { code: TEST_CODE, ...makePass({ plan: 'trial', passDays: 1, endsDays: 7 }), lastTry: Date.now() - 13 * 3_600_000 };
    await setLocal({ pro: nearEnd });
    pop = await popup();
    await settle(1500);
    const renewed = await getLocal('pro');
    ok('renewal: a pass under two days from its end is renewed', issued.length === asked + 1 && renewed.payload !== nearEnd.payload, { asked, now: issued.length });
    ok('renewal: the new pass runs longer', JSON.parse(Buffer.from(renewed.payload, 'base64url')).exp > JSON.parse(Buffer.from(nearEnd.payload, 'base64url')).exp);
    await pop.reload({ waitUntil: 'networkidle0' });
    await settle(800);
    ok('renewal: not asked again straight away', issued.length === asked + 1, issued.length);
    await pop.close();

    issuerMode = 'down';
    await setLocal({ pro: { ...nearEnd, lastTry: Date.now() - 13 * 3_600_000 } });
    pop = await popup();
    await settle(1500);
    ok('failed renewal: Pro stays on while the pass lasts', (await text(pop, '#proState'))?.startsWith('Trial until '), await text(pop, '#proState'));
    ok('failed renewal: the failure is noted for later', (await getLocal('pro'))?.lastError === 'network');
    await pop.close();

    await setLocal({ pro: { code: TEST_CODE, ...makePass({ plan: 'trial', passDays: -1, endsDays: 7 }), lastTry: Date.now() - 13 * 3_600_000 } });
    pop = await popup();
    await settle(1500);
    ok('expired, cannot renew: the card says Paused', (await text(pop, '#proState')) === en('proStatePaused'), await text(pop, '#proState'));
    ok('expired, cannot renew: and why', (await text(pop, '#proMsg')) === en('proPausedNote'), await text(pop, '#proMsg'));
    await pop.close();
    const f = await chatPage();
    await typeInto(f, 'Email ada.obi@outlook.com today');
    await openPanel(f);
    ok('expired: the page is back to Free', await inShadow(f, 'sether-shield-host', "return !!root.querySelector('.panel.show .mode-btn[data-mode=\"decoy\"] .pro-tag')"));
    await f.close();
    issuerMode = 'up';

    // A pass edited in storage
    const genuine = makePass({ plan: 'free', passDays: 6, endsDays: 6 });
    const forgedClaims = JSON.parse(Buffer.from(genuine.payload, 'base64url'));
    forgedClaims.plan = 'pro';
    forgedClaims.paid_until = forgedClaims.exp + 365 * 86400;
    await setLocal({ pro: { code: TEST_CODE, ...genuine, payload: Buffer.from(JSON.stringify(forgedClaims)).toString('base64url'), lastTry: Date.now() } });
    pop = await popup();
    await settle(800);
    ok('forged pass: refused, the card does not say Pro', !(await text(pop, '#proState'))?.startsWith('Pro until'), await text(pop, '#proState'));
    ok('forged pass: Pro marks stay', await hasTag(pop, '#lblDecoyMode'));
    await pop.close();

    // Remove
    await grantPro(sw);
    pop = await popup();
    ok('remove: starts as Pro', (await text(pop, '#proState'))?.startsWith('Pro until '), await text(pop, '#proState'));
    await pop.click('#proRemoveBtn');
    await settle(1500);
    ok('remove: says Free keeps working', (await text(pop, '#proMsg')) === en('proRemoved'));
    ok('remove: back to Free', (await text(pop, '#proState')) === en('proStateFree'));
    ok('remove: nothing left in storage', (await getLocal('pro')) === undefined);
    ok('remove: the code box is back, Check again / Remove are gone', (await visible(pop, '#proCode')) && !(await visible(pop, '#proActions')));
    await pop.close();
  } else {
    // ── Shipped build: the real sether.ai refuses an unknown code ───────────
    pop = await popup();
    await activate(pop, UNKNOWN_CODE);
    ok('live: sether.ai refuses an unknown code, and the popup says so', (await text(pop, '#proMsg')) === en('proErrInvalid'), await text(pop, '#proMsg'));
    ok('live: the only request went to sether.ai activation', swRequests.length > 0 && swRequests.every((u) => u === 'https://sether.ai/api/tool-access/activate'), swRequests);
    ok('live: nothing is stored', (await getLocal('pro')) === undefined);
    await pop.close();
  }
} catch (e) {
  fail++;
  console.log(`FAIL  crashed: ${e.stack ?? e}`);
} finally {
  await browser.close();
  site.close();
  issuer.close();
  rmSync(tmp, { recursive: true, force: true });
}

console.log(`\n${pass} passed, ${fail} failed (${TEST_BUILD ? 'test build' : 'shipped build'})`);
process.exit(fail ? 1 : 0);
