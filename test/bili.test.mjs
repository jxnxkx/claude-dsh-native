import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { buildBiliOverlay } from '../skill/dsh-native/bili.mjs';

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
