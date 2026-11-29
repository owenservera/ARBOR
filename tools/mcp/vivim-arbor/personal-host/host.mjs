// Personal ARBOR Host R001: a loopback-only workstation control slice.
// Reuse the existing native worker ports, owner credential and effect journal.
// No dependency on a running VIVIM Host, Studio, UI or product graph.
import http from 'node:http';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {createHash,randomBytes} from 'node:crypto';
import {createControlJournal,newPlanId} from '../../../../apps/vivim-host/control/journal.mjs';
import {loadOwnerToken,verifyOwnerToken} from '../../../../apps/vivim-host/bootstrap/owner-auth.mjs';
import {createWorkstationSessionPort} from '../../../../apps/vivim-host/control/workstation-session-port.mjs';
import {createWorkstationFilePort} from '../../../../apps/vivim-host/control/workstation-file-port.mjs';

const S='workstation.session.', F='workstation.file.', D='workstation.directory.';
const actions=new Map([
 [S+'start',['recipe']], [S+'terminal_start',['request']],
 [S+'status',['session_id']], [S+'output',['session_id','stdout_cursor','stderr_cursor']],
 [S+'input',['session_id','input']], [S+'cancel',['session_id']],
 [F+'read',['root_id','path']], [F+'inspect',['root_id','path']],
 ['workstation.development.file.read',['root_id','path']],
 ['workstation.files.read',['root_id','path','paths_json']],
 ['workstation.files.search_selected',['root_id','path','paths_json','literal']],
 [D+'list',['root_id','path']], [D+'create',['root_id','path']],
 [F+'write',['root_id','path','expected_digest','content']],
 [F+'edit',['root_id','path','expected_digest','old_text','new_text']]
]);
const reads=new Set([S+'status',S+'output',F+'read',F+'inspect','workstation.development.file.read','workstation.files.read','workstation.files.search_selected',D+'list']);
const stable=x=>Array.isArray(x)?x.map(stable):x&&typeof x==='object'?Object.fromEntries(Object.keys(x).sort().map(k=>[k,stable(x[k])])):x;
const digest=x=>createHash('sha256').update(JSON.stringify(stable(x))).digest('hex');
const valid=(x,fields)=>x&&typeof x==='object'&&!Array.isArray(x)&&Object.keys(x).length===fields.length&&fields.every(k=>Object.hasOwn(x,k));
const check=(ok,code)=>{if(!ok)throw new Error(code);};
const iso=()=>new Date().toISOString();
export function createPersonalControl({journal,session,file,now=Date.now}){
 const generation=randomBytes(16).toString('hex');
 const port=a=>a.startsWith(S)?session:file;
 async function plan(body){
  check(valid(body,['actionId','args'])&&actions.has(body.actionId),'ACTION_DENIED');
  const {actionId,args}=body;
  check(valid(args,actions.get(actionId))&&Object.values(args).every(v=>typeof v==='string'),'ARGS_DENIED');
  if(reads.has(actionId))return {outcome:'done',actionId,args,effect:'read',executionPerformed:true,result:await port(actionId).read(actionId,args)};
  const p={planId:newPlanId(),actionId,args,risk:'R2',source:'desktop',origin:'typed',createdAt:iso(),expiresAt:now()+60000,generation,workstationBinding:port(actionId).prepare(actionId,args)};
  p.planDigest=digest(p);journal.record(p);
  return {...p,outcome:'approval_required'};
 }
 async function execute(body){
  check(valid(body,['planId','planDigest'])&&typeof body.planId==='string'&&/^ctl-[a-f0-9]{16}$/.test(body.planId),'PLAN_DENIED');
  const r=journal.get(body.planId);
  check(r&&r.plan.planDigest===body.planDigest,'PLAN_DENIED');
  if(r.receipt)return r.receipt;
  check(!r.claimed,'EFFECT_UNCERTAIN');
  const p=r.plan,{planDigest,...rest}=p;
  check(p.generation===generation&&p.expiresAt>now()&&digest(rest)===planDigest,'PLAN_STALE');
  const target=port(p.actionId);
  check(digest(target.prepare(p.actionId,p.args))===digest(p.workstationBinding),'BINDING_STALE');
  journal.approve(p.planId,{planDigest,channel:'desktop-owner-token',actor:'desktop-owner',at:iso()});
  check(journal.claim(p.planId),'EFFECT_UNCERTAIN');
  const base={schema:'vivim.control-receipt/1',planId:p.planId,planDigest,actionId:p.actionId,args:p.args,risk:p.risk,source:p.source,origin:p.origin,approvedVia:'desktop-owner-token',at:iso()};
  let result;
  try{
   result=await (p.actionId===S+'start'||p.actionId===S+'terminal_start'?session.start(p.args,p.workstationBinding,p.planId,p.actionId):target.mutate(p.actionId,p.args,p.workstationBinding));
  }catch{
   return journal.finish(p.planId,{...base,status:'uncertain',executionPerformed:false,error:{code:'NATIVE_EFFECT_UNCERTAIN'}});
  }
  return journal.finish(p.planId,{...base,status:'applied',executionPerformed:true,result});
 }
 return {plan,execute,status:id=>journal.get(id)};
}
export function createPersonalHost({dataRoot,listenPort,env=process.env,session,file,journal,token}){
 check(path.isAbsolute(dataRoot)&&Number.isInteger(listenPort)&&listenPort>=1024&&listenPort<=65535,'LOCAL_CONFIG_REQUIRED');
 const ownerEnv=env.SystemRoot?{SystemRoot:env.SystemRoot}:{};
 token??=loadOwnerToken({dataRoot,env:ownerEnv,create:false}).token;
 check(typeof token==='string'&&token.length>=32,'LOCAL_OWNER_ENROLLMENT_REQUIRED');
 session??=createWorkstationSessionPort({env});file??=createWorkstationFilePort({env});
 journal??=createControlJournal({dataRoot});
 const control=createPersonalControl({journal,session,file});
 const origin='http://127.0.0.1:'+listenPort;
 const reply=(res,status,value)=>{res.writeHead(status,{'content-type':'application/json','cache-control':'no-store','x-content-type-options':'nosniff'});res.end(JSON.stringify(value));};
 const server=http.createServer(async(req,res)=>{
  if(req.headers.host!=='127.0.0.1:'+listenPort||req.headers.origin!==origin||!verifyOwnerToken(req.headers.authorization,token))return reply(res,403,{error:'DENIED'});
  try{
   if(req.method==='GET'&&/^\/api\/host\/control\/plans\/ctl-[a-f0-9]{16}$/.test(req.url)){
    const r=control.status(req.url.split('/').at(-1));return reply(res,r?200:404,r??{error:'UNKNOWN'});
   }
   if(req.method!=='POST'||!['/api/host/control/plan','/api/host/control/execute'].includes(req.url)||req.headers['x-vivim-control']!=='1'||req.headers['content-type']!=='application/json')return reply(res,404,{error:'DENIED'});
   let size=0;const chunks=[];
   for await(const chunk of req){size+=chunk.length;if(size>32*1024*1024){req.destroy();return;}chunks.push(chunk);}
   const body=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(chunks)));
   return reply(res,200,await (req.url.endsWith('/plan')?control.plan(body):control.execute(body)));
  }catch{if(!res.headersSent)reply(res,409,{error:'DENIED_OR_UNCERTAIN'});else res.destroy();}
 });
 server.requestTimeout=35000;server.headersTimeout=10000;
 server.once('close',()=>session.close?.());
 return server;
}
if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url)){
 const root=process.env.ARBOR_PERSONAL_DATA_ROOT;
 check(root&&path.isAbsolute(root),'ARBOR_PERSONAL_DATA_ROOT_REQUIRED');
 check(!process.env.VIVIM_HOST_DATA_DIR||path.resolve(root).toLowerCase()!==path.resolve(process.env.VIVIM_HOST_DATA_DIR).toLowerCase(),'PERSONAL_STATE_MUST_BE_DISTINCT');
 const listenPort=Number(process.env.ARBOR_PERSONAL_PORT);
 const server=createPersonalHost({dataRoot:root,listenPort});
 server.listen(listenPort,'127.0.0.1',()=>console.log('ARBOR personal Host listening on loopback'));
 for(const signal of ['SIGINT','SIGTERM'])process.once(signal,()=>server.close());
}
