// Desktop/Web sessions usually carry an agent preset. The one-shot headless driver
// explicitly refuses those. DSH's sdk-preset profile mounts the same preset roster.
// Only resume an existing identity; never use session/prompt to probe for existence
// (it creates a new session for unknown IDs).
import fs from 'node:fs';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { finished } from 'node:stream/promises';

export function openSdk({ runtime, workDir, mode, patchFile, stderrPath, onEvent }) {
  const args = [...runtime.args, '--profile', 'sdk-preset'];
  if (patchFile) args.push('--patch', patchFile);
  const child = spawn(runtime.command, args, {
    cwd: workDir, windowsHide: true,
    env: { ...process.env, ...runtime.env, DSH_PERMISSION_MODE: mode },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const log = fs.createWriteStream(stderrPath, { mode: 0o600 });
  child.stderr.pipe(log);
  const pending = new Map();
  let id = 0;
  let failure;
  function stop(error) {
    failure ??= error;
    for (const waiter of pending.values()) waiter.reject(error);
    pending.clear();
  }
  child.on('error', stop);
  child.stdin.on('error', stop);
  child.stdout.on('error', stop);
  log.on('error', stop);
  const closed = new Promise(resolve => child.once('close', code => {
    stop(new Error('DSH sdk-preset closed unexpectedly (exit ' + code + ')'));
    resolve(code);
  }));
  const write = frame => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\n');
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  lines.on('line', line => {
    let frame;
    try { frame = JSON.parse(line); } catch { return; }
    if (!frame || frame.jsonrpc !== '2.0') return;
    if (frame.method) {
      if (frame.id != null) {
        // A non-interactive dispatch must never grant additional permissions.
        write(frame.method === 'approval/request'
          ? { id: frame.id, result: { outcome: 'rejected' } }
          : { id: frame.id, error: { code: -32601, message: 'No interactive handler' } });
      } else if (frame.method === 'session.event') {
        try { onEvent(frame.params); } catch (err) { stop(err); }
      }
      return;
    }
    const waiter = pending.get(frame.id);
    if (!waiter) return;
    pending.delete(frame.id);
    if (frame.error) waiter.reject(new Error(waiter.method + ': ' + frame.error.message));
    else waiter.resolve(frame.result);
  });
  function call(method, params, timeout = 30000) {
    if (failure) return Promise.reject(failure);
    const key = ++id;
    let timer;
    return new Promise((resolve, reject) => {
      if (timeout) timer = setTimeout(() => reject(new Error(method + ' timed out')), timeout);
      pending.set(key, { method, resolve, reject });
      write({ id: key, method, params });
    }).finally(() => { clearTimeout(timer); pending.delete(key); });
  }
  async function close() {
    const timer = setTimeout(() => child.kill(), 5000);
    try {
      if (!failure) await call('shutdown', {}).catch(() => {});
      child.stdin.end();
      await closed;
      await finished(log);
    } finally {
      clearTimeout(timer);
      lines.close();
    }
  }
  return { call, close };
}

export async function runPreset({ runtime, sid, workDir, explicitMode, text, patchFile, stderrPath, eventsPath, agent }) {
  if (!agent?.provider || !agent.model) throw new Error('sdk-preset requires an explicit agent.provider and agent.model in dispatch-config.json');
  const events = [];
  const record = event => events.push(event);
  let accepting = false;
  let answer = '';
  let reason;
  const sdk = openSdk({ runtime, workDir, mode: explicitMode ?? 'read-only', patchFile, stderrPath, onEvent({ sessionId, event }) {
    if (!accepting || sessionId !== sid) return;
    const d = event.data;
    switch (event.type) {
      case 'turn/start':
        record({ type: 'status', phase: 'turn_start', turn: d.turn });
        break;
      case 'tool/call':
        record({ type: 'tool_call', tool: d.name, callId: d.callId, input: d.arguments });
        break;
      case 'assistant/message':
        answer = d.message.content.filter(b => b.type === 'text').map(b => b.text).join('');
        break;
      case 'turn/end':
        reason = d.reason;
        record({ type: 'status', phase: 'turn_end', turn: d.turn, reason });
        break;
    }
  } });
  let exit = 1;
  try {
    const session = { sessionId: sid };
    const { provider, model, reasoningEffort, maxTokens } = agent;
    await sdk.call('initialize', { cwd: workDir, provider, model, reasoningEffort, maxTokens, approvalRequests: true });
    await sdk.call('session/resume', { ...session, permissionMode: explicitMode });
    const { cwd } = await sdk.call('session/working-directory/get', session);
    if (fs.realpathSync.native(cwd) !== workDir) throw new Error('Session working directory differs: ' + cwd);
    record({ type: 'session', ...session, cwd });
    accepting = true;
    await sdk.call('session/prompt', { ...session, contentBlocks: [{ type: 'text', text }] });
    await sdk.call('session/wait', session, 0);
    if (!reason) throw new Error('sdk-preset returned no turn/end for ' + sid);
    record({ type: 'final', ...session, text: answer, reason });
    if (reason.kind === 'completed') exit = 0;
  } catch (err) {
    record({ type: 'error', message: err.message });
  } finally {
    await sdk.close();
    fs.writeFileSync(eventsPath, events.map(e => JSON.stringify(e) + '\n').join(''), { mode: 0o600 });
  }
  return { exit, events };
}
