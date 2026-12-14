import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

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
  if (process.env.FAIL) { send({type:'error',message:process.env.FAIL});process.exitCode=1; }
  else {
    const sessionId = args.includes('--session-id') ? args[args.indexOf('--session-id')+1] : 'new';
    send({type:'session',sessionId});
    send({type:'status',phase:'turn_start'});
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
  assert.equal(JSON.parse(f.run('--list-sessions','--workdir',f.cwd).stdout).length, 1);
  assert.equal(f.run('--session-title','第一次讨论','--new-session','--task','x').status,2);
  assert.equal(f.run('--session-id','','--task','x').status,2);
  assert.equal(fs.existsSync(path.join(f.home,'dispatch-logs')),false);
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
  assert.equal(f.calls()[1].params.permissionMode,'read-only');
  delete f.env.FAIL;
  f.env.OTHER_DIR = f.home;
  assert.equal(f.run('--session-title','工作计划','--task','不要执行').status,1);
  assert.ok(f.calls().every(x => x.method && x.method !== 'session/prompt'));
});

test('explicit headless ID remains pinned when DSH reports a locked or missing session', t => {
  const f = fixture(t);
  fs.writeFileSync(f.bin, fakeRunner);
  for(const failure of ['already owned by an active write handle','session foo does not exist']) {
    f.env.FAIL = failure;
    const r = f.run('--workdir',f.cwd,'--session-id','foo','--task','continue');
    assert.equal(r.status,1,r.stderr);
    assert.match(r.stdout,/未切换到新会话/);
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

test('Bili is opt-in, supports a persistent default, and can be skipped for one dispatch', t => {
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
