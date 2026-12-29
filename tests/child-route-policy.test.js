import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate as flush } from 'node:timers/promises';
import { apply } from '../subagent-models-host.js';

const current = { provider: 'main', model: 'live' };
const fallback = { provider: 'backup', model: 'other' };
const stale = { provider: 'excluded', model: 'old' };
const policy = { excludeProviders: [stale.provider], fallback };
const high = { reasoning: { efforts: [{ id: 'high' }] } };
const changed = error => error.code === 'PROVIDER_CHANGED' || error.name === 'AbortError';

// One Host shared by overlapping plugin lifetimes. The native tool has already
// merged its default by startActivation, so only the dispatch knows user intent.
async function host(t) {
  const routes = [current, fallback, stale];
  const llm = {
    listProviders: () => routes.map(({ provider: id }) => ({ id })),
    listModels: async provider => routes.filter(r => r.provider === provider).map(r => ({ id: r.model })),
    resolveModelInfo: async () => high,
  };
  const selection = { allowedRoutes() { return this.manual; }, defaultRoute: () => stale };
  const backends = { spawn: { name: 'spawn' }, fork: { name: 'fork' } };
  const started = [];
  const service = {
    getProvider: name => backends[name],
    async startActivation(spec) { started.push(spec); return spec; },
  };
  const native = service.startActivation;
  const parent = { id: 'lead', route: current, model: { current: () => parent.route } };
  const controller = new AbortController();
  const listeners = new Map();
  function mount(childPolicy = policy) {
    const off = [];
    const ctx = {
      get: key => ({ subagents: service, subagentModelSelection: selection, llm, tools: {} })[key],
      inject: (_, setup) => setup(ctx),
      effect: setup => off.push(setup()),
      on(name, fn) {
        if (!listeners.has(name)) listeners.set(name, new Set());
        const hooks = listeners.get(name);
        hooks.add(fn);
        off.push(() => hooks.delete(fn));
      },
    };
    apply(ctx, { childPolicy });
    const dispose = () => { while (off.length) off.pop()(); };
    t.after(dispose);
    return dispose;
  }
  const emit = (name, id) => { for (const fn of listeners.get(name)) fn(id); };
  function dispatch({ provider = 'spawn', args = {}, pause, agent = parent } = {}) {
    const exec = Object.freeze({ agent, name: provider === 'fork' ? 'subagent_fork' : 'subagent',
      arguments: Object.freeze(args), signal: controller.signal });
    const invoke = async () => {
      if (pause) await pause;
      const route = args.provider ? { provider: args.provider, model: args.model } : selection.defaultRoute();
      const agentOptions = Object.freeze({ ...route, reasoningEffort: args.reasoning_effort, maxTokens: 1000 });
      return service.startActivation(Object.freeze({ parent: agent, provider, signal: exec.signal, agentOptions }));
    };
    return [...listeners.get('tools/execute')].reduceRight((next, fn) => () => fn(exec, next), invoke)();
  }
  const dispose = mount();
  await flush();
  return { service, llm, selection, started, native, parent, backends, controller, mount, dispose, dispatch, emit };
}

function expectDefault(spec, route = current) {
  assert.deepEqual(spec.agentOptions, { ...route, reasoningEffort: 'high', maxTokens: 1000 });
}

test('concurrent defaults and explicit routes stay separate for the same parent and signal', async t => {
  const { dispatch, started, service } = await host(t);
  const gate = Promise.withResolvers();
  const automatic = dispatch({ pause: gate.promise });
  const manual = dispatch({ args: fallback, pause: gate.promise });
  const fork = dispatch({ provider: 'fork', pause: gate.promise });
  gate.resolve();
  const [a, b, c] = await Promise.all([automatic, manual, fork]);
  expectDefault(a);
  assert.deepEqual(b.agentOptions, { ...fallback, reasoningEffort: undefined, maxTokens: 1000 });
  expectDefault(c);
  assert.equal(started.length, 3);
  // A programmatic call outside the tool waterfall retains its own options.
  assert.equal(await service.startActivation(b), b);
});

test('pending parent catalog does not silently switch to an unrelated fallback', async t => {
  const { llm, emit, dispatch, started } = await host(t);
  const refresh = Promise.withResolvers();
  const list = llm.listModels;
  llm.listModels = provider => provider === current.provider ? refresh.promise : list(provider);
  emit('llm/models-updated', current.provider);
  await flush();
  const result = Promise.allSettled([dispatch()]);
  await flush();
  refresh.resolve(await list(current.provider));
  const [attempt] = await result;
  if (attempt.status === 'fulfilled') expectDefault(attempt.value);
  else assert.equal(attempt.reason.code, 'MODEL_ROUTE_NOT_ALLOWED');
  assert.ok(started.every(s => s.agentOptions.provider === current.provider));
  await flush();
  expectDefault(await dispatch());
});

for (const [label, change] of [
  ['same-id catalog replacement', h => h.emit('llm/models-updated', current.provider)],
  ['adapter replacement', h => h.emit('llm/adapters-updated')],
  ['fork backend replacement', h => { h.backends.fork = { name: 'fork' }; }],
  ['parent switch', h => { h.parent.route = fallback; }],
  ['manual authorization change', h => { h.selection.manual = [fallback]; }],
  ['caller cancellation', h => h.controller.abort()],
  ['policy replacement', h => { h.mount(); h.dispose(); }],
]) {
  test(`no stale fork activation if ${label} races exact-model resolution`, async t => {
    const h = await host(t);
    const metadata = Promise.withResolvers();
    let resolving = false;
    h.llm.resolveModelInfo = () => { resolving = true; return metadata.promise; };
    const attempt = assert.rejects(h.dispatch({ provider: 'fork' }), changed);
    await flush();
    assert.ok(resolving);
    change(h);
    await flush(); // even when the replacement advertises the exact same ids
    metadata.resolve(high);
    await attempt;
    assert.deepEqual(h.started, []);
  });
}

test('a refresh for a different provider does not cancel the admitted route', async t => {
  const h = await host(t);
  const metadata = Promise.withResolvers();
  h.llm.resolveModelInfo = () => metadata.promise;
  const attempt = h.dispatch();
  await flush();
  h.emit('llm/models-updated', fallback.provider);
  await flush();
  metadata.resolve(high);
  expectDefault(await attempt);
});

test('HMR between dispatch and activation never leaks the native excluded default', async t => {
  const h = await host(t);
  const gate = Promise.withResolvers();
  const delayed = h.dispatch({ pause: gate.promise });
  const removeNew = h.mount({ ...policy, excludeProviders: [current.provider, stale.provider] });
  await flush();
  h.dispose();
  gate.resolve();
  const [result] = await Promise.allSettled([delayed]);
  if (result.status === 'rejected') assert.ok(changed(result.reason));
  else expectDefault(result.value, fallback);
  for (const spec of h.started) expectDefault(spec, fallback);
  expectDefault(await h.dispatch(), fallback);
  removeNew();
  assert.equal(h.service.startActivation, h.native);
  assert.equal(h.selection.allowedRoutes(), undefined);
});

test('a later third-party wrapper can forward activation and survives plugin teardown', async t => {
  const h = await host(t);
  const wrapped = h.service.startActivation;
  let calls = 0;
  function forward(spec) { calls++; return wrapped.call(this, spec); }
  h.service.startActivation = forward;
  expectDefault(await h.dispatch());
  assert.equal(calls, 1);
  h.dispose();
  assert.equal(h.service.startActivation, forward);
  const request = { parent: h.parent, provider: 'spawn', agentOptions: fallback };
  assert.equal(await h.service.startActivation(request), request);
});
