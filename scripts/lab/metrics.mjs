import { DEFAULT_CONFIG } from '../../skill/dsh-native/ds-task.mjs';

function count(value, key) {
  if (!Number.isSafeInteger(value) || value < 0) throw new TypeError('Invalid or missing ' + key);
  return value;
}

// Summarize one arm. A null score marks an ungraded turn, not a failed recall.
export function summarize(rows) {
  if (!Array.isArray(rows) || !rows.length) throw new TypeError('Expected non-empty rows');
  const totals = { requests: 0, hit: 0, miss: 0, out: 0 };
  let peakTokens = 0, elapsedMs = 0, compress = 0, decompress = 0, correct = 0, total = 0;
  for (const row of rows) {
    for (const key of Object.keys(totals)) totals[key] = count(totals[key] + count(row?.[key], key), key);
    peakTokens = Math.max(peakTokens, count(row.lastPromptTokens, 'lastPromptTokens'));
    if (!Number.isFinite(row.elapsedMs) || row.elapsedMs < 0) throw new TypeError('Invalid or missing elapsedMs');
    elapsedMs += row.elapsedMs;
    if (!Array.isArray(row.tools)) throw new TypeError('Invalid or missing tools');
    for (const name of row.tools) {
      if (typeof name !== 'string' || !name.trim()) throw new TypeError('Invalid tool name');
      if (name === 'compress') compress++;
      if (name === 'decompress') decompress++;
    }
    if (row.score === null) continue;
    const hits = count(row.score?.correct, 'score.correct');
    const size = count(row.score?.total, 'score.total');
    if (!size || hits > size) throw new RangeError('Invalid score');
    correct = count(correct + hits, 'correct');
    total = count(total + size, 'total');
  }
  const { hit, miss, out } = totals;
  const input = count(hit + miss, 'input');
  const hitPct = input ? Math.round(10000 * hit / input) / 100 : null;
  // Prices are in CNY per million tokens. Round only the full arm's cost.
  const cost = p => Math.round(hit * p.cacheHit + miss * p.cacheMiss + out * p.output) / 1e6;
  const { offPeak, peak } = DEFAULT_CONFIG.pricing;
  return {
    turns: rows.length, ...totals, input, hitPct, peakTokens, elapsedMs, compress, decompress,
    correct: total ? correct : null, total: total || null, offPeakCNY: cost(offPeak), peakCNY: cost(peak),
  };
}
