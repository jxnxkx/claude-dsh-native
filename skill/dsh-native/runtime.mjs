// A launcher describes the program, fixed argv prefix and environment additions.
// The caller appends the same headless flags and writes the task to stdin for both.
import fs from 'node:fs';
import path from 'node:path';
import { execSync, spawnSync } from 'node:child_process';
import { desktopSettings, isAppBundle } from './desktop-status.mjs';

const BIN_REL = path.join('@deepseek-ai', 'dsh', 'lib', 'bin.js');
const isFile = (file) => fs.statSync(file, { throwIfNoEntry: false })?.isFile();
const probeOptions = { encoding: 'utf8', windowsHide: true, timeout: 10000, stdio: ['ignore', 'pipe', 'pipe'] };

export function findDshBin() {
  if (process.env.DSH_BIN) {
    const bin = path.resolve(process.env.DSH_BIN);
    if (!isFile(bin)) throw new Error(`DSH_BIN points to a missing file: ${bin}`);
    if (/\.(cmd|bat|ps1|exe)$/i.test(bin)) throw new Error('DSH_BIN must be a JavaScript entry such as lib/bin.js. Use --runtime desktop for the bundled CLI.');
    return bin;
  }
  const names = process.platform === 'win32' ? ['dsh.cmd', 'dsh.ps1', 'dsh'] : ['dsh'];
  for (const dir of (process.env.PATH || '').split(path.delimiter).filter(Boolean)) {
    for (const name of names) {
      const shim = path.join(dir, name);
      if (!isFile(shim)) continue;
      const real = fs.realpathSync(shim);
      if (real.endsWith('.js')) return real;
      // npm prefix layouts: <prefix>/dsh.cmd (Windows) and <prefix>/bin/dsh (Unix).
      for (const c of [path.join(dir, 'node_modules', BIN_REL), path.join(dir, '..', 'lib', 'node_modules', BIN_REL)]) {
        if (isFile(c)) return path.resolve(c);
      }
    }
  }
  try {
    const root = execSync('npm root -g', probeOptions).trim();
    const c = path.join(root, BIN_REL);
    if (root && isFile(c)) return path.resolve(c);
  } catch { }
  throw new Error('dsh not found. Install @deepseek-ai/dsh with npm, set DSH_BIN to its lib/bin.js or configure desktop.path.');
}

// Older dsh releases had no engines field. New packages declare their supported
// Node lines, e.g. ^24.22.3 || >=26.13.1 for dsh 0.3.0-rc.2.
export function nodeSupportsDsh(version, engines) {
  const match = /^v?(\d+)\.(\d+)\.(\d+)$/.exec(version);
  if (!match) return false;
  const [major, minor, patch] = match.slice(1).map(Number);
  if (!engines) return major > 22 || (major === 22 && minor >= 19);
  return engines.split('||').some((clause) => {
    const minimum = /^(\^|>=)\s*(\d+)(?:\.(\d+))?(?:\.(\d+))?$/.exec(clause.trim());
    if (!minimum) return false;
    const [x, y, z] = minimum.slice(2).map((part) => Number(part || 0));
    if (major !== x) return minimum[1] === '>=' && major > x;
    return minor > y || (minor === y && patch >= z);
  });
}

const NODE_LOCATIONS = ['/opt/homebrew/opt/node@24/bin/node', '/opt/homebrew/bin/node', '/usr/local/opt/node@24/bin/node', '/usr/local/bin/node'];

// Homebrew's versioned Cellar path disappears on `brew upgrade`. Prefer its stable opt/ link.
export function stableNodePath(p) {
  const m = /^(.*)\/Cellar\/([^/]+)\/[^/]+\/bin\/node$/.exec(p);
  const opt = m && `${m[1]}/opt/${m[2]}/bin/node`;
  return opt && fs.existsSync(opt) ? opt : p;
}

function nodeVersion(file) {
  if (file === process.execPath) return process.versions.node;
  const r = spawnSync(file, ['-p', 'process.versions.node'], probeOptions);
  return r.status === 0 ? r.stdout.trim() : '';
}

export function findDshNode(cfg = {}, engines) {
  const explicit = process.env.DSH_NODE || cfg.nodePath;
  const required = engines || '>=22.19.0';
  if (explicit) {
    const file = path.resolve(explicit);
    if (!isFile(file)) throw new Error(`${process.env.DSH_NODE ? 'DSH_NODE' : 'nodePath'} points to a missing file: ${file}`);
    const version = nodeVersion(file);
    if (!nodeSupportsDsh(version, engines)) throw new Error(`${file} (Node ${version || 'unknown'}) cannot run dsh. Required Node ${required}.`);
    return file;
  }
  const name = process.platform === 'win32' ? 'node.exe' : 'node';
  const fromPath = (process.env.PATH || '').split(path.delimiter).filter(Boolean).map((d) => path.join(d, name));
  const seen = new Set();
  for (const c of [process.execPath, ...fromPath, ...(process.platform === 'win32' ? [] : NODE_LOCATIONS)]) {
    let real;
    try { real = fs.realpathSync(c); } catch { continue; }
    if (seen.has(real)) continue;
    seen.add(real);
    if (nodeSupportsDsh(nodeVersion(real), engines)) return stableNodePath(real);
  }
  throw new Error(`No compatible Node found for dsh (requires ${required}, current ${process.versions.node}). Set DSH_NODE or nodePath.`);
}

function npmRuntime(cfg) {
  const bin = findDshBin();
  const manifest = path.resolve(path.dirname(bin), '..', 'package.json');
  // An explicitly supplied JS wrapper may have no associated package.
  let pkg;
  if (isFile(manifest)) {
    const meta = JSON.parse(fs.readFileSync(manifest, 'utf8'));
    if (meta.name === '@deepseek-ai/dsh') pkg = meta;
  }
  return { kind: 'npm', command: findDshNode(cfg, pkg?.engines?.node), args: [bin], env: {}, version: pkg?.version };
}

// --version exits in the launcher before dsh profiles are loaded. Never issue a
// task or pass an inherited stdin to a discovery probe.
export function runtimeVersion(runtime) {
  if (runtime.version) return runtime.version;
  const result = spawnSync(runtime.command, [...runtime.args, '--version'], {
    ...probeOptions, env: { ...process.env, ...runtime.env },
  });
  if (result.status !== 0) return undefined;
  return /^(?:dsh\s+)?v?(\d+\.\d+\.\d+(?:[-+][\w.+-]+)?)$/im.exec(result.stdout.trim())?.[1];
}

function desktopRuntime(cfg, platform, probe) {
  const { path: location } = desktopSettings(cfg, platform);
  if (!location || !path.isAbsolute(location)) return;
  const mac = platform === 'darwin';
  if (!mac && platform !== 'win32') return;
  const command = isAppBundle(location, platform) ? path.join(location, 'Contents', 'MacOS', 'DeepSeek Harness') : location;
  const resources = mac ? path.resolve(path.dirname(command), '..', 'Resources') : path.join(path.dirname(command), 'resources');
  const launcher = path.join(resources, 'runtime', 'cli', 'bin', mac ? 'dsh' : 'dsh.cmd');
  const archive = path.join(resources, 'app.asar');
  if (![command, launcher, archive].every(isFile)) return;

  // Mirror Desktop's launcher without a shell. Only Electron can resolve the
  // path inside app.asar, so verify the packaged entry with a version probe.
  const entry = path.join(archive, 'dsh', 'node_modules', '@deepseek-ai', 'dsh-desktop-host', 'lib', 'cli.js');
  const runtime = { kind: 'desktop', command, args: ['--expose-internals', entry], env: { ELECTRON_RUN_AS_NODE: '1' } };
  const version = probe(runtime);
  if (version) return { ...runtime, version };
}

export function resolveRuntime(cfg = {}, requested = cfg.runtime ?? 'auto', { platform = process.platform, probe = runtimeVersion } = {}) {
  if (!['auto', 'desktop', 'npm'].includes(requested)) throw new Error('Invalid runtime. Choose auto, desktop or npm.');
  if (requested === 'npm' || (requested === 'auto' && process.env.DSH_BIN)) return npmRuntime(cfg);
  const bundled = desktopRuntime(cfg, platform, probe);
  if (bundled) return bundled;
  if (requested === 'desktop') throw new Error('Desktop CLI unavailable. Check desktop.path, the bundled CLI and its --version output.');
  return npmRuntime(cfg);
}
