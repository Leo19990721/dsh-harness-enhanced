import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { observeUntil, REPORT_SOURCE } from './safe-idle-upgrade-runtime.js';

const SOURCE = 'plugin:harness-restart';
const reasonFor = row => `harness-restart:${row.messageId}`;
const empty = agent => !agent.inbox.nextTurn.length && !agent.inbox.nextStep.length;
const owner = source => source.kind === 'user' && typeof source.rpcId === 'string' && source.rpcId.length > 0
  && (!source.principal || source.principal.kind === 'owner');
const collaboration = source => source.rpcId.startsWith('local-op:');

// Only an admitted prompt in this session's own open turn can authorize a
// continuation. A scheduled delivery must also match the scheduler's receipt.
function origin(session, seq) {
  const end = session.eventAt(seq - 1);
  if (end?.type !== 'step/end') return;
  const { turn, step } = end.data;
  let human = false, scheduled;
  for (let i = seq - 2; i >= session.inheritedEventCount; i--) {
    const event = session.eventAt(i);
    if (event.type === 'turn/end') return;
    if (event.type === 'turn/start') {
      if (event.data.turn === turn && (human || scheduled)) return { turn, step, scheduled };
      return;
    }
    if (event.type !== 'user/message' || event.surfaceOp !== 'append') continue;
    const { source, id } = event.data;
    if (source.principal && source.principal.kind !== 'owner') return;
    if (source.kind === 'user') {
      if (!owner(source)) return;
      // Local tool calls retain the native request ID for deduplication, but
      // an AI sender alone cannot authorize a durable restart continuation.
      if (!collaboration(source)) human = true;
    } else if (source.kind === 'schedule') {
      if (scheduled) return;
      scheduled = id;
    } else if (source.kind === REPORT_SOURCE || source.kind === 'goal' || source.kind === 'webhook'
      || (source.kind.startsWith('plugin:') && source.form !== 'instructions')) return;
  }
}

// A restored session may only have acquired the native lifecycle separator.
// Any later input (including a later claim or withdrawal), turn or other edit
// supersedes this intent. A generic crash/disposal is never a resume request.
function stoppedHere(agent, row) {
  const { session } = agent;
  if (agent.status !== 'idle' || !empty(agent) || session.header.createdAt !== row.createdAt
      || row.seq <= session.inheritedEventCount || row.seq >= session.seq) return false;
  const step = session.eventAt(row.seq - 1), end = session.eventAt(row.seq);
  const reason = end.data.reason;
  if (step.type !== 'step/end' || step.data.step !== row.step || step.data.turn !== row.turn
      || end.type !== 'turn/end' || end.data.turn !== row.turn || reason?.kind !== 'aborted'
      || reason.reason?.kind !== 'hook' || reason.reason.reason !== reasonFor(row)) return false;
  for (let i = row.seq + 1; i < session.seq; i++) {
    const event = session.eventAt(i);
    if (event.type !== 'session/end-seed' || event.data.inherited) return false;
  }
  return true;
}

// A batched reminder can belong to several tasks. Save only their identities
// and revisions; recheck *all* of them, not just the first matching receipt.
async function schedules(get) {
  const service = get('schedule');
  if (!service) return;
  if (service.catalog) {
    const catalog = await service.catalog();
    if (catalog.some(task => task.executionActive && task.status !== 'active')) return;
    return catalog.filter(task => task.status === 'active');
  }
  const tasks = [];
  for (;;) {
    const page = await service.list({ active: true, offset: tasks.length });
    if (page.total === 0) return [];
    if (!page.items?.length) return;
    tasks.push(...page.items);
    if (tasks.length >= page.total) return tasks;
  }
}

function deliveryMatches(tasks, row, parking) {
  const matches = tasks.filter(task => task.lastDelivery?.messageId === row.scheduled);
  if (!matches.length || matches.some(task => task.lastDelivery.targetSessionId !== row.id
      || task.target?.kind !== 'session' || task.target.sessionId !== row.id || !task.updatedAt
      || Boolean(task.executionActive) !== parking || !(Date.parse(task.scheduledAt) > Date.now()))) return false;
  if (parking && !row.tasks) row.tasks = matches.map(({ id, updatedAt }) => ({ id, updatedAt }));
  return row.tasks?.length === matches.length && matches.every(task => row.tasks.some(saved =>
    saved.id === task.id && saved.updatedAt === task.updatedAt));
}

export async function scheduleClear(get, rows, parking = false) {
  const tasks = await schedules(get);
  if (!tasks || tasks.some(task => !(Date.parse(task.scheduledAt) > Date.now() + 120_000))) return false;
  const planned = rows.filter(row => row.scheduled);
  if (!planned.every(row => deliveryMatches(tasks, row, parking))) return false;
  return tasks.every(task => !task.executionActive || (parking && planned.some(row => row.scheduled === task.lastDelivery?.messageId)));
}

export function restartContinuation({ get, ledger, shared, freezeMessage, signal, warn, pollMs }) {
  const workspace = id => {
    const registry = get('workspaceRegistry');
    if (!registry || registry.archivedSessionIds.includes(id)) return;
    return registry.list?.().find(ws => ws.sessionIds.includes(id))?.id;
  };
  function eligible(agent) {
    const { id, session } = agent;
    const route = agent.model?.current();
    const goal = get('goals')?.get(agent);
    // Antigravity's plugin-reminder permission is private to its admission
    // service. Do not end an active turn without knowing it can be woken.
    return typeof agent.cancel === 'function' && typeof get('sessionController')?.resolveAgent === 'function'
      && session.header.origin === undefined && session.header.id === id && Number.isSafeInteger(session.header.createdAt)
      && Boolean(session.header.cwd && workspace(id) && route?.model && route.provider && route.provider !== 'antigravity')
      && (!goal || goal.phase === 'complete') && empty(agent)
      && (agent.ctx?.get('llm') ?? get('llm'))?.listProviders().some(row => row.id === route.provider);
  }
  function plan(agents) {
    const rows = [];
    for (const agent of agents) {
      const { id, session } = agent, seq = session.seq;
      const input = origin(session, seq);
      if (!input || !eligible(agent)) return;
      const { provider, model } = agent.model.current();
      rows.push({ id, createdAt: session.header.createdAt, workspaceId: workspace(id), seq, ...input, provider, model, messageId: randomUUID() });
    }
    return rows;
  }
  function matching(agent, row) {
    if (!agent || agent.id !== row.id || get('agents').get(row.id) !== agent || !eligible(agent)
        || workspace(row.id) !== row.workspaceId || agent.session.header.createdAt !== row.createdAt) return false;
    const route = agent.model.current();
    return route.provider === row.provider && route.model === row.model;
  }
  const stopped = rows => rows.every(row => {
    const agent = get('agents').get(row.id);
    return matching(agent, row) && stoppedHere(agent, row);
  });

  async function park(id, rows, current) {
    // Commit the exact cause BEFORE stopping anyone. Neither a lost intent nor
    // another writer's cancellation is sufficient evidence to wake a session.
    if (shared.parking && !shared.parking.signal.aborted) return false;
    const token = randomUUID();
    shared.parking = { id, token, signal };
    try {
      await ledger.change(async (store, save) => {
        if (store.checkpoint) throw new Error('Previous restart checkpoint still pending');
        store.checkpoint = { id, token, rows };
        await save();
      }, signal);
      const latest = get('agents');
      const agents = rows.map(row => latest.get(row.id));
      if (!current() || rows.some((row, i) => !matching(agents[i], row) || agents[i].session.seq !== row.seq)) return false;
      for (const [i, agent] of agents.entries()) {
        if (signal.aborted || agent.status !== 'running' || agent.session.seq !== rows[i].seq || !empty(agent)) return false;
        agent.cancel({ kind: 'hook', reason: reasonFor(rows[i]) }, { keepInbox: true });
      }
      const guard = AbortSignal.any([signal, AbortSignal.timeout(5000)]);
      await observeUntil(Promise.all(agents.map(agent => agent.whenIdle())), guard);
      return stopped(rows);
    } finally {
      if (signal.aborted && shared.parking?.token === token) delete shared.parking;
    }
  }

  async function resolve(row) {
    const guard = AbortSignal.any([signal, AbortSignal.timeout(30_000)]);
    for (;;) {
      guard.throwIfAborted();
      const controller = get('sessionController');
      if (controller && get('workspaceRegistry') && get('sessions') && get('llm') && (!row.scheduled || get('schedule'))) {
        if (workspace(row.id) !== row.workspaceId) return;
        let agent = get('agents').get(row.id);
        if (!agent) {
          const resolved = await observeUntil(controller.resolveAgent(row.id), guard);
          if (resolved.error) throw resolved.error;
          agent = resolved.agent;
        }
        if (!stoppedHere(agent, row)) return;
        if ((agent.ctx?.get('llm') ?? get('llm')).listProviders().some(entry => entry.id === row.provider)) {
          await observeUntil(agent.whenIdle(), guard);
          if (row.scheduled) {
            const tasks = await observeUntil(schedules(get), guard);
            if (!tasks || !deliveryMatches(tasks, row, false)) return;
          }
          return agent;
        }
      }
      await delay(pollMs, undefined, { signal: guard });
    }
  }

  async function recover(checkpoint) {
    if (!checkpoint) return;
    for (const row of checkpoint.rows) {
      let agent, unavailable = false;
      try { agent = await resolve(row); }
      catch (error) {
        signal.throwIfAborted();
        unavailable = true;
        warn('Desktop restart: session unavailable for continuation', error);
      }
      // Reserve once before delivery. Until the original session confirms
      // persistence, a crash, unload or rejected send remains visible for review.
      const claimed = await ledger.change(async (store, save) => {
        const live = store.checkpoint;
        if (live?.token !== checkpoint.token || !live.rows.some(item => item.messageId === row.messageId)) return false;
        live.rows = live.rows.filter(item => item.messageId !== row.messageId);
        if (!live.rows.length) delete store.checkpoint;
        const batch = store.batches[checkpoint.id];
        if (batch && (agent || unavailable)) {
          const result = batch.continuation ??= { persisted: 0, needsReview: 0 };
          result.needsReview++;
        }
        await save();
        return true;
      }, signal);
      if (!claimed || !agent) continue;
      async function settled(persisted) {
        await ledger.change(async (store, save) => {
          const result = store.batches[checkpoint.id]?.continuation;
          if (!result) return;
          result.needsReview--;
          if (persisted) result.persisted++;
          await save();
        }, signal);
      }
      try {
        const tasks = row.scheduled ? await observeUntil(schedules(get), AbortSignal.any([signal, AbortSignal.timeout(5000)])) : undefined;
        signal.throwIfAborted();
        if (!matching(agent, row) || !stoppedHere(agent, row) || (row.scheduled && (!tasks || !deliveryMatches(tasks, row, false)))) {
          await settled(false);
          continue;
        }
        agent.followup(freezeMessage({ id: row.messageId, role: 'user', source: { kind: SOURCE }, content: [{ type: 'text',
          text: `插件升级时，原任务已暂停在第 ${row.turn} 轮第 ${row.step} 步之后。请根据原会话中已保存的工具结果，从下一步继续未完成的工作。不要重放已完成的操作或重复执行定时提醒；结果不明的操作先核实。原有授权范围不变。` }] }));
        const flushed = await observeUntil(get('sessions').flush(agent.session), AbortSignal.any([signal, AbortSignal.timeout(5000)]));
        if (flushed === true) await settled(true);
        else warn('Desktop restart: continuation persistence not confirmed');
      } catch (error) {
        signal.throwIfAborted();
        warn('Desktop restart: check continuation before retrying', error);
      }
    }
  }
  async function release(id) {
    const owner = shared.parking;
    if (!owner || owner.id !== id || owner.signal !== signal) return;
    const { token } = owner;
    delete shared.parking;
    if (!signal.aborted) {
      const { checkpoint } = await ledger.read();
      if (checkpoint?.token === token) await recover(checkpoint);
    }
  }
  return { eligible, plan, park, stopped, recover, release };
}
