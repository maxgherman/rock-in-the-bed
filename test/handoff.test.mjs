import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { handoffDecision, orchestrate, requestBudget } from '../local/handoff.mjs';
import { demo } from '../local/handoff-demo.mjs';

const eventResult = (error, middle = [], extra = {}) => ({ code: 1, stdout: [
  { type: 'thread.started', thread_id: 'source' }, ...middle,
  { type: 'turn.failed', error },
].map((e) => JSON.stringify(e)).join('\n'), transport: 'app-server', appServer: { settled: true, threadId: 'source', turnId: 'turn', status: 'failed', error }, ...extra });
const limit = { codexErrorInfo: 'usageLimitExceeded', message: 'limit' };
const decision = (value) => handoffDecision(value, 'source');
const tool = (type, status = 'completed') => ({ type: 'item.completed', item: { id: 'tool-1', type, status, exit_code: 0 } });

async function temporary(fn) {
  const root = await mkdtemp(join(tmpdir(), 'handoff-'));
  try { await fn(root); } finally { await rm(root, { recursive: true, force: true }); }
}

test('only structured terminal subscription exhaustion permits a switch', () => {
  assert.equal(decision(eventResult(limit)).switch, true);
  assert.equal(decision(eventResult({ message: "You've hit your usage limit. Try again later." })).switch, false);
  assert.equal(decision(eventResult(limit, [tool('file_change')])).switch, true);
  assert.equal(decision(eventResult(limit, [], { transport: undefined })).switch, false);
});

test('authentication, throttling, network and ambiguous errors do not trigger paid fallback', () => {
  for (const error of [{ code: 'rate_limit_exceeded', message: '429' }, { code: 'unauthorized', message: '401' },
    { message: 'network disconnected' }, { message: 'usage limit maybe' }, { code: 'unauthorized', message: "You've hit your usage limit" }]) {
    assert.equal(decision(eventResult(error)).switch, false);
  }
  assert.equal(decision(eventResult(limit, [], { timedOut: true })).switch, false);
  assert.equal(decision(eventResult(limit, [], { signal: 'SIGTERM' })).switch, false);
  assert.equal(decision(eventResult(limit, [], { stdout: '{truncated' })).switch, false);
  assert.equal(handoffDecision(eventResult(limit), 'another-source').switch, false);
});

test('tool output and assistant text cannot impersonate control-plane limit failures', () => {
  const output = JSON.stringify(limit);
  assert.equal(decision(eventResult({ message: 'unknown' }, [{ type: 'item.completed', item: { id: 'x', type: 'agent_message', text: output } }])).switch, false);
});

test('unfinished and failed tools stop for review; completed non-idempotent edits may continue', () => {
  const started = { type: 'item.started', item: { id: 'tool-1', type: 'command_execution', status: 'in_progress' } };
  assert.equal(decision(eventResult(limit, [started])).reason, 'unfinished-tool-needs-review');
  assert.equal(decision(eventResult(limit, [started, tool('command_execution')])).switch, true);
  assert.equal(decision(eventResult(limit, [tool('command_execution', 'failed')])).switch, false);
  assert.equal(decision(eventResult(limit, [{ ...tool('command_execution'), item: { ...tool('command_execution').item, exit_code: 1 } }])).switch, false);
});

test('successful subscription stays on subscription; contradictory completion is rejected', () => {
  const ok = { code: 0, stdout: [{ type: 'thread.started', thread_id: 'source' }, { type: 'turn.completed' }].map(JSON.stringify).join('\n') };
  assert.equal(decision(ok).reason, 'completed');
  assert.equal(decision({ ...ok, code: 1 }).reason, 'inconsistent-completion');
  assert.equal(decision(eventResult(limit, [{ type: 'turn.completed' }])).switch, false);
});

test('budget caps output and reserves uncertain requests without refunds', async () => {
  const persisted = [];
  const budget = requestBudget({ maxRequests: 2, onReserve: async (ledger) => persisted.push(ledger) });
  assert.equal((await budget.reserve({ max_output_tokens: 9000 })).max_output_tokens, 4096);
  assert.equal((await budget.reserve({ max_output_tokens: 100 })).max_output_tokens, 100);
  await assert.rejects(budget.reserve({}), /budget exhausted/);
  assert.equal(persisted.length, 2);
  assert.equal(budget.ledger.reservedMicros, 264192);
  const insufficient = requestBudget({ maxUsd: 0.01 });
  await assert.rejects(insufficient.reserve({}), /budget exhausted/);
  assert.equal(insufficient.ledger.requests, 0);
  await assert.rejects(requestBudget().reserve({ service_tier: 'priority' }), /default service tier/);
  assert.throws(() => requestBudget({ maxRequests: NaN }), /Invalid budget/);
  assert.throws(() => requestBudget({ maxOutputTokens: 1.5 }), /limit/);
});

test('offline full handoff preserves a completed non-idempotent edit and refuses replay', async () => temporary(async (root) => {
  const result = await demo(root);
  assert.equal(result.status, 'passed');
  assert.equal(result.modelRequests, 0);
  assert.equal(result.completedEdits, 1);
  const saved = JSON.parse(await readFile(join(root, 'handoff/handoff.json'), 'utf8'));
  assert.equal(saved.decision.reason, 'subscription-allowance-exhausted');
  let called = false;
  await assert.rejects(orchestrate({ directory: result.directory, workspace: join(root, 'project'), subscription: () => { called = true; } }), /already attempted/);
  assert.equal(called, false);
}));

test('fallback failure cannot cause a repeated paid attempt on restart', async () => temporary(async (root) => {
  const workspace = join(root, 'project'); await mkdir(workspace);
  let calls = 0;
  const config = { directory: join(root, 'handoff'), workspace, sourceThreadId: 'source',
    subscription: async () => eventResult(limit), bedrock: async () => { calls++; throw new Error('disconnected after edit'); }, validate: async () => {} };
  await assert.rejects(orchestrate(config), /disconnected/);
  await assert.rejects(orchestrate(config), /already attempted/);
  assert.equal(calls, 1);
  assert.equal(JSON.parse(await readFile(join(root, 'handoff/handoff.json'), 'utf8')).phase, 'stopped');
}));

test('concurrent launch is locked and a crash marker prevents automatic recovery', async () => temporary(async (root) => {
  const directory = join(root, 'handoff'); await mkdir(directory);
  await writeFile(join(directory, 'lock'), '');
  let called = false;
  const config = { directory, subscription: async () => { called = true; } };
  await assert.rejects(orchestrate(config), /EEXIST/);
  await rm(join(directory, 'lock'));
  await writeFile(join(directory, 'handoff.json'), JSON.stringify({ phase: 'bedrock-running' }));
  await assert.rejects(orchestrate(config), /already attempted/);
  assert.equal(called, false);
}));

test('completed subscription does not invoke the fallback', async () => temporary(async (root) => {
  let calls = 0;
  const result = await orchestrate({ directory: join(root, 'handoff'), sourceThreadId: 'source',
    subscription: async () => ({ code: 0, stdout: '{"type":"thread.started","thread_id":"source"}\n{"type":"turn.completed"}\n' }),
    bedrock: async () => { calls++; }, validate: async () => {} });
  assert.equal(result.provider, 'openai');
  assert.equal(calls, 0);
}));
