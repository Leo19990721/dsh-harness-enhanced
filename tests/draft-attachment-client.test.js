import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { attachDraftAttachmentRetention } from '../draft-attachment-client.js';

function createObservable(initial) {
  let value = initial;
  const listeners = new Set();
  return {
    getSnapshot() { return value; },
    set(next) {
      value = next;
      for (const listener of [...listeners]) listener();
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    listenerCount() { return listeners.size; },
  };
}

function createHostHarness({ initialSessions = ['sess-a', 'sess-b'], hostHome = 'C:\\Users\\Test' } = {}) {
  let generationSeq = 0;
  let attachmentSeq = 0;
  const revokedUrls = [];
  const abortedUploads = [];
  const draftAttachments = new Map();
  const fileUploads = new Map();
  const shells = new WeakMap();
  const inputForCalls = [];
  const liveShellSessions = new Set();
  const scopes = new Map();
  const descriptors = [];
  const materialized = new Map();
  const sessionList = createObservable({
    ids: [...initialSessions],
    byId: Object.fromEntries(initialSessions.map(id => [id, { id, retainedBy: {} }])),
    phase: 'ready',
  });
  const workspacesList = createObservable({ archivedSessionIds: [] });
  const connectionGen = createObservable({ id: 1, host: { home: hostHome } });

  function updateRetentionRow(id) {
    const rec = scopes.get(id);
    const retainedBy = rec ? { ...rec.retainedBy } : {};
    const state = sessionList.getSnapshot();
    const row = state.byId[id];
    if (row) {
      sessionList.set({
        ...state,
        byId: { ...state.byId, [id]: { ...row, retainedBy } },
      });
    }
  }

  function releaseDraftAttachment(id) {
    const att = draftAttachments.get(id);
    if (!att) return;
    draftAttachments.delete(id);
    if (att.previewUrl) revokedUrls.push(att.previewUrl);
    const upload = fileUploads.get(id);
    if (upload?.status === 'uploading') abortedUploads.push(id);
    fileUploads.delete(id);
  }

  function createScopeContext() {
    const cleanups = new Set();
    let disposed = false;
    return {
      effect(fn) {
        if (disposed) return () => {};
        const cleanup = fn();
        let active = true;
        const entry = () => {
          if (!active) return;
          active = false;
          cleanups.delete(entry);
          if (typeof cleanup === 'function') cleanup();
        };
        cleanups.add(entry);
        return entry;
      },
      dispose() {
        if (disposed) return;
        disposed = true;
        for (const fn of [...cleanups]) fn();
        cleanups.clear();
      },
      effectCount() { return cleanups.size; },
    };
  }

  function createShell(binding) {
    const existing = shells.get(binding);
    if (existing) return existing;
    const state = createObservable({ draft: '', attachmentIds: [], phase: 'plain', draftRev: 1, queue: [], occurrences: [] });
    let disposed = false;
    const shell = {
      state,
      addAttachment({ name = 'image.png', kind = 'image', uploading = false } = {}) {
        const id = `att-${++attachmentSeq}`;
        const previewUrl = kind === 'image' ? `blob:mock/${binding.sessionId}/${id}/${name}` : undefined;
        draftAttachments.set(id, { id, kind, name, previewUrl, sessionId: binding.sessionId });
        if (uploading) fileUploads.set(id, { status: 'uploading', loaded: 10, total: 100 });
        else fileUploads.set(id, { status: 'ready', receiptId: `rcpt-${id}` });
        const prev = state.getSnapshot();
        state.set({ ...prev, attachmentIds: [...prev.attachmentIds, id] });
        return id;
      },
      addExistingAttachments(ids) {
        const prev = state.getSnapshot();
        state.set({ ...prev, attachmentIds: [...prev.attachmentIds, ...ids] });
      },
      removeAttachment(id, { release = true } = {}) {
        const prev = state.getSnapshot();
        const next = prev.attachmentIds.filter(x => x !== id);
        if (next.length === prev.attachmentIds.length) return false;
        state.set({ ...prev, attachmentIds: next });
        if (release) releaseDraftAttachment(id);
        return true;
      },
      setDraft(text) {
        const prev = state.getSnapshot();
        state.set({ ...prev, draft: text });
      },
      completeSend({ ok = true } = {}) {
        const prev = state.getSnapshot();
        const sent = prev.attachmentIds;
        if (ok) {
          state.set({ ...prev, draft: '', attachmentIds: [], phase: 'plain' });
          for (const id of sent) releaseDraftAttachment(id);
        } else {
          state.set({ ...prev, phase: 'plain' });
        }
      },
      dispose() {
        if (disposed) return [];
        disposed = true;
        return [...state.getSnapshot().attachmentIds];
      },
    };
    shells.set(binding, shell);
    liveShellSessions.add(binding.sessionId);
    binding.ctx.effect(() => () => {
      const remaining = shell.dispose();
      shells.delete(binding);
      liveShellSessions.delete(binding.sessionId);
      for (const id of remaining) releaseDraftAttachment(id);
    });
    return shell;
  }

  function materializeScope(id, subagentAddress) {
    const ctx = createScopeContext();
    const sessionObs = createObservable({
      sessionId: id,
      removed: false,
      running: false,
      subagent: subagentAddress ? { address: subagentAddress } : null,
    });
    const binding = {
      sessionId: id,
      generation: ++generationSeq,
      ctx,
      session: sessionObs,
    };
    const record = {
      id,
      binding,
      ctx,
      sessionObs,
      refCount: 0,
      retainedBy: {},
      live: true,
    };
    scopes.set(id, record);
    return record;
  }

  function retireScope(id, record) {
    if (!record.live) return;
    record.live = false;
    if (scopes.get(id) === record) scopes.delete(id);
    record.ctx.dispose();
    materialized.delete(record.binding);
    updateRetentionRow(id);
  }

  let mainId;
  let mainRef = null;
  let sourceForReentries = 0;
  let retainHook = null;

  // Mirrors rc.5 UiSession.sourceFor: materialize runs BEFORE bindings.set(owner, record).
  function sourceFor(owner) {
    if (materialized.has(owner)) return materialized.get(owner);
    if (owner._materializing) {
      sourceForReentries += 1;
      throw new Error('Re-entrant uiSession.sourceFor detected!');
    }
    owner._materializing = true;
    try {
      for (const desc of descriptors) desc.resolve(owner);
      const record = { owner };
      materialized.set(owner, record);
      return record;
    } finally {
      owner._materializing = false;
    }
  }

  function publishMain() {
    const byId = sessionList.getSnapshot().byId;
    const nextId = (mainId && (scopes.get(mainId)?.retainedBy.mainView ?? 0) > 0)
      ? mainId
      : Object.values(byId).find(row => (row.retainedBy.mainView ?? 0) > 0)?.id;
    mainId = nextId;
    const owner = nextId ? scopes.get(nextId)?.binding : undefined;
    if (owner) sourceFor(owner);
  }

  sessionList.subscribe(publishMain);

  const sessions = {
    list: sessionList,
    binding(id) { return scopes.get(id)?.binding; },
    retain(target, { source }) {
      retainHook?.(target, source);
      const id = typeof target === 'string' ? target : target.childSessionId;
      const address = typeof target === 'string' ? undefined : target;
      const record = scopes.get(id) ?? materializeScope(id, address);
      record.refCount += 1;
      record.retainedBy[source] = (record.retainedBy[source] ?? 0) + 1;
      const listState = sessionList.getSnapshot();
      if (listState.byId[id] === undefined && address !== undefined) {
        sessionList.set({
          ...listState,
          byId: {
            ...listState.byId,
            [id]: { id, parentId: address.parentSessionId, origin: 'subagent', retainedBy: { ...record.retainedBy } },
          },
        });
      }
      let released = false;
      updateRetentionRow(id);
      return {
        sessionId: id,
        get binding() {
          if (released || !record.live) throw new Error('released');
          return record.binding;
        },
        release() {
          if (released) return;
          released = true;
          if (!record.live) return;
          record.refCount -= 1;
          if (record.retainedBy[source] > 1) record.retainedBy[source] -= 1;
          else delete record.retainedBy[source];
          if (record.refCount === 0) retireScope(id, record);
          else updateRetentionRow(id);
        },
      };
    },
    retainInfo(id) {
      const rec = scopes.get(id);
      return rec ? { referenceCount: rec.refCount, retainedBy: { ...rec.retainedBy } } : { referenceCount: 0, retainedBy: {} };
    },
  };

  const conversation = {
    input: {
      for(actx) {
        for (const rec of scopes.values()) {
          if (rec.ctx === actx) {
            inputForCalls.push(rec.id);
            return createShell(rec.binding);
          }
        }
        throw new Error('conversation.input.for requires a retained Session scope');
      },
    },
  };

  const uiSession = {
    provide(descriptor) {
      descriptors.push(descriptor);
      // Mirrors rc.5 UiSession.rebuildBindings() + publishMain().
      for (const rec of [...materialized.values()]) descriptor.resolve(rec.owner);
      publishMain();
      return () => {
        const idx = descriptors.indexOf(descriptor);
        if (idx >= 0) descriptors.splice(idx, 1);
      };
    },
  };

  // Native conversation descriptor ensures shells exist for materialized bindings.
  uiSession.provide({
    resolve(binding) {
      createShell(binding);
      return {};
    },
  });

  function openSession(target, beforeOpen) {
    const nextRef = sessions.retain(target, { source: 'mainView' });
    beforeOpen?.(nextRef.sessionId);
    const prev = mainRef;
    mainRef = nextRef;
    prev?.release();
    return nextRef;
  }

  function createPluginScope() {
    const scopeCleanups = [];
    const scope = {
      sessions,
      uiSession,
      conversation,
      workspaces: { list: workspacesList },
      connection: { generation: connectionGen },
      effect(cb) {
        const cleanup = cb();
        let active = true;
        const off = () => {
          if (!active) return;
          active = false;
          if (typeof cleanup === 'function') cleanup();
        };
        scopeCleanups.push(off);
        return off;
      },
      inject(_deps, fn) {
        const childCleanups = [];
        const childScope = {
          ...scope,
          effect(cb) {
            const cleanup = cb();
            let active = true;
            const off = () => {
              if (!active) return;
              active = false;
              if (typeof cleanup === 'function') cleanup();
            };
            childCleanups.push(off);
            return off;
          },
        };
        fn(childScope);
        const dispose = () => {
          for (const c of childCleanups.splice(0).reverse()) c();
        };
        scopeCleanups.push(dispose);
        return { dispose };
      },
      dispose() {
        for (const c of scopeCleanups.splice(0).reverse()) c();
      },
    };
    return scope;
  }

  return {
    createPluginScope,
    sessions,
    uiSession,
    conversation,
    workspacesList,
    connectionGen,
    draftAttachments,
    fileUploads,
    revokedUrls,
    abortedUploads,
    inputForCalls,
    liveShellSessions,
    openSession,
    shellOf(id) { return createShell(sessions.binding(id)); },
    setRetainHook(fn) { retainHook = fn; },
    setRemoved(id) {
      const rec = scopes.get(id);
      if (rec) rec.sessionObs.set({ ...rec.sessionObs.getSnapshot(), removed: true });
    },
    setSubagentMode(id, mode) {
      const rec = scopes.get(id);
      const prev = rec?.sessionObs.getSnapshot();
      if (!prev?.subagent) return;
      rec.sessionObs.set({
        ...prev,
        subagent: { address: { ...prev.subagent.address, mode } },
      });
    },
    removeFromList(id) {
      const s = sessionList.getSnapshot();
      const byId = { ...s.byId };
      delete byId[id];
      sessionList.set({ ...s, ids: s.ids.filter(x => x !== id), byId });
    },
    finishUpload(attId) {
      if (fileUploads.has(attId)) fileUploads.set(attId, { status: 'ready', receiptId: `rcpt-${attId}` });
    },
    getSourceForReentries() { return sourceForReentries; },
  };
}

test('Desktop restart checks materialized composers, retained screenshots, outgoing queues and attachment uploads', () => {
  const h = createHostHarness();
  const scope = h.createPluginScope();
  let clear;
  attachDraftAttachmentRetention(scope, check => { clear = check; });
  assert.equal(clear(), true); // Ready catalog, no open composers.
  h.openSession('sess-a');
  const shell = h.shellOf('sess-a');
  assert.equal(clear(), true);
  const active = h.sessions.list.getSnapshot().byId['sess-a'];
  active.running = true;
  assert.equal(clear(), false);
  assert.equal(clear(new Set(['another'])), false);
  assert.equal(clear(new Set(['sess-a'])), true);
  shell.setDraft(' '); assert.equal(clear(new Set(['sess-a'])), false);
  active.running = false;
  assert.equal(clear(), false);
  shell.setDraft('');
  const image = shell.addAttachment({ uploading: true });
  h.openSession('sess-b');
  assert.equal(clear(), false);
  shell.removeAttachment(image);
  const state = h.shellOf('sess-b').state, empty = state.getSnapshot();
  for (const patch of [{ phase: 'sending' }, { queue: [{}] }, { occurrences: [{}] }, { claim: {} }, { queue: undefined }]) {
    state.set({ ...empty, ...patch }); assert.equal(clear(), false);
  }
  state.set(empty); assert.equal(clear(), true);
  scope.dispose(); assert.equal(clear(), false);
});

test('retains binding only while unsent attachments exist; switching away and back preserves screenshot and draft', () => {
  const h = createHostHarness();
  const scope = h.createPluginScope();
  attachDraftAttachmentRetention(scope);

  h.openSession('sess-a');
  const genA1 = h.sessions.binding('sess-a').generation;
  h.shellOf('sess-a').setDraft('check this screenshot');

  // Without attachments, switching away retires sess-a and its shell cleanly (no permanent retention).
  h.openSession('sess-b');
  assert.equal(h.sessions.binding('sess-a'), undefined);
  assert.equal(h.liveShellSessions.has('sess-a'), false);
  assert.equal(h.sessions.retainInfo('sess-a').referenceCount, 0);

  // Switch back, paste a screenshot, switch away, and switch back again.
  h.openSession('sess-a');
  const genA2 = h.sessions.binding('sess-a').generation;
  assert.notEqual(genA2, genA1);
  const shellA2 = h.shellOf('sess-a');
  shellA2.setDraft('unsent note');
  const attId = shellA2.addAttachment({ name: 'image.png' });
  assert.equal(h.sessions.retainInfo('sess-a').referenceCount, 2);
  assert.equal(h.sessions.retainInfo('sess-a').retainedBy.harnessEnhancedDraftAttachment, 1);

  h.openSession('sess-b');
  assert.equal(h.sessions.binding('sess-a').generation, genA2);
  assert.equal(h.sessions.retainInfo('sess-a').referenceCount, 1);
  assert.equal(h.sessions.retainInfo('sess-a').retainedBy.mainView, undefined);
  assert.equal(h.draftAttachments.has(attId), true);
  assert.equal(h.revokedUrls.length, 0);

  // Switch back to sess-a: exact same binding, screenshot, preview URL, and text draft intact.
  h.openSession('sess-a');
  assert.equal(h.sessions.binding('sess-a').generation, genA2);
  assert.deepEqual(h.shellOf('sess-a').state.getSnapshot().attachmentIds, [attId]);
  assert.equal(h.shellOf('sess-a').state.getSnapshot().draft, 'unsent note');
  assert.equal(h.draftAttachments.has(attId), true);

  scope.dispose();
});

test('first mount on an already-open session triggers via uiSession.provide and retains existing attachment without re-entrancy', async () => {
  const h = createHostHarness();
  // Session A is already open with an unsent screenshot BEFORE the plugin activates.
  h.openSession('sess-a');
  const genA = h.sessions.binding('sess-a').generation;
  const attId = h.shellOf('sess-a').addAttachment({ name: 'preexisting.png' });
  assert.equal(h.sessions.retainInfo('sess-a').referenceCount, 1);

  const scope = h.createPluginScope();
  attachDraftAttachmentRetention(scope);
  assert.equal(h.getSourceForReentries(), 0);
  await Promise.resolve();
  assert.equal(h.sessions.retainInfo('sess-a').referenceCount, 2);
  assert.equal(h.sessions.retainInfo('sess-a').retainedBy.harnessEnhancedDraftAttachment, 1);

  h.openSession('sess-b');
  assert.equal(h.sessions.binding('sess-a').generation, genA);
  assert.equal(h.draftAttachments.has(attId), true);

  scope.dispose();
});

test('does not materialize shells for background non-UI sessions or non-continuable subagents', () => {
  const h = createHostHarness({ initialSessions: ['sess-a', 'sess-b', 'bg-gateway', 'bg-ctrl'] });
  const scope = h.createPluginScope();
  attachDraftAttachmentRetention(scope);

  // Non-UI background sessions retained by gateway / controllerOperation must never create input shells.
  const gwRef = h.sessions.retain('bg-gateway', { source: 'gateway' });
  const ctrlRef = h.sessions.retain('bg-ctrl', { source: 'controllerOperation' });
  assert.equal(h.liveShellSessions.has('bg-gateway'), false);
  assert.equal(h.liveShellSessions.has('bg-ctrl'), false);
  assert.equal(h.inputForCalls.includes('bg-gateway'), false);
  assert.equal(h.inputForCalls.includes('bg-ctrl'), false);

  // Known non-continuable subagent opened in UI skips conversation.input.for lookup entirely.
  const oneShotChild = { parentSessionId: 'sess-a', childSessionId: 'child-oneshot', mode: 'one-shot' };
  h.openSession(oneShotChild);
  assert.equal(h.inputForCalls.includes('child-oneshot'), false);
  assert.equal(h.sessions.retainInfo('child-oneshot').retainedBy.harnessEnhancedDraftAttachment, undefined);

  // Visited ordinary session without attachments drops its shell on switch away.
  h.openSession('sess-a');
  assert.equal(h.liveShellSessions.has('sess-a'), true);
  h.openSession('sess-b');
  assert.equal(h.liveShellSessions.has('sess-a'), false);
  assert.equal(h.liveShellSessions.has('sess-b'), true);

  gwRef.release();
  ctrlRef.release();
  scope.dispose();
});

test('deleting the screenshot releases retention immediately and deleted attachment never reappears after switch', () => {
  const h = createHostHarness();
  const scope = h.createPluginScope();
  attachDraftAttachmentRetention(scope);

  h.openSession('sess-a');
  const attId = h.shellOf('sess-a').addAttachment({ name: 'image.png' });
  assert.equal(h.sessions.retainInfo('sess-a').referenceCount, 2);

  h.shellOf('sess-a').removeAttachment(attId);
  assert.equal(h.sessions.retainInfo('sess-a').referenceCount, 1);
  assert.equal(h.sessions.retainInfo('sess-a').retainedBy.harnessEnhancedDraftAttachment, undefined);
  assert.equal(h.draftAttachments.has(attId), false);
  assert.equal(h.revokedUrls.length, 1);

  // Switch away and back: sess-a retired on leave and reopens clean with no ghost attachment.
  h.openSession('sess-b');
  assert.equal(h.sessions.binding('sess-a'), undefined);
  h.openSession('sess-a');
  assert.deepEqual(h.shellOf('sess-a').state.getSnapshot().attachmentIds, []);

  scope.dispose();
});

test('sending releases retention on acceptance; failed send keeps attachment and retention', () => {
  const h = createHostHarness();
  const scope = h.createPluginScope();
  attachDraftAttachmentRetention(scope);

  h.openSession('sess-a');
  const attId = h.shellOf('sess-a').addAttachment({ name: 'image.png' });
  assert.equal(h.sessions.retainInfo('sess-a').retainedBy.harnessEnhancedDraftAttachment, 1);

  // Failed send keeps attachment and retention.
  h.shellOf('sess-a').completeSend({ ok: false });
  assert.deepEqual(h.shellOf('sess-a').state.getSnapshot().attachmentIds, [attId]);
  assert.equal(h.sessions.retainInfo('sess-a').retainedBy.harnessEnhancedDraftAttachment, 1);

  // Successful send clears attachmentIds and releases retention.
  h.shellOf('sess-a').completeSend({ ok: true });
  assert.deepEqual(h.shellOf('sess-a').state.getSnapshot().attachmentIds, []);
  assert.equal(h.sessions.retainInfo('sess-a').retainedBy.harnessEnhancedDraftAttachment, undefined);

  h.openSession('sess-b');
  assert.equal(h.sessions.binding('sess-a'), undefined);

  scope.dispose();
});

test('same-filename screenshots across two sessions stay strictly isolated with no duplicates or cross-session leak', () => {
  const h = createHostHarness();
  const scope = h.createPluginScope();
  attachDraftAttachmentRetention(scope);

  h.openSession('sess-a');
  const a1 = h.shellOf('sess-a').addAttachment({ name: 'image.png' });
  const a2 = h.shellOf('sess-a').addAttachment({ name: 'image.png' });

  h.openSession('sess-b');
  assert.deepEqual(h.shellOf('sess-b').state.getSnapshot().attachmentIds, []);
  const b1 = h.shellOf('sess-b').addAttachment({ name: 'image.png' });

  h.openSession('sess-a');
  assert.deepEqual(h.shellOf('sess-a').state.getSnapshot().attachmentIds, [a1, a2]);
  assert.equal(h.draftAttachments.get(a1).sessionId, 'sess-a');
  assert.equal(h.draftAttachments.get(a2).sessionId, 'sess-a');

  // Removing one of two images keeps retention until the last one is removed.
  h.shellOf('sess-a').removeAttachment(a1);
  assert.equal(h.sessions.retainInfo('sess-a').retainedBy.harnessEnhancedDraftAttachment, 1);
  h.openSession('sess-b');
  assert.deepEqual(h.shellOf('sess-b').state.getSnapshot().attachmentIds, [b1]);
  assert.equal(h.sessions.binding('sess-a') !== undefined, true);

  // Removing the second image in sess-a releases only sess-a; sess-b stays retained.
  h.openSession('sess-a');
  h.shellOf('sess-a').removeAttachment(a2);
  h.openSession('sess-b');
  assert.equal(h.sessions.binding('sess-a'), undefined);
  assert.deepEqual(h.shellOf('sess-b').state.getSnapshot().attachmentIds, [b1]);

  scope.dispose();
});

test('in-flight async upload completes across session switch instead of aborting', () => {
  const h = createHostHarness();
  const scope = h.createPluginScope();
  attachDraftAttachmentRetention(scope);

  h.openSession('sess-a');
  const attId = h.shellOf('sess-a').addAttachment({ name: 'report.pdf', kind: 'file', uploading: true });
  assert.equal(h.fileUploads.get(attId).status, 'uploading');

  // Switch away while uploading: upload is NOT aborted.
  h.openSession('sess-b');
  assert.deepEqual(h.abortedUploads, []);
  assert.equal(h.fileUploads.get(attId).status, 'uploading');

  // Background upload completes while user is on sess-b.
  h.finishUpload(attId);
  h.openSession('sess-a');
  assert.deepEqual(h.shellOf('sess-a').state.getSnapshot().attachmentIds, [attId]);
  assert.equal(h.fileUploads.get(attId).status, 'ready');

  scope.dispose();
});

test('workspace switch transferring attachments avoids uiSession.sourceFor re-entrancy and releases source session', async () => {
  const h = createHostHarness({ initialSessions: ['blank-w1', 'blank-w2', 'sess-c'] });
  const scope = h.createPluginScope();
  attachDraftAttachmentRetention(scope);

  h.openSession('blank-w1');
  const attId = h.shellOf('blank-w1').addAttachment({ name: 'image.png' });

  // Mirrors ConversationContent selectWorkspace beforeOpen transfer.
  h.openSession('blank-w2', nextId => {
    const from = h.shellOf('blank-w1');
    const next = h.shellOf(nextId);
    const ids = from.state.getSnapshot().attachmentIds;
    next.addExistingAttachments(ids);
    for (const id of ids) from.removeAttachment(id, { release: false });
  });

  // Source blank-w1 was released immediately and retired; no re-entrancy error occurred.
  assert.equal(h.sessions.binding('blank-w1'), undefined);
  assert.equal(h.getSourceForReentries(), 0);

  // Microtask retains blank-w2 cleanly.
  await Promise.resolve();
  assert.equal(h.sessions.retainInfo('blank-w2').retainedBy.harnessEnhancedDraftAttachment, 1);

  h.openSession('sess-c');
  assert.equal(h.sessions.binding('blank-w2') !== undefined, true);
  assert.equal(h.draftAttachments.has(attId), true);

  scope.dispose();
});

test('continuable subagent retains via subagent address and releases on parent archive', () => {
  const h = createHostHarness({ initialSessions: ['parent-1', 'sess-b'] });
  const scope = h.createPluginScope();
  attachDraftAttachmentRetention(scope);
  const address = { parentSessionId: 'parent-1', childSessionId: 'child-1', mode: 'continuable' };

  h.openSession(address);
  h.shellOf('child-1').addAttachment({ name: 'snap.png' });
  assert.equal(h.sessions.retainInfo('child-1').referenceCount, 2);

  h.openSession('sess-b');
  assert.equal(h.sessions.binding('child-1') !== undefined, true);

  // Archiving the parent session releases the retained subagent draft binding.
  h.workspacesList.set({ archivedSessionIds: ['parent-1'] });
  assert.equal(h.sessions.binding('child-1'), undefined);

  scope.dispose();
});

test('cold-opened subagent starting in unknown mode stays unretained until identity resolves to continuable', () => {
  const h = createHostHarness({ initialSessions: ['parent-1', 'sess-b'] });
  const scope = h.createPluginScope();
  attachDraftAttachmentRetention(scope);
  const retainedTargets = [];
  h.setRetainHook((target, source) => {
    if (source === 'harnessEnhancedDraftAttachment') retainedTargets.push(target);
  });

  // Case 1: attachment exists before identity resolves from unknown -> continuable.
  const cold1 = { parentSessionId: 'parent-1', childSessionId: 'child-cold-1', mode: 'unknown' };
  h.openSession(cold1);
  const gen1 = h.sessions.binding('child-cold-1').generation;
  const att1 = h.shellOf('child-cold-1').addAttachment({ name: 'early.png' });
  assert.equal(h.sessions.retainInfo('child-cold-1').referenceCount, 1);
  assert.equal(h.sessions.retainInfo('child-cold-1').retainedBy.harnessEnhancedDraftAttachment, undefined);

  h.setSubagentMode('child-cold-1', 'continuable');
  assert.equal(h.sessions.retainInfo('child-cold-1').referenceCount, 2);
  assert.equal(h.sessions.retainInfo('child-cold-1').retainedBy.harnessEnhancedDraftAttachment, 1);
  assert.deepEqual(retainedTargets.at(-1), {
    parentSessionId: 'parent-1',
    childSessionId: 'child-cold-1',
    mode: 'continuable',
  });

  h.openSession('sess-b');
  assert.equal(h.sessions.binding('child-cold-1').generation, gen1);
  assert.equal(h.draftAttachments.has(att1), true);

  // Case 2: identity resolves unknown -> continuable first, then user pastes screenshot.
  const cold2 = { parentSessionId: 'parent-1', childSessionId: 'child-cold-2', mode: 'unknown' };
  h.openSession(cold2);
  const gen2 = h.sessions.binding('child-cold-2').generation;
  h.setSubagentMode('child-cold-2', 'continuable');
  assert.equal(h.sessions.retainInfo('child-cold-2').referenceCount, 1);
  const att2 = h.shellOf('child-cold-2').addAttachment({ name: 'after-resolve.png' });
  assert.equal(h.sessions.retainInfo('child-cold-2').referenceCount, 2);
  assert.equal(h.sessions.retainInfo('child-cold-2').retainedBy.harnessEnhancedDraftAttachment, 1);

  h.openSession('sess-b');
  assert.equal(h.sessions.binding('child-cold-2').generation, gen2);
  assert.equal(h.draftAttachments.has(att2), true);

  // Case 3: cold-opened unknown subagent resolving to one-shot never retains and retires cleanly.
  const coldOneShot = { parentSessionId: 'parent-1', childSessionId: 'child-cold-oneshot', mode: 'unknown' };
  h.openSession(coldOneShot);
  h.shellOf('child-cold-oneshot').addAttachment({ name: 'ignored.png' });
  assert.equal(h.sessions.retainInfo('child-cold-oneshot').referenceCount, 1);
  h.setSubagentMode('child-cold-oneshot', 'one-shot');
  assert.equal(h.sessions.retainInfo('child-cold-oneshot').referenceCount, 1);
  assert.equal(h.sessions.retainInfo('child-cold-oneshot').retainedBy.harnessEnhancedDraftAttachment, undefined);

  h.openSession('sess-b');
  assert.equal(h.sessions.binding('child-cold-oneshot'), undefined);

  // Archiving parent releases both retained cold-opened continuable children.
  h.workspacesList.set({ archivedSessionIds: ['parent-1'] });
  assert.equal(h.sessions.binding('child-cold-1'), undefined);
  assert.equal(h.sessions.binding('child-cold-2'), undefined);

  scope.dispose();
});

test('releases retained bindings on session archive, removal, ready-list disappearance, host change, and plugin unload', () => {
  const h = createHostHarness({ initialSessions: ['sess-1', 'sess-2', 'sess-3', 'sess-4', 'sess-5', 'sess-idle'] });
  const scope = h.createPluginScope();
  attachDraftAttachmentRetention(scope);

  for (const id of ['sess-1', 'sess-2', 'sess-3', 'sess-4', 'sess-5']) {
    h.openSession(id);
    h.shellOf(id).addAttachment({ name: `${id}.png` });
  }
  h.openSession('sess-idle');

  // 1. Archive sess-1
  h.workspacesList.set({ archivedSessionIds: ['sess-1'] });
  assert.equal(h.sessions.binding('sess-1'), undefined);

  // 2. Mark sess-2 removed
  h.setRemoved('sess-2');
  assert.equal(h.sessions.binding('sess-2'), undefined);

  // 3. Remove sess-3 from ready session list
  h.removeFromList('sess-3');
  assert.equal(h.sessions.binding('sess-3'), undefined);

  // 4. Cross-host change releases remaining non-main bindings (sess-4, sess-5)
  assert.notEqual(h.sessions.binding('sess-4'), undefined);
  assert.notEqual(h.sessions.binding('sess-5'), undefined);
  h.connectionGen.set({ id: 2, host: { home: '/home/other-host' } });
  assert.equal(h.sessions.binding('sess-4'), undefined);
  assert.equal(h.sessions.binding('sess-5'), undefined);

  // 5. Plugin unload releases newly retained session and cleans up scope effects.
  h.openSession('sess-idle');
  h.shellOf('sess-idle').addAttachment({ name: 'unload.png' });
  assert.equal(h.sessions.retainInfo('sess-idle').referenceCount, 2);
  scope.dispose();
  assert.equal(h.sessions.retainInfo('sess-idle').referenceCount, 1);
  assert.equal(h.sessions.retainInfo('sess-idle').retainedBy.harnessEnhancedDraftAttachment, undefined);
});

test('logs locatable error when sessions.retain fails and recovers on subsequent attachment update', () => {
  const h = createHostHarness();
  const scope = h.createPluginScope();
  attachDraftAttachmentRetention(scope);

  h.openSession('sess-a');
  const logged = [];
  const originalError = console.error;
  console.error = (...args) => logged.push(args);
  try {
    h.setRetainHook((_target, source) => {
      if (source === 'harnessEnhancedDraftAttachment') throw new Error('retain rejected');
    });
    h.shellOf('sess-a').addAttachment({ name: 'first.png' });
    assert.equal(logged.length, 1);
    assert.equal(logged[0][1], 'sess-a');
    assert.match(String(logged[0][2]), /retain rejected/);
    assert.equal(h.sessions.retainInfo('sess-a').referenceCount, 1);

    // Clear the injected fault: next input update retains cleanly (retaining flag was not stuck).
    h.setRetainHook(null);
    h.shellOf('sess-a').addAttachment({ name: 'second.png' });
    assert.equal(h.sessions.retainInfo('sess-a').referenceCount, 2);
  } finally {
    console.error = originalError;
    scope.dispose();
  }
});

test('generated client.js wires draft attachment retention through native sessions/uiSession/conversation services', async () => {
  const compiled = await readFile(new URL('../client.js', import.meta.url), 'utf8');
  let mod;
  runInNewContext(compiled, { window: { __ModuleLoader__: { load(value) { mod = value; } } }, console });
  const plugin = mod.factory();
  const h = createHostHarness();
  const scope = h.createPluginScope();
  const injected = [];
  const rootCtx = {
    slots: { inject() {} },
    effect() {},
    inject(deps, fn) {
      injected.push(deps.join(','));
      if (deps.join(',') === 'sessions,uiSession,conversation') fn(scope);
    },
  };
  plugin.apply(rootCtx);
  assert.equal(injected.includes('sessions,uiSession,conversation'), true);

  h.openSession('sess-a');
  const attId = h.shellOf('sess-a').addAttachment({ name: 'image.png' });
  h.openSession('sess-b');
  assert.notEqual(h.sessions.binding('sess-a'), undefined);
  assert.equal(h.draftAttachments.has(attId), true);

  scope.dispose();
  assert.equal(h.sessions.binding('sess-a'), undefined);
});
