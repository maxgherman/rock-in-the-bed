import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

export function appServerArgs(options) {
  return ['app-server', '--listen', 'stdio://',
    '-c', 'forced_login_method="chatgpt"', '-c', 'model_provider="openai"',
    '-c', 'approval_policy="never"', '-c', `sandbox_mode="${options.containerIsolation ? 'danger-full-access' : 'workspace-write'}"`,
    '-c', 'web_search="disabled"', '-c', 'service_tier="default"',
    '-c', 'features.apps=false', '-c', 'features.plugins=false', '-c', 'features.multi_agent=false', '-c', 'features.multi_agent_v2=false'];
}

// App Server has no exec-style --ignore-user-config flag in the pinned CLI.
// Give it an isolated home containing only the subscription login. Its histories
// and any refreshed login remain here; the Bedrock fork uses the same home.
export async function prepareAppServerHome(runDir, parentEnv = process.env) {
  const home = join(runDir, 'codex');
  await mkdir(home, { recursive: true, mode: 0o700 });
  try { await readFile(join(home, 'auth.json')); return home; }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  const raw = await readFile(join(parentEnv.CODEX_HOME || join(homedir(), '.codex'), 'auth.json'), 'utf8');
  let auth;
  try { auth = JSON.parse(raw); }
  catch { throw new Error('Could not parse subscription login; sign in with ChatGPT before retrying'); }
  if (auth.auth_mode !== 'chatgpt' || !auth.tokens) throw new Error('A ChatGPT subscription login is required');
  try { await writeFile(join(home, 'auth.json'), JSON.stringify(auth), { mode: 0o600, flag: 'wx' }); }
  catch (error) { if (error.code !== 'EEXIST') throw error; }
  return home;
}

function normalizedItem(item) {
  const types = { userMessage: 'user_message', agentMessage: 'agent_message', commandExecution: 'command_execution', fileChange: 'file_change',
    mcpToolCall: 'mcp_tool_call', reasoning: 'reasoning', plan: 'plan', contextCompaction: 'context_compaction', imageView: 'image_view', sleep: 'sleep' };
  return { ...item, type: types[item.type] || `unsupported:${item.type}`,
    ...(item.status ? { status: item.status === 'inProgress' ? 'in_progress' : item.status } : {}),
    ...(item.type === 'commandExecution' ? { exit_code: item.exitCode } : {}),
  };
}

// Translate lifecycle names for the existing journal/checkpoint code. The native
// transcript and structured terminal state are retained separately for decisions.
export function appServerResult({ threadId, turnId, notifications, terminal, processCode = 0, signal = null, timedOut = false, protocolError, stderr = '', transcript = '' }) {
  const events = threadId ? [{ type: 'thread.started', thread_id: threadId }] : [];
  const items = new Map();
  const errors = [];
  let rateLimits;
  for (const notification of notifications) {
    const { method, params = {} } = notification;
    if (method === 'account/rateLimits/updated') { rateLimits = params; continue; }
    if (params.threadId !== threadId || params.turnId !== turnId) continue;
    if (method === 'error') errors.push({ error: params.error, willRetry: params.willRetry });
    if (['item/started', 'item/completed'].includes(method)) {
      const item = params.item;
      if (!item || typeof item.id !== 'string') { protocolError ||= 'Invalid App Server item'; continue; }
      const lifecycle = method === 'item/completed' ? 'item.completed' : 'item.started';
      const normalized = normalizedItem(item);
      items.set(item.id, { lifecycle, item: normalized });
      events.push({ type: lifecycle, item: normalized });
    }
  }
  // Some clients receive completed items only in the final full turn payload.
  if (terminal && !Array.isArray(terminal.items)) protocolError ||= 'Invalid terminal items';
  for (const item of Array.isArray(terminal?.items) ? terminal.items : []) {
    if (!item || typeof item.id !== 'string') { protocolError ||= 'Invalid terminal item'; continue; }
    if (items.get(item.id)?.lifecycle === 'item.completed') continue;
    events.push({ type: 'item.completed', item: normalizedItem(item) });
  }
  const settled = Boolean(terminal && terminal.id === turnId && !protocolError && !timedOut && !signal && processCode === 0);
  if (settled) {
    if (terminal.status === 'completed') events.push({ type: 'turn.completed' });
    else events.push({ type: 'turn.failed', error: terminal.error ?? { message: `App Server turn ${terminal.status}` } });
  }
  return { transport: 'app-server', code: settled && terminal.status === 'completed' ? 0 : 1, signal, timedOut,
    stdout: events.map((event) => JSON.stringify(event)).join('\n') + '\n', stderr, transcript,
    appServer: { threadId, turnId, status: terminal?.status, error: terminal?.error, errors, rateLimits, settled, processCode, protocolError } };
}

export async function runAppServerTurn({ codex, workspace, options, prompt, env, resumeId, timeout = 900_000 }) {
  return new Promise((resolve) => {
    const grouped = process.platform !== 'win32';
    const child = spawn(codex, appServerArgs(options), { cwd: workspace, env, detached: grouped, stdio: ['pipe', 'pipe', 'pipe'] });
    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
    const notifications = [];
    let transcript = '', stderr = '', threadId, turnId, terminal, protocolError, interrupted;
    let timedOut = false, startAck = false, closing = false, killTimer, shutdownTimer;
    const kill = (signal) => {
      try { if (grouped && child.pid) process.kill(-child.pid, signal); else child.kill(signal); }
      catch (error) { if (error.code !== 'ESRCH') protocolError ||= 'Could not terminate App Server'; }
    };
    const abort = (reason) => {
      protocolError ||= reason;
      kill('SIGTERM');
      killTimer ??= setTimeout(() => kill('SIGKILL'), 3000);
    };
    const onInterrupt = () => { interrupted = 'SIGINT'; abort('Interrupted'); };
    const onTerminate = () => { interrupted = 'SIGTERM'; abort('Terminated'); };
    process.once('SIGINT', onInterrupt); process.once('SIGTERM', onTerminate);
    const timer = setTimeout(() => { timedOut = true; abort('App Server timed out'); }, timeout);
    const send = (message) => child.stdin.write(JSON.stringify(message) + '\n');
    const finish = () => {
      if (!startAck || !terminal || closing) return;
      if (terminal.id !== turnId) { abort('Terminal turn ID mismatch'); return; }
      closing = true;
      child.stdin.end();
      shutdownTimer = setTimeout(() => abort('App Server did not exit after the terminal turn'), 5000);
    };
    const setTurn = (id) => {
      if (typeof id !== 'string' || !id || (turnId && id !== turnId)) throw new Error('App Server turn ID mismatch');
      turnId = id;
    };
    lines.on('line', (line) => {
      transcript += line + '\n';
      if (protocolError) return;
      try {
        const message = JSON.parse(line);
        if (!message || typeof message !== 'object') throw new Error('Malformed App Server message');
        if (message.method && message.id !== undefined) {
          send({ id: message.id, error: { code: -32601, message: 'This noninteractive client cannot handle server requests' } });
          throw new Error(`App Server requires client interaction: ${message.method}`);
        }
        if (message.id !== undefined) {
          if (message.error) throw new Error(`App Server request failed (${message.id}): ${message.error.message ?? 'unknown error'}`);
          if (message.id === 1) {
            send({ method: 'initialized', params: {} });
            send({ id: 2, method: resumeId ? 'thread/resume' : 'thread/start', params: {
              ...(resumeId ? { threadId: resumeId } : { ephemeral: false }), cwd: workspace,
              modelProvider: 'openai', approvalPolicy: 'never', sandbox: options.containerIsolation ? 'danger-full-access' : 'workspace-write',
              ...(options.subscriptionModel ? { model: options.subscriptionModel } : {}),
            } });
          } else if (message.id === 2) {
            threadId = message.result?.thread?.id;
            if (typeof threadId !== 'string' || !threadId || (resumeId && threadId !== resumeId) || message.result.modelProvider !== 'openai') throw new Error('App Server source thread/provider mismatch');
            send({ id: 3, method: 'turn/start', params: { threadId, input: [{ type: 'text', text: prompt }], cwd: workspace,
              approvalPolicy: 'never', serviceTier: 'default', sandboxPolicy: options.containerIsolation ? { type: 'dangerFullAccess' } : { type: 'workspaceWrite', writableRoots: [workspace], networkAccess: false } } });
          } else if (message.id === 3) {
            setTurn(message.result?.turn?.id); startAck = true; finish();
          } else throw new Error('Unexpected App Server response ID');
          return;
        }
        if (typeof message.method !== 'string') throw new Error('Malformed App Server notification');
        notifications.push(message);
        const params = message.params ?? {};
        if (params.threadId !== threadId) return;
        if (message.method === 'turn/started') setTurn(params.turn?.id);
        if (message.method === 'turn/completed') {
          if (terminal) throw new Error('Duplicate terminal turn notification');
          if (!['completed', 'failed', 'interrupted'].includes(params.turn?.status)) throw new Error('Invalid terminal turn status');
          terminal = params.turn; finish();
        }
        // error.willRetry and account/rateLimits updates are informational while
        // the turn is active. Only turn/completed can settle the run.
      } catch (error) { abort(error.message); }
    });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.stdin.on('error', () => { if (!closing) abort('App Server stdin closed unexpectedly'); });
    child.on('error', (error) => { protocolError ||= `App Server startup failed: ${error.message}`; });
    child.on('close', (processCode, signal) => {
      clearTimeout(timer); clearTimeout(killTimer); clearTimeout(shutdownTimer);
      process.removeListener('SIGINT', onInterrupt); process.removeListener('SIGTERM', onTerminate);
      if (timedOut || interrupted || protocolError) kill('SIGKILL');
      lines.close();
      if (!startAck || !closing) protocolError ||= 'App Server exited before an acknowledged terminal turn';
      resolve(appServerResult({ threadId, turnId, notifications, terminal, processCode, signal: signal || interrupted || null, timedOut, protocolError, stderr, transcript }));
    });
    send({ id: 1, method: 'initialize', params: { clientInfo: { name: 'rock_in_the_bed', version: '0.1.0' } } });
  });
}
