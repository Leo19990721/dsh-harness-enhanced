import { getHeapStatistics } from 'node:v8';
import { setTimeout as wait } from 'node:timers/promises';

// Limit peak memory when two background forks inherit the same large log.
// Only the copy/validation/publication phase waits. Each child still gets the
// original cut, and can execute immediately after its own creation completes.
const FRAME_EVENTS = 1024;
const LARGE_FORK = 1024;
const layer = Symbol.for('@local/dsh-harness-enhanced/fork-layer');

function large(header, count) {
  return header?.version === 4 && header.isSeeded === true && count >= LARGE_FORK;
}

export function underPressure() {
  const { heapUsed, external } = process.memoryUsage();
  const limit = getHeapStatistics().heap_size_limit;
  return heapUsed >= limit * 0.55 || heapUsed + external >= limit * 0.72;
}

// Only leaf operations share this lane. Never queue a create/open around its
// own encode/decode. A delay is bounded: admission must not depend on GC.
const lanes = new WeakMap();
export function heavy(storage, kind, run, signal) {
  let lane = lanes.get(storage);
  if (!lane) lanes.set(storage, lane = { tail: Promise.resolve(), waits: 0, encodes: 0 });
  const result = Promise.withResolvers();
  // Keep the slot in order but release a cancelled read's large input now.
  const cancel = () => { run = undefined; result.reject(signal.reason); };
  if (signal?.aborted) { cancel(); return result.promise; }
  signal?.addEventListener('abort', cancel, { once:true });
  lane.tail = lane.tail.then(async () => {
    signal?.removeEventListener('abort', cancel);
    if (!run) return;
    signal?.throwIfAborted();
    lane.busy = kind;
    try {
      if (kind === 'encode') lane.encodes++;
      if (underPressure()) {
        lane.waits++;
        lane.notify?.();
        for (let i = 0; i < 4 && underPressure(); i++) await wait(125, undefined, { signal });
      }
      signal?.throwIfAborted();
      return await run();
    } finally { lane.busy = undefined; }
  }).then(result.resolve, result.reject);
  return result.promise;
}

export function laneState(storage) {
  const lane = lanes.get(storage);
  return { phase: lane?.busy ?? 'idle', waits: lane?.waits ?? 0, encodes: lane?.encodes ?? 0 };
}

export function observeLane(storage, notify) {
  if (!lanes.has(storage)) lanes.set(storage, { tail: Promise.resolve(), waits: 0, encodes: 0 });
  const lane = lanes.get(storage);
  lane.notify = notify;
  return () => { if (lane.notify === notify) delete lane.notify; };
}

// Admission wraps only activation, never the subsequent child turn. It has a
// separate queue so creation can enter the storage lane without deadlocking.
export function admission(lane, pressure=underPressure, delay=wait) {
  let tail=Promise.resolve();
  return (inputs, next) => {
    const { create, signal }=inputs;
    const h=create?.parent?.session?.header;
    if (inputs.kind !== 'local' || h?.version !== 4 || !Number.isSafeInteger(create.forkAsOf) ||
        (create.forkAsOf < LARGE_FORK && !pressure())) return next();
    const result=Promise.withResolvers();
    const cancel=()=>{ next=undefined; lane.forkPending--; result.reject(signal.reason); };
    lane.forkPending=(lane.forkPending??0)+1;
    if (signal?.aborted) { cancel(); return result.promise; }
    signal?.addEventListener('abort',cancel,{once:true});
    tail=tail.then(async()=>{
      signal?.removeEventListener('abort',cancel);
      if (!next) return;
      const end=lane.trace?.begin('admit',h.id,h.origin==='subagent');
      try {
        if (pressure() || laneState(lane).phase !== 'idle') {
          lane.forkWaits=(lane.forkWaits??0)+1;
          for (let i=0;i<32;i++) {
            if (!pressure() && laneState(lane).phase==='idle') break;
            await delay(125,undefined,{signal});
          }
        }
        signal?.throwIfAborted();
      } finally { lane.forkPending--; end?.(); }
      return next();
    }).then(result.resolve,result.reject);
    return result.promise;
  };
}

export function registerDelegation(ctx, lane={}) {
  return ctx.inject(['tools', 'systemPrompt'], scope => {
    const tools = scope.get('tools');
    if (typeof tools?.registered !== 'function') return;
    const routine = 'Default to doing the work yourself. Only adopt a coordinator role when the owner explicitly puts you in charge of coordinating this assignment. Discussing coordination, examples, screenshots, available Team tools and past delegation do not assign that role. When assigned, stay responsive: understand and relay the user’s requirements, delegate implementation to the assigned agents, track each deliverable, spot-check results and send rework back to the responsible agent. For ordinary tasks, use focused help only where it adds value. Keep one writer per target; verify results before delivery. Skip trivial splits and respect cost, capacity and user preferences.';
    const brief = 'For independent work use subagent with a self-contained task. For a focused handoff include only relevant decisions, constraints, source locations and acceptance checks. Use subagent_fork when the child needs inherited history.';
    scope.get('systemPrompt').context({ name:'harness-enhanced:long-history', order:135, required:false, interpolate:false,
      text: ({ agent }) => {
        const h = agent?.session?.header;
        if (h?.version !== 4 || h.origin === 'subagent' || h.origin === 'side' || h.delegationDepth > 0 || agent.options?.subagentDepth > 0) return '';
        const has = name => typeof tools.get === 'function' ? !!tools.get(name, agent) : tools.registered(name, agent);
        if (!has('subagent')) return '';
        const reuse = has('send_message') ? ' Prefer named children by role; resume the same child via send_message for follow-ups. Separate root sessions are not child agents.' : '';
        return `${routine}${reuse}${agent.session.seq >= LARGE_FORK && has('subagent_fork') && reuse ? ` ${brief}` : ''}`;
      } });
    scope.on('tools/execute',async ({agent,name},next)=>{
      const h=agent?.session?.header;
      const kind=name==='subagent_fork' ? 'fork' : name==='subagent' ? 'spawn' : 'tool';
      const end=lane.trace?.begin(kind,h?.id,h?.origin==='subagent');
      try { return await next(); } finally { end?.(); }
    }, {global:true});
    // Wait only after native name, route, capacity, policies and history cut
    // are fixed. Native materialize() still owns releaseSlot on every failure.
    scope.inject?.(['subagents','agents'], child=>{
      const manager=child.get('subagents')?.manager;
      if (manager?.constructor?.name!=='SubagentManager' || !Object.isExtensible(manager) ||
          typeof manager.materializeTracked!=='function' || typeof manager.trackStartup!=='function') return;
      const admit=admission(lane);
      child.effect(()=>wrap(manager,'materializeTracked',original=>async function(inputs) {
        return admit(inputs,()=>original.apply(this,arguments));
      }),'harness-enhanced: stagger inherited child activation');
    });
  });
}

function wrap(target, key, build) {
  const previous = Object.getOwnPropertyDescriptor(target, key);
  const state = { previous, retired: false };
  const fn = build(target[key]);
  fn[layer] = state;
  Object.defineProperty(target, key, {
    configurable: true, writable: true, enumerable: previous?.enumerable ?? false, value: fn,
  });
  return () => {
    state.retired = true;
    if (Object.getOwnPropertyDescriptor(target, key)?.value !== fn) return;
    let restore = previous;
    while (restore?.value?.[layer]?.retired) restore = restore.value[layer].previous;
    if (restore) Object.defineProperty(target, key, restore);
    else delete target[key];
  };
}

export function registerForkMemoryHost(ctx, lane) {
  return ctx.inject(['sessionData', 'sessionPersistence'], scope => {
    const data = scope.get('sessionData');
    const storage = scope.get('sessionPersistence');
    // These native implementation methods are specific to Desktop's v4
    // JSONL/Zstd backend. Never change SQLite, uncompressed or unknown stores.
    if (storage?.constructor?.name !== 'JsonlSessionPersistence'
      || data?.constructor?.name !== 'PersistedSessionDataService'
      || storage.compression !== 'zstd' || storage.generationFormat?.currentVersion !== 4
      || typeof storage.encodeMaterialization !== 'function'
      || typeof storage.encodeEventBatch !== 'function' || typeof data.createData !== 'function'
      || typeof data.assertLive !== 'function') return;

    scope.effect(() => wrap(storage, 'encodeMaterialization', encode => async function (meta, count, events) {
      if (!large(meta, count) || events.length <= FRAME_EVENTS) return encode.apply(this, arguments);
      // Native readers accept a header frame and a sequence of whole JSONL
      // batches. Keep publication atomic: nothing is published between frames.
      return heavy(lane ?? storage, 'encode', async () => {
        const end=lane?.trace?.begin('encode',meta.id,meta.origin==='subagent',count);
        try {
          const frames = [await encode.call(this, meta, count, [])];
          for (let i = 0; i < events.length; i += FRAME_EVENTS) {
            frames.push(await this.encodeEventBatch(events.slice(i, i + FRAME_EVENTS)));
          }
          return Buffer.concat(frames);
        } finally { end?.(); }
      });
    }), 'harness-enhanced: encode inherited events in bounded frames');

    let tail = Promise.resolve();
    scope.effect(() => wrap(data, 'createData', create => function (header, options) {
      if (!large(header, options?.inheritedEventCount) || !options?.parentSource) {
        return create.apply(this, arguments);
      }
      const ready = tail.then(async () => {
        options.signal?.throwIfAborted();
        this.assertLive(header.id);
        const end=lane?.trace?.begin('copy',header.id,header.origin==='subagent',options.inheritedEventCount);
        try { return await create.call(this, header, options); } finally { end?.(); }
      });
      tail = ready.then(() => {}, () => {});
      return ready;
    }), 'harness-enhanced: sequence large fork snapshots');
  });
}
