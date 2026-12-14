import test from 'node:test';
import assert from 'node:assert/strict';
import { summarize } from '../scripts/lab/metrics.mjs';

const row = {
  arm: 'B', turn: 1, requests: 2, hit: 1000, miss: 200, out: 100, lastPromptTokens: 1100,
  elapsedMs: 100, tools: ['compress', 'read', 'compress'], score: null,
};

test('weights cache reads by input, counts exact calls and prices the whole arm', () => {
  const next = { ...row, turn: 2, requests: 1, hit: 5, miss: 45, out: 20, lastPromptTokens: 50,
    elapsedMs: 200, tools: ['decompress', 'compression'], score: { correct: 2, total: 3 } };
  assert.deepEqual(summarize([row, next]), {
    turns: 2, requests: 3, hit: 1005, miss: 245, out: 120, input: 1250, hitPct: 80.4,
    peakTokens: 1100, elapsedMs: 300, compress: 2, decompress: 1, correct: 2, total: 3,
    offPeakCNY: 0.000745, peakCNY: 0.00149,
  });
  const tiny = { ...row, hit: 12, miss: 0, out: 0, lastPromptTokens: 12 };
  assert.equal(summarize([tiny, tiny, tiny]).offPeakCNY, 0.000001);
  assert.equal(summarize([row]).hitPct, 83.33);
});

test('distinguishes unknown ratios and scores from measured zero', () => {
  const empty = summarize([{ ...row, hit: 0, miss: 0, lastPromptTokens: 0 }]);
  assert.equal(empty.hitPct, null);
  assert.equal(empty.correct, null);
  assert.equal(empty.total, null);
  const failed = { ...row, hit: 0, score: { correct: 0, total: 2 } };
  const measured = summarize([failed, failed]);
  assert.equal(measured.hitPct, 0);
  assert.equal(measured.correct, 0);
  assert.equal(measured.total, 4);
});

test('rejects missing, invalid and overflowing measurements', () => {
  for (const rows of [null, [], [null], [row, { ...row, hit: Number.MAX_SAFE_INTEGER }]]) {
    assert.throws(() => summarize(rows));
  }
  for (const patch of [
    { hit: null }, { miss: undefined }, { requests: -1 }, { out: 3.5 }, { elapsedMs: Infinity },
    { lastPromptTokens: '10' }, { score: undefined }, { score: { correct: 2, total: 1 } },
    { score: { correct: 0, total: 0 } }, { tools: undefined }, { tools: [null] },
  ]) assert.throws(() => summarize([{ ...row, ...patch }]));
});
