import test from 'node:test';
import assert from 'node:assert/strict';
import { registerForkMemoryHost, registerDelegation, heavy } from '../fork-memory-host.js';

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

test('long histories require a brief, without revoking the only available delegation route', () => {
  let guard, text, available = true;
  const tools = { registered: () => available, guard: cb => { guard = cb; } };
  registerDelegation({ inject: (_, fn) => fn({ get: key => key === 'tools' ? tools : { context: entry => { text = entry.text; } } }) });
  const agent = { session: { header, seq: 24000 } };
  assert.match(text({ agent }), /self-contained/);
  assert.equal(guard({ agent, name:'subagent_fork' }).info.code, 'USE_INDEPENDENT_SUBAGENT');
  assert.equal(guard({ agent, name:'subagent' }), undefined);
  available = false;
  assert.equal(guard({ agent, name:'subagent_fork' }), undefined);
  agent.session.seq = 5; available = true;
  assert.equal(text({ agent }), '');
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
