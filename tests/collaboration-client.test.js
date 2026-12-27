import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';
import { collaborationRule } from '../collaboration-client.js';

const sender = 'session-12345678-1111-4444-8888-0123456789ab';
const header = `【同机 AI 协作 · ${sender}】`;
const message = header + '\n协作正文 @other';
const peer = (host, id, kind = 'session') => 'dsh-peer:' + JSON.stringify([host, kind, id]);

test('only the complete leading collaboration header is transformed, preserving the rest of the source', () => {
  for (const text of [message, message.replace('\n', '\r\n'), message.replace('session-', '')]) {
    const node = collaborationRule.match(text, 0);
    assert.equal(text.slice(node.start, node.end), text.split(/\r?\n/)[0]);
    assert.equal(text.slice(node.end).trim(), '协作正文 @other');
    assert.equal(collaborationRule.match(text, node.end), undefined);
  }
  for (const text of [sender, header, header + '正文', `> ${message}`, '转述\n' + message, message.replace(sender, 'invalid'), message.replace('同机', '跨机')]) {
    assert.equal(collaborationRule.match(text, 0), undefined);
  }
});

test('built client uses same-host titles and original ID tooltips; missing or malformed scopes stay raw', async () => {
  let module, rule, render, off;
  runInNewContext(await readFile(new URL('../client.js', import.meta.url), 'utf8'), {
    window: { __ModuleLoader__: { load(value) { module = value; } } },
  });
  const slot = 'conversation.user.text.node';
  const scope = {
    uiConversation: { userText: { register(value) { if (value.id === collaborationRule.id) rule = value; return () => { if (value === rule) rule = undefined; }; } } },
    effect(fn) { const dispose = fn(); off ??= dispose; },
    slots: {
      inject(name, fn) { if (name === slot) fn(); },
      register(options, fn) { if (options.key === collaborationRule.id) render = fn; },
    },
  };
  module.factory(() => ({ createElement: (tag, props, ...children) => ({ tag, props, children }) })).apply({
    slots: scope.slots, effect() {}, inject(keys, fn) { if (keys.includes('uiConversation')) fn(scope); },
  });
  const byId = { [sender]: { title: 'Local' }, [peer('A', sender)]: { title: '数字部门-测试' }, [peer('B', sender)]: { title: 'B' } };
  const node = rule.match(message, 0);
  const show = sessionId => render({ sessionId, node, raw: header, useSessions: select => select({ byId }) });
  const label = id => show(id).children[1].children[0];
  assert.equal(label('receiving-session'), 'Local');
  assert.equal(label(peer('A', 's')), '数字部门-测试');
  assert.equal(show(peer('A', 's')).props.title, sender);
  assert.equal(label(peer('B', 's')), 'B');
  byId[peer('A', sender)].title = '改名\n<示例>';
  assert.equal(label(peer('A', 's')), '改名 <示例>');
  byId[peer('A', sender)].title = ' ';
  for (const id of [undefined, peer('A', 's'), peer('C', 's'), 'dsh-peer:bad', peer('B', 's', 'workspace')]) assert.equal(show(id), header);
  off(); assert.equal(rule, undefined);
});
