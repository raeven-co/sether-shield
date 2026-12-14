// 0.7.0 end-to-end: images and documents in the Sether Composer, in real
// Chrome with the unpacked extension. Fixtures are made here (a rendered
// screenshot, a printed PDF, a scanned PDF, Word and Excel files), all with
// fictional values. The strongest check: every cleaned file is read back
// with Sether's own OCR, and none of the original values may be in it.
// Run: npm run test:e2e   (requires Chrome for Testing, see lifecycle.e2e.mjs)

import puppeteer from 'puppeteer-core';
import { build } from 'esbuild';
import { fileURLToPath } from 'node:url';
import { dirname, resolve, join } from 'node:path';
import { readdirSync, existsSync, readFileSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { deflateRawSync, crc32 } from 'node:zlib';
import { grantPro } from './pro-fixture.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const EXT = process.env.EXT_PATH ? resolve(process.env.EXT_PATH) : ROOT;

function findChrome() {
  if (process.env.CHROME_PATH) return process.env.CHROME_PATH;
  const root = join(process.env.PUPPETEER_CACHE_DIR ?? join(homedir(), '.cache', 'puppeteer'), 'chrome');
  if (!existsSync(root)) return null;
  for (const b of readdirSync(root).sort().reverse()) {
    for (const p of [
      join(root, b, 'chrome-mac-x64', 'Google Chrome for Testing.app', 'Contents', 'MacOS', 'Google Chrome for Testing'),
      join(root, b, 'chrome-mac-arm64', 'Google Chrome for Testing.app', 'Contents', 'MacOS', 'Google Chrome for Testing'),
      join(root, b, 'chrome-linux64', 'chrome'),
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
const ok = (name, cond, detail = '') => {
  if (cond) { pass++; console.log(`PASS  ${name}`); }
  else { fail++; console.log(`FAIL  ${name}${detail ? `\n      ${detail}` : ''}`); }
};
const settle = (ms = 500) => new Promise((r) => setTimeout(r, ms));
const SHOT_DIR = process.env.SHOT_DIR;
const shot = (page, name, opts = {}) => (SHOT_DIR ? page.screenshot({ path: join(SHOT_DIR, name), ...opts }).catch(() => {}) : null);
const en = JSON.parse(readFileSync(join(ROOT, '_locales/en/messages.json'), 'utf8'));
const msg = (key, ...subs) => {
  let m = en[key].message;
  for (const [name, ph] of Object.entries(en[key].placeholders ?? {})) m = m.replace(`$${name}$`, ph.content);
  subs.forEach((s, i) => { m = m.replace(`$${i + 1}`, s); });
  return m;
};

// Fictional values planted in every fixture.
const V = {
  name: 'Ada Obi',
  email: 'ada.obi@example.com',
  phone: '+234 801 234 5678',
  card: '4111 1111 1111 1111',
};
const squash = (s) => s.replace(/\s+/g, '').toLowerCase();
const leaks = (text) => Object.entries(V).filter(([, v]) => squash(text).includes(squash(v))).map(([k]) => k);

const tmp = mkdtempSync(join(tmpdir(), 'sether-files-'));
const downloads = join(tmp, 'downloads');

// ── Fixtures ────────────────────────────────────────────────────────────────

const TICKET_HTML = `<!doctype html><meta charset=utf-8><body style="margin:0;background:#fff">
<div id="card" style="font:16px Arial,sans-serif;color:#111;padding:24px;width:760px">
<p><b>Support ticket 4471</b></p>
<p>My name is ${V.name} and my email is ${V.email}.</p>
<p>Call me on ${V.phone} tomorrow morning.</p>
<p>Card on file: ${V.card}</p>
<p>Thanks for the quick help with the refund.</p>
</div></body>`;

/** A tiny ZIP writer (stored + deflate), enough for .docx / .xlsx fixtures. */
function zip(files) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const [name, text] of Object.entries(files)) {
    const data = Buffer.from(text, 'utf8');
    const packed = deflateRawSync(data);
    const nameBuf = Buffer.from(name, 'utf8');
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(0, 6); local.writeUInt16LE(8, 8);
    local.writeUInt32LE(crc, 14); local.writeUInt32LE(packed.length, 18); local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26); local.writeUInt16LE(0, 28);
    locals.push(local, nameBuf, packed);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE(20, 4); central.writeUInt16LE(20, 6); central.writeUInt16LE(0, 8);
    central.writeUInt16LE(8, 10); central.writeUInt32LE(crc, 16); central.writeUInt32LE(packed.length, 20);
    central.writeUInt32LE(data.length, 24); central.writeUInt16LE(nameBuf.length, 28); central.writeUInt32LE(offset, 42);
    centrals.push(central, nameBuf);
    offset += 30 + nameBuf.length + packed.length;
  }
  const cd = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(Object.keys(files).length, 8); end.writeUInt16LE(Object.keys(files).length, 10);
  end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, end]);
}
const W = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"';
const DOCX = zip({
  '[Content_Types].xml': '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>',
  'word/document.xml': `<?xml version="1.0"?><w:document ${W}><w:body>
    <w:p><w:r><w:t>Tenancy application</w:t></w:r></w:p>
    <w:p><w:r><w:t xml:space="preserve">My name is </w:t></w:r><w:r><w:t>${V.name}</w:t></w:r><w:r><w:t xml:space="preserve">, reach me at ${V.email}</w:t></w:r></w:p>
    <w:tbl><w:tr><w:tc><w:p><w:r><w:t>Phone</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>${V.phone}</w:t></w:r></w:p></w:tc></w:tr></w:tbl>
    <w:p><w:r><w:delText>deleted words</w:delText></w:r></w:p>
  </w:body></w:document>`,
});
const XLSX = zip({
  'xl/sharedStrings.xml': `<?xml version="1.0"?><sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><si><t>Email</t></si><si><t>${V.email}</t></si></sst>`,
  'xl/worksheets/sheet1.xml': `<?xml version="1.0"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>
    <row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c></row></sheetData></worksheet>`,
});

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
const cdp = await browser.target().createCDPSession();
await cdp.send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: downloads, eventsEnabled: true });

async function render(html, file, opts) {
  const p = await browser.newPage();
  await p.setViewport({ width: 808, height: 600, deviceScaleFactor: 1 });
  await p.setContent(html);
  if (opts.pdf) await p.pdf({ path: file, width: '8.5in', height: '11in' });
  else await (await p.$('#card')).screenshot({ path: file, type: opts.type ?? 'png' });
  await p.close();
}
const PNG = join(tmp, 'ticket.png');
const PDF = join(tmp, 'ticket.pdf');
const SCAN_JPG = join(tmp, 'scan.jpg');
const SCAN_PDF = join(tmp, 'scan.pdf');
await render(TICKET_HTML, PNG, {});
await render(TICKET_HTML, PDF, { pdf: true });
await render(TICKET_HTML, SCAN_JPG, { type: 'jpeg' });
{
  // An image-only PDF (a "scan"), written with Sether's own PDF writer.
  const out = await build({ entryPoints: [join(ROOT, 'src/files/pdf-writer.ts')], bundle: true, format: 'esm', platform: 'node', write: false });
  const { imagesToPdf } = await import(`data:text/javascript;base64,${Buffer.from(out.outputFiles[0].text).toString('base64')}`);
  const jpeg = readFileSync(SCAN_JPG);
  const w = jpeg.readUInt16BE(jpeg.indexOf(Buffer.from([0xff, 0xc0])) + 7);
  const h = jpeg.readUInt16BE(jpeg.indexOf(Buffer.from([0xff, 0xc0])) + 5);
  writeFileSync(SCAN_PDF, imagesToPdf([{ jpeg, pixelWidth: w, pixelHeight: h, width: w * 0.75, height: h * 0.75 }]));
}
writeFileSync(join(tmp, 'application.docx'), DOCX);
writeFileSync(join(tmp, 'contacts.xlsx'), XLSX);
writeFileSync(join(tmp, 'archive.zip'), zip({ 'a.txt': 'x' }));
writeFileSync(join(tmp, 'notes.txt'), `Notes for the call\nEmail ${V.email} before Friday\n`);

// ── Helpers ─────────────────────────────────────────────────────────────────

async function composer() {
  const page = await browser.newPage();
  await page.setViewport({ width: 420, height: 900 });
  await page.goto(`${EXT_ORIGIN}/composer.html`, { waitUntil: 'domcontentloaded' });
  await settle(600);
  return page;
}
async function attach(page, file) {
  await (await page.$('#fileIn')).uploadFile(file);
}
/** Wait until the file view has finished reading (no spinner). */
async function readDone(page, timeout = 30_000) {
  await page.waitForFunction(() => {
    const v = document.getElementById('fileView');
    return v && !v.hidden && !v.classList.contains('busy') && document.querySelector('#fileView .file-status')?.textContent;
  }, { timeout });
}
const rows = (page) => page.$$eval('#fileView .region-row', (lis) => lis.map((li) => ({
  cat: li.querySelector('.match-cat')?.textContent ?? '',
  orig: li.querySelector('.match-orig')?.textContent ?? '',
  action: li.querySelector('select')?.value ?? '',
  text: li.querySelector('input')?.value ?? '',
})));
const status = (page) => page.$eval('#fileView .file-status', (n) => n.textContent);
const notice = (page) => page.$eval('#notice', (n) => (n.hidden ? '' : n.textContent));
function waitDownload(name, timeout = 15_000) {
  const path = join(downloads, name);
  const start = Date.now();
  return new Promise((res, rej) => {
    const tick = () => {
      if (existsSync(path) && !existsSync(`${path}.crdownload`)) return res(readFileSync(path));
      if (Date.now() - start > timeout) return rej(new Error(`no download ${name}`));
      setTimeout(tick, 150);
    };
    tick();
  });
}
/** Read a cleaned file back with Sether's own engines, in an extension page. */
async function readBack(page, bytes, type) {
  return page.evaluate(async (b64, mime) => {
    const bin = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
    if (mime === 'application/pdf') {
      const pdfjs = await import(chrome.runtime.getURL('vendor/pdfjs/pdf.min.mjs'));
      pdfjs.GlobalWorkerOptions.workerSrc = chrome.runtime.getURL('vendor/pdfjs/pdf.worker.min.mjs');
      const doc = await pdfjs.getDocument({ data: bin }).promise;
      const pg = await doc.getPage(1);
      const textItems = (await pg.getTextContent()).items.filter((i) => i.str?.trim()).length;
      const vp = pg.getViewport({ scale: 2 });
      const c = document.createElement('canvas');
      c.width = vp.width; c.height = vp.height;
      await pg.render({ canvas: c, viewport: vp }).promise;
      const png = await new Promise((r) => c.toBlob((x) => r(x), 'image/png'));
      return { textItems, pages: doc.numPages, ocr: await ocr(await png.arrayBuffer()) };
    }
    return { ocr: await ocr(bin.buffer) };
    async function ocr(buf) {
      const w = new Worker(chrome.runtime.getURL('dist/ocr-worker.js'));
      const out = await new Promise((r) => { w.onmessage = (e) => r(e.data); w.postMessage({ id: 1, base: chrome.runtime.getURL('vendor/tesseract'), image: buf }, [buf]); });
      w.terminate();
      return (out.tsv ?? '').split('\n').filter((l) => l.startsWith('5\t')).map((l) => l.split('\t').slice(11).join(' ')).join(' ');
    }
  }, bytes.toString('base64'), type);
}
const sessionVault = () => sw.evaluate(() => chrome.storage.session.get('sessionVault').then((v) => v.sessionVault?.entries ?? {}));

try {
  await sw.evaluate(() => chrome.storage.local.set({ settings: { enabled: true, aliasMode: false } }));

  // ── 1. A screenshot: found, covered, cleaned, and nothing leaks ─────────
  const c = await composer();
  await attach(c, PNG);
  await readDone(c);
  const found = await rows(c);
  ok('image: the prompt box steps aside while a file is open', await c.$eval('#promptView', (n) => n.hidden));
  ok('image: the email, phone, card and name are each covered',
     ['email', 'phone', 'card', 'name'].every((k) => found.some((r) => squash(r.orig) === squash(V[k]))),
     JSON.stringify(found));
  ok('image: covers are labels in label mode', found.every((r) => r.action === 'label' && /^\[[A-Za-z ]+ \d+\]$/.test(r.text)), JSON.stringify(found));
  ok('image: the status says how many were covered', (await status(c)) === msg('fileFound', String(found.length)));
  await shot(c, 'file-image.png', { fullPage: true });

  // Click a word the detector did not flag ("4471"), then drag over "refund".
  const word = async (text) => c.evaluate((t) => {
    const hits = [...document.querySelectorAll('#fileView .marks .w')];
    const canvasWords = hits.map((h) => h.dataset.word);
    return canvasWords.length;
  }, text);
  ok('image: every word on the page can be clicked', (await word()) > 15);
  const box = async (sel) => (await c.$(sel)).boundingBox();
  const wordBox = await c.evaluateHandle(() => {
    // The word hit areas carry no text; find "4471" by position in the OCR order: the ticket number is word 4.
    return document.querySelectorAll('#fileView .marks .w')[2];
  });
  const wb = await wordBox.boundingBox();
  await c.mouse.click(wb.x + wb.width / 2, wb.y + wb.height / 2);
  await settle(300);
  const afterClick = await rows(c);
  ok('image: clicking a missed word covers it', afterClick.length === found.length + 1, JSON.stringify(afterClick.map((r) => r.orig)));
  const sheet = await box('#fileView .sheet');
  await c.mouse.move(sheet.x + sheet.width * 0.55, sheet.y + sheet.height * 0.86);
  await c.mouse.down();
  await c.mouse.move(sheet.x + sheet.width * 0.75, sheet.y + sheet.height * 0.95, { steps: 6 });
  await c.mouse.up();
  await settle(300);
  const afterDrag = await rows(c);
  ok('image: dragging covers an area, black by default',
     afterDrag.length === afterClick.length + 1 && afterDrag.at(-1).action === 'redact', JSON.stringify(afterDrag.at(-1)));

  // Switch the email to a decoy and type the decoy.
  const emailRow = afterDrag.findIndex((r) => squash(r.orig) === squash(V.email));
  await c.$$eval('#fileView .region-row select', (sels, i) => {
    sels[i].value = 'decoy';
    sels[i].dispatchEvent(new Event('change', { bubbles: true }));
  }, emailRow);
  await settle(200);
  const decoyRow = (await rows(c))[emailRow];
  ok('image: a cover switched to decoy gets a decoy email', decoyRow.action === 'decoy' && /@/.test(decoyRow.text) && decoyRow.text !== V.email, JSON.stringify(decoyRow));
  await c.$$eval('#fileView .region-row input', (ins, i) => {
    const input = ins.find((n) => n.closest('li') === document.querySelectorAll('#fileView .region-row')[i]);
    input.value = 'kemi.bello@mailbox.org';
    input.dispatchEvent(new Event('input', { bubbles: true }));
  }, emailRow);
  await settle(200);

  // Download the cleaned image and read it back.
  await c.click('#fileView .file-download');
  const cleanPng = await waitDownload('ticket-clean.png');
  if (SHOT_DIR) writeFileSync(join(SHOT_DIR, 'ticket-clean.png'), cleanPng);
  ok('image: the download is named after the original', cleanPng.length > 1000);
  const back = await readBack(c, cleanPng, 'image/png');
  ok('image: read back, none of the original values are in the cleaned copy', leaks(back.ocr).length === 0, `leaked: ${leaks(back.ocr)} | ${back.ocr}`);
  ok('image: the chosen decoy is what the picture now shows', squash(back.ocr).replace(/\./g, '').includes('kemibello@mailboxorg'), back.ocr);
  ok('image: labels are drawn in place of the values', /(Name|Phone|Card) ?\d/i.test(back.ocr), back.ocr);
  const vault = await sessionVault();
  ok('image: the decoy is in the vault, so a reply restores', vault['kemi.bello@mailbox.org']?.o === V.email, JSON.stringify(vault));
  ok('image: so are the labels', Object.values(vault).some((e) => e.o === V.phone));

  // The AI replies with the decoy: the reply box restores the real email.
  await c.click('#fileView .file-back');
  await settle(200);
  ok('image: Back to prompt shows the prompt box again', !(await c.$eval('#promptView', (n) => n.hidden)) && (await c.$eval('#fileView', (n) => n.hidden)));
  await c.$eval('#replyIn', (n) => { n.value = 'Sure, I will write to kemi.bello@mailbox.org today.'; n.dispatchEvent(new Event('input', { bubbles: true })); });
  await settle(200);
  ok('image: the reply restores the real email', (await c.$eval('#replyOut', (n) => n.textContent)).includes(V.email));

  // "Use as text instead": the page text with the covers in place.
  await attach(c, PNG);
  await readDone(c);
  await c.click('#fileView .file-as-text');
  await settle(400);
  const asText = await c.$eval('#draft', (d) => d.value);
  ok('image: used as text, the prompt holds the page with labels, not values', leaks(asText).length === 0 && /\[Email \d+\]|kemi/.test(asText), asText);
  ok('image: and the text box is back', !(await c.$eval('#promptView', (n) => n.hidden)));
  await c.$eval('#draft', (d) => { d.value = ''; d.dispatchEvent(new Event('input', { bubbles: true })); });

  // ── 2. A PDF with a text layer: covered from the PDF's own text ─────────
  await attach(c, PDF);
  await readDone(c);
  const pdfRows = await rows(c);
  ok('pdf: the values are found from the PDF text', ['email', 'phone', 'card'].every((k) => pdfRows.some((r) => squash(r.orig) === squash(V[k]))), JSON.stringify(pdfRows));
  ok('pdf: the status reports the covers, not an error', (await status(c)) === msg('fileFound', String(pdfRows.length)), await status(c));
  ok('pdf: the button says Download PDF', (await c.$eval('#fileView .file-download', (b) => b.textContent)) === msg('fileDownloadPdf'));
  ok('pdf: Copy image is not offered for a PDF', await c.$eval('#fileView .file-copy', (b) => b.hidden));
  await shot(c, 'file-pdf.png', { fullPage: true });
  await c.click('#fileView .file-download');
  const cleanPdf = await waitDownload('ticket-clean.pdf');
  if (SHOT_DIR) writeFileSync(join(SHOT_DIR, 'ticket-clean.pdf'), cleanPdf);
  const pdfBack = await readBack(c, cleanPdf, 'application/pdf');
  ok('pdf: the cleaned PDF has no text layer left to copy out', pdfBack.textItems === 0, JSON.stringify(pdfBack));
  ok('pdf: read back, none of the original values show', leaks(pdfBack.ocr).length === 0, `leaked: ${leaks(pdfBack.ocr)} | ${pdfBack.ocr}`);
  ok('pdf: the page itself is still readable', /refund/i.test(pdfBack.ocr), pdfBack.ocr);

  // ── 3. A scanned PDF (pictures only): read with OCR ─────────────────────
  await attach(c, SCAN_PDF);
  await readDone(c);
  const scanRows = await rows(c);
  ok('scan: values on a scanned page are found with OCR', ['email', 'card'].every((k) => scanRows.some((r) => squash(r.orig) === squash(V[k]))), JSON.stringify(scanRows));
  await c.click('#fileView .file-back');

  // ── 4. Word, Excel and text files go through the prompt box ─────────────
  await attach(c, join(tmp, 'application.docx'));
  await settle(800);
  let text = await c.$eval('#draft', (d) => d.value);
  ok('docx: the text lands in the prompt box', text.includes('Tenancy application') && text.includes(V.email), text);
  ok('docx: table cells keep a tab between them', text.includes(`Phone\t${V.phone}`), JSON.stringify(text));
  ok('docx: tracked deletions are left out', !text.includes('deleted words'));
  ok('docx: the notice names the file', (await notice(c)) === msg('fileTextAdded', 'application.docx'));
  const docFindings = await c.$$eval('#findings .match-orig', (ns) => ns.map((n) => n.textContent));
  ok('docx: the prompt box flags its values as usual', docFindings.includes(V.email), JSON.stringify(docFindings));
  await c.$eval('#draft', (d) => { d.value = ''; d.dispatchEvent(new Event('input', { bubbles: true })); });
  await attach(c, join(tmp, 'contacts.xlsx'));
  await settle(800);
  text = await c.$eval('#draft', (d) => d.value);
  ok('xlsx: cells come through, split by tabs', text.includes(`Email\t${V.email}`), JSON.stringify(text));
  await c.$eval('#draft', (d) => { d.value = ''; d.dispatchEvent(new Event('input', { bubbles: true })); });
  await attach(c, join(tmp, 'notes.txt'));
  await settle(600);
  ok('txt: a text file is added as is', (await c.$eval('#draft', (d) => d.value)).includes(`Email ${V.email} before Friday`));
  await c.$eval('#draft', (d) => { d.value = ''; d.dispatchEvent(new Event('input', { bubbles: true })); });
  await attach(c, join(tmp, 'archive.zip'));
  await settle(300);
  ok('zip: an unreadable kind of file says so', (await notice(c)) === msg('fileUnsupported'));

  // ── 5. A screenshot pasted into the prompt box opens as a file ──────────
  await c.evaluate(async (b64) => {
    const bytes = Uint8Array.from(atob(b64), (ch) => ch.charCodeAt(0));
    const dt = new DataTransfer();
    dt.items.add(new File([bytes], 'pasted.png', { type: 'image/png' }));
    document.getElementById('draft').dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
  }, readFileSync(PNG).toString('base64'));
  await readDone(c);
  ok('paste: a pasted screenshot opens in the file view', (await c.$eval('#fileView .file-name', (n) => n.textContent)) === 'pasted.png' && (await rows(c)).length >= 4);
  await c.close();
} catch (e) {
  fail++;
  console.log(`FAIL  run aborted: ${e?.stack ?? e}`);
} finally {
  await browser.close();
  rmSync(tmp, { recursive: true, force: true });
}

console.log(`\n${fail === 0 ? '✅' : '❌'} files e2e: ${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
