import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DEFAULT_CONFIG as cfg, loadConfig } from '../skill/dsh-native/ds-task.mjs';
import { appendRecord, dispatchRecord, formatStats, sessionStats, summarizeUsage } from '../skill/dsh-native/session-stats.mjs';

const at = Date.parse('2026-12-15T03:59:55Z'); // 11:59:55 in Shanghai
const sample = (turn, hit, miss, out = 10) => ({ turn, hit, miss, out, at });
const history = (...requests) => ({ found: true, complete: true, turns: requests.at(-1)?.turn ?? 0, requests });
const nudge = { observed: true, nudges: 1, applied: 0 };
function fixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'stats-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const id = 'session-secret-fixture';
  const requests = [];
  const append = (rows, diagnostics = nudge, tools = []) => {
    const before = history(...requests);
    requests.push(...rows);
    const record = dispatchRecord({ before, after: history(...requests), profile: 'headless', plugin: 'desktop-overlay',
      toolCalls: tools.map(tool => ({ tool, args: 'never-store-private-args' })), diagnostics });
    appendRecord(id, { ...record, text: 'never-store-private-text' }, home);
    return record;
  };
  const stats = (options = {}) => sessionStats(id, { ...cfg, ...options }, home, history(...requests));
  const file = () => {
    const dir = path.join(home, 'dispatch-stats');
    const [hash] = fs.readdirSync(dir);
    assert.match(hash, /^[a-f0-9]{64}\.jsonl$/);
    return path.join(dir, hash);
  };
  return { append, stats, file, requests, home };
}

test('session totals use weighted cache hits and each request time, even within one turn', () => {
  const h = history(sample(1, 900, 0), { ...sample(1, 0, 100), at: at + 10000 });
  const u = summarizeUsage(h, cfg.pricing);
  assert.equal(u.hitPct, 90);
  assert.deepEqual(u.rates, { peak: 1, offPeak: 1, unknown: 0 });
  assert.equal(u.peakPromptTokens, 900);
  assert.equal(u.lastPromptTokens, 100);
  assert.equal(u.requests, 2);
  assert.equal(u.input, 1000);
  assert.ok(Math.abs(u.costCNY - (36 + 80 + 100 + 40) / 1e6) < 1e-12);
});

test('old sessions without timing use a range, absent receipts stay unknown', t => {
  const f = fixture(t);
  f.requests.push({ ...sample(40, 240000, 1000), at: null });
  const { usage, monitor } = f.stats();
  assert.equal(usage.costCNY, null);
  assert.deepEqual(usage.costRangeCNY, [0.00584, 0.01168]);
  assert.equal(monitor.dispatches, 0);
  assert.equal(monitor.confirmedFolds, null);
  assert.equal(monitor.nudges, null);
  assert.equal(monitor.latest, null);
  assert.equal(fs.existsSync(path.join(f.home, 'dispatch-stats')), false);
});

test('two consecutive nudged dispatches warn without forcing action, confirmed fold clears streak', t => {
  const f = fixture(t);
  f.append([sample(1, 98, 2)], { ...nudge, nudges: 2 });
  assert.deepEqual(f.stats().warnings, []);
  f.append([sample(2, 51, 49)], nudge, ['compress']);
  const view = f.stats();
  assert.deepEqual(view.warnings, ['nudges-without-fold', 'cache-drop']);
  assert.equal(view.monitor.cacheDropPoints, 47);
  assert.equal(view.monitor.nudges, 3);
  assert.equal(view.monitor.compressAttempts, 1);
  assert.equal(view.monitor.confirmedFolds, 0);
  assert.match(formatStats(view, 'zh').join('\n'), /连续 2 轮.*\n.*47 个百分点/);
  assert.match(formatStats(view, 'en').join('\n'), /2 consecutive turns.*\n.*47 percentage points/);
  assert.deepEqual(f.stats({ biliNudgeWarnTurns: 0, cacheDropWarnPoints: 0 }).warnings, []);
  assert.deepEqual(f.stats({ biliNudgeWarnTurns: 3, cacheDropWarnPoints: 48 }).warnings, []);
  f.append([sample(3, 180000, 22000), sample(3, 100, 49000)], { ...nudge, applied: 1 }, ['compress','decompress']);
  const next = f.stats();
  assert.deepEqual(next.warnings, []);
  assert.equal(next.monitor.compressAttempts, 2);
  assert.equal(next.monitor.decompressAttempts, 1);
  assert.equal(next.monitor.confirmedFolds, 1);
  assert.deepEqual(next.monitor.lastFold, { turn: 3, firstPromptTokens: 202000, lastPromptTokens: 49100 });
  assert.match(formatStats(next, 'zh').join('\n'), /202000 → 49100/);
  const text = fs.readFileSync(f.file(), 'utf8');
  assert.equal(text.trim().split('\n').length, 3);
  assert.doesNotMatch(text, /secret-fixture|private/);
});

test('gaps, damaged entries, missing observation and external turns break warning streaks', t => {
  const f = fixture(t);
  f.append([sample(1, 100, 1)]);
  fs.appendFileSync(f.file(), '{"invalid":');
  f.append([sample(2, 5, 50)]);
  assert.equal(f.stats().monitor.damagedRecords, 1);
  assert.deepEqual(f.stats().warnings, []);
  f.append([sample(3, 5, 50)], { observed: false, nudges: 0, applied: 0 }, ['compress']);
  assert.equal(f.stats().monitor.latest.applied, null);
  assert.equal(f.stats().monitor.consecutiveNudgedTurns, 0);
  f.requests.push(sample(4, 98, 2));
  f.append([sample(5, 10, 90)]);
  assert.deepEqual(f.stats().warnings, []);
  f.append([sample(6, 10, 90)]);
  assert.deepEqual(f.stats().warnings, ['nudges-without-fold']);
  f.requests.push(sample(7, 98, 2));
  assert.deepEqual(f.stats().warnings, []);
  f.append([sample(8, 1, 100)]);
  assert.deepEqual(f.stats().warnings, []);
});

test('a cache ratio drop with less uncached work does not warn, one request cannot show a before/after', t => {
  const f = fixture(t);
  f.append([sample(1, 10000, 200)]);
  f.append([sample(2, 0, 80)], { ...nudge, applied: 1 }, ['compress']);
  assert.deepEqual(f.stats().warnings, []);
  assert.equal(f.stats().monitor.lastFold.lastPromptTokens, null);
});

test('avoid attributing old usage, history rewrites or multiple concurrent turns to one dispatch', () => {
  const a = sample(1, 10, 90), b = sample(2, 90, 10);
  const delta = (before, after) => dispatchRecord({ before, after, profile: 'sdk-preset', toolCalls: [] });
  assert.equal(delta(null, history(a)).turn, 1);
  assert.equal(delta(history(a), history(a,b)).turn, 2);
  for (const prior of [null, history(), history(b), { ...history(a), complete: false }, history({ ...a, miss: 2 })]) {
    assert.equal(delta(prior, history(a,b)).requests, null);
  }
  assert.equal(delta(history(a), history(a)).requests, null);
});

test('reject invalid warning thresholds before dispatch', t => {
  const file = path.join(fixture(t).home, 'dispatch-config.json');
  for (const [key, value] of [['biliNudgeWarnTurns', -1], ['biliNudgeWarnTurns', 1.5],
    ['cacheDropWarnPoints', 101], ['cacheDropWarnPoints', '20']]) {
    fs.writeFileSync(file, JSON.stringify({ [key]: value }));
    assert.throws(() => loadConfig(file), new RegExp(key));
  }
});

test('legacy timestamps do not block verified new deltas', () => {
  const old = { ...sample(1, 5, 0), at: null };
  const incomplete = (...rows) => ({ ...history(...rows), complete: false, onlyMissingTime: true });
  const r = dispatchRecord({ before: incomplete(old), after: incomplete(old, sample(2, 1, 90)),
    profile: 'headless', toolCalls: [] });
  assert.equal(r.turn, 2);
  assert.equal(r.requests, 1);
  assert.equal(r.miss, 90);
});

test('never append counters through a hard link into another file', t => {
  const f = fixture(t);
  f.append([sample(1, 80, 20)]);
  const file = f.file();
  const original = fs.readFileSync(file, 'utf8');
  fs.linkSync(file, path.join(f.home, 'separate-file'));
  assert.throws(() => f.append([sample(2, 20, 80)]), /Invalid dispatch-stats file/);
  assert.equal(fs.readFileSync(file, 'utf8'), original);
});

test('requested preset and reported interval are independent, with explicit missing and mismatch warnings', t => {
  const { home } = fixture(t);
  const after = history(sample(1, 200, 40));
  for (const [measured, warning] of [[null, 'bili-preset-unverified'], [475000, 'bili-preset-mismatch'], [400000, null]]) {
    const id = String(measured);
    const record = dispatchRecord({ before: null, after, profile: 'sdk-preset', plugin: 'listed',
      biliPreset: '400k', toolCalls: [], diagnostics: measured ? { ...nudge, nudgeIntervalTokens: measured } : undefined });
    appendRecord(id, record, home);
    const view = sessionStats(id, cfg, home, after);
    assert.equal(view.monitor.latest.biliPreset, '400k');
    assert.equal(view.monitor.latest.nudgeIntervalTokens, measured);
    assert.deepEqual(view.warnings, warning ? [warning] : []);
    if (warning) {
      for (const lang of ['en', 'zh']) assert.match(formatStats(view, lang).at(-1), /400k/);
    }
    assert.throws(() => appendRecord(id, { ...record, biliPreset: 'private' }, home), /Invalid session counters/);
  }
});
