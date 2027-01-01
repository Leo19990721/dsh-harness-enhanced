import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';
import { apply } from '../index.js';
import { failureProof } from '../failure-proof.js';
import { lookupFailedMessage, registerFailedMessage } from '../failed-message-ui.js';
import { end, failed, HEADER, OTHER_UUID, SESSION, TEXT } from './fixtures/recovery.js';

const log = failed();
const proof = failureProof(seq => log[seq], log.at(-1).seq);

function fixtureView(fetch) {
  const location = new URL('http://localhost/mount/');
  return { document: { baseURI: location.href }, location, fetch };
}

function desktopView(fetch) {
  const location = new URL('dsh-app://app/');
  return { location, document: { baseURI: location.href }, __DSH_TRANSPORT__: { ownsHost: true }, fetch };
}

test('register recovery only on loopback Web or the owned Desktop app; require session read access', () => {
  function mount(view, isLoopback = true) {
    let renderer;
    registerFailedMessage({ connection: { isLoopback }, effect() {}, slots: {
      inject(name, run) { assert.equal(name, 'conversation.chat.turnTail'); run(); },
      register(options, render) { assert.equal(options.id, 'harness-enhanced.failed-message'); renderer = render; },
    } }, { createElement: (component, props) => ({ component, props }) }, view);
    return renderer;
  }
  const desktop = desktopView();
  const web = fixtureView();
  assert.equal(typeof mount(web), 'function');
  for (const view of [web, desktop]) assert.equal(mount(view, false), undefined);
  for (const view of [
    { ...desktop, __DSH_TRANSPORT__: undefined }, { ...desktop, __DSH_TRANSPORT__: { ownsHost: false } },
    { ...web, __DSH_TRANSPORT__: desktop.__DSH_TRANSPORT__ },
    ...['dsh-app://shell/', 'dsh-app://app:777/', 'dsh-app://user@app/', 'other://app/'].map(href => ({ ...desktop, location: new URL(href) })),
  ]) assert.equal(mount(view), undefined);

  const render = mount(desktop);
  const ending = log.at(-1);
  const target = { sessionId: SESSION, seq: ending.seq, turn: { end: ending },
    useSession: select => select({ openState: 'open', removed: false, subagent: null }),
    useAccess(action) { assert.equal(action, 'session/events'); return false; },
    usePanelInfo: select => select({ activePanelId: null }),
    useSessionRetainInfo: (id, select) => select({ retainedBy: { mainView: 1 } }), useInput() {},
  };
  assert.equal(render({ ...target, sessionId: 'dsh-peer:example' }), null);
  const denied = render(target);
  assert.equal(denied.component(denied.props), null);
});

test('Desktop never sends the failure proof to a different scheme, authority, credentials or path', async () => {
  const view = desktopView(() => assert.fail('unexpected fetch'));
  const signal = new AbortController().signal;
  for (const baseURI of ['dsh-app://shell/', 'dsh-app://app:123/', 'dsh-app://user:pass@app/',
    'file:///tmp/', 'other://app/', 'https://app/', 'dsh-app://app/mount/']) {
    view.document.baseURI = baseURI;
    assert.equal(await lookupFailedMessage(view, SESSION, proof, signal), null);
  }
  view.document.baseURI = 'dsh-app://app/';
  view.__DSH_TRANSPORT__.ownsHost = false;
  assert.equal(await lookupFailedMessage(view, SESSION, proof, signal), null);
});

test('the request carries exact failure identity, uses the mounted origin and grants no caching', async () => {
  let called;
  const view = fixtureView((url, init) => {
    called = { url, init };
    return Response.json({ text: TEXT });
  });
  const signal = new AbortController().signal;
  assert.equal(await lookupFailedMessage(view, SESSION, proof, signal), TEXT);
  assert.equal(called.url.pathname, '/mount/api/harness-enhanced.failed-message');
  assert.deepEqual(Object.fromEntries(called.url.searchParams), {
    sessionId: SESSION, ...Object.fromEntries(Object.entries(proof).map(([key, value]) => [key, String(value)])),
  });
  assert.deepEqual(called.init, { signal, credentials: 'same-origin', cache: 'no-store', redirect: 'error' });
  view.document.baseURI = 'http://other.invalid/';
  assert.equal(await lookupFailedMessage(view, SESSION, proof, signal), null);
  assert.equal(called.url.origin, view.location.origin);
});

test('empty, unauthorized, unavailable and unrelated replies do not produce recovery text', async () => {
  for (const response of [204, 400, 401, 403, 404, 503].map(status => new Response(null, { status })).concat([
    new Response('{"text":"foreign"}'), Response.json({ text: '' }), Response.json({ text: ' '.repeat(30) }),
    Response.json({ text: 'x'.repeat(256 * 1024 + 1) }), Response.json({ detail: TEXT }),
  ])) {
    assert.equal(await lookupFailedMessage(fixtureView(() => response), SESSION, proof, new AbortController().signal), null);
  }
});

test('a response settled after abort is discarded', async () => {
  const stop = new AbortController();
  const barrier = Promise.withResolvers();
  const read = lookupFailedMessage(fixtureView(() => barrier.promise), SESSION, proof, stop.signal);
  stop.abort();
  barrier.resolve(Response.json({ text: TEXT }));
  await assert.rejects(read, { name: 'AbortError' });
});

test('client and Host agree on the failure record, even when the Remote base uses unprefixed ids', async () => {
  let route;
  apply({ inject(keys, mount) {
    if (!keys.includes('sessionQuery')) return;
    mount({
      effect() {}, sessions: { get: () => true }, connection: { fetch: { register: spec => { route = spec; } } },
      sessionQuery: { async observeSession() {
        return { source: 'live', header: HEADER, cursor: log.at(-1).seq, inheritedEventCount: 0, events: log, [Symbol.dispose]() {} };
      } },
    });
  } });
  const same = new AbortController().signal;
  const remote = failed({ uuid: OTHER_UUID });
  const remoteProof = failureProof(seq => remote[seq], remote.at(-1).seq);
  for (const makeView of [fixtureView, desktopView]) {
    const view = makeView((url, options) => {
      assert.equal(url.href.split('?')[0], new URL(route.path.slice(1), view.document.baseURI).href);
      assert.deepEqual(options, { signal: same, credentials: 'same-origin', cache: 'no-store', redirect: 'error' });
      return route.fetch(new Request(url, options));
    });
    assert.equal(await lookupFailedMessage(view, SESSION, remoteProof, same), null);
    assert.equal(await lookupFailedMessage(view, SESSION, proof, same), TEXT);
  }
});

test('the generated module registers only the known turn-tail extension and keeps non-target turns empty', async () => {
  const compiled = await readFile(new URL('../client.js', import.meta.url), 'utf8');
  let loaded, recoveryRenderer, slotOptions;
  const window = { location: new URL('http://localhost/'), __ModuleLoader__: { load: mod => { loaded = mod; } } };
  runInNewContext(compiled, { window, AbortController });
  const registered = [];
  const slots = {
    inject(name, mount) { registered.push(name); if (name === 'conversation.chat.turnTail') mount(); },
    register(options, render) { slotOptions = options; recoveryRenderer = render; },
  };
  // Inspects the registration contract only; does not render React or emulate a page.
  const react = { createElement(component, props) { return { component, props }; } };
  const effect = () => {};
  loaded.factory(name => { assert.equal(name, 'react'); return react; }).apply({
    slots, effect,
    inject(keys, mount) {
      if (keys.join(',') === 'sessions') { mount({ sessions: { list: { getSnapshot: () => ({ phase: 'pending' }) } } }); return; }
      if (keys.includes('contextMenus') || keys.includes('uiWorkspace') || keys.includes('uiSession') || keys.includes('uiConversation')
        || keys.join(',') === 'slots,locale,sessions' || keys.join(',') === 'slots,locale,sessions,connection') return;
      assert.deepEqual([...keys], ['slots', 'locale', 'layout', 'sessions', 'conversation', 'connection']);
      mount({ slots, effect, connection: { isLoopback: true } });
    },
  });
  assert.deepEqual(registered, ['sidebar.panellist.actions', 'conversation.chat.turnTail']);
  assert.equal(slotOptions.id, 'harness-enhanced.failed-message');
  const ending = log.at(-1);
  const target = { sessionId: SESSION, seq: ending.seq, turn: { end: ending } };
  for (const name of ['useSession', 'useAccess', 'usePanelInfo', 'useSessionRetainInfo', 'useInput']) target[name] = () => {};
  assert.equal(recoveryRenderer(target)?.props.sessionId, SESSION);
  assert.equal(recoveryRenderer({ ...target, seq: target.seq - 1 }), null);
  assert.equal(recoveryRenderer({ ...target, sessionId: 'dsh-peer:example' }), null);
  assert.equal(recoveryRenderer({ ...target, turn: { end: end(1, { kind: 'completed' }) } }), null);
  assert.equal(recoveryRenderer({ ...target, useAccess: undefined }), null);
});
