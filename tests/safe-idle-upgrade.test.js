import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { link, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { create as tar } from 'tar';
import { createSafeIdleUpgrade } from '../safe-idle-upgrade-host.js';

const self = '@local/dsh-harness-enhanced';
const trigger = { id: 'human', role: 'user', content: [{ type: 'text', text: 'private prompt' }], source: { kind: 'user' } };

async function until(read, wanted) {
  const deadline = Date.now() + 5_000;
  let actual;
  do {
    actual = await read();
    if (wanted(actual)) return actual;
    await delay(10);
  } while (Date.now() < deadline);
  assert.fail(`Expected transition did not occur: ${JSON.stringify(actual)}`);
}

function agent(id, options = {}) {
  const log = [{ type: 'turn/start' }, { type: 'user/message', data: trigger }];
  let busy;
  const self = {
    id, status: 'idle', options: { provider: 'ordinary' }, inbox: { nextTurn: [], nextStep: [] },
    session: { id, header: { id, ...options.header }, inheritedEventCount: 0, get seq() { return log.length; }, eventAt: seq => log[seq] },
    log, received: [],
    whenIdle() { return busy ?? Promise.resolve(); },
    runMaintenance(task) {
      if (self.status !== 'idle' || busy) throw new Error('already busy');
      const completed = Promise.withResolvers();
      busy = completed.promise;
      return Promise.resolve(task(new AbortController().signal)).finally(() => {
        busy = undefined;
        completed.resolve();
      });
    },
    followup(message) {
      assert.equal(busy, undefined, 'receipt arrived before maintenance released');
      this.received.push(message);
      this.inbox.nextTurn.push(message);
      log.push({ type: 'agent/inbox/spliced', data: { target: 'next-turn', start: 0, inserted: [message] } });
    },
  };
  return self;
}

async function setup(t, { install, previous = [], root = agent('root'), quiet = 20, installWaitMs, flush = () => true, desktop,
  nativeForceRestart = false, defaultInterrupt = false } = {}) {
  const dir = await mkdtemp(join(await realpath(tmpdir()), 'dsh-safe-idle-'));
  const dataDir = join(dir, 'data');
  const profileManifest = join(dir, 'package.json');
  const dependencies = {};
  await writeFile(profileManifest, '{}');
  const live = [root], bundles = [...previous], calls = [], mounts = [], listeners = new Set();
  const jobs = [], pending = [], providers = [root.options.provider], archived = [], flushed = [], notices = [], locks = new Set();
  const hooks = {};
  const pluginManager = {
    async listBundles() { return bundles; },
    async installBundle(spec, options) {
      calls.push({ spec, options });
      const result = await (install?.(spec, options, bundles) ?? { changed: true, application: 'applied', stage: 'enable', target: options.expected.name });
      if (result.application === 'applied') {
        dependencies[options.expected.name] = `file:${spec}`;
        await writeFile(profileManifest, JSON.stringify({ dependencies }));
      }
      return result;
    },
  };
  const services = {
    agents: { list: () => [...live], get: id => live.find(agent => agent.id === id) }, pluginManager,
    jobs: { list: id => jobs.filter(job => job.owner === undefined || job.owner === id) },
    typertGateway: { getPendingRemoteEvents: () => pending },
    terminalController: { list: () => [] },
    subagents: { waitForTreeWork: async () => false },
    sessionProjections: { snapshot: () => ({ values: {} }) },
    workspaceRegistry: { archivedSessionIds: archived },
    sessions: { async flush(session) { flushed.push(session.id); return flush(session); } },
    llm: { listProviders: () => providers.map(id => ({ id })) },
    sandboxPolicy: { resolve: () => ({ mode: 'danger-full-access' }) },
  };
  const emit = (name, ...args) => Promise.all([...listeners].filter(listener => listener.name === name).map(({ fn }) => fn(...args)));
  const on = (name, fn) => {
    const listener = { name, fn };
    listeners.add(listener);
    return () => listeners.delete(listener);
  };
  const mount = (version = '1.0.0', runId = 'first-process') => {
    const owned = [];
    const engine = createSafeIdleUpgrade({
      get: name => services[name], dataDir, profileDir: dir, self: { name: self, version }, runId,
      on(name, fn) { const off = on(name, fn); owned.push(off); return off; },
      desktop: desktop && { preflight: async () => true, async notify(id, text) { notices.push({ id, text }); return true; }, ...desktop }, idleQuietMs: quiet, installWaitMs,
      nativeForceRestart, stopGraceMs: 0,
      approveEscalation: async (request, context) => {
        if (hooks.approveEscalation) return hooks.approveEscalation(request, context);
        assert.equal(request.effectiveMode, 'danger-full-access');
        return request.effectiveMode;
      },
      freezeMessage: message => Object.freeze(structuredClone(message)),
      async writeFileAtomic(file, data) {
        const temporary = `${file}.tmp`;
        await hooks.beforeLedgerWrite?.(JSON.parse(data));
        await writeFile(temporary, data);
        for (let i = 0; ; i++) {
          try { await rename(temporary, file); break; }
          catch (error) {
            if (!['EACCES', 'EPERM', 'EBUSY'].includes(error.code) || i === 7) throw error;
            await delay(20);
          }
        }
      },
      async withFileLock(key, action, { waitMs = 2_000, signal } = {}) {
        const end = Date.now() + waitMs;
        while (locks.has(key)) {
          hooks.contended = key;
          if (Date.now() >= end) throw new Error(`atomic-write: timed out waiting for the writer lock at ${key}.lock`);
          await delay(2, undefined, { signal });
        }
        signal?.throwIfAborted();
        locks.add(key);
        try { return await action(); } finally { locks.delete(key); }
      },
      pollMs: 5, reportWaitMs: 50,
    });
    const stop = () => { owned.forEach(off => off()); engine.dispose(); };
    mounts.push({ ...engine, stop });
    return mounts.at(-1);
  };
  const loop = { fiber: { provisions: new Set() } };
  loop.fiber.provisions.add({ name: 'agentLoop', ctx: loop });
  const watching = () => [...listeners].some(listener => listener.name === 'internal/get');
  const waitForWorker = () => until(watching, Boolean);
  const registry = { resolve(input) { assert.equal(this, registry); return input; } };
  services.tools = registry;
  function lookup(ctx = loop) {
    const hooks = [...listeners].filter(listener => listener.name === 'internal/get');
    const dispatch = () => hooks.length ? hooks.shift().fn(ctx, 'tools', undefined, dispatch) : registry;
    return dispatch();
  }
  const step = (agent, signal = new AbortController().signal) => {
    agent.log.push({ type: 'step/end', data: { turn: 1, step: 1 } });
    return Promise.resolve(lookup().resolve({ agent, signal }));
  };
  const current = mount();
  t.after(async () => { for (const engine of mounts) engine.stop(); await Promise.all(mounts.map(engine => engine.settled())); await rm(dir, { recursive: true, force: true }); });
  let packIndex = 0;
  const pack = async (name, version = '1.0.0', patch = './cordis.patch.yml') => {
    const base = join(dir, `pack-${++packIndex}`);
    await mkdir(join(base, 'package'), { recursive: true });
    await writeFile(join(base, 'package', 'package.json'), JSON.stringify({ name, version, dsh: { bundle: { patch } } }));
    await writeFile(join(base, 'package', 'cordis.patch.yml'), '[]\n');
    const file = join(dir, `${packIndex}.tgz`);
    await tar({ gzip: true, cwd: base, file }, ['package']);
    return file;
  };
  const exec = (caller = root) => {
    caller.ctx ??= { get: key => services[key] };
    return { agent: caller, callId: 'call', signal: new AbortController().signal };
  };
  const queue = (paths, overrides, engine = current, caller = root) => engine.execute({ action: 'install_bundle', paths, interrupt: defaultInterrupt, ...overrides }, exec(caller));
  const status = (id, engine = current, caller = root) => engine.execute({ action: 'status', ...(id !== undefined && { id }), includeActive: true }, exec(caller));
  const settled = (id, engine = current) => until(() => status(id, engine), b => !!b.report && !['pending', 'sending'].includes(b.report.status) && b.report.reason !== 'flush_pending');
  return { dir, dataDir, current, mount, root, live, bundles, calls, services, emit, pack, exec, queue, status, settled,
    jobs, pending, providers, archived, flushed, notices, hooks, locks, watching, waitForWorker, lookup, registry, step };
}

function restartOwner(id = 'owner') {
  const root = agent(id);
  root.status = 'running';
  root.log[0].data = { turn: 1 };
  root.log[1] = { type: 'user/message', surfaceOp: 'append', data: { ...trigger, source: { kind: 'user', rpcId: 'owner-rpc' } } };
  return root;
}

test('restart_desktop requires direct owner input in this root turn, native approval, and no install arguments', async t => {
  let probes = 0;
  const root = restartOwner();
  const h = await setup(t, { root, desktop: { async preflight() { probes++; return false; }, restart: assert.fail } });
  const restart = (args, caller = root) => h.current.execute({ action: 'restart_desktop', ...args }, h.exec(caller));
  for (const args of [{ paths: [] }, { paths: [await h.pack('not-installed')] }, { enabled: false }, { enabled: true }]) {
    await assert.rejects(restart(args), /paths|enabled|install/i);
  }
  const child = agent('child', { header: { origin: 'subagent', parentSession: root.id } });
  child.status = 'running';
  child.log.splice(0, child.log.length, ...structuredClone(root.log));
  h.live.push(child);
  await assert.rejects(restart({}, child));
  root.ctx = { get: () => undefined };
  await assert.rejects(restart(), /approval|policy/i);
  delete root.ctx;
  const policy = h.services.sandboxPolicy;
  h.services.sandboxPolicy = { resolve: () => ({ mode: 'read-only' }) };
  h.services.approval = { request: assert.fail };
  const approvals = [];
  h.hooks.approveEscalation = async (request, context) => {
    approvals.push({ request, context });
    return 'read-only';
  };
  await assert.rejects(restart(), /approval|grant|denied/i);
  assert.equal(approvals.length, 1);
  assert.equal(approvals[0].context.approver, h.services.approval);
  assert.equal(approvals[0].request.requestedMode, 'danger-full-access');
  assert.equal(approvals[0].request.effectiveMode, 'read-only');
  assert.match(approvals[0].request.justification, /restart|重开/i);
  delete h.hooks.approveEscalation;
  h.services.sandboxPolicy = policy;
  // A direct owner message in a previous turn cannot authorize a later wake-up.
  root.log.push({ type: 'turn/end', data: { turn: 1 } }, { type: 'turn/start', data: { turn: 2 } });
  await assert.rejects(restart());
  for (const source of [
    { kind: 'user', rpcId: 'other', principal: { kind: 'guest' } }, { kind: 'user' },
    { kind: 'user', rpcId: 'local-op:forwarded' }, { kind: 'goal' }, { kind: 'schedule' }, { kind: 'webhook' },
    { kind: 'plugin:harness-enhanced' }, { kind: 'plugin:harness-restart' }, { kind: 'plugin:maintenance-observer' },
  ]) {
    root.log.push({ type: 'user/message', surfaceOp: 'append', data: { ...trigger, source } });
    await assert.rejects(restart(), JSON.stringify(source));
    root.log.pop();
  }
  assert.equal((await h.status()).status, 'not_found');
  assert.deepEqual(h.calls, []);
  assert.equal(probes, 0);
});

test('restart_desktop passively waiting for idle blocks duplicates; only its root can cancel', async t => {
  const probes = [];
  let attempts = 0;
  const h = await setup(t, { root: restartOwner(), desktop: {
    async preflight(_signal, force) { probes.push(force); return true; },
    ready: async () => false,
    async restart() { attempts++; return 'cancelled'; },
  } });
  const args = { action: 'restart_desktop', interrupt: false, waitTimeoutMs: 10_000 };
  const { id } = await h.current.execute(args, h.exec());
  const waiting = await h.settled(id);
  assert.equal(waiting.restart.status, 'waiting');
  assert.deepEqual(probes, [false]);
  assert.equal(waiting.desktopNoticeConfirmed, true);
  assert.equal(h.root.status, 'running');
  const other = restartOwner('other');
  h.live.push(other);
  await assert.rejects(h.current.execute(args, h.exec(other)), /active|pending|waiting|progress/i);
  assert.equal((await h.status(id, h.current, other)).status, 'not_found');
  const cancel = { action: 'cancel', id };
  assert.equal((await h.current.execute(cancel, h.exec(other))).status, 'not_found');
  assert.equal((await h.current.execute(cancel, h.exec())).status, 'restart_cancelled');
  await h.current.settled();
  assert.equal((await h.status(id)).restart.status, 'cancelled');
  await assert.rejects(h.current.execute(args, { ...h.exec(), callId: 'same-turn-retry' }));
  h.current.stop();
  const cold = h.mount('1.0.0', 'new-process');
  await cold.settled();
  assert.notEqual((await h.status(id, cold)).restart.status, 'verified');
  assert.equal(attempts, 0);
  assert.deepEqual(h.calls, []);
  assert.deepEqual(h.root.received, []);
  assert.deepEqual(probes, [false]);
});

test('restart_desktop never verifies a same-process remount or retries its acknowledged Quit', async t => {
  let attempts = 0;
  const h = await setup(t, { root: restartOwner(), desktop: {
    ready: async () => true,
    async restart(check, _signal, invoked) {
      attempts++;
      if (!await check()) return 'interrupted';
      await invoked();
      return 'requested';
    },
  } });
  h.services.schedule = { list: async () => ({ total: 0, items: [] }) };
  const { id } = await h.current.execute({ action: 'restart_desktop', interrupt: false, waitTimeoutMs: 5000 }, h.exec());
  h.root.log.push({ type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } });
  h.root.status = 'idle';
  await h.current.settled();
  assert.equal((await h.status(id)).restart.status, 'requested');
  h.current.stop();
  const hot = h.mount('2.0.0', 'first-process');
  await hot.settled();
  assert.equal((await h.status(id, hot)).restart.status, 'requested');
  assert.equal(attempts, 1);
  assert.deepEqual(h.calls, []);
  assert.deepEqual(h.root.received, []);
});

test('checks the whole archive batch, reserves one batch during validation, and installs self last', async t => {
  const h = await setup(t);
  h.root.status = 'running';
  const own = await h.pack(self, '2.0.0');
  const other = await h.pack('other', '1.2.3-rc.1');
  const badName = await h.pack('Bad Name');
  const badVersion = await h.pack('bundle', 'not-a-version');
  const badPatch = await h.pack('bundle', '../missing.yml');
  const linked = await h.pack('hardlinked');
  await link(linked, join(h.dir, 'hard-link.tgz'));
  const bad = join(h.dir, 'bad.tgz');
  await writeFile(bad, 'not gzip');
  const alias = join(h.dir, 'linked');
  await symlink(h.dir, alias, process.platform === 'win32' ? 'junction' : 'dir');
  const pathViaLink = join(alias, '1.tgz');
  const directory = join(h.dir, 'directory.tgz');
  await mkdir(directory);
  for (const invalid of [bad, badName, badVersion, badPatch, pathViaLink, linked, directory, join(h.dir, 'missing.tgz'), 'relative.tgz']) {
    await assert.rejects(h.queue([other, invalid]));
    assert.equal((await h.status()).status, 'not_found');
  }
  const [first, second] = await Promise.allSettled([h.queue([own, other]), h.queue([other])]);
  assert.equal(first.status, 'fulfilled');
  assert.equal(second.status, 'rejected');
  const queued = first.value;
  assert.equal(queued.status, 'queued');
  assert.deepEqual(queued.items.map(item => item.name), ['other', self]);
  assert.match(queued.items[0].sha256, /^[a-f\d]{64}$/);
  assert.deepEqual(h.calls, []);
  h.root.status = 'idle';
  const final = await h.settled(queued.id);
  assert.equal(final.status, 'completed');
  assert.deepEqual(h.calls.map(call => call.options.expected.name), ['other', self]);
  assert.deepEqual(await readFile(h.calls[0].spec), await readFile(other));
  const archives = join(h.dataDir, 'archives');
  const retained = join(archives, `${randomUUID()}.tgz`);
  const orphan = join(archives, `${randomUUID()}.tgz.tmp`);
  await h.current.settled();
  await writeFile(retained, 'previous package');
  await writeFile(orphan, 'interrupted staging');
  await writeFile(join(h.dir, 'package.json'), JSON.stringify({ dependencies: { old: `file:${retained}` } }));
  h.current.stop();
  const next = h.mount();
  await until(() => readdir(archives), names => names.length === 1);
  assert.equal(await readFile(retained, 'utf8'), 'previous package');
  assert.equal((await h.status(queued.id, next)).status, 'completed');
});

// Optional release check: real archives and queue, no live Desktop or package writes.
if (process.env.OFFICE_VERIFIED_KIT) test('office stages new backend and memo separately; existing selections survive updates', async t => {
  const kit = process.env.OFFICE_VERIFIED_KIT;
  const { plugins } = JSON.parse(await readFile(join(kit, 'office-manifest.json'), 'utf8'));
  const memo = plugins.find(p=>p.asset.startsWith('dsh-session-memo-')).name;
  const updates = [self, ...plugins.map(p=>p.name).filter(name=>name!==self)];
  for (const [enabled, names] of [[true, ['@local/dsh-harness-compaction']], [true,[memo]], [false, updates]]) {
    const input = names.map(name => plugins.find(p => p.name === name));
    const paths = input.map(p => join(kit,'bundles',p.asset));
    const rows = enabled ? input : [...input.slice(1), input[0]];
    const h = await setup(t, { previous: enabled ? [] : names.map(name => ({name,installed:true,enabled:true,version:'0.0.1'})) });
    h.root.status = 'running';
    const batch = await h.queue(paths, {enabled,interrupt:false});
    assert.equal(batch.status, 'queued');
    assert.deepEqual(batch.items.map(p=>p.sha256), rows.map(p=>p.sha256));
    assert.equal(h.calls.length,0);
    h.root.status = 'idle';
    const final = await h.settled(batch.id);
    assert.equal(final.status,'completed');
    assert.deepEqual(h.calls.map(c=>[c.options.expected.name,c.options.expected.version,c.options.enabled]),rows.map(p=>[p.name,p.version,enabled]));
    for (const [i,call] of h.calls.entries()) assert.deepEqual(await readFile(call.spec),await readFile(join(kit,'bundles',rows[i].asset)));
  }
});

test('a changed approved archive is never passed to the native install', async t => {
  const h = await setup(t);
  h.root.status = 'running';
  const one = await h.pack('one');
  const other = await h.pack('other');
  const batch = await h.queue([one, other]);
  await writeFile(one, await readFile(other));
  h.root.status = 'idle';
  const final = await h.settled(batch.id);
  assert.equal(final.status, 'partial');
  assert.equal(final.items[0].error.code, 'archive_changed');
  assert.deepEqual(h.calls.map(call => call.options.expected.name), ['other']);
});

test('waits for the caller, child inboxes, external work, questions, approvals, jobs, and hidden maintenance', async t => {
  const h = await setup(t);
  const child = agent('child', { header: { origin: 'subagent', parentSession: h.root.id } });
  const external = Promise.withResolvers();
  const maintenance = Promise.withResolvers();
  void child.runMaintenance(() => maintenance.promise);
  h.services.subagents = { rootOf: () => h.root, waitForTreeWork: () => external.promise };
  h.live.push(child);
  h.root.status = 'running';
  child.inbox.nextStep.push(trigger);
  child.inbox.nextTurn.push(trigger);
  h.jobs.push({ id: 'job', status: 'running', owner: 'child', label: 'private command' });
  h.jobs.push({ id: 'global', status: 'stopping' });
  h.pending.push({ event: 'user-questions/request', agentId: 'root', question: 'private question' }, { event: 'approval/request', agentId: 'root' });
  const result = await h.queue([await h.pack('one')]);
  const blockers = (await h.status(result.id)).active;
  assert.deepEqual(new Set(blockers.map(row => row.reason)), new Set(['agent_busy', 'agent_maintenance', 'subagent_work', 'inbox_next_turn', 'inbox_next_step', 'job_running', 'job_stopping', 'question_pending', 'approval_pending']));
  assert.doesNotMatch(JSON.stringify(blockers), /private|global|command/);
  h.root.status = 'idle'; child.inbox.nextTurn.length = child.inbox.nextStep.length = 0; h.jobs.length = h.pending.length = 0;
  await until(() => h.status(result.id), value => value.active.some(row => row.reason === 'agent_maintenance') && value.active.some(row => row.reason === 'subagent_work'));
  assert.equal(h.calls.length, 0);
  maintenance.resolve(); external.resolve(false);
  assert.equal((await h.settled(result.id)).status, 'completed');
});

test('cancels queued work but not an admitted native install', async t => {
  const native = Promise.withResolvers();
  const h = await setup(t, { install: () => native.promise });
  const path = await h.pack('one');
  h.root.status = 'running';
  const one = await h.queue([path]);
  assert.equal((await h.current.execute({ action: 'cancel', id: one.id }, h.exec())).status, 'cancelled');
  assert.equal((await h.settled(one.id)).status, 'cancelled');
  h.root.inbox.nextTurn.length = 0;
  const two = await h.queue([path]);
  h.root.status = 'idle';
  await until(() => h.calls.length, Boolean);
  assert.equal((await h.current.execute({ action: 'cancel', id: two.id }, h.exec())).status, 'too_late');
  native.resolve({ changed: true, application: 'applied', target: 'one', stage: 'enable' });
  assert.equal((await h.settled(two.id)).status, 'completed');
});

test('transient work resets the quiet window; each package rechecks admission', async t => {
  const first = Promise.withResolvers();
  const h = await setup(t, { quiet: 70, install: (_, { expected }) => expected.name === 'one' ? first.promise : undefined });
  const batch = await h.queue([await h.pack('one'), await h.pack('two')]);
  await delay(40);
  h.root.status = 'running'; await h.emit('agent/status', { agent: h.root, status: 'running' });
  h.root.status = 'idle'; await h.emit('agent/status', { agent: h.root, status: 'idle' });
  await delay(40);
  assert.equal(h.calls.length, 0, 'brief work must restart the quiet window');
  const lateTree = Promise.withResolvers();
  h.hooks.beforeLedgerWrite = store => {
    if (store.batches[batch.id].status !== 'applying') return;
    delete h.hooks.beforeLedgerWrite;
    h.services.subagents = { waitForTreeWork: () => lateTree.promise };
  };
  await until(() => h.status(batch.id), b => b.active.some(row => row.reason === 'subagent_work'));
  assert.equal(h.calls.length, 0, 'unpublished tree work won after intent was written');
  lateTree.resolve(true);
  h.services.subagents.waitForTreeWork = async () => false;
  await until(() => h.calls.length, count => count === 1);
  const reserve = h.root.runMaintenance;
  h.root.runMaintenance = task => {
    h.root.runMaintenance = reserve;
    const hold = reserve(task);
    h.jobs.push({ id: 'job', status: 'running' });
    return hold;
  };
  first.resolve({ changed: true, application: 'applied', target: 'one', stage: 'enable' });
  await until(() => h.status(batch.id), b => b.items[0].status === 'applied' && b.active.some(row => row.reason === 'job_running'));
  assert.equal(h.calls.length, 1, 'a job appearing during reservation wins the final check');
  h.jobs.length = 0;
  assert.equal((await h.settled(batch.id)).status, 'completed');
});

test('timeout retains safe blocker identity and sends the result only to the original root', async t => {
  const h = await setup(t);
  const child = agent('child', { header: { origin: 'subagent', parentSession: h.root.id } });
  h.live.push(child); child.status = 'running';
  const batch = await h.queue([await h.pack('one')], { waitTimeoutMs: 35 }, h.current, child);
  const final = await h.settled(batch.id);
  assert.equal(final.status, 'timed_out');
  assert.deepEqual(final.blockers, [{ reason: 'agent_busy', sessionId: 'child' }]);
  assert.equal(final.items[0].status, 'timed_out');
  assert.equal(h.calls.length, 0);
  assert.equal(child.received.length, 0);
  assert.equal(h.root.received.length, 0);
  assert.deepEqual(final.report, { status: 'unavailable', reason: 'desktop_unavailable' });
  assert.deepEqual(h.flushed, []);
});

test('self reload waits out the old worker, recovers matching evidence, and never replays native installation', async t => {
  const native = Promise.withResolvers();
  const h = await setup(t, { install: () => native.promise, previous: [{ name: self, version: '1.0.0', installed: true, enabled: true }] });
  const batch = await h.queue([await h.pack(self, '2.0.0')], { enabled: false });
  await until(() => h.calls.length, Boolean);
  h.current.stop();
  const next = h.mount('2.0.0');
  h.bundles[0] = { name: self, version: '2.0.0', installed: true, enabled: true };
  assert.equal((await h.status(batch.id, next)).status, 'applying');
  native.resolve({ changed: true, application: 'applied', target: self, stage: 'enable' });
  const final = await h.settled(batch.id, next);
  assert.equal(final.status, 'completed');
  assert.equal(final.items[0].recovery, 'installed-and-running');
  assert.equal(h.calls.length, 1);
  assert.equal(h.root.received.length, 0);
  assert.ok(final.reportMessageId);
  assert.deepEqual(final.items[0].previous, { version: '1.0.0', installed: true, enabled: true });
  next.stop(); await next.settled();
  // Cold takeover has no in-process ChangeResult. The native manifest must
  // reference this request's staging path, not just the same name and version.
  const filename = join(h.dataDir, 'ledger.json');
  const ledger = JSON.parse(await readFile(filename, 'utf8'));
  const record = ledger.batches[batch.id];
  record.status = record.items[0].status = 'applying';
  delete record.items[0].result;
  delete record.items[0].recovery;
  h.services.pluginManager.waitForInstall = async () => null;
  await writeFile(filename, JSON.stringify(ledger));
  const cold = h.mount('2.0.0');
  assert.equal((await until(() => h.status(batch.id, cold), row => row.status !== 'applying')).status, 'completed');
  assert.equal(h.calls.length, 1);
  assert.equal(h.root.received.length, 0);
});

test('mixed hot and saved updates require one restart; cold inventory establishes activation without rewriting native results', async t => {
  const h = await setup(t, { install: (_, { expected }) => ({ changed: true, target: expected.name,
    application: expected.name === 'live' ? 'applied' : 'restart-required', stage: 'enable' }) });
  const batch = await h.queue([await h.pack('live'), await h.pack('cold')]);
  const saved = await h.settled(batch.id);
  assert.equal(saved.status, 'restart-required');
  h.bundles.push(...['live', 'cold'].map(name => ({ name, installed: true, enabled: true, version: '1.0.0', rows: [{ entryId: name, moduleName: name }] })));
  const entries = ['live', 'cold'].map(entryId => ({ entryId, moduleName: entryId, enabled: true, fiberPhase: entryId === 'cold' ? 'pending' : 'active' }));
  h.services.pluginManager.listPlugins = async () => entries;
  const pending = await h.status(batch.id);
  assert.equal(pending.status, 'restart-required');
  assert.deepEqual(pending.items.map(item => item.runtime.status), ['active', 'restart-required']);
  assert.equal(pending.restart.reason, 'desktop_unavailable');
  h.current.stop(); await h.current.settled();
  const next = h.mount('1.0.0', 'different-process');
  assert.equal((await h.status(batch.id, next)).status, 'needs_review');
  entries[1].fiberPhase = 'active';
  const verified = await h.status(batch.id, next);
  assert.equal(verified.status, 'completed');
  assert.equal(verified.installationStatus, 'restart-required');
  assert.equal(verified.restart.previousStatus, 'manual_required');
  assert.equal(verified.nextStep, undefined);
  assert.deepEqual(verified.items.map(item => item.runtime.status), ['active', 'active']);
  assert.equal(verified.items[1].result.application, 'restart-required');
  assert.equal(verified.items[1].recovery, 'installed-and-running');
  assert.equal(h.calls.length, 2);
  assert.equal(h.root.received.length, 0);
});

test('original version remains historical when a later release replaces it, or inventory cannot prove the loaded code', async t => {
  const h = await setup(t, { install: () => ({ changed: true, application: 'restart-required' }) });
  const { id } = await h.queue([await h.pack(self, '2.0.0')]);
  await h.settled(id); await h.current.settled();
  const file = join(h.dataDir, 'ledger.json');
  const original = await readFile(file, 'utf8');
  const entry = { entryId: 'main', moduleName: self };
  h.bundles.push({ name: self, installed: true, enabled: true, version: '2.0.0', rows: [entry] });
  h.services.pluginManager.listPlugins = async () => [{ ...entry, enabled: true, fiberPhase: 'active' }];
  assert.deepEqual((await h.status(id)).items[0].runtime, {
    installedVersion: '2.0.0', loadedVersion: '1.0.0', status: 'restart-required', enabled: true,
  });
  h.current.stop();
  const hmr = h.mount('2.0.0'); await hmr.settled();
  assert.equal((await h.status(id, hmr)).items[0].runtime.status, 'restart-required');
  hmr.stop();
  const cold = h.mount('3.0.0', 'new-process'); await cold.settled();
  assert.equal((await h.status(id, cold)).status, 'needs_review', 'wrong loaded version despite matching files');
  h.bundles[0].version = '3.0.0';
  const history = await h.status(id, cold);
  assert.equal(history.installationStatus, 'restart-required');
  assert.equal(history.items[0].version, '2.0.0');
  assert.deepEqual(history.items[0].runtime, {
    installedVersion: '3.0.0', loadedVersion: '3.0.0', status: 'unverified', enabled: true,
  });
  h.services.pluginManager.listBundles = async () => { throw new Error('private error'); };
  assert.deepEqual((await h.status(id, cold)).items[0].runtime, { loadedVersion: '3.0.0', status: 'unverified' });
  assert.equal(await readFile(file, 'utf8'), original);
  assert.equal(h.calls.length, 1);
});

test('legacy receipts written before startup are verifiable even with a 24-hour queue deadline, without authorizing quit', async t => {
  const h = await setup(t, { install: () => ({ application: 'restart-required', changed: true }) });
  const batch = await h.queue([await h.pack('old')], { waitTimeoutMs: 86_400_000 });
  await h.settled(batch.id); await h.current.settled(); h.current.stop();
  const file = join(h.dataDir, 'ledger.json');
  const store = JSON.parse(await readFile(file, 'utf8'));
  delete store.batches[batch.id].runId;
  await writeFile(file, JSON.stringify(store));
  const entry = { moduleName: 'old', entryId: 'row' };
  h.bundles.push({ name: 'old', installed: true, enabled: true, version: '1.0.0', rows: [entry] });
  h.services.pluginManager.listPlugins = async () => [{ ...entry, enabled: true, fiberPhase: 'active' }];
  const next = h.mount(); await next.settled();
  assert.equal((await h.status(batch.id, next)).status, 'restart-required');
  const past = new Date(performance.timeOrigin - 60_000);
  await utimes(file, past, past);
  assert.equal((await h.status(batch.id, next)).restart?.status, 'verified');
});

test('Desktop waits for a persisted receipt, resumed work, a clean composer and schedules; restart intent survives unload', async t => {
  const calls = [];
  let clear = false;
  const desktop = {
    async ready() { return clear; },
    async restart(check, signal, invoked) { if (await check()) { await invoked(); calls.push('quit'); } return 'requested'; },
  };
  const h = await setup(t, { desktop, install: (_, { expected }) => ({ changed: true, target: expected.name,
    application: expected.name === 'hot' ? 'applied' : 'restart-required', stage: 'enable' }) });
  h.providers.length = 0;
  let due = true, delivery = true;
  h.services.schedule = { async list({ offset }) {
    return { total: 2, items: [{ scheduledAt: new Date(Date.now() + (due ? 5_000 : 600_000)).toISOString(), executionActive: offset === 1 && delivery }] };
  } };
  const batch = await h.queue([await h.pack('hot'), await h.pack('one'), await h.pack('two')]);
  assert.equal((await h.settled(batch.id)).report.status, 'reported');
  assert.match(h.notices[0].text, /安全时重开一次/);
  assert.equal(h.notices[0].id, batch.id);
  const peer = agent('peer'); h.live.push(peer); peer.status = 'running';
  await delay(60); assert.deepEqual(calls, []);
  peer.status = 'idle'; peer.inbox.nextStep.push(trigger); h.archived.push(peer.id);
  await delay(60); assert.deepEqual(calls, []);
  peer.inbox.nextStep.length = 0;
  await delay(60); assert.deepEqual(calls, []);
  due = false; clear = true;
  await delay(80); assert.deepEqual(calls, []);
  clear = false; delivery = false;
  await delay(60); assert.deepEqual(calls, []);
  h.jobs.push({ id: 'job', status: 'running' });
  clear = true;
  await delay(80); assert.deepEqual(calls, []);
  h.jobs.length = 0;
  await h.emit('plugin-manager/operation', { id: 'native', phase: 'started' });
  await h.emit('plugin-manager/operation', { id: 'native', phase: 'unknown' });
  await delay(80); assert.deepEqual(calls, []);
  h.services.terminalController = { list: () => [{ state: 'running' }] };
  await h.emit('plugin-manager/operation', { id: 'native', phase: 'settled' });
  await delay(80); assert.deepEqual(calls, []);
  h.services.terminalController = { list: () => [] };
  await until(() => calls.length, n => n === 1);
  await h.current.settled();
  assert.equal((await h.status(batch.id)).restart.status, 'requested');
  h.current.stop(); const next = h.mount(); await next.settled();
  assert.deepEqual(calls, ['quit']);
  assert.equal(h.root.received.length, 0);
  assert.equal(h.notices.length, 1);
});

async function restartPeer(t, { restart, ready = async () => true, native = false, scheduled = false, flush } = {}) {
  const h = await setup(t, { quiet: 12, desktop: { ready, restart }, flush,
    previous: [{ name: 'cold', enabled: true, installed: true, version: '0.5.0' }],
    install: () => ({ application: 'restart-required', changed: true }) });
  const peer = agent('busy', { header: { createdAt: 12345, cwd: h.dir } });
  const abort = new AbortController();
  peer.log[0].data = { turn: 1 };
  peer.log[1] = { type: 'user/message', surfaceOp: 'append', data: { ...trigger, source: scheduled ? { kind: 'schedule' } : { kind: 'user', rpcId: 'owner' } } };
  peer.model = { current: () => ({ provider: 'ordinary', model: 'demo' }) };
  peer.cancel = (cause, opts) => {
    assert.equal(opts.keepInbox, true);
    if (abort.signal.aborted) return;
    abort.abort(cause);
    peer.log.push({ type: 'turn/end', data: { turn: 1, reason: { kind: 'aborted', reason: cause } } });
    peer.status = 'idle';
  };
  h.services.sessionController = { resolveAgent: async () => ({ agent: peer }) };
  h.services.workspaceRegistry.list = () => [{ id: 'ws', sessionIds: [peer.id] }];
  const delivery = { id: 'task', status: 'active', scheduledAt: new Date(Date.now() + 600_000).toISOString(),
    updatedAt: new Date().toISOString(), target: { kind: 'session', sessionId: peer.id },
    lastDelivery: { targetSessionId: peer.id, messageId: trigger.id }, get executionActive() { return peer.status === 'running'; } };
  h.services.schedule = { list: async () => ({ total: scheduled ? 1 : 0, items: scheduled ? [delivery] : [] }) };
  let batch;
  if (!native) {
    batch = await h.queue([await h.pack('cold')], { waitTimeoutMs: 4500 });
    await h.settled(batch.id);
  } else await h.current.settled();
  h.live.push(peer); peer.status = 'running';
  if (native) {
    h.bundles[0].version = '1.0.0';
    await h.emit('plugin-manager/operation', { id: randomUUID(), phase: 'settled', reason: 'install', target: 'cold',
      version: '1.0.0', application: 'restart-required', changed: true });
  }
  return { h, peer, batch, abort, delivery };
}

test('Desktop parks only clean steps, confirms actual Invoke and resumes once after cancellation', async t => {
  let clean = false;
  const stages = [];
  const { h, peer, batch, abort } = await restartPeer(t, { ready: async () => clean,
    async restart(check, signal, invoked) {
      assert.equal(peer.status, 'idle'); assert.ok(h.flushed.includes(peer.id));
      assert.equal(await check(), true);
      stages.push((await h.status(batch.id)).restart.status);
      await invoked(); stages.push((await h.status(batch.id)).restart.status);
      return 'cancelled';
    } });
  await h.waitForWorker();
  await h.step(peer, abort.signal); // an unfinished draft releases the original step
  assert.equal(peer.status, 'running'); clean = true;
  await h.waitForWorker();
  await assert.rejects(h.step(peer, abort.signal), reason => reason.kind === 'hook');
  await h.current.settled();
  assert.deepEqual(stages, ['starting', 'requested']);
  const saved = await h.status(batch.id);
  assert.equal(saved.restart.status, 'cancelled');
  assert.deepEqual(saved.continuation, { persisted: 1, needsReview: 0 });
  assert.equal(peer.received.length, 1);
  assert.equal(peer.received[0].source.kind, 'plugin:harness-restart');
  assert.doesNotMatch(await readFile(join(h.dataDir, 'ledger.json'), 'utf8'), /private prompt/);
  h.current.stop(); await h.mount().settled(); assert.equal(peer.received.length, 1);
});

test('market restart uses the committed schedule delivery, does not manufacture a reminder and releases after helper failure', async t => {
  const { h, peer, abort, delivery } = await restartPeer(t, { scheduled: true, native: true, restart: async () => 'helper_failed' });
  await h.waitForWorker();
  await assert.rejects(h.step(peer, abort.signal), reason => reason.kind === 'hook');
  await until(() => peer.received.length, n => n === 1);
  assert.equal(delivery.lastDelivery.messageId, trigger.id);
  assert.equal(peer.received[0].source.kind, 'plugin:harness-restart');
  assert.notEqual(peer.received[0].id, trigger.id);
});

test('a steering claim, a manual stop, a new turn or archival wins over a restart continuation', async t => {
  for (const action of ['claimed', 'stop', 'turn', 'archive']) {
    let attempts = 0;
    const { h, peer, batch, abort } = await restartPeer(t, { async restart() {
      attempts++;
      if (action === 'turn') peer.log.push({ type: 'turn/start', data: { turn: 2 } });
      if (action === 'archive') h.archived.push(peer.id);
      return 'cancelled';
    } });
    await h.waitForWorker();
    if (action === 'claimed') {
      peer.log.push({ type: 'step/end', data: { turn: 1, step: 1 } },
        { type: 'agent/inbox/spliced', data: { target: 'next-step', removedCount: 1, inserted: [] } });
      await h.lookup().resolve({ agent: peer, signal: abort.signal });
      assert.equal(peer.status, 'running');
      await h.current.execute({ action: 'cancel', id: batch.id }, h.exec());
    } else {
      const check = assert.rejects(h.step(peer, abort.signal), reason => reason.kind === (action === 'stop' ? 'user' : 'hook'));
      if (action === 'stop') {
        peer.cancel({ kind: 'user' }, { keepInbox: true });
        await h.current.execute({ action: 'cancel', id: batch.id }, h.exec());
      }
      await check;
    }
    await h.current.settled();
    assert.equal(attempts, ['claimed', 'stop'].includes(action) ? 0 : 1);
    assert.equal(peer.received.length, 0);
  }
});

test('Desktop rechecks provenance, late input, schedule identity and durability before stopping or resuming', async t => {
  for (const action of ['foreign', 'collaboration', 'inbox', 'preflush', 'postflush', 'due', 'revision', 'late', 'ambiguous', 'resolve_failed']) {
    let calls = 0;
    const scheduled = ['due', 'revision'].includes(action);
    const { h, peer, batch, abort, delivery } = await restartPeer(t, { scheduled,
      async restart(check) {
        calls++;
        if (action === 'revision') delivery.updatedAt = new Date(Date.now() + 1_000).toISOString();
        if (action === 'late') peer.inbox.nextTurn.push(trigger);
        if (action === 'ambiguous') {
          peer.followup = message => { peer.received.push(message); throw new Error('lost acknowledgement'); };
        }
        if (action === 'resolve_failed') {
          h.live.splice(h.live.indexOf(peer), 1);
          h.services.sessionController.resolveAgent = async () => ({ error: new Error('cold session unavailable') });
        }
        return await check() ? 'requested' : 'interrupted';
      } });
    await h.waitForWorker();
    if (action === 'collaboration') peer.log[1].data.source.rpcId = 'local-op:approval_from_peer';
    if (action === 'foreign') peer.log[1].data.source.principal = { kind: 'remote' };
    if (action === 'inbox') h.hooks.beforeLedgerWrite = store => {
      if (store.checkpoint && !peer.inbox.nextTurn.length) peer.inbox.nextTurn.push(trigger);
    };
    if (action === 'due') delivery.scheduledAt = new Date(Date.now() - 1000).toISOString();
    if (action.endsWith('flush')) h.services.sessions.flush = async session => session !== peer.session
      || (action === 'postflush' && peer.status === 'running');
    if (['foreign', 'collaboration', 'inbox', 'preflush', 'due'].includes(action)) {
      await h.step(peer, abort.signal);
      assert.equal(abort.signal.aborted, false);
      if (['foreign', 'collaboration', 'due'].includes(action)) await h.current.execute({ action: 'cancel', id: batch.id }, h.exec());
    } else await assert.rejects(h.step(peer, abort.signal), reason => reason.kind === 'hook');
    await h.current.settled();
    if (action === 'inbox' || action === 'late') assert.deepEqual(peer.inbox.nextTurn, [trigger]);
    const { restart } = await h.status(batch.id);
    if (['revision', 'late', 'resolve_failed'].includes(action)) assert.equal(restart.status, 'interrupted', action);
    if (action === 'ambiguous') assert.equal(restart.status, 'helper_failed');
    if (action.endsWith('flush')) assert.equal(restart.status, 'unconfirmed');
    assert.equal(calls, ['revision', 'late', 'ambiguous', 'resolve_failed'].includes(action) ? 1 : 0, action);
    const { checkpoint, batches } = JSON.parse(await readFile(join(h.dataDir, 'ledger.json'), 'utf8'));
    assert.equal(checkpoint, undefined, action);
    if (['postflush', 'ambiguous', 'resolve_failed'].includes(action)) assert.equal(batches[batch.id].continuation.needsReview, 1, action);
    h.current.stop(); await h.mount('1.0.0', 'next').settled();
    assert.equal(peer.received.length, ['postflush', 'ambiguous'].includes(action) ? 1 : 0, action);
  }
});

test('Desktop releases a changed boundary, lets idle propagate, and hands off across a remount exactly once', async t => {
  let attempts = 0, next;
  const { h, peer, abort, batch } = await restartPeer(t, { async restart(check, signal, invoked) {
    attempts++;
    assert.equal(await check(), true);
    await invoked();
    h.current.stop();
    next = h.mount();
    return 'interrupted';
  } });
  await h.waitForWorker();
  const changed = h.step(peer, abort.signal);
  // This is not a clean step any more, even though there is no input pending.
  peer.log.push({ type: 'model/selection', data: {} });
  await changed;
  assert.equal((await h.status(batch.id)).restart.status, 'waiting');
  assert.equal(peer.status, 'running');
  await h.waitForWorker();
  await assert.rejects(h.step(peer, abort.signal), reason => reason.kind === 'hook');
  await h.current.settled();
  assert.equal(attempts, 1);
  await next.settled();
  assert.equal((await h.status(batch.id, next)).restart.status, 'requested');
  assert.equal(peer.received.length, 1);
  next.stop(); await h.mount('1.0.0', 'new-process').settled();
  assert.equal(attempts, 1); assert.equal(peer.received.length, 1);
});

test('Desktop does not exit for hot, failed, unconfirmed or cancelled restarts', async t => {
  let attempts = 0;
  const probes = [];
  const desktop = { preflight: async (_signal, force) => { probes.push(force); return true; },
    ready: async () => false, restart: async () => { attempts++; } };
  const h = await setup(t, { desktop, install: (_, { expected }) => ({ changed: expected.name !== 'same', target: expected.name,
    application: expected.name === 'hot' ? 'applied' : expected.name === 'bad' ? 'failed' : 'restart-required', stage: 'enable' }) });
  h.services.schedule = { async list() { return { items: [], total: 0 }; } };
  for (const items of [['hot'], ['same'], ['bad', 'cold'], ['cold']]) {
    const paths = [];
    for (const name of items) paths.push(await h.pack(name));
    const batch = await h.queue(paths);
    const final = await h.settled(batch.id); h.root.inbox.nextTurn.length = 0;
    if (items[0] === 'cold') {
      assert.equal(final.restart.status, 'waiting');
      assert.equal((await h.current.execute({ action: 'cancel', id: batch.id }, h.exec())).status, 'restart_cancelled');
    } else assert.equal(final.restart, undefined);
    await h.current.settled();
  }
  assert.equal(attempts, 0);
  assert.deepEqual(probes, [false]);
});

test('legacy self-upgrade passes its exact live result across HMR but old saved records never authorize an exit', async t => {
  const native = Promise.withResolvers();
  let attempts = 0;
  const h = await setup(t, { desktop: { ready: async () => true, async restart(check) {
    if (await check()) attempts++; return 'requested';
  } }, install: () => native.promise, previous: [{ name: self, enabled: true, installed: true, version: '1.0.0' }] });
  h.services.schedule = { list: async () => ({ total: 0 }) };
  const batch = await h.queue([await h.pack(self, '2.0.0')]);
  await until(() => h.calls.length, Boolean);
  h.current.stop();
  const filename = join(h.dataDir, 'ledger.json');
  const old = JSON.parse(await readFile(filename, 'utf8'));
  delete old.batches[batch.id].runId;
  await writeFile(filename, JSON.stringify(old));
  const next = h.mount('2.0.0');
  native.resolve({ changed: true, application: 'restart-required', bundle: self, version: '2.0.0', stage: 'enable' });
  assert.equal((await h.settled(batch.id, next)).status, 'restart-required');
  await next.settled(); next.stop();
  assert.equal(attempts, 1);
  const cold = h.mount('2.0.0', 'another-process'); await cold.settled();
  assert.equal((await h.status(batch.id, cold)).status, 'needs_review');
  assert.equal(attempts, 1);
});

test('a queued install observed through the native manager never gets a second restart path', async t => {
  let attempts = 0;
  const h = await setup(t, { previous: [{ name: 'cold', installed: true, enabled: true, version: '0.1.0' }],
    desktop: { ready: async () => true, restart: async () => { attempts++; return 'requested'; } },
    async install(_, { expected }) {
      h.bundles[0].version = expected.version;
      await h.emit('plugin-manager/operation', { id: randomUUID(), phase: 'settled', reason: 'install', target: expected.name,
        version: expected.version, application: 'restart-required', changed: true });
      return { application: 'restart-required', changed: true };
    } });
  h.services.schedule = { list: async () => ({ total: 0 }) };
  const batch = await h.queue([await h.pack('cold')]);
  await h.settled(batch.id);
  await h.current.execute({ action: 'cancel', id: batch.id }, h.exec());
  await h.current.settled(); await delay(100);
  assert.equal(attempts, 0);
});

test('native manager and market updates share an idle restart, never on a new install or an override', async t => {
  let approvals = 0;
  const previous = ['cold', 'hot', 'second'].map(name => ({ name, installed: true, enabled: true, version: '1.0.0' }));
  const h = await setup(t, { previous, desktop: { ready: async () => true, async restart(check, signal, invoked) {
    if (await check()) { await invoked(); approvals++; }
    return 'requested';
  } } });
  h.services.schedule = { list: async () => ({ total: 0 }) };
  await h.current.settled();
  const updated = async (name, application, version = '2.0.0') => {
    const op = { id: randomUUID(), reason: 'install', target: name, version };
    await h.emit('plugin-manager/operation', { ...op, phase: 'started', stage: 'install' });
    const bundle = h.bundles.find(b => b.name === name);
    if (bundle) bundle.version = version;
    else h.bundles.push({ name, version, installed: true, enabled: true });
    await h.emit('plugin-manager/operation', { ...op, phase: 'settled', stage: 'enable', application, changed: true });
  };
  await updated('new', 'restart-required'); await updated('hot', 'applied');
  await updated('second', 'overridden');
  await delay(100); assert.equal(approvals, 0);
  h.root.status = 'running';
  await updated('hot', 'restart-required', '3.0.0');
  await updated('hot', 'applied', '4.0.0');
  h.root.status = 'idle';
  await delay(120); assert.equal(approvals, 0, 'a later hot update supersedes the saved version');
  h.root.status = 'running';
  await updated('cold', 'restart-required'); await updated('second', 'restart-required', '3.0.0');
  await delay(80); assert.equal(approvals, 0);
  h.root.status = 'idle';
  await until(() => approvals, value => value === 1);
  await delay(90);
  assert.equal(approvals, 1);
  assert.equal(h.calls.length, 0);
  assert.equal(h.root.received.length, 0);
});

test('Desktop never quits for an unacknowledged notice or a failed durability barrier', async t => {
  for (const acknowledged of [false, true]) {
    const ready = [];
    const h = await setup(t, { desktop: { async notify() { return acknowledged; }, async ready() { ready.push(true); return true; }, restart: assert.fail },
      flush: () => false, install: () => ({ application: 'restart-required', changed: true }) });
    h.services.schedule = { list: async () => ({ total: 0 }) };
    // This exercises failed durability, not queue expiry. On Windows the
    // atomic journal plus two quiet periods can itself exceed 2.5 seconds.
    const batch = await h.queue([await h.pack('safe')], { waitTimeoutMs: 10_000 });
    const final = await h.settled(batch.id);
    await h.current.settled();
    assert.equal((await h.status(batch.id)).restart.status, 'unconfirmed');
    assert.deepEqual(h.flushed, acknowledged ? ['root'] : []);
    assert.equal(ready.length > 0, acknowledged);
    assert.deepEqual(final.report, acknowledged ? { status: 'reported' } : { status: 'unavailable', reason: 'notice_unconfirmed' });
    assert.deepEqual(h.root.inbox.nextTurn, []);
  }
});

test('Desktop declines a late job after saving the intent, and never retries an interrupted quit', async t => {
  let attempts = 0;
  const h = await setup(t, { desktop: { ready: async () => true, async restart(check) {
    attempts++;
    h.jobs.push({ id: 'late', status: 'running' });
    return await check() ? 'requested' : 'interrupted';
  } }, install: () => ({ application: 'restart-required', changed: true }) });
  h.services.schedule = { list: async () => ({ total: 0 }) };
  const batch = await h.queue([await h.pack('late')]);
  await h.settled(batch.id);
  await h.current.settled();
  assert.equal((await h.status(batch.id)).restart.status, 'interrupted');
  h.jobs.length = 0; h.current.stop(); await h.mount().settled();
  assert.equal(attempts, 1);
});

test('already-installed and restart-required stay native outcomes; missing recovery evidence requires review', async t => {
  const native = Promise.withResolvers();
  const h = await setup(t, { install: (_, { expected }) => expected.name === 'old'
    ? { changed: false, application: 'failed', stage: 'install', target: 'old', error: { code: 'already-installed' } }
    : expected.name === 'restart'
      ? { changed: true, application: 'restart-required', stage: 'enable', target: 'restart', restartReason: 'package-moved' } : native.promise });
  const batch = await h.queue([await h.pack('old'), await h.pack('restart'), await h.pack(self, '2.0.0')]);
  await until(() => h.status(batch.id), b => b.items[2].status === 'applying');
  const before = await h.status(batch.id);
  assert.equal(before.items[0].result.error.code, 'already-installed');
  assert.equal(before.items[1].result.restartReason, 'package-moved');
  h.current.stop();
  h.bundles.push({ name: self, version: '2.0.0', installed: true, enabled: true });
  const next = h.mount('1.0.0');
  native.resolve({ changed: true, application: 'applied', stage: 'enable', target: self });
  assert.equal((await h.settled(batch.id, next)).status, 'needs_review');
  assert.equal(h.calls.length, 3);
});

test('a legacy model receipt cannot authorize quit during remount', async t => {
  const h = await setup(t, { install: () => ({ application: 'restart-required', changed: true }),
    desktop: { notify: assert.fail, ready: assert.fail, restart: assert.fail } });
  h.root.status = 'running';
  const batch = await h.queue([await h.pack('old')]);
  h.current.stop(); await h.current.settled();
  const ledger = join(h.dataDir, 'ledger.json');
  const store = JSON.parse(await readFile(ledger, 'utf8'));
  const row = store.batches[batch.id];
  row.status = row.items[0].status = 'restart-required';
  row.items[0].result = { application: 'restart-required', changed: true };
  row.restart = { status: 'waiting' };
  row.report = { status: 'reported' };
  await writeFile(ledger, JSON.stringify(store));
  h.root.status = 'idle';
  const next = h.mount(); await next.settled();
  assert.equal((await h.status(batch.id, next)).restart.status, 'unconfirmed');
  assert.equal(h.root.received.length, 0);
});

test('activationIssues projects and deduplicates multiline import errors without leaking native diagnostics', async t => {
  const issue = "dsh-market (dshmarket): failed to import: Error: ENOENT: no such file or directory, open 'C:\\private\\bundle.js'";
  const warnings = ['free-form warning', `private warning header\r\n${issue}\r\n    at privateStack (secret.js:1:2)`];
  const error = { code: 'operation-error', diagnostic: `private error header\nsecond line\n${issue}\n    at privateStack (secret.js:1:2)` };
  const h = await setup(t, { desktop: {}, install: (_, { expected }) => ({
    application: 'failed', ...({ warning: { warnings }, diagnostic: { error }, both: { warnings, error },
      freeform: { warnings: ['free-form warning'], error: { code: 'operation-error', diagnostic: 'private error header' } },
    })[expected.name],
  }) });
  const paths = [];
  for (const name of ['warning', 'diagnostic', 'both', 'freeform']) paths.push(await h.pack(name));
  const { id } = await h.queue(paths);
  const result = await h.settled(id);
  for (const item of result.items.slice(0, 3)) {
    assert.deepEqual(item.result.activationIssues, [{ entry: 'dsh-market', reason: 'import_missing' }], item.name);
  }
  assert.equal(result.items[3].result.activationIssues, undefined);
  assert.equal(result.items[2].result.warningCount, 2);
  assert.deepEqual(result.items[2].result.error, { code: 'operation-error' });
  assert.equal(h.notices.length, 1);
  assert.doesNotMatch(JSON.stringify([result, h.notices]), /private|secret\.js|free-form|second line|dshmarket|failed to import|ENOENT/);
  const stored = JSON.parse(await readFile(join(h.dataDir, 'ledger.json'), 'utf8')).batches[id].items[2].result;
  assert.deepEqual(stored.warnings, warnings);
  assert.deepEqual(stored.error, error);
});

test('missing or isolated policy denies queue; foreign status/cancel see no batch or native logs', async t => {
  const h = await setup(t, { install: () => ({ changed: false, application: 'failed', stage: 'install', target: 'private-target',
    error: { code: 'operation-error', diagnostic: 'private-diagnostic' },
    packageResult: { exitCode: 1, output: 'private-output', logPath: 'private-log-path' } }) });
  const path = await h.pack('one');
  h.root.ctx = { get: () => undefined }; // Do not fall back across Cordis isolation.
  await assert.rejects(h.queue([path]), /approval is unavailable/);
  assert.equal((await h.status()).status, 'not_found');
  delete h.root.ctx;
  const other = agent('unrelated'); h.live.push(other);
  const child = agent('child', { header: { origin: 'subagent', parentSession: h.root.id } }); h.live.push(child);
  h.root.status = other.status = 'running';
  const batch = await h.queue([path], undefined, h.current, child);
  const cancel = agent => h.current.execute({ action: 'cancel', id: batch.id }, h.exec(agent));
  assert.deepEqual(await h.status(undefined, h.current, other), { status: 'not_found' });
  assert.deepEqual(await h.status(batch.id, h.current, other), { id: batch.id, status: 'not_found' });
  assert.equal((await cancel(other)).status, 'not_found');
  assert.equal((await cancel(child)).status, 'not_found');
  assert.equal((await h.status(batch.id, h.current, child)).status, 'queued');
  assert.doesNotMatch(JSON.stringify(await h.status(batch.id)), /unrelated/);
  h.root.status = other.status = 'idle';
  const final = await h.settled(batch.id);
  assert.deepEqual(final.items[0].result, { changed: false, application: 'failed', stage: 'install', error: { code: 'operation-error' }, packageResult: { exitCode: 1 } });
  const stored = JSON.parse(await readFile(join(h.dataDir, 'ledger.json'), 'utf8'));
  assert.equal(stored.batches[batch.id].items[0].result.packageResult.output, 'private-output');
});

test('a worker awaiting the cross-process lease cannot pause a running peer', async t => {
  const h = await setup(t);
  const peer = agent('peer');
  peer.status = 'running';
  h.live.push(peer);
  const key = join(h.dataDir, 'worker');
  h.locks.add(key);
  let batch;
  try {
    batch = await h.queue([await h.pack('one')]);
    await until(() => h.hooks.contended, Boolean);
    assert.equal(h.lookup(), h.registry);
    assert.equal(h.watching(), false);
    assert.equal((await h.step(peer)).agent, peer);
    assert.equal(h.calls.length, 0);
  } finally { h.locks.delete(key); }
  await h.waitForWorker();
  const next = h.step(peer);
  assert.equal((await h.settled(batch.id)).status, 'completed');
  assert.equal((await next).agent, peer);
});

test('peer steps wait through the batch, retain input and survive self replacement until native settlement', async t => {
  const installs = [Promise.withResolvers(), Promise.withResolvers()];
  const h = await setup(t, { install: () => installs[h.calls.length - 1].promise,
    previous: [{ name: self, version: '1.0.0', installed: true, enabled: true }] });
  const peer = agent('peer');
  peer.status = 'running';
  h.live.push(peer);
  const batch = await h.queue([await h.pack(self, '2.0.0'), await h.pack('other')]);
  await h.waitForWorker();
  assert.equal(h.lookup({ fiber: { provisions: new Set() } }), h.registry, 'other service readers are untouched');
  const first = { agent: peer, signal: new AbortController().signal };
  assert.equal(await h.lookup().resolve(first), first, 'first selection is never paused');
  let resumed = 0;
  const step = h.step(peer).then(input => { resumed++; return input; });
  peer.inbox.nextTurn.push(trigger);
  try {
    await until(() => h.calls.length || resumed, Boolean);
    assert.equal(resumed, 0);
    assert.equal(h.calls.length, 1);
    assert.equal((await h.status(batch.id)).active.length, 0);
    installs[0].resolve({ application: 'applied', stage: 'enable', changed: true });
    await until(() => h.calls.length, count => count === 2);
    h.current.stop();
    h.bundles[0].version = '2.0.0';
    const replacement = h.mount('2.0.0');
    await h.status(batch.id, replacement);
    assert.equal(resumed, 0, 'a self-reload must not release a parked step mid-install');
    installs[1].resolve({ application: 'applied', stage: 'enable', changed: true });
    assert.equal((await step).agent, peer);
    assert.equal(resumed, 1);
    assert.equal(h.lookup(), h.registry);
    assert.equal((await h.settled(batch.id, replacement)).status, 'completed');
    assert.deepEqual(peer.inbox.nextTurn, [trigger]);
    assert.equal(peer.received.length, 0);
  } finally { for (const i of installs) i.resolve({ application: 'failed' }); }
});

test('cancel, failed install and turn abort each free only their own cooperative wait', async t => {
  const h = await setup(t, { quiet: 60, install: () => ({ application: 'failed', stage: 'install' }) });
  const peer = agent('peer');
  const path = await h.pack('one');
  h.live.push(peer);
  for (const action of ['cancel', 'abort', 'failed']) {
    peer.status = 'running';
    const batch = await h.queue([path]);
    await h.waitForWorker();
    const turn = new AbortController();
    const waiting = h.step(peer, turn.signal);
    await until(() => h.status(batch.id), row => !row.active.length);
    if (action === 'abort') {
      turn.abort();
      await assert.rejects(waiting, { name: 'AbortError' });
      peer.status = 'idle';
    }
    if (action !== 'failed') assert.equal((await h.current.execute({ action: 'cancel', id: batch.id }, h.exec())).status, 'cancelled');
    assert.equal((await h.settled(batch.id)).status, action === 'failed' ? 'failed' : 'cancelled');
    if (action !== 'abort') assert.equal((await waiting).agent, peer);
    assert.equal(h.watching(), false);
    h.root.inbox.nextTurn.length = 0;
  }
  assert.equal(h.calls.length, 1);
});

test('without a supported selection API, an active Agent must reach natural idle', async t => {
  const h = await setup(t);
  h.services.tools = { execute: assert.fail };
  h.root.status = 'running';
  const batch = await h.queue([await h.pack('one')]);
  await until(() => h.locks.has(join(h.dataDir, 'worker')), Boolean);
  assert.equal((await h.step(h.root)).agent, h.root);
  await delay(50);
  assert.equal(h.watching(), false);
  assert.equal(h.calls.length, 0);
  h.root.status = 'idle';
  assert.equal((await h.settled(batch.id)).status, 'completed');
  assert.equal(h.calls.length, 1);
});

test('a long-running initiator can yield after the queue tool and resume in the same turn', async t => {
  const h = await setup(t, { quiet: 25 });
  h.root.status = 'running';
  const batch = await h.queue([await h.pack('one'), await h.pack('two')], { waitTimeoutMs: 2000 });
  await h.waitForWorker();
  assert.equal(h.calls.length, 0);
  h.root.inbox.nextTurn.push(trigger);
  assert.equal((await h.step(h.root)).agent, h.root);
  assert.equal(h.calls.length, 2);
  assert.deepEqual(h.root.inbox.nextTurn, [trigger]);
  assert.equal((await h.settled(batch.id)).status, 'completed');
  assert.equal(h.root.status, 'running');
  assert.equal(h.watching(), false);
});

test('child work, jobs and interactive input keep the dependent root progressing', async t => {
  const h = await setup(t, { quiet: 60 });
  const peer = agent('peer');
  const child = agent('child', { header: { origin: 'subagent', parentSession: peer.id } });
  peer.status = child.status = 'running';
  h.live.push(peer, child);
  const batch = await h.queue([await h.pack('one')]);
  for (const target of [child, peer]) assert.equal((await h.step(target)).agent, target);
  child.status = 'idle';
  await h.waitForWorker();
  const parked = h.step(peer);
  await until(() => h.status(batch.id), row => !row.active.length);
  h.jobs.push({ id: 'busy', status: 'running', owner: peer.id });
  await until(h.watching, watching => !watching);
  assert.equal((await parked).agent, peer);
  assert.equal((await h.step(peer)).agent, peer);
  h.pending.push({ event: 'approval/request' });
  h.jobs.length = 0;
  assert.equal((await h.step(peer)).agent, peer);
  h.pending.length = 0;
  peer.status = 'idle';
  assert.equal((await h.settled(batch.id)).status, 'completed');
});

test('a child or job releases only its own root; a parked independent peer waits for the actual install', async t => {
  const h = await setup(t, { quiet: 60 });
  const owner = agent('owner'), independent = agent('independent');
  const child = agent('nested', { header: { origin: 'subagent', parentSession: owner.id } });
  owner.status = independent.status = child.status = 'running';
  h.live.push(owner, independent, child);
  const batch = await h.queue([await h.pack('one')], { waitTimeoutMs: 3000 });
  await h.waitForWorker();
  let resumed = false;
  const waiting = h.step(independent).then(() => { resumed = true; });
  assert.equal((await h.step(child)).agent, child);
  assert.equal((await h.step(owner)).agent, owner);
  // The worker samples independently. Start a new model step until the owner
  // reaches its first eligible boundary after its child has finished.
  child.status = 'idle';
  let work;
  await until(async () => {
    work ??= h.step(owner).then(result => { work = undefined; return result; });
    return (await h.status(batch.id)).active.length;
  }, count => count === 0);
  h.jobs.push({ id: 'nested-job', owner: child.id, status: 'running' });
  assert.equal((await work).agent, owner);
  assert.equal(resumed, false);
  assert.equal(h.calls.length, 0);
  h.jobs.length = 0;
  owner.status = 'idle';
  assert.equal((await h.settled(batch.id)).status, 'completed');
  await waiting;
  assert.equal(h.calls.length, 1);
  assert.equal(resumed, true);
});

test('external work retains its root after its direct creator exits; an unrelated root stays parked', async t => {
  const h = await setup(t);
  const creator = agent('creator', { header: { origin: 'subagent', parentSession: h.root.id } });
  const independent = agent('independent');
  h.root.status = independent.status = 'running';
  h.live.push(independent, creator);
  const info = { local: false, runId: 'outside', parentSessionId: creator.id, id: 'remote' };
  await h.emit('subagent/start', info);
  h.live.pop();
  await h.emit('agent/disposed', { agent: creator });
  const batch = await h.queue([await h.pack('one')]);
  await h.waitForWorker();
  let resumed = false;
  const waiting = h.step(independent).then(() => { resumed = true; });
  assert.equal((await h.step(h.root)).agent, h.root);
  const active = (await h.status(batch.id)).active;
  assert.ok(active.some(row => row.reason === 'subagent_work'));
  assert.ok(!JSON.stringify(active).includes('independent'));
  assert.equal(resumed, false);
  assert.equal(h.calls.length, 0);
  h.root.status = 'idle';
  await h.emit('subagent/end', info);
  assert.equal((await h.settled(batch.id)).status, 'completed');
  await waiting;
  assert.equal(h.calls.length, 1);
});

test('external work of unknown ownership releases all parked steps but still prevents installation', async t => {
  const h = await setup(t);
  h.root.status = 'running';
  const batch = await h.queue([await h.pack('one')]);
  await h.waitForWorker();
  const parked = h.step(h.root);
  const info = { local: false, runId: 'unknown', parentSessionId: 'missing', id: h.root.id };
  await h.emit('subagent/start', info);
  assert.equal((await parked).agent, h.root);
  assert.equal(h.watching(), false);
  h.root.status = 'idle';
  assert.equal(h.calls.length, 0);
  assert.ok((await h.status(batch.id)).active.some(row => row.reason === 'subagent_work'));
  await h.emit('subagent/end', info);
  assert.equal((await h.settled(batch.id)).status, 'completed');
});

test('a stopped question projection cannot certify idleness using stale data', async t => {
  const h = await setup(t);
  let stopped = true;
  h.services.sessionProjections = { getProjections: () => ({ values: { userQuestions: { active: [] } },
    meta: { userQuestions: { registered: true, error: stopped } }, ...(stopped ? { error: undefined } : {}) }) };
  const batch = await h.queue([await h.pack('one')]);
  assert.ok((await h.status(batch.id)).active.some(row => row.reason === 'question_check_failed'));
  assert.equal(h.calls.length, 0);
  stopped = false;
  assert.equal((await h.settled(batch.id)).status, 'completed');
});

test('two peers stop independently and are both released at the batch deadline if a third stays busy', async t => {
  const h = await setup(t);
  const peers = [agent('one'), agent('two'), agent('slow')];
  for (const peer of peers) peer.status = 'running';
  h.live.push(...peers);
  const batch = await h.queue([await h.pack('one')], { waitTimeoutMs: 350 });
  await h.waitForWorker();
  const resumed = [];
  const waiting = peers.slice(0, 2).map(peer => h.step(peer).then(() => resumed.push(peer.id)));
  await until(() => h.status(batch.id), row => row.active.some(item => item.reason === 'agent_busy'));
  assert.deepEqual(resumed, []);
  assert.equal((await h.settled(batch.id)).status, 'timed_out');
  await Promise.all(waiting);
  assert.deepEqual(resumed.sort(), ['one', 'two']);
  assert.equal(h.watching(), false);
  assert.equal(h.calls.length, 0);
});

test('native timeout releases maintenance but holds the lease until settlement', async t => {
  const native = Promise.withResolvers();
  const h = await setup(t, { installWaitMs: 40, install: () => native.promise });
  const cancels = [];
  h.services.pluginManager.cancelInstall = id => { cancels.push(id); return { status: 'too-late' }; };
  const path = await h.pack('one');
  const peer = agent('peer');
  peer.status = 'running';
  h.live.push(peer);
  const batch = await h.queue([path, await h.pack('two')]);
  await h.waitForWorker();
  const step = h.step(peer);
  try {
    const timed = await until(() => h.status(batch.id), row => row.status === 'needs_review');
    assert.equal((await step).agent, peer);
    assert.equal(timed.items[0].inFlight, true);
    assert.equal(timed.items[1].status, 'not_started');
    assert.equal(h.root.received.length, 0);
    assert.deepEqual(cancels, [timed.items[0].requestId]);
    await h.root.runMaintenance(async () => {});
    await assert.rejects(h.queue([path]), /already active/);
  } finally { native.resolve({ changed: true, application: 'applied', stage: 'enable' }); }
  const final = await h.settled(batch.id);
  assert.equal(final.items[0].inFlight, undefined);
  assert.equal(final.items[0].result.application, 'applied');
  assert.equal(final.status, 'needs_review');
  assert.equal(h.calls.length, 1);
});

test('notice failure preserves the install result and never delivers another inbox message', async t => {
  const h = await setup(t, { desktop: { ready: assert.fail, restart: assert.fail,
    notify: async (_id, _text, signal) => delay(1000, undefined, { signal }) } });
  const batch = await h.queue([await h.pack('one')]);
  const final = await h.settled(batch.id);
  assert.equal(final.status, 'completed');
  assert.deepEqual(final.report, { status: 'unavailable', reason: 'notice_unconfirmed' });
  assert.deepEqual(h.root.inbox.nextTurn, []);
});

test('archival and continued questions keep their meaning without a usable model', async t => {
  const h = await setup(t);
  const path = await h.pack('one');
  const child = agent('archived-child', { header: { origin: 'subagent', parentSession: h.root.id } });
  h.live.push(child);
  h.archived.push(h.root.id);
  child.inbox.nextTurn.push(trigger);
  child.status = 'running';
  const questions = [{ state: 'continued' }];
  h.services.sessionProjections = { snapshot(session, keys) {
    assert.deepEqual(keys, ['userQuestions']);
    return { values: session === child.session ? { userQuestions: { active: questions } } : {} };
  } };
  const one = await h.queue([path]);
  assert.deepEqual((await h.status(one.id)).active, [{ reason: 'agent_busy', sessionId: child.id }]);
  child.status = 'idle';
  assert.deepEqual((await h.settled(one.id)).report, { status: 'skipped', reason: 'session_archived' });
  h.archived.length = h.providers.length = 0;
  child.log.push({ type: 'turn/end', data: { reason: { kind: 'aborted', reason: { kind: 'parent' } } } });
  const two = await h.queue([path]);
  assert.deepEqual((await h.status(two.id)).active, [{ reason: 'question_continued', sessionId: child.id }]);
  questions.length = 0;
  assert.deepEqual((await h.settled(two.id)).report, { status: 'unavailable', reason: 'desktop_unavailable' });
  assert.equal(h.root.received.length, 0);
});

test('a new owner turn or manual stop during restart preflight cancels before parking', async t => {
  for (const takeover of ['stop', 'new-turn']) {
    const root = restartOwner();
    const h = await setup(t, { root, desktop: { preflight() {
      root.log.push({ type: 'turn/end', data: { reason: { kind: 'aborted', reason: { kind: 'user' } } } });
      if (takeover === 'new-turn') root.log.push({ type: 'turn/start', data: { turn: 2 } });
      else root.status = 'idle';
      return true;
    }, restart: assert.fail } });
    const { id } = await h.current.execute({ action: 'restart_desktop' }, h.exec());
    await h.current.settled();
    assert.deepEqual((await h.status(id)).restart, { status: 'cancelled', reason: 'user_takeover' });
  }
});

test('recover a hoisted import once, verifying the collateral entry separately from the install receipt', async t => {
  for (const scenario of ['applied', 'failed', 'multiple', 'wrong-version', 'nested', 'disabled', 'healthy', 'recovered', 'unrelated', 'spoof', 'linked', 'cancelled']) {
    const entry = { entryId: 'include:catalog', moduleName: 'catalog', enabled: scenario !== 'disabled', fiberPhase: scenario === 'healthy' ? 'active' : null };
    let attempts = 0, original;
    const h = await setup(t, { quiet: 5, desktop: {
      ready: async () => true,
      async notify() { if (scenario === 'recovered') entry.fiberPhase = 'active'; return true; },
      async restart(check, _signal, invoked) { attempts++; assert.ok(await check()); await invoked(); return 'requested'; },
    }, install() {
      const warning = `catalog (catalog): failed to import: Error: ENOENT: no such file or directory, open '${original}'`;
      const warnings = scenario === 'multiple' ? [warning, warning.replace('catalog (', 'catalog2 (')]
        : [scenario === 'spoof' ? `${warning}, open '${original}'` : warning];
      return { bundle: 'other', version: '1.0.0', changed: true, stage: 'enable', packageResult: { exitCode: 0 }, ...(scenario === 'failed'
        ? { application: 'failed', error: { code: 'operation-error', diagnostic: `one failed\n${warning}` } }
        : { application: scenario === 'cancelled' ? 'cancelled' : 'applied', warnings }) };
    } });
    h.services.schedule = { list: async () => ({ total: 0, items: [] }) };
    const target = { entryId: 'include:other', moduleName: 'other', enabled: true, fiberPhase: 'active' };
    const second = { ...entry, entryId: 'include:catalog2' };
    h.services.pluginManager.listPlugins = async () => [entry, target, second];
    for (const row of [entry, target]) h.bundles.push({ name: row.moduleName, availability: 'profile', installed: true,
      enabled: true, version: '1.0.0', rows: [{ ...row, rowId: row.moduleName }] });
    h.bundles[0].rows.push({ ...second, rowId: 'catalog2' });
    const modules = join(h.dir, 'node_modules');
    const old = join(modules, 'catalog', 'node_modules', 'dep');
    original = join(old, scenario === 'unrelated' ? 'missing.js' : 'index.js');
    if (scenario === 'nested') await mkdir(old, { recursive: true });
    for (const pkg of [{ name: 'catalog', version: '1.0.0', dependencies: { dep: '^2.0.0' } },
      { name: 'dep', version: scenario === 'wrong-version' ? '1.0.0' : '2.0.0', main: 'index.js' }]) {
      const dir = join(modules, pkg.name);
      await mkdir(dir, { recursive: true });
      await writeFile(join(dir, 'package.json'), JSON.stringify(pkg));
      await writeFile(join(dir, 'index.js'), 'throw new Error("must never import")');
    }
    if (scenario === 'linked') await symlink(h.dataDir, join(modules, 'catalog', 'node_modules'), process.platform === 'win32' ? 'junction' : 'dir');
    const { id } = await h.queue([await h.pack('other')]);
    await h.current.settled();
    const before = await h.status(id);
    const expected = ['failed', 'applied', 'multiple'].includes(scenario);
    assert.equal(attempts, Number(expected), scenario);
    assert.equal(before.installationStatus, ['cancelled', 'failed'].includes(scenario) ? 'failed' : 'completed');
    if (!expected) continue;
    assert.equal(before.restart.status, 'requested');
    assert.equal(before.dependencyRecovery[0].status, 'unverified');
    h.current.stop();
    const cold = h.mount('1.0.1', 'cold');
    await cold.settled();
    assert.equal((await h.status(id, cold)).restart.status, 'needs_review');
    entry.fiberPhase = 'active';
    if (scenario === 'multiple') {
      assert.equal((await h.status(id, cold)).restart.status, 'needs_review');
      second.fiberPhase = 'active';
    }
    const result = await h.status(id, cold);
    assert.equal(result.restart.status, scenario === 'failed' ? 'needs_review' : 'verified');
    assert.deepEqual(result.dependencyRecovery[0], { entry: 'catalog', status: 'active' });
    assert.equal(result.dependencyRecovery.length, scenario === 'multiple' ? 2 : 1);
    assert.equal(result.items[0].result.application, scenario === 'failed' ? 'failed' : 'applied');
    assert.equal(attempts, 1);
  }
});
