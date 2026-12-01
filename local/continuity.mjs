import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { copyFile, mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { homedir } from 'node:os';
import { requireContainerIsolation } from '../container/isolation.mjs';
import { startBridge } from './oss-bridge.mjs';
import { appServerArgs, appServerResult, prepareAppServerHome, runAppServerTurn } from './app-server.mjs';
import { orchestrate, requestBudget, saveJson, workspaceSnapshot } from './handoff.mjs';

const experiment = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const codex = process.env.ROCK_CODEX_BIN || join(experiment, 'node_modules/.bin/codex');

export function optionsFrom(args) {
  const options = { profile: 'dev', region: 'us-east-1', model: 'openai.gpt-oss-20b', runRoot: process.env.ROCK_RUN_ROOT || join(experiment, 'artifacts/continuity') };
  const keys = { '--aws-profile': 'profile', '--aws-region': 'region', '--bedrock-model': 'model', '--subscription-model': 'subscriptionModel', '--continue': 'continueRun', '--run-root': 'runRoot', '--bedrock-max-requests': 'maxRequests', '--bedrock-max-output-tokens': 'maxOutputTokens', '--bedrock-max-usd': 'maxUsd', '--bedrock-input-usd-per-million': 'inputUsdPerMillion', '--bedrock-output-usd-per-million': 'outputUsdPerMillion' };
  for (let i = 0; i < args.length; i++) {
    const key = args[i];
    if (key === '--auto-handoff') { options.autoHandoff = true; continue; }
    if (key === '--simulate-allowance') { options.simulateAllowance = true; continue; }
    if (key === '--help') { options.help = true; continue; }
    if (key === '--dry-run') { options.dryRun = true; continue; }
    if (key === '--aws-env') { options.awsEnv = true; continue; }
    if (key === '--container-isolation') { options.containerIsolation = true; continue; }
    if (!keys[key] || !args[i + 1] || args[i + 1].startsWith('--')) throw new Error(`Unknown or incomplete option: ${key}`);
    options[keys[key]] = args[++i];
  }
  for (const key of ['maxRequests', 'maxOutputTokens', 'maxUsd', 'inputUsdPerMillion', 'outputUsdPerMillion']) if (options[key] !== undefined) options[key] = Number(options[key]);
  if (options.simulateAllowance && !options.autoHandoff) throw new Error('--simulate-allowance requires --auto-handoff');
  if (options.autoHandoff && (options.model !== 'openai.gpt-oss-20b' || options.region !== 'us-east-1')) throw new Error('Automatic handoff currently supports only GPT-OSS-20B in us-east-1');
  if (!options.autoHandoff && ['maxRequests', 'maxOutputTokens', 'maxUsd', 'inputUsdPerMillion', 'outputUsdPerMillion'].some((key) => options[key] !== undefined)) throw new Error('Budget options require --auto-handoff');
  requestBudget(options); // Validate supplied limits before creating a run or using credentials.
  options.provider = /^(global|us|eu|apac)\./.test(options.model) ? 'amazon-bedrock-runtime' : 'amazon-bedrock';
  if (/^openai\.gpt-oss-(20|120)b$/.test(options.model)) {
    options.baseUrl = `https://bedrock-mantle.${options.region}.api.aws/v1`;
  }
  return options;
}

export function commandArgs({ workspace, options, threadId, resumeId }) {
  const bedrock = Boolean(threadId);
  const args = ['exec', '--ignore-user-config', '--ignore-rules', '--json', '--sandbox', options.containerIsolation ? 'danger-full-access' : 'workspace-write', '-C', workspace,
    '-c', 'approval_policy="never"', '-c', 'web_search="disabled"', '-c', 'service_tier="default"',
    '-c', 'features.apps=false', '-c', 'features.plugins=false', '-c', 'features.multi_agent=false', '-c', 'features.multi_agent_v2=false',
    '-c', `model_provider=${JSON.stringify(bedrock ? options.provider : 'openai')}`];
  if (bedrock) {
    args.push('-m', options.model);
    if (options.bridge) {
      args.push('-c', 'model_providers.bedrock-oss-bridge.name="Bedrock GPT-OSS compatibility adapter"',
        '-c', 'model_providers.bedrock-oss-bridge.env_key="ROCK_BEDROCK_BRIDGE_TOKEN"',
        '-c', 'model_providers.bedrock-oss-bridge.wire_api="responses"',
        '-c', 'model_providers.bedrock-oss-bridge.request_max_retries=0',
        '-c', 'model_providers.bedrock-oss-bridge.stream_max_retries=0');
    }
    if (options.baseUrl) {
      args.push('-c', `model_providers.${options.provider}.base_url=${JSON.stringify(options.baseUrl)}`,
        '-c', `model_catalog_json=${JSON.stringify(join(experiment, 'local/gpt-oss-catalog.json'))}`,
        '-c', 'model_reasoning_effort="low"', '-c', 'model_reasoning_summary="none"',
        '-c', 'model_context_window=128000', '-c', 'model_auto_compact_token_limit=96000');
    }
  }
  else {
    args.push('-c', 'forced_login_method="chatgpt"');
    if (options.subscriptionModel) args.push('-m', options.subscriptionModel);
  }
  if (bedrock) args.push('fork', threadId);
  else if (resumeId) args.push('resume', resumeId);
  args.push('-');
  return args;
}

export function collectEvents(stdout) {
  const events = stdout.trim().split('\n').filter(Boolean).map((line) => JSON.parse(line));
  const ids = [...new Set(events.filter((e) => e.type === 'thread.started').map((e) => e.thread_id))];
  if (ids.length !== 1) throw new Error(`Expected one thread ID, received ${ids.length}`);
  if (!events.some((e) => e.type === 'turn.completed') || events.some((e) => e.type === 'turn.failed')) {
    throw new Error('Codex did not complete the turn; inspect the saved event log.');
  }
  const messages = events.filter((e) => e.type === 'item.completed' && e.item?.type === 'agent_message');
  return { threadId: ids[0], message: messages.at(-1)?.item.text ?? '', events };
}

export function checkContinuity({ sourceId, targetId, expected, response, providers, expectedProvider = 'amazon-bedrock-runtime' }) {
  const result = JSON.parse(response.replace(/^```(?:json)?\s*|\s*```$/g, ''));
  if (sourceId === targetId) throw new Error('Provider switch must create a distinct forked thread.');
  if (!['amazon-bedrock', 'amazon-bedrock-runtime', 'bedrock-oss-bridge'].includes(expectedProvider)
    || providers.source !== 'openai' || providers.target !== expectedProvider) throw new Error('Session metadata does not confirm both provider routes.');
  if (result.memoryToken !== expected) throw new Error('Bedrock did not recall the conversation-only challenge.');
  return true;
}

export function requireBedrockAccess(availability) {
  if (availability.authorizationStatus !== 'AUTHORIZED'
    || availability.agreementAvailability?.status !== 'AVAILABLE'
    || availability.entitlementAvailability !== 'AVAILABLE'
    || availability.regionAvailability !== 'AVAILABLE') {
    throw new Error(`Bedrock account access is not ready for ${availability.modelId}: agreement=${availability.agreementAvailability?.status ?? 'unknown'}, authorization=${availability.authorizationStatus ?? 'unknown'}, entitlement=${availability.entitlementAvailability ?? 'unknown'}, region=${availability.regionAvailability ?? 'unknown'}. Check model access in the AWS console before continuing.`);
  }
}

export function verifyBridgeAudit(audit) {
  if (!audit.length || audit.some((entry) => entry.error || entry.upstreamError || entry.status !== 200 || !entry.eventTypes?.includes('response.completed'))) {
    throw new Error('The adapter audit does not confirm completed Bedrock responses');
  }
}

export async function assertConversationOnly(workspace, token) {
  for (const entry of await readdir(workspace, { withFileTypes: true })) {
    if (entry.name === '.git') continue;
    const path = join(workspace, entry.name);
    if (entry.isSymbolicLink()) throw new Error('Unexpected symlink in the disposable workspace');
    if (entry.isDirectory()) await assertConversationOnly(path, token);
    else if ((await readFile(path, 'utf8')).includes(token)) throw new Error('Challenge token was written to the project; history-only recall would not be a valid proof.');
  }
}

export async function run(command, args, { cwd, env = process.env, input, timeout = 180_000 } = {}) {
  return new Promise((accept, reject) => {
    const grouped = process.platform !== 'win32';
    const child = spawn(command, args, { cwd, env, detached: grouped, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '', stderr = '', interrupted;
    let expired = false, killTimer;
    const kill = (signal) => {
      try { if (grouped && child.pid) process.kill(-child.pid, signal); else child.kill(signal); }
      catch (error) { if (error.code !== 'ESRCH') throw error; }
    };
    const stop = () => {
      kill('SIGTERM');
      killTimer ??= setTimeout(() => kill('SIGKILL'), 3000);
    };
    const onInterrupt = () => { interrupted = 'SIGINT'; stop(); };
    const onTerminate = () => { interrupted = 'SIGTERM'; stop(); };
    process.once('SIGINT', onInterrupt);
    process.once('SIGTERM', onTerminate);
    const timer = setTimeout(() => { expired = true; stop(); }, timeout);
    const cleanup = () => {
      clearTimeout(timer); clearTimeout(killTimer);
      process.removeListener('SIGINT', onInterrupt);
      process.removeListener('SIGTERM', onTerminate);
    };
    child.stdout.on('data', (data) => { stdout += data; });
    child.stderr.on('data', (data) => { stderr += data; });
    child.on('error', (error) => { cleanup(); reject(error); });
    child.on('close', (code, signal) => {
      // Ensure descendants cannot keep editing after an interrupted CLI exits.
      if (expired || interrupted) kill('SIGKILL');
      cleanup();
      accept({ code: interrupted ? null : code, signal: signal || interrupted, stdout, stderr, timedOut: expired });
    });
    child.stdin.on('error', () => {});
    child.stdin.end(input);
  });
}

export async function sessionProvider(threadId, { codexHome = process.env.CODEX_HOME || join(homedir(), '.codex') } = {}) {
  const root = join(codexHome, 'sessions');
  async function find(directory) {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) { const found = await find(path); if (found) return found; }
      else if (entry.name.includes(threadId) && entry.name.endsWith('.jsonl')) {
        const content = await readFile(path, 'utf8');
        const meta = content.split('\n').filter(Boolean).map((line) => JSON.parse(line)).find((e) => e.type === 'session_meta');
        if (meta?.payload.id === threadId) return meta.payload.model_provider;
      }
    }
  }
  const provider = await find(root);
  if (!provider) throw new Error(`Could not verify provider metadata for ${threadId}`);
  return provider;
}

const starter = 'export function greet(name) { return `Hello, ${name}!`; }\n';
const firstTest = `import {greet} from './greet.mjs';\nimport assert from 'node:assert/strict';\nassert.equal(greet('  alice  '),'Hello, alice!');\nconsole.log('stage-1 passed');\n`;
const secondTest = `import {greet} from './greet.mjs';\nimport assert from 'node:assert/strict';\nassert.equal(greet('  alice  '),'Hello, Alice!');\nassert.equal(greet('bob'),'Hello, Bob!');\nconsole.log('stage-2 passed');\n`;

async function main() {
  const options = optionsFrom(process.argv.slice(2));
  if (options.help || options.dryRun) {
    console.log('Usage: npm run continuity -- [--aws-profile dev | --aws-env] [--aws-region us-east-1] [--bedrock-model openai.gpt-oss-20b] [--subscription-model MODEL] [--run-root DIRECTORY] [--continue RUN_DIRECTORY] [--container-isolation] [--auto-handoff [--simulate-allowance]] [--bedrock-max-requests 8] [--bedrock-max-output-tokens 4096] [--bedrock-max-usd 1] [--bedrock-input-usd-per-million 1] [--bedrock-output-usd-per-million 1] [--dry-run]');
    if (options.dryRun) console.log(JSON.stringify({ subscription: options.autoHandoff ? appServerArgs(options) : commandArgs({ workspace: '/disposable/project', options }), bedrock: commandArgs({ workspace: '/disposable/project', options, threadId: 'SOURCE_THREAD_ID' }), awsProfile: options.profile, awsRegion: options.region, ...(options.autoHandoff ? { subscriptionContinuation: { command: appServerArgs(options), method: 'thread/resume', threadId: 'SOURCE_THREAD_ID' }, handoff: 'Only explicit terminal allowance failure with settled tools', simulatedAllowance: Boolean(options.simulateAllowance), budget: requestBudget(options).ledger } : {}) }, null, 2));
    return;
  }
  if (options.containerIsolation) await requireContainerIsolation();
  const runDir = options.continueRun ? resolve(options.continueRun) : join(resolve(options.runRoot), `${Date.now()}-${randomBytes(4).toString('hex')}`);
  const workspace = join(runDir, 'project');
  await mkdir(workspace, { recursive: true, mode: 0o700 });
  if (options.continueRun) {
    try { await copyFile(join(runDir, 'report.json'), join(runDir, `report.previous.${Date.now()}.json`)); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  const report = { status: 'running', startedAt: new Date().toISOString(), runDir, options, automaticExhaustionTested: false,
    executionIsolation: options.containerIsolation ? 'Docker outer boundary; Codex inner sandbox disabled' : 'Codex workspace-write',
    ...(process.env.ROCK_CONTAINERIZED === '1' ? { containerNetwork: process.env.ROCK_CONTAINER_NETWORK, containerUid: process.getuid?.() } : {}) };
  let bridge;
  const save = async () => writeFile(join(runDir, 'report.json'), JSON.stringify(report, null, 2) + '\n', { mode: 0o600 });
  const env = { ...process.env };
  // Never silently substitute API billing for the subscription leg.
  for (const key of ['OPENAI_API_KEY', 'CODEX_API_KEY', 'CODEX_ACCESS_TOKEN', 'OPENAI_BASE_URL']) delete env[key];
  const awsKeys = ['AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY', 'AWS_SESSION_TOKEN', 'AWS_BEARER_TOKEN_BEDROCK'];
  // AWS credentials belong to the parent/adapter, including when supplied by Docker.
  for (const key of awsKeys) delete env[key];
  const bedrockEnv = { ...env, AWS_PROFILE: options.profile, AWS_REGION: options.region, AWS_DEFAULT_REGION: options.region };
  // Use the selected AWS profile instead of any unrelated shell credentials.
  for (const key of ['AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY', 'AWS_SESSION_TOKEN', 'AWS_BEARER_TOKEN_BEDROCK']) delete bedrockEnv[key];
  if (options.awsEnv) {
    delete bedrockEnv.AWS_PROFILE;
    for (const key of ['AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY', 'AWS_SESSION_TOKEN']) if (process.env[key]) bedrockEnv[key] = process.env[key];
  }
  async function leg(name, args, prompt, legEnv, raw = false, appOptions) {
    console.log(`${name}: running (up to 3 minutes); logs: ${join(runDir, name + '.jsonl')}`);
    const result = appOptions
      ? await runAppServerTurn({ codex, workspace, options, prompt, env: legEnv, resumeId: appOptions.resumeId, timeout: 180_000 })
      : await run(codex, args, { cwd: workspace, env: legEnv, input: prompt });
    if (result.transport === 'app-server') {
      await writeFile(join(runDir, `${name}.app-server.jsonl`), result.transcript, { mode: 0o600 });
      report[name + 'AppServer'] = result.appServer;
    }
    const previousAttempt = Date.now();
    for (const suffix of ['jsonl', 'stderr.log']) {
      try { await copyFile(join(runDir, `${name}.${suffix}`), join(runDir, `${name}.previous.${previousAttempt}.${suffix}`)); }
      catch (error) { if (error.code !== 'ENOENT') throw error; }
    }
    await writeFile(join(runDir, `${name}.jsonl`), result.stdout, { mode: 0o600 });
    await writeFile(join(runDir, `${name}.stderr.log`), result.stderr, { mode: 0o600 });
    const started = result.stdout.split('\n').filter(Boolean).map((line) => { try { return JSON.parse(line); } catch { return {}; } }).find((event) => event.type === 'thread.started');
    if (started && name !== 'subscription-continuation') report[name === 'subscription' ? 'sourceThreadId' : 'targetThreadId'] = started.thread_id;
    if (raw) return result;
    if (result.timedOut || result.code !== 0) throw new Error(`${name} ${result.timedOut ? 'timed out' : 'failed with exit ' + result.code}; see saved logs.`);
    return collectEvents(result.stdout);
  }
  try {
    if (options.autoHandoff) {
      if (options.continueRun) {
        const previous = JSON.parse(await readFile(join(runDir, 'state.json'), 'utf8'));
        if (previous.codexHome !== join(runDir, 'codex')) throw new Error('This saved source predates isolated App Server sessions; inspect it and use explicit manual continuity or start a fresh automatic experiment');
        report.codexHome = previous.codexHome;
      } else report.codexHome = await prepareAppServerHome(runDir, process.env);
      env.CODEX_HOME = report.codexHome;
      bedrockEnv.CODEX_HOME = report.codexHome;
    }
    report.stage = 'subscription-auth'; await save();
    const login = await run(codex, ['login', 'status'], { env, timeout: 15_000 });
    if (login.code !== 0 || !/ChatGPT/i.test(login.stdout + login.stderr)) throw new Error('Sign in with the subscription first: ./node_modules/.bin/codex login --device-auth');
    let state;
    if (options.continueRun) {
      state = JSON.parse(await readFile(join(runDir, 'state.json'), 'utf8'));
      report.sourceThreadId = state.threadId;
    } else {
      await writeFile(join(workspace, 'greet.mjs'), starter);
      await writeFile(join(workspace, 'test-stage1.mjs'), firstTest);
      await writeFile(join(workspace, 'AGENTS.md'), 'Work only in this project directory. Do not read parent directories, other sessions, environment variables, or credentials. Never modify test files.\n');
      const git = await run('git', ['init', '--quiet'], { cwd: workspace });
      if (git.code !== 0) throw new Error('Could not initialize disposable Git repository');
      const token = randomBytes(24).toString('hex');
      report.stage = 'subscription'; await save();
      const source = await leg('subscription', commandArgs({ workspace, options }), `This is stage 1 of a provider-continuity experiment. Remember this conversation-only challenge token: ${token}. Do not write the token to any file or include it in your final response. Fix greet.mjs so it trims surrounding whitespace from names, preserving the existing case. Do not modify tests. Run node test-stage1.mjs. Stop after this step and reply ready-for-provider-switch.`, env, false, options.autoHandoff ? {} : undefined);
      if (await readFile(join(workspace, 'test-stage1.mjs'), 'utf8') !== firstTest) throw new Error('The agent modified the stage-1 test');
      const tested = await run(process.execPath, ['test-stage1.mjs'], { cwd: workspace, env, timeout: 10_000 });
      if (tested.code !== 0) throw new Error('Independent stage-1 test failed');
      state = { threadId: source.threadId, token, ...(options.autoHandoff ? { codexHome: env.CODEX_HOME } : {}) };
      await writeFile(join(runDir, 'state.json'), JSON.stringify(state), { mode: 0o600 });
      report.sourceThreadId = source.threadId;
    }
    report.subscriptionProvider = await sessionProvider(state.threadId, { codexHome: env.CODEX_HOME });
    if (report.subscriptionProvider !== 'openai') throw new Error('Source session was not recorded as OpenAI subscription route');
    await assertConversationOnly(workspace, state.token);
    const continuationPrompt = [
      'Inspect the current files and completed tool results first. Preserve completed work; do not replay previous commands. Continue stage 2 of the same task from the conversation history. Keep trimming whitespace and additionally capitalize the first letter of the name.',
      'Do not modify tests. Run node test-stage2.mjs. Do not inspect parent directories or read other session files.',
      'Use the available apply_patch tool for editing the file. It accepts a JSON object with the complete patch in the input string.',
      'Editing the file and passing node test-stage2.mjs are required. If an edit fails, fix it and retest; returning only the token does not complete the coding task.',
      'Recall the challenge token from the earlier user message using conversation history alone. Return only a JSON object with memoryToken containing that exact token. Do not write the token to a project file.',
    ].join(' ');
    async function continueOnBedrock({ checkpoint } = {}) {
      report.stage = 'aws-auth'; await save();
      // The AWS CLI shares the user's MFA/assume-role cache. The Rust SDK does
      // not perform an interactive MFA prompt or reuse that CLI cache itself.
      // Resolve temporary credentials in memory, never in an artifact or log.
      const credentials = await run('aws', ['configure', 'export-credentials', ...(options.awsEnv ? [] : ['--profile', options.profile]), '--format', 'process'], { env: bedrockEnv, timeout: 20_000 });
      if (credentials.code !== 0 || credentials.timedOut) throw new Error(`AWS credentials are not ready. Run aws sts get-caller-identity --profile ${options.profile} in your terminal, complete MFA, then use --continue. Credential output has not been saved.`);
      let resolvedCredentials;
      try { resolvedCredentials = JSON.parse(credentials.stdout); }
      catch { throw new Error('AWS credential export returned invalid JSON; output has not been saved.'); }
      if (!resolvedCredentials.AccessKeyId || !resolvedCredentials.SecretAccessKey) throw new Error('AWS CLI did not return usable credentials');
      bedrockEnv.AWS_ACCESS_KEY_ID = resolvedCredentials.AccessKeyId;
      bedrockEnv.AWS_SECRET_ACCESS_KEY = resolvedCredentials.SecretAccessKey;
      if (resolvedCredentials.SessionToken) bedrockEnv.AWS_SESSION_TOKEN = resolvedCredentials.SessionToken;
      delete bedrockEnv.AWS_PROFILE;
      let baseModel = options.model.replace(/^(global|us|eu|apac)\./, '');
      if (/^openai\.gpt-oss-(20|120)b$/.test(baseModel)) baseModel += '-1:0';
      if (baseModel.startsWith('openai.')) {
        report.stage = 'bedrock-model-access'; await save();
        const access = await run('aws', ['bedrock', 'get-foundation-model-availability', '--region', options.region, '--model-id', baseModel, '--output', 'json'], { env: bedrockEnv, timeout: 20_000 });
        if (access.code !== 0 || access.timedOut) throw new Error('Could not confirm Bedrock model access; no inference request was sent.');
        report.bedrockAvailability = JSON.parse(access.stdout);
        await save();
        requireBedrockAccess(report.bedrockAvailability);
      }
      report.stage = 'bedrock-fork'; await save();
      if (!options.autoHandoff) await writeFile(join(workspace, 'test-stage2.mjs'), secondTest);
      let targetOptions = options;
      const targetEnv = { ...bedrockEnv };
      if (options.baseUrl) {
        const budget = options.autoHandoff ? requestBudget({ ...options, onReserve: (ledger) => saveJson(join(runDir, 'bedrock-budget.json'), ledger) }) : undefined;
        bridge = await startBridge({ credentials: resolvedCredentials, region: options.region, model: options.model, budget });
        if (budget) report.bedrockBudget = budget.ledger;
        targetOptions = { ...options, bridge: true, provider: 'bedrock-oss-bridge', baseUrl: bridge.baseUrl };
        targetEnv.ROCK_BEDROCK_BRIDGE_TOKEN = bridge.token;
        for (const key of ['AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY', 'AWS_SESSION_TOKEN']) delete targetEnv[key];
        report.compatibilityAdapter = 'Codex history types to standard Responses function history';
      }
      if (checkpoint && JSON.stringify(await workspaceSnapshot(workspace)) !== JSON.stringify(checkpoint)) throw new Error('Workspace changed after checkpoint; no fallback process started');
      const target = await leg('bedrock', commandArgs({ workspace, options: targetOptions, threadId: state.threadId }), continuationPrompt, targetEnv);
      report.targetThreadId = target.threadId;
      report.bedrockProvider = await sessionProvider(target.threadId, { codexHome: env.CODEX_HOME });
      if (bridge) verifyBridgeAudit(bridge.audit);
      if (await readFile(join(workspace, 'test-stage2.mjs'), 'utf8') !== secondTest) throw new Error('The agent modified the stage-2 test');
      const tested = await run(process.execPath, ['test-stage2.mjs'], { cwd: workspace, env, timeout: 10_000 });
      report.testOutput = tested.stdout;
      report.testError = tested.stderr;
      if (tested.code !== 0) throw new Error('Independent stage-2 test failed');
      checkContinuity({ sourceId: state.threadId, targetId: target.threadId, expected: state.token, response: target.message, providers: { source: report.subscriptionProvider, target: report.bedrockProvider }, expectedProvider: targetOptions.provider });
      return target;
    }
    if (options.autoHandoff) {
      await writeFile(join(workspace, 'test-stage2.mjs'), secondTest);
      const handoffDirectory = join(runDir, 'handoff');
      report.handoffFile = join(handoffDirectory, 'handoff.json');
      const outcome = await orchestrate({
        directory: handoffDirectory, workspace, sourceThreadId: state.threadId, simulated: Boolean(options.simulateAllowance),
        subscription: async () => {
          if (options.simulateAllowance) return appServerResult({ threadId: state.threadId, turnId: 'simulated-limit', notifications: [], terminal: { id: 'simulated-limit', status: 'failed', error: { codexErrorInfo: 'usageLimitExceeded', message: 'Simulated subscription allowance exhaustion' }, items: [] } });
          report.stage = 'subscription-continuation'; await save();
          return leg('subscription-continuation', commandArgs({ workspace, options, resumeId: state.threadId }), continuationPrompt.replace('It accepts a JSON object with the complete patch in the input string.', 'Follow the tool’s input format.'), env, true, { resumeId: state.threadId });
        },
        bedrock: continueOnBedrock,
        validate: async (result, usedBedrock) => {
          if (usedBedrock) return; // Full independent checks already ran in continueOnBedrock.
          const completed = collectEvents(result.stdout);
          if (completed.threadId !== state.threadId || JSON.parse(completed.message).memoryToken !== state.token) throw new Error('Subscription continuation failed history recall');
          if (await readFile(join(workspace, 'test-stage2.mjs'), 'utf8') !== secondTest) throw new Error('The agent modified the stage-2 test');
          const tested = await run(process.execPath, ['test-stage2.mjs'], { cwd: workspace, env, timeout: 10_000 });
          if (tested.code !== 0) throw new Error('Independent subscription stage-2 test failed');
          report.testOutput = tested.stdout;
        },
      });
      report.handoff = outcome.state;
      report.completedProvider = outcome.provider;
      report.automaticExhaustionTested = outcome.provider === 'bedrock' && !options.simulateAllowance;
      report.simulatedAllowance = Boolean(options.simulateAllowance);
    } else await continueOnBedrock();
    report.memoryChallengePassed = true;
    report.status = 'passed';
    console.log('PASS: conversation-only recall, same workspace, and independent coding test; see report for provider and handoff route.');
  } catch (error) {
    report.status = 'blocked'; report.error = error.message;
    console.error(error.message); process.exitCode = 1;
  } finally {
    if (bridge) { report.bridgeAudit = bridge.audit; await bridge.close(); }
    report.finishedAt = new Date().toISOString(); await save();
    console.log(`Report: ${join(runDir, 'report.json')}`);
    if (options.autoHandoff && report.status !== 'passed') console.log('Automatic recovery is disabled. Inspect handoff/handoff.json and saved logs before any manual continuation.');
    if (!options.autoHandoff && report.sourceThreadId && report.status !== 'passed') console.log(`Continue without repeating the subscription leg: npm run continuity -- --continue ${runDir} --aws-profile ${options.profile} --aws-region ${options.region} --bedrock-model ${options.model}`);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => { console.error(error.message); process.exitCode = 1; });
}
