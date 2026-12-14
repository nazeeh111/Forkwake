#!/usr/bin/env node
import fs from 'node:fs/promises';
import {constants as FS} from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {randomBytes,createHash} from 'node:crypto';
import {Worker} from 'node:worker_threads';
import {reportFromMemory} from './lib/fixture.mjs';
import {comparison,walkReplies} from './lib/replies.mjs';
import {SEQUENCE_LIMIT as MAX_SEQUENCE} from './lib/values.mjs';
import {executeJob} from './lib/jobs.mjs';
import {searchSettings} from './lib/search.mjs';
import {searchWorkspace,encodeSearchWorkspace,checkSearchWorkspace,nodeFromResult} from './lib/search-workspace.mjs';
import {loadScriptModule,scriptModuleInfo} from './lib/script-fixture.mjs';

const ROOT=new URL('./',import.meta.url),MODULE_BYTES=8*1024*1024,WORKSPACE_BYTES=64*1024*1024,MEMORY_BYTES=32*1024*1024;
const DEADLINE_MS=30000,PREPARATION_DEADLINE_MS=90000,MAX_BRANCHES=12,POLICY='closed-wasm32-pure-accessors-v2';
const SCRIPT_BYTES=1024*1024;
const sha=bytes=>createHash('sha256').update(bytes).digest('hex');
const help=`Forkwake: branch live, owned WebAssembly continuations\n\nUsage:\n  forkwake serve [--port 6350]\n  forkwake demo --out <new directory> [--memory]\n  forkwake run --module <wasm> --input <signed i32> --responses <comma-separated signed i32s> --out <new directory> [--memory]\n  forkwake resume --workspace <workspace.forkwake> --responses <comma-separated signed i32s> --out <new directory> [--memory]\n\nOutputs: workspace.forkwake and outcomes.json. --memory also writes actual final-memory binaries. Existing output directories are refused.\n\nThe guest ABI is run(i32)->i32, header_address()->i32, asyncify_capacity()->i32, an owned bounded wasm32 memory, and exact owned env effect imports. The original demo/run/resume operations support one pending cut; explore/continue support sequential effects. Native processes, files, network connections and threads are not cloned.\n\nPortable resume independently re-executes and validates the original prefix once. Its subsequent sibling branches resume the validated cut without replaying that prefix. Validation and transformation have a default 90-second preparation deadline, and guest execution has a separate 30-second deadline.\n`;
const sequenceHelp=`\nSequential effects:\n  forkwake compare --workspace <version-2 workspace> --left 1,1 --right -1,-1,1 --out <new directory>\n  forkwake explore-resume --checkpoint <search.forkwake> [--max-jobs 128] --out <new directory>\n\n  forkwake explore [--module <wasm>] [--input 4] [--alphabet 1,0,-1] [--baseline 1,1,1,1] [--goal 1] [--max-depth 4] [--max-jobs 128] --out <new directory>\n  forkwake continue --workspace <version-2 workspace.forkwake> --responses <comma-separated signed i32s> --out <new directory>\n\nCompare imports one cut, then executes shared replies once. Read comparison.json for both paths and the decision where their replies differ. Pending endpoints include a *.forkwake path for continue. Both sequences need at least one signed i32. The total including saved history is limited to 32 per path.\n\nCapture, continue and compare accept --prepare-seconds <1 to 600> per job for slower hosts. The default is 90. Guest execution always has its own 30-second deadline.\n\nExplore defaults to the compiled SQLite fulfillment example. Positive quantity selects its deliberately faulty policy; negative quantity selects the corrected policy. The search prioritizes fewer changes from the supplied baseline. Bounds are one to five distinct choices, 32 additional decisions, 128 edge attempts, 64 retained node records and 128MiB of retained guest memory. No unbounded correctness claim is made.\n\nExplore writes workspace.forkwake, search.forkwake, search.json and nodes.json. Resume with explore-resume into a new directory. Restart validation can execute up to 64 additional jobs, reported separately from --max-jobs; that budget does not bound total elapsed time. Unresolved failed or depth-limited work can prevent a minimum or exhaustion claim. Checksums detect corruption, not authorship. Checkpoints contain source and guest data; keep them private. Continue independently re-executes and verifies every declared earlier decision before resuming; it writes outcomes.json and, if still paused, a deep workspace.forkwake. Every supplied response must be consumed. Version-1 resume remains the original sibling-branch command. Output files contain actual guest memory or reports and should remain private when guest data is private.\n`;
const scriptHelp=`\nJavaScript workflows:\n  forkwake capture --script <file.js> [--origin] [--input 1] --out <new directory>\n  forkwake explore --script <file.js> [--origin] [--input 1] [search options] --out <new directory>\n\nJavaScript source runs inside the owned QuickJS WebAssembly guest. Use decision(label,payload) for controlled effects, emit(string) for output, and resultI32 for the final signed i32 value. Script input defaults to seed 1. --origin opts into native caller-stack metadata; it can consume extra guest memory and influence GC/quota behavior. Existing captures default to the original untraced engine. Dynamic code, exact token columns, causal data flow and complete async ancestry are not inferred. --script and --module are mutually exclusive. Source must be valid UTF-8 and at most 1MiB. Capture writes a version-2 workspace.forkwake and nodes.json without searching; continue reopens it with no compiler or source file needed. Script errors are failed executions and never goal matches. The guest provides no Node.js, files, network, or native process cloning.\n`;
function exact(value,keys,label){if(!value||typeof value!=='object'||Array.isArray(value)||Object.getPrototypeOf(value)!==Object.prototype||Object.keys(value).length!==keys.length||keys.some(key=>!Object.hasOwn(value,key)))throw Error(`Invalid ${label} fields`);}
function i32Text(text,label){if(typeof text!=='string'||!/^(?:0|-[1-9][0-9]{0,9}|[1-9][0-9]{0,9})$/.test(text))throw Error(`${label} must be a decimal signed i32`);const value=Number(text);if(!Number.isInteger(value)||value< -2147483648||value>2147483647)throw Error(`${label} is outside the signed i32 range`);return value;}
function responses(text){const parts=text.split(',');if(!parts.length||parts.length>MAX_BRANCHES)throw Error(`Choose between one and ${MAX_BRANCHES} responses`);return parts.map(part=>i32Text(part,'Response'));}
function sequenceResponses(text,maximum=MAX_SEQUENCE){const parts=text.split(',');if(!parts.length||parts.length>maximum)throw Error(`Choose between one and ${maximum} responses`);return parts.map(part=>i32Text(part,'Response'));}
function positiveText(text,label,maximum){if(!/^[1-9][0-9]{0,2}$/.test(text)||Number(text)>maximum)throw Error(`${label} must be an integer from 1 to ${maximum}`);return Number(text);}
export function parseArgs(argv){
 if(!Array.isArray(argv)||argv.some(arg=>typeof arg!=='string'))throw Error('Arguments must be strings');
 if(!argv.length||argv.length===1&&['help','--help','-h'].includes(argv[0]))return {command:'help'};
 const [command,...rest]=argv;if(!['serve','demo','run','resume','explore','explore-resume','continue','compare','capture'].includes(command))throw Error(`Unknown command: ${command}`);
 if(rest.length===1&&['--help','-h'].includes(rest[0]))return {command:'help'};
 const allowed={serve:['--port'],demo:['--out','--memory'],run:['--module','--input','--responses','--out','--memory'],resume:['--workspace','--responses','--out','--memory'],explore:['--module','--script','--origin','--input','--alphabet','--baseline','--goal','--max-depth','--max-jobs','--out'],'explore-resume':['--checkpoint','--max-jobs','--out'],continue:['--workspace','--responses','--out'],compare:['--workspace','--left','--right','--out'],capture:['--script','--origin','--input','--out']}[command];
 if(['capture','continue','compare'].includes(command))allowed.push('--prepare-seconds');
 const flags={};for(let index=0;index<rest.length;index++){
  const name=rest[index];if(!allowed.includes(name))throw Error(`Unknown ${command} option: ${name}`);if(Object.hasOwn(flags,name))throw Error(`Duplicate option: ${name}`);
  if(name==='--memory'||name==='--origin'){flags[name]=true;continue;}
  const value=rest[++index];if(value===undefined||value===''||value.startsWith('--'))throw Error(`Missing value for ${name}`);flags[name]=value;
 }
 const timeout=flags['--prepare-seconds']===undefined ? {}
  : {prepareDeadlineMs:1000*positiveText(flags['--prepare-seconds'],'Preparation seconds',600)};
 if(command==='serve'){const raw=flags['--port']??'6350';if(!/^(?:0|[1-9][0-9]{0,4})$/.test(raw)||Number(raw)>65535)throw Error('Port must be an integer from 0 to 65535');return {command,port:Number(raw)};}
 if(command==='capture'){
  for(const name of ['--script','--out'])if(!Object.hasOwn(flags,name))throw Error(`Missing required option: ${name}`);
  return {command,...timeout,out:path.resolve(flags['--out']),script:path.resolve(flags['--script']),...(flags['--origin']?{origin:true}:{}),input:i32Text(flags['--input']??'1','Input')};
 }
 if(command==='explore'){
  if(!Object.hasOwn(flags,'--out'))throw Error('Missing required option: --out');
  if(Object.hasOwn(flags,'--script')&&Object.hasOwn(flags,'--module'))throw Error('--script and --module are mutually exclusive');
  if(flags['--origin']&&!Object.hasOwn(flags,'--script'))throw Error('--origin requires --script');
  const alphabet=sequenceResponses(flags['--alphabet']??'1,0,-1',5),maxDepth=positiveText(flags['--max-depth']??'4','Maximum depth',MAX_SEQUENCE);
  const settings=searchSettings({alphabet,baseline:flags['--baseline']===undefined?Array(maxDepth).fill(alphabet[0]):sequenceResponses(flags['--baseline']),maxDepth,maxJobs:positiveText(flags['--max-jobs']??'128','Maximum jobs',128),goal:i32Text(flags['--goal']??'1','Goal')});
  return {command,out:path.resolve(flags['--out']),...(flags['--script']===undefined?{module:flags['--module']===undefined?fileURLToPath(new URL('examples/fulfillment/workflow.raw.wasm',ROOT)):path.resolve(flags['--module'])}:{script:path.resolve(flags['--script']),...(flags['--origin']?{origin:true}:{})}),input:i32Text(flags['--input']??(flags['--script']===undefined?'4':'1'),'Input'),settings};
 }
 if(command==='explore-resume'){
  for(const name of ['--checkpoint','--out'])if(!Object.hasOwn(flags,name))throw Error(`Missing required option: ${name}`);
  return {command,out:path.resolve(flags['--out']),checkpoint:path.resolve(flags['--checkpoint']),maxJobs:positiveText(flags['--max-jobs']??'128','Maximum jobs',128)};
 }
 if(command==='continue'||command==='compare'){
  for(const name of allowed)if(name!=='--prepare-seconds'&&!Object.hasOwn(flags,name))throw Error(`Missing required option: ${name}`);
  const source={command,...timeout,out:path.resolve(flags['--out']),workspace:path.resolve(flags['--workspace'])};
  return command==='continue' ? {...source,responses:sequenceResponses(flags['--responses'])}
    : {...source,left:sequenceResponses(flags['--left']),right:sequenceResponses(flags['--right'])};
 }
 const required=command==='run'?['--module','--input','--responses','--out']:command==='resume'?['--workspace','--responses','--out']:['--out'];
 for(const name of required)if(!Object.hasOwn(flags,name))throw Error(`Missing required option: ${name}`);
 return {command,out:path.resolve(flags['--out']),memory:flags['--memory']===true,
  ...(command==='demo'?{input:4,responses:[1,0,-1]}:{responses:responses(flags['--responses'])}),
  ...(command==='run'?{module:path.resolve(flags['--module']),input:i32Text(flags['--input'],'Input')}:{}),
  ...(command==='resume'?{workspace:path.resolve(flags['--workspace'])}:{})};
}
async function readBounded(filename,maximum,label){
 const handle=await fs.open(filename,FS.O_RDONLY|FS.O_NONBLOCK);
 try{const stat=await handle.stat();if(!stat.isFile()||stat.size>maximum)throw Error(`${label} must be a regular file of at most ${maximum} bytes`);
  const chunks=[];let total=0;while(true){const buffer=Buffer.allocUnsafe(Math.min(65536,maximum-total+1));const {bytesRead}=await handle.read(buffer);if(!bytesRead)break;total+=bytesRead;if(total>maximum)throw Error(`${label} exceeds its byte limit`);chunks.push(buffer.subarray(0,bytesRead));}return Buffer.concat(chunks,total);
 }finally{await handle.close();}
}
function decode(value,max,label){if(typeof value!=='string'||value.length>Math.ceil(max/3)*4||value.length%4||!/^[A-Za-z0-9+/]*={0,2}$/.test(value))throw Error(`Invalid bounded ${label}`);const bytes=Buffer.from(value,'base64');if(!bytes.length||bytes.length>max||bytes.toString('base64')!==value)throw Error(`Invalid canonical ${label}`);return bytes;}
function validateWorkspace(workspace,version=1){
 exact(workspace,['schema','version','module','snapshot','settings','branches'],'workspace');if(workspace.schema!=='forkwake.workspace'||workspace.version!==version)throw Error('Unsupported workspace version');
 exact(workspace.module,['name','sha256','dataBase64'],'workspace module');const m=workspace.module;if(typeof m.name!=='string'||m.name.length>256||typeof m.sha256!=='string'||!/^[a-f0-9]{64}$/.test(m.sha256))throw Error('Invalid saved module identity');
 const bytes=decode(m.dataBase64,MODULE_BYTES,'module bytes');if(sha(bytes)!==m.sha256)throw Error('Saved module digest does not match its bytes');
 exact(workspace.settings,['entry','args'],'workspace settings');const s=workspace.settings;
 if(s.entry!=='run'||!Array.isArray(s.args)||s.args.length!==1||!Number.isInteger(s.args[0])||s.args[0]<-2147483648||s.args[0]>2147483647)throw Error('Saved settings require run(i32)');
 if(!workspace.snapshot||workspace.snapshot.entry!==s.entry||JSON.stringify(workspace.snapshot.args)!==JSON.stringify(s.args))throw Error('Saved settings differ from the captured entry arguments');
 if(!Array.isArray(workspace.branches)||workspace.branches.length>MAX_BRANCHES)throw Error('Too many saved branches');
 if(version===2&&(workspace.branches.length!==0||workspace.snapshot?.schema!==2))throw Error('Sequence workspace requires a sequence cut and empty branches');
 for(const branch of workspace.branches){exact(branch,['label','response'],'saved branch');if(typeof branch.label!=='string'||branch.label.length>64||!Number.isInteger(branch.response)||branch.response< -2147483648||branch.response>2147483647)throw Error('Invalid saved branch');}
 return bytes;
}
/** Trusted owner configuration stays outside guest request/workspace JSON. */
export function workerJob(request,{snapshotKey,trustedPrepared,signal,deadlineMs=DEADLINE_MS,prepareDeadlineMs=PREPARATION_DEADLINE_MS,onExecution}={}){
 if(signal?.aborted)return Promise.reject(Error('Interrupted before the worker started'));
 if(!Number.isInteger(deadlineMs)||deadlineMs<1||deadlineMs>2147483647||!Number.isInteger(prepareDeadlineMs)||prepareDeadlineMs<1||prepareDeadlineMs>2147483647)return Promise.reject(Error('Worker deadlines must be positive bounded integer milliseconds'));
 if(onExecution!==undefined&&typeof onExecution!=='function')return Promise.reject(Error('Execution observer must be a trusted owner callback'));
 return new Promise((resolve,reject)=>{
  const worker=new Worker(new URL('lib/worker.mjs',ROOT),{workerData:{request,snapshotKey,trustedPrepared},resourceLimits:{maxOldGenerationSizeMb:384,maxYoungGenerationSizeMb:64,stackSizeMb:8}});
  let done=false,phase='preparation',timer;
  const finish=async(error,result)=>{if(done)return;done=true;clearTimeout(timer);signal?.removeEventListener('abort',abort);await worker.terminate();if(error)reject(error);else resolve(result);};
  const abort=()=>{void finish(Error('Interrupted; active worker terminated'));};
  const arm=(milliseconds,label)=>{clearTimeout(timer);const duration=milliseconds%1000===0?`${milliseconds/1000}-second`:`${milliseconds}-millisecond`;timer=setTimeout(()=>{void finish(Error(`Worker ${label} exceeded the ${duration} deadline; no outcome accepted`));},milliseconds);};
  arm(prepareDeadlineMs,'preparation');
  signal?.addEventListener('abort',abort,{once:true});
  worker.on('message',packet=>{
   if(done)return;
   try{
    if(packet&&Object.hasOwn(packet,'phase')){
     exact(packet,['phase'],'worker phase');if(packet.phase!=='execution'||phase!=='preparation')throw Error('Unexpected or duplicate worker execution phase');
     phase='execution';arm(deadlineMs,'execution');onExecution?.();return;
    }
    if(packet?.ok===false){exact(packet,['ok','error'],'worker failure');if(typeof packet.error!=='string')throw Error('Invalid worker failure');void finish(Error(packet.error.slice(0,2048)||'Guest job failed'));return;}
    exact(packet,['ok','result'],'worker result');if(packet.ok!==true||phase!=='execution')throw Error('Worker result arrived without a verified execution phase');void finish(null,packet.result);
   }catch(error){void finish(error);}
  });
  worker.once('error',error=>{void finish(error);});worker.once('exit',()=>{if(!done)void finish(Error('Worker exited without an accepted result'));});
 });
}
function cache(result){const prepared=result.internalPrepared;if(!prepared||prepared.metadata?.version!==2||prepared.metadata.validationPolicy!==POLICY)throw Error('Worker did not return the current validated transform cache');return prepared;}
async function writeNew(filename,bytes,signal){if(signal?.aborted)throw Error('Interrupted before writing output');await fs.writeFile(filename,bytes,{flag:'wx',mode:0o600,signal});}
async function createOutput(directory){try{await fs.mkdir(directory,{mode:0o700});}catch(error){if(error.code==='EEXIST')throw Error('Output directory already exists; choose a new directory');throw error;}}
const publicNode=nodeFromResult;
async function saveSequenceWorkspace(directory,{name,digest,moduleBase64,snapshot},signal,file='workspace.forkwake'){
 const workspace={schema:'forkwake.workspace',version:2,module:{name,sha256:digest,dataBase64:moduleBase64},snapshot,settings:{entry:snapshot.entry,args:snapshot.args},branches:[]};
 const encoded=JSON.stringify(workspace,null,2)+'\n';if(Buffer.byteLength(encoded)>WORKSPACE_BYTES)throw Error('Workspace exceeds the 64MiB export limit');
 await writeNew(path.join(directory,file),encoded,signal);
}
// The final report is the publication point. A failed or interrupted write
// can leave supporting files but never a partially written report at this name.
async function publishNew(filename,bytes,signal){
 const temporary=filename+'.'+randomBytes(12).toString('hex')+'.pending';
 const handle=await fs.open(temporary,'wx',0o600);
 try{
  try{await handle.writeFile(bytes);await handle.sync();}finally{await handle.close();}
  if(signal?.aborted)throw Error('Interrupted before publishing output');
  await fs.link(temporary,filename);
 }finally{await fs.unlink(temporary).catch(error=>{if(error.code!=='ENOENT')throw error;});}
}
function encodeReport(value){
 const text=JSON.stringify(value,null,2)+'\n';
 if(Buffer.byteLength(text)>16*1024*1024)throw Error('Sequence report exceeds its 16MiB export limit');
 return text;
}
async function writeJsonNew(filename,value,signal){await writeNew(filename,encodeReport(value),signal);}
async function executeSequence(options,signal){
 let original,bytes,name,script,prior,workspaceSha256;
 if(options.command==='explore-resume'){
  prior=checkSearchWorkspace(JSON.parse((await readBounded(options.checkpoint,96*1024*1024,'Search checkpoint')).toString('utf8')));
  bytes=validateWorkspace(prior.workspace,2);name=prior.workspace.module.name;
  options={...options,settings:searchSettings({...prior.checkpoint.settings,maxJobs:options.maxJobs})};
 }else if(options.command==='continue'||options.command==='compare'){
  const input=await readBounded(options.workspace,WORKSPACE_BYTES,'Workspace');
  workspaceSha256=sha(input);
  try{original=JSON.parse(input.toString('utf8'));}catch{throw Error('Workspace is not valid JSON');}
  bytes=validateWorkspace(original,2);name=original.module.name;
 }else if(options.script){
  const sourceBytes=await readBounded(options.script,SCRIPT_BYTES,'JavaScript source');let source;
  try{source=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(sourceBytes);}catch{throw Error('JavaScript source must be valid UTF-8');}
  const loaded=await loadScriptModule(source,{name:path.basename(options.script),origin:options.origin??false});bytes=Buffer.from(loaded.bytes);name=loaded.name;script={sourceSha256:loaded.sourceSha256,sourceBytes:loaded.sourceBytes,originTracing:loaded.script.originTracing};
  if(bytes.length>MODULE_BYTES||sha(bytes)!==loaded.sha256)throw Error('Script module identity or byte limit is invalid');
 }else{bytes=await readBounded(options.module,MODULE_BYTES,'Module');name=path.basename(options.module);if(name.length>256)throw Error('Module name is too long');}
 if(['explore','explore-resume'].includes(options.command)){
  await createOutput(options.out);
  const result=await searchWorkspace({bytes,name,input:options.input,settings:options.settings,prior,signal,onCapture:workspace=>writeNew(path.join(options.out,'workspace.forkwake'),JSON.stringify(workspace,null,2)+'\n')});
  const scriptInfo=scriptModuleInfo(bytes);
  const execution={prefixIndependentlyReexecutedForImport:!!prior,importReexecutedDecisions:prior?.workspace.snapshot.decisions.length??0,branchPrefixReexecuted:false,preparationDeadlineMs:PREPARATION_DEADLINE_MS,workerDeadlineMs:DEADLINE_MS,transformPolicy:POLICY,...(scriptInfo?{script:{sourceSha256:scriptInfo.sourceSha256,sourceBytes:scriptInfo.sourceBytes,originTracing:scriptInfo.originTracing}}:{})};
  // Search pause is intentionally exportable after the active worker has stopped.
  await writeJsonNew(path.join(options.out,'nodes.json'),{schema:'forkwake.sequence-nodes',version:1,module:{name,sha256:sha(bytes)},execution,nodes:result.nodes});
  await writeJsonNew(path.join(options.out,'search.json'),{schema:'forkwake.sequence-search',version:1,module:{name,sha256:sha(bytes)},execution,search:result.search,actual:result.actual,...(result.search.witnessNodeId?{witness:result.nodes.find(n=>n.nodeId===result.search.witnessNodeId)}:{})});
  await publishNew(path.join(options.out,'search.forkwake'),encodeSearchWorkspace(result.checkpoint));
  return {directory:options.out,checkpoint:'search.forkwake',search:'search.json',nodes:'nodes.json',workspace:'workspace.forkwake',...Object.fromEntries(['state','matched','minimalWithinBounds','witnessResponses','witnessCost','executed','totalExecuted'].filter(k=>Object.hasOwn(result.search,k)).map(k=>[k,result.search[k]]))};
 }
 const digest=sha(bytes),moduleBase64=bytes.toString('base64'),snapshotKey=randomBytes(32).toString('hex');
 await createOutput(options.out);let complete=false;
 try{
  const prepareDeadlineMs=options.prepareDeadlineMs??PREPARATION_DEADLINE_MS;
  const captured=await executeJob(original?{operation:'sequence-import',moduleBase64,snapshot:original.snapshot}:{operation:'sequence-capture',moduleBase64,entry:'run',args:[options.input]},{snapshotKey,signal,prepareDeadlineMs,deadlineMs:DEADLINE_MS});
  const prepared=cache(captured),root=publicNode(captured,{nodeId:'n0'},digest,bytes),execution={prefixIndependentlyReexecutedForImport:original!==undefined,importReexecutedDecisions:captured.summary.importReexecutedDecisions??0,branchPrefixReexecuted:false,preparationDeadlineMs:prepareDeadlineMs,workerDeadlineMs:DEADLINE_MS,transformPolicy:POLICY,...(script?{script}:{})};
  original=undefined;
  if(options.command==='capture'){
   await saveSequenceWorkspace(options.out,{name,digest,moduleBase64,snapshot:captured.snapshot},signal);
   await writeJsonNew(path.join(options.out,'nodes.json'),{schema:'forkwake.sequence-nodes',version:1,module:{name,sha256:digest},execution,nodes:[root]},signal);
   complete=true;return {directory:options.out,status:'captured',workspace:'workspace.forkwake',nodes:'nodes.json',...(root.report?{report:root.report}:{})};
  }
  const run=await walkReplies({
   root,snapshot:captured.snapshot,left:options.responses??options.left,right:options.right,
   advance:async(snapshot,edge)=>{
    const result=await executeJob({operation:'sequence-advance',moduleBase64,snapshot,response:edge.response},
      {snapshotKey,trustedPrepared:prepared,signal,prepareDeadlineMs,deadlineMs:DEADLINE_MS});
    return {node:publicNode(result,edge,digest,bytes),snapshot:result.snapshot};
   }
  });
  if(options.command==='compare'){
   const outcome=comparison(run);
   const info=scriptModuleInfo(bytes);
   if(info)execution.script={sourceSha256:info.sourceSha256,sourceBytes:info.sourceBytes,originTracing:info.originTracing};
   const report=encodeReport({
    schema:'forkwake.sequence-comparison',version:1,module:{name,sha256:digest},workspaceSha256,
    execution:{...execution,workspaceImports:1},...outcome,nodes:run.nodes,
    scope:'One verified import. Common replies run once. Return and emitted text comparisons concern these paths only.'
   });
   for(const end of new Set([run.left,run.right])){
    if(end.snapshot)await saveSequenceWorkspace(options.out,
      {name,digest,moduleBase64,snapshot:end.snapshot},signal,end.node.nodeId+'.forkwake');
   }
   await publishNew(path.join(options.out,'comparison.json'),report,signal);
   complete=true;
   return {directory:options.out,comparison:'comparison.json',workspaceSha256,workspaceImports:1,
    importReexecutedDecisions:execution.importReexecutedDecisions,...outcome};
  }
  if(options.command==='continue'){
   const steps=run.nodes.slice(1),current=run.left.snapshot,final=run.left.node;
   if(current)await saveSequenceWorkspace(options.out,{name,digest,moduleBase64,snapshot:current},signal);
   await writeJsonNew(path.join(options.out,'outcomes.json'),{schema:'forkwake.sequence-outcomes',version:1,operation:'continue',module:{name,sha256:digest},execution,imported:root,providedResponses:options.responses,steps,final,scope:'Actual resumed sequence. Deep import independently validates earlier declared decisions; only subsequent decisions resume without prefix replay.'},signal);
   complete=true;return {directory:options.out,status:final.status,outcomes:'outcomes.json',...(current?{workspace:'workspace.forkwake'}:{}),consumedResponses:steps.length,importReexecutedDecisions:execution.importReexecutedDecisions};
  }
 }finally{if(!complete){try{await fs.rmdir(options.out);}catch{/* Keep partial owned exports for inspection and portable recovery. */}}}
}
async function execute(options,signal){
 let original,bytes,name;
 if(options.command==='resume'){const text=await readBounded(options.workspace,WORKSPACE_BYTES,'Workspace');try{original=JSON.parse(text.toString('utf8'));}catch{throw Error('Workspace is not valid JSON');}bytes=validateWorkspace(original);name=original.module.name;}
 else{const source=options.command==='demo'?fileURLToPath(new URL('examples/sqlite/workflow.raw.wasm',ROOT)):options.module;bytes=await readBounded(source,MODULE_BYTES,'Module');name=options.command==='demo'?'SQLite3.54: live transaction and SQL callback':path.basename(source);if(name.length>256)throw Error('Module name is too long');}
 const digest=sha(bytes),moduleBase64=bytes.toString('base64'),snapshotKey=randomBytes(32).toString('hex');
 try{await fs.mkdir(options.out,{mode:0o700});}catch(error){if(error.code==='EEXIST')throw Error('Output directory already exists; choose a new directory');throw error;}
 let complete=false;
 try{
  const request=original?{operation:'import',moduleBase64,snapshot:original.snapshot}:{operation:'capture',moduleBase64,entry:'run',args:[options.input]};
  const captured=await workerJob(request,{snapshotKey,signal}),prepared=cache(captured),branches=[],outcomes=[];
  for(let index=0;index<options.responses.length;index++){
   const response=options.responses[index],label=options.command==='demo'?['Approved','Declined','Timeout'][index]:`Response ${response}`;
   const result=await workerJob({operation:'fork',moduleBase64,snapshot:captured.snapshot,response},{snapshotKey,trustedPrepared:prepared,signal});
   const report=reportFromMemory(digest,result.finalMemoryBase64),record={label,response,summary:result.summary,...(report?{report}:{})};
   if(options.memory){const memory=decode(result.finalMemoryBase64,MEMORY_BYTES,'final memory');const filename=`final-memory-${String(index+1).padStart(2,'0')}.bin`;await writeNew(path.join(options.out,filename),memory,signal);record.memoryFile=filename;}
   branches.push({label,response});outcomes.push(record);
  }
  const workspace={schema:'forkwake.workspace',version:1,module:{name,sha256:digest,dataBase64:moduleBase64},snapshot:captured.snapshot,settings:{entry:captured.snapshot.entry,args:captured.snapshot.args},branches};
  const encoded=JSON.stringify(workspace,null,2)+'\n';if(Buffer.byteLength(encoded)>WORKSPACE_BYTES)throw Error('Workspace exceeds the 64MiB export limit');
  const summary={schema:'forkwake.outcomes',version:1,operation:options.command,module:{name,sha256:digest},capture:captured.summary,
   execution:{prefixIndependentlyReexecutedForImport:original!==undefined,branchPrefixReexecuted:false,preparationDeadlineMs:PREPARATION_DEADLINE_MS,workerDeadlineMs:DEADLINE_MS,transformPolicy:POLICY},branches:outcomes,
   scope:'One owned pending cut. Portable resume independently recaptures once; sibling branches restore that validated continuation.'};
  const reportBytes=JSON.stringify(summary,null,2)+'\n';if(Buffer.byteLength(reportBytes)>16*1024*1024)throw Error('Outcome summaries exceed their export limit');
  await writeNew(path.join(options.out,'workspace.forkwake'),encoded,signal);await writeNew(path.join(options.out,'outcomes.json'),reportBytes,signal);complete=true;
  return {directory:options.out,workspace:'workspace.forkwake',outcomes:'outcomes.json',branches:branches.length,importReexecutedPrefix:original!==undefined};
 }finally{if(!complete){try{await fs.rmdir(options.out);}catch{/* Retain any partial owned output files for inspection. */}}}
}
export async function main(argv=process.argv.slice(2)){
 const options=parseArgs(argv);if(options.command==='help'){console.log(help+sequenceHelp+scriptHelp);return;}
 const controller=new AbortController();let interrupted;
 const stop=signal=>{interrupted=signal;controller.abort();};const onInt=()=>stop('SIGINT'),onTerm=()=>stop('SIGTERM');
 process.once('SIGINT',onInt);process.once('SIGTERM',onTerm);
 try{
  if(options.command==='serve'){
   const {createServer}=await import('./server.mjs');const app=await createServer({port:options.port});console.log('Open '+app.origin);
   try{if(!controller.signal.aborted)await new Promise(resolve=>controller.signal.addEventListener('abort',resolve,{once:true}));}finally{await app.close();}
  }else{const result=await (['explore','explore-resume','continue','compare','capture'].includes(options.command)?executeSequence(options,controller.signal):execute(options,controller.signal));console.log(JSON.stringify(result));}
 }catch(error){if(interrupted)process.exitCode=interrupted==='SIGINT'?130:143;throw error;}
 finally{process.removeListener('SIGINT',onInt);process.removeListener('SIGTERM',onTerm);if(interrupted&&!process.exitCode)process.exitCode=interrupted==='SIGINT'?130:143;}
}
// npm bin links leave argv[1] as the symlink while Node resolves this module.
// Compare real files, and keep imports inert when argv names another entry.
let directEntry=false;
if(process.argv[1]){
 try{const [entry,moduleFile]=await Promise.all([fs.realpath(process.argv[1]),fs.realpath(fileURLToPath(import.meta.url))]);directEntry=entry===moduleFile;}catch{/* A missing argv path is not this executable. */}
}
if(directEntry)main().catch(error=>{console.error('Forkwake: '+error.message);process.exitCode ||= 1;});
