#!/usr/bin/env node
// Opt-in, billable integration experiment. Never uses an existing conversation.
import fs from 'node:fs';
import os from 'node:os';
import net from 'node:net';
import { once } from 'node:events';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import { desktopDefaults } from '../../skill/dsh-native/desktop-status.mjs';
import { sessionUsage } from '../../skill/dsh-native/session-usage.mjs';
import { stageBiliPackage } from './stage-bili.mjs';
import { summarize } from './metrics.mjs';
import { workload, grade } from './tasks.mjs';

const { values: opt } = parseArgs({ options: {
  live: { type: 'boolean' }, arm: { type: 'string' }, trial: { type: 'string' },
  saved: { type: 'boolean' }, output: { type: 'string' }, lines: { type: 'string', default: '1300' },
  followups: { type: 'string', default: '0' },
} });
const { arm, trial } = opt;
const lines = Number(opt.lines);
const followups = Number(opt.followups);
if (!opt.live || !['native', 'bili', 'early'].includes(arm) || !/^[a-zA-Z0-9-]{1,24}$/.test(trial ?? '') ||
    !opt.output || !Number.isInteger(lines) || lines < 1 || lines > 1600 ||
    !Number.isInteger(followups) || followups < 0 || followups > 36) {
  console.error('Billable, isolated DeepSeek test. Usage: node scripts/lab/run.mjs --live --arm native|bili|early --trial NAME --output NEW.jsonl [--lines 1300] [--followups 0] [--saved]');
  process.exit(2);
}
const desktop = { path: desktopDefaults().path };
const original = process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
const credentials = path.resolve(original, '.credentials.yaml');
if (opt.saved ? !fs.existsSync(credentials) : !process.env.DEEPSEEK_API_KEY) throw Error('Missing requested DSH credentials');
const report = fs.openSync(path.resolve(opt.output), 'wx', 0o600);
const root = fs.realpathSync.native(os.tmpdir());
const home = fs.realpathSync.native(fs.mkdtempSync(path.join(root, 'dsh-lab-')));
if (path.dirname(home) !== root || !path.basename(home).startsWith('dsh-lab-')) throw Error('Unexpected temporary folder');
const work = path.join(home, 'work');
const dsh = path.join(home, '.dsh');
const seeded = arm !== 'native';
const env = {
  ...Object.fromEntries(['PATH', 'SystemRoot', 'ComSpec', 'PATHEXT', 'WINDIR', 'LANG']
    .filter(k => process.env[k]).map(k => [k, process.env[k]])),
  HOME: home, USERPROFILE: home, LOCALAPPDATA: home, APPDATA: home, TEMP: home, TMP: home, TMPDIR: home,
  XDG_CONFIG_HOME: path.join(home, 'config'), XDG_DATA_HOME: path.join(home, 'data'),
  XDG_STATE_HOME: path.join(home, 'state'), XDG_CACHE_HOME: path.join(home, 'cache'),
  DSH_HOME: dsh, DSH_TELEMETRY_DISABLED: '1', DSH_AGENTS_HOME: path.join(home, '.agents'),
  BILI_CONFIG_FILE: path.join(home, 'bili.json'), BILI_SQLITE_AUTO_DOWNLOAD: '0',
  ACP_LOG_FILE: path.join(home, 'plugin.log'), ACP_AUTO_UPDATE: '0',
  BILI_ADVISORY_CHECK: '0', BILI_RELEASE_NOTES_CHECK: '0',
  BILI_RELEASE_NOTES_URL: 'http://127.0.0.1:1', BILI_ADVISORY_URL: 'http://127.0.0.1:1',
  BILI_NOTICES_URL: 'http://127.0.0.1:1', BILI_UPDATE_POLICY_URL: 'http://127.0.0.1:1',
};
if (!opt.saved) env.DEEPSEEK_API_KEY = process.env.DEEPSEEK_API_KEY;
process.env.DSH_HOME = dsh; // Reads of sessionUsage below refer only to the temporary log.
const agent = { provider: 'deepseek-official', model: 'deepseek-flash', reasoningEffort: 'max', maxTokens: 4096 };
const rows = [];
let previousLogSize = 0;
function diagnostics() {
  if (!seeded || !fs.existsSync(env.ACP_LOG_FILE)) return null;
  const log = fs.readFileSync(env.ACP_LOG_FILE);
  const delta = log.subarray(previousLogSize <= log.length ? previousLogSize : 0).toString();
  previousLogSize = log.length;
  return {
    intervals: [...new Set(Array.from(delta.matchAll(/nudge .*?interval=(\d+)/g), m => Number(m[1])))],
    tier1: (delta.match(/nudge INJECT T1:/g) || []).length,
    nudges: (delta.match(/nudge INJECT(?:-ESC)? T[123]:/g) || []).length,
    applied: (delta.match(/tool compress executed via plugin .*?outcome=applied\)/g) || []).length,
    ranges: Array.from(delta.matchAll(/Compressed (m\d+–m\d+) → \d+ block/g), m => m[1]),
  };
}
function record(data) {
  const json = JSON.stringify(data);
  fs.writeSync(report, json + '\n');
  console.log(json);
}
function execute(args) {
  const run = spawnSync(process.execPath, args, { env, cwd: work, timeout: 240000, encoding: 'utf8', windowsHide: true, maxBuffer: 4e6 });
  if (run.status !== 0) {
    // Never include raw prompts, model text, credentials or child logs in reports.
    const tags = (run.stdout + ' ' + run.stderr).match(/insufficient balance|MISSING_CREDENTIAL|no api key|invalid api key|401|403|402|429|timeout|ECONN\w+|fetch failed|EPERM|ENOENT|EACCES|EBUSY|permissions|patch|profile|cannot find|not registered|unknown plugin|invalid|not found|turn completion|rate limit|sandbox|context length|max_tokens|too large/gi) ?? [];
    throw Error('dispatch failed at turn ' + (rows.length + 1) + ' exit=' + run.status + ' ' + (run.error?.code ?? '') + ' ' + [...new Set(tags)].join(','));
  }
  return run.stdout;
}
try {
  fs.mkdirSync(work);
  execute([fileURLToPath(new URL('../install.mjs', import.meta.url)), '--target', 'both']);
  const cfg = { agent, desktop, runtime: 'desktop', lang: 'en', permissionMode: 'read-only',
    attachToWorkspaces: false, reuseSavedCredentials: !!opt.saved };
  if (arm === 'early') {
    cfg.biliConfigFile = env.BILI_CONFIG_FILE;
    delete env.BILI_CONFIG_FILE;
    fs.writeFileSync(cfg.biliConfigFile, JSON.stringify({ compress: { nudgeGrowthTokens: 25000 } }));
  }
  fs.writeFileSync(path.join(dsh, 'dispatch-config.json'), JSON.stringify(cfg));
  const profile = path.join(dsh, 'profiles', 'headless');
  fs.mkdirSync(profile, { recursive: true });
  const auth = opt.saved ? '- id: credentials\n  config: ' + JSON.stringify({ path: credentials.replaceAll('\\', '/'), watch: false }) + '\n' : '';
  fs.writeFileSync(path.join(profile, 'cordis.patch.yml'), auth + '- id: session-title-llm\n  disabled: true\n');
  const version = seeded ? stageBiliPackage(dsh, path.join(original, 'profiles', 'desktop', 'node_modules')) : null;
  if (seeded && version !== '0.1.219') throw Error('Unsupported test plugin');
  if (seeded) {
    // Start the isolated plugin away from the user's regular port zone.
    const server = net.createServer();
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    env.BILI_ZONE_PORT = String(server.address().port);
    server.close();
    await once(server, 'close');
  }
  const tasks = workload(trial + '-' + arm, lines, followups);
  let sid, prev = sessionUsage(null);
  const logs = path.join(dsh, 'dispatch-logs');
  const known = new Set();
  for (const [index, task] of tasks.entries()) {
    const turn = index + 1;
    const client = index % 2 === 0 ? 'claude' : 'codex';
    const entry = path.join(home, client === 'claude' ? '.claude' : '.agents', 'skills', 'dsh-native', 'ds-task.mjs');
    const args = [entry, '--workdir', work, '--mode', 'read-only'];
    if (sid) args.push('--session-id', sid);
    else args.push('--new-session', seeded ? '--with-bili' : '--no-bili-overlay');
    const info = JSON.parse(execute([...args, '--dry-run']));
    if (info.biliConfigSource !== (seeded ? (arm === 'early' ? 'config' : 'environment') : 'inactive') ||
        info.version !== '0.3.0-rc.2' || info.runtime !== 'desktop' || info.profile !== 'headless' ||
        info.sessionId !== (sid ?? null) || info.withBili !== seeded || info.biliSource !== (sid ? 'session' : 'flag') ||
        (seeded ? info.billionContext.headless !== 'desktop-overlay' : !['not-listed','profile-not-initialized'].includes(info.billionContext.headless))) {
      throw Error('Unexpected runtime, overlay or session choice at turn ' + turn);
    }
    if (!index) record({ type: 'run', trial, arm, lines, followups, desktop: info.version, version, agent, start: new Date() });
    const input = path.join(home, 'brief.txt');
    fs.writeFileSync(input, task.prompt);
    const start = Date.now();
    execute([...args, '--task-file', input]);
    const elapsedMs = Date.now() - start;
    const files = fs.readdirSync(logs).filter(name => !known.has(name));
    if (files.length !== 1) throw Error('Ambiguous logs');
    known.add(files[0]);
    const log = path.join(logs, files[0]);
    const events = fs.readFileSync(path.join(log, 'events.jsonl'), 'utf8').trim().split(/\r?\n/).map(JSON.parse);
    const actual = events.find(e => e.type === 'session')?.sessionId;
    if (!actual || (sid && actual !== sid)) throw Error('Session changed');
    sid = actual;
    const usage = sessionUsage(sid);
    if (!usage.found || usage.requests <= prev.requests) throw Error('No usage at turn ' + turn);
    const tools = events.filter(e => e.type === 'tool_call').map(e => e.tool ?? e.name ?? 'unknown');
    const row = { arm, turn, client, requests: usage.requests - prev.requests, hit: usage.cacheReadTokens - prev.cacheReadTokens,
      miss: usage.inputTokens + usage.cacheWriteTokens - prev.inputTokens - prev.cacheWriteTokens, out: usage.outputTokens - prev.outputTokens,
      lastPromptTokens: usage.lastPromptTokens, elapsedMs, tools, diagnostics: diagnostics(),
      score: grade(fs.readFileSync(path.join(log, 'answer.md'), 'utf8'), task.answers) };
    // Read with the other client's installed copy. Compare against independent
    // counters from DSH events, the committed history and the private test log.
    const peer = path.join(home, client === 'claude' ? '.agents' : '.claude', 'skills', 'dsh-native', 'ds-task.mjs');
    const stats = JSON.parse(execute([peer, '--session-stats', '--session-id', sid]));
    const { monitor, usage: u } = stats;
    const latest = monitor.latest;
    if (stats.sessionId !== sid || !u.complete || u.turns !== turn || u.requests !== usage.requests ||
        u.hit !== usage.cacheReadTokens || u.miss !== usage.inputTokens + usage.cacheWriteTokens || u.out !== usage.outputTokens ||
        monitor.dispatches !== turn || latest?.turn !== turn || latest.requests !== row.requests ||
        latest.hit !== row.hit || latest.miss !== row.miss || latest.out !== row.out ||
        latest.compressAttempts !== tools.filter(t => t === 'compress').length || latest.observed !== seeded ||
        (seeded && (latest.applied !== row.diagnostics?.applied || latest.nudges !== row.diagnostics?.nudges ||
          latest.nudgeIntervalTokens !== (arm === 'early' ? 25000 : 50000)))) {
      throw Error('Session stats disagree with the isolated reference at turn ' + turn);
    }
    const total = summarize([...rows, row]);
    if (u.hitPct !== total.hitPct || u.costCNY == null || u.costCNY < total.offPeakCNY - 1e-6 ||
        u.costCNY > total.peakCNY + 1e-6 || u.lastPromptTokens !== usage.lastPromptTokens ||
        monitor.compressAttempts !== total.compress || monitor.decompressAttempts !== total.decompress) {
      throw Error('Session totals disagree with the reference at turn ' + turn);
    }
    row.stats = { checked: true, costCNY: u.costCNY, hitPct: u.hitPct, peakPromptTokens: u.peakPromptTokens,
      nudgeIntervalTokens: latest.nudgeIntervalTokens, warnings: stats.warnings };
    record(row);
    rows.push(row);
    prev = usage;
    if (total.requests > 28 + followups || total.peakCNY > 2 || usage.lastPromptTokens > 420000) throw Error('Trial budget guard reached');
  }
  record({ type: 'summary', arm, ...summarize(rows) });
} finally {
  fs.closeSync(report);
  if (seeded) await new Promise(resolve => setTimeout(resolve, 15000));
  fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
}
