import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, open, readdir, rename, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

const minute = 60_000, hour = minute * 60;
const counters = ['reads','encodes','waits','splitReads','forkWaits'];
const searchFields = ['eventSearches','globalSearches','scopedSearches','indexReuses','searchMs','searchErrors','searchAborts',
  'eventReads','globalReads','repeatReads','eventRepeats','globalRepeats'];
const fields = ['start','last','samples','heapMin','heapMax','heapLast','externalMax','rssMax','pendingMax',...counters,'limit','peakAt','pid','startedAt'];
const kinds = new Set(['decode','encode','query','search','globalSearch','fork','spawn','tool','prepare','request','compact','copy','admit','step']);
const number = n => Number.isSafeInteger(n) && n >= 0 ? n : 0;
const label = id => typeof id === 'string' && id.length > 0 && id.length <= 512
  ? createHash('sha256').update(id).digest('hex').slice(0,12) : '';

// Correlation, not ownership: one JS heap can change while several operations
// overlap. Keep primitive values only; never retain an agent or an event graph.
export function activity() {
  const live = new Set(), recent = [];
  let notify;
  function capture() { try { notify?.(); } catch { /* telemetry is optional */ } }
  function begin(kind, id, child, size = 0) {
    if (!kinds.has(kind) || live.size >= 128) return () => {};
    const row = { kind, tag:label(id), child:child === undefined ? 2 : Number(child===true), size:number(size), at:Date.now() };
    live.add(row);
    if (kind !== 'step') capture();
    return () => {
      if (!live.delete(row)) return;
      recent.push({ ...row, end:Date.now() });
      if (recent.length > 12) recent.shift();
      if (kind !== 'step') capture();
    };
  }
  function snapshot(at) {
    return [...live].slice(-8).concat(recent.filter(r => at>=r.end && at-r.end <= 5000).slice(-6));
  }
  return { begin, snapshot, listen(fn) { notify=fn; return () => { if (notify===fn) notify=undefined; }; } };
}

export function watchSessions(scope, trace) {
  if (typeof scope.on !== 'function' || !trace) return;
  const sessions = new Map();
  scope.on('session/event', (session, event) => {
    const kind = event.type === 'step/start' ? 'step' : event.type === 'compaction/start' ? 'compact' : undefined;
    const id = session.header?.id;
    if (!id) return;
    if (kind) {
      const key = kind + id;
      sessions.get(key)?.(); sessions.delete(key);
      if (sessions.size < 128) sessions.set(key,trace.begin(kind,id,session.header.origin==='subagent'));
    } else if (['step/end','compaction/end','turn/end'].includes(event.type)) {
      for (const type of event.type === 'turn/end' ? ['step','compact'] : [event.type === 'step/end' ? 'step' : 'compact']) {
        const key = type + id;
        sessions.get(key)?.(); sessions.delete(key);
      }
    }
  },{global:true});
  for (const [event, kind] of [['agent/pre-step','prepare'],['agent/request','request']]) {
    scope.on(event, async ({agent}, next) => {
      const h = agent?.session?.header;
      const end = trace.begin(kind,h?.id,h?.origin==='subagent');
      try { return await next(); } finally { end(); }
    },{global:true});
  }
}

// Reject foreign fields on same-hour restart. At most one minute row and one
// high-pressure trace per minute. A stopped host leaves gaps, never zeroes.
function clean(row, hourStart) {
  if (!row || !fields.every(k => number(row[k]) === row[k]) || row.start % minute ||
      row.start < hourStart || row.start >= hourStart + hour || row.last < row.start || row.last >= row.start + minute) return;
  const out = Object.fromEntries(fields.map(k => [k,row[k]]));
  for (const k of searchFields) out[k]=number(row[k]);
  out.operations = [];
  if (Array.isArray(row.operations)) for (const op of row.operations.slice(0,14)) {
    if (!kinds.has(op?.kind) || typeof op.tag !== 'string' || !/^(?:[a-f0-9]{12})?$/.test(op.tag)) continue;
    out.operations.push({kind:op.kind,tag:op.tag,child:number(op.child),size:number(op.size),at:number(op.at),end:number(op.end)});
  }
  if (Array.isArray(row.incident)) out.incident = row.incident.slice(-10).filter(a =>
    Array.isArray(a) && a.length === 5 && a.every(n => number(n) === n));
  return out;
}

async function load(file, start) {
  let handle;
  try {
    handle = await open(file,'r');
    if ((await handle.stat()).size > 256 * 1024) throw Error('Oversize memory archive');
    const rows = JSON.parse(await handle.readFile('utf8'));
    if (Array.isArray(rows)) return rows.slice(-60).map(r=>clean(r,start)).filter(Boolean);
  } catch (error) {
    if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error;
  } finally { await handle?.close().catch(()=>{}); }
  return [];
}

// Atomic hourly buckets. Keep the partially covered oldest hour until its
// last minute expires; no permanent timer or unbounded write queue.
export function trends(dir, trace) {
  const folder = join(dir,'minutes');
  let last, saved = 0, current, previous, dirty = false, requested = false, running, faults = 0;
  const before = [];
  const name = start => join(folder,`${start}.json`);
  async function rotate(start) {
    await mkdir(folder,{recursive:true});
    for (const f of await readdir(folder)) {
      if (/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}\.tmp$/.test(f)) {
        const temp=join(folder,f), st=await lstat(temp).catch(()=>undefined);
        if (st?.isFile() && st.mtimeMs < start-24*hour) await unlink(temp).catch(()=>{});
      }
      if (!/^\d{13}\.json$/.test(f)) continue;
      const t = Number(f.slice(0,-5));
      if (t % hour === 0 && t < start - 168 * hour) await unlink(name(t)).catch(()=>{});
    }
  }
  async function persist(bucket) {
    const file = name(bucket.start);
    if (!bucket.loaded) {
      await rotate(bucket.start);
      for (const old of await load(file,bucket.start)) {
        const row = bucket.rows.get(old.start);
        if (!row) bucket.rows.set(old.start,old);
        else {
          for (const k of ['samples',...counters,...searchFields]) row[k]+=old[k];
          for (const k of ['rssMax','externalMax','pendingMax']) row[k]=Math.max(row[k],old[k]);
          row.heapMin=Math.min(row.heapMin,old.heapMin);
          if (old.incident && (!row.incident || old.heapMax>row.heapMax)) row.incident=old.incident;
          if (old.heapMax > row.heapMax) for (const k of ['heapMax','peakAt','pid','startedAt','limit','operations']) row[k]=old[k];
        }
      }
      bucket.loaded = true;
    }
    const temp = join(folder,`${randomUUID()}.tmp`);
    try {
      const rows = [...bucket.rows.values()].sort((a,b)=>a.start-b.start);
      await writeFile(temp,JSON.stringify(rows),{flag:'wx',mode:0o600});
      await rename(temp,file);
    } catch (e) { await unlink(temp).catch(()=>{}); throw e; }
  }
  async function drain() {
    while (previous || requested) {
      const bucket = previous ?? current;
      if (previous) previous=undefined;
      else { requested=false; dirty=false; }
      try { await persist(bucket); } catch { faults++; if (bucket===current) dirty=true; }
    }
  }
  function flush() {
    if (dirty) requested=true;
    if (!running && (requested || previous)) running=drain().finally(()=>{
      running=undefined;
      if (requested || previous) return flush();
    });
    return running;
  }
  function add(s) {
    const start = Math.floor(s.at/minute)*minute, hourStart = Math.floor(start/hour)*hour;
    if (!current || current.start !== hourStart) {
      if (previous) faults++;
      previous=dirty ? current : undefined; current={start:hourStart, rows:new Map()}; saved=0;
    }
    const fresh = !current.rows.has(start);
    if (fresh) current.rows.set(start,{ start, samples:0, heapMin:s.heapMiB, heapMax:0, externalMax:0, rssMax:0,
      pendingMax:0, reads:0, encodes:0, waits:0, splitReads:0, forkWaits:0 });
    const r=current.rows.get(start);
    r.samples++; r.last=s.at; r.heapLast=s.heapMiB;
    r.heapMin=Math.min(r.heapMin,s.heapMiB); r.externalMax=Math.max(r.externalMax,s.externalMiB);
    r.rssMax=Math.max(r.rssMax,s.rssMiB); r.pendingMax=Math.max(r.pendingMax,s.pending+number(s.forkPending));
    for (const k of counters) r[k]+=Math.max(0,number(s[k])-number(last?.[k]));
    for (const k of searchFields) r[k]=number(r[k])+Math.max(0,number(s[k])-number(last?.[k]));
    last=s;
    const sample=[s.at,s.heapMiB,s.externalMiB,s.rssMiB,s.pending+number(s.forkPending)];
    const peak=fresh || s.heapMiB > r.heapMax;
    const high=s.heapMiB >= s.limitMiB*.70 || s.heapMiB+s.externalMiB >= s.limitMiB*.85;
    if (peak) Object.assign(r,{heapMax:s.heapMiB,peakAt:s.at,pid:s.pid,startedAt:s.startedAt,limit:s.limitMiB,operations:trace.snapshot(s.at)});
    const alert = high && !r.incident;
    if (high && (peak || alert)) r.incident=[...before,sample];
    else if (r.incident && r.incident.length<10) r.incident.push(sample);
    before.push(sample); if (before.length>5) before.shift();
    dirty=true;
    if (fresh || alert || s.at-saved >= (high ? 1000 : 15000)) { saved=s.at; void flush(); }
  }
  return {add,flush,get faults(){return faults;}};
}
