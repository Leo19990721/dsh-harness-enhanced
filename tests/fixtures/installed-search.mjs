// Run in the installed Desktop runtime (ELECTRON_RUN_AS_NODE=1). Synthetic
// logs, in-memory native SQLite, no production session handles or profile.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { join, dirname, basename, resolve } from 'node:path';
import { mkdtemp, rm, writeFile, mkdir, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { randomBytes, randomUUID } from 'node:crypto';
import { install } from '../../history-memory-host.js';
import { activity } from '../../memory-trends.js';

const load = createRequire(join(process.env.DSH_INSTALL_DIR,'package.json'));
const native = n => load('@deepseek-ai/'+n);
const root = await mkdtemp(join(tmpdir(),'dsh-scoped-'));
const make = () => native('dsh-session').buildSessionHeader('session-'+randomUUID(),{cwd:root});
const [a,b,c,d] = [make(),make(),make(),make()];
const messages = (header, text='needle', count=4) => Array.from({length:count},(_,seq)=>({
  type:'user/message',seq,time:header.createdAt+seq,surfaceOp:'append',
  data:{id:randomUUID(),role:'user',source:{kind:'human'},content:[{type:'text',text:`${text} 文本 🧭 ${seq}`}]} }));
const log = new Map([a,b,c,d].map(h=>[h.id,messages(h)]));
const req = (h,opts={}) => ({sessionId:h.id,query:'needle',limit:2,...opts});
const compare = ({nextCursor,...p}) => ({...p,more:!!nextCursor});
const contexts=[];
async function setup(optimized) {
  const ctx=new (native('cordis').Context)(); contexts.push(ctx);
  for (const n of ['dsh-session-store','dsh-session-persistence-jsonl','dsh-session-data-persisted','dsh-session-projection','dsh-session-query-sqlite']) {
    const mod=native(n);
    await ctx.plugin(mod.default??mod,n.endsWith('sqlite')?{path:':memory:',openAt:'never'}:n.endsWith('jsonl')?{root,compression:'zstd'}:undefined);
  }
  const child=ctx.isolate('sessionQuery'),sql=native('dsh-session-query-sqlite').default;
  const activate=()=>child.plugin(sql,{path:':memory:',openAt:'first-search'});
  const fiber=await activate();
  const query=child.get('sessionQuery'), storage=ctx.get('sessionPersistence');
  const opens=[], snapshots=[];
  const open=storage.open;
  Object.defineProperty(storage,'open',{configurable:true,writable:true,value:async function(id,...args){opens.push(id);return open.call(this,id,...args);}});
  function attach(h) {
    ctx.sessions.store.set(h.id,{session:{id:h.id,header:h,inheritedEventCount:0,get seq(){return log.get(h.id).length;},
      snapshotEvents(){snapshots.push(h.id);return log.get(h.id).slice();}}});
  }
  attach(a); attach(d);
  let guard;
  if(optimized) await ctx.plugin({name:'search-scope-test',apply(scope){
    scope.inject(['sessionPersistence','sessionQuery'], local=>{
      guard=install(local.get('sessionPersistence'),local.get('sessionQuery'),undefined,{trace:activity()},local);
      local.effect(()=>guard.stop);
    });
  }});
  await assert.rejects(ctx.sessionQuery.searchEvents({get sessionId(){throw Error('disabled');}}),{code:'SESSION_QUERY_SEARCH_DISABLED'});
  if (optimized) assert.equal(guard.sample().searchScoped,1);
  return {ctx,query,storage,guard,opens,snapshots,attach,child,activate,fiber};
}
async function save(storage,h) {
  const path=storage.locate(h).path;
  assert.ok(resolve(path).startsWith(resolve(root)+ (process.platform==='win32'?'\\':'/')));
  await mkdir(dirname(path),{recursive:true});
  const raw=await storage.encodeMaterialization(h,0,log.get(h.id));
  await writeFile(path,raw); return path;
}
try {
  const base=await setup(false), test=await setup(true);
  log.get(b.id).push({type:'session/title',seq:4,time:b.createdAt+4,data:{title:randomBytes(2300000).toString('base64'),source:{kind:'user'},messageSeqs:[]}});
  const pathB=await save(base.storage,b);await save(base.storage,c);
  const search=async (env,h,opts)=>env.query.searchEvents(req(h,opts));
  const now=performance.now(); const expected=await search(base,a);
  const nativeMs=Math.round(performance.now()-now);
  const t=performance.now();const first=await search(test,a);
  const scopedMs=Math.round(performance.now()-t);
  assert.deepEqual(compare(first),compare(expected));assert.equal(first.items.length,2);
  assert.ok(first.nextCursor && expected.nextCursor);
  assert.deepEqual(test.opens,[]); assert.deepEqual(test.snapshots,[a.id]);
  assert.equal(test.guard.sample().scopedSearches,1);
  assert.equal(base.opens.length,2);assert.equal(base.snapshots.length,2);
  console.log({nativeMs,scopedMs,nativeOpens:base.opens.length,scopedOpens:test.opens.length});
  const tools=new Map();
  const toolContext={systemPrompt:{section(){},getSectionOrder(){return 0;}},
    tools:{register(t){tools.set(t.name,t);}},agents:{turnBoundaryOf:()=>({lastStepStartSeq:2})},
    get sessionQuery(){return test.child.get('sessionQuery');}};
  native('dsh-tool-session-query').apply(toolContext,{});
  const execute=tools.get('session_event_search').execute;
  const exec={agent:{session:test.ctx.sessions.get(a.id)},signal:new AbortController().signal};
  const output=await execute({query:'needle'},exec);
  assert.match(JSON.stringify(output),/seq 1/);assert.doesNotMatch(JSON.stringify(output),/seq [23]/);
  await assert.rejects(execute({query:'needle',session_id:b.id},{...exec,agent:{session:{id:'foreign',header:{cwd:root+'-other'}}}}),
    {code:'SESSION_QUERY_TOOL_UNAUTHORIZED'});
  assert.deepEqual(test.opens,[]);
  assert.deepEqual(compare(await search(test,a,{cursor:first.nextCursor})),compare(await search(base,a,{cursor:expected.nextCursor})));
  for (const filters of [[{kind:'seq',from:1,to:2}],[{kind:'type',values:['user/message']},{kind:'surface',values:['current']}],
      [{kind:'time',from:a.createdAt+2}],[{kind:'surface',values:['log-only']}]]) {
    const opts={filters,query:'文本'};
    assert.deepEqual(compare(await search(test,a,opts)),compare(await search(base,a,opts)));
  }
  const second=await search(test,b);assert.deepEqual(compare(second),compare(await search(base,b)));
  assert.deepEqual(test.opens,[b.id]);assert.equal(test.guard.sample().eventReads,1);
  await search(test,b);assert.equal(test.guard.sample().indexReuses,1);assert.equal(test.opens.length,1);
  const global={query:'needle',limit:50};
  const all=await base.query.searchSessions(global);
  assert.deepEqual(await test.query.searchSessions(global),all);assert.equal(all.items.length,4);
  const before=test.opens.length;
  log.get(a.id).push({...messages(a,'fresh')[0],seq:4});
  const concurrent=await Promise.all([search(test,a,{query:'fresh'}),search(test,c),test.query.searchSessions(global),search(test,b)]);
  assert.deepEqual(concurrent[2],all);
  for(const [i,target] of [[0,a],[1,c],[3,b]]) {
    assert.equal(concurrent[i].session.id,target.id);
    assert.equal(concurrent[i].items.length,i===0?1:2);
    assert.ok(concurrent[i].items.every(hit=>hit.sessionId===target.id));
  }
  assert.equal(test.opens.length,before);assert.deepEqual(await test.query.searchSessions(global),all);
  assert.equal((await search(test,b,{cursor:second.nextCursor})).items.length,2);
  await assert.rejects(search(test,c,{cursor:second.nextCursor}),{code:'SESSION_QUERY_INVALID_CURSOR'});
  await assert.rejects(search(test,a,{cursor:first.nextCursor}),{code:'SESSION_QUERY_STALE_CURSOR'});
  await assert.rejects(test.query.searchEvents(req(b),{signal:AbortSignal.abort()}),{code:'SESSION_QUERY_ABORTED'});
  log.set(b.id,messages(b,'changed',3));await save(base.storage,b);
  await assert.rejects(search(test,b,{cursor:second.nextCursor}),{code:'SESSION_QUERY_STALE_CURSOR'});
  assert.equal((await search(test,b)).items.length,0);
  assert.equal((await search(test,b,{query:'changed'})).items.length,2);
  await unlink(pathB);await assert.rejects(search(test,b),{code:'SESSION_QUERY_SESSION_NOT_FOUND'});
  test.ctx.sessions.store.delete(d.id);await assert.rejects(search(test,d),{code:'SESSION_QUERY_SESSION_NOT_FOUND'});
  assert.deepEqual((await test.query.searchSessions(global)).items.map(h=>h.header.id).sort(),[a.id,c.id].sort());
  // An observation started under an old provider must not publish after rebind.
  const binding=test.query._persistenceBinding;
  const list=test.storage.list;
  for (const mode of ['failed','cancel','success']) {
    const controller=new AbortController();
    Object.defineProperty(test.storage,'list',{configurable:true,writable:true,value:async function(...args){
      delete test.storage.list;
      test.query._persistenceBinding={identity:Symbol(),service:binding.service};
      if(mode==='cancel') controller.abort();
      if(mode!=='success') throw Error('disposed provider');
      return list.apply(this,args);
    }});
    const scopedBefore=test.guard.sample().scopedSearches;
    const result=test.query.searchEvents(req(a),{signal:controller.signal});
    if (mode==='cancel') await assert.rejects(result,{code:'SESSION_QUERY_ABORTED'});
    else {
      assert.equal((await result).items.length,2);
      assert.equal(test.query._lastPersistenceIdentity,test.query._persistenceBinding.identity);
    }
    assert.equal(test.guard.sample().scopedSearches,scopedBefore);
    await test.query.searchSessions(global);
  }
  assert.ok(!JSON.stringify(test.guard.sample()).includes(a.id));
  await test.fiber.dispose();assert.equal(test.guard.sample().searchScoped,0);
  assert.ok(!Object.hasOwn(test.query,'_observeStable')&&!Object.hasOwn(test.query,'searchEvents'));
  await test.activate();test.query=test.child.get('sessionQuery');
  assert.equal(test.guard.sample().searchScoped,1);assert.equal(test.guard.sample().searchHookErrors,0);
  const openCount=test.opens.length;await search(test,a);assert.equal(test.opens.length,openCount);
  test.guard.stop();assert.ok(!Object.hasOwn(test.query,'_observeStable')&&!Object.hasOwn(test.query,'searchEvents'));
  await search(test,a);
  console.log('PASS native event results, mixed search, pagination, cancellation, update, deletion, unload');
} finally {
  for (const ctx of contexts) {ctx.sessions.store.clear();await ctx.fiber.dispose();}
  assert.equal(dirname(resolve(root)),resolve(tmpdir()));assert.match(basename(root),/^dsh-scoped-[\w-]{6}$/);
  await rm(root,{recursive:true});
}
