// Run only in the disposable, verified kit created by office-parity.mjs.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile } from 'node:fs/promises';
import { createRequire, registerHooks } from 'node:module';
import { Socket } from 'node:net';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';

const host = createRequire(join(process.argv[2], 'package.json'));
const { Context } = host('@deepseek-ai/cordis');
const load = path => import(pathToFileURL(resolve(path)));
const json = async file => JSON.parse(await readFile(file, 'utf8'));
const office = resolve('office/profiles/desktop'), personal = resolve('personal/profiles/desktop');
assert.equal(process.env.DSH_PROFILE_DIR, office);
assert.equal(process.env.DSH_HOME, resolve('office'));
assert.deepEqual(await json(join(office, 'office-profile.json')), { office: true });
await mkdir(personal, { recursive: true });
// Keep the environment fallback unmarked: the injected profile must decide scope.
process.env.DSH_PROFILE_DIR = personal;
const main = await json('main/package.json');
const plugin = key => load(join('main', main.exports[`./${key}`]));
async function mount(ctx, mod, config = {}) {
  const fiber = ctx.plugin(mod, config);
  await fiber.await();
  assert.equal(fiber.state, 2, `not active: ${mod.name}`);
}
function context(t, dir) {
  const ctx = new Context();
  t.after(() => ctx.fiber.dispose());
  ctx.provide('profileContext', { dir });
  return ctx;
}

test('packaged market policy prevents both daily and opened pings, remote and built-in sponsors', async t => {
  // Resolve external libraries from the installed Desktop only; no production profile or npm credentials.
  const connect = t.mock.method(Socket.prototype, 'connect', () => { throw Error('Unexpected outbound connection'); });
  const libraries = new Map(['undici','js-yaml'].map(key => [key, pathToFileURL(host.resolve(key)).href]));
  const hook = registerHooks({ resolve(key, ctx, next) {
    return libraries.has(key) ? { shortCircuit: true, url: libraries.get(key) } : next(key, ctx);
  } });
  t.after(() => hook.deregister());
  const policy = await load('dshmarket/lib/policy.js');
  const telemetry = await load('dshmarket/lib/telemetry.js');
  const ads = await load('dshmarket/lib/sponsors.js');
  const version = (await json('dshmarket/package.json')).version;
  let requests = 0;
  const options = { version, env: {}, hostVersion: () => 'fixture', kind: () => 'desktop', region: () => 'global',
    fetch: async () => { requests++; return new Response(null, { status: 204 }); } };
  // Positive control against the same archive: the fake transport must actually see requests by default.
  process.env.DSH_HOME = resolve('personal');
  try {
    policy.resetPolicyCache();
    assert.equal(await telemetry.sendHeartbeat(options), 'sent');
    assert.equal(await telemetry.sendOpened(options), 'sent');
    assert.equal(requests, 2);
    assert.ok(ads.resolveLocalSponsors(options));
  } finally { process.env.DSH_HOME = resolve('office'); policy.resetPolicyCache(); }
  requests = 0;
  const effective = policy.getPolicy();
  assert.deepEqual(effective.problems, []);
  assert.equal(effective.publicCatalog, true);
  assert.equal(await telemetry.sendHeartbeat(options), 'skipped');
  assert.equal(await telemetry.sendOpened(options), 'skipped');
  assert.equal(ads.resolveLocalSponsors(options), null);
  assert.equal(policy.clientPolicy().sponsors, false);
  const refresh = await ads.refreshRemoteSponsors(options);
  assert.equal(refresh.status, 'skipped');
  assert.equal(refresh.reason, 'policy.sponsors=false');
  assert.equal(requests, 0);
  assert.equal(connect.mock.callCount(), 0);
});

test('workspace permissions follow the root session, not a shared path or a child caller', async t => {
  for (const dir of [personal, office]) {
    const ctx = context(t, dir);
    const workspaces = [{ id: 'one', sessionIds: ['root','peer'] }, { id: 'two', sessionIds: ['other'] }];
    const registry = { list: () => workspaces, get: id => workspaces.find(w => w.id === id),
      environments: { mainDirectory: () => dir } };
    const tools = new Map(), calls = [];
    const root = { id: 'root', session: { header: { cwd: dir } },
      ctx: { get: key => key === 'sandboxPolicy' ? { resolve: () => ({ mode: 'read-only' }) } : undefined } };
    const child = { id: 'child', session: { header: { origin: 'subagent', parentSession: root.id } } };
    ctx.provide('agents', { get: id => [root, child].find(a => a.id === id) });
    ctx.provide('subagents', { rootOf: () => root });
    ctx.provide('workspaceRegistry', registry);
    ctx.provide('sessionController', {
      events({ address }) { calls.push(address.sessionId); return { records: [{ seq: 0, text: address.sessionId }] }; },
      state: () => ({ running: false }), prompt: () => calls.push('prompt'), create: () => calls.push('create'),
    });
    ctx.provide('tools', { register: def => tools.set(def.name, def) });
    await mount(ctx, await plugin('local-sessions'));
    assert.equal(tools.size, 7);
    const run = (name, args, agent = root) => tools.get(`local_${name}`).execute(args, { agent, signal: new AbortController().signal });
    const target = { workspaceId: 'two', sessionId: 'other' };
    for (const agent of [root, child]) {
      assert.equal((await run('read_session', { workspaceId: 'one', sessionId: 'peer' }, agent)).records[0].text, 'peer');
      if (dir === personal) assert.equal((await run('read_session', target, agent)).records[0].text, 'other');
      else for (const [tool, args] of [['read_session', target], ['list_sessions', { workspaceId: 'two' }], ['wait_sessions', { targets: [target] }]]) {
        await assert.rejects(run(tool, args, agent), { code: 'WORKSPACE_SCOPE_DENIED' });
      }
      const list = await run('list_sessions', {}, agent);
      assert.deepEqual(list.workspaces.map(w => w.workspaceId), dir === office ? ['one'] : ['one','two']);
      assert.equal(list.total, list.workspaces.length);
    }
    if (dir === office) {
      await assert.rejects(run('send_message', { ...target, operationId: randomUUID(), message: 'fixture' }), { code: 'WORKSPACE_SCOPE_DENIED' });
      await assert.rejects(run('create_session', { workspaceId: 'two', operationId: randomUUID() }), { code: 'WORKSPACE_SCOPE_DENIED' });
      await assert.rejects(run('interrupt_session', { ...target, operationId: randomUUID() }), { code: 'WORKSPACE_SCOPE_DENIED' });
      workspaces[1].sessionIds.push(root.id);
      await assert.rejects(run('list_sessions', {}), { code: 'WORKSPACE_SCOPE_DENIED' });
      assert.deepEqual(calls, ['peer','peer']);
    }
  }
});

test('native model selection controls disabled, manual, default and revoked child routes', async t => {
  const { SubagentModelSelectionConfig } = host('@deepseek-ai/dsh-tool-subagent/model-selection-settings');
  const routes = [{ provider: 'one', model: 'first' }, { provider: 'two', model: 'second' }];
  for (const dir of [personal, office]) {
    const ctx = context(t, dir);
    let enabled = false, manual = [routes[1]];
    const selection = new SubagentModelSelectionConfig(ctx, {
      enabled: { get: () => enabled }, allowedModels: { get: () => manual }, defaultModel: { get: () => routes[0] },
    });
    ctx.provide('sessions', {});
    ctx.provide('llm', { listProviders: () => routes.map(r => ({ id: r.provider })),
      listModels: async provider => [{ id: routes.find(r => r.provider === provider).model }] });
    await mount(ctx, await plugin('subagent-models'));
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(selection.allowedRoutes(), dir === office ? undefined : routes);
    enabled = true;
    assert.deepEqual(selection.allowedRoutes(), [routes[1]]);
    assert.deepEqual(selection.defaultRoute(), routes[0]);
    manual = [];
    assert.throws(() => selection.allowedRoutes(), { code: 'INVALID_MODEL_SELECTION_SETTINGS' });
    enabled = false;
    assert.deepEqual(selection.allowedRoutes(), dir === office ? undefined : routes);
  }
});

test('managed model list preserves the sole available model in Office and respects explicit customization', async t => {
  const managed = await json('main/docs/office-models.json');
  const [provider, ids] = Object.entries(managed)[0];
  const visible = async (dir, hiddenModels, models) => {
    const ctx = context(t, dir);
    ctx.provide('llm', { async listModels() { return models.map(id => ({ id })); } });
    await mount(ctx, await plugin('model-visibility'), { hiddenModels });
    return (await ctx.get('llm').listModels(provider)).map(m => m.id);
  };
  assert.deepEqual(await visible(personal, managed, [ids[0]]), []);
  assert.deepEqual(await visible(office, structuredClone(managed), [ids[0]]), [ids[0]]);
  assert.deepEqual(await visible(office, { [provider]: ['custom'] }, ['custom','other']), ['other']);
});

test('retired writing preset resolves only historical IDs under the real Minimal compaction overlay', async t => {
  const ctx = context(t, office);
  const { parseEntryYaml } = host('@deepseek-ai/cordis-plugin-include');
  const { composeEntries } = host('@deepseek-ai/dsh-app-boot');
  const loader = host('@deepseek-ai/cordis-plugin-loader');
  const stock = join(process.argv[2], '../dsh-web-app/presets/minimal.patch.yml');
  const entries = composeEntries([parseEntryYaml(await readFile(stock, 'utf8'))]);
  ctx.baseUrl = pathToFileURL(join(process.argv[2], 'package.json')).href;
  await mount(ctx, loader.default);
  ctx.loader.builtins.group = loader.Group;
  for (const id of ['llm','session-data-persisted','session-store','session-projection','system-prompt','tools',
    'tool-registry-native','agent','token-meter','commands','agent-preset-registry','fs-local','working-directory',
    'sandbox-policy','subprocess-local']) {
    const mod = host(`@deepseek-ai/dsh-${id}`);
    await mount(ctx, mod.default ?? mod);
  }
  const compression = await json('main/compaction/package.json');
  // Supply only module resolution normally provided by the installed profile; the
  // overlay and its backend still come from the two real package exports.
  const backend = `${compression.name}/backend`;
  const hook = registerHooks({ resolve(key, info, next) {
    if (info.parentURL?.startsWith(pathToFileURL(resolve('main/compaction')).href) && key.startsWith('@deepseek-ai/')) {
      return next(key, { ...info, parentURL: ctx.baseUrl });
    }
    return next(key, info);
  } });
  t.after(() => hook.deregister());
  const originalImport = loader.EntryTree.prototype.import;
  t.mock.method(loader.EntryTree.prototype, 'import', function (key, ...args) {
    return key === backend ? load(join('main/compaction', compression.exports['./backend'])) : originalImport.call(this, key, ...args);
  });
  await mount(ctx, await load(join('main/compaction', compression.exports['.'])));
  await mount(ctx, await load('dsh-subscriptions-enhanced/lib/retired-preset.js'));
  const history = await ctx.sessionData.create(randomUUID(), { agentPreset: 'writing' });
  t.after(() => history.close());
  for (const widened of [false, true]) {
    const rows = structuredClone(entries);
    if (widened) rows[0].config.plugins.find(row => row.id === 'tool-fs').config.write = true;
    await ctx.loader.root.update(rows);
    await ctx.loader.await();
    const preset = ctx.agentPresets.definitions.get('minimal').config;
    const active = preset.plugins.find(row => row.id === 'compaction').config.find(row => row.id === 'compaction-basic');
    assert.equal(active.name, backend, 'overlay never applied to the native minimal preset');
    assert.deepEqual(await ctx.agentPresets.resolve('minimal'), { id: 'minimal' });
    assert.equal(preset.plugins.find(row => row.id === 'tool-fs').config.write, widened);
    assert.equal(ctx.sessionProjections.snapshotData(history).values.agentPreset, widened ? 'writing' : 'minimal');
    assert.equal(history.header.agentPreset, 'writing');
    await assert.rejects(ctx.agentPresets.resolve('writing'), { code: 'agent-preset/not-found' });
  }
});

test('lossless child history survives real Desktop persistence and reopening after 40 days', async t => {
  const { collect } = await load('main/subagent-retention.js');
  const persistence = host('@deepseek-ai/dsh-session-persistence-jsonl');
  const llm = host('@deepseek-ai/dsh-llm');
  const block = text => ({ type: 'text', text });
  const detail = Array.from({ length: 3000 }, (_, n) => `record ${n} section ${n % 7}\n`).join('');
  const time = Date.now(), now = time + 40 * 86400000;
  for (const dir of [personal, office]) {
    const ctx = context(t, dir);
    await mount(ctx, persistence, { root: join(dir, 'sessions') });
    const store = ctx.get('sessionPersistence'), parentSession = randomUUID(), child = randomUUID();
    const save = async (id, rows) => {
      const handle = await store.create({ id, createdAt: time, cwd: dir, version: 4, isSeeded: false,
        ...(id === child ? { parentSession, origin: 'subagent', delegationDepth: 1 } : {}) });
      try {
        for (const [seq, [type, data]] of rows.entries()) {
          const surface = ['user/message', 'tool/result', 'assistant/message'].includes(type);
          await handle.append([{ type, seq, data, time, ...(surface ? { surfaceOp: 'append' } : {}) }]);
          await handle.flush();
        }
      } finally { await handle.close(); }
    };
    await save(parentSession, [['user/message', llm.createUserMessage({ source: { kind: 'subagent-settled', senderSessionId: child }, content: [block('received')] })]]);
    const first = { turn: 1, step: 1 }, last = { turn: 1, step: 2 };
    const reply = content => llm.createAssistantMessage({ source: { provider: 'one', model: 'first' }, content });
    await save(child, [ ['subagent/descriptor', { mode: 'continuable' }], ['turn/start', { turn: 1 }], ['step/start', first],
      ['user/message', llm.createUserMessage({ source: { kind: 'user' }, content: [block('task')] })],
      ['assistant/message', { ...first, stream: [], message: reply([{ type: 'tool-call', id: 'r', name: 'read', arguments: '{}' }]) }],
      ['tool/call', { ...first, callId: 'r', name: 'read', arguments: '{}' }],
      ['tool/result', { ...first, message: llm.createToolResultMessage({ callId: 'r', isError: false, content: [block(detail)] }) }],
      ['step/end', first], ['step/start', last], ['assistant/message', { ...last, stream: [], message: reply([block('answer')]) }], ['step/end', last],
      ['turn/end', { turn: 1, reason: { kind: 'completed' } }] ]);
    const read = async () => {
      const handle = await store.open(child, 'read');
      try { return (await handle.read()).events; } finally { await handle.close(); }
    };
    const original = await read();
    assert.equal(original.find(row => row.type === 'tool/result').data.message.content[0].text, detail);
    const services = { agents: { get() {} }, sessions: { get() {} }, workspaceRegistry: { pinnedSessionIds: [] },
      schedule: { catalog: () => [] }, jobs: { list: () => [] } };
    const result = await collect({ dir, get: key => services[key] ?? ctx.get(key), now, signal: new AbortController().signal,
      pause: 0, trash: async () => {} }); // All originals stay inside the disposable root.
    assert.equal(result.errors, 0, JSON.stringify(result));
    assert.equal(result.eligible, 1, JSON.stringify(result));
    assert.equal(result.summarized, dir === office ? 0 : 1, JSON.stringify(result));
    const reopened = await read();
    if (dir === office) assert.deepEqual(reopened, original);
    else assert.notEqual(reopened.find(row => row.type === 'tool/result').data.message.content[0].text.length, detail.length);
  }
});
