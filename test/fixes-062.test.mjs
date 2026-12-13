// 0.6.2 regression tests for the pure helpers: whole-word sweep and restore,
// label words for rules, decoy types for watchlist terms, CSV separators.
// Run: node test/fixes-062.test.mjs

import { build } from 'esbuild';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const dir = path.dirname(fileURLToPath(import.meta.url));
const out = await build({
  stdin: {
    contents: `
      export * from './src/restore-utils.ts';
      export { labelWord } from './src/labels.ts';
      export { aliasTypeFor, applyCustomTerms, applyCustomRules } from './src/detector.ts';
      export { parseTermsFile, NO_TERMS_ERROR } from './src/terms.ts';
    `,
    resolveDir: path.join(dir, '..'),
    loader: 'ts',
  },
  bundle: true,
  format: 'esm',
  platform: 'node',
  write: false,
});
const {
  replaceWholeValue, containsReplacement, restoreWithPairs,
  labelWord, aliasTypeFor, applyCustomTerms, applyCustomRules,
  parseTermsFile, NO_TERMS_ERROR,
} = await import('data:text/javascript;base64,' + Buffer.from(out.outputFiles[0].text).toString('base64'));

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

// ── Sweep: whole values only ────────────────────────────────────────────────
check('sweep: a name is not replaced inside a longer word',
  replaceWholeValue('Mark works in Marketing, ask Mark.', 'Mark', '[Name 1]'),
  '[Name 1] works in Marketing, ask [Name 1].');
check('sweep: possessive and punctuation still count as an edge',
  replaceWholeValue("Mark's file (Mark)", 'Mark', '[Name 1]'),
  "[Name 1]'s file ([Name 1])");
check('sweep: a number is not replaced inside a longer number',
  replaceWholeValue('call 08031234567 not +2348031234567', '8031234567', 'X'),
  'call 08031234567 not +2348031234567');
check('sweep: an email at the end of a sentence',
  replaceWholeValue('write to ada@x.com.', 'ada@x.com', '[Email 1]'),
  'write to [Email 1].');
check('sweep: Chinese names run into the next word and are still swept',
  replaceWholeValue('王伟说明天来', '王伟', '[Name 1]'),
  '[Name 1]说明天来');
check('sweep: "$&" in the replacement stays literal',
  replaceWholeValue('pay Ada', 'Ada', '$&$1'),
  'pay $&$1');

// ── Reply restore: a one-word decoy inside a longer word ───────────────────
check('restore: the decoy "Emma" is not found inside "Emmason"',
  containsReplacement('The Emmason report', 'Emma'), false);
check('restore: the decoy "Emma" is still found on its own',
  containsReplacement('Thanks, Emma!', 'Emma'), true);
check('restore: "Show real values" leaves "Emmason" alone',
  restoreWithPairs('Emma sent the Emmason report', [['Emma', 'Bola']]),
  'Bola sent the Emmason report');
check('restore: a multi-word decoy split by a line break still restores',
  restoreWithPairs('Hi John\nDoe,', [['John Doe', 'Godfrey Lebo']]),
  'Hi Godfrey Lebo,');
check('restore: labels restore next to letters ("[Name 1]s")',
  restoreWithPairs('the [Name 1]s', [['[Name 1]', 'Okafor']]),
  'the Okafors');
check('restore: [Name 1] does not clobber [Name 10]',
  restoreWithPairs('[Name 10] and [Name 1]', [['[Name 10]', 'Ten'], ['[Name 1]', 'One']]),
  'Ten and One');
check('restore: an original with "$1" goes in literally',
  restoreWithPairs('pay [Card 1]', [['[Card 1]', 'US$100']]),
  'pay US$100');

// ── Label words for rules ──────────────────────────────────────────────────
applyCustomRules([
  { id: 'dob', name: 'Date of Birth (verbal, e.g. "born on January 5, 1990")', pattern: 'x', flags: 'g', replacement: '[DOB]', enabled: true, builtIn: true },
  { id: 'acct', name: 'Bank Account Number (8–18 digits)', pattern: 'x', flags: 'g', replacement: '***', enabled: true, builtIn: true },
  { id: 'long', name: 'Internal staff reference number for payroll exports', pattern: 'x', flags: 'g', replacement: '', enabled: true, builtIn: false },
]);
check('label word: a rule set to "[DOB]" labels as DOB', labelWord('CUSTOM:dob'), 'DOB');
check('label word: an unbracketed replacement falls back to the name, brackets dropped',
  labelWord('CUSTOM:acct'), 'Bank Account Number');
check('label word: a long name is cut on a word, not mid-word',
  labelWord('CUSTOM:long'), 'Internal staff reference number');
check('label word: built-in types unchanged', [labelWord('EMAIL'), labelWord('CC')], ['Email', 'Card']);
applyCustomRules([]);

// ── Decoy type for watchlist terms ─────────────────────────────────────────
applyCustomTerms([
  { id: 't1', term: 'Godfrey Lebo', action: 'decoy', matchCase: false, wholeWord: true, enabled: true },
  { id: 't2', term: 'emory@gmail.com', action: 'decoy', matchCase: false, wholeWord: true, enabled: true },
]);
check('watchlist: a name term decoys as a NAME, not scrambled letters', aliasTypeFor('Godfrey Lebo'), 'NAME');
check('watchlist: an email term decoys as an EMAIL', aliasTypeFor('emory@gmail.com'), 'EMAIL');
applyCustomTerms([]);

// ── Watchlist CSV separators ───────────────────────────────────────────────
const semi = parseTermsFile('term;action;replacement;match_case;whole_word\r\nGodfrey Lebo;mask;;no;yes\r\n"Okafor; Chidi";redact;;no;yes\r\n');
check('csv: semicolon file (Excel in de/fr/es/pt) imports its terms',
  semi.terms.map((t) => [t.term, t.action]), [['Godfrey Lebo', 'mask'], ['Okafor; Chidi', 'redact']]);
check('csv: semicolon file has no errors', semi.errors, []);
const tabbed = parseTermsFile('term\taction\nAda Obi\tdecoy\n');
check('csv: tab-separated file imports', tabbed.terms.map((t) => [t.term, t.action]), [['Ada Obi', 'decoy']]);
const comma = parseTermsFile('term,action\n"Lebo, Godfrey",mask\n');
check('csv: comma files unchanged, quoted comma kept', comma.terms.map((t) => t.term), ['Lebo, Godfrey']);
check('csv: blank rows Excel saves as ",,,," are skipped, not errors',
  parseTermsFile('term,action\nAda Obi,mask\n,,,,\n;;;;\n').errors, []);
check('csv: an empty file reports the shared no-terms error', parseTermsFile('term,action\n').errors, [NO_TERMS_ERROR]);

if (failed) {
  console.log(`\n${failed} fixes-062 test(s) failed`);
  process.exit(1);
}
console.log('\nall fixes-062 tests passed');
