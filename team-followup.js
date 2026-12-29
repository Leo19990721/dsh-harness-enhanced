import { CONTINUITY_SOURCE, isContinuityNotice, isDirectOwnerInput, isForeignSource } from './turn-source.js';
import { ownerRequest } from './team-hub.js';
import { nativeAllowed, permitsNative } from './team-native.js';
import { visibleCards } from './coordination-board.js';

const CHECK = 'Team follow-up · turn ';
const closing = m => isContinuityNotice(m.source) && m.source.summary?.startsWith(CHECK);
const child = s => (s?.kind === 'agent-message' || s?.kind === 'subagent-settled') && typeof s.senderSessionId === 'string' && !!s.senderSessionId;
const excluded = s => isForeignSource(s) || (s?.kind === 'user' && !isDirectOwnerInput(s))
  || ['schedule', 'goal', 'webhook'].includes(s?.kind) || s?.kind?.startsWith('plugin:');
const isRoot = h => h && (!h.origin || h.origin === 'rewind') && !(h.delegationDepth > 0);
const foreignModel = (agent, selection) => (selection ?? agent.model?.current())?.provider === 'antigravity';
const pending = agent => agent.inbox.nextStep.length || agent.inbox.nextTurn.length;

// Only observe events committed during this live attachment. A cold snapshot,
// old task board or new Agent with the same id must never initiate a turn.
function observe(windows, session, { type, data, seq, surfaceOp }) {
  if (!isRoot(session.header) || seq < session.inheritedEventCount) return;
  if (type === 'team/mode' || type === 'session/end-seed' || type === 'turn/end' && data.reason?.kind !== 'completed') {
    windows.delete(session);
    return;
  }
  const prior = windows.get(session);
  if (type === 'turn/start') {
    windows.set(session, { floor: prior?.floor ?? seq, start: seq, turn: data.turn, seen: prior?.seen ?? new Map(),
      reports: new Map(), owner: false, answered: false, checked: false });
    return;
  }
  if (!prior) return;
  if (type === 'turn/end') {
    prior.turn = 0;
    return;
  }
  if (!prior.turn) return;
  if (type === 'user/message' && surfaceOp === 'append') {
    const s = data.source;
    if (excluded(s)) { windows.delete(session); return; }
    if (isDirectOwnerInput(s)) { prior.owner = true; prior.waiting = false; }
    if (child(s)) prior.reports.set(s.senderSessionId, s.stopReason);
    if (closing(data)) prior.checked = true;
    if (data.id && prior.notice?.id === data.id) {
      for (const item of prior.notice.items) prior.seen.set(item.id, item.key);
      if (prior.notice.signature) prior.signature = prior.notice.signature;
      prior.summarized = true;
      prior.notice = undefined;
    }
  } else if (type === 'team/task' && data.version === 2 && data.teamId === session.header.id) {
    prior.changed = true;
    // Only creation, not subsequent edits, counts as adding a new commitment.
    if (data.task?.revision === 1) {
      (prior.created ??= new Set()).add(data.task.id);
      prior.refresh = true;
    }
  } else if (type === 'tool/call' || type === 'tool/ptc-dispatch-start') {
    if (['ask_user_question', 'safe_idle_plugin_upgrade'].includes(data.name)) prior.waiting = true;
    if (data.name === 'team_overview' && prior.owner) prior.inspect = true;
  } else if (type === 'assistant/message') {
    const { content = [], source } = data.message ?? {};
    prior.answered = !data.interrupted && source?.provider !== 'antigravity'
      && content.some(b => b.type === 'text' && b.text?.trim()) && !content.some(b => b.type === 'tool-call');
  }
}

function eligible(ctx, agent, window, turn, signal, admitted = false) {
  if (!window || window.turn !== turn || window.waiting || signal.aborted
    || agent.status !== 'running' || agent.id !== agent.session.header.id || agent.options?.subagentDepth > 0
    || foreignModel(agent) || !admitted && pending(agent)) return false;
  const agents = ctx.get('agents');
  if (agents && agents.get(agent.id) !== agent) return false;
  const goal = ctx.get('goals')?.get(agent);
  if (['paused', 'blocked'].includes(goal?.phase) || goal?.phase === 'active' && goal.activation === 'disarmed') return false;
  return true;
}

function awaitingDecision(ctx) {
  const ids = new Set();
  for (const { agentId, event } of ctx.get('typertGateway')?.getPendingRemoteEvents?.() ?? []) {
    if (event === 'approval/request' || event === 'user-questions/request') ids.add(agentId);
  }
  return ids;
}

function gap(ctx, snapshot, task, meta, reports, blocked) {
  if (task.status === 'deleted' || !['working', 'review', 'accepted'].includes(meta.phase)
    || blocked.has(task.ownerId) || reports.get(task.ownerId) === 'aborted') return;
  // An owner can use native complete before submitting enhanced metadata.
  // Accept that one-step transition only as evidence to verify, not delivery.
  if (meta.revision !== task.revision) {
    if (meta.phase === 'working' && task.status === 'completed' && meta.revision + 1 === task.revision
      && reports.has(task.ownerId)) return 'verify native completion';
    return;
  }
  if (meta.phase === 'accepted') return 'accepted; check actual delivery';
  if (meta.phase === 'review' || task.status === 'completed') return 'verify result against original request';
  if (task.status === 'pending' && task.ready && !task.ownerId) {
    return task.blockedBy?.length ? 'dependencies cleared; check assignment' : 'unassigned and ready';
  }
  if (task.status !== 'in_progress' || !task.ownerId || task.ownerId === snapshot.root.id) return;
  const owner = ctx.get('agents')?.get(task.ownerId);
  if (owner) {
    try {
      if (snapshot.tree.rootOf(owner) !== snapshot.root || owner.status !== 'idle' || pending(owner)) return;
      // list(id) includes unowned jobs, which say nothing about this worker.
      if (ctx.get('jobs')?.list(owner.id).some(job => job.owner === owner.id
        && (job.status === 'running' || job.status === 'stopping'))) return;
    } catch { return; } // Unknown activity on this card must not suppress other reviews.
  }
  const reason = reports.get(task.ownerId);
  if (['error', 'refusal', 'max-tokens'].includes(reason)) return 'owner stopped unexpectedly; check blocker';
  if (reason === 'completed' || owner) return 'owner inactive; check unfinished handoff';
}

function coverage(scope) {
  const total = scope?.total;
  if (!Number.isSafeInteger(total) || total <= 0) return '';
  return ['done','verified','confirmed'].filter(k => Number.isSafeInteger(scope[k]) && scope[k] >= 0 && scope[k] < total)
    .map(k => `${k} ${scope[k]}/${total}`).join(' ');
}

// Only enum values and numeric facts go into a scheduling snapshot. A free
// text due date belongs in team_overview, not in prompts or a ranking rule.
function fact(task, meta, reports, blocked) {
  const scope = coverage(meta.scope);
  if (!/^task-[1-9]\d{0,15}$/.test(task.id) || meta.revision !== task.revision || !Number.isSafeInteger(task.revision) || task.revision < 1
    || !['review','accepted','working','delivered'].includes(meta.phase) || task.status === 'deleted'
    || reports.get(task.ownerId) === 'aborted' || blocked.has(task.ownerId) || meta.phase === 'delivered' && !scope) return;
  const phase = meta.phase !== 'working' ? meta.phase : task.status === 'completed' ? 'completed'
    : task.status === 'pending' ? task.ready ? 'ready' : 'blocked' : 'working';
  const priority = ['low','normal','high'].includes(meta.priority) ? ` ${meta.priority}` : '';
  const wait = meta.phase === 'review' && Number.isSafeInteger(meta.reviewAtMs) && meta.reviewAtMs > 0
    ? Math.floor((Date.now() - meta.reviewAtMs) / 60000) : -1;
  const stop = reports.get(task.ownerId);
  const outcome = ['error','refusal','max-tokens','completed'].includes(stop) ? stop : undefined;
  return { id:task.id, owner: task.ownerId, outcome, line: `${task.id}@${task.revision} ${phase}${priority}${scope ? ' '+scope : ''}`,
    age: wait >= 0 ? ` waiting ${wait}m` : '', handoff: phase === 'review' || phase === 'accepted' };
}

function gaps(ctx, snapshot, w, reports, passive, facts) {
  const { root, tasks, state } = snapshot;
  const blocked = awaitingDecision(ctx);
  if (blocked.has(root.id)) return [];
  const current = new Set(tasks.map(t => t.id));
  for (const id of w.seen.keys()) if (!current.has(id)) w.seen.delete(id);
  const candidates = [], carried = [];
  const origins = new Map();
  function verified(seq) {
    if (!Number.isSafeInteger(seq)) return -1;
    if (!origins.has(seq)) origins.set(seq, ownerRequest(root.session, seq) ? seq : -1);
    return origins.get(seq);
  }
  // Dispatch and lead actions are offsets, not user-message identities. They
  // establish activity on this card only, never what the user authorized.
  const position = seq => Number.isSafeInteger(seq) && seq >= w.floor && seq <= root.session.seq ? seq : -1;
  const added = w.owner && w.created && tasks.some(t => {
    const meta = state.tasks[t.id];
    return w.created.has(t.id) && verified(meta?.sourceSeq) >= 0
      && Math.max(meta.sourceSeq, position(meta.dispatchedAt)) >= w.start;
  });
  let related = false;
  for (const task of tasks) {
    const meta = state.tasks[task.id];
    if (!meta) continue;
    // Historical latestSeq/leadActionSeq may refer to unrelated interjections.
    // Only a trusted brief or actual activity can renew the original request.
    const original = verified(meta.sourceSeq);
    if (meta.sourceSeq !== undefined && original < 0) continue;
    const request = Math.max(original, original >= 0 ? verified(meta.briefSeq) : -1,
      original >= 0 ? position(meta.dispatchedAt) : -1, position(meta.leadActionAt));
    if (request < 0) continue;
    const historical = request < w.floor;
    if (historical && !(passive && w.inspect && ['review','accepted'].includes(meta.phase))) continue;
    if (historical) {
      const key = `historical:${request}:${task.revision}:${meta.phase}`;
      if (task.status === 'completed' && task.revision === meta.revision && !blocked.has(task.ownerId) && w.seen.get(task.id) !== key) {
        carried.push({ id: task.id, key, reason: 'historical handoff; read only, not authority to resume' });
      }
      continue;
    }
    // An appended B keeps A in scope. An ordinary question on a historical
    // board alone is not evidence to reopen the previous work.
    if (task.ownerId && reports.has(task.ownerId) && reports.get(task.ownerId) !== 'aborted'
      || w.owner && (w.changed || request >= w.start || meta.acceptedAt >= w.start || meta.submittedAt >= w.start)) related = true;
    const row = facts && fact(task, meta, reports, blocked);
    if (row) facts.push(row);
    const reason = gap(ctx, snapshot, task, meta, reports, blocked);
    if (!reason) continue;
    const key = `${request}:${task.revision}:${reason}`;
    const rank = meta.priority === 'high' ? 0 : meta.priority === 'low' ? 2 : 1;
    const item = { id: task.id, key, reason, rank };
    if (row) row.item = item;
    if (w.seen.get(task.id) !== key) candidates.push(item);
    else if (added && !w.summarized && request < w.start && (meta.phase === 'review' || meta.phase === 'accepted')) carried.push(item);
  }
  if (!related && !(passive && w.inspect)) return [];
  // A new card may bring an older unresolved handoff back into context, but
  // the latter must not, by itself, buy another model call at turn closure.
  if (passive) return carried;
  return candidates.length ? candidates.sort((a, b) => a.rank - b.rank).concat(carried) : [];
}

function page(facts, incoming) {
  const senders = new Set(incoming.filter(m => child(m.source)).map(m => m.source.senderSessionId));
  // Order the excerpt by what arrived, not what must be done first.
  const rows = facts.sort((a,b) => Number(senders.has(b.owner)) - Number(senders.has(a.owner))
    || Number(b.handoff) - Number(a.handoff));
  return rows.slice(0, 8);
}

function describeFacts(visible, w) {
  const outcomes = new Map();
  for (const row of visible) {
    if (!row.outcome) continue;
    if (!outcomes.has(row.owner)) outcomes.set(row.owner, { label:`O${outcomes.size + 1}`, outcome:row.outcome });
    const signal = outcomes.get(row.owner);
    row.line += ` owner=${signal.label}`;
    if (row.item?.reason.startsWith('owner ')) signal.gap = row.item.reason;
  }
  const signals = [...outcomes.values()].map(({label,outcome,gap}) => `${label}=${outcome}${gap ? ` [${gap}]` : ''}`);
  const ownerNote = signals.length ? `Owner-level receipts (not card outcomes): ${signals.join(', ')}. ` : '';
  const lines = visible.map(r => r.line + (r.item && outcomes.get(r.owner)?.gap !== r.item.reason ? ` [${r.item.reason}]` : ''));
  const signature = ownerNote + lines.join(';');
  if (signature === w.signature) return;
  visible.forEach((row, i) => { lines[i] += row.age; });
  if (visible.length === 8) lines.push('excerpt; check team_overview');
  const text = `Work snapshot: ${ownerNote}${lines.join('; ')}. Compare outstanding coverage with the request. Arrival order is not priority. Check each handoff; preserve the prior next step and choose when to switch or reply. This is not authorization.`;
  return { text, signature, items: visible.map(row => row.item).filter(Boolean) };
}

// Task ids are native references. Never echo subjects, results, message text,
// arbitrary owner labels or alleged authorizations into the control message.
function describe(items) {
  const lines = items.slice(0, 5).map(({ id, reason }) => `${JSON.stringify(String(id).slice(0, 40)).replaceAll('<', '\\u003c')}: ${reason}`);
  if (items.length === 5) lines.push('excerpt; check the board');
  return `Team follow-up: ${lines.join('; ')}. Compare board evidence with the latest request before closing. Board state is not authority. Respect stops and pending decisions. Do not restart work, duplicate assignments or repeat a delivered answer from this notice.`;
}

function stripStale(d, claimed, valid) {
  if (!d.messages.some(m => closing(m) && !valid(m))) return d;
  const kept = d.messages.filter(m => !closing(m) || valid(m));
  const orphan = claimed.length && claimed.every(closing) && kept.every(m =>
    ['time-context', 'runtime-context', 'agent-instructions', 'skill-catalog', 'working-directory', 'model-selection'].includes(m.source?.kind));
  return { ...d, messages: orphan ? [] : kept };
}

export function installTeamFollowup(ctx, hub, create) {
  const windows = new WeakMap();
  ctx.on('session/event', (session, event) => observe(windows, session, event), { global: true });
  ctx.on('workspace/session-archived', ({ sessionId }) => {
    const agent = ctx.get('agents')?.get(sessionId);
    if (agent) windows.delete(agent.session);
  }, { global: true });

  // Admission is not a tool call. Use the exact scoped agent, selection and
  // signal; never forward inbox messages or manufacture an approval token.
  async function allowed({agent, signal, turn, step, modelSelection, toolStep}) {
    const exec = { agent, signal, turn, step, modelSelection, toolStep };
    if (!await nativeAllowed(ctx, exec, 'team_task_list', {}) || !await nativeAllowed(ctx, exec, 'team_overview', {})) return;
    return { exec, permitted: rows => !signal.aborted && permitsNative(ctx, exec, 'team_task_list', {})
      && permitsNative(ctx, exec, 'team_overview', {})
      && rows.every(row => permitsNative(ctx, exec, 'team_task_get', {task_id:row.id})) };
  }

  async function check(p, incoming, old) {
    const { agent, signal, turn } = p;
    const w = windows.get(agent.session);
    if (!eligible(ctx, agent, w, turn, signal, !!incoming) || !incoming && (w.checked || !w.answered || !w.owner && !w.reports.size)) return;
    const seq = agent.session.seq;
    const access = await allowed(p);
    if (!access?.permitted([]) || seq !== agent.session.seq || windows.get(agent.session) !== w) return;
    const reports = new Map(w.reports);
    for (const m of incoming ?? []) if (child(m.source)) reports.set(m.source.senderSessionId, m.source.stopReason);
    if (incoming) w.refresh = false;
    const snapshot = await hub.snapshot(agent, signal);
    if (!snapshot || snapshot.root !== agent || !snapshot.tasks.length) { w.inspect = false; return; }
    const facts = incoming?.some(m => isDirectOwnerInput(m.source)) ? [] : undefined;
    const gapsNow = gaps(ctx, snapshot, w, reports, incoming && !incoming.some(m => child(m.source)), facts);
    w.inspect = false;
    const visible = await visibleCards(ctx, access.exec, facts ? page(facts,incoming) : gapsNow.slice(0,5));
    if (!visible.length) return;
    const summary = facts && describeFacts(visible, w);
    if (facts && !summary) return;
    const items = summary?.items ?? visible;
    const text = summary?.text ?? describe(items);
    const block = { type: 'text', text: `<system-reminder>\n${text}\n</system-reminder>` };
    const message = old ? { ...old, content: [...old.content, block] }
      : (create ?? (await import('@deepseek-ai/dsh-llm')).createUserMessage)({
        source: { kind: CONTINUITY_SOURCE, form: 'notice', summary: incoming ? 'Checking Team handoffs' : CHECK + turn }, content: [block] });
    // Arrival, cancellation, mode changes and disposal can race snapshot I/O.
    if (windows.get(agent.session) !== w || seq !== agent.session.seq || !eligible(ctx, agent, w, turn, signal, !!incoming)
      || snapshot.tree.rootOf(agent) !== agent || !snapshot.teams.isEnabled(agent) || !access.permitted(visible)) return;
    w.notice = { id: message.id, items, signature: summary?.signature };
    return message;
  }

  ctx.on('agent/pre-step', async (p, next) => {
    let d = await next();
    if (d.kind !== 'enter' || p.signal.aborted) return d;
    const w = windows.get(p.agent.session);
    const external = foreignModel(p.agent, p.modelSelection);
    if (d.messages.some(closing)) {
      // A stop may preserve the inbox, or a late submission can change a card
      // between injection and admission. Only the original live gap may pass.
      let valid = false;
      try {
        if (!external && w?.notice && eligible(ctx, p.agent, w, p.turn, p.signal)
          && !d.messages.some(x => isDirectOwnerInput(x.source) || excluded(x.source))) {
          const access = await allowed(p);
          const visible = access && await visibleCards(ctx, access.exec, w.notice.items);
          const view = visible?.length === w.notice.items.length && await hub.snapshot(p.agent, p.signal);
          if (view?.root === p.agent && windows.get(p.agent.session) === w && eligible(ctx,p.agent,w,p.turn,p.signal) && access.permitted(visible)) {
            const keys = new Map(gaps(ctx,view,w,w.reports,false).map(item => [item.id,item.key]));
            valid = w.notice.items.every(item => keys.get(item.id) === item.key);
          }
        }
      } catch { /* No stale check can stand in for owner input. */ }
      d = stripStale(d, p.messages ?? [], m => valid && w.notice.id === m.id && m.source.summary === CHECK + p.turn);
      if (valid || !d.messages.length) return d;
    }
    const passive = w?.owner && (w.inspect || w.refresh && w.seen.size) && !w.summarized;
    const receipt = d.messages.some(m => child(m.source));
    const steer = d.messages.some(m => isDirectOwnerInput(m.source)) && (w?.owner || w?.reports.size || receipt);
    if (external || !passive && !receipt && !steer || d.messages.some(m => excluded(m.source))) return d;
    try {
      const old = d.messages.find(m => isContinuityNotice(m.source));
      const note = await check(p, d.messages, old);
      if (note) return { ...d, messages: old ? d.messages.map(m => m === old ? note : m) : [...d.messages, note] };
    } catch { /* A stale board must not change the native receipt. */ }
    return d;
  }, { global: true, prepend: true });

  ctx.on('agent/turn-stopping', async p => {
    try {
      const note = await check(p);
      // The native loop rechecks nextStep after this serial hook. Unlike
      // steer/followup, inject cannot wake an idle or cancelling driver.
      if (note && eligible(ctx, p.agent, windows.get(p.agent.session), p.turn, p.signal)) p.agent.inject(note);
    } catch { /* Failure to inspect a board must never keep the turn alive. */ }
  }, { global: true, prepend: true });
}
