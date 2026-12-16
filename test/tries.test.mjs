// Free tries of the Pro features (0.7.1): 5 free uses, then one every 24 h.
// Run: node test/tries.test.mjs

import { build } from 'esbuild';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const dir = path.dirname(fileURLToPath(import.meta.url));
const out = await build({
  stdin: { contents: `export * from './src/tries.ts';`, resolveDir: path.join(dir, '..'), loader: 'ts' },
  bundle: true,
  format: 'esm',
  platform: 'node',
  write: false,
});
const t = await import('data:text/javascript;base64,' + Buffer.from(out.outputFiles[0].text).toString('base64'));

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

const H = 3_600_000;
const T0 = Date.UTC(2026, 11, 15, 9, 0, 0);

// ── A fresh install ─────────────────────────────────────────────────────────
{
  const v = t.tryViewOf(undefined, 'decoy', T0);
  check('fresh: 5 free uses, ready, no wait', v, { welcomeLeft: 5, ready: true, nextAt: null, since: null });
  check('fresh: all four features', Object.keys(t.tryViewsOf(undefined, T0)), ['decoy', 'watchlist', 'rules', 'files']);
  check('constants', [t.WELCOME_TRIES, t.TRY_EVERY_MS, t.TRIES_STORAGE_KEY], [5, 24 * H, 'proTries']);
}

// ── The five welcome uses, then the daily one ───────────────────────────────
{
  let state;
  const kinds = [];
  for (let i = 0; i < 5; i++) {
    const r = t.takeTry(state, 'decoy', T0 + i * 1000);
    kinds.push(r?.kind);
    state = r?.state;
  }
  check('welcome: five uses granted as welcome', kinds, ['welcome', 'welcome', 'welcome', 'welcome', 'welcome']);
  check('welcome: none left after five', t.tryViewOf(state, 'decoy', T0 + 5000).welcomeLeft, 0);
  const after5 = t.tryViewOf(state, 'decoy', T0 + 5000);
  check('wait: the 6th is not ready right after the 5th', after5.ready, false);
  check('wait: counted from the last use, not the first', after5.nextAt, T0 + 4000 + 24 * H);
  check('wait: refused while waiting', t.takeTry(state, 'decoy', T0 + 5000), null);
  check('other features are untouched', t.tryViewOf(state, 'files', T0 + 5000).welcomeLeft, 5);

  const due = T0 + 4000 + 24 * H;
  check('daily: still waiting a second before', t.tryViewOf(state, 'decoy', due - 1000).ready, false);
  check('daily: ready at 24 h', t.tryViewOf(state, 'decoy', due).ready, true);
  const daily = t.takeTry(state, 'decoy', due);
  check('daily: granted as daily', daily?.kind, 'daily');
  check('daily: next one 24 h after this use', t.tryViewOf(daily.state, 'decoy', due + 1).nextAt, due + 24 * H);
  check('daily: one only', t.takeTry(daily.state, 'decoy', due + 60_000), null);
  check('daily: welcome count stays at 0 left', t.tryViewOf(daily.state, 'decoy', due + 1).welcomeLeft, 0);
}

// ── Countdown helpers ──────────────────────────────────────────────────────
{
  const state = { files: { used: 5, last: T0 } };
  const v = t.tryViewOf(state, 'files', T0 + 6 * H);
  check('wait: since is the last use', v.since, T0);
  check('waitLeft: three quarters of the wait ahead', t.waitLeft(v, T0 + 6 * H), 0.75);
  check('waitLeft: ready reads as nothing left', t.waitLeft(t.tryViewOf(undefined, 'files', T0), T0), 0);
  check('waitLeft: never above 1', t.waitLeft(v, T0 - H), 1);
  check('formatDuration: hours and minutes', t.formatDuration(14 * H + 5 * 60_000 + 8_200, 'en'), '14h 5m');
  check('formatDuration: last hour shows seconds, rounded up', t.formatDuration(59 * 60_000 + 11_200, 'en'), '59m 12s');
  check('formatDuration: under a minute', t.formatDuration(4_100, 'en'), '5s');
  check('formatDuration: never negative', t.formatDuration(-5, 'en'), '0s');
  check('formatDuration: other languages', t.formatDuration(2 * H + 60_000, 'fr'), '2h 1min');
  check('formatDuration: bad language falls back', t.formatDuration(H, 'not a language!'), '1h 0m');
  const noon = new Date(2026, 11, 15, 12, 0).getTime();
  check('dayOffset: later today', t.dayOffset(new Date(2026, 11, 15, 23, 59).getTime(), noon), 0);
  check('dayOffset: tomorrow', t.dayOffset(new Date(2026, 11, 16, 0, 1).getTime(), noon), 1);
  check('dayOffset: across a month end', t.dayOffset(new Date(2027, 0, 1, 9).getTime(), new Date(2026, 11, 31, 22).getTime()), 1);
  check('nextReadyAt: soonest wait', t.nextReadyAt(t.tryViewsOf({ files: { used: 5, last: T0 }, rules: { used: 5, last: T0 - H } }, T0)), T0 - H + 24 * H);
  check('nextReadyAt: null when nothing waits', t.nextReadyAt(t.tryViewsOf(undefined, T0)), null);
}

// ── Storage can hold anything ──────────────────────────────────────────────
{
  check('junk state reads as fresh', t.tryViewOf('nonsense', 'decoy', T0).welcomeLeft, 5);
  check('negative used is clamped', t.recordOf({ decoy: { used: -3, last: T0 } }, 'decoy'), { used: 0, last: T0 });
  check('huge used is clamped to 5', t.recordOf({ decoy: { used: 1e9, last: T0 } }, 'decoy'), { used: 5, last: T0 });
  check('NaN/Infinity last is dropped', t.recordOf({ decoy: { used: 5, last: Infinity } }, 'decoy'), { used: 5, last: null });
  check('used 5 with no last is ready (nothing to count from)', t.tryViewOf({ decoy: { used: 5, last: null } }, 'decoy', T0).ready, true);
  check('unknown feature is not a Pro feature', [t.isProFeature('decoy'), t.isProFeature('admin'), t.isProFeature(1)], [true, false, false]);
  const r = t.takeTry({ decoy: { used: 2, last: 1 }, extra: 'x' }, 'rules', T0);
  check('take drops unknown keys, keeps the others', Object.keys(r.state).sort(), ['decoy', 'files', 'rules', 'watchlist']);
}

// ── A clock set back ───────────────────────────────────────────────────────
{
  // The last use is stamped in the "future" (the clock was moved back since).
  // Counting from then would lock the feature until real time catches up, so
  // it reads as ready, and stays ready as the (wrong) clock runs on.
  const state = { decoy: { used: 5, last: T0 + 365 * 24 * H } };
  check('clock back: ready now', t.tryViewOf(state, 'decoy', T0).ready, true);
  check('clock back: still ready a day later', t.tryViewOf(state, 'decoy', T0 + 25 * H).ready, true);
  const taken = t.takeTry(state, 'decoy', T0);
  check('clock back: the use is daily', taken?.kind, 'daily');
  check('clock back: then the normal 24 h wait', t.tryViewOf(taken.state, 'decoy', T0 + H).nextAt, T0 + 24 * H);
  check('clock back: ready again after 24 h', t.tryViewOf(taken.state, 'decoy', T0 + 24 * H).ready, true);
}

if (failed) {
  console.log(`\n❌ ${failed} tries check(s) failed`);
  process.exit(1);
}
console.log('\n✅ all tries checks passed');
