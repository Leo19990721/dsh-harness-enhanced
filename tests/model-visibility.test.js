import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import {
  apply as applyModelVisibility,
  inject,
  MODEL_VISIBILITY_WRAPPER_SYMBOL,
  name,
  normalizeHiddenModels,
  isModelHidden,
} from '../model-visibility-host.js';
import {
  apply as applySubagentModels,
  discoverAllowedModelRoutes,
} from '../subagent-models-host.js';

function createFakeContext({ providers = [], modelsByProvider = {}, usePrototypeLlm = false } = {}) {
  const listeners = new Map();
  const cleanups = [];
  const emitted = [];

  class FakeLlm {
    listProviders() {
      return providers;
    }

    async listModels(providerId) {
      const entry = modelsByProvider[providerId];
      if (typeof entry === 'function') return entry(providerId);
      return entry ?? [];
    }

    resolveModelInfo(providerId, modelId) {
      return { provider: providerId, model: modelId, resolved: true };
    }

    async stream(request) {
      return { streamed: true, provider: request.provider, model: request.model };
    }
  }

  const llm = usePrototypeLlm
    ? new FakeLlm()
    : {
      listProviders: () => providers,
      async listModels(providerId) {
        const entry = modelsByProvider[providerId];
        if (typeof entry === 'function') return entry(providerId);
        return entry ?? [];
      },
      resolveModelInfo: (providerId, modelId) => ({ provider: providerId, model: modelId, resolved: true }),
      stream: async request => ({ streamed: true, provider: request.provider, model: request.model }),
    };

  const ctx = {
    llm,
    fiber: { active: true },
    emitted,
    get(key) {
      if (key === 'llm') return llm;
      if (key === 'subagentModelSelection') return { config: { enabled: { get: () => false }, allowedModels: { get: () => [] } } };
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
    emit(event, ...args) {
      emitted.push({ event, args });
      for (const listener of [...(listeners.get(event) ?? [])]) {
        listener(...args);
      }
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
  return { ctx, FakeLlm };
}

function createFakeSession({ origin = undefined, events = [] } = {}) {
  const log = [...events];
  return {
    header: { origin },
    firstLiveSeq: 0,
    get cursor() { return log.length - 1; },
    eventAt(seq) { return log[seq]; },
    append(type, data) { log.push({ type, data }); },
    log,
  };
}

test('exports expected plugin metadata', () => {
  assert.equal(name, 'harness-enhanced-model-visibility');
  assert.deepEqual(inject, ['llm']);
});

test('hides denylisted models per provider while keeping other models, resolveModelInfo, and stream untouched', async () => {
  const deepseekList = [{ id: 'deepseek-v4' }, { id: 'deepseek-v4-pro' }];
  const agyList = [
    { id: 'gemini-4-neon' },
    { id: 'gemini-4-carbon' },
    { id: 'gemini-4-hydrogen' },
    { id: 'claude-sonnet-5-5' },
  ];
  const codexList = [{ id: 'gpt-6.2-sol' }, { id: 'gpt-6.2-astra' }, { id: 'gpt-5.1-codex' }];
  const claudeList = [{ id: 'claude-opus-4-6' }];

  const { ctx } = createFakeContext({
    providers: [{ id: 'deepseek-account' }, { id: 'antigravity' }, { id: 'codex' }, { id: 'claude' }],
    modelsByProvider: {
      'deepseek-account': deepseekList,
      antigravity: agyList,
      codex: codexList,
      claude: claudeList,
    },
  });

  const origResolve = ctx.llm.resolveModelInfo;
  const origStream = ctx.llm.stream;

  applyModelVisibility(ctx, {
    hiddenModels: {
      'deepseek-account': ['deepseek-v4-pro'],
      antigravity: ['gemini-4-carbon', 'gemini-4-hydrogen', 'claude-sonnet-5-5'],
      codex: ['gpt-5.1-codex'],
    },
  });

  assert.deepEqual(await ctx.llm.listModels('deepseek-account'), [{ id: 'deepseek-v4' }]);
  assert.deepEqual(await ctx.llm.listModels('antigravity'), [{ id: 'gemini-4-neon' }]);
  assert.deepEqual(await ctx.llm.listModels('codex'), [{ id: 'gpt-6.2-sol' }, { id: 'gpt-6.2-astra' }]);
  assert.deepEqual(await ctx.llm.listModels('claude'), [{ id: 'claude-opus-4-6' }]);

  // Source arrays returned by providers must never be mutated.
  assert.equal(deepseekList.length, 2);
  assert.equal(agyList.length, 4);
  assert.equal(codexList.length, 3);

  // Core model resolution and streaming remain completely untouched for hidden models.
  assert.equal(ctx.llm.resolveModelInfo, origResolve);
  assert.equal(ctx.llm.stream, origStream);
  assert.deepEqual(ctx.llm.resolveModelInfo('deepseek-account', 'deepseek-v4-pro'), {
    provider: 'deepseek-account',
    model: 'deepseek-v4-pro',
    resolved: true,
  });
  assert.deepEqual(await ctx.llm.stream({ provider: 'antigravity', model: 'gemini-4-carbon' }), {
    streamed: true,
    provider: 'antigravity',
    model: 'gemini-4-carbon',
  });

  ctx.dispose();
});

test('unknown future models pass through automatically without being hidden', async () => {
  const modelsByProvider = {
    'deepseek-account': [{ id: 'deepseek-v4-pro' }, { id: 'deepseek-v4' }],
    antigravity: [{ id: 'gemini-4-carbon' }, { id: 'gemini-4-neon' }],
    codex: [{ id: 'gpt-5.1-codex' }, { id: 'gpt-6.2-sol' }],
  };
  const { ctx } = createFakeContext({
    providers: [{ id: 'deepseek-account' }, { id: 'antigravity' }, { id: 'codex' }],
    modelsByProvider,
  });

  applyModelVisibility(ctx, {
    hiddenModels: {
      'deepseek-account': ['deepseek-v4-pro'],
      antigravity: ['gemini-4-carbon'],
      codex: ['gpt-5.1-codex'],
    },
  });

  // Brand-new models released later appear immediately without changing config.
  modelsByProvider['deepseek-account'].push({ id: 'deepseek-v5-preview' });
  modelsByProvider.antigravity.push({ id: 'gemini-5-nova' });
  modelsByProvider.codex.push({ id: 'gpt-7.0-orbit' });
  modelsByProvider['future-provider'] = [{ id: 'future-model-1' }];

  assert.deepEqual(await ctx.llm.listModels('deepseek-account'), [
    { id: 'deepseek-v4' },
    { id: 'deepseek-v5-preview' },
  ]);
  assert.deepEqual(await ctx.llm.listModels('antigravity'), [
    { id: 'gemini-4-neon' },
    { id: 'gemini-5-nova' },
  ]);
  assert.deepEqual(await ctx.llm.listModels('codex'), [
    { id: 'gpt-6.2-sol' },
    { id: 'gpt-7.0-orbit' },
  ]);
  assert.deepEqual(await ctx.llm.listModels('future-provider'), [
    { id: 'future-model-1' },
  ]);

  ctx.dispose();
});

test('tolerates empty or malformed config, deduplicates IDs, and supports Cordis Volatile .get()', async () => {
  assert.equal(normalizeHiddenModels(undefined).size, 0);
  assert.equal(normalizeHiddenModels(null).size, 0);
  assert.equal(normalizeHiddenModels('bad').size, 0);
  assert.equal(normalizeHiddenModels(['not-a-record']).size, 0);

  const normalized = normalizeHiddenModels({
    '': ['ignored'],
    '   ': ['ignored'],
    codex: ['gpt-5.1-codex', ' gpt-5.1-codex ', '', '   ', null, 42, undefined],
    ' codex ': ['gpt-5.1-codex', 'gpt-5.2-old'],
    invalidList: 'gpt-not-an-array',
    emptyAfterTrim: ['', '  ', null],
    volatileProvider: {
      get: () => ['m1', { get: () => 'm2' }, 'm1', ''],
    },
  });

  assert.deepEqual([...normalized.keys()], ['codex', 'volatileProvider']);
  assert.deepEqual([...normalized.get('codex')], ['gpt-5.1-codex', 'gpt-5.2-old']);
  assert.deepEqual([...normalized.get('volatileProvider')], ['m1', 'm2']);

  // Empty/invalid config does not wrap listModels or emit events.
  const { ctx: emptyCtx } = createFakeContext({
    modelsByProvider: { codex: [{ id: 'gpt-6.2-sol' }] },
  });
  const origFn = emptyCtx.llm.listModels;
  applyModelVisibility(emptyCtx, { hiddenModels: {} });
  applyModelVisibility(emptyCtx, { hiddenModels: { codex: ['', null, 123] } });
  applyModelVisibility(emptyCtx, undefined);
  assert.equal(emptyCtx.llm.listModels, origFn);
  assert.equal(emptyCtx.emitted.length, 0);
  emptyCtx.dispose();

  // Cordis Volatile config via .get() works end-to-end.
  const { ctx: volatileCtx } = createFakeContext({
    modelsByProvider: {
      'deepseek-account': [{ id: 'deepseek-v4-pro' }, { id: 'deepseek-v4' }],
      antigravity: [{ id: 'gemini-4-carbon' }, { id: 'gemini-4-neon' }],
    },
  });
  const volatileConfig = {
    get: () => ({
      hiddenModels: {
        get: () => ({
          'deepseek-account': ['deepseek-v4-pro', 'deepseek-v4-pro'],
          antigravity: { get: () => ['gemini-4-carbon'] },
        }),
      },
    }),
  };

  applyModelVisibility(volatileCtx, volatileConfig);
  assert.deepEqual(await volatileCtx.llm.listModels('deepseek-account'), [{ id: 'deepseek-v4' }]);
  assert.deepEqual(await volatileCtx.llm.listModels('antigravity'), [{ id: 'gemini-4-neon' }]);
  volatileCtx.dispose();
});

test('emits llm/models-updated after mount and after unload restoration, and tolerates listener errors', async () => {
  const { ctx } = createFakeContext({
    modelsByProvider: {
      'deepseek-account': [{ id: 'deepseek-v4-pro' }, { id: 'deepseek-v4' }],
      codex: [{ id: 'gpt-5.1-codex' }, { id: 'gpt-6.2-sol' }],
    },
  });

  const observed = [];
  ctx.on('llm/models-updated', providerId => {
    // Listener throws on codex to verify mount/unload stays resilient.
    const resultPromise = ctx.llm.listModels(providerId);
    observed.push({ providerId, resultPromise });
    if (providerId === 'codex') throw new Error('downstream UI hiccup');
  });

  const origListModels = ctx.llm.listModels;
  const dispose = applyModelVisibility(ctx, {
    hiddenModels: {
      'deepseek-account': ['deepseek-v4-pro'],
      codex: ['gpt-5.1-codex'],
    },
  });
  assert.equal(dispose, undefined);
  assert.notEqual(ctx.llm.listModels, origListModels);

  assert.deepEqual(ctx.emitted, [
    { event: 'llm/models-updated', args: ['deepseek-account'] },
    { event: 'llm/models-updated', args: ['codex'] },
  ]);
  assert.deepEqual(await observed[0].resultPromise, [{ id: 'deepseek-v4' }]);
  assert.deepEqual(await observed[1].resultPromise, [{ id: 'gpt-6.2-sol' }]);

  ctx.dispose();
  assert.equal(ctx.llm.listModels, origListModels);
  assert.deepEqual(ctx.emitted, [
    { event: 'llm/models-updated', args: ['deepseek-account'] },
    { event: 'llm/models-updated', args: ['codex'] },
    { event: 'llm/models-updated', args: ['deepseek-account'] },
    { event: 'llm/models-updated', args: ['codex'] },
  ]);
  assert.deepEqual(await observed[2].resultPromise, [{ id: 'deepseek-v4-pro' }, { id: 'deepseek-v4' }]);
  assert.deepEqual(await observed[3].resultPromise, [{ id: 'gpt-5.1-codex' }, { id: 'gpt-6.2-sol' }]);
});

test('restores prototype-inherited listModels, handles hot-reload overlap, chained unload, and external wrappers safely', async () => {
  // 1. Prototype-inherited listModels + hot-reload overlap (v1 unloads BEFORE v2).
  const { ctx, FakeLlm } = createFakeContext({
    usePrototypeLlm: true,
    modelsByProvider: {
      codex: [{ id: 'old-a' }, { id: 'old-b' }, { id: 'gpt-6.2-sol' }],
    },
  });
  assert.equal(Object.hasOwn(ctx.llm, 'listModels'), false);

  const dispose1 = ctx.effect(() => applyModelVisibility({ ...ctx, effect: undefined }, {
    hiddenModels: { codex: ['old-a'] },
  }));
  const dispose2 = ctx.effect(() => applyModelVisibility({ ...ctx, effect: undefined }, {
    hiddenModels: { codex: ['old-b'] },
  }));

  assert.equal(Boolean(ctx.llm.listModels[MODEL_VISIBILITY_WRAPPER_SYMBOL]), true);
  assert.deepEqual(await ctx.llm.listModels('codex'), [{ id: 'gpt-6.2-sol' }]);

  assert.equal(isModelHidden(ctx.llm, 'codex', 'old-a'), true);
  assert.equal(isModelHidden(ctx.llm, 'codex', 'old-b'), true);
  assert.equal(isModelHidden(ctx.llm, 'other', 'old-b'), false);
  // Simulate hot-reload: older instance unloads while newer instance stays active.
  dispose1();
  // Calling dispose1 again must be a safe no-op.
  dispose1();
  assert.deepEqual(await ctx.llm.listModels('codex'), [{ id: 'old-a' }, { id: 'gpt-6.2-sol' }]);

  assert.equal(isModelHidden(ctx.llm, 'codex', 'old-a'), false);
  assert.equal(isModelHidden(ctx.llm, 'codex', 'old-b'), true);
  // Unload newer instance: prototype method must be restored with no lingering own shadow.
  dispose2();
  assert.equal(Object.hasOwn(ctx.llm, 'listModels'), false);
  assert.equal(ctx.llm.listModels, FakeLlm.prototype.listModels);
  assert.deepEqual(await ctx.llm.listModels('codex'), [{ id: 'old-a' }, { id: 'old-b' }, { id: 'gpt-6.2-sol' }]);

  // 2. External third-party wrapper sitting on top of our wrapper.
  const { ctx: extCtx } = createFakeContext({
    modelsByProvider: {
      codex: [{ id: 'old-a' }, { id: 'gpt-6.2-sol' }],
    },
  });
  applyModelVisibility(extCtx, { hiddenModels: { codex: ['old-a'] } });
  const wrappedByUs = extCtx.llm.listModels;
  const thirdPartyWrapper = async function thirdParty(providerId) {
    const rows = await wrappedByUs.call(this, providerId);
    return rows.map(row => ({ ...row, tagged: true }));
  };
  extCtx.llm.listModels = thirdPartyWrapper;
  assert.equal(isModelHidden(extCtx.llm, 'codex', 'old-a'), true);

  assert.deepEqual(await extCtx.llm.listModels('codex'), [{ id: 'gpt-6.2-sol', tagged: true }]);

  // Unloading our plugin must NOT clobber thirdPartyWrapper, while turning our wrapper into a transparent pass-through.
  extCtx.dispose();
  assert.equal(isModelHidden(extCtx.llm, 'codex', 'old-a'), false);
  assert.equal(extCtx.llm.listModels, thirdPartyWrapper);
  assert.deepEqual(await extCtx.llm.listModels('codex'), [
    { id: 'old-a', tagged: true },
    { id: 'gpt-6.2-sol', tagged: true },
  ]);

  // 3. Synchronous listModels return value and rejected Promise propagation.
  const syncCtx = {
    llm: {
      listModels(providerId) {
        if (providerId === 'boom') return Promise.reject(new Error('upstream boom'));
        return [{ id: 'hide-me' }, { id: 'keep-me' }, null];
      },
    },
    emitted: [],
    emit(event, ...args) { this.emitted.push({ event, args }); },
  };
  const cleanupSync = applyModelVisibility(syncCtx, {
    hiddenModels: { sync: ['hide-me'], boom: ['x'] },
  });
  assert.deepEqual(syncCtx.llm.listModels('sync'), [{ id: 'keep-me' }, null]);
  await assert.rejects(() => syncCtx.llm.listModels('boom'), /upstream boom/);
  cleanupSync();
  assert.deepEqual(syncCtx.llm.listModels('sync'), [{ id: 'hide-me' }, { id: 'keep-me' }, null]);
});

test('integrates with subagent-models-host so hidden models are excluded from auto-discovery and return on unload', async () => {
  const modelsByProvider = {
    'deepseek-account': [{ id: 'deepseek-v4-pro' }, { id: 'deepseek-v4' }],
    antigravity: [
      { id: 'gemini-4-neon' },
      { id: 'gemini-4-carbon' },
      { id: 'gemini-4-hydrogen' },
      { id: 'claude-sonnet-5-5' },
    ],
    codex: [{ id: 'gpt-6.2-sol' }, { id: 'gpt-5.1-codex' }],
  };
  const { ctx } = createFakeContext({
    providers: [{ id: 'deepseek-account' }, { id: 'antigravity' }, { id: 'codex' }],
    modelsByProvider,
  });

  // Mount subagent-models BEFORE model-visibility to verify llm/models-updated cache refresh too.
  applySubagentModels(ctx);
  let visibilityCleanup;
  applyModelVisibility(
    {
      ...ctx,
      effect(fn) {
        visibilityCleanup = fn();
        return visibilityCleanup;
      },
    },
    {
      hiddenModels: {
        'deepseek-account': ['deepseek-v4-pro'],
        antigravity: ['gemini-4-carbon', 'gemini-4-hydrogen', 'claude-sonnet-5-5'],
        codex: ['gpt-5.1-codex'],
      },
    },
  );

  // Add a brand-new future model after both plugins are mounted.
  modelsByProvider.antigravity.push({ id: 'gemini-5-spark' });

  const session = createFakeSession();
  await ctx.emitSerial('agent/created', {
    agent: { session, options: { provider: 'antigravity', model: 'gemini-4-neon' } },
  });

  assert.equal(session.log.length, 1);
  assert.deepEqual(session.log[0].data.allowedModels, [
    { provider: 'deepseek-account', model: 'deepseek-v4' },
    { provider: 'antigravity', model: 'gemini-4-neon' },
    { provider: 'antigravity', model: 'gemini-5-spark' },
    { provider: 'codex', model: 'gpt-6.2-sol' },
  ]);

  // After unloading model-visibility, hidden models immediately become discoverable again.
  visibilityCleanup();
  const discoveredAfterUnload = await discoverAllowedModelRoutes(ctx);
  assert.deepEqual(discoveredAfterUnload, [
    { provider: 'deepseek-account', model: 'deepseek-v4-pro' },
    { provider: 'deepseek-account', model: 'deepseek-v4' },
    { provider: 'antigravity', model: 'gemini-4-neon' },
    { provider: 'antigravity', model: 'gemini-4-carbon' },
    { provider: 'antigravity', model: 'gemini-4-hydrogen' },
    { provider: 'antigravity', model: 'claude-sonnet-5-5' },
    { provider: 'antigravity', model: 'gemini-5-spark' },
    { provider: 'codex', model: 'gpt-6.2-sol' },
    { provider: 'codex', model: 'gpt-5.1-codex' },
  ]);

  ctx.dispose();
});

test('office visibility follows a changing per-provider catalog, not a frozen copy of today’s menu', async () => {
  const hiddenModels = JSON.parse(await readFile(new URL('../docs/office-models.json', import.meta.url), 'utf8'));
  const common = {
    'deepseek-account': ['deepseek-flash'], codex: ['gpt-6.3-astra', 'gpt-6.2-sol'],
    antigravity: ['gemini-4-neon', 'claude-opus-5-5'], 'custom-local': ['internal'],
  };
  const catalogs = {};
  const { ctx } = createFakeContext({ modelsByProvider: catalogs });
  applyModelVisibility(ctx, { hiddenModels });
  assert.deepEqual(Object.keys(hiddenModels).sort(), ['antigravity', 'codex', 'deepseek-account']);
  assert.equal(Object.values(hiddenModels).flat().length, 11);
  for (const [provider, keep] of Object.entries(common)) {
    const ids = async () => (await ctx.llm.listModels(provider)).map(m => m.id);
    const excluded = hiddenModels[provider] ?? [];
    catalogs[provider] = [...excluded, ...keep].map(id => ({ id }));
    assert.deepEqual(await ids(), keep);
    const fresh = (excluded[0] ?? 'internal') + '-next';
    catalogs[provider].push({ id: fresh });
    assert.deepEqual(await ids(), [...keep, fresh]);
    catalogs[provider] = [];
    assert.deepEqual(await ids(), []);
  }
});

test('package.json and cordis.patch.yml register ./model-visibility with empty default hiddenModels', async () => {
  const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
  assert.equal(pkg.exports['./model-visibility'], './model-visibility-host.js');
  assert.equal(pkg.exports['./model-visibility/locale/*.json'], './locale/model-visibility/*.json');
  assert.equal(pkg.exports['./model-visibility/icon'], './icon.svg');
  assert.equal(pkg.files.includes('model-visibility-host.js'), true);

  const patchYml = await readFile(new URL('../cordis.patch.yml', import.meta.url), 'utf8');
  assert.match(patchYml, /id:\s*harness-enhanced-model-visibility/);
  assert.match(patchYml, /name:\s*'@local\/dsh-harness-enhanced\/model-visibility'/);
  assert.match(patchYml, /hiddenModels:\s*\{\}/);
  // Ensure no personal model denylist is hardcoded in the shipped plugin defaults.
  assert.equal(patchYml.includes('gemini-4-carbon'), false);
  assert.equal(patchYml.includes('deepseek-v4-pro'), false);
});
