import { getHeapStatistics } from 'node:v8';
import { mkdir, writeFile, rename, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

const MB = 1024 * 1024;
const active = Symbol.for('@local/dsh-history-memory/instance');
const large = 2 * MB;
const mib = n => Math.round(n / MB);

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

export function install(storage, query, metrics) {
  const reader = query?._observations, corpus = query?._corpus;
  if (storage?.constructor?.name !== 'JsonlSessionPersistence' ||
      storage.compression !== 'zstd' || storage.generationFormat?.currentVersion !== 4 ||
      !['decodeStoredLog','readZstdPrefix','memoizeStoredLog'].every(k=>typeof storage[k] === 'function') ||
      !(storage.coldLogMemo instanceof Map) || !(reader?.cache instanceof Map) ||
      !Number.isSafeInteger(reader.cacheCapacity) || reader.cacheCapacity < 1 ||
      !Number.isSafeInteger(corpus?._persistedReadConcurrency) || corpus._persistedReadConcurrency < 1 ||
      storage[active]) return;
  const undo = [];
  const stats = { reads:0, queued:0, active:0, maxActive:0, hits:0, equalChars:0, evicted:0, maxHeapMiB:0 };
  const touched = new WeakMap();
  let disposed = false, tail = Promise.resolve(), pending = 0;
  const stop = () => { disposed = true; for (const f of undo.splice(0).reverse()) f(); };
  function replace(target, key, value) {
    const prior = Object.getOwnPropertyDescriptor(target,key);
    Object.defineProperty(target,key,{configurable:true,enumerable:prior?.enumerable??false,writable:true,value});
    undo.push(()=>{ if (Object.getOwnPropertyDescriptor(target,key)?.value !== value) return;
      if (prior) Object.defineProperty(target,key,prior); else delete target[key]; });
  }
  // Only disposable read caches, never writers, migration data, live sessions or leases.
  function trim(now, pressure) {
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
      if (age >= 45000 || (pressure && age >= 5000)) {
        storage.coldLogMemo.delete(id); stats.evicted++;
      }
    }
  }
  const sample = () => {
    const mem=process.memoryUsage();
    const heapMiB=mib(mem.heapUsed), limitMiB=mib(getHeapStatistics().heap_size_limit);
    stats.maxHeapMiB=Math.max(stats.maxHeapMiB,heapMiB);
    trim(Date.now(), heapMiB >= limitMiB*0.52);
    return {...stats, heapMiB, limitMiB, externalMiB:mib(mem.external), rssMiB:mib(mem.rss),
      pid:process.pid, at:Date.now(), readerCap:reader.cacheCapacity,
      readConcurrency:corpus._persistedReadConcurrency, cached:reader.cache.size,
      memo:storage.coldLogMemo.size, pending};
  };
  try {
    replace(storage,active,true);
    replace(reader,'cacheCapacity',1);
    replace(corpus,'_persistedReadConcurrency',1);
    const original=storage.decodeStoredLog, parse=storage.readZstdPrefix;
    replace(storage,'readZstdPrefix',async function(bytes,signal) {
      const result=await parse.apply(this,arguments);
      if (!disposed && bytes?.length >= large && Array.isArray(result?.events)) {
        signal?.throwIfAborted();
        poolStrings(result.events,stats);
      }
      return result;
    });
    replace(storage,'decodeStoredLog',function(path,id,bytes,revision,signal) {
      if (disposed || !(bytes?.length>=large)) return original.apply(this,arguments);
      if (pending || stats.active) stats.queued++;
      pending++;
      const run=tail.then(async ()=>{
        pending--;
        signal?.throwIfAborted();
        const memo=this.coldLogMemo.get(id);
        if (!disposed && memo?.status==='current' && typeof revision === 'string' && revision.length > 0 && memo.revision===revision) {
          touched.set(memo,Date.now()); stats.hits++; return memo;
        }
        // Discard stale snapshots before allocating another very large graph.
        if (!disposed) trim(Date.now(),true);
        stats.active++; stats.reads++; stats.maxActive=Math.max(stats.maxActive,stats.active);
        try {
          const value=await original.call(this,path,id,bytes,revision,signal);
          if (value?.status==='current') touched.set(value,Date.now());
          return value;
        } finally { stats.active--; }
      });
      // A rejected or cancelled read cannot poison the queue or retain its return value.
      tail=run.then(()=>{},()=>{});
      return run;
    });
    if (metrics) {
      const timer=setInterval(()=>{if (!disposed) metrics(sample());},15000);
      timer.unref();
      undo.push(()=>clearInterval(timer));
      metrics(sample());
    }
    return { stop, sample, trim };
  } catch (e) { stop(); throw e; }
}

export function registerHistoryMemory(ctx) {
  return ctx.inject(['sessionPersistence','sessionQuery','profileContext'],scope=>{
    scope.effect(()=>{
      const dir=join(scope.get('profileContext').dir,'plugin-data','dsh-history-memory');
      let writing=false,done=false;
      const history=[];
      async function report(state) {
        if (writing || done) return;
        writing=true;
        const temp=join(dir,randomUUID()+'.tmp');
        try {
          history.push([state.at,state.heapMiB,state.externalMiB,state.rssMiB]);
          if (history.length>24) history.shift();
          await mkdir(dir,{recursive:true});
          await writeFile(temp,JSON.stringify({provider:'harness-enhanced',...state,history}),{flag:'wx', mode:0o600});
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
          guard = install(storage, scope.get('sessionQuery'), report);
        } catch {
          scope.logger.warn('History memory control skipped: service hooks unavailable.');
          return;
        }
        if (!guard) scope.logger.warn('History memory control skipped: unsupported services.');
      }
      attach();
      return () => { done = true; clearTimeout(retry); guard?.stop(); };
    },'limit transient history reads and idle query caches');
  });
}
