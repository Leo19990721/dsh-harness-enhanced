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

// Never silently convert a fork into a blank-context child: the caller must
// supply the brief. No restriction on ordinary delegation or manual copies.
export function registerDelegation(ctx) {
  return ctx.inject(['tools', 'systemPrompt'], scope => {
    const tools = scope.get('tools');
    if (typeof tools?.registered !== 'function' || typeof tools.guard !== 'function') return;
    const long = agent => agent?.session?.header?.version === 4 && agent.session.seq >= 24000;
    const brief = 'Use subagent with a self-contained prompt (task, constraints, file paths and acceptance criteria) instead of subagent_fork to avoid copying this large history. Reuse an existing child via send_message when appropriate.';
    scope.get('systemPrompt').context({ name:'harness-enhanced:long-history', order:135, required:false, interpolate:false,
      text: ({ agent }) => long(agent) && tools.registered('subagent', agent) && tools.registered('subagent_fork', agent) ? brief : '' });
    tools.guard(({ agent, name }) => {
      if (name !== 'subagent_fork' || !agent || (!long(agent) && !underPressure())) return;
      if (tools.registered('subagent', agent)) return {
        reason: 'Memory protection: no child was started. ' + brief,
        info: { name:'HarnessError', code:'USE_INDEPENDENT_SUBAGENT' },
      };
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
        const frames = [await encode.call(this, meta, count, [])];
        for (let i = 0; i < events.length; i += FRAME_EVENTS) {
          frames.push(await this.encodeEventBatch(events.slice(i, i + FRAME_EVENTS)));
        }
        return Buffer.concat(frames);
      });
    }), 'harness-enhanced: encode inherited events in bounded frames');

    let tail = Promise.resolve();
    scope.effect(() => wrap(data, 'createData', create => function (header, options) {
      if (!large(header, options?.inheritedEventCount) || !options?.parentSource) {
        return create.apply(this, arguments);
      }
      const ready = tail.then(() => {
        options.signal?.throwIfAborted();
        this.assertLive(header.id);
        return create.call(this, header, options);
      });
      tail = ready.then(() => {}, () => {});
      return ready;
    }), 'harness-enhanced: sequence large fork snapshots');
  });
}
