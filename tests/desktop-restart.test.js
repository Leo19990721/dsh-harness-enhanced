import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import test from 'node:test';
import { draftProbe } from '../desktop-restart.js';
import { RESTART_HEADER, RESTART_PATH } from '../local-link-path.js';
import { attachRestartReader } from '../restart-client.js';

async function mount(t) {
  const probe = draftProbe(), browserPeer = { principal: { kind: 'owner' } };
  const route = probe.route({ browserPeer, admit: req => req.headers['x-fixture'] === 'app' ? { peer: browserPeer } : { rejection: 401 } });
  const server = createServer(route.handler);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { probe.close(); server.closeAllConnections(); server.close(); });
  const endpoint = `http://127.0.0.1:${server.address().port}${RESTART_PATH}`;
  const post = (extra, body) => fetch(endpoint, { method: 'POST', headers: { [RESTART_HEADER]: '1', 'x-fixture': 'app', ...extra }, body });
  return { probe, post, endpoint };
}

test('Desktop accepts only a current no-body challenge from its own loopback page', async t => {
  const { probe, post } = await mount(t);
  const signal = AbortSignal.timeout(4000);
  const first = probe.ready('first', signal);
  for (const bad of [{ 'x-fixture': 'guest' }, { 'x-forwarded-for': '127.0.0.1' }, { origin: 'https://example.org' }, { 'sec-fetch-site': 'same-origin' }]) {
    assert.equal((await post(bad)).status, 403);
  }
  assert.equal((await post({}, 'unexpected')).status, 413);
  const old = (await post()).headers.get('x-dsh-probe');
  assert.ok(old);
  await post({ 'x-dsh-probe': old, 'x-dsh-draft': 'busy' });
  assert.equal(await first, false);
  const second = probe.ready('second', signal);
  await post({ 'x-dsh-probe': old, 'x-dsh-draft': 'clear' });
  const current = await post();
  assert.equal(current.headers.get('x-dsh-update'), 'second');
  assert.notEqual(current.headers.get('x-dsh-probe'), old);
  await post({ 'x-dsh-probe': current.headers.get('x-dsh-probe'), 'x-dsh-draft': 'busy' });
  assert.equal(await second, false);
});

test('a background Desktop receives a probe without a timer, checks again after the notice and disconnects cleanly', async t => {
  const { probe, endpoint } = await mount(t);
  const notices = [], listening = Promise.withResolvers();
  let clean = true, generation = 1, requests = 0;
  const ctx = { connection: { isLoopback: true, generation: { getSnapshot: () => generation } },
    contextMenus: { notify(message) { notices.push(message); clean = false; } } };
  const view = { location: new URL('dsh-app://app/'), __DSH_TRANSPORT__: { ownsHost: true }, document: {},
    clearTimeout, setTimeout: () => assert.fail('connected Desktop must not depend on timers'),
    fetch(path, options) {
      requests++;
      assert.equal(path, RESTART_PATH); assert.equal(options.body, undefined);
      listening.resolve();
      return fetch(endpoint, { ...options, headers: { ...options.headers, 'x-fixture': 'app' } });
    } };
  assert.equal(attachRestartReader(ctx, () => true, { ...view, location: new URL('http://127.0.0.1/') }), undefined);
  assert.equal(requests, 0);
  const dispose = attachRestartReader(ctx, () => clean, view);
  try {
    await listening.promise;
    const signal = AbortSignal.timeout(4000);
    assert.equal(await probe.ready('one', signal), false);
    clean = true; generation = undefined;
    assert.equal(await probe.ready('one', signal), false);
    generation = 2;
    assert.equal(await probe.ready('one', signal), true);
    assert.equal(notices.length, 1);
  } finally { dispose(); }
});
