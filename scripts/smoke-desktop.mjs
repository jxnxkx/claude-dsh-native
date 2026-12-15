#!/usr/bin/env node
// Opt-in offline integration test. Real Desktop runner, synthetic sessions, mock model.
// No installed skill, profile, existing conversation or API key is required.
import { stageBiliPackage } from './lab/stage-bili.mjs';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs, promisify } from 'node:util';
import { desktopDefaults } from '../skill/dsh-native/desktop-status.mjs';
import { resolveDesktopSession } from '../skill/dsh-native/desktop-sessions.mjs';
import { resolveRuntime } from '../skill/dsh-native/runtime.mjs';
import { openSdk } from '../skill/dsh-native/sdk-session.mjs';

const { values } = parseArgs({ options: {
  'with-bili': { type: 'boolean' }, 'custom-bili': { type: 'boolean' }, 'bili-preset': { type: 'string' },
} });
const customBili = values['custom-bili'];
const biliPreset = values['bili-preset'];
const intervals = { '256k': 256000, '400k': 400000, '500k': 500000 };
if (biliPreset !== undefined && !Object.hasOwn(intervals, biliPreset)) {
  throw new Error('--bili-preset must be 256k, 400k or 500k');
}
const withBili = !!(biliPreset || customBili || values['with-bili']);
const interval = biliPreset ? intervals[biliPreset] : customBili ? 25000 : 50000;
const baseConfig = '{"compress":{"nudgeGrowthTokens":25000}}';
const sourceModules = path.join(process.env.DSH_HOME || path.join(os.homedir(), '.dsh'), 'profiles', 'desktop', 'node_modules');
const installer = fileURLToPath(new URL('./install.mjs', import.meta.url));
const exec = promisify(execFile);
const desktop = { path: desktopDefaults().path };
const agent = { provider: 'deepseek-official', model: 'deepseek-flash', reasoningEffort: 'max' };
const title = '本机演示对话';
function stageBili(dsh, url) {
  const version = stageBiliPackage(dsh, sourceModules);
  Object.assign(process.env, {
    XDG_CONFIG_HOME: path.join(home, 'config'), XDG_DATA_HOME: path.join(home, 'data'),
    XDG_STATE_HOME: path.join(home, 'state'), XDG_CACHE_HOME: path.join(home, 'cache'),
    BILI_CONFIG_FILE: baseConfigFile, BILI_SQLITE_AUTO_DOWNLOAD: '0',
    ACP_AUTO_UPDATE: '0', BILI_ADVISORY_CHECK: '0', BILI_RELEASE_NOTES_CHECK: '0',
    BILI_RELEASE_NOTES_URL: url, BILI_ADVISORY_URL: url, BILI_UPDATE_POLICY_URL: url,
    BILI_UPSTREAM_PROXY: url, BILI_NOTICES_URL: url,
  });
  // Test the preset against a real, non-default input without touching user settings.
  if (customBili && !biliPreset) delete process.env.BILI_CONFIG_FILE;
  if (customBili || biliPreset) fs.writeFileSync(baseConfigFile, baseConfig);
  console.log('Testing a temporary copy of billion-context ' + version);
}

function requestCompression(body, send) {
  const original = body.messages.map(m => JSON.stringify(m)).find(s => s.includes('FOLD_ORIGINAL'));
  const ref = original?.match(/m\d{5}/)?.[0];
  assert.ok(ref, 'Bili did not tag the synthetic history');
  const summary = 'FOLD_SUMMARY The mock model produced a synthetic table of repeated ones. The project was unchanged. Continue with sample two.';
  const content = JSON.stringify([{ startId: ref, endId: ref, topic: 'Table', summary }]);
  send('content_block_start', { index: 0, content_block: { type: 'tool_use', id: 'toolu_test', name: 'compress', input: {} } });
  send('content_block_delta', { index: 0, delta: { type: 'input_json_delta', partial_json: JSON.stringify({ content }) } });
  send('content_block_stop', { index: 0 });
  send('message_delta', { delta: { stop_reason: 'tool_use', stop_sequence: null }, usage: { output_tokens: 85 } });
  send('message_stop');
}

const requests = [];
const headlessReady = Promise.withResolvers();
const releaseHeadless = Promise.withResolvers();
const server = http.createServer(async (req, res) => {
  if (req.method !== 'POST' || !req.url.endsWith('/v1/messages')) return res.writeHead(404).end();
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  // Title generation runs independently and receives an auxiliary SSE response.
  const task = body.tools?.length && /(PRESET|HEADLESS)_/.test(JSON.stringify(body.messages));
  const number = task ? requests.push(body) : 0;
  // Keep the real headless writer open while a second dispatcher tries the same ID.
  if (number === 4) {
    headlessReady.resolve();
    await releaseHeadless.promise;
  }
  const message = {
    id: 'msg_' + number, type: 'message', role: 'assistant', model: body.model,
    content: [], usage: { input_tokens: 12, output_tokens: 0 },
  };
  res.writeHead(200, { 'Content-Type': 'text/event-stream' });
  function send(type, data) {
    res.write('event: ' + type + '\ndata: ' + JSON.stringify({ type, ...data }) + '\n\n');
  }
  send('message_start', { message });
  if (withBili && number === 6) {
    requestCompression(body, send);
    return res.end();
  }
  let text = number ? 'MOCK_REPLY_' + number : title;
  // Put enough recent material after the target to clear Bili's protected tail.
  if (withBili && number === 3) text += ' FOLD_ORIGINAL' + ' test data 1,'.repeat(4000);
  if (withBili && number === 4) text += ' TAIL_UNCHANGED' + ' test data 2,'.repeat(3000);
  send('content_block_start', { index: 0, content_block: { type: 'text', text: '' } });
  send('content_block_delta', { index: 0, delta: { type: 'text_delta', text } });
  send('content_block_stop', { index: 0 });
  send('message_delta', { delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 5 } });
  send('message_stop');
  res.end();
});
// The plugin can use HTTP CONNECT. Accept only this mock server and reuse the
// socket locally. No outbound connections are made by this handler.
server.on('connect', (req, socket, head) => {
  if (!withBili || req.url !== '127.0.0.1:' + server.address().port) return socket.destroy();
  socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
  if (head.length) socket.unshift(head);
  server.emit('connection', socket);
});

const home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-desktop-smoke-')));
const baseConfigFile = path.join(home, customBili ? 'custom.json' : 'bili.json');
const workDir = path.join(home, '测试 project');
const stderrPath = path.join(home, 'sdk.log');
const sessionId = 'session-' + randomUUID();
const claude = path.join(home, '.claude', 'skills', 'dsh-native', 'ds-task.mjs');
const codex = path.join(home, '.agents', 'skills', 'dsh-native', 'ds-task.mjs');

// Run the installed copies as separate processes. Both must use the same DSH
// state even though the skill files live in different host directories.
async function installBoth() {
  await exec(process.execPath, [installer, '--target', 'both'], { cwd: workDir, windowsHide: true, timeout: 10000 });
  assert.ok(fs.statSync(claude).isFile() && fs.statSync(codex).isFile());
  assert.ok(!fs.existsSync(path.join(home, '.dsh-native-backups')));
  const file = path.join(home, '.dsh', 'dispatch-config.json');
  const defaults = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.deepEqual(defaults.agent, agent);
  assert.equal(defaults.runtime, 'auto');
  const biliConfigFile = customBili ? baseConfigFile : null;
  fs.writeFileSync(file, JSON.stringify({ ...defaults, desktop, attachToWorkspaces: false, biliConfigFile }));
  for (const entry of [claude, codex]) {
    const args = [entry, '--dry-run', '--workdir', workDir];
    if (biliPreset) args.push('--bili-preset', biliPreset);
    const { stdout } = await exec(process.execPath, args, {
      cwd: workDir, windowsHide: true, timeout: 15000,
    });
    const preview = JSON.parse(stdout);
    assert.equal(preview.runtime, 'desktop');
    if (biliPreset) {
      assert.equal(preview.biliConfigSource, 'environment');
      assert.equal(preview.biliNudgeGrowthTokens, interval);
      assert.equal(preview.biliPreset, biliPreset);
      assert.equal(preview.withBili, true);
    }
  }
  assert.equal(requests.length, 0);
  console.log('OK: both installed skill copies auto-selected Desktop without a model request');
}

async function expectLock(id, profile) {
  const count = requests.length;
  const args = [claude, '--runtime', 'desktop', '--workdir', workDir, '--session-id', id,
    '--no-bili-overlay', '--task', 'HEADLESS_MUST_NOT_RUN'];
  await assert.rejects(exec(process.execPath, args, { cwd: workDir, windowsHide: true, timeout: 30000 }), e => {
    assert.equal(e.code, 1, e.stderr);
    assert.ok(e.stdout.includes(' / ' + profile), e.stdout);
    assert.match(e.stdout, /会话写入锁被占用.*原会话 ID 重试/);
    if (process.platform === 'win32') assert.match(e.stdout, /系统托盘完全退出/);
    return true;
  });
  assert.equal(requests.length, count);
  console.log('OK: ' + profile + ' reported the real write lock and sent no second prompt');
}

async function seed(runtime) {
  let result;
  const sdk = openSdk({
    runtime, workDir, mode: 'read-only', stderrPath,
    onEvent({ event }) { if (event.type === 'turn/end') result = event.data.reason; },
  });
  try {
    await sdk.call('initialize', { cwd: workDir, ...agent, approvalRequests: true });
    await sdk.call('session/prompt', { sessionId, contentBlocks: [{ type: 'text', text: 'PRESET_FIRST' }] });
    await sdk.call('session/wait', { sessionId });
    assert.equal(result?.kind, 'completed', JSON.stringify(result));
    await expectLock(sessionId, 'sdk-preset');
  } finally {
    await sdk.close();
  }
  assert.equal(resolveDesktopSession({ id: sessionId, workDir }).agentPreset, 'standard');
  assert.equal(requests.length, 1);
  console.log('OK: sdk-preset created a standard session via the local mock');
}

async function stats(entry, id) {
  const { stdout } = await exec(process.execPath, [entry, '--session-stats', '--session-id', id], {
    cwd: workDir, windowsHide: true, timeout: 10000,
  });
  assert.doesNotMatch(stdout, /MOCK_REPLY|FOLD_ORIGINAL|FOLD_SUMMARY|domain-probe|offline-test-only/);
  const view = JSON.parse(stdout);
  assert.equal(view.sessionId, id);
  assert.equal(view.usage.complete, true, stdout);
  if (withBili) assert.equal(view.monitor.latest.nudgeIntervalTokens, interval, JSON.stringify(view.monitor.latest));
  if (biliPreset) {
    assert.equal(view.monitor.latest.biliPreset, biliPreset);
    assert.ok(!view.warnings.some(w => w.startsWith('bili-preset-')));
  }
  return view;
}

async function run(entry, task, id, byTitle = false) {
  const args = [entry, '--mode', 'read-only', '--task', task];
  // Set the choice only on the first dispatch into each conversation.
  if (withBili && (!id || task === 'PRESET_SECOND')) {
    if (biliPreset) args.push('--bili-preset', biliPreset);
    else args.push('--with-bili');
  }
  if (byTitle) args.push('--session-title', title);
  else {
    args.push('--workdir', workDir);
    if (id) args.push('--session-id', id);
  }
  const { stdout } = await exec(process.execPath, args, { cwd: workDir, windowsHide: true, timeout: 45000 });
  if (customBili || biliPreset) assert.equal(fs.readFileSync(baseConfigFile, 'utf8'), baseConfig);
  assert.match(stdout, /DSH: desktop /);
  assert.ok(stdout.includes('MOCK_REPLY_' + requests.length), stdout);
  if (id) assert.ok(stdout.includes(id), stdout);
  return stdout;
}

try {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const url = 'http://127.0.0.1:' + server.address().port;
  const dsh = path.join(home, '.dsh');
  const skillDir = path.join(dsh, 'skills', 'domain-probe');
  fs.mkdirSync(skillDir, { recursive: true });
  fs.writeFileSync(path.join(skillDir, 'SKILL.md'), '---\nname: domain-probe\ndescription: Offline integration test skill\n---\n# Test skill\nUse this only in the mock environment.\n');
  fs.mkdirSync(workDir);
  process.chdir(workDir);
  // Do not forward credentials, profile overrides, preloaders, or user cache paths.
  const keep = ['PATH', 'SystemRoot', 'ComSpec', 'PATHEXT', 'WINDIR', 'LANG'];
  process.env = {
    ...Object.fromEntries(keep.filter(k => process.env[k]).map(k => [k, process.env[k]])),
    HOME: home, USERPROFILE: home, LOCALAPPDATA: home, APPDATA: home, TMP: home, TEMP: home, TMPDIR: home,
    DSH_HOME: dsh, DSH_TELEMETRY_DISABLED: '1', DEEPSEEK_BASE_URL: url, DEEPSEEK_API_KEY: 'offline-test-only',
    HTTP_PROXY: url, HTTPS_PROXY: url, NO_PROXY: '127.0.0.1', NODE_USE_ENV_PROXY: '1',
  };
  if (withBili) stageBili(dsh, url);
  await installBoth();
  const runtime = resolveRuntime({ desktop }, 'desktop');
  console.log('Desktop ' + runtime.version + ' / local mock ' + url);
  await seed(runtime);
  await run(claude, 'PRESET_SECOND', sessionId);
  assert.equal(requests.length, 2);
  assert.match(JSON.stringify(requests[1].messages), /PRESET_FIRST.*MOCK_REPLY_1.*PRESET_SECOND/);
  console.log('OK: explicit session ID preserved the preset and its history');
  const preset = await stats(codex, sessionId);
  assert.equal(preset.usage.turns, 2);
  assert.equal(preset.monitor.dispatches, 1);
  assert.equal(preset.monitor.latest.requests, 1);
  const first = await run(claude, 'HEADLESS_FIRST');
  const id = first.match(/session-[\w-]+/)?.[0];
  assert.ok(id && id !== sessionId, first);
  if (biliPreset) await stats(codex, id);
  const pending = run(codex, 'HEADLESS_SECOND', id);
  try {
    await Promise.race([headlessReady.promise, pending]);
    await expectLock(id, 'headless');
  } finally {
    releaseHeadless.resolve();
    await pending;
  }
  assert.equal(requests.length, 4);
  assert.match(JSON.stringify(requests[3].messages), /HEADLESS_FIRST.*MOCK_REPLY_3.*HEADLESS_SECOND/);
  assert.doesNotMatch(JSON.stringify(requests[3].messages), /PRESET_FIRST/);
  if (biliPreset) await stats(claude, id);
  console.log('OK: headless session resumed independently with its own history');
  assert.equal(resolveDesktopSession({ id }).title, title);
  await run(claude, 'HEADLESS_THIRD', id, true);
  assert.equal(requests.length, 5);
  assert.match(JSON.stringify(requests[4].messages), /HEADLESS_SECOND.*MOCK_REPLY_4.*HEADLESS_THIRD/);
  console.log('OK: Claude Code to Codex to Claude Code preserved the ID and history across the two skill copies');
  const resumed = await stats(codex, id);
  assert.equal(resumed.usage.turns, 3);
  assert.equal(resumed.usage.requests, 3);
  assert.equal(resumed.monitor.dispatches, 3);
  assert.equal(resumed.monitor.latest.turn, 3);
  console.log('OK: both clients read the same local counters, excluding lock failures and pre-monitor turns');
  if (withBili) {
    await run(codex, 'HEADLESS_COMPRESS', id);
    await run(claude, 'HEADLESS_VERIFY', id);
    assert.equal(requests.length, 8);
    for (const body of requests.slice(1)) {
      assert.ok(body.tools.some(t => t.name === 'compress') && body.tools.some(t => t.name === 'decompress'));
    }
    assert.match(JSON.stringify(requests[5].messages), /FOLD_ORIGINAL/);
    for (const body of requests.slice(6)) {
      const messages = JSON.stringify(body.messages);
      assert.doesNotMatch(messages, /FOLD_ORIGINAL/);
      assert.match(messages, /FOLD_SUMMARY/);
      assert.match(messages, /TAIL_UNCHANGED/);
    }
    console.log('OK: ID and title reused Bili without a flag and kept the summary across CLI invocations');
    const folded = await stats(codex, id);
    assert.equal(folded.usage.requests, 6);
    assert.equal(folded.monitor.dispatches, 5);
    assert.equal(folded.monitor.compressAttempts, 1, JSON.stringify(folded.monitor));
    assert.equal(folded.monitor.confirmedFolds, 1, JSON.stringify(folded.monitor));
    assert.equal(folded.monitor.lastFold.turn, 4);
    assert.equal(folded.monitor.observedDispatches, 5, JSON.stringify(folded.monitor));
    console.log('OK: one confirmed fold on turn 4 agreed with actual request bodies on turns 4 and 5');
    await run(codex, 'PRESET_THIRD', sessionId);
    assert.equal(requests.length, 9);
    assert.match(JSON.stringify(requests[8].messages), /PRESET_SECOND.*MOCK_REPLY_2.*PRESET_THIRD/);
    assert.ok(requests[8].tools.some(t => t.name === 'compress'));
    const presetAgain = await stats(claude, sessionId);
    assert.equal(presetAgain.monitor.observedDispatches, 2, JSON.stringify(presetAgain.monitor));
    assert.equal(presetAgain.monitor.confirmedFolds, 0);
    console.log('OK: both profiles reported a reminder interval of ' + interval + ' tokens');
    console.log('OK: the preset also reused Bili on its next dispatch without a flag');
  }
  for (const body of requests) {
    assert.equal(body.model, agent.model);
    assert.equal(body.output_config?.effort, agent.reasoningEffort);
    assert.match(JSON.stringify(body.messages), /domain-probe/);
  }
  console.log('OK: both profiles advertised the temporary DSH skill and requested max reasoning');
} catch (error) {
  if (fs.existsSync(stderrPath)) console.error(fs.readFileSync(stderrPath, 'utf8').slice(-1800));
  throw error;
} finally {
  server.close();
  server.closeAllConnections();
  process.chdir(path.dirname(home));
  // Let Bili's detached watchdog observe process exit and release SQLite files.
  if (withBili) await new Promise(resolve => setTimeout(resolve, 15000));
  fs.rmSync(home, { recursive: true, force: true, maxRetries: 3 });
}
