#!/usr/bin/env node
// Install a copy for either agent, keeping its config and the DSH profiles separate.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';

const src = fileURLToPath(new URL('../skill/dsh-native/', import.meta.url));
const home = os.homedir();
const dshHome = process.env.DSH_HOME || path.join(home, '.dsh');
const cfg = path.resolve(process.env.DS_DISPATCH_CONFIG || path.join(dshHome, 'dispatch-config.json'));
const roots = {
  claude: path.join(home, '.claude', 'skills'),
  codex: path.join(home, '.agents', 'skills'),
};
const help = `Usage: node scripts/install.mjs [--target claude|codex|both | <skills-dir>] [--dry-run]

  claude    ~/.claude/skills/dsh-native (default)
  codex     ~/.agents/skills/dsh-native
  both      Install in both locations
  --dry-run Show planned changes without writing files

Existing dispatch settings are kept. Replaced skill files are backed up under ~/.dsh-native-backups/.`;

// Include existing symlinks/junctions even when the destination is new.
function realDestination(file) {
  if (fs.existsSync(file)) return fs.realpathSync.native(file);
  const parent = path.dirname(file);
  if (parent === file) throw new Error('inaccessible directory: ' + file);
  return path.join(realDestination(parent), path.basename(file));
}

// Never write the skill or a new dispatch config into a DSH profile.
function checkPath(file) {
  const rel = path.relative(realDestination(path.resolve(dshHome, 'profiles')), realDestination(file));
  if (!path.isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + path.sep)) {
    throw new Error('refusing to install in a DSH profile: ' + file);
  }
}

function planInstall(dest, activeConfig) {
  const changed = [];
  const replaced = [];
  for (const name of fs.readdirSync(src)) {
    const file = path.join(dest, name);
    if (path.relative(activeConfig, file) === '') {
      throw new Error('dispatch config conflicts with an installed skill file. Move DS_DISPATCH_CONFIG outside the skill: ' + cfg);
    }
    const stat = fs.lstatSync(file, { throwIfNoEntry: false });
    if (stat) {
      if (!stat.isFile()) throw new Error('expected a regular file: ' + file);
      if (fs.readFileSync(path.join(src, name)).equals(fs.readFileSync(file))) continue;
      if (stat.nlink > 1) throw new Error('refusing to overwrite a hard-linked file: ' + file);
      replaced.push(name);
    }
    changed.push(name);
  }
  return { dest, changed, replaced };
}

function install({ dest, changed, replaced }, dryRun) {
  if (!changed.length) return console.log('skill unchanged: ' + dest);

  if (replaced.length) {
    // Keep backups outside both agents' skill search paths.
    const root = path.join(home, '.dsh-native-backups');
    checkPath(root);
    if (dryRun) console.log('would back up: ' + root);
    else {
      fs.mkdirSync(root, { recursive: true, mode: 0o700 });
      const backup = fs.mkdtempSync(path.join(root, Date.now() + '-'));
      for (const name of replaced) fs.copyFileSync(path.join(dest, name), path.join(backup, name));
      console.log('skill backup: ' + backup);
    }
  }
  if (dryRun) return console.log('would install: ' + dest);
  fs.mkdirSync(dest, { recursive: true });
  for (const name of changed) fs.copyFileSync(path.join(src, name), path.join(dest, name));
  console.log('skill installed: ' + dest);
}

function main() {
  const { values, positionals } = parseArgs({
    options: {
      target: { type: 'string' },
      'dry-run': { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
    },
    allowPositionals: true,
  });
  if (values.help) return console.log(help);
  const target = values.target ?? 'claude';
  if (positionals.length > 1 || (positionals.length && (values.target !== undefined || !positionals[0]))) {
    throw new Error('pass one <skills-dir> or --target, not both');
  }
  if (!['claude', 'codex', 'both'].includes(target)) throw new Error('expected --target claude|codex|both');
  const dirs = positionals.length ? positionals : target === 'both' ? Object.values(roots) : [roots[target]];
  // Resolve linked skill roots once, then preflight both agents before replacing any files.
  const destinations = new Set(dirs.map(dir => realDestination(path.resolve(dir, 'dsh-native'))));
  const dryRun = values['dry-run'];
  destinations.forEach(checkPath);
  if (!fs.existsSync(cfg)) checkPath(cfg);
  const activeConfig = realDestination(cfg);
  const plans = Array.from(destinations, dest => planInstall(dest, activeConfig));
  const [major, minor] = process.versions.node.split('.').map(Number);
  if (major < 22 || (major === 22 && minor < 19)) {
    console.warn('warning: this dispatch skill requires Node 22.19+');
  }
  for (const plan of plans) install(plan, dryRun);
  if (fs.existsSync(cfg)) return console.log('config kept: ' + cfg);
  if (dryRun) return console.log('would create config: ' + cfg);
  fs.mkdirSync(path.dirname(cfg), { recursive: true });
  fs.copyFileSync(path.join(src, 'dispatch-config.example.json'), cfg, fs.constants.COPYFILE_EXCL);
  console.log('config created: ' + cfg);
}

try { main(); } catch (error) {
  console.error('install: ' + error.message);
  process.exitCode = 1;
}
