// Run via tests/run-installed-routes.ps1. Only completions and adapter metadata are scripted.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { createRequire, registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';

assert.ok(process.versions.electron);
assert.equal(process.cwd(), tmpdir());
assert.match(basename(tmpdir()), /^dsh-routes-[a-f0-9]{32}$/);
const anchor = pathToFileURL(join(process.argv[2], 'package.json'));
const require = createRequire(anchor);
const manifest = require('./package.json');
assert.equal(manifest.name, '@deepseek-ai/dsh');
const project = new URL('../../', import.meta.url).href;
registerHooks({ resolve(specifier, context, next) {
  const shipped = specifier.startsWith('@deepseek-ai/') || specifier === 'zod';
  return next(specifier, shipped && context.parentURL?.startsWith(project) ? { ...context, parentURL: anchor.href } : context);
} });
const native = name => import(pathToFileURL(require.resolve(`@deepseek-ai/${name}`)).href);
const { Context } = await native('cordis');
const { LlmAdapter, createUserMessage } = await native('dsh-llm');
const fallback = { provider: 'first', model: 'astra' };
const alternate = { provider: 'first', model: 'other' };
const current = { provider: 'second', model: 'neon' };
const limited = { provider: 'second', model: 'lite' };
const blocked = { provider: 'blocked', model: 'legacy' };
const childPolicy = { excludeProviders: ['blocked'], fallback, effort: 'high' };
// The configured fallback must not coincide with the first advertised model or the initial agent options.
const catalogs = { first: ['other', 'astra'], second: ['neon', 'lite'], blocked: ['legacy'] };
const route = ({ provider, model, reasoningEffort }) => ({ provider, model, reasoningEffort });

class Driver extends LlmAdapter {
  requests = [];
  results = new Map();
  resolutions = [];
  async listModels(provider) {
    if (this.refresh?.provider === provider) {
      this.refresh.started.resolve();
      await this.refresh.release.promise;
    }
    return catalogs[provider].map(id => ({ provider, id, name: id }));
  }
  async resolveModel(provider, id) {
    this.resolutions.push({ provider, model: id });
    if (provider === this.unavailable) throw new Error('Retired subscription');
    assert.ok(catalogs[provider].includes(id));
    const levels = id === 'lite' ? ['low', 'medium'] : ['low', 'medium', 'high', 'max'];
    return { provider, id, name: id, context: { contextWindow: 128_000 },
      reasoning: { efforts: levels.map(id => ({ id, name: id })), defaultEffort: 'medium' } };
  }
  async *stream(request) {
    const agent = this.ctx.agents.get(request.sessionId);
    const name = this.ctx.subagents.namesOf(agent).self;
    const action = name === 'lead' ? this.action : undefined;
    if (action) this.action = undefined;
    this.requests.push({ name, request, action });
    const block = action ?? { type: 'text', text: 'Done.' };
    yield { type: 'block-start', index: 0, blockType: block.type };
    yield { type: 'block-end', index: 0, block };
    yield { type: 'finish', reason: { kind: action ? 'tool-calls' : 'stop' } };
  }
}

async function host(t, { allowedModels, deferPolicy = false, office = false } = {}) {
  const root = join(tmpdir(), randomUUID());
  const ctx = new Context();
  ctx.baseUrl = anchor.href;
  if (office) {
    await mkdir(root);
    await writeFile(join(root,'office-profile.json'),'{"office":true}');
    ctx.provide('profileContext', {dir:root});
  }
  let handle;
  t.after(async () => {
    try {
      if (handle) {
        await ctx.subagents.drainDescendants([handle.agent]);
        await handle.dispose();
      }
    } finally { await ctx.fiber.dispose(); }
  });
  for (const [key, settings] of [
    ['llm'], ['session-store'], ['session-projection'], ['system-prompt'], ['tools'], ['tool-registry-native'], ['agent'],
    ['fs-local'], ['working-directory', { defaultDirectory: tmpdir() }],
    ['storage'], ['storage-json', { root: join(root, 'storage') }], ['storage-domain', { backend: 'json' }],
    ['session-persistence-jsonl', { root: join(root, 'sessions'), compression: 'none' }],
    ['session-data-persisted'], ['session-query-sqlite', { path: ':memory:', openAt: 'startup' }], ['tool-session-query'],
    ['user-approval'], ['subagent'], ['subagent-spawn-in-process'], ['subagent-fork-in-process'],
    ['tool-subagent/model-selection-settings', { enabled: !!allowedModels, allowedModels, defaultModel: blocked }],
    ['tool-subagent', { provider: 'spawn', modelDiscovery: true, modelSelection: true }],
    ['tool-subagent', { provider: 'fork', toolName: 'subagent_fork' }], ['tool-subagent-control'],
    ['agent-team'], ['tool-agent-team'], ['agent-loop'],
  ]) {
    const mod = await native('dsh-' + key);
    await ctx.plugin(mod.default ?? mod, settings ?? {});
  }
  const driver = new Driver();
  driver.ctx = ctx;
  ctx.effect(() => ctx.llm.registerAdapter(Object.keys(catalogs), driver));
  ctx.on('tools/result', (exec, result) => { driver.results.set(exec.callId, result); });
  await ctx.plugin(await import('../../task-continuity-host.js'), {}).await();
  async function installPolicy() {
    await ctx.plugin(await import('../../subagent-models-host.js'), { childPolicy }).await();
    await new Promise(resolve => setImmediate(resolve));
  }
  if (!deferPolicy) await installPolicy();
  for (const plugin of ctx.registry.values()) for (const fiber of plugin.fibers) await fiber.await();
  handle = await ctx.agents.create({ sessionId: randomUUID(), meta: { cwd: tmpdir() }, agentOptions: alternate });
  const lead = handle.agent;
  lead.model.select({ ...current, reasoningEffort: 'low' });
  async function call(name, args = {}, error = false) {
    const action = { type: 'tool-call', id: randomUUID(), name, arguments: JSON.stringify(args) };
    driver.action = action;
    lead.followup(createUserMessage({ source: { kind: 'user', rpcId: randomUUID() }, content: [{ type: 'text', text: 'Check the sum.' }] }));
    do { await lead.whenIdle(); } while (await ctx.subagents.waitForTreeWork(lead));
    const entry = driver.requests.find(r => r.action === action);
    assert.ok(entry?.request.tools.some(tool => tool.name === name), `Missing ${name} in model request`);
    const result = driver.results.get(action.id);
    assert.equal(result?.isError, error, `${name}: ${JSON.stringify(result)}`);
    return error ? result : result.value;
  }
  function expectRoute(name, model, reasoningEffort) {
    const requests = driver.requests.filter(r => r.name === name);
    assert.ok(requests.length, `No requests from ${name}`);
    for (const { request } of requests) assert.deepEqual(route(request), { ...model, reasoningEffort });
  }
  return { ctx, lead, driver, call, expectRoute, installPolicy };
}

const spec = name => ({ name, description: 'Check sum', prompt: 'Verify the sum.' });
const assignment = owner => ({ owner, create: true, subject: 'Check sum', description: 'Verify the sum.' });
test('Office: native authorization stays parent-only when disabled, and exact when manually selected',async t=>{
  for(const allowedModels of [undefined,[current]]) {
    const {ctx,call,expectRoute}=await host(t,{office:true,allowedModels});
    assert.deepEqual(ctx.subagentModelSelection.allowedRoutes(),allowedModels);
    assert.deepEqual(ctx.subagentModelSelection.defaultRoute(),blocked);
    const denied=await call('subagent',{...spec('denied'),...alternate},true);
    assert.match(JSON.stringify(denied),/not allowed|MODEL_ROUTE_NOT_ALLOWED/);
    await call('subagent',{...spec('permitted'),...current});
    expectRoute('permitted',current,'medium');
  }
});
for (const tool of ['subagent', 'subagent_fork', 'team_assign']) {
  test(`Desktop ${manifest.version}: ${tool} uses the current parent model at High despite a stale default`, async t => {
    const { ctx, lead, call, expectRoute } = await host(t);
    if (tool === 'team_assign') {
      await ctx.agentTeams.setEnabled(lead, true);
      const result = await call(tool, assignment('reviewer'));
      assert.equal(result.notification, 'accepted', JSON.stringify(result));
    } else await call(tool, spec('reviewer'));
    expectRoute('lead', current, 'low');
    expectRoute('reviewer', current, 'high');
  });
}

test('Unsupported High uses model default rather than inheriting parent effort, even for seeded forks', async t => {
  const { lead, call, expectRoute } = await host(t);
  lead.model.select({ ...limited, reasoningEffort: 'low' });
  await call('subagent', spec('fresh'));
  await call('subagent_fork', spec('forked'));
  expectRoute('lead', limited, 'low');
  expectRoute('fresh', limited, 'medium');
  expectRoute('forked', limited, 'medium');
});

test('Excluded provider stays in main catalog but cannot be discovered or explicitly delegated', async t => {
  const { ctx, driver, call, expectRoute } = await host(t);
  assert.deepEqual((await ctx.llm.listModels(blocked.provider)).map(m => m.id), [blocked.model]);
  const providers = await call('list_subagent_models');
  assert.match(providers, /second/);
  assert.doesNotMatch(providers, /blocked/);
  await call('list_subagent_models', { provider: blocked.provider }, true);
  await call('list_subagent_models', blocked, true);
  const result = await call('subagent', { ...spec('denied'), ...blocked, reasoning_effort: 'high' }, true);
  assert.match(JSON.stringify(result), /not allowed|MODEL_ROUTE_NOT_ALLOWED/);
  assert.ok(driver.requests.every(row => row.name === 'lead'));
  expectRoute('lead', current, 'low');
});

test('Excluded main model remains usable; defaults fall back only for new children', async t => {
  const { lead, call, expectRoute } = await host(t);
  lead.model.select({ ...blocked, reasoningEffort: 'max' });
  await call('subagent', spec('fresh'));
  await call('subagent_fork', spec('forked'));
  expectRoute('lead', blocked, 'max');
  expectRoute('fresh', fallback, 'high');
  expectRoute('forked', fallback, 'high');
});

test('A retired default subscription cannot intercept native route preflight', async t => {
  const { driver, call, expectRoute } = await host(t);
  driver.unavailable = blocked.provider;
  await call('subagent', spec('fresh'));
  expectRoute('fresh', current, 'high');
  assert.ok(!driver.resolutions.some(r => r.provider === blocked.provider));
});

test('An excluded parent cannot delegate to a hidden fallback, even when its adapter resolves it', async t => {
  const { ctx, lead, driver, call } = await host(t);
  lead.model.select({ ...blocked, reasoningEffort: 'max' });
  await ctx.plugin(await import('../../model-visibility-host.js'), { hiddenModels: { first: [fallback.model] } }).await();
  await call('subagent', spec('fresh'), true);
  await call('subagent_fork', spec('forked'), true);
  assert.ok(driver.requests.every(row => row.name === 'lead'));
});

for (const manual of [false, true]) {
  test(`Catalog refresh cannot switch subscriptions (${manual ? 'manual scope' : 'automatic scope'})`, async t => {
    const allowedModels = manual ? [fallback, current] : undefined;
    const { ctx, lead, driver, call, expectRoute } = await host(t, { allowedModels });
    const started = Promise.withResolvers(), release = Promise.withResolvers();
    driver.refresh = { provider: current.provider, started, release };
    ctx.emit('llm/models-updated', current.provider);
    try {
      await started.promise;
      // Keep the exact parent resolvable while the alternate provider remains fully advertised.
      await call('subagent', spec('fresh'));
      await call('subagent_fork', spec('forked'));
      await ctx.agentTeams.setEnabled(lead, true);
      const result = await call('team_assign', assignment('reviewer'));
      assert.equal(result.notification, 'accepted', JSON.stringify(result));
      expectRoute('lead', current, 'low');
      expectRoute('fresh', current, 'high');
      expectRoute('forked', current, 'high');
      expectRoute('reviewer', current, 'high');
    } finally { release.resolve(); }
  });
}

test('Manual authorization narrows discovery and automatic routing, even on fork', async t => {
  const allowedModels = [blocked, fallback];
  const { ctx, call, expectRoute } = await host(t, { allowedModels });
  const providers = await call('list_subagent_models');
  assert.match(providers, /first/);
  assert.doesNotMatch(providers, /second|blocked/);
  const models = await call('list_subagent_models', { provider: fallback.provider });
  assert.match(models, /first\/astra/);
  assert.doesNotMatch(models, /other/);
  await call('subagent', { ...spec('wrong-model'), ...alternate }, true);
  await call('subagent', { ...spec('denied'), ...current }, true);
  await call('subagent', spec('fresh'));
  await call('subagent_fork', spec('forked'));
  expectRoute('lead', current, 'low');
  expectRoute('fresh', fallback, 'high');
  expectRoute('forked', fallback, 'high');
  assert.deepEqual(ctx.subagentModelSelection.config.allowedModels.get(), allowedModels);
});

test('An entirely excluded manual list does not silently authorize parent, stale default or fallback', async t => {
  const { call, driver } = await host(t, { allowedModels: [blocked] });
  await call('subagent', spec('fresh'), true);
  await call('subagent_fork', spec('forked'), true);
  await call('subagent', { ...spec('denied'), ...fallback }, true);
  assert.ok(driver.requests.every(row => row.name === 'lead'));
});

test('Explicit route and effort survive; explicit route alone retains native model default', async t => {
  const { call, expectRoute } = await host(t);
  await call('subagent', { ...spec('chosen'), ...alternate, reasoning_effort: 'max' });
  await call('subagent', { ...spec('automatic'), ...current });
  expectRoute('lead', current, 'low');
  expectRoute('chosen', alternate, 'max');
  expectRoute('automatic', current, 'medium');
});

test('Team reuses a pre-policy specialist on its old route after parent selection changes', async t => {
  const { ctx, lead, driver, call, expectRoute, installPolicy } = await host(t, { deferPolicy: true });
  await call('subagent', spec('existing'));
  expectRoute('existing', blocked, 'medium');
  const id = await ctx.subagents.resolveName(lead, 'existing');
  await installPolicy();
  await ctx.agentTeams.setEnabled(lead, true);
  lead.model.select({ ...fallback, reasoningEffort: 'low' });
  const result = await call('team_assign', assignment('existing'));
  assert.equal(result.notification, 'accepted', JSON.stringify(result));
  assert.deepEqual(driver.requests.filter(row => row.name === 'existing').map(row => row.request.sessionId), [id, id]);
  expectRoute('existing', blocked, 'medium');
  await call('subagent', spec('fresh'));
  expectRoute('fresh', fallback, 'high');
});
