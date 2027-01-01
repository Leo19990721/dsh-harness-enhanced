import { AsyncResource } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { realpath, stat } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import manifest from './package.json' with { type: 'json' };
import { attachDesktop, waitForDesktop, watchNativeUpdates } from './desktop-restart.js';
import { restartContinuation } from './restart-continuation.js';
import { isDirectOwnerInput, isForeignSource } from './turn-source.js';
import { isReportTurn, observeUntil, rootOf, safeCode, upgradeActivity } from './safe-idle-upgrade-runtime.js';
import { cleanUpgradeArchives, hoistedDependency, inspectUpgradeArchive, prepareUpgradeDirectory, readInstallWitness, stageUpgradeArchive, upgradeLedger } from './safe-idle-upgrade-storage.js';

const NAME = 'safe_idle_plugin_upgrade';
const RESTART = 'restart_desktop';
const standalone = batch => batch?.action === RESTART;
const resumeOutcome = batch => batch?.movedImport ? 'dependency_check' : batch?.action ?? batch?.status;
const MANUAL_RESTART = '自动重开未完成。请核对原因，保存工作后正常退出并重新打开 DeepSeek Harness。';
const IDLE_QUIET_MS = 2_000;
const INTERRUPT_QUIET_MS = 100;
const STOP_GRACE_MS = 1_500;
const STOP_TIMEOUT_MS = 15_000;
const MANUAL_REOPEN = '请先保存工作，待任务安全结束后正常退出并重新打开 DeepSeek Harness，再查原批次 status 核对实载。无需重复安装。';
const helperUnavailable = status => ['quit_unavailable', 'helper_failed', 'needs_review'].includes(status);
const processRunId = globalThis[Symbol.for('harness-enhanced.safe-idle-upgrade.run')] ??= randomUUID();
const INSTALL_WAIT_MS = 15 * 60_000;
const APPLICATIONS = new Set(['applied', 'restart-required', 'overridden', 'failed', 'cancelled']);
const STAGES = new Set(['install', 'enable', 'remove']);
const profileWorkers = globalThis[Symbol.for('harness-enhanced.safe-idle-upgrade.profile-workers')] ??= new Map();
const active = batch => batch && (batch.status === 'queued' || batch.status === 'applying' || batch.items.some(item => item.inFlight));
const isInterrupt = batch => batch?.interrupt === true;
const reportPending = report => report.status === 'pending' || report.status === 'sending'
  || (report.status === 'enqueued' && report.reason === 'flush_pending');
const needsReport = batch => batch && !active(batch) && reportPending(batch.report);
const shownOnDesktop = report => report.status === 'reported' && report.channel === 'desktop';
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
  const saved = batch.items.filter(item => ['applied', 'restart-required'].includes(item.status));
  if (batch.items.some(item => item.status === 'needs_review')) batch.status = 'needs_review';
  else if (saved.length < batch.items.length) batch.status = saved.length ? 'partial' : 'failed';
  else batch.status = saved.some(item => item.status === 'restart-required') ? 'restart-required' : 'completed';
}

function installFacts(row) {
  return { version: row?.version ?? null, installed: row?.installed === true, enabled: row?.enabled === true };
}

// A scheduled wake, another agent, a receipt or an inherited user message
// cannot authorize closing Desktop. Bind the approval to this open root turn.
function restartTurn(agent, rootId) {
  const { session } = agent;
  if (agent.id !== rootId || session.header.origin === 'subagent' || agent.status === 'idle') return;
  let owner = false;
  for (let i = session.seq - 1; i >= session.inheritedEventCount; i--) {
    const ev = session.eventAt(i);
    if (ev.type === 'turn/end') return;
    if (ev.type === 'turn/start') return owner ? i : undefined;
    if (ev.type !== 'user/message' || ev.surfaceOp !== 'append') continue;
    const source = ev.data.source;
    if (isForeignSource(source)) return;
    if (source.kind === 'user') {
      if (ev.sourceEventSeqs || ev.ignorable || !isDirectOwnerInput(source) || source.form !== undefined) return;
      owner = true;
    } else if (['schedule', 'webhook', 'goal'].includes(source.kind)
      || (source.kind.startsWith('plugin:') && source.form !== 'instructions')) return;
  }
}

function ownerTookOver(batch, agent) {
  const session = agent?.session;
  if (!session || session.eventAt(batch.ownerTurn)?.type !== 'turn/start') return true;
  for (let i = session.seq - 1; i > batch.ownerTurn; i--) {
    const ev = session.eventAt(i);
    if (ev.type === 'turn/start' || (ev.type === 'turn/end' && ev.data?.reason?.reason?.kind === 'user')) return true;
  }
  return false;
}

// Diagnostics may contain paths, credentials or plugin-controlled prose. Never
// include free text from a warning/error in the tool or Desktop projection.
function activationIssues(result) {
  const issues = new Map();
  const warnings = Array.isArray(result?.warnings) ? result.warnings.slice(0, 100) : [];
  for (const text of [...warnings, result?.error?.diagnostic]) {
    if (typeof text !== 'string') continue;
    for (const line of text.slice(0, 16384).split(/\r?\n/u)) {
      const match = /^([a-z0-9][\w.-]{0,95}) \(((?:@[\w.-]+\/)?[\w.-]{1,160})\): (failed to import|failed|pending)(?=:| |$)/iu.exec(line);
      if (!match) continue;
      const [, entry, name, kind] = match;
      const reason = kind === 'pending' ? 'pending' : kind === 'failed' ? 'activation_failed'
        : /: failed to import: Error: ENOENT: /u.test(line) ? 'import_missing' : 'import_failed';
      issues.set(entry, { entry, name, reason, line });
      if (issues.size >= 16) return [...issues.values()];
    }
  }
  return [...issues.values()];
}

function projectResult(result) {
  const application = result?.application;
  if (!APPLICATIONS.has(application)) return;
  const error = safeCode(result.error?.code), restartReason = safeCode(result.restartReason);
  const { exitCode, timedOut, kind } = result.packageResult ?? {};
  const failureKind = safeCode(kind);
  const issues = activationIssues(result).map(({ entry, reason }) => ({ entry, reason }));
  return {
    application,
    ...(typeof result.changed === 'boolean' && { changed: result.changed }),
    ...(STAGES.has(result.stage) && { stage: result.stage }),
    ...(restartReason && { restartReason }),
    ...(error && { error: { code: error } }),
    ...(result.warnings?.length && { warningCount: result.warnings.length }),
    ...(issues.length && { activationIssues: issues }),
    ...(Number.isSafeInteger(exitCode) && { packageResult: { exitCode,
      ...(timedOut === true && { timedOut: true }), ...(failureKind && { kind: failureKind }) } }),
  };
}

function affectedEntry(bundles, entries, { entry, name, version }) {
  const bundle = bundles?.find(row => row.name === name && row.installed && row.enabled && !row.error
    && row.availability === 'profile' && row.version && (!version || row.version === version));
  const target = bundle?.rows?.find(row => row.rowId === entry && row.moduleName === name && row.entryId);
  const plugin = target && entries?.find(row => row.entryId === target.entryId && row.moduleName === name && row.enabled);
  if (plugin) return { version: bundle.version, phase: plugin.fiberPhase };
}

async function movedImports(batch, manager, profileDir, signal) {
  const issues = [];
  for (const { name, version, result } of batch.items) {
    if (!result || result.stage !== 'enable' || result.bundle !== name || result.version !== version
        || result.packageResult?.exitCode !== 0 || result.packageResult.timedOut || result.packageResult.unmet || result.packageResult.incompatible) return;
    const failed = result.application === 'failed' && result.error?.code === 'operation-error';
    if (!['applied', 'restart-required'].includes(result.application) && !failed) return;
    const candidates = activationIssues(failed ? { error: result.error } : result).filter(issue => issue.reason === 'import_missing');
    if (failed && !candidates.length) return;
    if (result.changed === true) issues.push(...candidates);
  }
  if (!issues.length) return;
  const [bundles, entries] = await Promise.all([manager.listBundles(), manager.listPlugins()]);
  const found = new Map();
  for (const issue of issues) {
    signal.throwIfAborted();
    const { entry, name } = issue;
    const target = affectedEntry(bundles, entries, issue);
    if (target?.phase !== null || found.has(entry) || !await hoistedDependency(profileDir, issue, target.version, signal)) continue;
    found.set(entry, { entry, name, version: target.version });
  }
  if (found.size) return [...found.values()];
}

// Inventory and receipts are different evidence. Only a later Host can turn a
// restart-required receipt into a verified activation, never a same-process HMR.
async function activated(batch, manager, self, runId, filename) {
  if (standalone(batch)) {
    const previousStatus = batch.restart?.status;
    if (batch.runId && batch.runId !== runId && previousStatus === 'requested') {
      return { ...batch, status: 'completed', restart: { status: 'verified', previousStatus } };
    }
    if (previousStatus === 'cancelled') return { ...batch, status: 'cancelled' };
    if (batch.runId !== runId || !['waiting', 'starting', 'requested'].includes(previousStatus)) {
      return { ...batch, status: 'needs_review', restart: ['waiting', 'starting'].includes(previousStatus)
        ? { status: 'needs_review', previousStatus } : batch.restart };
    }
    return batch;
  }
  if (active(batch) || (!batch.movedImport && !batch.items.some(item => ['restart-required', 'applied'].includes(item.status)))) return batch;
  const view = { ...batch, items: batch.items.map(item => ({ ...item })) };
  // The queue deadline is not the installation time. A pre-runId receipt is
  // cold only when the saved ledger itself predates this Host, not just HMR.
  const sameProcess = batch.runId ? batch.runId === runId : (await stat(filename)).mtimeMs >= performance.timeOrigin;
  const verify = !sameProcess && batch.items.some(item => item.status === 'restart-required');
  const timeout = AbortSignal.timeout(3000);
  const inventory = async read => {
    try { return await observeUntil(read(), timeout); }
    catch { return undefined; }
  };
  const names = [...new Set([...batch.items, ...batch.movedImport ?? []].map(item => item.name))];
  const [bundles, entries] = await Promise.all([
    inventory(() => manager.listBundles({ names })),
    inventory(() => manager.listPlugins()),
  ]);
  for (const item of view.items) {
    if (!['restart-required', 'applied'].includes(item.status)) continue;
    const selected = view.enabled || item.previous?.enabled === true;
    const bundle = bundles?.find(row => row.name === item.name);
    const matches = bundle?.installed && !bundle.error && bundle.version === item.version && bundle.enabled === selected;
    const fibers = bundle?.rows?.map(row => row.entryId && entries?.find(entry => entry.entryId === row.entryId && entry.moduleName === row.moduleName));
    const running = matches && (!selected || (item.name !== self.name || self.version === item.version)
      && fibers?.length > 0 && fibers.every(entry => entry && (entry.enabled === false || entry.fiberPhase === 'active'))
      && fibers.some(entry => entry.enabled === true));
    const pending = sameProcess && selected && item.status === 'restart-required' && matches;
    item.runtime = { ...(bundles && { installedVersion: bundle?.installed ? bundle.version ?? null : null, enabled: bundle?.enabled === true }),
      ...(item.name === self.name && { loadedVersion: self.version }),
      status: pending ? 'restart-required' : !running ? 'unverified' : selected ? 'active' : 'not-selected' };
    if (!verify) continue;
    item.status = running ? 'applied' : 'needs_review';
    item.recovery = running ? (selected ? 'installed-and-running' : 'installed-not-selected') : 'activation_unverified';
  }
  if (verify || (sameProcess && batch.status === 'partial')) finish(view);
  if (verify) view.restart = { ...batch.restart, status: view.items.every(item => item.status === 'applied') ? 'verified' : 'needs_review',
    previousStatus: safeCode(batch.restart?.status) };
  if (batch.movedImport) {
    view.dependencyRecovery = batch.movedImport.map(target => ({ entry: target.entry,
      status: affectedEntry(bundles, entries, target)?.phase === 'active' ? 'active' : 'unverified' }));
    const restored = view.dependencyRecovery.every(target => target.status === 'active');
    if (!sameProcess && batch.restart?.status === 'requested') {
      view.restart = { status: restored && view.items.every(i => i.runtime?.status === 'active' || i.runtime?.status === 'not-selected')
        ? 'verified' : 'needs_review', previousStatus: 'requested' };
    }
    if (view.status === 'completed' && (!restored || view.restart?.status === 'needs_review')) view.status = sameProcess ? 'restart-required' : 'needs_review';
  }
  return view;
}

function archiveFacts({ name, version, path, size, sha256 }) {
  return { name, version, path, ...(size !== undefined && { size }), sha256 };
}

function projectBatch(batch, redact) {
  const { id, status, deadline, enabled, reportMessageId, report, blockers, items } = batch;
  return { id, status, deadline, ...(standalone(batch) ? { action: RESTART } : { enabled }), ...(batch.dependencyRecovery && { dependencyRecovery: batch.dependencyRecovery }),
    reportMessageId, desktopNoticeConfirmed: shownOnDesktop(report), report: {
    status: report.status, ...(safeCode(report.reason) && { reason: report.reason }), ...(safeCode(report.code) && { code: report.code }),
  }, ...(batch.restart && { restart: { status: safeCode(batch.restart.status),
    ...(safeCode(batch.restart.previousStatus) && { previousStatus: batch.restart.previousStatus }),
    ...(safeCode(batch.restart.reason) && { reason: batch.restart.reason }),
    ...(typeof batch.restart.manualNoticeConfirmed === 'boolean' && { manualNoticeConfirmed: batch.restart.manualNoticeConfirmed }),
  } }),
  ...(standalone(batch) && (batch.restart?.status === 'manual_required' || helperUnavailable(batch.restart?.status)) && { nextStep: MANUAL_RESTART }),
  ...(!standalone(batch) && (status === 'restart-required' || batch.movedImport && batch.restart?.status === 'manual_required') && !['waiting', 'starting', 'requested'].includes(batch.restart?.status)
    && !reportPending(report) && { nextStep: MANUAL_REOPEN }),
  ...(batch.continuation && { continuation: { persisted: batch.continuation.persisted, needsReview: batch.continuation.needsReview,
    ...(batch.continuation.goals && { goals: { expected: batch.continuation.goals.expected, armed: batch.continuation.goals.armed } }),
    ...(batch.continuation.children && { children: { expected: batch.continuation.children.expected,
      resumed: batch.continuation.children.resumed, needsReview: batch.continuation.children.needsReview } }),
  } }),
  ...(blockers && { blockers: redact(blockers) }), items: items.map(item => {
    const result = projectResult(item.result), error = safeCode(item.error?.code);
    return { ...archiveFacts(item), status: item.status, ...(result && { result }), ...(error && { error: { code: error } }),
      ...(item.runtime && { runtime: item.runtime }),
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

export function createSafeIdleUpgrade({ get, on, profileDir, dataDir, self, freezeMessage, approveEscalation, runId = processRunId,
  withFileLock, writeFileAtomic, desktop, dispatch = direct, idleQuietMs = IDLE_QUIET_MS, installWaitMs = INSTALL_WAIT_MS,
  stopGraceMs = STOP_GRACE_MS, stopTimeoutMs = STOP_TIMEOUT_MS, nativeForceRestart = true,
  pollMs = 200, reportWaitMs = 5000, preflightMs = 5000, warn = console.warn }) {
  const lifetime = new AbortController();
  const signal = lifetime.signal;
  const filename = join(dataDir, 'ledger.json'), archives = join(dataDir, 'archives');
  const shared = profileWorkers.get(filename) ?? {};
  profileWorkers.set(filename, shared);
  const ledger = upgradeLedger(filename, withFileLock, writeFileAtomic, shared);
  const activity = upgradeActivity(get, on, warn);
  const continuation = restartContinuation({ get, on, ledger, shared, freezeMessage, signal, warn, pollMs });
  const sleep = ms => delay(ms, undefined, { signal, ref: false });
  let worker, wake = false;
  let cancelledBatch, cancelledRestart, nativeRestart;
  let checkedRestart;
  const archived = id => get('workspaceRegistry')?.archivedSessionIds.includes(id);
  async function preflight(force, deadline) {
    if (typeof desktop?.restart !== 'function' || typeof desktop.preflight !== 'function'
        || (!force && typeof desktop.ready !== 'function')) return 'desktop_unavailable';
    const timeout = AbortSignal.timeout(Math.max(1, Math.min(preflightMs, deadline - Date.now())));
    const guard = AbortSignal.any([signal, timeout]);
    try {
      const result = await observeUntil(desktop.preflight(guard, force), guard);
      if (result !== true) return safeCode(result) ?? 'quit_unavailable';
    } catch {
      signal.throwIfAborted();
      return timeout.aborted ? 'probe_timeout' : 'probe_failed';
    }
  }
  const showNotice = async (id, text, timeoutMs = reportWaitMs) => {
    if (typeof desktop?.notify !== 'function') return false;
    const timeout = AbortSignal.timeout(Math.max(1, timeoutMs));
    const guard = AbortSignal.any([signal, timeout]);
    try {
      return await observeUntil(desktop.notify(id, text, guard), guard) === true;
    } catch (error) {
      signal.throwIfAborted();
      if (!timeout.aborted) warn('safe idle upgrade: Desktop notice failed', error);
      return false;
    }
  };
  const managedBusy = async () => {
    const store = await ledger.read();
    const batch = store.batches[store.latestId];
    return Boolean(shared.enqueuing || active(batch) || needsReport(batch) || batchWillRestart(batch)
      || store.checkpoint || (shared.parking && !shared.parking.signal.aborted));
  };
  if (desktop) watchNativeUpdates({ on, get, shared, dispatch, signal, warn,
    async managed(target, version) {
      const store = await ledger.read();
      const batch = store.batches[store.latestId];
      if (!batch || (!active(batch) && !needsReport(batch) && !batchWillRestart(batch))) return false;
      return batch.items.some(item => item.name === target && item.version === version);
    },
    async run(id, saved) {
      const deadline = Date.now() + waitTimeout();
      nativeRestart = id;
      try {
        const valid = () => saved.size > 0 && !signal.aborted && Date.now() < deadline;
        while (valid() && await managedBusy()) await sleep(pollMs);
        if (!valid()) return;
        const reason = await preflight(nativeForceRestart, deadline);
        if (!valid()) return;
        if (reason) {
          warn(`Desktop restart: ${reason}; manual restart required`);
          await showNotice(id, '插件已保存，自动重开不可用。请保存工作，待任务结束后正常退出并重新打开 DeepSeek Harness。');
          return;
        }
        const noticeText = nativeForceRestart
          ? '插件已保存，准备暂停运行中的会话并重开 DeepSeek Harness，重开后将尝试续跑。'
          : '插件已更新。请先处理草稿、附件和待确认事项，DSH 会在安全时重开一次。如出现原生退出提示，请选择退出或取消。';
        const noticeCap = nativeForceRestart ? Math.min(reportWaitMs, 800) : reportWaitMs;
        const notified = await showNotice(id, noticeText, noticeCap);
        if (!notified && !nativeForceRestart) {
          if (valid()) warn('Desktop restart: notice_unconfirmed');
          return;
        }
        const status = await waitForDesktop({ desktop, activity, continuation, get, id, signal, valid, idleQuietMs, pollMs,
          diagnostic: reason => warn(`Desktop restart: ${safeCode(reason) ?? 'quit_unavailable'}`),
          force: nativeForceRestart, stopTimeoutMs,
          commit: async () => {
            const rows = await get('pluginManager').listBundles();
            return valid() && !shared.enqueuing && rows.some(row => row.installed && row.enabled && !row.error
              && saved.has(row.name) && saved.get(row.name) === row.version);
          } });
        if (saved.size && status !== 'requested' && !signal.aborted) {
          warn(`Desktop restart: ${status}`);
          if (helperUnavailable(status)) await showNotice(id, '自动重开未完成。请保存工作，待任务结束后正常退出并重新打开 DeepSeek Harness。');
        }
      } finally { nativeRestart = undefined; }
    },
  });
  function nativeRequired(batch) {
    return batch.status === 'restart-required' && batch.items.some(item => item.status === 'restart-required' && item.result?.changed === true
      && (batch.enabled || item.previous?.enabled));
  }
  function shouldRestart(batch) {
    return batch?.runId === runId && Date.now() < batch.deadline && (standalone(batch) || batch.movedImport || nativeRequired(batch));
  }
  function batchWillRestart(batch) {
    if (!shouldRestart(batch)) return false;
    const status = batch.restart?.status;
    if (!status || status === 'waiting') return true;
    return (status === 'starting' || status === 'requested') && Boolean(shared.parking && !shared.parking.signal.aborted);
  }
  function canRecoverCheckpoint(store) {
    const cp = store.checkpoint;
    if (!cp) return false;
    const batch = store.batches[cp.id];
    if (batch) {
      if (batch.runId && batch.runId !== runId) return true;
      if (active(batch) || batchWillRestart(batch) || needsReport(batch)) return false;
    }
    return !shared.parking || shared.parking.signal.aborted;
  }

  async function manualNotice(batch) {
    if (archived(batch.rootId)) return;
    const confirmed = await showNotice(batch.id, standalone(batch) ? MANUAL_RESTART : `插件批次 ${batch.id.slice(0, 8)} 自动重开未完成。${MANUAL_REOPEN}`);
    await update(batch.id, async (live, save) => {
      live.restart.manualNoticeConfirmed = confirmed;
      await save();
    });
  }

  // A waiting intent survives HMR; a positive capability check must not.
  async function prepareRestart(batch) {
    if (checkedRestart === batch.id) return true;
    if (!batch.restart) await update(batch.id, async (live, save) => {
      live.restart = batch.restart = { status: 'waiting' };
      await save();
    });
    const reason = await preflight(isInterrupt(batch), batch.deadline);
    return update(batch.id, async (live, save) => {
      if (live.restart.status === 'waiting') {
        if (reason) live.restart = { status: 'manual_required', reason };
        else if (!shouldRestart(live)) live.restart.status = 'expired';
        else checkedRestart = batch.id;
        if (live.restart.status !== 'waiting') await save();
      }
      batch.restart = live.restart;
      return live.restart.status === 'waiting';
    });
  }

  async function restartAfterNotice(batch) {
    const force = isInterrupt(batch);
    const valid = () => !signal.aborted && cancelledRestart !== batch.id && !archived(batch.rootId) && Date.now() < batch.deadline;
    if (standalone(batch) && force && stopGraceMs > 0) {
      // Give the initiating tool result time to reach the session before parkAll.
      await sleep(Math.min(stopGraceMs, Math.max(0, batch.deadline - Date.now())));
    }
    if (!await prepareRestart(batch)) {
      if (batch.restart.status === 'manual_required' && desktop) await manualNotice(batch);
      return;
    }
    let status, reason;
    try {
      const takeover = standalone(batch) && force && ownerTookOver(batch, get('agents').get(batch.rootId));
      const recheck = batch.movedImport && !nativeRequired(batch) ? () => stillMissing(batch) : undefined;
      if (takeover || (recheck && !await recheck())) {
        await update(batch.id, async (live, save) => {
          if (live.restart.status !== 'waiting') return;
          live.restart = { status: 'cancelled', reason: takeover ? 'user_takeover' : 'dependency_recheck' };
          await save();
        });
        return;
      }
      status = await waitForDesktop({ desktop, activity, continuation, get, id: batch.id, rootId: batch.rootId, signal, valid, idleQuietMs, pollMs,
        diagnostic: code => { reason = safeCode(code); },
        force, stopTimeoutMs, recheck, outcome: batch.movedImport || standalone(batch) ? resumeOutcome(batch) : 'restart-required',
        commit: async () => {
          if (recheck && !await recheck()) return false;
          return ledger.change(async (store, save) => {
            const live = store.batches[batch.id];
            if (!valid() || store.latestId !== batch.id || live.restart?.status !== 'waiting'
                || (!force && !shownOnDesktop(live.report)) || !shouldRestart(live)) return false;
            // The one-shot intent is not evidence that Quit actually ran.
            live.restart.status = 'starting';
            await save();
            return true;
          }, signal);
        },
        invoked: () => update(batch.id, async (live, save) => {
          if (live.restart.status !== 'starting') return;
          live.restart.status = 'requested';
          await save();
        }),
      });
    } catch (error) {
      signal.throwIfAborted();
      warn('safe idle upgrade: Desktop restart was not confirmed', error);
      status = 'needs_review';
    }
    if (signal.aborted) return;
    await update(batch.id, async (live, save) => {
      if (['cancelled', 'unconfirmed'].includes(live.restart?.status)) return;
      live.restart = { status, ...(reason && { reason }) };
      await save();
    });
    if (helperUnavailable(status)) await manualNotice(batch);
  }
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
    const restartOnly = standalone(args);
    const ownerTurn = restartOnly ? restartTurn(agent, rootId) : undefined;
    if (restartOnly) {
      if (ownerTurn === undefined || archived(rootId)) throw new Error('Desktop restart requires a direct owner request in the current root turn.');
      if (args.paths !== undefined || args.enabled !== undefined || args.id !== undefined) throw new Error('Do not pass paths, enabled or id for a Desktop restart.');
      if (typeof desktop?.restart !== 'function') throw new Error('Desktop restart is unavailable in this Host.');
    }
    const root = agent.id === rootId ? agent : get('agents').get(rootId);
    if (isReportTurn(agent.session) || (root && root !== agent && isReportTurn(root.session))) {
      throw new Error('This turn was started by an upgrade receipt; only status and cancel are allowed.');
    }
    const policy = agent.ctx?.get?.('sandboxPolicy');
    const approver = agent.ctx?.get?.('approval');
    if (typeof policy?.resolve !== 'function' || typeof approveEscalation !== 'function') throw new Error('Native plugin management approval is unavailable');
    const { mode } = policy.resolve({ session: agent.session });
    if (mode !== 'danger-full-access' && typeof approver?.request !== 'function') throw new Error('Native plugin management approval is unavailable');
    if (!restartOnly && (!Array.isArray(args.paths) || !args.paths.length)) throw new Error('paths must contain at least one absolute .tgz path');
    if (args.interrupt !== undefined && typeof args.interrupt !== 'boolean') throw new Error('interrupt must be a boolean');
    const timeout = waitTimeout(args.waitTimeoutMs), enabled = args.enabled ?? true, interrupt = args.interrupt ?? true;
    const callSignal = exec.signal ? AbortSignal.any([exec.signal, signal]) : signal;
    const available = store => {
      const latest = store.batches[store.latestId];
      if (restartOnly && (restartTurn(agent, rootId) !== ownerTurn || archived(rootId)
          || Object.values(store.batches).some(b => standalone(b) && b.rootId === rootId && b.ownerTurn === ownerTurn))) {
        throw new Error('Desktop restart requires a fresh owner turn; check the previous batch status.');
      }
      if (active(latest) || batchWillRestart(latest) || needsReport(latest)
          || Boolean(store.checkpoint) || Boolean(shared.parking && !shared.parking.signal.aborted)) {
        throw new Error('An upgrade batch is already active in this profile');
      }
    };
    if (nativeRestart) throw new Error('A native update is waiting for Desktop to restart.');
    if (shared.enqueuing) throw new Error('Another upgrade batch is being validated');
    shared.enqueuing = true;
    try {
      available(await ledger.read());
      const items = [];
      for (const path of args.paths ?? []) items.push(await inspectUpgradeArchive(path, callSignal));
      if (new Set(items.map(item => item.name)).size !== items.length) throw new Error('Each bundle name must be unique within the batch');
      items.sort((a, b) => Number(a.name === self.name) - Number(b.name === self.name));
      const modeNote = interrupt
        ? 'Active chats, subagents and background jobs will be stopped immediately, then eligible root sessions and interrupted continuable children will automatically resume after the upgrade or restart.'
        : 'All chats including this one can pause between steps. If needed, Windows Desktop requests one restart after the Desktop notice is rendered and drafts are clear. Eligible tasks resume in their original sessions via a plugin follow-up after restart or cancellation.';
      const granted = await approveEscalation({ requestedMode: 'danger-full-access', effectiveMode: policy.resolve({ session: agent.session }).mode, subject: 'plugin management operation',
        justification: restartOnly ? `${NAME} restart_desktop (interrupt: ${interrupt}). Quit and relaunch DeepSeek Harness Desktop once without installing software. ${modeNote} Save unsent work; attachments may be lost.`
          : `${NAME} ${JSON.stringify({ action: 'install_bundle', enabled, interrupt, items })}. ${modeNote} Profile changes persist across sessions; installed Host code runs outside the workspace sandbox.`,
      }, { approver, agent, callId: exec.callId, toolName: NAME, signal: callSignal });
      if (granted !== 'danger-full-access') throw new Error('Native plugin management approval was not granted');
      const { active: blockers } = await activity.sample(callSignal);
      const { id, deadline } = await ledger.change(async (store, save) => {
        available(store);
        callSignal.throwIfAborted();
        const id = randomUUID(), deadline = Date.now() + timeout;
        store.batches[id] = { id, runId, rootId, callerId: agent.id, deadline, interrupt,
          ...(restartOnly ? { action: RESTART, ownerTurn, status: 'restart-required', restart: { status: 'waiting' } } : { status: 'queued', enabled }),
          reportMessageId: randomUUID(), report: { status: 'pending' }, items: items.map(item => ({ ...item, status: 'queued' })) };
        store.latestId = id;
        await save();
        return { id, deadline };
      }, callSignal);
      start();
      return { id, status: 'queued', ...(restartOnly && { action: RESTART }), deadline, items, activeSummary: visibleActivity(blockers, rootId) };
    } finally { shared.enqueuing = false; }
  }

  async function execute(args, exec) {
    signal.throwIfAborted();
    const owner = caller(exec);
    if (args.action === 'install_bundle' || standalone(args)) return queue(args, exec, owner);
    if (args.action === 'status') {
      const store = await ledger.read();
      const visible = batch => batch?.rootId === owner.rootId && (owner.agent.id === owner.rootId || batch.callerId === owner.agent.id);
      const batch = args.id === undefined ? Object.values(store.batches).findLast(visible)
        : Object.hasOwn(store.batches, args.id) && visible(store.batches[args.id]) ? store.batches[args.id] : undefined;
      if (!batch) return { ...(args.id !== undefined && { id: args.id }), status: 'not_found' };
      const redact = rows => visibleActivity(rows, owner.rootId);
      const effective = await activated(batch, get('pluginManager'), self, runId, filename);
      return { ...projectBatch(effective, redact), installationStatus: standalone(batch) ? 'not_applicable' : batch.status,
        ...(args.includeActive && { active: redact(activity.active()) }) };
    }
    if (args.action !== 'cancel' || !args.id) throw new Error('cancel requires a batch id');
    const callSignal = exec.signal ? AbortSignal.any([exec.signal, signal]) : signal;
    const status = await ledger.change(async (store, save) => {
      const batch = Object.hasOwn(store.batches, args.id) && store.batches[args.id];
      if (!batch || batch.rootId !== owner.agent.id) return 'not_found';
      if (batch.status === 'cancelled') return 'cancelled';
      if (batch.runId === runId && batch.restart?.status === 'waiting') {
        callSignal.throwIfAborted();
        batch.restart.status = 'cancelled';
        await save();
        cancelledRestart = batch.id;
        return 'restart_cancelled';
      }
      if (batch.status !== 'queued' || batch.items.some(item => item.requestId)) return 'too_late';
      callSignal.throwIfAborted();
      batch.status = 'cancelled';
      for (const item of batch.items) if (item.status === 'queued') item.status = 'cancelled';
      await save();
      return 'cancelled';
    }, callSignal);
    if (status === 'cancelled') {
      cancelledBatch = args.id;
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
    // An in-process 0.1.18 installer can transfer its exact receipt to the
    // replacement Host plugin, even if some preset modules require a restart.
    const sameHostUpgrade = !batch.runId && item.name === self.name && item.version === self.version
      && result?.bundle === self.name && result.version === self.version && result.application === 'restart-required';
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
      if (sameHostUpgrade && next.requestId === item.requestId) live.runId = runId;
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
    let quietFrom, quietTicket, blockers = [], graceDone = false, flushPending = false;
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
      const force = isInterrupt(batch);
      if (force && !graceDone) {
        graceDone = true;
        const callerAgent = get('agents').get(batch.callerId);
        if (callerAgent && callerAgent.status !== 'idle' && stopGraceMs > 0) {
          const graceEnd = Math.min(batch.deadline, Date.now() + stopGraceMs);
          while (Date.now() < graceEnd && !signal.aborted && cancelledBatch !== batch.id) {
            const liveCaller = get('agents').get(batch.callerId);
            if (!liveCaller || liveCaller.status === 'idle') break;
            await sleep(Math.min(pollMs, Math.max(1, graceEnd - Date.now())));
          }
          continue;
        }
      }
      const { active: busy, ticket } = await activity.sample(signal, { force });
      if (force) {
        const quietMs = Math.min(idleQuietMs, INTERRUPT_QUIET_MS);
        if (busy.length || ticket === undefined || flushPending) {
          blockers = busy.length ? busy : flushPending ? [{ reason: 'flush_unconfirmed' }] : blockers;
          quietFrom = quietTicket = undefined;
          const parked = await continuation.parkAll(batch.id, {
            activity,
            stopTimeoutMs: Math.min(stopTimeoutMs, Math.max(200, batch.deadline - Date.now())),
            valid: () => !signal.aborted && cancelledBatch !== batch.id && Date.now() < batch.deadline,
          });
          if (parked?.takeover) {
            // A user manually started a new turn on an already-stopped root during
            // the quiet window or between packages: abort remaining queued items
            // instead of retrying and interrupting the user's new turn.
            await update(id, async (live, save) => {
              if (!active(live)) return;
              live.blockers = [{ reason: 'user_takeover' }];
              if (live.items.every(item => item.status === 'queued')) {
                live.status = 'cancelled';
                for (const item of live.items) item.status = 'cancelled';
              } else {
                stopRemainder(live);
                finish(live);
              }
              await save();
            });
            return;
          }
          if (parked?.ok) {
            flushPending = false;
            quietFrom = performance.now();
            quietTicket = parked.ticket;
          } else {
            flushPending = Boolean(parked?.unconfirmed);
            const latestBusy = activity.active();
            if (parked?.unconfirmed) blockers = [{ reason: 'flush_unconfirmed' }];
            else if (latestBusy.length) blockers = latestBusy;
            await sleep(Math.max(0, Math.min(pollMs, batch.deadline - Date.now())));
            continue;
          }
        } else if (ticket !== quietTicket) {
          quietFrom = performance.now();
          quietTicket = ticket;
        }
        if (performance.now() - quietFrom >= quietMs) {
          const started = await runItem(batch, batch.items.findIndex(item => item.status === 'queued'), quietTicket);
          if (started?.pending) return started;
          await sweep();
          quietFrom = quietTicket = undefined;
          continue;
        }
        await sleep(Math.max(0, Math.min(pollMs, batch.deadline - Date.now(), quietFrom + quietMs - performance.now())));
        continue;
      }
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
      }, { force: isInterrupt(batch) });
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
    const mark = report => update(batch.id, async (live, save) => {
      live.report = report;
      await save();
    });
    if (batch.report.status !== 'pending') {
      // An old model enqueue or interrupted notice is not a Desktop receipt.
      return mark({ status: batch.report.status === 'enqueued' ? 'enqueued' : 'uncertain', reason: 'delivery_unverified' });
    }
    if (archived(batch.rootId)) return mark({ status: 'skipped', reason: 'session_archived' });
    if (!desktop) return mark({ status: 'unavailable', reason: 'desktop_unavailable' });
    await mark({ status: 'sending', channel: 'desktop' });
    const label = { completed: '已完成', 'restart-required': '已保存', partial: '部分已完成', failed: '失败',
      cancelled: '已取消', timed_out: '已超时', needs_review: '待核对' }[batch.status];
    const issues = batch.items.flatMap(item => activationIssues(item.result));
    const summary = standalone(batch) ? `Desktop 重开请求（批次 ${batch.id.slice(0, 8)}）。`
      : batch.movedImport ? `插件依赖位置已变，原宿主仍在加载旧路径（批次 ${batch.id.slice(0, 8)}）。`
      : `插件升级${label}（批次 ${batch.id.slice(0, 8)}）。` + (issues.length ? '存在插件激活警告，请核对相关功能。' : '');
    const detail = batch.restart?.status === 'manual_required' ? (standalone(batch) ? MANUAL_RESTART : `自动重开不可用。${MANUAL_REOPEN}`)
      : batch.restart?.status === 'waiting'
      ? (isInterrupt(batch)
        ? '准备重开 DeepSeek Harness，重开后将尝试续跑此前暂停的会话。'
        : '请处理草稿、附件和待确认事项。DSH 会在安全时重开一次；如出现原生退出提示，请选择退出或取消。')
      : '请用 safe_idle_plugin_upgrade 的 status 查看详情。';
    const noticeCap = isInterrupt(batch)
      ? Math.min(reportWaitMs, 800, Math.max(50, Math.floor((batch.deadline - Date.now()) / 2)))
      : reportWaitMs;
    const notified = !archived(batch.rootId) && await showNotice(batch.id, summary + detail, noticeCap);
    await mark(notified ? { status: 'reported', channel: 'desktop' } : { status: 'unavailable', reason: 'notice_unconfirmed' });
  }

  async function sweep() {
    try { await cleanUpgradeArchives(profileDir, archives, withFileLock, signal); }
    catch (error) { if (!signal.aborted) warn('safe idle upgrade: archive cleanup deferred', error); }
  }

  async function detectMovedImport(batch) {
    const guard = AbortSignal.any([signal, AbortSignal.timeout(3000)]);
    try { return await observeUntil(movedImports(batch, get('pluginManager'), profileDir, guard), guard); }
    catch { signal.throwIfAborted(); }
  }
  async function stillMissing(batch) {
    const now = await detectMovedImport(batch);
    return now?.some(row => batch.movedImport.some(old => row.entry === old.entry && row.name === old.name && row.version === old.version));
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
          if (unsent) {
            // Only the current, just-settled installation can request recovery.
            // Never revisit historical warnings or convert a failed install to success.
            if (unsent === batch && !batch.restart && batch.runId === runId && batch.report.status === 'pending'
                && ['completed', 'partial', 'failed', 'restart-required'].includes(batch.status) && Date.now() < batch.deadline && !archived(batch.rootId)) {
              const moved = await detectMovedImport(batch);
              if (moved) await update(batch.id, async (live, save) => {
                if (live.restart || live.report.status !== 'pending') return;
                live.movedImport = batch.movedImport = moved;
                live.restart = batch.restart = { status: 'waiting' };
                await save();
              });
            }
            if (unsent === batch && (!batch.restart || batch.restart.status === 'waiting')
                && batch.report.status === 'pending' && shouldRestart(batch)) {
              await prepareRestart(batch);
            }
            await reportOne(unsent);
          } else {
            if (batch?.restart?.status === 'waiting' && batch.runId === runId) {
              if (shouldRestart(batch) && (isInterrupt(batch) || shownOnDesktop(batch.report))) await restartAfterNotice(batch);
              else await update(batch.id, async (live, save) => {
                if (live.restart.status !== 'waiting') return;
                live.restart.status = shownOnDesktop(live.report) ? 'expired' : 'unconfirmed';
                await save();
              });
            }
            const latestStore = await ledger.read();
            const latestBatch = latestStore.batches[latestStore.latestId];
            if (latestBatch && !active(latestBatch) && !batchWillRestart(latestBatch)) {
              // Always release parking (even when 0 checkpoint rows were persisted).
              await continuation.release(latestBatch.id, {
                outcome: resumeOutcome(latestBatch),
                restarted: Boolean(latestBatch.runId && latestBatch.runId !== runId),
              });
            }
            if (latestStore.checkpoint) {
              const cpBatch = latestStore.batches[latestStore.checkpoint.id];
              const ownBatchDone = cpBatch && !active(cpBatch) && !batchWillRestart(cpBatch);
              const orphanedNative = !cpBatch && !nativeRestart && (!shared.parking || shared.parking.signal.aborted);
              if (ownBatchDone || orphanedNative) {
                await continuation.release(latestStore.checkpoint.id, {
                  outcome: resumeOutcome(cpBatch),
                  restarted: Boolean(cpBatch?.runId && cpBatch.runId !== runId),
                });
              }
            }
            if (!standalone(latestBatch)) await sweep();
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
        const store = await ledger.read();
        if (canRecoverCheckpoint(store)) {
          const cpBatch = store.batches[store.checkpoint.id];
          await continuation.recover(store.checkpoint, {
            outcome: resumeOutcome(cpBatch),
            restarted: !cpBatch || Boolean(cpBatch.runId && cpBatch.runId !== runId),
          });
        }
        if (store.latestId !== null) await drain();
      } while (wake);
    }).catch(error => {
      if (!signal.aborted) warn('safe idle upgrade: worker stopped', error);
    }).finally(() => {
      // runBatch and waitForDesktop release their own gates. A startup scan
      // must not release an independent native update's live selection.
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
    const engine = createSafeIdleUpgrade({ desktop: attachDesktop(scope), ...timing, get: key => scope.get(key), on: scope.on.bind(scope),
      dispatch: hostDispatch(scope), profileDir,
      dataDir: join(profileDir, 'plugin-data', 'harness-enhanced', 'safe-idle-upgrade'), self: manifest,
      freezeMessage, approveEscalation, withFileLock, writeFileAtomic, warn: (...args) => scope.logger.warn(...args) });
    scope.effect(() => () => engine.dispose(), 'harness-enhanced: stop safe idle upgrade worker');
    scope.tools.register(defineTool({
      name: NAME,
      description: 'Upgrade local plugins or restart Desktop without installing. Use restart_desktop once only for a direct owner restart request in this root turn, never on an automated wake. Default: stop running chats, children and jobs; try to resume eligible sessions. Unsent attachments may be lost. Check status first; never reinstall to restart. Verify restart, runtime, activationIssues and continuation separately. Only the root can cancel a queued batch or waiting restart.',
      parameters: {
        action: { type: 'string', required: true, enum: ['install_bundle', 'restart_desktop', 'status', 'cancel'] },
        paths: { type: 'array', items: { type: 'string' }, description: 'Absolute paths to already-downloaded local .tgz files; required for install_bundle.' },
        waitTimeoutMs: { type: 'integer', description: 'Maximum milliseconds to wait for idle/settlement; 1 to 86,400,000, defaults to 1,800,000.' },
        enabled: { type: 'boolean', description: 'Select installed bundles for activation; false preserves the existing selection. Defaults to true.' },
        interrupt: { type: 'boolean', description: 'Stop active sessions, subagents and jobs immediately and auto-resume stopped root sessions after upgrade or restart. Defaults to true.' },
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
