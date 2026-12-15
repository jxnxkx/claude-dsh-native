#!/usr/bin/env node
// Dispatch one task over headless JSON or resume a Desktop preset over SDK JSON-RPC.
// By default the task continues the work directory's "current session", so DeepSeek remembers
// what it already read and did. The provider may serve repeated input from its prompt cache.
//
//   node ds-task.mjs --workdir <dir> --task-file brief.md      continue the current session (or start one)
//   node ds-task.mjs --workdir <dir> --task-file brief.md --new-session
//   node ds-task.mjs --workdir <dir> --task-file side.md --one-off
//   node ds-task.mjs --workdir <dir> --session-id session-... --task "..."
//
// Run with --help for all options. Exit code: 0 = the turn completed, 1 = failed or aborted, 2 = bad usage.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import { dshHome, sessionHistory } from './session-usage.mjs';
import { estimateCost } from './pricing.mjs';
import { startBiliObservation } from './bili-diagnostics.mjs';
import { appendRecord, dispatchRecord, formatStats, sessionStats } from './session-stats.mjs';
export { estimateCost, isPeak, zonedParts } from './pricing.mjs';
import { resolveRuntime } from './runtime.mjs';
import { listDesktopSessions, resolveDesktopSession, PERMISSION_MODES } from './desktop-sessions.mjs';
import { biliConfig, biliInterval, buildBiliOverlay, planBiliPreset, resolveBiliChoice, saveBiliChoice } from './bili.mjs';
import { isSessionLocked, isSessionMissing, lockHint } from './session-lock.mjs';
import { runPreset } from './sdk-session.mjs';
import { queueAttach } from './attach-workspaces.mjs';
export { findDshBin, findDshNode, nodeSupportsDsh, stableNodePath } from './runtime.mjs';

export { PERMISSION_MODES };

export const DEFAULT_CONFIG = {
  lang: 'zh',
  runtime: 'auto',
  withBili: false,
  biliPreset: null,
  biliConfigFile: null,
  permissionMode: 'workspace-write',
  // Written into a --patch overlay for each run; set to null to keep whatever the headless profile says.
  agent: { provider: 'deepseek-official', model: 'deepseek-flash', reasoningEffort: 'max' },
  // dsh 0.2.1+ headless ignores the key saved by Desktop/web unless these plugins are re-enabled.
  reuseSavedCredentials: false,
  maxToolLines: 40,
  // Informational only. Neither tokens nor tool counts select a new session.
  contextWarnTokens: 0,
  biliNudgeWarnTurns: 2,
  cacheDropWarnPoints: 20,
  // Queue dispatched sessions for open-desktop.mjs, which files them under Desktop's workspaces.
  attachToWorkspaces: true,
  // Node used to run dsh; null = this node if new enough, else a newer one from PATH or common locations.
  nodePath: null,
  pricing: {
    currency: 'CNY',
    unit: 'per 1M tokens',
    source: 'https://api-docs.deepseek.com/zh-cn/quick_start/pricing',
    checked: '2026-12-15',
    timeZone: 'Asia/Shanghai',
    peak: { cacheHit: 0.04, cacheMiss: 2, output: 8 },
    offPeak: { cacheHit: 0.02, cacheMiss: 1, output: 4 },
    peakDays: ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday'],
    peakHours: ['09:00-12:00', '14:00-18:00'],
    holidays: [],
  },
};

const MESSAGES = {
  zh: {
    title: '=== DeepSeek 任务结果 ===',
    done: '完成', failed: '失败',
    status: (s, code, sec, reason) => `状态：${s}（exit ${code}，用时 ${sec}s）${reason ? `— ${reason}` : ''}`,
    session: (sid, how) => `会话：${sid}（${how}）`,
    howNew: '新开', howResume: '接续', howPinned: '接续（指定）', howOneOff: '新开（临时，不改当前会话）', howFallback: '新开（接续失败后）',
    note: (n) => `注意：${n}`,
    gone: (sid) => `会话 ${sid} 已不存在，已新开会话并设为当前会话。`,
    locked: (sid, why) => `无法接续 ${sid}（${why}），本次临时新开；当前会话保持不变。`,
    usage: (req, prompt, hit, pct, out, ctx) => `本次用量：${req} 次请求，输入 ${prompt} tokens（缓存命中 ${hit}，${pct}%），输出 ${out}；当前上下文约 ${ctx} tokens`,
    cost: (c) => `费用估算：约 ¥${c.total.toFixed(4)}（${c.peak ? '高峰价' : '闲时价'}，${c.zoneLabel} ${c.local}；命中 ¥${c.hitCost.toFixed(4)} + 未命中 ¥${c.missCost.toFixed(4)} + 输出 ¥${c.outCost.toFixed(4)}；单价核对于 ${c.checked}，以账单为准）`,
    zone: (tz) => (tz === 'Asia/Shanghai' ? '北京时间' : tz),
    dir: (d, m) => `目录：${d}（权限 ${m}）`,
    logs: (d) => `日志：${d}`,
    tools: (n) => `工具调用：${n} 次`,
    moreTools: (n) => `  …其余 ${n} 次见 events.jsonl`,
    stderr: '--- stderr（末尾）---',
    answer: '--- DeepSeek 的回答 ---',
    none: '（无）',
    bigContext: (ctx, limit) => `提示：当前上下文约 ${ctx} tokens，超过 ${limit}。仍可接续当前会话。`,
    keyHint: '提示：dsh 没拿到 API Key。设置 DEEPSEEK_API_KEY 环境变量（或 .env），或在配置里打开 reuseSavedCredentials 复用 Desktop/网页版保存的 Key。见 README。',
  },
  en: {
    title: '=== DeepSeek task result ===',
    done: 'completed', failed: 'failed',
    status: (s, code, sec, reason) => `Status: ${s} (exit ${code}, ${sec}s)${reason ? ` - ${reason}` : ''}`,
    session: (sid, how) => `Session: ${sid} (${how})`,
    howNew: 'new', howResume: 'resumed', howPinned: 'resumed (pinned)', howOneOff: 'new (one-off, current session unchanged)', howFallback: 'new (resume failed)',
    note: (n) => `Note: ${n}`,
    gone: (sid) => `session ${sid} no longer exists; started a new one and made it current.`,
    locked: (sid, why) => `could not resume ${sid} (${why}); ran in a one-off new session, the current session is unchanged.`,
    usage: (req, prompt, hit, pct, out, ctx) => `Usage: ${req} requests, input ${prompt} tokens (cache hit ${hit}, ${pct}%), output ${out}; context now ~${ctx} tokens`,
    cost: (c) => `Cost estimate: ~CNY ${c.total.toFixed(4)} (${c.peak ? 'peak' : 'off-peak'} rate, ${c.zoneLabel} ${c.local}; hit ${c.hitCost.toFixed(4)} + miss ${c.missCost.toFixed(4)} + output ${c.outCost.toFixed(4)}; prices checked ${c.checked}, your bill is authoritative)`,
    zone: (tz) => tz,
    dir: (d, m) => `Workdir: ${d} (permission ${m})`,
    logs: (d) => `Logs: ${d}`,
    tools: (n) => `Tool calls: ${n}`,
    moreTools: (n) => `  ...${n} more in events.jsonl`,
    stderr: '--- stderr (tail) ---',
    answer: "--- DeepSeek's answer ---",
    none: '(none)',
    bigContext: (ctx, limit) => `Context: ~${ctx} tokens, above ${limit}. This does not change the current session.`,
    keyHint: 'Hint: dsh found no API key. Set DEEPSEEK_API_KEY (environment or .env), or enable reuseSavedCredentials in the config to reuse the key saved by Desktop/web. See README.',
  },
};

const HELP = `Usage: node ds-task.mjs [--workdir <dir>] (--task <text> | --task-file <file>) [options]
       node ds-task.mjs --list-sessions [--workdir <dir>]
       node ds-task.mjs --session-stats (--session-id <id> | --session-title <title> | --workdir <dir>)
       node ds-task.mjs --dry-run [options]

  --workdir <dir>        project directory (inferred for an indexed session)
  --runtime <name>       auto (Desktop first), desktop, npm
  --bili-preset <name>   enable Bili with a reminder interval of 256k, 400k or 500k tokens
  --with-bili            enable Bili with the configured preset (default: plugin settings)
  --no-bili-overlay      remember to skip injection (keeps an installed bundle active)
                         omit all three to reuse the last successful choice for this session
  --session-title <text> resume by exact Desktop title. Use an ID for ambiguous titles.
  --list-sessions        show local titles, IDs, presets and paths without dispatching
  --session-stats        local usage and monitored fold receipts as JSON, without dispatching
  --dry-run              inspect runtime, session and plugin declarations without dispatching
  --task <text>          task text
  --task-file <file>     task brief file (UTF-8)
  --new-session          start a new session and make it the directory's current session
  --one-off              start a new session without changing the current one (parallel tasks)
  --session-id <id>      resume this session (same workdir as before); current session unchanged
  --mode <mode>          read-only | workspace-write | danger-full-access (default: config, else workspace-write)
                         DSH 0.3 can persist explicit --mode on a resumed session
  --config <file>        config file (default: $DS_DISPATCH_CONFIG, else ~/.dsh/dispatch-config.json)
  --max-tool-lines <n>   tool calls to list in the summary
  -h, --help             show this help

Environment: DSH_BIN (dsh's lib/bin.js), DSH_NODE (Node 22.19+ used to run dsh), DSH_HOME, DS_DISPATCH_CONFIG.`;

// ---------- config ----------

export function configPath(explicit) {
  return explicit || process.env.DS_DISPATCH_CONFIG || path.join(dshHome(), 'dispatch-config.json');
}

export function loadConfig(file) {
  let user = {};
  if (fs.existsSync(file)) {
    try {
      user = JSON.parse(stripBom(fs.readFileSync(file, 'utf8')));
    } catch (e) {
      throw new Error(`config file is not valid JSON: ${file} (${e.message})`);
    }
  }
  const cfg = { ...DEFAULT_CONFIG, ...user };
  if (typeof cfg.withBili !== 'boolean') throw new Error('withBili must be true or false');
  biliInterval(cfg.biliPreset);
  if (!Number.isSafeInteger(cfg.biliNudgeWarnTurns) || cfg.biliNudgeWarnTurns < 0) {
    throw new Error('biliNudgeWarnTurns must be a non-negative integer');
  }
  if (!Number.isFinite(cfg.cacheDropWarnPoints) || cfg.cacheDropWarnPoints < 0 || cfg.cacheDropWarnPoints > 100) {
    throw new Error('cacheDropWarnPoints must be between 0 and 100');
  }
  cfg.pricing = { ...DEFAULT_CONFIG.pricing, ...(user.pricing || {}) };
  if (user.agent !== undefined) cfg.agent = user.agent;
  return cfg;
}

function stripBom(s) {
  return s.charCodeAt(0) === 0xfeff ? s.slice(1) : s;
}

// A dsh patch-list overlay (YAML; JSON values are valid YAML) built from the config.
export function buildPatch(cfg) {
  const lines = [];
  const agent = cfg.agent && Object.fromEntries(Object.entries(cfg.agent).filter(([, v]) => v != null && v !== ''));
  if (agent && Object.keys(agent).length) {
    lines.push('- id: agent-default-model', "  name: '@deepseek-ai/dsh-agent-default-model'", `  config: ${JSON.stringify(agent)}`);
  }
  if (cfg.reuseSavedCredentials) {
    for (const id of ['credentials', 'authorization', 'deepseek-account']) lines.push(`- id: ${id}`, '  disabled: false');
  }
  return lines.length ? lines.join('\n') + '\n' : null;
}

// A bundle declaration is a configuration fact, not proof that a request was compressed.
export function biliStatus(profile, home = dshHome()) {
  try {
    const dir = path.join(home, 'profiles', profile);
    const pkg = JSON.parse(stripBom(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')));
    if (!pkg.dsh?.profile?.bundles?.includes('billion-context')) return 'not-listed';
    return fs.existsSync(path.join(dir, 'node_modules', 'billion-context', 'package.json')) ? 'listed' : 'listed-package-missing';
  } catch (e) { return e.code === 'ENOENT' ? 'profile-not-initialized' : 'unknown'; }
}

// ---------- session registry ----------

// workDir is canonical (fs.realpathSync.native), so on macOS it already carries the folder's on-disk letter
// case; only Windows still needs case folding (drive letters, UNC spellings).
export function registryKey(workDir) {
  const k = path.resolve(workDir).replace(/[\\/]+$/, '');
  return process.platform === 'win32' ? k.toLowerCase() : k;
}

function registryPath() {
  return path.join(dshHome(), 'dispatch-sessions.json');
}

function readRegistry() {
  try { return JSON.parse(stripBom(fs.readFileSync(registryPath(), 'utf8'))); } catch { return {}; }
}

function saveCurrent(workDir, sid) {
  const reg = readRegistry();
  const key = registryKey(workDir);
  const runs = reg[key]?.sessionId === sid ? (reg[key].runs || 0) + 1 : 1;
  reg[key] = { workDir, sessionId: sid, runs, updated: new Date().toISOString() };
  const tmp = `${registryPath()}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(reg, null, 2));
  fs.renameSync(tmp, registryPath());
}

// ---------- running dsh ----------

function runDsh({ runtime, sid, workDir, text, mode, explicitMode, patchFile, eventsPath, stderrPath }) {
  const args = [...runtime.args, '--profile', 'headless'];
  if (patchFile) args.push('--patch', patchFile);
  args.push('--json');
  if (sid) args.push('--session-id', sid);
  // 0.3 sessions persist their permission preset. An explicit mode must override it.
  // A DSH_BIN wrapper may hide the version. Forward the explicit restriction
  // even then so a saved session cannot silently retain broader permissions.
  if (explicitMode && !/^0\.[012]\./.test(runtime.version ?? '')) args.push('--permission-mode', mode);
  args.push('-');
  return new Promise((resolve, reject) => {
    const child = spawn(runtime.command, args, {
      cwd: workDir,
      env: { ...process.env, ...runtime.env, DSH_PERMISSION_MODE: mode },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    const out = fs.createWriteStream(eventsPath);
    const err = fs.createWriteStream(stderrPath);
    const outDone = new Promise((r) => out.on('finish', r));
    const errDone = new Promise((r) => err.on('finish', r));
    child.stdout.pipe(out);
    child.stderr.pipe(err);
    child.stdin.on('error', () => { });
    child.stdin.end(Buffer.from(text, 'utf8'));
    child.on('error', reject);
    child.on('close', async (code) => {
      await Promise.all([outDone, errDone]);
      resolve({ exit: code ?? 1, events: readEvents(eventsPath) });
    });
  });
}

export function readEvents(file) {
  const events = [];
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    try { events.push(JSON.parse(line)); } catch { }
  }
  return events;
}

const turnStarted = (events) => events.some((e) => e.type === 'status' && e.phase === 'turn_start');
const last = (arr) => arr[arr.length - 1];

function tailLines(file, n) {
  try { return fs.readFileSync(file, 'utf8').split(/\r?\n/).filter((l) => l.trim()).slice(-n); } catch { return []; }
}

// ---------- main ----------

async function main() {
  let opts;
  try {
    ({ values: opts } = parseArgs({
      options: {
        workdir: { type: 'string' }, task: { type: 'string' }, 'task-file': { type: 'string' },
        'session-id': { type: 'string' }, 'new-session': { type: 'boolean' }, 'one-off': { type: 'boolean' },
        'with-bili': { type: 'boolean' }, 'no-bili-overlay': { type: 'boolean' }, 'bili-preset': { type: 'string' },
        runtime: { type: 'string' }, 'session-title': { type: 'string' },
        'dry-run': { type: 'boolean' }, 'list-sessions': { type: 'boolean' },
        'session-stats': { type: 'boolean' },
        mode: { type: 'string' }, config: { type: 'string' }, 'max-tool-lines': { type: 'string' },
        help: { type: 'boolean', short: 'h' },
      },
    }));
  } catch (e) {
    return usage(e.message);
  }
  if (opts.help) { console.log(HELP); return 0; }
  const present = k => opts[k] !== undefined;
  const selectors = ['session-id', 'session-title', 'new-session', 'one-off'];
  if (selectors.filter(present).length > 1) return usage('choose just one of --session-id, --session-title, --new-session, --one-off');
  if (present('session-id') && !/^\w[\w-]*$/.test(opts['session-id'])) return usage('bad session id');
  if (present('session-title') && !opts['session-title'].trim()) return usage('empty session title');
  if (present('workdir') && !opts.workdir.trim()) return usage('empty workdir');
  const preset = opts['bili-preset'];
  if (preset !== undefined) {
    try { biliInterval(preset); } catch { return usage('--bili-preset must be 256k, 400k or 500k'); }
    if (opts['no-bili-overlay']) return usage('choose --bili-preset or --no-bili-overlay');
    if (opts['list-sessions']) return usage('--list-sessions does not take --bili-preset');
  }
  const pinned = present('session-id') || present('session-title');
  if (opts['session-stats']) {
    const allowed = ['session-stats', 'session-id', 'session-title', 'workdir', 'config'];
    if (Object.keys(opts).some(k => !allowed.includes(k)) || (!pinned && !opts.workdir)) {
      return usage('--session-stats requires a session selector or --workdir and accepts no dispatch options');
    }
    let id = opts['session-id'];
    if (!pinned) id = readRegistry()[registryKey(fs.realpathSync.native(opts.workdir))]?.sessionId;
    else if (!id || opts.workdir) {
      id = resolveDesktopSession({ title: opts['session-title'], id, workDir: opts.workdir }).sessionId;
    }
    if (typeof id !== 'string' || !/^\w[\w-]*$/.test(id)) throw new Error('No current session for this directory.');
    const stats = sessionStats(id, loadConfig(configPath(opts.config)));
    if (!stats.usage.found && !stats.monitor.dispatches) throw new Error('No local history or dispatch stats for ' + id);
    console.log(JSON.stringify(stats, null, 2));
    return 0;
  }
  if (opts['list-sessions']) {
    if (selectors.some(present) || present('task') || present('task-file') || opts['dry-run']) {
      return usage('--list-sessions accepts an optional --workdir, not a task or a session selector');
    }
    console.log(JSON.stringify(listDesktopSessions({ workDir: opts.workdir }), null, 2));
    return 0;
  }
  if (present('task') && present('task-file')) return usage('choose one of --task / --task-file');
  if (!opts['dry-run'] && !present('task') && !present('task-file')) return usage('give --task or --task-file');
  if (!opts.workdir && !pinned && !opts['dry-run']) return usage('--workdir is required for a new or implicit session');

  const cfg = loadConfig(configPath(opts.config));
  const M = MESSAGES[cfg.lang] || MESSAGES.zh;
  const mode = opts.mode ?? cfg.permissionMode;
  if (!PERMISSION_MODES.includes(mode)) return usage(`--mode must be one of ${PERMISSION_MODES.join(', ')}`);
  const maxToolLines = Number(opts['max-tool-lines'] ?? cfg.maxToolLines);
  const selected = pinned ? resolveDesktopSession({
    title: opts['session-title'], id: opts['session-id'], workDir: opts.workdir,
  }) : null;
  const workDir = fs.realpathSync.native(path.resolve(selected?.workDir || opts.workdir || '.'));
  if (!fs.statSync(workDir).isDirectory()) return usage(`not a directory: ${workDir}`);
  const runtime = resolveRuntime(cfg, opts.runtime);
  const profile = selected?.agentPreset ? 'sdk-preset' : 'headless';
  const implicit = !pinned && !opts['one-off'] && !opts['new-session'];
  const target = selected?.sessionId ?? (implicit ? readRegistry()[registryKey(workDir)]?.sessionId : null);
  let how = pinned ? M.howPinned : target ? M.howResume : opts['one-off'] ? M.howOneOff : M.howNew;
  let updateCurrent = !pinned && !opts['one-off'];
  // A pinned 0.3 session persists permission overrides. Don't apply a local dispatcher's
  // default (possibly danger-full-access) to a Desktop conversation on resume.
  const saved = pinned && !opts.mode && !/^0\.[012]\./.test(runtime.version ?? '');
  const effectiveMode = saved ? (selected?.sandbox ?? 'saved') : mode;
  const requiresExplicitMode = saved && (selected.sandbox
    ? PERMISSION_MODES.indexOf(selected.sandbox) > PERMISSION_MODES.indexOf(mode)
    : mode !== 'danger-full-access');
  if (opts['with-bili'] && opts['no-bili-overlay']) return usage('choose --with-bili or --no-bili-overlay');
  const biliFlag = opts['no-bili-overlay'] ? false : opts['with-bili'];
  const home = dshHome();
  function planBili(id) {
    const choice = resolveBiliChoice(home, id, biliFlag, cfg.withBili, preset, cfg.biliPreset);
    let overlay = '';
    if (choice.withBili) {
      try { overlay = buildBiliOverlay({ home, profile, runtime }); }
      catch (err) {
        throw new Error(err.message + '. To skip injection for this session, use --no-bili-overlay.');
      }
    }
    const plugin = overlay ? 'desktop-overlay' : biliStatus(profile);
    const settings = biliConfig(plugin, cfg.biliConfigFile);
    const applyPreset = planBiliPreset(choice.biliPreset, settings, workDir);
    return { choice, overlay, plugin, settings, applyPreset };
  }
  let bili = planBili(target);
  if (opts['dry-run']) {
    console.log(JSON.stringify({
      runtime: runtime.kind, version: runtime.version ?? null, command: runtime.command, profile, workDir,
      sessionId: target ?? null, agentPreset: selected?.agentPreset ?? null, permissionMode: effectiveMode, requiresExplicitMode,
      agent: cfg.agent && { provider: cfg.agent.provider, model: cfg.agent.model, reasoningEffort: cfg.agent.reasoningEffort },
      reuseSavedCredentials: cfg.reuseSavedCredentials, contextWarnTokens: cfg.contextWarnTokens,
      biliNudgeWarnTurns: cfg.biliNudgeWarnTurns, cacheDropWarnPoints: cfg.cacheDropWarnPoints,
      maxToolLines, ...bili.choice, biliNudgeGrowthTokens: biliInterval(bili.choice.biliPreset),
      biliConfigSource: bili.settings.source, billionContext: { desktop: biliStatus('desktop'), [profile]: bili.plugin },
    }, null, 2));
    return 0;
  }
  if (requiresExplicitMode) {
    const why = selected.sandbox ? 'Saved session permissions exceed the configured mode.'
      : 'Cannot verify saved session permissions against the configured mode.';
    return usage(why + ' Set --mode explicitly to change the saved preset.');
  }
  if (profile === 'sdk-preset' && /^0\.[012]\./.test(runtime.version ?? '')) {
    return usage('This session needs sdk-preset. Use --runtime desktop with DSH 0.3 or later.');
  }
  const text = opts.task ?? stripBom(fs.readFileSync(path.resolve(opts['task-file']), 'utf8'));
  if (!text.trim()) return usage('the task is empty');
  // log directory
  const now = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  const logDir = path.join(dshHome(), 'dispatch-logs', `${stamp}-${crypto.randomBytes(3).toString('hex')}`);
  fs.mkdirSync(logDir, { recursive: true, mode: 0o700 });
  const eventsPath = path.join(logDir, 'events.jsonl');
  const stderrPath = path.join(logDir, 'stderr.log');
  fs.writeFileSync(path.join(logDir, 'task.md'), text);
  // sdk-preset otherwise inherits the interactive credential sources in dsh-base.
  const auth = profile === 'sdk-preset' && !cfg.reuseSavedCredentials
    ? ['credentials', 'authorization', 'deepseek-account'].map(id => '- id: ' + id + '\n  disabled: true\n').join('') : '';
  // Restoring a chat must not start unrelated due reminders.
  const schedule = profile === 'sdk-preset' ? '- id: schedule\n  disabled: true\n' : '';
  const basePatch = (buildPatch(cfg) ?? '') + auth + schedule;

  const started = new Date();
  let before = target ? sessionHistory(target) : null;
  let observation;
  const runner = profile === 'sdk-preset' ? runPreset : runDsh;
  const run = (sid) => {
    const patch = basePatch + bili.overlay;
    const patchFile = patch ? path.join(logDir, 'patch.yml') : null;
    if (patch) fs.writeFileSync(patchFile, patch);
    const env = { ...runtime.env };
    if (bili.overlay && !process.env.BILI_SESSIONS_DIR) {
      env.BILI_SESSIONS_DIR = path.join(home, 'dispatch-bili', profile, 'sessions');
    }
    if (bili.settings.file) env.BILI_CONFIG_FILE = bili.settings.file;
    const launch = (overrides) => {
      Object.assign(env, overrides);
      observation = bili.settings.source !== 'inactive'
        ? startBiliObservation({ ...process.env, ...env }) : null;
      return runner({
        runtime: { ...runtime, env }, sid, workDir, text, mode, explicitMode: pinned ? opts.mode : mode,
        patchFile, eventsPath, stderrPath, agent: cfg.agent,
      });
    };
    if (!bili.applyPreset) return launch();
    return bili.applyPreset(path.join(logDir, sid ? 'bili-resume' : 'bili-new'), launch);
  };
  let result = await run(target);
  let note = '';

  // Pinned sessions never fall back. A task that depends on the history must stay on that ID.
  const message = last(result.events.filter((e) => e.type === 'error'))?.message;
  const stderr = result.exit !== 0 ? tailLines(stderrPath, 10) : [];
  const why = message || stderr.join(' ');
  const locked = [message, ...stderr].some(line => isSessionLocked(line, target));
  const gone = message ? isSessionMissing(message, target) : stderr.some(line => isSessionMissing(line, target));
  const fallback = !pinned && target && result.exit !== 0 && !turnStarted(result.events) && (locked || gone);
  if (fallback) {
    fs.renameSync(eventsPath, path.join(logDir, 'events-attempt1.jsonl'));
    fs.renameSync(stderrPath, path.join(logDir, 'stderr-attempt1.log'));
    if (basePatch || bili.overlay) fs.renameSync(path.join(logDir, 'patch.yml'), path.join(logDir, 'patch-attempt1.yml'));
    if (gone && !locked) {
      note = M.gone(target);
    } else {
      note = M.locked(target, why);
      updateCurrent = false;
    }
    how = M.howFallback;
    before = null;
    // A fallback is a different conversation. Only a flag or default applies.
    bili = planBili(null);
    result = await run(null);
  }
  const { events } = result;
  // A dsh that exits 0 without a single event did not run the task (e.g. a too-old Node).
  let exit = result.exit === 0 && !events.length ? 1 : result.exit;
  const elapsed = Math.round((Date.now() - started.getTime()) / 1000);

  const sessionEv = events.find((e) => e.type === 'session');
  const final = last(events.filter((e) => e.type === 'final'));
  const turnEnd = last(events.filter((e) => e.type === 'status' && e.phase === 'turn_end'));
  const errorEv = last(events.filter((e) => e.type === 'error'));
  const toolCalls = events.filter((e) => e.type === 'tool_call');
  const answer = final?.text || '';
  fs.writeFileSync(path.join(logDir, 'answer.md'), answer);

  let reason = '';
  if (errorEv) {
    reason = `error: ${errorEv.message}`;
  } else if (turnEnd?.reason) {
    reason = turnEnd.reason.kind;
    const er = turnEnd.reason.error;
    if (er) reason += `: ${[er.code, er.message].filter(Boolean).join(' ')}`;
  } else if (!events.length) {
    reason = `dsh printed no events (${runtime.command})`;
  }

  const sid = sessionEv?.sessionId || null;
  const didStart = turnStarted(events);
  const confirmed = sid && didStart && (!final?.sessionId || final.sessionId === sid)
    && (fallback ? sid !== target : !target || sid === target);
  if (pinned && exit === 0 && !confirmed) {
    reason = 'DSH did not confirm the requested session ID';
    exit = 1;
  }
  let choiceWarning;
  const outcomes = [turnEnd?.reason, final?.reason].filter(Boolean);
  const completed = outcomes.length > 0 && outcomes.every(outcome => (outcome.kind ?? outcome) === 'completed');
  if (exit === 0 && didStart && (!final && !turnEnd || outcomes.length && !completed)) {
    reason = 'DSH did not confirm turn completion';
    exit = 1;
  }
  if (exit === 0 && confirmed && completed && !errorEv && bili.choice.biliSource !== 'session') {
    try { saveBiliChoice(home, sid, bili.choice.withBili, bili.choice.biliPreset); }
    catch (err) {
      // The task already ran. A metadata write failure must not invite a retry.
      choiceWarning = cfg.lang === 'en' ? 'Task completed. Could not save the Bili choice. ' + err.message
        : '任务已完成，但未能保存 Bili 选择。' + err.message;
    }
  }
  if (confirmed && updateCurrent) saveCurrent(workDir, sid);
  if (confirmed && !pinned && cfg.attachToWorkspaces) queueAttach(sid, workDir);

  const lines = [M.title, M.status(exit === 0 ? M.done : M.failed, exit, elapsed, reason)];
  lines.push(`DSH: ${runtime.kind} ${runtime.version || '?'} / ${profile} · billion-context: ${bili.plugin}`);
  if (choiceWarning) lines.push(M.note(choiceWarning));
  if (bili.choice.biliChange && didStart) lines.push(M.note(cfg.lang === 'en'
    ? 'Changing Bili mid-session may lower the prompt cache hit rate. Keep the same setting on later turns.'
    : '中途切换 Bili 可能降低缓存命中率。建议后续保持同一设置。'));
  if (sid) lines.push(M.session(sid, how));
  if (pinned && exit !== 0) lines.push(M.note(cfg.lang === 'en'
    ? 'Pinned ' + target + ' failed. No replacement session was started.'
    : '指定会话 ' + target + ' 执行失败，未切换到新会话。'));
  if (pinned && exit !== 0 && locked && !didStart) lines.push(M.note(lockHint(cfg.lang)));
  if (note) lines.push(M.note(note));
  // Accounting is best-effort. A completed task must never be retried because
  // an optional local statistics file could not be read or written.
  if (confirmed) {
    try {
      const after = sessionHistory(sid);
      const record = dispatchRecord({ before, after, profile, plugin: bili.plugin, biliPreset: bili.choice.biliPreset, toolCalls, diagnostics: observation?.(sid) });
      if (record.requests) {
        const prompt = record.hit + record.miss;
        const pct = prompt ? Math.round(100 * record.hit / prompt) : 0;
        lines.push(M.usage(record.requests, prompt, record.hit, pct, record.out, record.lastPromptTokens));
        const c = estimateCost(record, started, cfg.pricing);
        lines.push(M.cost({ ...c, zoneLabel: M.zone(c.timeZone) }));
      }
      appendRecord(sid, record, home);
      const stats = sessionStats(sid, cfg, home, after);
      lines.push(...formatStats(stats, cfg.lang));
      const ctx = stats.usage.lastPromptTokens;
      if (cfg.contextWarnTokens > 0 && ctx > cfg.contextWarnTokens) lines.push(M.bigContext(ctx, cfg.contextWarnTokens));
      fs.writeFileSync(path.join(logDir, 'session-stats.json'), JSON.stringify(stats, null, 2), { mode: 0o600 });
    } catch {
      lines.push(M.note(cfg.lang === 'en' ? 'Session statistics unavailable. This does not change the task result.'
        : '会话统计未能完整保存或读取，任务结果不受影响。'));
    }
  }
  lines.push(M.dir(workDir, effectiveMode), M.logs(logDir), M.tools(toolCalls.length));
  for (const c of toolCalls.slice(0, maxToolLines)) {
    const { type, ...rest } = c;
    let s = JSON.stringify(rest);
    if (s.length > 160) s = s.slice(0, 160) + '…';
    lines.push(`  - ${s}`);
  }
  if (toolCalls.length > maxToolLines) lines.push(M.moreTools(toolCalls.length - maxToolLines));
  if (/no API key|MISSING_CREDENTIAL/i.test(reason)) lines.push(M.keyHint);
  if (exit !== 0) {
    const err = tailLines(stderrPath, 10);
    if (err.length) lines.push(M.stderr, ...err);
  }
  lines.push(M.answer, answer || M.none);
  process.stdout.write(lines.join('\n') + '\n');
  return exit === 0 ? 0 : 1;
}

function usage(msg) {
  process.stderr.write(`ds-task: ${msg}\n\n${HELP}\n`);
  return 2;
}

if (process.argv[1] && process.argv[1] !== '-' && fileURLToPath(import.meta.url) === fs.realpathSync(process.argv[1])) {
  main().then(
    (code) => { process.exitCode = code; },
    (e) => { process.stderr.write(`ds-task: ${e.message}\n`); process.exitCode = 1; },
  );
}
