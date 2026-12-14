import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('../scripts/install.mjs', import.meta.url));
const src = fileURLToPath(new URL('../skill/dsh-native/', import.meta.url));

function fixture(t) {
  const home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-install 测试 & ')));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const dsh = path.join(home, '.dsh');
  const cfg = path.join(dsh, 'dispatch-config.json');
  const claude = path.join(home, '.claude', 'skills', 'dsh-native');
  const codex = path.join(home, '.agents', 'skills', 'dsh-native');
  const env = {
    SystemRoot: process.env.SystemRoot, WINDIR: process.env.WINDIR,
    HOME: home, USERPROFILE: home, LOCALAPPDATA: home, APPDATA: home, DSH_HOME: dsh,
    TMP: home, TEMP: home, TMPDIR: home,
  };
  function node(...args) {
    return spawnSync(process.execPath, args, { env, cwd: home, encoding: 'utf8', windowsHide: true, timeout: 10000 });
  }
  return { home, dsh, cfg, claude, codex, env, node, run: (...args) => node(script, ...args) };
}

function put(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

// Catch rewrites of identical data as well as added, removed or modified files.
function snapshot(dir) {
  return fs.readdirSync(dir, { recursive: true }).sort().map(name => {
    const file = path.join(dir, name);
    const stat = fs.statSync(file);
    return stat.isDirectory() ? [name] : [name, stat.mtimeMs, createHash('sha256').update(fs.readFileSync(file)).digest('hex')];
  });
}

test('the default remains Claude Code and the positional skills directory still works', (t) => {
  const { cfg, claude, codex, home, run } = fixture(t);
  assert.equal(run().status, 0);
  assert.deepEqual(fs.readdirSync(claude), fs.readdirSync(src));
  assert.deepEqual(fs.readFileSync(cfg), fs.readFileSync(path.join(src, 'dispatch-config.example.json')));
  assert.equal(fs.existsSync(codex), false);
  assert.equal(run('custom skills').status, 0);
  assert.ok(fs.existsSync(path.join(home, 'custom skills', 'dsh-native', 'SKILL.md')));
});

test('a clean dual install copies a working skill twice, creates one config and is idempotent', (t) => {
  const { home, dsh, cfg, claude, codex, node, run } = fixture(t);
  const result = run('--target', 'both');
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(fs.readdirSync(dsh), ['dispatch-config.json']);
  assert.deepEqual(fs.readFileSync(cfg), fs.readFileSync(path.join(src, 'dispatch-config.example.json')));
  assert.equal(fs.existsSync(path.join(home, '.dsh-native-backups')), false);
  for (const dest of [claude, codex]) {
    assert.deepEqual(fs.readdirSync(dest).sort(), fs.readdirSync(src).sort());
    for (const name of fs.readdirSync(src)) {
      const file = path.join(dest, name);
      assert.deepEqual(fs.readFileSync(file), fs.readFileSync(path.join(src, name)));
      fs.utimesSync(file, 1000000000, 1000000000);
    }
    const help = node(path.join(dest, 'ds-task.mjs'), '--help');
    assert.equal(help.status, 0, help.stderr);
    assert.match(help.stdout, /--session-title/);
  }
  const before = snapshot(home);
  const repeat = run('--target=both');
  assert.equal(repeat.status, 0, repeat.stderr);
  assert.deepEqual(snapshot(home), before);
});

test('upgrading older copies keeps both backups, extra files and all DSH state intact', (t) => {
  const { home, dsh, cfg, claude, codex, env, node, run } = fixture(t);
  const agent = { provider: 'deepseek-official', model: 'deepseek-flash', reasoningEffort: 'max' };
  const settings = { agent, reuseSavedCredentials: true, contextWarnTokens: 0, lang: 'en' };
  put(cfg, '\uFEFF' + JSON.stringify(settings, null, 2).replaceAll('\n', '\r\n'));
  const credentials = ['credentials', 'authorization', 'deepseek-account'];
  const patch = ['- id: agent-default-model', '  config: ' + JSON.stringify(agent),
    ...credentials.flatMap(id => ['- id: ' + id, '  disabled: false'])].join('\r\n');
  put(path.join(dsh, 'profiles/headless/cordis.patch.yml'), patch);
  put(path.join(dsh, 'profiles/desktop/package.json'), '{"dependencies":{"billion-context":"0.1.219"}}');
  put(path.join(dsh, 'profiles/sdk-preset/cordis.patch.yml'), '# keep this preset');
  const key = process.platform === 'win32' ? home.toLowerCase() : home;
  put(path.join(dsh, 'dispatch-sessions.json'), JSON.stringify({ [key]: { sessionId: 'old', runs: 52 } }));
  put(path.join(dsh, 'sessions/old/session.v4.jsonl.zstd'), Buffer.from([0x28, 0xb5, 0x2f, 0xfd]));
  put(path.join(dsh, 'storages/workspace.json'), '{"workspaceIds":["archive"]}');
  const choice = createHash('sha256').update('old').digest('hex') + '.json';
  put(path.join(dsh, 'dispatch-bili/choices', choice), '{"withBili":false}');
  env.DSH_NODE = process.execPath;
  env.DSH_BIN = path.join(home, 'unused.mjs');
  put(env.DSH_BIN, 'throw Error("a dry run must not launch a DSH task")');
  for (const [name, dest] of [['Claude', claude], ['Codex', codex]]) {
    put(path.join(dest, 'SKILL.md'), name + ' old prompt');
    put(path.join(dest, 'ds-task.mjs'), '// ' + name + ' local edits');
    put(path.join(dest, 'private/notes.md'), name + ' notes');
  }
  const before = snapshot(home);
  const preserved = snapshot(dsh);
  assert.equal(run('--target', 'both', '--dry-run').status, 0);
  assert.deepEqual(snapshot(home), before);
  const result = run('--target', 'both');
  assert.equal(result.status, 0, result.stderr);
  const root = path.join(home, '.dsh-native-backups');
  const backups = fs.readdirSync(root).map(dir => path.join(root, dir));
  assert.equal(backups.length, 2);
  for (const [name, dest] of [['Claude', claude], ['Codex', codex]]) {
    const backup = backups.find(dir => fs.readFileSync(path.join(dir, 'SKILL.md'), 'utf8') === name + ' old prompt');
    assert.ok(backup && result.stdout.includes(backup));
    assert.equal(fs.readFileSync(path.join(backup, 'ds-task.mjs'), 'utf8'), '// ' + name + ' local edits');
    assert.equal(fs.readFileSync(path.join(dest, 'private/notes.md'), 'utf8'), name + ' notes');
    const check = node(path.join(dest, 'ds-task.mjs'), '--workdir', home, '--dry-run');
    assert.equal(check.status, 0, check.stderr);
    const plan = JSON.parse(check.stdout);
    assert.deepEqual(plan.agent, agent);
    assert.equal(plan.reuseSavedCredentials, true);
    assert.equal(plan.contextWarnTokens, 0);
    assert.equal(plan.sessionId, 'old');
    assert.equal(plan.biliSource, 'session');
    assert.equal(plan.withBili, false);
  }
  assert.deepEqual(snapshot(dsh), preserved);
});

test('a conflicting second destination stops a dual upgrade before either copy changes', (t) => {
  const { home, claude, codex, run } = fixture(t);
  put(path.join(claude, 'SKILL.md'), 'original');
  fs.mkdirSync(path.join(codex, 'SKILL.md'), { recursive: true });
  const before = snapshot(home);
  const result = run('--target', 'both');
  assert.equal(result.status, 1);
  assert.match(result.stderr, /regular file/);
  assert.deepEqual(snapshot(home), before);
});

test('a config override pointing into the installed skill cannot be overwritten on upgrade', (t) => {
  const { home, claude, env, run } = fixture(t);
  env.DS_DISPATCH_CONFIG = path.join(claude, 'dispatch-config.example.json');
  put(env.DS_DISPATCH_CONFIG, '{"reuseSavedCredentials":true}');
  const before = snapshot(home);
  const result = run('--target', 'both');
  assert.equal(result.status, 1);
  assert.match(result.stderr, /dispatch config/);
  assert.deepEqual(snapshot(home), before);
});

test('a skill shared by a junction or symlink is upgraded and backed up only once', (t) => {
  const { home, claude, codex, run } = fixture(t);
  put(path.join(claude, 'SKILL.md'), 'shared custom prompt');
  fs.mkdirSync(path.dirname(codex), { recursive: true });
  fs.symlinkSync(claude, codex, process.platform === 'win32' ? 'junction' : 'dir');
  const result = run('--target', 'both');
  assert.equal(result.status, 0, result.stderr);
  const root = path.join(home, '.dsh-native-backups');
  const backups = fs.readdirSync(root);
  assert.equal(backups.length, 1);
  assert.equal(fs.readFileSync(path.join(root, backups[0], 'SKILL.md'), 'utf8'), 'shared custom prompt');
  assert.deepEqual(fs.readFileSync(path.join(codex, 'SKILL.md')), fs.readFileSync(path.join(src, 'SKILL.md')));
});

test('both targets install independently and preserve config, profile and local changes on upgrade', (t) => {
  const { home, dsh, cfg, claude, codex, run } = fixture(t);
  const patch = path.join(dsh, 'profiles', 'headless', 'cordis.patch.yml');
  fs.mkdirSync(path.dirname(patch), { recursive: true });
  fs.writeFileSync(patch, 'keep headless');
  fs.writeFileSync(cfg, '{"contextWarnTokens":0}');
  assert.equal(run('--target', 'codex').status, 0);
  assert.equal(fs.existsSync(claude), false);
  const file = path.join(codex, 'SKILL.md');
  const extra = path.join(codex, 'notes.txt');
  fs.writeFileSync(file, 'custom skill');
  fs.writeFileSync(extra, 'user notes');
  const backups = path.join(home, '.dsh-native-backups');
  const plan = run('--target', 'both', '--dry-run');
  assert.equal(plan.status, 0, plan.stderr);
  assert.ok(plan.stdout.includes(codex) && plan.stdout.includes(claude));
  assert.equal(fs.existsSync(claude) || fs.existsSync(backups), false);
  assert.equal(fs.readFileSync(file, 'utf8'), 'custom skill');
  const installed = run('--target', 'both');
  assert.equal(installed.status, 0, installed.stderr);
  const [dir] = fs.readdirSync(backups);
  const backup = path.join(backups, dir);
  assert.ok(installed.stdout.includes(backup));
  assert.equal(fs.readFileSync(path.join(backup, 'SKILL.md'), 'utf8'), 'custom skill');
  assert.equal(fs.readFileSync(extra, 'utf8'), 'user notes');
  for (const dest of [claude, codex]) {
    assert.deepEqual(fs.readFileSync(path.join(dest, 'SKILL.md')), fs.readFileSync(path.join(src, 'SKILL.md')));
  }
  assert.equal(run('--target=both').status, 0);
  assert.deepEqual(fs.readdirSync(backups), [dir]);
  assert.equal(fs.readFileSync(patch, 'utf8'), 'keep headless');
  assert.equal(fs.readFileSync(cfg, 'utf8'), '{"contextWarnTokens":0}');
});

test('help, dry-run and invalid arguments never create directories', (t) => {
  const { home, env, run } = fixture(t);
  assert.equal(run('--help').status, 0);
  assert.equal(run('--dry-run', '--target', 'both').status, 0);
  for (const args of [['--target', 'other'], ['--target', 'claude', 'custom'], ['--typo'], ['a', 'b'], ['.dsh/profiles/headless']]) {
    assert.equal(run(...args).status, 1);
  }
  env.DS_DISPATCH_CONFIG = path.join(home, '.dsh', 'profiles', 'headless', 'cordis.patch.yml');
  assert.equal(run('--target', 'both').status, 1);
  assert.deepEqual(fs.readdirSync(home), []);
});

test('a symlinked skills directory cannot direct installation into a profile', (t) => {
  const { home, dsh, cfg, run } = fixture(t);
  const profile = path.join(dsh, 'profiles', 'headless');
  fs.mkdirSync(profile, { recursive: true });
  const alias = path.join(home, 'linked skills');
  fs.symlinkSync(profile, alias, process.platform === 'win32' ? 'junction' : 'dir');
  const result = run(alias);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /DSH profile/);
  assert.deepEqual(fs.readdirSync(profile), []);
  assert.equal(fs.existsSync(cfg), false);
});
