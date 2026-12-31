// Spawned only by office-parity.mjs in its disposable home. No installed profile.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { runInNewContext } from 'node:vm';

const require = createRequire(join(process.argv[2], 'package.json'));
const boot = require('@deepseek-ai/dsh-app-boot');
const { parseEntryYaml } = require('@deepseek-ai/cordis-plugin-include');
const { Context, Service } = require('@deepseek-ai/cordis');
const read = path => readFile(path, 'utf8');
const { CACHE_WINDOW_MS, CACHE_WINDOW_PROJECTION_KEY, TPS_WINDOW_PROJECTION_KEY, summarizeCacheWindow } =
  await import(pathToFileURL(resolve('main/cache-window.js')));
const projectionKeys = [CACHE_WINDOW_PROJECTION_KEY, TPS_WINDOW_PROJECTION_KEY];
assert.equal(CACHE_WINDOW_MS, 2 * 60 * 60 * 1000);
assert.equal(summarizeCacheWindow([[0, 5, 10], [1, 2, 10]], CACHE_WINDOW_MS + 1).text, '20%');
console.log(`Desktop ${boot.getDshRuntimeVersion()} — isolated Cordis, scripted models, stub client slots`);
const clients = new Map(), subscriptionRows = [];
const suffix = { 'goal-awareness': '/goal-awareness', 'harness-task-continuity': '/task-continuity',
  'harness-enhanced-model-visibility': '/model-visibility', 'subagent-all-models': '/subagent-models',
  'subagent-diagnostics': '/subagent-diagnostics', 'local-sessions': '/local-sessions' };
for (const [dir, ids] of [
  ['main', ['harness-enhanced', 'goal-awareness', 'harness-task-continuity', 'harness-enhanced-model-visibility',
    'subagent-all-models', 'subagent-diagnostics', 'local-sessions']],
  ['main/compaction', ['harness-compaction']],
  ['dsh-subscriptions-enhanced', ['llm-subscriptions-enhanced']],
  ['@local/dsh-toolbox-enhanced', ['native-toolbox-ui', 'native-toolbox-user-skills']],
  ['dsh-toolbox-ui', ['mcp-manager-ui']], ['dshmarket', ['dsh-market']], ['dsh-windows-mcp', ['windows-mcp-plugin']],
]) {
  const pkg = JSON.parse(await read(join(dir, 'package.json')));
  assert.ok(!boot.evaluatePluginCompatibility(pkg), `Incompatible on this Desktop: ${pkg.name}`);
  const patch = parseEntryYaml(await read(join(dir, pkg.dsh.bundle.patch)));
  const entries = boot.composeEntries([patch]);
  if (dir === 'dsh-subscriptions-enhanced') {
    subscriptionRows.push(...entries.map(row => row.id));
    assert.deepEqual(boot.composeEntries([patch, [{ id: 'preset-writing', disabled: true }]]).map(row => row.id), subscriptionRows, 'Old user override resurrected a removed preset');
  }
  if (dir === 'dsh-windows-mcp') {
    const bridge = entries.find(r => r.id === 'windows-mcp-bridge');
    assert.equal(bridge?.name, '@deepseek-ai/dsh-mcp-client');
    assert.equal(bridge.disabled, true, 'Optional desktop control must stay opt-in');
  }
  for (const id of ids) {
    const row = entries.find(r => r.id === id);
    assert.ok(row?.name && !row.disabled, `${dir}: missing or disabled ${id}`);
    if (id === 'native-toolbox-user-skills') {
      assert.equal(row.name, '@deepseek-ai/dsh-skill-filesystem');
      continue;
    }
    assert.equal(row.name, pkg.name + (suffix[id] ?? ''));
    const target = pkg.exports['.' + row.name.slice(pkg.name.length)];
    const file = join(dir, target.default ?? target);
    assert.ok((await read(file)).length, file);
    if (id === 'harness-enhanced') {
      const ctx = new Context();
      try {
        const registered = [];
        await ctx.plugin({ apply(scope) {
          new Service(scope, 'sessionProjections', true).register = def => registered.push(def.key);
        } });
        const plugin = ctx.plugin(await import(pathToFileURL(resolve(file))));
        await plugin.await();
        for (const p of ctx.registry.values()) for (const fiber of p.fibers) await fiber.await();
        assert.equal(plugin.state, 2, 'Harness Enhanced did not activate');
        for (const key of projectionKeys) assert.ok(registered.includes(key), `Missing Host projection: ${key}`);
      } finally { await ctx.fiber.dispose(); }
      console.log('PASS [native] Harness Enhanced Host activated');
    }
  }
  if (dir === 'main/compaction') assert.equal(pkg.exports['./backend'], './compaction-backend.js');
  else {
    assert.equal(pkg.dsh.client.platform, 'web');
    const source = await read(join(dir, pkg.exports['./client']));
    assert.ok(source.length, `Empty client: ${dir}`);
    clients.set(dir, source);
  }
  console.log(`PASS [delivery] ${pkg.name}: native requirements, patch rows and exports`);
}

// Exercise the compiled client factories, not the unbundled development sources.
// Exercise outer components with stub slots and RPC. Real DOM rendering is tested separately.
function slotsFor(dir, isLoopback = true) {
  let mod, fast;
  const slots = new Map(), disposers = [];
  const window = { __ModuleLoader__: { load(value) { mod = value; } }, addEventListener() {}, removeEventListener() {} };
  const document = { visibilityState: 'visible', addEventListener() {}, removeEventListener() {} };
  runInNewContext(clients.get(dir), { window, document, AbortController, AbortSignal, DOMException, queueMicrotask,
    setTimeout, clearTimeout }, { timeout: 2000 });
  const react = { createElement: (type, props) => ({ type, props }), forwardRef: f => f, useRef: current => ({ current }),
    useEffect() {}, useLayoutEffect() {}, useSyncExternalStore: (_, get) => get(), useState: v => [v, () => {}] };
  // Desktop without Remote routes this unmatched POST to frontend-static.
  let unsupported = 0;
  const connection = { isLoopback, rpc: { async call(channel, endpoint) {
    if (channel === '/ds-harness-remote' && endpoint === 'status') unsupported++;
    throw Error(`transport failure for ${channel}/${endpoint}: HTTP 405`);
  } } };
  const scope = {
    connection, sessions: {}, get: key => key === 'connection' ? connection : undefined, on() {},
    locale: { register() {}, bind: () => key => key },
    effect(fn) { const off = fn(); if (typeof off === 'function') disposers.push(off); },
    slots: {
      inject(name, mount) { if (['conversation.composer.dock', 'conversation.input.right', 'settings.models.footer'].includes(name)) mount(); },
      register(spec, render) { slots.set(spec.id, { ...spec, render }); },
    },
    inject(keys, mount) {
      if (['slots,locale,sessions', 'slots,locale,sessions,connection'].includes(keys.join())) mount(scope);
      if (keys.join() === 'commandUi') mount({ ...scope, get: () => ({ register(spec) { if (spec.name === 'fast') fast = spec; } }) });
    },
  };
  mod.factory(name => name === 'react' ? react : {}).apply(dir === 'main' ? { ...scope, effect() {} } : scope);
  if (dir === 'dsh-subscriptions-enhanced') assert.equal(typeof fast?.ui?.options, 'function', 'Missing /fast options');
  return { get unsupported() { return unsupported; }, get(id, slot) {
    const row = slots.get(id);
    assert.equal(row?.name, slot, `${dir}: ${id} in ${slot}`);
    assert.equal(typeof row.render, 'function');
    return row;
  }, dispose() { for (const off of disposers.reverse()) off(); } };
}
const main = slotsFor('main');
main.get('harness-enhanced.context', 'conversation.composer.dock');
const stats = main.get('harness-enhanced.cache-window', 'conversation.composer.dock');
const requested = new Set();
const el = stats.render({ sessionId: 'fixture', useProjection: key => { requested.add(key); } });
el.type(el.props);
for (const key of projectionKeys) assert.ok(requested.has(key), key);
main.dispose();
for (const isLoopback of [true, false]) {
  const sub = slotsFor('dsh-subscriptions-enhanced', isLoopback);
  try {
    sub.get('subscriptions-enhanced-accounts', 'settings.models.footer');
    await new Promise(resolve => setImmediate(resolve));
    assert.ok(sub.unsupported > 0, 'Remote status HTTP 405 fixture was never exercised');
    const model = { current: { provider: 'codex', model: 'fixture' }, routable: true, status: 'ready' };
    for (const [id, slot] of [['subscription-usage', 'conversation.composer.dock'], ['codex-speed', 'conversation.input.right']]) {
      const row = sub.get(id, slot);
      const props = row.inject('fixture');
      const component = row.render({ ...props, useSpeedModel: select => select(model), useAgyDockModel: select => select(model) });
      assert.equal(Boolean(component?.type), isLoopback, `${id}: 405 only confirms local ownership on loopback`);
    }
  } finally { sub.dispose(); }
}
console.log('PASS [client fixture] Context, 2h projections; subscription settings, /fast registration, local quota and speed entries (405, no Remote)');
assert.deepEqual(subscriptionRows, ['llm-subscriptions-enhanced'], 'Subscriptions must not register preset-writing or any extra preset');
console.log('PASS [native] Subscription adapter only; retired writing preset is absent');
