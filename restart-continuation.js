import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { isPassiveInboxMessage, observeUntil, ownEventsBackwards, REPORT_SOURCE, rootOf } from './safe-idle-upgrade-runtime.js';
import { isContinuityNotice, isDirectOwnerInput, isForeignSource, isLocalCollaboration } from './turn-source.js';

const SOURCE = 'plugin:harness-restart';
const reasonFor = row => `harness-restart:${row.messageId}`;
const empty = agent => !agent.inbox.nextTurn.length && !agent.inbox.nextStep.length;

function benignTailEvent(event, { restarted = false, allowQueueEdit = false, stoppedTurn } = {}) {
  if (!event) return false;
  // Native file summaries are posted asynchronously *after* turn/end. They
  // do not represent new input. Only accept the exact interrupted turn.
  if (event.type === 'workspace/changes') return Number.isSafeInteger(stoppedTurn) && event.data?.turn === stoppedTurn;
  if (event.type === 'session/end-seed' && !event.data?.inherited) return true;
  if (event.type === 'agent/inbox/spliced') {
    const inserted = event.data?.inserted ?? [];
    if (allowQueueEdit) return inserted.every(msg => !isForeignSource(msg?.source));
    if (inserted.length > 0) return !event.data?.removedCount && inserted.every(isPassiveInboxMessage);
    // Desktop teardown clears ready agents' inboxes with outcome: 'canceled'.
    // Same-process cancellations indicate manual user edits and are not benign.
    return restarted && event.data?.outcome === 'canceled';
  }
  return false;
}

function replayUnsettledClaims(session) {
  // Fast path: O(1) when no non-canceled inbox claim occurred since the latest
  // step/start or turn/end boundary.
  let sawClaim = false;
  for (let i = session.seq - 1; i >= session.inheritedEventCount; i--) {
    const ev = session.eventAt(i);
    if (!ev) continue;
    if (ev.type === 'step/start' || ev.type === 'turn/end') break;
    if (ev.type === 'agent/inbox/spliced' && (ev.data?.removedCount ?? 0) > 0 && ev.data?.outcome !== 'canceled') {
      sawClaim = true;
      break;
    }
  }
  if (!sawClaim) return [];
  const queues = { 'next-turn': [], 'next-step': [] };
  let pending = [];
  for (let i = session.inheritedEventCount; i < session.seq; i++) {
    const ev = session.eventAt(i);
    if (!ev) continue;
    if (ev.type === 'agent/inbox/spliced') {
      const { target, start = 0, removedCount = 0, inserted = [], outcome } = ev.data ?? {};
      const q = queues[target];
      if (!q) continue;
      const clamped = Math.max(0, Math.min(start, q.length));
      const removed = q.splice(clamped, removedCount, ...inserted);
      if (removed.length) {
        if (outcome !== 'canceled') {
          for (const msg of removed) pending.push({ msg, target });
        } else {
          const discarded = new Set(removed.map(m => m?.id));
          for (const m of inserted) discarded.delete(m?.id);
          pending = pending.filter(item => !discarded.has(item.msg?.id));
        }
      }
    } else if (ev.type === 'step/start' || ev.type === 'turn/end' || (ev.type === 'session/end-seed' && ev.data?.inherited)) {
      pending = [];
    }
  }
  return pending;
}

function currentOpenTurnSeq(session) {
  for (let i = session.seq - 1; i >= session.inheritedEventCount; i--) {
    const ev = session.eventAt(i);
    if (!ev) continue;
    if (ev.type === 'turn/end') return undefined;
    if (ev.type === 'turn/start') return i;
  }
  return undefined;
}

function collectClaimedNextStepIds(session) {
  // A first step can claim one queued report after its steering batch. All
  // claimed reports precede later arrivals, but human/scheduled turns stay turns.
  return replayUnsettledClaims(session)
    .filter(({ msg, target }) => msg?.id && (isPendingReport(session, msg.source)
      || (target === 'next-step' && (isDirectOwnerInput(msg.source) || isLocalCollaboration(msg.source)))))
    .map(c => c.msg.id);
}

function newTurnOwnerMessage(session, turnStartSeq) {
  if (!Number.isSafeInteger(turnStartSeq)) return { isOwner: false };
  for (let i = turnStartSeq; i < session.seq; i++) {
    const ev = session.eventAt(i);
    if (ev?.type === 'user/message' && (ev.surfaceOp === undefined || ev.surfaceOp === 'append')
        && isDirectOwnerInput(ev.data?.source)) {
      return { isOwner: true, id: ev.data?.id };
    }
  }
  for (const claim of replayUnsettledClaims(session)) {
    if (isDirectOwnerInput(claim.msg?.source)) {
      return { isOwner: true, id: claim.msg?.id };
    }
  }
  return { isOwner: false };
}

// A native goal reservation already waiting on the subagent tree can wake
// after the upgrade hook disarmed its goal. The driver rejects it before
// step/start. Recognize only that exact four-event, zero-work round; never
// skip an arbitrary blocked turn, admission, owner input or goal mutation.
function rejectedReservation(session, row, end) {
  const goal = row.goalCandidate ?? row.goal;
  if (!goal || end - 4 < session.inheritedEventCount) return false;
  const [prior, push, start, claim, stop] = [4, 3, 2, 1, 0].map(n => session.eventAt(end - n));
  const p = push?.data, c = claim?.data, source = p?.inserted?.[0]?.source;
  return prior?.type === 'turn/end' && prior.data.reason?.kind === 'aborted'
    && prior.data.reason.reason?.kind === 'hook' && prior.data.reason.reason.reason === reasonFor(row)
    && push?.type === 'agent/inbox/spliced' && p?.target === 'next-turn' && p.start === 0
    && !p.removedCount && !p.outcome && p.inserted?.length === 1
    && source?.kind === 'goal' && source.goalId === goal.id && source.revision === (goal.beforeRevision ?? goal.revision)
    && Number.isSafeInteger(source.round) && source.round > 0 && source.round === goal.nextRound
    && start?.type === 'turn/start' && start.data.turn === prior.data.turn + 1
    && claim?.type === 'agent/inbox/spliced' && c?.target === 'next-turn' && c.start === 0
    && c.removedCount === 1 && !c.outcome && c.inserted?.length === 0
    && stop?.type === 'turn/end' && stop.data.turn === start.data.turn && stop.data.reason?.kind === 'blocked';
}

function hookAbortSeq(session, row, end = session.seq) {
  for (let i = end - 1; i >= session.inheritedEventCount; i--) {
    const event = session.eventAt(i);
    if (event?.type === 'turn/start') break;
    if (event?.type !== 'turn/end') continue;
    const reason = event.data?.reason;
    if (reason?.kind === 'aborted' && reason.reason?.kind === 'hook' && reason.reason.reason === reasonFor(row)) return i;
    if (reason?.kind === 'blocked' && rejectedReservation(session, row, i)) return i - 4;
    break;
  }
  return -1;
}

function goalPauseTiming(session, hookEndSeq) {
  let turnStartSeq = session.inheritedEventCount;
  for (let i = hookEndSeq - 1; i >= session.inheritedEventCount; i--) {
    const ev = session.eventAt(i);
    if (ev?.type === 'turn/start') {
      turnStartSeq = i;
      break;
    }
  }
  if (hookEndSeq < 0) return { before: false, after: false };
  let before = false;
  for (let i = turnStartSeq; i < hookEndSeq; i++) {
    const ev = session.eventAt(i);
    if (ev?.type === 'goal/change' && ev.data?.operation === 'pause') before = true;
  }
  // The native driver pauses on transition to idle immediately after turn/end.
  // A later manual pause is not evidence of an upgrade pause.
  const next = hookEndSeq + 1 < session.seq ? session.eventAt(hookEndSeq + 1) : undefined;
  return { before, after: next?.type === 'goal/change' && next.data.operation === 'pause', goal: next?.data?.goal };
}

// A child/job settlement can wake the parent before it becomes quiescent.
// Capture the goal from the original aborted turn, not the subsequent wakeup.
function captureStoppedGoal(row, session, end, live) {
  const candidate = row.goalCandidate;
  if (!candidate || end < 0) return true;
  const timing = goalPauseTiming(session, end);
  if (timing.before) return false;
  const { id, beforeRevision, wasGoalRound, nextRound } = candidate;
  if (live?.id !== id) return true;
  const disarmed = live.phase === 'active' && live.activation !== 'armed' && live.revision === beforeRevision;
  const paused = wasGoalRound && timing.after && live.phase === 'paused' && live.revision === beforeRevision + 1
    && (!timing.goal || (timing.goal.id === id && timing.goal.revision === live.revision && timing.goal.phase === 'paused'));
  if (disarmed || paused) row.goal = { id, revision: live.revision, armed: true, nextRound };
  return true;
}

function isActiveGoalTurn(agent) {
  for (const ev of ownEventsBackwards(agent.session)) {
    if (ev.type === 'turn/end') return false;
    if (ev.type === 'turn/start') break;
    if (ev.type === 'user/message' && (ev.surfaceOp === undefined || ev.surfaceOp === 'append')
        && ev.data?.source?.kind === 'goal') return true;
  }
  return replayUnsettledClaims(agent.session).some(({ msg }) => msg?.source?.kind === 'goal');
}

function inUncommittedStepStart(session) {
  let stepStartSeq = -1;
  for (let i = session.seq - 1; i >= session.inheritedEventCount; i--) {
    const event = session.eventAt(i);
    if (!event) continue;
    if (['step/end', 'turn/end', 'user/message', 'request/header', 'assistant/message', 'tool/call', 'tool/result'].includes(event.type)) {
      return false;
    }
    if (event.type === 'step/start') {
      stepStartSeq = i;
      break;
    }
  }
  if (stepStartSeq < 0) return false;
  for (let i = stepStartSeq - 1; i >= session.inheritedEventCount; i--) {
    const event = session.eventAt(i);
    if (!event) continue;
    if (event.type === 'step/end' || event.type === 'turn/start' || event.type === 'turn/end') return false;
    if (event.type === 'agent/inbox/spliced' && (event.data?.removedCount ?? 0) > 0 && event.data?.outcome !== 'canceled') {
      return true;
    }
  }
  return false;
}

function hasForeignOrReportTurn(session) {
  let sawEnd = false;
  for (const event of ownEventsBackwards(session)) {
    if (event.type === 'turn/end') {
      if (sawEnd) return false;
      sawEnd = true;
      continue;
    }
    if (event.type === 'turn/start') return false;
    if (event.type === 'user/message' && (event.surfaceOp === undefined || event.surfaceOp === 'append')) {
      const source = event.data?.source;
      if (isForeignSource(source) || source?.kind === REPORT_SOURCE) return true;
    }
  }
  return false;
}

function hasForeignOrReportInput(agent) {
  if (hasForeignOrReportTurn(agent.session)) return true;
  const pending = [...(agent.inbox?.nextTurn ?? []), ...(agent.inbox?.nextStep ?? []), ...replayUnsettledClaims(agent.session).map(c => c.msg)];
  return pending.some(message => isForeignSource(message?.source) || message?.source?.kind === REPORT_SOURCE);
}

function hasOwnOwnerInput(agent) {
  for (const event of ownEventsBackwards(agent.session)) {
    if (event.type === 'user/message' && (event.surfaceOp === undefined || event.surfaceOp === 'append')
        && isDirectOwnerInput(event.data?.source)) return true;
  }
  const pending = [...(agent.inbox?.nextTurn ?? []), ...(agent.inbox?.nextStep ?? []), ...replayUnsettledClaims(agent.session).map(c => c.msg)];
  return pending.some(message => isDirectOwnerInput(message?.source));
}

function isScheduledDeliveryMessage(msg) {
  return msg?.source?.kind === 'schedule' && !isPassiveInboxMessage(msg);
}

function parseBatchScheduleIds(msg) {
  const text = (msg?.content ?? [])
    .filter(block => block?.type === 'text' && typeof block.text === 'string')
    .map(block => block.text)
    .join('\n');
  if (!text.startsWith('[SCHEDULE REMINDER BATCH]\n')) return null;
  const line = text.split('\n').find(item => item.startsWith('reminders_json: '));
  if (!line) return false;
  try {
    const parsed = JSON.parse(line.slice('reminders_json: '.length));
    if (!Array.isArray(parsed) || !parsed.length) return false;
    const ids = [];
    for (const item of parsed) {
      if (typeof item?.schedule_id !== 'string' || !item.schedule_id) return false;
      ids.push(item.schedule_id);
    }
    return ids;
  } catch {
    return false;
  }
}

async function scheduleDeliverySnapshot(get) {
  const service = get('schedule');
  if (!service) return null;
  try {
    let tasks;
    if (typeof service.catalog === 'function') {
      tasks = await service.catalog();
    } else if (typeof service.list === 'function') {
      tasks = [];
      for (;;) {
        const page = await service.list({ offset: tasks.length });
        if (!page?.items?.length) break;
        tasks.push(...page.items);
        if (tasks.length >= page.total) break;
      }
    } else {
      return null;
    }
    const validByKey = new Map();
    const invalidMessageIds = new Set();
    for (const task of tasks ?? []) {
      const receipt = task?.lastDelivery;
      if (!receipt?.messageId) continue;
      const taskId = task?.id ?? task?.record?.id;
      if ((task.status !== 'active' && task.status !== 'ended') || !receipt.targetSessionId || !taskId) {
        invalidMessageIds.add(receipt.messageId);
        continue;
      }
      const key = `${receipt.targetSessionId}\0${receipt.messageId}`;
      let set = validByKey.get(key);
      if (!set) { set = new Set(); validByKey.set(key, set); }
      set.add(taskId);
    }
    return { validByKey, invalidMessageIds, failed: false };
  } catch {
    return { validByKey: new Map(), invalidMessageIds: new Set(), failed: true };
  }
}

function isVerifiedScheduleDelivery(msg, agentId, snapshot) {
  if (!isScheduledDeliveryMessage(msg)) return false;
  if (snapshot === null) return true;
  if (snapshot.failed || snapshot.invalidMessageIds.has(msg.id)) return false;
  const validTaskIds = snapshot.validByKey.get(`${agentId}\0${msg.id}`);
  if (!validTaskIds?.size) return false;
  const batchIds = parseBatchScheduleIds(msg);
  if (batchIds === false) return false;
  if (Array.isArray(batchIds)) {
    return batchIds.every(taskId => validTaskIds.has(taskId));
  }
  return true;
}

function snapshotOwnerInboxPointers(agent, scheduleSnapshot = null, receiptsOnly = false) {
  const buckets = [
    ['next-step', agent.inbox?.nextStep ?? []],
    ['next-turn', agent.inbox?.nextTurn ?? []],
  ];
  const pointers = [];
  const seen = new Set();
  for (const [target, queue] of buckets) {
    for (const [index, msg] of queue.entries()) {
      if (!msg?.id || seen.has(msg.id)) continue;
      const scheduled = isScheduledDeliveryMessage(msg);
      if (receiptsOnly) {
        if (!isPendingReport(agent.session, msg.source)) continue;
      } else if (scheduled) {
        if (!isVerifiedScheduleDelivery(msg, agent.id, scheduleSnapshot)) continue;
      } else if (!isDirectOwnerInput(msg.source) && !isLocalCollaboration(msg.source)) {
        continue;
      }
      for (let seq = agent.session.seq - 1; seq >= agent.session.inheritedEventCount; seq--) {
        const event = agent.session.eventAt(seq);
        if (event?.type === 'agent/inbox/spliced' && Array.isArray(event.data?.inserted)
            && event.data.inserted.some(item => item?.id === msg.id)) {
          pointers.push({
            seq,
            id: msg.id,
            target,
            // Owner steering is restored separately before this root's reports.
            // An older checkpoint without a position keeps its append behavior.
            ...(receiptsOnly && target === 'next-step' && { stepIndex: index }),
            ...(scheduled && { kind: 'schedule', ...(scheduleSnapshot !== null && { scheduleVerified: true }) }),
          });
          seen.add(msg.id);
          break;
        }
      }
    }
  }
  return pointers;
}

function turnHadCommittedStep(session, hookEndSeq) {
  for (let i = hookEndSeq - 1; i >= session.inheritedEventCount; i--) {
    const event = session.eventAt(i);
    if (event.type === 'turn/start') return false;
    if (event.type === 'step/start' || event.type === 'user/message') return true;
  }
  return false;
}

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
    if (isForeignSource(source)) return;
    if (source.kind === 'user') {
      if (isDirectOwnerInput(source)) human = true;
      // Same-turn collaboration is accepted, but grants no continuation authority.
      else if (!isLocalCollaboration(source)) return;
    } else if (source.kind === 'schedule') {
      if (scheduled) return;
      scheduled = id;
    } else if (source.kind === REPORT_SOURCE || source.kind === 'goal' || source.kind === 'webhook'
      || (source.kind.startsWith('plugin:') && source.form !== 'instructions')) return;
  }
}

// The ordinary path admits no subsequent turn. Late internal turns require
// separate positive proof from the original, immutable checkpoint below.
function stoppedAtBoundary(agent, row, { restarted = false, allowQueueEdit = false, restoredSeqs } = {}) {
  const { session } = agent;
  if (agent.status !== 'idle' || session.header.createdAt !== row.createdAt) return false;
  if (row.mode === 'interrupt') {
    if (Number.isSafeInteger(row.stopSeq)) {
      if (row.stopSeq < session.inheritedEventCount || row.stopSeq > session.seq) return false;
      const hook = hookAbortSeq(session, row);
      if ((row.wasRunning || row.hadHookAbort) && hook < 0) return false;
      const stoppedTurn = hook >= 0 ? session.eventAt(hook).data.turn : undefined;
      // The reservation can also settle just after the checkpoint was saved.
      const first = hook >= 0 && row.stopSeq === hook + 1 && session.seq >= hook + 5
        && rejectedReservation(session, row, hook + 4) ? hook + 5 : row.stopSeq;
      const exitBoundary = restarted && Number.isSafeInteger(row.exitSeq) && row.exitSeq >= row.stopSeq && row.exitSeq <= session.seq
        ? Math.max(first, row.exitSeq) : first;
      for (let i = first; i < exitBoundary; i++) {
        if (!benignTailEvent(session.eventAt(i), { restarted: false, allowQueueEdit: true, stoppedTurn })) return false;
      }
      for (let i = exitBoundary; i < session.seq; i++) {
        if (restoredSeqs?.has(i)) continue;
        if (!benignTailEvent(session.eventAt(i), { restarted, allowQueueEdit, stoppedTurn })) return false;
      }
      return true;
    }
    // Recovery after a mid-stop crash before stopSeq was written: require exact
    // proof that our own hook aborted the latest turn and nothing followed it.
    const hook = hookAbortSeq(session, row);
    if (hook < 0) return false;
    const stoppedTurn = session.eventAt(hook).data.turn;
    const first = session.seq >= hook + 5 && rejectedReservation(session, row, hook + 4) ? hook + 5 : hook + 1;
    for (let i = first; i < session.seq; i++) {
      if (restoredSeqs?.has(i)) continue;
      if (!benignTailEvent(session.eventAt(i), { restarted, allowQueueEdit, stoppedTurn })) return false;
    }
    return true;
  }
  if (!empty(agent) || row.seq <= session.inheritedEventCount || row.seq >= session.seq) return false;
  const step = session.eventAt(row.seq - 1), end = session.eventAt(row.seq);
  const reason = end.data.reason;
  if (step.type !== 'step/end' || step.data.step !== row.step || step.data.turn !== row.turn
      || end.type !== 'turn/end' || end.data.turn !== row.turn || reason?.kind !== 'aborted'
      || reason.reason?.kind !== 'hook' || reason.reason.reason !== reasonFor(row)) return false;
  for (let i = row.seq + 1; i < session.seq; i++) {
    const event = session.eventAt(i);
    if (event.type === 'workspace/changes' && event.data?.turn === row.turn) continue;
    if (event.type !== 'session/end-seed' || event.data.inherited) return false;
  }
  return true;
}

const isReceipt = source => !isForeignSource(source)
  && (source?.kind === 'subagent-settled' || source?.kind === 'tool-jobs');
const isPendingReport = (session, source) => isReceipt(source) || childRelay(session, source);
// A relay is not owner input. Only a direct, continuable child from this
// parent's own catalog may participate in an internal wake.
function childRelay(session, source) {
  if (source?.kind !== 'agent-message' || source.form !== 'relay' || isForeignSource(source)
      || typeof source.senderSessionId !== 'string' || !source.senderSessionId) return false;
  for (const event of ownEventsBackwards(session)) {
    if (event?.type === 'subagent/catalog' && event.data.childId === source.senderSessionId)
      return event.data.mode === 'continuable';
  }
  return false;
}

// The upgrader that starts a self-update can predate child checkpoints.
// Recover candidates only from recent native abort receipts plus the original
// direct catalog. The exact per-child stop cause is still mandatory below.
function legacyChildren(session, row) {
  if (row.mode !== 'interrupt' || !row.hadSubagents || row.children !== undefined || !Number.isSafeInteger(row.stopSeq)) return;
  const ids = new Set();
  const start = Math.max(session.inheritedEventCount, row.stopSeq - 128);
  for (let i = start; i < session.seq; i++) {
    const e = session.eventAt(i);
    const items = e?.type === 'agent/inbox/spliced' ? e.data.inserted : e?.type === 'user/message' ? [e.data] : [];
    for (const { source } of items ?? []) {
      if (source?.kind === 'subagent-settled' && source.stopReason === 'aborted' && !isForeignSource(source)
          && typeof source.senderSessionId === 'string') ids.add(source.senderSessionId);
    }
  }
  if (!ids.size) return;
  const children = [];
  for (const event of ownEventsBackwards(session)) {
    if (event?.type !== 'subagent/catalog' || !ids.delete(event.data.childId)) continue;
    if (event.data.mode === 'continuable') children.push({ id: event.data.childId, parent: row.id, createdAt: event.data.childCreatedAt, from: 0 });
    if (!ids.size) break;
  }
  if (children.length) row.children = children;
}

function childIdentity(agent) {
  const { session } = agent;
  if (!session.header.parentSession || session.header.id !== agent.id || !Number.isSafeInteger(session.header.createdAt)
      || hasForeignOrReportInput(agent)) return;
  for (let i = session.inheritedEventCount; i < session.seq; i++) {
    const event = session.eventAt(i);
    if (event?.type !== 'subagent/descriptor') continue;
    if (event.data.mode !== 'continuable') return;
    return { id: agent.id, parent: session.header.parentSession, createdAt: session.header.createdAt, from: session.seq };
  }
}

// No name lookup, prompt replay or fallback to a fresh child. A newer turn,
// input, manual stop or different upgrade supersedes this checkpoint.
function interruptedChild(header, end, at, child, batchId) {
  if (header?.id !== child.id || header.parentSession !== child.parent || header.origin !== 'subagent'
      || header.createdAt !== child.createdAt || !Number.isSafeInteger(child.from) || child.from < 0) return false;
  for (let i = end - 1; i >= child.from; i--) {
    const event = at(i);
    if (event?.type === 'turn/end') {
      const reason = event.data?.reason;
      return reason?.kind === 'aborted' && reason.reason?.kind === 'hook'
        && reason.reason.reason === `harness-upgrade:${batchId}`;
    }
    if (!event || !['workspace/changes', 'session/end-seed', 'job/settled'].includes(event.type)) return false;
  }
  return false;
}
const stepContext = new Set(['runtime-context', 'time-context', 'agent-instructions', 'skill-catalog', 'ptc-mode',
  'model-selection', 'repeat-tool-reminder', 'working-directory', 'compact-checkpoint']);

// A receipt can arrive during the quiet window, between packages, or while
// the restart helper is open. Never move stopSeq over it: prove *every* turn
// since that stop, including completed turns and input still in the queue.
// This also works after reloading a checkpoint written by the old Host.
function settlementTail(agent, row, { restarted = false, restoredSeqs } = {}) {
  const { session } = agent;
  if (row.mode !== 'interrupt' || !Number.isSafeInteger(row.stopSeq) || row.stopSeq < session.inheritedEventCount
      || row.stopSeq >= session.seq || session.header.createdAt !== row.createdAt) return;
  const hook = hookAbortSeq(session, row, row.stopSeq);
  if (hook < 0 && (row.wasRunning || row.hadHookAbort || !(row.hadSubagents || row.hadJobs))) return;
  const turns = new Set(hook < 0 ? [] : [session.eventAt(hook).data.turn]);
  const end = restarted && Number.isSafeInteger(row.exitSeq) ? row.exitSeq : session.seq;
  if (end < row.stopSeq || end > session.seq) return;
  let goal = row.goal, turn, admitted = false, sawWake = false, goalRound = false;
  const pending = new Set();
  const nextGoal = s => goal?.armed && s?.kind === 'goal' && !isForeignSource(s) && s.goalId === goal.id
    && s.revision === goal.revision && Number.isSafeInteger(s.round) && s.round > 0 && s.round === goal.nextRound;
  for (let i = row.stopSeq; i < session.seq; i++) {
    const event = session.eventAt(i);
    if (!event) return;
    const { type, data } = event;
    if (restoredSeqs?.has(i)) continue;
    if (type === 'workspace/changes' && turns.has(data.turn)) continue;
    if (i >= end || type === 'session/end-seed') {
      if (turn !== undefined || !benignTailEvent(event, { restarted })) return;
      continue;
    }
    if (type === 'job/settled' && data.owner === row.id) continue;
    if (type === 'agent/inbox/spliced') {
      if (data.outcome === 'canceled' || (data.removedCount && turn === undefined)) return;
      for (const msg of data.inserted ?? []) {
        if (isForeignSource(msg.source)) return;
        if (isPassiveInboxMessage(msg)) continue;
        if (isPendingReport(session, msg.source)) sawWake = true;
        else if (!nextGoal(msg.source)) return;
        if (msg.id) pending.add(msg.id);
      }
    } else if (type === 'turn/start') {
      if (turn !== undefined || !Number.isSafeInteger(data.turn) || turns.has(data.turn)) return;
      turn = data.turn;
      turns.add(turn);
      admitted = goalRound = false;
    } else if (type === 'turn/end') {
      if (turn === undefined || data.turn !== turn || !admitted) return;
      const reason = data.reason;
      const ours = reason?.kind === 'aborted' && reason.reason?.kind === 'hook' && reason.reason.reason === reasonFor(row);
      if (!ours && (reason?.kind !== 'completed' || goalRound)) return;
      if (goalRound) {
        // An idle parent waiting for a child can still have an armed goal.
        // Only the driver's immediate pause of this exact aborted round counts.
        const pause = i + 1 < end && session.eventAt(i + 1);
        const actual = pause?.data?.goal;
        if (pause?.type !== 'goal/change' || pause.data.operation !== 'pause' || actual?.id !== goal.id
            || actual.phase !== 'paused' || actual.revision !== goal.revision + 1) return;
        goal = { ...goal, revision: actual.revision, nextRound: goal.nextRound + 1 };
        i++;
      }
      turn = undefined;
    } else if (turn === undefined || type === 'goal/change' || type === 'command/run' || type === 'workspace/changes') {
      return;
    } else if (type === 'user/message') {
      const source = data.source;
      if (isForeignSource(source)) return;
      pending.delete(data.id);
      if (isPendingReport(session, source)) sawWake = admitted = true;
      else if (!goalRound && nextGoal(source)) sawWake = admitted = goalRound = true;
      else if (!stepContext.has(source?.kind) && !isPassiveInboxMessage(data) && !isContinuityNotice(source)
          && !(source?.kind?.startsWith('plugin:') && source.form === 'instructions')) return;
    }
  }
  const open = turn !== undefined;
  if (open !== (agent.status !== 'idle') || (!sawWake && !(open && pending.size))) return;
  // A message sent during an abort belongs to the next turn. Pending alone
  // only permits waiting for admission, never cancelling an unknown turn.
  if (open && !admitted && !pending.size) return;
  return { goal, turn, open, preparing: open && !admitted, goalRound: open && goalRound };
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

export function restartContinuation({ get, on, ledger, shared, freezeMessage, signal, warn, pollMs }) {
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
  function eligibleForce(agent) {
    if (!agent || typeof agent.cancel !== 'function') return false;
    const { id, session } = agent;
    const route = agent.model?.current?.();
    if (session.header.origin === 'subagent' || session.header.id !== id || !Number.isSafeInteger(session.header.createdAt)) return false;
    if (!workspace(id) || !route?.model || !route.provider) return false;
    if (hasForeignOrReportInput(agent)) return false;
    if (route.provider === 'antigravity' && !hasOwnOwnerInput(agent)) return false;
    return Boolean((agent.ctx?.get('llm') ?? get('llm'))?.listProviders().some(row => row.id === route.provider));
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
    if (!agent || agent.id !== row.id || get('agents').get(row.id) !== agent
        || workspace(row.id) !== row.workspaceId || agent.session.header.createdAt !== row.createdAt) return false;
    if (row.mode === 'interrupt') {
      if (!eligibleForce(agent)) return false;
    } else if (!eligible(agent)) return false;
    const route = agent.model.current();
    return route.provider === row.provider && route.model === row.model;
  }
  function lateWake(agent, row, options) {
    const tail = settlementTail(agent, row, options);
    if (!tail || !matching(agent, row)) return;
    if (tail.goal) {
      const live = get('goals')?.get?.(agent);
      if (live?.id !== tail.goal.id || live.revision !== tail.goal.revision
          || !['active', 'paused'].includes(live.phase)) return;
      if (tail.goalRound && (live.phase !== 'active' || live.activation !== 'armed'
          || live.roundsStarted !== tail.goal.nextRound)) return;
    }
    return tail;
  }
  function stoppedHere(agent, row, options) {
    return stoppedAtBoundary(agent, row, options) || lateWake(agent, row, options)?.open === false;
  }
  // A short receipt can both start and finish before finalizeSettledRows
  // observes idle. Anchor at the first interrupted turn, not its successor.
  function stopBeforeReceipt(agent, row) {
    const { session } = agent;
    if (!row.wasRunning || !Number.isSafeInteger(row.initialSeq) || row.claimedNextStepIds?.length) return;
    for (let i = row.initialSeq; i < session.seq; i++) {
      const event = session.eventAt(i);
      if (event.type === 'turn/start') return;
      if (event.type !== 'turn/end') continue;
      if (hookAbortSeq(session, row, i + 1) !== i) return;
      const early = { ...row, stopSeq: i + 1, hadHookAbort: true, hadCommittedStep: turnHadCommittedStep(session, i) };
      if (!captureStoppedGoal(early, session, i, get('goals')?.get?.(agent))) return;
      if (early.goal && goalPauseTiming(session, i).after) early.stopSeq++;
      delete early.initialSeq;
      delete early.goalCandidate;
      return lateWake(agent, early)?.open === false ? early : undefined;
    }
  }
  const stopped = rows => rows.every(row => {
    const agent = get('agents').get(row.id);
    return matching(agent, row) && stoppedHere(agent, row);
  });

  function snapshotActiveWork(activity) {
    const agents = get('agents');
    const roster = agents.list();
    const snapJobs = activity.liveJobs?.() ?? [];
    const snapExternal = activity.externalRuns?.() ?? [];
    const snapSubagents = roster.filter(agent => agent.session.header.origin === 'subagent' && agent.status !== 'idle');
    const snapRoots = roster.filter(agent => agent.session.header.origin !== 'subagent' && agent.status !== 'idle');
    const active = new Map();
    const mark = (root, flag) => {
      if (!root || root.session.header.origin === 'subagent') return;
      const entry = active.get(root) ?? { wasRunning: false, hadSubagents: false, hadJobs: false };
      entry[flag] = true;
      active.set(root, entry);
    };
    for (const root of snapRoots) mark(root, 'wasRunning');
    for (const child of snapSubagents) {
      try {
        const root = agents.get(rootOf(child, get));
        mark(root, 'hadSubagents');
        const identity = root && childIdentity(child);
        if (identity) (active.get(root).children ??= []).push(identity);
      }
      catch { /* Unresolvable child still gets cancelled below. */ }
    }
    for (const ext of snapExternal) {
      if (ext?.owner) mark(ext.owner, 'hadSubagents');
    }
    for (const job of snapJobs) {
      if (!job.owner) continue;
      const owner = agents.get(job.owner);
      if (!owner) continue;
      try { mark(agents.get(rootOf(owner, get)), 'hadJobs'); }
      catch { /* Still killed below. */ }
    }
    return { active, snapJobs, snapExternal, snapSubagents, snapRoots };
  }

  async function flushAll() {
    const sessions = get('sessions');
    if (typeof sessions?.flush !== 'function') return true;
    const writes = get('agents').list().map(agent => Promise.resolve().then(() => sessions.flush(agent.session)));
    try {
      const results = await observeUntil(Promise.all(writes), AbortSignal.any([signal, AbortSignal.timeout(5000)]));
      return results.every(ok => ok === true);
    } catch (error) {
      signal.throwIfAborted();
      warn('safe idle upgrade: session flush failed or timed out', error);
      return false;
    }
  }

  async function parkAll(id, { activity, stopTimeoutMs = 15_000, valid = () => true }) {
    if (shared.parking && !shared.parking.signal.aborted && shared.parking.id !== id) return { ok: false, rows: [] };
    const store = await ledger.read();
    if (store.checkpoint && store.checkpoint.id !== id) throw new Error('Previous restart checkpoint still pending');
    const token = store.checkpoint?.id === id ? store.checkpoint.token
      : (shared.parking?.id === id && shared.parking.signal === signal ? shared.parking.token : randomUUID());
    shared.parking = { id, token, signal };
    const rowsById = new Map((store.checkpoint?.id === id ? store.checkpoint.rows : []).map(row => [row.id, { ...row }]));

    function releaseEmptyParking() {
      if (!rowsById.size && !preservedById.size && shared.parking?.token === token) delete shared.parking;
    }

    const preservedById = new Map((store.checkpoint?.id === id ? (store.checkpoint.preservedInboxes ?? []) : []).map(item => [item.id, { ...item }]));
    const trackedTurns = new Map();
    // Absence of an armed candidate does not imply absence of a goal. Keep
    // stopped identities too, and never adopt an unknown row after recovery.
    const beforeSave = new WeakMap();
    const queueIdSet = agent => new Set([...(agent.inbox?.nextTurn ?? []), ...(agent.inbox?.nextStep ?? [])].map(m => m?.id).filter(Boolean));

    async function persistRows() {
      const rows = [...rowsById.values()];
      const preservedInboxes = [...preservedById.values()];
      await ledger.change(async (live, save) => {
        if (live.checkpoint && live.checkpoint.id !== id) throw new Error('Previous restart checkpoint still pending');
        if (rows.length || preservedInboxes.length) {
          live.checkpoint = {
            id, token, mode: 'interrupt', rows,
            ...(preservedInboxes.length && { preservedInboxes }),
          };
        } else if (live.checkpoint?.id === id && live.checkpoint.token === token) delete live.checkpoint;
        await save();
      }, signal);
    }

    async function syncCheckpoint(activeMap, snapTurnState) {
      let dirty = false;
      let takeover = false;
      const takeoverRoots = new Set();
      for (const [agent, flags] of activeMap) {
        const existing = rowsById.get(agent.id);
        if (existing) {
          for (const child of flags.children ?? []) {
            if (existing.children?.some(item => item.id === child.id)) continue;
            (existing.children ??= []).push(child);
            dirty = true;
          }
          // Keep the original stop and goal through any number of verified
          // receipt turns. Everything else supersedes the interruption.
          if (Number.isSafeInteger(existing.stopSeq)) {
            if (!stoppedAtBoundary(agent, existing, { allowQueueEdit: true }) && !lateWake(agent, existing)) {
              rowsById.delete(agent.id);
              trackedTurns.delete(agent.id);
              dirty = true;
              takeover = true;
              takeoverRoots.add(agent);
            }
            continue;
          }
          if (flags.wasRunning && !trackedTurns.has(agent.id)) {
            const snap = snapTurnState.get(agent.id);
            if (snap) {
              // If resuming from a prior unfinalized row and a newer turn started
              // at or after initialSeq, mark expected turn as superseded (-1).
              const superseded = existing.wasRunning && Number.isSafeInteger(existing.initialSeq)
                && Number.isSafeInteger(snap.turnSeq) && snap.turnSeq >= existing.initialSeq;
              trackedTurns.set(agent.id, superseded ? { turnSeq: -1, preQueuedIds: new Set() } : snap);
            }
          }
          if ((flags.wasRunning && !existing.wasRunning) || (flags.hadSubagents && !existing.hadSubagents) || (flags.hadJobs && !existing.hadJobs)) {
            existing.wasRunning ||= flags.wasRunning;
            existing.hadSubagents ||= flags.hadSubagents;
            existing.hadJobs ||= flags.hadJobs;
            dirty = true;
          }
          continue;
        }
        if (!eligibleForce(agent)) continue;
        const route = agent.model.current();
        const goal = get('goals')?.get?.(agent);
        const claimedNextStepIds = collectClaimedNextStepIds(agent.session);
        if (flags.wasRunning && snapTurnState.has(agent.id)) {
          trackedTurns.set(agent.id, snapTurnState.get(agent.id));
        }
        rowsById.set(agent.id, {
          id: agent.id,
          createdAt: agent.session.header.createdAt,
          workspaceId: workspace(agent.id),
          provider: route.provider,
          model: route.model,
          messageId: randomUUID(),
          mode: 'interrupt',
          initialSeq: agent.session.seq,
          wasRunning: flags.wasRunning,
          hadSubagents: flags.hadSubagents,
          children: flags.children ?? [],
          hadJobs: flags.hadJobs,
          ...(claimedNextStepIds.length && { claimedNextStepIds }),
          ...(goal?.phase === 'active' && goal.activation === 'armed' && {
            goalCandidate: { id: goal.id, beforeRevision: goal.revision, nextRound: goal.roundsStarted + 1, wasGoalRound: isActiveGoalTurn(agent) },
          }),
        });
        beforeSave.set(rowsById.get(agent.id),goal?.id);
        dirty = true;
      }
      if (dirty) await persistRows();
      return { takeover, takeoverRoots };
    }

    function rootHasLiveWork(rootId) {
      const agents = get('agents');
      for (const agent of agents.list()) {
        if (agent.status === 'idle') continue;
        if (agent.id === rootId) return true;
        if (agent.session.header.origin === 'subagent') {
          try { if (rootOf(agent, get) === rootId) return true; } catch { /* ignore */ }
        }
      }
      for (const ext of activity.externalRuns?.() ?? []) {
        if (ext?.owner?.id === rootId) return true;
      }
      for (const job of activity.liveJobs?.() ?? []) {
        if (!job.owner) continue;
        if (job.owner === rootId) return true;
        const owner = agents.get(job.owner);
        if (owner) {
          try { if (rootOf(owner, get) === rootId) return true; } catch { /* ignore */ }
        }
      }
      return false;
    }

    async function finalizeSettledRows() {
      if (!rowsById.size) return;
      const agents = get('agents');
      let changed = false;
      for (const [agentId, row] of [...rowsById.entries()]) {
        if (Number.isSafeInteger(row.stopSeq)) continue; // Preserve earlier finalized stopSeq!
        const agent = agents.get(agentId);
        if (!agent) {
          rowsById.delete(agentId);
          trackedTurns.delete(agentId);
          changed = true;
          continue;
        }
        if (agent.status !== 'idle' || rootHasLiveWork(agentId)) continue;
        if (!eligibleForce(agent)) {
          rowsById.delete(agentId);
          trackedTurns.delete(agentId);
          changed = true;
          continue;
        }
        const hookEndSeq = hookAbortSeq(agent.session, row);
        const hookAborted = hookEndSeq >= 0;
        if (row.wasRunning && !hookAborted) {
          const early = stopBeforeReceipt(agent, row);
          if (early) rowsById.set(agentId, early);
          else rowsById.delete(agentId); // manual stop or natural completion
          trackedTurns.delete(agentId);
          changed = true;
          continue;
        }
        if (!row.wasRunning && !hookAborted) {
          // Idle root whose child/job was stopped: reject if user started a turn or manually stopped meanwhile.
          let userIntervened = false;
          const from = Number.isSafeInteger(row.initialSeq) ? row.initialSeq : agent.session.inheritedEventCount;
          for (let i = from; i < agent.session.seq; i++) {
            const ev = agent.session.eventAt(i);
            if (ev?.type === 'turn/start' || (ev?.type === 'turn/end' && ev.data?.reason?.kind === 'aborted' && ev.data.reason.reason?.kind === 'user')) {
              userIntervened = true;
              break;
            }
          }
          if (userIntervened) {
            rowsById.delete(agentId);
            trackedTurns.delete(agentId);
            changed = true;
            continue;
          }
        }
        // If a preStep next-step steer was returned into next-turn by returnClaims(),
        // restore it to the HEAD of next-step (preserving FIFO order ahead of any
        // later next-step messages!) BEFORE recording stopSeq.
        if (row.claimedNextStepIds?.length && typeof agent.inbox?.remove === 'function') {
          const wanted = new Set(row.claimedNextStepIds);
          const restored = [];
          for (const msg of [...agent.inbox.nextTurn]) {
            if (wanted.has(msg?.id)) {
              try {
                if (agent.inbox.remove(msg.id)) restored.push(msg);
              } catch { /* Best-effort restore. */ }
            }
          }
          if (restored.length && typeof agent.inbox.prepend === 'function') {
            for (const msg of restored.reverse()) {
              try { agent.inbox.prepend('next-step', freezeMessage(msg)); }
              catch (error) {
                if (!agent.inbox.nextStep.some(m => m.id === msg.id)) agent.inbox.prepend('next-turn', freezeMessage(msg));
              }
            }
          } else if (restored.length) {
            const laterSteps = [...(agent.inbox.nextStep ?? [])];
            for (const later of laterSteps) {
              try { agent.inbox.remove(later.id); } catch { /* Best-effort reorder. */ }
            }
            for (const msg of [...restored, ...laterSteps]) {
              try { appendQuietly(agent, 'next-step', msg); } catch { /* Best-effort restore. */ }
            }
          }
          delete row.claimedNextStepIds;
        }
        const liveGoal = row.goalCandidate && get('goals')?.get?.(agent);
        if (!captureStoppedGoal(row, agent.session, hookEndSeq, liveGoal)) {
          rowsById.delete(agentId);
          trackedTurns.delete(agentId);
          changed = true;
          continue;
        }
        // A parent waiting for a child/job can already be idle. Its native
        // activation survives hot apply but not disposal of the old Host.
        if (!hookAborted && !row.wasRunning && (row.hadSubagents || row.hadJobs)
            && liveGoal?.phase === 'active' && liveGoal.activation === 'armed'
            && liveGoal.id === row.goalCandidate.id && liveGoal.revision === row.goalCandidate.beforeRevision) {
          row.goal = { id: liveGoal.id, revision: liveGoal.revision, armed: true, nextRound: row.goalCandidate.nextRound };
        }
        delete row.goalCandidate;
        row.stopSeq = agent.session.seq;
        row.hadHookAbort = hookAborted;
        row.hadCommittedStep = hookAborted ? turnHadCommittedStep(agent.session, hookEndSeq) : true;
        delete row.initialSeq;
        trackedTurns.delete(agentId);
        changed = true;
      }
      if (changed) await persistRows();
    }

    const deadline = Date.now() + Math.max(200, stopTimeoutMs);
    let ok = false;
    try {
      for (;;) {
        signal.throwIfAborted();
        if (!valid()) return { ok: false, rows: [...rowsById.values()], token };
        // Snapshot exact active work BEFORE persisting checkpoint, and cancel
        // ONLY the snapshotted items so work starting mid-write is captured
        // on the next loop iteration rather than silently dropped.
        const { active: activeMap, snapJobs, snapExternal, snapSubagents, snapRoots } = snapshotActiveWork(activity);
        const snapTurnState = new Map(snapRoots.map(agent => [
          agent.id,
          { turnSeq: currentOpenTurnSeq(agent.session), preQueuedIds: queueIdSet(agent) },
        ]));
        const { takeover, takeoverRoots } = await syncCheckpoint(activeMap, snapTurnState);
        if (takeover) return { ok: false, takeover: true, rows: [...rowsById.values()], token };
        if (!valid()) return { ok: false, rows: [...rowsById.values()], token };
        // Check snapRoots for a mid-save turn switch BEFORE cancelling any work:
        // if an old turn finished while ledger.save() awaited disk I/O and the
        // user started a brand-new turn, drop the stale row and yield takeover;
        // if an internal wakeup (subagent bounce/goal/pre-queued) opened a new
        // turn, refresh row tracking before cancelling on the next tick.
        let deferredForPrepare = false;
        let turnSwitched = false;
        for (const agent of snapRoots) {
          if (agent.status === 'idle' || takeoverRoots.has(agent)) continue;
          if (Number.isSafeInteger(rowsById.get(agent.id)?.stopSeq)) continue; // checked synchronously at cancel
          const tracked = trackedTurns.get(agent.id) ?? snapTurnState.get(agent.id);
          const expectedTurn = tracked?.turnSeq;
          const nowTurn = currentOpenTurnSeq(agent.session);
          if (expectedTurn === undefined || nowTurn === expectedTurn) continue;
          if (nowTurn === undefined) {
            turnSwitched = true;
            continue;
          }
          if (inUncommittedStepStart(agent.session)) {
            deferredForPrepare = true;
            continue;
          }
          const newTurn = newTurnOwnerMessage(agent.session, nowTurn);
          const isNewUserTakeover = newTurn.isOwner && (!newTurn.id || !tracked?.preQueuedIds?.has(newTurn.id));
          if (isNewUserTakeover) {
            rowsById.delete(agent.id);
            trackedTurns.delete(agent.id);
            await persistRows();
            return { ok: false, takeover: true, rows: [...rowsById.values()], token };
          }
          trackedTurns.set(agent.id, { turnSeq: nowTurn, preQueuedIds: queueIdSet(agent) });
          const row = rowsById.get(agent.id);
          if (row && !Number.isSafeInteger(row.stopSeq)) {
            const goal = get('goals')?.get?.(agent);
            const prior = hookAbortSeq(agent.session, row, nowTurn);
            if (!captureStoppedGoal(row, agent.session, prior, goal)) {
              rowsById.delete(agent.id);
              trackedTurns.delete(agent.id);
              await persistRows();
              return { ok: false, takeover: true, rows: [...rowsById.values()], token };
            }
            row.initialSeq = nowTurn;
            delete row.claimedNextStepIds;
            if (row.goal && (row.goal.id !== goal?.id || row.goal.revision !== goal.revision)) delete row.goal;
            if (!row.goal && goal?.phase === 'active' && goal.activation === 'armed') {
              row.goalCandidate = { id: goal.id, beforeRevision: goal.revision, nextRound: goal.roundsStarted + 1, wasGoalRound: isActiveGoalTurn(agent) };
            } else {
              delete row.goalCandidate;
            }
            await persistRows();
          }
          turnSwitched = true;
        }
        if (deferredForPrepare) {
          const stepWait = Math.min(15, Math.max(1, deadline - Date.now()));
          if (Date.now() >= deadline) return { ok: false, rows: [...rowsById.values()], token };
          await delay(stepWait, undefined, { signal });
          continue;
        }
        if (turnSwitched) continue;
        const jobs = get('jobs');
        if (typeof jobs?.kill === 'function') {
          for (const job of snapJobs) {
            if (job.status === 'running') {
              try { jobs.kill(job.id, job.owner, 'plugin-upgrade'); }
              catch (error) { warn('safe idle upgrade: failed to kill job', error); }
            }
          }
        }
        const subagents = get('subagents');
        if (typeof subagents?.interrupt === 'function') {
          for (const ext of snapExternal) {
            if (ext?.id) {
              try { subagents.interrupt(ext.id, { kind: 'user' }); }
              catch (error) { warn('safe idle upgrade: failed to interrupt external subagent', error); }
            }
          }
        }
        const waiters = [];
        for (const agent of snapSubagents) {
          if (agent.status !== 'idle') {
            // Do not abort after the initial delegation left the inbox but
            // before the child has committed its task to its own history.
            if (inUncommittedStepStart(agent.session) || replayUnsettledClaims(agent.session).length) {
              deferredForPrepare = true;
              continue;
            }
            try {
              if (typeof agent.cancel === 'function') agent.cancel({ kind: 'hook', reason: `harness-upgrade:${id}` }, { keepInbox: true });
              else subagents?.interrupt?.(agent.id, { kind: 'user' });
            } catch (error) { warn('safe idle upgrade: failed to cancel subagent', error); }
            if (typeof agent.whenIdle === 'function') waiters.push(agent.whenIdle());
          }
        }
        for (const agent of snapRoots) {
          if (agent.status !== 'idle' && !takeoverRoots.has(agent)) {
            if (inUncommittedStepStart(agent.session)) {
              // Wait for prepareRequest to append user/message before cancelling
              // so claimed human input is never lost after step/start cleared claim.
              deferredForPrepare = true;
              continue;
            }
            const row = rowsById.get(agent.id);
            if (Number.isSafeInteger(row?.stopSeq)) {
              // Disk I/O or cancellation of a sibling may have delivered a
              // user steer even without changing the running turn number.
              const wake = lateWake(agent, row);
              if (!wake?.open) {
                rowsById.delete(agent.id);
                await persistRows();
                return { ok: false, takeover: true, rows: [...rowsById.values()], token };
              }
              if (wake.preparing) { deferredForPrepare = true; continue; }
            }
            if (row && !Number.isSafeInteger(row.stopSeq)) {
              // A voluntary wait can disarm without a goal/change event while
              // persistRows is in flight. Only capture a loss caused by our cancel.
              if (!row.goal && beforeSave.has(row)) {
                const live = get('goals')?.get?.(agent);
                const original = beforeSave.get(row);
                beforeSave.delete(row);
                // The owner can create, edit or resume while the first save is
                // pending. Never transfer the original checkpoint to another id.
                if (live?.activation === 'armed' && live.phase === 'active' && (original === undefined || original === live.id)) {
                  row.goalCandidate = {id:live.id, beforeRevision:live.revision, nextRound:live.roundsStarted+1,
                    wasGoalRound:isActiveGoalTurn(agent)};
                } else delete row.goalCandidate;
              }
              // Re-sample any next-step steering claimed while ledger.save()
              // awaited disk I/O, synchronously right before cancel().
              const freshClaims = collectClaimedNextStepIds(agent.session);
              if (freshClaims.length) {
                row.claimedNextStepIds = [...new Set([...(row.claimedNextStepIds ?? []), ...freshClaims])];
              }
            }
            const reason = row ? reasonFor(row) : `harness-upgrade:${id}`;
            try { agent.cancel?.({ kind: 'hook', reason }, { keepInbox: true }); }
            catch (error) { warn('safe idle upgrade: failed to cancel root session', error); }
            if (typeof agent.whenIdle === 'function') waiters.push(agent.whenIdle());
          }
        }
        if (deferredForPrepare) {
          const stepWait = Math.min(15, Math.max(1, deadline - Date.now()));
          if (Date.now() >= deadline) return { ok: false, rows: [...rowsById.values()], token };
          await delay(stepWait, undefined, { signal });
          continue;
        }
        if (waiters.length) {
          const waitCap = Math.min(250, Math.max(10, deadline - Date.now()));
          const guard = AbortSignal.any([signal, AbortSignal.timeout(waitCap)]);
          await Promise.race([Promise.allSettled(waiters), delay(waitCap, undefined, { signal: guard }).catch(() => {})]);
        }
        // Finalize each root as soon as it individually settles (so a cancel or
        // timeout caused by one stubborn peer never drops already-stopped roots!).
        await finalizeSettledRows();
        const sample = await activity.sample(signal, { force: true });
        if (!sample.active.length && sample.ticket !== undefined) {
          await finalizeSettledRows();
          const flushed = await flushAll();
          if (!flushed) return { ok: false, unconfirmed: true, rows: [...rowsById.values()], token };
          const after = await activity.sample(signal, { force: true });
          if (!after.active.length && after.ticket !== undefined) {
            ok = true;
            return { ok: true, rows: [...rowsById.values()], token, ticket: after.ticket };
          }
          continue;
        }
        if (Date.now() >= deadline) return { ok: false, rows: [...rowsById.values()], token };
        await delay(Math.min(pollMs, Math.max(1, deadline - Date.now())), undefined, { signal });
      }
    } finally {
      if (!signal.aborted && !ok) {
        try { await finalizeSettledRows(); } catch { /* Best-effort on cancel/timeout. */ }
      }
      if (signal.aborted && shared.parking?.token === token) delete shared.parking;
      else if (!ok || (!rowsById.size && !preservedById.size)) releaseEmptyParking();
    }
  }

  async function snapshotPreQuitInboxes(id) {
    const initialAgents = get('agents').list();
    const hasPendingSchedule = initialAgents.some(a =>
      a.session.header.origin !== 'subagent'
      && [...(a.inbox?.nextTurn ?? []), ...(a.inbox?.nextStep ?? [])].some(isScheduledDeliveryMessage));
    const scheduleSnapshot = hasPendingSchedule ? await scheduleDeliverySnapshot(get) : null;
    const agents = get('agents').list();
    const preserved = [];
    const rowExitSeqs = new Map();
    for (const agent of agents) {
      if (agent.session.header.origin === 'subagent') continue;
      rowExitSeqs.set(agent.id, agent.session.seq);
      const wsId = workspace(agent.id);
      if (!wsId || !Number.isSafeInteger(agent.session.header.createdAt)) continue;
      // Filter message-by-message inside snapshotOwnerInboxPointers so an owner
      // prompt or receipt-verified scheduled delivery sharing a queue with a
      // foreign message is still preserved safely.
      const items = snapshotOwnerInboxPointers(agent, scheduleSnapshot);
      if (!items.length) continue;
      preserved.push({
        id: agent.id,
        createdAt: agent.session.header.createdAt,
        workspaceId: wsId,
        exitSeq: agent.session.seq,
        items,
      });
    }
    await ledger.change(async (store, save) => {
      const live = store.checkpoint;
      if (live && live.id !== id) return;
      if (!live && !preserved.length) return;
      const token = live?.token ?? shared.parking?.token ?? randomUUID();
      const rows = (live?.rows ?? []).map(row => {
        const agent = get('agents').get(row.id);
        const snapSeq = rowExitSeqs.get(row.id);
        if (row.mode === 'interrupt' && agent && Number.isSafeInteger(snapSeq)
            && agent.session.seq === snapSeq && stoppedHere(agent, row, { allowQueueEdit: true })) {
          // Keep pointers only, and only on interrupted roots. Never enqueue
          // a child result on an unrelated idle session after a restart.
          const receipts = snapshotOwnerInboxPointers(agent, null, true);
          return { ...row, exitSeq: snapSeq, receipts: receipts.length ? receipts : undefined };
        }
        return row;
      });
      if (!rows.length && !preserved.length) {
        if (live?.id === id) delete store.checkpoint;
      } else {
        store.checkpoint = {
          id,
          token,
          mode: live?.mode ?? 'interrupt',
          rows,
          ...(preserved.length && { preservedInboxes: preserved }),
        };
      }
      await save();
    }, signal);
  }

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

  // A failed upgrade, a helper cancellation or a takeover on a different
  // root can skip the next parkAll pass. Settle ONLY this checkpoint's
  // positively identified wake, never start a fresh global interrupt here.
  async function readyForRecovery(agent, row, options, guard) {
    let cancelledTurn;
    for (;;) {
      if (stoppedAtBoundary(agent, row, options)) return true;
      const wake = lateWake(agent, row, options);
      if (!wake) return false;
      if (!wake.open) return true;
      if (options.restarted) return false;
      guard.throwIfAborted();
      if (wake.preparing || cancelledTurn === wake.turn || inUncommittedStepStart(agent.session)) {
        await delay(Math.min(15, pollMs), undefined, { signal: guard });
        continue;
      }
      cancelledTurn = wake.turn;
      agent.cancel({ kind: 'hook', reason: reasonFor(row) }, { keepInbox: true });
      // whenIdle follows subsequent drivers too. Recheck each wake instead
      // of waiting for a second long request (or user takeover) to finish.
    }
  }

  async function resolve(row, options) {
    const guard = AbortSignal.any([signal, AbortSignal.timeout(30_000)]);
    for (;;) {
      guard.throwIfAborted();
      const controller = get('sessionController');
      const liveAgent = get('agents').get(row.id);
      const readyServices = (liveAgent || controller) && get('workspaceRegistry') && get('sessions') && get('llm') && (!row.scheduled || get('schedule'));
      if (readyServices) {
        if (workspace(row.id) !== row.workspaceId) return;
        let agent = liveAgent;
        if (!agent) {
          const resolved = await observeUntil(controller.resolveAgent(row.id), guard);
          if (resolved.error) throw resolved.error;
          agent = resolved.agent;
        }
        if ((agent.ctx?.get('llm') ?? get('llm')).listProviders().some(entry => entry.id === row.provider)) {
          if (!await readyForRecovery(agent, row, options, guard)) return;
          if (agent.status !== 'idle') continue;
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

  function buildContinuationText(row, { outcome, restarted }) {
    if (outcome === 'dependency_check') {
      return `${restarted ? '宿主已重新启动' : '原进程已恢复，重开尚未确认'}。升级时发现插件依赖路径变化，请核对原批次的安装记录和受影响条目的实际运行状态，继续原任务。勿重复安装或重开。`;
    }
    if (outcome === 'restart_desktop') {
      return `${restarted ? '宿主已重新启动' : '自动重开未完成，已在原进程恢复'}。请先核对原批次和实际功能，继续此前未完成的工作。不要重复重开或重放已执行的操作。原有授权范围不变。`;
    }
    if (row.mode !== 'interrupt') {
      return `插件升级时，原任务已暂停在第 ${row.turn} 轮第 ${row.step} 步之后。请根据原会话中已保存的工具结果，从下一步继续未完成的工作。不要重放已完成的操作或重复执行定时提醒；结果不明的操作先核实。原有授权范围不变。`;
    }
    const parts = [];
    if (row.wasRunning) parts.push('本会话');
    if (row.hadSubagents) parts.push('运行中的子代理');
    if (row.hadJobs) parts.push('后台作业');
    const scope = parts.length ? parts.join('及') : '此前任务';
    const header = restarted
      ? '宿主已重新启动，插件实载状态请另行核对'
      : outcome === 'restart-required'
        ? '插件已保存，仍需在工作结束后正常退出并重新打开 DeepSeek Harness 才能核对实载，无需重复安装'
        : outcome === 'completed'
          ? '插件升级已完成'
          : `插件升级流程已结束（${outcome ?? '已恢复'}）`;
    return `${header}，升级期间已暂停${scope}。请核对当前现场与已有结果，继续推进未完成的工作。`;
  }

  function readRestorableOwnerMessages(agent, items, scheduleSnapshot = null, receiptsOnly = false) {
    if (!Array.isArray(items) || !items.length) return [];
    const existingIds = new Set([...(agent.inbox?.nextTurn ?? []), ...(agent.inbox?.nextStep ?? [])].map(m => m?.id));
    const admittedIds = new Set();
    for (const ev of ownEventsBackwards(agent.session)) {
      if (ev?.type === 'user/message' && ev.data?.id) admittedIds.add(ev.data.id);
    }
    const restored = [];
    for (const ptr of items) {
      if (!ptr || !Number.isSafeInteger(ptr.seq) || typeof ptr.id !== 'string') continue;
      if (existingIds.has(ptr.id) || admittedIds.has(ptr.id)) continue;
      if (ptr.seq < agent.session.inheritedEventCount || ptr.seq >= agent.session.seq) continue;
      const ev = agent.session.eventAt(ptr.seq);
      if (ev?.type !== 'agent/inbox/spliced' || !Array.isArray(ev.data?.inserted)) continue;
      const msg = ev.data.inserted.find(item => item?.id === ptr.id);
      if (!msg || isForeignSource(msg.source)) continue;
      if (receiptsOnly) {
        if (!isPendingReport(agent.session, msg.source)) continue;
      } else if (isScheduledDeliveryMessage(msg)) {
        if (!isVerifiedScheduleDelivery(msg, agent.id, scheduleSnapshot)) continue;
      } else if (!isDirectOwnerInput(msg.source) && !isLocalCollaboration(msg.source)) {
        continue;
      }
      restored.push({ msg, target: ptr.target === 'next-step' ? 'next-step' : 'next-turn' });
      existingIds.add(ptr.id);
    }
    return restored;
  }

  function appendQuietly(agent, target, message) {
    const frozen = freezeMessage(message);
    if (typeof agent.inbox?.append === 'function') {
      agent.inbox.append(target, frozen);
      return true;
    }
    if (target === 'next-step' && typeof agent.inject === 'function') {
      agent.inject(frozen);
      return true;
    }
    if (target === 'next-turn' && typeof agent.queueTurn === 'function') {
      agent.queueTurn(frozen);
      return true;
    }
    return false;
  }

  // returnClaims() puts even next-step steering at the next-turn head when
  // an upgrade aborts pre-step. Rejoin child relays and native receipts to the first
  // resumed request, without waking the driver while rebuilding either FIFO.
  function restoreReports(agent, row, restarted) {
    if (row.mode !== 'interrupt') return;
    const { inbox, session } = agent;
    const live = new Map(inbox.nextTurn.filter(m => m.id && isPendingReport(session, m.source)).map(m => [m.id, m]));
    const saved = restarted ? row.receipts ?? [] : [];
    if (!live.size && !saved.length) return;
    const missing = new Map(readRestorableOwnerMessages(agent, saved, null, true).map(({ msg }) => [msg.id, msg]));
    const order = new Map(saved.map(ptr => [ptr.id, ptr.stepIndex]));
    const ids = new Set([...saved.map(ptr => ptr.id), ...live.keys()]);
    for (const id of ids) {
      const message = live.get(id) ?? missing.get(id);
      if (!message) continue;
      const index = inbox.nextTurn.findIndex(m => m.id === id);
      if (live.has(id)) {
        if (index < 0 || typeof inbox.remove !== 'function' || (typeof inbox.append !== 'function' && typeof agent.inject !== 'function')) continue;
        if (!inbox.remove(id)) continue;
      }
      try {
        if (inbox.nextStep.some(m => m.id === id)) continue;
        const before = order.get(id);
        if (Number.isSafeInteger(before) && before >= 0 && before < inbox.nextStep.length && typeof inbox.splice === 'function')
          inbox.splice('next-step', before, 0, [freezeMessage(message)]);
        else if (!appendQuietly(agent, 'next-step', message)) throw new Error('Cannot restore pending report');
      } catch (error) {
        if (![...inbox.nextStep, ...inbox.nextTurn].some(m => m.id === id)) {
          if (index >= 0 && typeof inbox.splice === 'function') inbox.splice('next-turn', index, 0, [message]);
          else if (!appendQuietly(agent, 'next-turn', message)) throw error;
        }
      }
    }
  }

  async function resolvePreserved(entry) {
    const guard = AbortSignal.any([signal, AbortSignal.timeout(30_000)]);
    const needsSchedule = entry.items?.some(item => item?.scheduleVerified);
    for (;;) {
      guard.throwIfAborted();
      const controller = get('sessionController');
      const liveAgent = get('agents').get(entry.id);
      if ((liveAgent || controller) && get('workspaceRegistry') && get('sessions') && (!needsSchedule || get('schedule'))) {
        if (workspace(entry.id) !== entry.workspaceId) return;
        let agent = liveAgent;
        if (!agent) {
          const resolved = await observeUntil(controller.resolveAgent(entry.id), guard);
          if (resolved.error) throw resolved.error;
          agent = resolved.agent;
        }
        if (agent.status !== 'idle' || agent.session.header.createdAt !== entry.createdAt) return;
        if (!Number.isSafeInteger(entry.exitSeq) || entry.exitSeq < agent.session.inheritedEventCount || entry.exitSeq > agent.session.seq) return;
        for (let i = entry.exitSeq; i < agent.session.seq; i++) {
          if (!benignTailEvent(agent.session.eventAt(i), { restarted: true })) return;
        }
        await observeUntil(agent.whenIdle(), guard);
        return agent;
      }
      await delay(pollMs, undefined, { signal: guard });
    }
  }

  async function recoverPreservedInboxes(checkpoint, restarted) {
    const restoredSeqsByAgent = new Map();
    const preserved = checkpoint.preservedInboxes ?? [];
    if (!preserved.length) return restoredSeqsByAgent;
    for (const entry of preserved) {
      let agent;
      if (restarted) {
        try { agent = await resolvePreserved(entry); }
        catch (error) {
          signal.throwIfAborted();
          warn('Desktop restart: could not resolve session for inbox preservation', error);
        }
      }
      const claimed = await ledger.change(async (store, save) => {
        const live = store.checkpoint;
        if (live?.token !== checkpoint.token || !Array.isArray(live.preservedInboxes)
            || !live.preservedInboxes.some(item => item.id === entry.id)) return false;
        live.preservedInboxes = live.preservedInboxes.filter(item => item.id !== entry.id);
        if (!live.preservedInboxes.length) delete live.preservedInboxes;
        if (!live.rows?.length && !live.preservedInboxes?.length) delete store.checkpoint;
        await save();
        return true;
      }, signal);
      if (!claimed || !restarted || !agent) continue;
      try {
        const needsScheduleLookup = entry.items?.some(item => item?.kind === 'schedule');
        const scheduleSnapshot = needsScheduleLookup ? await scheduleDeliverySnapshot(get) : null;
        const items = readRestorableOwnerMessages(agent, entry.items, scheduleSnapshot);
        if (!items.length) continue;
        // Restore into the exact original target ('next-step' or 'next-turn') in
        // exact FIFO order WITHOUT waking the agent (so idle manually-stopped
        // roots stay idle, and resumed roots see next-step steering first!).
        const seqs = restoredSeqsByAgent.get(agent.id) ?? new Set();
        restoredSeqsByAgent.set(agent.id, seqs);
        for (const { msg, target } of items) {
          const before = agent.session.seq;
          appendQuietly(agent, target, msg);
          for (let s = before; s < agent.session.seq; s++) seqs.add(s);
        }
        await observeUntil(get('sessions').flush(agent.session), AbortSignal.any([signal, AbortSignal.timeout(5000)]));
      } catch (error) {
        signal.throwIfAborted();
        warn('Desktop restart: could not restore preserved inbox', error);
      }
    }
    return restoredSeqsByAgent;
  }

  async function resumeChildren(agent, row, batchId) {
    const stop = new AbortController();
    const lifetime = AbortSignal.any([signal, stop.signal, AbortSignal.timeout(30_000)]);
    const supersedes = event => {
      if (event.type === 'turn/end') return event.data.reason?.kind === 'aborted';
      if (event.type === 'goal/change' || event.type === 'command/run') return true;
      const messages = event.type === 'agent/inbox/spliced' ? event.data.inserted : event.type === 'user/message' ? [event.data] : [];
      return messages?.some(m => m.source?.kind === 'user' || isForeignSource(m.source));
    };
    const off = on?.('session/event', (session, event) => {
      if (session === agent.session && supersedes(event)) stop.abort();
    }, { global: true });
    let cursor = agent.session.seq;
    function valid() {
      while (cursor < agent.session.seq) if (supersedes(agent.session.eventAt(cursor++))) stop.abort();
      return !lifetime.aborted && matching(agent, row);
    }
    try { return await sendContinuations(agent, row, batchId, lifetime, valid); }
    finally { off?.(); stop.abort(); }
  }

  async function sendContinuations(agent, row, batchId, lifetime, valid) {
    let resumed = 0;
    for (const child of row.children ?? []) {
      if (!valid()) break;
      const guard = AbortSignal.any([lifetime, AbortSignal.timeout(15_000)]);
      let observation;
      try {
        const live = get('agents').get(child.id);
        if (live && live.status !== 'idle') continue;
        const session = live?.session ?? get('sessions')?.get?.(child.id);
        if (!session) observation = await get('sessionQuery')?.observeSession(child.id, { projectionMode: 'none', signal: guard });
        const events = observation?.events;
        const exact = session ? interruptedChild(session.header, session.seq, i => session.eventAt(i), child, batchId)
          : Array.isArray(events) && interruptedChild(observation.header, events.length, i => events[i], child, batchId);
        if (!exact || guard.aborted || get('workspaceRegistry').archivedSessionIds.includes(child.id)
            || get('agents').get(child.id) !== live || !valid()) continue;
        // Native send verifies the immutable creation ancestry and capacity,
        // including when the original child has been unloaded by Desktop.
        const messageId = await get('subagents').sendMessage(agent, child.id, [{ type: 'text',
          text: '宿主维护中断了你的工作。请在原授权范围内从已有结果继续，先核对执行状态，避免重复操作。已完成、已取消或暂停的工作不要重做。' }], { signal: guard });
        if (messageId) resumed++;
      } catch (error) {
        signal.throwIfAborted();
        warn('Desktop restart: child continuation could not be confirmed', error);
      } finally { observation?.[Symbol.dispose]?.(); }
    }
    return resumed;
  }

  async function recover(checkpoint, { outcome, restarted = false } = {}) {
    if (!checkpoint) return;
    const restoredSeqsByAgent = await recoverPreservedInboxes(checkpoint, restarted);
    for (const saved of checkpoint.rows ?? []) {
      const row = { ...saved };
      const restoredSeqs = restoredSeqsByAgent.get(row.id);
      let agent, unavailable = false;
      try { agent = await resolve(row, { restarted, restoredSeqs }); }
      catch (error) {
        signal.throwIfAborted();
        unavailable = true;
        warn('Desktop restart: session unavailable for continuation', error);
      }
      if (agent) legacyChildren(agent.session, row);
      // Reserve once before delivery. Until the original session confirms
      // persistence, a crash, unload or rejected send remains visible for review.
      const claimed = await ledger.change(async (store, save) => {
        const live = store.checkpoint;
        if (live?.token !== checkpoint.token || !live.rows.some(item => item.messageId === row.messageId)) return false;
        live.rows = live.rows.filter(item => item.messageId !== row.messageId);
        if (!live.rows.length && !live.preservedInboxes?.length) delete store.checkpoint;
        const batch = store.batches[checkpoint.id];
        if (batch && (agent || unavailable)) {
          const result = batch.continuation ??= { persisted: 0, needsReview: 0 };
          result.needsReview++;
          if (row.children?.length) {
            const children = result.children ??= { expected: 0, resumed: 0, needsReview: 0 };
            children.expected += row.children.length;
            children.needsReview += row.children.length;
          }
          if (row.goal?.armed) (result.goals ??= { expected: 0, armed: 0 }).expected++;
        }
        await save();
        return true;
      }, signal);
      if (!claimed || !agent) continue;
      async function settled(persisted, armed = false, resumed = 0) {
        await ledger.change(async (store, save) => {
          const result = store.batches[checkpoint.id]?.continuation;
          if (!result) return;
          if (!row.goal?.armed || armed) result.needsReview--;
          if (armed) result.goals.armed++;
          if (persisted) result.persisted++;
          if (resumed && result.children) {
            result.children.resumed += resumed;
            result.children.needsReview -= resumed;
          }
          await save();
        }, signal);
      }
      try {
        const tasks = row.scheduled ? await observeUntil(schedules(get), AbortSignal.any([signal, AbortSignal.timeout(5000)])) : undefined;
        const scheduleSnapshot = agent.inbox.nextTurn.some(isScheduledDeliveryMessage) ? await scheduleDeliverySnapshot(get) : null;
        const options = { restarted, restoredSeqs };
        // A new receipt may have landed during the durable claim. Recheck
        // immediately before delivery and keep the replay baseline immutable.
        if (agent.status !== 'idle' && !restarted) {
          await readyForRecovery(agent, row, options, AbortSignal.any([signal, AbortSignal.timeout(5000)]));
        }
        signal.throwIfAborted();
        const stop = stoppedAtBoundary(agent, row, options) ? row : lateWake(agent, row, options);
        if (!stop || stop.open || !matching(agent, row)
            || (row.scheduled && (!tasks || !deliveryMatches(tasks, row, false)))) {
          await settled(false);
          continue;
        }
        restoreReports(agent, row, restarted);
        if (typeof agent.inbox?.remove === 'function') {
          // Drop stale claimed goal rounds so goal-round-driver does not reject
          // the resumed step; goals.resume() schedules a fresh round below.
          for (const pending of [...agent.inbox.nextTurn, ...agent.inbox.nextStep]) {
            if (pending?.source?.kind === 'goal') {
              try { agent.inbox.remove(pending.id); } catch { /* Best-effort cleanup. */ }
            }
          }
          // Move any passive displayNotice returned into nextTurn by returnClaims()
          // back into nextStep so Antigravity does not open an empty notice-only turn.
          for (const pending of [...agent.inbox.nextTurn]) {
            if (isPassiveInboxMessage(pending)) {
              try {
                agent.inbox.remove(pending.id);
                if (typeof agent.inject === 'function') agent.inject(freezeMessage(pending));
              } catch { /* Best-effort cleanup. */ }
            }
          }
        }
        let pendingTurns = [...(agent.inbox?.nextTurn ?? [])];
        const pendingSteps = [...(agent.inbox?.nextStep ?? [])];
        if (scheduleSnapshot !== null) {
          for (const m of pendingTurns) {
            if (isScheduledDeliveryMessage(m) && !isVerifiedScheduleDelivery(m, agent.id, scheduleSnapshot)) {
              try { agent.inbox?.remove?.(m.id); } catch { /* Best-effort cleanup. */ }
            }
          }
          pendingTurns = [...(agent.inbox?.nextTurn ?? [])];
        }
        const hasPendingOwnerTurn = pendingTurns.some(m => isDirectOwnerInput(m?.source) || isLocalCollaboration(m?.source));
        const hasPendingOwnerStep = pendingSteps.some(m => isDirectOwnerInput(m?.source) || isLocalCollaboration(m?.source));
        const hasPendingWakeTurn = hasPendingOwnerTurn || pendingTurns.some(isScheduledDeliveryMessage);
        const hasPendingReport = pendingSteps.some(m => isPendingReport(agent.session, m.source));
        const unstartedNoPrompt = row.mode === 'interrupt' && row.hadCommittedStep === false
          && !hasPendingWakeTurn && !hasPendingOwnerStep && !hasPendingReport && !row.hadSubagents && !row.hadJobs;
        let sent = false;
        if (unstartedNoPrompt) {
          if (!row.goal?.armed) {
            // Turn aborted before step/start and its sole unstarted prompt was
            // explicitly withdrawn by the user: do not send a contextless wrapper.
            await settled(false);
            continue;
          }
          // Auto-goal round aborted in pre-step: skip redundant wrapper turn and
          // rearm the paused/disarmed goal directly below so goal-round-driver
          // launches a clean fresh round.
        } else {
          const preStepOnly = row.mode === 'interrupt' && row.hadCommittedStep === false && hasPendingWakeTurn
            && typeof agent.inbox?.remove === 'function';
          if (preStepOnly) {
            // Turn aborted before step/start (same-process or after restart): wake
            // directly with the original unstarted turn queue in exact FIFO order
            // so no redundant wrapper turn runs.
            for (const m of pendingTurns) agent.inbox.remove(m.id);
            agent.followup(freezeMessage(pendingTurns[0]));
            for (const m of pendingTurns.slice(1)) {
              if (!appendQuietly(agent, 'next-turn', m)) agent.followup(freezeMessage(m));
            }
          } else {
            // Mid-task interruption: preserve any restored next-step steering so
            // followup(wrapper) claims [nextStep..., wrapper] in Step 1, while
            // keeping queued next-turn followups behind the continuation turn!
            const deferredTurns = row.mode === 'interrupt' && typeof agent.inbox?.remove === 'function' ? pendingTurns : [];
            for (const m of deferredTurns) agent.inbox.remove(m.id);
            const text = buildContinuationText(row, { outcome, restarted }) + (row.children?.length
              ? ' 系统会直接续接此次中断的可续子代理，请先核对实际进度，勿重复派单。' : '');
            agent.followup(freezeMessage({ id: row.messageId, role: 'user', source: { kind: SOURCE }, content: [{ type: 'text', text }] }));
            for (const m of deferredTurns) {
              if (!appendQuietly(agent, 'next-turn', m)) agent.followup(freezeMessage(m));
            }
          }
          sent = true;
        }
        let rearmed = false;
        if (stop.goal?.armed && typeof get('goals')?.get === 'function' && typeof get('goals')?.resume === 'function') {
          try {
            const liveGoal = get('goals').get(agent);
            if (liveGoal && liveGoal.id === stop.goal.id && liveGoal.revision === stop.goal.revision
                && liveGoal.roundsStarted < liveGoal.maxGoalRounds) {
              if (liveGoal.phase === 'paused' || (liveGoal.phase === 'active' && liveGoal.activation !== 'armed')) {
                get('goals').resume(agent, { id: liveGoal.id, revision: liveGoal.revision });
              }
              const actual = get('goals').get(agent);
              rearmed = actual?.id === liveGoal.id && actual.phase === 'active' && actual.activation === 'armed';
            }
          } catch (error) {
            warn('Desktop restart: could not rearm active goal', error);
          }
        }
        if (!sent && !rearmed) {
          await settled(false);
          continue;
        }
        const resumed = row.children?.length && !hasPendingOwnerTurn && !hasPendingOwnerStep
          ? await resumeChildren(agent, row, checkpoint.id) : 0;
        const flushed = await observeUntil(get('sessions').flush(agent.session), AbortSignal.any([signal, AbortSignal.timeout(5000)]));
        if (flushed === true) await settled(true, rearmed, resumed);
        else warn('Desktop restart: continuation persistence not confirmed');
      } catch (error) {
        signal.throwIfAborted();
        warn('Desktop restart: check continuation before retrying', error);
      }
    }
  }
  async function release(id, options) {
    const owner = shared.parking;
    if (owner && owner.id === id && owner.signal === signal) {
      const { token } = owner;
      delete shared.parking;
      if (!signal.aborted) {
        const { checkpoint } = await ledger.read();
        if (checkpoint?.token === token) await recover(checkpoint, options);
      }
      return;
    }
    if (!signal.aborted && (!owner || owner.signal.aborted)) {
      const { checkpoint } = await ledger.read();
      if (checkpoint?.id === id) await recover(checkpoint, options);
    }
  }
  return { eligible, eligibleForce, plan, park, parkAll, snapshotPreQuitInboxes, flushAll, stopped, recover, release };
}
