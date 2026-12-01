import { spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { prepareContainerTask } from './task-input.mjs';
import { main as taskMain, taskOptions } from '../local/task.mjs';

const args = process.argv.slice(2);
const action = args.shift() || 'check';
const image = process.env.ROCK_DOCKER_IMAGE || 'rock-in-the-bed:local';
const volume = process.env.ROCK_DOCKER_VOLUME || 'rock-in-the-bed-state';

async function call(command, commandArgs, input, capture = false) {
  return new Promise((done, fail) => {
    const child = spawn(command, commandArgs, { stdio: ['pipe', capture ? 'pipe' : 'inherit', capture ? 'pipe' : 'inherit'] });
    let stdout = '', stderr = '';
    if (capture) { child.stdout.on('data', (data) => { stdout += data; }); child.stderr.on('data', (data) => { stderr += data; }); }
    child.once('error', fail);
    child.stdin.on('error', () => {});
    child.once('close', (code) => done({ code, stdout, stderr }));
    child.stdin.end(input);
  });
}

try {
  if (!['check', 'test', 'sandbox', 'run', 'verify', 'simulate', 'task'].includes(action)) throw new Error('Use check, test, sandbox, run, task, simulate, or verify RUN_DIRECTORY');
  const taskFlags = action === 'task' ? taskOptions(args) : undefined;
  if (taskFlags?.dryRun || taskFlags?.help) {
    await taskMain(args);
  } else {
    const task = action === 'task' ? await prepareContainerTask(args) : undefined;
    const dockerArgs = ['run', '--rm', '--init', '--read-only', '--cap-drop=ALL', '--security-opt=no-new-privileges', '--pids-limit=256',
      '--tmpfs', '/tmp:rw,nosuid,nodev,size=256m', '--mount', `type=volume,source=${volume},target=/data`];
    if (action === 'simulate') dockerArgs.push('--network', 'none');
    else if (process.env.ROCK_DOCKER_NETWORK) {
      if (!['bridge', 'host'].includes(process.env.ROCK_DOCKER_NETWORK)) throw new Error('ROCK_DOCKER_NETWORK must be bridge or host');
      dockerArgs.push('--network', process.env.ROCK_DOCKER_NETWORK);
    }
    dockerArgs.push('--env', `ROCK_CONTAINER_NETWORK=${action === 'simulate' ? 'none' : (process.env.ROCK_DOCKER_NETWORK || 'bridge')}`);
    if (task) dockerArgs.push('--mount', `type=bind,source=${task.workspace},target=/workspace`);
    let input;
    if (action === 'run' || action === 'task') {
      const profileAt = args.indexOf('--aws-profile');
      const profile = profileAt >= 0 ? args[profileAt + 1] : 'dev';
      const exported = await call('aws', ['configure', 'export-credentials', '--profile', profile, '--format', 'process'], undefined, true);
      if (exported.code !== 0) throw new Error(`AWS session is not ready. Run aws sts get-caller-identity --profile ${profile} and complete MFA before retrying.`);
      const codexAuth = JSON.parse(await readFile(join(process.env.CODEX_HOME || join(homedir(), '.codex'), 'auth.json'), 'utf8'));
      if (codexAuth.auth_mode !== 'chatgpt' || !codexAuth.tokens) throw new Error('Sign in to Codex with your ChatGPT subscription on the host first.');
      input = JSON.stringify({ codexAuth, awsCredentials: JSON.parse(exported.stdout), ...(task ? { prompt: task.prompt } : {}) });
      dockerArgs.push('-i');
    }
    const result = await call('docker', [...dockerArgs, image, action, ...(task ? task.args : args)], input);
    process.exitCode = result.code ?? 1;
  }
} catch (error) {
  console.error(error instanceof SyntaxError ? 'Could not parse runtime authentication; no credentials were printed.' : error.message);
  process.exitCode = 1;
}
