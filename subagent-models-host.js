import { AsyncLocalStorage } from 'node:async_hooks';
import { DEFAULT_HEALTH_COOLDOWN_MS, isProviderHardFailing } from './subagent-diagnostics-host.js';
import { isModelHidden } from './model-visibility-host.js';
import { isOfficeProfile } from './profile-policy.js';

const DEFAULT_TIMEOUT_MS = 12_000;
const POLICY_EVENT_TYPE = 'subagent/model-selection-policy';
const LIVE_LAYER = Symbol.for('dsh-harness-enhanced.subagent-grant-layer');
const INTENT = Symbol.for('dsh-harness-enhanced.child-tool-intent');
const FILTERED_EMPTY = Symbol.for('dsh-harness-enhanced.model-visibility-filtered-empty');
const ACCESS_REVOKED = new Set(['ACCOUNT_SIGN_IN_REQUIRED', 'ACCOUNT_TOKEN_INVALID', 'AGY_LOGIN_REQUIRED', 'NO_ADAPTER']);

export const name = 'harness-enhanced-subagent-models';
export const inject = ['llm', 'sessions', 'subagentModelSelection'];

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function timeoutOf(value) {
  return Number.isInteger(value) && value > 0 && value <= 2_147_483_647 ? value : DEFAULT_TIMEOUT_MS;
}

function hasExistingPolicy(session) {
  if (typeof session?.snapshotEvents === 'function') {
    const events = session.snapshotEvents();
    if (Array.isArray(events)) return events.some(event => event?.type === POLICY_EVENT_TYPE);
  }
  const cursor = session?.cursor ?? session?.seq;
  if (typeof session?.eventAt !== 'function' || !Number.isInteger(cursor)) return true;
  for (let seq = 0; seq <= cursor; seq++) {
    if (session.eventAt(seq)?.type === POLICY_EVENT_TYPE) return true;
  }
  return false;
}

function providersOf(llm) {
  return new Set((llm.listProviders() ?? []).map(provider => provider?.id).filter(isNonEmptyString));
}

// Each cache has one writer per provider. A later lookup supersedes an older
// one even without an intervening catalog notification. Never make a fast
// provider wait for an unrelated, slow provider before committing its result.
const lookups = new WeakMap();
function lookupState(cache) {
  if (!lookups.has(cache)) lookups.set(cache, new Map());
  return lookups.get(cache);
}

function invalidate(cache, provider) {
  const latest = lookupState(cache);
  cache.delete(provider);
  latest.get(provider)?.finish();
  latest.delete(provider);
}

function refresh(llm, cache, { timeoutMs, signal, changedProviders }) {
  const latest = lookupState(cache);
  const registered = providersOf(llm);
  for (const id of new Set([...latest.keys(), ...cache.keys()])) {
    if (!registered.has(id)) invalidate(cache, id);
  }
  for (const provider of registered) {
    if (changedProviders && !changedProviders.has(provider)) continue;
    if (signal?.aborted) break;
    latest.get(provider)?.finish();
    const { promise, resolve } = Promise.withResolvers();
    const finish = (models, error) => {
      if (!read.pending) return;
      read.pending = false;
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      if (Array.isArray(models)) {
        const ids = models.filter(model => isNonEmptyString(model?.id)
          && (model.provider === undefined || model.provider === provider)).map(model => model.id);
        // A fully hidden catalog is not evidence of a catalog-less gateway.
        read.empty = models.length === 0 && !models[FILTERED_EMPTY];
        if (ids.length) cache.set(provider, ids);
        else cache.delete(provider);
      } else if (ACCESS_REVOKED.has(error?.code)) {
        cache.delete(provider);
      } else {
        // A lookup failure is not an authoritative empty catalog. A first
        // durable grant cannot be inferred from an incomplete replacement.
        read.failed = !cache.has(provider);
      }
      resolve();
    };
    const abort = () => finish();
    const timer = setTimeout(abort, timeoutOf(timeoutMs));
    timer.unref?.();
    const read = { pending: true, failed: false, promise, finish };
    latest.set(provider, read);
    signal?.addEventListener('abort', abort, { once: true });
    Promise.resolve().then(() => read.pending ? llm.listModels(provider) : undefined)
      .then(models => finish(models), error => finish(undefined, error));
  }
}

function availableRoutes(ctx, llm, cache, agent, options, manual) {
  const registered = providersOf(llm);
  const candidates = new Map();
  function add(provider, model) {
    if (options.excluded?.has(provider) || !registered.has(provider) || !isNonEmptyString(model) || isModelHidden(llm, provider, model)) return;
    const key = `${provider}\0${model}`;
    candidates.set(key, { provider, model });
  }
  for (const provider of registered) {
    for (const model of cache.get(provider) ?? []) add(provider, model);
  }

  // Catalog-less gateways are the only exception. Never treat a stale user
  // selection or the parent's previous model as proof of subscription access.
  const selection = ctx.get?.('subagentModelSelection');
  const configured = typeof selection?.allowedRoutes === 'function'
    ? manual // Native disabled settings leave the stored list unread.
    : selection?.config?.allowedModels?.get?.();
  if (typeof selection?.allowedRoutes !== 'function' && selection?.config?.enabled?.get?.()) manual = configured ?? [];
  if (Array.isArray(configured) && configured.length) {
    const declared = new Set((llm.listConfigurableProviders?.() ?? [])
      .filter(entry => entry.declared === true && !entry.error).map(entry => entry.provider));
    for (const route of configured) {
      if (declared.has(route?.provider) && lookupState(cache).get(route.provider)?.empty) add(route.provider, route.model);
    }
  }

  const routes = manual === undefined ? [...candidates.values()] : manual
    .filter(route => candidates.has(`${route.provider}\0${route.model}`))
    .map(({ provider, model }) => ({ provider, model }));
  const parent = agent?.model?.current?.()?.provider ?? agent?.options?.provider;
  const healthOptions = {
    ...(typeof options.now === 'number' ? { now: options.now } : {}),
    cooldownMs: Number.isFinite(options.healthCooldownMs) && options.healthCooldownMs > 0
      ? options.healthCooldownMs : DEFAULT_HEALTH_COOLDOWN_MS,
  };
  const failing = options.isProviderHardFailing ?? (id => isProviderHardFailing(ctx, id, healthOptions));
  const healthy = new Set([...new Set(routes.map(route => route.provider))]
    .filter(id => id === parent || options.filterHardFailing === false || !failing(id)));
  return healthy.size ? routes.filter(route => healthy.has(route.provider)) : routes;
}

export async function discoverAllowedModelRoutes(ctx, agent, cache = new Map(), options = {}) {
  const llm = ctx.get?.('llm') ?? ctx.llm;
  refresh(llm, cache, options);
  await Promise.all([...lookupState(cache).values()].map(read => read.promise));
  return availableRoutes(ctx, llm, cache, agent, options, ctx.get?.('subagentModelSelection')?.allowedRoutes?.());
}

// The modern Host asks synchronously at discovery AND explicit delegation.
// Decorate only this injected service instance. The native method remains the
// authority for an enabled manual list, validation errors and later edits.
function decorate(ctx, service, key, wrap) {
  const own = Object.getOwnPropertyDescriptor(service, key);
  const original = own?.value?.[LIVE_LAYER]?.original ?? service[key];
  const method = wrap(original);
  // A replacement can mount before the old plugin's cleanup runs. Skip any
  // retired layers on restoration without displacing other decorators.
  const layer = method[LIVE_LAYER] = { own, original, retired:false };
  ctx.effect(() => {
    Object.defineProperty(service, key, {
      configurable: true, writable: true, enumerable: own?.enumerable ?? false, value: method,
    });
    return () => {
      layer.retired = true;
      if (Object.getOwnPropertyDescriptor(service, key)?.value !== method) return;
      let previous = own;
      while (previous?.value?.[LIVE_LAYER]?.retired) previous = previous.value[LIVE_LAYER].own;
      if (previous) Object.defineProperty(service, key, previous);
      else delete service[key];
    };
  }, `harness-enhanced-subagent-models: ${key}`);
  return original.bind(service);
}

const sameRoute = (a, b) => !!a && !!b && a.provider === b.provider && a.model === b.model;

// A configured default and an explicit choice have identical activation specs.
// Carry only the distinction through the native tool; never rewrite tool args,
// skip guards, change the parent or race by swapping a global default.
function installChildPolicy(ctx, selection, llm, policy, nativeRoutes, latest, generation) {
  const service = ctx.get('subagents');
  // Keep the call token (not the Agent) across a hot replacement, so a call
  // delayed in another middleware cannot fall through to a stale Host default.
  if (!service[INTENT]) Object.defineProperty(service, INTENT, { value:{ intent:new AsyncLocalStorage(), layers:new Set() }, configurable:true });
  const { intent, layers } = service[INTENT];
  const lifetime = new AbortController(), signal = lifetime.signal;
  const active = () => [...layers].at(-1) === signal;
  ctx.effect(() => {
    layers.add(signal);
    return () => { layers.delete(signal); lifetime.abort(); };
  }, 'harness-enhanced-subagent-models: end policy');
  const changed = () => Object.assign(new Error('Child model settings changed. Check the current selection before retrying.'), { code:'PROVIDER_CHANGED' });
  const excluded = new Set(policy.excludeProviders ?? []);
  ctx.on('tools/execute', (exec, next) => {
    if (!exec.agent || !['subagent', 'subagent_fork'].includes(exec.name)) return next();
    if (!active()) return next();
    const args = exec.arguments;
    const explicit = !!(args.provider || args.model || args.reasoning_effort);
    return intent.run({ id:exec.agent.id, signal, explicit }, next);
  }, { global:true });

  function choose(parent) {
    const current = parent.model.current();
    const manual = nativeRoutes();
    const eligible = route => route && !excluded.has(route.provider) && (!manual || manual.some(r => sameRoute(r, route)));
    // Only a policy exclusion can change subscription. During a catalog refresh
    // a live parent may still use its exact adapter, never the stale default.
    const route = eligible(current) ? current : policy.fallback;
    if (eligible(route) && !isModelHidden(llm, route.provider, route.model)
      && (selection.allowedRoutes()?.some(r => sameRoute(r, route))
        || (route === current && latest.get(route.provider)?.pending && providersOf(llm).has(route.provider)))) return route;
    throw Object.assign(new Error('No permitted parent or fallback model. Check list_subagent_models or the child settings.'), { code:'MODEL_ROUTE_NOT_ALLOWED' });
  }

  decorate(ctx, service, 'startActivation', original => function startActivation(spec) {
    const call = intent.getStore();
    if (!active() || !call || call.id !== spec.parent?.id || !['spawn','fork'].includes(spec.provider)) {
      return original.call(this, spec);
    }
    return intent.exit(async () => {
      if (call.signal !== signal || signal.aborted) throw changed();
      if (call.explicit) return original.call(this, spec);
      const { provider, model } = choose(spec.parent);
      const epoch = generation(provider), backend = service.getProvider(spec.provider);
      const stop = AbortSignal.any([signal, spec.signal]);
      stop.throwIfAborted();
      const info = await llm.resolveModelInfo(provider, model, stop);
      stop.throwIfAborted();
      if (!active() || generation(provider) !== epoch || service.getProvider(spec.provider) !== backend
        || !sameRoute({ provider, model }, choose(spec.parent))) throw changed();
      const effort = policy.effort ?? 'high';
      // An own undefined clears inherited effort; omission would copy Max/Low.
      const reasoningEffort = info.reasoning?.efforts?.find(level => level.id === effort)?.id;
      return original.call(this, { ...spec, agentOptions:{ ...spec.agentOptions, provider, model, reasoningEffort } });
    });
  });
}

export function apply(ctx, config = {}) {
  // Leave both the live allowlist and legacy first-grant events to the Host.
  if (isOfficeProfile(ctx.get?.('profileContext')?.dir)) return;
  const selection = ctx.get?.('subagentModelSelection');
  if (!selection || config.enabled === false) return;
  const modern = typeof selection.allowedRoutes === 'function';
  if (!modern && typeof selection.config?.enabled?.get !== 'function') return;
  const llm = ctx.get('llm');
  const timeoutMs = timeoutOf(config.timeoutMs);
  const cache = new Map();
  const latest = lookupState(cache);
  const lifetime = new AbortController();
  const generations = new Map();
  const generation = id => Math.max(generations.get(id) ?? 0, generations.get(null) ?? 0);
  let epoch = 0;
  const signal = lifetime.signal;
  ctx.effect(() => () => lifetime.abort(), 'harness-enhanced-subagent-models: abort');

  // Adapter replacement and per-provider events often arrive together.
  // Revoke synchronously, then enumerate each affected provider just once.
  let pending, all = false;
  const warmCache = provider => {
    if (signal.aborted) return;
    if (!isNonEmptyString(provider)) generations.clear();
    generations.set(isNonEmptyString(provider) ? provider : null, ++epoch);
    if (isNonEmptyString(provider)) invalidate(cache, provider);
    else {
      all = true;
      for (const id of latest.keys()) invalidate(cache, id);
    }
    if (!pending) {
      pending = new Set();
      queueMicrotask(() => {
        if (signal.aborted) return;
        const changedProviders = all ? undefined : pending;
        pending = undefined;
        all = false;
        refresh(llm, cache, { timeoutMs, signal, changedProviders });
      });
    }
    if (isNonEmptyString(provider)) pending.add(provider);
  };
  ctx.on('llm/adapters-updated', warmCache);
  ctx.on('llm/models-updated', warmCache);
  warmCache();

  if (modern) {
    const policy = config.childPolicy;
    const excluded = new Set(policy?.excludeProviders ?? []);
    const nativeRoutes = decorate(ctx, selection, 'allowedRoutes', original => function allowedRoutes() {
      const manual = original.call(this);
      if (signal.aborted) return manual;
      // [] means none; undefined would silently authorize the caller's parent.
      return availableRoutes(ctx, llm, cache, undefined, { excluded }, manual);
    });
    if (policy) ctx.inject(['tools','subagents'], scope => installChildPolicy(scope, selection, llm, policy, nativeRoutes, latest, generation));
  }

  ctx.on('agent/created', async ({ agent, signal: creating }) => {
    const target = agent?.session;
    if (!target || target.header?.origin === 'subagent' || signal.aborted || creating?.aborted) return;
    if (!modern && (typeof target.append !== 'function' || target.header?.isSeeded
      || target.eventAt?.(0)?.type === 'session/end-seed' || hasExistingPolicy(target) || selection.config.enabled.get())) return;

    // The legacy projection keeps the first policy forever. Follow every
    // replacement (including added/removed providers) within ONE deadline,
    // and inspect the final generation and append in the same synchronous turn.
    const deadline = AbortSignal.timeout(timeoutMs);
    const stop = AbortSignal.any(creating ? [signal, creating, deadline] : [signal, deadline]);
    const cancelled = Promise.withResolvers();
    stop.addEventListener('abort', cancelled.resolve, { once: true });
    try {
      refresh(llm, cache, { timeoutMs, signal });
      while (!stop.aborted && ctx.fiber?.active !== false) {
        if (pending) {
          await Promise.resolve();
          continue;
        }
        const reads = [...latest.values()];
        const waiting = reads.filter(read => read.pending);
        if (waiting.length) {
          await Promise.race([cancelled.promise, Promise.all(waiting.map(read => read.promise))]);
          continue;
        }
        if (modern || reads.some(read => read.failed) || selection.config.enabled.get() || hasExistingPolicy(target)) return;
        const allowedModels = availableRoutes(ctx, llm, cache, agent, {});
        if (allowedModels.length) target.append(POLICY_EVENT_TYPE, { allowedModels });
        return;
      }
    } finally {
      stop.removeEventListener('abort', cancelled.resolve);
    }
  }, { prepend: true });
}
