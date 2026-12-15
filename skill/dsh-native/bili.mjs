// Optional per-invocation Bili wiring. Resolve only the published native entries
// of an enabled profile dependency. Never execute plugin code during discovery.
import fs from 'node:fs';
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

// The plugin reads its own complete JSON file. Never merge, copy or write to
// that file. An inherited override belongs to the caller and takes precedence.
export function biliConfig(plugin, file, env = process.env) {
  if (plugin !== 'listed' && plugin !== 'desktop-overlay') return { source: 'inactive' };
  if (env.BILI_CONFIG_FILE !== undefined) return { source: 'environment' };
  if (file == null) return { source: 'plugin-default' };
  if (typeof file !== 'string' || !path.isAbsolute(file)) throw Error('biliConfigFile must be an absolute JSON file path');
  try {
    if (!fs.statSync(file).isFile()) throw Error();
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!data || Array.isArray(data) || typeof data !== 'object') throw Error();
    const interval = data.compress?.nudgeGrowthTokens;
    if (interval !== undefined && (!Number.isSafeInteger(interval) || interval <= 0)) throw Error();
  } catch {
    throw Error('Check biliConfigFile: expected a readable JSON object with a positive integer compress.nudgeGrowthTokens if set');
  }
  return { source: 'config', file };
}

// Keep a choice per DSH conversation, independent of the workdir's current
// session. Hash opaque IDs to avoid path separators and case-folding collisions.
function choiceFile(home, sid) {
  const key = createHash('sha256').update(sid).digest('hex');
  return path.join(home, 'dispatch-bili', 'choices', key + '.json');
}

export function resolveBiliChoice(home, sid, flag, defaultValue) {
  let saved;
  if (sid) {
    const file = choiceFile(home, sid);
    try {
      saved = JSON.parse(fs.readFileSync(file, 'utf8'))?.withBili;
      if (typeof saved !== 'boolean') throw new Error('invalid withBili');
    } catch (err) {
      if (err.code !== 'ENOENT' && flag === undefined) {
        throw new Error('Cannot read Bili choice at ' + file + '. Specify --with-bili or --no-bili-overlay to replace it.');
      }
      saved = undefined;
    }
  }
  const withBili = flag ?? saved ?? defaultValue;
  return {
    withBili,
    biliSource: flag !== undefined ? 'flag' : saved !== undefined ? 'session' : 'config',
    biliChange: saved !== undefined && saved !== withBili,
  };
}

export function saveBiliChoice(home, sid, withBili) {
  const file = choiceFile(home, sid);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = file + '.' + randomUUID() + '.tmp';
  try {
    fs.writeFileSync(tmp, JSON.stringify({ withBili }) + '\n', { mode: 0o600, flag: 'wx' });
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
