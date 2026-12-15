// Token totals for one dsh session, read from its log under $DSH_HOME/sessions (default ~/.dsh).
// Read-only: safe to run while another process holds the session's write lock.
//
//   node session-usage.mjs <sessionId>
//   -> {"found":true,"requests":n,"inputTokens":..,"cacheReadTokens":..,"cacheWriteTokens":..,"outputTokens":..,"lastPromptTokens":..}
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

export function dshHome() {
  return process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
}

export function findLog(dir, id) {
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return null; }
  for (const e of entries) {
    if (!e.isDirectory()) continue;
    const f = path.join(dir, e.name);
    if (e.name === id) {
      const generation = (n) => Number(n.match(/\.v(\d+)\./)?.[1] ?? 0);
      const logs = fs.readdirSync(f).filter((n) => /^session(?:\.v\d+)?\.jsonl(\.zstd)?$/.test(n))
        .sort((a, b) => generation(a) - generation(b));
      if (logs.length) return path.join(f, logs[logs.length - 1]);
    }
    const hit = findLog(f, id);
    if (hit) return hit;
  }
  return null;
}

// DSH writes concatenated Zstandard frames. Node may decode only the first
// frame, or silently return a prefix for a torn one. Walk block sizes (RFC
// 8878 §3.1.1) instead of searching for magic bytes inside compressed data.
function frameEnd(raw, pos) {
  if (pos + 5 > raw.length || raw.readUInt32LE(pos) !== 0xfd2fb528) return null;
  const flags = raw[pos + 4];
  if (flags & 0x18) return null;
  const single = !!(flags & 0x20);
  const dictionary = [0, 1, 2, 4][flags & 3];
  const size = [single ? 1 : 0, 2, 4, 8][flags >>> 6];
  pos += 5 + (single ? 0 : 1) + dictionary + size;
  while (pos + 3 <= raw.length) {
    const block = raw.readUIntLE(pos, 3);
    const kind = (block >>> 1) & 3;
    if (kind === 3) return null;
    pos += 3 + (kind === 1 ? 1 : block >>> 3); // RLE has one stored byte.
    if (block & 1) {
      if (flags & 4) pos += 4; // checksum
      return pos <= raw.length ? pos : null;
    }
  }
  return null;
}

function decodeFrames(raw) {
  if (typeof zlib.zstdDecompressSync !== 'function') {
    throw new Error('this Node.js has no zstd support (need 22.15+ / 23.8+)');
  }
  const chunks = [];
  let pos = 0;
  while (pos < raw.length) {
    const end = frameEnd(raw, pos);
    if (end == null) break;
    try { chunks.push(zlib.zstdDecompressSync(raw.subarray(pos, end))); } catch { break; }
    pos = end;
  }
  return { text: Buffer.concat(chunks).toString('utf8'), complete: pos === raw.length };
}

export function decompressFrames(raw, { requireComplete = false } = {}) {
  const decoded = decodeFrames(raw);
  if (requireComplete && !decoded.complete) {
    throw new Error('Incomplete or corrupt zstd session log. Cannot resume safely.');
  }
  return decoded.text;
}

const count = n => Number.isSafeInteger(n) && n >= 0;
const ordinal = n => count(n) && n > 0 ? n : null;

// DSH 0.3's token meter uses the final usage chunk for an attempt that did
// not commit a message. Multiple samples in one stream are cumulative.
function usageOf(data) {
  if (data?.usage !== undefined) return data.usage;
  if (!Array.isArray(data?.stream)) return undefined;
  return data.stream.findLast(x => x?.type === 'chunk' && x.chunk?.type === 'usage')?.chunk.usage;
}

function readSession(id, home, totals) {
  const history = { found: false, complete: false, turns: null, requests: [] };
  if (!id) return history;
  let decoded;
  try {
    const log = findLog(path.join(home, 'sessions'), id);
    if (!log) return history;
    history.found = true;
    const raw = fs.readFileSync(log);
    decoded = log.endsWith('.zstd') ? decodeFrames(raw) : { text: raw.toString('utf8'), complete: true };
  } catch { return history; }

  let openTurn = null;
  let lastStep = null;
  let previousSeq = null;
  let partialPromptTokens;
  history.complete = decoded.complete && decoded.text.length > 0;
  for (const line of decoded.text.replace(/^\uFEFF/, '').split('\n')) {
    if (!line.trim()) continue;
    let event;
    try { event = JSON.parse(line); } catch { /* invalid event below */ }
    if (typeof event?.type !== 'string') {
      history.complete = false;
      partialPromptTokens = undefined;
      continue;
    }
    const { type, data, seq, time } = event;
    if (type === 'session') {
      if (event.id != null && event.id !== id) return { found: true, complete: false, turns: null, requests: [] };
      history.turns ??= 0;
      continue;
    }
    if (count(seq)) {
      if (previousSeq != null && seq !== previousSeq + 1) {
        history.complete = false;
        partialPromptTokens = undefined;
      }
      previousSeq = seq;
    }
    if (type === 'turn/start' || type === 'step/start' || type === 'llm/retry-started' || type === 'request/header') {
      partialPromptTokens = undefined;
    }
    if (type === 'llm/retry-started') lastStep = null;
    if (type === 'turn/start' || type === 'turn/end') {
      const turn = ordinal(data?.turn);
      if (!turn || (openTurn && (type === 'turn/start' || openTurn !== turn))) history.complete = false;
      if (turn) history.turns = Math.max(history.turns ?? 0, turn);
      openTurn = type === 'turn/start' ? turn : null;
      continue;
    }
    if (type !== 'assistant/message' && type !== 'assistant/attempt') continue;
    partialPromptTokens = undefined;
    const turn = data?.turn == null ? openTurn : ordinal(data.turn);
    const at = count(time) && time <= 8.64e15 ? time : null;
    if ((at == null && time != null) || turn == null || (openTurn && turn !== openTurn)) history.complete = false;
    if (turn) history.turns = Math.max(history.turns ?? 0, turn);
    const usage = usageOf(data);
    if (!usage || typeof usage !== 'object') { history.complete = false; continue; }
    const { inputTokens, outputTokens, cacheReadTokens = 0, cacheWriteTokens = 0 } = usage;
    // The original CLI reports committed messages only, including older logs
    // with partial counters. The history API never fills in missing usage.
    if (totals && type === 'assistant/message' && data.usage) {
      totals.requests++;
      for (const key of ['inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens']) {
        if (count(usage[key])) totals[key] += usage[key];
      }
      totals.lastPromptTokens = [inputTokens, cacheReadTokens, cacheWriteTokens].filter(count).reduce((sum, v) => sum + v, 0);
    }
    const validInput = [inputTokens, cacheReadTokens, cacheWriteTokens].every(count) &&
      count(inputTokens + cacheReadTokens + cacheWriteTokens);
    if (!validInput || !count(outputTokens) || !count(inputTokens + cacheReadTokens + cacheWriteTokens + outputTokens)) {
      // Older logs may still prove the latest context size without enough
      // counters to price this request. Never count a missing output as zero.
      if (type === 'assistant/message' && validInput && outputTokens === undefined) {
        partialPromptTokens = inputTokens + cacheReadTokens + cacheWriteTokens;
      }
      history.complete = false;
      continue;
    }
    // Repeated settlements of one step replace its sample until a retry starts.
    const step = turn && count(data.step) ? turn + '/' + data.step : null;
    if (step && step === lastStep) history.requests.pop();
    lastStep = step;
    history.requests.push({ hit: cacheReadTokens, miss: inputTokens + cacheWriteTokens, out: outputTokens, at, turn });
  }
  if (openTurn || history.turns == null) history.complete = false;
  if (history.complete && history.requests.some(r => r.at == null)) {
    history.onlyMissingTime = true;
    history.complete = false;
  }
  if (decoded.complete && !openTurn && partialPromptTokens != null) history.partialPromptTokens = partialPromptTokens;
  if (!history.complete && !history.turns) history.turns = null;
  return history;
}

// Only numerical counters and timing metadata leave the parser.
export function sessionHistory(id, home = dshHome()) {
  return readSession(id, home);
}

export function sessionUsage(id) {
  const totals = { found: false, requests: 0, inputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0, lastPromptTokens: 0 };
  totals.found = readSession(id, dshHome(), totals).found;
  return totals;
}

if (process.argv[1] && process.argv[1] !== '-' && fileURLToPath(import.meta.url) === fs.realpathSync(process.argv[1])) {
  console.log(JSON.stringify(sessionUsage(process.argv[2])));
}
