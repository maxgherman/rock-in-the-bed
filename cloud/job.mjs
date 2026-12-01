import { taskOptions } from '../local/task.mjs';

const keys = (value, allowed, label) => {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(key => !allowed.includes(key))) throw new Error(`Invalid ${label} fields`);
};
export function version(value) {
  if (typeof value !== 'string' || !value || value === 'null' || value.includes('REPLACE') || value.length > 1024) throw new Error('A pinned S3 version ID is required');
  return value;
}
export function inputKey(value) {
  if (typeof value !== 'string' || !value.startsWith('inputs/') || value.includes('..') || /[\x00-\x1f]/.test(value) || value.length > 1024) throw new Error('S3 keys must be under inputs/');
  return value;
}
export function validateJob(job) {
  keys(job, ['schemaVersion','jobId','source','prompt','continuationPrompt','initialCheck','check','timeoutSeconds','maxRuntimeSeconds','budget'], 'job');
  if (job.schemaVersion !== 1 || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(job.jobId ?? '')) throw new Error('Invalid job version or ID');
  keys(job.source, ['key','versionId','sha256','commit'], 'source');
  inputKey(job.source.key); version(job.source.versionId);
  if (!/^[a-f0-9]{64}$/.test(job.source.sha256 ?? '') || !/^[a-f0-9]{40}$/.test(job.source.commit ?? '')) throw new Error('Source requires SHA-256 bundle hash and full Git SHA-1 commit');
  if (typeof job.prompt !== 'string' || !job.prompt.trim() || Buffer.byteLength(job.prompt) > 1_000_000) throw new Error('Prompt must contain 1 to 1,000,000 bytes');
  if (job.continuationPrompt !== undefined && (typeof job.continuationPrompt !== 'string' || !job.continuationPrompt.trim() || Buffer.byteLength(job.continuationPrompt) > 1_000_000)) throw new Error('Continuation prompt must contain 1 to 1,000,000 bytes');
  if (job.initialCheck !== undefined && (!job.continuationPrompt || typeof job.initialCheck !== 'string' || !job.initialCheck.trim() || job.initialCheck.length > 4096)) throw new Error('Initial check requires a continuation prompt and a valid command');
  if (job.check !== undefined && (typeof job.check !== 'string' || !job.check.trim() || job.check.length > 4096)) throw new Error('Invalid check command');
  const timeout = job.timeoutSeconds ?? 900, maximum = job.maxRuntimeSeconds ?? 3600;
  if (!Number.isInteger(timeout) || timeout < 1 || timeout > 1800 || !Number.isInteger(maximum) || maximum < timeout || maximum > 7200) throw new Error('Invalid task time limits');
  const budget = job.budget ?? {};
  keys(budget, ['maxRequests','maxOutputTokens','maxUsd','inputUsdPerMillion','outputUsdPerMillion'], 'budget');
  // Validate with the same parser/limits as the local runner.
  const flags = { maxRequests:'--bedrock-max-requests', maxOutputTokens:'--bedrock-max-output-tokens', maxUsd:'--bedrock-max-usd', inputUsdPerMillion:'--bedrock-input-usd-per-million', outputUsdPerMillion:'--bedrock-output-usd-per-million' };
  const args = ['--aws-env', '--timeout-seconds', String(timeout)];
  for (const [name,value] of Object.entries(budget)) args.push(flags[name], String(value));
  taskOptions(args);
  return { ...job, timeoutSeconds: timeout, maxRuntimeSeconds: maximum, budget, taskArgs: args };
}
