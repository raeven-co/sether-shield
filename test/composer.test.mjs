// Composer tests — the 0.6.0 feature set:
//  1. composer-core: highlight segments, right-to-left swaps, append-only
//     insert into a chat box.
//  2. The composer journey at the text level, the way composer.ts applies it:
//     detect → swap (mask and decoy) → nothing left to flag → the AI's reply
//     echoes the decoys (reformatted) → restore brings the real values back.
//  3. The shared session vault: writers merge instead of overwriting, which
//     is what lets a decoy made in the composer restore on the page and the
//     other way round.
// Run after npm install: node test/composer.test.mjs

import { build } from 'esbuild';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const dir = path.dirname(fileURLToPath(import.meta.url));

async function load(entry) {
  const out = await build({
    entryPoints: [path.join(dir, entry)],
    bundle: true,
    format: 'esm',
    platform: 'node',
    write: false,
  });
  return import(
    'data:text/javascript;base64,' + Buffer.from(out.outputFiles[0].text).toString('base64')
  );
}

let failed = 0;
const check = (name, cond) => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}`);
  if (!cond) failed++;
};

// Memory-backed chrome.storage.session, the area the vault lives in.
const sessionArea = new Map();
globalThis.chrome = {
  storage: {
    session: {
      async get(key) {
        return sessionArea.has(key) ? { [key]: structuredClone(sessionArea.get(key)) } : {};
      },
      async set(obj) {
        for (const [k, v] of Object.entries(obj)) sessionArea.set(k, structuredClone(v));
      },
      async remove(key) {
        sessionArea.delete(key);
      },
    },
  },
};

const { segmentsFor, applySwaps, appendPrompt } = await load('../src/composer-core.ts');
const { detect, maskValue } = await load('../src/detector.ts');
const { restoreWithPairs, containsReplacement } = await load('../src/restore-utils.ts');
const { AliasVault } = await load('./alias-reexport.mjs');
const storage = await load('../src/storage.ts');

// ── 1. composer-core ──────────────────────────────────────────────────────────

{
  const text = 'mail ada@example.org or call +2348031234567 now';
  const ms = detect(text);
  const segs = segmentsFor(text, ms);
  check('segments rebuild the exact draft', segs.map((s) => s.text).join('') === text);
  check('segments flag exactly the detections', segs.filter((s) => s.match).length === ms.length && ms.length === 2);
  check('segments: empty draft has no runs', segmentsFor('', []).length === 0);

  const overlapping = [
    { type: 'A', value: 'abcd', start: 0, end: 4 },
    { type: 'B', value: 'cd', start: 2, end: 4 },
  ];
  const os = segmentsFor('abcdef', overlapping);
  check('segments: an overlapping span is skipped, text intact',
    os.map((s) => s.text).join('') === 'abcdef' && os.filter((s) => s.match).length === 1);
}

{
  const t = 'one two three';
  check('swaps apply right to left (offsets stay valid)',
    applySwaps(t, [{ start: 0, end: 3, replacement: '1' }, { start: 8, end: 13, replacement: '3' }]) === '1 two 3');
  check('swaps: order given does not matter',
    applySwaps(t, [{ start: 8, end: 13, replacement: '3' }, { start: 0, end: 3, replacement: '1' }]) === '1 two 3');
  check('swaps: an overlapping swap is skipped, never corrupts',
    applySwaps(t, [{ start: 4, end: 7, replacement: 'X' }, { start: 2, end: 6, replacement: 'Y' }]) === 'one X three');
  check('swaps: out-of-range span ignored', applySwaps(t, [{ start: 10, end: 99, replacement: 'Z' }]) === t);
}

check('append: empty box gets the prompt as is', appendPrompt('', 'hi') === 'hi');
check('append: whitespace-only box counts as empty', appendPrompt(' \n ', 'hi') === 'hi');
check('append: existing text kept, blank line between', appendPrompt('draft\n\n', 'hi') === 'draft\n\nhi');

// ── 2. The composer journey ───────────────────────────────────────────────────

{
  const draft = 'My name is Chidi Okafor, email chidi.okafor@gmail.com, phone 08031234567.';
  const found = detect(draft);
  const types = new Set(found.map((m) => m.type));
  check('journey: name, email and phone all flagged', types.has('NAME') && types.has('EMAIL') && types.has('PHONE'));

  // Mask mode
  const vaultM = new Map();
  const masked = applySwaps(draft, found.map((m) => {
    const replacement = maskValue(m.value, m.type);
    vaultM.set(replacement, m.value);
    return { start: m.start, end: m.end, replacement };
  }));
  const leftM = detect(masked).filter((m) => !vaultM.has(m.value));
  check('mask: no real value left in the prompt',
    !masked.includes('chidi.okafor@gmail.com') && !masked.includes('08031234567') && !masked.includes('Chidi Okafor'));
  check('mask: nothing left to flag', leftM.length === 0);
  check('mask: restore gives back the exact draft',
    restoreWithPairs(masked, [...vaultM.entries()].sort((a, b) => b[0].length - a[0].length)) === draft);

  // Decoy mode
  const aliases = new AliasVault();
  const vaultD = new Map();
  const decoyed = applySwaps(draft, found.map((m) => {
    const replacement = aliases.aliasFor(m.type, m.value);
    vaultD.set(replacement, m.value);
    return { start: m.start, end: m.end, replacement };
  }));
  const leftD = detect(decoyed).filter((m) => !vaultD.has(m.value) && aliases.originalOf(m.value) === undefined);
  check('decoy: no real value left in the prompt', !decoyed.includes('chidi.okafor@gmail.com') && !decoyed.includes('08031234567'));
  check('decoy: its own decoys are not re-flagged', leftD.length === 0);
  check('decoy: same value, same decoy all session',
    aliases.aliasFor('EMAIL', 'chidi.okafor@gmail.com') === [...vaultD].find(([, o]) => o === 'chidi.okafor@gmail.com')[0]);

  // The AI echoes the decoy name across a line break, as chat renderers do.
  const nameDecoy = [...vaultD].find(([, o]) => o === 'Chidi Okafor')[0];
  const reply = `Thanks ${nameDecoy.replace(' ', '\n')}! I'll write to ${[...vaultD].find(([, o]) => o.includes('@'))[0]}.`;
  const pairs = [...vaultD.entries()].sort((a, b) => b[0].length - a[0].length);
  const restored = restoreWithPairs(reply, pairs);
  check('reply: decoys found even when reformatted', containsReplacement(reply, nameDecoy));
  check('reply: real values come back', restored.includes('Chidi Okafor') && restored.includes('chidi.okafor@gmail.com'));
}

// ── 3. Shared session vault ──────────────────────────────────────────────────

{
  sessionArea.clear();
  const pageTab = new Map([['John Doe', { original: 'Ada Obi', type: 'NAME', decoy: true }]]);
  const composer = new Map([['jane_roe@example.com', { original: 'ada@gmail.com', type: 'EMAIL', decoy: true }]]);
  await storage.saveSessionVault(pageTab);
  await storage.saveSessionVault(composer);
  const both = await storage.loadSessionVault();
  check('vault: a second writer does not drop the first one\'s entries',
    both.get('John Doe')?.original === 'Ada Obi' && both.get('jane_roe@example.com')?.original === 'ada@gmail.com');

  // A tab that loaded before the composer wrote re-saves its stale view.
  await storage.saveSessionVault(pageTab);
  check('vault: a stale writer cannot erase newer entries', (await storage.loadSessionVault()).size === 2);

  await storage.saveSessionVault(new Map([['John Doe', { original: 'Someone Else', type: 'NAME', decoy: true }]]));
  check('vault: first writer wins on a collision', (await storage.loadSessionVault()).get('John Doe')?.original === 'Ada Obi');

  const flood = new Map();
  for (let i = 0; i < 2100; i++) flood.set(`[redacted-${i}]`, { original: `v${i}`, type: 'X', decoy: false });
  await storage.saveSessionVault(flood);
  const capped = await storage.loadSessionVault();
  check('vault: capped at 2000 entries', capped.size === 2000);
  check('vault: the oldest go first, the newest survive', !capped.has('John Doe') && capped.has('[redacted-2099]'));
}

{
  sessionArea.clear();
  await storage.setComposerDraft('unsent draft');
  check('draft: survives a panel close (session area)', (await storage.getComposerDraft()) === 'unsent draft');
  await storage.putComposerInbox('selected text');
  check('inbox: delivered once', (await storage.takeComposerInbox()) === 'selected text');
  check('inbox: cleared after delivery', (await storage.takeComposerInbox()) === '');
}

console.log(failed === 0 ? '\n✅ all composer checks passed' : `\n❌ ${failed} composer check(s) failed`);
process.exit(failed === 0 ? 0 : 1);
