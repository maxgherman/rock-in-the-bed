import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createServer } from 'node:http';
import { mkdir, mkdtemp, readFile, writeFile, rm, symlink } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { Readable } from 'node:stream';
import { executeTask, readPrompt, repositorySnapshot, taskEnvironment, taskOptions } from '../local/task.mjs';
import { prepareContainerTask, readRuntimePayload } from '../container/task-input.mjs';
import { run } from '../local/continuity.mjs';

import { codexFixture } from './codex-fixture.mjs';

const exec = promisify(execFile);
const prompt = 'Fix the parser, then explain why.\nKeep café and 日本語.\nLiteral: $(touch should-not-exist) `echo no`\n';

async function fixture(mode, check) {
  const base = process.env.ROCK_RUN_ROOT || resolve('artifacts/test-fixtures');
  await mkdir(base, { recursive: true });
  const root = await mkdtemp(join(base, 'task-'));
  const original = { ...process.env };
  const workspace = join(root, 'a repository with spaces');
  const home = join(root, 'codex');
  const bin = join(root, 'bin');
  try {
    await mkdir(workspace); await mkdir(join(home, 'sessions'), { recursive: true }); await mkdir(bin);
    await exec('git', ['init', '--quiet', workspace]);
    await writeFile(join(workspace, 'existing.txt'), 'keep existing content\n');
    await writeFile(join(workspace, 'AGENTS.md'), 'Existing project instructions.\n');
    await writeFile(join(home, 'auth.json'), JSON.stringify({ auth_mode: 'chatgpt', tokens: { access_token: 'fixture-only' } }));
    await writeFile(join(bin, 'package.json'), '{"type":"commonjs"}\n');
    await writeFile(join(bin, 'codex'), codexFixture, { mode: 0o700 });
    await writeFile(join(bin, 'aws'), `#!/usr/bin/env node
require('fs').appendFileSync((process.env.TASK_TRACE_HOME || process.env.CODEX_HOME)+'/aws.log',process.argv.slice(2).join(' ')+'\\n');
require('fs').writeFileSync((process.env.TASK_TRACE_HOME || process.env.CODEX_HOME)+'/aws-provider.json',JSON.stringify({relativeUri:process.env.AWS_CONTAINER_CREDENTIALS_RELATIVE_URI}));
console.log(JSON.stringify(process.argv[2]==='configure'?{AccessKeyId:'fixture-access',SecretAccessKey:'fixture-secret'}:{modelId:'openai.gpt-oss-20b-1',authorizationStatus:'AUTHORIZED',agreementAvailability:{status:'AVAILABLE'},entitlementAvailability:'AVAILABLE',regionAvailability:'AVAILABLE'}));
`, { mode: 0o700 });
    Object.assign(process.env, { CODEX_HOME: home, ROCK_CODEX_BIN: join(bin, 'codex'), PATH: bin + ':' + original.PATH, TASK_FIXTURE_MODE: mode, TASK_TRACE_HOME: home,
      AWS_ACCESS_KEY_ID: 'must-not-leak', AWS_SECRET_ACCESS_KEY: 'must-not-leak', AWS_WEB_IDENTITY_TOKEN_FILE: '/not-for-the-agent', OPENAI_API_KEY: 'must-not-use-api-billing' });
    delete process.env.NODE_TEST_CONTEXT;
    const options = taskOptions(['--repo', workspace, '--run-root', join(root, 'runs')]);
    await check({ root, workspace, home, options });
  } finally {
    for (const key of Object.keys(process.env)) if (!(key in original)) delete process.env[key];
    Object.assign(process.env, original);
    await rm(root, { recursive: true, force: true });
  }
}

function fakeBridge(counter = {}) {
  return async ({ budget, credentials }) => {
    assert.equal(credentials.AccessKeyId, 'fixture-access');
    const audit = [];
    const server = createServer(async (request, response) => {
      let raw='';for await (const chunk of request) raw+=chunk;
      try {
        const body = await budget.reserve(JSON.parse(raw));
        counter.outputTokens = body.max_output_tokens;
        audit.push({ status: 200, eventTypes: ['response.completed'] });
        response.writeHead(200, { 'content-type': 'application/json' }); response.end('{}');
      } catch (error) {
        audit.push({ error: error.message }); response.writeHead(400); response.end('{}');
      }
    });
    await new Promise((done) => server.listen(0, '127.0.0.1', done));
    return { baseUrl: `http://127.0.0.1:${server.address().port}/v1`, token: 'fixture-loopback', audit,
      close: () => new Promise((done) => server.close(done)) };
  };
}

test('prompt text, UTF-8 file and stdin are preserved without shell interpolation', async () => fixture('success', async ({ root }) => {
  assert.equal(await readPrompt(taskOptions(['--prompt', prompt])), prompt);
  const path=join(root,'prompt.txt');await writeFile(path,prompt);
  assert.equal(await readPrompt(taskOptions(['--prompt-file',path])),prompt);
  assert.equal(await readPrompt(taskOptions([]),Readable.from([Buffer.from(prompt)])),prompt);
  assert.throws(()=>taskOptions(['--prompt','one','--prompt-file','two']),/Choose/);
  assert.throws(()=>taskOptions(['--timeout-seconds','0']),/timeout-seconds/);
  assert.throws(()=>taskOptions(['--repo','a','--repo','b']),/Duplicate/);
  await assert.rejects(readPrompt(taskOptions(['--prompt','   '])),/empty/);
  await assert.rejects(readPrompt(taskOptions(['--prompt','x'.repeat(1_000_001)])),/1 MB/);
}));

test('arbitrary CLI prompt completes on subscription without AWS or seeded experiment files', async () => fixture('success', async ({ root, workspace, home }) => {
  const result=await exec(process.execPath,[resolve('local/task.mjs'),'--repo',workspace,'--run-root',join(root,'runs'),'--prompt',prompt]);
  assert.match(result.stdout,/Done in plain text/);
  const trace=JSON.parse(await readFile(join(home,'trace-source-task.json'),'utf8'));
  assert.equal(trace.input,prompt);
  assert.ok(!trace.args.includes(prompt));assert.deepEqual(trace.aws,[]);assert.equal(trace.api,undefined);
  await assert.rejects(readFile(join(home,'aws.log')),/ENOENT/);
  assert.equal(await readFile(join(workspace,'existing.txt'),'utf8'),'keep existing content\n');
  assert.equal(await readFile(join(workspace,'AGENTS.md'),'utf8'),'Existing project instructions.\n');
  for(const path of ['greet.mjs','test-stage1.mjs','test-stage2.mjs','should-not-exist']) await assert.rejects(readFile(join(workspace,path)),/ENOENT/);
}));

test('first-turn allowance failure discovers the source and forks once, preserving completed work', async () => fixture('limit', async ({ workspace, home, options }) => {
  const counter={};
  const report=await executeTask(options,prompt,{bridgeFactory:fakeBridge(counter)});
  assert.equal(report.status,'completed');assert.equal(report.completedProvider,'bedrock');
  assert.equal(report.subscriptionTransport,'app-server');assert.equal(report.subscriptionTurn.error.codexErrorInfo,'usageLimitExceeded');
  assert.equal(report.sourceThreadId,'source-task');assert.equal(report.targetThreadId,'target-task');
  assert.equal(report.handoff.transitions.length,1);assert.equal(report.bedrockBudget.requests,1);
  assert.equal(counter.outputTokens,4096);
  assert.equal(await readFile(join(workspace,'progress.txt'),'utf8'),'subscription-edit\nfallback-completed\n');
  const trace=JSON.parse(await readFile(join(home,'trace-target-task.json'),'utf8'));
  assert.ok(trace.input.endsWith(prompt));assert.deepEqual(trace.args.slice(-3),['fork','source-task','-']);
  assert.deepEqual(trace.aws,[]);assert.equal(trace.token,'fixture-loopback');
  assert.equal(report.acceptanceCheck,'not-requested');
  assert.equal(await readFile(join(report.runDir,'result.txt'),'utf8'),'Done in plain text.');
}));

test('planned continuation forks only after successful subscription work and passes a separate prompt', async () => fixture('success', async ({ home, options }) => {
  const continuation='Build on the completed work and preserve the conversation.';
  const report=await executeTask({...options,continuationPrompt:continuation},prompt,{bridgeFactory:fakeBridge()});
  assert.equal(report.status,'completed');assert.equal(report.completedProvider,'bedrock');
  assert.equal(report.plannedContinuation,true);assert.equal(report.automaticExhaustionTested,false);
  assert.equal(report.handoff.transitions[0].reason,'planned-continuation');
  const trace=JSON.parse(await readFile(join(home,'trace-target-task.json'),'utf8'));
  assert.ok(trace.input.endsWith(continuation));assert.ok(!trace.input.includes(prompt));
}));

test('initial check must pass before planned Bedrock continuation', async () => fixture('success', async ({ options }) => {
  const failed=await executeTask({...options,continuationPrompt:'Continue',initialCheck:'exit 1'},prompt,{bridgeFactory:async()=>{throw Error('must not run');}});
  assert.equal(failed.status,'stopped');assert.equal(failed.initialCheck,'failed');assert.match(failed.error,/Initial acceptance check failed/);
  const passed=await executeTask({...options,continuationPrompt:'Continue',initialCheck:'test -f answer.txt'},prompt,{bridgeFactory:fakeBridge()});
  assert.equal(passed.status,'completed');assert.equal(passed.initialCheck,'passed');assert.equal(passed.completedProvider,'bedrock');
}));

test('planned continuation does not fall back when subscription fails', async () => fixture('limit', async ({ options }) => {
  const report=await executeTask({...options,continuationPrompt:'Continue'},prompt,{bridgeFactory:async()=>{throw Error('must not run');}});
  assert.equal(report.status,'stopped');assert.match(report.error,/requires successful subscription completion/);
}));

test('authentication failure never starts a paid fallback', async () => fixture('auth', async ({ home, options }) => {
  const report=await executeTask(options,prompt,{bridgeFactory:async()=>{throw Error('must not be called');}});
  assert.equal(report.status,'stopped');assert.match(report.error,/other-provider-error/);
  await assert.rejects(readFile(join(home,'aws.log')),/ENOENT/);
}));

test('optional acceptance command runs after the turn, with failure reported honestly', async () => fixture('success', async ({ workspace, options }) => {
  const report=await executeTask({...options,check:'test -f answer.txt && exit 7'},prompt);
  assert.equal(report.status,'stopped');assert.equal(report.acceptanceCheck,'failed');
  assert.equal(await readFile(join(workspace,'answer.txt'),'utf8'),'user task handled\n');
  await assert.rejects(readFile(join(workspace,'.git/rock-in-the-bed.lock')),/ENOENT/);
  const passed=await executeTask({...options,check:'test -f answer.txt'},prompt);
  assert.equal(passed.status,'completed');assert.equal(passed.acceptanceCheck,'passed');
}));

test('budget rejection cannot complete the task or replay subscription edits', async () => fixture('limit', async ({ workspace, options }) => {
  const report=await executeTask({...options,maxUsd:0.01},prompt,{bridgeFactory:fakeBridge()});
  assert.equal(report.status,'stopped');assert.equal(report.bedrockBudget.requests,0);
  assert.equal(await readFile(join(workspace,'progress.txt'),'utf8'),'subscription-edit\n');
  const journal=JSON.parse(await readFile(join(report.runDir,'handoff/handoff.json'),'utf8'));
  assert.equal(journal.phase,'stopped');
}));

test('repository checkpoints ignore dependencies, hash symlink targets and detect tracked changes', async () => fixture('success', async ({ workspace, root }) => {
  await writeFile(join(workspace,'.gitignore'),'node_modules/\n');
  await mkdir(join(workspace,'node_modules'));await writeFile(join(workspace,'node_modules/ignored.txt'),'ignored');
  await symlink('/not-readable-outside',join(workspace,'link'));
  const before=await repositorySnapshot(workspace);
  assert.equal(before['node_modules/ignored.txt'],undefined);
  assert.equal(before.link.link,'/not-readable-outside');
  await writeFile(join(workspace,'existing.txt'),'changed');
  assert.notEqual((await repositorySnapshot(workspace))['existing.txt'].sha256,before['existing.txt'].sha256);
  await mkdir(join(workspace,'nested'));await writeFile(join(workspace,'nested/a.txt'),'tracked');
  await exec('git',['-C',workspace,'add','nested/a.txt']);
  await rm(join(workspace,'nested'),{recursive:true});await symlink(root,join(workspace,'nested'));
  await assert.rejects(repositorySnapshot(workspace),/symlink parent/);
}));

test('dry run and repository locks cannot invoke the model or alter the project', async () => fixture('success', async ({ workspace, home, options }) => {
  const dry=await executeTask({...options,dryRun:true},prompt);assert.equal(dry.dryRun,true);
  await assert.rejects(readFile(join(home,'trace-source-task.json')),/ENOENT/);
  await assert.rejects(executeTask({...options,runRoot:join(workspace,'runs')},prompt),/outside/);
  await writeFile(join(workspace,'.git/rock-in-the-bed.lock'),'previous run');
  const report=await executeTask(options,prompt);assert.equal(report.status,'stopped');assert.match(report.error,/locked/);
  assert.equal(await readFile(join(workspace,'.git/rock-in-the-bed.lock'),'utf8'),'previous run');
}));

test('Docker task transport reads host prompt files and mounts only the selected checkout', async () => fixture('success', async ({ root, workspace }) => {
  const path=join(root,'host-prompt.txt');await writeFile(path,prompt);
  const task=await prepareContainerTask(['--repo',workspace,'--prompt-file',path,'--check','npm test']);
  assert.equal(task.workspace,workspace);assert.equal(task.prompt,prompt);
  assert.deepEqual(task.args,['--check','npm test','--repo','/workspace']);
  await assert.rejects(prepareContainerTask(['--repo',workspace,'--prompt',prompt,'--run-root','/tmp/out']),/under \/data\/runs/);
}));

test('agent environment excludes API overrides and every AWS credential route', () => {
  const env=taskEnvironment({PATH:'/bin',CODEX_HOME:'/login',AWS_CONTAINER_CREDENTIALS_FULL_URI:'http://secret',AWS_WEB_IDENTITY_TOKEN_FILE:'/secret',AWS_PROFILE:'admin',OPENAI_API_KEY:'secret',CODEX_API_KEY:'secret',GIT_DIR:'/other'});
  assert.deepEqual(env,{PATH:'/bin',CODEX_HOME:'/login'});
});

test('timeout terminates subprocess descendants before releasing the task', async () => fixture('success', async ({ root }) => {
  const sentinel=join(root,'late-write.txt');
  const script=`require('child_process').spawn(process.execPath,['-e',${JSON.stringify(`setTimeout(()=>require('fs').writeFileSync(${JSON.stringify(sentinel)},'late'),600)`)}],{stdio:'inherit'});setInterval(()=>{},1000);`;
  const result=await run(process.execPath,['-e',script],{timeout:150});
  assert.equal(result.timedOut,true);
  await new Promise(done=>setTimeout(done,700));
  await assert.rejects(readFile(sentinel),/ENOENT/);
}));


test('runtime JSON preserves Unicode across split pipe chunks and enforces its byte limit', async () => {
  const value = { prompt: 'café 日本語', codexAuth: { auth_mode: 'chatgpt' } };
  const buffer = Buffer.from(JSON.stringify(value));
  const chunks = [...buffer].map((byte) => Buffer.from([byte]));
  assert.deepEqual(await readRuntimePayload(Readable.from(chunks)), value);
  await assert.rejects(readRuntimePayload(Readable.from(chunks), 5), /too large/);
});


test('retriable allowance errors and 100-percent usage do not prevent an active turn completing', async () => fixture('retry', async ({ home, options }) => {
  const report = await executeTask(options, prompt);
  assert.equal(report.status, 'completed');
  assert.equal(report.completedProvider, 'openai');
  assert.equal(report.subscriptionTurn.errors[0].willRetry, true);
  assert.equal(report.subscriptionTurn.rateLimits.rateLimits.primary.usedPercent, 100);
  await assert.rejects(readFile(join(home, 'aws.log')), /ENOENT/);
}));


test('ECS task-role discovery is passed only to credential resolution, not either agent', async () => fixture('limit', async ({ home, options }) => {
  process.env.AWS_CONTAINER_CREDENTIALS_RELATIVE_URI='/v2/credentials/fixture-role';
  delete process.env.AWS_ACCESS_KEY_ID; delete process.env.AWS_SECRET_ACCESS_KEY; delete process.env.AWS_SESSION_TOKEN;
  const report=await executeTask({...options,awsEnv:true},prompt,{bridgeFactory:fakeBridge()});
  assert.equal(report.status,'completed');
  const provider=JSON.parse(await readFile(join(home,'aws-provider.json'),'utf8'));
  assert.equal(provider.relativeUri,'/v2/credentials/fixture-role');
  assert.ok(!(await readFile(join(home,'aws.log'),'utf8')).includes('--profile'));
  for(const id of ['source-task','target-task']) assert.deepEqual(JSON.parse(await readFile(join(home,'trace-'+id+'.json'),'utf8')).aws,[]);
}));
