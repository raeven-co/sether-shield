// Numbered-label tests (0.6.1): planning, reuse, and the straddle guard.
// Run: node test/labels.test.mjs

import { build } from 'esbuild';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const dir = path.dirname(fileURLToPath(import.meta.url));
const out = await build({
  stdin: {
    contents: `
      export * from './src/labels.ts';
      export { detect } from './src/detector.ts';
      export { restoreWithPairs } from './src/restore-utils.ts';
    `,
    resolveDir: path.join(dir, '..'),
    loader: 'ts',
  },
  bundle: true,
  format: 'esm',
  platform: 'node',
  write: false,
});
const { labelWord, isNumberedLabel, planLabels, existingLabel, straddlesAppliedLabel, detect, restoreWithPairs } =
  await import('data:text/javascript;base64,' + Buffer.from(out.outputFiles[0].text).toString('base64'));

let failed = 0;
function check(name, actual, expected) {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a === e) console.log(`  ok  ${name}`);
  else {
    failed++;
    console.log(`  FAIL ${name}\n       got      ${a}\n       expected ${e}`);
  }
}

console.log('labelWord');
check('name', labelWord('NAME'), 'Name');
check('phone', labelWord('PHONE'), 'Phone');
check('card', labelWord('CC'), 'Card');
check('date of birth', labelWord('DOB'), 'Date of birth');
check('passport', labelWord('PASSPORT'), 'Passport');
check('ip', labelWord('IPV4'), 'IP');
check('api key', labelWord('API_KEY'), 'API key');
check('unknown type', labelWord('BANK_REF'), 'Bank ref');

console.log('isNumberedLabel');
check('label', isNumberedLabel('[Name 1]'), true);
check('multi-word', isNumberedLabel('[Date of birth 12]'), true);
check('redact placeholder is not a label', isNumberedLabel('[redacted-1]'), false);
check('mask is not a label', isNumberedLabel('A•••'), false);

console.log('planLabels');
const none = () => undefined;
const free = () => false;
const items = [
  { type: 'NAME', value: 'Mrs Okon' },
  { type: 'PHONE', value: '08031234567' },
  { type: 'NAME', value: 'Mr Bello' },
  { type: 'NAME', value: 'Mrs Okon' },
  { type: 'CC', value: '4111 1111 1111 1111' },
];
check('reading order, one number per value', [...planLabels(items, none, free)], [
  ['Mrs Okon', '[Name 1]'],
  ['08031234567', '[Phone 1]'],
  ['Mr Bello', '[Name 2]'],
  ['4111 1111 1111 1111', '[Card 1]'],
]);
const vault = new Map([['[Name 1]', { original: 'Mrs Okon', type: 'NAME', decoy: false }]]);
check(
  'reuses an existing label and skips taken numbers',
  [...planLabels([{ type: 'NAME', value: 'Mr Bello' }, { type: 'NAME', value: 'Mrs Okon' }],
    (o) => existingLabel(vault, o), (l) => vault.has(l))],
  [['Mr Bello', '[Name 2]'], ['Mrs Okon', '[Name 1]']],
);
const decoyVault = new Map([['Jane Doe', { original: 'Mrs Okon', type: 'NAME', decoy: true }]]);
check('a decoy is not reused as a label', existingLabel(decoyVault, 'Mrs Okon'), undefined);

console.log('labels are not re-detected as PII');
check('letter with labels', detect('Dear [Name 1], your card [Card 1] is safe. Call [Phone 1].').length, 0);
check('labelled lines', detect('Customer: [Name 1]\nPhone: [Phone 1]\nEmail: [Email 1]').length, 0);
check('real details next to labels still caught',
  detect('Meet [Name 1] at 12 Marina Road, Lagos. Call 08031234567.').map((m) => m.type).sort(),
  ['ADDRESS', 'PHONE']);

console.log('straddlesAppliedLabel');
const applied = new Set(['[Address 2]', '[Name 5]']);
const text = 'Mr [Name 12] and Mrs [Name 13] at [Address 2], Dr [Name 5] Close';
const straddling = detect(text).filter((m) => straddlesAppliedLabel(text, m, (r) => applied.has(r)));
check('address heuristic fragment inside a label is ignored', straddling.length, detect(text).length);
check('exact label match does not straddle',
  straddlesAppliedLabel('Address: [Address 2]', { start: 9, end: 20 }, (r) => applied.has(r)), false);
check('match after a label does not straddle',
  straddlesAppliedLabel('[Name 5], 12 Marina Road', { start: 10, end: 24 }, (r) => applied.has(r)), false);
check('unknown label is not ours',
  straddlesAppliedLabel('[Address 9], Dr Smith Close', { start: 9, end: 27 }, (r) => applied.has(r)), false);

console.log('restore');
const pairs = [['[Name 10]', 'Mr Bello'], ['[Name 1]', 'Mrs Okon'], ['[Phone 1]', '08031234567']];
check('labels restore without clobbering [Name 10]',
  restoreWithPairs('Dear [Name 1] and [Name 10], call [Phone 1].', pairs),
  'Dear Mrs Okon and Mr Bello, call 08031234567.');

if (failed) {
  console.log(`\n${failed} failed`);
  process.exit(1);
}
console.log('\nall labels tests passed');
