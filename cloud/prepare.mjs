import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import { dirname, relative, resolve, join } from 'node:path';
import { inspectRepository, readPrompt, taskOptions } from '../local/task.mjs';

// Offline packaging only. This script neither uploads nor invokes AWS.
const args=process.argv.slice(2), options={};
try {
  for(let i=0;i<args.length;i++){
    if(!['--repo','--prompt-file','--out','--job-id'].includes(args[i])||!args[i+1]||options[args[i]])throw Error('Usage: node cloud/prepare.mjs --repo PATH --prompt-file FILE --out NEW_DIRECTORY --job-id ID');
    options[args[i]]=args[++i];
  }
  if(Object.keys(options).length!==4||!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(options['--job-id']))throw Error('All four options and a valid job ID are required');
  const {workspace}=await inspectRepository(options['--repo']);
  const parent=await realpath(dirname(resolve(options['--out']))), out=join(parent,resolve(options['--out']).split('/').at(-1));
  const child=relative(workspace,out);
  if(!child||(!child.startsWith('../')&&child!=='..'))throw Error('Package output must be outside the source repository');
  const git=(...values)=>execFileSync('git',['-C',workspace,...values],{encoding:'utf8'}).trim();
  if(git('status','--porcelain','--untracked-files=normal'))throw Error('Commit or remove uncommitted changes before packaging; only committed Git content is bundled');
  const commit=git('rev-parse','HEAD');
  if(!/^[a-f0-9]{40}$/.test(commit))throw Error('A committed SHA-1 Git repository is required');
  const prompt=await readPrompt(taskOptions(['--prompt-file',options['--prompt-file']]));
  await mkdir(out,{mode:0o700});
  git('bundle','create',join(out,'source.bundle'),'HEAD');
  const sha256=createHash('sha256').update(await readFile(join(out,'source.bundle'))).digest('hex');
  const job={schemaVersion:1,jobId:options['--job-id'],source:{key:`inputs/repos/${options['--job-id']}.bundle`,versionId:'REPLACE_WITH_BUNDLE_VERSION',sha256,commit},prompt,timeoutSeconds:900,maxRuntimeSeconds:3600,budget:{maxRequests:8,maxOutputTokens:4096,maxUsd:1,inputUsdPerMillion:1,outputUsdPerMillion:1}};
  await writeFile(join(out,'job.draft.json'),JSON.stringify(job,null,2)+'\n',{mode:0o600});
  console.log('Created source.bundle and job.draft.json. Upload the bundle and pin its S3 version before publishing the job manifest.');
}catch(error){console.error(error.message);process.exitCode=1;}
