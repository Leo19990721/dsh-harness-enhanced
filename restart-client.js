import { RESTART_HEADER, RESTART_PATH } from './local-link-path.js';
import { showUpgradeNotice } from './safe-idle-upgrade-client.js';

// Desktop's own page holds one idle request. Background timer throttling must
// not turn the absence of a recent poll into permission to quit.
export function attachRestartReader(ctx, clear, view = globalThis) {
  if (view.location?.protocol !== 'dsh-app:' || view.location.host !== 'app'
      || view.__DSH_TRANSPORT__?.ownsHost !== true || ctx.connection.isLoopback !== true) return;
  const stop = new AbortController();
  let timer;
  const post = headers => view.fetch(RESTART_PATH, { method: 'POST', redirect: 'error', cache: 'no-store',
    headers: { [RESTART_HEADER]: '1', 'x-dsh-notice-capable': '1', ...headers }, signal: AbortSignal.any([stop.signal, AbortSignal.timeout(30_000)]) });
  function clean(parked) {
    try {
      const editor = view.document.activeElement;
      return Boolean(ctx.connection.generation.getSnapshot()) && clear(parked)
        && !editor?.matches?.('textarea:focus, input:focus, [role="dialog"] *, [contenteditable="true"]:not([data-lexical-editor])');
    } catch { return false; }
  }
  async function listen() {
    while (!stop.signal.aborted) {
      try {
        const response = await post();
        if (stop.signal.aborted) return;
        if (!response.ok) break;
        const notice = response.headers.get('x-dsh-notice');
        if (notice) {
          if (!await showUpgradeNotice(ctx, view, response, stop.signal)) break;
          await post({ 'x-dsh-notice': notice });
          continue;
        }
        const probe = response.headers.get('x-dsh-probe');
        if (!probe) continue;
        const batch = response.headers.get('x-dsh-update');
        // Only the first, reversible probe can name still-running local steps.
        const ids = response.headers.get('x-dsh-parked');
        const parked = ids ? new Set(JSON.parse(decodeURIComponent(ids))) : undefined;
        const ready = clean(parked);
        await post({ 'x-dsh-probe': probe, 'x-dsh-draft': ready && batch ? 'clear' : 'busy' });
      } catch { break; }
    }
    if (!stop.signal.aborted) timer = view.setTimeout(listen, 2500);
  }
  void listen();
  return () => { stop.abort(); view.clearTimeout(timer); };
}
