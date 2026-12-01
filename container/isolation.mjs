import { readFile } from 'node:fs/promises';

export async function requireContainerIsolation(env = process.env, { uid = process.getuid?.(), read = readFile } = {}) {
  if (env.ROCK_CONTAINERIZED !== '1' || uid === 0 || uid === undefined) throw new Error('--container-isolation requires the dedicated non-root worker container');
  try { await read('/.dockerenv'); return; } catch {}
  // Fargate/containerd need not provide Docker's marker file. ECS supplies these
  // runtime markers; they are a guard against accidental host use, not an
  // authentication boundary against code that controls its own environment.
  if (env.AWS_EXECUTION_ENV === 'AWS_ECS_FARGATE' && /^http:\/\/169\.254\.170\.2\/v4\/[A-Za-z0-9-]+$/.test(env.ECS_CONTAINER_METADATA_URI_V4 ?? '')) return;
  throw new Error('Docker or Fargate runtime marker missing; refusing --container-isolation');
}
