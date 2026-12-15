// Optional per-invocation Bili wiring. Resolve only the published native entries
// of an enabled profile dependency. Never execute plugin code during discovery.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';

const BILI = 'billion-context';
const NATIVE = './dist/agent/dsh-native.js';
const GATE = './dist/agent/dsh-compaction-gate.js';
const PATCH = './dsh.bundle.patch.yml';
const PRESETS = ['standard', 'chat', 'ptc', 'minimal', 'cordis'];
const BASE = '@deepseek-ai/dsh-base';
const TEMPLATES = {
  headless: [BASE, '@deepseek-ai/dsh-headless'],
  'sdk-preset': [BASE, '@deepseek-ai/dsh-sdk-app', '@deepseek-ai/dsh-sdk-preset'],
};

export const BILI_INTERVALS = Object.freeze({ '256k': 256000, '400k': 400000, '500k': 500000 });

export function biliInterval(preset) {
  if (preset == null) return null;
  if (typeof preset !== 'string' || !Object.hasOwn(BILI_INTERVALS, preset)) {
    throw Error('biliPreset must be 256k, 400k or 500k');
  }
  return BILI_INTERVALS[preset];
}

const isObject = value => value && typeof value === 'object' && !Array.isArray(value);
function readConfig(file) {
  try {
    if (!fs.statSync(file).isFile()) throw Error();
    const data = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
    if (!isObject(data)) throw Error();
    const interval = data.compress?.nudgeGrowthTokens;
    if (interval !== undefined && (!Number.isSafeInteger(interval) || interval <= 0)) throw Error();
    return data;
  } catch {
    // A JSON syntax error can contain a snippet of a provider secret.
    throw Error('Check biliConfigFile: expected a readable JSON object with a positive integer compress.nudgeGrowthTokens if set');
  }
}

// With no preset, pass the caller's complete file through to Bili as before.
export function biliConfig(plugin, file, env = process.env) {
  if (plugin !== 'listed' && plugin !== 'desktop-overlay') return { source: 'inactive' };
  if (env.BILI_CONFIG_FILE !== undefined) return { source: 'environment' };
  if (file == null) return { source: 'plugin-default' };
  if (typeof file !== 'string' || !path.isAbsolute(file)) throw Error('biliConfigFile must be an absolute JSON file path');
  readConfig(file);
  return { source: 'config', file };
}

// Mirror 0.1.219's path and named-config lookup in the child's working directory.
function presetBase(settings, workDir, env) {
  if (settings.file) return settings.file;
  const dir = path.resolve(workDir, env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), BILI);
  const ref = env.BILI_CONFIG_FILE;
  if (!ref) return path.join(dir, BILI + '.json');
  const file = path.resolve(workDir, ref);
  return /[/\\]/.test(ref) || fs.statSync(file, { throwIfNoEntry: false })?.isFile()
    ? file : path.join(dir, ref + '.json');
}

// Validate even on --dry-run, but keep the snapshot inside the closure and
// create it only while the child is running. Never save it in dispatch logs.
export function planBiliPreset(preset, settings, workDir, env = process.env) {
  const interval = biliInterval(preset);
  if (interval === null) return null;
  const file = presetBase(settings, workDir, env);
  const optional = !settings.file && !env.BILI_CONFIG_FILE;
  const data = optional && !fs.statSync(file, { throwIfNoEntry: false }) ? {} : readConfig(file);
  if (data.compress !== undefined && !isObject(data.compress)) throw Error('Bili preset requires a JSON object for compress');
  if (env.BILI_MCP_PROXY?.trim() || data.native?.attachUrl || data.native?.attachExternal === true) {
    throw Error('A Bili preset needs a local proxy. Check BILI_MCP_PROXY and native.attachUrl/attachExternal.');
  }
  // Egress modules are resolved relative to the original config, not the cwd.
  if (Array.isArray(data.egressTransforms)) {
    for (const item of data.egressTransforms) {
      if (typeof item?.module === 'string' && item.module.trim()) {
        item.module = path.resolve(path.dirname(file), item.module.trim());
      }
    }
  }
  data.compress = { ...data.compress, nudgeGrowthTokens: interval };
  return async (stateHome, launch) => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-bili-'));
    const snapshot = path.join(tmp, 'config.json');
    try {
      fs.writeFileSync(snapshot, JSON.stringify(data), { mode: 0o600, flag: 'wx' });
      // The proxy registry ignores config paths. Isolate it for each attempt
      // without changing the session store or reconfiguring a running proxy.
      return await launch({ BILI_CONFIG_FILE: snapshot, XDG_STATE_HOME: stateHome });
    } finally {
      try {
        fs.rmSync(snapshot, { force: true });
        fs.rmdirSync(tmp);
      } catch {
        // Cleanup failure must not invite a retry of a completed task.
        console.error('Could not remove temporary Bili configuration. Check ' + tmp);
      }
    }
  };
}

// Keep a choice per DSH conversation, independent of the workdir's current
// session. Hash opaque IDs to avoid path separators and case-folding collisions.
function choiceFile(home, sid) {
  const key = createHash('sha256').update(sid).digest('hex');
  return path.join(home, 'dispatch-bili', 'choices', key + '.json');
}

export function resolveBiliChoice(home, sid, flag, defaultValue, preset, defaultPreset = null) {
  let saved;
  if (sid) {
    const file = choiceFile(home, sid);
    try {
      saved = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (typeof saved?.withBili !== 'boolean' || (saved.biliPreset != null && !saved.withBili)) {
        throw new Error('invalid Bili choice');
      }
      biliInterval(saved.biliPreset);
    } catch (err) {
      if (err.code !== 'ENOENT' && flag === undefined && preset === undefined) {
        throw new Error('Cannot read Bili choice at ' + file + '. Specify --with-bili or --no-bili-overlay to replace it.');
      }
      saved = undefined;
    }
  }
  const explicit = flag !== undefined || preset !== undefined;
  const withBili = preset !== undefined || (flag ?? saved?.withBili ?? defaultValue);
  // A pre-preset choice intentionally keeps following the plugin's own file.
  const biliPreset = !withBili ? null : !explicit && saved ? saved.biliPreset ?? null : preset ?? defaultPreset;
  return {
    withBili, biliPreset,
    biliSource: explicit ? 'flag' : saved ? 'session' : 'config',
    biliChange: !!saved && (saved.withBili !== withBili || (saved.biliPreset ?? null) !== biliPreset),
  };
}

export function saveBiliChoice(home, sid, withBili, biliPreset = null) {
  const file = choiceFile(home, sid);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = file + '.' + randomUUID() + '.tmp';
  try {
    fs.writeFileSync(tmp, JSON.stringify({ withBili, biliPreset: biliPreset ?? undefined }) + '\n', { mode: 0o600, flag: 'wx' });
    fs.renameSync(tmp, file);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

function fail(message) {
  throw new Error(`--with-bili: ${message}`);
}

function readManifest(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')); }
  catch { fail(`missing or invalid manifest at ${file}`); }
}

function profileInfo(home, profile) {
  const dir = path.join(home, 'profiles', profile);
  const manifest = path.join(dir, 'package.json');
  // dsh initializes an uncreated shipped profile from its own template.
  const pkg = profile !== 'desktop' && !fs.existsSync(manifest)
    ? { dsh: { profile: { bundles: TEMPLATES[profile] } } }
    : readManifest(manifest);
  const bundles = pkg?.dsh?.profile?.bundles;
  if (!Array.isArray(bundles) || bundles.some((name) => typeof name !== 'string')) fail(`unknown ${profile} profile layout`);
  const registered = bundles.filter((name) => name === BILI).length;
  const spec = pkg.dependencies?.[BILI];
  const root = path.join(dir, 'node_modules', BILI);
  if (!registered && (spec !== undefined || fs.existsSync(root))) fail(`${BILI} is disabled or unregistered in ${profile}`);
  if (registered > 1) fail(`duplicate ${BILI} bundles in ${profile}`);
  if (profile !== 'desktop') {
    const expected = registered ? [...TEMPLATES[profile], BILI] : TEMPLATES[profile];
    if (JSON.stringify(bundles) !== JSON.stringify(expected)) fail(`custom or conflicting bundle list in ${profile}`);
  }
  if (!registered) return;
  if (typeof spec !== 'string' || !/^(?:[~^]?\d+\.\d+\.\d+(?:-[\w.-]+)?|latest|\*)$/.test(spec)) {
    fail(`expected a registered npm dependency for ${BILI} in ${profile}`);
  }

  // dsh's hoisted profile layout keeps the package under this node_modules.
  // Reject redirects outside it, including junctions and symlinked entry files.
  const modules = path.join(fs.realpathSync(home), 'profiles', profile, 'node_modules');
  function local(file) {
    const candidate = path.join(root, file);
    const stat = fs.statSync(candidate, { throwIfNoEntry: false });
    if (!stat?.isFile() || !stat.size) fail(`incomplete ${profile} plugin, missing ${file}`);
    const actual = fs.realpathSync(candidate);
    if (path.relative(modules, actual).split(path.sep)[0] !== BILI) fail(`${file} escapes the ${profile} plugin directory`);
    return actual;
  }
  const plugin = readManifest(local('package.json'));
  if (plugin?.name !== BILI || !/^\d+\.\d+\.\d+(?:-[\w.-]+)?$/.test(plugin.version) ||
      plugin.dsh?.bundle?.patch !== PATCH || plugin.exports?.['.'] !== NATIVE ||
      plugin.exports?.['./dsh-compaction-gate'] !== GATE) fail(`unsupported ${BILI} package layout in ${profile}`);
  if (/^\d/.test(spec) && spec !== plugin.version) fail(`${profile} declares ${BILI}@${spec}, but ${plugin.version} is installed`);
  local('dist/index.js');
  const published = fs.readFileSync(local(PATCH), 'utf8').replace(/^\s*#.*$/gm, '');
  for (const id of ['bili-native', 'bili-compaction-gate']) {
    const row = new RegExp(`^\\s*-\\s*id:\\s*${id}\\s*$`, 'gm');
    if (published.match(row)?.length !== 1) fail(`${profile} bundle needs exactly one ${id}`);
  }
  const entries = published.split(/^- id:/m, 1)[0];
  if (/\bdisabled\s*:|!disabled\b/.test(entries)) fail(`unexpected disabled entry in ${profile} bundle`);
  return { native: local(NATIVE), gate: local(GATE) };
}

// A target config or inject list is replaced wholesale by a dsh patch. Refuse
// overlapping user layers without parsing/evaluating any !!js or logging values.
function checkLayer(dir, target) {
  const file = path.join(dir, 'cordis.patch.yml');
  if (!fs.existsSync(file)) return;
  const text = fs.readFileSync(file, 'utf8').replace(/^\s*#.*$/gm, '');
  const plugin = /billion-context|bili-native|bili-compaction-gate|biliBasicCompactionPolicy|!disabled\b/i;
  const rows = /compaction-basic|command-compact|preset-(standard|chat|ptc|minimal|cordis)\b/;
  if (plugin.test(text) || (target && (rows.test(text) || /\\(?:x\w{2}|u\w{4}|U\w{8})/.test(text)))) {
    fail(`conflicting or disabled plugin, preset or compaction settings in ${file}`);
  }
}

export function buildBiliOverlay({ home, profile, runtime, env = process.env }) {
  if (!Object.hasOwn(TEMPLATES, profile)) fail('expected headless or sdk-preset');
  if (!['desktop', 'npm'].includes(runtime?.kind) || runtime.version !== '0.3.0-rc.2') {
    fail('the profile layout is verified only for dsh 0.3.0-rc.2');
  }
  if (!home || !path.isAbsolute(home)) fail('DSH_HOME must be an absolute directory');
  const flags = { ...env, ...runtime.env };
  for (const key of ['BILLION_CONTEXT_PLUGIN', 'BILI_NATIVE_DSH']) {
    if (/^(0|false|off|no)$/i.test(flags[key]?.trim())) fail(`disabled by ${key}`);
  }
  for (const key of ['BILI_PROVIDER_REWRITES', 'BILLION_CONTEXT_ATTACH', 'BILLION_CONTEXT_PROXY']) {
    if (flags[key] !== undefined) fail(`existing routing override ${key} conflicts with native dispatch`);
  }
  if (/^(1|true|yes|on)$/i.test(flags.BILI_NATIVE_ATTACH_EXTERNAL?.trim())) {
    fail('BILI_NATIVE_ATTACH_EXTERNAL may silently fall back to uncompressed requests');
  }

  checkLayer(home, true);
  checkLayer(path.join(home, 'profiles', profile), true);
  if (profileInfo(home, profile)) return '';
  checkLayer(path.join(home, 'profiles', 'desktop'), false);
  const pkg = profileInfo(home, 'desktop');
  if (!pkg) fail('install and enable billion-context in Desktop first');

  const url = (file) => JSON.stringify(pathToFileURL(file).href);
  const lines = [
    '- insert:',
    '    - id: bili-native', `      name: ${url(pkg.native)}`,
    '    - id: bili-compaction-gate', `      name: ${url(pkg.gate)}`,
  ];
  if (profile === 'headless') {
    lines.push('- id: compaction-basic', '  config:', '    auto: false', '- id: command-compact', '  disabled: true');
  } else {
    // sdk-preset disables the root rows. Its five child presets must wait
    // for Bili's policy service before their own compaction groups mount.
    for (const preset of PRESETS) lines.push(`- id: preset-${preset}`, '  inject: [biliBasicCompactionPolicy]');
  }
  return lines.join('\n') + '\n';
}
