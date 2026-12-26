import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname, basename, resolve } from 'node:path';
import { activity, trends, watchSessions } from '../memory-trends.js';

const hour=3600000, start=Math.floor(Date.now()/hour)*hour;
const sample=(at,heapMiB=100,extra={})=>({at,heapMiB,pid:99,startedAt:start,limitMiB:1000,
  pending:0,reads:0,externalMiB:50,rssMiB:heapMiB+200,...extra});
async function fixture(t) {
  const dir=await mkdtemp(join(tmpdir(),'dsh-trends-'));
  t.after(async()=>{
    assert.equal(dirname(resolve(dir)),resolve(tmpdir()));
    assert.match(basename(dir),/^dsh-trends-[\w-]{6}$/);
    await rm(dir,{recursive:true});
  });
  const file=at=>join(dir,'minutes',`${at}.json`);
  const rows=async (at=start)=>JSON.parse(await readFile(file(at),'utf8'));
  const trace=activity();
  return {dir,trace,rows,file,archive:trends(dir,trace)};
}

test('minute data preserves an incident, not bodies, and merges restarts without double-counting',async t=>{
  const {dir,trace,archive,rows,file}=await fixture(t);
  for (let i=0;i<7;i++) archive.add(sample(start+i*1000,100,{reads:i}));
  const end=trace.begin('decode','private-session-id',true,12345);
  archive.add(sample(start+7000,900,{reads:7,pending:2,secret:'private'})); end();
  for(let i=8;i<20;i++) archive.add(sample(start+i*1000,123,{reads:7}));
  await archive.flush();
  const [first]=await rows();
  assert.equal(first.heapMax,900);assert.equal(first.heapLast,123);assert.equal(first.samples,20);
  assert.equal(first.pendingMax,2);assert.equal(first.incident.length,10);
  assert.equal(first.operations[0].kind,'decode');assert.equal(first.operations[0].size,12345);
  assert.match(first.operations[0].tag,/^[0-9a-f]{12}$/);
  assert.ok(!JSON.stringify(first).includes('private'));
  first.operations.push({kind:'tool',tag:'private'});first.secret='private';
  await writeFile(file(start),JSON.stringify([first]));
  const restart=trends(dir,trace);
  restart.add(sample(start+25000,50,{pid:101,reads:1}));
  restart.add(sample(start+61000,200,{pid:101,reads:3}));
  await restart.flush();
  const [old,next]=await rows();
  assert.equal(old.heapMin,50); assert.equal(old.heapMax,900);assert.equal(old.pid,99);
  assert.equal(old.reads,8);assert.equal(next.reads,2);assert.equal(next.pid,101);
  assert.ok(!JSON.stringify(old).includes('private'));assert.equal(restart.faults,0);
});

test('search counters survive old archives and accumulate only observation deltas',async t=>{
  const {archive,trace,dir,rows,file}=await fixture(t);
  archive.add(sample(start));await archive.flush();
  const [legacy]=await rows();delete legacy.eventSearches;legacy.searchMs='private';
  await writeFile(file(start),JSON.stringify([legacy]));
  const updated=trends(dir,trace);
  const done=trace.begin('search','private-id');
  updated.add(sample(start+5000,110,{eventSearches:2,searchMs:10,repeatReads:1,eventRepeats:1}));done();
  updated.add(sample(start+60000,115,{eventSearches:3,searchMs:25,repeatReads:1,eventRepeats:1}));
  await updated.flush();const [first,last]=await rows();
  assert.deepEqual([first.eventSearches,first.searchMs,first.eventRepeats],[2,10,1]);
  assert.deepEqual([last.eventSearches,last.searchMs,last.repeatReads],[1,15,0]);
  assert.equal(first.operations[0].kind,'search');assert.doesNotMatch(JSON.stringify(first),/private/);
});

test('rotation retains the rolling seven-day window, discards expired owned buckets only',async t=>{
  const {dir,archive,rows,file}=await fixture(t);
  const folder=join(dir,'minutes');await mkdir(folder);
  for(const offset of [168,169]) await writeFile(file(start-hour*offset),'[]');
  await writeFile(join(folder,'untouched.txt'),'x');
  await writeFile(file(start),'{');
  for(let i=0;i<60;i++)archive.add(sample(start+i*60000,200+i));
  await archive.flush();
  assert.equal((await rows()).length,60);
  assert.deepEqual(await rows(start-hour*168),[]);
  await assert.rejects(rows(start-hour*169),{code:'ENOENT'});
  archive.add(sample(start+hour,810)); await archive.flush();
  assert.equal((await rows(start+hour))[0].heapMax,810);
  assert.deepEqual((await readdir(folder)).sort(),[`${start}.json`,`${start+hour}.json`,'untouched.txt']);
});

test('disk errors remain local; diagnostic observers preserve arguments, failure and result',async t=>{
  const {dir,archive,trace}=await fixture(t);
  await writeFile(join(dir,'minutes'),'blocked');
  archive.add(sample(start));await archive.flush();assert.equal(archive.faults,1);
  const listeners={};watchSessions({on:(k,f)=>{listeners[k]=f;}},trace);
  const session={header:{id:'private',origin:'subagent'}};
  const event=type=>listeners['session/event'](session,{type});
  event('step/start');event('compaction/start');
  const value={body:'private'};
  assert.equal(await listeners['agent/pre-step']({agent:{session}},()=>value),value);
  await assert.rejects(listeners['agent/request']({agent:{session}},()=>{throw Error('expected');}), /expected/);
  event('turn/end');
  const records=trace.snapshot(Date.now());
  assert.deepEqual(records.map(r=>r.kind),['prepare','request','step','compact']);
  assert.ok(records.every(r=>r.end && r.child===1));
  assert.ok(!JSON.stringify(records).includes('private'));
});

test('an unreadable existing bucket is never replaced; retry merges after a read failure',async t=>{
  const {archive,dir,rows,file}=await fixture(t);
  archive.add(sample(start,123));await archive.flush();
  const old=await readFile(file(start),'utf8');
  await writeFile(file(start),' '.repeat(256*1024+1));
  const restarted=trends(dir,activity());
  restarted.add(sample(start+60000,456));await restarted.flush();
  assert.ok(restarted.faults>=1);assert.equal((await readFile(file(start))).length,256*1024+1);
  await writeFile(file(start),old);await restarted.flush();
  assert.deepEqual((await rows()).map(r=>r.heapMax),[123,456]);
});
