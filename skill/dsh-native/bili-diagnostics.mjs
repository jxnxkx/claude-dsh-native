import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Parse only a trusted byte range appended to Bili's own log during this run.
// The plugin log has no request IDs or signatures. Never feed it task text,
// model output, stderr, the DSH session history or an entire shared log.
//
// billion-context 0.1.219 emits a local timestamp and two different envelopes.
// The model request has a [sess=...] context. The native tool callback normally
// runs outside that context, but the [session-id] after the version is mandatory.
const HEADER = /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}) \[info\] (?:\[sess=([^\]\s]+)\] )?\[v=0\.1\.219\] \[([^\]\s]+)\] (.+)$/;

// Match the complete diagNudge payload. Plain "idle", pending decisions and
// suppressed reminders show that the plugin ran but do not count as nudges.
const NUDGE = /^nudge (idle|(?:INJECT(?:-ESC|-PENDING)?|ARMED-SUPPRESSED) (T[123])): usage=(?:\d+%|\?) \(\d+\/\d+\), growth=-?\d+\/\d+(?:\.\d+)? \(ref=\d+, interval=(\d+)\), pendingT1=\d+\/\d+(?: model=[^\s,]+)?(?:, surface=off\([^()\r\n]*\))?, reason="[^"\r\n]{0,120}"$/;

// Only the plugin's completed compress tool has this receipt. In particular,
// a model tool request, a decompression, a "partial" result or fold=new in
// usage accounting cannot confirm a successful compression.
// 0.1.219 also reports "applied, reason=noop" for zero newly created blocks.
const RECEIPT = /^\[plugin\] tool compress executed via plugin \(routed by (?:native|body|witness|arb), #1685\) \(\d+ chars, outcome=(applied(?:, reason=noop)?|partial|refused|n\/a)\)$/;

export function parseBiliDiagnosticDetails(text, sessionId) {
  const result = { observed: false, tiers: { T1: 0, T2: 0, T3: 0 }, applied: 0 };
  if (typeof text !== 'string' || typeof sessionId !== 'string' || !sessionId) return result;

  const seen = new Set();
  for (const line of text.split(/\r?\n/)) {
    if (line.length > 4096) continue;
    const header = HEADER.exec(line);
    if (!header) continue;
    const [, timestamp, context, id, message] = header;
    if (id !== sessionId || (context !== undefined && context !== id)) continue;

    const nudge = context && NUDGE.exec(message);
    const receipt = RECEIPT.exec(message);
    if (!nudge && !receipt) continue;
    result.observed = true;
    // Deduplicate repeated records even if one copy lacks the optional context.
    // Separate callbacks can have identical payloads at different times.
    const key = timestamp + ' ' + message;
    if (seen.has(key)) continue;
    seen.add(key);
    if (receipt?.[1] === 'applied') result.applied++;
    // Report only the last interval the plugin actually logged.
    if (nudge && Number.isSafeInteger(Number(nudge[3]))) result.nudgeIntervalTokens = Number(nudge[3]);
    if (nudge && /^INJECT(?:-ESC)? /.test(nudge[1])) result.tiers[nudge[2]]++;
  }
  return result;
}

export function parseBiliDiagnostics(text, sessionId) {
  const { tiers, ...rest } = parseBiliDiagnosticDetails(text, sessionId);
  return { ...rest, nudges: tiers.T1 + tiers.T2 + tiers.T3 };
}

const MAX_BYTES = 8 * 1024 * 1024;
const unknown = () => ({ observed: false, nudges: 0, applied: 0 });

function logPaths(env) {
  if (env.ACP_LOG_FILE !== undefined) return [env.ACP_LOG_FILE];
  const home = (process.platform === 'win32' ? env.USERPROFILE : env.HOME) || os.homedir();
  // The 0.1.219 Desktop proxy uses XDG state. Its older ACP logger has
  // a separate default. Mirrored entries are deduplicated in the parser.
  const state = env.XDG_STATE_HOME || path.join(home, '.local', 'state');
  return [path.join(state, 'billion-context', 'bili.log'), path.join(home, '.pi', 'acp.log')];
}

function regular(stat) {
  return stat?.isFile() && stat.nlink === 1n && stat.ino !== 0n && stat.size <= Number.MAX_SAFE_INTEGER;
}

function sameFile(a, b) {
  return regular(b) && a.dev === b.dev && a.ino === b.ino && a.birthtimeNs === b.birthtimeNs;
}

function snapshot(file) {
  if (!path.isAbsolute(file) || /^[/\\]{2}/.test(file)) return;
  // A drive-relative root like \file is ambiguous across working directories.
  if (process.platform === 'win32' && !/^[a-z]:[/\\]/i.test(file)) return;
  const before = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
  if (!before || regular(before)) return { file, before };
}

// Read by byte offset, never by line number. If the file was replaced, moved,
// truncated or is still changing, skip it instead of scanning old generations.
function appended({ file, before }) {
  const current = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
  if (!regular(current) || (before && !sameFile(before, current))) return '';
  const start = Number(before?.size ?? 0n);
  const length = Number(current.size) - start;
  if (length <= 0 || length > MAX_BYTES) return '';
  const stable = stat => sameFile(current, stat) && current.size === stat.size && current.mtimeNs === stat.mtimeNs;
  const flags = fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK;
  const fd = fs.openSync(file, flags);
  try {
    if (!stable(fs.fstatSync(fd, { bigint: true }))) return '';
    const data = Buffer.allocUnsafe(length);
    for (let n = 0; n < length;) {
      const count = fs.readSync(fd, data, n, length - n, start + n);
      if (!count) return '';
      n += count;
    }
    if (!stable(fs.fstatSync(fd, { bigint: true })) || !stable(fs.lstatSync(file, { bigint: true }))) return '';
    const complete = data.subarray(0, data.lastIndexOf(10) + 1);
    return new TextDecoder('utf-8', { fatal: true }).decode(complete);
  } finally {
    fs.closeSync(fd);
  }
}

// A detached proxy can outlive multiple CLI invocations. Keep its destination
// intact and snapshot sizes before dispatch, even for a not-yet-known ID.
export function startBiliObservation(env = process.env) {
  try {
    const snapshots = logPaths(env).map(snapshot).filter(Boolean);
    return sessionId => {
      if (!sessionId) return unknown();
      try {
        return parseBiliDiagnostics(snapshots.map(appended).join(''), sessionId);
      } catch {
        return unknown();
      }
    };
  } catch {
    return unknown;
  }
}
