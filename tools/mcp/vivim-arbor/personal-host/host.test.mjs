import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {createControlJournal} from '../../../../apps/vivim-host/control/journal.mjs';
import {createPersonalControl} from './host.mjs';
function setup(t){
 const root=mkdtempSync(path.join(tmpdir(),'arbor-personal-'));
 t.after(()=>rmSync(root,{recursive:true,force:true}));
 const journal=createControlJournal({dataRoot:root});
 let calls=0,clock=0,revision=1,fail=false;
 const port={prepare:()=>({configSha:'test',revision}),read:async()=>({ok:true}),start:async(_a,_b,id)=>{calls++;if(fail)throw Error('test');return {sessionId:id};},mutate:async()=>{calls++;return {ok:true};}};
 const make=()=>createPersonalControl({journal,session:port,file:port,now:()=>clock});
 return {make,count:()=>calls,advance:()=>{clock+=60001;},change:()=>{revision++;},fail:()=>{fail=true;}};
}
const start={actionId:'workstation.session.start',args:{recipe:'test'}};
const binding=p=>({planId:p.planId,planDigest:p.planDigest});
test('read and exact action validation',async t=>{
 const c=setup(t).make();
 assert.equal((await c.plan({actionId:'workstation.directory.list',args:{root_id:'scratch',path:'.'}})).effect,'read');
 await assert.rejects(c.plan({actionId:'browser.start',args:{}}));
 await assert.rejects(c.plan({actionId:start.actionId,args:{recipe:'test',extra:'denied'}}));
});
test('journal and duplicate execution only once',async t=>{
 const f=setup(t),c=f.make(),p=await c.plan(start);
 const [a,b]=await Promise.allSettled([c.execute(binding(p)),c.execute(binding(p))]);
 assert.equal(f.count(),1);assert.ok([a,b].some(x=>x.status==='fulfilled'&&x.value.status==='applied'));
 assert.equal((await c.execute(binding(p))).result.sessionId,p.planId);
 assert.equal(f.count(),1);
 assert.equal((await f.make().execute(binding(p))).status,'applied');
});
test('stale binding, expired plan and restart fence',async t=>{
 const f=setup(t),c=f.make(),p=await c.plan(start);
 f.change();await assert.rejects(c.execute(binding(p)),/BINDING_STALE/);
 const q=await c.plan(start);await assert.rejects(f.make().execute(binding(q)),/PLAN_STALE/);
 f.advance();await assert.rejects(c.execute(binding(q)),/PLAN_STALE/);
 assert.equal(f.count(),0);
});
test('ambiguous native result is never replayed',async t=>{
 const f=setup(t),c=f.make(),p=await c.plan(start);f.fail();
 assert.equal((await c.execute(binding(p))).status,'uncertain');
 assert.equal((await c.execute(binding(p))).status,'uncertain');
 assert.equal(f.count(),1);
});
