import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { optionsFrom, commandArgs, collectEvents, checkContinuity, assertConversationOnly, requireBedrockAccess, verifyBridgeAudit } from '../local/continuity.mjs';

test('provider change forks the precise source session, without putting the prompt in arguments', () => {
  const options = optionsFrom([]);
  const source = commandArgs({ workspace: '/project', options });
  assert.ok(source.includes('forced_login_method="chatgpt"'));
  assert.ok(source.includes('model_provider="openai"'));
  const target = commandArgs({ workspace: '/project', options, threadId: 'source-id' });
  assert.deepEqual(target.slice(-3), ['fork', 'source-id', '-']);
  assert.ok(target.includes('model_provider="amazon-bedrock"'));
  assert.ok(target.includes('model_providers.amazon-bedrock.base_url="https://bedrock-mantle.us-east-1.api.aws/v1"'));
  assert.ok(!target.includes('forced_login_method="chatgpt"'));
});

test('closed GPT inference profiles retain the Runtime route', () => {
  const options = optionsFrom(['--bedrock-model', 'global.openai.gpt-6-sol']);
  assert.equal(options.provider, 'amazon-bedrock-runtime');
  assert.equal(options.baseUrl, undefined);
});

test('container runtime options preserve the default inner sandbox unless explicitly selected', () => {
  const options = optionsFrom(['--aws-env', '--run-root', '/data/runs']);
  assert.equal(options.awsEnv, true);
  assert.equal(options.runRoot, '/data/runs');
  const normal = commandArgs({ workspace: '/data/project', options });
  assert.equal(normal[normal.indexOf('--sandbox') + 1], 'workspace-write');
  const outer = commandArgs({ workspace: '/data/project', options: { ...options, containerIsolation: true } });
  assert.equal(outer[outer.indexOf('--sandbox') + 1], 'danger-full-access');
  assert.ok(!outer.includes('--dangerously-bypass-approvals-and-sandbox'));
});

test('Mantle history recall must verify the Mantle provider in session metadata', () => {
  assert.equal(checkContinuity({ sourceId: 'a', targetId: 'b', expected: 'token', response: '{"memoryToken":"token"}', providers: { source: 'openai', target: 'amazon-bedrock' }, expectedProvider: 'amazon-bedrock' }), true);
});

test('HTTP 200 with an SSE error or missing completion cannot pass the adapter audit', () => {
  assert.doesNotThrow(() => verifyBridgeAudit([{ status: 200, eventTypes: ['response.completed'] }]));
  assert.throws(() => verifyBridgeAudit([{ status: 200, eventTypes: ['error'], upstreamError: 'invalid input' }]), /completed Bedrock/);
  assert.throws(() => verifyBridgeAudit([]), /completed Bedrock/);
  assert.throws(() => verifyBridgeAudit([{ status: 200, eventTypes: ['response.created'] }]), /completed Bedrock/);
});

test('an emitted thread ID without a completed turn is not success', () => {
  assert.throws(() => collectEvents('{"type":"thread.started","thread_id":"id"}\n{"type":"turn.failed"}'), /did not complete/);
});

test('requires distinct threads, both recorded providers, and exact history recall', () => {
  const good = { sourceId: 'a', targetId: 'b', expected: 'challenge', response: '{"memoryToken":"challenge"}', providers: { source: 'openai', target: 'amazon-bedrock-runtime' } };
  assert.equal(checkContinuity(good), true);
  assert.throws(() => checkContinuity({ ...good, targetId: 'a' }), /distinct/);
  assert.throws(() => checkContinuity({ ...good, response: '{"memoryToken":"guess"}' }), /recall/);
  assert.throws(() => checkContinuity({ ...good, providers: { source: 'openai', target: 'openai' } }), /routes/);
});

test('rejects unknown or incomplete CLI options', () => {
  assert.throws(() => optionsFrom(['--bedrock-model']), /incomplete/);
  assert.throws(() => optionsFrom(['--force']), /Unknown/);
});

test('rejects a memory proof if the source agent leaked the challenge into project files', async () => {
  const workspace = await mkdtemp(join(tmpdir(), 'continuity-test-'));
  try {
    await writeFile(join(workspace, 'greet.mjs'), 'ordinary code');
    await assertConversationOnly(workspace, 'challenge-token');
    await writeFile(join(workspace, 'notes.txt'), 'challenge-token');
    await assert.rejects(assertConversationOnly(workspace, 'challenge-token'), /history-only/);
  } finally { await rm(workspace, { recursive: true, force: true }); }
});

test('catalog visibility and IAM authorization do not substitute for model agreement access', () => {
  const available = { modelId: 'openai.gpt-6-sol', authorizationStatus: 'AUTHORIZED', agreementAvailability: { status: 'AVAILABLE' }, entitlementAvailability: 'AVAILABLE', regionAvailability: 'AVAILABLE' };
  assert.doesNotThrow(() => requireBedrockAccess(available));
  assert.throws(() => requireBedrockAccess({ ...available, agreementAvailability: { status: 'NOT_AVAILABLE' } }), /agreement=NOT_AVAILABLE/);
  assert.throws(() => requireBedrockAccess({ modelId: 'openai.gpt-6-sol' }), /unknown/);
});


test('automatic handoff resumes the source on subscription before considering a Bedrock fork', () => {
  const options = optionsFrom(['--auto-handoff', '--simulate-allowance', '--bedrock-max-usd', '0.5']);
  assert.equal(options.maxUsd, 0.5);
  assert.equal(options.simulateAllowance, true);
  const args = commandArgs({ workspace: '/project', options, resumeId: 'source-id' });
  assert.deepEqual(args.slice(-3), ['resume', 'source-id', '-']);
  assert.ok(args.includes('model_provider="openai"'));
  assert.throws(() => optionsFrom(['--simulate-allowance']), /requires/);
  assert.throws(() => optionsFrom(['--bedrock-max-usd', '1']), /require/);
  assert.throws(() => optionsFrom(['--auto-handoff', '--bedrock-max-usd', 'no']), /Invalid budget/);
  assert.throws(() => optionsFrom(['--auto-handoff', '--aws-region', 'eu-west-1']), /currently supports/);
});
