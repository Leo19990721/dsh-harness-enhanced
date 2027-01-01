import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { LOCAL_BROWSER_SERVICES, localBrowser } from './directory-link-host.js';
import { RESTART_HEADER, RESTART_PATH } from './local-link-path.js';
import { observeUntil } from './safe-idle-upgrade-runtime.js';
import { scheduleClear } from './restart-continuation.js';

// A renderer can acknowledge a notice or answer a draft check, never request
// Quit. Their nonces are independent and only the owning Desktop may see them.
export function draftProbe() {
  let pending, listener;
  async function challenge(id, signal, payload) {
    signal.throwIfAborted();
    if (pending) return false;
    const current = pending = { id, ...payload, code: randomUUID(), ...Promise.withResolvers() };
    if (current.text === undefined || listener?.canReceiveNotice) listener?.wake();
    try { return await observeUntil(current.promise, signal); }
    finally { if (pending === current) pending = undefined; }
  }
  return {
    close() { pending?.resolve(false); pending = undefined; listener?.wake(); },
    notify(id, text, signal) { return challenge(id, signal, { text: encodeURIComponent(text) }); },
    async ready(id, signal, parked) {
      try { return await challenge(id, AbortSignal.any([signal, AbortSignal.timeout(4500)]), { parked }); }
      catch { signal.throwIfAborted(); return false; }
    },
    route(connection) {
      return { kind: 'exact', path: RESTART_PATH, handler(req, res) {
        const reply = (status, headers) => { res.writeHead(status, { 'Cache-Control': 'no-store', ...headers }); res.end(); };
        if (req.url !== RESTART_PATH) return reply(404);
        if (req.method !== 'POST') return reply(405);
        if (req.headers['transfer-encoding'] || Number(req.headers['content-length'] ?? 0) !== 0) return reply(413, { Connection: 'close' });
        if (req.headers.origin || req.headers['sec-fetch-site'] || !localBrowser(req, connection, RESTART_HEADER)) return reply(403);
        const canReceiveNotice = req.headers['x-dsh-notice-capable'] === '1';
        const notice = req.headers['x-dsh-notice'];
        const probe = req.headers['x-dsh-probe'];
        if (notice || probe) {
          if (notice && canReceiveNotice && !probe && pending?.text !== undefined && notice === pending.code) pending.resolve(true);
          if (probe && !notice && pending?.text === undefined && probe === pending?.code) pending.resolve(req.headers['x-dsh-draft'] === 'clear');
          return reply(204);
        }
        // A retained old renderer must not hold the new reader's notice slot.
        if (canReceiveNotice && !listener?.canReceiveNotice) listener?.wake();
        if (listener) return reply(409);
        listener = { canReceiveNotice, wake };
        function wake() {
          clearTimeout(timer);
          listener = undefined;
          if (res.destroyed) return;
          if (!pending) return reply(204);
          if (pending.text !== undefined) return canReceiveNotice ? reply(204, {
            'x-dsh-notice': pending.code, 'x-dsh-notice-text': pending.text, 'x-dsh-update': pending.id,
          }) : reply(204);
          reply(204, { 'x-dsh-probe': pending.code, 'x-dsh-update': pending.id,
            ...(pending.parked && { 'x-dsh-parked': encodeURIComponent(JSON.stringify(pending.parked)) }) });
        }
        const timer = setTimeout(wake, 20_000);
        res.once('close', () => { if (listener?.wake === wake) wake(); });
        if (pending && (pending.text === undefined || canReceiveNotice)) wake();
      } };
    },
  };
}

const helperEnv = () => Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(?:DSH_|ELECTRON_|NODE_|ORIGINAL_XDG_)|KEY|SECRET|TOKEN|PASSWORD/i.test(key)));

// Exit codes are fixed, non-sensitive diagnostics, never helper output or UI text.
const unavailable = new Map([
  [10,'desktop_inaccessible'], [11,'tray_not_found'], [12,'dialog_present'],
  [13,'process_exited'], [14,'tray_open_failed'], [15,'menu_not_seen'],
  [16,'menu_items_unavailable'], [17,'menu_labels_mismatch'], [18,'quit_not_invokable'],
  [19,'menu_dismissed'], [20,'unexpected_window'], [21,'menu_read_failed'],
]);

// A read-only capability check, not permission to quit. Only the later handshake
// can verify the menu command itself. Never use -Inspect here: it opens a popup.
export async function probeDesktop(signal, force, run = promisify(execFile)) {
  signal.throwIfAborted();
  const env = helperEnv();
  try {
    const { stdout } = await run(join(env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'), [
      '-NoProfile', '-NonInteractive', '-File', fileURLToPath(new URL('./desktop-restart.ps1', import.meta.url)),
      '-HostProcess', String(process.pid), '-Probe', ...(force ? ['-ManagedQuit'] : []),
    ], { env, windowsHide: true, signal, maxBuffer: 4096 });
    return stdout.trim() === 'ready';
  } catch (error) {
    if (error.code === 3) return false;
    if ([10,11,12].includes(error.code)) return unavailable.get(error.code);
    throw error;
  }
}

// A direct upgrade can encounter the native scheduled-task warning even
// when no tasks are running. Authorize that decision only after a *second*
// live check; passive updates, EOF, timeout and unload never authorize it.
export async function requestQuit(check, signal, invoked, relay = fileURLToPath(new URL('./desktop-restart-relay.cjs', import.meta.url)), confirm) {
  signal.throwIfAborted();
  const env = helperEnv();
  env.ELECTRON_RUN_AS_NODE = '1';
  const child = spawn(process.execPath, [relay, ...(confirm ? ['--managed-quit'] : [])],
    { env, cwd: process.env.SystemRoot, stdio: ['pipe', 'pipe', 'ignore'], detached: true, windowsHide: true });
  const done = Promise.withResolvers();
  let received = '', phase = 'start', deadline, acknowledgement;
  function finish(status) {
    clearTimeout(deadline);
    child.stdin.destroy(); child.stdout.destroy(); child.unref();
    done.resolve(status);
  }
  const stop = () => finish('interrupted');
  const failed = () => finish('helper_failed');
  child.on('error', failed);
  child.on('close', code => {
    if (phase === 'start' && unavailable.has(code)) return finish({ status: 'quit_unavailable', reason: unavailable.get(code) });
    finish(code === 2 ? 'cancelled' : code === 3 && phase === 'start' ? 'quit_unavailable' : 'helper_failed');
  });
  child.stdin.on('error', failed);
  child.stdout.on('error', failed);
  signal.addEventListener('abort', stop, { once: true });
  const timeout = setTimeout(stop, 65_000);
  try {
    child.stdout.setEncoding('utf8');
    function receive(marker) {
      if (phase === 'go' && marker === 'invoked') {
        phase = 'invoked';
        acknowledgement = Promise.resolve().then(invoked).catch(failed);
        return;
      }
      const decision = phase === 'invoked' && marker === 'confirm' && confirm;
      if (!decision && (phase !== 'start' || marker !== 'menu')) return failed();
      phase = 'checking';
      deadline = setTimeout(stop, 5_000);
      const validate = decision ? acknowledgement.then(confirm) : Promise.resolve().then(check);
      void validate.then(ok => {
        clearTimeout(deadline);
        if (signal.aborted || child.stdin.destroyed) return;
        phase = !ok ? 'stop' : decision ? 'confirmed' : 'go';
        if (ok && confirm && !decision) child.stdin.write('go\n');
        else child.stdin.end(ok ? 'go\n' : 'stop\n');
      }, stop);
    }
    child.stdout.on('data', data => {
      const lines = (received + data).split('\n');
      received = lines.pop();
      for (const line of lines) receive(line.trim());
    });
    // On successful restart, THIS process exits before the helper. No child
    // exit code seen by a surviving Host can confirm a successful relaunch.
    const status = await done.promise;
    await acknowledgement;
    return status;
  } finally { clearTimeout(timeout); signal.removeEventListener('abort', stop); }
}

export function attachDesktop(scope) {
  if (process.platform !== 'win32' || !process.connected || !/[\\/]dsh-desktop-host[\\/]lib[\\/]index\.js$/i.test(process.argv[1])) return;
  const probe = draftProbe();
  scope.inject(LOCAL_BROWSER_SERVICES, ctx => {
    ctx.effect(() => {
      const off = ctx.webServer.register(probe.route(ctx.connection));
      return () => { off(); probe.close(); };
    }, 'harness-enhanced: Desktop readiness');
  });
  return { notify: probe.notify, ready: probe.ready, preflight: probeDesktop,
    restart: (check, signal, invoked, confirm) => requestQuit(check, signal, invoked, undefined, confirm) };
}

// The market and built-in UI both delegate to the native manager. Its settled
// operation, not a successful package-process exit, identifies a saved update.
export function watchNativeUpdates({ on, get, shared, dispatch, signal, managed, run, warn }) {
  const inventory = () => Promise.resolve(get('pluginManager').listBundles())
    .then(rows => new Map(rows.filter(row => row.installed).map(row => [row.name, row.version])));
  const versions = shared.versions ??= inventory().catch(error => {
    warn('Desktop restart: initial inventory unavailable', error); return new Map();
  });
  // Persist pending external market updates across self-upgrade HMR reloads so
  // an update waiting behind a managed batch (or mid-validation) is resumed.
  const saved = shared.nativeSaved ??= new Map();
  const pendingValidation = shared.nativePending ??= new Map();
  function startRunner(opId) {
    if (signal.aborted || !saved.size) return;
    if (shared.nativeRunner && !shared.nativeRunner.signal.aborted) return;
    const token = randomUUID();
    shared.nativeRunner = { token, id: opId, signal };
    // Never make plugin-manager event delivery wait for a running chat.
    dispatch(() => run(opId, saved)).catch(error => {
      if (!signal.aborted) warn('Desktop restart: aborted', error);
    }).finally(() => {
      if (shared.nativeRunner?.token === token) delete shared.nativeRunner;
      // Preserve pending entries if unloaded by HMR so the replacement fiber takes over.
      if (!signal.aborted && !shared.nativeRunner) saved.clear();
    });
  }
  async function validateAndQueue(target, version, opId) {
    const known = await versions;
    try {
      const row = (await get('pluginManager').listBundles()).find(entry => entry.name === target);
      if (signal.aborted) return;
      if (!row?.installed || !row.enabled || row.error || row.version !== version || await managed(target, version)
          || known.get(target) !== version || signal.aborted) {
        if (!signal.aborted && pendingValidation.get(target)?.version === version) pendingValidation.delete(target);
        return;
      }
      if (pendingValidation.get(target)?.version === version) pendingValidation.delete(target);
      saved.set(row.name, row.version);
      startRunner(opId);
    } catch (error) {
      if (!signal.aborted) {
        if (pendingValidation.get(target)?.version === version) pendingValidation.delete(target);
        warn('Desktop restart: native update could not be confirmed', error);
      }
    }
  }
  on('plugin-manager/operation', async op => {
    if (op.phase !== 'settled' || !op.target) return;
    const known = await versions;
    const previous = known.get(op.target);
    if (op.changed && (op.reason === 'remove' || op.reason === 'install' || op.enabled === false)) {
      saved.delete(op.target);
      pendingValidation.delete(op.target);
    }
    if (op.reason !== 'install' || !op.version) return;
    if (op.application === 'applied' || op.application === 'restart-required') known.set(op.target, op.version);
    if (signal.aborted || op.application !== 'restart-required' || !op.changed || !previous || previous === op.version) return;
    pendingValidation.set(op.target, { version: op.version, opId: op.id });
    await validateAndQueue(op.target, op.version, op.id);
  }, { global: true });
  for (const [target, { version, opId }] of [...pendingValidation.entries()]) {
    void validateAndQueue(target, version, opId);
  }
  if (saved.size > 0 && (!shared.nativeRunner || shared.nativeRunner.signal.aborted)) {
    startRunner(randomUUID());
  }
}

export async function waitForDesktop({ desktop, activity, continuation, get, id, rootId, signal, valid, diagnostic,
  commit, invoked, idleQuietMs, pollMs, force = true, stopTimeoutMs = 15_000, outcome: releaseOutcome = 'restart-required', recheck }) {
  let quietFrom, ticket, rows = [], finalStatus;
  function outcome(result, acknowledged) {
    if (result?.status === 'quit_unavailable') {
      diagnostic?.(result.reason);
      return 'quit_unavailable';
    }
    return result === 'requested' && !acknowledged ? 'helper_failed' : result;
  }
  const current = () => !signal.aborted && valid() && activity.restartIdle(ticket)
    && continuation.stopped(rows);
  const check = async () => {
    if (recheck && !await recheck()) return false;
    if (!current() || !await scheduleClear(get, rows) || !await desktop.ready(id, signal)) return false;
    const latest = await activity.sample(signal);
    return latest.ticket === ticket && current();
  };
  async function flush() {
    const sessions = get('sessions');
    const writes = get('agents').list().map(agent => Promise.resolve().then(() => sessions.flush(agent.session)));
    try {
      const results = await observeUntil(Promise.all(writes), AbortSignal.any([signal, AbortSignal.timeout(5000)]));
      return results.every(ok => ok === true);
    } catch {
      signal.throwIfAborted();
      return false;
    }
  }
  try {
    if (force) {
      let exitTicket;
      let exitState = new Map();
      const captureState = () => new Map(get('agents').list().map(a => [
        a.id,
        `${a.session.seq}|${(a.inbox?.nextStep ?? []).map(m => m?.id).join(',')}|${(a.inbox?.nextTurn ?? []).map(m => m?.id).join(',')}`,
      ]));
      const statesEqual = (a, b) => a.size === b.size && [...a].every(([k, v]) => b.get(k) === v);
      const stateChanged = () => !statesEqual(exitState, captureState());
      const captureExitSnapshot = async () => {
        for (let attempt = 0; attempt < 3; attempt++) {
          if (signal.aborted || !valid()) return { ok: false };
          if (!await flush()) return { ok: false, unconfirmed: true };
          const snapSample = await activity.sample(signal, { force: true });
          if (snapSample.active.length || snapSample.ticket === undefined || !activity.restartIdle(snapSample.ticket, { force: true })) {
            return { ok: false };
          }
          const beforeState = captureState();
          await continuation.snapshotPreQuitInboxes?.(id);
          // Re-verify AFTER ledger.save(): if ANY queue/seq or activity ticket
          // changed while snapshotPreQuitInboxes awaited disk I/O, the on-disk
          // snapshot is stale — retry cleanly or fail closed rather than Quit.
          const afterState = captureState();
          const afterSample = await activity.sample(signal, { force: true });
          if (afterSample.active.length || afterSample.ticket === undefined || !activity.restartIdle(afterSample.ticket, { force: true })) {
            return { ok: false };
          }
          if (afterSample.ticket === snapSample.ticket && statesEqual(beforeState, afterState)) {
            exitTicket = afterSample.ticket;
            exitState = beforeState;
            return { ok: true };
          }
        }
        return { ok: false };
      };
      const forceCheck = async () => {
        if (signal.aborted || !valid()) return false;
        if (recheck && !await recheck()) return false;
        const latest = await activity.sample(signal, { force: true });
        if (latest.active.length || latest.ticket === undefined || !activity.restartIdle(latest.ticket, { force: true })) return false;
        if (latest.ticket !== exitTicket || stateChanged()) {
          // A queue withdrawal/edit occurred while the tray menu opened: flush
          // and refresh the exit-boundary inbox snapshot before allowing Quit!
          const refreshed = await captureExitSnapshot();
          if (!refreshed.ok) return false;
        }
        return true;
      };
      while (valid()) {
        signal.throwIfAborted();
        const parked = await continuation.parkAll(id, { activity, stopTimeoutMs, valid });
        if (parked?.takeover) { finalStatus = 'interrupted'; return finalStatus; }
        if (parked?.unconfirmed) { finalStatus = 'unconfirmed'; return finalStatus; }
        if (!parked?.ok) {
          if (!valid()) break;
          await delay(pollMs, undefined, { signal });
          continue;
        }
        if (activity.pendingChildNotice?.()) {
          diagnostic?.('pending_child_notice');
          finalStatus = 'unconfirmed';
          return finalStatus;
        }
        const snapped = await captureExitSnapshot();
        if (snapped.unconfirmed) { finalStatus = 'unconfirmed'; return finalStatus; }
        if (!snapped.ok) {
          await delay(pollMs, undefined, { signal });
          continue;
        }
        if (!await commit()) { finalStatus = 'cancelled'; return finalStatus; }
        if (!await forceCheck()) { finalStatus = 'interrupted'; return finalStatus; }
        let acknowledged = false;
        const status = await desktop.restart(forceCheck, signal, async () => {
          await invoked?.(); acknowledged = true;
        }, async () => {
          if (!acknowledged || signal.aborted || !valid() || stateChanged()) return false;
          if (recheck && !await recheck()) return false;
          const latest = await activity.sample(signal, { force: true });
          return valid() && !signal.aborted && latest.ticket === exitTicket && !latest.active.length
            && activity.restartIdle(exitTicket, { force: true }) && !stateChanged();
        });
        finalStatus = outcome(status, acknowledged);
        return finalStatus;
      }
      finalStatus = 'expired';
      return finalStatus;
    }
    while (valid()) {
      signal.throwIfAborted();
      const sample = await activity.sample(signal);
      activity.coordinate({ id, rootId }, sample.active, continuation);
      const steps = activity.restartSteps(sample.ticket);
      if (!steps || sample.ticket !== ticket) {
        ticket = sample.ticket; quietFrom = undefined;
      } else if (quietFrom === undefined) quietFrom = performance.now();
      else if (performance.now() - quietFrom >= idleQuietMs) {
        quietFrom = undefined;
        if (steps.length) {
          const planned = continuation.plan(steps);
          const unchanged = () => !signal.aborted && valid()
            && activity.restartSteps(ticket)?.length === steps.length;
          if (!planned || !await scheduleClear(get, planned, true)
              || !await desktop.ready(id, signal, steps.map(agent => agent.id)) || !unchanged()) {
            activity.releaseSteps(id);
            continue;
          }
          // Flush before ending the old turns and again with the exact hook
          // closers. Once anyone stops, abandon a lost window rather than loop.
          if (!await flush()) { finalStatus = 'unconfirmed'; return finalStatus; }
          if ((await activity.sample(signal)).ticket !== ticket || !unchanged()) { finalStatus = 'interrupted'; return finalStatus; }
          if (!await continuation.park(id, planned, unchanged)) { finalStatus = 'interrupted'; return finalStatus; }
          rows = planned;
          activity.releaseSteps(id);
          ticket = (await activity.sample(signal)).ticket;
          // Give the client the same quiet window to observe the new idle
          // statuses. From here on, no running row is exempt from the probe.
          if (!current()) { finalStatus = 'interrupted'; return finalStatus; }
        } else if (!await check()) continue;
        await delay(idleQuietMs, undefined, { signal });
        if (current()) {
          if (!await flush()) { finalStatus = 'unconfirmed'; return finalStatus; }
          if (await check()) {
            await continuation.snapshotPreQuitInboxes?.(id);
            if (!await commit()) { finalStatus = 'cancelled'; return finalStatus; }
            if (!current()) { finalStatus = 'interrupted'; return finalStatus; }
            let acknowledged = false;
            const status = await desktop.restart(check, signal, async () => {
              await invoked?.(); acknowledged = true;
            });
            finalStatus = outcome(status, acknowledged);
            return finalStatus;
          }
        }
        if (rows.length) { finalStatus = 'interrupted'; return finalStatus; }
      }
      await delay(pollMs, undefined, { signal });
    }
    finalStatus = 'expired';
    return finalStatus;
  } finally {
    activity.releaseSteps(id);
    // The install is already saved even when Quit failed or was cancelled.
    if (finalStatus !== 'requested') await continuation.release(id, { outcome: releaseOutcome, restarted: false });
  }
}
