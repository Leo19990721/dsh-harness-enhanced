import test from 'node:test';
import assert from 'node:assert/strict';
import { registerForkMemoryHost, registerDelegation, heavy, admission } from '../fork-memory-host.js';

const header = { id: 'child', origin: 'subagent', isSeeded: true, version: 4 };
const options = { inheritedEventCount: 2300, parentSource: { sessionId: 'parent' } };

function fixture() {
  class PersistedSessionDataService {
    assertLive() {}
    createData(meta, args) { return args.run(meta.id); }
  }
  class JsonlSessionPersistence {
    compression = 'zstd';
    generationFormat = { currentVersion: 4 };
    calls = [];
    async encodeMaterialization(meta, count, events) {
      this.calls.push(['header', count, events.length]);
      return Buffer.from([events.length & 255]);
    }
    async encodeEventBatch(events) {
      this.calls.push(['body', events.length]);
      return Buffer.from(events);
    }
  }
  const data = new PersistedSessionDataService();
  const store = new JsonlSessionPersistence();
  function mount() {
    const clean = [];
    registerForkMemoryHost({ inject(keys, apply) {
      apply({ get: k => k === 'sessionData' ? data : store, effect: cb => clean.push(cb()) });
    } });
    return () => clean.reverse().forEach(fn => fn());
  }
  return { data, store, mount };
}

test('a fork encodes every inherited event and the marker in order, then restores native methods', async () => {
  const { data, store, mount } = fixture();
  const before = store.encodeMaterialization;
  const original = data.createData;
  const stop = mount();
  const events = Array.from({ length: 2301 }, (_, i) => i % 251);
  const bytes = await store.encodeMaterialization(header, 2300, events);
  assert.deepEqual(bytes, Buffer.from([0, ...events]));
  assert.deepEqual(store.calls, [['header', 2300, 0], ['body', 1024], ['body', 1024], ['body', 253]]);
  stop();
  assert.equal(store.encodeMaterialization, before);
  assert.equal(data.createData, original);
});

test('regular spawn and short forks proceed during a long copy, and queued forks survive a failure', async () => {
  const { data, mount } = fixture();
  mount();
  const gate = Promise.withResolvers();
  const first = data.createData(header, { ...options, run() { return gate.promise; } });
  const abort = new AbortController();
  const log = [];
  const run = id => log.push(id);
  const cancelled = data.createData(header, { ...options, run, signal: abort.signal });
  const second = data.createData({ ...header, id: 'second' }, { ...options, run });
  abort.abort();
  await data.createData({ origin: 'subagent', id: 'spawn' }, { run });
  await data.createData({ ...header, id: 'short' }, { ...options, inheritedEventCount: 25, run });
  assert.deepEqual(log, ['spawn', 'short']);
  gate.reject(new Error('copy failed'));
  await assert.rejects(first, /copy failed/);
  await assert.rejects(cancelled, { name: 'AbortError' });
  await second;
  assert.deepEqual(log, ['spawn', 'short', 'second']);
});

test('seeded root copies are batched too; fresh sessions and incompatible backends stay native', async () => {
  const { store, mount } = fixture();
  const original = store.encodeMaterialization;
  store.compression = 'none';
  mount();
  assert.equal(store.encodeMaterialization, original);
  store.compression = 'zstd';
  const old = mount(), next = mount();
  old();
  await store.encodeMaterialization({ ...header, origin: undefined }, 2300, Array(2301));
  await store.encodeMaterialization({ ...header, isSeeded: false }, 0, Array(2301));
  assert.deepEqual(store.calls, [['header', 2300, 0], ['body',1024], ['body',1024], ['body',253], ['header',0,2301]]);
  next();
  assert.equal(store.encodeMaterialization, original);
});

test('an encoding failure rejects the whole result', async () => {
  const { store, mount } = fixture();
  mount();
  store.encodeEventBatch = async () => { throw new Error('compression failed'); };
  await assert.rejects(store.encodeMaterialization(header, 2300, Array(2301)), /compression failed/);
});

test('a focused handoff is optional; long history retains both tools', async () => {
  let execute, text, available = true;
  const tools = { registered: () => available };
  registerDelegation({ inject: (_, fn) => fn({ get: key => key === 'tools' ? tools : { context: entry => { text = entry.text; } },
    on: (name,fn)=>{ assert.equal(name,'tools/execute'); execute=fn; } }) });
  const agent = { session: { header: {version:4}, seq: 24000 } };
  assert.match(text({ agent }), /self-contained/);
  assert.match(text({ agent }), /focused handoff.*Use subagent_fork/);
  for (const name of ['subagent_fork','subagent','custom']) {
    const result={}; assert.equal(await execute({agent,name},()=>result),result);
  }
  available = false;
  assert.equal(text({agent}),'');
  assert.equal(await execute({agent,name:'subagent_fork'},()=>42),42);
  agent.session.seq = 5; available = true;
  const routine = text({ agent });
  assert.match(routine, /Default to doing the work yourself.*owner explicitly puts you in charge/);
  assert.doesNotMatch(routine, /while progressing locally/);
  assert.match(routine, /When assigned, stay responsive: understand and relay .*requirements, delegate implementation to the assigned agents, track each deliverable, spot-check results and send rework back/);
  assert.match(routine, /Discussing coordination.*do not assign that role/);
  assert.match(routine, /one writer per target; verify results before delivery.*Skip trivial splits.*cost, capacity and user preferences/);
  assert.match(routine, /named children.*send_message.*Separate root sessions/);
  agent.session.header = header;
  assert.equal(text({ agent }), '');
});

test('fork admission queues before allocation, is cancellable and cannot starve under pressure',async()=>{
  const lane={}, gate=Promise.withResolvers(), order=[];
  let ticks=0;
  const route=admission(lane,()=>true,async()=>{ticks++;});
  const exec={kind:'local',create:{parent:{session:{header}},forkAsOf:100000}};
  const first=route(exec,()=>{order.push(1);return gate.promise;});
  const controller=new AbortController();
  const aborted=assert.rejects(route({...exec,signal:controller.signal},()=>assert.fail()),{name:'AbortError'});
  const second=route(exec,async()=>{order.push(2);await heavy(lane,'encode',()=>true);});
  controller.abort(); await aborted;
  await route({...exec,create:{...exec.create,forkAsOf:undefined}},()=>order.push(0));
  await new Promise(resolve=>setImmediate(resolve));
  assert.deepEqual(order,[0,1]); assert.equal(ticks,32);
  gate.reject(Error('failed')); await assert.rejects(first,/failed/); await second;
  assert.deepEqual(order,[0,1,2]); assert.equal(lane.forkPending,0); assert.equal(lane.forkWaits,2);
  const drop=admission(lane,()=>ticks<67,async()=>{ticks++;});
  await drop(exec,()=>order.push(3)); assert.equal(ticks,67);
  const short={...exec,create:{...exec.create,forkAsOf:15}};
  assert.equal(drop(short,()=>4),4);
});

test('large reads and snapshot encoding share one lane even across failures', async () => {
  const { store, mount } = fixture(); const stop = mount();
  const gate = Promise.withResolvers();
  const active = heavy(store, 'decode', () => gate.promise);
  const encoding = store.encodeMaterialization(header, 2300, Array(2301));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(store.calls.length, 0);
  gate.reject(new Error('read failed'));
  await assert.rejects(active, /read failed/); await encoding;
  assert.equal(store.calls.length, 4); stop();
});
