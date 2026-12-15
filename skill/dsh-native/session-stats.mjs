// Usage comes from DSH. Bili receipts and tool calls are visible only during
// monitored dispatches. A missing receipt never proves that no fold occurred.
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { BILI_INTERVALS } from './bili.mjs';
import { isPeak } from './pricing.mjs';
import { dshHome, sessionHistory } from './session-usage.mjs';

const valid = n => Number.isSafeInteger(n) && n >= 0;
const comparable = history => history.complete || history.onlyMissingTime;
const prompt = r => r.hit + r.miss;
const percent = r => prompt(r) ? 100 * r.hit / prompt(r) : null;
const round = n => Math.round(n * 100) / 100;
const amount = (r, p) => (r.hit * p.cacheHit + r.miss * p.cacheMiss + r.out * p.output) / 1e6;

function totals(rows) {
  const sum = { requests: rows.length, hit: 0, miss: 0, out: 0 };
  let peak = null;
  for (const r of rows) {
    sum.hit += r.hit;
    sum.miss += r.miss;
    sum.out += r.out;
    peak = Math.max(peak ?? 0, prompt(r));
  }
  return { ...sum, input: prompt(sum), hitPct: prompt(sum) ? round(percent(sum)) : null,
    firstPromptTokens: rows.length ? prompt(rows[0]) : null,
    lastPromptTokens: rows.length ? prompt(rows.at(-1)) : null, peakPromptTokens: peak };
}

export function summarizeUsage(history, pricing) {
  const { found, complete, turns, requests } = history;
  const rates = { peak: 0, offPeak: 0, unknown: 0 };
  let low = 0, high = 0;
  for (const r of requests) {
    if (r.at == null) {
      rates.unknown++;
      const a = amount(r, pricing.peak), b = amount(r, pricing.offPeak);
      low += Math.min(a, b);
      high += Math.max(a, b);
    } else {
      const rate = isPeak(new Date(r.at), pricing) ? 'peak' : 'offPeak';
      rates[rate]++;
      const cost = amount(r, pricing[rate]);
      low += cost;
      high += cost;
    }
  }
  const counts = totals(requests);
  // Legacy input-only records provide context but cannot be billed.
  if (history.partialPromptTokens != null) {
    counts.lastPromptTokens = history.partialPromptTokens;
    counts.peakPromptTokens = Math.max(counts.peakPromptTokens ?? 0, history.partialPromptTokens);
  }
  return { found, complete, turns, ...counts, rates,
    costCNY: requests.length && !rates.unknown ? low : null,
    costRangeCNY: requests.length && rates.unknown ? [low, high] : null };
}

// Only attribute an append to this dispatch if it extends the exact same
// history by one turn. A missing baseline on resume is not a new session.
function addedRequests(before, after) {
  if (!comparable(after) || (before && !comparable(before)) || after.turns !== (before?.turns ?? 0) + 1) return null;
  const old = before?.requests ?? [];
  if (after.requests.length <= old.length || old.some((r, i) => {
    const a = after.requests[i];
    return r.at !== a.at || r.turn !== a.turn || r.hit !== a.hit || r.miss !== a.miss || r.out !== a.out;
  })) return null;
  const added = after.requests.slice(old.length);
  return added.every(r => r.turn === after.turns) ? totals(added) : null;
}

export function dispatchRecord({ before, after, profile, plugin, biliPreset, toolCalls, diagnostics }) {
  const delta = addedRequests(before, after);
  const observed = diagnostics?.observed === true;
  const calls = name => toolCalls.filter(e => (e.tool ?? e.name) === name).length;
  return {
    profile, bili: ['desktop-overlay', 'listed'].includes(plugin),
    ...(biliPreset ? { biliPreset } : {}),
    turn: delta ? after.turns : null, requests: delta?.requests ?? null,
    hit: delta?.hit ?? null, miss: delta?.miss ?? null, out: delta?.out ?? null,
    firstPromptTokens: delta?.firstPromptTokens ?? null, lastPromptTokens: delta?.lastPromptTokens ?? null,
    compressAttempts: calls('compress'), decompressAttempts: calls('decompress'),
    nudgeIntervalTokens: observed ? diagnostics.nudgeIntervalTokens ?? null : null,
    observed, nudges: observed ? diagnostics.nudges : null, applied: observed ? diagnostics.applied : null,
  };
}

const fields = ['turn', 'requests', 'hit', 'miss', 'out', 'firstPromptTokens', 'lastPromptTokens'];
// Whitelist the schema on read as well as write. A damaged record is a gap.
function clean(r) {
  if (!['sdk-preset', 'headless'].includes(r?.profile) || typeof r.bili !== 'boolean' ||
      typeof r.observed !== 'boolean' || !valid(r.compressAttempts) || !valid(r.decompressAttempts) ||
      !(r.observed ? valid(r.nudges) && valid(r.applied) : r.nudges === null && r.applied === null) ||
      !(r.turn === null ? fields.every(k => r[k] === null) : r.turn && r.requests && fields.every(k => valid(r[k])))) return null;
  const { profile, bili, biliPreset, observed, nudges, applied, compressAttempts, decompressAttempts } = r;
  if (biliPreset != null && (!bili || typeof biliPreset !== 'string' || !Object.hasOwn(BILI_INTERVALS, biliPreset))) return null;
  return { profile, bili, ...(biliPreset ? { biliPreset } : {}), observed, nudges, applied, compressAttempts, decompressAttempts,
    nudgeIntervalTokens: observed && valid(r.nudgeIntervalTokens) ? r.nudgeIntervalTokens : null,
    ...Object.fromEntries(fields.map(k => [k, r[k]])) };
}

function fileFor(id, home) {
  const dir = path.join(home, 'dispatch-stats');
  const file = path.join(dir, createHash('sha256').update(id).digest('hex') + '.jsonl');
  // Never follow an unexpected link into another profile or append to a pipe.
  const parent = fs.lstatSync(dir, { throwIfNoEntry: false });
  if (parent && !parent.isDirectory()) throw Error('Invalid dispatch-stats directory');
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (stat && (!stat.isFile() || stat.nlink !== 1)) throw Error('Invalid dispatch-stats file');
  return file;
}

export function appendRecord(id, record, home = dshHome()) {
  const file = fileFor(id, home);
  const data = clean(record);
  if (!data) throw Error('Invalid session counters');
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  // Isolate a torn final entry after interruption, preserving valid JSONL.
  const { O_APPEND, O_CREAT, O_RDWR, O_NOFOLLOW = 0 } = fs.constants;
  const fd = fs.openSync(file, O_APPEND | O_CREAT | O_RDWR | O_NOFOLLOW, 0o600);
  try {
    const { size } = fs.fstatSync(fd);
    const last = Buffer.alloc(1);
    if (size) fs.readSync(fd, last, 0, 1, size - 1);
    const prefix = size && last[0] !== 10 ? '\n' : '';
    fs.writeSync(fd, prefix + JSON.stringify(data) + '\n');
  } finally { fs.closeSync(fd); }
}

function readRecords(id, home) {
  let text;
  try { text = fs.readFileSync(fileFor(id, home), 'utf8'); }
  catch (e) { if (e.code === 'ENOENT') return []; throw e; }
  return text.split('\n').filter(s => s.trim()).map(s => {
    try { return clean(JSON.parse(s)); } catch { return null; }
  });
}

export function sessionStats(sessionId, cfg, home = dshHome(), history = sessionHistory(sessionId, home)) {
  const usage = summarizeUsage(history, cfg.pricing);
  const monitor = { dispatches: 0, damagedRecords: 0, observedDispatches: 0, nudges: null,
    compressAttempts: 0, decompressAttempts: 0, confirmedFolds: null, lastFold: null,
    consecutiveNudgedTurns: 0, cacheDropPoints: null, latest: null };
  for (const r of readRecords(sessionId, home)) {
    const prev = monitor.latest;
    monitor.latest = r;
    monitor.cacheDropPoints = null;
    const adjacent = prev?.turn != null && r?.turn === prev.turn + 1;
    if (!adjacent || !r?.nudges || r.applied) monitor.consecutiveNudgedTurns = 0;
    if (!r) { monitor.damagedRecords++; continue; }
    monitor.dispatches++;
    monitor.compressAttempts += r.compressAttempts;
    monitor.decompressAttempts += r.decompressAttempts;
    if (adjacent && r.miss > prev.miss && percent(prev) !== null && percent(r) !== null) {
      monitor.cacheDropPoints = round(Math.max(0, percent(prev) - percent(r)));
    }
    if (!r.observed) continue;
    monitor.observedDispatches++;
    monitor.nudges = (monitor.nudges ?? 0) + r.nudges;
    monitor.confirmedFolds = (monitor.confirmedFolds ?? 0) + r.applied;
    if (r.applied) {
      monitor.lastFold = { turn: r.turn, firstPromptTokens: r.firstPromptTokens,
        lastPromptTokens: r.requests > 1 ? r.lastPromptTokens : null };
    } else if (r.nudges && r.turn) monitor.consecutiveNudgedTurns++;
  }
  const warnings = [];
  const selected = monitor.latest?.biliPreset;
  if (selected && monitor.latest.nudgeIntervalTokens !== BILI_INTERVALS[selected]) {
    warnings.push(monitor.latest.nudgeIntervalTokens == null ? 'bili-preset-unverified' : 'bili-preset-mismatch');
  }
  // A later turn outside the dispatcher breaks both comparisons.
  if (!comparable(history) || !usage.turns || usage.turns !== monitor.latest?.turn) {
    monitor.consecutiveNudgedTurns = 0;
    monitor.cacheDropPoints = null;
  }
  if (cfg.biliNudgeWarnTurns > 0 && monitor.consecutiveNudgedTurns >= cfg.biliNudgeWarnTurns) warnings.push('nudges-without-fold');
  if (cfg.cacheDropWarnPoints > 0 && monitor.cacheDropPoints >= cfg.cacheDropWarnPoints) warnings.push('cache-drop');
  return { sessionId, usage, monitor, warnings };
}

export function formatStats({ usage: u, monitor: m, warnings }, lang) {
  const en = lang === 'en';
  const lines = [];
  if (u.requests) {
    const cost = u.costRangeCNY ? u.costRangeCNY.map(c => c.toFixed(4)).join('–') : u.costCNY.toFixed(4);
    const label = u.complete ? '' : en ? ' (partial)' : '（记录不完整）';
    const pct = u.hitPct == null ? '?' : u.hitPct + '%';
    lines.push(en
      ? 'Session' + label + ': ' + (u.turns ?? '?') + ' turns, ' + u.requests + ' requests, latest/peak input ' + u.lastPromptTokens + '/' + u.peakPromptTokens + ' tokens, cache hit ' + pct + ', ~CNY ' + cost
      : '会话累计' + label + '：' + (u.turns ?? '?') + ' 轮，' + u.requests + ' 次请求，最近/峰值输入 ' + u.lastPromptTokens + '/' + u.peakPromptTokens + ' tokens，缓存命中 ' + pct + '，约 ¥' + cost);
  }
  if (!u.requests && u.lastPromptTokens != null) {
    lines.push(en ? 'Partial history: last input ' + u.lastPromptTokens + ' tokens, cost unknown.'
      : '会话记录不完整，最近输入 ' + u.lastPromptTokens + ' tokens，费用未知。');
  }
  const r = m.latest;
  if (r?.bili || m.observedDispatches || m.compressAttempts) {
    const observed = r?.observed ? (en ? 'active' : '有插件记录') : (en ? 'unknown' : '未知');
    const interval = r?.nudgeIntervalTokens == null ? '' :
      (en ? ', reminder interval ' : '，提醒间隔 ') + r.nudgeIntervalTokens + ' tokens';
    const f = m.lastFold;
    const change = f?.lastPromptTokens != null ? ' (' + f.firstPromptTokens + ' → ' + f.lastPromptTokens + ' tokens)' : '';
    lines.push(en
      ? 'Bili: latest ' + observed + interval + ', observed ' + m.observedDispatches + '/' + m.dispatches + ' dispatches, nudges ' + (m.nudges ?? '?') + ', compress calls ' + m.compressAttempts + ', confirmed folds ' + (m.confirmedFolds ?? '?') + (f ? ', latest fold turn ' + (f.turn ?? '?') + change : '')
      : 'Bili：本轮' + observed + interval + '，已观测 ' + m.observedDispatches + '/' + m.dispatches + ' 次派发，提醒 ' + (m.nudges ?? '?') + ' 次，尝试压缩 ' + m.compressAttempts + ' 次，确认折叠 ' + (m.confirmedFolds ?? '?') + ' 次' + (f ? '，最近在第 ' + (f.turn ?? '?') + ' 轮' + change : ''));
  }
  if (warnings.includes('bili-preset-unverified')) lines.push(en
    ? 'Bili preset ' + r.biliPreset + ' requested. No interval was observed.'
    : '已请求 Bili 预设 ' + r.biliPreset + '，本轮未观测到间隔，暂时无法核实。');
  if (warnings.includes('bili-preset-mismatch')) lines.push(en
    ? 'Bili preset ' + r.biliPreset + ' differs from the observed interval. Check provider and model overrides.'
    : 'Bili 预设 ' + r.biliPreset + ' 与实测间隔不符，请检查服务商或模型配置是否另设间隔。');
  if (warnings.includes('nudges-without-fold')) lines.push(en
    ? 'Note: nudges without a confirmed fold for ' + m.consecutiveNudgedTurns + ' consecutive turns.'
    : '提示：连续 ' + m.consecutiveNudgedTurns + ' 轮收到提醒，尚未确认折叠。');
  if (warnings.includes('cache-drop')) lines.push(en
    ? 'Note: cache hit rate fell by ' + m.cacheDropPoints + ' percentage points and uncached input grew.'
    : '提示：缓存命中率较上轮下降 ' + m.cacheDropPoints + ' 个百分点，未命中输入增加。');
  return lines;
}
