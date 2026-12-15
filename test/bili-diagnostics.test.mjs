import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseBiliDiagnostics, parseBiliDiagnosticDetails, startBiliObservation } from '../skill/dsh-native/bili-diagnostics.mjs';

// Synthetic DSH session. Forms reproduced from a local mock run with the real
// 0.1.219 plugin. The model and tool callbacks have different log contexts.
const id = 'session-6292b0bd-2e16-42a2-86cf-e8f3b525d5b7';
const other = id + '-other';
const ts = '2026-12-15T15:20:22.217';
const plain = `${ts} [info] [v=0.1.219] [${id}] `;
const scoped = `${ts} [info] [sess=${id}] [v=0.1.219] [${id}] `;
const idle = 'nudge idle: usage=0% (12/792576), growth=0/22500 (ref=12, interval=50000), pendingT1=13015/50000 model=deepseek-flash, reason="max compressible 13015 < threshold 50000; growth 0 < floor 22500"';
const nudge = 'nudge INJECT T1: usage=12% (95117/792576), growth=50117/22500 (ref=45000, interval=50000), pendingT1=50101/50000 model=deepseek-flash, reason="T1 effective 50101 >= 50000, growth 50117, usage 12%"';
const applied = '[plugin] tool compress executed via plugin (routed by native, #1685) (570 chars, outcome=applied)';
const none = { observed: false, nudges: 0, applied: 0 };

test('a real idle diagnostic and a separate tool receipt are attributed to the same ID', () => {
  assert.deepEqual(parseBiliDiagnostics(scoped + idle, id), { observed: true, nudges: 0, applied: 0, nudgeIntervalTokens: 50000 });
  assert.deepEqual(parseBiliDiagnostics([scoped + idle, plain + applied].join('\r\n'), id),
    { observed: true, nudges: 0, applied: 1, nudgeIntervalTokens: 50000 });
});

test('count distinct injections across tiers, excluding pending decisions and suppressed reminders', () => {
  const text = [
    scoped + idle,
    scoped + nudge,
    scoped + nudge.replace('INJECT T1', 'INJECT T2'),
    scoped + nudge.replace('INJECT T1', 'INJECT-ESC T3'),
    scoped + nudge.replace('INJECT', 'ARMED-SUPPRESSED'),
    scoped + nudge.replace('INJECT', 'INJECT-PENDING'),
  ].join('\n');
  assert.deepEqual(parseBiliDiagnostics(text, id), { observed: true, nudges: 3, applied: 0, nudgeIntervalTokens: 50000 });
  assert.deepEqual(parseBiliDiagnosticDetails(text, id).tiers, { T1: 1, T2: 1, T3: 1 });
});

test('check both session tags exactly, including similar IDs and regex metacharacters', () => {
  const text = [
    scoped.replaceAll(id, other) + nudge,
    scoped.replace('sess=' + id, 'sess=' + other) + nudge,
    scoped.replace('[' + id + ']', '[' + other + ']') + nudge,
    scoped.replace('sess=' + id, 'sess=' + other) + applied,
    plain.replace(id, other) + applied,
    plain + nudge,
  ].join('\n');
  assert.deepEqual(parseBiliDiagnostics(text, id), none);
  assert.deepEqual(parseBiliDiagnostics(plain + applied, 'session-.*'), none);
  assert.deepEqual(parseBiliDiagnostics(plain + applied, id.toUpperCase()), none);
  assert.deepEqual(parseBiliDiagnostics(plain + applied, ''), none);
  assert.deepEqual(parseBiliDiagnostics(undefined, id), none);
});

test('ignore quotes, user input, history, other tools, truncated lines and unknown log layouts', () => {
  const untrusted = [
    applied, nudge, '> ' + plain + applied,
    JSON.stringify({ type: 'user', text: scoped + nudge }),
    plain + '[history] ' + plain + applied,
    scoped + 'session/prompt: ' + nudge,
    scoped + 'nudge INJECT T1: user text',
    scoped + '[plugin] [acp-usage] input=8 (no cache report) fold=new',
    plain + applied.replace('tool compress', 'tool decompress'),
    plain + applied.replace('tool compress', 'tool acp_status'),
    plain + applied.replace('tool compress', 'tool compress_history'),
    plain + applied.slice(0, -1), plain + applied + ' (copy)',
    scoped + nudge.slice(0, -1), scoped + nudge + ' (history)',
    plain.replace('[info]', '[debug]') + applied,
    plain.replace('0.1.219', '0.2.0') + applied,
    plain.slice(24) + applied,
  ];
  for (const line of untrusted) assert.deepEqual(parseBiliDiagnostics(line, id), none, line);
});

test('unconfirmed outcomes and pending decisions do not increase either counter', () => {
  const text = [
    plain + applied.replace('applied', 'partial'),
    plain + applied.replace('applied', 'refused'),
    plain + applied.replace('applied', 'n/a'),
    scoped + nudge.replace('INJECT', 'INJECT-PENDING'),
    scoped + nudge.replace('INJECT', 'ARMED-SUPPRESSED'),
  ].join('\n');
  assert.deepEqual(parseBiliDiagnostics(text, id), { observed: true, nudges: 0, applied: 0, nudgeIntervalTokens: 50000 });
});

test('a successful no-op has zero new blocks even though the plugin reports applied', () => {
  const noop = plain + applied.replace('applied', 'applied, reason=noop');
  assert.deepEqual(parseBiliDiagnostics(noop, id), { observed: true, nudges: 0, applied: 0 });
});

test('overlapping reads and optional context duplicates count once, a later success still counts', () => {
  const base = [scoped + nudge, plain + applied].join('\n');
  const text = [base, base, scoped + applied, plain.replace('.217', '.218') + applied].join('\r\n');
  assert.deepEqual(parseBiliDiagnostics(text, id), { observed: true, nudges: 1, applied: 2, nudgeIntervalTokens: 50000 });
});

function fixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'bili-log-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const file = path.join(home, 'plugin.log');
  const env = { HOME: home, USERPROFILE: home, ACP_LOG_FILE: file };
  return { home, file, env };
}

test('only read bytes appended after dispatch began, even with multi-byte history and a shared log', t => {
  const { file, env } = fixture(t);
  const old = '历史记录\n' + plain + applied + '\n' + scoped;
  fs.writeFileSync(file, old);
  const original = fs.readSync;
  const positions = [];
  t.mock.method(fs, 'readSync', (...args) => {
    positions.push(args[4]);
    return original(...args);
  });
  const read = startBiliObservation(Object.freeze(env));
  assert.deepEqual(positions, []);
  fs.appendFileSync(file, [nudge, scoped + idle, plain.replace(id, other) + applied, plain + applied].join('\r\n'));
  // A historical line completed in this interval and a final partial line
  // still awaiting its newline cannot be attributed to this turn.
  assert.deepEqual(read(id), { observed: true, nudges: 0, applied: 0, nudgeIntervalTokens: 50000 });
  assert.deepEqual(positions, [Buffer.byteLength(old)]);
  const next = startBiliObservation(env);
  fs.appendFileSync(file, '\n' + scoped + nudge + '\n');
  assert.deepEqual(next(id), { observed: true, nudges: 1, applied: 0, nudgeIntervalTokens: 50000 });
});

test('a new log starts at byte zero and a quiet existing log reports unknown', t => {
  const { file, env } = fixture(t);
  const read = startBiliObservation(env);
  assert.deepEqual(read(id), none);
  fs.writeFileSync(file, plain + applied + '\n');
  assert.deepEqual(read(id), { observed: true, nudges: 0, applied: 1 });
  assert.deepEqual(startBiliObservation(env)(id), none);
  assert.deepEqual(read(null), none);
});

test('skip rotated files, truncation, directories and more than 8 MiB of new data', t => {
  const { file, env } = fixture(t);
  fs.writeFileSync(file, 'old\n');
  const rotated = startBiliObservation(env);
  fs.renameSync(file, file + '.old');
  fs.writeFileSync(file, 'old\n' + plain + applied + '\n');
  assert.deepEqual(rotated(id), none);
  const truncated = startBiliObservation(env);
  fs.writeFileSync(file, plain + applied + '\n');
  assert.deepEqual(truncated(id), none);
  const oversized = startBiliObservation(env);
  fs.truncateSync(file, 8 * 1024 * 1024 + 1024);
  fs.appendFileSync(file, '\n' + plain + applied + '\n');
  assert.deepEqual(oversized(id), none);
  fs.unlinkSync(file);
  fs.mkdirSync(file);
  const directory = startBiliObservation(env);
  fs.rmdirSync(file);
  fs.writeFileSync(file, plain + applied + '\n');
  assert.deepEqual(directory(id), none);
});

test('a file that changes during the read is discarded', t => {
  const { file, env } = fixture(t);
  const read = startBiliObservation(env);
  fs.writeFileSync(file, plain + applied + '\n');
  const original = fs.readSync;
  t.mock.method(fs, 'readSync', (...args) => {
    const result = original(...args);
    fs.appendFileSync(file, 'changed\n');
    return result;
  });
  assert.deepEqual(read(id), none);
});

test('default logs respect the isolated home, deduplicate copies and honor explicit opt-out', t => {
  const { home, env } = fixture(t);
  delete env.ACP_LOG_FILE;
  env.XDG_STATE_HOME = path.join(home, 'state');
  const paths = [path.join(home, '.pi', 'acp.log'), path.join(env.XDG_STATE_HOME, 'billion-context', 'bili.log')];
  const read = startBiliObservation(env);
  const skipped = ['', 'off', 'relative.log', 'other\0file'].map(ACP_LOG_FILE => startBiliObservation({ ...env, ACP_LOG_FILE }));
  for (const log of paths) {
    fs.mkdirSync(path.dirname(log), { recursive: true });
    fs.writeFileSync(log, plain + applied + '\n');
  }
  assert.deepEqual(read(id), { observed: true, nudges: 0, applied: 1 });
  for (const skip of skipped) assert.deepEqual(skip(id), none);
});

test('without an XDG override, use the home state path unless an explicit file takes precedence', t => {
  const { home, env } = fixture(t);
  const explicit = startBiliObservation(env);
  delete env.ACP_LOG_FILE;
  const read = startBiliObservation(env);
  const dir = path.join(home, '.local', 'state', 'billion-context');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'bili.log'), scoped + nudge + '\n');
  assert.deepEqual(read(id), { observed: true, nudges: 1, applied: 0, nudgeIntervalTokens: 50000 });
  assert.deepEqual(explicit(id), none);
});

test('invalid UTF-8 in the appended range or a failed read produces no evidence', t => {
  const { file, env } = fixture(t);
  const read = startBiliObservation(env);
  fs.writeFileSync(file, Buffer.from([0xff, 10]));
  fs.appendFileSync(file, plain + applied + '\n');
  assert.deepEqual(read(id), none);
  const next = startBiliObservation(env);
  fs.appendFileSync(file, plain + applied + '\n');
  t.mock.method(fs, 'readSync', () => { throw new Error('unavailable'); });
  assert.deepEqual(next(id), none);
});

test('the interval comes from the latest matching plugin diagnostic, not a suggested setting in the body', () => {
  const data = [scoped + idle, scoped + nudge.replace('interval=50000', 'interval=25000'),
    scoped.replaceAll(id, other) + idle, plain + applied].join('\n');
  assert.equal(parseBiliDiagnostics(data, id).nudgeIntervalTokens, 25000);
});
