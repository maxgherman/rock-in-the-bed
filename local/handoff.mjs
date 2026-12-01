import { createHash, randomUUID } from 'node:crypto';
import { mkdir, open, readFile, readdir, rename, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

export async function saveJson(path, value) {
  const temporary = `${path}.${randomUUID()}.tmp`;
  await writeFile(temporary, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 });
  await rename(temporary, path);
}

export function readEvents(stdout) {
  return stdout.split('\n').filter((line) => line.trim()).map((line) => {
    const event = JSON.parse(line);
    if (!event || typeof event.type !== 'string') throw new Error('Invalid Codex event');
    return event;
  });
}

export function startedThreadId(stdout) {
  const ids = [...new Set(readEvents(stdout).filter((event) => event.type === 'thread.started').map((event) => event.thread_id))];
  if (ids.length !== 1 || typeof ids[0] !== 'string' || !ids[0]) throw new Error('Expected one source thread ID');
  return ids[0];
}

// Only terminal control events count. Tool output and assistant prose are untrusted.
// App Server terminal state supplies the exhaustion signal; prose is never used.
export function handoffDecision(result, sourceThreadId) {
  if (typeof sourceThreadId !== 'string' || !sourceThreadId) return { switch: false, reason: 'missing-source-thread' };
  if (result.timedOut || result.signal || result.code === null) return { switch: false, reason: 'process-interrupted' };
  let events;
  try { events = readEvents(result.stdout); } catch { return { switch: false, reason: 'invalid-event-stream' }; }
  const ids = [...new Set(events.filter((e) => e.type === 'thread.started').map((e) => e.thread_id))];
  if (ids.length !== 1 || ids[0] !== sourceThreadId) return { switch: false, reason: 'source-thread-mismatch' };
  if (events.some((e) => e.type === 'turn.completed')) return { switch: false, reason: result.code === 0 && !events.some((e) => e.type === 'turn.failed') ? 'completed' : 'inconsistent-completion' };
  if (result.code === 0) return { switch: false, reason: 'inconsistent-failure' };
  const failure = events.at(-1);
  if (failure?.type !== 'turn.failed') return { switch: false, reason: 'missing-terminal-failure' };
  const structured = result.appServer;
  if (result.transport !== 'app-server' || !structured?.settled || structured.threadId !== sourceThreadId
    || typeof structured.turnId !== 'string' || !structured.turnId || structured.status !== 'failed') {
    return { switch: false, reason: 'missing-structured-terminal-error' };
  }
  const lastError = structured.errors?.at(-1);
  const code = structured.error?.codexErrorInfo
    ?? (lastError?.willRetry === false ? lastError.error?.codexErrorInfo : undefined);
  if (code !== 'usageLimitExceeded') return { switch: false, reason: 'other-provider-error' };
  const pending = new Set();
  const sideEffects = new Set(['command_execution', 'file_change', 'mcp_tool_call', 'web_search']);
  for (const event of events) {
    if (!event.type?.startsWith('item.')) continue;
    const item = event.item;
    if (!item) return { switch: false, reason: 'unknown-tool-state' };
    if (['agent_message', 'reasoning', 'plan', 'user_message', 'context_compaction', 'image_view', 'sleep'].includes(item.type)) continue;
    if (!sideEffects.has(item.type)) return { switch: false, reason: 'unknown-tool-state' };
    if (!item.id) return { switch: false, reason: 'unknown-tool-state' };
    if (event.type === 'item.started' || event.type === 'item.updated') pending.add(item.id);
    if (event.type === 'item.completed') {
      if (!['completed', 'failed'].includes(item.status)) return { switch: false, reason: 'unknown-tool-state' };
      pending.delete(item.id);
      if (item.status === 'failed' || (item.type === 'command_execution' && item.exit_code !== 0)) return { switch: false, reason: 'failed-tool-needs-review' };
    }
  }
  if (pending.size) return { switch: false, reason: 'unfinished-tool-needs-review' };
  return { switch: true, reason: 'subscription-allowance-exhausted' };
}

export async function workspaceSnapshot(directory) {
  const files = {};
  async function visit(path, prefix = '') {
    for (const entry of (await readdir(path, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
      if (entry.name === '.git') continue;
      const name = prefix + entry.name;
      if (entry.isSymbolicLink()) throw new Error('Workspace symlink requires review before handoff');
      if (entry.isDirectory()) await visit(join(path, entry.name), name + '/');
      else if (entry.isFile()) files[name] = createHash('sha256').update(await readFile(join(path, entry.name))).digest('hex');
      else throw new Error('Unsupported workspace entry');
    }
  }
  await visit(directory);
  return files;
}

// Reserve a full model-context input plus capped output BEFORE each request.
// Planning rates are operator assumptions, not fetched AWS billing prices.
export function requestBudget({ maxRequests = 8, maxOutputTokens = 4096, maxUsd = 1,
  inputUsdPerMillion = 1, outputUsdPerMillion = 1, onReserve = async () => {} } = {}) {
  for (const [key, value] of Object.entries({ maxRequests, maxOutputTokens, maxUsd, inputUsdPerMillion, outputUsdPerMillion })) {
    if (!Number.isFinite(value) || value <= 0) throw new Error(`Invalid budget ${key}`);
  }
  if (!Number.isInteger(maxRequests) || !Number.isInteger(maxOutputTokens) || maxOutputTokens > 16384) throw new Error('Invalid request/output token limit');
  const inputTokenCeiling = 128000; // Pinned GPT-OSS-20B model context limit.
  const reserveMicros = Math.ceil(inputTokenCeiling * inputUsdPerMillion + maxOutputTokens * outputUsdPerMillion);
  const ledger = { maxRequests, maxOutputTokens, maxUsd, inputUsdPerMillion, outputUsdPerMillion, inputTokenCeiling, requests: 0, reservedMicros: 0 };
  return {
    ledger,
    async reserve(body) {
      if (body.max_output_tokens !== undefined && (!Number.isInteger(body.max_output_tokens) || body.max_output_tokens <= 0)) throw new Error('Invalid requested output token limit');
      if (body.service_tier && body.service_tier !== 'default') throw new Error('Budget supports only the default service tier');
      if (ledger.requests >= maxRequests || ledger.reservedMicros + reserveMicros > Math.floor(maxUsd * 1e6)) throw new Error('Bedrock request budget exhausted; no request forwarded');
      ledger.requests++;
      ledger.reservedMicros += reserveMicros;
      await onReserve({ ...ledger }); // Persist before forwarding, never refund uncertain requests.
      return { ...body, service_tier: 'default', max_output_tokens: Math.min(body.max_output_tokens ?? maxOutputTokens, maxOutputTokens) };
    },
  };
}

export async function orchestrate({ directory, workspace, sourceThreadId, subscription, bedrock, validate, simulated = false, planned = false, beforeHandoff = async () => {}, snapshot = workspaceSnapshot }) {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const lockPath = join(directory, 'lock');
  const lock = await open(lockPath, 'wx');
  const statePath = join(directory, 'handoff.json');
  let state;
  async function record(phase, extra = {}) {
    state = { ...state, ...extra, phase, updatedAt: new Date().toISOString() };
    await saveJson(statePath, state);
  }
  try {
    try { await readFile(statePath); throw new Error('Handoff already attempted; inspect saved state before any manual recovery'); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    state = { sourceThreadId, simulated, automatic: !planned, transitions: [] };
    await record('subscription-running');
    const primary = await subscription(); // Must return only after the process has exited.
    await writeFile(join(directory, 'subscription.jsonl'), primary.stdout, { mode: 0o600 });
    if (!sourceThreadId) sourceThreadId = startedThreadId(primary.stdout);
    state.sourceThreadId = sourceThreadId;
    let decision = handoffDecision(primary, sourceThreadId);
    if (planned && decision.reason === 'completed') {
      const turn = primary.appServer;
      if (primary.transport !== 'app-server' || !turn?.settled || turn.threadId !== sourceThreadId || !turn.turnId || turn.status !== 'completed') throw new Error('Planned handoff requires a settled successful subscription turn');
      const pending = new Set();
      for (const event of readEvents(primary.stdout)) {
        if (!event.type.startsWith('item.') || !event.item || ['agent_message', 'reasoning', 'plan', 'user_message', 'context_compaction', 'image_view', 'sleep'].includes(event.item.type)) continue;
        if (!event.item.id) throw new Error('Unknown tool state at planned handoff');
        if (event.type === 'item.started' || event.type === 'item.updated') pending.add(event.item.id);
        if (event.type === 'item.completed') pending.delete(event.item.id);
      }
      if (pending.size) throw new Error('Unfinished tool at planned handoff');
      decision = { switch: true, reason: 'planned-continuation' };
    } else if (planned) {
      throw new Error(`Planned handoff requires successful subscription completion: ${decision.reason}`);
    }
    state.transitions.push({ from: 'subscription', to: decision.switch ? 'bedrock' : 'stop', reason: decision.reason });
    await record('classified', { decision });
    if (decision.reason === 'completed') {
      await validate(primary, false);
      await record('passed', { provider: 'openai' });
      return { provider: 'openai', result: primary, state };
    }
    if (!decision.switch) throw new Error(`Handoff stopped: ${decision.reason}`);
    if (planned) await beforeHandoff(primary);
    const checkpoint = await snapshot(workspace);
    await record('checkpointed', { checkpoint });
    if (JSON.stringify(await snapshot(workspace)) !== JSON.stringify(checkpoint)) throw new Error('Workspace changed before handoff');
    // A durable started marker makes crash recovery fail closed. Never retry this
    // callback automatically: commands may already have changed files.
    await record('bedrock-running');
    const target = await bedrock({ checkpoint, sourceThreadId });
    await validate(target, true);
    await record('passed', { provider: 'bedrock' });
    return { provider: 'bedrock', result: target, state };
  } catch (error) {
    if (state) await record('stopped', { error: error.message });
    throw error;
  } finally {
    await lock.close();
    await unlink(lockPath);
  }
}
