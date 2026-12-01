import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { join, resolve, relative } from 'node:path';
import { sessionProvider } from '../local/continuity.mjs';
import { readRuntimePayload } from './task-input.mjs';

const codex = process.env.ROCK_CODEX_BIN;
const args = process.argv.slice(2);
const action = args.shift() || 'check';
const env = { ...process.env };

async function execute(command, commandArgs, options = {}) {
  return new Promise((done, fail) => {
    const { input, ...spawnOptions } = options;
    const child = spawn(command, commandArgs, { env, stdio: 'inherit', ...spawnOptions });
    if (input !== undefined) { child.stdin.on('error', () => {}); child.stdin.end(input); }
    const stop = () => child.kill('SIGTERM');
    process.once('SIGTERM', stop);
    child.once('error', fail);
    child.once('close', (code) => { process.removeListener('SIGTERM', stop); done(code ?? 1); });
  });
}

try {
  await mkdir(process.env.CODEX_HOME, { recursive: true, mode: 0o700 });
  await mkdir(process.env.ROCK_RUN_ROOT, { recursive: true, mode: 0o700 });
  if (action === 'check') {
    for (const [command, commandArgs] of [[process.execPath, ['--version']], [codex, ['--version']], ['aws', ['--version']], ['git', ['--version']], ['bwrap', ['--version']]]) {
      if (await execute(command, commandArgs)) throw new Error(`${command} failed`);
    }
    console.log(`Tools ready; uid=${process.getuid()}; state=${process.env.CODEX_HOME}; runs=${process.env.ROCK_RUN_ROOT}`);
  } else if (action === 'test') {
    process.exitCode = await execute(process.execPath, ['--test', '/app/test/continuity.test.mjs', '/app/test/oss-bridge.test.mjs', '/app/test/handoff.test.mjs', '/app/test/handoff-cli.test.mjs', '/app/test/task.test.mjs', '/app/test/app-server.test.mjs', '/app/test/cloud.test.mjs']);
  } else if (action === 'simulate') {
    process.exitCode = await execute(process.execPath, ['/app/local/handoff-demo.mjs']);
  } else if (action === 'sandbox') {
    const cwd = join(process.env.ROCK_RUN_ROOT, 'sandbox-check');
    await mkdir(cwd, { recursive: true });
    process.exitCode = await execute(codex, ['sandbox', 'linux', '-c', 'sandbox_mode="workspace-write"', '--', process.execPath, '-e', 'const fs=require("node:fs");fs.writeFileSync("check.txt","ok");if(fs.readFileSync("check.txt","utf8")!=="ok")process.exit(1);console.log("Inner sandbox file task passed")'], { cwd });
  } else if (action === 'verify') {
    const directory = resolve(args[0] || '');
    if (!relative(process.env.ROCK_RUN_ROOT, directory) || relative(process.env.ROCK_RUN_ROOT, directory).startsWith('..')) throw new Error('verify needs a run directory under /data/runs');
    const report = JSON.parse(await readFile(join(directory, 'report.json'), 'utf8'));
    const state = JSON.parse(await readFile(join(directory, 'state.json'), 'utf8'));
    if (report.status !== 'passed' || !report.memoryChallengePassed || state.threadId !== report.sourceThreadId) throw new Error('Saved run did not pass continuity checks');
    const sessionOptions = { codexHome: report.codexHome };
    if (await sessionProvider(report.sourceThreadId, sessionOptions) !== 'openai'
      || (report.completedProvider !== 'openai' && await sessionProvider(report.targetThreadId, sessionOptions) !== report.bedrockProvider)) throw new Error('Persisted Codex session metadata is missing or inconsistent');
    process.exitCode = await execute(process.execPath, ['test-stage2.mjs'], { cwd: join(directory, 'project') });
    if (!process.exitCode) console.log('Persisted project, Codex histories, challenge state and passed report verified in a new container.');
  } else if (action === 'cloud') {
    process.exitCode = await execute(process.execPath, ['/app/cloud/worker.mjs'], { stdio: ['ignore', 'inherit', 'inherit'] });
  } else if (action === 'run' || action === 'task') {
    // The launcher sends secrets over stdin at runtime, never in build args,
    // image layers, Docker environment configuration, or shell arguments.
    const runtime = await readRuntimePayload(process.stdin, action === 'task' ? 7_000_000 : 100_000);
    if (runtime.codexAuth?.auth_mode !== 'chatgpt' || !runtime.codexAuth.tokens) throw new Error('A ChatGPT subscription login is required');
    if (!runtime.awsCredentials?.AccessKeyId || !runtime.awsCredentials.SecretAccessKey) throw new Error('Runtime AWS credentials are missing');
    const authPath = join(process.env.CODEX_HOME, 'auth.json');
    // Keep any tokens Codex refreshed inside this persistent volume.
    try { await writeFile(authPath, JSON.stringify(runtime.codexAuth), { mode: 0o600, flag: 'wx' }); }
    catch (error) { if (error.code !== 'EEXIST') throw error; }
    env.AWS_ACCESS_KEY_ID = runtime.awsCredentials.AccessKeyId;
    env.AWS_SECRET_ACCESS_KEY = runtime.awsCredentials.SecretAccessKey;
    if (runtime.awsCredentials.SessionToken) env.AWS_SESSION_TOKEN = runtime.awsCredentials.SessionToken;
    if (action === 'task' && (typeof runtime.prompt !== 'string' || !runtime.prompt.trim())) throw new Error('A task prompt is required');
    process.exitCode = await execute(process.execPath, [action === 'task' ? '/app/local/task.mjs' : '/app/local/continuity.mjs', '--aws-env', ...args], { stdio: [action === 'task' ? 'pipe' : 'ignore', 'inherit', 'inherit'], ...(action === 'task' ? { input: runtime.prompt } : {}) });
  } else {
    throw new Error('Commands: check, test, sandbox, run, task, cloud, simulate, verify RUN_DIRECTORY');
  }
} catch (error) {
  // Avoid printing malformed credential JSON or child-process input.
  console.error(error instanceof SyntaxError ? 'Invalid runtime credential payload' : error.message);
  process.exitCode = 1;
}
