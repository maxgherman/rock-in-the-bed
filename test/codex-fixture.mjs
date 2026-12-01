// Deterministic process fixture: no OpenAI/AWS network requests are made here.
export const codexFixture = String.raw`#!/usr/bin/env node
const fs = require('fs');
const mode = process.env.TASK_FIXTURE_MODE || process.env.HANDOFF_FIXTURE_MODE || 'success';
const traceHome = process.env.TASK_TRACE_HOME || process.env.CODEX_HOME;
const emit = value => console.log(JSON.stringify(value));
function metadata(id, provider) {
 fs.mkdirSync(process.env.CODEX_HOME+'/sessions',{recursive:true});
 fs.writeFileSync(process.env.CODEX_HOME+'/sessions/'+id+'.jsonl',JSON.stringify({type:'session_meta',payload:{id,model_provider:provider}})+'\n');
}
function trace(id,input,args) {
 fs.writeFileSync(traceHome+'/trace-'+id+'.json',JSON.stringify({input,args,aws:Object.keys(process.env).filter(k=>k.startsWith('AWS_')),api:process.env.OPENAI_API_KEY,token:process.env.ROCK_BEDROCK_BRIDGE_TOKEN}));
}
function finishWork(input) {
 if(input.includes('Continue stage 2')) {
  fs.writeFileSync('greet.mjs','export function greet(name) { const n=name.trim(); return "Hello, "+n[0].toUpperCase()+n.slice(1)+"!"; }\n');
  return JSON.stringify({memoryToken:'fixture-memory-token'});
 }
 fs.writeFileSync('answer.txt','user task handled\n');
 return 'Done in plain text.';
}
if(process.argv[2]==='login') console.log('Logged in using ChatGPT');
else if(process.argv.includes('app-server')) {
 let threadId, turnId='source-turn';
 const line=require('readline').createInterface({input:process.stdin});
 line.on('line',text=>{
  const request=JSON.parse(text);
  if(request.method==='initialize') emit({id:request.id,result:{userAgent:'fixture'}});
  if(request.method==='thread/start'||request.method==='thread/resume') {
   threadId=request.params.threadId || 'source-task'; metadata(threadId,'openai');
   emit({id:request.id,result:{thread:{id:threadId},modelProvider:'openai',cwd:request.params.cwd,approvalPolicy:'never'}});
  }
  if(request.method==='turn/start') {
   const input=request.params.input[0].text;
   trace(threadId,input,process.argv.slice(2));
   emit({id:request.id,result:{turn:{id:turnId,status:'inProgress',items:[],error:null}}});
   emit({method:'turn/started',params:{threadId,turn:{id:turnId,status:'inProgress',items:[]}}});
   if(['retry','limit'].includes(mode)) emit({method:'error',params:{threadId,turnId,error:{message:'fixture allowance error',codexErrorInfo:'usageLimitExceeded'},willRetry:mode==='retry'}});
   if(mode==='limit') {
    fs.appendFileSync('progress.txt','subscription-edit\n');
    emit({method:'item/completed',params:{threadId,turnId,item:{id:'edit',type:'commandExecution',status:'completed',exitCode:0}}});
    emit({method:'turn/completed',params:{threadId,turn:{id:turnId,status:'failed',items:[],error:{message:'fixture allowance error',codexErrorInfo:'usageLimitExceeded'}}}});return;
   }
   if(mode==='auth') {
    emit({method:'turn/completed',params:{threadId,turn:{id:turnId,status:'failed',items:[],error:{message:'fixture auth',codexErrorInfo:'unauthorized'}}}});return;
   }
   emit({method:'account/rateLimits/updated',params:{rateLimits:{primary:{usedPercent:100,resetsAt:9999999999},rateLimitReachedType:'ordinaryUsageLimitReached'}}});
   emit({method:'item/completed',params:{threadId,turnId,item:{id:'message',type:'agentMessage',text:finishWork(input)}}});
   emit({method:'turn/completed',params:{threadId,turn:{id:turnId,status:'completed',items:[],error:null}}});
  }
 });
} else {
 let input='';process.stdin.on('data',data=>input+=data);process.stdin.on('end',async()=>{
  const fork=process.argv.includes('fork');const id=fork?'target-task':'source-task';
  metadata(id,fork?'bedrock-oss-bridge':'openai');trace(id,input,process.argv.slice(2));
  emit({type:'thread.started',thread_id:id});
  if(fork) {
   const config=process.argv.find(a=>a.startsWith('model_providers.bedrock-oss-bridge.base_url='));
   const url=JSON.parse(config.slice(config.indexOf('=')+1));
   const res=await fetch(url+'/responses',{method:'POST',headers:{authorization:'Bearer '+process.env.ROCK_BEDROCK_BRIDGE_TOKEN,'content-type':'application/json'},body:JSON.stringify({model:'openai.gpt-oss-20b',input:[],tools:[],max_output_tokens:16000})});
   if(res.status!==200){emit({type:'turn.failed',error:{message:'local budget refused'}});process.exitCode=1;return;}
   fs.appendFileSync('progress.txt','fallback-completed\n');
  }
  emit({type:'item.completed',item:{id:'message',type:'agent_message',text:input.includes('Continue stage 2')?finishWork(input):'Done in plain text.'}});
  emit({type:'turn.completed'});
 });
}
`;
