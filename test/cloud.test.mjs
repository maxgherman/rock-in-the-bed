import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { validateJob } from '../cloud/job.mjs';
import { cloudJob } from '../cloud/worker.mjs';
import { renderRun } from '../cloud/render-run.mjs';
import { requireContainerIsolation } from '../container/isolation.mjs';
import { run } from '../local/continuity.mjs';
const exec = promisify(execFile);

const draft=()=>({schemaVersion:1,jobId:'job-one',source:{key:'inputs/repos/source.bundle',versionId:'bundle-version',sha256:'a'.repeat(64),commit:'b'.repeat(40)},prompt:'Explain the change, preserving café.',check:'test -f answer.txt',budget:{maxRequests:3,maxUsd:1}});
async function fixture(fn){
 const base=process.env.ROCK_RUN_ROOT || resolve('artifacts/test-fixtures');await mkdir(base,{recursive:true});
 const root=await mkdtemp(join(base,'cloud-'));const source=join(root,'source');await mkdir(source);
 try{
  await exec('git',['init','--quiet',source]);await writeFile(join(source,'README.md'),'original committed input\n');
  await exec('git',['-C',source,'add','README.md']);await exec('git',['-C',source,'-c','user.name=Fixture','-c','user.email=fixture@example.invalid','commit','-qm','fixture']);
  const bundle=join(root,'source.bundle');await exec('git',['-C',source,'bundle','create',bundle,'HEAD']);
  const bytes=await readFile(bundle);const commit=(await exec('git',['-C',source,'rev-parse','HEAD'])).stdout.trim();
  const data={job:draft(),secretVersion:'secret-v1',secretToken:'PRIVATE-LOGIN-VALUE',timedOut:false,taskCalls:0,calls:[],logs:[],seeds:[]};
  Object.assign(data.job.source,{commit,sha256:createHash('sha256').update(bytes).digest('hex')});
  const env={PATH:process.env.PATH,AWS_REGION:'us-east-1',AWS_EXECUTION_ENV:'AWS_ECS_FARGATE',AWS_CONTAINER_CREDENTIALS_RELATIVE_URI:'/v2/credentials/fixture',ROCK_INPUT_BUCKET:'fixture-private-inputs',ROCK_JOB_KEY:'inputs/jobs/one.json',ROCK_JOB_VERSION:'job-version-one',ROCK_CODEX_SECRET_ARN:'arn:aws:secretsmanager:us-east-1:111111111111:secret:fixture-login',ROCK_CLOUD_ROOT:join(root,'state/jobs'),ROCK_SCRATCH_ROOT:join(root,'scratch')};
  async function call(command,args,options){
   data.calls.push({command,args});
   if(command==='aws'){
    if(args[0]==='s3api'){
     const key=args[args.indexOf('--key')+1];assert.ok(args.includes('--version-id'));
     const content=key===data.job.source.key?bytes:Buffer.from(JSON.stringify(data.job));
     if(args[1]==='head-object')return{code:0,stdout:JSON.stringify({ContentLength:content.length})};
     await writeFile(args[args.indexOf('--region')-1],content);return{code:0,stdout:'{}'};
    }
    assert.equal(args[0],'secretsmanager');return{code:0,stdout:JSON.stringify({VersionId:data.secretVersion,SecretString:JSON.stringify({auth_mode:'chatgpt',tokens:{access_token:data.secretToken}})})};
   }
   if(command==='git')return run(command,args,options);
   assert.equal(command,process.execPath);data.taskCalls++;
   assert.equal(options.input,data.job.prompt);
   if(data.job.continuationPrompt) assert.equal(await readFile(args[args.indexOf('--continuation-file')+1],'utf8'),data.job.continuationPrompt);
   if(data.job.initialCheck) assert.equal(args[args.indexOf('--initial-check')+1],data.job.initialCheck);
   assert.equal(options.env.CODEX_SQLITE_HOME.startsWith(env.ROCK_SCRATCH_ROOT),true);
   assert.equal(options.env.AWS_CONTAINER_CREDENTIALS_RELATIVE_URI,'/v2/credentials/fixture');
   data.seeds.push(JSON.parse(await readFile(join(options.env.CODEX_HOME,'auth.json'),'utf8')));
   const workspace=args[args.indexOf('--repo')+1];await writeFile(join(workspace,'answer.txt'),'edited result\n');
   const runDir=join(args[args.indexOf('--run-root')+1],'fixture-run');const home=join(runDir,'codex');await mkdir(home,{recursive:true});
   await writeFile(join(home,'auth.json'),JSON.stringify({auth_mode:'chatgpt',tokens:{access_token:'refreshed-fixture'}}));
   const report=join(runDir,'report.json');await writeFile(report,JSON.stringify({status:data.timedOut?'stopped':'completed',completedProvider:'openai',acceptanceCheck:'passed',codexHome:home,finishedAt:'2026-11-29T00:00:00Z'}));
   await writeFile(join(options.env.CODEX_SQLITE_HOME,'state.sqlite'),'offline fixture database');
   return{code:data.timedOut?1:0,timedOut:data.timedOut,stdout:'PRIVATE MODEL OUTPUT\nReport: '+report+'\n',stderr:'private child diagnostics'};
  }
  await fn({root,source,bundle,data,env,call,log:event=>data.logs.push(event)});
 }finally{await rm(root,{recursive:true,force:true});}
}

test('job validation pins versions, hashes and commits and bounds inference/runtime',()=>{
 assert.equal(validateJob(draft()).taskArgs.includes('--aws-env'),true);
 assert.equal(validateJob({...draft(),continuationPrompt:'Continue after the first task.'}).continuationPrompt,'Continue after the first task.');
 assert.throws(()=>validateJob({...draft(),continuationPrompt:'  '}));
 assert.throws(()=>validateJob({...draft(),initialCheck:'npm test'}));
 assert.equal(validateJob({...draft(),continuationPrompt:'Continue',initialCheck:'npm test'}).initialCheck,'npm test');
 for(const change of [j=>j.source.versionId='null',j=>j.source.key='other/source',j=>j.source.sha256='wrong',j=>j.jobId='../escape',j=>j.budget.maxUsd=-1,j=>j.maxRuntimeSeconds=90000,j=>j.extra='unknown']){
  const job=draft();change(job);assert.throws(()=>validateJob(job));
 }
});

test('RunTask renderer is offline, pinned, single-task and contains no prompt or credentials',()=>{
 const config={clusterArn:'arn:aws:ecs:us-east-1:111111111111:cluster/worker',taskDefinitionArn:'arn:aws:ecs:us-east-1:111111111111:task-definition/worker:1',subnetIds:['subnet-0123456789abcdef0'],securityGroupId:'sg-0123456789abcdef0',jobKey:'inputs/jobs/one.json',jobVersion:'v-one'};
 const request=renderRun(config);assert.equal(request.count,1);assert.equal(request.enableExecuteCommand,false);assert.equal(request.networkConfiguration.awsvpcConfiguration.assignPublicIp,'DISABLED');
 assert.deepEqual(renderRun(config),request);assert.notEqual(renderRun({...config,jobVersion:'v-two'}).clientToken,request.clientToken);
 assert.deepEqual(request.overrides.containerOverrides[0].environment.map(e=>e.name),['ROCK_JOB_KEY','ROCK_JOB_VERSION']);
 assert.throws(()=>renderRun({...config,jobVersion:'REPLACE_WITH_VERSION'}));assert.throws(()=>renderRun({...config,prompt:'must not be in overrides'}));
});

test('CloudFormation uses restricted roles, encrypted persistent state and no service/ingress API',async()=>{
 const template=JSON.parse(await readFile(new URL('../cloud/worker.template.json',import.meta.url),'utf8'));
 const resources=template.Resources,worker=resources.Worker.Properties,container=worker.ContainerDefinitions[0];
 assert.equal(Object.values(resources).some(r=>r.Type==='AWS::ECS::Service'),false);
 assert.equal(container.ReadonlyRootFilesystem,true);assert.equal(container.User,'1000:1000');assert.deepEqual(container.LinuxParameters.Capabilities.Drop,['ALL']);assert.equal(container.PortMappings,undefined);
 assert.equal(resources.WorkerSecurityGroup.Properties.SecurityGroupIngress,undefined);
 assert.equal(resources.State.Properties.Encrypted,true);assert.equal(resources.State.DeletionPolicy,'Retain');
 for(const statement of resources.State.Properties.FileSystemPolicy.Statement.filter(s=>s.Effect==='Allow')) assert.ok(statement.Condition?.StringEquals?.['elasticfilesystem:AccessPointArn'],'Resource policy must not bypass the task role access-point restriction');
 const efs=worker.Volumes.find(v=>v.Name==='state').EFSVolumeConfiguration;assert.equal(efs.TransitEncryption,'ENABLED');assert.equal(efs.AuthorizationConfig.IAM,'ENABLED');
 const policies=resources.TaskPolicy.Properties.PolicyDocument.Statement;
 assert.equal(policies.some(s=>JSON.stringify(s.Action).includes('s3:PutObject')),false);
 assert.equal(policies.find(s=>s.Sid==='GptOssMantleOnly').Condition.StringEquals['bedrock-mantle:Model'],'openai.gpt-oss-20b');
 assert.deepEqual(policies.find(s=>s.Sid==='ReadPersonalLogin').Action,'secretsmanager:GetSecretValue');
 assert.ok(!JSON.stringify(template).includes('AWS_SECRET_ACCESS_KEY'));
});

test('Fargate marker is supported without the Docker marker and root use is rejected',async()=>{
 const missing=async()=>{throw Error('missing');};
 const env={ROCK_CONTAINERIZED:'1',AWS_EXECUTION_ENV:'AWS_ECS_FARGATE',ECS_CONTAINER_METADATA_URI_V4:'http://169.254.170.2/v4/fixture-123'};
 await requireContainerIsolation(env,{uid:1000,read:missing});
 await assert.rejects(requireContainerIsolation(env,{uid:0,read:missing}));
 await assert.rejects(requireContainerIsolation({...env,ECS_CONTAINER_METADATA_URI_V4:'https://external.invalid/metadata'},{uid:1000,read:missing}));
});

test('worker checks out the pinned bundle and retains results while logging only operational phases',async()=>fixture(async({data,env,call,log})=>{
 const status=await cloudJob(env,{call,log});assert.equal(status.status,'completed');assert.equal(data.taskCalls,1);
 assert.equal(await readFile(join(status.directory,'workspace/answer.txt'),'utf8'),'edited result\n');
 assert.equal(await readFile(join(status.directory,'workspace/README.md'),'utf8'),'original committed input\n');
 assert.equal(await readFile(join(status.directory,'sqlite-snapshot/state.sqlite'),'utf8'),'offline fixture database');
 assert.equal(JSON.parse(await readFile(join(env.ROCK_CLOUD_ROOT,'.login/auth.json'),'utf8')).tokens.access_token,'refreshed-fixture');
 const logs=JSON.stringify(data.logs);assert.ok(!logs.includes('PRIVATE'));assert.deepEqual(data.logs.map(e=>e.phase),['preparing','running','completed']);
 await assert.rejects(cloudJob(env,{call,log}),/already consumed/);assert.equal(data.taskCalls,1);
}));

test('worker passes a distinct continuation prompt through a private file',async()=>fixture(async({data,env,call,log})=>{
 data.job.continuationPrompt='Continue with a separate task.';data.job.initialCheck='node --test stage1.test.mjs';
 assert.equal((await cloudJob(env,{call,log})).status,'completed');assert.equal(data.taskCalls,1);
}));

test('checksum failures stop before credentials or model execution',async()=>fixture(async({data,env,call,log})=>{
 data.job.source.sha256='0'.repeat(64);const status=await cloudJob(env,{call,log});
 assert.equal(status.status,'stopped');assert.match(status.error,/checksum/);assert.equal(data.taskCalls,0);
 assert.equal(data.calls.some(c=>c.args[0]==='secretsmanager'),false);
}));

test('task timeout preserves changed files and state without automatic replay',async()=>fixture(async({data,env,call,log})=>{
 data.timedOut=true;const status=await cloudJob(env,{call,log});assert.equal(status.status,'stopped');assert.match(status.error,/runtime limit/);
 assert.equal(await readFile(join(status.directory,'workspace/answer.txt'),'utf8'),'edited result\n');assert.equal(data.taskCalls,1);
 await assert.rejects(cloudJob(env,{call,log}),/already consumed/);assert.equal(data.taskCalls,1);
}));

test('one active job per subscription keeps refresh tokens from racing across tasks',async()=>fixture(async({env,call,log})=>{
 await mkdir(env.ROCK_CLOUD_ROOT,{recursive:true});await writeFile(join(env.ROCK_CLOUD_ROOT,'.account.lock'),'existing');
 await assert.rejects(cloudJob(env,{call,log}),/account is locked/);
 assert.equal(await readFile(join(env.ROCK_CLOUD_ROOT,'.account.lock'),'utf8'),'existing');
}));

test('retained refreshed auth is reused until an operator rotates the secret version',async()=>fixture(async({data,env,call,log})=>{
 assert.equal((await cloudJob(env,{call,log})).status,'completed');
 data.job.jobId='job-two';env.ROCK_JOB_VERSION='job-version-two';assert.equal((await cloudJob(env,{call,log})).status,'completed');
 assert.equal(data.seeds[1].tokens.access_token,'refreshed-fixture');
 data.secretVersion='secret-v2';data.secretToken='rotated-fixture';data.job.jobId='job-three';env.ROCK_JOB_VERSION='job-version-three';
 assert.equal((await cloudJob(env,{call,log})).status,'completed');assert.equal(data.seeds[2].tokens.access_token,'rotated-fixture');
}));

test('offline source packager creates a committed bundle and requires pinning before submission',async()=>fixture(async({root,source})=>{
 const prompt=join(root,'prompt.md');await writeFile(prompt,'Preserve café and literal $(text).\n');
 const out=join(root,'package');await exec(process.execPath,[resolve('cloud/prepare.mjs'),'--repo',source,'--prompt-file',prompt,'--out',out,'--job-id','packaged']);
 const manifest=JSON.parse(await readFile(join(out,'job.draft.json'),'utf8'));assert.equal(manifest.prompt,'Preserve café and literal $(text).\n');assert.throws(()=>validateJob(manifest),/version ID/);
 await writeFile(join(source,'dirty.txt'),'uncommitted');
 await assert.rejects(exec(process.execPath,[resolve('cloud/prepare.mjs'),'--repo',source,'--prompt-file',prompt,'--out',join(root,'another-package'),'--job-id','another']),/uncommitted/);
}));
