import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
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

// Ask the still-live Host again at the opened Quit menu. Desktop retains
// control of any subsequent confirmation. EOF, timeout and unload mean stop.
export async function requestQuit(check, signal, invoked, relay = fileURLToPath(new URL('./desktop-restart-relay.cjs', import.meta.url))) {
  signal.throwIfAborted();
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(?:DSH_|ELECTRON_|NODE_|ORIGINAL_XDG_)|KEY|SECRET|TOKEN|PASSWORD/i.test(key)));
  env.ELECTRON_RUN_AS_NODE = '1';
  const child = spawn(process.execPath, [relay],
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
  child.on('close', code => finish(code === 2 ? 'cancelled' : 'helper_failed'));
  child.stdin.on('error', failed);
  child.stdout.on('error', failed);
  signal.addEventListener('abort', stop, { once: true });
  const timeout = setTimeout(stop, 50_000);
  try {
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', data => {
      received += data;
      if (!received.endsWith('\n')) return;
      const marker = received.trim(); received = '';
      if (phase === 'go' && marker === 'invoked') {
        phase = 'invoked';
        acknowledgement = Promise.resolve().then(invoked).catch(failed);
        return;
      }
      if (phase !== 'start' || marker !== 'menu') return failed();
      phase = 'checking';
      deadline = setTimeout(stop, 5_000);
      void check().then(ok => {
        clearTimeout(deadline);
        phase = ok ? 'go' : 'stop';
        if (!signal.aborted && !child.stdin.destroyed) child.stdin.end(`${phase}\n`);
      }, stop);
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
  return { notify: probe.notify, ready: probe.ready, restart: requestQuit };
}

// The market and built-in UI both delegate to the native manager. Its settled
// operation, not a successful package-process exit, identifies a saved update.
export function watchNativeUpdates({ on, get, shared, dispatch, signal, managed, run, warn }) {
  const inventory = () => Promise.resolve(get('pluginManager').listBundles())
    .then(rows => new Map(rows.filter(row => row.installed).map(row => [row.name, row.version])));
  const versions = shared.versions ??= inventory().catch(error => {
    warn('Desktop restart: initial inventory unavailable', error); return new Map();
  });
  let pending;
  const saved = new Map();
  on('plugin-manager/operation', async op => {
    if (op.phase !== 'settled' || !op.target) return;
    const known = await versions;
    const previous = known.get(op.target);
    if (op.changed && (op.reason === 'remove' || op.reason === 'install' || op.enabled === false)) saved.delete(op.target);
    if (op.reason !== 'install' || !op.version) return;
    if (op.application === 'applied' || op.application === 'restart-required') known.set(op.target, op.version);
    if (signal.aborted || op.application !== 'restart-required' || !op.changed || !previous || previous === op.version) return;
    try {
      const row = (await get('pluginManager').listBundles()).find(entry => entry.name === op.target);
      if (!row?.installed || !row.enabled || row.error || row.version !== op.version || await managed()
          || known.get(op.target) !== op.version || signal.aborted) return;
      saved.set(row.name, row.version);
      if (pending) return;
      // Never make plugin-manager event delivery wait for a running chat.
      pending = dispatch(() => run(op.id, saved)).catch(error => {
        if (!signal.aborted) warn('Desktop restart: aborted', error);
      }).finally(() => { pending = undefined; saved.clear(); });
    } catch (error) { if (!signal.aborted) warn('Desktop restart: native update could not be confirmed', error); }
  }, { global: true });
}

export async function waitForDesktop({ desktop, activity, continuation, get, id, rootId, signal, valid,
  commit, invoked, idleQuietMs, pollMs }) {
  let quietFrom, ticket, rows = [];
  const current = () => !signal.aborted && valid() && activity.restartIdle(ticket)
    && continuation.stopped(rows);
  const check = async () => {
    if (!current() || !await scheduleClear(get, rows) || !await desktop.ready(id, signal)) return false;
    const latest = await activity.sample(signal);
    return latest.ticket === ticket && current();
  };
  async function flush() {
    const sessions = get('sessions');
    const writes = get('agents').list().map(agent => sessions.flush(agent.session));
    const results = await observeUntil(Promise.all(writes), AbortSignal.any([signal, AbortSignal.timeout(5000)]));
    return results.every(ok => ok === true);
  }
  try {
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
          if (!await flush()) return 'unconfirmed';
          if ((await activity.sample(signal)).ticket !== ticket || !unchanged()) return 'interrupted';
          if (!await continuation.park(id, planned, unchanged)) return 'interrupted';
          rows = planned;
          activity.releaseSteps(id);
          ticket = (await activity.sample(signal)).ticket;
          // Give the client the same quiet window to observe the new idle
          // statuses. From here on, no running row is exempt from the probe.
          if (!current()) return 'interrupted';
        } else if (!await check()) continue;
        await delay(idleQuietMs, undefined, { signal });
        if (current()) {
          if (!await flush()) return 'unconfirmed';
          if (await check()) {
            if (!await commit()) return 'cancelled';
            if (!current()) return 'interrupted';
            let acknowledged = false;
            const status = await desktop.restart(check, signal, async () => {
              await invoked?.(); acknowledged = true;
            });
            return status === 'requested' && !acknowledged ? 'helper_failed' : status;
          }
        }
        if (rows.length) return 'interrupted';
      }
      await delay(pollMs, undefined, { signal });
    }
    return 'expired';
  } finally {
    activity.releaseSteps(id);
    await continuation.release(id);
  }
}
