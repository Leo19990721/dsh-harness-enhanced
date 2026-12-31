import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, writeFile, utimes, rm, readdir, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { constants, zstdCompressSync, zstdDecompressSync } from 'node:zlib';
import { collect, inspectChild, expiryProof, purgeOriginals } from '../subagent-retention.js';

// Earlier Node 24 builds decode just the first Zstd frame. Read each emitted
// frame explicitly in the standalone test double.
function unpack(bytes) {
  const chunks = [];
  while (bytes.length) {
    const {engine,buffer} = zstdDecompressSync(bytes,{info:true});
    if (!engine.bytesWritten) throw Error('empty input frame');
    chunks.push(buffer);
    bytes = bytes.subarray(engine.bytesWritten);
  }
  return Buffer.concat(chunks);
}

const now = Date.now(), day = 86400000, time = now - 40*day;
const text = 'example output\n'.repeat(6000) + 'E:\\exports\\report.xlsx\n';
const event = (type, data) => ({ type, data, time });
const block = value => ({ type: 'text', text: value });
const events = () => [
  event('subagent/descriptor', { mode:'continuable' }),
  event('turn/start', { turn:1 }),
  event('user/message', { source: { kind:'user' }, content:[block('task')] }),
  event('tool/call', { callId:'a', name:'read' }),
  event('tool/result', { message:{ isError:false, toolCallId:'a', content:[block(text),{type:'image',attachment:'file'}] } }),
  event('assistant/message', { message:{ content:[block('final report')] } }),
  event('turn/end', { turn:1, reason:{kind:'completed'} }),
];
const lines = es => es.map((e,seq)=>JSON.stringify({...e,seq}));
const meta = { isSeeded:false };
test('expiration checks every event, native goal changes and exact cutoff', async t => {
  const base = await mkdtemp(join(tmpdir(), 'dsh-expiry-proof-'));
  t.after(() => rm(base, { recursive: true, force: true }));
  const path = join(base, 'session.v4.jsonl.zstd');
  const header = { type: 'session', version: 4, id: randomUUID(), createdAt: time - 1 };
  async function check(extra, suffix = '\n') {
    const body = [JSON.stringify(header), ...lines([...events(), ...extra])].join('\n') + suffix;
    await writeFile(path, zstdCompressSync(body));
    return (await expiryProof(path, header, time + 1, new AbortController().signal)).expired;
  }
  const active = event('goal/change', { operation: 'create', goal: { phase: 'active' } });
  assert.equal(await check([active]), false);
  assert.equal(await check([event('user/message', { source: { kind: 'goal', change: active.data } })]), false);
  assert.equal(await check([active, event('goal/change', { operation: 'complete', goal: { phase: 'complete' } })]), true);
  assert.equal(await check([active, event('goal/change', { operation: 'clear' })]), true);
  assert.equal(await check([{ ...event('session/title', {}), time: time + 1 }, event('session/title', {})]), false);
  await assert.rejects(check([], ''), /incomplete/);
  header.isSeeded = true;
  await assert.rejects(check([]), /incomplete/);
  assert.equal(await check([active, event('session/end-seed', { inherited: true }), ...events()]), true);
  const insert = event('agent/inbox/spliced', { target: 'next-turn', start: 0, inserted: [{ id: 'u', source: { kind: 'user' } }] });
  const claim = event('agent/inbox/spliced', { target: 'next-turn', start: 0, removedCount: 1, inserted: [] });
  const cut = event('session/end-seed', { inherited: true });
  for (const extra of [[insert, cut], [cut, insert, claim], [cut, insert, event('turn/start', { turn: 2 }), claim,
    event('turn/end', { turn: 2, reason: { kind: 'interrupted' } })]]) {
    assert.equal(await check(extra), false);
    assert.equal((await expiryProof(path, header, time + 1, new AbortController().signal)).historical, false);
  }
  assert.equal(await check([cut, insert, claim, event('step/start', {})]), true);
  const folder = await realpath(base), copy = join(folder, header.id + '.jsonl.zstd');
  await writeFile(copy, await readFile(path));
  const purge = stamp => purgeOriginals([folder], header.id, stamp, time + 1, new AbortController().signal);
  await assert.rejects(purge(time - 2), /identity/);
  await purge(header.createdAt);
  assert.deepEqual(await readdir(folder), ['session.v4.jsonl.zstd']);
});
test('only a delivered completed leaf with no pending work can be processed', () => {
  const check = es=>inspectChild(lines(es),meta,time,now,true);
  assert.equal(check(events()).changed,1);
  for(const e of [
    event('job/registered',{jobId:'a'}),event('tool/call',{name:'write',callId:'b'}),
    event('agent/inbox/spliced',{target:'next-turn', start:0,inserted:[{}]}),
    event('subagent/catalog',{}),
  ]) { const es=events(); es.splice(5,0,e); assert.equal(check(es),undefined); }
  for (const kind of ['error','aborted']) {
    const es=events(); es.at(-1).data.reason.kind=kind; assert.equal(check(es),undefined);
  }
  assert.equal(inspectChild(lines(events()),meta,time-1,now,true),undefined);
  assert.equal(inspectChild(lines(events()),meta,undefined,now,true),undefined);
  assert.equal(inspectChild(lines(events()),meta,now-day,now,true),undefined);
});
test('inherited records, deliverables, paths, images and command output survive', () => {
  const es=events();
  const list=lines([...es,event('session/end-seed',{inherited:true}),...es]);
  const before=list.slice();
  assert.equal(inspectChild(list,{isSeeded:true,inheritedEventCount:es.length},time,now,true).changed,1);
  assert.deepEqual(list.slice(0,12),before.slice(0,12));
  assert.deepEqual(list.slice(13),before.slice(13));
  const content=JSON.parse(list[12]).data.message.content;
  assert.ok(content[0].text.includes('E:\\exports\\report.xlsx'));
  assert.equal(content[1].attachment,'file');
  for(const tool of ['write','edit','pwsh','run_code','unknown']){
    const fresh=events(); fresh[3].data.name=tool;
    assert.equal(inspectChild(lines(fresh),meta,time,now,true).changed,0);
  }
});
async function fixture(t) {
  const base=await mkdtemp(join(tmpdir(),'dsh-retention-'));
  t.after(()=>rm(base,{recursive:true,force:true}));
  const root=join(base,'sessions'),dir=join(base,'archive');
  await mkdir(dir);
  const rows=[], recycled=[];
  const store={
    root, list:async()=>rows, acquireLease:async()=>({release:async()=>{}}),
    readZstdPrefix:async b=>{
      const [meta,...events]=unpack(b).toString().trimEnd().split('\n').map(x=>JSON.parse(x));
      delete meta.type; return {meta,events,inheritedEventCount:0};
    },
  };
  const services={ sessionPersistence:store, agents:{get(){}},sessions:{get(){}}, jobs:{list:()=>[]},
    schedule:{catalog:()=>[]},workspaceRegistry:{pinnedSessionIds:[]} };
  const collectNow=opts=>collect({get:k=>services[k],dir,signal:new AbortController().signal,
    now,pause:0,trash:async path=>recycled.push(path),...opts});
  async function save(header,es,age){
    const path=join(root,'project',header.id,'session.v4.jsonl.zstd');
    await mkdir(join(root,'project',header.id),{recursive:true});
    const bytes=zstdCompressSync([JSON.stringify({...header,type:'session'}),...lines(es),''].join('\n'),{params:{[constants.ZSTD_c_compressionLevel]:-100}});
    await writeFile(path,bytes);await utimes(path,new Date(now-day*age),new Date(now-day*age));
    rows.push({header,formatStatus:'current',sizeBytes:bytes.length,location:{kind:'jsonl',path}});
    return {path,bytes};
  }
  const parentId=randomUUID(),id=randomUUID();
  const parent=await save({id:parentId,version:4,createdAt:time,isSeeded:false},[
    event('user/message',{source:{kind:'subagent-settled',senderSessionId:id}})],60);
  const child=await save({id,version:4,isSeeded:false,origin:'subagent',parentSession:parentId,
    delegationDepth:1,createdAt:time},events(),38);
  return {child,parent,collectNow,services,id,recycled,store,rows};
}
test('preview makes no changes, recycle gets the original, second pass is idempotent',async t=>{
  const {parent,child,collectNow,recycled,rows}=await fixture(t);
  assert.equal((await collectNow({preview:true})).summarized,1);
  assert.deepEqual(await readFile(child.path),child.bytes);
  const result=await collectNow();
  assert.equal(result.summarized,1);
  assert.deepEqual(await readFile(parent.path),parent.bytes);
  assert.deepEqual(await readFile(join(recycled[0],(await readdir(recycled[0]))[0])),child.bytes);
  const bytes=await readFile(child.path);
  assert.ok(bytes.length<child.bytes.length);
  rows[1].sizeBytes=bytes.length;
  assert.equal((await collectNow()).rewritten,0);
});
test('office archival remains byte-for-byte lossless beyond thirty days, even after an unmarked preview',async t=>{
  const {child,collectNow,services,store}=await fixture(t);
  services.profileContext={dir:store.root};
  assert.equal((await collectNow({preview:true})).summarized,1);
  await writeFile(join(store.root,'office-profile.json'),'{"office":true}');
  const report=await collectNow();
  assert.equal(report.rewritten,1);
  assert.equal(report.summarized,0);
  assert.equal(report.removedBlocks,0);
  assert.deepEqual(unpack(await readFile(child.path)),unpack(child.bytes));
});
test('seven-day archive is lossless and a failed recycle leaves recoverable originals',async t=>{
  const {child,collectNow}=await fixture(t);
  const age=new Date(now-8*day); await utimes(child.path,age,age);
  const report=await collectNow({trash:async()=>{throw Error('busy')}});
  assert.equal(report.rewritten,1);
  assert.ok(report.recovery);
  assert.equal(report.summarized,0);
  assert.deepEqual(unpack(await readFile(child.path)),unpack(child.bytes));
});
test('a live, pinned, scheduled, recently active or changed child cannot be replaced',async t=>{
  const {child,id,collectNow,services,store}=await fixture(t);
  services.sessions.get=()=>({});
  assert.equal((await collectNow()).rewritten,0);services.sessions.get=()=>undefined;
  services.workspaceRegistry.pinnedSessionIds=[id];
  assert.equal((await collectNow()).rewritten,0);services.workspaceRegistry.pinnedSessionIds=[];
  services.schedule.catalog=()=>[{sessionId:id}];
  assert.equal((await collectNow()).rewritten,0);services.schedule.catalog=()=>[];
  const recent=new Date(now-day); await utimes(child.path,recent,recent);
  assert.equal((await collectNow()).rewritten,0);await utimes(child.path,new Date(time),new Date(time));
  store.acquireLease=async()=>{await writeFile(child.path,'new content');return {release:async()=>{}}};
  assert.equal((await collectNow()).rewritten,0);
  assert.equal(await readFile(child.path,'utf8'),'new content');
});
