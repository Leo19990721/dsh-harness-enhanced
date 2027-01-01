import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { create as tar } from 'tar';
import { createSafeIdleUpgrade } from '../safe-idle-upgrade-host.js';
import { restartContinuation } from '../restart-continuation.js';
import { upgradeActivity } from '../safe-idle-upgrade-runtime.js';
import { waitForDesktop } from '../desktop-restart.js';

const self = '@local/dsh-harness-enhanced';
const ownerMsg = (text = 'do work', id = randomUUID()) => ({
  id, role: 'user', content: [{ type: 'text', text }], source: { kind: 'user', rpcId: 'owner-rpc' },
});
const scheduleChangeNotice = () => ({
  id: randomUUID(), role: 'user',
  content: [{ type: 'text', text: '[SCHEDULE CHANGE]\nA scheduled task involving this session was changed outside this session. This notice is not a delivery of the task and needs no action.\nchange: deleted' }],
  source: { kind: 'schedule' },
});
const cwdNotice = () => ({
  id: randomUUID(), role: 'user',
  content: [{ type: 'text', text: 'Working directory changed' }],
  source: { kind: 'working-directory' },
});

async function until(read, wanted, timeoutMs = 5_000) {
  const deadline = Date.now() + timeoutMs;
  let actual;
  do {
    actual = await read();
    if (wanted(actual)) return actual;
    await delay(10);
  } while (Date.now() < deadline);
  assert.fail(`Expected transition did not occur: ${JSON.stringify(actual)}`);
}

function makeAgent(id, { provider = 'codex', model = 'gpt-6.3-astra', header = {}, status = 'idle', userSource, onCancel } = {}) {
  const initialMsg = { id: randomUUID(), role: 'user', content: [{ type: 'text', text: 'task' }], source: userSource ?? { kind: 'user', rpcId: 'owner-rpc' } };
  const log = [{ type: 'turn/start', data: { turn: 1 } }, { type: 'user/message', surfaceOp: 'append', data: initialMsg }];
  let busy;
  let turnCounter = 1;
  const selfAgent = {
    id, status,
    options: { provider },
    model: { current: () => ({ provider, model }) },
    inbox: {
      nextTurn: [],
      nextStep: [],
      append(target, message) {
        const q = target === 'next-step' ? this.nextStep : this.nextTurn;
        q.push(message);
        log.push({ type: 'agent/inbox/spliced', data: { target, start: q.length - 1, inserted: [message] } });
      },
      remove(messageId) {
        for (const q of [this.nextTurn, this.nextStep]) {
          const idx = q.findIndex(m => m.id === messageId);
          if (idx >= 0) {
            q.splice(idx, 1);
            log.push({ type: 'agent/inbox/spliced', data: { target: q === this.nextTurn ? 'next-turn' : 'next-step', start: idx, removedCount: 1, inserted: [], outcome: 'canceled' } });
            return true;
          }
        }
        return false;
      },
    },
    session: {
      id,
      header: { id, createdAt: 10_000, cwd: 'C:\\Work', ...header },
      inheritedEventCount: 0,
      get seq() { return log.length; },
      eventAt: seq => log[seq],
    },
    log,
    received: [],
    cancels: [],
    whenIdle() { return busy ?? Promise.resolve(); },
    runMaintenance(task) {
      if (selfAgent.status !== 'idle' || busy) throw new Error('already busy');
      const completed = Promise.withResolvers();
      busy = completed.promise;
      return Promise.resolve(task(new AbortController().signal)).finally(() => {
        busy = undefined;
        completed.resolve();
      });
    },
    cancel(cause, opts = {}) {
      selfAgent.cancels.push({ cause, opts });
      if (!opts.keepInbox) {
        if (selfAgent.inbox.nextStep.length) {
          const n = selfAgent.inbox.nextStep.length;
          selfAgent.inbox.nextStep.length = 0;
          log.push({ type: 'agent/inbox/spliced', data: { target: 'next-step', start: 0, removedCount: n, inserted: [], outcome: 'canceled' } });
        }
        if (selfAgent.inbox.nextTurn.length) {
          const n = selfAgent.inbox.nextTurn.length;
          selfAgent.inbox.nextTurn.length = 0;
          log.push({ type: 'agent/inbox/spliced', data: { target: 'next-turn', start: 0, removedCount: n, inserted: [], outcome: 'canceled' } });
        }
      }
      if (selfAgent.status !== 'idle') {
        selfAgent.status = 'idle';
        log.push({ type: 'turn/end', data: { turn: turnCounter, reason: { kind: 'aborted', reason: cause } } });
        onCancel?.(selfAgent, cause, opts);
      }
    },
    inject(message) {
      selfAgent.inbox.nextStep.push(message);
      log.push({ type: 'agent/inbox/spliced', data: { target: 'next-step', start: selfAgent.inbox.nextStep.length - 1, inserted: [message] } });
    },
    queueTurn(message) {
      selfAgent.inbox.nextTurn.push(message);
      log.push({ type: 'agent/inbox/spliced', data: { target: 'next-turn', start: selfAgent.inbox.nextTurn.length - 1, inserted: [message] } });
    },
    followup(message) {
      assert.equal(busy, undefined, 'followup arrived during maintenance');
      selfAgent.received.push(message);
      selfAgent.startTurn(message);
    },
    startTurn(message) {
      selfAgent.inbox.nextTurn.push(message);
      log.push({ type: 'agent/inbox/spliced', data: { target: 'next-turn', start: selfAgent.inbox.nextTurn.length - 1, inserted: [message] } });
      turnCounter++;
      log.push({ type: 'turn/start', data: { turn: turnCounter } });
      selfAgent.status = 'running';
    },
  };
  return selfAgent;
}

async function setup(t, { install, previous = [], root = makeAgent('root'), desktop, flush = () => true, stopGraceMs = 0, quiet = 20, reportWaitMs = 40, preflightMs, hooks = {} } = {}) {
  const dir = await mkdtemp(join(await realpath(tmpdir()), 'dsh-interrupt-'));
  const dataDir = join(dir, 'data');
  const profileManifest = join(dir, 'package.json');
  const dependencies = {};
  await writeFile(profileManifest, '{}');
  const live = [root], bundles = [...previous], calls = [], mounts = [], listeners = new Set();
  const jobs = [], killedJobs = [], interruptedSubs = [], pending = [], archived = [], flushed = [], notices = [], locks = new Set();
  const providers = ['codex', 'antigravity', 'deepseek', 'ordinary'];
  const goalsMap = new Map();
  const goalResumes = [];
  const allKnownSessions = new Map([[root.id, root]]);
  const register = agent => {
    allKnownSessions.set(agent.id, agent);
    if (!live.includes(agent)) live.push(agent);
    return agent;
  };
  const pluginManager = {
    async listBundles() { return bundles; },
    async listPlugins() {
      return bundles.flatMap(b => (b.rows ?? []).map(r => ({ ...r, enabled: true, fiberPhase: 'active' })));
    },
    async installBundle(spec, options) {
      calls.push({ spec, options });
      const result = await (install?.(spec, options, bundles) ?? { changed: true, application: 'applied', stage: 'enable', target: options.expected.name });
      if (result.application === 'applied' || result.application === 'restart-required') {
        dependencies[options.expected.name] = `file:${spec}`;
        await writeFile(profileManifest, JSON.stringify({ dependencies }));
      }
      return result;
    },
  };
  const services = {
    agents: { list: () => [...live], get: id => live.find(a => a.id === id) },
    pluginManager,
    jobs: {
      list: id => jobs.filter(job => job.owner === undefined || job.owner === id),
      kill(jobId, owner, reason) {
        killedJobs.push({ jobId, owner, reason });
        const idx = jobs.findIndex(j => j.id === jobId);
        if (idx >= 0) {
          const [job] = jobs.splice(idx, 1);
          job.onKill?.(job);
          return 'requested';
        }
        return 'already-finished';
      },
    },
    typertGateway: { getPendingRemoteEvents: () => pending },
    terminalController: { list: () => [] },
    subagents: {
      rootOf(child) {
        let cur = child;
        while (cur?.session?.header?.origin === 'subagent' && cur.session.header.parentSession) {
          cur = allKnownSessions.get(cur.session.header.parentSession);
        }
        return cur;
      },
      waitForTreeWork: async () => false,
      interrupt(targetId, authority) {
        interruptedSubs.push({ targetId, authority });
        const child = live.find(a => a.id === targetId);
        if (child) child.cancel({ kind: authority.kind === 'user' ? 'user' : 'parent' }, { keepInbox: true });
        void emit('subagent/end', { runId: `run:${targetId}`, id: targetId });
      },
    },
    sessionController: {
      async resolveAgent(id) {
        const agent = allKnownSessions.get(id);
        if (!agent) return { error: new Error(`session ${id} not found`) };
        if (!live.includes(agent)) live.push(agent);
        return { agent };
      },
    },
    sessionProjections: { snapshot: () => ({ values: {} }) },
    workspaceRegistry: {
      archivedSessionIds: archived,
      list: () => [{ id: 'ws-main', sessionIds: [...allKnownSessions.values()].filter(a => a.session.header.origin !== 'subagent').map(a => a.id) }],
    },
    sessions: { async flush(session) { flushed.push(session.id); return flush(session); } },
    llm: { listProviders: () => providers.map(id => ({ id })) },
    sandboxPolicy: { resolve: () => ({ mode: 'danger-full-access' }) },
    goals: {
      get: agent => goalsMap.get(agent.id),
      pause(agent) {
        const g = goalsMap.get(agent.id);
        if (!g) return;
        const next = { ...g, phase: 'paused', activation: 'disarmed', revision: g.revision + 1 };
        goalsMap.set(agent.id, next);
        agent.log.push({ type: 'goal/change', data: { operation: 'pause' } });
        return next;
      },
      resume(agent, ref) {
        const g = goalsMap.get(agent.id);
        assert.ok(g && g.id === ref.id && g.revision === ref.revision, 'stale goal ref');
        const next = { ...g, phase: 'active', activation: 'armed', revision: g.revision + 1 };
        goalsMap.set(agent.id, next);
        goalResumes.push({ sessionId: agent.id, goalId: g.id, revision: next.revision });
        return next;
      },
    },
  };
  const emit = (name, ...args) => Promise.all([...listeners].filter(l => l.name === name).map(({ fn }) => fn(...args)));
  const on = (name, fn) => {
    const listener = { name, fn };
    listeners.add(listener);
    return () => listeners.delete(listener);
  };
  const mount = (version = '0.1.26', runId = 'proc-1') => {
    const owned = [];
    const engine = createSafeIdleUpgrade({
      get: name => services[name], dataDir, profileDir: dir, self: { name: self, version }, runId,
      on(name, fn) { const off = on(name, fn); owned.push(off); return off; },
      desktop: desktop && { preflight: async () => true, async notify(id, text) { notices.push({ id, text }); return true; }, ...desktop }, preflightMs,
      idleQuietMs: quiet, stopGraceMs, stopTimeoutMs: 5_000, pollMs: 5, reportWaitMs,
      approveEscalation: async ({ effectiveMode }) => effectiveMode,
      freezeMessage: message => Object.freeze(structuredClone(message)),
      async writeFileAtomic(file, data) {
        await hooks.beforeLedgerWrite?.(JSON.parse(data));
        const temporary = `${file}.tmp`;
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
          if (Date.now() >= end) throw new Error(`atomic-write: timed out waiting for the writer lock at ${key}.lock`);
          await delay(2, undefined, { signal });
        }
        signal?.throwIfAborted();
        locks.add(key);
        try { return await action(); } finally { locks.delete(key); }
      },
    });
    const stop = () => { owned.forEach(off => off()); engine.dispose(); };
    mounts.push({ ...engine, stop });
    return mounts.at(-1);
  };
  const current = mount();
  t.after(async () => {
    for (const engine of mounts) engine.stop();
    await Promise.all(mounts.map(engine => engine.settled()));
    await rm(dir, { recursive: true, force: true });
  });
  let packIndex = 0;
  const pack = async (name, version = '1.0.0') => {
    const base = join(dir, `pack-${++packIndex}`);
    await mkdir(join(base, 'package'), { recursive: true });
    await writeFile(join(base, 'package', 'package.json'), JSON.stringify({ name, version, dsh: { bundle: { patch: './cordis.patch.yml' } } }));
    await writeFile(join(base, 'package', 'cordis.patch.yml'), '[]\n');
    const file = join(dir, `${packIndex}.tgz`);
    await tar({ gzip: true, cwd: base, file }, ['package']);
    return file;
  };
  const exec = (caller = root) => {
    caller.ctx ??= { get: key => services[key] };
    return { agent: caller, callId: 'call', signal: new AbortController().signal };
  };
  // Intentionally omits `interrupt` so production defaults (interrupt: true) are tested!
  const queue = (paths, overrides, engine = current, caller = root) => engine.execute({ action: 'install_bundle', paths, ...overrides }, exec(caller));
  const status = (id, engine = current, caller = root) => engine.execute({ action: 'status', ...(id !== undefined && { id }), includeActive: true }, exec(caller));
  const settled = (id, engine = current) => until(() => status(id, engine), b => !!b.report && !['pending', 'sending'].includes(b.report.status) && b.report.reason !== 'flush_pending');
  return { dir, dataDir, current, mount, root, live, bundles, calls, services, emit, pack, exec, queue, status, settled,
    register, jobs, killedJobs, interruptedSubs, pending, archived, flushed, notices, goalsMap, goalResumes };
}

test('restart_desktop defaults to interrupt, resumes the initiating turn and goal once on a new Host without installing', async t => {
  const probes = [];
  let attempts = 0;
  const h = await setup(t, {
    root: makeAgent('owner', { status: 'running' }),
    desktop: {
      async preflight(_signal, force) { probes.push(force); return true; },
      async restart(check, _signal, invoked) {
        attempts++;
        if (!await check()) return 'interrupted';
        await invoked();
        return 'requested';
      },
    },
  });
  const goal = researchGoal(h);
  h.root.log.push({ type: 'step/start', data: { turn: 1, step: 1 } });
  const { id } = await h.current.execute({ action: 'restart_desktop', waitTimeoutMs: 10_000 }, h.exec());
  assert.ok(id);
  await h.current.settled();
  const before = await h.status(id);
  assert.equal(before.action, 'restart_desktop');
  assert.equal(before.installationStatus, 'not_applicable');
  assert.deepEqual(before.items, []);
  assert.equal(before.restart.status, 'requested');
  assert.notEqual(before.status, 'completed');
  assert.deepEqual(probes, [true]);
  assert.equal(attempts, 1);
  assert.equal(h.notices.length, 1);
  assert.doesNotMatch(h.notices[0].text, /插件已保存|插件升级/);
  for (const a of [h.root, goal]) {
    assert.equal(a.status, 'idle');
    assert.equal(a.received.length, 0);
    assert.ok(h.flushed.includes(a.id));
  }
  assert.equal(h.goalsMap.get(goal.id).phase, 'paused');
  const ledger = async () => JSON.parse(await readFile(join(h.dataDir, 'ledger.json'), 'utf8'));
  assert.equal((await ledger()).checkpoint.id, id);
  h.current.stop();
  h.live.length = 0;
  const cold = h.mount('0.1.26', 'proc-2');
  await cold.settled();
  const after = await h.status(id, cold);
  assert.equal(after.action, 'restart_desktop');
  assert.equal(after.installationStatus, 'not_applicable');
  assert.deepEqual(after.items, []);
  assert.equal(after.restart.status, 'verified');
  assert.equal(after.status, 'completed');
  assert.equal(after.continuation.persisted, 2);
  assert.equal(after.continuation.needsReview, 0);
  assert.deepEqual(after.continuation.goals, { expected: 1, armed: 1 });
  assert.equal(h.goalsMap.get(goal.id).activation, 'armed');
  assert.equal((await ledger()).checkpoint, undefined);
  cold.stop();
  await h.mount('0.1.26', 'proc-2').settled();
  for (const a of [h.root, goal]) {
    assert.equal(a.received.length, 1);
    assert.equal(a.received[0].source.kind, 'plugin:harness-restart');
  }
  assert.equal(h.goalResumes.length, 1);
  assert.equal(attempts, 1);
  assert.deepEqual(h.calls, []);
  assert.equal(await readFile(join(h.dir, 'package.json'), 'utf8'), '{}');
});

test('restart_desktop rejects a missing Desktop; a failed probe never stops work or authorizes same-turn retry', async t => {
  const missing = await setup(t, { root: makeAgent('owner', { status: 'running' }) });
  const args = { action: 'restart_desktop' };
  await assert.rejects(missing.current.execute(args, missing.exec()), /desktop/i);
  assert.equal((await missing.status()).status, 'not_found');
  assert.equal(missing.root.cancels.length, 0);

  let probes = 0, attempts = 0;
  const h = await setup(t, {
    root: makeAgent('owner', { status: 'running' }),
    desktop: { async preflight() { probes++; return false; }, async restart() { attempts++; return 'cancelled'; } },
  });
  const goal = researchGoal(h);
  h.jobs.push({ id: 'ongoing', owner: goal.id, status: 'running' });
  const { id } = await h.current.execute(args, h.exec());
  await h.current.settled();
  const row = await h.status(id);
  assert.equal(row.restart.status, 'manual_required');
  assert.equal(row.restart.reason, 'quit_unavailable');
  assert.equal(row.installationStatus, 'not_applicable');
  assert.match(row.nextStep, /正常退出|手动重开/);
  assert.doesNotMatch(row.nextStep, /重复安装|插件已保存/);
  assert.equal(row.continuation, undefined);
  assert.equal(JSON.parse(await readFile(join(h.dataDir, 'ledger.json'), 'utf8')).checkpoint, undefined);
  h.root.log.push({ type: 'step/start', data: { turn: 1, step: 2 } });
  await assert.rejects(h.current.execute(args, { ...h.exec(), callId: 'another-call' }));
  assert.equal((await h.status()).id, id);
  assert.equal(probes, 1);
  h.root.log.push({ type: 'turn/end', data: { turn: 1 } }, { type: 'turn/start', data: { turn: 2 } },
    { type: 'user/message', surfaceOp: 'append', data: ownerMsg('restart again') });
  const next = await h.current.execute(args, { ...h.exec(), callId: 'new-turn' });
  assert.notEqual(next.id, id);
  await h.current.settled();
  assert.equal(probes, 2);
  for (const a of [h.root, goal]) {
    assert.equal(a.status, 'running');
    assert.equal(a.cancels.length, 0);
    assert.equal(a.received.length, 0);
  }
  assert.equal(h.goalsMap.get(goal.id).revision, 11);
  assert.deepEqual(h.killedJobs, []);
  assert.deepEqual(h.calls, []);
  assert.equal(attempts, 0);
  h.current.stop();
  const cold = h.mount('0.1.26', 'proc-2');
  await cold.settled();
  assert.notEqual((await h.status(id, cold)).restart.status, 'verified');
});

test('restart_desktop cancellation during a pending probe wins before any turn is stopped', async t => {
  const probe = Promise.withResolvers();
  let attempts = 0, probing = false;
  const h = await setup(t, {
    root: makeAgent('owner', { status: 'running' }),
    desktop: {
      preflight() { probing = true; return probe.promise; },
      async restart() { attempts++; return 'cancelled'; },
    },
  });
  const goal = researchGoal(h);
  const { id } = await h.current.execute({ action: 'restart_desktop' }, h.exec());
  try {
    await until(() => probing, Boolean);
    assert.equal((await h.status(id)).restart.status, 'waiting');
    assert.equal((await h.current.execute({ action: 'cancel', id }, h.exec())).status, 'restart_cancelled');
  } finally { probe.resolve(true); }
  await h.current.settled();
  assert.equal((await h.status(id)).restart.status, 'cancelled');
  assert.equal(attempts, 0);
  assert.equal(h.root.cancels.length, 0);
  assert.equal(goal.cancels.length, 0);
  assert.deepEqual(h.calls, []);
});

test('restart_desktop helper failure restores sessions in place and a later process does not verify it', async t => {
  const h = await setup(t, {
    root: makeAgent('owner', { status: 'running' }),
    desktop: { async restart() { return 'helper_failed'; } },
  });
  const goal = researchGoal(h);
  const { id } = await h.current.execute({ action: 'restart_desktop' }, h.exec());
  await h.current.settled();
  const row = await h.status(id);
  assert.equal(row.restart.status, 'helper_failed');
  assert.deepEqual(row.continuation.goals, { expected: 1, armed: 1 });
  assert.equal(h.root.received.length, 1);
  assert.equal(goal.received.length, 1);
  assert.doesNotMatch(h.root.received[0].content[0].text, /插件已保存|插件升级已完成|无需重复安装/);
  assert.equal(h.calls.length, 0);
  h.current.stop();
  const next = h.mount('0.1.26', 'proc-2');
  await next.settled();
  assert.notEqual((await h.status(id, next)).restart.status, 'verified');
  assert.equal(h.root.received.length, 1);
  assert.equal(h.goalResumes.length, 1);
});

test('default interrupt mode stops Codex, Antigravity, active goal, subagents and jobs, ignores passive notices, installs and auto-resumes stopped roots', async t => {
  const h = await setup(t);
  const codexRoot = h.register(makeAgent('codex-root', { provider: 'codex', model: 'gpt-6.3-astra', status: 'running' }));
  const agyRoot = h.register(makeAgent('agy-root', { provider: 'antigravity', model: 'gemini-4-neon', status: 'running' }));
  const goalRoot = h.register(makeAgent('goal-root', {
    provider: 'deepseek', model: 'deepseek-reasoner', status: 'running',
    onCancel: agent => h.services.goals.pause(agent), // simulates goal-round-driver pausing an active goal round on abort
  }));
  goalRoot.log.push(
    { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
    { type: 'turn/start', data: { turn: 2 } },
    { type: 'user/message', surfaceOp: 'append', data: { id: 'g-r1', role: 'user', source: { kind: 'goal', goalId: 'goal-1', round: 2 }, content: [{ type: 'text', text: 'goal round 2' }] } },
    { type: 'step/start', data: { turn: 2, step: 1 } },
  );
  h.goalsMap.set(goalRoot.id, { id: 'goal-1', phase: 'active', activation: 'armed', revision: 3, roundsStarted: 2, maxGoalRounds: 20 });

  const parentOfChild = h.register(makeAgent('parent-of-child', { provider: 'codex', model: 'gpt-6.3-astra', status: 'idle' }));
  const localChild = h.register(makeAgent('local-child', { header: { origin: 'subagent', parentSession: parentOfChild.id }, status: 'running' }));
  h.jobs.push({ id: 'job-1', status: 'running', owner: localChild.id });
  await h.emit('subagent/start', { local: false, runId: 'run:ext-1', id: 'ext-1', parentSessionId: parentOfChild.id });

  const passiveIdle = h.register(makeAgent('passive-idle', { status: 'idle' }));
  passiveIdle.inbox.nextStep.push(scheduleChangeNotice(), cwdNotice());

  const archivedRoot = h.register(makeAgent('archived-root', { status: 'running' }));
  h.archived.push(archivedRoot.id);

  // Call with default parameters (no interrupt arg!)
  const batch = await h.queue([await h.pack('dsh-subscriptions-enhanced', '0.4.48')]);
  const final = await h.settled(batch.id);
  await h.current.settled();

  assert.equal(final.status, 'completed');
  assert.equal(h.calls.length, 1);
  assert.equal(h.killedJobs.length, 1);
  assert.equal(h.killedJobs[0].jobId, 'job-1');
  assert.ok(h.interruptedSubs.some(s => s.targetId === 'ext-1'));
  assert.equal(localChild.status, 'idle');
  assert.equal(localChild.received.length, 0);

  for (const resumed of [codexRoot, agyRoot, goalRoot, parentOfChild]) {
    assert.equal(resumed.received.length, 1, `${resumed.id} must be auto-resumed once`);
    assert.equal(resumed.received[0].source.kind, 'plugin:harness-restart');
  }
  assert.equal(h.goalsMap.get(goalRoot.id).phase, 'active');
  assert.equal(h.goalsMap.get(goalRoot.id).activation, 'armed');
  assert.equal(h.goalResumes.length, 1);

  assert.equal(passiveIdle.cancels.length, 0, 'idle root with passive notices must not be touched');
  assert.equal(passiveIdle.received.length, 0);
  assert.equal(archivedRoot.cancels.length, 1, 'running archived root is stopped for install');
  assert.equal(archivedRoot.received.length, 0, 'archived root must never be resumed');
});

test('settlement bounce-back: child/job wakeups during stop are caught and re-cancelled with keepInbox, then resumed once', async t => {
  const h = await setup(t);
  const parent = h.register(makeAgent('parent', { status: 'running' }));
  const settledNotice = { id: 'settled-1', role: 'user', source: { kind: 'subagent-settled', senderSessionId: 'child-1' }, content: [{ type: 'text', text: 'child stopped' }] };
  const child = h.register(makeAgent('child-1', {
    header: { origin: 'subagent', parentSession: parent.id },
    status: 'running',
    onCancel() {
      // Simulate dsh-subagent immediately waking parent when child settles
      parent.inbox.nextTurn.push(settledNotice);
      parent.log.push({ type: 'turn/start', data: { turn: 2 } });
      parent.status = 'running';
    },
  }));

  const batch = await h.queue([await h.pack('one')]);
  const final = await h.settled(batch.id);
  await h.current.settled();

  assert.equal(final.status, 'completed');
  assert.equal(child.status, 'idle');
  assert.equal(parent.received.length, 1);
  assert.deepEqual(parent.inbox.nextStep, [settledNotice], 'the exact child settlement must accompany the restart step once');
  assert.deepEqual(parent.inbox.nextTurn, parent.received, 'the settlement must not start another turn');
  assert.ok(parent.cancels.every(c => c.opts.keepInbox === true));
});

test('a settlement turn after native pause must not replace the interrupted goal or rearm a later manual pause', async t => {
  const h = await setup(t);
  const add = (id, kind, variant) => {
    const goal = {id, phase:'active', activation:'armed', revision:6, roundsStarted:2, maxGoalRounds:256};
    const agent = h.register(makeAgent(`root-${id}`, {
      status:'running', userSource:{kind:'goal', goalId:id, revision:6, round:2},
      onCancel(a) {
        if (a.cancels.length !== 1) return;
        if (variant === 'foreign') a.log.at(-1).data.reason.reason = {kind:'hook',reason:'other'};
        if (variant === 'late') a.log.push({type:'workspace/changes',data:{turn:1}});
        const paused = h.services.goals.pause(a);
        a.log.at(-1).data.goal = {id, phase:'paused', revision:paused.revision};
        if (variant === 'replaced') h.goalsMap.set(a.id,{...paused,id:'replacement'});
        a.log.push({type:'workspace/changes',data:{turn:1}}, {type:'turn/start',data:{turn:2}},
          {type:'step/start',data:{turn:2,step:1}}, {type:'user/message',surfaceOp:'append',data:{source:{kind}}});
        a.status = 'running';
      },
    }));
    h.goalsMap.set(agent.id,goal);
    return agent;
  };
  const good = [add('child','subagent-settled'),add('job','tool-jobs')];
  const failed = add('resume-noop','tool-jobs');
  const resume = h.services.goals.resume;
  h.services.goals.resume = (agent, ref) => agent === failed ? undefined : resume(agent, ref);
  const untouched = ['foreign','late','replaced'].map(v=>add(v,'subagent-settled',v));
  const batch = await h.queue([await h.pack('settled-goal')]);
  await h.current.settled();
  for (const a of good) {
    assert.equal(a.received.length,1);
    assert.equal(a.cancels.length,2);
    assert.equal(h.goalsMap.get(a.id).activation,'armed');
    assert.equal(h.goalsMap.get(a.id).revision,8);
  }
  for (const a of untouched) assert.equal(h.goalsMap.get(a.id).phase,'paused');
  const {continuation} = await h.status(batch.id);
  assert.equal(failed.received.length,1,'wrapper delivery cannot stand in for activation');
  assert.equal(h.goalsMap.get(failed.id).phase,'paused');
  assert.deepEqual(continuation.goals,{expected:3,armed:2});
  assert.equal(continuation.needsReview,1);
});

function researchGoal(h, id = 'research') {
  const agent = h.register(makeAgent(id, {
    status: 'running', userSource: {kind:'goal', goalId:id, revision:11, round:5},
    onCancel(a) {
      if (a.cancels.length !== 1) return;
      const paused = h.services.goals.pause(a);
      a.log.at(-1).data.goal = {id, phase:'paused', revision:paused.revision};
    },
  }));
  h.goalsMap.set(id, {id, phase:'active', activation:'armed', revision:11, roundsStarted:5, maxGoalRounds:256});
  return agent;
}

// Deliver through both queue positions, like two children settling just after
// the parent was stopped. Do not count a receipt as a restart followup.
function receipt(a, kind = 'subagent-settled', {complete = false, second = false, turn = 2} = {}) {
  const message = () => ({...ownerMsg('settled'), source:{kind, form:'notice'}});
  const first = message();
  a.startTurn(first);
  a.inbox.nextTurn.shift();
  a.log.push({type:'agent/inbox/spliced', data:{target:'next-turn', start:0, removedCount:1, inserted:[]}});
  if (second) a.inject(message());
  a.log.push({type:'step/start',data:{turn,step:1}}, {type:'user/message', surfaceOp:'append',data:first},
    {type:'user/message',surfaceOp:'append',data:{source:{kind:'runtime-context',form:'snapshot'}}});
  if (complete) {
    a.log.push({type:'step/end',data:{turn,step:1}}, {type:'turn/end',data:{turn,reason:{kind:'completed'}}});
    a.status = 'idle';
  }
}

test('finalized stop: two child receipts in the quiet window preserve the checkpoint and never cancel the install', async t => {
  let fired = false, original;
  const h = await setup(t, { hooks: { beforeLedgerWrite(store) {
    const row = store.checkpoint?.rows.find(r => r.id === 'research');
    if (fired || !Number.isSafeInteger(row?.stopSeq)) return;
    fired = true;
    original = row;
    receipt(a, 'subagent-settled', {second:true});
  }}});
  const a = researchGoal(h);
  const batch = await h.queue([await h.pack('late-children')]);
  await h.current.settled();
  const final = await h.status(batch.id);
  assert.equal(fired,true);
  assert.equal(final.status,'completed');
  assert.equal(h.calls.length,1);
  assert.equal(a.cancels.length,2);
  assert.ok(a.cancels.every(c => c.opts.keepInbox && c.cause.reason === `harness-restart:${original.messageId}`));
  assert.equal(a.received.length,1);
  assert.equal(a.received[0].id,original.messageId);
  assert.equal(a.inbox.nextStep[0].source.kind,'subagent-settled');
  assert.deepEqual(h.goalResumes,[{sessionId:a.id,goalId:a.id,revision:13}]);
  assert.deepEqual(final.continuation,{persisted:1,needsReview:0,goals:{expected:1,armed:1}});
});

test('a verified child relay alongside settlements is internal, but unknown and foreign senders cannot take over', async t => {
  for (const mode of ['known','foreign','unknown','single']) {
    const h=await setup(t,{install(){
      const relay={...ownerMsg(),source:{kind:'agent-message',form:'relay',senderSessionId:mode==='unknown'?'other':'c',
        ...(mode==='foreign'?{principal:{kind:'guest'}}:{})}};
      if (h.calls.length===1) {
        a.startTurn(relay);a.inbox.nextTurn.shift();
        a.log.push({type:'agent/inbox/spliced',data:{target:'next-turn',start:0,removedCount:1,inserted:[]}},
          {type:'step/start',data:{turn:2,step:1}},{type:'user/message',data:relay});
        if(mode!=='single')a.log.push({type:'user/message',data:{source:{kind:'subagent-settled',senderSessionId:'c'}}});
      }
      return {application:'applied',changed:true};
    }});
    const a=h.register(makeAgent('parent',{status:'running'}));
    a.log.push({type:'subagent/catalog',data:{mode:'continuable',childId:'c'}});
    const batch=await h.queue([await h.pack('one'),await h.pack('two')]);await h.current.settled();
    assert.equal((await h.status(batch.id)).status,['known','single'].includes(mode)?'completed':'partial',mode);
  }
});

test('hot upgrade joins only verified child relays to the restart step, without touching the human FIFO',async t=>{
  const h=await setup(t);
  const relay=id=>({...ownerMsg('child',id),source:{kind:'agent-message',form:'relay',senderSessionId:'c'}});
  const a=h.register(makeAgent('parent',{status:'running',onCancel(agent){
    agent.queueTurn(ownerMsg('one','u1'));agent.queueTurn(relay('r1'));
    agent.queueTurn({...relay('unknown'),source:{...relay().source,senderSessionId:'other'}});
    agent.queueTurn(relay('r2'));agent.queueTurn(ownerMsg('two','u2'));
  }}));
  a.log.push({type:'subagent/catalog',data:{mode:'continuable',childId:'c'}});
  const batch=await h.queue([await h.pack('hot-relay')]);await h.current.settled();
  assert.equal((await h.status(batch.id)).status,'completed');
  assert.deepEqual(a.inbox.nextStep.map(m=>m.id),['r1','r2']);
  assert.deepEqual(a.inbox.nextTurn.map(m=>m.id),[a.received[0].id,'u1','unknown','u2']);
  assert.equal(a.received.length,1);
});

// The native driver claims all next-step steering and, on the first step,
// one next-turn prompt. Cancellation before step/start returns both to next-turn.
function interruptClaim(agent, steps, turn) {
  const claims = [...steps];
  for (const message of steps) agent.inject(message);
  if (turn) {
    agent.queueTurn(turn);
    claims.push(turn);
  }
  for (const [target, queue] of [['next-step', agent.inbox.nextStep], ['next-turn', agent.inbox.nextTurn]]) {
    if (queue.length) agent.log.push({ type: 'agent/inbox/spliced', data: { target, start: 0, removedCount: queue.splice(0).length, inserted: [] } });
  }
  const cancel = agent.cancel;
  agent.cancel = (cause, options) => {
    if (options.keepInbox && agent.status === 'running') {
      agent.inbox.nextTurn.unshift(...claims);
      agent.log.push({ type: 'agent/inbox/spliced', data: { target: 'next-turn', start: 0, inserted: claims } });
    }
    cancel(cause, options);
  };
}

for (const cold of [false, true]) test(`native receipts: ${cold ? 'cold restart' : 'hot apply'} folds pending notices into one step, preserving message order and provenance`, async t => {
  const name = 'native-receipts';
  const h = await setup(t, {
    install: () => ({ changed: true, application: cold ? 'restart-required' : 'applied' }),
    desktop: cold ? { async restart(check, _signal, invoked) {
      assert.equal(await check(), true); await invoked(); return 'requested';
    } } : undefined,
  });
  const report = (id, kind) => ({ ...ownerMsg(`private payload ${id}`, id), source: { kind, form: 'notice',
    ...(kind === 'subagent-settled' ? { senderSessionId: 'worker', stopReason: 'completed' } : {}) } });
  const child = report('child', 'subagent-settled'), job = report('job', 'tool-jobs');
  const peer = h.register(makeAgent('working', { status: 'running' }));
  const later = report('later', 'tool-jobs');
  const steer = ownerMsg('private payload adjust course');
  // Native Inbox.splice logs an insertion without re-queueing an existing steer.
  peer.inbox.splice = function (target, start, removedCount, inserted) {
    const removed = (target === 'next-step' ? this.nextStep : this.nextTurn).splice(start, removedCount, ...inserted);
    peer.log.push({ type: 'agent/inbox/spliced', data: { target, start, removedCount, inserted } });
    return removed;
  };
  const relay = { ...ownerMsg('private payload relay', 'relay'), source: { kind: 'agent-message', form: 'relay', senderSessionId: 'worker' } };
  peer.log.push({ type: 'subagent/catalog', data: { childId: 'worker', mode: 'continuable' } },
    { type: 'step/start', data: { turn: 1, step: 1 } }, { type: 'step/end', data: { turn: 1, step: 1 } });
  interruptClaim(peer, [child, relay, steer, job]);
  peer.inject(later);
  const ownerA = ownerMsg('one'), ownerB = ownerMsg('two');
  const scheduled = { ...ownerMsg('task'), source: { kind: 'schedule' } };
  h.services.schedule = { catalog: async () => [{ id: 'task', status: 'ended', lastDelivery: { targetSessionId: peer.id, messageId: scheduled.id } }] };
  const tail = [report('tail-child', 'subagent-settled'), report('tail-job', 'tool-jobs')];
  for (const m of [ownerA, tail[0], scheduled, tail[1], ownerB]) peer.queueTurn(m);

  // This root never got as far as its first step, and has no human input to wake it.
  const first = h.register(makeAgent('reports-only', { status: 'running' }));
  first.log.length = 1;
  const early = [report('early-job', 'tool-jobs'), report('early-child', 'subagent-settled'), report('late-job', 'tool-jobs')];
  interruptClaim(first, [early[0]], early[1]);
  first.inject(early[2]);
  const manual = h.register(makeAgent('manual', { status: 'running' }));
  manual.queueTurn(report('manual-notice', 'tool-jobs'));
  manual.cancel({ kind: 'user' }, { keepInbox: true });
  const foreign = h.register(makeAgent('foreign', { status: 'running' }));
  foreign.queueTurn({ ...child, source: { ...child.source, principal: { kind: 'guest' } } });

  const batch = await h.queue([await h.pack(name)]);
  await h.current.settled();
  let engine = h.current;
  if (cold) {
    assert.equal((await h.status(batch.id)).restart.status, 'requested');
    const raw = await readFile(join(h.dataDir, 'ledger.json'), 'utf8');
    assert.doesNotMatch(raw, /private payload/);
    h.current.stop();
    h.bundles.push({ name, version: '1.0.0', installed: true, enabled: true, rows: [{ entryId: 'e1', moduleName: name }] });
    for (const agent of [peer, first, manual, foreign]) {
      agent.cancel({ kind: 'disposed' }, { keepInbox: false });
      agent.log.push({ type: 'session/end-seed', data: { inherited: false } });
    }
    h.live.length = 0;
    engine = h.mount('0.1.33', 'proc-2');
    await engine.settled();
    await h.services.sessionController.resolveAgent(h.root.id);
  }
  assert.equal((await h.status(batch.id, engine)).status, 'completed');
  for (const agent of [manual, foreign]) {
    assert.deepEqual(agent.received, []);
    assert.deepEqual(agent.inbox.nextStep, []);
  }
  for (const [agent, reports, turns] of [[first, early, []], [peer, [child, relay, steer, job, later, ...tail], [ownerA, scheduled, ownerB]]]) {
    assert.deepEqual(agent.received.map(m => m.source.kind), ['plugin:harness-restart'], agent.id);
    assert.deepEqual(agent.inbox.nextStep, reports, agent.id);
    assert.deepEqual(agent.inbox.nextTurn, [agent.received[0], ...turns], agent.id);
  }
});

test('an idle child job notice allows hot installation but cannot be discarded during restart',async t=>{
  for(const cold of [false,true]){
    const h=await setup(t,{install:()=>({application:cold?'restart-required':'applied',changed:true}),
      desktop:{async restart(){assert.fail('unread child job result');}}});
    const idle=h.register(makeAgent('idle',{header:{origin:'subagent',parentSession:h.root.id}}));
    idle.log.push({type:'turn/end',data:{turn:1,reason:{kind:'error'}}});
    idle.inject({...ownerMsg(),source:{kind:'tool-jobs',form:'notice'}});
    const batch=await h.queue([await h.pack('held')],{waitTimeoutMs:5000});await h.current.settled();
    const result=await h.status(batch.id);
    assert.equal(h.calls.length,1);assert.equal(idle.inbox.nextStep.length,1);assert.equal(idle.received.length,0);
    if(cold)assert.equal(result.restart.reason,'pending_child_notice');else assert.equal(result.status,'completed');
  }
});

test('child recovery stops at a parent intervention, rejects newer turns and only continues this exact hook',async t=>{
  for(const mode of ['stop','steer','newer','different','ok']){
    const h=await setup(t,{install(){
      if(mode==='different')b.log.at(-1).data.reason.reason.reason='other';
      if(mode==='newer')b.log.push({type:'turn/start',data:{turn:2}},{type:'turn/end',data:{turn:2,reason:{kind:'completed'}}});
      return {application:'applied',changed:true};
    }});
    const a=h.register(makeAgent('owner',{status:'running'}));
    function child(id){const c=h.register(makeAgent(id,{header:{origin:'subagent',parentSession:a.id},status:'running'}));
      c.log.unshift({type:'subagent/descriptor',data:{mode:'continuable'}});return c;}
    child('first');const b=child('second');const sent=[];
    h.services.subagents.sendMessage=async(root,id)=>{
      sent.push(id);if(mode==='stop')root.cancel({kind:'user'});if(mode==='steer')root.inject(ownerMsg());return randomUUID();};
    const batch=await h.queue([await h.pack('children')]);await h.current.settled();
    assert.deepEqual(sent,mode==='ok'?['first','second']:['first'],mode);
    assert.deepEqual((await h.status(batch.id)).continuation.children,{expected:2,resumed:sent.length,needsReview:2-sent.length});
  }
});

test('legacy self-update: recover a cataloged interrupted child only with exact matching stop evidence', async t=>{
  const h=await setup(t,{install:()=>({application:'restart-required',changed:true}),
    desktop:{async restart(check,_signal,invoked){assert.equal(await check(),true);await invoked();return 'requested';}}});
  const parent=h.register(makeAgent('legacy-parent',{status:'running'}));
  const child=h.register(makeAgent('child',{header:{origin:'subagent',parentSession:parent.id},status:'running'}));
  parent.log.push({type:'subagent/catalog',data:{mode:'continuable',childId:child.id,childCreatedAt:child.session.header.createdAt}});
  const stop=parent.cancel;parent.cancel=(...args)=>{
    stop(...args);parent.inject({...ownerMsg(),source:{kind:'subagent-settled',stopReason:'aborted',senderSessionId:child.id}});
  };
  const sent=[];h.services.subagents.sendMessage=async(root,id)=>{sent.push([root.id,id]);return randomUUID();};
  const batch=await h.queue([await h.pack('legacy')]);await h.current.settled();h.current.stop();
  const file=join(h.dataDir,'ledger.json');const state=JSON.parse(await readFile(file,'utf8'));
  for(const row of state.checkpoint.rows)delete row.children;
  await writeFile(file,JSON.stringify(state));
  const next=h.mount('0.1.50','proc-2');await next.settled();
  assert.deepEqual(sent,[[parent.id,child.id]]);
  assert.equal((await h.status(batch.id,next)).continuation.children.resumed,1);
});

test('finalized stop: completed receipts and another running job survive a cancelled or failed restart', async t => {
  for (const outcome of ['cancelled','helper_failed']) {
    const h = await setup(t, {
      install() {
        receipt(a, 'subagent-settled', {complete:true});
        receipt(a, 'tool-jobs', {turn:3});
        return {changed:true,application:'restart-required',stage:'enable'};
      },
      desktop: { async restart() {
        receipt(a, 'tool-jobs', {turn:4, complete:true});
        return outcome;
      } },
    });
    const a = researchGoal(h);
    const batch = await h.queue([await h.pack('restart-late')]);
    await h.current.settled();
    const result = await h.status(batch.id);
    assert.equal(result.restart.status,outcome);
    assert.equal(a.received.length,1);
    assert.equal(h.goalResumes.length,1);
    assert.deepEqual(result.continuation.goals,{expected:1,armed:1});
  }
});

test('finalized stop: mixed input, manual changes and untrusted wakeups supersede the receipt', async t => {
  for (const variant of ['owner','queued','manual','changed','foreign','unknown','local','stale-goal','prior-owner']) {
    const h = await setup(t, {install() {
      if (variant === 'prior-owner') {
        a.log.push({type:'turn/start',data:{turn:2}},{type:'user/message',data:ownerMsg()},
          {type:'turn/end',data:{turn:2,reason:{kind:'completed'}}});
      }
      receipt(a,variant === 'unknown' ? 'plugin:unknown' : 'tool-jobs');
      if (variant === 'owner') a.log.push({type:'user/message',data:ownerMsg()});
      if (variant === 'queued') a.inject(ownerMsg());
      if (variant === 'manual') h.services.goals.pause(a);
      if (variant === 'changed') h.goalsMap.set(a.id,{...h.goalsMap.get(a.id),id:'replacement'});
      if (variant === 'foreign') a.log.at(-2).data.source.principal = {kind:'guest'};
      if (variant === 'local') a.log.push({type:'user/message',data:{source:{kind:'user',rpcId:'local-op:other'}}});
      if (variant === 'stale-goal') a.log.push({type:'user/message',data:{source:{kind:'goal',goalId:a.id,revision:11,round:6}}});
      return {application:'applied',changed:true};
    }});
    const a = researchGoal(h);
    const batch = await h.queue([await h.pack('first'),await h.pack('second')]);
    await h.current.settled();
    assert.equal((await h.status(batch.id)).status,'partial',variant);
    assert.equal(a.cancels.length,1,variant);
    assert.equal(a.received.length,0,variant);
    assert.equal(h.goalResumes.length,0,variant);
  }
});

test('finalized stop: another root taking over must not strand a goal processing a late receipt', async t => {
  const h = await setup(t, {install() {
    receipt(a);
    other.startTurn(ownerMsg());
    return {application:'applied',changed:true};
  }});
  const a = researchGoal(h);
  const other = h.register(makeAgent('takeover',{status:'running'}));
  const batch = await h.queue([await h.pack('first'),await h.pack('second')]);
  await h.current.settled();
  const result = await h.status(batch.id);
  assert.equal(result.status,'partial');
  assert.equal(other.cancels.length,1);
  assert.equal(other.status,'running');
  assert.equal(a.received.length,1);
  assert.deepEqual(result.continuation.goals,{expected:1,armed:1});
});

test('finalized stop: delivery reservation rechecks a just-arrived job receipt, not a new owner steer', async t => {
  let fired = false;
  const h = await setup(t, {hooks:{beforeLedgerWrite(store) {
    if (fired || !store.batches[store.latestId]?.continuation?.needsReview) return;
    fired = true;
    receipt(a,'tool-jobs');
    a.log.push({type:'user/message',data:scheduleChangeNotice()});
    receipt(b,'tool-jobs');
    b.inject(ownerMsg());
    c.log.push({type:'job/settled',data:{jobId:'quiet-job',owner:c.id}});
    c.inject({...ownerMsg(),source:{kind:'tool-jobs',form:'notice'}});
  }}});
  const a = researchGoal(h);
  const b = researchGoal(h,'other');
  const c = researchGoal(h,'quiet');
  const batch = await h.queue([await h.pack('claim-race')]);
  await h.current.settled();
  const result = await h.status(batch.id);
  assert.equal(fired,true);
  assert.equal(a.cancels.length,2);
  assert.equal(b.cancels.length,1);
  assert.equal(b.received.length,0);
  assert.equal(a.received.length,1);
  assert.equal(c.received.length,1);
  assert.deepEqual(result.continuation.goals,{expected:2,armed:2});
});

test('finalized stop: the exact next goal round of an idle job parent pauses and rearms at its new revision', async t => {
  const h = await setup(t, {install() {
    const message = {...ownerMsg(),source:{kind:'goal',goalId:'waiting',revision:7,round:3}};
    parent.startTurn(message);
    parent.inbox.nextTurn.shift();
    parent.log.push({type:'agent/inbox/spliced',data:{target:'next-turn',start:0,removedCount:1,inserted:[]}},
      {type:'step/start',data:{turn:2,step:1}}, {type:'user/message',data:message});
    h.goalsMap.get(parent.id).roundsStarted = 3;
    return {application:'applied',changed:true};
  }});
  const parent = h.register(makeAgent('job-parent',{status:'idle',onCancel(a) {
    const goal = h.services.goals.pause(a);
    a.log.at(-1).data.goal = goal;
  }}));
  parent.log.push({type:'turn/end',data:{turn:1,reason:{kind:'completed'}}});
  h.goalsMap.set(parent.id,{id:'waiting',phase:'active',activation:'armed',revision:7,roundsStarted:2,maxGoalRounds:16});
  h.jobs.push({id:'late-job',owner:parent.id,status:'running'});
  const batch = await h.queue([await h.pack('idle-goal')]);
  await h.current.settled();
  assert.equal(parent.cancels.length,1);
  assert.equal(parent.received.length,1);
  assert.deepEqual(h.goalResumes,[{sessionId:parent.id,goalId:'waiting',revision:9}]);
  assert.deepEqual((await h.status(batch.id)).continuation.goals,{expected:1,armed:1});
});

test('finalized stop: a cold restart retains only unconsumed receipts on an interrupted root', async t => {
  const h = await setup(t, {
    install() {
      receipt(a,'subagent-settled',{second:true});
      idle.inject({...ownerMsg(),source:{kind:'tool-jobs',form:'notice'}});
      return {application:'restart-required',changed:true};
    },
    desktop:{async restart(check,_signal,invoked) {
      assert.equal(await check(),true);
      await invoked();
      return 'requested';
    }},
  });
  const a = researchGoal(h);
  const idle = h.register(makeAgent('unrelated',{status:'running'}));
  idle.cancel({kind:'user'},{keepInbox:true});
  const batch = await h.queue([await h.pack('cold-settlement')],{waitTimeoutMs:5_000});
  await h.current.settled();
  assert.equal((await h.status(batch.id)).restart.status,'requested');
  const expected = a.inbox.nextStep.map(m => m.id);
  assert.equal(expected.length,1);
  h.current.stop();
  h.bundles.push({name:'cold-settlement',version:'1.0.0',installed:true,enabled:true,rows:[{entryId:'e1',moduleName:'cold-settlement'}]});
  for (const agent of [a,idle]) {
    agent.cancel({kind:'disposed'},{keepInbox:false});
    agent.log.push({type:'session/end-seed',data:{inherited:false}});
  }
  h.live.length = 0;
  const next = h.mount('0.1.33','proc-2');
  await next.settled();
  assert.equal(a.received.length,1);
  assert.deepEqual(a.inbox.nextStep.map(m=>m.id),expected);
  assert.equal(idle.received.length,0);
  assert.equal(idle.inbox.nextStep.length,0);
  await h.services.sessionController.resolveAgent(h.root.id);
  assert.deepEqual((await h.status(batch.id,next)).continuation,{persisted:1,needsReview:0,goals:{expected:1,armed:1}});
});

test('fast receipt finishing before the first stop is finalized preserves only the original upgrade pause', async t => {
  const h = await setup(t);
  const a = researchGoal(h);
  const b = researchGoal(h,'manual');
  const c = researchGoal(h,'owner');
  for (const root of [a,b,c]) {
    const cancel = root.cancel;
    root.cancel = (...args) => {
      cancel(...args);
      if (root === b) h.services.goals.pause(b);
      if (root === c) root.log.push({type:'user/message',data:ownerMsg()});
      receipt(root,'subagent-settled',{complete:true});
    };
  }
  const batch = await h.queue([await h.pack('fast-receipt')]);
  await h.current.settled();
  assert.equal(a.received.length,1);
  assert.equal(b.received.length,0);
  assert.equal(c.received.length,0);
  assert.deepEqual((await h.status(batch.id)).continuation,{persisted:1,needsReview:0,goals:{expected:1,armed:1}});
});

test('passive [SCHEDULE CHANGE], working-directory, and manually stopped root inboxes never deadlock conservative (interrupt: false) installs or restarts', async t => {
  let restarted = 0;
  const h = await setup(t, {
    desktop: {
      ready: async () => true,
      restart: async (check, _signal, invoked) => {
        if (await check()) { await invoked(); restarted++; return 'requested'; }
        return 'interrupted';
      },
    },
    install: () => ({ changed: true, application: 'restart-required', stage: 'enable' }),
  });
  h.services.schedule = { list: async () => ({ total: 0, items: [] }) };

  // Reproduces the exact "创收事业部" [SCHEDULE CHANGE] deadlock on an idle unarchived root
  const idleScheduleRoot = h.register(makeAgent('idle-schedule-root', { status: 'idle' }));
  idleScheduleRoot.inbox.nextStep.push(scheduleChangeNotice(), cwdNotice());

  // Also test a manually stopped root (aborted/user) with leftover inbox
  const stoppedRoot = h.register(makeAgent('stopped-root', { status: 'running' }));
  stoppedRoot.cancel({ kind: 'user' }, { keepInbox: true });
  stoppedRoot.inbox.nextStep.push(ownerMsg('stale steering'));

  const batch = await h.queue([await h.pack('cold')], { interrupt: false });
  const final = await h.settled(batch.id);
  assert.equal(final.status, 'restart-required');
  await until(() => restarted, n => n === 1);
  await h.current.settled();
  assert.equal(idleScheduleRoot.received.length, 0);
  assert.equal(stoppedRoot.received.length, 0);
});

test('default interrupt mode restart-required holds checkpoint across install, bypasses draft/notice/schedule gates, preserves queued owner prompt across real teardown and resumes once in new process', async t => {
  let restartCalls = 0;
  let wokeBeforeRestart = false;
  const h = await setup(t, {
    stopGraceMs: 15,
    desktop: {
      notify: async () => false, // Desktop window hidden/minimized -> unconfirmed notice must NOT block force restart
      ready: async () => false, // Unsent draft in another tab -> must NOT block force restart
      async restart(check, _signal, invoked) {
        assert.equal(await check(), true);
        wokeBeforeRestart = [codexRoot, agyRoot, goalRoot, h.root].some(a => a.received.length > 0);
        await invoked();
        restartCalls++;
        return 'requested';
      },
    },
    install: () => ({ changed: true, application: 'restart-required', stage: 'enable' }),
  });
  // Due schedule in 5 seconds must NOT block force restart
  h.services.schedule = { list: async () => ({ total: 1, items: [{ scheduledAt: new Date(Date.now() + 5_000).toISOString(), executionActive: false }] }) };

  h.root.status = 'running'; // Initiator still running past stopGraceMs -> stopped and resumed too
  h.root.log.push({ type: 'step/start', data: { turn: 1, step: 1 } }, { type: 'user/message', surfaceOp: 'append', data: ownerMsg('init') });
  const codexRoot = h.register(makeAgent('codex-root', { provider: 'codex', status: 'running' }));
  codexRoot.log.push({ type: 'step/start', data: { turn: 1, step: 1 } }, { type: 'user/message', surfaceOp: 'append', data: ownerMsg('codex') });
  const agyRoot = h.register(makeAgent('agy-root', { provider: 'antigravity', model: 'gemini-4-neon', status: 'running' }));
  agyRoot.log.push({ type: 'step/start', data: { turn: 1, step: 1 } }, { type: 'user/message', surfaceOp: 'append', data: ownerMsg('agy') });
  const humanQueued = ownerMsg('secret queued human follow-up', 'human-queued-1');
  agyRoot.queueTurn(humanQueued);

  const goalRoot = h.register(makeAgent('goal-root', {
    provider: 'deepseek', status: 'running',
    onCancel: agent => h.services.goals.pause(agent),
  }));
  goalRoot.log.push(
    { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
    { type: 'turn/start', data: { turn: 2 } },
    { type: 'user/message', surfaceOp: 'append', data: { id: 'g-r2', role: 'user', source: { kind: 'goal', goalId: 'goal-2', round: 1 }, content: [{ type: 'text', text: 'goal round 1' }] } },
    { type: 'step/start', data: { turn: 2, step: 1 } },
  );
  h.goalsMap.set(goalRoot.id, { id: 'goal-2', phase: 'active', activation: 'armed', revision: 1, roundsStarted: 1, maxGoalRounds: 10 });
  const awaitingJob = h.register(makeAgent('waiting-job', {status:'idle'}));
  h.goalsMap.set(awaitingJob.id, {id:'pending-goal',phase:'active',activation:'armed',revision:3,roundsStarted:2,maxGoalRounds:8});
  h.jobs.push({id:'job-waited-on',owner:awaitingJob.id,status:'running'});

  const batch = await h.queue([await h.pack('cold-pkg', '2.0.0')]);
  await until(() => restartCalls, n => n === 1);
  await h.current.settled();

  assert.equal(wokeBeforeRestart, false, 'must NOT wake sessions between installBundle and Desktop restart');
  assert.equal((await h.status(batch.id)).restart.status, 'requested');
  assert.equal(codexRoot.received.length, 0);

  // The asynchronous native workspace recorder may finish after the exit snapshot.
  h.root.log.push({type: 'workspace/changes', data: {turn: 1}});

  // Verify ledger NEVER contains private prompt text (only { seq, id } pointer!)
  const preRestartLedger = await readFile(join(h.dataDir, 'ledger.json'), 'utf8');
  assert.doesNotMatch(preRestartLedger, /secret queued human follow-up/);

  // Simulate REAL dsh-agent-loop Desktop teardown: ready agents run cancel({ kind: 'disposed' }, { keepInbox: false })!
  h.current.stop();
  h.bundles.push({ name: 'cold-pkg', version: '2.0.0', installed: true, enabled: true, rows: [{ entryId: 'e1', moduleName: 'cold-pkg' }] });
  h.goalsMap.get(awaitingJob.id).activation = 'disarmed';
  for (const a of [h.root, codexRoot, agyRoot, goalRoot, awaitingJob]) {
    a.cancel({ kind: 'disposed' }, { keepInbox: false });
    a.log.push({ type: 'session/end-seed', data: { inherited: false } });
  }
  assert.equal(agyRoot.inbox.nextTurn.length, 0, 'real Desktop teardown wipes ready agents inboxes');
  h.live.length = 0;
  const next = h.mount('0.1.26', 'proc-2');
  await until(() => [h.root, codexRoot, agyRoot, goalRoot, awaitingJob].every(a => a.received.length === 1), Boolean);
  await next.settled();

  // agyRoot received continuation FIRST, and its restored queued human message stays queued right behind it in nextTurn!
  assert.equal(agyRoot.received.length, 1);
  assert.equal(agyRoot.received[0].source.kind, 'plugin:harness-restart');
  assert.equal(agyRoot.inbox.nextTurn.some(m => m.id === humanQueued.id && m.content[0].text === 'secret queued human follow-up'), true);
  assert.equal(h.goalsMap.get(goalRoot.id).phase, 'active');
  assert.equal(h.goalsMap.get(goalRoot.id).activation, 'armed');

  const verified = await h.status(batch.id, next);
  assert.equal(verified.status, 'completed');
  assert.equal(verified.restart.status, 'verified');
  assert.equal(h.goalsMap.get(awaitingJob.id).activation,'armed');
  assert.deepEqual(verified.continuation, { persisted: 5, needsReview: 0, goals: {expected:2,armed:2} });
  const stored = JSON.parse(await readFile(join(h.dataDir, 'ledger.json'), 'utf8'));
  assert.equal(stored.checkpoint, undefined);
});

test('unavailable Desktop or failed, missing and timed out probes release the checkpoint and rearm the original goal once', async t => {
  for (const [reason, adapter] of [
    ['desktop_unavailable', undefined], ['desktop_unavailable', { preflight: undefined }],
    ['quit_unavailable', { preflight: async () => false }],
    ['probe_failed', { preflight: async () => { throw new Error('private diagnostic'); } }],
    ['probe_timeout', { preflight: () => new Promise(() => {}) }],
  ]) {
    let attempts = 0;
    const h = await setup(t, {
      root: makeAgent('owner', { status: 'running' }), preflightMs: 40,
      desktop: adapter && { ...adapter, restart: async () => { attempts++; return 'helper_failed'; } },
      install: () => ({ changed: true, application: 'restart-required' }),
    });
    const goal = researchGoal(h);
    const { id } = await h.queue([await h.pack('cold')]);
    await h.settled(id); await h.current.settled();
    const row = await h.status(id);
    assert.equal(row.status, 'restart-required');
    assert.deepEqual(row.restart, { status: 'manual_required', reason });
    assert.equal(row.desktopNoticeConfirmed, Boolean(adapter));
    assert.equal(attempts, 0);
    assert.match(row.nextStep, /正常退出.*无需重复安装/);
    assert.doesNotMatch(JSON.stringify(row), /private diagnostic/);
    if (adapter) {
      assert.equal(h.notices.length, 1);
      assert.match(h.notices[0].text, /自动重开不可用.*无需重复安装/);
    }
    assert.deepEqual(row.continuation, { persisted: 2, needsReview: 0, goals: { expected: 1, armed: 1 } });
    assert.equal(JSON.parse(await readFile(join(h.dataDir, 'ledger.json'), 'utf8')).checkpoint, undefined);
    h.current.stop(); await h.mount().settled();
    assert.equal(h.calls.length, 1);
    assert.equal(h.root.received.length, 1);
    assert.match(h.root.received[0].content[0].text, /仍需.*无需重复安装/);
    assert.equal(goal.received.length, 1);
    assert.equal(h.goalResumes.length, 1);
  }
});

test('cancelling during the probe wins over a late positive result', async t => {
  const probe = Promise.withResolvers();
  let attempts = 0;
  const h = await setup(t, {
    desktop: { preflight: () => probe.promise, async restart() { attempts++; } },
    install: () => ({ changed: true, application: 'restart-required' }),
  });
  const goal = researchGoal(h);
  const { id } = await h.queue([await h.pack('cancel')]);
  await until(() => h.status(id), row => row.restart?.status === 'waiting');
  assert.equal((await h.current.execute({ action: 'cancel', id }, h.exec())).status, 'restart_cancelled');
  probe.resolve(true);
  await h.current.settled();
  assert.equal((await h.status(id)).restart.status, 'cancelled');
  assert.equal(attempts, 0);
  assert.equal(goal.received.length, 1);
  assert.doesNotMatch(h.notices[0].text, /准备重开/);
});

test('HMR after a positive probe requires a fresh check before restoring the waiting restart', async t => {
  let probes = 0, attempts = 0;
  const h = await setup(t, {
    desktop: {
      async preflight() { return ++probes === 1; },
      async notify() { if (probes === 1) h.current.stop(); return true; },
      async restart() { attempts++; return 'helper_failed'; },
    },
    install: () => ({ changed: true, application: 'restart-required' }),
  });
  const goal = researchGoal(h);
  const { id } = await h.queue([await h.pack('hmr')]);
  await h.current.settled();
  const next = h.mount(); await next.settled();
  const row = await h.status(id, next);
  assert.equal(probes, 2);
  assert.equal(attempts, 0);
  assert.equal(row.desktopNoticeConfirmed, false);
  assert.deepEqual(row.restart, { status: 'manual_required', reason: 'quit_unavailable', manualNoticeConfirmed: true });
  assert.equal(goal.received.length, 1);
  assert.deepEqual(row.continuation.goals, { expected: 1, armed: 1 });
});

test('market probe failure leaves active sessions running and hot updates skip probing', async t => {
  let probes = 0, restarts = 0;
  const h = await setup(t, {
    previous: [{ name: 'market', version: '1.0.0', installed: true, enabled: true }],
    desktop: { async preflight() { probes++; return false; }, async restart() { restarts++; } },
  });
  await h.current.settled();
  const peer = h.register(makeAgent('market-peer', { status: 'running' }));
  for (const [version, application] of [['2.0.0', 'applied'], ['3.0.0', 'restart-required']]) {
    h.bundles[0].version = version;
    await h.emit('plugin-manager/operation', { id: randomUUID(), phase: 'settled', reason: 'install', target: 'market',
      version, application, changed: true });
  }
  await until(() => h.notices.length, Boolean);
  assert.match(h.notices[0].text, /自动重开不可用/);
  assert.equal(probes, 1);
  assert.equal(restarts, 0);
  assert.equal(peer.cancels.length, 0);
  assert.equal(peer.status, 'running');
});

test('failed or cancelled Desktop restart immediately resumes stopped roots in the same process', async t => {
  for (const outcome of ['cancelled', 'helper_failed', 'quit_unavailable', {status:'quit_unavailable',reason:'menu_not_seen'}]) {
    const root = makeAgent('initiator', {status: 'running'});
    const h = await setup(t, {
      root,
      desktop: {
        notify: async () => false,
        ready: async () => false,
        restart: async () => outcome,
      },
      install: () => {
        for (const agent of [root, peer]) agent.log.push({type: 'workspace/changes', data: {turn: 1}});
        foreign.log.push({type: 'workspace/changes', data: {turn: 2}});
        return { changed: true, application: 'restart-required', stage: 'enable' };
      },
    });
    const peer = h.register(makeAgent('peer', { status: 'running' }));
    const foreign = h.register(makeAgent('unrelated-turn', {status:'running'}));
    const batch = await h.queue([await h.pack('cold')]);
    await until(() => peer.received.length === 1, Boolean);
    await h.current.settled();
    const st = await h.status(batch.id);
    assert.equal(st.restart.status, outcome.status ?? outcome);
    assert.equal(st.restart.reason, outcome.reason);
    assert.equal(st.desktopNoticeConfirmed, false);
    assert.equal(st.restart.manualNoticeConfirmed, outcome === 'cancelled' ? undefined : false);
    assert.match(st.nextStep, /无需重复安装/);
    assert.match(root.received[0].content[0].text, /仍需.*无需重复安装/);
    assert.equal(peer.received.length, 1);
    assert.equal(root.received.length, 1);
    assert.equal(foreign.received.length, 0);
    assert.deepEqual(st.continuation, {persisted: 2, needsReview: 0});
  }
});

test('a continuity notice preserves normal restart planning eligibility but cannot supply it', async t => {
  const h = await setup(t);
  const source = {kind:'harness-task-continuity',form:'notice',summary:'Checking task continuity'};
  const human = h.register(makeAgent('human-continuity',{status:'running'}));
  human.log.push({type:'user/message',surfaceOp:'append',data:{source}});
  const solo = h.register(makeAgent('solo-continuity',{status:'running',userSource:source}));
  for (const agent of [human,solo]) agent.log.push({type:'step/end',data:{turn:1,step:1}});
  const rc = restartContinuation({get:key=>h.services[key]});
  assert.equal(rc.plan([human])[0].id,human.id);
  assert.equal(rc.plan([solo]),undefined);
});

test('user manual takeover, archival, and foreign-principal turns are respected during interrupt-and-resume', async t => {
  const h = await setup(t, {
    desktop: {
      notify: async () => true,
      ready: async () => false,
      async restart(check, _signal, invoked) {
        assert.equal(await check(), true);
        await invoked();
        // Simulate user manually starting a turn and archiving another session before recovery
        takenOver.log.push({ type: 'turn/start', data: { turn: 9 } });
        h.archived.push(archivedLater.id);
        return 'cancelled';
      },
    },
    install: () => ({ changed: true, application: 'restart-required', stage: 'enable' }),
  });

  const foreign = h.register(makeAgent('foreign', { status: 'running', userSource: { kind: 'user', rpcId: 'r', principal: { kind: 'remote' } } }));
  const takenOver = h.register(makeAgent('taken-over', { status: 'running' }));
  const archivedLater = h.register(makeAgent('archived-later', { status: 'running' }));
  const cleanPeer = h.register(makeAgent('clean-peer', { status: 'running' }));

  const batch = await h.queue([await h.pack('cold')]);
  await until(() => cleanPeer.received.length === 1, Boolean);
  await h.current.settled();

  assert.equal(foreign.status, 'idle');
  assert.equal(foreign.received.length, 0, 'foreign-principal turn must not be auto-resumed');
  assert.equal(takenOver.received.length, 0, 'session with manual user turn must not be auto-resumed');
  assert.equal(archivedLater.received.length, 0, 'session archived after stop must not be auto-resumed');
  assert.equal(cleanPeer.received.length, 1);
  assert.equal((await h.status(batch.id)).restart.status, 'cancelled');
});

test('self-upgrade HMR preserves checkpoint across unload: holds for restart-required, resumes on hot-apply', async t => {
  // Part A: hot-apply self-upgrade
  {
    const native = Promise.withResolvers();
    const h = await setup(t, {
      previous: [{ name: self, version: '0.1.25', installed: true, enabled: true }],
      install: () => native.promise,
    });
    const peer = h.register(makeAgent('peer-hot', { status: 'running' }));
    const batch = await h.queue([await h.pack(self, '0.1.26')]);
    await until(() => h.calls.length === 1, Boolean);
    assert.equal(peer.status, 'idle');
    assert.equal(peer.received.length, 0);

    // Simulate HMR unload of old fiber mid-install and mount of new fiber
    h.current.stop();
    h.bundles[0] = { name: self, version: '0.1.26', installed: true, enabled: true };
    const next = h.mount('0.1.26', 'proc-1');
    await delay(40);
    assert.equal(peer.received.length, 0, 'must not resume while install is still applying');
    native.resolve({ changed: true, application: 'applied', stage: 'enable', target: self });
    await until(() => peer.received.length === 1, Boolean);
    await next.settled();
    assert.equal((await h.status(batch.id, next)).status, 'completed');
  }

  // Part B: restart-required self-upgrade across HMR
  {
    const native = Promise.withResolvers();
    let restarted = 0;
    const h = await setup(t, {
      previous: [{ name: self, version: '0.1.25', installed: true, enabled: true }],
      desktop: {
        notify: async () => false,
        ready: async () => false,
        async restart(check, _signal, invoked) {
          assert.equal(await check(), true);
          assert.equal(peer.received.length, 0, 'must not wake peer before Desktop restart');
          await invoked();
          restarted++;
          return 'requested';
        },
      },
      install: () => native.promise,
    });
    const peer = h.register(makeAgent('peer-cold', { status: 'running' }));
    const batch = await h.queue([await h.pack(self, '0.1.26')]);
    await until(() => h.calls.length === 1, Boolean);
    h.current.stop();
    h.bundles[0] = { name: self, version: '0.1.26', installed: true, enabled: true, rows: [{ entryId: 'self', moduleName: self }] };
    const next = h.mount('0.1.26', 'proc-1');
    native.resolve({ changed: true, application: 'restart-required', stage: 'enable', target: self });
    await until(() => restarted === 1, Boolean);
    await next.settled();
    assert.equal(peer.received.length, 0);
    next.stop();
    const restartedProc = h.mount('0.1.26', 'proc-2');
    await until(() => peer.received.length === 1, Boolean);
    await restartedProc.settled();
  }
});

test('native/market UI update (default nativeForceRestart: true) stops running roots, restarts despite drafts/hidden window, and resumes after restart', async t => {
  let restarts = 0;
  const h = await setup(t, {
    previous: [{ name: 'market-plugin', version: '1.0.0', installed: true, enabled: true }],
    desktop: {
      notify: async () => false,
      ready: async () => false,
      async restart(check, _signal, invoked) {
        assert.equal(await check(), true);
        await invoked();
        restarts++;
        return 'requested';
      },
    },
  });
  await h.current.settled();

  const codexPeer = h.register(makeAgent('market-codex', { provider: 'codex', status: 'running' }));
  const agyPeer = h.register(makeAgent('market-agy', { provider: 'antigravity', model: 'gemini-4-neon', status: 'running' }));
  h.bundles[0].version = '2.0.0';
  await h.emit('plugin-manager/operation', {
    id: randomUUID(), phase: 'settled', reason: 'install', target: 'market-plugin',
    version: '2.0.0', application: 'restart-required', changed: true,
  });

  await until(() => restarts === 1, Boolean);
  assert.equal(codexPeer.status, 'idle');
  assert.equal(agyPeer.status, 'idle');
  assert.equal(codexPeer.received.length, 0);
  assert.equal(agyPeer.received.length, 0);

  h.current.stop();
  const next = h.mount('0.1.26', 'proc-2');
  await until(() => codexPeer.received.length === 1 && agyPeer.received.length === 1, Boolean);
  await next.settled();
});

test('step/start -> prepareCall window delays cancel until user/message commits so human input is never lost', async t => {
  const h = await setup(t);
  const peer = h.register(makeAgent('prepare-peer', { status: 'running' }));
  const prompt = ownerMsg('critical prompt in prepareCall', 'prep-msg-1');
  // Simulate dsh-agent-loop: claim removed message from inbox, step/start cleared claim, prepareCall not yet appended user/message!
  peer.log.push(
    { type: 'agent/inbox/spliced', data: { target: 'next-turn', start: 0, removedCount: 1, inserted: [] } },
    { type: 'step/start', data: { turn: 2, step: 1 } },
  );
  let committedBeforeCancel = false;
  const origCancel = peer.cancel;
  peer.cancel = (cause, opts) => {
    committedBeforeCancel = peer.log.some(ev => ev.type === 'user/message' && ev.data?.id === prompt.id);
    return origCancel(cause, opts);
  };
  // Append user/message 45ms later (simulating prepareCall finishing)
  const commitTimer = setTimeout(() => {
    peer.log.push({ type: 'user/message', surfaceOp: 'append', data: prompt });
  }, 45);
  t.after(() => clearTimeout(commitTimer));

  const batch = await h.queue([await h.pack('one')]);
  const final = await h.settled(batch.id);
  await h.current.settled();

  assert.equal(final.status, 'completed');
  assert.equal(committedBeforeCancel, true, 'must NOT cancel while step/start has uncommitted claimed user input');
  assert.equal(peer.received.length, 1);
});

test('mid-checkpoint TOCTOU new root, immutable stopSeq after manual stop, and explicit /goal user pause are all enforced', async t => {
  let injectNewRoot = true;
  let newRoot;
  const hooks = {
    beforeLedgerWrite(store) {
      if (injectNewRoot && store.checkpoint?.rows?.some(r => r.id === 'peer-a')) {
        injectNewRoot = false;
        // Brand-new root B starts running while checkpoint for A is being written!
        newRoot = h.register(makeAgent('peer-b', { status: 'running' }));
      }
    },
  };
  let restartStage = 0;
  const h = await setup(t, {
    hooks,
    desktop: {
      notify: async () => true,
      ready: async () => false,
      async restart(check, _signal, invoked) {
        assert.equal(await check(), true);
        await invoked();
        restartStage++;
        return 'cancelled';
      },
    },
    install() {
      // Between installBundle and waitForDesktop:
      // 1) User manually takes over peer-c, runs a turn, and manually clicks Stop!
      peerManual.log.push({ type: 'turn/start', data: { turn: 5 } }, { type: 'turn/end', data: { turn: 5, reason: { kind: 'aborted', reason: { kind: 'user' } } } });
      // 2) User explicitly pauses goal-disarmed (which was only disarmed by hook abort, NOT paused by driver!)
      h.services.goals.pause(goalUserPaused);
      return { changed: true, application: 'restart-required', stage: 'enable' };
    },
  });

  const peerA = h.register(makeAgent('peer-a', { status: 'running' }));
  const peerManual = h.register(makeAgent('peer-c', { status: 'running' }));
  const goalUserPaused = h.register(makeAgent('goal-user-paused', {
    status: 'running',
    // Normal user turn abort only disarms the goal (does NOT pause it)
    onCancel(agent) {
      const g = h.goalsMap.get(agent.id);
      h.goalsMap.set(agent.id, { ...g, activation: 'disarmed' });
    },
  }));
  h.goalsMap.set(goalUserPaused.id, { id: 'goal-u', phase: 'active', activation: 'armed', revision: 7, roundsStarted: 1, maxGoalRounds: 10 });

  const batch = await h.queue([await h.pack('cold')]);
  await until(() => restartStage === 1, Boolean);
  await h.current.settled();

  assert.ok(newRoot, 'new root B must have been spawned mid-checkpoint');
  assert.equal(peerA.received.length, 1, 'peer A resumed');
  assert.equal(newRoot.received.length, 1, 'new root B started mid-checkpoint must ALSO be recorded and resumed');
  assert.equal(peerManual.received.length, 0, 'second parkAll must NOT overwrite stopSeq after user manual stop');
  assert.equal(h.goalsMap.get(goalUserPaused.id).phase, 'paused', 'user explicit pause on disarmed goal must NEVER be re-armed');
  assert.equal(goalUserPaused.received.length, 0);
});

test('unappended foreign message in inbox blocks auto-resume; global unowned job never wakes unrelated last root', async t => {
  const h = await setup(t);
  // Foreign prompt returned to inbox.nextTurn by returnClaims() (never appended as user/message yet!)
  const foreignInboxPeer = h.register(makeAgent('foreign-inbox', { status: 'running' }));
  foreignInboxPeer.queueTurn({ id: 'for-1', role: 'user', content: [{ type: 'text', text: 'remote cmd' }], source: { kind: 'user', rpcId: 'r', principal: { kind: 'remote' } } });

  // Manually stopped idle peer that sits LAST in roster (must NOT inherit global unowned job!)
  const lastIdlePeer = h.register(makeAgent('last-idle', { status: 'running' }));
  lastIdlePeer.cancel({ kind: 'user' }, { keepInbox: true });

  // Simulate real dsh-jobs-local: jobs.list(caller) returns unowned jobs (owner: undefined) for EVERY caller!
  h.jobs.push({ id: 'global-job', status: 'running', owner: undefined });

  const batch = await h.queue([await h.pack('one')]);
  const final = await h.settled(batch.id);
  await h.current.settled();

  assert.equal(final.status, 'completed');
  assert.equal(h.killedJobs.some(j => j.jobId === 'global-job' && j.owner === undefined), true);
  assert.equal(foreignInboxPeer.status, 'idle');
  assert.equal(foreignInboxPeer.received.length, 0, 'unappended foreign message in inbox must block auto-resume');
  assert.equal(lastIdlePeer.received.length, 0, 'global unowned job must NEVER be attributed to the last idle root');
});

test('zero-row foreign batch releases parking; handoff blocks concurrent re-entry; external market restart is not swallowed during managed hot-apply', async t => {
  let marketRestarts = 0;
  const finishHot = Promise.withResolvers();
  let callNum = 0;
  const h = await setup(t, {
    previous: [{ name: 'market-ext', version: '1.0.0', installed: true, enabled: true }],
    desktop: {
      notify: async () => true,
      ready: async () => false,
      async restart(check, _signal, invoked) {
        if (await check()) { await invoked(); marketRestarts++; return 'requested'; }
        return 'interrupted';
      },
    },
    async install() {
      callNum++;
      if (callNum === 2) await finishHot.promise;
      return { changed: true, application: 'applied', stage: 'enable' };
    },
  });

  // Batch 1: ONLY a foreign-principal running session (0 eligible checkpoint rows!)
  const foreignOnly = h.register(makeAgent('foreign-only', { status: 'running', userSource: { kind: 'user', rpcId: 'x', principal: { kind: 'remote' } } }));
  const b1 = await h.queue([await h.pack('pkg-1')]);
  assert.equal((await h.settled(b1.id)).status, 'completed');
  await h.current.settled();
  assert.equal(foreignOnly.received.length, 0);

  // Batch 2: regular active root MUST NOT be blocked by leaked shared.parking from Batch 1!
  const activePeer = h.register(makeAgent('active-peer', { status: 'running' }));
  const b2 = await h.queue([await h.pack('pkg-2')]);
  await until(() => h.calls.length === 2, Boolean);
  // While Batch 2 is active/reporting, a third batch must be rejected by available()
  await assert.rejects(h.queue([await h.pack('pkg-3')]), /already active/);

  // Meanwhile an INDEPENDENT external Market UI update settles with restart-required!
  h.bundles[0].version = '2.0.0';
  await h.emit('plugin-manager/operation', {
    id: randomUUID(), phase: 'settled', reason: 'install', target: 'market-ext',
    version: '2.0.0', application: 'restart-required', changed: true,
  });
  await delay(50);
  assert.equal(marketRestarts, 0, 'external market update waits for managed hot-apply batch to finish');

  // Finish Batch 2 -> external market restart MUST NOT be swallowed; it runs right after!
  finishHot.resolve();
  assert.equal((await h.settled(b2.id)).status, 'completed');
  await until(() => marketRestarts === 1, Boolean);
  await h.current.settled();
});

test('flush failure/rejection never bypasses durability or deadlocks drain; hidden-window slow notify does not block force restart', async t => {
  let flushAttempts = 0;
  let restarted = 0, noticeStarted, noticeAborted;
  const h = await setup(t, {
    reportWaitMs: 5_000, // Real 5s reportWaitMs
    flush() {
      flushAttempts++;
      if (flushAttempts === 1) return false;
      if (flushAttempts === 2) throw new Error('disk busy');
      return true;
    },
    desktop: {
      // Simulate hidden Desktop window hanging notify until AbortSignal fires!
      notify: (_id, _text, signal) => {
        noticeStarted = performance.now();
        signal.addEventListener('abort', () => { noticeAborted = performance.now(); }, { once: true });
        return delay(10_000, false, { signal }).catch(() => false);
      },
      ready: async () => false,
      async restart(check, _signal, invoked) {
        if (await check()) { await invoked(); restarted++; return 'requested'; }
        return 'interrupted';
      },
    },
    install: () => ({ changed: true, application: 'restart-required', stage: 'enable' }),
  });

  const peer = h.register(makeAgent('flush-peer', { status: 'running' }));
  // Time the signal itself: Windows ACL setup before admission can take seconds.
  const batch = await h.queue([await h.pack('cold-flush')], { waitTimeoutMs: 2_500 });
  await until(() => restarted === 1, Boolean, 4_000);
  await h.current.settled();

  assert.ok(flushAttempts >= 3, 'failed and thrown flushes must be retried rather than bypassed or crashing drain');
  assert.ok(noticeAborted - noticeStarted < 1_200, 'force notice must abort near its 800 ms cap');
  assert.equal((await h.status(batch.id)).restart.status, 'requested');
  assert.equal(peer.status, 'idle');
});

test('AGY without own owner history excluded; stale goal & nextTurn passive notice sanitized; question_continued ignored in force mode; legacy ledger stays conservative', async t => {
  const h = await setup(t);
  // AGY session with ONLY a scheduled turn (no own direct owner input -> agy-local-lineage refuses plugin:harness-restart)
  const agyScheduledOnly = h.register(makeAgent('agy-sched-only', {
    provider: 'antigravity', model: 'gemini-4-neon', status: 'running',
    userSource: { kind: 'schedule' },
  }));

  // Session with stale claimed goal message + passive notice dumped into nextTurn by returnClaims()
  const agyMixed = h.register(makeAgent('agy-mixed', { provider: 'antigravity', model: 'gemini-4-neon', status: 'running' }));
  const staleGoal = { id: 'stale-goal-1', role: 'user', source: { kind: 'goal', goalId: 'g1', round: 2 }, content: [{ type: 'text', text: 'old goal round' }] };
  const passiveInNextTurn = scheduleChangeNotice();
  agyMixed.queueTurn(staleGoal);
  agyMixed.queueTurn(passiveInNextTurn);

  // Timed-out non-blocking ask_user_question (question_continued) must NOT deadlock force mode!
  h.services.sessionProjections = { snapshot: () => ({ values: { userQuestions: { active: [{ state: 'continued' }] } } }) };

  const batch = await h.queue([await h.pack('one')]);
  const final = await h.settled(batch.id);
  await h.current.settled();

  assert.equal(final.status, 'completed');
  assert.equal(agyScheduledOnly.status, 'idle');
  assert.equal(agyScheduledOnly.received.length, 0, 'AGY session without own owner input must not be resumed via plugin followup');
  assert.equal(agyMixed.received.length, 1);
  assert.equal(agyMixed.inbox.nextTurn.some(m => m.id === staleGoal.id), false, 'stale goal claim must be removed before followup');
  assert.equal(agyMixed.inbox.nextTurn.some(m => m.id === passiveInNextTurn.id), false, 'passive displayNotice must be moved out of nextTurn');
  assert.equal(agyMixed.inbox.nextStep.some(m => m.id === passiveInNextTurn.id), true, 'passive displayNotice must be preserved in nextStep via inject');

  // Legacy pre-0.1.26 ledger entry (no `interrupt` property) stays conservative and does NOT interrupt running peer!
  h.current.stop();
  const peerLegacy = h.register(makeAgent('legacy-peer', { status: 'running' }));
  const legacyPack = await h.pack('legacy-pkg');
  const { inspectUpgradeArchive } = await import('../safe-idle-upgrade-storage.js');
  const legacyItem = await inspectUpgradeArchive(legacyPack, new AbortController().signal);
  const legacyId = randomUUID();
  const ledgerFile = join(h.dataDir, 'ledger.json');
  const store = JSON.parse(await readFile(ledgerFile, 'utf8'));
  store.latestId = legacyId;
  store.batches[legacyId] = {
    id: legacyId, runId: 'proc-legacy', status: 'queued', rootId: h.root.id, callerId: h.root.id,
    deadline: Date.now() + 200, enabled: true, reportMessageId: randomUUID(), report: { status: 'pending' },
    items: [{ ...legacyItem, status: 'queued' }],
  };
  await writeFile(ledgerFile, JSON.stringify(store));
  const next = h.mount('0.1.26', 'proc-legacy');
  await delay(60);
  assert.equal(peerLegacy.status, 'running', 'legacy pre-0.1.26 batch without interrupt flag must stay conservative');
  peerLegacy.status = 'idle';
  next.stop();
});

test('P0-1: exit-boundary inbox preservation never resurrects removed Q, preserves edited Q-edited, restores next-step steering before wrapper, and preserves idle manually-stopped root without waking', async t => {
  let restarts = 0;
  let removedPeer, editedPeer, steerPeer, idleManualRoot;
  const qRemoved = ownerMsg('withdrawn prompt', 'q-removed');
  const qOrig = ownerMsg('old version', 'q-orig');
  const qEdited = ownerMsg('edited version', 'q-edited');
  const steerMsg = ownerMsg('stop and adjust now', 'steer-1');
  const nextTurnMsg = ownerMsg('afterward do X', 'next-turn-1');
  const qManual = ownerMsg('manual root queued prompt', 'q-manual');

  const h = await setup(t, {
    desktop: {
      notify: async () => true,
      ready: async () => false,
      async restart(check, _signal, invoked) {
        assert.equal(await check(), true);
        await invoked();
        restarts++;
        return 'requested';
      },
    },
    install() {
      // During install (BEFORE Desktop exit):
      // 1) User withdraws qRemoved from removedPeer
      assert.equal(removedPeer.inbox.remove(qRemoved.id), true);
      // 2) User edits qOrig -> qEdited on editedPeer
      assert.equal(editedPeer.inbox.remove(qOrig.id), true);
      editedPeer.inbox.append('next-turn', qEdited);
      return { changed: true, application: 'restart-required', stage: 'enable' };
    },
  });

  removedPeer = h.register(makeAgent('removed-peer', { status: 'running' }));
  removedPeer.log.push({ type: 'step/start', data: { turn: 1, step: 1 } }, { type: 'user/message', surfaceOp: 'append', data: ownerMsg('run') });
  removedPeer.queueTurn(qRemoved);

  editedPeer = h.register(makeAgent('edited-peer', { status: 'running' }));
  editedPeer.log.push({ type: 'step/start', data: { turn: 1, step: 1 } }, { type: 'user/message', surfaceOp: 'append', data: ownerMsg('run') });
  editedPeer.queueTurn(qOrig);

  steerPeer = h.register(makeAgent('steer-peer', { status: 'running' }));
  steerPeer.log.push({ type: 'step/start', data: { turn: 1, step: 1 } }, { type: 'user/message', surfaceOp: 'append', data: ownerMsg('run') });
  steerPeer.inject(steerMsg);
  steerPeer.queueTurn(nextTurnMsg);

  // Capture what nextStep holds at the exact moment steerPeer.followup(wrapper) fires!
  let nextStepAtWakeup = [];
  const origFollowup = steerPeer.followup;
  steerPeer.followup = msg => {
    if (msg.source?.kind === 'plugin:harness-restart') nextStepAtWakeup = steerPeer.inbox.nextStep.map(m => m.id);
    return origFollowup(msg);
  };

  // Idle manually-stopped root holding queued owner prompt
  idleManualRoot = h.register(makeAgent('idle-manual', { status: 'running' }));
  idleManualRoot.cancel({ kind: 'user' }, { keepInbox: true });
  idleManualRoot.queueTurn(qManual);

  const batch = await h.queue([await h.pack('cold-p01', '2.0.0')]);
  await until(() => restarts === 1, Boolean);
  await h.current.settled();

  // Simulate real Desktop teardown wiping every agent's inbox!
  h.current.stop();
  h.bundles.push({ name: 'cold-p01', version: '2.0.0', installed: true, enabled: true, rows: [{ entryId: 'e1', moduleName: 'cold-p01' }] });
  for (const a of [removedPeer, editedPeer, steerPeer, idleManualRoot]) {
    a.cancel({ kind: 'disposed' }, { keepInbox: false });
    a.log.push({ type: 'session/end-seed', data: { inherited: false } });
  }
  assert.equal(idleManualRoot.inbox.nextTurn.length, 0);
  h.live.length = 0;

  const next = h.mount('0.1.26', 'proc-2');
  await until(() => [removedPeer, editedPeer, steerPeer].every(a => a.received.length === 1), Boolean);
  await next.settled();

  // 1) Removed Q is NEVER resurrected!
  assert.equal(removedPeer.inbox.nextTurn.some(m => m.id === qRemoved.id), false, 'manually removed prompt must never resurrect');
  assert.equal(removedPeer.received[0].source.kind, 'plugin:harness-restart');

  // 2) Edited Q-edited IS preserved and old Q is NOT!
  assert.equal(editedPeer.inbox.nextTurn.some(m => m.id === qEdited.id), true, 'edited prompt must survive teardown');
  assert.equal(editedPeer.inbox.nextTurn.some(m => m.id === qOrig.id), false);

  // 3) next-step steering was restored into nextStep BEFORE followup(wrapper), while next-turn stays behind wrapper!
  assert.deepEqual(nextStepAtWakeup, [steerMsg.id], 'next-step steering must be restored to nextStep ahead of wrapper');
  assert.equal(steerPeer.inbox.nextTurn.some(m => m.id === nextTurnMsg.id), true);

  // 4) Idle manually-stopped root got its inbox restored WITHOUT waking up!
  assert.equal(idleManualRoot.status, 'idle', 'idle manually-stopped root must stay idle');
  assert.equal(idleManualRoot.received.length, 0, 'idle manually-stopped root must NOT be woken');
  assert.deepEqual(idleManualRoot.inbox.nextTurn.map(m => m.id), [qManual.id], 'idle manually-stopped root inbox must be preserved');
});

test('P0-2: first-turn preStep race on Antigravity (owner claimed, not yet appended) and Codex (no redundant wrapper turn)', async t => {
  const h = await setup(t);
  const agyPrompt = ownerMsg('first agy human prompt', 'agy-first-1');
  const codexPrompt = ownerMsg('first codex human prompt', 'codex-first-1');

  // Construct brand-new Turn 1 sessions currently inside agent/pre-step:
  // log has ONLY turn/start + inbox insert + inbox claim (NO user/message, NO step/start, inbox currently empty!)
  const makePreStepAgent = (id, provider, model, prompt) => {
    const a = makeAgent(id, { provider, model, status: 'running' });
    a.log.length = 0;
    a.log.push(
      { type: 'agent/inbox/spliced', data: { target: 'next-turn', start: 0, inserted: [prompt] } },
      { type: 'turn/start', data: { turn: 1 } },
      { type: 'agent/inbox/spliced', data: { target: 'next-turn', start: 0, removedCount: 1, inserted: [] } },
    );
    const baseCancel = a.cancel;
    a.cancel = (cause, opts = {}) => {
      // Simulate dsh-agent-loop returnClaims() returning the claimed prompt to next-turn head before turn/end!
      if (opts.keepInbox && a.status !== 'idle') {
        a.inbox.nextTurn.unshift(prompt);
        a.log.push({ type: 'agent/inbox/spliced', data: { target: 'next-turn', start: 0, inserted: [prompt] } });
      }
      return baseCancel(cause, opts);
    };
    return h.register(a);
  };

  const agyFirst = makePreStepAgent('agy-first', 'antigravity', 'gemini-4-neon', agyPrompt);
  const codexFirst = makePreStepAgent('codex-first', 'codex', 'gpt-6.3-astra', codexPrompt);

  const batch = await h.queue([await h.pack('hot-p02')]);
  const final = await h.settled(batch.id);
  await h.current.settled();

  assert.equal(final.status, 'completed');
  // AGY was NOT dropped (rows !== 0) and woke directly with its original owner prompt!
  assert.equal(agyFirst.received.length, 1, 'Antigravity first-turn preStep must resume directly once');
  assert.equal(agyFirst.received[0].id, agyPrompt.id);
  // Codex woke directly with its original owner prompt with ZERO redundant plugin:harness-restart wrapper!
  assert.equal(codexFirst.received.length, 1, 'Codex first-turn preStep must not run a redundant wrapper turn');
  assert.equal(codexFirst.received[0].id, codexPrompt.id);
});

for (const operation of ['create','resume','edit','replace-paused','replace-disarmed','replace-active']) test(`upgrade checks a same-turn goal ${operation} during first save`,async t=>{
  const replaced=operation.startsWith('replace-');
  const next={id:'g-io',phase:'active',activation:'armed',revision:operation==='create'?1:2,roundsStarted:0,maxGoalRounds:8};
  let changed=false;
  const hooks={beforeLedgerWrite(data){
    if(changed||!data.checkpoint?.rows.some(r=>r.id==='update-during-io'))return;
    changed=true;h.goalsMap.set(peer.id,next);
    if(replaced)peer.log.push({type:'goal/change',data:{operation:'clear'}});
    peer.log.push({type:'goal/change',data:{operation:replaced?'create':operation,goal:next}});
  }};
  const h=await setup(t,{hooks});
  const peer=h.register(makeAgent('update-during-io',{status:'running',onCancel(a){
    h.goalsMap.set(a.id,{...h.goalsMap.get(a.id),activation:'disarmed'});
  }}));
  peer.log.push({type:'step/start',data:{turn:1,step:1}},{type:'user/message',surfaceOp:'append',data:ownerMsg('review')});
  if(operation!=='create')h.goalsMap.set(peer.id,{...next,revision:1,id:replaced?'prior':next.id,
    phase:operation==='replace-paused'?'paused':'active',activation:operation==='resume'||replaced&&operation!=='replace-active'?'disarmed':'armed'});
  const batch=await h.queue([await h.pack('io-'+operation)]);
  assert.equal((await h.settled(batch.id)).status,'completed');await h.current.settled();
  assert.ok(changed);
  if(replaced){assert.deepEqual(h.goalResumes,[]);return;}
  assert.equal(h.goalsMap.get(peer.id).activation,'armed');
  assert.deepEqual(h.goalResumes,[{sessionId:peer.id,goalId:next.id,revision:next.revision+1}]);
});

test('voluntary goal wait during checkpoint I/O is not an upgrade-owned disarm',async t=>{
  let held=false;
  const hooks={beforeLedgerWrite(data){
    if(held||!JSON.stringify(data).includes('g-wait'))return;
    held=true;
    h.goalsMap.set(peer.id,{...h.goalsMap.get(peer.id),activation:'disarmed'});
  }};
  const h=await setup(t,{hooks});
  const peer=h.register(makeAgent('wait-before-cancel',{status:'running'}));
  peer.log.push({type:'step/start',data:{turn:1,step:1}},{type:'user/message',surfaceOp:'append',data:ownerMsg('review')});
  h.goalsMap.set(peer.id,{id:'g-wait',phase:'active',activation:'armed',revision:1,roundsStarted:1,maxGoalRounds:5});
  const batch=await h.queue([await h.pack('wait-race')]);
  assert.equal((await h.settled(batch.id)).status,'completed');await h.current.settled();
  assert.equal(held,true);assert.equal(h.goalsMap.get(peer.id).activation,'disarmed');
  assert.equal(h.goalsMap.get(peer.id).revision,1);
});

test('P0-3: ordinary-turn disarmed /goal never swallows user explicit pause during stop; user new turn between parkAll #1 and #2 triggers takeover yield without re-cancelling', async t => {
  // Part A: ordinary user turn with armed goal -> hook disarms (rev 7) -> user explicitly pauses (rev 8) while slowPeer is still stopping
  {
    const h = await setup(t);
    const goalPeer = h.register(makeAgent('ord-goal', {
      status: 'running',
      onCancel(agent) {
        // Ordinary user turn: goal-round-driver ONLY disarms (revision stays 7)
        const g = h.goalsMap.get(agent.id);
        h.goalsMap.set(agent.id, { ...g, activation: 'disarmed' });
      },
    }));
    goalPeer.log.push({ type: 'step/start', data: { turn: 1, step: 1 } }, { type: 'user/message', surfaceOp: 'append', data: ownerMsg('normal chat') });
    h.goalsMap.set(goalPeer.id, { id: 'g-ord', phase: 'active', activation: 'armed', revision: 7, roundsStarted: 1, maxGoalRounds: 10 });

    let pauseFired = false;
    const slowPeer = h.register(makeAgent('slow-peer', { status: 'running' }));
    const origSlowCancel = slowPeer.cancel;
    slowPeer.cancel = (cause, opts) => {
      if (!pauseFired) {
        pauseFired = true;
        // User explicitly clicks Pause on goalPeer (rev 7 -> rev 8, paused) BEFORE slowPeer finishes stopping!
        h.services.goals.pause(goalPeer);
      }
      return origSlowCancel(cause, opts);
    };

    const batch = await h.queue([await h.pack('hot-goal')]);
    assert.equal((await h.settled(batch.id)).status, 'completed');
    await h.current.settled();

    assert.equal(h.goalsMap.get(goalPeer.id).phase, 'paused', 'user explicit pause during stop must NEVER be re-armed');
    assert.equal(h.goalsMap.get(goalPeer.id).revision, 8);
  }

  // Part B: user starts a brand-new running turn on takeoverPeer between installBundle and waitForDesktop
  {
    let restarts = 0;
    let takeoverPeer, otherPeer;
    const h = await setup(t, {
      desktop: {
        notify: async () => true,
        ready: async () => false,
        async restart() { restarts++; return 'requested'; },
      },
      install() {
        // User manually takes over takeoverPeer with a new running turn during install!
        takeoverPeer.log.push({ type: 'turn/start', data: { turn: 2 } }, { type: 'user/message', surfaceOp: 'append', data: ownerMsg('brand new user work') });
        takeoverPeer.status = 'running';
        return { changed: true, application: 'restart-required', stage: 'enable' };
      },
    });
    takeoverPeer = h.register(makeAgent('takeover-peer', { status: 'running' }));
    otherPeer = h.register(makeAgent('other-peer', { status: 'running' }));

    const batch = await h.queue([await h.pack('cold-takeover')]);
    await until(() => otherPeer.received.length === 1, Boolean);
    await h.current.settled();

    assert.equal(restarts, 0, 'restart must yield when user starts a brand-new turn on a previously stopped root');
    assert.equal((await h.status(batch.id)).restart.status, 'interrupted');
    assert.equal(takeoverPeer.cancels.length, 1, 'user brand-new turn must NOT be cancelled a second time');
    assert.equal(takeoverPeer.status, 'running', 'user brand-new turn stays running');
    assert.equal(takeoverPeer.received.length, 0, 'superseded takeover peer must NOT receive plugin:harness-restart');
    assert.equal(otherPeer.received.length, 1, 'other previously stopped peer resumes cleanly');
  }
});

test('P1-1: per-root incremental finalization ensures already-stopped /goal and job-parent roots resume even when a stubborn peer forces timeout', async t => {
  const h = await setup(t);
  // Goal peer A in an actual goal round (driver pauses rev 3 -> rev 4 on hook abort)
  const goalPeerA = h.register(makeAgent('goal-a', {
    status: 'running',
    onCancel: agent => h.services.goals.pause(agent),
  }));
  goalPeerA.log.push(
    { type: 'turn/start', data: { turn: 2 } },
    { type: 'user/message', surfaceOp: 'append', data: { id: 'g-msg', role: 'user', source: { kind: 'goal', goalId: 'g-a', round: 2 }, content: [{ type: 'text', text: 'continue goal' }] } },
    { type: 'step/start', data: { turn: 2, step: 1 } },
  );
  h.goalsMap.set(goalPeerA.id, { id: 'g-a', phase: 'active', activation: 'armed', revision: 3, roundsStarted: 2, maxGoalRounds: 10 });

  // Idle parent B owning a running background job
  const jobParentB = h.register(makeAgent('job-parent-b', { status: 'idle' }));
  h.jobs.push({ id: 'job-b', status: 'running', owner: jobParentB.id });

  // Stubborn peer Z that ignores cancel() and never becomes idle
  const stubbornZ = h.register(makeAgent('stubborn-z', { status: 'running' }));
  stubbornZ.cancel = () => {};

  const batch = await h.queue([await h.pack('timeout-p11')], { waitTimeoutMs: 180 });
  const final = await h.settled(batch.id);
  await h.current.settled();

  assert.equal(final.status, 'timed_out');
  assert.equal(goalPeerA.received.length, 1, 'already-stopped goal root A must resume on timeout');
  assert.equal(h.goalsMap.get(goalPeerA.id).phase, 'active', 'goal A must be re-armed');
  assert.equal(h.goalsMap.get(goalPeerA.id).activation, 'armed');
  assert.equal(jobParentB.received.length, 1, 'idle job-parent B whose job was killed must resume on timeout');
});

test('P1-2: external market update waiting behind self-upgrade HMR survives unload and terminal plugin-manager unknown does not poison force restart', async t => {
  let marketRestarts = 0;
  const finishSelf = Promise.withResolvers();
  const h = await setup(t, {
    previous: [
      { name: self, version: '0.1.25', installed: true, enabled: true },
      { name: 'market-ext', version: '1.0.0', installed: true, enabled: true },
    ],
    desktop: {
      notify: async () => true,
      ready: async () => false,
      async restart(check, _signal, invoked) {
        if (await check()) { await invoked(); marketRestarts++; return 'requested'; }
        return 'interrupted';
      },
    },
    install: () => finishSelf.promise,
  });

  // Simulate an earlier failed native plugin-manager operation that emitted terminal phase: 'unknown' (NO settled!)
  await h.emit('plugin-manager/operation', { id: 'failed-native-op', phase: 'started' });
  await h.emit('plugin-manager/operation', { id: 'failed-native-op', phase: 'unknown' });

  // Start self-upgrade hot-apply batch
  const batch = await h.queue([await h.pack(self, '0.1.26')]);
  await until(() => h.calls.length === 1, Boolean);

  // External independent market update arrives while self-upgrade is applying!
  h.bundles[1].version = '2.0.0';
  await h.emit('plugin-manager/operation', {
    id: randomUUID(), phase: 'settled', reason: 'install', target: 'market-ext',
    version: '2.0.0', application: 'restart-required', changed: true,
  });
  await delay(40);
  assert.equal(marketRestarts, 0);

  // Self-upgrade triggers HMR unload of old fiber and mounts replacement fiber!
  h.current.stop();
  h.bundles[0] = { name: self, version: '0.1.26', installed: true, enabled: true };
  const next = h.mount('0.1.26', 'proc-1');
  finishSelf.resolve({ changed: true, application: 'applied', stage: 'enable', target: self });

  assert.equal((await h.settled(batch.id, next)).status, 'completed');
  // Replacement fiber MUST take over shared.nativeSaved and complete Desktop restart despite prior terminal 'unknown'!
  await until(() => marketRestarts === 1, Boolean);
  await next.settled();
});

test('R3-1: tray-menu check refreshes exit snapshot on withdrawal & same-ID edit; mixed owner+foreign idle root preserves owner Q; withdrawn preStep prompt skips contextless wrapper', async t => {
  let restarts = 0;
  let removedInTray, editedInTray, mixedIdle, withdrawnPreStep;
  const qWithdraw = ownerMsg('withdraw at tray menu', 'q-tray-withdraw');
  const qSameId = ownerMsg('original same id text', 'q-same-id');
  const qSameIdEdited = ownerMsg('edited same id text', 'q-same-id');
  const qMixedOwner = ownerMsg('owner msg in mixed queue', 'q-mixed-owner');
  const rMixedForeign = { id: 'r-mixed-foreign', role: 'user', content: [{ type: 'text', text: 'guest' }], source: { kind: 'user', rpcId: 'g', principal: { kind: 'remote' } } };
  const qUnstarted = ownerMsg('unstarted prompt withdrawn', 'q-unstarted');

  const h = await setup(t, {
    desktop: {
      notify: async () => true,
      ready: async () => false,
      async restart(check, _signal, invoked) {
        // User acts right while tray menu is opening (AFTER initial snapshot, BEFORE final check!):
        assert.equal(removedInTray.inbox.remove(qWithdraw.id), true);
        assert.equal(editedInTray.inbox.remove(qSameId.id), true);
        editedInTray.inbox.append('next-turn', qSameIdEdited);
        assert.equal(withdrawnPreStep.inbox.remove(qUnstarted.id), true);
        assert.equal(await check(), true);
        await invoked();
        restarts++;
        return 'requested';
      },
    },
    install: () => ({ changed: true, application: 'restart-required', stage: 'enable' }),
  });

  removedInTray = h.register(makeAgent('tray-removed', { status: 'running' }));
  removedInTray.log.push({ type: 'step/start', data: { turn: 1, step: 1 } }, { type: 'user/message', surfaceOp: 'append', data: ownerMsg('run') });
  removedInTray.queueTurn(qWithdraw);

  editedInTray = h.register(makeAgent('tray-edited', { status: 'running' }));
  editedInTray.log.push({ type: 'step/start', data: { turn: 1, step: 1 } }, { type: 'user/message', surfaceOp: 'append', data: ownerMsg('run') });
  editedInTray.queueTurn(qSameId);

  // Idle manually-stopped root holding BOTH an owner prompt and a foreign message
  mixedIdle = h.register(makeAgent('mixed-idle', { status: 'running' }));
  mixedIdle.cancel({ kind: 'user' }, { keepInbox: true });
  mixedIdle.queueTurn(qMixedOwner);
  mixedIdle.queueTurn(rMixedForeign);

  // Root aborted in preStep (hadCommittedStep = false) whose sole unstarted prompt gets withdrawn before Quit
  withdrawnPreStep = makeAgent('withdrawn-prestep', { status: 'running' });
  withdrawnPreStep.log.length = 0;
  withdrawnPreStep.log.push(
    { type: 'agent/inbox/spliced', data: { target: 'next-turn', start: 0, inserted: [qUnstarted] } },
    { type: 'turn/start', data: { turn: 1 } },
    { type: 'agent/inbox/spliced', data: { target: 'next-turn', start: 0, removedCount: 1, inserted: [] } },
  );
  const origCancel = withdrawnPreStep.cancel;
  withdrawnPreStep.cancel = (cause, opts = {}) => {
    if (opts.keepInbox && withdrawnPreStep.status !== 'idle') {
      withdrawnPreStep.inbox.nextTurn.unshift(qUnstarted);
      withdrawnPreStep.log.push({ type: 'agent/inbox/spliced', data: { target: 'next-turn', start: 0, inserted: [qUnstarted] } });
    }
    return origCancel(cause, opts);
  };
  h.register(withdrawnPreStep);

  await h.queue([await h.pack('cold-r31', '2.0.0')]);
  await until(() => restarts === 1, Boolean);
  await h.current.settled();

  // Simulate real Desktop teardown clearing every inbox
  h.current.stop();
  h.bundles.push({ name: 'cold-r31', version: '2.0.0', installed: true, enabled: true, rows: [{ entryId: 'e1', moduleName: 'cold-r31' }] });
  for (const a of [removedInTray, editedInTray, mixedIdle, withdrawnPreStep]) {
    a.cancel({ kind: 'disposed' }, { keepInbox: false });
    a.log.push({ type: 'session/end-seed', data: { inherited: false } });
  }
  h.live.length = 0;

  const next = h.mount('0.1.26', 'proc-2');
  await until(() => removedInTray.received.length === 1 && editedInTray.received.length === 1, Boolean);
  await next.settled();

  assert.equal(removedInTray.inbox.nextTurn.some(m => m.id === qWithdraw.id), false, 'tray-window withdrawal must NOT resurrect');
  assert.equal(editedInTray.inbox.nextTurn.some(m => m.id === qSameIdEdited.id && m.content[0].text === 'edited same id text'), true, 'tray-window same-ID edit must survive');
  assert.equal(mixedIdle.status, 'idle');
  assert.deepEqual(mixedIdle.inbox.nextTurn.map(m => m.id), [qMixedOwner.id], 'owner Q preserved while foreign message dropped');
  assert.equal(withdrawnPreStep.received.length, 0, 'withdrawn unstarted prompt must NOT receive a contextless wrapper');
});

test('R3-2: step 2 preStep claimed next-step steer returned to nextTurn by returnClaims is moved back to nextStep before wakeup', async t => {
  const h = await setup(t);
  const steerMsg = ownerMsg('adjust direction right now', 'steer-step2');
  const peer = makeAgent('steer-step2-peer', { status: 'running' });
  peer.log.push(
    { type: 'step/start', data: { turn: 1, step: 1 } },
    { type: 'step/end', data: { turn: 1, step: 1 } },
    { type: 'agent/inbox/spliced', data: { target: 'next-step', start: 0, inserted: [steerMsg] } },
    // Step 2 preStep claimed steerMsg from next-step:
    { type: 'agent/inbox/spliced', data: { target: 'next-step', start: 0, removedCount: 1, inserted: [] } },
  );
  const origCancel = peer.cancel;
  peer.cancel = (cause, opts = {}) => {
    // Real dsh-agent-loop returnClaims() always prepends claimed batch into next-turn!
    if (opts.keepInbox && peer.status !== 'idle') {
      peer.inbox.nextTurn.unshift(steerMsg);
      peer.log.push({ type: 'agent/inbox/spliced', data: { target: 'next-turn', start: 0, inserted: [steerMsg] } });
    }
    return origCancel(cause, opts);
  };
  let nextStepAtWakeup = [];
  const origFollowup = peer.followup;
  peer.followup = msg => {
    if (msg.source?.kind === 'plugin:harness-restart') nextStepAtWakeup = peer.inbox.nextStep.map(m => m.id);
    return origFollowup(msg);
  };
  h.register(peer);

  const batch = await h.queue([await h.pack('hot-r32')]);
  assert.equal((await h.settled(batch.id)).status, 'completed');
  await h.current.settled();

  assert.equal(peer.received.length, 1);
  assert.deepEqual(nextStepAtWakeup, [steerMsg.id], 'claimed next-step steer must be restored to nextStep ahead of wrapper');
  assert.equal(peer.inbox.nextTurn.some(m => m.id === steerMsg.id), false);
});

test('R3-3: user explicit pause arriving BEFORE hook turn/end settles on an active goal round drops the row and never rearms or wraps', async t => {
  const h = await setup(t);
  const goalPeer = makeAgent('goal-pre-end-pause', { status: 'running' });
  goalPeer.log.push(
    { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
    { type: 'turn/start', data: { turn: 2 } },
    { type: 'user/message', surfaceOp: 'append', data: { id: 'g-r33', role: 'user', source: { kind: 'goal', goalId: 'goal-r33', round: 1 }, content: [{ type: 'text', text: 'goal round 1' }] } },
    { type: 'step/start', data: { turn: 2, step: 1 } },
  );
  h.goalsMap.set(goalPeer.id, { id: 'goal-r33', phase: 'active', activation: 'armed', revision: 1, roundsStarted: 1, maxGoalRounds: 10 });

  // Simulate user clicking Pause while hook abort is unwinding:
  // log order becomes goal/change(pause) -> turn/end(aborted, hook)!
  const origCancel = goalPeer.cancel;
  goalPeer.cancel = (cause, opts) => {
    h.services.goals.pause(goalPeer);
    return origCancel(cause, opts);
  };
  h.register(goalPeer);

  const batch = await h.queue([await h.pack('hot-r33')]);
  assert.equal((await h.settled(batch.id)).status, 'completed');
  await h.current.settled();

  assert.equal(h.goalsMap.get(goalPeer.id).phase, 'paused', 'user pause before turn/end must remain paused');
  assert.equal(h.goalsMap.get(goalPeer.id).revision, 2);
  assert.equal(goalPeer.received.length, 0, 'user-paused goal must not receive wrapper continuation');
});

test('R3-4: runBatch consumes parked.takeover between packages without retrying to cancel the user brand-new turn', async t => {
  let peerTakeover, peerOther;
  let installCount = 0;
  const h = await setup(t, {
    install() {
      installCount++;
      if (installCount === 1) {
        // Between pkg-1 and pkg-2, user manually starts a brand-new running turn on peerTakeover!
        peerTakeover.log.push({ type: 'turn/start', data: { turn: 2 } }, { type: 'user/message', surfaceOp: 'append', data: ownerMsg('new user work between pkgs') });
        peerTakeover.status = 'running';
      }
      return { changed: true, application: 'applied', stage: 'enable' };
    },
  });
  peerTakeover = h.register(makeAgent('batch-takeover', { status: 'running' }));
  peerOther = h.register(makeAgent('batch-other', { status: 'running' }));

  const batch = await h.queue([await h.pack('pkg-1'), await h.pack('pkg-2')]);
  const final = await h.settled(batch.id);
  await h.current.settled();

  assert.equal(final.status, 'partial');
  assert.equal(final.items[0].status, 'applied');
  assert.equal(final.items[1].status, 'not_started');
  assert.equal(peerTakeover.cancels.length, 1, 'runBatch must NOT retry parkAll and cancel the user brand-new turn');
  assert.equal(peerTakeover.status, 'running');
  assert.equal(peerTakeover.received.length, 0);
  assert.equal(peerOther.received.length, 1, 'other stopped peer resumes cleanly');
});

test('R4-1: mid-save turn switch to new direct user turn triggers takeover without cancelling turn 2; internal subagent bounce refreshes and parks normally', async () => {
  // Part A: old turn completes during first ledger.save() and user starts brand-new turn 2 -> takeover: true, 0 cancels!
  {
    const id = 'mid-save-user';
    const log = [];
    const a = {
      id,
      status: 'idle',
      log,
      session: { id, header: { id, createdAt: 10 }, inheritedEventCount: 0, get seq() { return log.length; }, eventAt: i => log[i] },
      inbox: { nextTurn: [], nextStep: [] },
      model: { current: () => ({ provider: 'codex', model: 'gpt-6.3-astra' }) },
      cancels: 0,
      sent: [],
      start(n, source) {
        a.status = 'running';
        log.push(
          { type: 'turn/start', data: { turn: n } },
          { type: 'step/start', data: { turn: n, step: 1 } },
          { type: 'user/message', surfaceOp: 'append', data: { id: `req-${n}`, role: 'user', content: [{ type: 'text', text: `turn ${n}` }], source } },
        );
      },
      cancel(cause) {
        this.cancels++;
        this.status = 'idle';
        log.push({ type: 'turn/end', data: { turn: 2, reason: { kind: 'aborted', reason: cause } } });
      },
      followup(m) { this.sent.push(m.source?.kind); },
      whenIdle: async () => {},
      runMaintenance() {},
    };
    a.start(1, { kind: 'user', rpcId: 'owner-1' });
    const store = { batches: { b1: {} } }, shared = {};
    let saves = 0;
    const get = k => ({
      agents: { list: () => [a], get: x => (x === id ? a : undefined) },
      workspaceRegistry: { archivedSessionIds: [], list: () => [{ id: 'ws', sessionIds: [id] }] },
      sessions: { flush: async () => true },
      llm: { listProviders: () => [{ id: 'codex' }] },
    })[k];
    const activity = upgradeActivity(get, () => {}, () => {});
    const rc = restartContinuation({
      get, shared, signal: new AbortController().signal, warn: () => {}, freezeMessage: m => m, pollMs: 1,
      ledger: {
        read: async () => structuredClone(store),
        change: async cb => cb(store, async () => {
          if (++saves === 1) {
            a.log.push({ type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } });
            a.start(2, { kind: 'user', rpcId: 'owner-2' });
          }
        }),
      },
    });
    const res = await rc.parkAll('b1', { activity, stopTimeoutMs: 500 });
    assert.equal(res.ok, false);
    assert.equal(res.takeover, true);
    assert.equal(a.cancels, 0, 'brand-new user turn started during ledger.save must never be cancelled');
    assert.equal(a.status, 'running');
    assert.equal(store.checkpoint, undefined, 'superseded row must be removed from persisted checkpoint');
  }

  // Part B: old turn completes during first ledger.save() and subagent-settled bounce opens turn 2 -> NOT takeover, parked & resumed normally!
  {
    const id = 'mid-save-bounce';
    const log = [];
    const a = {
      id,
      status: 'idle',
      log,
      session: { id, header: { id, createdAt: 10 }, inheritedEventCount: 0, get seq() { return log.length; }, eventAt: i => log[i] },
      inbox: { nextTurn: [], nextStep: [] },
      model: { current: () => ({ provider: 'codex', model: 'gpt-6.3-astra' }) },
      cancels: 0,
      sent: [],
      start(n, source) {
        a.status = 'running';
        log.push(
          { type: 'turn/start', data: { turn: n } },
          { type: 'step/start', data: { turn: n, step: 1 } },
          { type: 'user/message', surfaceOp: 'append', data: { id: `req-${n}`, role: 'user', content: [{ type: 'text', text: `turn ${n}` }], source } },
        );
      },
      cancel(cause) {
        this.cancels++;
        this.status = 'idle';
        log.push({ type: 'turn/end', data: { turn: 2, reason: { kind: 'aborted', reason: cause } } });
      },
      followup(m) { this.sent.push(m.source?.kind); },
      whenIdle: async () => {},
      runMaintenance() {},
    };
    a.start(1, { kind: 'user', rpcId: 'owner-1' });
    const store = { batches: { b2: {} } }, shared = {};
    let saves = 0;
    const get = k => ({
      agents: { list: () => [a], get: x => (x === id ? a : undefined) },
      workspaceRegistry: { archivedSessionIds: [], list: () => [{ id: 'ws', sessionIds: [id] }] },
      sessions: { flush: async () => true },
      llm: { listProviders: () => [{ id: 'codex' }] },
    })[k];
    const activity = upgradeActivity(get, () => {}, () => {});
    const rc = restartContinuation({
      get, shared, signal: new AbortController().signal, warn: () => {}, freezeMessage: m => m, pollMs: 1,
      ledger: {
        read: async () => structuredClone(store),
        change: async cb => cb(store, async () => {
          if (++saves === 1) {
            a.log.push({ type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } });
            a.start(2, { kind: 'subagent-settled', subagentId: 'child-1' });
          }
        }),
      },
    });
    const res = await rc.parkAll('b2', { activity, stopTimeoutMs: 500 });
    assert.equal(res.ok, true);
    assert.equal(Boolean(res.takeover), false);
    assert.equal(a.cancels, 1);
    await rc.release('b2');
    assert.deepEqual(a.sent, ['plugin:harness-restart']);
  }
});

test('R4-2: next-step steer claimed during initial ledger.save() is captured synchronously before cancel and restored to nextStep ahead of wrapper', async () => {
  const id = 'late-steer-root';
  const steerMsg = ownerMsg('late steer during save', 'late-steer-id');
  const log = [
    { type: 'turn/start', data: { turn: 1 } },
    { type: 'step/start', data: { turn: 1, step: 1 } },
    { type: 'user/message', surfaceOp: 'append', data: ownerMsg('initial task') },
  ];
  let nextStepAtWakeup = [];
  const a = {
    id,
    status: 'running',
    log,
    session: { id, header: { id, createdAt: 10 }, inheritedEventCount: 0, get seq() { return log.length; }, eventAt: i => log[i] },
    inbox: {
      nextTurn: [],
      nextStep: [],
      append(target, msg) {
        (target === 'next-step' ? this.nextStep : this.nextTurn).push(msg);
        log.push({ type: 'agent/inbox/spliced', data: { target, start: 0, inserted: [msg] } });
      },
      remove(msgId) {
        for (const [target, arr] of [['next-step', this.nextStep], ['next-turn', this.nextTurn]]) {
          const idx = arr.findIndex(m => m.id === msgId);
          if (idx >= 0) {
            arr.splice(idx, 1);
            log.push({ type: 'agent/inbox/spliced', data: { target, start: idx, removedCount: 1, inserted: [], outcome: 'canceled' } });
            return true;
          }
        }
        return false;
      },
    },
    model: { current: () => ({ provider: 'codex', model: 'gpt-6.3-astra' }) },
    sent: [],
    cancel(cause, opts = {}) {
      if (opts.keepInbox && this.status !== 'idle') {
        // Real returnClaims() puts claimed next-step steer into next-turn!
        this.inbox.nextTurn.unshift(steerMsg);
        log.push({ type: 'agent/inbox/spliced', data: { target: 'next-turn', start: 0, inserted: [steerMsg] } });
      }
      this.status = 'idle';
      log.push({ type: 'turn/end', data: { turn: 1, reason: { kind: 'aborted', reason: cause } } });
    },
    followup(m) {
      if (m.source?.kind === 'plugin:harness-restart') nextStepAtWakeup = this.inbox.nextStep.map(x => x.id);
      this.sent.push(m.source?.kind);
    },
    whenIdle: async () => {},
    runMaintenance() {},
  };
  const store = { batches: { b3: {} } }, shared = {};
  let saves = 0;
  const get = k => ({
    agents: { list: () => [a], get: x => (x === id ? a : undefined) },
    workspaceRegistry: { archivedSessionIds: [], list: () => [{ id: 'ws', sessionIds: [id] }] },
    sessions: { flush: async () => true },
    llm: { listProviders: () => [{ id: 'codex' }] },
  })[k];
  const activity = upgradeActivity(get, () => {}, () => {});
  const rc = restartContinuation({
    get, shared, signal: new AbortController().signal, warn: () => {}, freezeMessage: m => m, pollMs: 1,
    ledger: {
      read: async () => structuredClone(store),
      change: async cb => cb(store, async () => {
        if (++saves === 1) {
          // Step 1 finishes and Step 2 pre-step claims steerMsg WHILE initial ledger.save() is in flight!
          log.push(
            { type: 'step/end', data: { turn: 1, step: 1 } },
            { type: 'agent/inbox/spliced', data: { target: 'next-step', start: 0, inserted: [steerMsg] } },
            { type: 'agent/inbox/spliced', data: { target: 'next-step', start: 0, removedCount: 1, inserted: [] } },
          );
        }
      }),
    },
  });
  const res = await rc.parkAll('b3', { activity, stopTimeoutMs: 500 });
  assert.equal(res.ok, true);
  assert.deepEqual(a.inbox.nextStep.map(m => m.id), [steerMsg.id]);
  assert.equal(a.inbox.nextTurn.length, 0);
  await rc.release('b3');
  assert.deepEqual(a.sent, ['plugin:harness-restart']);
  assert.deepEqual(nextStepAtWakeup, [steerMsg.id], 'late-claimed steer must be in nextStep ahead of wrapper');
});

test('resume the initiating owner after an exact denied goal reservation, never a manual takeover or a different round', async t => {
  const g = { id: 'in-flight', phase: 'active', activation: 'armed', revision: 2, roundsStarted: 0, maxGoalRounds: 10 };
  function rejected(agent, variant) {
    const source = {kind: 'goal', goalId: g.id, revision: 2, round: 1};
    if (variant === 'other goal') source.goalId = 'changed';
    if (variant === 'new revision') source.revision++;
    if (variant === 'wrong round') source.round++;
    const message = variant === 'owner' ? ownerMsg('new request') : {...ownerMsg('reserved'), source};
    agent.log.push(
      {type: 'agent/inbox/spliced', data: {target: 'next-turn', start: 0, inserted: [message]}},
      {type: 'turn/start', data: {turn: 2}},
      {type: 'agent/inbox/spliced', data: {target: 'next-turn', start: 0, removedCount: 1, inserted: [],
        ...(variant === 'withdrawn' && {outcome: 'canceled'})}},
    );
    if (variant === 'admitted') agent.log.push({type: 'step/start', data: {turn: 2, step: 1}});
    agent.log.push({type: 'turn/end', data: {turn: 2, reason: {kind: variant === 'manual' ? 'aborted' : 'blocked'}}});
    if (variant === 'paused') h.services.goals.pause(agent);
  }
  const create = variant => makeAgent(variant, {status: 'running', onCancel(agent) {
    h.goalsMap.set(agent.id, {...g, activation: 'disarmed'});
    if (variant !== 'late') rejected(agent, variant);
  }});
  const root = create('initiator');
  const h = await setup(t, {root, install: async () => { rejected(late, 'late'); return {application:'applied', changed:true}; }});
  const late = h.register(create('late'));
  const negative = ['new revision', 'other goal', 'wrong round', 'admitted', 'owner', 'withdrawn', 'manual', 'paused'].map(v => h.register(create(v)));
  for (const a of [root, late, ...negative]) h.goalsMap.set(a.id, {...g});
  const batch = await h.queue([await h.pack('hot-goal-race')]);
  await h.settled(batch.id);
  await h.current.settled();
  for (const agent of [root, late]) {
    assert.equal(agent.received.filter(m => m.source.kind === 'plugin:harness-restart').length, 1, agent.id);
    assert.equal(h.goalsMap.get(agent.id).activation, 'armed');
  }
  for (const agent of negative) {
    assert.equal(agent.received.length, 0, agent.id);
    assert.equal(h.goalsMap.get(agent.id).activation, 'disarmed', agent.id);
  }
});

test('R4-3: auto-goal round aborted in pre-step (hadCommittedStep=false) is rearmed via goals.resume without a redundant wrapper', async t => {
  const h = await setup(t);
  const goalMsg = {
    id: 'goal-prestep-msg',
    role: 'user',
    source: { kind: 'goal', goalId: 'goal-r43', round: 1 },
    content: [{ type: 'text', text: 'Continue goal round 1' }],
  };
  const goalPeer = makeAgent('goal-prestep-peer', { status: 'running' });
  // Turn 1 was owner creating goal; Turn 2 is an auto-goal round currently in pre-step (NO step/start yet!)
  goalPeer.log.push(
    { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
    { type: 'agent/inbox/spliced', data: { target: 'next-turn', start: 0, inserted: [goalMsg] } },
    { type: 'turn/start', data: { turn: 2 } },
    { type: 'agent/inbox/spliced', data: { target: 'next-turn', start: 0, removedCount: 1, inserted: [] } },
  );
  h.goalsMap.set(goalPeer.id, { id: 'goal-r43', phase: 'active', activation: 'armed', revision: 1, roundsStarted: 0, maxGoalRounds: 10 });

  const origCancel = goalPeer.cancel;
  goalPeer.cancel = (cause, opts = {}) => {
    if (opts.keepInbox && goalPeer.status !== 'idle') {
      goalPeer.inbox.nextTurn.unshift(goalMsg);
      goalPeer.log.push({ type: 'agent/inbox/spliced', data: { target: 'next-turn', start: 0, inserted: [goalMsg] } });
    }
    const res = origCancel(cause, opts);
    // Real goal-round-driver pauses synchronously on idle AFTER turn/end!
    h.services.goals.pause(goalPeer);
    return res;
  };
  h.register(goalPeer);

  const batch = await h.queue([await h.pack('hot-r43')]);
  assert.equal((await h.settled(batch.id)).status, 'completed');
  await h.current.settled();

  const liveGoal = h.goalsMap.get(goalPeer.id);
  assert.equal(liveGoal.phase, 'active', 'pre-step auto-goal must be resumed to active');
  assert.equal(liveGoal.activation, 'armed', 'pre-step auto-goal must be rearmed');
  assert.equal(goalPeer.received.length, 0, 'unstarted pre-step auto-goal should rearm directly without redundant wrapper');
  assert.equal(goalPeer.inbox.nextTurn.some(m => m.id === goalMsg.id), false, 'stale claimed goal reservation removed');
});

test('R4-4: tray-menu forceCheck detects withdrawal during its own refresh ledger.save() and retries so Q is never resurrected', async () => {
  const id = 'tray-mid-refresh';
  const qMsg = ownerMsg('withdraw during refresh save', 'q-mid-refresh');
  const tMsg = ownerMsg('withdraw before check', 't-mid-refresh');
  const log = [
    { type: 'turn/start', data: { turn: 1 } },
    { type: 'step/start', data: { turn: 1, step: 1 } },
    { type: 'user/message', surfaceOp: 'append', data: ownerMsg('prior work') },
    { type: 'turn/end', data: { turn: 1, reason: { kind: 'aborted', reason: { kind: 'user' } } } },
  ];
  const a = {
    id,
    status: 'idle',
    log,
    session: { id, header: { id, createdAt: 10 }, inheritedEventCount: 0, get seq() { return log.length; }, eventAt: i => log[i] },
    inbox: {
      nextTurn: [],
      nextStep: [],
      append(target, msg) {
        (target === 'next-step' ? this.nextStep : this.nextTurn).push(msg);
        log.push({ type: 'agent/inbox/spliced', data: { target, start: 0, inserted: [msg] } });
      },
      remove(msgId) {
        const idx = this.nextTurn.findIndex(m => m.id === msgId);
        if (idx < 0) return false;
        this.nextTurn.splice(idx, 1);
        log.push({ type: 'agent/inbox/spliced', data: { target: 'next-turn', start: idx, removedCount: 1, inserted: [], outcome: 'canceled' } });
        return true;
      },
    },
    model: { current: () => ({ provider: 'codex', model: 'gpt-6.3-astra' }) },
    cancel(_cause, opts = {}) {
      if (!opts.keepInbox) {
        const n = this.inbox.nextTurn.length;
        this.inbox.nextTurn.length = 0;
        if (n) log.push({ type: 'agent/inbox/spliced', data: { target: 'next-turn', start: 0, removedCount: n, inserted: [], outcome: 'canceled' } });
      }
    },
    followup() {},
    whenIdle: async () => {},
    runMaintenance() {},
  };
  a.inbox.append('next-turn', qMsg);
  a.inbox.append('next-turn', tMsg);

  const store = { batches: { b4: {} } }, shared = {};
  let snapshotSaves = 0;
  let ticketVal = 1;
  const get = k => ({
    agents: { list: () => [a], get: x => (x === id ? a : undefined) },
    workspaceRegistry: { archivedSessionIds: [], list: () => [{ id: 'ws', sessionIds: [id] }] },
    sessions: { flush: async () => true },
    llm: { listProviders: () => [{ id: 'codex' }] },
  })[k];
  const activity = {
    sample: async () => ({ active: [], ticket: ticketVal }),
    restartIdle: () => true,
    active: () => [],
    liveJobs: () => [],
    externalRuns: () => [],
    releaseSteps() {},
  };
  const signal = new AbortController().signal;
  const rc = restartContinuation({
    get, shared, signal, warn: () => {}, freezeMessage: m => m, pollMs: 1,
    ledger: {
      read: async () => structuredClone(store),
      change: async cb => cb(store, async () => {
        if (store.checkpoint?.preservedInboxes) {
          snapshotSaves++;
          if (snapshotSaves === 2) {
            // During the refresh snapshot's own ledger.save(), user withdraws Q!
            assert.equal(a.inbox.remove(qMsg.id), true);
            ticketVal++;
          }
        }
      }),
    },
  });

  const status = await waitForDesktop({
    id: 'b4',
    force: true,
    get,
    activity,
    continuation: rc,
    signal,
    valid: () => true,
    commit: async () => true,
    invoked: async () => {},
    desktop: {
      async restart(check, _sig, invoked, confirm) {
        // Tray menu opens with [Q, T]; user withdraws T to trigger refresh snapshot inside check()!
        assert.equal(a.inbox.remove(tMsg.id), true);
        ticketVal++;
        const ok = await check();
        assert.equal(ok, true, 'retry loop inside captureExitSnapshot must settle on clean post-withdrawal snapshot');
        assert.equal(await confirm(), false, 'no warning confirmation before native Quit invocation');
        await invoked();
        assert.equal(await confirm(), true, 'confirmed when the activity ticket and queues are unchanged');
        ticketVal++;
        assert.equal(await confirm(), false, 'an activity change after Quit revokes confirmation');
        ticketVal--;
        a.inbox.append('next-turn', ownerMsg('new input', 'new-message'));
        assert.equal(await confirm(), false, 'even an unobserved queue edit revokes confirmation');
        a.inbox.remove('new-message');
        return 'requested';
      },
    },
    pollMs: 1,
    stopTimeoutMs: 500,
  });

  assert.equal(status, 'requested');
  assert.equal(a.inbox.nextTurn.length, 0);
  // On-disk checkpoint must NOT contain Q or T!
  assert.equal(store.checkpoint?.preservedInboxes ?? undefined, undefined, 'mid-refresh withdrawn Q must NOT remain in preservedInboxes');

  // Simulate Desktop teardown + cold reboot recovery:
  a.cancel({ kind: 'disposed' }, { keepInbox: false });
  log.push({ type: 'session/end-seed', data: { inherited: false } });
  await rc.release('b4', { restarted: true });
  assert.equal(a.inbox.nextTurn.length, 0, 'withdrawn Q must NEVER resurrect after reboot');
});

test('R5-1: claimed steer-1 returned to nextStep preserves FIFO order ahead of later steer-2', async () => {
  const id = 'steer-fifo-root';
  const steer1 = ownerMsg('first steer', 'steer-1');
  const steer2 = ownerMsg('second steer', 'steer-2');
  const log = [
    { type: 'turn/start', data: { turn: 1 } },
    { type: 'step/start', data: { turn: 1, step: 1 } },
    { type: 'user/message', surfaceOp: 'append', data: ownerMsg('initial') },
    { type: 'step/end', data: { turn: 1, step: 1 } },
    { type: 'agent/inbox/spliced', data: { target: 'next-step', start: 0, inserted: [steer1] } },
    { type: 'agent/inbox/spliced', data: { target: 'next-step', start: 0, removedCount: 1, inserted: [] } },
  ];
  const a = {
    id,
    status: 'running',
    log,
    session: { id, header: { id, createdAt: 10 }, inheritedEventCount: 0, get seq() { return log.length; }, eventAt: i => log[i] },
    inbox: {
      nextTurn: [],
      nextStep: [steer2],
      append(target, msg) {
        (target === 'next-step' ? this.nextStep : this.nextTurn).push(msg);
        log.push({ type: 'agent/inbox/spliced', data: { target, start: 0, inserted: [msg] } });
      },
      remove(msgId) {
        for (const [target, arr] of [['next-step', this.nextStep], ['next-turn', this.nextTurn]]) {
          const idx = arr.findIndex(m => m.id === msgId);
          if (idx >= 0) {
            arr.splice(idx, 1);
            log.push({ type: 'agent/inbox/spliced', data: { target, start: idx, removedCount: 1, inserted: [], outcome: 'canceled' } });
            return true;
          }
        }
        return false;
      },
    },
    model: { current: () => ({ provider: 'codex', model: 'gpt-6.3-astra' }) },
    sent: [],
    cancel(cause, opts = {}) {
      if (opts.keepInbox && this.status !== 'idle') {
        this.inbox.nextTurn.unshift(steer1);
        log.push({ type: 'agent/inbox/spliced', data: { target: 'next-turn', start: 0, inserted: [steer1] } });
      }
      this.status = 'idle';
      log.push({ type: 'turn/end', data: { turn: 1, reason: { kind: 'aborted', reason: cause } } });
    },
    followup(m) { this.sent.push(m.source?.kind); },
    whenIdle: async () => {},
    runMaintenance() {},
  };
  const store = { batches: { fifo: {} } }, shared = {};
  const get = k => ({
    agents: { list: () => [a], get: x => (x === id ? a : undefined) },
    workspaceRegistry: { archivedSessionIds: [], list: () => [{ id: 'ws', sessionIds: [id] }] },
    sessions: { flush: async () => true },
    llm: { listProviders: () => [{ id: 'codex' }] },
  })[k];
  const activity = upgradeActivity(get, () => {}, () => {});
  const rc = restartContinuation({
    get, shared, signal: new AbortController().signal, warn: () => {}, freezeMessage: m => m, pollMs: 1,
    ledger: { read: async () => structuredClone(store), change: async cb => cb(store, async () => {}) },
  });
  const res = await rc.parkAll('fifo', { activity, stopTimeoutMs: 500 });
  assert.equal(res.ok, true);
  assert.deepEqual(a.inbox.nextStep.map(m => m.id), ['steer-1', 'steer-2'], 'claimed steer-1 must be prepended ahead of steer-2');
  assert.equal(a.inbox.nextTurn.length, 0);
});

test('R5-2: real source.kind=schedule delivery aborted in pre-step recovers cleanly on hot-apply AND across Desktop cold restart with lastDelivery verification', async t => {
  for (const cold of [false, true]) {
    const schedMsg = { id: `sched-msg-${cold ? 'cold' : 'hot'}`, role: 'user', content: [{ type: 'text', text: 'Scheduled reminder task' }], source: { kind: 'schedule' } };
    let restarts = 0;
    let peer;
    const h = await setup(t, {
      desktop: cold ? {
        notify: async () => true,
        ready: async () => false,
        async restart(check, _signal, invoked) {
          assert.equal(await check(), true);
          await invoked();
          restarts++;
          return 'requested';
        },
      } : undefined,
      install: () => ({ changed: true, application: cold ? 'restart-required' : 'applied', stage: 'enable' }),
    });
    peer = makeAgent(`sched-prestep-${cold ? 'cold' : 'hot'}`, { status: 'running' });
    peer.log.length = 0;
    peer.log.push(
      { type: 'agent/inbox/spliced', data: { target: 'next-turn', start: 0, inserted: [schedMsg] } },
      { type: 'turn/start', data: { turn: 1 } },
      { type: 'agent/inbox/spliced', data: { target: 'next-turn', start: 0, removedCount: 1, inserted: [] } },
    );
    const origCancel = peer.cancel;
    peer.cancel = (cause, opts = {}) => {
      if (opts.keepInbox && peer.status !== 'idle') {
        peer.inbox.nextTurn.unshift(schedMsg);
        peer.log.push({ type: 'agent/inbox/spliced', data: { target: 'next-turn', start: 0, inserted: [schedMsg] } });
      }
      return origCancel(cause, opts);
    };
    h.register(peer);
    h.services.schedule = {
      catalog: async () => [{
        record: { id: 'task-1' },
        status: 'ended',
        target: { kind: 'session', sessionId: peer.id },
        lastDelivery: { messageId: schedMsg.id, targetSessionId: peer.id, deliveredAt: new Date().toISOString() },
      }],
    };

    const pkg = cold ? `cold-sched-r52` : `hot-sched-r52`;
    const batch = await h.queue([await h.pack(pkg, '2.0.0')]);
    if (cold) {
      await until(() => restarts === 1, Boolean);
      await h.current.settled();
      h.current.stop();
      h.bundles.push({ name: pkg, version: '2.0.0', installed: true, enabled: true, rows: [{ entryId: 'e1', moduleName: pkg }] });
      peer.cancel({ kind: 'disposed' }, { keepInbox: false });
      peer.log.push({ type: 'session/end-seed', data: { inherited: false } });
      h.live.length = 0;
      const next = h.mount('0.1.26', 'proc-2');
      await until(() => peer.received.length === 1, Boolean);
      await next.settled();
    } else {
      assert.equal((await h.settled(batch.id)).status, 'completed');
      await h.current.settled();
    }

    assert.equal(peer.received.length, 1, `${cold ? 'cold' : 'hot'} pre-step schedule delivery must wake once`);
    assert.equal(peer.received[0].id, schedMsg.id, 'must wake with exact original schedule delivery id');
    assert.equal(peer.received[0].source.kind, 'schedule');
  }
});

test('R6-1: batched [SCHEDULE REMINDER BATCH] requires ALL schedule_id members active/ended; pausing OR deleting member B blocks replay on both hot-apply and cold restart', async t => {
  const makeBatchMsg = (id, ids) => ({
    id,
    role: 'user',
    source: { kind: 'schedule' },
    content: [{
      type: 'text',
      text: [
        '[SCHEDULE REMINDER BATCH]',
        'This is a scheduled message from the user',
        `reminders_json: ${JSON.stringify(ids.map(sid => ({ schedule_id: sid, occurrence_at: '2026-12-14T00:00:00.000Z', reminder_prompt: `run ${sid}` })))}`,
      ].join('\n'),
    }],
  });

  for (const mode of ['both-active-cold', 'b-paused-hot', 'b-paused-cold', 'b-deleted-hot', 'b-deleted-cold']) {
    const cold = mode.endsWith('-cold');
    const msgId = `batch-${mode}`;
    const batchMsg = makeBatchMsg(msgId, ['schedule-A', 'schedule-B']);
    let restarts = 0;
    let tasks = [];
    const h = await setup(t, {
      desktop: cold ? {
        notify: async () => true,
        ready: async () => false,
        async restart(check, _signal, invoked) {
          assert.equal(await check(), true);
          await invoked();
          restarts++;
          return 'requested';
        },
      } : undefined,
      install() {
        // Mutate member B while install is in flight (AFTER park, BEFORE recovery)!
        if (mode.startsWith('b-paused')) tasks[1].status = 'paused';
        if (mode.startsWith('b-deleted')) tasks = [tasks[0]];
        return { changed: true, application: cold ? 'restart-required' : 'applied', stage: 'enable' };
      },
    });
    const peer = makeAgent(`batch-peer-${mode}`, { status: 'running' });
    peer.log.length = 0;
    peer.log.push(
      { type: 'agent/inbox/spliced', data: { target: 'next-turn', start: 0, inserted: [batchMsg] } },
      { type: 'turn/start', data: { turn: 1 } },
      { type: 'agent/inbox/spliced', data: { target: 'next-turn', start: 0, removedCount: 1, inserted: [] } },
    );
    const origCancel = peer.cancel;
    peer.cancel = (cause, opts = {}) => {
      if (opts.keepInbox && peer.status !== 'idle') {
        peer.inbox.nextTurn.unshift(batchMsg);
        peer.log.push({ type: 'agent/inbox/spliced', data: { target: 'next-turn', start: 0, inserted: [batchMsg] } });
      }
      return origCancel(cause, opts);
    };
    h.register(peer);
    tasks = [
      { id: 'schedule-A', status: 'active', target: { kind: 'session', sessionId: peer.id }, lastDelivery: { messageId: msgId, targetSessionId: peer.id } },
      { id: 'schedule-B', status: 'active', target: { kind: 'session', sessionId: peer.id }, lastDelivery: { messageId: msgId, targetSessionId: peer.id } },
    ];
    h.services.schedule = { catalog: async () => tasks.map(x => ({ ...x })) };

    const pkg = `pkg-${mode}`;
    const batch = await h.queue([await h.pack(pkg, '2.0.0')]);
    if (cold) {
      await until(() => restarts === 1, Boolean);
      await h.current.settled();
      h.current.stop();
      h.bundles.push({ name: pkg, version: '2.0.0', installed: true, enabled: true, rows: [{ entryId: 'e1', moduleName: pkg }] });
      peer.cancel({ kind: 'disposed' }, { keepInbox: false });
      peer.log.push({ type: 'session/end-seed', data: { inherited: false } });
      h.live.length = 0;
      const next = h.mount('0.1.26', 'proc-2');
      await next.settled();
    } else {
      assert.equal((await h.settled(batch.id)).status, 'completed');
      await h.current.settled();
    }

    if (mode === 'both-active-cold') {
      assert.equal(peer.received.length, 1, 'batch with ALL members active must replay once');
      assert.equal(peer.received[0].id, msgId);
    } else {
      assert.equal(peer.received.length, 0, `${mode}: pausing or deleting ANY member of batch must block replay`);
    }
  }
});
