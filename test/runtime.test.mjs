import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { nodeSupportsDsh, resolveRuntime, runtimeVersion } from '../skill/dsh-native/runtime.mjs';

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh runtime '));
  const keys = ['DSH_BIN', 'DSH_NODE', 'PATH'];
  const saved = keys.map((k) => [k, process.env[k]]);
  t.after(() => {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    fs.rmSync(root, { recursive: true, force: true });
  });

  function file(name, contents = '') {
    const target = path.join(root, name);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, contents);
    return target;
  }

  // Only fixture launchers are visible to PATH. The dummy Electron executable
  // is never run: the version probe is supplied by each Desktop test.
  delete process.env.DSH_BIN;
  process.env.DSH_NODE = process.execPath;
  process.env.PATH = root;
  file('dsh');
  const bin = file('node_modules/@deepseek-ai/dsh/lib/bin.js');
  const manifest = file('node_modules/@deepseek-ai/dsh/package.json',
    JSON.stringify({ name: '@deepseek-ai/dsh', version: '0.2.1-rc.3' }));
  const command = file('DeepSeek Harness.exe');
  const archive = file('resources/app.asar');
  const shim = file('resources/runtime/cli/bin/dsh.cmd');
  const cfg = { desktop: { path: command } };
  return { root, file, cfg, command, archive, shim, bin, manifest };
}

test('auto prefers a working Desktop CLI, with the same fixed arguments as dsh.cmd', (t) => {
  const { command, cfg, archive } = fixture(t);
  const desktop = resolveRuntime(cfg, undefined, { platform: 'win32', probe: () => '0.3.0-rc.2' });
  assert.deepEqual(desktop, {
    kind: 'desktop', command, env: { ELECTRON_RUN_AS_NODE: '1' }, version: '0.3.0-rc.2',
    args: ['--expose-internals', path.join(archive, 'dsh/node_modules/@deepseek-ai/dsh-desktop-host/lib/cli.js')],
  });
});

test('auto falls back to npm when the bundled entry fails, explicit desktop reports failure', (t) => {
  const { cfg, bin, shim } = fixture(t);
  const opts = { platform: 'win32', probe: () => undefined };
  assert.deepEqual(resolveRuntime(cfg, 'auto', opts), {
    kind: 'npm', command: process.execPath, args: [bin], env: {}, version: '0.2.1-rc.3',
  });
  assert.throws(() => resolveRuntime(cfg, 'desktop', opts), /Desktop CLI unavailable/);
  fs.unlinkSync(shim);
  assert.equal(resolveRuntime(cfg, 'auto', { ...opts, probe: () => assert.fail('missing launcher') }).kind, 'npm');
});

test('CLI overrides config, auto honors an explicit DSH_BIN and never executes a .cmd as JS', (t) => {
  const { cfg, bin, shim, root } = fixture(t);
  const neverProbe = { platform: 'win32', probe: () => assert.fail('npm expected') };
  cfg.runtime = 'npm';
  assert.equal(resolveRuntime(cfg, undefined, neverProbe).kind, 'npm');
  process.env.DSH_BIN = bin;
  assert.equal(resolveRuntime(cfg, 'auto', neverProbe).kind, 'npm');
  assert.equal(resolveRuntime(cfg, 'desktop', { platform: 'win32', probe: () => '0.3.0' }).kind, 'desktop');
  process.env.DSH_BIN = shim;
  assert.throws(() => resolveRuntime(cfg, 'auto', neverProbe), /JavaScript entry/);
  process.env.DSH_BIN = path.join(root, 'missing.js');
  assert.throws(() => resolveRuntime(cfg, 'auto', neverProbe), /DSH_BIN points to a missing file/);
  assert.throws(() => resolveRuntime(cfg, 'invalid'), /Invalid runtime/);
});

test('macOS requires the bundled executable, CLI launcher, archive and successful version check', (t) => {
  const { root, file } = fixture(t);
  const cfg = { desktop: { path: path.join(root, 'DeepSeek Harness.app') }, runtime: 'desktop' };
  const opts = { platform: 'darwin', probe: () => '0.3.0' };
  const executable = file('DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness');
  file('DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh');
  assert.throws(() => resolveRuntime(cfg, undefined, opts), /Desktop CLI unavailable/);
  const asar = file('DeepSeek Harness.app/Contents/Resources/app.asar');
  const rt = resolveRuntime(cfg, undefined, opts);
  assert.equal(rt.command, executable);
  assert.equal(rt.args[1], path.join(asar, 'dsh/node_modules/@deepseek-ai/dsh-desktop-host/lib/cli.js'));
});

test('Node engine ranges match dsh 0.3.0-rc.2 including patch-level cutoffs', () => {
  const engines = '^24.22.3 || >=26.13.1';
  for (const v of ['v24.22.3', '24.23.0', '26.13.1', '27.0.0']) assert.ok(nodeSupportsDsh(v, engines), v);
  for (const v of ['22.19.0', '24.15.0', '24.22.2', '25.8.7', '26.13.0', '26.13.1-rc.1', 'invalid']) {
    assert.equal(nodeSupportsDsh(v, engines), false, v);
  }
  assert.ok(nodeSupportsDsh('22.19.0'));
});

test('the npm manifest controls compatible Node selection, including explicit paths', (t) => {
  const { cfg, manifest } = fixture(t);
  fs.writeFileSync(manifest, JSON.stringify({ name: '@deepseek-ai/dsh', engines: { node: '>=999.0.0' } }));
  assert.throws(() => resolveRuntime(cfg, 'npm'), /Required Node >=999.0.0/);
});

test('runtime version probe is restricted to --version with no stdin, never a headless task', (t) => {
  const { file } = fixture(t);
  const wrapper = file('cli.mjs', `
    import fs from 'node:fs';
    if (JSON.stringify(process.argv.slice(2)) !== '["--version"]' ||
        process.env.TEST_PROBE !== 'yes' || fs.readFileSync(0, 'utf8') !== '') process.exit(1);
    console.log('0.3.0-rc.2');
  `);
  const rt = { command: process.execPath, args: [wrapper], env: { TEST_PROBE: 'yes' } };
  assert.equal(runtimeVersion(rt), '0.3.0-rc.2');
  assert.equal(runtimeVersion({ ...rt, env: {} }), undefined);
});
