import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { inputKey, version } from './job.mjs';

export function renderRun(config) {
  if (!config || Object.keys(config).some(key=>!['clusterArn','taskDefinitionArn','subnetIds','securityGroupId','assignPublicIp','jobKey','jobVersion'].includes(key))) throw new Error('Unknown deployment configuration field');
  const cluster = /^arn:aws:ecs:us-east-1:([0-9]{12}):cluster\/[A-Za-z0-9_-]+$/.exec(config.clusterArn ?? '');
  const definition = /^arn:aws:ecs:us-east-1:([0-9]{12}):task-definition\/[A-Za-z0-9_-]+:[1-9][0-9]*$/.exec(config.taskDefinitionArn ?? '');
  if (!cluster || !definition || cluster[1] !== definition[1]) throw new Error('Cluster and pinned task-definition revision must be in the same us-east-1 account');
  if (!Array.isArray(config.subnetIds) || !config.subnetIds.length || config.subnetIds.length>2 || config.subnetIds.some(id=>!/^subnet-[a-f0-9]{8,17}$/.test(id))) throw new Error('Select one or two prepared subnets');
  if (!/^sg-[a-f0-9]{8,17}$/.test(config.securityGroupId ?? '')) throw new Error('Invalid worker security group');
  const publicIp = config.assignPublicIp ?? 'DISABLED';
  if (!['ENABLED','DISABLED'].includes(publicIp)) throw new Error('Invalid assignPublicIp');
  inputKey(config.jobKey); version(config.jobVersion);
  const request = { cluster:config.clusterArn, taskDefinition:config.taskDefinitionArn, launchType:'FARGATE', platformVersion:'1.4.0', count:1, enableExecuteCommand:false,
    networkConfiguration:{awsvpcConfiguration:{subnets:config.subnetIds,securityGroups:[config.securityGroupId],assignPublicIp:publicIp}},
    overrides:{containerOverrides:[{name:'worker',environment:[{name:'ROCK_JOB_KEY',value:config.jobKey},{name:'ROCK_JOB_VERSION',value:config.jobVersion}]}]},
    startedBy:'rock-in-the-bed',tags:[{key:'project',value:'rock-in-the-bed'}] };
  request.clientToken=createHash('sha256').update(JSON.stringify(request)).digest('hex');
  return request;
}
if (process.argv[1] && resolve(process.argv[1])===fileURLToPath(import.meta.url)) {
  try {
    const [input,output]=process.argv.slice(2);
    if(!input)throw Error('Usage: node cloud/render-run.mjs config.json [run-task.json]');
    const text=JSON.stringify(renderRun(JSON.parse(await readFile(input,'utf8'))),null,2)+'\n';
    if(output)await writeFile(output,text,{mode:0o600,flag:'wx'});else process.stdout.write(text);
  }catch(error){console.error(error.message);process.exitCode=1;}
}
