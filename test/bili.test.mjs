import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';
import { biliConfig, buildBiliOverlay, resolveBiliChoice, saveBiliChoice } from '../skill/dsh-native/bili.mjs';

const templates = {
  desktop: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app'],
  headless: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-headless'],
  'sdk-preset': ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-sdk-app', '@deepseek-ai/dsh-sdk-preset'],
};

function fixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh bili #中文 '));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const runtime = { kind: 'desktop', version: '0.3.0-rc.2', env: { ELECTRON_RUN_AS_NODE: '1' } };
  const overlay = (overrides = {}) => buildBiliOverlay({ home, profile: 'headless', runtime, env: {}, ...overrides });
  function write(rel, data) {
    const full = path.join(home, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, typeof data === 'string' ? data : JSON.stringify(data));
    return full;
  }
  function profile(name, status) {
    const dir = `profiles/${name}`;
    const bundles = [...templates[name]];
    const dependencies = {};
    if (status === 'enabled') bundles.push('billion-context');
    if (status) dependencies['billion-context'] = '0.1.219';
    write(`${dir}/package.json`, { dependencies, dsh: { profile: { bundles } } });
    if (!status) return;
    const pkg = `${dir}/node_modules/billion-context`;
    write(`${pkg}/package.json`, {
      name: 'billion-context', version: '0.1.219', dsh: { bundle: { patch: './dsh.bundle.patch.yml' } },
      exports: { '.': './dist/agent/dsh-native.js', './dsh-compaction-gate': './dist/agent/dsh-compaction-gate.js' },
    });
    write(`${pkg}/dsh.bundle.patch.yml`, '- insert:\n    - id: bili-native\n    - id: bili-compaction-gate\n');
    for (const file of ['index.js', 'agent/dsh-native.js', 'agent/dsh-compaction-gate.js']) {
      write(`${pkg}/dist/${file}`, 'throw new Error("plugin code should never execute during a check")');
    }
    return path.join(home, pkg);
  }
  return { home, overlay, write, profile };
}

test('session choices are independent, survive a default change and reject corrupt metadata', (t) => {
  const { home } = fixture(t);
  saveBiliChoice(home, 'A', true);
  const dir = path.join(home, 'dispatch-bili', 'choices');
  const file = path.join(dir, fs.readdirSync(dir)[0]);
  saveBiliChoice(home, 'a', false);
  assert.equal(resolveBiliChoice(home, 'A', undefined, false).withBili, true);
  assert.equal(resolveBiliChoice(home, 'a', undefined, true).withBili, false);
  fs.writeFileSync(file, '{"withBili":"false"}');
  assert.throws(() => resolveBiliChoice(home, 'A', undefined, false), /--with-bili or --no-bili-overlay/);
  assert.equal(resolveBiliChoice(home, 'A', true, false).biliSource, 'flag');
  saveBiliChoice(home, 'A', false);
  assert.equal(resolveBiliChoice(home, 'A', undefined, true).withBili, false);
  assert.equal(fs.readdirSync(dir).length, 2);
});

test('fallback rebuilds the Bili patch and environment for the new ID and leaves the old choice alone', (t) => {
  const { home, profile, write } = fixture(t);
  profile('desktop', 'enabled');
  write('package.json', { name: '@deepseek-ai/dsh', version: '0.3.0-rc.2' });
  const bin = write('lib/bin.mjs', `import fs from 'node:fs';
    const args = process.argv;
    const patch = fs.readFileSync(args[args.indexOf('--patch') + 1], 'utf8');
    const dir = process.env.BILI_SESSIONS_DIR || null;
    const send = e => console.log(JSON.stringify(e));
    fs.appendFileSync('calls', JSON.stringify({ patch, dir }) + '\\n');
    if (args.includes('--session-id')) {
      send({ type: 'error', message: process.env.REASON });
      process.exitCode = 1;
    } else {
      send({ type: 'session', sessionId: 'fresh' });
      send({ type: 'status', phase: 'turn_start' });
      send({ type: 'status', phase: 'turn_end', reason: { kind: 'completed' } });
      send({ type: 'final', sessionId: 'fresh', text: 'ok' });
    }`);
  const cli = fileURLToPath(new URL('../skill/dsh-native/ds-task.mjs', import.meta.url));
  const key = process.platform === 'win32' ? home.toLowerCase() : home;
  const config = write('dispatch-config.json', { reuseSavedCredentials: true, attachToWorkspaces: false });
  const reg = write('dispatch-sessions.json', { [key]: { sessionId: 'old' } });
  saveBiliChoice(home, 'old', true);
  for (const reason of ['session "old" is already owned by an active write handle', 'session old does not exist']) {
    const env = { ...process.env, HOME: home, USERPROFILE: home, DSH_HOME: home, DSH_BIN: bin,
      DSH_NODE: process.execPath, DS_DISPATCH_CONFIG: config, REASON: reason };
    for (const key of Object.keys(env)) if (/^(BILI_|BILLION_CONTEXT_)/i.test(key)) delete env[key];
    const r = spawnSync(process.execPath, [cli, '--workdir', home, '--task', 'continue'], {
      cwd: home, env, encoding: 'utf8', windowsHide: true, timeout: 10000,
    });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    const [resume, fresh] = fs.readFileSync(path.join(home, 'calls'), 'utf8').trim().split('\n').slice(-2).map(JSON.parse);
    assert.match(resume.patch, /bili-native/);
    assert.equal(resume.dir, path.join(home, 'dispatch-bili', 'headless', 'sessions'));
    assert.doesNotMatch(fresh.patch, /bili-native/);
    assert.equal(fresh.dir, null);
    for (const id of ['credentials', 'authorization', 'deepseek-account', 'max']) assert.ok(fresh.patch.includes(id));
    assert.equal(JSON.parse(fs.readFileSync(reg))[key].sessionId, reason.includes('owned') ? 'old' : 'fresh');
    assert.equal(resolveBiliChoice(home, 'old', undefined, false).withBili, true);
    assert.equal(resolveBiliChoice(home, 'fresh', undefined, true).withBili, false);
  }
});

test('headless emits two quoted file URLs and only its own compaction policy', (t) => {
  const { home, overlay, profile, write } = fixture(t);
  const plugin = profile('desktop', 'enabled');
  profile('headless');
  const layer = write('profiles/headless/cordis.patch.yml', '# bili-native\n- id: agent-default-model\n  config: {model: custom}\n');
  const before = fs.readFileSync(layer, 'utf8');
  const result = overlay();
  for (const entry of ['dsh-native', 'dsh-compaction-gate']) {
    assert.ok(result.includes(JSON.stringify(pathToFileURL(path.join(plugin, `dist/agent/${entry}.js`)).href)));
  }
  assert.match(result, /- id: compaction-basic\n  config:\n    auto: false\n- id: command-compact\n  disabled: true\n$/);
  assert.doesNotMatch(result, /skill|preset-|llm-deepseek|agent-default-model|retryPolicy|!!js/);
  assert.equal(fs.readFileSync(layer, 'utf8'), before);
  assert.equal(fs.existsSync(path.join(home, 'profiles/headless/node_modules')), false);
});

test('sdk-preset gates all 0.3.0-rc.2 child presets including chat, with no duplicate host services', (t) => {
  const { home, overlay, profile } = fixture(t);
  profile('desktop', 'enabled');
  const result = overlay({ profile: 'sdk-preset' });
  for (const id of ['standard', 'ptc', 'minimal', 'cordis', 'chat']) {
    assert.ok(result.includes(`- id: preset-${id}\n  inject: [biliBasicCompactionPolicy]`));
  }
  assert.doesNotMatch(result, /id: (compaction-basic|command-compact|skill|tool-skill)|config:|disabled:/);
  assert.equal(fs.existsSync(path.join(home, 'profiles/sdk-preset')), false);
});

test('a complete target bundle takes precedence, while a broken one never falls through', (t) => {
  const { profile, overlay } = fixture(t);
  const pkg = profile('headless', 'enabled');
  assert.equal(overlay(), '');
  profile('desktop', 'enabled');
  fs.unlinkSync(path.join(pkg, 'dist/agent/dsh-compaction-gate.js'));
  assert.throws(overlay, /incomplete headless/);
});

test('missing, disabled, unregistered, or conflicting bundles are rejected', (t) => {
  const { profile, overlay, write } = fixture(t);
  assert.throws(overlay, /manifest/);
  profile('desktop');
  assert.throws(overlay, /install and enable/);
  profile('desktop', 'disabled');
  assert.throws(overlay, /disabled or unregistered/);
  profile('desktop', 'enabled');
  profile('headless', 'disabled');
  assert.throws(overlay, /disabled or unregistered/);
  write('profiles/headless/package.json', { dsh: { profile: { bundles: ['other', 'billion-context', 'billion-context'] } } });
  assert.throws(overlay, /duplicate/);
  write('profiles/sdk-preset/package.json', { dsh: { profile: { bundles: ['other'] } } });
  assert.throws(() => overlay({ profile: 'sdk-preset' }), /custom or conflicting/);
});

test('do not override user settings or expose config contents in diagnostics', (t) => {
  const { profile, overlay, write } = fixture(t);
  profile('desktop', 'enabled');
  for (const [name, body] of [
    ['cordis.patch.yml', '- id: compaction-basic\n  config: {auto: true}'],
    ['profiles/headless/cordis.patch.yml', '- id: command-compact\n  disabled: false'],
    ['profiles/desktop/cordis.patch.yml', '- id: bili-native\n  disabled: true'],
    ['profiles/sdk-preset/cordis.patch.yml', '- id: preset-standard\n  inject: [other]'],
  ]) {
    const f = write(name, body + '\n# private value');
    assert.throws(() => overlay({ profile: name.includes('sdk-preset') ? 'sdk-preset' : 'headless' }),
      (error) => /conflicting or disabled/.test(error.message) && !error.message.includes('private value'));
    fs.unlinkSync(f);
  }
});

test('fail closed on unsupported profile, runtime, package layout and routing switches', (t) => {
  const { profile, overlay, write } = fixture(t);
  profile('desktop', 'enabled');
  assert.throws(() => overlay({ profile: '../desktop' }), /expected headless/);
  assert.throws(() => overlay({ runtime: { kind: 'npm', version: '0.2.1-rc.3' } }), /0.3.0-rc.2/);
  for (const key of ['BILLION_CONTEXT_PLUGIN', 'BILI_NATIVE_DSH', 'BILI_PROVIDER_REWRITES', 'BILLION_CONTEXT_PROXY', 'BILLION_CONTEXT_ATTACH']) {
    assert.throws(() => overlay({ env: { [key]: '0' } }), new RegExp(key));
  }
  assert.throws(() => overlay({ env: { BILI_NATIVE_ATTACH_EXTERNAL: '1' } }), /BILI_NATIVE_ATTACH_EXTERNAL/);
  write('profiles/desktop/node_modules/billion-context/dsh.bundle.patch.yml',
    '- insert:\n    - id: bili-native\n      disabled: true\n    - id: bili-compaction-gate\n');
  assert.throws(overlay, /disabled entry/);
  write('profiles/desktop/node_modules/billion-context/package.json', {
    name: 'billion-context', version: '0.1.219', exports: { '.': './some-other-script.js' },
  });
  assert.throws(overlay, /unsupported billion-context/);
});

test('a redirected plugin directory cannot substitute a different local package', (t) => {
  const { profile, overlay, home } = fixture(t);
  const pkg = profile('desktop', 'enabled');
  const elsewhere = path.join(home, 'other');
  fs.renameSync(pkg, elsewhere);
  fs.symlinkSync(elsewhere, pkg, process.platform === 'win32' ? 'junction' : 'dir');
  assert.throws(overlay, /escapes the desktop plugin directory/);
});

test('optional Bili file is passed only for active plugins and never overrides the caller', t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'bili-config-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const file = path.join(home, '独立设置.json');
  assert.deepEqual(biliConfig('not-listed', file, {}), { source: 'inactive' });
  assert.deepEqual(biliConfig('listed', file, { BILI_CONFIG_FILE: 'explicit-path' }), { source: 'environment' });
  assert.deepEqual(biliConfig('listed', null, {}), { source: 'plugin-default' });
  assert.throws(() => biliConfig('listed', 'not-an-absolute-path', {}), /absolute/);
  assert.throws(() => biliConfig('listed', file, {}), /readable JSON/);
  for (const value of ['null', '[]', '{"compress":{"nudgeGrowthTokens":0}}', 'private text']) {
    fs.writeFileSync(file, value);
    assert.throws(() => biliConfig('desktop-overlay', file, {}), e => /biliConfigFile/.test(e.message) && !e.message.includes(value));
  }
  const value = '{"compress":{"nudgeGrowthTokens":25000}}';
  fs.writeFileSync(file, value);
  assert.deepEqual(biliConfig('desktop-overlay', file, {}), { source: 'config', file });
  assert.equal(fs.readFileSync(file, 'utf8'), value);
});
