import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';

import { codexFixture } from './codex-fixture.mjs';

const execute = promisify(execFile);
async function fixture(mode, check) {
  const fixtureRoot = process.env.ROCK_RUN_ROOT || resolve('artifacts/test-fixtures');
  await mkdir(fixtureRoot, { recursive: true });
  const root = await mkdtemp(join(fixtureRoot, 'handoff-cli-'));
  try {
    const run = join(root, 'run'), home = join(run, 'codex'), bin = join(root, 'bin');
    await mkdir(join(run, 'project'), { recursive: true });
    await mkdir(join(home, 'sessions'), { recursive: true });
    await mkdir(bin);
    await writeFile(join(home, 'auth.json'), JSON.stringify({ auth_mode: 'chatgpt', tokens: { access_token: 'fixture-only' } }));
    await writeFile(join(bin, 'package.json'), JSON.stringify({ type: 'commonjs' }));
    await writeFile(join(run, 'state.json'), JSON.stringify({ threadId: 'source-fixture', token: 'fixture-memory-token', codexHome: home }));
    await writeFile(join(home, 'sessions/source-fixture.jsonl'), JSON.stringify({ type: 'session_meta', payload: { id: 'source-fixture', model_provider: 'openai' } }) + '\n');
    await writeFile(join(run, 'project/greet.mjs'), 'export function greet(name) { return `Hello, ${name.trim()}!`; }\n');
    const codex = join(bin, 'codex');
    await writeFile(codex, codexFixture, { mode: 0o700 });
    await writeFile(join(bin, 'aws'), `#!/usr/bin/env node
const fs=require('fs');fs.appendFileSync(process.env.CODEX_HOME+'/aws-calls.txt',process.argv.slice(2).join(' ')+'\\n');
console.log(JSON.stringify(process.argv[2]==='configure'?{AccessKeyId:'fixture-only',SecretAccessKey:'fixture-only'}:{modelId:'openai.gpt-oss-20b-1',authorizationStatus:'AUTHORIZED',agreementAvailability:{status:'AVAILABLE'},entitlementAvailability:'AVAILABLE',regionAvailability:'AVAILABLE'}));
`, { mode: 0o700 });
    const fixtureEnv = { ...process.env };
    delete fixtureEnv.NODE_TEST_CONTEXT;
    let result;
    try {
      result = await execute(process.execPath, [resolve('local/continuity.mjs'), '--auto-handoff', '--continue', run,
        ...(mode === 'limit' ? ['--bedrock-max-usd', '0.01'] : [])], {
        env: { ...fixtureEnv, CODEX_HOME: home, ROCK_CODEX_BIN: codex, HANDOFF_FIXTURE_MODE: mode, PATH: bin + ':' + process.env.PATH }, timeout: 20000,
      });
    } catch (error) { result = error; }
    const report = JSON.parse(await readFile(join(run, 'report.json'), 'utf8'));
    if (!report.handoffFile) throw new Error(report.error + ' / ' + result.stderr);
    await check({ root, run, home, result, report });
  } finally { await rm(root, { recursive: true, force: true }); }
}

test('CLI automatic mode completes on subscription without invoking AWS', async () => fixture('success', async ({ home, report }) => {
  assert.equal(report.status, 'passed');
  assert.equal(report.completedProvider, 'openai');
  assert.equal(report.memoryChallengePassed, true);
  await assert.rejects(readFile(join(home, 'aws-calls.txt')), /ENOENT/);
}));

test('CLI authentication failure stops without invoking AWS', async () => fixture('auth', async ({ home, run, report }) => {
  assert.equal(report.status, 'blocked');
  const handoff = JSON.parse(await readFile(join(run, 'handoff/handoff.json'), 'utf8'));
  assert.equal(handoff.decision.reason, 'other-provider-error');
  await assert.rejects(readFile(join(home, 'aws-calls.txt')), /ENOENT/);
}));

test('CLI limit detection reaches the adapter and its budget rejects before inference', async () => fixture('limit', async ({ run, report }) => {
  assert.equal(report.status, 'blocked');
  assert.equal(report.bedrockBudget.requests, 0);
  assert.match(report.bridgeAudit.at(-1).error, /budget exhausted/);
  const handoff = JSON.parse(await readFile(join(run, 'handoff/handoff.json'), 'utf8'));
  assert.equal(handoff.decision.switch, true);
  assert.equal(handoff.phase, 'stopped');
}));
