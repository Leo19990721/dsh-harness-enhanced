import test from 'node:test';
import assert from 'node:assert/strict';
import { install, registerHistoryMemory, previousRun, boundedSnapshot } from '../history-memory-host.js';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname, basename } from 'node:path';
import { randomBytes } from 'node:crypto';
import { zstdCompressSync, zstdDecompressSync, constants } from 'node:zlib';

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
  await aborted; // cancellation cannot wait for the blocked reader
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

test('bounded reuse extends only small snapshots with spare heap; exact repeats count without IDs', async () => {
  const {storage,query,read}=fixture();
  const guard=install(storage,query);
  const id='private-session-id';
  const first=await read(id,'revision1');
  guard.trim(Date.now()+65000,false,true);
  assert.equal(await read(id,'revision1'),first);
  guard.trim(Date.now()+6000,true);
  assert.notEqual(await read(id,'revision1'),first);
  await read(id,'revision2');
  await read('big','revision1',undefined,Buffer.alloc(9*1024**2));
  guard.trim(Date.now()+65000,false,true);
  assert.ok(!storage.coldLogMemo.has('big'));
  guard.trim(Date.now()+136000,false,true);
  assert.ok(!storage.coldLogMemo.has(id));
  const sample=guard.sample();
  assert.equal(sample.repeatReads,1);assert.equal(sample.searchScoped,0);
  assert.doesNotMatch(JSON.stringify(sample),/private-session-id|revision1/);
  guard.stop();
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

test('previous process survives a same-process reload; malformed and private fields are dropped', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-metrics-'));
  t.after(async () => {
    assert.equal(dirname(dir), tmpdir()); assert.match(basename(dir), /^dsh-metrics-[\w-]{6}$/);
    await rm(dir, { recursive:true });
  });
  const save = data => writeFile(join(dir, 'status.json'), JSON.stringify(data));
  const row = { pid:5, at:10, maxHeapMiB:24, limitMiB:4192, history:[[10,24,1,32]], operations:[[10,1,0,1,0]] };
  await save({ ...row, body:'private', history:[['private',1,2,3],...row.history] });
  assert.deepEqual(await previousRun(dir, 6), row);
  await save({ pid:6, previous:row }); assert.deepEqual(await previousRun(dir,6),row);
  await save({ ...row, startedAt:1 }); assert.deepEqual(await previousRun(dir,5),{ ...row, startedAt:1 });
  await save({ ...row, history:Array(100).fill([1,2,3,4]) });
  assert.equal((await previousRun(dir,6)).history.length,90);
  await save({ ...row, extra: 'A'.repeat(65536) }); assert.equal(await previousRun(dir,6),undefined);
  await writeFile(join(dir,'status.json'),'{'); assert.equal(await previousRun(dir,6),undefined);
});

test('complete large frames retain all bytes, cancellation, checksum and torn-tail behavior', async () => {
  const frame = data => zstdCompressSync(data,{params:{[constants.ZSTD_c_checksumFlag]:1}});
  const header = frame('header\n'), body = Buffer.concat([randomBytes(9 * 1024**2),Buffer.alloc(25 * 1024**2)]), tail = frame('tail\n');
  const bytes = Buffer.concat([header,frame(body),tail]);
  const stats = { splitReads:0, largestFrameMiB:0 };
  const result = await boundedSnapshot(bytes, undefined, stats);
  assert.equal(stats.splitReads,1); assert.equal(stats.largestFrameMiB,34);
  const longSuffix = Buffer.concat([bytes,Buffer.alloc(13 * 1024**2)]);
  assert.equal(await boundedSnapshot(longSuffix,undefined,stats),longSuffix);
  const smallGain = Buffer.concat([header,frame(body.subarray(0,9*1024**2)),tail]);
  assert.equal(await boundedSnapshot(smallGain,undefined,stats),smallGain);
  // This Node release's one-shot decoder only returns the first frame.
  assert.ok(result.subarray(0,header.length).equals(header));
  assert.ok(result.subarray(-tail.length).equals(tail));
  let start = header.length;
  for (let pos = 0; pos < body.length; pos += 2 * 1024**2) {
    const next = body.subarray(pos,pos + 2 * 1024**2);
    const flags = result[start+4];
    assert.equal(flags & 31, 4);
    let stop = start + 5 + ((flags & 32) ? 0 : 1) + [(flags & 32) ? 1 : 0,2,4,8][flags >> 6];
    for (;;) {
      const block = result.readUIntLE(stop,3);
      stop += 3 + ((block & 6) === 2 ? 1 : block >> 3);
      if (block & 1) break;
    }
    const size = stop + 4 - start;
    assert.ok(zstdDecompressSync(result.subarray(start,start+size), {maxOutputLength: 2 * 1024**2}).equals(next));
    start += size;
  }
  assert.equal(start, result.length - tail.length);
  for (const n of [1,5,tail.length+1]) {
    const torn = bytes.subarray(0,bytes.length-n);
    assert.equal(await boundedSnapshot(torn,undefined,stats),torn);
  }
  await assert.rejects(boundedSnapshot(bytes,AbortSignal.abort(),stats), { name:'AbortError' });
  bytes[bytes.length-tail.length-1] ^= 1;
  await assert.rejects(boundedSnapshot(bytes,undefined,stats), /checksum|corrupt/i);
  const { storage, query } = fixture();
  storage.readZstdPrefix = async function(source) { assert.equal(source, bytes); throw Error('native header failure'); };
  const guard = install(storage,query);
  await assert.rejects(storage.readZstdPrefix(bytes), /native header failure/);
  guard.stop();
});
