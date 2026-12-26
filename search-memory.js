import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';

// Only the inspected SQLite observer contract: in particular, rows without
// `loaded` MUST mean unchanged, not deleted. Unknown implementations stay native.
const contract = '6f1241b7a70bc831bd151f2c5674a7c8cf6b6dcc0a998ff443a7a2f9e1c6be1c';
const methods = ['searchEvents','searchSessions','_reconcile','_observeStable','_queryEvents','_targetObservation','_serialized'];
function compatible(query) {
  if (query?.constructor?.name !== 'SqliteSessionQueryEngine' || query.config?.openAt === 'never' || !Object.isExtensible(query)) return false;
  const proto = Object.getPrototypeOf(query);
  if (methods.some(k => Object.hasOwn(query,k) || typeof proto[k] !== 'function')) return false;
  const source = methods.map(k => Function.prototype.toString.call(proto[k]).replaceAll('\r','')).join('\n');
  return createHash('sha256').update(source).digest('hex') === contract;
}

// Provide a private view to the *native* double-checked observer, not a
// temporary swap of the services used by other callers. No event clones kept.
async function observeOne(engine, observe, indexed, signal, id, binding) {
  const store = binding.service, sessions = engine.ctx.sessions;
  const scoped = { identity:binding.identity, service:{
    async list(options) {
      // Keep native discovery rules (pending entries, links, unsupported
      // generations and case aliases). stat(id) has different visibility.
      return (await store.list(options)).filter(row => row.header.id === id);
    },
    open:(...args) => store.open(...args),
  }};
  const view = {
    ctx:{ sessions:{ get:key => sessions.get(key), list:() => {
      const target = sessions.get(id);
      return target ? [target] : [];
    } } },
    _persistenceBinding:scoped, _lastPersistenceIdentity:engine._lastPersistenceIdentity,
  };
  const result = await observe.call(view,indexed,signal);
  if (binding !== engine._persistenceBinding) return;
  result.persistenceBinding = binding;
  // _reconcile deletes absent rows. Carry forward just the keys/fingerprints
  // it compares for non-targets. Do not mark unindexed revisions as indexed.
  for (const key of indexed.keys()) if (key !== id) result.persisted.set(key,{});
  const rows = engine._requireDb().prepare('SELECT id,fingerprint,persisted FROM temp.live_sessions').all();
  for (const row of rows) {
    if (row.id === id) continue;
    if (row.persisted) result.persisted.set(row.id,{});
    else if (indexed.has(row.id)) return; // inconsistent state: use full reconciliation
    result.live.set(row.id,{header:{id:row.id},fingerprint:row.fingerprint});
  }
  return result;
}

// Desktop mounts the tool's SQLite service in an isolated child group. The
// base service has openAt:never. Keep each engine's own receiver and index.
export function installSearch(query, storage, stats, trace, scope) {
  const context = new AsyncLocalStorage();
  const mounted = new Map();
  let off, stopped = false;
  const unwrap = obj => obj?.[Symbol.for('cordis.original')] ?? obj;
  const root = unwrap(query);
  function refresh() {
    if (stopped) return;
    const engines = new Set([root]);
    if (scope?.registry?.values && root?.constructor?.name === 'SqliteSessionQueryEngine') {
      for (const runtime of scope.registry.values()) {
        if (runtime.callback !== root.constructor) continue;
        for (const fiber of runtime.fibers) {
          if (fiber.state !== 2) continue;
          for (const provision of fiber.provisions) {
            if (provision.name !== 'sessionQuery') continue;
            const engine = unwrap(provision.value);
            if (engine?.constructor !== root.constructor || engine._closed ||
                unwrap(engine.ctx.get('sessions')) !== unwrap(root.ctx.get('sessions')) ||
                unwrap(engine.ctx.get('sessionPersistence')) !== unwrap(storage)) continue;
            engines.add(engine);
          }
        }
      }
    }
    for (const [engine,release] of mounted) if (!engines.has(engine)) {
      release(); mounted.delete(engine);
    }
    for (const engine of engines) {
      if (mounted.has(engine) || !compatible(engine)) continue;
      const undo=[];
      const release=()=>{for(const restore of undo.splice(0).reverse()) restore();};
      function replace(target,key,value) {
        Object.defineProperty(target,key,{configurable:true,writable:true,value});
        undo.push(()=>{if (Object.getOwnPropertyDescriptor(target,key)?.value===value) delete target[key];});
      }
      try {
        wrap(engine,storage,replace,stats,trace,context);
        mounted.set(engine,release);
      } catch { release(); stats.searchHookErrors++; }
    }
    stats.searchScoped = mounted.size;
  }
  function sync() { try { refresh(); } catch { stats.searchHookErrors++; } }
  if (scope?.on) off=scope.on('internal/service',name=>{
    if (name==='sessionQuery' || name==='sessionPersistence') sync();
  },{global:true});
  sync();
  return {getStore:()=>context.getStore(),stop(){
    stopped=true; off?.();
    for (const release of mounted.values()) release();
    mounted.clear(); stats.searchScoped=0;
  }};
}

function wrap(query, storage, replace, stats, trace, context) {
  const nativeObserve = Object.getPrototypeOf(query)._observeStable;
  const original = query._observeStable;
  replace(query,'_observeStable',async function(indexed,signal) {
    const job = context.getStore();
    const binding = this._persistenceBinding;
    if (job?.target && !job.done && !job.used && binding?.service?.coldLogMemo === storage.coldLogMemo &&
        typeof binding.service.list === 'function' &&
        (this._lastPersistenceIdentity === undefined || this._lastPersistenceIdentity === binding.identity)) {
      job.used = true;
      let result;
      try {
        result = await observeOne(this,nativeObserve,indexed,signal,job.target,binding);
      } catch (error) {
        if (binding === this._persistenceBinding || signal?.aborted || error?.code === 'SESSION_QUERY_ABORTED') throw error;
        // The old provider disappeared mid-read: let native observation retry
        // against the current service, including its persistence-epoch check.
      }
      if (result && binding === this._persistenceBinding) {
        stats.scopedSearches++;
        const entry = result.persisted.get(job.target);
        if (entry && !entry.loaded && !result.live.has(job.target)) stats.indexReuses++;
        return result;
      }
    }
    return original.apply(this,arguments);
  });
  for (const kind of ['searchEvents','searchSessions']) {
    const search = query[kind];
    replace(query,kind,async function(request,exec) {
      const single = kind === 'searchEvents';
      const target = single && request && Object.getOwnPropertyDescriptor(request,'sessionId')?.value;
      const job = { single, target:typeof target === 'string' && /^[a-zA-Z0-9_-]{1,256}$/.test(target) ? target : undefined };
      const start = performance.now();
      const end = trace?.begin(single ? 'search' : 'globalSearch',job.target);
      try {
        // Bind the exact id captured for observation to the native normalizer.
        const input = job.target ? {sessionId:job.target,filters:request.filters,cursor:request.cursor,
          query:request.query,limit:request.limit} : request;
        return await context.run(job,()=>search.call(this,input,exec));
      } catch (error) {
        stats.searchErrors++;
        if (exec?.signal?.aborted || error?.code === 'SESSION_QUERY_ABORTED') stats.searchAborts++;
        throw error;
      } finally {
        job.done = true;
        stats[single?'eventSearches':'globalSearches']++;
        stats.lastSearchMs = Math.round(performance.now()-start);
        stats.searchMs += stats.lastSearchMs;
        stats.maxSearchMs = Math.max(stats.maxSearchMs,stats.lastSearchMs);
        end?.();
      }
    });
  }
}
