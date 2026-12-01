import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { orchestrate, requestBudget, saveJson } from './handoff.mjs';
import { appServerResult } from './app-server.mjs';

export async function demo(root) {
  const directory = join(root, 'handoff');
  const workspace = join(root, 'project');
  await mkdir(workspace, { recursive: true, mode: 0o700 });
  await writeFile(join(workspace, 'completed-actions.txt'), '');
  let edits = 0, calls = 0;
  const budget = requestBudget({ onReserve: (ledger) => saveJson(join(root, 'bedrock-budget.json'), ledger) });
  const result = await orchestrate({ directory, workspace, sourceThreadId: 'simulated-source', simulated: true,
    subscription: async () => {
      // A non-idempotent completed operation before allowance exhaustion.
      edits++;
      await writeFile(join(workspace, 'completed-actions.txt'), 'subscription-edit\n', { flag: 'a' });
      return appServerResult({ threadId: 'simulated-source', turnId: 'simulated-turn', notifications: [
        { method: 'item/started', params: { threadId: 'simulated-source', turnId: 'simulated-turn', item: { id: 'edit-1', type: 'commandExecution', status: 'inProgress' } } },
        { method: 'item/completed', params: { threadId: 'simulated-source', turnId: 'simulated-turn', item: { id: 'edit-1', type: 'commandExecution', status: 'completed', exitCode: 0 } } },
      ], terminal: { id: 'simulated-turn', status: 'failed', error: { codexErrorInfo: 'usageLimitExceeded', message: 'Simulated allowance exhaustion' }, items: [] } });
    },
    bedrock: async ({ checkpoint, sourceThreadId }) => {
      calls++;
      assert.equal(sourceThreadId, 'simulated-source');
      assert.ok(checkpoint['completed-actions.txt']);
      await budget.reserve({ input: [], max_output_tokens: 2000 });
      assert.equal(await readFile(join(workspace, 'completed-actions.txt'), 'utf8'), 'subscription-edit\n');
      await writeFile(join(workspace, 'bedrock-result.txt'), 'continued without replay\n');
      return { simulated: true };
    },
    validate: async () => {
      assert.equal(edits, 1);
      assert.equal(calls, 1);
      assert.equal(await readFile(join(workspace, 'completed-actions.txt'), 'utf8'), 'subscription-edit\n');
      assert.equal(await readFile(join(workspace, 'bedrock-result.txt'), 'utf8'), 'continued without replay\n');
    },
  });
  return { status: result.state.phase, simulated: true, modelRequests: 0, completedEdits: edits, fallbackInvocations: calls, directory };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const root = process.env.ROCK_RUN_ROOT || resolve(dirname(fileURLToPath(import.meta.url)), '../artifacts/handoff');
  const directory = join(root, `simulation-${Date.now()}`);
  demo(directory).then((result) => console.log(JSON.stringify(result, null, 2))).catch((error) => { console.error(error.message); process.exitCode = 1; });
}
