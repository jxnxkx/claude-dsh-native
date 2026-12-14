import test from 'node:test';
import assert from 'node:assert/strict';
import { isSessionLocked, isSessionMissing, lockHint } from '../skill/dsh-native/session-lock.mjs';

test('recognizes DSH 0.3 session write contention across headless, SDK and Web', () => {
  const message = 'session "session-a6c29d66-1c9b" is already owned by an active write handle';
  for (const error of [
    message, 'dsh: ' + message, 'session/resume: ' + message,
    'warning from another plugin\nSessionAlreadyOwnedError: ' + message,
    'SessionAlreadyOwnedError', 'session/writer-held', '{"code":"session/writer-held"}',
    'already owned by an active write handle', 'session/resume: already owned by an active write handle',
  ]) assert.equal(isSessionLocked(error), true, error);
  assert.equal(isSessionLocked(message, 'session-a6c29d66-1c9b'), true);
  assert.equal(isSessionLocked('SessionAlreadyOwnedError: ' + message, 'other'), false);
});

test('only a missing target ID permits replacement, never a missing preset, plugin or option', () => {
  for (const message of [
    'dsh: session "s" does not exist; omit --session-id to start a new session',
    'Session s not found', 'unknown session: s', 'no persisted session "s"',
  ]) {
    assert.equal(isSessionMissing(message, 's'), true, message);
    assert.equal(isSessionMissing(message, 'other'), false, message);
  }
  for (const message of [
    'unknown session config option: s', 'session "s" could not load: preset not found',
    'session plugin file does not exist', 'session "s" does not exist or cannot be inspected',
  ]) assert.equal(isSessionMissing(message, 's'), false, message);
});

test('file errors, unrelated session failures and lock lookalikes do not trigger fallback', () => {
  for (const error of [
    undefined, null, '', 'EBUSY: resource busy or locked, open "session.v4.jsonl.zstd"',
    'EACCES: permission denied, open "session.v4.jsonl.zstd"', 'database is locked',
    'session "s" is not available on a read handle', 'session "s": write ownership was lost',
    'session "s" is owned by subagent routing', 'session "s" already exists',
    'session "s" does not exist', 'session "s": write open failed and its lock release failed',
    'agent-preset/locked', 'session/agent-busy', 'SDK session is already open or opening: s',
    'file "s" is already owned by an active write handle', 'AnotherSessionAlreadyOwnedError',
    'session/writer-held-back', '/tmp/session/writer-held', 'C:\\cache\\SessionAlreadyOwnedError.txt',
  ]) assert.equal(isSessionLocked(error), false, String(error));
});

test('write-lock advice names the correct exit action, other writers and original ID', () => {
  for (const [platform, zh, en] of [
    ['win32', /系统托盘/, /system tray/], ['darwin', /⌘Q/, /⌘Q/], ['linux', /完全退出/, /quit/],
  ]) {
    const chinese = lockHint('zh', platform);
    const english = lockHint('en', platform);
    assert.match(chinese, zh);
    assert.match(english, en);
    assert.match(chinese, /DeepSeek Harness Desktop.*dsh web.*原会话 ID 重试/);
    assert.match(english, /DeepSeek Harness Desktop.*dsh web.*original session ID/);
    if (platform !== 'win32') assert.doesNotMatch(chinese + english, /系统托盘|system tray/);
  }
  assert.equal(lockHint('zh'), lockHint('zh', process.platform));
});
