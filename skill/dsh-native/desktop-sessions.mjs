// Desktop stores the folder membership separately from each session's projected
// title. Index just that metadata. Only verify the selected session against its log.
import fs from 'node:fs';
import path from 'node:path';
import { dshHome, findLog, decompressFrames } from './session-usage.mjs';

const validId = (id) => typeof id === 'string' && /^\w[\w-]*$/.test(id);
const absolute = (p) => typeof p === 'string' && path.isAbsolute(p) ? p : undefined;
const text = (v) => typeof v === 'string' && v.trim() ? v.trim() : undefined;
export const PERMISSION_MODES = ['read-only', 'workspace-write', 'danger-full-access'];
const sandboxMode = (v) => PERMISSION_MODES.includes(v) ? v : undefined;

// Both DSH 0.3 projections fold sandbox/mode. A preset name alone need not
// describe the effective sandbox. Conflicting projections require an explicit mode.
function cachedSandbox(rows) {
  const permissions = rows.permissions?.val?.sandbox;
  const sandbox = rows.sandboxMode?.val;
  if (permissions != null && sandbox != null && permissions !== sandbox) return undefined;
  return sandboxMode(permissions ?? sandbox);
}

function canonical(dir) {
  try { return fs.realpathSync.native(dir); } catch { return path.resolve(dir); }
}

function sameDir(left, right) {
  if (!left || !right) return false;
  const a = canonical(left);
  const b = canonical(right);
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
}

function readMetadata(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')); } catch {
    // Projection records are optional, including for older or still-running sessions.
    return null;
  }
}

function sessionIndex(home, onlyId) {
  const storage = path.join(home, 'storages');
  const folders = readMetadata(path.join(storage, 'workspace.json'))?.tables?.workspaces;
  const index = new Map();
  for (const folder of Object.values(folders || {})) {
    if (!Array.isArray(folder?.sessionIds) || !absolute(folder.path)) continue;
    for (const sessionId of folder.sessionIds) {
      if (!validId(sessionId) || (onlyId && sessionId !== onlyId)) continue;
      index.set(sessionId, { sessionId, workDir: folder.path, agentPreset: null });
    }
  }

  // This cache also covers ungrouped sessions. Neither the workspace's title
  // nor the first user message is a substitute for a session/title event.
  const cache = path.join(storage, 'session_projcache', 'sessions');
  let files;
  try { files = fs.readdirSync(cache, { withFileTypes: true }); } catch (e) {
    if (e.code === 'ENOENT') return index;
    throw e;
  }
  for (const file of files) {
    if (!file.isFile() || !file.name.endsWith('.json')) continue;
    const sessionId = file.name.slice(0, -5);
    if (!validId(sessionId) || (onlyId && sessionId !== onlyId)) continue;
    const record = readMetadata(path.join(cache, file.name))?.record;
    const rows = record?.rows;
    if (!rows) continue;
    const workDir = (rows.agentPreset?.val ? absolute(rows.workingDirectory?.val) : undefined)
      ?? absolute(record.identity?.cwd) ?? index.get(sessionId)?.workDir;
    const title = text(rows.title?.val) ?? text(rows.titleSnapshot?.val?.title);
    const agentPreset = text(rows.agentPreset?.val) ?? null;
    const origin = rows.subagent?.val?.identity ? 'subagent' : undefined;
    index.set(sessionId, { sessionId, workDir, title, agentPreset, origin, sandbox: cachedSandbox(rows) });
  }
  return index;
}

// Avoid parsing arbitrary task text, assistant responses or tool results. In
// particular, a tool may print JSON that itself describes another session.
function verifyLog(file, selected) {
  const bytes = fs.readFileSync(file);
  // A valid prefix may describe a superseded sandbox or working directory.
  const data = file.endsWith('.zstd') ? decompressFrames(bytes, { requireComplete: true }) : bytes.toString('utf8');
  const lines = data.split('\n');
  let header;
  try { header = JSON.parse(lines[0].replace(/^\uFEFF/, '')); } catch { /* fail closed below */ }
  if (header?.type !== 'session' || header.id !== selected.sessionId) {
    throw new Error('Invalid session header or ID mismatch. Cannot resume safely.');
  }
  const result = {
    sessionId: selected.sessionId, workDir: absolute(header.cwd), origin: header.origin,
    agentPreset: text(header.agentPreset) ?? null, sandbox: selected.sandbox,
  };
  for (const line of lines) {
    if (!/"type"\s*:\s*"(?:session\/title|agent-preset\/selected|sandbox\/mode|workspace-root\/change)"/.test(line)) continue;
    let event;
    try { event = JSON.parse(line); } catch { continue; }
    if (event.type === 'sandbox/mode') result.sandbox = sandboxMode(event.data?.mode);
    if (event.type === 'workspace-root/change') result.currentDir = absolute(event.data?.cwd);
    if (event.type === 'session/title') result.title = text(event.data?.title);
    if (event.type === 'agent-preset/selected') result.agentPreset = text(event.data?.agentPreset) ?? null;
  }
  return result;
}

export function listDesktopSessions({ home = dshHome(), workDir } = {}) {
  return [...sessionIndex(home).values()].filter((s) =>
    s.origin !== 'subagent' && (!workDir || sameDir(workDir, s.workDir)));
}

export function resolveDesktopSession({ title, id, workDir, home = dshHome() }) {
  const query = text(title);
  if ((title != null) === (id != null) || (title != null && !query) || (id != null && !validId(id))) {
    throw new Error('Supply exactly one nonempty --session-title or valid --session-id.');
  }
  let selected;
  if (query) {
    const matches = listDesktopSessions({ home, workDir }).filter((s) => s.title === query);
    if (!matches.length) {
      throw new Error('No exact Desktop title match in the local index. Check --workdir or use --session-id.');
    }
    if (matches.length > 1) {
      const choices = matches.map((s) => s.sessionId + ' ' + JSON.stringify(s.workDir ?? null));
      throw new Error('Multiple Desktop sessions match. Specify --session-id or narrow --workdir:\n' + choices.join('\n'));
    }
    selected = matches[0];
  } else {
    // An explicit ID + directory can also be validated by DSH for backends
    // without a local JSONL log or projection cache.
    selected = sessionIndex(home, id).get(id) ?? { sessionId: id, agentPreset: null };
    selected.workDir ??= workDir;
  }
  const file = findLog(path.join(home, 'sessions'), selected.sessionId);
  if (file) selected = verifyLog(file, selected);
  if (selected.origin === 'subagent') throw new Error('Cannot directly resume a subagent session.');
  if (query && selected.title !== query) {
    throw new Error('The session title changed since it was indexed. Check the title or use --session-id.');
  }
  if (!selected.workDir) throw new Error(file
    ? 'This session has no recorded working directory and cannot be resumed.'
    : 'Cannot infer this session’s directory. Supply --workdir and --session-id.');
  if (selected.agentPreset && selected.currentDir) selected.workDir = selected.currentDir;
  if (workDir && !sameDir(workDir, selected.workDir)) {
    throw new Error('The selected session belongs to another directory. Check --workdir.');
  }
  return { ...selected, workDir: canonical(selected.workDir) };
}
