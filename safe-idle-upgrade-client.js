// The native context-menu service returns void. A matching rendered alert on
// the visible Desktop, not a call to notify(), is the acknowledgement.
export async function showUpgradeNotice(ctx, view, response, signal) {
  const doc = view.document;
  const generation = ctx.connection.generation.getSnapshot();
  if (signal.aborted || doc.visibilityState !== 'visible' || !generation) return false;
  const encoded = response.headers.get('x-dsh-notice-text');
  if (!encoded) return false;
  const text = decodeURIComponent(encoded);
  const alerts = () => [...doc.querySelectorAll('[role="alert"]')];
  // A previous delivery of the same text never acknowledges a new challenge.
  const existing = new Set(alerts());
  const { promise, resolve } = Promise.withResolvers();
  const rendered = new view.MutationObserver(() => {
    if (doc.visibilityState === 'visible' && ctx.connection.generation.getSnapshot() === generation
        && alerts().some(node => !existing.has(node) && node.textContent === text && node.getClientRects().length)) resolve(true);
  });
  const guard = AbortSignal.any([signal, AbortSignal.timeout(1500)]);
  const stop = () => resolve(false);
  try {
    guard.addEventListener('abort', stop, { once: true });
    rendered.observe(doc.body, { childList: true, subtree: true });
    ctx.contextMenus.notify(text);
    return await promise;
  } finally {
    guard.removeEventListener('abort', stop);
    rendered.disconnect();
  }
}
