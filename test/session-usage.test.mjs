import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';
import { decompressFrames, findLog, sessionHistory } from '../skill/dsh-native/session-usage.mjs';

const id = 'session-example';
const header = { type: 'session', id, version: 4 };
const time = 1797319442067;
const usage = { inputTokens: 12, cacheReadTokens: 5, cacheWriteTokens: 3, outputTokens: 5 };
const sample = { hit: 5, miss: 15, out: 5, at: time, turn: 1 };
const message = (data = {}) => ({ type: 'assistant/message', time, data: { turn: 1, step: 1, usage, ...data } });
const lines = (...events) => events.map(e => JSON.stringify(e) + '\n').join('');

function fixture(t, ext = '') {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'usage-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const dir = path.join(home, 'sessions', 'project', id);
  fs.mkdirSync(dir, { recursive: true });
  const log = path.join(dir, 'session.v4.jsonl' + ext);
  return { home, log, read(bytes) {
    if (bytes !== undefined) fs.writeFileSync(log, bytes);
    return sessionHistory(id, home);
  } };
}

test('DSH 0.3 has per-step completions, 1-based turns and no public message text', t => {
  const { read } = fixture(t);
  const result = read(lines(header, { type: 'turn/start', data: { turn: 1 } },
    { type: 'user/message', data: { text: 'private', usage } },
    message({ text: 'private' }), message({ step: 2, usage: { inputTokens: 14, outputTokens: 0 } }),
    { type: 'turn/end', data: { turn: 1 } }, { type: 'session/end-seed' },
    { type: 'turn/start', data: { turn: 2 } }, { ...message({ turn: 2 }), time: time + 1 },
    { type: 'turn/end', data: { turn: 2 } }));
  assert.deepEqual(result, { found: true, complete: true, turns: 2, requests: [
    sample, { hit: 0, miss: 14, out: 0, at: time, turn: 1 }, { ...sample, at: time + 1, turn: 2 },
  ] });
});

test('use the final attempt usage, replace repeated settlements and retain actual retries', t => {
  const chunk = outputTokens => ({ type: 'chunk', chunk: { type: 'usage', usage: { ...usage, outputTokens } } });
  const attempt = { type: 'assistant/attempt', time, data: { turn: 1, step: 1, stream: [chunk(1), chunk(2)] } };
  const { read } = fixture(t);
  assert.deepEqual(read(lines(header, attempt, message())).requests, [sample]);
  assert.deepEqual(read(lines(header, attempt, { type: 'llm/retry-started' }, message())).requests,
    [{ ...sample, out: 2 }, sample]);
});

test('concatenated zstd frames may split a UTF-8 character, missing checksum makes a torn tail',
  { skip: !zlib.zstdCompressSync }, t => {
    const { read } = fixture(t, '.zstd');
    const source = Buffer.from(lines({ ...header, title: '测试' }, message()));
    const split = source.indexOf('测') + 1;
    const whole = Buffer.concat([zlib.zstdCompressSync(source.subarray(0, split)), zlib.zstdCompressSync(source.subarray(split))]);
    assert.equal(decompressFrames(whole), source.toString());
    const before = read(whole);
    assert.deepEqual(before, { found: true, complete: true, turns: 1, requests: [sample] });
    const next = zlib.zstdCompressSync(lines(message({ turn: 2 })), { params: { [zlib.constants.ZSTD_c_checksumFlag]: 1 } });
    assert.equal(read(Buffer.concat([whole, next])).turns, 2);
    for (const cut of [2, 7, next.length - 1]) {
      const torn = Buffer.concat([whole, next.subarray(0, cut)]);
      assert.equal(decompressFrames(torn), source.toString());
      assert.throws(() => decompressFrames(torn, { requireComplete: true }), /Cannot resume/);
      assert.deepEqual(read(torn), { ...before, complete: false });
    }
    const partial = zlib.zstdCompressSync(lines(message({ usage: { inputTokens: 1 } })));
    assert.equal(read(Buffer.concat([partial, next.subarray(0, 5)])).partialPromptTokens, undefined);
  });

test('missing or invalid token counters never represent free requests', t => {
  const { read } = fixture(t);
  for (const bad of [null, {}, { inputTokens: 1 }, { ...usage, inputTokens: -1 }, { ...usage, outputTokens: '5' },
    { ...usage, cacheReadTokens: null }, { ...usage, cacheWriteTokens: 2.5 }, { ...usage, outputTokens: 2 ** 53 }]) {
    const history = read(lines(header, message(), message({ turn: 2, usage: bad })));
    assert.equal(history.complete, false);
    assert.equal(history.turns, 2);
    assert.deepEqual(history.requests, [sample]);
  }
});

test('partial JSON, an open turn or a sequence gap invalidate a report without losing known usage', t => {
  const { read } = fixture(t);
  for (const text of [lines(header, message()) + '{"type":', lines(header, { type: 'turn/start', data: { turn: 1 } }, message()),
    lines(header, { type: 'session/title', seq: 0 }, { ...message(), seq: 2 })]) {
    assert.deepEqual(read(text), { found: true, complete: false, turns: 1, requests: [sample] });
  }
  assert.deepEqual(read(lines(header, { type: 'assistant/message', data: { usage } })),
    { found: true, complete: false, turns: null, requests: [{ ...sample, at: null, turn: null }] });
});

test('only missing completion times leave usable turn and token attribution', t => {
  const { read } = fixture(t);
  const untimed = { ...message(), time: undefined };
  assert.deepEqual(read(lines(header, untimed, message({ turn: 2 }))), {
    found: true, complete: false, onlyMissingTime: true, turns: 2,
    requests: [{ ...sample, at: null }, { ...sample, turn: 2 }],
  });
  for (const text of [lines(header, untimed) + '{', lines(header, untimed, message({ usage: {} })),
    lines(header, { ...untimed, time: -1 }), lines(header, untimed, { type: 'turn/start', data: { turn: 2 } })]) {
    assert.equal(read(text).onlyMissingTime, undefined);
  }
});

test('legacy input-only messages can report current context without adding a billable request', t => {
  const { read } = fixture(t);
  const legacy = { type: 'assistant/message', data: { usage: { inputTokens: 240000 } } };
  assert.deepEqual(read(JSON.stringify(legacy)), {
    found: true, complete: false, turns: null, requests: [], partialPromptTokens: 240000,
  });
  const partial = message({ step: 2, usage: { ...usage, outputTokens: undefined } });
  const end = { type: 'turn/end', data: { turn: 1 } };
  assert.deepEqual(read(lines(header, message(), partial, end)), {
    found: true, complete: false, turns: 1, requests: [sample], partialPromptTokens: 20,
  });
  for (const text of [lines(legacy) + '{', lines(legacy, message()), lines(legacy, { type: 'request/header' }),
    lines(legacy, message({ usage: null })), lines(message({ usage: { inputTokens: 2, cacheReadTokens: -1 } })),
    lines(message({ usage: { ...usage, outputTokens: null } })), lines({ ...legacy, type: 'assistant/attempt' })]) {
    assert.equal(read(text).partialPromptTokens, undefined);
  }
});

test('missing, unreadable, and new sessions differ', t => {
  const { read, log } = fixture(t);
  assert.deepEqual(read(), { found: false, complete: false, turns: null, requests: [] });
  assert.deepEqual(read(lines(header)), { found: true, complete: true, turns: 0, requests: [] });
  const readFileSync = fs.readFileSync;
  t.mock.method(fs, 'readFileSync', (file, ...args) => {
    if (file === log) throw new Error('read denied');
    return readFileSync(file, ...args);
  });
  assert.deepEqual(read(), { found: true, complete: false, turns: null, requests: [] });
});

test('legacy CLI reads newest log and reports partial committed usage', t => {
  const { home, log } = fixture(t);
  fs.writeFileSync(log, lines(header, message(), message({ step: 2, usage: { inputTokens: 240000 } })));
  fs.writeFileSync(path.join(path.dirname(log), 'session.jsonl'), lines(header));
  assert.equal(findLog(path.join(home, 'sessions'), id), log);
  const script = fileURLToPath(new URL('../skill/dsh-native/session-usage.mjs', import.meta.url));
  const output = execFileSync(process.execPath, [script, id], { encoding: 'utf8', windowsHide: true,
    env: { ...process.env, DSH_HOME: home } });
  assert.deepEqual(JSON.parse(output), { found: true, requests: 2, inputTokens: 240012, outputTokens: 5,
    cacheReadTokens: 5, cacheWriteTokens: 3, lastPromptTokens: 240000 });
});
