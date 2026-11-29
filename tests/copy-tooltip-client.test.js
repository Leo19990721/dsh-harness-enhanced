import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { attachCopyTooltip } from '../copy-tooltip-client.js';

const step = '[data-chat-flow-kind="assistant-step"]';
const selector = `[data-chat-flow] ${step} .md-code-block [data-code-block-banner] button[type="button"][aria-label]:not([aria-pressed])`;
const attributes = ['hidden', 'data-chat-motion', 'data-turn-process-hidden'];

// Only the browser APIs this adapter owns are doubled; no Portal DOM or React state is mocked.
function fixture({ pointerEvents = true } = {}) {
  const listeners = new Map(), observers = [], exits = [];
  const { document, view } = { document: source('document'), view: source('window') };
  function source(owner) {
    return {
      addEventListener(type, handler, capture) {
        const key = `${owner}:${type}`;
        assert.equal(listeners.has(key), false);
        listeners.set(key, { handler, capture });
      },
      removeEventListener(type, handler, capture) {
        const key = `${owner}:${type}`;
        assert.deepEqual(listeners.get(key), { handler, capture });
        listeners.delete(key);
      },
    };
  }
  function emit(key, target, event = {}) {
    listeners.get(key)?.handler({ isTrusted: true, target, ...event });
  }
  class MouseEvent {
    constructor(type, options) { Object.assign(this, { type, isTrusted: false, ...options }); }
  }
  Object.assign(view, {
    document, MouseEvent,
    PointerEvent: pointerEvents ? class PointerEvent extends MouseEvent {} : undefined,
    MutationObserver: class {
      constructor(callback) { this.callback = callback; observers.push(this); }
      observe(node, options) { Object.assign(this, { node, options }); }
      disconnect() { this.disconnected = true; }
    },
  });
  function control(selectors = [selector], row = {}) {
    const button = {
      parentElement: {}, isConnected: true,
      closest(query) { return query === step ? row : selectors.includes(query) ? button : null; },
      dispatchEvent(event) {
        assert.equal(observers.at(-1).disconnected, true);
        exits.push({ button, event });
        // A re-entrant synthetic entry must not claim ownership while dispatching the exit.
        emit('document:pointerover', button, { isTrusted: event.isTrusted });
      },
    };
    return { button, row, icon: { closest: button.closest } };
  }
  const dispose = attachCopyTooltip(view);
  assert.equal(listeners.get('window:scroll').capture, true);
  const enter = (target, options) => emit('document:pointerover', target, options);
  const focus = (target, options) => emit('document:focusin', target, options);
  return { document, view, listeners, observers, exits, control, dispose, emit, enter, focus };
}

test('tracks only the latest trusted hover or focus; entering a child of the same button keeps it active', () => {
  const h = fixture();
  const a = h.control(), b = h.control();
  h.enter(a.icon, { pointerType: 'pen' });
  h.focus(a.button);
  assert.equal(h.observers.length, 1);
  h.focus(b.button);
  assert.deepEqual(h.exits, [{ button: a.button, event: new h.view.PointerEvent('pointerout', {
    bubbles: true, relatedTarget: a.button.parentElement, pointerType: 'pen',
  }) }]);
  assert.equal(h.exits[0].event.relatedTarget, a.button.parentElement);
  assert.equal(h.observers[1].node, b.row);
  h.enter({});
  assert.deepEqual(h.exits.map(({ button }) => button), [a.button, b.button]);
  assert.equal(h.exits[1].event.pointerType, 'mouse');
});

test('scrolling a containing element, the document or the window closes; an unrelated scroller does not', () => {
  const h = fixture();
  const { button } = h.control();
  h.enter(button);
  h.emit('window:scroll', { contains: () => false });
  assert.equal(h.exits.length, 0);
  for (const target of [{ contains: node => node === button }, h.document, h.view]) {
    h.enter(button);
    h.emit('window:scroll', target);
  }
  assert.equal(h.exits.length, 3);
});

test('window blur, document hidden, and Escape each dismiss; visible and other keys do not', () => {
  const h = fixture();
  const { button } = h.control();
  h.enter(button);
  h.emit('document:visibilitychange', h.document);
  h.emit('document:keydown', button, { key: 'Enter' });
  assert.equal(h.exits.length, 0);
  h.emit('window:blur', h.view);
  h.enter(button);
  h.document.hidden = true;
  h.emit('document:visibilitychange', h.document);
  h.enter(button);
  h.emit('document:keydown', button, { key: 'Escape' });
  assert.equal(h.exits.length, 3);
});

test('observes only the nearest assistant step while active, including hidden="until-found"', () => {
  const h = fixture();
  const { button, row } = h.control();
  assert.equal(h.observers.length, 0);
  for (const [attributeName, value] of [['hidden', 'until-found'], ['data-chat-motion', 'exit'], ['data-turn-process-hidden', '']]) {
    h.enter(button);
    const observer = h.observers.at(-1);
    assert.equal(observer.node, row);
    assert.deepEqual(observer.options, { attributes: true, attributeFilter: attributes });
    row[attributeName] = value;
    observer.callback([{ type: 'attributes', target: row, attributeName }]);
    assert.equal(observer.disconnected, true);
  }
  assert.equal(h.observers.length, 3);
  assert.equal(h.exits.length, 3);
});

test('synthetic hover and focus neither acquire nor replace a tracked button', () => {
  const h = fixture();
  const a = h.control().button, b = h.control().button;
  h.enter(a, { isTrusted: false });
  h.focus(a, { isTrusted: false });
  assert.equal(h.observers.length, 0);
  h.enter(a);
  h.enter(b, { isTrusted: false });
  h.focus(b, { isTrusted: false });
  assert.equal(h.observers.length, 1);
  assert.equal(h.exits.length, 0);
  h.emit('window:blur', h.view);
  assert.deepEqual(h.exits.map(({ button }) => button), [a]);
  assert.equal(h.observers.length, 1);
});

test('excludes wrap, message footer, other panels, user code and buttons without an aria label', () => {
  const h = fixture();
  for (const otherSelector of [selector.replace(':not([aria-pressed])', '[aria-pressed]'),
    `${step} button[type="button"][aria-label]`, 'button[type="button"][aria-label]',
    selector.replace('assistant-step', 'user-message'), selector.replace('[aria-label]', '')]) {
    const { button } = h.control([otherSelector]);
    h.enter(button);
    h.focus(button);
  }
  assert.equal(h.observers.length, 0);
  assert.equal(h.exits.length, 0);
});

test('disposes listeners and observer; disconnected buttons are never dispatched to', () => {
  const h = fixture();
  const a = h.control().button, b = h.control().button;
  h.enter(a);
  a.isConnected = false;
  h.enter(b);
  assert.equal(h.observers[0].disconnected, true);
  assert.equal(h.exits.length, 0);
  // Even an old queued callback must not close the replacement.
  h.observers[0].callback();
  assert.equal(h.exits.length, 0);
  h.dispose();
  assert.equal(h.listeners.size, 0);
  assert.equal(h.observers[1].disconnected, true);
  assert.deepEqual(h.exits.map(({ button }) => button), [b]);
  h.enter(b);
  h.observers[1].callback();
  assert.equal(h.exits.length, 1);
});

test('falls back to bubbling mouseout if PointerEvent is unavailable', () => {
  const h = fixture({ pointerEvents: false });
  const { button } = h.control();
  h.enter(button);
  h.dispose();
  assert.deepEqual(h.exits[0].event, new h.view.MouseEvent('mouseout', { bubbles: true, relatedTarget: button.parentElement }));
});

test('the generated client registers the patch in an independent effect with a disposer', async () => {
  const code = await readFile(new URL('../client.js', import.meta.url), 'utf8');
  const h = fixture();
  h.dispose();
  let module, cleanup;
  h.view.__ModuleLoader__ = { load(value) { module = value; } };
  runInNewContext(code, { window: h.view });
  module.factory().apply({
    slots: { inject() {} }, inject() {},
    effect(run, label) { if (label === 'harness-enhanced: dismiss stale code copy tooltips') cleanup = run(); },
  });
  assert.equal(typeof cleanup, 'function');
  const { button } = h.control();
  h.enter(button);
  cleanup();
  assert.equal(h.listeners.size, 0);
  assert.equal(h.exits[0].button, button);
});
