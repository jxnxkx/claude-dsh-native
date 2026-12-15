import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { checkResults } from '../scripts/lab/check-results.mjs';
import { estimateCost } from '../skill/dsh-native/pricing.mjs';

const csv = readFileSync(new URL('../scripts/lab/results/2026-12-15.csv', import.meta.url), 'utf8')
  .replaceAll('\r\n', '\n').trimEnd();
const lines = csv.split('\n');
const fields = lines[0].split(',');

// Mutate only an in-memory copy of the published observations.
function change(prefix, patch) {
  const copy = lines.slice();
  const i = copy.findIndex(line => line.startsWith(prefix + ','));
  assert.ok(i > 0);
  const row = copy[i].split(',');
  for (const [key, value] of Object.entries(patch)) {
    assert.ok(fields.includes(key));
    row[fields.indexOf(key)] = value;
  }
  copy[i] = row.join(',');
  return copy.join('\n');
}

test('replays all nine archived sessions with two five-field quizzes per session', () => {
  const result = checkResults(csv);
  assert.deepEqual(checkResults(lines.join('\r\n') + '\r\n'), result);
  assert.deepEqual(result.totals, {
    turns: 177, requests: 185, input: 27898449, output: 29419, correct: 90, questions: 90,
    nudgesT1: 15, compress: 8, applied: 8, decompress: 0, offPeakCNY: 2.903037,
  });
  assert.equal(result.sessions.length, 9);
  for (const s of result.sessions) {
    assert.equal(s.turns, s.run === 'r2' ? 41 : 9);
    assert.equal(s.correct, 10);
    assert.equal(s.questions, 10);
  }
});

test('counts T1 reminders, tool calls and confirmed folds separately', () => {
  const { sessions } = checkResults(csv);
  const counts = sessions.map(s => [s.nudgesT1, s.compress, s.applied]);
  assert.deepEqual(counts, [
    [0, 0, 0], [1, 1, 1], [1, 4, 4],
    [0, 0, 0], [4, 0, 0], [3, 2, 2],
    [0, 0, 0], [1, 1, 1], [5, 0, 0],
  ]);
  assert.throws(() => checkResults(change('r2,bili,5', { applied: 1 })), /without compress/);
  assert.throws(() => checkResults(change('r1,bili,5', { applied: 0 })), /unexpected applied/);
  assert.throws(() => checkResults(change('r1,bili,5', { compress_attempts: 2 })), /unexpected compress/);
  assert.throws(() => checkResults(change('r2,bili,5', { nudge_T1: 0 })), /unexpected nudgesT1/);
  assert.throws(() => checkResults(change('r3,early,8', { decompress: 1 })), /unexpected decompress/);
});

test('only the two blind quizzes carry scores, including after 32 follow-ups', () => {
  for (const [prefix, patch] of [
    ['r1,native,7', { correct: 5, questions: 5 }],
    ['r2,bili,39', { correct: 0, questions: 0 }],
    ['r2,bili,40', { correct: '', questions: '' }],
    ['r2,early,41', { correct: 4, missed: 'revision' }],
    ['r3,early,9', { missed: 'owner' }],
  ]) assert.throws(() => checkResults(change(prefix, patch)), /quiz score/);
});

test('prices all requests and rounds each row and each aggregate independently', () => {
  const { sessions, totals } = checkResults(csv);
  assert.equal(sessions[0].offPeakCNY, 0.231990);
  const roundedRows = lines.slice(1).reduce((sum, line) => sum + Number(line.split(',').at(-1)), 0);
  assert.equal(roundedRows.toFixed(6), '2.903043');
  assert.equal(totals.offPeakCNY, 2.903037);
  assert.throws(() => checkResults(change('r1,bili,5', { offpeak_cny: '0.096421' })), /offpeak_cny/);
  assert.throws(() => checkResults(change('r1,bili,5', { output: 704, offpeak_cny: '0.096426' })), /offPeakCNY/);
});

test('the dispatch estimator reproduces each recorded off-peak price and the full cost', () => {
  // The CSV records the tariff, not per-request timestamps. Force that historical tariff.
  const pricing = { timeZone: 'Asia/Shanghai', peakDays: [],
    offPeak: { cacheHit: 0.02, cacheMiss: 1, output: 4 } };
  const date = new Date('2026-12-15T00:00:00+08:00');
  let total = 0;
  for (const line of lines.slice(1)) {
    const cells = line.split(',');
    const [hit, miss, out] = cells.slice(5, 8).map(Number);
    const cost = estimateCost({ hit, miss, out }, date, pricing).total;
    assert.equal(cost.toFixed(6), cells.at(-1), cells.slice(0, 3).join('/'));
    total += cost;
  }
  assert.equal(total.toFixed(6), checkResults(csv).totals.offPeakCNY.toFixed(6));
});

test('rejects missing, duplicated, malformed or silently edited observations', () => {
  assert.throws(() => checkResults(lines.slice(0, -1).join('\n')), /177 turns/);
  assert.throws(() => checkResults(csv.replace('arm,turn', 'arm,index')), /header/);
  assert.throws(() => checkResults(csv.replace(lines[2], lines[1])), /Expected r1\/native turn 2/);
  assert.throws(() => checkResults(change('r2,early,1', { client: 'codex' })), /client/);
  for (const value of ['', '-1', '0.1', '1e2', '9007199254740992']) {
    assert.throws(() => checkResults(change('r1,native,1', { nudge_T1: value })), /invalid nudge_T1/);
  }
  assert.throws(() => checkResults(change('r1,native,1', { last_prompt: 35010 })), /usage/);
  assert.throws(() => checkResults(change('r1,native,1', { requests: 2 })), /totals/);
  assert.throws(() => checkResults(change('r1,native,1', { elapsed_ms: 5484 })), /checksum/);
});

test('RC acceptance: replay weighted hits and cost at every one of 59 monitored turns', () => {
  const data = readFileSync(new URL('../scripts/lab/results/2026-12-15-rc1.csv', import.meta.url), 'utf8');
  const [header, ...raw] = data.trim().split(/\r?\n/);
  const keys = header.split(',');
  const rows = raw.map(line => Object.fromEntries(line.split(',').map((v, i) => [keys[i], v])));
  assert.equal(rows.length, 59);
  for (const [arm, length, interval, folds, requests] of [
    ['native', 41, '', 0, 41], ['bili', 9, '50000', 1, 10], ['early', 9, '25000', 3, 12],
  ]) {
    const session = rows.filter(row => row.arm === arm);
    assert.equal(session.length, length);
    let hit = 0, miss = 0, out = 0, applied = 0, count = 0;
    for (const [i, r] of session.entries()) {
      assert.equal(+r.turn, i + 1);
      assert.equal(r.client, i % 2 ? 'codex' : 'claude');
      assert.equal(r.nudge_interval, interval);
      assert.equal(r.questions, i >= length - 2 ? '5' : '');
      assert.equal(r.correct, r.questions);
      assert.equal(+r.applied, +r.compress_calls);
      applied += +r.applied;
      count += +r.requests;
      hit += +r.cache_hit;
      miss += +r.cache_miss;
      out += +r.output;
      assert.equal(+r.cumulative_hit_pct, Math.round(10000 * hit / (hit + miss)) / 100);
      assert.equal(+r.cumulative_cny, (4 * hit + 200 * miss + 800 * out) / 1e8);
    }
    assert.equal(applied, folds);
    assert.equal(count, requests);
  }
});
