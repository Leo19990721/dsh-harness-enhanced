import assert from 'node:assert/strict';
import test from 'node:test';
import { apply, discoverAllowedModelRoutes } from '../subagent-models-host.js';
import { recordProviderFailure, recordProviderSuccess } from '../subagent-diagnostics-host.js';
import { apply as applyVisibility } from '../model-visibility-host.js';

const flush = () => new Promise(resolve => setImmediate(resolve));

function createFakeContext({ providers = [], modelsByProvider = {}, fallbackAllowed = [],
  declared = [], selection = { config: { enabled: { get: () => false }, allowedModels: { get: () => fallbackAllowed } } },
} = {}) {
  const listeners = new Map();
  const cleanups = [];
  const llm = {
    listProviders: () => providers,
    listConfigurableProviders: () => declared.map(provider => ({ provider, declared: true })),
    async listModels(providerId) {
      const entry = modelsByProvider[providerId];
      if (typeof entry === 'function') return entry();
      return entry ?? [];
    },
  };
  const ctx = {
    llm,
    fiber: { active: true },
    get(key) {
      if (key === 'llm') return llm;
      if (key === 'subagentModelSelection') return selection;
      return undefined;
    },
    effect(fn) {
      const dispose = fn();
      if (typeof dispose === 'function') cleanups.push(dispose);
      return dispose;
    },
    on(event, listener, options) {
      const list = listeners.get(event) ?? [];
      if (options === true || options?.prepend === true) list.unshift(listener);
      else list.push(listener);
      listeners.set(event, list);
      return () => {
        const index = list.indexOf(listener);
        if (index >= 0) list.splice(index, 1);
      };
    },
    async emitSerial(event, payload) {
      for (const listener of [...(listeners.get(event) ?? [])]) {
        await listener(payload);
      }
    },
    dispose() {
      ctx.fiber.active = false;
      while (cleanups.length) cleanups.pop()();
      listeners.clear();
    },
  };
  return ctx;
}

function createFakeSession({ origin = undefined, firstLiveSeq = 0, events = [] } = {}) {
  const log = [...events];
  return {
    header: { origin },
    firstLiveSeq,
    get cursor() { return log.length - 1; },
    eventAt(seq) { return log[seq]; },
    append(type, data) { log.push({ type, data }); },
    log,
  };
}

test('prepends before native listener and discovers newly added future models dynamically', async () => {
  const modelsByProvider = {
    codex: [{ id: 'gpt-6.2-sol' }, { id: 'gpt-6.2-astra' }],
    antigravity: [{ id: 'gemini-4-neon' }],
  };
  const ctx = createFakeContext({
    providers: [{ id: 'codex' }, { id: 'antigravity' }],
    modelsByProvider,
  });

  // Simulate native SubagentModelSelectionConfig registered BEFORE our plugin
  let nativeWrites = 0;
  ctx.on('agent/created', async ({ agent }) => {
    const hasPolicy = agent.session.log.some(e => e.type === 'subagent/model-selection-policy');
    if (hasPolicy) return;
    nativeWrites++;
    agent.session.append('subagent/model-selection-policy', {
      allowedModels: [{ provider: 'codex', model: 'gpt-6.2-sol' }],
    });
  });

  apply(ctx);

  const session1 = createFakeSession();
  await ctx.emitSerial('agent/created', { agent: { session: session1, options: { provider: 'antigravity', model: 'gemini-4-neon' } } });
  assert.equal(nativeWrites, 0);
  assert.equal(session1.log.length, 1);
  assert.deepEqual(session1.log[0].data.allowedModels, [
    { provider: 'codex', model: 'gpt-6.2-sol' },
    { provider: 'codex', model: 'gpt-6.2-astra' },
    { provider: 'antigravity', model: 'gemini-4-neon' },
  ]);

  // Simulate brand-new future models and a brand-new provider arriving later at runtime
  modelsByProvider.codex.push({ id: 'gpt-7.0-nova' });
  modelsByProvider.deepseek = [{ id: 'deepseek-v4' }];
  ctx.llm.listProviders = () => [{ id: 'codex' }, { id: 'antigravity' }, { id: 'deepseek' }];

  const session2 = createFakeSession();
  await ctx.emitSerial('agent/created', { agent: { session: session2 } });
  assert.equal(nativeWrites, 0);
  assert.equal(session2.log.length, 1);
  assert.deepEqual(session2.log[0].data.allowedModels, [
    { provider: 'codex', model: 'gpt-6.2-sol' },
    { provider: 'codex', model: 'gpt-6.2-astra' },
    { provider: 'codex', model: 'gpt-7.0-nova' },
    { provider: 'antigravity', model: 'gemini-4-neon' },
    { provider: 'deepseek', model: 'deepseek-v4' },
  ]);
  ctx.dispose();
});

test('failing or slow provider falls back to cache without blocking other providers', async () => {
  let failCodex = false;
  const ctx = createFakeContext({
    providers: [{ id: 'codex' }, { id: 'antigravity' }, { id: 'slow' }],
    modelsByProvider: {
      codex: () => {
        if (failCodex) throw new Error('temporary network failure');
        return [{ id: 'gpt-6.2-sol' }];
      },
      antigravity: [{ id: 'gemini-4-neon' }],
      slow: () => new Promise(() => {}),
    },
  });
  const cache = new Map();

  const first = await discoverAllowedModelRoutes(ctx, undefined, cache, { timeoutMs: 40 });
  assert.deepEqual(first, [
    { provider: 'codex', model: 'gpt-6.2-sol' },
    { provider: 'antigravity', model: 'gemini-4-neon' },
  ]);

  failCodex = true;
  const second = await discoverAllowedModelRoutes(ctx, undefined, cache, { timeoutMs: 40 });
  assert.deepEqual(second, [
    { provider: 'codex', model: 'gpt-6.2-sol' },
    { provider: 'antigravity', model: 'gemini-4-neon' },
  ]);
  ctx.dispose();
});

test('empty fulfilled model list clears stale cache for logged-out provider', async () => {
  let models = [{ id: 'gemini-4-neon' }];
  const ctx = createFakeContext({
    providers: [{ id: 'antigravity' }],
    modelsByProvider: { antigravity: () => models },
  });
  const cache = new Map();

  const before = await discoverAllowedModelRoutes(ctx, undefined, cache);
  assert.deepEqual(before, [{ provider: 'antigravity', model: 'gemini-4-neon' }]);

  models = [];
  const after = await discoverAllowedModelRoutes(ctx, undefined, cache);
  assert.deepEqual(after, []);
  assert.equal(cache.has('antigravity'), false);
  ctx.dispose();
});

test('skips child subagent sessions, seeded sessions, and already-authorized sessions, while authorizing old sessions without policy', async () => {
  const ctx = createFakeContext({
    providers: [{ id: 'codex' }],
    modelsByProvider: { codex: [{ id: 'gpt-6.2-sol' }] },
  });
  apply(ctx);

  const child = createFakeSession({ origin: 'subagent' });
  const seeded = createFakeSession({ events: [{ type: 'session/end-seed', data: {} }] });
  const preAuthorized = createFakeSession({
    events: [{ type: 'subagent/model-selection-policy', data: { allowedModels: [{ provider: 'x', model: 'y' }] } }],
  });

  for (const session of [child, seeded, preAuthorized]) {
    const before = session.log.length;
    await ctx.emitSerial('agent/created', { agent: { session } });
    assert.equal(session.log.length, before);
  }

  // Existing pre-policy session (firstLiveSeq > 0, no policy event yet) receives live models
  const oldSession = createFakeSession({
    firstLiveSeq: 3,
    events: [{ type: 'turn/start', data: { turn: 1 } }, { type: 'turn/end', data: { turn: 1 } }],
  });
  await ctx.emitSerial('agent/created', { agent: { session: oldSession } });
  const added = oldSession.log.filter(e => e.type === 'subagent/model-selection-policy');
  assert.equal(added.length, 1);
  assert.deepEqual(added[0].data.allowedModels, [{ provider: 'codex', model: 'gpt-6.2-sol' }]);
  ctx.dispose();
});

test('merges configured fallback routes for registered providers and active parent route without duplicates', async () => {
  const ctx = createFakeContext({
    providers: [{ id: 'custom' }, { id: 'codex' }],
    declared: ['custom', 'removed-provider'],
    modelsByProvider: { custom: [], codex: [{ id: 'gpt-6.2-sol' }] },
    fallbackAllowed: [
      { provider: 'custom', model: 'my-private-model' },
      { provider: 'removed-provider', model: 'ghost-model' },
    ],
  });
  const routes = await discoverAllowedModelRoutes(ctx, {
    options: { provider: 'codex', model: 'gpt-6.2-sol' },
  });
  assert.deepEqual(routes, [
    { provider: 'codex', model: 'gpt-6.2-sol' },
    { provider: 'custom', model: 'my-private-model' },
  ]);
  ctx.dispose();
});

test('H2: filters only 4 explicit hard-failure codes, never drops parent provider or last available provider, and never mixes provider/model across sources', async () => {
  const now = 1_700_000_000_000;
  const ctx = createFakeContext({
    providers: [{ id: 'codex' }, { id: 'antigravity' }, { id: 'claude' }, { id: 'epai' }],
    modelsByProvider: {
      codex: [{ id: 'gpt-6.2-sol' }, { id: 'gpt-6.2-astra' }],
      antigravity: [{ id: 'gemini-4-neon' }],
      claude: [{ id: 'claude-4-sonnet' }],
      epai: [{ id: 'epai-pro' }],
    },
    fallbackAllowed: [
      { provider: 'claude', model: 'claude-fallback' },
    ],
  });

  // Hard failures on claude and codex; ordinary AUTH on epai (must NOT be filtered!)
  recordProviderFailure(ctx, 'claude', { code: 'ACCOUNT_TOKEN_INVALID', status: 401, message: 'expired' }, now - 1_000);
  recordProviderFailure(ctx, 'codex', { code: 'ACCOUNT_QUOTA_EXCEEDED', status: 429, message: 'quota depleted' }, now - 1_000);
  recordProviderFailure(ctx, 'epai', { code: 'AUTH', status: 401, message: 'transient auth' }, now - 1_000);

  // Parent is on codex/gpt-6.2-sol: claude is filtered out, epai (ordinary AUTH) stays,
  // and parent provider codex is NEVER filtered out (both codex models remain).
  const routes = await discoverAllowedModelRoutes(
    ctx,
    { model: { current: () => ({ provider: 'codex', model: 'gpt-6.2-sol' }) } },
    new Map(),
    { now, healthCooldownMs: 60_000 },
  );
  assert.deepEqual(routes, [
    { provider: 'codex', model: 'gpt-6.2-sol' },
    { provider: 'codex', model: 'gpt-6.2-astra' },
    { provider: 'antigravity', model: 'gemini-4-neon' },
    { provider: 'epai', model: 'epai-pro' },
  ]);

  // After claude succeeds, it is immediately re-admitted
  recordProviderSuccess(ctx, 'claude', 'claude-4-sonnet', now + 100);
  const afterRecovery = await discoverAllowedModelRoutes(
    ctx,
    undefined,
    new Map(),
    { now: now + 200, healthCooldownMs: 60_000 },
  );
  assert.deepEqual(afterRecovery, [
    { provider: 'antigravity', model: 'gemini-4-neon' },
    { provider: 'claude', model: 'claude-4-sonnet' }, // configured, unlisted subscription ids are not static routes
    { provider: 'epai', model: 'epai-pro' },
  ]);

  // Never filter out the last available provider even when all available providers are hard-failing
  const singleCtx = createFakeContext({
    providers: [{ id: 'codex' }],
    modelsByProvider: { codex: [{ id: 'gpt-6.2-sol' }] },
  });
  recordProviderFailure(singleCtx, 'codex', { code: 'ACCOUNT_SIGN_IN_REQUIRED', status: 401, message: 'login' }, now - 100);
  const lastKept = await discoverAllowedModelRoutes(singleCtx, undefined, new Map(), { now, healthCooldownMs: 60_000 });
  assert.deepEqual(lastKept, [{ provider: 'codex', model: 'gpt-6.2-sol' }]);

  // Atomic { provider, model } selection: partial model.current() with only provider MUST NOT pair with options.model of another provider!
  const atomicCtx = createFakeContext({
    providers: [{ id: 'antigravity' }],
    modelsByProvider: { antigravity: [{ id: 'gemini-4-neon' }] },
  });
  const atomicRoutes = await discoverAllowedModelRoutes(
    atomicCtx,
    {
      model: { current: () => ({ provider: 'antigravity' }) },
      options: { provider: 'codex', model: 'gpt-6.2-sol' },
    },
  );
  assert.deepEqual(atomicRoutes, [{ provider: 'antigravity', model: 'gemini-4-neon' }]);
  assert.equal(
    atomicRoutes.some(r => r.provider === 'antigravity' && r.model === 'gpt-6.2-sol'),
    false,
    'must never synthesize cross-provider pair',
  );

  ctx.dispose();
  singleCtx.dispose();
  atomicCtx.dispose();
});

test('coalesces topology bursts and never reauthorizes a signed-out route from late discovery', async () => {
  const first = Promise.withResolvers();
  let calls = 0;
  const ctx = createFakeContext({ providers: [{ id: 'codex' }], modelsByProvider: {
    codex() {
      if (++calls === 1) return first.promise;
      if (calls === 2) return [];
      throw new Error('network unavailable');
    },
  } });
  apply(ctx);
  await flush();
  await Promise.all([ctx.emitSerial('llm/adapters-updated'), ctx.emitSerial('llm/models-updated', 'codex'), ctx.emitSerial('llm/models-updated', 'codex')]);
  await flush();
  first.resolve([{ id: 'before-logout' }]);
  await flush();
  assert.equal(calls, 2, 'one warm-up for the burst');
  const session = createFakeSession();
  await ctx.emitSerial('agent/created', { agent: { session, options: { provider: 'other', model: 'parent' } } });
  assert.deepEqual(session.log, [], 'neither a signed-out provider nor an unregistered parent can be granted');
  ctx.dispose();
});

test('changed provider and unchanged providers are independent during discovery', async () => {
  const calls = { primary: 0, other: 0 };
  const ctx = createFakeContext({ providers: [{ id: 'primary' }, { id: 'other' }], modelsByProvider: {
    primary() { calls.primary++; return [{ id: 'live' }]; }, other() { calls.other++; return []; },
  } });
  apply(ctx);
  await new Promise(resolve => setImmediate(resolve));
  await ctx.emitSerial('llm/models-updated', 'primary');
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(calls, { primary: 2, other: 1 });
  ctx.dispose();
});

test('live empty model list clears cache and never resurrects stale models even on subsequent discovery failure', async () => {
  let state = 'populated';
  const ctx = createFakeContext({
    providers: [{ id: 'codex' }, { id: 'antigravity' }],
    modelsByProvider: {
      codex: () => {
        if (state === 'populated') return [{ id: 'gpt-6.2-sol' }];
        if (state === 'empty') return [];
        throw new Error('temporary failure');
      },
      antigravity: [{ id: 'gemini-4-neon' }],
    },
  });
  const cache = new Map();

  assert.deepEqual(await discoverAllowedModelRoutes(ctx, undefined, cache), [
    { provider: 'codex', model: 'gpt-6.2-sol' },
    { provider: 'antigravity', model: 'gemini-4-neon' },
  ]);

  state = 'empty';
  assert.deepEqual(await discoverAllowedModelRoutes(ctx, undefined, cache), [
    { provider: 'antigravity', model: 'gemini-4-neon' },
  ]);
  assert.equal(cache.has('codex'), false);

  state = 'error';
  assert.deepEqual(await discoverAllowedModelRoutes(ctx, undefined, cache), [
    { provider: 'antigravity', model: 'gemini-4-neon' },
  ]);
  ctx.dispose();
});

const live = { provider: 'main', model: 'live' };
const hidden = { provider: 'main', model: 'hidden' };
const custom = { provider: 'gateway', model: 'static' };
const loggedOut = { provider: 'subscription', model: 'old' };
const catalog = () => ({
  providers: [{ id: 'main' }, { id: 'gateway' }, { id: 'subscription' }],
  declared: ['gateway'],
  modelsByProvider: { main: [{ id: 'live' }, { id: 'hidden' }], gateway: [], subscription: [] },
});

function modernContext(options = catalog()) {
  class NativeSelection {
    allowedRoutes() { return this.routes; }
    defaultRoute() { return custom; }
  }
  const selection = new NativeSelection();
  const ctx = createFakeContext({ ...options, selection });
  return { ctx, selection, NativeSelection };
}

test('no Host settings service or disabled enhancement: no speculative policy and no provider access', async () => {
  for (const selection of [null, { allowedRoutes: () => [live] }]) {
    let reads = 0;
    const ctx = createFakeContext({ providers: [{ id: 'main' }], selection,
      modelsByProvider: { main: () => { reads++; return [{ id: 'live' }]; } } });
    const session = createFakeSession();
    apply(ctx, { enabled: selection === null });
    await ctx.emitSerial('agent/created', { agent: { session } });
    await flush();
    assert.equal(reads, 0);
    assert.deepEqual(session.log, []);
    ctx.dispose();
  }
});

test('modern Host grants are synchronous, scoped, live, and capped by the exact native selection', async () => {
  const { ctx, selection, NativeSelection } = modernContext();
  const original = NativeSelection.prototype.allowedRoutes;
  const session = createFakeSession();
  apply(ctx);
  applyVisibility(ctx, { hiddenModels: { main: ['hidden'], gateway: ['private'] } });
  await ctx.emitSerial('agent/created', { agent: { session, options: hidden } });
  await flush();
  assert.deepEqual(session.log, []);
  assert.equal(NativeSelection.prototype.allowedRoutes, original);
  assert.equal(new NativeSelection().allowedRoutes(), undefined);
  assert.equal(selection.defaultRoute(), custom);
  assert.deepEqual(selection.allowedRoutes(), [live]);
  selection.allowedRoutes()[0].model = 'forged';
  assert.deepEqual(selection.allowedRoutes(), [live]);
  selection.routes = Object.freeze([hidden, loggedOut, custom, { ...custom, model: 'private' }]);
  assert.deepEqual(selection.allowedRoutes(), [custom]);
  selection.routes = [loggedOut];
  assert.deepEqual(selection.allowedRoutes(), [], 'undefined would grant the parent instead');
  selection.routes = undefined;
  assert.deepEqual(selection.allowedRoutes(), [live]);
  await ctx.emitSerial('llm/models-updated', 'main');
  assert.deepEqual(selection.allowedRoutes(), [], 'invalidation must be synchronous');
  await flush();
  assert.deepEqual(selection.allowedRoutes(), [live]);
  ctx.dispose();
  assert.equal(Object.hasOwn(selection, 'allowedRoutes'), false);
  assert.equal(selection.allowedRoutes(), undefined);
});

test('modern creation retries failed startup and prevents late same-generation warmup from undoing logout', async () => {
  const startup = Promise.withResolvers();
  let calls = 0;
  const { ctx, selection } = modernContext({ providers: [{ id: 'main' }], modelsByProvider: { main() {
    if (++calls === 1) return startup.promise;
    if (calls === 2) return [];
    if (calls === 3) throw new Error('offline');
    return [{ id: 'live' }];
  } } });
  apply(ctx);
  await flush();
  const session = createFakeSession();
  const create = () => ctx.emitSerial('agent/created', { agent: { session } });
  await create();
  startup.resolve([{ id: 'retired' }]);
  await flush();
  await create();
  assert.deepEqual(selection.allowedRoutes(), []);
  await create();
  assert.deepEqual(selection.allowedRoutes(), [live]);
  assert.deepEqual(session.log, []);
  ctx.dispose();
});

test('modern disabled selection never reads an inactive stored allowlist, even for custom gateways', async () => {
  const { ctx, selection } = modernContext();
  selection.config = { allowedModels: { get() { assert.fail('the native setting is disabled'); } } };
  apply(ctx);
  await flush();
  assert.deepEqual(selection.allowedRoutes(), [live, hidden]);
  ctx.dispose();
});

test('modern Host native validation errors propagate; teardown preserves a later service decorator', async () => {
  const { ctx, selection } = modernContext();
  const original = () => { throw new Error('INVALID_MODEL_SELECTION_SETTINGS'); };
  selection.allowedRoutes = original;
  apply(ctx);
  await flush();
  assert.throws(() => selection.allowedRoutes(), /INVALID_MODEL_SELECTION_SETTINGS/);
  const enhanced = selection.allowedRoutes;
  const later = () => enhanced();
  selection.allowedRoutes = later;
  ctx.dispose();
  assert.equal(selection.allowedRoutes, later);
  assert.throws(() => selection.allowedRoutes(), /INVALID_MODEL_SELECTION_SETTINGS/);
});

test('overlapping live Host plugins restore the original method after out-of-order unload', async () => {
  const { ctx, selection, NativeSelection } = modernContext();
  const other = createFakeContext({ ...catalog(), selection });
  apply(ctx);
  apply(other);
  await flush();
  ctx.dispose();
  assert.deepEqual(selection.allowedRoutes(), [live, hidden]);
  other.dispose();
  assert.equal(selection.allowedRoutes, NativeSelection.prototype.allowedRoutes);
  assert.ok(!Object.hasOwn(selection, 'allowedRoutes'));
});

test('standalone discovery respects enabled native manual selection on either Host', async () => {
  for (const selection of [
    { config: { enabled: { get: () => true }, allowedModels: { get: () => [live] } } },
    { allowedRoutes: () => [live] },
  ]) {
    const ctx = createFakeContext({ ...catalog(), selection });
    assert.deepEqual(await discoverAllowedModelRoutes(ctx), [live]);
    ctx.dispose();
  }
});

test('legacy discovery does not re-add hidden, signed-out or unregistered routes via parent or settings', async () => {
  const ctx = createFakeContext({ ...catalog(), fallbackAllowed: [hidden, loggedOut, custom, { ...custom, model: 'private' }] });
  applyVisibility(ctx, { hiddenModels: { main: ['hidden'], gateway: ['private'] } });
  for (const options of [hidden, loggedOut, { ...live, model: 'unknown' }, { provider: 'removed', model: 'unknown' }]) {
    assert.deepEqual(await discoverAllowedModelRoutes(ctx, { options }), [live, custom]);
  }
  ctx.llm.listProviders = () => [];
  assert.deepEqual(await discoverAllowedModelRoutes(ctx, { options: custom }), []);
  ctx.dispose();
});

test('explicit sign-out errors revoke cached routes including the parent, unlike transient lookup failures', async () => {
  const modelsByProvider = { main: [{ id: 'live' }] };
  const ctx = createFakeContext({ providers: [{ id: 'main' }], modelsByProvider });
  const cache = new Map();
  assert.deepEqual(await discoverAllowedModelRoutes(ctx, undefined, cache), [live]);
  modelsByProvider.main = () => { throw Object.assign(new Error('signed out'), { code: 'ACCOUNT_SIGN_IN_REQUIRED' }); };
  assert.deepEqual(await discoverAllowedModelRoutes(ctx, { options: live }, cache), []);
  assert.equal(cache.has('main'), false);
  ctx.dispose();
});

test('static exceptions need a successfully empty catalog, not a catalog excluding a configured model', async () => {
  const { ctx, selection } = modernContext({ ...catalog(), modelsByProvider: { gateway: [{ id: 'whitelisted' }] } });
  selection.routes = [custom, { provider: 'gateway', model: 'whitelisted' }];
  apply(ctx);
  await flush();
  assert.deepEqual(selection.allowedRoutes(), [{ provider: 'gateway', model: 'whitelisted' }]);
  ctx.dispose();
});

test('a gateway catalog hidden across stacked visibility layers is not an empty static catalog', async () => {
  const modelsByProvider = { gateway: [{ id: 'private' }] };
  const { ctx, selection } = modernContext({ ...catalog(), modelsByProvider });
  selection.routes = [custom];
  applyVisibility(ctx, { hiddenModels: { gateway: ['private'] } });
  applyVisibility(ctx, { hiddenModels: { gateway: ['other'] } });
  apply(ctx);
  await flush();
  assert.deepEqual(await ctx.llm.listModels('gateway'), []);
  assert.deepEqual(selection.allowedRoutes(), []);
  modelsByProvider.gateway = [];
  await ctx.emitSerial('llm/models-updated', 'gateway');
  await flush();
  assert.deepEqual(selection.allowedRoutes(), [custom]);
  ctx.dispose();
});

test('same-generation late warmup cannot resurrect a newer empty catalog after another lookup fails', async () => {
  const first = Promise.withResolvers();
  let calls = 0;
  const ctx = createFakeContext({ providers: [{ id: 'main' }], modelsByProvider: { main() {
    if (++calls === 1) return first.promise;
    if (calls === 2) return [];
    throw new Error('offline');
  } } });
  apply(ctx);
  await flush();
  const session = createFakeSession();
  await ctx.emitSerial('agent/created', { agent: { session } });
  assert.equal(calls, 2);
  assert.deepEqual(session.log, []);
  first.resolve([{ id: 'stale' }]);
  await flush();
  await ctx.emitSerial('agent/created', { agent: { session } });
  assert.equal(calls, 3);
  assert.deepEqual(session.log, []);
  ctx.dispose();
});

test('first legacy authorization waits for a replacement catalog before committing exactly once', async () => {
  const before = Promise.withResolvers(), after = Promise.withResolvers();
  let calls = 0;
  const ctx = createFakeContext({ providers: [{ id: 'main' }, { id: 'changed' }], modelsByProvider: {
    main: [{ id: 'live' }], changed: () => [[], before.promise, after.promise][calls++],
  } });
  apply(ctx, { timeoutMs: 500 });
  await flush();
  const session = createFakeSession();
  const creating = ctx.emitSerial('agent/created', { agent: { session, options: live } });
  await flush();
  await ctx.emitSerial('llm/models-updated', 'changed');
  before.resolve([{ id: 'stale' }]);
  await flush();
  assert.deepEqual(session.log, [], 'do not seal a narrow parent-only policy between catalog generations');
  after.resolve([{ id: 'new' }]);
  await creating;
  assert.equal(calls, 3);
  assert.deepEqual(session.log.map(event => event.data.allowedModels), [[live, { provider: 'changed', model: 'new' }]]);
  ctx.dispose();
});

test('legacy first grant follows provider replacement even when the obsolete query never settles', async () => {
  const before = Promise.withResolvers(), after = Promise.withResolvers();
  const providers = [{ id: 'main' }, { id: 'removed' }];
  const ctx = createFakeContext({ providers, modelsByProvider: {
    main: [{ id: 'live' }], removed: () => before.promise, added: () => after.promise,
  } });
  apply(ctx, { timeoutMs: 500 });
  await flush();
  const session = createFakeSession();
  const creating = ctx.emitSerial('agent/created', { agent: { session } });
  await flush();
  providers[1] = { id: 'added' };
  await ctx.emitSerial('llm/adapters-updated');
  await flush();
  assert.deepEqual(session.log, []);
  after.resolve([{ id: 'new' }]);
  await creating;
  assert.deepEqual(session.log.map(event => event.data.allowedModels), [[live, { provider: 'added', model: 'new' }]]);
  ctx.dispose();
});

test('legacy creation has a deadline, does not seal an unresolved replacement or override a concurrent grant', async () => {
  for (const mode of ['timeout', 'granted', 'abort']) {
    const before = Promise.withResolvers(), after = Promise.withResolvers();
    let calls = 0;
    const ctx = createFakeContext({ providers: [{ id: 'main' }, { id: 'changed' }], modelsByProvider: {
      main: [{ id: 'live' }], changed: () => [[], before.promise, after.promise][calls++],
    } });
    apply(ctx, { timeoutMs: 60 });
    await flush();
    const session = createFakeSession();
    const controller = new AbortController();
    const creating = ctx.emitSerial('agent/created', { agent: { session }, signal: controller.signal });
    await flush();
    await ctx.emitSerial('llm/adapters-updated');
    before.resolve([{ id: 'stale' }]);
    if (mode === 'granted') session.append('subagent/model-selection-policy', { allowedModels: [live] });
    if (mode === 'abort') controller.abort();
    if (mode !== 'timeout') after.resolve([{ id: 'new' }]);
    const stop = AbortSignal.timeout(1000);
    await Promise.race([creating, new Promise((_, reject) => stop.addEventListener('abort', () => reject(stop.reason)))]);
    assert.deepEqual(session.log.map(event => event.data.allowedModels), mode === 'granted' ? [[live]] : []);
    ctx.dispose();
  }
});
