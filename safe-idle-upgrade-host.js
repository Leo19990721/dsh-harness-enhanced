import { AsyncResource } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { realpath } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import manifest from './package.json' with { type: 'json' };
import { deliverUpgradeReport, isReportTurn, observeUntil, REPORT_SOURCE, rootOf, safeCode, upgradeActivity } from './safe-idle-upgrade-runtime.js';
import { cleanUpgradeArchives, inspectUpgradeArchive, prepareUpgradeDirectory, readInstallWitness, stageUpgradeArchive, upgradeLedger } from './safe-idle-upgrade-storage.js';

const NAME = 'safe_idle_plugin_upgrade';
const IDLE_QUIET_MS = 2_000;
const INSTALL_WAIT_MS = 15 * 60_000;
const APPLICATIONS = new Set(['applied', 'restart-required', 'overridden', 'failed', 'cancelled']);
const STAGES = new Set(['install', 'enable', 'remove']);
const profileWorkers = globalThis[Symbol.for('harness-enhanced.safe-idle-upgrade.profile-workers')] ??= new Map();
const active = batch => batch && (batch.status === 'queued' || batch.status === 'applying' || batch.items.some(item => item.inFlight));
const reportPending = report => report.status === 'pending' || report.status === 'sending'
  || (report.status === 'enqueued' && report.reason === 'flush_pending');
const needsReport = batch => batch && !active(batch) && reportPending(batch.report);
const lockTimedOut = error => error?.message?.startsWith('atomic-write: timed out waiting for the writer lock at ');
const direct = action => action();

function waitTimeout(value = 30 * 60_000) {
  if (!Number.isSafeInteger(value) || value < 1 || value > 24 * 60 * 60_000) throw new Error('waitTimeoutMs must be an integer from 1 to 86400000');
  return value;
}

function stopRemainder(batch) {
  for (const item of batch.items) if (item.status === 'queued') item.status = 'not_started';
}

function finish(batch) {
  if (batch.items.some(item => item.status === 'queued' || item.status === 'applying')) return;
  const succeeded = batch.items.filter(item => item.status === 'applied').length;
  batch.status = batch.items.some(item => item.status === 'needs_review') ? 'needs_review'
    : succeeded === batch.items.length ? 'completed'
      : succeeded ? 'partial'
        : batch.items.every(item => item.status === 'restart-required') ? 'restart-required' : 'failed';
}

function installFacts(row) {
  return { version: row?.version ?? null, installed: row?.installed === true, enabled: row?.enabled === true };
}

function projectResult(result) {
  const application = result?.application;
  if (!APPLICATIONS.has(application)) return;
  const error = safeCode(result.error?.code), restartReason = safeCode(result.restartReason);
  const { exitCode, timedOut, kind } = result.packageResult ?? {};
  const failureKind = safeCode(kind);
  return {
    application,
    ...(typeof result.changed === 'boolean' && { changed: result.changed }),
    ...(STAGES.has(result.stage) && { stage: result.stage }),
    ...(restartReason && { restartReason }),
    ...(error && { error: { code: error } }),
    ...(Number.isSafeInteger(exitCode) && { packageResult: { exitCode,
      ...(timedOut === true && { timedOut: true }), ...(failureKind && { kind: failureKind }) } }),
  };
}

function archiveFacts({ name, version, path, size, sha256 }) {
  return { name, version, path, ...(size !== undefined && { size }), sha256 };
}

function projectBatch(batch, redact) {
  const { id, status, deadline, enabled, reportMessageId, report, blockers, items } = batch;
  return { id, status, deadline, enabled, reportMessageId, report: {
    status: report.status, ...(safeCode(report.reason) && { reason: report.reason }), ...(safeCode(report.code) && { code: report.code }),
  }, ...(blockers && { blockers: redact(blockers) }), items: items.map(item => {
    const result = projectResult(item.result), error = safeCode(item.error?.code);
    return { ...archiveFacts(item), status: item.status, ...(result && { result }), ...(error && { error: { code: error } }),
      ...(item.previous && { previous: installFacts(item.previous) }), ...(item.requestId && { requestId: item.requestId }),
      ...(item.recovery && { recovery: item.recovery }), ...(item.inFlight && { inFlight: true }) };
  }) };
}

// AsyncResource.bind at mount time alone captures HMR's private transaction.
// DSH exposes the Node internals via the same runtime capability its Loader
// uses. Clear the frame only while creating the independent dispatch boundary.
function hostDispatch(scope) {
  if (typeof scope.get('hmr')?.runExclusive !== 'function') return direct;
  let frames = process.getBuiltinModule?.('internal/async_context_frame');
  if (!frames) {
    const require = createRequire(import.meta.resolve('@deepseek-ai/dsh-hmr'));
    frames = require('node-addon-require-builtin').requireBuiltin('internal/async_context_frame');
  }
  if (typeof frames?.exchange !== 'function') throw new Error('Cannot detach safe idle upgrade from native HMR');
  const previous = frames.exchange(undefined);
  try { return AsyncResource.bind(direct, NAME); }
  finally { frames.exchange(previous); }
}

export function createSafeIdleUpgrade({ get, on, profileDir, dataDir, self, freezeMessage, approveEscalation,
  withFileLock, writeFileAtomic, dispatch = direct, idleQuietMs = IDLE_QUIET_MS, installWaitMs = INSTALL_WAIT_MS,
  pollMs = 200, reportWaitMs = 5000, flushWaitMs = 5000, warn = console.warn }) {
  const lifetime = new AbortController();
  const signal = lifetime.signal;
  const filename = join(dataDir, 'ledger.json'), archives = join(dataDir, 'archives');
  const shared = profileWorkers.get(filename) ?? {};
  profileWorkers.set(filename, shared);
  const ledger = upgradeLedger(filename, withFileLock, writeFileAtomic, shared);
  const activity = upgradeActivity(get, on, warn);
  const sleep = ms => delay(ms, undefined, { signal, ref: false });
  let worker, wake = false;
  const receiptTurns = shared.receiptTurns ??= new WeakMap();
  on('agent/inbox/claimed', ({ agent, message, turn }) => {
    if (message.source.kind === REPORT_SOURCE) receiptTurns.set(agent.session, { id: message.id, turn });
  }, { global: true });
  on('session/event', (session, event) => {
    if (event.type !== 'turn/end') return;
    const receipt = receiptTurns.get(session);
    if (!receipt || receipt.turn !== event.data.turn) return;
    receiptTurns.delete(session);
    const reason = event.data.reason;
    if (reason.kind !== 'blocked' && reason.kind !== 'error') return;
    void ledger.change(async (store, save) => {
      const batch = Object.values(store.batches).find(row => row.rootId === session.id && row.reportMessageId === receipt.id);
      if (!batch) return;
      const code = safeCode(reason.error?.code);
      batch.report = { status: 'rejected', reason: reason.kind === 'blocked' ? 'turn_blocked' : 'turn_failed', ...(code && { code }) };
      await save();
    }, signal).catch(error => { if (!signal.aborted) warn('safe idle upgrade: receipt outcome could not be saved', error); });
  }, { global: true });

  function caller(exec) {
    const agent = exec?.agent;
    if (!agent || get('agents').get(agent.id) !== agent) throw new Error('A live initiating session is required');
    return { agent, rootId: rootOf(agent, get) };
  }

  function visibleActivity(rows, rootId) {
    const result = new Map();
    for (const { reason, sessionId, agentId } of rows) {
      const related = id => {
        if (!id) return;
        if (id === rootId) return id;
        const agent = get('agents').get(id);
        if (agent) {
          try { if (rootOf(agent, get) === rootId) return id; }
          catch { /* An unresolvable owner cannot authorize disclosure. */ }
        }
      };
      const session = related(sessionId), agent = related(agentId);
      result.set(`${reason}:${session ?? ''}:${agent ?? ''}`, { reason, ...(session && { sessionId: session }), ...(agent && { agentId: agent }) });
    }
    return [...result.values()];
  }

  async function queue(args, exec, { agent, rootId }) {
    const root = agent.id === rootId ? agent : get('agents').get(rootId);
    if (isReportTurn(agent.session) || (root && root !== agent && isReportTurn(root.session))) {
      throw new Error('This turn was started by an upgrade receipt; only status and cancel are allowed.');
    }
    const policy = agent.ctx?.get?.('sandboxPolicy');
    const approver = agent.ctx?.get?.('approval');
    if (typeof policy?.resolve !== 'function' || typeof approveEscalation !== 'function') throw new Error('Native plugin management approval is unavailable');
    const { mode } = policy.resolve({ session: agent.session });
    if (mode !== 'danger-full-access' && typeof approver?.request !== 'function') throw new Error('Native plugin management approval is unavailable');
    if (!Array.isArray(args.paths) || !args.paths.length) throw new Error('paths must contain at least one absolute .tgz path');
    const timeout = waitTimeout(args.waitTimeoutMs), enabled = args.enabled ?? true;
    const callSignal = exec.signal ? AbortSignal.any([exec.signal, signal]) : signal;
    const available = store => {
      if (active(store.batches[store.latestId])) throw new Error('An upgrade batch is already active in this profile');
    };
    if (shared.enqueuing) throw new Error('Another upgrade batch is being validated');
    shared.enqueuing = true;
    try {
      available(await ledger.read());
      const items = [];
      for (const path of args.paths) items.push(await inspectUpgradeArchive(path, callSignal));
      if (new Set(items.map(item => item.name)).size !== items.length) throw new Error('Each bundle name must be unique within the batch');
      items.sort((a, b) => Number(a.name === self.name) - Number(b.name === self.name));
      const granted = await approveEscalation({ requestedMode: 'danger-full-access', effectiveMode: policy.resolve({ session: agent.session }).mode, subject: 'plugin management operation',
        justification: `${NAME} ${JSON.stringify({ action: 'install_bundle', enabled, items })}. Other chats can pause between steps until installation finishes. Profile changes persist across sessions; installed Host code runs outside the workspace sandbox.`,
      }, { approver, agent, callId: exec.callId, toolName: NAME, signal: callSignal });
      if (granted !== 'danger-full-access') throw new Error('Native plugin management approval was not granted');
      const { active: blockers } = await activity.sample(callSignal);
      const { id, deadline } = await ledger.change(async (store, save) => {
        available(store);
        callSignal.throwIfAborted();
        const id = randomUUID(), deadline = Date.now() + timeout;
        store.batches[id] = { id, status: 'queued', rootId, callerId: agent.id, deadline, enabled,
          reportMessageId: randomUUID(), report: { status: 'pending' }, items: items.map(item => ({ ...item, status: 'queued' })) };
        store.latestId = id;
        await save();
        return { id, deadline };
      }, callSignal);
      start();
      return { id, status: 'queued', deadline, items, activeSummary: visibleActivity(blockers, rootId) };
    } finally { shared.enqueuing = false; }
  }

  async function execute(args, exec) {
    signal.throwIfAborted();
    const owner = caller(exec);
    if (args.action === 'install_bundle') return queue(args, exec, owner);
    if (args.action === 'status') {
      const store = await ledger.read();
      const visible = batch => batch?.rootId === owner.rootId && (owner.agent.id === owner.rootId || batch.callerId === owner.agent.id);
      const batch = args.id === undefined ? Object.values(store.batches).findLast(visible)
        : Object.hasOwn(store.batches, args.id) && visible(store.batches[args.id]) ? store.batches[args.id] : undefined;
      if (!batch) return { ...(args.id !== undefined && { id: args.id }), status: 'not_found' };
      const redact = rows => visibleActivity(rows, owner.rootId);
      return { ...projectBatch(batch, redact), ...(args.includeActive && { active: redact(activity.active()) }) };
    }
    if (args.action !== 'cancel' || !args.id) throw new Error('cancel requires a batch id');
    const callSignal = exec.signal ? AbortSignal.any([exec.signal, signal]) : signal;
    const status = await ledger.change(async (store, save) => {
      const batch = Object.hasOwn(store.batches, args.id) && store.batches[args.id];
      if (!batch || batch.rootId !== owner.agent.id) return 'not_found';
      if (batch.status === 'cancelled') return 'cancelled';
      if (batch.status !== 'queued' || batch.items.some(item => item.requestId)) return 'too_late';
      callSignal.throwIfAborted();
      batch.status = 'cancelled';
      for (const item of batch.items) if (item.status === 'queued') item.status = 'cancelled';
      await save();
      return 'cancelled';
    }, callSignal);
    if (status === 'cancelled') {
      activity.releaseSteps(args.id);
      start();
    }
    return { id: args.id, status };
  }

  async function update(id, callback) {
    return ledger.change(async (store, save) => {
      if (store.batches[id]) return callback(store.batches[id], save);
    }, signal);
  }

  function watchInstall(promise, requestId) {
    return Promise.resolve(promise).then(result => {
      if (!APPLICATIONS.has(result?.application)) return;
      // Keep the native storage result; projectBatch is the separate tool boundary.
      const exact = JSON.parse(JSON.stringify(result));
      (shared.results ??= new Map()).set(requestId, exact);
      return exact;
    }).catch(() => undefined);
  }

  async function markStalled(batch, index, code) {
    // The lease still belongs to this request even if the originating fiber
    // unloads. The timeout marker must survive that unload as well.
    await ledger.change(async (store, save) => {
      const live = store.batches[batch.id];
      Object.assign(live.items[index], { status: 'needs_review', inFlight: true, error: { code } });
      stopRemainder(live);
      finish(live);
      await save();
    }, AbortSignal.timeout(5_000));
  }

  async function waitInstall(batch, index, requestId, manager, outcome, releaseMaintenance) {
    try { return { result: await observeUntil(outcome, AbortSignal.timeout(installWaitMs)) }; }
    catch {
      releaseMaintenance?.();
      // The native cancel contract stops pnpm and restores the files, or
      // declines once HMR is applying. Its return alone never ends our lease.
      if (manager.cancelInstall) void Promise.resolve().then(() => manager.cancelInstall(requestId)).catch(() => {});
      try { await markStalled(batch, index, 'install_timeout'); }
      catch (error) { warn('safe idle upgrade: install timeout could not be recorded', error); }
      return { pending: outcome };
    }
  }

  async function recover(batch, index) {
    const item = batch.items[index], manager = get('pluginManager');
    let result = shared.results?.get(item.requestId);
    if (!result && manager.waitForInstall) {
      const outcome = watchInstall(Promise.resolve().then(() => manager.waitForInstall(item.requestId)), item.requestId);
      const waited = await waitInstall(batch, index, item.requestId, manager, outcome);
      if (waited.pending) return waited;
      result = waited.result;
      signal.throwIfAborted();
    }
    let witness;
    if (!result) {
      try { witness = await readInstallWitness(profileDir, item, join(archives, `${item.requestId}.tgz`), withFileLock, signal); }
      catch (error) {
        signal.throwIfAborted();
        if (!item.inFlight) {
          if (!lockTimedOut(error)) warn('safe idle upgrade: profile writer could not be verified', error);
          await markStalled(batch, index, lockTimedOut(error) ? 'profile_writer_active' : 'profile_unverified');
        }
      }
      if (!witness || witness.pending) {
        if (witness?.pending && !item.inFlight) await markStalled(batch, index, 'profile_writer_active');
        await sleep(Math.max(pollMs, 1_000));
        return {};
      }
    }
    const selfChange = item.name === self.name;
    const applied = result?.application === 'applied';
    let actual;
    if (selfChange && (applied || witness?.stagedDependency)) {
      try {
        const rows = await observeUntil(manager.listBundles(), AbortSignal.any([signal, AbortSignal.timeout(installWaitMs)]));
        actual = rows.find(row => row.name === item.name);
      } catch (error) {
        signal.throwIfAborted();
        warn('safe idle upgrade: bundle inventory recovery failed', error);
      }
    }
    // enabled:false preserves an existing selection; it does not disable it.
    const selected = batch.enabled || item.previous?.enabled === true;
    const running = self.version === item.version;
    const previous = item.previous;
    const changed = previous && (!previous.installed || previous.version !== item.version || previous.enabled !== selected);
    const matches = actual?.installed === true && !actual.error && actual.version === item.version
      && actual.enabled === selected && (selected ? running : applied) && (applied || changed);
    await update(batch.id, async (live, save) => {
      const next = live.items[index];
      delete next.inFlight;
      if (result) next.result = result;
      if (next.status !== 'needs_review') {
        if (result && (!applied || !selfChange)) next.status = result.application;
        else {
          next.status = matches ? 'applied' : 'needs_review';
          next.recovery = matches ? (selected ? 'installed-and-running' : 'installed-not-selected') : 'installation_unverified';
        }
        if (next.status === 'needs_review') stopRemainder(live);
        live.status = 'queued';
      }
      finish(live);
      await save();
    });
    shared.results?.delete(item.requestId);
    return {};
  }

  async function runBatch(id) {
    let quietFrom, quietTicket, blockers = [];
    for (;;) {
      signal.throwIfAborted();
      const batch = (await ledger.read()).batches[id];
      if (!active(batch)) return;
      const applying = batch.items.findIndex(item => item.status === 'applying' || item.inFlight);
      if (applying >= 0) {
        const { pending } = await recover(batch, applying);
        if (pending) return { pending };
        continue;
      }
      if (Date.now() >= batch.deadline) {
        await update(id, async (live, save) => {
          if (!active(live)) return;
          live.status = 'timed_out';
          live.blockers = activity.active();
          if (!live.blockers.length) live.blockers = blockers.length ? blockers : [{ reason: 'idle_window' }];
          for (const item of live.items) if (item.status === 'queued') item.status = 'timed_out';
          await save();
        });
        return;
      }
      const { active: busy, ticket } = await activity.sample(signal);
      activity.coordinate(batch, busy);
      if (busy.length || ticket === undefined) {
        if (busy.length) blockers = busy;
        quietFrom = quietTicket = undefined;
      } else {
        if (ticket !== quietTicket) { quietFrom = performance.now(); quietTicket = ticket; }
        if (performance.now() - quietFrom >= idleQuietMs) {
          const started = await runItem(batch, batch.items.findIndex(item => item.status === 'queued'), ticket);
          if (started?.pending) return started;
          await sweep();
          quietFrom = quietTicket = undefined;
          continue;
        }
      }
      await sleep(Math.max(0, Math.min(pollMs, batch.deadline - Date.now(),
        quietFrom === undefined ? Infinity : quietFrom + idleQuietMs - performance.now())));
    }
  }

  async function runItem(batch, index, ticket) {
    const item = batch.items[index], requestId = randomUUID(), spec = join(archives, `${requestId}.tgz`);
    const staging = AbortSignal.any([signal, AbortSignal.timeout(Math.max(1, batch.deadline - Date.now()))]);
    const manager = get('pluginManager');
    let outcome, errorCode, previous;
    try {
      await (shared.archiveProtection ??= prepareUpgradeDirectory(archives, staging).catch(error => {
        delete shared.archiveProtection;
        throw error;
      }));
      errorCode = await stageUpgradeArchive(item, spec, staging);
      if (!errorCode) {
        const row = (await observeUntil(manager.listBundles(), staging)).find(row => row.name === item.name);
        previous = installFacts(row);
      }
    } catch (error) {
      signal.throwIfAborted();
      if (staging.aborted) return;
      warn('safe idle upgrade: archive preparation or bundle inventory failed', error);
      errorCode = 'installation_preflight_failed';
    }
    if (Date.now() >= batch.deadline) return;
    if (errorCode) {
      await update(batch.id, async (live, save) => {
        if (live.status !== 'queued') return;
        Object.assign(live.items[index], { status: 'failed', error: { code: errorCode } });
        finish(live);
        await save();
      });
      return;
    }
    try {
      return await activity.claim(ticket, signal, async reservation => {
        await update(batch.id, async (live, save) => {
          if (live.status !== 'queued' || Date.now() >= live.deadline) return;
          const next = live.items[index];
          Object.assign(next, { status: 'applying', previous, requestId });
          live.status = 'applying';
          await save();
          try {
            // Persist intent before the final activity check and native admission.
            const admitted = await reservation.admit(staging, live.deadline, () => manager.installBundle(spec, {
              enabled: live.enabled, requestId, expected: { name: item.name, version: item.version },
            }));
            if (admitted) outcome = watchInstall(admitted.native, requestId);
          } finally {
            if (!outcome) {
              live.status = next.status = 'queued';
              delete next.previous;
              delete next.requestId;
              await save();
            }
          }
        });
        if (!outcome) return;
        const { result, pending } = await waitInstall(batch, index, requestId, manager, outcome, reservation.releaseMaintenance);
        if (pending) return { pending };
        signal.throwIfAborted();
        await update(batch.id, async (live, save) => {
          const next = live.items[index];
          next.status = result?.application ?? 'needs_review';
          if (result) next.result = result;
          else {
            next.error = { code: 'operation_error' };
            stopRemainder(live);
          }
          live.status = 'queued';
          finish(live);
          await save();
        });
        shared.results?.delete(requestId);
      });
    } catch (error) {
      if (outcome) {
        if (!signal.aborted) warn('safe idle upgrade: native install interrupted ledger bookkeeping', error);
        return { pending: outcome };
      }
      signal.throwIfAborted();
      if (!staging.aborted) throw error;
    }
  }

  async function reportOne(batch) {
    async function mark(report) {
      await update(batch.id, async (live, save) => {
        if (!reportPending(live.report)) return; // A faster native turn may already have rejected it.
        live.report = report;
        await save();
      });
    }
    try {
      await mark(await deliverUpgradeReport(batch, { get, freezeMessage, signal, waitMs: reportWaitMs, flushWaitMs, pollMs, mark }));
    } catch (error) {
      signal.throwIfAborted();
      warn('safe idle upgrade: result delivery failed', error);
      // A sending marker is evidence of an ambiguous attempt, not an unavailable delivery.
      await update(batch.id, async (live, save) => {
        if (!reportPending(live.report)) return;
        live.report = live.report.status === 'pending' ? { status: 'unavailable', reason: 'delivery_failed' }
          : live.report.status === 'enqueued' ? { status: 'enqueued', reason: 'flush_failed' }
            : { status: 'uncertain', reason: 'delivery_unverified' };
        await save();
      });
    }
  }

  async function sweep() {
    try { await cleanUpgradeArchives(profileDir, archives, withFileLock, signal); }
    catch (error) { if (!signal.aborted) warn('safe idle upgrade: archive cleanup deferred', error); }
  }

  async function drain() {
    // Retry acquisition (not an operation that threw) with bounded attempts.
    // The native lock handles takeover from an exited PID; every winner rereads
    // the ledger. Never break a live owner's lock, even after our timeout.
    for (let backoff = pollMs; ; backoff = Math.min(2_000, backoff * 2)) {
      signal.throwIfAborted();
      let acquired = false;
      const detached = Promise.withResolvers();
      const lease = withFileLock(join(dataDir, 'worker'), async () => {
        acquired = true;
        for (;;) {
          signal.throwIfAborted();
          wake = false;
          const store = await ledger.read();
          const batch = store.batches[store.latestId];
          const unsent = Object.values(store.batches).find(needsReport);
          if (active(batch)) {
            // Keep peers parked across packages, including self-unload. The old
            // worker still owns the native result until settlement or timeout.
            let work;
            try { work = await runBatch(batch.id); }
            finally { activity.releaseSteps(batch.id); }
            if (!work?.pending) continue;
            // The worker can stop after its bounded observation, but the
            // lease must outlive it until the exact native request settles.
            detached.resolve(true);
            await work.pending;
            return;
          }
          if (unsent) await reportOne(unsent);
          else {
            await sweep();
            if (!wake) return;
          }
        }
      }, { signal, waitMs: Math.min(2_000, backoff) });
      try {
        if (await Promise.race([lease.then(() => false), detached.promise])) {
          void lease.then(start, error => { if (!signal.aborted) warn('safe idle upgrade: worker lease failed to close', error); });
        }
        return;
      } catch (error) {
        if (acquired || !lockTimedOut(error)) throw error;
        await sleep(backoff);
      }
    }
  }

  function start() {
    if (signal.aborted) return;
    wake = true;
    if (worker) return;
    worker = dispatch(async () => {
      await sleep(0);
      do {
        wake = false;
        // A never-used tool has no ledger or worker-lock directory.
        if ((await ledger.read()).latestId !== null) await drain();
      } while (wake);
    }).catch(error => {
      if (!signal.aborted) warn('safe idle upgrade: worker stopped', error);
    }).finally(() => {
      activity.releaseSteps();
      worker = undefined;
      if (wake && !signal.aborted) start();
    });
  }
  start();
  return { execute, dispose: () => lifetime.abort(), settled: () => worker };
}

export function registerSafeIdleUpgradeHost(ctx, timing) {
  return ctx.inject(['profileContext', 'pluginManager', 'agents', 'tools'], async scope => {
    const profile = scope.profileContext;
    if (typeof profile?.dir !== 'string' || !isAbsolute(profile.dir) || typeof scope.pluginManager?.installBundle !== 'function'
        || typeof scope.pluginManager?.listBundles !== 'function' || typeof scope.agents?.list !== 'function'
        || typeof scope.agents?.get !== 'function' || typeof scope.tools?.register !== 'function') return;
    const [{ defineTool }, { freezeMessage }, { approveEscalation }, { withFileLock, writeFileAtomic }] = await Promise.all([
      import('@deepseek-ai/dsh-tools'), import('@deepseek-ai/dsh-llm'), import('@deepseek-ai/dsh-sandbox'), import('@deepseek-ai/dsh-atomic-write'),
    ]);
    if ([defineTool, freezeMessage, withFileLock, writeFileAtomic].some(method => typeof method !== 'function')) return;
    const profileDir = await realpath(profile.dir);
    const engine = createSafeIdleUpgrade({ ...timing, get: key => scope.get(key), on: scope.on.bind(scope),
      dispatch: hostDispatch(scope), profileDir,
      dataDir: join(profileDir, 'plugin-data', 'harness-enhanced', 'safe-idle-upgrade'), self: manifest,
      freezeMessage, approveEscalation, withFileLock, writeFileAtomic, warn: (...args) => scope.logger.warn(...args) });
    scope.effect(() => () => engine.dispose(), 'harness-enhanced: stop safe idle upgrade worker');
    scope.tools.register(defineTool({
      name: NAME,
      description: 'Queue local plugin upgrades. Other chats pause between steps and resume automatically. Caller and root see status; only the root can cancel. Receipts cannot start upgrades.',
      parameters: {
        action: { type: 'string', required: true, enum: ['install_bundle', 'status', 'cancel'] },
        paths: { type: 'array', items: { type: 'string' }, description: 'Absolute paths to already-downloaded local .tgz files; required for install_bundle.' },
        waitTimeoutMs: { type: 'integer', description: 'Maximum milliseconds to wait for idle; 1 to 86,400,000, defaults to 1,800,000.' },
        enabled: { type: 'boolean', description: 'Select installed bundles for activation; false preserves the existing selection. Defaults to true.' },
        id: { type: 'string', description: 'The batch id, required for cancel; status defaults to the latest visible batch.' },
        includeActive: { type: 'boolean', description: 'Include current blocker types, with identities only from this session tree.' },
      },
      output: {
        schema: { type: 'object', properties: { status: { type: 'string', required: true } }, additionalProperties: true },
        render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
      },
      execute: engine.execute,
    }));
  });
}
