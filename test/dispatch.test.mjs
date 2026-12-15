import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { saveBiliChoice } from '../skill/dsh-native/bili.mjs';

const cli = fileURLToPath(new URL('../skill/dsh-native/ds-task.mjs', import.meta.url));
function fixture(t) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-control-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, '.dsh');
  const cwd = path.join(root, '中文 dir & (test)');
  const cache = path.join(home, 'storages', 'session_projcache', 'sessions');
  const bin = path.join(root, 'stub.mjs');
  const cfg = path.join(home, 'dispatch-config.json');
  const registry = path.join(home, 'dispatch-sessions.json');
  fs.mkdirSync(cwd);
  fs.mkdirSync(cache, { recursive: true });
  fs.writeFileSync(cfg, JSON.stringify({ reuseSavedCredentials: true, permissionMode: 'danger-full-access' }));
  const env = { ...process.env, HOME: root, USERPROFILE: root, DS_DISPATCH_CONFIG: cfg, DSH_HOME: home,
    DSH_BIN: bin, DSH_NODE: process.execPath };
  const run = (...args) => spawnSync(process.execPath, [cli, ...args], { cwd, env, encoding: 'utf8', windowsHide: true, timeout: 10000 });
  const add = (sessionId, title, preset) => fs.writeFileSync(path.join(cache, sessionId + '.json'),
    JSON.stringify({ record: { identity: { cwd }, rows: { title: { val: title }, agentPreset: { val: preset } } } }));
  const calls = () => fs.readFileSync(path.join(cwd, 'calls'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
  return { run, cwd, home, env, bin, registry, add, calls };
}

const fakeRunner = `import fs from 'node:fs';
import readline from 'node:readline';
const args = process.argv.slice(2);
const record = (data) => fs.appendFileSync('calls', JSON.stringify(data) + '\\n');
const send = frame => console.log(JSON.stringify(frame));
if (args[1] === 'headless') {
  const text = fs.readFileSync(0, 'utf8');
  record({args,text,patch:fs.readFileSync(args[args.indexOf('--patch')+1],'utf8')});
  if (process.env.FAIL) {
    if (process.env.LOCK_STDERR) console.error('dsh: session "foo" is already owned by an active write handle');
    send({type:'error',message:process.env.FAIL});process.exitCode=1;
  }
  else {
    const sessionId = process.env.RETURN_ID || (args.includes('--session-id') ? args[args.indexOf('--session-id')+1] : 'new');
    send({type:'session',sessionId});
    send({type:'status',phase:'turn_start'});
    if (process.env.TRUNCATED) process.exit(0);
    for(let i=0;i<42;i++) send({type:'tool_call', tool:'Read', n:i});
    send({type:'status',phase:'turn_end',reason:{kind:'completed'}});
    send({type:'final',sessionId,text:'answer'});
  }
} else if (args[1] === 'sdk-preset') {
  let sid;
  for await (const line of readline.createInterface({input:process.stdin})) {
    const {method,params,id} = JSON.parse(line);
    record({method,params});
    const post = frame => send({jsonrpc:'2.0',...frame});
    if (method === 'session/resume') {
      if(process.env.FAIL) { post({id,error:{message:process.env.FAIL}});continue; }
      sid=params.sessionId;
    }
    if(method==='session/prompt') {
      const event=(type,data,sessionId=sid)=>post({method:'session.event',params:{sessionId,event:{type,data}}});
      event('turn/start',{turn:2});
      event('assistant/message',{message:{content:[{type:'text',text:'预设答案'}]}});
      event('assistant/message',{message:{content:[{type:'text',text:'wrong answer'}]}},'child');
      event('turn/end',{turn:2,reason:{kind:'completed'}});
    }
    post({id,result:{cwd:process.env.OTHER_DIR || process.cwd()}});
    if(method==='shutdown') break;
  }
} else process.exitCode=2;`;

test('inspect or list sessions without starting DSH or writing dispatch logs', t => {
  const f = fixture(t);
  fs.writeFileSync(f.bin, 'throw Error("unexpected spawn")');
  f.add('pinned','第一次讨论','standard');
  const result = f.run('--dry-run','--session-title','第一次讨论');
  assert.equal(result.status, 0, result.stderr);
  const info = JSON.parse(result.stdout);
  assert.equal(info.sessionId, 'pinned');
  assert.equal(info.profile, 'sdk-preset');
  assert.equal(info.permissionMode, 'saved');
  assert.equal(info.agent.reasoningEffort, 'max');
  assert.equal(info.reuseSavedCredentials, true);
  assert.equal(info.contextWarnTokens, 0);
  assert.equal(info.biliSource, 'config');
  assert.equal(info.withBili, false);
  assert.equal(info.biliChange, false);
  assert.equal(JSON.parse(f.run('--list-sessions','--workdir',f.cwd).stdout).length, 1);
  assert.equal(f.run('--session-title','第一次讨论','--new-session','--task','x').status,2);
  assert.equal(f.run('--session-id','','--task','x').status,2);
  assert.equal(fs.existsSync(path.join(f.home,'dispatch-logs')),false);
  assert.equal(fs.existsSync(path.join(f.home,'dispatch-bili')),false);
});

test('an indexed Desktop title resumes its preset under the same ID before sending text', t => {
  const f = fixture(t);
  fs.writeFileSync(f.bin, fakeRunner);
  f.add('pinned','第一次讨论','standard');
  const r = f.run('--session-title','第一次讨论','--task','继续 & 查看');
  assert.equal(r.status,0,r.stdout + r.stderr);
  assert.match(r.stdout,/预设答案/);
  assert.doesNotMatch(r.stdout,/wrong answer/);
  const calls = f.calls();
  assert.deepEqual(calls.map(x=>x.method),['initialize','session/resume','session/working-directory/get','session/prompt','session/wait','shutdown']);
  assert.equal(calls[0].params.reasoningEffort,'max');
  assert.deepEqual(calls[1].params,{sessionId:'pinned'});
  assert.equal(calls[3].params.sessionId,'pinned');
  assert.equal(calls[3].params.contentBlocks[0].text,'继续 & 查看');
  assert.equal(fs.existsSync(f.registry), false);
});

test('a locked Desktop session or a changed working directory never receives a prompt', t => {
  const f = fixture(t);
  fs.writeFileSync(f.bin, fakeRunner);
  f.add('pinned','工作计划','standard');
  f.env.FAIL = 'already owned by an active write handle';
  const r = f.run('--session-id','pinned','--mode','read-only','--task','不要执行');
  assert.equal(r.status,1,r.stderr);
  assert.match(r.stdout,/active write handle/);
  assert.match(r.stdout,/会话写入锁被占用.*原会话 ID 重试/);
  if (process.platform === 'win32') assert.match(r.stdout,/系统托盘完全退出/);
  assert.equal(f.calls()[1].params.permissionMode,'read-only');
  delete f.env.FAIL;
  f.env.OTHER_DIR = f.home;
  assert.equal(f.run('--session-title','工作计划','--task','不要执行').status,1);
  assert.ok(f.calls().every(x => x.method && x.method !== 'session/prompt'));
  assert.equal(fs.existsSync(path.join(f.home,'dispatch-bili')),false);
});

test('explicit headless ID remains pinned when DSH reports a locked or missing session', t => {
  const f = fixture(t);
  fs.writeFileSync(f.bin, fakeRunner);
  for(const failure of ['already owned by an active write handle','session foo does not exist']) {
    f.env.FAIL = failure;
    const r = f.run('--workdir',f.cwd,'--session-id','foo','--task','continue');
    assert.equal(r.status,1,r.stderr);
    assert.match(r.stdout,/未切换到新会话/);
    assert.equal(r.stdout.includes('会话写入锁被占用'), failure.includes('active write handle'));
  }
  assert.equal(f.calls().length,2);
  assert.ok(f.calls().every(x => x.args.includes('foo')));
  assert.equal(fs.existsSync(f.registry), false);
});

test('42 tool calls, 41 runs and 240k tokens do not rotate the session or discard the original patch', t => {
  const f = fixture(t);
  fs.writeFileSync(f.bin, fakeRunner);
  const workKey = process.platform==='win32' ? f.cwd.toLowerCase() : f.cwd;
  fs.writeFileSync(f.registry, JSON.stringify({[workKey]:{sessionId:'long',runs:41}}));
  const dir = path.join(f.home,'sessions','long');
  fs.mkdirSync(dir,{recursive:true});
  fs.writeFileSync(path.join(dir,'session.v4.jsonl'),JSON.stringify({type:'assistant/message',data:{usage:{inputTokens:240000}}}));
  const text = '继续 & $(echo test) 中文';
  const r = f.run('--workdir',f.cwd,'--task',text);
  assert.equal(r.status,0,r.stderr);
  assert.match(r.stdout,/240000 tokens/);
  assert.match(r.stdout,/费用未知/);
  assert.match(r.stdout,/其余 2 次/);
  assert.doesNotMatch(r.stdout,/--new-session/);
  const [call] = f.calls();
  assert.equal(call.text,text);
  assert.ok(call.args.includes('long'));
  for (const name of ['credentials','authorization','deepseek-account','max']) assert.ok(call.patch.includes(name));
  assert.equal(JSON.parse(fs.readFileSync(f.registry))[workKey].runs,42);
});

test('a saved desktop session with broader permissions is stopped before resuming', t => {
  const f = fixture(t);
  fs.writeFileSync(f.bin, fakeRunner);
  fs.writeFileSync(f.env.DS_DISPATCH_CONFIG, JSON.stringify({ permissionMode: 'read-only' }));
  const dir = path.join(f.home,'sessions','desktop');
  fs.mkdirSync(dir,{recursive:true});
  fs.writeFileSync(path.join(dir,'session.v4.jsonl'), [
    { type: 'session', id: 'desktop', cwd: f.cwd, agentPreset: 'standard' },
    { type: 'sandbox/mode', data: { mode: 'danger-full-access' } },
  ].map(x => JSON.stringify(x)).join('\n'));
  const result = f.run('--session-id','desktop','--task','inspect');
  assert.equal(result.status,2);
  assert.match(result.stderr,/Saved session permissions/);
  assert.equal(fs.existsSync(path.join(f.cwd,'calls')),false);
  assert.equal(fs.existsSync(path.join(f.home,'dispatch-logs')),false);
});

test('restricted dispatch checks projected permissions before a pinned resume without a local log', t => {
  const f = fixture(t);
  fs.writeFileSync(f.bin, fakeRunner);
  fs.writeFileSync(f.env.DS_DISPATCH_CONFIG, JSON.stringify({ permissionMode: 'read-only' }));
  const cache = path.join(f.home, 'storages', 'session_projcache', 'sessions');
  for (const preset of [null, 'standard']) {
    for (const sandbox of ['danger-full-access', undefined, 'read-only']) {
      const rows = { agentPreset: { val: preset }, permissions: { val: { sandbox } } };
      fs.writeFileSync(path.join(cache, 'remote.json'), JSON.stringify({ record: { identity: { cwd: f.cwd }, rows } }));
      const args = ['--session-id', 'remote'];
      const info = JSON.parse(f.run(...args, '--dry-run').stdout);
      assert.equal(info.permissionMode, sandbox ?? 'saved');
      assert.equal(info.requiresExplicitMode, sandbox !== 'read-only');
      if (info.requiresExplicitMode) {
        const r = f.run(...args, '--task', 'inspect');
        assert.equal(r.status, 2);
        assert.match(r.stderr, /Set --mode explicitly/);
      }
    }
  }
  assert.equal(fs.existsSync(path.join(f.cwd, 'calls')), false);
  assert.equal(fs.existsSync(path.join(f.home, 'dispatch-logs')), false);
});

test('a versionless DSH_BIN gets the requested mode even when resuming a broader saved session', t => {
  const f = fixture(t);
  fs.writeFileSync(f.bin, fakeRunner);
  const dir = path.join(f.home, 'sessions', 'wide');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'session.v4.jsonl'), [
    { type: 'session', id: 'wide', cwd: f.cwd },
    { type: 'sandbox/mode', data: { mode: 'danger-full-access' } },
  ].map(x => JSON.stringify(x)).join('\n'));
  const r = f.run('--session-id', 'wide', '--mode', 'read-only', '--task', 'inspect');
  assert.equal(r.status, 0, r.stderr);
  const [call] = f.calls();
  const pos = call.args.indexOf('--permission-mode');
  assert.ok(pos >= 0);
  assert.equal(call.args[pos + 1], 'read-only');
});

test('Bili is opt-in and an explicit skip overrides a true config without changing it on preview', t => {
  const f = fixture(t);
  fs.writeFileSync(f.bin, fakeRunner);
  fs.writeFileSync(f.env.DS_DISPATCH_CONFIG, JSON.stringify({ withBili: true }));
  const planned = f.run('--dry-run');
  assert.notEqual(planned.status, 0);
  assert.match(planned.stderr, /--with-bili/);
  assert.equal(f.run('--no-bili-overlay','--dry-run').status, 0);
  assert.equal(f.run('--no-bili-overlay','--with-bili','--dry-run').status, 2);
  assert.equal(fs.existsSync(path.join(f.home, 'dispatch-logs')), false);
});

test('a flag overrides a saved choice only after success with the requested ID', t => {
  const f = fixture(t);
  fs.writeFileSync(f.bin, fakeRunner);
  fs.writeFileSync(f.env.DS_DISPATCH_CONFIG, JSON.stringify({ lang: 'en' }));
  saveBiliChoice(f.home, 'foo', true);
  const opts = ['--workdir', f.cwd, '--session-id', 'foo', '--mode', 'read-only', '--no-bili-overlay'];
  const preview = () => JSON.parse(f.run(...opts, '--dry-run').stdout);
  assert.equal(preview().biliSource, 'flag');
  assert.equal(preview().biliChange, true);
  f.env.FAIL = 'resume failed';
  f.env.LOCK_STDERR = '1';
  const locked = f.run(...opts, '--task', 'fail');
  assert.equal(locked.status, 1);
  assert.match(locked.stdout, /session write lock.*original session ID/);
  assert.equal(preview().biliChange, true);
  delete f.env.FAIL;
  delete f.env.LOCK_STDERR;
  f.env.RETURN_ID = 'other';
  assert.equal(f.run(...opts, '--task', 'wrong id').status, 1);
  assert.equal(preview().biliChange, true);
  delete f.env.RETURN_ID;
  f.env.TRUNCATED = '1';
  const truncated = f.run(...opts, '--task', 'incomplete turn');
  assert.equal(truncated.status, 1);
  assert.match(truncated.stdout, /did not confirm turn completion/);
  assert.equal(preview().biliChange, true);
  delete f.env.TRUNCATED;
  const r = f.run(...opts, '--task', 'ok');
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /prompt cache hit rate/);
  assert.equal(preview().biliChange, false);
  assert.equal(fs.readdirSync(path.join(f.home, 'dispatch-bili', 'choices')).length, 1);
});

test('a saved false survives a changed default and title, independently of project and other IDs', t => {
  const f = fixture(t);
  fs.writeFileSync(f.bin, fakeRunner);
  f.add('sdk', '原来的名称', 'standard');
  assert.equal(f.run('--session-title', '原来的名称', '--task', 'start').status, 0);
  assert.equal(f.run('--workdir', f.cwd, '--task', 'start').status, 0);
  f.add('sdk', '改过的名称', 'standard');
  fs.writeFileSync(f.env.DS_DISPATCH_CONFIG, JSON.stringify({ withBili: true }));
  for (const args of [['--session-title', '改过的名称'], ['--session-id', 'sdk'], ['--workdir', f.cwd]]) {
    const r = f.run(...args, '--dry-run');
    assert.equal(r.status, 0, r.stderr);
    const info = JSON.parse(r.stdout);
    assert.equal(info.withBili, false);
    assert.equal(info.biliSource, 'session');
  }
  for (const args of [['--one-off'], ['--new-session'], ['--session-id', 'other']]) {
    const r = f.run('--workdir', f.cwd, ...args, '--dry-run');
    assert.equal(r.status, 1);
    assert.match(r.stderr, /--with-bili.*--no-bili-overlay/);
  }
  assert.equal(f.calls().filter(c => c.args).length, 1);
  assert.equal(fs.readdirSync(path.join(f.home, 'dispatch-bili', 'choices')).length, 2);
});

test('implicit resume never falls back for a missing plugin or the lock of another session', t => {
  const f = fixture(t);
  fs.writeFileSync(f.bin, fakeRunner);
  const key = process.platform === 'win32' ? f.cwd.toLowerCase() : f.cwd;
  fs.writeFileSync(f.registry, JSON.stringify({ [key]: { sessionId: 'mine' } }));
  f.env.FAIL = 'session "mine" could not load: preset not found';
  f.env.LOCK_STDERR = '1';
  const r = f.run('--workdir', f.cwd, '--task', 'continue');
  assert.equal(r.status, 1);
  assert.equal(f.calls().length, 1);
  assert.equal(JSON.parse(fs.readFileSync(f.registry))[key].sessionId, 'mine');
});

test('read-only stats by title, ID and current directory agree without a DSH installation', t => {
  const f = fixture(t);
  const id = 'session-stats-demo';
  f.add(id, '部署进度');
  const dir = path.join(f.home, 'sessions', id);
  fs.mkdirSync(dir, { recursive: true });
  const events = [
    { type: 'session', id, cwd: f.cwd },
    { type: 'session/title', data: { title: '部署进度' } },
    { type: 'assistant/message', time: Date.now(), data: { turn: 1, text: 'private-reply',
      usage: { inputTokens: 30000, cacheReadTokens: 180000, outputTokens: 13 } } },
  ];
  fs.writeFileSync(path.join(dir, 'session.v4.jsonl'), events.map(e => JSON.stringify(e)).join('\n'));
  const workKey = process.platform === 'win32' ? f.cwd.toLowerCase() : f.cwd;
  const registry = JSON.stringify({ [workKey]: { sessionId: id, runs: 42 } });
  fs.writeFileSync(f.registry, registry);
  const before = fs.readdirSync(f.home, { recursive: true });
  for (const selector of [['--session-id', id], ['--session-title', '部署进度', '--workdir', f.cwd], ['--workdir', f.cwd]]) {
    const result = f.run('--session-stats', ...selector);
    assert.equal(result.status, 0, result.stderr);
    assert.doesNotMatch(result.stdout, /private-reply|部署进度|中文 dir/);
    const view = JSON.parse(result.stdout);
    assert.equal(view.sessionId, id);
    assert.equal(view.usage.turns, 1);
    assert.equal(view.usage.lastPromptTokens, 210000);
    assert.equal(view.monitor.confirmedFolds, null);
  }
  for (const conflict of [[], ['--one-off'], ['--task', 'ignored'], ['--list-sessions'], ['--dry-run'], ['--with-bili']]) {
    assert.equal(f.run('--session-stats', ...(conflict.length ? ['--session-id',id] : []), ...conflict).status, 2);
  }
  assert.equal(f.run('--session-stats','--session-id','unknown').status, 1);
  assert.equal(fs.readFileSync(f.registry, 'utf8'), registry);
  assert.deepEqual(fs.readdirSync(f.home, { recursive: true }), before);
});

test('lock, wrong session ID and preview never produce a monitor entry', t => {
  const f = fixture(t);
  fs.writeFileSync(f.bin, fakeRunner);
  const args = ['--workdir', f.cwd, '--session-id', 'foo', '--task', 'restricted'];
  assert.equal(f.run(...args, '--dry-run').status, 0);
  f.env.FAIL = 'session "foo" is already owned by an active write handle';
  assert.equal(f.run(...args).status, 1);
  delete f.env.FAIL;
  f.env.RETURN_ID = 'other';
  assert.equal(f.run(...args).status, 1);
  assert.equal(fs.existsSync(path.join(f.home, 'dispatch-stats')), false);
});

test('a stats write error is informational and cannot retry a completed dispatch', t => {
  const f = fixture(t);
  fs.writeFileSync(f.bin, fakeRunner);
  fs.writeFileSync(path.join(f.home, 'dispatch-stats'), 'not a directory');
  const result = f.run('--workdir', f.cwd, '--task', 'exec-once');
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /统计未能完整保存/);
  assert.equal(f.calls().length, 1);
});
