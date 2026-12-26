import { getHeapStatistics } from 'node:v8';
import { mkdir, writeFile, rename, unlink, open } from 'node:fs/promises';
import { createZstdDecompress, zstdCompress, constants } from 'node:zlib';
import { promisify } from 'node:util';
import { heavy, laneState, observeLane, underPressure } from './fork-memory-host.js';
import { activity, trends, watchSessions } from './memory-trends.js';
import { installSearch } from './search-memory.js';
import { join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';

const MB = 1024 * 1024;
const startedAt = Math.trunc(performance.timeOrigin);
const active = Symbol.for('@local/dsh-history-memory/instance');
const large = 2 * MB;
const mib = n => Math.round(n / MB);
const compress = promisify(zstdCompress);
const fast = { params: { [constants.ZSTD_c_checksumFlag]: 1, [constants.ZSTD_c_compressionLevel]: 1 } };

// Optimise ONLY complete, checksummed, dictionary-free v4 snapshots. Offsets
// for torn-tail recovery must always refer to the original artifact. No disk
// writes and no independent JSON parser: the native scanner checks every row.
function snapshotRange(bytes) {
  let pos = 0, count = 0, range;
  while (pos < bytes.length) {
    const start = pos;
    if (pos + 5 > bytes.length || bytes.readUInt32LE(pos) !== 0xfd2fb528) return;
    const descriptor = bytes[pos + 4];
    if ((descriptor & 31) !== 4) return;
    const single = Boolean(descriptor & 32);
    const sizeBytes = [single ? 1 : 0, 2, 4, 8][descriptor >> 6];
    pos += 5 + (single ? 0 : 1);
    if (pos + sizeBytes > bytes.length) return;
    if (count === 1 && sizeBytes) {
      const size = sizeBytes === 8 ? Number(bytes.readBigUInt64LE(pos))
        : bytes.readUIntLE(pos,sizeBytes) + (sizeBytes === 2 ? 256 : 0);
      if (size < 3 * bytes.length) return;
    }
    pos += sizeBytes;
    for (;;) {
      if (pos + 3 > bytes.length) return;
      const block = bytes.readUIntLE(pos, 3), type = (block >> 1) & 3;
      if (type === 3) return;
      pos += 3 + (type === 1 ? 1 : block >> 3);
      if (block & 1) break;
    }
    pos += 4;
    if (pos > bytes.length) return;
    if (++count === 2) {
      // Only target a dominant initial frame. Never duplicate an unbounded
      // append suffix or spend memory re-packing a small ordinary batch.
      if (pos - start < 8 * MB || bytes.length - pos > 12 * MB || start > 128 * 1024) return;
      range = [start, pos];
    }
  }
  return range;
}

// Bound the native decoder's scratch buffers: it otherwise collects every
// output chunk and then allocates a second full-size contiguous frame. Use
// smaller checksummed frames in memory. The native scanner joins split rows.
export async function boundedSnapshot(bytes, signal, stats) {
  if (!Buffer.isBuffer(bytes) || bytes.length < 8 * MB) return bytes;
  const range = snapshotRange(bytes);
  if (!range) return bytes;
  signal?.throwIfAborted();
  const [start, end] = range, parts = [bytes.subarray(0, start)];
  const input = createZstdDecompress({ chunkSize: 256 * 1024 });
  const block = Buffer.allocUnsafe(2 * MB);
  let used = 0, total = 0, budget = Math.min(64 * MB, bytes.length * 2) - start - (bytes.length - end);
  const emit = async data => {
    const frame = await compress(data, fast);
    budget -= frame.length;
    if (budget < 0) return false;
    parts.push(frame);
    return true;
  };
  try {
    input.end(bytes.subarray(start, end));
    for await (const chunk of input) {
      signal?.throwIfAborted();
      total += chunk.length;
      for (let i = 0; i < chunk.length;) {
        const n = chunk.copy(block, used, i, i + block.length - used);
        i += n; used += n;
        if (used === block.length) {
          if (!await emit(block)) return bytes;
          used = 0;
        }
      }
    }
    if (used && !await emit(block.subarray(0, used))) return bytes;
    signal?.throwIfAborted();
    if (!total || input.bytesWritten !== end - start || total < 3 * bytes.length) return bytes;
    parts.push(bytes.subarray(end));
    stats.splitReads++;
    stats.largestFrameMiB = Math.max(stats.largestFrameMiB, mib(total));
    return Buffer.concat(parts);
  } finally { input.destroy(); }
}

// Reuse equal string values within one newly decoded JSON graph only.
// No cross-session table. No messages, keys, IDs or values are logged.
// Every replacement compares equal (Map keys use exact string equality).
function poolStrings(events, stats) {
  const values = new Map();
  let budget = 24 * MB;
  function visit(o, depth) {
    if (!o || typeof o !== 'object' || depth > 24 || Object.isFrozen(o)) return;
    for (const k of Object.keys(o)) {
      const v = o[k];
      if (typeof v === 'string' && v.length >= 80) {
        const same = values.get(v);
        if (same !== undefined) {
          if (Object.getOwnPropertyDescriptor(o, k)?.writable) {
            o[k] = same;
            stats.equalChars += v.length;
          }
        } else if (v.length <= budget && values.size < 32768) {
          budget -= v.length;
          values.set(v, v);
        }
      } else if (v && typeof v === 'object') visit(v, depth + 1);
    }
  }
  for (const event of events) visit(event, 0);
}

export function install(storage, query, metrics, lane = storage, scope) {
  const reader = query?._observations, corpus = query?._corpus;
  if (storage?.constructor?.name !== 'JsonlSessionPersistence' ||
      storage.compression !== 'zstd' || storage.generationFormat?.currentVersion !== 4 ||
      !['decodeStoredLog','readZstdPrefix','memoizeStoredLog'].every(k=>typeof storage[k] === 'function') ||
      !(storage.coldLogMemo instanceof Map) || !(reader?.cache instanceof Map) ||
      !Number.isSafeInteger(reader.cacheCapacity) || reader.cacheCapacity < 1 ||
      !Number.isSafeInteger(corpus?._persistedReadConcurrency) || corpus._persistedReadConcurrency < 1 ||
      storage[active]) return;
  const undo = [];
  const stats = { reads:0, queued:0, active:0, maxActive:0, hits:0, equalChars:0, evicted:0, maxHeapMiB:0, splitReads:0, largestFrameMiB:0 };
  Object.assign(stats,{searchScoped:0,searchHookErrors:0,eventSearches:0,globalSearches:0,scopedSearches:0,indexReuses:0,
    searchMs:0,lastSearchMs:0,maxSearchMs:0,searchErrors:0,searchAborts:0,
    eventReads:0,globalReads:0,repeatReads:0,eventRepeats:0,globalRepeats:0});
  const touched = new WeakMap(), sizes = new WeakMap(), recent = new Map();
  let disposed = false, pending = 0;
  const stop = () => { disposed = true; for (const f of undo.splice(0).reverse()) f(); };
  function replace(target, key, value) {
    const prior = Object.getOwnPropertyDescriptor(target,key);
    Object.defineProperty(target,key,{configurable:true,enumerable:prior?.enumerable??false,writable:true,value});
    undo.push(()=>{ if (Object.getOwnPropertyDescriptor(target,key)?.value !== value) return;
      if (prior) Object.defineProperty(target,key,prior); else delete target[key]; });
  }
  // Only disposable read caches, never writers, migration data, live sessions or leases.
  function trim(now, pressure, spare=false) {
    for (const [id,item] of reader.cache) {
      if (!item || item.refs !== 0) continue;
      if (!touched.has(item)) touched.set(item,now);
      if (pressure || now - touched.get(item) >= 60000) {
        reader.cache.delete(id); stats.evicted++;
      }
    }
    for (const [id,item] of storage.coldLogMemo) {
      if (item?.status !== 'current') continue;
      if (!touched.has(item)) touched.set(item,now);
      const age = now - touched.get(item);
      // Low pressure: allow one extra retry interval only for modest logs.
      // The native two-entry cap is unchanged. Never pin an object separately.
      const ttl = spare && sizes.get(item) <= 8*MB ? 135000 : 45000;
      if (age >= ttl || (pressure && age >= 5000)) {
        storage.coldLogMemo.delete(id); stats.evicted++;
      }
    }
  }
  const sample = (maintain=true) => {
    const mem=process.memoryUsage();
    const heapMiB=mib(mem.heapUsed), limitMiB=mib(getHeapStatistics().heap_size_limit);
    stats.maxHeapMiB=Math.max(stats.maxHeapMiB,heapMiB);
    if (maintain) trim(Date.now(),heapMiB >= limitMiB*0.52 || heapMiB+mib(mem.external) >= limitMiB*0.72,
      heapMiB+mib(mem.external) < limitMiB*0.35);
    return {...stats, ...laneState(lane), heapMiB, limitMiB, externalMiB:mib(mem.external), rssMiB:mib(mem.rss),
      pid:process.pid, startedAt, at:Date.now(), readerCap:reader.cacheCapacity,
      readConcurrency:corpus._persistedReadConcurrency, cached:reader.cache.size,
      memo:storage.coldLogMemo.size, pending, forkPending:lane.forkPending??0, forkWaits:lane.forkWaits??0};
  };
  try {
    replace(storage,active,true);
    replace(reader,'cacheCapacity',1);
    replace(corpus,'_persistedReadConcurrency',1);
    const searches = installSearch(query,storage,stats,lane.trace,scope);
    undo.push(searches.stop);
    const original=storage.decodeStoredLog, parse=storage.readZstdPrefix;
    if (lane.trace && typeof corpus.load === 'function' && Object.isExtensible(corpus)) {
      const load = corpus.load;
      replace(corpus,'load',async function(id) {
        const end = lane.trace.begin('query',id);
        try { return await load.apply(this,arguments); } finally { end(); }
      });
    }
    replace(storage,'readZstdPrefix',async function(bytes,signal) {
      let result;
      if (!disposed && bytes?.length >= 8 * MB) {
        try {
          const input = await boundedSnapshot(bytes, signal, stats);
          if (input !== bytes) result = await parse.call(this,input,signal);
        } catch {
          // Preserve the native error class, validation order and original
          // physical offset, including unsupported headers and bad checksums.
          signal?.throwIfAborted();
        }
      }
      result ??= await parse.apply(this, arguments);
      if (!disposed && bytes?.length >= large && Array.isArray(result?.events)) {
        signal?.throwIfAborted();
        poolStrings(result.events,stats);
      }
      return result;
    });
    replace(storage,'decodeStoredLog',function(path,id,bytes,revision,signal) {
      if (disposed || !(bytes?.length>=large)) return original.apply(this,arguments);
      const job=searches.getStore();
      if (pending || stats.active) stats.queued++;
      pending++;
      let started = false;
      const run=heavy(lane, 'decode', async ()=>{
        started = true;
        pending--;
        signal?.throwIfAborted();
        const memo=this.coldLogMemo.get(id);
        if (!disposed && memo?.status==='current' && typeof revision === 'string' && revision.length > 0 && memo.revision===revision) {
          touched.set(memo,Date.now()); stats.hits++; return memo;
        }
        // Discard stale snapshots before allocating another very large graph.
        if (!disposed) {
          const spare = bytes.length <= 8*MB && !pending && !lane.forkPending &&
            getHeapStatistics().used_heap_size + process.memoryUsage().external < getHeapStatistics().heap_size_limit*0.35;
          trim(Date.now(),!spare,spare);
        }
        const source = job && !job.done ? (job.single ? 'event' : 'global') : undefined;
        if (source) stats[source+'Reads']++;
        if (typeof revision==='string' && revision && typeof id==='string') {
          const key=createHash('sha256').update(JSON.stringify([id,revision])).digest('hex');
          if (recent.delete(key)) { stats.repeatReads++; if (source) stats[source+'Repeats']++; }
          recent.set(key,true);
          if (recent.size>128) recent.delete(recent.keys().next().value);
        }
        stats.active++; stats.reads++; stats.maxActive=Math.max(stats.maxActive,stats.active);
        const end=lane.trace?.begin('decode',id,undefined,bytes.length);
        try {
          const value=await original.call(this,path,id,bytes,revision,signal);
          if (value?.status==='current') { touched.set(value,Date.now()); sizes.set(value,bytes.length); }
          return value;
        } finally { stats.active--; end?.(); }
      }, signal);
      return run.finally(() => { if (!started) pending--; });
    });
    if (metrics) {
      let last = 0;
      const emit = () => {
        if (disposed) return;
        const now = Date.now();
        if (now - last < 900) return;
        last = now;
        metrics(sample());
      };
      undo.push(observeLane(lane, emit));
      let minute=-1, peak=0;
      if (lane.trace) undo.push(lane.trace.listen(() => {
        if (disposed) return;
        // Measure at operation boundaries even if a synchronous clone kept
        // timers off the event loop. The ordinary status ring stays throttled.
        const now = Math.floor(Date.now()/60000);
        if (minute!==now) { minute=now; peak=0; }
        const mem = getHeapStatistics();
        const heap = mib(mem.used_heap_size);
        if (heap > peak || heap >= 0.55*mib(mem.heap_size_limit) || mem.used_heap_size+mem.external_memory >= 0.72*mem.heap_size_limit) {
          peak=Math.max(peak,heap);
          metrics(sample(false),true);
        }
      }));
      const timer=setInterval(()=>{
        if (Date.now() - last >= 14900 || underPressure() || lane.forkPending || laneState(lane).phase !== 'idle') emit();
      },1000);
      timer.unref();
      undo.push(()=>clearInterval(timer));
      emit();
    }
    return { stop, sample, trim };
  } catch (e) { stop(); throw e; }
}

// Read a bounded, strictly numeric summary of the last distinct process only.
// Never copy arbitrary fields or text from the old status into the new file.
export async function previousRun(dir, pid) {
  let file;
  try {
    file = await open(join(dir, 'status.json'), 'r');
    const buf = Buffer.alloc(65537);
    const { bytesRead } = await file.read(buf, 0, buf.length, 0);
    if (bytesRead >= buf.length) return;
    const old = JSON.parse(buf.toString('utf8', 0, bytesRead));
    const same = run => run?.pid === pid && (run.startedAt === undefined || run.startedAt === startedAt);
    const source = same(old) ? old.previous : old;
    if (!source || same(source) || !Array.isArray(source.history)) return;
    const { pid: lastPid, at, maxHeapMiB, limitMiB } = source;
    const valid = n => Number.isSafeInteger(n) && n >= 0;
    if (![lastPid, at, maxHeapMiB, limitMiB].every(valid)) return;
    const history = source.history.slice(-90).filter(row => Array.isArray(row) && row.length === 4 && row.every(valid));
    const operations = (Array.isArray(source.operations) ? source.operations : []).slice(-90)
      .filter(row => Array.isArray(row) && row.length === 5 && row.every(valid));
    return { pid:lastPid, ...(valid(source.startedAt) ? { startedAt:source.startedAt } : {}), at, maxHeapMiB, limitMiB, history, operations };
  } catch { return; } finally { await file?.close().catch(()=>{}); }
}

export function registerHistoryMemory(ctx, lane = {trace:activity()}) {
  return ctx.inject(['sessionPersistence','sessionQuery','profileContext'],scope=>{
    watchSessions(scope,lane.trace);
    scope.effect(()=>{
      const dir=join(scope.get('profileContext').dir,'plugin-data','dsh-history-memory');
      let writing=false,done=false;
      const history=[], operations=[];
      const previous = previousRun(dir, process.pid);
      const archive=trends(dir,lane.trace ?? activity());
      async function report(state, boundary=false) {
        if (done) return;
        try { archive.add(state); } catch { /* best effort */ }
        if (writing || boundary) return;
        state.trendErrors=archive.faults;
        writing=true;
        const temp=join(dir,randomUUID()+'.tmp');
        try {
          history.push([state.at,state.heapMiB,state.externalMiB,state.rssMiB]);
          operations.push([state.at, state.phase === 'encode' ? 2 : state.phase === 'decode' ? 1 : 0,
            state.pending, state.splitReads, state.waits]);
          if (history.length>90) { history.shift(); operations.shift(); }
          await mkdir(dir,{recursive:true});
          await writeFile(temp,JSON.stringify({provider:'harness-enhanced',...state,history,operations,previous:await previous}),{flag:'wx', mode:0o600});
          if (!done) await rename(temp,join(dir,'status.json'));
          else await unlink(temp);
        } catch { await unlink(temp).catch(()=>{}); }
        finally { writing=false; }
      }
      // The standalone predecessor may still own the hooks during a hot upgrade.
      // Wait for its disposer instead of stacking wrappers or competing for status.
      const storage = scope.get('sessionPersistence');
      let guard, retry;
      function attach() {
        if (done) return;
        if (storage?.[active]) {
          retry = setTimeout(attach, 3000);
          retry.unref();
          return;
        }
        try {
          guard = install(storage, scope.get('sessionQuery'), report, lane, scope);
        } catch {
          scope.logger.warn('History memory control skipped: service hooks unavailable.');
          return;
        }
        if (!guard) scope.logger.warn('History memory control skipped: unsupported services.');
      }
      attach();
      return () => { done = true; clearTimeout(retry); guard?.stop(); return archive.flush(); };
    },'limit transient history reads and idle query caches');
  });
}
