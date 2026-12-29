// Team owns task identity, subject, dependencies, execution state and current
// owner. This sidecar holds only workflow information absent from that board.
import { createRequire } from 'node:module';
import { isDirectOwnerInput } from './turn-source.js';

export function ownerRequest(session, seq) {
  if (!Number.isSafeInteger(seq) || seq < (session.inheritedEventCount ?? 0) || seq >= session.seq) return;
  const e = session.eventAt(seq);
  return e?.type === 'user/message' && e.surfaceOp === 'append' && !e.sourceEventSeqs && !e.ignorable
    && isDirectOwnerInput(e.data.source) ? e : undefined;
}

export function latestRequest(session) {
  for (let i=session.seq-1; i >= (session.inheritedEventCount ?? 0); i--) if (ownerRequest(session,i)) return i;
}

export async function openTeamDomain(ctx) {
  const { defineDomain, domainTable } = await import('@deepseek-ai/dsh-storage-domain');
  const { z } = createRequire(import.meta.resolve('@deepseek-ai/dsh-storage-domain'))('zod');
  const map = z.record(z.string(), z.json());
  // Store project notes in the v1 extension map so an older plugin rewriting
  // the root record does not strip them on downgrade.
  const record = z.object({ tasks: map, operations: map, reminders: map });
  return ctx.storageDomain.open(defineDomain({ name: 'harness_team_delivery', version: 1,
    layout: 'per-record', tables: { roots: domainTable(record) } }));
}

// Proof is an actual visible block from the lead after acceptance, never a
// worker's assertion, hidden content or a tool argument. This proves publication
// in chat, not that a person read it or that an external upload succeeded.
export function publication(session, meta, from = meta.acceptedAt) {
  const text = meta.delivery;
  if (!text || typeof text !== 'string' || !Number.isSafeInteger(from) || from < (session.inheritedEventCount ?? 0)) return;
  for (let i = from; i < session.seq; i++) {
    const e = session.eventAt(i);
    if (e?.type !== 'assistant/message' || e.surfaceOp !== 'append' || e.data.interrupted || e.sourceEventSeqs || e.ignorable) continue;
    const message = e.data.message;
    if (message.role === 'assistant' && message.source?.kind === 'model'
      && message.content.some(b => b.type === 'text' && b.text.split(/\r?\n/).some(line => line.trim() === text))) return i;
  }
}

function reconcile(session, tasks, state, cursors) {
  let changed = false;
  for (const task of tasks) {
    const meta = state.tasks[task.id];
    if (meta?.phase !== 'accepted' || meta.revision !== task.revision || !meta.delivery) continue;
    const seen = cursors.get(task.id);
    const valid = seen?.start === meta.acceptedAt && seen.delivery === meta.delivery;
    const seq = valid && seen.hit !== undefined ? seen.hit : publication(session, meta, valid ? seen.end : meta.acceptedAt);
    if (seq === undefined) {
      cursors.set(task.id, { start: meta.acceptedAt, delivery: meta.delivery, end: session.seq });
    } else {
      meta.phase = 'delivered';
      meta.deliveredAt = seq;
      cursors.set(task.id, { start: meta.acceptedAt, delivery: meta.delivery, hit: seq });
      changed = true;
    }
  }
  return changed;
}

export function createTeamHub(ctx, table) {
  const lanes = new Map(), scans = new WeakMap(), stop = new AbortController();
  const { subagents: tree, agentTeams: teams, agents } = ctx;
  function current(agent, signal) {
    stop.signal.throwIfAborted();
    signal?.throwIfAborted();
    if (!agent || agents.get(agent.id) !== agent || !teams.isEnabled(agent)) return;
    const root = tree.rootOf(agent);
    if (root && agents.get(root.id) === root && root.session.header.id === root.id) return root;
  }
  // Detached copies prevent an aborted or failed put from mutating the domain's
  // in-memory record. The native board still enforces optimistic revisions.
  function read(root) {
    const state = structuredClone(table.get(root.id) ?? { tasks: {}, operations: {}, reminders: {} });
    const tasks = teams.listTasks(root);
    return { root, teams, tree, state, tasks };
  }
  async function run({agent, signal}, fn) {
    const root = current(agent, signal);
    if (!root) throw new Error('TEAM_DISABLED: open the root conversation’s Agent teamwork switch.');
    const check = () => {
      if (current(agent, signal) !== root) throw new Error('TEAM_CHANGED: check the board before continuing.');
    };
    const pending = (lanes.get(root.id) ?? Promise.resolve()).catch(() => {}).then(async () => {
      check();
      const view = read(root);
      const save = async () => {
        check();
        await table.put(root.id, structuredClone(view.state));
        check();
      };
      if (!scans.has(root.session)) scans.set(root.session, new Map());
      if (reconcile(root.session, view.tasks, view.state, scans.get(root.session))) await save();
      const result = await fn({ ...view, save, check });
      check();
      return result;
    });
    lanes.set(root.id, pending);
    try { return await pending; }
    finally { if (lanes.get(root.id) === pending) lanes.delete(root.id); }
  }
  async function snapshot(agent, signal) {
    const root = current(agent, signal);
    if (!root) return;
    // Read-only observations must not wait on dispatch (which can itself start
    // an Agent and cause a step callback). A later serialized read persists proof.
    const view = read(root);
    if (!scans.has(root.session)) scans.set(root.session, new Map());
    reconcile(root.session, view.tasks, view.state, scans.get(root.session));
    return view;
  }
  return { run, snapshot, async close() { stop.abort(); await Promise.allSettled(lanes.values()); } };
}
