import { test } from 'node:test';
import assert from 'node:assert/strict';
import { teamAssignTool } from '../team-dispatch.js';
import { createTeamHub } from '../team-hub.js';
import { teamUpdateTool } from '../team-workflow.js';

const user = rpcId => ({ type: 'user/message', surfaceOp: 'append', data: { source: { kind: 'user', rpcId } } });
const work = { owner: 'writer', subject: 'Review', description: 'Check sample against original.' };
const child = path => ({ kind: 'child', path, mode: 'continuable', id: `id:${path}` });
const error = code => ({ isError: true, error: { info: { code } } });

// Exercise the real hub and callNative wrapper, with a detached native board
// and an instrumented policy pipeline. Each hook can model an external race.
function fixture() {
  const events = [user('one'), user('local-op:forwarded')];
  const session = { header: { id: 'root' }, get seq() { return events.length; }, eventAt: i => events[i] };
  const root = { id: 'root', session, inbox: { nextStep: [], nextTurn: [] } }, worker = { id: 'id:writer' };
  const members = [child('writer')], cards = [], calls = [];
  const pick = id => cards.find(t => t.id === id);
  const view = t => ({ ...structuredClone(t), ready: t.status === 'pending' && t.blockedBy.every(id => pick(id).status === 'completed') });
  const table = { get() { return this.data; }, put(id, data) { this.data = data; } };
  const exec = { agent: root, signal: new AbortController().signal, toolStep: { declares: entry => entry.visible } };
  const hooks = {};
  const ctx = {
    agents: new Map([[root.id, root], [worker.id, worker]]),
    subagents: { rootOf: () => root, listDescendants: async () => members },
    agentTeams: { isEnabled: () => true, listTasks: () => cards.map(view), getTask: (_, id) => view(pick(id)) },
    tools: {
      get: (name, agent) => agent === root && name !== hooks.missing ? { visible: name !== hooks.hidden } : undefined,
      async execute({ agent, signal, toolStep, calls: [call] }) {
        const args = JSON.parse(call.arguments);
        calls.push({ tool: call.name, ...args, sameScope: agent === root && signal === exec.signal && toolStep === exec.toolStep });
        const result = hooks.before?.(call.name, args) ?? { isError: false, value: native(call.name, args) };
        hooks.after?.(call.name, result);
        return { results: [{ callId: call.id, result }], additionalContexts: [] };
      },
    },
  };
  function native(name, a) {
    if (name === 'send_message') return { messageId: `message-${calls.length}` };
    if (name === 'subagent') { members.push(child(a.name)); return { kind: 'activation', name: a.name }; }
    let card = pick(a.task_id);
    if (name === 'team_task_create') {
      card = { id: `task-${cards.length+1}`, status: 'pending', revision: 1, subject: a.subject,
        description: a.description, writeScopes: a.write_scopes, blockedBy: a.blocked_by };
      cards.push(card);
    } else {
      if (name !== 'team_task_update' || a.expected_revision !== card.revision) throw new Error('Unexpected write');
      if (a.action === 'edit') card.description = a.description;
      else if (a.action === 'reopen') Object.assign(card, { status: 'pending', ownerId: undefined, ownerName: undefined });
      else if (a.action === 'reassign') Object.assign(card, { status: 'in_progress', ownerId: child(a.owner).id, ownerName: a.owner });
      else throw new Error('Unexpected action');
      card.revision++;
    }
    const { ownerName, ownerId, ...result } = view(card);
    return { ...result, owner: ownerName };
  }
  const tool = () => teamAssignTool(ctx, createTeamHub(ctx, table));
  return { events, ctx, exec, worker, calls, hooks, cards, members, table, tool, run: tool().execute,
    actions: () => calls.map(c => c.action ?? c.tool) };
}

test('one declared dispatch for parallel retries and a cold retry; no copied brief in the sidecar', async () => {
  const h = fixture(), args = { ...work, writeScopes: ['src'], priority: 'high' };
  const [a, b] = await Promise.all([h.run(args,h.exec), h.run({ ...args, create: true },h.exec)]);
  assert.deepEqual(a, { ok: true, task: 'task-1@2', owner: 'writer', notification: 'accepted', sourceSeq: 0, messageId: 'message-3' });
  assert.deepEqual(b, { ...a, replayed: true });
  assert.deepEqual(await h.tool().execute(args,h.exec), b);
  assert.deepEqual(h.actions(), ['team_task_create','reassign','send_message']);
  assert.ok(h.calls.every(c => c.sameScope));
  assert.deepEqual(h.cards[0].writeScopes, ['src']);
  assert.match(h.calls[2].message, /agent_read\(\{agent:'lead',seq:0\}\)/);
  assert.match(h.calls[2].message, /team_update\(\{action:'submit',task:'task-1@2',result:/);
  assert.ok(!JSON.stringify(h.table.data).includes(work.description));
});

test('explicit create starts only the missing specialist; a second card uses the existing member', async () => {
  const h = fixture(), args = { ...work, owner: 'fresh' };
  await assert.rejects(h.run(args,h.exec), /create:true/);
  const a = await h.run({ ...args, create: true },h.exec);
  assert.equal(a.notification, 'accepted');
  assert.equal(a.task, 'task-1@2');
  assert.match(h.calls[1].prompt, /task-1@2/);
  assert.equal(h.calls[1].provider, undefined);
  h.events.push(user('two'));
  await h.run({ ...args, create: true },h.exec);
  assert.deepEqual(h.actions(), ['team_task_create','subagent','reassign','team_task_create','reassign','send_message']);
});

test('unrelated steering never becomes a rework source or causes duplicate delivery after restart', async () => {
  const h = fixture();
  const first = await h.run(work,h.exec);
  h.events.push(user('unrelated'));
  const next = { task: first.task, message: 'Check the original again.' };
  const sent = await h.run(next,h.exec);
  assert.doesNotMatch(h.calls.at(-1).message, /seq:2/);
  assert.doesNotMatch(h.cards[0].description, /seq:2/);
  const meta = h.table.data.tasks['task-1'];
  assert.equal(meta.sourceSeq, 0);
  assert.deepEqual(meta.sourceSeqs, [0]);
  assert.equal(meta.latestSeq, undefined);
  assert.equal(meta.briefSeq, undefined);
  assert.equal(meta.dispatchedAt, h.events.length);
  h.events.push(user('unrelated again'));
  const same = await h.tool().execute({ ...next, task: sent.task },h.exec);
  assert.equal(same.replayed, true);
  assert.equal(h.calls.length, 5);
});

test('explicit root sources are chronological and unique, remain linked on the same card, and reject foreign input', async () => {
  const h = fixture();
  h.events.push(user('two'), user('three'), user('four'), user('unrelated'));
  const first = await h.run({ ...work, sourceSeqs: [2,0,2] },h.exec);
  assert.equal(first.sourceSeq, 0);
  assert.equal(h.table.data.tasks['task-1'].briefSeq, 2);
  assert.equal((await h.run({ ...work, sourceSeqs: [0,2] },h.exec)).replayed, true);
  const args = { task: first.task, message: 'Adjust details.', sourceSeq: 3, sourceSeqs: [4,2] };
  const change = await h.run(args,h.exec);
  const meta = h.table.data.tasks['task-1'];
  assert.equal(meta.sourceSeq, 0);
  assert.deepEqual(meta.sourceSeqs, [0,2,3,4]);
  assert.equal(meta.latestSeq, 4);
  assert.equal(meta.briefSeq, 4);
  assert.doesNotMatch(h.calls.at(-1).message, /seq:5/);
  assert.equal((await h.run({ ...args, sourceSeqs: [2,4] },h.exec)).replayed, true);
  for (const sourceSeqs of [[1,2],[],[6]]) {
    await assert.rejects(h.run({ task: change.task, message: 'Invalid', sourceSeqs },h.exec), { code: 'TEAM_INVALID_SOURCE' });
  }
  assert.equal(h.calls.length, 5);
  await h.run({ task: change.task, message: 'Check this version.' },h.exec);
  const later = h.table.data.tasks['task-1'];
  assert.deepEqual(later.sourceSeqs, meta.sourceSeqs);
  assert.equal(later.latestSeq, 4);
  assert.equal(later.briefSeq, undefined);
});

test('additional citations never create a second card after unknown creation, unknown notification or successful delivery', async () => {
  for (const fail of ['team_task_create','send_message',null]) {
    const h = fixture(), args = { ...work, sourceSeq: 0 };
    h.events.push(user('more evidence'));
    h.hooks.after = (name, result) => { if (name === fail) Object.assign(result,error('TEAM_OUTCOME_UNKNOWN')); };
    const first = await h.run(args,h.exec);
    h.hooks.after = null;
    const retry = await h.tool().execute({ ...args, sourceSeqs: [2] },h.exec);
    assert.equal(h.cards.length, 1, String(fail));
    assert.equal(retry.replayed, true);
    assert.equal(retry.task, first.task);
    assert.equal(retry.notification, first.notification);
    assert.equal(retry.code, first.code);
    assert.equal(h.calls.length, fail === 'team_task_create' ? 1 : 3);
    if (!fail) {
      assert.match(retry.next, /same card/);
      const linked = await h.run({ task: retry.task, message: 'Consider this correction.', sourceSeq: 2 },h.exec);
      assert.equal(linked.task, 'task-1@3');
      assert.deepEqual(h.table.data.tasks['task-1'].sourceSeqs, [0,2]);
      assert.equal(h.cards.length, 1);
    }
  }
});

test('legacy inferred latestSeq is not promoted; project fields survive without turning old checkpoints into instructions', async () => {
  const h = fixture();
  const first = await h.run(work,h.exec);
  assert.doesNotMatch(h.calls.at(-1).message, /team_overview/);
  h.events.push(user('other project'));
  const old = h.table.data.tasks['task-1'];
  delete old.sourceSeqs;
  delete old.dispatchedAt;
  const extras = { due: 'Monday', scope: { total: 10 }, baseline: { revision: 1 }, checkpoint: 'Old next step', reworks: 2 };
  Object.assign(old, extras, { latestSeq: 2 });
  h.table.data.reminders.project = { context: [{ text: 'Project decision' }] };
  const change = await h.run({ task: first.task, message: 'Compare the new version.' },h.exec);
  const updated = h.table.data.tasks['task-1'];
  for (const k of Object.keys(extras)) assert.deepEqual(updated[k], extras[k]);
  assert.equal(updated.latestSeq, undefined);
  assert.deepEqual(updated.sourceSeqs, [0]);
  assert.match(h.calls.at(-1).message, /team_overview/);
  assert.doesNotMatch(h.calls.at(-1).message, /Old next step|seq:2|Project decision/);
  delete h.table.data.tasks['task-1'];
  await assert.rejects(h.run({ task: change.task, message: 'Check.' },h.exec), { code: 'TEAM_INVALID_SOURCE' });
  assert.equal((await h.run({ task: change.task, message: 'Check.', sourceSeq: 0 },h.exec)).sourceSeq, 0);
});

test('unrelated input during an edit allows explicit same-card continuation without appending twice', async () => {
  const h = fixture(), message = 'Check before delivery.';
  await h.run(work,h.exec);
  h.hooks.after = () => h.exec.agent.inbox.nextStep.push(user('steer').data);
  const stopped = await h.run({ task: 'task-1@2', message },h.exec);
  assert.equal(stopped.code, 'TEAM_REQUEST_CHANGED');
  assert.equal(stopped.notification, 'not_sent');
  assert.match(stopped.next, /affects this task/);
  h.hooks.after = null;
  h.exec.agent.inbox.nextStep.length = 0;
  h.events.push(user('steer'));
  assert.equal((await h.run({ task: 'task-1', message },h.exec)).replayed, true);
  const args = { task: stopped.task, message };
  const [sent, replay] = await Promise.all([h.run(args,h.exec), h.run(args,h.exec)]);
  assert.equal(sent.task, stopped.task);
  assert.equal(sent.notification, 'accepted');
  assert.equal(replay.replayed, true);
  assert.deepEqual(h.actions().slice(3), ['edit','send_message']);
  assert.deepEqual(h.table.data.tasks['task-1'].sourceSeqs, [0]);
});

test('only explicit new links distinguish otherwise identical messages; unknown receipt still blocks retries', async () => {
  const h = fixture(), message = 'Check the linked requests.';
  await h.run(work,h.exec);
  const first = await h.run({ task: 'task-1@2', message },h.exec);
  h.events.push(user('new instruction'), user('other project'));
  h.hooks.before = name => name === 'send_message' ? error('TEAM_OUTCOME_UNKNOWN') : undefined;
  const change = await h.run({ task: first.task, message, sourceSeq: 2 },h.exec);
  assert.equal(change.notification, 'unknown');
  assert.equal(change.task, 'task-1@4');
  const retry = await h.tool().execute({ task: change.task, message, sourceSeq: 3 },h.exec);
  assert.equal(retry.replayed, true);
  assert.equal(retry.notification, 'unknown');
  assert.deepEqual(h.table.data.tasks['task-1'].sourceSeqs, [0,2]);
  assert.equal(h.calls.length, 7);
});

test('plan links are not delivery: the same correction reaches the owner once, even with later out-of-order sources', async () => {
  const h = fixture(), message = '按最新修改';
  const update = teamUpdateTool(h.ctx, createTeamHub(h.ctx,h.table)).execute;
  await h.run(work,h.exec);
  const first = await h.run({ task: 'task-1@2', message },h.exec);
  h.events.push(user('earlier detail'), user('correction'));
  assert.equal((await update({ task: first.task, action: 'plan', sourceSeqs: [3] },h.exec)).ok, true);
  const args = { task: first.task, message, sourceSeq: 3 };
  const [sent,retry] = await Promise.all([h.run(args,h.exec), h.run(args,h.exec)]);
  assert.equal(sent.task, 'task-1@4');
  assert.equal(sent.notification, 'accepted');
  assert.notEqual(sent.messageId, first.messageId);
  assert.equal(retry.replayed, true);
  assert.match(h.calls.at(-1).message, /Related seq: 3\./);
  assert.equal((await update({ task: sent.task, action: 'plan', sourceSeqs: [2] },h.exec)).ok, true);
  const run = h.tool().execute;
  for (const seq of [0,3]) assert.equal((await run({ task: sent.task, message, sourceSeq: seq },h.exec)).replayed, true);
  const revised = await run({ task: sent.task, message, sourceSeqs: [3,2] },h.exec);
  assert.equal(revised.task, 'task-1@5');
  assert.equal(revised.notification, 'accepted');
  assert.equal(revised.sentRefs, undefined);
  for (const seq of [0,2,3]) assert.equal((await run({ task: revised.task, message, sourceSeq: seq },h.exec)).replayed, true);
  Object.assign(h.cards[0], { revision: 6, status: 'completed' });
  assert.equal((await run({ task: 'task-1@6', message, sourceSeq: 2 },h.exec)).replayed, true);
  assert.equal(h.table.data.tasks['task-1'].latestSeq, 3);
  assert.deepEqual(h.table.data.tasks['task-1'].sourceSeqs, [0,2,3]);
  assert.deepEqual(h.actions().slice(5), ['edit','send_message','edit','send_message']);
});

test('a blocked card retains additional planning sources on release without repeating its creation', async () => {
  const h = fixture(), args = { ...work, sourceSeq: 0, blockedBy: ['task-1'] };
  h.events.push(user('plan details'));
  await h.run(work,h.exec);
  const pending = await h.run(args,h.exec);
  assert.equal(pending.notification, 'blocked');
  Object.assign(h.table.data.tasks['task-2'], { sourceSeqs: [0,2], latestSeq: 2 });
  h.cards[0].status = 'completed';
  assert.equal((await h.run(args,h.exec)).notification, 'accepted');
  assert.deepEqual(h.table.data.tasks['task-2'].sourceSeqs, [0,2]);
  assert.equal(h.table.data.tasks['task-2'].latestSeq, 2);
  assert.match(h.calls.at(-1).message, /Related seq: 2\./);
  assert.equal(h.cards.length, 2);
});

test('pre-upgrade delivery keyed to an unrelated turn still deduplicates after the next card revision', async () => {
  const h = fixture(), message = 'Check the details.';
  await h.run(work,h.exec);
  h.events.push(user('aside'));
  const old = await h.run({ task: 'task-1', message },h.exec);
  const state = h.table.data, key = Object.keys(state.operations).find(k => k.startsWith('0:'));
  state.operations[`2:${key.slice(2)}`] = state.operations[key];
  delete state.operations[key];
  delete state.tasks['task-1'].sourceSeqs;
  state.tasks['task-1'].latestSeq = 2;
  assert.equal((await h.run({ task: old.task, message },h.exec)).replayed, true);
  const other = await h.run({ task: old.task, message: 'Correct the heading.' },h.exec);
  assert.equal((await h.run({ task: other.task, message },h.exec)).replayed, true);
  assert.equal(h.calls.length, 7);
});

test('follow-ups preserve original and new source, rework reopens and resets evidence; latest native owner wins', async () => {
  const h = fixture();
  await h.run({ ...work, priority: 'high' },h.exec);
  h.events.push(user('two'));
  const args = { task: 'task-1@2', message: 'Add blue.', sourceSeq: 2 };
  const b = await h.run(args,h.exec);
  assert.equal(b.task, 'task-1@3');
  assert.match(h.calls.at(-1).message, /seq:2.*Add blue.*\nOriginal request: .*seq:0/);
  assert.equal((await h.run({ ...args, task: 'task-1' },h.exec)).replayed, true);
  const meta = h.table.data.tasks['task-1'];
  Object.assign(meta, { revision: 4, phase: 'delivered', deliveredAt: 7, result: 'draft', next: 'old', resumePhase: 'review',
    submittedAt: 2, acceptedAt: 5, delivery: 'draft', evidence: 'old' });
  Object.assign(h.cards[0], { revision: 4, status: 'completed' });
  await assert.rejects(h.run({ task: 'task-1@3', message: 'Fix.' },h.exec), /STALE_REVISION/);
  await assert.rejects(h.run({ task: 'task-1@4', owner: 'other', message: 'Fix.' },h.exec), /current named/);
  h.events.push(user('three'));
  const c = await h.run({ task: 'task-1@4', message: 'Fix.', sourceSeq: 3 },h.exec);
  assert.equal(c.task, 'task-1@7');
  assert.deepEqual(h.actions().slice(3), ['edit','send_message','reopen','edit','reassign','send_message']);
  assert.deepEqual(h.table.data.tasks['task-1'], { owner: 'writer', sourceSeq: 0, sourceSeqs: [0,2,3], latestSeq: 3, briefSeq: 3,
    priority: 'high', phase: 'working', revision: 7, dispatchedAt: 4, reworks: 1, previousDelivery: { revision: 4, line: 'draft', seq: 7 } });
  assert.equal(Object.keys(h.table.data.operations).length, 3);
  h.members.push(child('review/check'));
  Object.assign(h.cards[0], { revision: 8, ownerName: 'review/check', ownerId: 'id:review/check' });
  const d = await h.run({ task: 'task-1@8', message: 'Confirm.' },h.exec);
  assert.equal(d.previousOwner, 'writer');
  assert.equal(h.calls.at(-1).agent, 'review/check');
});

test('same wording only starts another cycle on an explicit new completion after confirmed delivery', async () => {
  const h = fixture(), message = '请再核一遍';
  await h.run(work,h.exec);
  const first = await h.run({ task: 'task-1@2', message },h.exec);
  assert.equal(first.task, 'task-1@3');
  assert.equal((await h.run({ task: first.task, message },h.exec)).replayed, true);
  Object.assign(h.cards[0], { revision: 4, status: 'completed' });
  for (const task of ['task-1', 'task-1@2', 'task-1@3']) {
    assert.equal((await h.run({ task, message },h.exec)).replayed, true);
  }
  const args = { task: 'task-1@4', message };
  h.hooks.before = () => error('APPROVAL_REJECTED');
  assert.equal((await h.run(args,h.exec)).notification, 'not_sent');
  assert.equal((await h.run({ task: 'task-1', message },h.exec)).messageId, first.messageId);
  h.hooks.before = null;
  const [again, duplicate] = await Promise.all([h.run(args,h.exec), h.run(args,h.exec)]);
  assert.equal(again.task, 'task-1@7');
  assert.equal(again.notification, 'accepted');
  assert.deepEqual(duplicate, { ...again, replayed: true });
  assert.deepEqual(h.actions().slice(5), ['reopen','reopen','edit','reassign','send_message']);
  h.cards[0].revision++;
  assert.equal((await h.run({ task: 'task-1@8', message },h.exec)).replayed, true);
});

test('new completion does not turn unknown delivery into permission for same-message rework', async () => {
  const h = fixture(), message = '请再核一遍';
  await h.run(work,h.exec);
  h.hooks.before = name => name === 'send_message' ? error('TEAM_OUTCOME_UNKNOWN') : undefined;
  assert.equal((await h.run({ task: 'task-1@2', message },h.exec)).notification, 'unknown');
  Object.assign(h.cards[0], { revision: 4, status: 'completed' });
  const retry = await h.tool().execute({ task: 'task-1@4', message },h.exec);
  assert.equal(retry.notification, 'unknown');
  assert.equal(retry.replayed, true);
  assert.equal(h.calls.length, 5);
});

test('blocked new card registers only once, then concurrent retries assign only once after dependencies clear', async () => {
  const h = fixture();
  await h.run(work,h.exec);
  const args = { ...work, blockedBy: ['task-1'], owner: 'fresh', create: true };
  assert.equal((await h.run(args,h.exec)).notification, 'blocked');
  assert.equal((await h.run(args,h.exec)).replayed, true);
  assert.deepEqual(h.actions().slice(3), ['team_task_create']);
  assert.equal(h.table.data.tasks['task-2'].phase, 'working');
  h.cards[0].status = 'completed';
  const [a,b] = await Promise.all([h.run(args,h.exec), h.run(args,h.exec)]);
  assert.equal(a.task, 'task-2@2');
  assert.equal(a.notification, 'accepted');
  assert.equal(b.replayed, true);
  assert.deepEqual(h.actions().slice(4), ['subagent','reassign']);
});

test('late blocked replays do not wake a paused, cancelled or waiting owner; resume leaves priority intact', async () => {
  const h = fixture(), args = { ...work, blockedBy: ['task-1'] };
  await h.run(work,h.exec);
  const blocked = await h.run(args,h.exec);
  h.cards[0].status = 'completed';
  for (const phase of ['paused','cancelled','waiting']) {
    h.table.data.tasks['task-2'].phase = phase;
    assert.equal((await h.run(args,h.exec)).notification, 'blocked');
  }
  assert.equal(h.calls.length, 4);
  Object.assign(h.table.data.tasks['task-2'], { phase: 'working', priority: 'low' });
  assert.equal((await h.run(args,h.exec)).notification, 'accepted');
  assert.equal(h.table.data.tasks['task-2'].priority, 'low');
  await assert.rejects(h.run({ task: blocked.task, message: 'Fix' },h.exec), /STALE_REVISION/);
});

test('new user input in the lane or during native writes stops old notifications, explicit follow-up works', async () => {
  const h = fixture();
  const queued = h.run(work,h.exec);
  h.events.push(user('two'));
  assert.equal((await queued).code, 'TEAM_REQUEST_CHANGED');
  assert.equal(h.calls.length, 0);
  h.hooks.after = name => { if (name === 'team_task_update') h.events.push(user('three')); };
  const stale = await h.run(work,h.exec);
  assert.equal(stale.code, 'TEAM_REQUEST_CHANGED');
  assert.equal(stale.notification, 'not_sent');
  h.hooks.after = null;
  const accepted = await h.run({ task: stale.task, message: 'Use latest instructions', sourceSeq: 3 },h.exec);
  assert.equal(accepted.notification, 'accepted');
  assert.equal(h.table.data.tasks['task-1'].latestSeq, 3);
  assert.deepEqual(h.actions(), ['team_task_create','reassign','edit','send_message']);
});

test('steering is checked before creating a card; queued input and non-owner notices do not interrupt', async () => {
  const h = fixture(), inbox = h.exec.agent.inbox;
  inbox.nextStep.push(user('steer').data);
  assert.equal((await h.run(work,h.exec)).code, 'TEAM_REQUEST_CHANGED');
  assert.equal(h.table.data, undefined);
  inbox.nextTurn.push(inbox.nextStep.shift());
  inbox.nextStep.push(user('local-op:forward').data, { source: { kind: 'agent-message' } });
  assert.equal((await h.run(work,h.exec)).notification, 'accepted');
  assert.deepEqual(h.actions(), ['team_task_create','reassign','send_message']);
});

test('steering between native calls halts remaining writes, returning the last confirmed revision', async () => {
  for (const step of ['team_task_create','edit','reassign','subagent']) {
    const h = fixture();
    if (step === 'edit') await h.run(work,h.exec);
    h.hooks.after = () => {
      if (h.actions().at(-1) === step) h.exec.agent.inbox.nextStep.push(user('steer').data);
    };
    const args = step === 'edit' ? { task: 'task-1@2', message: 'Fix.' }
      : step === 'subagent' ? { ...work, owner: 'new', create: true } : work;
    const result = await h.run(args,h.exec);
    assert.equal(result.code, 'TEAM_REQUEST_CHANGED', step);
    assert.equal(result.notification, step === 'subagent' ? 'accepted' : 'not_sent');
    assert.equal(result.task, `task-1@${h.cards[0].revision}`);
    assert.match(result.next, /latest user message/);
    assert.equal(h.actions().at(-1), step);
  }
});

test('only explicit resume lifts pause, cancel or wait, even after an unrelated native edit', async () => {
  for (const action of ['pause','cancel','wait']) {
    const h = fixture(), update = teamUpdateTool(h.ctx, createTeamHub(h.ctx,h.table)).execute;
    const first = await h.run(work,h.exec);
    const hold = await update({ task: first.task, action, result: 'Need confirmation.' },h.exec);
    assert.equal(hold.ok, true);
    for (const rev of [2,3]) {
      h.cards[0].revision = rev;
      const result = await h.run({ task: `task-1@${rev}`, message: 'More work.' },h.exec);
      assert.equal(result.code, 'TEAM_RESUME_REQUIRED');
      assert.match(result.next, /team_update\(\{action:'resume'/);
      assert.equal(h.table.data.tasks['task-1'].phase, hold.phase);
    }
    assert.equal(h.calls.length, 3);
    assert.equal((await update({ task: 'task-1@3', action: 'resume' },h.exec)).ok, true);
    assert.equal((await h.run({ task: 'task-1@3', message: 'More work.' },h.exec)).notification, 'accepted');
    assert.deepEqual(h.actions().slice(3), ['edit','send_message']);
  }
});

test('failed rework does not leave new instructions on a completed card or lose the previous specialist', async () => {
  for (const fail of ['reopen','edit','steer']) {
    const h = fixture();
    await h.run(work,h.exec);
    Object.assign(h.cards[0], { status: 'completed', revision: 3 });
    Object.assign(h.table.data.tasks['task-1'], { phase: 'review', revision: 3, result: 'Previous' });
    h.hooks.before = (_, args) => args.action === fail ? error('APPROVAL_REJECTED') : undefined;
    h.hooks.after = () => { if (fail === 'steer') h.exec.agent.inbox.nextStep.push(user('steer').data); };
    const args = { task: 'task-1@3', message: 'New requirements' };
    const result = await h.run(args,h.exec);
    assert.equal(h.cards[0].description, work.description);
    assert.equal(result.notification, 'not_sent');
    if (fail === 'reopen') {
      assert.equal(h.cards[0].status, 'completed');
      assert.equal(h.table.data.tasks['task-1'].phase, 'review');
      assert.deepEqual(h.actions().slice(3), ['reopen']);
    } else {
      assert.equal(h.cards[0].status, 'pending');
      assert.equal(result.task, 'task-1@4');
      assert.equal(result.stage, 'reopened');
      assert.match(result.next, /Edit unconfirmed/);
      assert.equal(h.table.data.tasks['task-1'].owner, 'writer');
      assert.equal(h.table.data.tasks['task-1'].result, undefined);
      h.exec.agent.inbox.nextStep.length = 0;
      assert.equal((await h.tool().execute(args,h.exec)).replayed, true);
      assert.deepEqual(h.actions().slice(3), fail === 'steer' ? ['reopen'] : ['reopen','edit']);
    }
  }
});

test('disabled board, child caller, foreign input, non-continuable owner and missing declarations cannot dispatch', async () => {
  const h = fixture();
  h.ctx.agentTeams.isEnabled = () => false;
  await assert.rejects(h.run(work,h.exec), /TEAM_DISABLED/);
  h.ctx.agentTeams.isEnabled = () => true;
  await assert.rejects(h.run(work,{ ...h.exec, agent: h.worker }), /LEAD_REQUIRED/);
  await assert.rejects(h.run({ ...work, sourceSeq: 1 },h.exec), { code: 'TEAM_INVALID_SOURCE' });
  h.members.push({ ...child('external'), mode: 'external' });
  await assert.rejects(h.run({ ...work, owner: 'external', create: true },h.exec), /continuable/);
  assert.match((await h.run(work,{ ...h.exec, parent: {} })).next, /native/);
  h.hooks.hidden = 'send_message';
  assert.equal((await h.run(work,h.exec)).code, 'UNKNOWN_TOOL');
  h.hooks.hidden = null;
  h.hooks.missing = 'team_task_update';
  assert.equal((await h.run(work,h.exec)).code, 'UNKNOWN_TOOL');
  assert.equal(h.calls.length, 0);
  h.hooks.missing = null;
  assert.equal((await h.run(work,h.exec)).notification, 'accepted');
});

test('unknown or denied receipt cannot trigger a second send, including after restart', async () => {
  for (const code of ['APPROVAL_REJECTED','TEAM_OUTCOME_UNKNOWN',null]) {
    const h = fixture();
    h.hooks.before = name => name === 'send_message' ? code ? error(code) : { isError: false, value: {} } : undefined;
    const a = await h.run(work,h.exec);
    assert.equal(a.notification, code === 'APPROVAL_REJECTED' ? 'not_sent' : 'unknown');
    assert.equal(a.ok, false);
    assert.match(a.next, /Do not resend/);
    assert.equal((await h.tool().execute(work,h.exec)).replayed, true);
    assert.equal(h.calls.length, 3);
  }
});

test('explicit follow-up to a blocked card replaces the old request; a stale retry cannot revive it', async () => {
  const h = fixture(), args = { ...work, blockedBy: ['task-1'], sourceSeq: 0 };
  await h.run(work,h.exec);
  const blocked = await h.run(args,h.exec);
  h.events.push(user('two'));
  h.cards[0].status = 'completed';
  const old = await h.run(args,h.exec);
  assert.equal(old.code, 'TEAM_REQUEST_CHANGED');
  assert.match(old.next, /task,message/);
  const active = await h.run({ task: blocked.task, message: 'Check new sections.' },h.exec);
  assert.equal(active.task, 'task-2@3');
  assert.equal((await h.run(args,h.exec)).code, 'TEAM_TASK_STALE_REVISION');
  assert.deepEqual(h.actions().slice(4), ['edit','reassign','send_message']);
});

test('initial policy denial has no side effects, so later authorized dispatch still works', async () => {
  const h = fixture();
  h.hooks.before = () => error('APPROVAL_REJECTED');
  const first = await h.run(work,h.exec);
  assert.equal(first.notification, 'not_sent');
  assert.equal(first.code, 'APPROVAL_REJECTED');
  assert.equal(h.cards.length, 0);
  h.hooks.before = null;
  assert.equal((await h.run(work,h.exec)).notification, 'accepted');
  assert.equal(h.cards.length, 1);
});

test('stale native edit may be retried on the new version, never overwriting a concurrent change', async () => {
  const h = fixture();
  await h.run(work,h.exec);
  h.hooks.before = name => {
    if (name !== 'team_task_update') return;
    Object.assign(h.cards[0], { description: 'External change', revision: 3 });
    return error('TEAM_TASK_STALE_REVISION');
  };
  const args = { task: 'task-1', message: 'New request' };
  assert.equal((await h.run(args,h.exec)).notification, 'not_sent');
  h.hooks.before = null;
  assert.equal((await h.run({ ...args, task: 'task-1@3' },h.exec)).task, 'task-1@4');
  assert.match(h.cards[0].description, /^External change.*\n\nFollow-up: New request/);
  h.hooks.after = () => h.cards[0].revision++;
  assert.equal((await h.run({ task: 'task-1', message: 'Another edit' },h.exec)).code, 'TEAM_TASK_STALE_REVISION');
  assert.deepEqual(h.actions().slice(3), ['edit','edit','send_message','edit']);
});

test('spawn acceptance is distinct from late assignment failure; the activation is never repeated', async () => {
  const h = fixture();
  h.hooks.before = name => name === 'team_task_update' ? error('APPROVAL_REJECTED') : undefined;
  const args = { ...work, owner: 'new', create: true };
  const a = await h.run(args,h.exec);
  assert.equal(a.task, 'task-1@1');
  assert.equal(a.notification, 'accepted');
  assert.equal(a.ok, false);
  assert.equal((await h.run(args,h.exec)).replayed, true);
  assert.deepEqual(h.actions(), ['team_task_create','subagent','reassign']);
});

test('native edit during final receipt write returns both refs, keeps delivery evidence and never resends', async () => {
  const h = fixture(), put = h.table.put;
  h.table.put = function(id, state) {
    put.call(this, id, state);
    if (Object.values(state.operations).some(r => r.notification === 'accepted')) h.cards[0].revision++;
  };
  const result = await h.run(work,h.exec);
  assert.equal(result.ok, false);
  assert.equal(result.code, 'TEAM_TASK_STALE_REVISION');
  assert.equal(result.task, 'task-1@2');
  assert.equal(result.current, 'task-1@3');
  assert.equal(result.notification, 'accepted');
  assert.equal(result.messageId, 'message-3');
  assert.deepEqual(await h.tool().execute(work,h.exec), { ...result, replayed: true });
  assert.equal(h.calls.length, 3);
});

test('receipt write failure after acceptance leaves a durable unknown, not permission to retry', async () => {
  const h = fixture();
  const put = h.table.put;
  h.hooks.after = name => { if (name === 'send_message') h.table.put = () => { throw new Error('disk'); }; };
  await assert.rejects(h.run(work,h.exec), /disk/);
  h.table.put = put;
  assert.equal((await h.tool().execute(work,h.exec)).notification, 'unknown');
  assert.equal(h.calls.length, 3);
});
