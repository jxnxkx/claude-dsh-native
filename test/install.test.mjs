import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('../scripts/install.mjs', import.meta.url));
const src = fileURLToPath(new URL('../skill/dsh-native/', import.meta.url));

function fixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-install-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const dsh = path.join(home, '.dsh');
  const cfg = path.join(dsh, 'dispatch-config.json');
  const claude = path.join(home, '.claude', 'skills', 'dsh-native');
  const codex = path.join(home, '.agents', 'skills', 'dsh-native');
  const env = { ...process.env, HOME: home, USERPROFILE: home, DSH_HOME: dsh, DS_DISPATCH_CONFIG: '' };
  function run(...args) {
    return spawnSync(process.execPath, [script, ...args], { env, cwd: home, encoding: 'utf8', windowsHide: true });
  }
  return { home, dsh, cfg, claude, codex, env, run };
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
