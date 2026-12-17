import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { apply } from '../index.js';
import {
  CACHE_WINDOW_EMPTY_TEXT,
  CACHE_WINDOW_MS,
  CACHE_WINDOW_PROJECTION_KEY,
  CACHE_WINDOW_RETENTION_MS,
  CACHE_WINDOW_STATE_VERSION,
  TPS_WINDOW_PROJECTION_KEY,
  currentWindowRoute,
  windowRoute,
  cacheWindowStateSchema,
  cacheWindowViewSchema,
  createCacheWindowProjectionDefinition,
  createInitialCacheWindowState,
  extractAssistantUsage,
  foldCacheWindowEvent,
  formatCacheHitPercent,
  summarizeCacheWindow,
} from '../cache-window.js';
import { registerCacheWindowHost } from '../cache-window-host.js';
import {
  findUsageDialogList,
  registerCacheWindow,
  removeCacheWindowRow,
  syncCacheWindowRow,
} from '../cache-window-client.js';

function assistantMessage(turn, step, time, usage, stream = []) {
  return {
    type: 'assistant/message',
    time,
    data: {
      turn,
      step,
      ...(usage === undefined ? {} : { usage }),
      stream,
    },
  };
}

function assistantAttempt(turn, step, time, usages = []) {
  return {
    type: 'assistant/attempt',
    time,
    data: {
      turn,
      step,
      stream: usages.map(usage => ({ type: 'chunk', chunk: { type: 'usage', usage } })),
    },
  };
}

function retryStarted(turn, step, time, retry = 1) {
  return {
    type: 'llm/retry-started',
    time,
    data: { retryId: `retry-${turn}-${step}-${retry}`, turn, step, retry },
  };
}

function foldAll(events, initial = createInitialCacheWindowState()) {
  let state = initial;
  for (const event of events) state = foldCacheWindowEvent(state, event);
  return state;
}

/** Reference whole-log fold matching @deepseek-ai/dsh-token-meter/src/usage-projection.ts:81-144. */
function referenceTokenUsage(events) {
  let totals = { uncachedInputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
  let last = null;
  for (const event of events) {
    if (event.type === 'llm/retry-started') {
      if (last?.turn === event.data.turn && last.step === event.data.step) last = null;
      continue;
    }
    if (event.type !== 'assistant/message' && event.type !== 'assistant/attempt') continue;
    const usage = extractAssistantUsage(event);
    if (usage === undefined) continue;
    const buckets = {
      uncachedInputTokens: usage.inputTokens,
      outputTokens: usage.outputTokens,
      cacheReadTokens: usage.cacheReadTokens ?? 0,
      cacheWriteTokens: usage.cacheWriteTokens ?? 0,
    };
    const prev = last !== null && last.turn === event.data.turn && last.step === event.data.step ? last.buckets : undefined;
    if (prev !== undefined
      && prev.uncachedInputTokens === buckets.uncachedInputTokens
      && prev.outputTokens === buckets.outputTokens
      && prev.cacheReadTokens === buckets.cacheReadTokens
      && prev.cacheWriteTokens === buckets.cacheWriteTokens) continue;
    totals = {
      uncachedInputTokens: totals.uncachedInputTokens - (prev?.uncachedInputTokens ?? 0) + buckets.uncachedInputTokens,
      outputTokens: totals.outputTokens - (prev?.outputTokens ?? 0) + buckets.outputTokens,
      cacheReadTokens: totals.cacheReadTokens - (prev?.cacheReadTokens ?? 0) + buckets.cacheReadTokens,
      cacheWriteTokens: totals.cacheWriteTokens - (prev?.cacheWriteTokens ?? 0) + buckets.cacheWriteTokens,
    };
    last = { turn: event.data.turn, step: event.data.step, buckets };
  }
  return totals;
}

test('formatCacheHitPercent matches official token-format integer precision and avoids rounding partial hits to 100%', () => {
  assert.equal(formatCacheHitPercent(0, 0), null);
  assert.equal(formatCacheHitPercent(0, 1000), '0');
  assert.equal(formatCacheHitPercent(1000, 1000), '100');
  assert.equal(formatCacheHitPercent(1, 2), '50');
  assert.equal(formatCacheHitPercent(1, 200), '1');
  assert.equal(formatCacheHitPercent(199, 200), '99.5');
  assert.equal(formatCacheHitPercent(995, 1000), '99.5');
  assert.equal(formatCacheHitPercent(9996, 10000), '99.96');
  assert.equal(formatCacheHitPercent(99999, 100000), '99.999');
  assert.equal(formatCacheHitPercent(700, 1000), '70');
});

test('weights by token count, includes cacheWrite in denominator, excludes output and standalone compaction/summary', () => {
  const base = Date.parse('2026-12-14T22:00:00+08:00');
  const events = [
    assistantMessage(1, 0, base, { inputTokens: 80, cacheReadTokens: 0, cacheWriteTokens: 20, outputTokens: 9_000 }),
    {
      type: 'compaction/summary',
      time: base + 10_000,
      data: {
        compactionId: 'cmp-1',
        usage: { inputTokens: 50_000, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 500 },
      },
    },
    assistantMessage(2, 0, base + 20_000, { inputTokens: 50, cacheReadTokens: 900, cacheWriteTokens: 50, outputTokens: 2_000 }),
    { type: 'user/message', time: base + 25_000, data: { role: 'user', content: [] } },
    { type: 'tool/result', time: base + 26_000, data: { turn: 2, step: 0 } },
  ];

  let state = createInitialCacheWindowState();
  state = foldCacheWindowEvent(state, events[0]);
  const afterCompaction = foldCacheWindowEvent(state, events[1]);
  assert.equal(afterCompaction, state);
  state = foldCacheWindowEvent(afterCompaction, events[2]);
  assert.equal(foldCacheWindowEvent(state, events[3]), state);
  assert.equal(foldCacheWindowEvent(state, events[4]), state);

  // Token-weighted: 900 / (100 + 1000) = 900 / 1100 = 81.818% -> 82% (NOT unweighted mean 45%)
  const summary = summarizeCacheWindow(state.buckets, base + 60_000);
  assert.equal(summary.cacheReadTokens, 900);
  assert.equal(summary.billedInputTokens, 1100);
  assert.equal(summary.percent, '82');
  assert.equal(summary.text, '82%');
});

test('mirrors official tokenUsage for stream fallback, dedup, same/cross-minute replacement, and llm/retry-started', () => {
  const t0 = Date.parse('2026-12-14T22:00:50+08:00');
  const events = [
    // Multiple usage chunks inside one attempt stream: last chunk wins
    assistantAttempt(1, 0, t0, [
      { inputTokens: 500, outputTokens: 10, cacheReadTokens: 100 },
      { inputTokens: 200, outputTokens: 20, cacheReadTokens: 800 },
    ]),
    // Exact duplicate settlement on same (turn, step) without retry-started -> dedup no-op
    assistantMessage(1, 0, t0 + 1_000, { inputTokens: 200, outputTokens: 20, cacheReadTokens: 800 }),
    // Updated settlement crossing minute boundary (22:00:50 -> 22:01:05) without retry-started -> replaces previous bucket
    assistantMessage(1, 0, t0 + 15_000, { inputTokens: 100, outputTokens: 40, cacheReadTokens: 900, cacheWriteTokens: 0 }),
    // Retry started closes replacement slot while keeping buckets reference identical (zero wire broadcast)
    retryStarted(1, 0, t0 + 16_000, 1),
    // Retried attempt adds separately
    assistantAttempt(1, 0, t0 + 17_000, [
      { inputTokens: 100, outputTokens: 5, cacheReadTokens: 300, cacheWriteTokens: 100 },
    ]),
    // Another retry started + final message via stream fallback (data.usage absent)
    retryStarted(1, 0, t0 + 18_000, 2),
    assistantMessage(1, 0, t0 + 19_000, undefined, [
      { type: 'chunk', chunk: { type: 'text-delta', text: 'ok' } },
      { type: 'chunk', chunk: { type: 'usage', usage: { inputTokens: 50, outputTokens: 80, cacheReadTokens: 450 } } },
    ]),
    // Output-only settlement (0 billed input) preserves buckets reference (no redundant wire broadcast)
    assistantMessage(2, 0, t0 + 20_000, { inputTokens: 0, outputTokens: 200, cacheReadTokens: 0, cacheWriteTokens: 0 }),
  ];

  let state = createInitialCacheWindowState();
  state = foldCacheWindowEvent(state, events[0]);
  const deduped = foldCacheWindowEvent(state, events[1]);
  assert.equal(deduped, state);
  state = foldCacheWindowEvent(deduped, events[2]);
  // Previous minute bucket 22:00 was emptied by the cross-minute replacement -> only 22:01 bucket remains
  assert.equal(state.buckets.length, 1);
  assert.equal(state.buckets[0][0], t0 + 15_000);

  const afterRetry = foldCacheWindowEvent(state, events[3]);
  assert.notEqual(afterRetry, state);
  assert.equal(afterRetry.buckets, state.buckets);
  assert.equal(afterRetry.last, null);
  assert.equal(foldCacheWindowEvent(afterRetry, retryStarted(99, 0, t0 + 16_500)), afterRetry);

  const beforeOutputOnly = foldAll(events.slice(4, 7), afterRetry);
  state = foldCacheWindowEvent(beforeOutputOnly, events[7]);
  assert.equal(state.buckets, beforeOutputOnly.buckets);

  const expected = referenceTokenUsage(events);
  const expectedBilled = expected.uncachedInputTokens + expected.cacheReadTokens + expected.cacheWriteTokens;
  const summary = summarizeCacheWindow(state.buckets, t0 + 30_000);
  assert.equal(summary.cacheReadTokens, expected.cacheReadTokens);
  assert.equal(summary.billedInputTokens, expectedBilled);
  assert.equal(summary.text, `${formatCacheHitPercent(expected.cacheReadTokens, expectedBilled)}%`);

  // Steps at the exact same millisecond may share a bucket, but settle independently.
  let shared = foldCacheWindowEvent(createInitialCacheWindowState(), assistantMessage(1, 0, t0, {
    inputTokens: 100, outputTokens: 10, cacheReadTokens: 400,
  }));
  shared = foldCacheWindowEvent(shared, assistantAttempt(2, 0, t0, [
    { inputTokens: 200, outputTokens: 0, cacheReadTokens: 800 },
  ]));
  assert.equal(shared.buckets.length, 1);
  assert.deepEqual(shared.buckets[0], [t0, 1200, 1500, null]);
  // Replace turn 2 step 0 with zero-input settlement -> turn 1 step 0's (400 / 500) remains intact
  shared = foldCacheWindowEvent(shared, assistantMessage(2, 0, t0 + 2_000, {
    inputTokens: 0, outputTokens: 150, cacheReadTokens: 0, cacheWriteTokens: 0,
  }));
  assert.equal(shared.buckets.length, 1);
  assert.equal(shared.buckets[0][1], 400);
  assert.equal(shared.buckets[0][2], 500);
  assert.doesNotThrow(() => cacheWindowStateSchema.parse(shared));

  // Replacing a solo bucket with zero-input settlement drops the bucket cleanly
  let solo = foldCacheWindowEvent(createInitialCacheWindowState(), assistantAttempt(3, 0, t0, [
    { inputTokens: 100, outputTokens: 0, cacheReadTokens: 900 },
  ]));
  solo = foldCacheWindowEvent(solo, assistantMessage(3, 0, t0 + 50, {
    inputTokens: 0, outputTokens: 150, cacheReadTokens: 0, cacheWriteTokens: 0,
  }));
  assert.equal(solo.buckets.length, 0);
  assert.equal(summarizeCacheWindow(solo.buckets, t0 + 100).text, CACHE_WINDOW_EMPTY_TEXT);
  assert.doesNotThrow(() => cacheWindowStateSchema.parse(solo));
});

test('supports midnight crossing, millisecond window boundary, and empty-window em dash', () => {
  const sameMinute = foldAll([
    assistantMessage(1, 0, 20_000, {inputTokens: 0, outputTokens: 1, cacheReadTokens: 100}),
    assistantMessage(2, 0, 10_000, {inputTokens: 200_000, outputTokens: 1}),
  ]);
  assert.equal(summarizeCacheWindow(sameMinute.buckets, 10_001 + CACHE_WINDOW_MS).text, '100%');
  assert.equal(summarizeCacheWindow(sameMinute.buckets, 19_999).text, '0%');
  assert.equal(summarizeCacheWindow(sameMinute.buckets, 19_999).nextExpiryAt, 20_000);
  const beforeMidnight = Date.parse('2026-12-14T23:10:00.000+08:00');
  const afterMidnight = Date.parse('2026-12-15T00:40:00.000+08:00');
  const state = foldAll([
    assistantMessage(1, 0, beforeMidnight, { inputTokens: 1000, outputTokens: 50, cacheReadTokens: 0 }),
    assistantMessage(2, 0, afterMidnight, { inputTokens: 100, outputTokens: 50, cacheReadTokens: 900 }),
  ]);

  const at0050 = Date.parse('2026-12-15T00:50:00.000+08:00');
  const s1 = summarizeCacheWindow(state.buckets, at0050);
  assert.equal(s1.text, '45%');
  assert.equal(s1.nextExpiryAt, beforeMidnight + CACHE_WINDOW_MS + 1);

  const exactBoundary = beforeMidnight + CACHE_WINDOW_MS;
  assert.equal(summarizeCacheWindow(state.buckets, exactBoundary).text, '45%');

  const justPastFirst = exactBoundary + 1;
  const s2 = summarizeCacheWindow(state.buckets, justPastFirst);
  assert.equal(s2.text, '90%');
  assert.equal(s2.nextExpiryAt, afterMidnight + CACHE_WINDOW_MS + 1);

  const allExpired = afterMidnight + CACHE_WINDOW_MS + 1;
  const s3 = summarizeCacheWindow(state.buckets, allExpired);
  assert.equal(s3.billedInputTokens, 0);
  assert.equal(s3.percent, null);
  assert.equal(s3.text, CACHE_WINDOW_EMPTY_TEXT);
  assert.equal(s3.nextExpiryAt, null);
});

test('never truncates >10,000 valid 2-hour samples while keeping wire & checkpoint payloads compact and exact', () => {
  const start = Date.parse('2026-12-14T15:00:00.000+08:00');
  const events = [];
  // 300 events spanning 7.5 hours (cold history / pagination / checkpoint roundtrip)
  for (let i = 0; i < 300; i += 1) {
    const time = start + i * 90_000;
    const cacheRead = i >= 220 ? 900 : 100;
    const input = 1000 - cacheRead;
    events.push(assistantMessage(i + 1, 0, time, { inputTokens: input, outputTokens: 20, cacheReadTokens: cacheRead }));
  }

  const fullState = foldAll(events);
  const checkpointedRaw = JSON.parse(JSON.stringify(foldAll(events.slice(0, 180))));
  const restored = cacheWindowStateSchema.parse(checkpointedRaw);
  const resumedState = foldAll(events.slice(180), restored);
  assert.deepEqual(resumedState, fullState);

  const lastTime = events.at(-1).time;
  assert.equal(fullState.watermark, lastTime);
  for (const [bucketTime] of fullState.buckets) {
    assert.ok(bucketTime >= lastTime - CACHE_WINDOW_RETENTION_MS);
  }
  assert.equal(fullState.buckets.length, events.filter(e => e.time >= lastTime - CACHE_WINDOW_RETENTION_MS).length);

  const def = createCacheWindowProjectionDefinition();
  assert.equal(def.wire.summary, false);
  assert.equal(def.wire.view(fullState), fullState.buckets);
  assert.deepEqual(def.wire.viewSchema.parse(def.wire.view(fullState)), fullState.buckets);

  // High-volume burst: 10,000 valid samples inside a single 2-hour window -> ZERO truncation!
  const burstBase = Date.parse('2026-12-14T20:00:00.000+08:00');
  let burstState = createInitialCacheWindowState();
  const burstCount = 10_000;
  let expectedCr = 0;
  let expectedBi = 0;
  for (let i = 0; i < burstCount; i += 1) {
    const time = burstBase + Math.floor((i * (CACHE_WINDOW_MS - 1_000)) / burstCount);
    const cr = 70 + (i % 30);
    const input = 100 - cr;
    const cw = i % 5;
    expectedCr += cr;
    expectedBi += input + cr + cw;
    burstState = foldCacheWindowEvent(burstState, assistantMessage(i + 1, 0, time, {
      inputTokens: input, outputTokens: 5, cacheReadTokens: cr, cacheWriteTokens: cw,
    }));
  }
  assert.equal(burstState.buckets.length, burstCount);
  const wireBytes = Buffer.byteLength(JSON.stringify(def.wire.view(burstState)), 'utf8');
  assert.ok(wireBytes < 32 * burstCount, `wire payload exceeds 32 bytes per synthetic settlement: ${wireBytes}`);
  assert.doesNotThrow(() => cacheWindowStateSchema.parse(burstState));
  assert.doesNotThrow(() => cacheWindowViewSchema.parse(burstState.buckets));

  const burstSummary = summarizeCacheWindow(burstState.buckets, burstBase + CACHE_WINDOW_MS - 1_000);
  assert.equal(burstSummary.cacheReadTokens, expectedCr);
  assert.equal(burstSummary.billedInputTokens, expectedBi);
});

test('state and view schemas reject malformed persisted or wire payloads', () => {
  const t = Date.parse('2026-12-14T20:00:00.000+08:00');
  for (const bad of [
    null,
    {},
    { watermark: -1, buckets: [], last: null },
    { watermark: -0, buckets: [], last: null },
    { watermark: t, buckets: [[t, 50, 100]], last: null }, // v2
    { watermark: t, requestRoute: null, buckets: [[t, 200, 100, null]], last: null }, // cacheRead > billedInput
    { watermark: t, requestRoute: null, buckets: [[t, 0, 0, null]], last: null }, // zero billedInput
    { watermark: t, requestRoute: null, buckets: [[t, 50, 100, null], [t, 50, 100, null]], last: null },
    { watermark: t, requestRoute: null, buckets: [[t + 60_000, 50, 100, null], [t, 50, 100, null]], last: null },
    { watermark: t, buckets: [], last: null, extra: true },
    {
      watermark: t,
      requestRoute: null, buckets: [[t, 5, 10, null]],
      last: {
        turn: 1, step: 0, bucketId: t, route: null,
        uncachedInputTokens: 50, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0,
      },
    }, // bucket does not cover last contribution
  ]) {
    assert.equal(cacheWindowStateSchema.safeParse(bad).success, false);
    assert.throws(() => cacheWindowStateSchema.parse(bad));
  }
  assert.equal(cacheWindowViewSchema.safeParse('not-an-array').success, false);
  assert.equal(cacheWindowViewSchema.safeParse([[t, 50]]).success, false);
});

test('Host registers the projection unit via optional sessionProjections injection and survives absent service', async () => {
  const registered = [];
  let awaited = false;
  registerCacheWindowHost({
    inject(keys, mount) {
      assert.deepEqual(keys, ['sessionProjections']);
      return mount({
        sessionProjections: {
          async register(def) {
            registered.push(def);
            awaited = true;
            return { stateOf() {}, readerFor() {}, async dispose() {} };
          },
        },
      });
    },
  });
  await Promise.resolve();
  assert.equal(awaited, true);
  const [registeredDef, tps] = registered;
  assert.equal(tps.key, TPS_WINDOW_PROJECTION_KEY);
  assert.equal(tps.wire.summary, false);
  assert.equal(registeredDef.key, CACHE_WINDOW_PROJECTION_KEY);
  assert.equal(registeredDef.stateVersion, CACHE_WINDOW_STATE_VERSION);
  assert.equal(registeredDef.wire.summary, false);

  const fromIndex = [];
  apply({
    inject(keys, mount) {
      if (keys.includes('sessionProjections')) {
        void mount({
          sessionProjections: {
            async register(def) { fromIndex.push(def.key); },
          },
        });
      }
    },
  });
  await Promise.resolve();
  assert.deepEqual(fromIndex, [CACHE_WINDOW_PROJECTION_KEY, TPS_WINDOW_PROJECTION_KEY]);

  assert.doesNotThrow(() => registerCacheWindowHost({ inject() {} }));
});

/** Minimal DOM + MutationObserver + Timer + React harness for end-to-end client testing without external deps. */
function createDomHarness(initialNow) {
  let currentNow = initialNow;
  let nextTimerId = 1;
  const timers = new Map();
  const observers = new Set();
  const docListeners = new Map();

  function notifyObservers(target, type, attributeName = null) {
    for (const obs of [...observers]) {
      if (obs.disconnected) continue;
      for (const rec of obs.targets) {
        const matchesNode = rec.node === target || (rec.options.subtree && rec.node.contains(target));
        if (!matchesNode) continue;
        if (type === 'childList' && rec.options.childList) {
          obs.callback([{ type: 'childList', target }]);
          break;
        }
        if (type === 'attributes' && rec.options.attributes) {
          if (!rec.options.attributeFilter || rec.options.attributeFilter.includes(attributeName)) {
            obs.callback([{ type: 'attributes', target, attributeName }]);
            break;
          }
        }
      }
    }
  }

  class FakeElement {
    constructor(tagName, ownerDocument) {
      this.tagName = tagName.toUpperCase();
      this.ownerDocument = ownerDocument;
      this.parentNode = null;
      this.children = [];
      this.attributes = new Map();
      this._textContent = '';
      this.styleProps = new Map();
      this.style = {
        getPropertyValue: name => this.styleProps.get(name.toLowerCase()) ?? '',
        setProperty: (name, value) => {
          this.styleProps.set(name.toLowerCase(), String(value));
          this.attributes.set('style', [...this.styleProps].map(([k, v]) => `${k}: ${v}`).join('; '));
          notifyObservers(this, 'attributes', 'style');
        },
      };
    }

    get isConnected() {
      let cur = this;
      while (cur) {
        if (cur === this.ownerDocument.body) return true;
        cur = cur.parentNode;
      }
      return false;
    }

    get textContent() { return this._textContent; }
    set textContent(value) { this._textContent = String(value); }

    get nextSibling() {
      if (!this.parentNode) return null;
      const idx = this.parentNode.children.indexOf(this);
      return idx >= 0 ? (this.parentNode.children[idx + 1] ?? null) : null;
    }

    setAttribute(name, value) {
      const str = String(value);
      this.attributes.set(name, str);
      if (name === 'style') {
        this.styleProps.clear();
        for (const part of str.split(';')) {
          const colon = part.indexOf(':');
          if (colon > 0) this.styleProps.set(part.slice(0, colon).trim().toLowerCase(), part.slice(colon + 1).trim());
        }
      }
      notifyObservers(this, 'attributes', name);
    }

    getAttribute(name) {
      return this.attributes.has(name) ? this.attributes.get(name) : null;
    }

    hasAttribute(name) {
      return this.attributes.has(name);
    }

    appendChild(child) {
      return this.insertBefore(child, null);
    }

    insertBefore(child, referenceNode) {
      if (child.parentNode) child.remove();
      child.parentNode = this;
      if (referenceNode === null || referenceNode === undefined) {
        this.children.push(child);
      } else {
        const idx = this.children.indexOf(referenceNode);
        if (idx === -1) throw new Error('referenceNode is not a child');
        this.children.splice(idx, 0, child);
      }
      notifyObservers(this, 'childList');
      return child;
    }

    remove() {
      if (!this.parentNode) return;
      const parent = this.parentNode;
      const idx = parent.children.indexOf(this);
      if (idx >= 0) parent.children.splice(idx, 1);
      this.parentNode = null;
      notifyObservers(parent, 'childList');
    }

    contains(node) {
      let cur = node;
      while (cur) {
        if (cur === this) return true;
        cur = cur.parentNode;
      }
      return false;
    }

    matches(selector) {
      return matchSelector(this, selector);
    }

    closest(selector) {
      let cur = this;
      while (cur) {
        if (cur.matches(selector)) return cur;
        cur = cur.parentNode;
      }
      return null;
    }

    querySelector(selector) {
      return this.querySelectorAll(selector)[0] ?? null;
    }

    querySelectorAll(selector) {
      const out = [];
      const walk = node => {
        for (const child of node.children) {
          if (child.matches(selector)) out.push(child);
          walk(child);
        }
      };
      walk(this);
      return out;
    }
  }

  function matchSelector(el, selector) {
    const m = /^([a-z0-9_-]*)(?:\[([a-z0-9_-]+)(?:="([^"]*)")?\])?$/i.exec(selector.trim());
    if (!m) throw new Error(`Unsupported selector in test harness: ${selector}`);
    const [, tag, attr, val] = m;
    if (tag && el.tagName !== tag.toUpperCase()) return false;
    if (attr) {
      if (!el.hasAttribute(attr)) return false;
      if (val !== undefined && el.getAttribute(attr) !== val) return false;
    }
    return true;
  }

  const document = {
    hidden: false,
    body: null,
    createElement(tag) { return new FakeElement(tag, document); },
    addEventListener(type, fn) {
      if (!docListeners.has(type)) docListeners.set(type, new Set());
      docListeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      docListeners.get(type)?.delete(fn);
    },
    dispatchVisibility(hidden) {
      document.hidden = hidden;
      for (const fn of [...(docListeners.get('visibilitychange') ?? [])]) fn();
    },
  };
  document.body = new FakeElement('body', document);

  class MutationObserver {
    constructor(callback) {
      this.callback = callback;
      this.targets = [];
      this.disconnected = false;
      observers.add(this);
    }
    observe(node, options) {
      this.disconnected = false;
      this.targets.push({ node, options });
    }
    takeRecords() { return []; }
    disconnect() {
      this.disconnected = true;
      this.targets.length = 0;
      observers.delete(this);
    }
  }

  const view = {
    document,
    MutationObserver,
    setTimeout(fn, delay) {
      const id = nextTimerId++;
      timers.set(id, { fn, runAt: currentNow + delay, delay });
      return id;
    },
    clearTimeout(id) {
      timers.delete(id);
    },
  };

  function advanceTo(targetNow) {
    currentNow = targetNow;
    while (true) {
      let due = null;
      for (const [id, entry] of timers) {
        if (entry.runAt <= currentNow && (due === null || entry.runAt < due.entry.runAt)) {
          due = { id, entry };
        }
      }
      if (due === null) break;
      timers.delete(due.id);
      due.entry.fn();
    }
  }

  function createMiniReact() {
    let activeInstance = null;
    const React = {
      createElement(type, props, ...children) {
        return { type, props: props ?? {}, children };
      },
      useRef(initial) {
        const inst = activeInstance;
        const idx = inst.hookIndex++;
        if (!(idx in inst.hooks)) inst.hooks[idx] = { current: initial };
        return inst.hooks[idx];
      },
      useEffect(fn, deps) {
        const inst = activeInstance;
        const idx = inst.hookIndex++;
        inst.pendingEffects.push({ idx, fn, deps });
      },
      useLayoutEffect(fn, deps) {
        React.useEffect(fn, deps);
      },
    };

    function depsChanged(prev, next) {
      if (!prev || !next || prev.length !== next.length) return true;
      for (let i = 0; i < prev.length; i += 1) {
        if (!Object.is(prev[i], next[i])) return true;
      }
      return false;
    }

    function mount(renderRoot, container) {
      let currentKey = Symbol('none');
      let inst = null;
      let mountedNode = null;

      function unmountInner() {
        if (inst) {
          for (const eff of inst.cleanups) eff?.();
          inst = null;
        }
        if (mountedNode) {
          mountedNode.remove();
          mountedNode = null;
        }
      }

      function render(props) {
        const outer = renderRoot(props);
        if (outer === null) {
          unmountInner();
          currentKey = Symbol('none');
          return;
        }
        const key = outer.props?.key;
        if (!inst || key !== currentKey) {
          unmountInner();
          currentKey = key;
          inst = { hooks: [], effectDeps: [], cleanups: [], hookIndex: 0, pendingEffects: [] };
        }
        inst.hookIndex = 0;
        inst.pendingEffects = [];
        activeInstance = inst;
        const element = outer.type(outer.props);
        activeInstance = null;

        if (!mountedNode) {
          mountedNode = document.createElement(element.type);
          if (element.props.hidden) mountedNode.setAttribute('hidden', '');
          if (element.props['aria-hidden']) mountedNode.setAttribute('aria-hidden', element.props['aria-hidden']);
          container.appendChild(mountedNode);
          if (element.props.ref) element.props.ref.current = mountedNode;
        }
        for (const pending of inst.pendingEffects) {
          if (depsChanged(inst.effectDeps[pending.idx], pending.deps)) {
            inst.cleanups[pending.idx]?.();
            inst.effectDeps[pending.idx] = pending.deps;
            inst.cleanups[pending.idx] = pending.fn();
          }
        }
      }

      return { render, unmount: unmountInner };
    }

    return { React, mount };
  }

  function createSessionDock(anchorName, { compact = false, stat = 'usage' } = {}) {
    const dock = document.createElement('div');
    dock.setAttribute('data-composer-dock', 'true');
    const anchor = document.createElement('span');
    anchor.setAttribute('data-composer-stat', stat);
    if (anchorName) anchor.style.setProperty('anchor-name', anchorName);
    let button = null;
    if (!compact) {
      button = document.createElement('button');
      button.setAttribute('type', 'button');
      button.setAttribute('aria-expanded', 'false');
      anchor.appendChild(button);
    }
    dock.appendChild(anchor);
    const slotAnchor = document.createElement('div');
    slotAnchor.setAttribute('data-slot-item', '');
    dock.appendChild(slotAnchor);
    document.body.appendChild(dock);
    return { dock, anchor, button, slotAnchor };
  }

  function openUsageDialog(sessionDock, anchorName, { cacheHitText = '85%', cacheWrite = false } = {}) {
    sessionDock.button?.setAttribute('aria-expanded', 'true');
    const panel = document.createElement('div');
    panel.setAttribute('role', 'dialog');
    if (anchorName) panel.style.setProperty('position-anchor', anchorName);
    const dl = document.createElement('dl');
    const activity = sessionDock.anchor.getAttribute('data-composer-stat') === 'activity';
    dl.setAttribute(activity ? 'data-session-stats-details' : 'data-session-stats-usage', 'true');

    const addRow = (k, v) => {
      const dt = document.createElement('dt');
      dt.textContent = k;
      const dd = document.createElement('dd');
      dd.textContent = v;
      dl.appendChild(dt);
      dl.appendChild(dd);
      return [dt, dd];
    };
    if (activity) {
      addRow('首 token 耗时', '1s');
      addRow('输出速度（TPS）', '12 tok/s');
      panel.appendChild(dl);
      document.body.appendChild(panel);
      return { panel, dl, addRow };
    }
    if (cacheHitText !== null) addRow('缓存命中', cacheHitText);
    const [inputDt] = addRow('未缓存输入', '1,500 tok');
    addRow('缓存读取', '8,500 tok');
    if (cacheWrite) addRow('缓存写入', '200 tok');
    const [outputDt] = addRow('输出', '400 tok');

    panel.appendChild(dl);
    document.body.appendChild(panel);
    return { panel, dl, inputDt, outputDt, addRow };
  }

  function closeUsageDialog(sessionDock, dialog) {
    sessionDock.button?.setAttribute('aria-expanded', 'false');
    dialog.panel.remove();
  }

  function rowsOf(dl) {
    const pairs = [];
    for (let i = 0; i < dl.children.length; i += 2) {
      pairs.push([
        dl.children[i]?.tagName,
        dl.children[i]?.textContent,
        dl.children[i + 1]?.tagName,
        dl.children[i + 1]?.textContent,
      ]);
    }
    return pairs;
  }

  return {
    document,
    view,
    timers,
    observers,
    docListeners,
    now: () => currentNow,
    setNow: value => { currentNow = value; },
    advanceTo,
    createMiniReact,
    createSessionDock,
    openUsageDialog,
    closeUsageDialog,
    rowsOf,
  };
}

test('client inserts one native dt/dd row under 缓存命中 with zero styles, updates in place across expiry/midnight/locale, and cleans up on unload', () => {
  const t1 = Date.parse('2026-12-14T23:10:00.000+08:00');
  const t2 = Date.parse('2026-12-15T00:40:00.000+08:00');
  const h = createDomHarness(Date.parse('2026-12-15T00:50:00.000+08:00'));
  const { React, mount } = h.createMiniReact();

  let slotRenderer;
  let slotOptions;
  let translations;
  let slotDisposeCalled = false;
  const refreshed = [];

  const ctx = {
    effect(fn) {
      const cleanup = fn();
      return () => { cleanup?.(); };
    },
    locale: {
      register(ns, dict) {
        translations = { ns, dict };
        return () => {};
      },
    },
    sessions: {
      refreshProjections(id) {
        refreshed.push(id);
        return Promise.resolve();
      },
    },
    slots: {
      inject(name, mountSlot) {
        assert.equal(name, 'conversation.composer.dock');
        const dispose = mountSlot();
        return () => { dispose?.(); };
      },
      register(options, renderer) {
        slotOptions = options;
        slotRenderer = renderer;
        return () => { slotDisposeCalled = true; };
      },
    },
  };

  const disposePlugin = registerCacheWindow(ctx, React, h.view, { now: h.now });
  assert.equal(slotOptions.id, 'harness-enhanced.cache-window');
  assert.equal(slotOptions.locale, 'harnessEnhanced.cacheWindow');
  assert.equal(translations.dict.zh.label, '缓存命中（2小时）');
  assert.equal(translations.dict.en.label, 'Cache hit (2h)');

  const dockA = h.createSessionDock('--dsh-stat-a');
  const mounted = mount(slotRenderer, dockA.slotAnchor);
  let lang = 'zh';
  const t = key => translations.dict[lang][key];

  // Simulate HMR reload on an already-open session -> triggers one-shot refreshProjections
  let proj = {
    tokenUsage: { uncachedInputTokens: 1500, cacheReadTokens: 8500, cacheWriteTokens: 0, outputTokens: 400 },
    [CACHE_WINDOW_PROJECTION_KEY]: undefined,
  };
  const useProjection = key => proj[key];

  mounted.render({ sessionId: 'sess-a', useProjection, t });
  assert.deepEqual(refreshed, ['sess-a']);
  assert.equal(h.timers.size, 0);

  proj = {
    ...proj,
    [CACHE_WINDOW_PROJECTION_KEY]: [[t1, 0, 1000], [t2, 900, 1000]],
  };
  mounted.render({ sessionId: 'sess-a', useProjection, t });
  assert.equal(h.timers.size, 0);

  const dialogA = h.openUsageDialog(dockA, '--dsh-stat-a', { cacheHitText: '85%' });
  assert.deepEqual(h.rowsOf(dialogA.dl), [
    ['DT', '缓存命中', 'DD', '85%'],
    ['DT', '缓存命中（2小时）', 'DD', '45%'],
    ['DT', '未缓存输入', 'DD', '1,500 tok'],
    ['DT', '缓存读取', 'DD', '8,500 tok'],
    ['DT', '输出', 'DD', '400 tok'],
  ]);

  const injectedDt = dialogA.dl.children[2];
  const injectedDd = dialogA.dl.children[3];
  assert.equal(injectedDt.getAttribute('class'), null);
  assert.equal(injectedDt.getAttribute('style'), null);
  assert.equal(injectedDd.getAttribute('class'), null);
  assert.equal(injectedDd.getAttribute('style'), null);

  // Official dialog dynamically inserts 缓存写入 row while open -> our row stays right under 缓存命中
  const writeDt = h.document.createElement('dt');
  writeDt.textContent = '缓存写入';
  const writeDd = h.document.createElement('dd');
  writeDd.textContent = '200 tok';
  dialogA.dl.insertBefore(writeDt, dialogA.outputDt);
  dialogA.dl.insertBefore(writeDd, dialogA.outputDt);
  assert.equal(dialogA.dl.children[2], injectedDt);
  assert.equal(dialogA.dl.children[3], injectedDd);

  // Live update: new step arrives while dialog is open -> L1 in-place update
  const t3 = Date.parse('2026-12-15T00:50:00.000+08:00');
  proj = {
    ...proj,
    [CACHE_WINDOW_PROJECTION_KEY]: [[t1, 0, 1000], [t2, 900, 1000], [t3, 1900, 2000]],
  };
  mounted.render({ sessionId: 'sess-a', useProjection, t });
  assert.equal(injectedDd.textContent, '70%');

  // Locale switch zh -> en and fallback when t returns raw key 'label'
  lang = 'en';
  mounted.render({ sessionId: 'sess-a', useProjection, t });
  assert.equal(injectedDt.textContent, 'Cache hit (2h)');
  mounted.render({ sessionId: 'sess-a', useProjection, t: k => k });
  assert.equal(injectedDt.textContent, '缓存命中（2小时）');
  lang = 'zh';
  mounted.render({ sessionId: 'sess-a', useProjection, t });
  assert.equal(injectedDt.textContent, '缓存命中（2小时）');

  // Advance clock across first sample's 2h expiry (23:10 + 2h + 1ms = 01:10:00.001)
  h.advanceTo(t1 + CACHE_WINDOW_MS + 1);
  assert.equal(injectedDd.textContent, '93%');

  // Sleep/wake via visibilitychange past all samples -> updates in place to em dash and stops timers
  h.setNow(t3 + CACHE_WINDOW_MS + 10_000);
  h.document.dispatchVisibility(false);
  assert.equal(injectedDd.textContent, CACHE_WINDOW_EMPTY_TEXT);
  assert.equal(h.timers.size, 0);

  h.closeUsageDialog(dockA, dialogA);
  assert.equal(h.timers.size, 0);

  const dialogA2 = h.openUsageDialog(dockA, '--dsh-stat-a', { cacheHitText: '85%' });
  assert.equal(dialogA2.dl.children.length, 10);
  mounted.unmount();
  disposePlugin();
  assert.equal(slotDisposeCalled, true);
  assert.equal(h.timers.size, 0);
  assert.equal(h.observers.size, 0);
  assert.equal(h.docListeners.get('visibilitychange')?.size ?? 0, 0);
  assert.deepEqual(h.rowsOf(dialogA2.dl), [
    ['DT', '缓存命中', 'DD', '85%'],
    ['DT', '未缓存输入', 'DD', '1,500 tok'],
    ['DT', '缓存读取', 'DD', '8,500 tok'],
    ['DT', '输出', 'DD', '400 tok'],
  ]);
});

test('supports browsers without CSS anchor-name/position-anchor and prevents cross-session ambiguity', () => {
  const now = Date.parse('2026-12-14T22:00:00.000+08:00');
  const h = createDomHarness(now);

  // Two docks in a browser that drops anchor-name and position-anchor
  const dock1 = h.createSessionDock('');
  const dock2 = h.createSessionDock('');
  const dlg1 = h.openUsageDialog(dock1, '', { cacheHitText: '80%' });

  // Single expanded dock + single dialog -> unambiguously matches dock1, never dock2
  assert.equal(findUsageDialogList(dock1.dock, h.document).dl, dlg1.dl);
  assert.equal(findUsageDialogList(dock2.dock, h.document).dl, null);

  // If a second dock is also expanded without anchor identities -> refuse ambiguous binding
  const dlg2 = h.openUsageDialog(dock2, '', { cacheHitText: '20%' });
  assert.equal(findUsageDialogList(dock1.dock, h.document).dl, null);
  assert.equal(findUsageDialogList(dock2.dock, h.document).dl, null);
  h.closeUsageDialog(dock2, dlg2);
  h.closeUsageDialog(dock1, dlg1);

  // Trigger has anchor-name while panel dropped position-anchor (partial CSS Anchor Positioning)
  const dock3 = h.createSessionDock('--dsh-stat-only-trigger');
  const dlg3 = h.openUsageDialog(dock3, '', { cacheHitText: '90%' });
  assert.equal(findUsageDialogList(dock3.dock, h.document).dl, dlg3.dl);
  h.closeUsageDialog(dock3, dlg3);

  // Trigger has anchor-name and panel belongs to a DIFFERENT anchor-name -> never cross-match
  const dock4 = h.createSessionDock('--dsh-stat-a');
  const dock5 = h.createSessionDock('--dsh-stat-b');
  dock4.button.setAttribute('aria-expanded', 'true');
  const dlg5 = h.openUsageDialog(dock5, '--dsh-stat-b', { cacheHitText: '50%' });
  assert.equal(findUsageDialogList(dock4.dock, h.document).dl, null);
  assert.equal(findUsageDialogList(dock5.dock, h.document).dl, dlg5.dl);
});

test('two side-by-side sessions and session switching never leak or cross-contaminate dialogs', () => {
  const now = Date.parse('2026-12-14T22:00:00.000+08:00');
  const h = createDomHarness(now);
  const { React, mount } = h.createMiniReact();

  let slotRenderer;
  registerCacheWindow({
    effect(fn) { fn(); },
    locale: { register: () => () => {} },
    sessions: { refreshProjections: () => Promise.resolve() },
    slots: {
      inject(_name, mountSlot) { mountSlot(); },
      register(_opts, renderer) { slotRenderer = renderer; },
    },
  }, React, h.view, { now: h.now });

  const t = () => '缓存命中（2小时）';
  const dockMain = h.createSessionDock('--dsh-stat-main');
  const dockSide = h.createSessionDock('--dsh-stat-side');
  const mainMount = mount(slotRenderer, dockMain.slotAnchor);
  const sideMount = mount(slotRenderer, dockSide.slotAnchor);

  const projMain = {
    tokenUsage: { uncachedInputTokens: 100, cacheReadTokens: 900, cacheWriteTokens: 0, outputTokens: 50 },
    [CACHE_WINDOW_PROJECTION_KEY]: [[now - 60_000, 900, 1000]],
  };
  const projSide = {
    tokenUsage: { uncachedInputTokens: 800, cacheReadTokens: 200, cacheWriteTokens: 0, outputTokens: 50 },
    [CACHE_WINDOW_PROJECTION_KEY]: [[now - 60_000, 200, 1000]],
  };

  mainMount.render({ sessionId: 'main-sess', useProjection: k => projMain[k], t });
  sideMount.render({ sessionId: 'side-sess', useProjection: k => projSide[k], t });

  const dlgMain = h.openUsageDialog(dockMain, '--dsh-stat-main', { cacheHitText: '90%' });
  const dlgSide = h.openUsageDialog(dockSide, '--dsh-stat-side', { cacheHitText: '20%' });

  assert.equal(dlgMain.dl.children[3].textContent, '90%');
  assert.equal(dlgSide.dl.children[3].textContent, '20%');

  const projOther = {
    tokenUsage: { uncachedInputTokens: 100, cacheReadTokens: 100, cacheWriteTokens: 0, outputTokens: 50 },
    [CACHE_WINDOW_PROJECTION_KEY]: [[now - CACHE_WINDOW_MS - 1000, 100, 200]],
  };
  mainMount.render({ sessionId: 'other-sess', useProjection: k => projOther[k], t });
  assert.equal(dlgMain.dl.children[3].textContent, CACHE_WINDOW_EMPTY_TEXT);
  assert.equal(dlgSide.dl.children[3].textContent, '20%');

  mainMount.unmount();
  sideMount.unmount();
  assert.equal(h.observers.size, 0);
  assert.equal(h.timers.size, 0);
});

test('handles output-only dialog without whole-session cacheHit row, then repositions once cacheHit appears', () => {
  const now = Date.parse('2026-12-14T22:00:00.000+08:00');
  const h = createDomHarness(now);
  const { React, mount } = h.createMiniReact();

  let slotRenderer;
  registerCacheWindow({
    effect(fn) { fn(); },
    locale: { register: () => () => {} },
    sessions: { refreshProjections: () => Promise.resolve() },
    slots: {
      inject(_name, mountSlot) { mountSlot(); },
      register(_opts, renderer) { slotRenderer = renderer; },
    },
  }, React, h.view, { now: h.now });

  const t = () => '缓存命中（2小时）';
  const dock = h.createSessionDock('--dsh-stat-out');
  const mounted = mount(slotRenderer, dock.slotAnchor);
  let proj = {
    tokenUsage: { uncachedInputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 200 },
    [CACHE_WINDOW_PROJECTION_KEY]: [],
  };
  mounted.render({ sessionId: 'sess-out', useProjection: k => proj[k], t });
  const dlg = h.openUsageDialog(dock, '--dsh-stat-out', { cacheHitText: null });
  assert.deepEqual(h.rowsOf(dlg.dl), [
    ['DT', '缓存命中（2小时）', 'DD', CACHE_WINDOW_EMPTY_TEXT],
    ['DT', '未缓存输入', 'DD', '1,500 tok'],
    ['DT', '缓存读取', 'DD', '8,500 tok'],
    ['DT', '输出', 'DD', '400 tok'],
  ]);

  const hitDt = h.document.createElement('dt');
  hitDt.textContent = '缓存命中';
  const hitDd = h.document.createElement('dd');
  hitDd.textContent = '80%';
  dlg.dl.insertBefore(hitDt, dlg.inputDt);
  dlg.dl.insertBefore(hitDd, dlg.inputDt);
  proj = {
    tokenUsage: { uncachedInputTokens: 200, cacheReadTokens: 800, cacheWriteTokens: 0, outputTokens: 300 },
    [CACHE_WINDOW_PROJECTION_KEY]: [[now, 800, 1000]],
  };
  mounted.render({ sessionId: 'sess-out', useProjection: k => proj[k], t });
  assert.deepEqual(h.rowsOf(dlg.dl), [
    ['DT', '缓存命中', 'DD', '80%'],
    ['DT', '缓存命中（2小时）', 'DD', '80%'],
    ['DT', '未缓存输入', 'DD', '1,500 tok'],
    ['DT', '缓存读取', 'DD', '8,500 tok'],
    ['DT', '输出', 'DD', '400 tok'],
  ]);

  const compactDock = h.createSessionDock('--dsh-stat-compact', { compact: true });
  assert.deepEqual(findUsageDialogList(compactDock.dock, h.document), { expanded: false, dl: null });

  mounted.unmount();
  assert.equal(dlg.dl.children.filter(c => c.getAttribute('data-he-cache-window')).length, 0);

  const dup = h.document.createElement('dt');
  dup.setAttribute('data-he-cache-window', 'label');
  dlg.dl.appendChild(dup);
  syncCacheWindowRow(dlg.dl, { label: '缓存命中（2小时）', value: '80%', hasWholeCacheHit: true, ownerDoc: h.document });
  assert.equal(dlg.dl.children.filter(c => c.getAttribute('data-he-cache-window')).length, 2);
  removeCacheWindowRow(dlg.dl);
  assert.equal(dlg.dl.children.filter(c => c.getAttribute('data-he-cache-window')).length, 0);
});

test('same-ms buckets, header-only attempts, corrections and retry boundaries remain route-local', () => {
  const a = { provider: 'company-epai', model: 'a/b' }, b = { provider: 'company-epai/a', model: 'b' };
  const ka = windowRoute(a), kb = windowRoute(b);
  assert.notEqual(ka, kb);
  const header = config => ({ type: 'request/header', time: 1, data: { header: { config } } });
  const usage = { inputTokens: 10, outputTokens: 1, cacheReadTokens: 90 };
  const message = (turn, source) => {
    const event = assistantMessage(turn, 1, 5, usage);
    event.data.message = { source: { kind: 'model', ...source } };
    return event;
  };
  const events = [header(a), message(1, a), header(b), message(2, b), header(a),
    { type: 'model/selection', time: 4, data: b }, assistantAttempt(3, 1, 5, [usage])];
  const state = foldAll(events);
  assert.deepEqual(state.buckets, [[5, 90, 100, kb], [5, 180, 200, ka]]);
  assert.equal(currentWindowRoute(undefined, state.buckets), ka);
  assert.equal(currentWindowRoute({ next: b }, state.buckets), kb);
  const restored = cacheWindowStateSchema.parse(JSON.parse(JSON.stringify(state)));
  const replaced = foldCacheWindowEvent(restored, message(3, b));
  assert.deepEqual(replaced.buckets, [[5, 90, 100, ka], [5, 180, 200, kb]]);
  assert.equal(foldCacheWindowEvent(replaced, message(3, b)), replaced);
  const excluded = message(3, { provider: 'antigravity', model: 'x', replayState: { response: { agyUsage: { v: 1, kind: 'context-only' } } } });
  assert.deepEqual(foldCacheWindowEvent(state, excluded).buckets, [[5, 90, 100, kb], [5, 90, 100, ka]]);
  assert.deepEqual(foldAll([retryStarted(3, 1, 6), excluded], state).buckets, state.buckets);
  assert.equal(cacheWindowViewSchema.safeParse([...state.buckets, state.buckets[0]]).success, false);
  assert.equal(cacheWindowViewSchema.safeParse([[1, 1, 2, 'a/b/c']]).success, false);
});

test('both dialogs follow modelSelection.next without a send, keep anchors and clean up on expiry', () => {
  const h = createDomHarness(1000);
  const { React, mount } = h.createMiniReact();
  let render, locale, pulls = 0;
  registerCacheWindow({ effect(fn) { fn(); }, locale: { register(_, dict) { locale = dict; } },
    sessions: { refreshProjections() { pulls++; } }, slots: {
      inject(_, fn) { fn(); }, register(_, renderer) { render = renderer; },
    } }, React, h.view, { now: h.now });
  const usage = h.createSessionDock('--u');
  const activity = h.createSessionDock('--a', { stat: 'activity' });
  usage.dock.appendChild(activity.anchor);
  const other = h.createSessionDock('--b', { stat: 'activity' });
  const unrelated = h.openUsageDialog(other, '--b');
  const mounted = mount(render, usage.slotAnchor);
  const a = { provider: 'codex', model: 'a' }, b = { provider: 'antigravity', model: 'b' };
  const ka = windowRoute(a), kb = windowRoute(b);
  const proj = { tokenUsage: { uncachedInputTokens: 10 }, [CACHE_WINDOW_PROJECTION_KEY]: [[500, 2, 10, ka], [600, 8, 10, kb]] };
  function select(next, lang = 'zh') {
    proj.modelSelection = next ? { lastUsed: a, next } : undefined;
    mounted.render({ sessionId: 'same', useProjection: k => proj[k], t: k => locale[lang][k] });
  }
  select(a); select(b);
  assert.equal(pulls, 1);
  proj[TPS_WINDOW_PROJECTION_KEY] = [[500, 5, 500, ka], [600, 16, 500, kb]];
  select(a);
  const u = h.openUsageDialog(usage, '--u'), s = h.openUsageDialog(activity, '--a');
  const read = () => [u.dl.children[3].textContent, s.dl.children[5].textContent];
  assert.deepEqual(h.rowsOf(s.dl).slice(-2), [['DT', '输出速度（TPS）', 'DD', '12 tok/s'], ['DT', '输出速度（2小时）', 'DD', '10 tok/s']]);
  assert.deepEqual(read(), ['20%', '10 tok/s']);
  select(b, 'en');
  assert.deepEqual(read(), ['80%', '32 tok/s']);
  assert.equal(s.dl.children[4].textContent, 'Output speed (2h)');
  select({ ...a, provider: 'deepseek' });
  assert.deepEqual(read(), ['—', '—']);
  select(undefined);
  assert.deepEqual(read(), ['80%', '32 tok/s']);
  select({ ...a, reasoningEffort: 'high' });
  assert.deepEqual(read(), ['20%', '10 tok/s']);
  assert.equal(s.dl.children.length, 6);
  assert.equal(s.dl.children[4].getAttribute('style'), null);
  assert.equal(unrelated.dl.children.length, 4);
  h.advanceTo(501 + CACHE_WINDOW_MS);
  assert.deepEqual(read(), ['—', '—']);
  mounted.unmount();
  assert.equal(s.dl.children.length, 4);
  assert.equal(h.observers.size, 0);
  assert.equal(h.timers.size, 0);
});

test('generated client.js wires cache window companion into conversation.composer.dock', async () => {
  const compiled = await readFile(new URL('../client.js', import.meta.url), 'utf8');
  let loaded;
  const windowObj = { __ModuleLoader__: { load: mod => { loaded = mod; } } };
  runInNewContext(compiled, { window: windowObj, AbortController });

  const registeredSlots = [];
  let entryOptions;
  let entryRender;
  let localeRegistered;
  const slots = {
    inject(name, mount) {
      registeredSlots.push(name);
      if (name === 'conversation.composer.dock') mount();
    },
    register(options, render) {
      entryOptions = options;
      entryRender = render;
    },
  };
  const react = {
    createElement: (type, props) => ({ type, props }),
    useEffect() {},
    useLayoutEffect() {},
    useRef: v => ({ current: v }),
  };

  loaded.factory(name => {
    assert.equal(name, 'react');
    return react;
  }).apply({
    slots,
    effect() {},
    inject(keys, mount) {
      if (keys.join(',') !== 'slots,locale,sessions') return;
      mount({
        slots,
        effect: fn => fn(),
        locale: { register: (ns, dict) => { localeRegistered = { ns, dict }; } },
        sessions: { refreshProjections: () => Promise.resolve() },
      });
    },
  });

  assert.equal(registeredSlots.includes('conversation.composer.dock'), true);
  assert.equal(entryOptions.id, 'harness-enhanced.cache-window');
  assert.equal(entryOptions.locale, 'harnessEnhanced.cacheWindow');
  assert.equal(localeRegistered.dict.zh.label, '缓存命中（2小时）');
  assert.equal(entryRender({ sessionId: '', useProjection: () => undefined }), null);
  assert.equal(entryRender({ sessionId: 'sess-1' }), null);
  const el = entryRender({ sessionId: 'sess-1', useProjection: () => undefined });
  assert.equal(el.props.sessionId, 'sess-1');
  assert.equal(el.props.key, 'sess-1');
});

test('consumes exact Antigravity replayState.response.agyUsage v1, skips context-only and unknown cache reads, and falls back safely', () => {
  assert.equal(CACHE_WINDOW_STATE_VERSION, 3);
  const base = Date.parse('2026-12-16T01:00:00+08:00');
  const agyMessage = (turn, step, time, usage, agyUsage, sourceOverride) => ({
    type: 'assistant/message',
    time,
    data: {
      turn,
      step,
      ...(usage === undefined ? {} : { usage }),
      message: {
        role: 'assistant',
        content: [],
        source: sourceOverride ?? {
          kind: 'model',
          provider: 'antigravity',
          model: 'gemini-4-neon',
          replayState: { response: { agyUsage } },
        },
      },
      stream: [],
    },
  });

  // 1. Multi-loop Antigravity turn: native usage is window-scaled (345k), while agyUsage holds true cumulative (1.65M).
  const multiLoop = agyMessage(
    1, 0, base,
    { inputTokens: 209_091, outputTokens: 10_000, cacheReadTokens: 135_909, cacheWriteTokens: 0, totalTokens: 355_000 },
    { v: 1, kind: 'reported', inputTokens: 1_000_000, outputTokens: 10_000, cacheReadTokens: 650_000, cacheWriteTokens: 0, totalTokens: 1_660_000 },
  );
  assert.deepEqual(extractAssistantUsage(multiLoop), {
    inputTokens: 1_000_000,
    outputTokens: 10_000,
    cacheReadTokens: 650_000,
    cacheWriteTokens: 0,
  });

  // 2. Background context-only update MUST be skipped (never counted as 0% cold miss).
  const contextOnly = agyMessage(
    2, 0, base + 10_000,
    { inputTokens: 350_000, outputTokens: 0, totalTokens: 350_000 },
    { v: 1, kind: 'context-only', contextUsed: 350_000, contextSize: 1_000_000 },
  );
  assert.equal(extractAssistantUsage(contextOnly), undefined);

  // 3. Reported without cacheReadKnown (cacheReadKnown: false) MUST be skipped.
  const unknownRead = agyMessage(
    3, 0, base + 20_000,
    { inputTokens: 100_000, outputTokens: 500, totalTokens: 100_500 },
    { v: 1, kind: 'reported', inputTokens: 100_000, outputTokens: 500, cacheReadTokens: 0, cacheWriteTokens: 0, cacheReadKnown: false },
  );
  assert.equal(extractAssistantUsage(unknownRead), undefined);

  // 4. Explicit zero cacheReadTokens (cold cache) IS counted as 0%.
  const cold = agyMessage(
    4, 0, base + 30_000,
    { inputTokens: 350_000, outputTokens: 1_000, cacheReadTokens: 0, totalTokens: 351_000 },
    { v: 1, kind: 'reported', inputTokens: 350_000, outputTokens: 1_000, cacheReadTokens: 0, cacheWriteTokens: 0 },
  );
  assert.deepEqual(extractAssistantUsage(cold), {
    inputTokens: 350_000,
    outputTokens: 1_000,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
  });

  // 5. Malformed v1 agyUsage fails closed (undefined), while non-antigravity or legacy/unknown-version falls back to native usage.
  const malformed = agyMessage(
    5, 0, base + 40_000,
    { inputTokens: 500, outputTokens: 10, cacheReadTokens: 500 },
    { v: 1, kind: 'reported', inputTokens: -1, outputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0 },
  );
  assert.equal(extractAssistantUsage(malformed), undefined);

  const nonAgyProvider = agyMessage(
    6, 0, base + 50_000,
    { inputTokens: 100, outputTokens: 10, cacheReadTokens: 900 },
    { v: 1, kind: 'context-only' },
    { kind: 'model', provider: 'codex', model: 'gpt-6.3-astra', replayState: { response: { agyUsage: { v: 1, kind: 'context-only' } } } },
  );
  assert.deepEqual(extractAssistantUsage(nonAgyProvider), { inputTokens: 100, outputTokens: 10, cacheReadTokens: 900 });

  const futureVersion = agyMessage(
    7, 0, base + 60_000,
    { inputTokens: 200, outputTokens: 10, cacheReadTokens: 800 },
    { v: 99, kind: 'reported', inputTokens: 1, outputTokens: 1, cacheReadTokens: 1, cacheWriteTokens: 1 },
  );
  assert.deepEqual(extractAssistantUsage(futureVersion), { inputTokens: 200, outputTokens: 10, cacheReadTokens: 800 });

  // 6. Token-weighted fold across multiLoop (650k / 1650k) + skipped contextOnly + skipped unknownRead + cold (0 / 350k) = 650k / 2000k = 32.5% -> 33%.
  const state = foldAll([multiLoop, contextOnly, unknownRead, cold]);
  const summary = summarizeCacheWindow(state.buckets, base + 60_000);
  assert.equal(summary.cacheReadTokens, 650_000);
  assert.equal(summary.billedInputTokens, 2_000_000);
  assert.equal(summary.percent, '33');

  // 7. Strict v1 validation: unknown kind, non-boolean cacheReadKnown, and totalTokens mismatch are explicitly excluded (never fall back to native usage).
  const unknownKind = agyMessage(
    8, 0, base + 70_000,
    { inputTokens: 200, outputTokens: 10, cacheReadTokens: 800 },
    { v: 1, kind: 'mystery-kind', inputTokens: 200, outputTokens: 10, cacheReadTokens: 800, cacheWriteTokens: 0 },
  );
  assert.equal(extractAssistantUsage(unknownKind), undefined);

  const stringKnown = agyMessage(
    9, 0, base + 80_000,
    { inputTokens: 200, outputTokens: 10, cacheReadTokens: 800 },
    { v: 1, kind: 'reported', inputTokens: 200, outputTokens: 10, cacheReadTokens: 800, cacheWriteTokens: 0, cacheReadKnown: 'false' },
  );
  assert.equal(extractAssistantUsage(stringKnown), undefined);

  const badTotal = agyMessage(
    10, 0, base + 90_000,
    { inputTokens: 200, outputTokens: 10, cacheReadTokens: 800 },
    { v: 1, kind: 'reported', inputTokens: 200, outputTokens: 10, cacheReadTokens: 800, cacheWriteTokens: 0, totalTokens: 1 },
  );
  assert.equal(extractAssistantUsage(badTotal), undefined);

  // 8. Same-slot revocation: assistant/attempt scaled contribution followed by excluded v1 message revokes prior slot while preserving same-ms peer and retry boundary.
  const sameMs = base + 120_000;
  let seq = createInitialCacheWindowState();
  seq = foldCacheWindowEvent(seq, assistantMessage(10, 0, sameMs, { inputTokens: 100, outputTokens: 5, cacheReadTokens: 400 }));
  seq = foldCacheWindowEvent(seq, assistantAttempt(11, 0, sameMs, [{ inputTokens: 90, outputTokens: 1, cacheReadTokens: 10 }]));
  assert.deepEqual(seq.buckets, [[sameMs, 410, 600, null]]);
  // Settle (11, 0) with context-only -> revokes (10, 100) cleanly while preserving turn 10's (400, 500)!
  seq = foldCacheWindowEvent(seq, agyMessage(11, 0, sameMs + 100, { inputTokens: 100, outputTokens: 0 }, { v: 1, kind: 'context-only', contextUsed: 100 }));
  assert.deepEqual(seq.buckets, [[sameMs, 400, 500, null]]);
  assert.equal(seq.last, null);
  assert.doesNotThrow(() => cacheWindowStateSchema.parse(seq));

  // Also test revocation for cacheReadKnown:false and malformed reported on solo bucket.
  for (const excluded of [
    agyMessage(12, 0, sameMs + 200, { inputTokens: 90, outputTokens: 1, cacheReadTokens: 10 }, { v: 1, kind: 'reported', inputTokens: 90, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, cacheReadKnown: false }),
    agyMessage(12, 0, sameMs + 200, { inputTokens: 90, outputTokens: 1, cacheReadTokens: 10 }, { v: 1, kind: 'reported', inputTokens: 90, outputTokens: 1, cacheReadTokens: 10, cacheWriteTokens: 0, totalTokens: 1 }),
  ]) {
    let solo = foldCacheWindowEvent(createInitialCacheWindowState(), assistantAttempt(12, 0, sameMs + 150, [{ inputTokens: 90, outputTokens: 1, cacheReadTokens: 10 }]));
    assert.deepEqual(solo.buckets, [[sameMs + 150, 10, 100, null]]);
    solo = foldCacheWindowEvent(solo, excluded);
    assert.deepEqual(solo.buckets, []);
    assert.equal(solo.last, null);
  }

  // Retry boundary isolates prior failed attempt from subsequent excluded settlement.
  let retried = foldCacheWindowEvent(createInitialCacheWindowState(), assistantAttempt(13, 0, sameMs + 300, [{ inputTokens: 90, outputTokens: 1, cacheReadTokens: 10 }]));
  retried = foldCacheWindowEvent(retried, retryStarted(13, 0, sameMs + 310, 1));
  retried = foldCacheWindowEvent(retried, agyMessage(13, 0, sameMs + 320, { inputTokens: 100, outputTokens: 0 }, { v: 1, kind: 'context-only', contextUsed: 100 }));
  assert.deepEqual(retried.buckets, [[sameMs + 300, 10, 100, null]]);

  // 9. Same-ms safe-integer overflow guard prevents producing an invalid bucket.
  let nearMax = foldCacheWindowEvent(createInitialCacheWindowState(), assistantMessage(20, 0, sameMs + 500, {
    inputTokens: Number.MAX_SAFE_INTEGER, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0,
  }));
  const afterOverflow = foldCacheWindowEvent(nearMax, assistantMessage(21, 0, sameMs + 500, {
    inputTokens: 1, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0,
  }));
  assert.equal(afterOverflow, nearMax);
  assert.doesNotThrow(() => cacheWindowStateSchema.parse(afterOverflow));
});
