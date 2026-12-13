// 0.6.3 unit checks: label numbers without gaps, translatable watchlist
// import problems, and the composer inbox kept to the window it came from.
// Run: node test/fixes-063.test.mjs

import { build } from 'esbuild';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const dir = path.dirname(fileURLToPath(import.meta.url));

const out = await build({
  stdin: {
    contents: `
      export { labelledItems, planLabels } from './src/labels.ts';
      export { parseTermsFile } from './src/terms.ts';
      export { putComposerInbox, takeComposerInbox } from './src/storage.ts';
    `,
    resolveDir: path.join(dir, '..'),
    loader: 'ts',
  },
  bundle: true,
  format: 'esm',
  platform: 'node',
  write: false,
});

// Memory-backed chrome.storage.session for the inbox.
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

const { labelledItems, planLabels, parseTermsFile, putComposerInbox, takeComposerInbox } = await import(
  'data:text/javascript;base64,' + Buffer.from(out.outputFiles[0].text).toString('base64')
);

let failed = 0;
function check(name, actual, expected) {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a === e) console.log(`  ok  ${name}`);
  else {
    failed++;
    console.log(`FAIL  ${name}\n      expected ${e}\n      actual   ${a}`);
  }
}

// ── Label numbers: only values that show a label get one ──────────────────
{
  const items = [
    { type: 'TERM:t1', value: 'Chidi Okafor' },
    { type: 'TERM:t2', value: 'Chioma Okafor' },
    { type: 'EMAIL', value: 'ada@example.com' },
  ];
  const isTerm = (i) => i.type.startsWith('TERM:');
  const mask = (i) => (isTerm(i) ? 'Ch•••r' : null);
  const picked = labelledItems(items, (i) => !isTerm(i), mask, () => undefined);
  check('labels: the value keeping its mask is not numbered', picked.map((i) => i.value), ['Chioma Okafor', 'ada@example.com']);
  const plan = planLabels(picked, () => undefined, () => false);
  check('labels: the clashing watchlist value is [Watchlist 1], not 2', plan.get('Chioma Okafor'), '[Watchlist 1]');

  const owned = labelledItems(items, (i) => !isTerm(i), mask, (m) => (m === 'Ch•••r' ? 'Someone Else' : undefined));
  check('labels: a mask the vault gives to another value makes both take labels',
    owned.map((i) => i.value), ['Chidi Okafor', 'Chioma Okafor', 'ada@example.com']);
  check('labels: decoy mode numbers nothing', labelledItems(items, () => false, () => null, () => undefined), []);
  check('labels: the same value twice keeps its mask both times',
    labelledItems([items[0], items[0]], () => false, mask, () => undefined), []);
}

// ── Watchlist import problems carry a key for the chosen language ──────────
{
  const r = parseTermsFile('term,action\nx,decoy\nAcme Corp,obliterate\nAcme Corp,mask\nZed Co,mask,Zed Co\n');
  check('csv: issue keys in order',
    r.issues.map((i) => i.key), ['termsErrTooShort', 'termsErrAction', 'termsErrDuplicate', 'termsErrSameReplacement']);
  check('csv: line numbers and values travel as parameters', r.issues[0].params, ['2', 'x']);
  check('csv: the unknown action is passed through', r.issues[1].params, ['3', 'obliterate']);
  check('csv: English errors unchanged for logs', r.errors.length, 4);
  check('csv: empty file maps to the existing translated message', parseTermsFile('term,action\n').issues, [{ key: 'termsNoneFound', params: [] }]);
  check('json: not a list', parseTermsFile('[').issues.map((i) => i.key), ['termsErrInvalidFile']);
  check('json: entry without a term', parseTermsFile('[{"action":"mask"}]').issues, [{ key: 'termsErrJsonEntry', params: ['1'] }]);
}

// ── Composer inbox: a right-click lands in its own window's composer ──────
{
  sessionArea.clear();
  await putComposerInbox('from window 1', 1);
  check('inbox: another window does not take it', await takeComposerInbox(2), '');
  check('inbox: still waiting for its window', sessionArea.has('composerInbox'), true);
  check('inbox: its own window takes it', await takeComposerInbox(1), 'from window 1');
  check('inbox: taken once', await takeComposerInbox(1), '');
  await putComposerInbox('no window');
  check('inbox: text with no window goes to the first composer', await takeComposerInbox(7), 'no window');
  sessionArea.set('composerInbox', 'written by 0.6.2');
  check('inbox: a plain string from before the update still arrives', await takeComposerInbox(3), 'written by 0.6.2');
}

console.log(failed === 0 ? 'all fixes-063 tests passed' : `${failed} fixes-063 test(s) FAILED`);
process.exit(failed === 0 ? 0 : 1);
