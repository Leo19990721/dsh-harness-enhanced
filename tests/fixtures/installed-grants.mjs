// ELECTRON_RUN_AS_NODE=1 <Desktop executable> tests/fixtures/installed-grants.mjs <DSH_INSTALL_DIR>
// In-memory Host only: never load a profile, credentials, persistence, or a network adapter.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import * as enhancement from '../../subagent-models-host.js';
import * as visibility from '../../model-visibility-host.js';

const anchor = pathToFileURL(join(process.argv[2], 'package.json'));
const require = createRequire(anchor);
const native = name => import(pathToFileURL(require.resolve(`@deepseek-ai/${name}`)).href);
const [cordis, llm, settings] = await Promise.all(['cordis', 'dsh-llm', 'dsh-tool-subagent/model-selection-settings'].map(native));
const modern = typeof settings.default.prototype.allowedRoutes === 'function';
const version = require('@deepseek-ai/dsh/package.json').version;
assert.equal(require('@deepseek-ai/dsh-tool-subagent/package.json').version, version);
const flush = () => new Promise(resolve => setImmediate(resolve));
const primary = { provider: 'fixture', model: 'primary' };
const other = { provider: 'extra', model: 'other' };
const hidden = { provider: 'fixture', model: 'hidden' };
const custom = { provider: 'gateway', model: 'static' };
const signedOut = { provider: 'signed-out', model: 'retired' };
const policy = agent => agent.session.snapshotEvents().filter(event => event.type === 'subagent/model-selection-policy');

async function host(t, config = {}) {
  const ctx = new cordis.Context();
  ctx.baseUrl = anchor.href;
  t.after(() => ctx.fiber.dispose());
  for (const name of ['dsh-llm', ...(modern ? ['dsh-session-data-persisted', 'dsh-session-store'] : ['dsh-session']),
    'dsh-session-projection', 'dsh-system-prompt', 'dsh-tools', modern ? 'dsh-tool-registry-native' : 'dsh-tool-executor-native',
    'dsh-agent', 'dsh-fs-local', 'dsh-working-directory', 'dsh-subagent', 'dsh-agent-loop']) {
    const mod = await native(name);
    await ctx.plugin(mod.default ?? mod);
  }
  await ctx.plugin(settings.default, config);
  assert.ok(ctx.subagentModelSelection && ctx.subagents && ctx.agents);
  const catalogs = { fixture: ['primary', 'hidden'], extra: ['other'], gateway: [], 'signed-out': [] };
  const resolutions = [];
  let probe = false;
  class FixtureAdapter extends llm.LlmAdapter {
    async listModels(provider) {
      const ids = typeof catalogs[provider] === 'function' ? await catalogs[provider]() : catalogs[provider];
      return ids.map(id => ({ provider, id, name: id }));
    }
    async resolveModel(provider, id) {
      resolutions.push({ provider, model: id });
      if (probe) throw new Error('fixture stopped at authorized preflight');
      return { provider, id, name: id, context: { contextWindow: 128000 } };
    }
    stream() { assert.fail('a grant check must never request inference'); }
  }
  ctx.llm.registerAdapter(Object.keys(catalogs), new FixtureAdapter());
  ctx.llm.registerConfigurableProviders([{ provider: 'gateway', displayName: 'Gateway', declared: true,
    settingsNs: 'fixture', settingsPath: [] }]);
  ctx.subagents.registerProvider({ name: 'fixture', capabilities: { agentOptions: true, depthLimit: true },
    start() { assert.fail('a grant check must not start a child'); } });
  await ctx.plugin(await native('dsh-tool-subagent'), { provider: 'fixture', modelDiscovery: true, modelSelection: true });
  const plugin = ctx.plugin(enhancement, { timeoutMs: 500 });
  await plugin;
  const hides = ctx.plugin(visibility, { hiddenModels: { fixture: ['hidden'], gateway: ['private'] } });
  await hides;
  await flush();
  assert.equal(visibility.isModelHidden(ctx.llm, 'fixture', 'hidden'), true, 'cross-scope hide must be visible');
  assert.deepEqual((await ctx.llm.listModels('fixture')).map(m => m.id), ['primary']);
  const create = async meta => (await ctx.agents.create({ sessionId: randomUUID(), agentOptions: primary, meta })).agent;
  const run = (agent, name, args) => ctx.tools.get(name).execute(args,
    { agent, callId: llm.ToolCallId(randomUUID()), signal: new AbortController().signal });
  return { ctx, catalogs, plugin, hides, create, resolutions,
    list: (agent, args = {}) => run(agent, 'list_subagent_models', args),
    async select(agent, args) {
      probe = true;
      try { return await run(agent, 'subagent', { prompt: 'never dispatched', description: 'probe', ...args }); }
      finally { probe = false; }
    },
  };
}

test(`DSH ${version}: native discovery and explicit delegation respect actual grants and visibility`, async t => {
  const { ctx, catalogs, plugin, hides, create, list, select, resolutions } = await host(t);
  const agent = await create();
  assert.deepEqual(policy(agent).map(e => e.data.allowedModels), modern ? [] : [[primary, other]]);
  assert.match(await list(agent), /extra/);
  assert.match(await list(agent, other), /extra\/other/);
  const before = resolutions.length;
  for (const route of [hidden, signedOut, { ...other, model: 'invented' }]) {
    await assert.rejects(list(agent, route), /not allowed/);
    await assert.rejects(select(agent, route), /not allowed/);
  }
  assert.equal(resolutions.length, before, 'blocked before adapter preflight');
  await assert.rejects(select(agent, other), /fixture stopped at authorized preflight/);
  assert.deepEqual(resolutions.at(-1), other);
  const child = await create({ origin: 'subagent', parentSession: agent.id, delegationDepth: 1 });
  assert.deepEqual(policy(child).map(e => e.data.allowedModels), modern ? [] : [[primary, other]]);
  assert.match(await list(child, other), /extra\/other/);
  catalogs.extra = [];
  ctx.emit('llm/models-updated', 'extra');
  await flush();
  if (modern) {
    await assert.rejects(list(agent, other), /not allowed/);
    await assert.rejects(select(child, other), /not allowed/);
  } else {
    assert.deepEqual(policy(child)[0].data.allowedModels, [primary, other]);
    assert.deepEqual(policy(await create())[0].data.allowedModels, [primary]);
  }
  catalogs.extra = ['future'];
  ctx.emit('llm/models-updated', 'extra');
  await flush();
  const future = { provider: 'extra', model: 'future' };
  if (!modern) await assert.rejects(list(agent, future), /not allowed/);
  assert.match(await list(modern ? child : await create(), future), /extra\/future/);
  await hides.dispose();
  await flush();
  assert.equal(visibility.isModelHidden(ctx.llm, 'fixture', 'hidden'), false);
  assert.match(await list(modern ? agent : await create(), hidden), /fixture\/hidden/);
  await plugin.dispose();
  assert.equal(Object.hasOwn(ctx.subagentModelSelection, 'allowedRoutes'), false);
  const after = modern ? agent : await create();
  assert.match(await list(after), /fixture/);
  await assert.rejects(list(after, future), /not allowed/);
});

test(`DSH ${version}: native manual authorization is never expanded and custom static routes survive`, async t => {
  const manual = modern ? [custom, other, hidden, signedOut, { provider: 'gateway', model: 'private' }] : [custom, other];
  const { ctx, plugin, create, list, select } = await host(t, { enabled: true, allowedModels: manual,
    ...(modern ? { defaultModel: primary } : {}) });
  const agent = await create();
  assert.deepEqual(policy(agent).map(e => e.data.allowedModels), modern ? [] : [manual]);
  assert.match(await list(agent, custom), /gateway\/static/);
  await assert.rejects(select(agent, primary), /not allowed/);
  if (modern) {
    assert.deepEqual(ctx.subagentModelSelection.allowedRoutes(), [custom, other]);
    await assert.rejects(select(agent, hidden), /not allowed/);
    await assert.rejects(select(agent, signedOut), /not allowed/);
    assert.deepEqual(ctx.subagentModelSelection.defaultRoute(), primary);
  }
  await plugin.dispose();
  assert.deepEqual(ctx.subagentModelSelection.config.allowedModels.get(), manual);
  if (modern) assert.deepEqual(ctx.subagentModelSelection.allowedRoutes(), manual);
});

test(`DSH ${version}: a fully hidden gateway catalog cannot grant configured but unlisted routes`, async t => {
  // Exercise automatic discovery on the event-based Host, and the live native
  // allowlist on the newer Host. In both modes the gateway is declared.
  const { ctx, catalogs, create, list, select, resolutions } = await host(t, {
    enabled: modern, allowedModels: [custom],
  });
  catalogs.gateway = ['private'];
  ctx.emit('llm/models-updated', 'gateway');
  const filtered = await create();
  assert.deepEqual(await ctx.llm.listModels('gateway'), []);
  if (modern) assert.deepEqual(ctx.subagentModelSelection.allowedRoutes(), []);
  else assert.deepEqual(policy(filtered)[0].data.allowedModels, [primary, other]);
  const before = resolutions.length;
  await assert.rejects(list(filtered, custom), /not allowed/);
  await assert.rejects(select(filtered, custom), /not allowed/);
  assert.equal(resolutions.length, before, 'no resolution of a route denied by the live catalog');

  catalogs.gateway = [];
  ctx.emit('llm/models-updated', 'gateway');
  await flush();
  const empty = modern ? filtered : await create();
  assert.match(await list(empty, custom), /gateway\/static/);
  await assert.rejects(select(empty, custom), /fixture stopped at authorized preflight/);
  assert.deepEqual(resolutions.at(-1), custom);
  if (!modern) await assert.rejects(list(filtered, custom), /not allowed/);
});

test(`DSH ${version}: late discovery cannot override a newer catalog`, async t => {
  const { ctx, catalogs, create, list } = await host(t);
  const old = Promise.withResolvers(), replacement = Promise.withResolvers();
  const waiting = Promise.withResolvers();
  const future = { provider: 'extra', model: 'fresh' };
  catalogs.extra = () => { waiting.resolve(); return old.promise; };
  if (modern) ctx.emit('llm/models-updated', 'extra');
  const creating = create();
  await waiting.promise;
  catalogs.extra = () => replacement.promise;
  ctx.emit('llm/models-updated', 'extra');
  old.resolve(['stale']);
  await flush();
  if (modern) assert.deepEqual(ctx.subagentModelSelection.allowedRoutes(), [primary]);
  replacement.resolve(['fresh']);
  const agent = await creating;
  await flush();
  assert.deepEqual(policy(agent).map(e => e.data.allowedModels), modern ? [] : [[primary, future]]);
  assert.match(await list(agent, future), /extra\/fresh/);
  await assert.rejects(list(agent, { provider: 'extra', model: 'stale' }), /not allowed/);
});
