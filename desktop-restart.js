import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { localBrowser } from './directory-link-host.js';
import { RESTART_HEADER, RESTART_PATH } from './local-link-path.js';
import { observeUntil } from './safe-idle-upgrade-runtime.js';

// Renderer can only answer a short-lived challenge. Issuing a restart is a Host
// decision, never a browser request. One challenge per check, never cached.
export function draftProbe() {
  let pending, listener;
  return {
    close() { listener?.(); pending?.resolve(false); },
    async ready(id, signal) {
      if (pending) return false;
      const current = pending = { id, code: randomUUID(), ...Promise.withResolvers() };
      listener?.();
      try {
        return await observeUntil(current.promise, AbortSignal.any([signal, AbortSignal.timeout(4500)]));
      } catch { signal.throwIfAborted(); return false; }
      finally { pending = undefined; }
    },
    route(connection) {
      return { kind: 'exact', path: RESTART_PATH, handler(req, res) {
        const reply = (status, headers) => { res.writeHead(status, { 'Cache-Control': 'no-store', ...headers }); res.end(); };
        if (req.url !== RESTART_PATH) return reply(404);
        if (req.method !== 'POST') return reply(405);
        if (req.headers['transfer-encoding'] || Number(req.headers['content-length'] ?? 0) !== 0) return reply(413, { Connection: 'close' });
        if (req.headers.origin || req.headers['sec-fetch-site'] || !localBrowser(req, connection, RESTART_HEADER)) return reply(403);
        const probe = req.headers['x-dsh-probe'];
        if (probe) {
          if (probe === pending?.code) pending.resolve(req.headers['x-dsh-draft'] === 'clear');
          return reply(204);
        }
        if (listener) return reply(409);
        const wake = listener = () => {
          clearTimeout(timer);
          listener = undefined;
          if (!res.destroyed) reply(204, pending && { 'x-dsh-probe': pending.code, 'x-dsh-update': pending.id });
        };
        const timer = setTimeout(wake, 20_000);
        res.once('close', () => { if (listener === wake) wake(); });
        if (pending) wake();
      } };
    },
  };
}

// Ask the still-live Host again at the opened Quit menu. Desktop retains
// control of any subsequent confirmation. EOF, timeout and unload mean stop.
async function requestQuit(check, signal) {
  const system = join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const file = fileURLToPath(new URL('./desktop-restart.ps1', import.meta.url));
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(?:DSH_|ELECTRON_|NODE_|ORIGINAL_XDG_)|KEY|SECRET|TOKEN|PASSWORD/i.test(key)));
  const child = spawn(system, ['-NoProfile', '-NonInteractive', '-File', file, '-HostProcess', String(process.pid)],
    { env, cwd: process.env.SystemRoot, stdio: ['pipe', 'pipe', 'ignore'], detached: true, windowsHide: true });
  const done = Promise.withResolvers();
  child.on('error', () => done.resolve('helper_failed'));
  child.on('exit', code => done.resolve(code === 0 ? 'requested' : code === 2 ? 'cancelled' : 'helper_failed'));
  child.stdin.on('error', () => done.resolve('helper_failed'));
  const stop = () => { child.stdin.destroy(); child.stdout.destroy(); child.unref(); done.resolve('interrupted'); };
  signal.addEventListener('abort', stop, { once: true });
  const timeout = setTimeout(stop, 50_000);
  try {
    let received = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', data => {
      received += data;
      if (!received.endsWith('\n')) return;
      const marker = received.trim(); received = '';
      if (marker !== 'menu') return stop();
      const deadline = setTimeout(stop, 5_000);
      void check().then(ok => {
        clearTimeout(deadline);
        if (!signal.aborted && !child.stdin.destroyed) child.stdin.end(ok ? 'go\n' : 'stop\n');
      }, stop);
    });
    return await done.promise;
  } finally { clearTimeout(timeout); signal.removeEventListener('abort', stop); }
}

export function attachDesktop(scope) {
  if (process.platform !== 'win32' || !process.connected || !/[\\/]dsh-desktop-host[\\/]lib[\\/]index\.js$/i.test(process.argv[1])) return;
  const probe = draftProbe();
  scope.inject(['connection', 'webServer'], ctx => {
    ctx.effect(() => {
      const off = ctx.webServer.register(probe.route(ctx.connection));
      return () => { off(); probe.close(); };
    }, 'harness-enhanced: Desktop readiness');
  });
  return { ready: probe.ready, restart: requestQuit };
}

async function scheduleClear(get) {
  // The listing is ordered by next occurrence. Leave time for the shell's own
  // confirmation, process shutdown and the new Host startup check.
  const schedule = get('schedule');
  if (!schedule) return false;
  let offset = 0;
  for (;;) {
    const page = await schedule.list({ active: true, offset });
    if (!page.total) return page.total === 0;
    if (!page.items.length || page.items.some(task => task.executionActive
        || !(Date.parse(task.scheduledAt) > Date.now() + 120_000))) return false;
    offset += page.items.length;
    if (offset >= page.total) return true;
  }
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

export async function waitForDesktop({ desktop, activity, get, id, signal, valid, confirmed, commit, idleQuietMs, pollMs }) {
  let quietFrom, ticket;
  const current = () => !signal.aborted && valid() && activity.restartIdle(ticket);
  const check = async () => {
    if (!current() || !await scheduleClear(get) || !await desktop.ready(id, signal)) return false;
    const latest = await activity.sample(signal);
    return latest.ticket === ticket && current();
  };
  async function flush() {
    const sessions = get('sessions');
    const writes = get('agents').list().map(agent => sessions.flush(agent.session));
    const results = await observeUntil(Promise.all(writes), AbortSignal.any([signal, AbortSignal.timeout(5000)]));
    return results.every(ok => ok === true);
  }
  while (valid()) {
    signal.throwIfAborted();
    const sample = await activity.sample(signal);
    if (sample.ticket !== ticket || !activity.restartIdle(sample.ticket)) {
      ticket = sample.ticket; quietFrom = undefined;
    } else if (quietFrom === undefined) quietFrom = performance.now();
    else if (performance.now() - quietFrom >= idleQuietMs) {
      quietFrom = undefined;
      if (confirmed && !confirmed()) return 'unconfirmed';
      if (await check()) {
        // Leave a quiet window after notification, without reserving any chat.
        await delay(idleQuietMs, undefined, { signal });
        if (!current()) continue;
        if (!await flush()) return 'unconfirmed';
        if (await check()) {
          if (!await commit()) return 'cancelled';
          if (!current()) return 'interrupted';
          return desktop.restart(check, signal);
        }
      }
    }
    await delay(pollMs, undefined, { signal });
  }
  return 'expired';
}
