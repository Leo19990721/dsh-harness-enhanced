import { canRestoreDraft } from './restore-draft.js';
import { attachRestartReader } from './restart-client.js';

const DRAFT_ATTACHMENT_RETAIN_SOURCE = 'harnessEnhancedDraftAttachment';

function retainTargetFor(binding, snapshot) {
  return snapshot.subagent?.address ?? binding.sessionId;
}

export function attachDraftAttachmentRetention(ctx, watchRestart) {
  const { sessions, uiSession, conversation } = ctx;
  const tracked = new Map();
  let disposed = false;
  let inResolve = 0;
  let suppressRetain = false;
  let archivedIds = new Set();
  let lastHostHome;

  function shouldRetain(entry) {
    if (disposed || suppressRetain || !entry.live) return false;
    const { binding, input } = entry;
    if (sessions.binding(binding.sessionId) !== binding) return false;
    if (input.state.getSnapshot().attachmentIds.length === 0) return false;
    const snapshot = binding.session.getSnapshot();
    if (snapshot.removed) return false;
    if (archivedIds.has(binding.sessionId)) return false;
    const parentId = snapshot.subagent?.address.parentSessionId;
    if (parentId !== undefined && archivedIds.has(parentId)) return false;
    if (snapshot.subagent === null) {
      const list = sessions.list.getSnapshot();
      if (list.phase === 'ready' && !(binding.sessionId in list.byId)) return false;
    } else if (snapshot.subagent.address.mode !== 'continuable') {
      return false;
    }
    return true;
  }

  function release(entry, { untrack = false } = {}) {
    if (untrack) {
      if (!entry.live) return;
      entry.live = false;
      tracked.delete(entry.binding);
      for (const dispose of entry.disposers.splice(0)) dispose();
    }
    const ref = entry.reference;
    if (ref === null) return;
    entry.reference = null;
    ref.release();
  }

  function reconcile(entry) {
    if (!entry.live) return;
    const { binding } = entry;
    if (sessions.binding(binding.sessionId) !== binding) {
      release(entry, { untrack: true });
      return;
    }
    if (!shouldRetain(entry)) {
      release(entry);
      return;
    }
    if (entry.reference !== null || entry.retaining) return;
    if (inResolve > 0) {
      // UiSession.sourceFor calls materialize() before inserting into this.bindings;
      // defer retain to a microtask so publishRetention cannot re-enter sourceFor.
      if (!entry.scheduled) {
        entry.scheduled = true;
        queueMicrotask(() => {
          entry.scheduled = false;
          reconcile(entry);
        });
      }
      return;
    }
    entry.retaining = true;
    let ref;
    let bound;
    try {
      const target = retainTargetFor(binding, binding.session.getSnapshot());
      ref = sessions.retain(target, { source: DRAFT_ATTACHMENT_RETAIN_SOURCE });
      bound = ref.binding;
    } catch (error) {
      console.error('[harness-enhanced] failed to retain draft attachment session:', binding.sessionId, error);
      ref?.release();
      return;
    } finally {
      entry.retaining = false;
    }
    if (bound !== binding || !shouldRetain(entry)) {
      ref.release();
      return;
    }
    entry.reference = ref;
  }

  function reconcileAll() {
    for (const entry of [...tracked.values()]) reconcile(entry);
  }

  function track(binding) {
    if (disposed) return;
    const existing = tracked.get(binding);
    if (existing) {
      reconcile(existing);
      return;
    }
    if (sessions.binding(binding.sessionId) !== binding) return;
    const snapshot = binding.session.getSnapshot();
    // Skip known non-continuable subagents; keep 'unknown' tracked so cold-opened
    // subagents can retain once identity resolves to 'continuable'.
    const subagentMode = snapshot.subagent?.address.mode;
    if (subagentMode !== undefined && subagentMode !== 'continuable' && subagentMode !== 'unknown') return;
    const input = conversation.input.for(binding.ctx);
    const entry = {
      binding,
      input,
      reference: null,
      retaining: false,
      scheduled: false,
      live: true,
      disposers: [],
    };
    tracked.set(binding, entry);
    entry.disposers.push(
      input.state.subscribe(() => reconcile(entry)),
      binding.session.subscribe(() => reconcile(entry)),
      binding.ctx.effect(() => () => release(entry, { untrack: true }), 'harness-enhanced: draft attachment scope'),
    );
    reconcile(entry);
  }

  ctx.inject(['workspaces'], wsScope => {
    const syncArchived = () => {
      archivedIds = new Set(wsScope.workspaces.list.getSnapshot().archivedSessionIds);
      reconcileAll();
    };
    wsScope.effect(() => {
      const off = wsScope.workspaces.list.subscribe(syncArchived);
      syncArchived();
      return () => {
        off();
        archivedIds = new Set();
      };
    }, 'harness-enhanced: draft attachment archive watcher');
  });

  ctx.inject(['connection'], connScope => {
    const syncHost = () => {
      const home = connScope.connection.generation.getSnapshot()?.host.home;
      if (!home) return;
      if (lastHostHome !== undefined && lastHostHome !== home) {
        suppressRetain = true;
        try {
          for (const entry of [...tracked.values()]) release(entry);
        } finally {
          suppressRetain = false;
        }
      }
      lastHostHome = home;
    };
    connScope.effect(() => {
      const off = connScope.connection.generation.subscribe(syncHost);
      syncHost();
      return () => {
        off();
        lastHostHome = undefined;
      };
    }, 'harness-enhanced: draft attachment host watcher');
  });

  function draftsClear(parked) {
    const list = sessions.list.getSnapshot();
    if (disposed || inResolve || suppressRetain || list.phase !== 'ready') return false;
    for (const row of Object.values(list.byId)) {
      if ((row.running && !parked?.has(row.id)) || (row.retainedBy.mainView && !tracked.has(sessions.binding(row.id)))) return false;
    }
    for (const { binding, input } of tracked.values()) {
      const state = input.state.getSnapshot();
      if (sessions.binding(binding.sessionId) !== binding || !canRestoreDraft(state) || state.queue?.length !== 0) return false;
    }
    return true;
  }
  if (watchRestart) watchRestart(draftsClear);
  else ctx.inject(['connection', 'contextMenus'], scope => {
    scope.effect(() => attachRestartReader(scope, draftsClear), 'harness-enhanced: Desktop draft probe');
  });

  return ctx.effect(() => {
    const disposeList = sessions.list.subscribe(reconcileAll);
    const disposeProvide = uiSession.provide({
      resolve(binding) {
        inResolve += 1;
        try {
          track(binding);
        } finally {
          inResolve -= 1;
        }
        return {};
      },
    });
    return () => {
      disposed = true;
      disposeProvide();
      disposeList();
      for (const entry of [...tracked.values()]) release(entry, { untrack: true });
    };
  }, 'harness-enhanced: retain sessions with draft attachments');
}
