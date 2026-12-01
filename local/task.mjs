import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, open, readFile, readlink, realpath, unlink, writeFile } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { commandArgs, collectEvents, optionsFrom, requireBedrockAccess, run, sessionProvider, verifyBridgeAudit } from './continuity.mjs';
import { orchestrate, requestBudget, saveJson, startedThreadId } from './handoff.mjs';
import { startBridge } from './oss-bridge.mjs';
import { requireContainerIsolation } from '../container/isolation.mjs';
import { appServerArgs, prepareAppServerHome, runAppServerTurn } from './app-server.mjs';

const experiment = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const maxPromptBytes = 1_000_000;
const sharedValues = new Set(['--aws-profile', '--aws-region', '--bedrock-model', '--subscription-model', '--run-root', '--bedrock-max-requests', '--bedrock-max-output-tokens', '--bedrock-max-usd', '--bedrock-input-usd-per-million', '--bedrock-output-usd-per-million']);
const sharedFlags = new Set(['--container-isolation', '--aws-env', '--dry-run', '--help']);
const values = { '--repo': 'repo', '--prompt': 'prompt', '--prompt-file': 'promptFile', '--check': 'check', '--initial-check': 'initialCheck', '--continuation-file': 'continuationFile', '--timeout-seconds': 'timeoutSeconds' };

export function taskOptions(args) {
  const own = { repo: process.cwd(), timeoutSeconds: 900 };
  const shared = ['--auto-handoff'];
  const seen = new Set();
  for (let index = 0; index < args.length; index++) {
    const flag = args[index];
    if (seen.has(flag)) throw new Error(`Duplicate option: ${flag}`);
    seen.add(flag);
    if (sharedFlags.has(flag)) { shared.push(flag); continue; }
    if (!values[flag] && !sharedValues.has(flag)) throw new Error(`Unknown task option: ${flag}`);
    if (args[index + 1] === undefined) throw new Error(`Missing value for ${flag}`);
    const value = args[++index];
    if (values[flag]) own[values[flag]] = value;
    else shared.push(flag, value);
  }
  if (own.initialCheck !== undefined && !own.continuationFile) throw new Error('--initial-check requires --continuation-file');
  if (own.prompt !== undefined && own.promptFile !== undefined) throw new Error('Choose --prompt, --prompt-file, or stdin');
  own.timeoutSeconds = Number(own.timeoutSeconds);
  if (!Number.isFinite(own.timeoutSeconds) || own.timeoutSeconds <= 0 || own.timeoutSeconds > 86400) throw new Error('--timeout-seconds must be between 0 and 86400');
  const options = optionsFrom(shared);
  if (!seen.has('--run-root')) options.runRoot = process.env.ROCK_RUN_ROOT || join(homedir(), '.local/state/rock-in-the-bed/tasks');
  return { ...options, ...own };
}

export async function readPrompt(options, input = process.stdin) {
  let text;
  if (options.prompt !== undefined) text = options.prompt;
  else if (options.promptFile && options.promptFile !== '-') {
    const file = await open(options.promptFile, 'r');
    try {
      const info = await file.stat();
      if (!info.isFile()) throw new Error('Prompt file must be a regular UTF-8 file; use - for stdin');
      if (info.size > maxPromptBytes) throw new Error('Prompt exceeds 1 MB');
      text = await file.readFile('utf8');
    } finally { await file.close(); }
  } else {
    if (input.isTTY) throw new Error('Provide --prompt, --prompt-file, or pipe a prompt to stdin');
    const chunks = [];
    let bytes = 0;
    for await (const chunk of input) {
      const data = Buffer.from(chunk);
      bytes += data.length;
      if (bytes > maxPromptBytes) throw new Error('Prompt exceeds 1 MB');
      chunks.push(data);
    }
    text = Buffer.concat(chunks).toString('utf8');
  }
  if (typeof text !== 'string' || !text.trim()) throw new Error('Prompt must not be empty');
  if (Buffer.byteLength(text) > maxPromptBytes) throw new Error('Prompt exceeds 1 MB');
  return text; // Preserve whitespace, Unicode and literal shell syntax.
}

export function taskEnvironment(parent = process.env) {
  const env = { ...parent };
  for (const key of Object.keys(env)) {
    if (key.startsWith('AWS_') || key.startsWith('GIT_') || ['OPENAI_API_KEY', 'CODEX_API_KEY', 'CODEX_ACCESS_TOKEN', 'OPENAI_BASE_URL', 'ROCK_BEDROCK_BRIDGE_TOKEN'].includes(key)) delete env[key];
  }
  return env;
}

async function git(workspace, args, env = taskEnvironment()) {
  const result = await run('git', ['-C', workspace, ...args], { env, timeout: 15000 });
  if (result.code !== 0 || result.timedOut) throw new Error('Repository must be an accessible Git worktree');
  return result.stdout;
}

export async function inspectRepository(path) {
  const selected = await realpath(resolve(path));
  if (!(await lstat(selected)).isDirectory()) throw new Error('--repo must be a directory');
  const workspace = await realpath((await git(selected, ['rev-parse', '--show-toplevel'])).trim());
  const gitDirectory = await realpath((await git(workspace, ['rev-parse', '--absolute-git-dir'])).trim());
  return { workspace, gitDirectory };
}

export async function repositorySnapshot(workspace) {
  const paths = [...new Set((await git(workspace, ['ls-files', '--cached', '--others', '--exclude-standard', '-z'])).split('\0').filter(Boolean))].sort();
  const files = Object.create(null);
  for (const path of paths) {
    const parts = path.split('/');
    for (let index = 1; index < parts.length; index++) {
      let parent;
      try { parent = await lstat(join(workspace, ...parts.slice(0, index))); } catch (error) { if (error.code === 'ENOENT') break; throw error; }
      if (!parent.isDirectory()) throw new Error('Tracked path has a non-directory or symlink parent; review before handoff');
    }
    const full = join(workspace, path);
    let info;
    try { info = await lstat(full); } catch (error) {
      if (error.code === 'ENOENT') { files[path] = { deleted: true }; continue; }
      throw error;
    }
    const mode = info.mode & 0o777;
    if (info.isSymbolicLink()) files[path] = { mode, link: await readlink(full) };
    else if (info.isFile()) files[path] = { mode, sha256: createHash('sha256').update(await readFile(full)).digest('hex') };
    else throw new Error('Submodules and special files require review before handoff');
  }
  return files;
}

async function canonicalFuturePath(path) {
  try { return await realpath(path); } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return join(await canonicalFuturePath(dirname(path)), basename(path));
  }
}

function inside(root, path) {
  const child = relative(root, path);
  return !child || (!child.startsWith('..' + '/') && child !== '..' && !isAbsolute(child));
}

async function bedrockCredentials(options, parent, env) {
  const awsEnv = { ...env, AWS_REGION: options.region, AWS_DEFAULT_REGION: options.region, AWS_PAGER: '', AWS_EC2_METADATA_DISABLED: 'true' };
  if (options.awsEnv) {
    for (const key of ['AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY', 'AWS_SESSION_TOKEN', 'AWS_CONTAINER_CREDENTIALS_RELATIVE_URI', 'AWS_CONTAINER_CREDENTIALS_FULL_URI', 'AWS_CONTAINER_AUTHORIZATION_TOKEN', 'AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE']) if (parent[key]) awsEnv[key] = parent[key];
  }
  const result = await run('aws', ['configure', 'export-credentials', ...(options.awsEnv ? [] : ['--profile', options.profile]), '--format', 'process'], { env: awsEnv, timeout: 20000 });
  if (result.code !== 0 || result.timedOut) throw new Error(options.awsEnv
    ? 'AWS runtime credentials are not ready; inspect the task role or supplied credential provider before a new attempt'
    : `Refresh AWS profile ${options.profile} in your terminal before a new attempt; inspect this run before manual recovery`);
  let credentials;
  try { credentials = JSON.parse(result.stdout); } catch { throw new Error('Invalid AWS credential export; output was not saved'); }
  if (!credentials.AccessKeyId || !credentials.SecretAccessKey) throw new Error('AWS did not return usable credentials');
  Object.assign(awsEnv, { AWS_ACCESS_KEY_ID: credentials.AccessKeyId, AWS_SECRET_ACCESS_KEY: credentials.SecretAccessKey });
  if (credentials.SessionToken) awsEnv.AWS_SESSION_TOKEN = credentials.SessionToken;
  const access = await run('aws', ['bedrock', 'get-foundation-model-availability', '--region', options.region, '--model-id', 'openai.gpt-oss-20b-1:0', '--output', 'json'], { env: awsEnv, timeout: 20000 });
  if (access.code !== 0 || access.timedOut) throw new Error('Could not confirm Bedrock access; no inference was sent');
  requireBedrockAccess(JSON.parse(access.stdout));
  return credentials;
}

export async function executeTask(options, prompt, { bridgeFactory = startBridge } = {}) {
  const { workspace, gitDirectory } = await inspectRepository(options.repo);
  const runRoot = await canonicalFuturePath(resolve(options.runRoot));
  if (inside(workspace, runRoot)) throw new Error('--run-root must be outside the selected repository');
  if (options.dryRun) {
    return { dryRun: true, workspace, runRoot, promptBytes: Buffer.byteLength(prompt), subscription: appServerArgs(options), budget: requestBudget(options).ledger };
  }
  if (options.containerIsolation) await requireContainerIsolation();
  await mkdir(runRoot, { recursive: true, mode: 0o700 });
  const runDir = join(runRoot, `${Date.now()}-${randomUUID()}`);
  await mkdir(runDir, { mode: 0o700 });
  const report = { kind: 'task', status: 'running', workspace, runDir, startedAt: new Date().toISOString(), acceptanceCheck: options.check ? 'pending' : 'not-requested', automaticExhaustionTested: false };
  const save = () => saveJson(join(runDir, 'report.json'), report);
  const env = taskEnvironment();
  const codex = process.env.ROCK_CODEX_BIN || join(experiment, 'node_modules/.bin/codex');
  const repoLockPath = join(gitDirectory, 'rock-in-the-bed.lock');
  let repoLock, bridge;
  await writeFile(join(runDir, 'prompt.txt'), prompt, { mode: 0o600 });
  async function leg(name, args, input, legEnv = env) {
    console.log(`${name}: running; logs: ${join(runDir, name + '.jsonl')}`);
    const result = await run(codex, args, { cwd: workspace, env: legEnv, input, timeout: options.timeoutSeconds * 1000 });
    await writeFile(join(runDir, name + '.jsonl'), result.stdout, { mode: 0o600 });
    await writeFile(join(runDir, name + '.stderr.log'), result.stderr, { mode: 0o600 });
    return result;
  }
  try {
    try { repoLock = await open(repoLockPath, 'wx', 0o600); }
    catch (error) { if (error.code === 'EEXIST') throw new Error('Repository is locked by another task or an interrupted run; review it before retrying'); throw error; }
    await repoLock.writeFile(JSON.stringify({ runDir, pid: process.pid }) + '\n');
    await save();
    report.codexHome = await prepareAppServerHome(runDir, process.env);
    env.CODEX_HOME = report.codexHome;
    report.subscriptionTransport = 'app-server';
    const login = await run(codex, ['login', 'status'], { env, timeout: 15000 });
    if (login.code !== 0 || login.timedOut || !/ChatGPT/i.test(login.stdout + login.stderr)) throw new Error('Sign in to Codex with your ChatGPT subscription first');
    const outcome = await orchestrate({
      directory: join(runDir, 'handoff'), workspace, snapshot: repositorySnapshot, planned: Boolean(options.continuationPrompt),
      beforeHandoff: async () => {
        if (!options.initialCheck) return;
        const check = await run('/bin/sh', ['-c', options.initialCheck], { cwd: workspace, env, timeout: options.timeoutSeconds * 1000 });
        await writeFile(join(runDir, 'initial-check.stdout.log'), check.stdout, { mode: 0o600 });
        await writeFile(join(runDir, 'initial-check.stderr.log'), check.stderr, { mode: 0o600 });
        report.initialCheck = check.code === 0 && !check.timedOut && !check.signal ? 'passed' : 'failed';
        await save();
        if (report.initialCheck !== 'passed') throw new Error('Initial acceptance check failed; no Bedrock handoff was started');
      },
      subscription: async () => {
        console.log(`subscription: running through App Server; logs: ${join(runDir, 'subscription.app-server.jsonl')}`);
        const result = await runAppServerTurn({ codex, workspace, options, prompt, env, timeout: options.timeoutSeconds * 1000 });
        await writeFile(join(runDir, 'subscription.app-server.jsonl'), result.transcript, { mode: 0o600 });
        await writeFile(join(runDir, 'subscription.jsonl'), result.stdout, { mode: 0o600 });
        await writeFile(join(runDir, 'subscription.stderr.log'), result.stderr, { mode: 0o600 });
        report.subscriptionTurn = result.appServer;
        report.sourceThreadId = startedThreadId(result.stdout);
        report.subscriptionProvider = await sessionProvider(report.sourceThreadId, { codexHome: env.CODEX_HOME });
        if (report.subscriptionProvider !== 'openai') throw new Error('Source session does not confirm the subscription route');
        await save();
        return result;
      },
      bedrock: async ({ checkpoint, sourceThreadId }) => {
        const credentials = await bedrockCredentials(options, process.env, env);
        const budget = requestBudget({ ...options, onReserve: (ledger) => saveJson(join(runDir, 'bedrock-budget.json'), ledger) });
        report.bedrockBudget = budget.ledger;
        bridge = await bridgeFactory({ credentials, region: options.region, model: options.model, budget });
        const targetOptions = { ...options, bridge: true, provider: 'bedrock-oss-bridge', baseUrl: bridge.baseUrl };
        if (JSON.stringify(await repositorySnapshot(workspace)) !== JSON.stringify(checkpoint)) throw new Error('Repository changed after checkpoint; no fallback process started');
        const continuation = [
          'Continue the original task using the saved conversation and current repository files.',
          'Inspect completed tool results first. Preserve completed work; do not replay earlier commands or external side effects.',
          'Complete only the remaining work. Use the current tool definitions; apply_patch takes a JSON object with patch text in its input field.',
          options.continuationPrompt ? 'User continuation task (preserved verbatim below):' : 'Original user task (preserved verbatim below):', options.continuationPrompt || prompt,
        ].join('\n\n');
        const result = await leg('bedrock', commandArgs({ workspace, options: targetOptions, threadId: sourceThreadId }), continuation, { ...env, ROCK_BEDROCK_BRIDGE_TOKEN: bridge.token });
        if (result.code !== 0 || result.timedOut || result.signal) throw new Error('Bedrock stopped; inspect logs before manual recovery');
        const target = collectEvents(result.stdout);
        report.targetThreadId = target.threadId;
        report.bedrockProvider = await sessionProvider(target.threadId, { codexHome: env.CODEX_HOME });
        if (target.threadId === sourceThreadId || report.bedrockProvider !== 'bedrock-oss-bridge') throw new Error('Session metadata does not confirm a distinct Bedrock fork');
        verifyBridgeAudit(bridge.audit);
        return result;
      },
      validate: async (result) => {
        const completed = collectEvents(result.stdout);
        await writeFile(join(runDir, 'result.txt'), completed.message, { mode: 0o600 });
        if (options.check) {
          const check = await run('/bin/sh', ['-c', options.check], { cwd: workspace, env, timeout: options.timeoutSeconds * 1000 });
          await writeFile(join(runDir, 'check.stdout.log'), check.stdout, { mode: 0o600 });
          await writeFile(join(runDir, 'check.stderr.log'), check.stderr, { mode: 0o600 });
          report.acceptanceCheck = check.code === 0 && !check.timedOut && !check.signal ? 'passed' : 'failed';
          if (report.acceptanceCheck !== 'passed') throw new Error('Acceptance check failed; no automatic retry will run');
        }
      },
    });
    report.completedProvider = outcome.provider;
    report.handoff = outcome.state;
    report.automaticExhaustionTested = outcome.provider === 'bedrock' && !options.continuationPrompt;
    report.plannedContinuation = Boolean(options.continuationPrompt);
    report.status = 'completed'; // A completed model turn is not independent proof of correctness.
  } catch (error) {
    report.status = 'stopped';
    report.error = error.message;
  } finally {
    if (bridge) { report.bridgeAudit = bridge.audit; await bridge.close(); }
    report.finishedAt = new Date().toISOString();
    await save();
    if (repoLock) { await repoLock.close(); await unlink(repoLockPath); }
  }
  return report;
}

export async function main(args = process.argv.slice(2)) {
  const options = taskOptions(args);
  if (options.help) {
    console.log('Usage: npm run task -- --repo PATH [--prompt TEXT | --prompt-file FILE|-] [--check COMMAND] [--continuation-file PATH] [--initial-check COMMAND] [--timeout-seconds 900] [--run-root PATH] [--aws-profile dev | --aws-env] [--container-isolation] [--dry-run]');
    return;
  }
  const prompt = await readPrompt(options);
  if (options.continuationFile) options.continuationPrompt = await readPrompt({ promptFile: options.continuationFile });
  const result = await executeTask(options, prompt);
  if (result.dryRun) console.log(JSON.stringify(result, null, 2));
  else {
    if (result.status === 'completed') console.log(await readFile(join(result.runDir, 'result.txt'), 'utf8'));
    else { console.error(result.error); process.exitCode = 1; }
    console.log(`Report: ${join(result.runDir, 'report.json')}`);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main().catch((error) => { console.error(error.message); process.exitCode = 1; });
