import { createReadStream } from 'node:fs';
import { createHash } from 'node:crypto';
import { cp, lstat, mkdir, open, readFile, unlink, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { inputKey, validateJob, version } from './job.mjs';
import { run } from '../local/continuity.mjs';
import { saveJson } from '../local/handoff.mjs';

const taskScript = fileURLToPath(new URL('../local/task.mjs', import.meta.url));
export async function cloudJob(env = process.env, { call = run, log = event => console.log(JSON.stringify(event)), now = () => new Date().toISOString() } = {}) {
  if (env.AWS_REGION !== 'us-east-1') throw new Error('Cloud worker currently requires us-east-1');
  const bucket = env.ROCK_INPUT_BUCKET;
  if (!/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(bucket ?? '')) throw new Error('Invalid input bucket');
  const key = inputKey(env.ROCK_JOB_KEY), versionId = version(env.ROCK_JOB_VERSION);
  const secret = env.ROCK_CODEX_SECRET_ARN;
  if (!/^arn:aws:secretsmanager:us-east-1:[0-9]{12}:secret:[A-Za-z0-9/_+=.@-]+$/.test(secret ?? '')) throw new Error('A Codex login secret ARN is required');
  const root = resolve(env.ROCK_CLOUD_ROOT || '/data/jobs');
  const scratch = resolve(env.ROCK_SCRATCH_ROOT || '/scratch');
  await mkdir(scratch, { recursive: true, mode: 0o700 });
  // Bootstrap calls retain ECS's container credential provider. Agent children
  // receive a scrubbed environment through task.mjs.
  const bootstrapEnv = { ...env, AWS_PAGER:'', AWS_EC2_METADATA_DISABLED:'true', GIT_TERMINAL_PROMPT:'0', GIT_CONFIG_GLOBAL:'/dev/null', GIT_CONFIG_NOSYSTEM:'1' };
  async function aws(args, label) {
    const result = await call('aws', [...args, '--region', 'us-east-1'], { env: bootstrapEnv, timeout: 30000 });
    if (result.code !== 0 || result.timedOut || result.signal) throw new Error(`${label} failed; provider output was not logged`);
    return result.stdout;
  }
  const manifestPath = join(scratch, `manifest-${process.pid}.json`);
  const head = JSON.parse(await aws(['s3api','head-object','--bucket',bucket,'--key',key,'--version-id',versionId], 'Manifest size check'));
  if (!Number.isInteger(head.ContentLength) || head.ContentLength > 7_000_000) throw new Error('Manifest exceeds size limit');
  await aws(['s3api','get-object','--bucket',bucket,'--key',key,'--version-id',versionId,manifestPath], 'Manifest download');
  if ((await lstat(manifestPath)).size > 7_000_000) throw new Error('Manifest exceeds size limit');
  let raw;
  try { raw = JSON.parse(await readFile(manifestPath,'utf8')); } catch { throw new Error('Invalid job JSON; input was not logged'); }
  const job = validateJob(raw);
  await mkdir(root, { recursive: true, mode: 0o700 });
  const directory = join(root,job.jobId);
  const lockPath = join(root,'.account.lock');
  let accountLock;
  try { accountLock = await open(lockPath,'wx',0o600); }
  catch(error) { if(error.code==='EEXIST')throw new Error('Cloud account is locked by another or interrupted job');throw error; }
  try { await mkdir(directory,{ mode:0o700 }); }
  catch (error) { await accountLock.close();await unlink(lockPath);if (error.code === 'EEXIST') throw new Error('Job ID already consumed; inspect retained state before any new attempt'); throw error; }
  await accountLock.writeFile(JSON.stringify({jobId:job.jobId,startedAt:now()})+'\n');
  const status = { schemaVersion:1, jobId:job.jobId, status:'preparing', startedAt:now(), input:{bucket,key,versionId}, directory };
  const save = () => saveJson(join(directory,'cloud-status.json'),status);
  const event = phase => log({jobId:job.jobId,phase});
  let taskStarted = false;
  try {
    await save(); event('preparing');
    await saveJson(join(directory,'job.json'),raw);
    const bundle = join(directory,'source.bundle');
    const sourceHead = JSON.parse(await aws(['s3api','head-object','--bucket',bucket,'--key',job.source.key,'--version-id',job.source.versionId], 'Source size check'));
    if (!Number.isInteger(sourceHead.ContentLength) || sourceHead.ContentLength > 268435456) throw new Error('Source bundle exceeds 256 MiB');
    await aws(['s3api','get-object','--bucket',bucket,'--key',job.source.key,'--version-id',job.source.versionId,bundle], 'Source download');
    const hash = createHash('sha256');
    for await (const chunk of createReadStream(bundle)) hash.update(chunk);
    const digest = hash.digest('hex');
    if (digest !== job.source.sha256) throw new Error('Source bundle checksum mismatch');
    const workspace = join(directory,'workspace');
    async function git(args) {
      const result = await call('git',args,{env:bootstrapEnv,timeout:60000});
      if (result.code !== 0 || result.timedOut || result.signal) throw new Error('Pinned source checkout failed');
      return result.stdout.trim();
    }
    await git(['clone','--no-checkout','--no-hardlinks','--',bundle,workspace]);
    if (await git(['-C',workspace,'rev-parse','--verify',job.source.commit+'^{commit}']) !== job.source.commit) throw new Error('Pinned commit is not available in the bundle');
    await git(['-C',workspace,'checkout','--detach',job.source.commit]);
    const home = join(root,'.login'); await mkdir(home,{recursive:true,mode:0o700});
    const secretValue = await aws(['secretsmanager','get-secret-value','--secret-id',secret,'--output','json'], 'Subscription login read');
    let auth, secretRecord;
    try { secretRecord = JSON.parse(secretValue); auth = JSON.parse(secretRecord.SecretString); } catch { throw new Error('Invalid login secret; secret data was not logged'); }
    if (auth.auth_mode !== 'chatgpt' || !auth.tokens) throw new Error('Secret must contain a ChatGPT Codex login');
    let savedLogin;
    try { savedLogin = JSON.parse(await readFile(join(home,'source.json'),'utf8')); } catch {}
    let haveLogin = false;
    try { await lstat(join(home,'auth.json')); haveLogin = true; } catch {}
    if (!secretRecord.VersionId) throw new Error('Login secret has no version ID');
    if (!haveLogin || savedLogin?.secretArn !== secret || savedLogin?.versionId !== secretRecord.VersionId) {
      await saveJson(join(home,'auth.json'),auth);
      await saveJson(join(home,'source.json'),{secretArn:secret,versionId:secretRecord.VersionId});
    }
    const sqlite = join(scratch,job.jobId,'sqlite'); await mkdir(sqlite,{recursive:true,mode:0o700});
    const taskEnv = {...bootstrapEnv, CODEX_HOME:home, CODEX_SQLITE_HOME:sqlite, ROCK_RUN_ROOT:join(directory,'runs')};
    status.status='running'; status.sourceCommit=job.source.commit; status.localSqlite=sqlite; await save(); event('running');
    taskStarted = true;
    const continuationFile = join(scratch,job.jobId,'continuation.txt');
    if (job.continuationPrompt) await writeFile(continuationFile,job.continuationPrompt,{mode:0o600});
    const result = await call(process.execPath,[taskScript,'--repo',workspace,'--run-root',join(directory,'runs'),'--container-isolation',...job.taskArgs,...(job.continuationPrompt?['--continuation-file',continuationFile]:[]),...(job.initialCheck?['--initial-check',job.initialCheck]:[]),...(job.check?['--check',job.check]:[])],
      {env:taskEnv,input:job.prompt,timeout:job.maxRuntimeSeconds*1000});
    await writeFile(join(directory,'task.stdout.log'),result.stdout,{mode:0o600});
    await writeFile(join(directory,'task.stderr.log'),result.stderr,{mode:0o600});
    // Child processes have stopped. Preserve local SQLite files as offline
    // evidence; rollouts and working files were already written to EFS.
    await cp(sqlite,join(directory,'sqlite-snapshot'),{recursive:true,errorOnExist:true});
    const reportMatch = result.stdout.match(/^Report: (.+)$/m);
    if (reportMatch && resolve(reportMatch[1]).startsWith(join(directory,'runs')+'/')) status.taskReport = reportMatch[1];
    if (status.taskReport) {
      try {
        const finished = JSON.parse(await readFile(status.taskReport,'utf8'));
        if (finished.finishedAt && resolve(finished.codexHome || '').startsWith(join(directory,'runs')+'/')) {
          const refreshed = JSON.parse(await readFile(join(finished.codexHome,'auth.json'),'utf8'));
          if (refreshed.auth_mode === 'chatgpt' && refreshed.tokens) await saveJson(join(home,'auth.json'),refreshed);
        }
      } catch {} // Keep prior login when termination interrupted its durable report.
    }
    if (result.code !== 0 || result.timedOut || result.signal) throw new Error(result.timedOut?'Job runtime limit reached; no retry scheduled':'Task stopped; inspect retained task logs');
    if (!status.taskReport) throw new Error('Task did not produce a saved report');
    const report = JSON.parse(await readFile(status.taskReport,'utf8'));
    if (report.status !== 'completed') throw new Error('Task report did not confirm completion');
    status.status='completed'; status.completedProvider=report.completedProvider; status.acceptanceCheck=report.acceptanceCheck;
  } catch (error) {
    status.status='stopped'; status.error=error.message;
  } finally {
    status.finishedAt=now(); status.taskStarted=taskStarted;
    try { await save(); event(status.status); } finally { await accountLock.close(); await unlink(lockPath); }
  }
  return status;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) cloudJob().then(status=>{if(status.status!=='completed')process.exitCode=1;}).catch(()=>{console.error('Cloud bootstrap stopped; check job references and AWS access. Secret/provider output was not logged.');process.exitCode=1;});
