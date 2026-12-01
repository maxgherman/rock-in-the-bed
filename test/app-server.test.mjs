import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { appServerArgs, appServerResult, prepareAppServerHome, runAppServerTurn } from '../local/app-server.mjs';
import { handoffDecision } from '../local/handoff.mjs';
import { codexFixture } from './codex-fixture.mjs';

const usage = { codexErrorInfo: 'usageLimitExceeded', message: 'Arbitrary localized message' };
const turn = (status = 'failed', error = usage, items = []) => ({ id: 'turn', status, error, items });
const errorEvent = (willRetry, error = usage, threadId = 'source', turnId = 'turn') => ({ method: 'error', params: { threadId, turnId, error, willRetry } });
const result = (terminal, notifications = [], extra = {}) => appServerResult({ threadId: 'source', turnId: 'turn', terminal, notifications, ...extra });
const decision = (value) => handoffDecision(value, 'source');

async function temporary(fn) {
  const base = process.env.ROCK_RUN_ROOT || resolve('artifacts/test-fixtures');
  await mkdir(base, { recursive: true });
  const root = await mkdtemp(join(base, 'app-server-'));
  try { return await fn(root); } finally { await rm(root, { recursive: true, force: true }); }
}

async function client(mode, fn, transform = (source) => source) {
  return temporary(async (root) => {
    const home = join(root, 'home'); await mkdir(home);
    const codex = join(root, 'codex.cjs');
    await writeFile(codex, transform(codexFixture), { mode: 0o700 });
    const value = await runAppServerTurn({ codex, workspace: root, options: {}, prompt: 'Custom prompt: café\n$(literal)',
      env: { PATH: process.env.PATH, CODEX_HOME: home, TASK_FIXTURE_MODE: mode }, timeout: mode === 'retry-wait' ? 500 : 5000 });
    await fn(value, root, home);
  });
}

test('a matching terminal failed turn supplies the structured exhaustion signal', () => {
  assert.equal(decision(result(turn())).switch, true);
  assert.equal(decision(result(turn('failed', null), [errorEvent(false)])).switch, true);
  assert.equal(decision(result(turn('failed', {message:"You've hit your usage limit"}))).switch, false);
});

test('retry signals and fully used allowances do not interrupt an active or completed turn', () => {
  const events = [errorEvent(true), { method: 'account/rateLimits/updated', params: { rateLimits: { primary: { usedPercent: 100 }, rateLimitReachedType: 'ordinaryUsageLimitReached' } } }];
  assert.equal(decision(result(undefined, events)).switch, false);
  assert.equal(decision(result(turn('completed', null), events)).reason, 'completed');
  assert.equal(decision(result(turn('failed', null), events)).switch, false);
});

test('terminal error scope and type cannot be borrowed from another thread or turn', () => {
  for (const event of [errorEvent(false, usage, 'another-thread'), errorEvent(false, usage, 'source', 'another-turn')]) {
    assert.equal(decision(result(turn('failed', null), [event])).switch, false);
  }
  assert.equal(decision(result(turn('failed', {codexErrorInfo:'unauthorized',message:'auth'}), [errorEvent(false)])).switch, false);
  assert.equal(decision(result(turn('interrupted'))).switch, false);
});

test('process death, timeout and malformed protocol cannot trigger fallback', () => {
  for (const extra of [{processCode:1},{signal:'SIGTERM'},{timedOut:true},{protocolError:'malformed'}]) assert.equal(decision(result(turn(), [], extra)).switch,false);
  assert.equal(decision(result({...turn(),id:'another-turn'})).switch,false);
});

test('authoritative native tool lifecycle is preserved for replay guards', () => {
  const started={method:'item/started',params:{threadId:'source',turnId:'turn',item:{id:'patch',type:'fileChange',status:'inProgress'}}};
  assert.equal(decision(result(turn(),[started])).reason,'unfinished-tool-needs-review');
  const completed={...started,method:'item/completed',params:{...started.params,item:{id:'patch',type:'fileChange',status:'completed'}}};
  assert.equal(decision(result(turn(),[started,completed])).switch,true);
  assert.equal(decision(result(turn('failed',usage,[{id:'shell',type:'commandExecution',status:'completed',exitCode:2}]))).switch,false);
});

test('private App Server home seeds only subscription auth and preserves refreshed login', async () => temporary(async (root) => {
  const original=join(root,'original'); await mkdir(original);
  await writeFile(join(original,'auth.json'),JSON.stringify({auth_mode:'chatgpt',tokens:{access_token:'fixture'}}));
  await writeFile(join(original,'config.toml'),'model_provider="unrelated"\n');
  const home=await prepareAppServerHome(join(root,'run'),{CODEX_HOME:original});
  await assert.rejects(readFile(join(home,'config.toml')),/ENOENT/);
  await writeFile(join(home,'auth.json'),'refreshed fixture');
  await prepareAppServerHome(join(root,'run'),{CODEX_HOME:original});
  assert.equal(await readFile(join(home,'auth.json'),'utf8'),'refreshed fixture');
  await writeFile(join(original,'auth.json'),'malformed-login-private-value');
  await assert.rejects(prepareAppServerHome(join(root,'another-run'),{CODEX_HOME:original}),error=>{
    assert.ok(!error.message.includes('malformed-login-private-value'));
    return /Could not parse subscription login/.test(error.message);
  });
  assert.ok(appServerArgs({}).includes('forced_login_method="chatgpt"'));
  assert.ok(!appServerArgs({}).includes('--ignore-user-config'));
}));

test('stdio client initializes, submits text and drains a successful turn before exiting', async () => client('success',async(value,root,home)=>{
  assert.equal(value.appServer.settled,true);assert.equal(value.code,0);
  const trace=JSON.parse(await readFile(join(home,'trace-source-task.json'),'utf8'));
  assert.equal(trace.input,'Custom prompt: café\n$(literal)');
  assert.match(value.transcript,/turn\/completed/);
}));

test('stdio client waits through a retriable usage error until successful completion', async () => client('retry',async(value)=>{
  assert.equal(value.appServer.status,'completed');
  assert.equal(value.appServer.errors[0].willRetry,true);
  assert.equal(handoffDecision(value,'source-task').switch,false);
}));

test('stdio client accepts a settled usage failure and waits out a retry without a terminal event', async () => {
  await client('limit',async(value)=>assert.equal(handoffDecision(value,'source-task').switch,true));
  await client('retry-wait',async(value)=>{
    assert.equal(value.timedOut,true);assert.equal(value.appServer.settled,false);
    assert.equal(handoffDecision(value,'source-task').switch,false);
  }, source=>source.replace("const input=request.params.input[0].text;", "const input=request.params.input[0].text; if(mode==='retry-wait'){ emit({method:'error',params:{threadId,turnId,error:{codexErrorInfo:'usageLimitExceeded',message:'retry'},willRetry:true}}); return; }"));
});

test('premature EOF, malformed messages and interaction requests stop without paid fallback', async () => {
  for (const inject of ["process.exit(0);", "console.log('{invalid');", "emit({id:'approval',method:'item/commandExecution/requestApproval',params:{}});"]) {
    await client('success',async(value)=>{
      assert.equal(value.appServer.settled,false);assert.ok(value.appServer.protocolError);
      assert.equal(handoffDecision(value,'source-task').switch,false);
    },source=>source.replace("const input=request.params.input[0].text;",`const input=request.params.input[0].text; ${inject} return;`));
  }
});
