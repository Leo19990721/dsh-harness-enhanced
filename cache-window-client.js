import { CACHE_WINDOW_MS, CACHE_WINDOW_PROJECTION_KEY, TPS_WINDOW_PROJECTION_KEY, currentWindowRoute, summarizeCacheWindow, summarizeTpsWindow } from './cache-window.js';

const CACHE_WINDOW_SLOT = 'conversation.composer.dock';
const CACHE_WINDOW_ENTRY_ID = 'harness-enhanced.cache-window';
const CACHE_WINDOW_NS = 'harnessEnhanced.cacheWindow';
const CACHE_WINDOW_ATTR = 'data-he-cache-window';
const CACHE_WINDOW_MAX_TIMER_MS = 60_000;

const CACHE_WINDOW_LOCALE = {
  zh: { label: '缓存命中（2小时）', speed: '输出速度（2小时）', scope: '当前会话所选模型最近 2 小时' },
  en: { label: 'Cache hit (2h)', speed: 'Output speed (2h)', scope: 'Selected model in this session over the last 2 hours' },
};

function readCssProperty(element, property) {
  const direct = element?.style?.getPropertyValue?.(property)?.trim();
  if (direct) return direct;
  const raw = element?.getAttribute?.('style');
  if (typeof raw !== 'string') return '';
  const escaped = property.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = new RegExp(`(?:^|;)\\s*${escaped}\\s*:\\s*([^;]+)`, 'i').exec(raw);
  return match ? match[1].trim() : '';
}

function billedInputFromUsage(usage) {
  if (!usage || typeof usage !== 'object') return 0;
  return (usage.uncachedInputTokens ?? 0) + (usage.cacheReadTokens ?? 0) + (usage.cacheWriteTokens ?? 0);
}

function countExpandedTriggers(doc, selector) {
  const root = doc?.body ?? doc;
  const docks = root?.querySelectorAll?.('[data-composer-dock]');
  if (!docks) return 0;
  let count = 0;
  for (const dock of docks) {
    const anchor = dock.querySelector?.(selector);
    const btn = anchor?.querySelector?.('button[aria-expanded]');
    if (btn?.getAttribute?.('aria-expanded') === 'true') count += 1;
  }
  return count;
}

/**
 * Match only the dialog anchored to this dock and stat in split views.
 * Supports both CSS Anchor Positioning (anchor-name/position-anchor) and
 * browsers that drop unsupported anchor CSS properties (unambiguous single-open fallback).
 */
export function findUsageDialogList(dock, doc, stat = 'usage') {
  const selector = `[data-composer-stat="${stat}"]`;
  const usageAnchor = dock?.querySelector?.(selector);
  if (!usageAnchor) return { expanded: false, dl: null };
  const button = usageAnchor.querySelector?.('button[aria-expanded]');
  if (!button || button.getAttribute('aria-expanded') !== 'true') {
    return { expanded: false, dl: null };
  }
  const root = doc?.body ?? doc;
  const lists = root?.querySelectorAll?.(stat === 'usage' ? 'dl[data-session-stats-usage]' : 'dl[data-session-stats-details]');
  if (!lists || lists.length === 0) return { expanded: true, dl: null };

  const anchorName = readCssProperty(usageAnchor, 'anchor-name');
  if (anchorName) {
    let anyPanelHasAnchor = false;
    for (const dl of lists) {
      const panel = dl.closest?.('[role="dialog"]');
      const panelAnchor = panel ? readCssProperty(panel, 'position-anchor') : '';
      if (panelAnchor) anyPanelHasAnchor = true;
      if (panelAnchor === anchorName) {
        return { expanded: true, dl };
      }
    }
    if (anyPanelHasAnchor) return { expanded: true, dl: null };
  }
  return {
    expanded: true,
    dl: lists.length === 1 && countExpandedTriggers(doc, selector) === 1 ? lists[0] : null,
  };
}

export function removeCacheWindowRow(dl, attr = CACHE_WINDOW_ATTR) {
  if (!dl?.children) return;
  for (const child of [...dl.children]) {
    if (child.getAttribute?.(attr)) child.remove();
  }
}

/**
 * Insert or update the single native-style <dt>/<dd> row directly under the
 * official "缓存命中" row inside <dl data-session-stats-usage>, inheriting all
 * host font, color, alignment, and grid spacing with zero added styles.
 */
export function syncCacheWindowRow(dl, { label, value, hasWholeCacheHit, ownerDoc, title, attr = CACHE_WINDOW_ATTR }) {
  if (!dl || !ownerDoc) return;
  let labelNode = null;
  let valueNode = null;
  const nativeChildren = [];
  for (const child of [...dl.children]) {
    const mark = child.getAttribute?.(attr);
    if (mark === 'label') {
      if (labelNode === null) labelNode = child;
      else child.remove();
    } else if (mark === 'value') {
      if (valueNode === null) valueNode = child;
      else child.remove();
    } else {
      nativeChildren.push(child);
    }
  }

  const firstIsCacheHit = hasWholeCacheHit
    && nativeChildren.length >= 2
    && nativeChildren[0].tagName?.toUpperCase() === 'DT'
    && nativeChildren[1].tagName?.toUpperCase() === 'DD';
  // Official ActivityPill puts TPS last (when present).
  const insertBeforeNode = attr !== CACHE_WINDOW_ATTR ? null : nativeChildren[firstIsCacheHit ? 2 : 0] ?? null;

  if (labelNode === null) {
    labelNode = ownerDoc.createElement('dt');
    labelNode.setAttribute(attr, 'label');
  }
  if (valueNode === null) {
    valueNode = ownerDoc.createElement('dd');
    valueNode.setAttribute(attr, 'value');
  }
  if (labelNode.textContent !== label) labelNode.textContent = label;
  if (title && labelNode.title !== title) labelNode.title = title;
  if (valueNode.textContent !== value) valueNode.textContent = value;

  const alreadyPlaced = labelNode.parentNode === dl
    && valueNode.parentNode === dl
    && labelNode.nextSibling === valueNode
    && valueNode.nextSibling === insertBeforeNode;
  if (!alreadyPlaced) {
    dl.insertBefore(labelNode, insertBeforeNode);
    dl.insertBefore(valueNode, insertBeforeNode);
  }
}

export function registerCacheWindow(ctx, React, view = window, { now = () => Date.now() } = {}) {
  const { createElement: h, useEffect, useLayoutEffect, useRef } = React;
  const useSyncEffect = useLayoutEffect ?? useEffect;
  const refreshedSessions = new Set();

  ctx.effect(() => ctx.locale.register(CACHE_WINDOW_NS, CACHE_WINDOW_LOCALE), 'harness-enhanced: cache window translations');

  function CacheWindowCompanion({ sessionId, useProjection, t }) {
    const markerRef = useRef(null);
    const tokenUsage = useProjection('tokenUsage');
    const samples = useProjection(CACHE_WINDOW_PROJECTION_KEY);
    const speedSamples = useProjection(TPS_WINDOW_PROJECTION_KEY);
    const route = currentWindowRoute(useProjection('modelSelection'), samples, speedSamples);
    const hasWholeCacheHit = billedInputFromUsage(tokenUsage) > 0;
    const translate = key => {
      const text = t?.(key);
      return text && text !== key ? text : CACHE_WINDOW_LOCALE.zh[key];
    };

    // On HMR reload over an already-open session, pull the newly registered
    // Host projection once via the public sessions API.
    useEffect(() => {
      if (!sessionId || tokenUsage === undefined || (samples !== undefined && speedSamples !== undefined)) return;
      if (refreshedSessions.has(sessionId)) return;
      if (refreshedSessions.size >= 128) refreshedSessions.clear();
      refreshedSessions.add(sessionId);
      try {
        void Promise.resolve(ctx.sessions?.refreshProjections?.(sessionId)).catch(() => {
          refreshedSessions.delete(sessionId);
        });
      } catch {
        refreshedSessions.delete(sessionId);
      }
    }, [sessionId, tokenUsage, samples, speedSamples]);

    const title = translate('scope');
    useWindowRow(markerRef, sessionId, 'usage', samples, route, translate('label'), title, hasWholeCacheHit);
    useWindowRow(markerRef, sessionId, 'activity', speedSamples, route, translate('speed'), title);
    return h('span', { ref: markerRef, hidden: true, 'aria-hidden': 'true' });
  }

  function useWindowRow(markerRef, sessionId, stat, samples, route, label, title, hasWholeCacheHit) {
    const attr = stat === 'usage' ? CACHE_WINDOW_ATTR : 'data-he-tps-window';
    const syncRef = useRef(null);
    const latestRef = useRef(null);
    latestRef.current = { samples, hasWholeCacheHit, label, title, route };

    useSyncEffect(() => {
      const marker = markerRef.current;
      const doc = marker?.ownerDocument ?? view?.document;
      const dock = marker?.closest?.('[data-composer-dock]');
      if (!doc || !dock) return undefined;

      let attachedDl = null;
      let dlObserver = null;
      let bodyObserver = null;
      let timerId = null;
      let disposed = false;
      let syncing = false;

      const clearTimer = () => {
        if (timerId !== null) {
          view.clearTimeout(timerId);
          timerId = null;
        }
      };

      const stopBodyObserver = () => {
        if (bodyObserver !== null) {
          bodyObserver.disconnect();
          bodyObserver = null;
        }
      };

      const detachDl = () => {
        clearTimer();
        if (dlObserver !== null) {
          dlObserver.disconnect();
          dlObserver = null;
        }
        if (attachedDl !== null) {
            removeCacheWindowRow(attachedDl, attr);
          attachedDl = null;
        }
      };

      const sync = () => {
        if (disposed || syncing) return;
        syncing = true;
        try {
          clearTimer();
          const current = latestRef.current;
          if (!Array.isArray(current.samples)) {
            stopBodyObserver();
            detachDl();
            return;
          }
          const { expanded, dl } = findUsageDialogList(dock, doc, stat);
          if (dl !== attachedDl) {
            detachDl();
            if (dl !== null) {
              attachedDl = dl;
              if (typeof view.MutationObserver === 'function') {
                dlObserver = new view.MutationObserver(sync);
                dlObserver.observe(dl, { childList: true });
              }
            }
          }
          if (expanded && dl === null) {
            if (bodyObserver === null && doc.body && typeof view.MutationObserver === 'function') {
              bodyObserver = new view.MutationObserver(sync);
              bodyObserver.observe(doc.body, { childList: true });
            }
          } else {
            stopBodyObserver();
          }
          if (attachedDl === null) return;

          const currentNow = now();
          const summary = stat === 'usage'
            ? summarizeCacheWindow(current.samples, currentNow, CACHE_WINDOW_MS, current.route)
            : summarizeTpsWindow(current.samples, currentNow, current.route);
          syncCacheWindowRow(attachedDl, {
            attr, title: current.title,
            label: current.label,
            value: summary.text,
            hasWholeCacheHit: current.hasWholeCacheHit,
            ownerDoc: doc,
          });
          dlObserver?.takeRecords?.();
          if (summary.nextExpiryAt !== null && typeof view.setTimeout === 'function') {
            const delay = Math.min(Math.max(1, summary.nextExpiryAt - currentNow), CACHE_WINDOW_MAX_TIMER_MS);
            timerId = view.setTimeout(() => {
              timerId = null;
              sync();
            }, delay);
          }
        } finally {
          syncing = false;
        }
      };

      syncRef.current = sync;
      const dockObserver = typeof view.MutationObserver === 'function'
        ? new view.MutationObserver(sync)
        : null;
      dockObserver?.observe(dock, {
        subtree: true,
        childList: true,
        attributes: true,
        attributeFilter: ['aria-expanded', 'style'],
      });
      const onVisibilityChange = () => {
        if (doc.hidden !== true && attachedDl !== null) sync();
      };
      doc.addEventListener?.('visibilitychange', onVisibilityChange);
      sync();

      return () => {
        disposed = true;
        if (syncRef.current === sync) syncRef.current = null;
        dockObserver?.disconnect();
        stopBodyObserver();
        doc.removeEventListener?.('visibilitychange', onVisibilityChange);
        detachDl();
      };
    }, [sessionId, stat]);

    useSyncEffect(() => {
      syncRef.current?.();
    }, [samples, route, hasWholeCacheHit, label, title]);
  }

  return ctx.slots.inject(CACHE_WINDOW_SLOT, () => ctx.slots.register({
    name: CACHE_WINDOW_SLOT,
    id: CACHE_WINDOW_ENTRY_ID,
    order: 2,
    locale: CACHE_WINDOW_NS,
  }, props => {
    if (typeof props?.sessionId !== 'string' || props.sessionId === '' || typeof props.useProjection !== 'function') {
      return null;
    }
    return h(CacheWindowCompanion, { ...props, key: props.sessionId });
  }));
}
