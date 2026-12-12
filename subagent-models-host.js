import { DEFAULT_HEALTH_COOLDOWN_MS, isProviderHardFailing } from './subagent-diagnostics-host.js';
import { isModelHidden } from './model-visibility-host.js';

const DEFAULT_TIMEOUT_MS = 12_000;
const POLICY_EVENT_TYPE = 'subagent/model-selection-policy';
const LIVE_LAYER = Symbol.for('dsh-harness-enhanced.subagent-grant-layer');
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
    if (!registered.has(provider) || !isNonEmptyString(model) || isModelHidden(llm, provider, model)) return;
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
function installLiveRoutes(ctx, service, llm, cache, signal) {
  const own = Object.getOwnPropertyDescriptor(service, 'allowedRoutes');
  const original = service.allowedRoutes;
  function allowedRoutes() {
    const manual = original.call(this);
    if (signal.aborted) return manual;
    // [] means none; undefined would silently authorize the caller's parent.
    return availableRoutes(ctx, llm, cache, undefined, {}, manual);
  }
  // A replacement can mount before the old plugin's cleanup runs. Skip any
  // retired layers on restoration without displacing other decorators.
  allowedRoutes[LIVE_LAYER] = { own, signal };
  ctx.effect(() => {
    Object.defineProperty(service, 'allowedRoutes', {
      configurable: true, writable: true, enumerable: own?.enumerable ?? false, value: allowedRoutes,
    });
    return () => {
      if (Object.getOwnPropertyDescriptor(service, 'allowedRoutes')?.value !== allowedRoutes) return;
      let previous = own;
      while (previous?.value?.[LIVE_LAYER]?.signal.aborted) previous = previous.value[LIVE_LAYER].own;
      if (previous) Object.defineProperty(service, 'allowedRoutes', previous);
      else delete service.allowedRoutes;
    };
  }, 'harness-enhanced-subagent-models: live authorization');
}

export function apply(ctx, config = {}) {
  const selection = ctx.get?.('subagentModelSelection');
  if (!selection || config.enabled === false) return;
  const modern = typeof selection.allowedRoutes === 'function';
  if (!modern && typeof selection.config?.enabled?.get !== 'function') return;
  const llm = ctx.get('llm');
  const timeoutMs = timeoutOf(config.timeoutMs);
  const cache = new Map();
  const latest = lookupState(cache);
  const lifetime = new AbortController();
  const signal = lifetime.signal;
  ctx.effect(() => () => lifetime.abort(), 'harness-enhanced-subagent-models: abort');

  // Adapter replacement and per-provider events often arrive together.
  // Revoke synchronously, then enumerate each affected provider just once.
  let pending, all = false;
  const warmCache = provider => {
    if (signal.aborted) return;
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

  if (modern) installLiveRoutes(ctx, selection, llm, cache, signal);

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
