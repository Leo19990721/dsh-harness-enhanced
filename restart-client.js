import { RESTART_HEADER, RESTART_PATH } from './local-link-path.js';

// Desktop's own page holds one idle request. Background timer throttling must
// not turn the absence of a recent poll into permission to quit.
export function attachRestartReader(ctx, clear, view = globalThis) {
  if (view.location?.protocol !== 'dsh-app:' || view.location.host !== 'app'
      || view.__DSH_TRANSPORT__?.ownsHost !== true || ctx.connection.isLoopback !== true) return;
  const stop = new AbortController();
  let timer, notified;
  const post = headers => view.fetch(RESTART_PATH, { method: 'POST', redirect: 'error', cache: 'no-store',
    headers: { [RESTART_HEADER]: '1', ...headers }, signal: AbortSignal.any([stop.signal, AbortSignal.timeout(30_000)]) });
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
        const probe = response.headers.get('x-dsh-probe');
        if (!probe) continue;
        const batch = response.headers.get('x-dsh-update');
        // Only the first, reversible probe can name still-running local steps.
        const ids = response.headers.get('x-dsh-parked');
        const parked = ids ? new Set(JSON.parse(decodeURIComponent(ids))) : undefined;
        const ready = clean(parked);
        if (batch && notified !== batch) {
          ctx.contextMenus.notify(ready ? '插件已更新。DSH 即将重启；如出现退出提示，请在 30 秒内确认。'
            : '插件已更新。请先处理待发内容，DSH 将在空闲时重启。');
          notified = batch;
        }
        await post({ 'x-dsh-probe': probe, 'x-dsh-draft': ready && clean(parked) && batch ? 'clear' : 'busy' });
      } catch { break; }
    }
    if (!stop.signal.aborted) timer = view.setTimeout(listen, 2500);
  }
  void listen();
  return () => { stop.abort(); view.clearTimeout(timer); };
}
