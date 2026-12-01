import { readFile } from 'node:fs/promises';
import { validateJob } from './job.mjs';
try {
  if(process.argv.length!==3)throw Error('Usage: node cloud/validate.mjs job.json');
  const job=validateJob(JSON.parse(await readFile(process.argv[2],'utf8')));
  console.log(JSON.stringify({valid:true,jobId:job.jobId,commit:job.source.commit,sourceVersion:job.source.versionId,maxRuntimeSeconds:job.maxRuntimeSeconds},null,2));
}catch(error){console.error(error instanceof SyntaxError?'Invalid job JSON':error.message);process.exitCode=1;}
