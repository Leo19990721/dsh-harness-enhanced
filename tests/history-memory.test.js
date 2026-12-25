import test from 'node:test';
import assert from 'node:assert/strict';
import { install, registerHistoryMemory } from '../history-memory-host.js';

const big = Buffer.alloc(2 * 1024 ** 2);
function fixture() {
  class JsonlSessionPersistence {
    compression = 'zstd';
    generationFormat = { currentVersion: 4 };
    coldLogMemo = new Map();
    memoizeStoredLog(id, item) { this.coldLogMemo.set(id, item); }
    async readZstdPrefix(bytes) { return { events: JSON.parse(this.json ?? '[]') }; }
    async decodeStoredLog(path, id, bytes, revision, signal) {
      const parsed = await this.readZstdPrefix(bytes, signal);
      await this.beforeStore?.(id);
      const stored = { ...parsed, status: 'current', revision };
      this.memoizeStoredLog(id, stored);
      return stored;
    }
  }
  const storage = new JsonlSessionPersistence();
  const reader = { cacheCapacity: 5, cache: new Map() };
  const corpus = { _persistedReadConcurrency: 4 };
  const query = { _observations: reader, _corpus: corpus };
  const read = (id, revision, signal, bytes = big) => storage.decodeStoredLog(id, id, bytes, revision, signal);
  return { storage, query, read, reader, corpus };
}

test('large history: serialize, reuse exact revision only, preserve JSON and release hooks', async () => {
  const { storage, query, read, reader, corpus } = fixture();
  const original = storage.decodeStoredLog;
  const text = 'long text '.repeat(100);
  storage.json = JSON.stringify([{ text }, { nested: [text, text + 'x', 'other'] }]);
  const guard = install(storage, query);
  assert.equal(install(storage, query), undefined);
  assert.equal(reader.cacheCapacity, 1);
  assert.equal(corpus._persistedReadConcurrency, 1);
  const [a, again, newer, other] = await Promise.all([read('a', 'r1'), read('a', 'r1'), read('a', 'r2'), read('b', 'r2')]);
  assert.equal(a, again);
  assert.notEqual(a, newer);
  assert.notEqual(newer, other);
  assert.equal(JSON.stringify(a.events), storage.json);
  const sample = guard.sample();
  assert.equal(sample.maxActive, 1);
  assert.equal(sample.hits, 1);
  assert.equal(sample.equalChars, 3 * text.length);
  assert.ok(!JSON.stringify(sample).includes(text));
  guard.stop();
  assert.equal(storage.decodeStoredLog, original);
  assert.equal(reader.cacheCapacity, 5);
  assert.equal(corpus._persistedReadConcurrency, 4);
});

test('cancelled and failed reads leave the queue usable, small reads do not wait', async () => {
  const { storage, query, read } = fixture();
  const gate = Promise.withResolvers();
  storage.beforeStore = async id => { if (id === 'slow') { await gate.promise; throw Error('fail'); } };
  const guard = install(storage, query);
  const controller = new AbortController();
  const slow = assert.rejects(read('slow', '1'), /fail/);
  const aborted = assert.rejects(read('cancel', '1', controller.signal), { name: 'AbortError' });
  controller.abort();
  const ok = read('ok', '1');
  await read('small', '1', undefined, Buffer.alloc(1));
  gate.resolve();
  await Promise.all([slow, aborted, ok]);
  assert.equal(guard.sample().pending, 0);
  assert.equal(guard.sample().active, 0);
  assert.equal(guard.sample().reads, 2);
  guard.stop();
});

test('trim leaves live leases, unknown entries and migration state intact', () => {
  const { storage, query, reader } = fixture();
  const guard = install(storage, query);
  for (const [k, v] of [['busy', 1], ['unknown', undefined], ['free', 0]]) reader.cache.set(k, { refs: v });
  storage.coldLogMemo.set('m', { status: 'prepared' });
  storage.coldLogMemo.set('e', { status: 'current' });
  guard.trim(1000, false);
  guard.trim(62000, false);
  assert.deepEqual([...reader.cache.keys()], ['busy', 'unknown']);
  assert.deepEqual([...storage.coldLogMemo.keys()], ['m']);
  guard.stop();
  storage.compression = 'none';
  assert.equal(install(storage, query), undefined);
});

test('standalone owner is not displaced and an unloaded waiter never reattaches', () => {
  const { storage, query, reader } = fixture();
  const owner = install(storage, query);
  const original = storage.decodeStoredLog;
  let dispose;
  registerHistoryMemory({ inject: (_, attach) => attach({
    get: name => ({ sessionPersistence: storage, sessionQuery: query, profileContext: { dir: '.' } })[name],
    effect: create => { dispose = create(); }
  }) });
  assert.equal(storage.decodeStoredLog, original);
  dispose();
  owner.stop();
  assert.equal(reader.cacheCapacity, 5);
});
