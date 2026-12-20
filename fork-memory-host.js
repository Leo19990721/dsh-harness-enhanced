// Limit peak memory when two background forks inherit the same large log.
// Only the copy/validation/publication phase waits. Each child still gets the
// original cut, and can execute immediately after its own creation completes.
const FRAME_EVENTS = 1024;
const LARGE_FORK = 1024;
const layer = Symbol.for('@local/dsh-harness-enhanced/fork-layer');

function large(header, count) {
  return header?.version === 4 && header.origin === 'subagent'
    && header.isSeeded === true && count >= LARGE_FORK;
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

export function registerForkMemoryHost(ctx) {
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
      const frames = [await encode.call(this, meta, count, [])];
      for (let i = 0; i < events.length; i += FRAME_EVENTS) {
        frames.push(await this.encodeEventBatch(events.slice(i, i + FRAME_EVENTS)));
      }
      return Buffer.concat(frames);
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
