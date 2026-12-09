import { DEFAULT_HEALTH_COOLDOWN_MS, isProviderHardFailing } from './subagent-diagnostics-host.js';

const DEFAULT_TIMEOUT_MS = 12_000;
const POLICY_EVENT_TYPE = 'subagent/model-selection-policy';

export const name = 'harness-enhanced-subagent-models';
export const inject = ['llm', 'sessions'];

function isNonEmptyString(value) {
  return typeof value === 'string' && value.length > 0;
}

function withTimeout(promise, timeoutMs, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new Error('aborted'));
      return;
    }
    let settled = false;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener?.('abort', onAbort);
      fn(value);
    };
    const onAbort = () => finish(reject, signal.reason ?? new Error('aborted'));
    const timer = setTimeout(() => finish(reject, new Error('model discovery timed out')), timeoutMs);
    timer.unref?.();
    signal?.addEventListener?.('abort', onAbort, { once: true });
    Promise.resolve(promise).then(
      value => finish(resolve, value),
      error => finish(reject, error),
    );
  });
}

function hasExistingPolicy(session) {
  if (typeof session?.snapshotEvents === 'function') {
    const events = session.snapshotEvents();
    if (Array.isArray(events)) return events.some(event => event?.type === POLICY_EVENT_TYPE);
  }
  if (typeof session?.eventAt !== 'function') return false;
  const cursor = typeof session.cursor === 'number' && Number.isInteger(session.cursor) ? session.cursor : -1;
  for (let seq = 0; seq <= cursor; seq++) {
    if (session.eventAt(seq)?.type === POLICY_EVENT_TYPE) return true;
  }
  return false;
}

function readConfiguredFallbackRoutes(ctx) {
  try {
    const service = ctx.get?.('subagentModelSelection');
    const configured = service?.config?.allowedModels?.get?.();
    if (!Array.isArray(configured)) return [];
    return configured.filter(route => route && isNonEmptyString(route.provider) && isNonEmptyString(route.model));
  } catch {
    return [];
  }
}

function resolveActiveParentRoute(agent) {
  const current = typeof agent?.model?.current === 'function' ? agent.model.current() : undefined;
  if (isNonEmptyString(current?.provider) && isNonEmptyString(current?.model)) {
    return { provider: current.provider, model: current.model };
  }
  const opts = agent?.options;
  if (isNonEmptyString(opts?.provider) && isNonEmptyString(opts?.model)) {
    // Atomic selection: never pair current.provider with a different provider's model from agent.options.
    if (!isNonEmptyString(current?.provider) || current.provider === opts.provider) {
      return { provider: opts.provider, model: opts.model };
    }
  }
  return undefined;
}

function resolveParentProvider(agent, activeRoute) {
  const current = typeof agent?.model?.current === 'function' ? agent.model.current() : undefined;
  if (isNonEmptyString(current?.provider)) return current.provider;
  if (isNonEmptyString(activeRoute?.provider)) return activeRoute.provider;
  if (isNonEmptyString(agent?.options?.provider)) return agent.options.provider;
  return undefined;
}

export async function discoverAllowedModelRoutes(ctx, agent, cache = new Map(), options = {}) {
  const timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
    ? options.timeoutMs
    : DEFAULT_TIMEOUT_MS;
  const signal = options.signal;
  const healthOptions = {
    ...(typeof options.now === 'number' ? { now: options.now } : {}),
    cooldownMs: Number.isFinite(options.healthCooldownMs) && options.healthCooldownMs > 0
      ? options.healthCooldownMs
      : DEFAULT_HEALTH_COOLDOWN_MS,
  };
  const isHardFailing = providerId => {
    if (options.filterHardFailing === false) return false;
    if (typeof options.isProviderHardFailing === 'function') {
      return options.isProviderHardFailing(providerId) === true;
    }
    return isProviderHardFailing(ctx, providerId, healthOptions);
  };
  const llm = ctx.get?.('llm') ?? ctx.llm;
  const providers = typeof llm?.listProviders === 'function' ? llm.listProviders() : [];
  const providerIds = [];
  const seenProviders = new Set();

  if (Array.isArray(providers)) {
    for (const provider of providers) {
      const id = provider?.id;
      if (!isNonEmptyString(id) || seenProviders.has(id)) continue;
      seenProviders.add(id);
      providerIds.push(id);
    }
  }

  for (const cachedProvider of [...cache.keys()]) {
    if (!seenProviders.has(cachedProvider)) cache.delete(cachedProvider);
  }

  // Collect candidate models per provider first (preserving live empty-list cache invalidation)
  // so we can apply hard-failure filtering without ever eliminating the parent provider
  // or the last remaining available provider.
  const candidatesByProvider = new Map();
  const addCandidate = (provider, model) => {
    if (!isNonEmptyString(provider) || !isNonEmptyString(model)) return;
    let list = candidatesByProvider.get(provider);
    if (!list) {
      list = [];
      candidatesByProvider.set(provider, list);
    }
    if (!list.includes(model)) list.push(model);
  };

  if (typeof llm?.listModels === 'function' && providerIds.length > 0) {
    const results = await Promise.allSettled(
      providerIds.map(providerId => withTimeout(
        Promise.resolve().then(() => llm.listModels(providerId)),
        timeoutMs,
        signal,
      )),
    );
    for (let i = 0; i < providerIds.length; i++) {
      const providerId = providerIds[i];
      const result = results[i];
      if (result.status === 'fulfilled' && Array.isArray(result.value)) {
        const discovered = [];
        for (const model of result.value) {
          if (isNonEmptyString(model?.id)) {
            discovered.push(model.id);
          }
        }
        // Never overwrite an empty live model list (e.g. free/logged-out account) with stale cache.
        if (discovered.length > 0) {
          cache.set(providerId, discovered);
          for (const modelId of discovered) addCandidate(providerId, modelId);
        } else {
          cache.delete(providerId);
        }
      } else {
        const cached = cache.get(providerId);
        if (Array.isArray(cached)) {
          for (const modelId of cached) addCandidate(providerId, modelId);
        }
      }
    }
  }

  // Keep any explicitly configured fallback routes for currently registered providers.
  for (const route of readConfiguredFallbackRoutes(ctx)) {
    if (seenProviders.size === 0 || seenProviders.has(route.provider)) {
      addCandidate(route.provider, route.model);
    }
  }

  const activeRoute = resolveActiveParentRoute(agent);
  const parentProvider = resolveParentProvider(agent, activeRoute);

  const availableProviders = [...candidatesByProvider.keys()];
  let keptProviders = availableProviders.filter(
    providerId => providerId === parentProvider || !isHardFailing(providerId),
  );
  // Never filter out the last available provider(s).
  if (keptProviders.length === 0 && availableProviders.length > 0) {
    keptProviders = availableProviders;
  }

  const routes = [];
  const seenRoutes = new Set();
  const addRoute = (provider, model) => {
    if (!isNonEmptyString(provider) || !isNonEmptyString(model)) return;
    const key = `${provider}\0${model}`;
    if (seenRoutes.has(key)) return;
    seenRoutes.add(key);
    routes.push({ provider, model });
  };

  for (const providerId of keptProviders) {
    for (const modelId of candidatesByProvider.get(providerId) ?? []) {
      addRoute(providerId, modelId);
    }
  }

  // Always preserve the parent session's active { provider, model } atomically if known.
  if (activeRoute) {
    addRoute(activeRoute.provider, activeRoute.model);
  }

  return routes;
}

export function apply(ctx, config = {}) {
  const timeoutMs = Number.isFinite(config?.timeoutMs) && config.timeoutMs > 0
    ? config.timeoutMs
    : DEFAULT_TIMEOUT_MS;
  const cache = new Map();
  const lifetime = new AbortController();

  const warmCache = () => {
    if (lifetime.signal.aborted) return;
    void discoverAllowedModelRoutes(ctx, undefined, cache, {
      timeoutMs,
      signal: lifetime.signal,
    }).catch(() => {});
  };

  ctx.effect?.(() => () => lifetime.abort(), 'harness-enhanced-subagent-models: abort');

  if (typeof ctx.on === 'function') {
    ctx.on('llm/adapters-updated', warmCache);
    ctx.on('llm/models-updated', warmCache);
    // Run before native SubagentModelSelectionConfig on serial agent/created so
    // fresh and previously-unpolarized top-level sessions receive all live models automatically.
    ctx.on('agent/created', async ({ agent, signal }) => {
      const target = agent?.session;
      if (!target || typeof target.append !== 'function') return;
      if (target.header?.origin === 'subagent') return;
      if (typeof target.eventAt === 'function' && target.eventAt(0)?.type === 'session/end-seed') return;
      if (hasExistingPolicy(target)) return;

      const combinedSignal = signal
        ? AbortSignal.any([lifetime.signal, signal])
        : lifetime.signal;
      const allowedModels = await discoverAllowedModelRoutes(ctx, agent, cache, {
        timeoutMs,
        signal: combinedSignal,
      });
      if (combinedSignal.aborted || ctx.fiber?.active === false) return;
      if (allowedModels.length === 0) return;
      if (hasExistingPolicy(target)) return;
      target.append(POLICY_EVENT_TYPE, { allowedModels });
    }, { prepend: true });
  }

  warmCache();
}
