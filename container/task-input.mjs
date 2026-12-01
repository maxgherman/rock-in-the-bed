import { lstat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { inspectRepository, readPrompt, taskOptions } from '../local/task.mjs';

export async function prepareContainerTask(args, input = process.stdin) {
  const options = taskOptions(args);
  const prompt = await readPrompt(options, input);
  const { workspace } = await inspectRepository(options.repo);
  if (!(await lstat(join(workspace, '.git'))).isDirectory()) throw new Error('Docker task mode needs a regular checkout; linked worktrees need their external Git metadata mounted separately');
  if (workspace.includes(',')) throw new Error('Docker bind-mount paths must not contain commas');
  const rootAt = args.indexOf('--run-root');
  if (rootAt >= 0) {
    const root = resolve(args[rootAt + 1]);
    if (root !== '/data/runs' && !root.startsWith('/data/runs/')) throw new Error('Docker --run-root must be under /data/runs');
  }
  const forwarded = [];
  for (let index = 0; index < args.length; index++) {
    if (['--repo', '--prompt', '--prompt-file'].includes(args[index])) { index++; continue; }
    if (args[index] === '--aws-env') continue; // Entrypoint supplies the runtime credential mode.
    forwarded.push(args[index]);
  }
  forwarded.push('--repo', '/workspace');
  return { workspace, prompt, args: forwarded };
}

export async function readRuntimePayload(input, limit = 100_000) {
  const chunks = [];
  let bytes = 0;
  for await (const chunk of input) {
    const buffer = Buffer.from(chunk);
    bytes += buffer.length;
    if (bytes > limit) throw new Error('Runtime payload too large');
    chunks.push(buffer);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}
