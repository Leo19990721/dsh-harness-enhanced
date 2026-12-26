import test from 'node:test';
import assert from 'node:assert/strict';
import { cancelledCompaction, contextProgress, registerContextUi } from '../context-client.js';
import { previewSwitch, registerContextHost } from '../compaction/context-host.js';

const id = '00000000-1111-4000-8000-111111111111';
const error = '[object Object]';
const node = { id, anchorSeq: 37, data: { status: 'ended', error } };
function attempt(extra = []) {
  return [['compaction/start', { compactionId: id }], ...extra,
    ['compaction/end', { compactionId: id, error }], ['step/end', { step: 1 }],
    ['turn/end', { reason: { kind: 'aborted', reason: { kind: 'user' } } }]]
    .map(([type, data], i) => ({ type: 'event', event: { seq: i + 37, type, data: { turn: 8, ...data } } }));
}
test('only a contiguous, user-stopped final automatic attempt changes presentation', () => {
  for (const events of [attempt(), attempt([['agent/inbox/spliced']]), attempt([['model/selection']])]) {
    assert.equal(cancelledCompaction(events, node), true);
    assert.equal(cancelledCompaction(events.slice(1), node), false);
    assert.equal(cancelledCompaction(events.slice(0, -1), node), false);
    assert.equal(cancelledCompaction(events, { ...node, data: { status: 'ended', error: 'timeout' } }), false);
    assert.equal(events.at(-3).event.data.error, error);
  }
  for (const mutate of [e => { e[0].event.data.sourceCommandId = 'manual'; }, e => { e[1].event.seq++; },
    e => { e[1].event.data.compactionId = 'other'; }, e => { e[1].event.data.error = 'server'; },
    e => { e[2].event.data.turn++; }, e => { e[2].event.type = 'compaction/start'; },
    e => { e[3].event.data.reason.reason.kind = 'shutdown'; }, e => { e[3].event.data.reason.kind = 'error'; }]) {
    const events = attempt(); mutate(events); assert.equal(cancelledCompaction(events, node), false);
  }
  assert.equal(cancelledCompaction(attempt([['compaction/summary']]), node), false);
});

test('pressure text is scoped to the actual cause and segment', () => {
  const v = { model: 'gpt-6.3-astra', tokens: 370012, threshold: 244800, switching: true, part: 2 };
  assert.match(contextProgress(v, true), /Astra.*第 2 段.*370K.*244.8K/);
  assert.match(contextProgress(v, false), /Astra.*370K.*244.8K.*part 2/);
  assert.match(contextProgress({ ...v, overflow: true }, true), /超出/);
  assert.doesNotMatch(contextProgress(undefined, true), /Astra|压缩线/);
  assert.match(contextProgress({ ...v, tokens: 210000 }, true), /第 2 段/);
  assert.doesNotMatch(contextProgress({ ...v, tokens: 15, part: 1 }, true), /压缩线/);
});

test('keyed renderer only wraps stock auto compaction; rebind and unload preserve other owners', () => {
  const entries = [], callbacks = new Set();
  const native = { component: () => {}, options: { key: 'compaction' }, locale: 'chat', inject() {} };
  const slots = { entries: () => entries, subscribe(name, cb) { callbacks.add(cb); return () => callbacks.delete(cb); },
    inject(name, run) { if (name === 'conversation.chat.node') this.close = run(); },
    register(options, component) { const entry = { ...options, options, component }; entries.push(entry); return () => entries.splice(entries.indexOf(entry), 1); } };
  const update = () => callbacks.forEach(cb => cb());
  registerContextUi({ slots, connection: { isLoopback: false } }, {}, {}, {});
  entries.push(native); update(); update();
  assert.equal(entries.length, 2);
  assert.equal(entries[1].inject, native.inject);
  assert.equal(entries[1].options.priority, -10);
  const override = { options: { key: 'compaction', priority: -2 } };
  entries.push(override); update(); assert.deepEqual(entries, [native, override]);
  entries.pop(); update(); assert.equal(entries.length, 2);
  slots.close(); assert.deepEqual(entries, [native]); assert.equal(callbacks.size, 0);
});

test('preview ignores same route and non-Codex, discards changed sessions, never calls stream', async () => {
  const session = { seq: 2, requestHeader: () => ({ config: { provider: 'codex', model: 'old' } }) };
  let calls = 0;
  const ctx = { llm: { async resolveModelInfo() { calls++; session.seq++; return {}; } } };
  for (const route of [{ provider: 'codex', model: 'old' }, { provider: 'antigravity', model: 'other' }, { provider: 'codex', model: 'new' }]) {
    assert.equal(await previewSwitch(ctx, { session, model: { current: () => route } }, {}, new AbortController().signal), undefined);
  }
  assert.equal(calls, 1);
});

test('local read route rejects arbitrary target, malformed id, cold or child session', async () => {
  let route, reads = 0;
  registerContextHost({ inject(_, mount) { mount({ effect() {}, agents: { get(id) { reads++; return id === 'child' ? { session: { header: { origin: 'subagent' } } } : undefined; } },
    connection: { fetch: { register(spec) { route = spec; } } } }); } });
  assert.deepEqual(route.methods, ['GET']);
  assert.equal(route.path, '/api/harness-compaction.context');
  for (const query of ['sessionId=x&model=foreign', 'sessionId=x&compactionId=bad', 'sessionId=remote:foo', 'sessionId=x', 'sessionId=child']) {
    const res = await route.fetch(new Request('http://localhost' + route.path + '?' + query));
    assert.equal(res.status, 204); assert.equal(res.headers.get('cache-control'), 'no-store');
  }
  assert.equal(reads, 2);
});
