import { isDeepStrictEqual } from 'node:util';
import legacyOfficeModels from './docs/office-models.json' with { type: 'json' };
import { isOfficeProfile } from './profile-policy.js';

export const name = 'harness-enhanced-model-visibility';
export const inject = ['llm'];

export const MODEL_VISIBILITY_WRAPPER_SYMBOL = Symbol.for('dsh-harness-enhanced.model-visibility-wrapper');

function unwrapVolatile(value) {
  let current = value;
  for (let depth = 0; depth < 4; depth++) {
    if (!current || typeof current !== 'object' || typeof current.get !== 'function') break;
    try {
      const next = current.get();
      if (next === current) break;
      current = next;
    } catch {
      return undefined;
    }
  }
  return current;
}

export function normalizeHiddenModels(rawHiddenModels) {
  const hiddenMap = new Map();
  const resolved = unwrapVolatile(rawHiddenModels);
  if (!resolved || typeof resolved !== 'object' || Array.isArray(resolved)) {
    return hiddenMap;
  }

  for (const [rawProvider, rawList] of Object.entries(resolved)) {
    if (typeof rawProvider !== 'string') continue;
    const providerId = rawProvider.trim();
    if (!providerId) continue;

    const list = unwrapVolatile(rawList);
    if (!Array.isArray(list) && !(list instanceof Set)) continue;

    let set = hiddenMap.get(providerId);
    for (const rawEntry of list) {
      const entry = unwrapVolatile(rawEntry);
      if (typeof entry !== 'string') continue;
      const modelId = entry.trim();
      if (!modelId) continue;
      if (!set) {
        set = new Set();
        hiddenMap.set(providerId, set);
      }
      set.add(modelId);
    }
  }

  return hiddenMap;
}

function readHiddenModelsConfig(config) {
  const resolvedConfig = unwrapVolatile(config);
  if (!resolvedConfig || typeof resolvedConfig !== 'object') return undefined;
  return resolvedConfig.hiddenModels;
}

const filteredEmpty = Symbol.for('dsh-harness-enhanced.model-visibility-filtered-empty');
function filterModelsResult(result, hiddenSet) {
  if (!Array.isArray(result) || !result.length || !hiddenSet?.size) return result;
  const visible = result.filter(model => !hiddenSet.has(model?.id));
  // A filtered catalog must not activate the static gateway fallback. Leave
  // empty results intact if another active layer has already marked them.
  if (!visible.length) Object.defineProperty(visible, filteredEmpty, { value: true });
  return visible;
}

// Use the service itself, not a per-access Cordis proxy, as the lifetime
// anchor. Even a third-party wrapper around listModels must not bypass hides.
const hiddenLayers = Symbol.for('dsh-harness-enhanced.model-visibility-layers');
export function isModelHidden(llm, provider, model) {
  for (const layer of llm?.[hiddenLayers] ?? []) {
    if (layer.get(provider)?.has(model)) return true;
  }
  return false;
}

function restoreProperty(llm, meta) {
  if (meta.hadOwn) {
    if (meta.ownDescriptor) {
      Object.defineProperty(llm, 'listModels', meta.ownDescriptor);
    } else {
      llm.listModels = meta.next;
    }
  } else {
    delete llm.listModels;
  }
}

function uninstallWrapper(llm, target) {
  const targetMeta = target?.[MODEL_VISIBILITY_WRAPPER_SYMBOL];
  if (!targetMeta) return;

  if (llm.listModels === target) {
    restoreProperty(llm, targetMeta);
    return;
  }

  let cursor = llm.listModels;
  const visited = new Set();
  while (typeof cursor === 'function' && !visited.has(cursor)) {
    visited.add(cursor);
    const cursorMeta = cursor[MODEL_VISIBILITY_WRAPPER_SYMBOL];
    if (!cursorMeta) break;
    if (cursorMeta.next === target) {
      cursorMeta.next = targetMeta.next;
      cursorMeta.hadOwn = targetMeta.hadOwn;
      cursorMeta.ownDescriptor = targetMeta.ownDescriptor;
      return;
    }
    cursor = cursorMeta.next;
  }
}

function notifyProvidersUpdated(ctx, providerIds) {
  if (typeof ctx?.emit !== 'function' || !Array.isArray(providerIds)) return;
  for (const providerId of providerIds) {
    try {
      ctx.emit('llm/models-updated', providerId);
    } catch {
      // Ignore downstream listener failures so mount/unload stays resilient.
    }
  }
}

export function apply(ctx, config = {}) {
  const setup = () => {
    const configured = unwrapVolatile(readHiddenModelsConfig(config));
    // listModels is global. It cannot prove a model isn't the default, selected
    // in a cold session, or the user's only choice. Retire only the exact old
    // office template, never a customized denylist or the provider's own filter.
    if (isOfficeProfile(ctx.get?.('profileContext')?.dir) && isDeepStrictEqual(configured, legacyOfficeModels)) return;
    const hiddenMap = normalizeHiddenModels(configured);
    if (hiddenMap.size === 0) return undefined;

    const llm = ctx?.get?.('llm') ?? ctx?.llm;
    if (!llm || typeof llm.listModels !== 'function') return undefined;

    const hadOwn = Object.prototype.hasOwnProperty.call(llm, 'listModels');
    const ownDescriptor = hadOwn ? Object.getOwnPropertyDescriptor(llm, 'listModels') : undefined;
    const needsDefineProperty = Boolean(
      hadOwn && ownDescriptor && (!('value' in ownDescriptor) || ownDescriptor.writable === false),
    );
    if (needsDefineProperty && !ownDescriptor.configurable) return undefined;

    const previous = llm.listModels;
    const meta = {
      active: true,
      next: previous,
      hadOwn,
      ownDescriptor,
    };

    const wrapped = function filteredListModels(...args) {
      const raw = meta.next.apply(this, args);
      if (!meta.active) return raw;
      const providerId = typeof args[0] === 'string' ? args[0] : undefined;
      const hiddenSet = providerId ? hiddenMap.get(providerId) : undefined;
      if (!hiddenSet || hiddenSet.size === 0) return raw;
      if (raw && typeof raw.then === 'function') {
        return raw.then(models => filterModelsResult(models, hiddenSet));
      }
      return filterModelsResult(raw, hiddenSet);
    };
    wrapped[MODEL_VISIBILITY_WRAPPER_SYMBOL] = meta;

    if (needsDefineProperty) {
      Object.defineProperty(llm, 'listModels', {
        value: wrapped,
        writable: true,
        enumerable: ownDescriptor.enumerable,
        configurable: true,
      });
    } else {
      llm.listModels = wrapped;
    }

    if (!llm[hiddenLayers]) Object.defineProperty(llm, hiddenLayers, { configurable: true, value: new Set() });
    const layers = llm[hiddenLayers];
    layers.add(hiddenMap);
    const affectedProviders = [...hiddenMap.keys()];
    notifyProvidersUpdated(ctx, affectedProviders);

    let disposed = false;
    return () => {
      if (disposed) return;
      disposed = true;
      meta.active = false;
      layers.delete(hiddenMap);
      if (layers.size === 0 && llm[hiddenLayers] === layers) delete llm[hiddenLayers];
      uninstallWrapper(llm, wrapped);
      notifyProvidersUpdated(ctx, affectedProviders);
    };
  };

  if (typeof ctx?.effect === 'function') {
    ctx.effect(setup, 'harness-enhanced-model-visibility: filter listModels');
    return undefined;
  }
  return setup();
}
