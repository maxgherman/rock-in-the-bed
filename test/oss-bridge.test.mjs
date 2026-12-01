import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeRequest, normalizeToolName, signRequest, responseTranslator } from '../local/oss-bridge.mjs';

test('keeps historical non-callable tool calls as text history without exposing dead tool schemas', () => {
  const original = { input: [
    { type: 'additional_tools', role: 'developer', tools: [{ type: 'namespace', name: 'functions', tools: [{ name: 'exec', description: 'huge dead schema' }] }, { name: 'old_tool' }] },
    { type: 'custom_tool_call', name: 'exec', call_id: 'c1', input: 'old operation' },
    { type: 'custom_tool_call_output', call_id: 'c1', output: [{ type: 'input_text', text: 'old result' }] },
    { type: 'message', role: 'user', id: 'old', content: [{ type: 'input_text', text: 'keep this instruction' }] },
  ], tools: [{ type: 'function', name: 'exec_command' }], include: ['reasoning.encrypted_content'] };
  const { body, changes, activeToolNames } = normalizeRequest(original);
  assert.deepEqual([...activeToolNames], ['exec_command']);
  assert.equal(body.input[0].role, 'developer');
  assert.match(body.input[0].content, /functions\.exec/);
  assert.match(body.input[0].content, /old_tool/);
  assert.doesNotMatch(body.input[0].content, /huge dead schema/);
  assert.equal(body.input[1].type, 'message');
  assert.equal(body.input[1].role, 'assistant');
  assert.match(body.input[1].content, /c1/);
  assert.match(body.input[1].content, /old operation/);
  assert.equal(body.input[2].type, 'message');
  assert.equal(body.input[2].role, 'developer');
  assert.match(body.input[2].content, /c1/);
  assert.match(body.input[2].content, /old result/);
  assert.equal(body.input[3].role, 'user');
  assert.equal(body.input[3].content, 'keep this instruction');
  assert.deepEqual(changes, {
    historicalToolDefinitions: 1,
    historicalFreeformCalls: 1,
    historicalFreeformResults: 1,
    retiredToolCalls: 1,
    retiredToolResults: 1,
    disabledToolNamespaces: [],
    wrappedPatchTools: 0,
  });
  assert.equal(original.input[1].type, 'custom_tool_call');
});

test('keeps historical active wrapped freeform calls as paired function calls', () => {
  const { body, changes } = normalizeRequest({
    input: [
      { type: 'custom_tool_call', name: 'apply_patch', call_id: 'p1', input: '*** Begin Patch\n*** End Patch' },
      { type: 'custom_tool_call_output', call_id: 'p1', output: '{}' },
    ],
    tools: [{ type: 'custom', name: 'apply_patch' }],
  });
  assert.equal(body.input[0].type, 'function_call');
  assert.equal(body.input[0].name, 'apply_patch');
  assert.equal(body.input[0].arguments, JSON.stringify({ input: '*** Begin Patch\n*** End Patch' }));
  assert.equal(body.input[1].type, 'function_call_output');
  assert.equal(body.input[1].call_id, 'p1');
  assert.equal(changes.retiredToolCalls, 0);
  assert.equal(changes.wrappedPatchTools, 1);
});

test('exposes the real patch tool as a JSON function and translates its completed call back', () => {
  const { body, changes, activeToolNames } = normalizeRequest({ input: [], tools: [{ type: 'custom', name: 'apply_patch' }] });
  assert.equal(body.tools[0].type, 'function');
  assert.equal(body.tools[0].name, 'apply_patch');
  assert.equal(changes.wrappedPatchTools, 1);
  const translator = responseTranslator(activeToolNames);
  const patch = '*** Begin Patch\n*** Add File: hello.txt\n+hello\n*** End Patch';
  const start = translator.translate({ type: 'response.output_item.added', item: { id: 'fc1', type: 'function_call', name: 'apply_patch', call_id: 'call1', arguments: '' } });
  assert.equal(start.item.type, 'custom_tool_call');
  assert.equal(translator.translate({ type: 'response.function_call_arguments.delta', item_id: 'fc1', delta: '{"input":' }), null);
  const done = translator.translate({ type: 'response.output_item.done', item: { id: 'fc1', type: 'function_call', name: 'apply_patch', call_id: 'call1', arguments: JSON.stringify({ input: patch }) } });
  assert.equal(done.item.input, patch);
  assert.equal(done.item.call_id, 'call1');
  assert.equal(translator.patchCalls, 1);
  assert.throws(() => translator.translate({ type: 'response.output_item.done', item: { type: 'function_call', name: 'apply_patch', arguments: '{bad' } }), /Invalid apply_patch/);
});

test('sanitizes Harmony channel leakage only for active declared tool names', () => {
  const active = new Set(['exec_command', 'apply_patch']);
  assert.equal(normalizeToolName('exec_command<|channel|>commentary', active), 'exec_command');
  assert.equal(normalizeToolName('exec_commandcommentary', active), 'exec_command');
  assert.equal(normalizeToolName('functions.apply_patch<|channel|>commentary', active), 'apply_patch');
  assert.equal(normalizeToolName('exec<|channel|>commentary', active), 'exec<|channel|>commentary');
  assert.equal(normalizeToolName('exec', active), 'exec');

  const translator = responseTranslator(active);
  const added = translator.translate({ type: 'response.output_item.added', item: { id: 'fc2', type: 'function_call', name: 'exec_command<|channel|>commentary', call_id: 'c2', arguments: '' } });
  assert.equal(added.item.name, 'exec_command');
  const done = translator.translate({ type: 'response.output_item.done', item: { id: 'fc2', type: 'function_call', name: 'exec_command<|channel|>commentary', call_id: 'c2', arguments: '{"cmd":"ls"}' } });
  assert.equal(done.item.name, 'exec_command');
  assert.equal(translator.sanitizedToolNames, 1);

  const patchDone = translator.translate({ type: 'response.output_item.done', item: { id: 'fc3', type: 'function_call', name: 'apply_patch<|channel|>commentary', call_id: 'c3', arguments: JSON.stringify({ input: '*** Begin Patch\n*** End Patch' }) } });
  assert.equal(patchDone.item.type, 'custom_tool_call');
  assert.equal(patchDone.item.name, 'apply_patch');
  assert.equal(translator.patchCalls, 1);
  assert.equal(translator.sanitizedToolNames, 2);
});

test('ordinary function calls pass through the response translator unchanged', () => {
  const event = { type: 'response.function_call_arguments.delta', item_id: 'shell1', delta: '{"cmd":' };
  assert.deepEqual(responseTranslator().translate(event), event);
});

test('assistant output is preserved as a standard input message without output-ID requirements', () => {
  const { body } = normalizeRequest({ input: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Previously completed work' }] }] });
  assert.deepEqual(body.input, [{ type: 'message', role: 'assistant', content: 'Previously completed work' }]);
});

test('unsupported content fails explicitly instead of silently dropping history', () => {
  assert.throws(() => normalizeRequest({ input: [{ type: 'unknown' }] }), /Unsupported history/);
  assert.throws(() => normalizeRequest({ input: [], tools: [{ type: 'namespace' }] }), /standard function/);
});

test('SigV4 signing binds the request to the Mantle service, Region, path and payload', () => {
  const options = { credentials: { AccessKeyId: 'example', SecretAccessKey: 'example-secret', SessionToken: 'example-session' }, region: 'us-east-1', host: 'bedrock-mantle.us-east-1.api.aws', path: '/v1/responses', payload: '{}', now: new Date('2026-11-28T06:00:00Z') };
  const first = signRequest(options);
  assert.match(first.authorization, /20261128\/us-east-1\/bedrock-mantle\/aws4_request/);
  assert.equal(first['x-amz-date'], '20261128T060000Z');
  assert.notEqual(first.authorization, signRequest({ ...options, payload: '{"different":true}' }).authorization);
  assert.notEqual(first.authorization, signRequest({ ...options, path: '/other' }).authorization);
});
