import test from 'node:test';
import assert from 'node:assert/strict';
import { CACHE_WINDOW_MS, CACHE_WINDOW_RETENTION_MS, currentWindowRoute, summarizeTpsWindow, windowRoute } from '../cache-window.js';
import { firstTokenTime, tpsWindowProjection as projection } from '../tps-window-host.js';

const source = { kind: 'model', provider: 'antigravity', model: 'gemini-4-neon' };
const key = windowRoute(source);
const event = (type, time, data) => ({ type, time, data: { turn: 1, step: 0, ...data } });
const start = event('step/start', 0);
const streamAt = time => [{ type: 'text-chunks', time0: time, texts: ['yes'], dt: [] }];
const message = (time, first, outputTokens, route = source) => event('assistant/message', time, {
  stream: streamAt(first), usage: { outputTokens }, message: { source: route },
});
const fold = (events, state = projection.init()) => events.reduce(projection.apply, state);

test('packed deltas reconstruct time, including whitespace, bare deltas and named tools', () => {
  for (const type of ['reasoning-chunks', 'text-chunks', 'tool-call-chunks']) {
    const record = { type, time0: 100, dt: [13, -2], [type === 'tool-call-chunks' ? 'args' : 'texts']: ['', '', ' '] };
    assert.equal(firstTokenTime([record]), 111);
  }
  assert.equal(firstTokenTime([{ type: 'tool-call-chunks', time0: 50, name: 'test', args: [''], dt: [] }]), 50);
  for (const chunk of [{ type: 'text-delta', text: 'x' }, { type: 'reasoning-delta', text: ' ' },
    { type: 'tool-call-delta', argumentsDelta: '{}' }, { type: 'tool-call-delta', argumentsDelta: '', name: 'test' }]) {
    assert.equal(firstTokenTime([{ type: 'chunk', time: 0, chunk }]), 0);
  }
  assert.equal(firstTokenTime([{ type: 'chunk', time: 2, chunk: { type: 'block-end' } },
    { type: 'tool-call-chunks', time0: 1, dt: [], args: [''] }]), null);
});

test('weighted decode excludes TTFT, preserves first attempt through retries, replay and duplicate settlements', () => {
  const attempts = [start, event('assistant/attempt', 500, { step: 9, stream: streamAt(1) }),
    event('assistant/attempt', 800, { stream: streamAt(700) }), event('llm/retry-started', 850),
    event('assistant/attempt', 900, { stream: streamAt(880) })];
  const saved = projection.stateSchema.parse(JSON.parse(JSON.stringify(fold(attempts))));
  const end = [message(1700, 1300, 10), message(1750, 1700, 500), event('step/end', 1800),
    start, message(5000, 2000, 80)];
  const result = fold(end, saved);
  assert.deepEqual(result, fold([...attempts, ...end]));
  assert.deepEqual(result.samples, [[1700, 10, 1000, key], [5000, 80, 3000, key]]);
  assert.equal(summarizeTpsWindow(result.samples, 5000).text, '23 tok/s');
  assert.equal(projection.wire.summary, false);
  assert.deepEqual(projection.wire.viewSchema.parse(projection.wire.view(result)), result.samples);
  assert.equal(projection.stateSchema.safeParse({ ...saved, open: {} }).success, false);
  assert.equal(projection.wire.viewSchema.safeParse([[1, -1, 1, key]]).success, false);
});

test('only native outputTokens count, including context-only and zero-duration or zero-output steps', () => {
  const agy = kind => ({ ...source, replayState: { response: { agyUsage: { v: 1, kind, outputTokens: 800 } } } });
  const zero = fold([start, message(50, 60, 8, agy('reported'))]);
  assert.equal(summarizeTpsWindow(zero.samples, 50).text, '—');
  const state = fold([start, message(1550, 50, 0, agy('context-only')), start, message(1600, 1600, 0)], zero);
  assert.deepEqual(state.samples, [[50, 8, 0, key], [1550, 0, 1500, key]]);
  assert.equal(summarizeTpsWindow(state.samples, 1600).text, '5.3 tok/s');
  for (const tokens of [undefined, -1, Infinity, NaN, '50']) {
    const bad = message(10, 5, tokens, agy('reported'));
    bad.data.stream.push({ type: 'chunk', time: 8, chunk: { type: 'usage', usage: { outputTokens: 17 } } });
    assert.deepEqual(fold([start, bad]).samples, []);
  }
  assert.deepEqual(fold([start, event('assistant/attempt', 80, { stream: streamAt(1) }), event('step/end', 90),
    message(100, 10, 80), event('compaction/summary', 200), event('session/title', 300),
    start, event('assistant/message', 400, { usage: { outputTokens: 50 }, stream: [] })]).samples, []);
});

test('TPS samples expire precisely by route; fold retention uses settlement time, not the wall clock', () => {
  const other = { provider: 'company-epai', model: 'x/y' };
  const state = fold([start, message(2000, 1000, 3.75), start, message(2000, 1000, 80, other)]);
  assert.equal(currentWindowRoute(null, [[1000, 9, 10, key]], state.samples), windowRoute(other));
  assert.deepEqual(summarizeTpsWindow(state.samples, 1000, key), { text: '—', nextExpiryAt: 2000 });
  assert.deepEqual(summarizeTpsWindow(state.samples, CACHE_WINDOW_MS + 2000, key), { text: '3.8 tok/s', nextExpiryAt: CACHE_WINDOW_MS + 2001 });
  assert.equal(summarizeTpsWindow(state.samples, CACHE_WINDOW_MS + 2001, key).text, '—');
  const cutoff = CACHE_WINDOW_RETENTION_MS + 2000;
  const kept = fold([start, message(cutoff, cutoff - 1000, 1)], state);
  assert.equal(kept.samples.length, 3);
  assert.equal(fold([start, message(cutoff + 1, cutoff, 1)], kept).samples.length, 2);
});
