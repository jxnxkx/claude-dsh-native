import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { grade, workload } from '../scripts/lab/tasks.mjs';

test('short and long workloads test revised fields with two disjoint blind quizzes', () => {
  const small = workload('replicate', 3);
  const long = workload('replicate', 3, 32);
  assert.equal(small.length, 9);
  assert.equal(long.length, 41);
  assert.deepEqual(small.slice(0, 7), long.slice(0, 7));
  assert.deepEqual(small.slice(-2), long.slice(-2));
  const [q1, q2] = long.slice(-2);
  const expected = { ...q1.answers, ...q2.answers };
  assert.equal(Object.keys(expected).length, 10);
  assert.ok(long[3].prompt.includes('revision=' + expected.revision));
  assert.ok(!long[0].prompt.includes(expected.revision));
  for (const [k, v] of Object.entries(expected)) {
    assert.ok(small.slice(0, 7).some(t => t.prompt.includes(k + '=' + v)));
    assert.ok(long.slice(7).every(t => !t.prompt.includes(v)));
  }
  assert.notEqual(workload('other', 3).at(-2).answers.revision, expected.revision);
});

test('scores exact values per field and marks malformed replies as misses', () => {
  const truth = { code: 'R07', id: 'AA' };
  assert.equal(grade('', null), null);
  assert.equal(grade('{"code":"R07","id":"AA"}', truth).correct, 2);
  assert.deepEqual(grade('{"code":"r07","id":"AA"}', truth).missed, ['code']);
  assert.deepEqual(grade('R07 AA', truth), { correct: 0, total: 2, missed: ['code','id'], validJSON: false });
});

test('live experiment will not run without explicit opt-in', () => {
  const file = fileURLToPath(new URL('../scripts/lab/run.mjs', import.meta.url));
  for (const args of [[], ['--arm', 'bili', '--trial', 'dry', '--output', 'must-not-write.jsonl'],
    ['--live', '--arm', 'early', '--trial', 'bad', '--followups', '2000', '--output', 'must-not-write.jsonl']]) {
    const run = spawnSync(process.execPath, [file, ...args], { encoding: 'utf8', windowsHide: true, timeout: 5000,
      env: { SystemRoot: process.env.SystemRoot, WINDIR: process.env.WINDIR } });
    assert.equal(run.status, 2);
    assert.match(run.stderr, /Billable/);
  }
});
