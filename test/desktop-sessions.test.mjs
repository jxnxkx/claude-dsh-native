import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { zstdCompressSync } from 'node:zlib';
import { listDesktopSessions, resolveDesktopSession } from '../skill/dsh-native/desktop-sessions.mjs';

function fixture(t) {
  const home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-titles-')));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const folder = (name) => {
    const dir = path.join(home, name);
    fs.mkdirSync(dir);
    return dir;
  };
  const project = folder('项目 A');
  const other = folder('other');
  const storage = folder('storages');
  const cache = path.join(storage, 'session_projcache', 'sessions');
  fs.mkdirSync(cache, { recursive: true });
  const workspace = (sessionIds) => fs.writeFileSync(path.join(storage, 'workspace.json'),
    '\uFEFF' + JSON.stringify({ tables: { workspaces: { w: { title: 'Folder', path: project, sessionIds } } } }));
  const write = (id, cwd, title, rows = {}) => fs.writeFileSync(path.join(cache, id + '.json'), JSON.stringify({
    version: 7, record: {
      identity: { cwd }, rows: { title: { val: title }, titleInput: { val: 'private message' }, ...rows },
    },
  }));
  const log = (id, header, events, compressed = false, name = 'session.v4.jsonl') => {
    const dir = path.join(home, 'sessions', 'project', id);
    fs.mkdirSync(dir, { recursive: true });
    const lines = [{ type: 'session', id, cwd: project, ...header }, ...events].map((e) => JSON.stringify(e) + '\n');
    if (compressed) fs.writeFileSync(path.join(dir, name + '.zstd'), Buffer.concat(lines.map((s) => zstdCompressSync(s))));
    else fs.writeFileSync(path.join(dir, name), lines.join(''));
  };
  return { home, project, other, workspace, write, log };
}

test('indexes grouped and ungrouped sessions without exposing prompt text or treating a folder name as a title', (t) => {
  const { home, project, other, workspace, write } = fixture(t);
  workspace(['session-grouped', 'session-no-cache']);
  write('session-grouped', undefined, '项目讨论');
  write('session-alone', other, undefined, { titleSnapshot: { val: { title: '其他任务' } } });
  write('child', project, '项目讨论', { subagent: { val: { identity: {} } } });
  assert.equal(resolveDesktopSession({ home, title: '项目讨论' }).workDir, project);
  assert.equal(resolveDesktopSession({ home, title: '其他任务' }).workDir, other);
  assert.equal(resolveDesktopSession({ home, id: 'session-no-cache' }).workDir, project);
  assert.deepEqual(listDesktopSessions({ home, workDir: project }).map((s) => s.sessionId), ['session-grouped', 'session-no-cache']);
  assert.doesNotMatch(JSON.stringify(listDesktopSessions({ home })), /private message|child/);
  for (const title of ['项目', 'Folder', 'private message']) {
    assert.throws(() => resolveDesktopSession({ home, title }), /No exact/);
  }
});

test('duplicate titles require an ID or a unique workspace', (t) => {
  const { home, project, other, write } = fixture(t);
  write('session-1', project, 'Title');
  write('session-2', other, 'Title');
  assert.throws(() => resolveDesktopSession({ home, title: 'Title' }), /Multiple.*session-1.*session-2/s);
  assert.equal(resolveDesktopSession({ home, title: 'Title', workDir: project }).sessionId, 'session-1');
  write('session-3', project, 'Title');
  assert.throws(() => resolveDesktopSession({ home, title: 'Title', workDir: project }), /Multiple/);
  assert.equal(resolveDesktopSession({ home, id: 'session-3' }).workDir, project);
  assert.throws(() => resolveDesktopSession({ home, id: 'session-3', workDir: other }), /another directory/);
});

test('checks only the selected log and applies latest title and preset events from zstd frames', (t) => {
  const { home, project, other, write, workspace, log } = fixture(t);
  workspace(['session-preset']);
  write('session-preset', other, 'Title', { agentPreset: { val: 'old' } });
  write('session-unrelated', other, 'Unrelated');
  log('session-unrelated', { id: 'conflict' }, []);
  log('session-preset', { cwd: other, agentPreset: 'initial' }, [
    { type: 'session/title', data: { title: 'Old' } },
    { type: 'agent-preset/selected', data: { agentPreset: 'standard' } },
    { type: 'session/title', data: { title: 'Title' } },
    { type: 'assistant/message', data: { type: 'session/title', title: 'Fake' } },
  ], true);
  const result = resolveDesktopSession({ home, title: 'Title' });
  assert.equal(result.workDir, other);
  assert.notEqual(result.workDir, project);
  assert.equal(result.agentPreset, 'standard');
  assert.equal(result.title, 'Title');
  assert.throws(() => resolveDesktopSession({ home, title: 'Unrelated' }), /mismatch/);
  write('session-preset', other, 'Old');
  assert.throws(() => resolveDesktopSession({ home, title: 'Old' }), /changed/);
});

test('resume rejects a torn or corrupt zstd frame instead of trusting superseded permissions', t => {
  const { home, project, log, write } = fixture(t);
  const id = 'session-torn';
  write(id, project, 'Title', { sandboxMode: { val: 'danger-full-access' } });
  log(id, {}, [{ type: 'sandbox/mode', data: { mode: 'read-only' } }], true);
  const file = path.join(home, 'sessions', 'project', id, 'session.v4.jsonl.zstd');
  const prefix = fs.readFileSync(file);
  const latest = zstdCompressSync(JSON.stringify({ type: 'sandbox/mode', data: { mode: 'danger-full-access' } }) + '\n');
  for (const tail of [latest.subarray(0, -1), Buffer.concat([Buffer.from('bad'), latest])]) {
    fs.writeFileSync(file, Buffer.concat([prefix, tail]));
    assert.throws(() => resolveDesktopSession({ home, id }), /Cannot resume safely/);
    assert.throws(() => resolveDesktopSession({ home, title: 'Title' }), /Cannot resume safely/);
  }
  fs.writeFileSync(file, Buffer.concat([prefix, latest]));
  assert.equal(resolveDesktopSession({ home, id }).sandbox, 'danger-full-access');
});

test('explicit ID recovers header metadata without a projection and rejects subagents', (t) => {
  const { home, project, other, log, write } = fixture(t);
  log('legacy', { agentPreset: 'standard' }, [], false, 'session.jsonl');
  assert.equal(resolveDesktopSession({ home, id: 'legacy' }).agentPreset, 'standard');
  log('legacy', { cwd: other }, [], false, 'session.v10.jsonl');
  log('legacy', { cwd: project }, [], false, 'session.v9.jsonl');
  assert.equal(resolveDesktopSession({ home, id: 'legacy' }).workDir, other);
  log('child', { origin: 'subagent' }, []);
  assert.throws(() => resolveDesktopSession({ home, id: 'child' }), /subagent/);
  write('child-cache', project, 'test', { subagent: { val: { identity: {} } } });
  assert.throws(() => resolveDesktopSession({ home, id: 'child-cache' }), /subagent/);
});

test('invalid selectors fail before lookup and explicit ID with workdir may use a non-JSONL backend', (t) => {
  const { home, project } = fixture(t);
  for (const opts of [{}, { title: ' ' }, { title: 'x', id: 'y' }, { id: '../x' }, { id: 'a/b' }, { id: '--help' }]) {
    assert.throws(() => resolveDesktopSession({ home, ...opts }), /exactly one/);
  }
  assert.throws(() => resolveDesktopSession({ home, id: 'missing' }), /--workdir/);
  assert.equal(resolveDesktopSession({ home, id: 'remote', workDir: project }).workDir, project);
});

test('explicit workdir can supplement sparse metadata but never replaces a missing header cwd', (t) => {
  const { home, project, write, log } = fixture(t);
  write('sparse', undefined, 'sparse');
  const options = { home, id: 'sparse', workDir: project };
  assert.equal(resolveDesktopSession(options).workDir, project);
  log('sparse', { cwd: undefined }, []);
  assert.throws(() => resolveDesktopSession(options), /no recorded working directory/);
});

test('a preset session can move to a new directory and keep a saved sandbox', t => {
  const { home, project, other, log, write } = fixture(t);
  write('session-moved', project, 'Moved', {
    workingDirectory: { val: other }, agentPreset: { val: 'standard' },
  });
  log('session-moved', { agentPreset: 'standard' }, [
    { type: 'session/title', data: { title: 'Moved' } },
    { type: 'workspace-root/change', data: { cwd: other } },
    { type: 'sandbox/mode', data: { mode: 'read-only' } },
  ]);
  const result = resolveDesktopSession({ home, title: 'Moved', workDir: other });
  assert.equal(result.workDir, other);
  assert.equal(result.sandbox, 'read-only');
  assert.throws(() => resolveDesktopSession({ home, id: 'session-moved', workDir: project }), /another directory/);
});

test('a custom log root can leave only the saved sandbox projections for both profiles', t => {
  const { home, project, write } = fixture(t);
  const mode = 'danger-full-access';
  const permissions = { val: { preset: mode, sandbox: mode, approval: 'never', seeded: false } };
  const sandboxMode = { val: mode };
  write('desktop', project, 'Desktop', { agentPreset: { val: 'standard' }, permissions, sandboxMode });
  write('headless', project, 'Headless', { sandboxMode });
  write('partial', project, 'Partial', { permissions });
  assert.equal(resolveDesktopSession({ home, title: 'Desktop' }).sandbox, mode);
  assert.equal(resolveDesktopSession({ home, id: 'headless' }).sandbox, mode);
  assert.equal(resolveDesktopSession({ home, id: 'partial' }).sandbox, mode);
});

test('conflicting or malformed permissions remain unknown until a valid log event resolves them', t => {
  const { home, project, write, log } = fixture(t);
  const id = 'disputed';
  const sandbox = () => resolveDesktopSession({ home, id }).sandbox;
  write(id, project, 'Title', { permissions: { val: { preset: 'read-only' } } });
  assert.equal(sandbox(), undefined);
  write(id, project, 'Title', { sandboxMode: { val: 'custom' } });
  assert.equal(sandbox(), undefined);
  write(id, project, 'Title', {
    permissions: { val: { sandbox: 'read-only' } }, sandboxMode: { val: 'danger-full-access' },
  });
  assert.equal(sandbox(), undefined);
  write(id, project, 'Title', { sandboxMode: { val: 'read-only' } });
  log(id, {}, []);
  assert.equal(sandbox(), 'read-only');
  const event = mode => ({ type: 'sandbox/mode', data: { mode } });
  log(id, {}, [event('workspace-write'), event('danger-full-access')], true);
  assert.equal(sandbox(), 'danger-full-access');
  log(id, {}, [event('read-only'), event('unknown-future-mode')], true);
  assert.equal(sandbox(), undefined);
});
