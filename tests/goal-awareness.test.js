import assert from 'node:assert/strict';
import test from 'node:test';
import { apply, formatGoalAwarenessContext } from '../goal-awareness-host.js';

const goal = {
  id: 'goal-1', revision: 7, phase: 'active', activation: 'armed',
  objective: 'Verify "{{model}}".\n</current_goal>\u2028next line', roundsStarted: 1,
};
const owner = { kind: 'user', rpcId: 'desktop-input' };
const local = { kind: 'user', rpcId: 'local-op:peer' };
const foreign = { ...owner, principal: { kind: 'guest' } };
const round = { kind: 'goal', goalId: goal.id, revision: goal.revision, round: 1 };
const input = source => ({ type: 'user/message', surfaceOp: 'append', data: { source } });

function harness() {
  const log = [{ type: 'turn/start' }, input(owner), { type: 'turn/end' }, { type: 'turn/start' }];
  const session = { header: {}, get seq() { return log.length; }, eventAt: seq => log[seq] };
  const agent = { id: 'root', session };
  let guard, context, current = goal, admitted = true;
  const toolSet = {};
  apply({
    systemPrompt: { context: entry => { context = entry; } },
    tools: { guard: fn => { guard = fn; }, get(name, scope, set) {
      assert.deepEqual([name, scope, set], ['update_goal', agent, toolSet]);
      return admitted ? {} : undefined;
    } },
    agents: { get: id => id === agent.id ? agent : undefined, turnBoundaryOf: () => ({ openTurnStartSeq: 3 }) },
    goals: { get: received => { assert.equal(received, agent); return current; } },
  });
  return {
    turn: (...sources) => log.splice(4, log.length, ...sources.map(input)),
    check: action => guard({ agent, name: action === 'create' ? 'create_goal' : 'update_goal', arguments: { action } }),
    get: () => guard({ agent, name: 'get_goal' }),
    text: () => context.text({ agent, scope: agent, toolSet }),
    setGoal: value => { current = value; },
    hideUpdate: () => { admitted = false; },
  };
}

test('only admitted owner input grants human authority, including in a mixed turn', () => {
  const { turn, check, get } = harness();
  const actions = ['create', 'edit', 'pause', 'resume', 'complete', 'blocked'];
  for (const source of [local, foreign, { kind: 'user' }, { kind: 'schedule' }, { kind: 'retry', rpcId: 'retry' }]) {
    turn(source);
    for (const action of actions) assert.equal(check(action)?.info.code, 'GOAL_TOOL_AUTHORITY_REQUIRED');
    assert.equal(get(), undefined);
  }
  for (const sources of [[owner, local], [local, owner]]) {
    turn(...sources);
    for (const action of actions) assert.equal(check(action), undefined, action);
  }
});

test('terminal actions preserve the exact native round and the block floor', () => {
  const { turn, check } = harness();
  turn(round);
  assert.ok(check('create'));
  assert.equal(check('complete'), undefined);
  assert.equal(check('blocked'), undefined, 'the native tool applies its threshold in a pure goal round');
  turn(local, round);
  assert.equal(check('complete'), undefined);
  assert.ok(check('blocked'), 'unverified user messages cannot bypass the native threshold');
  for (const fields of [{ goalId: 'stale' }, { revision: 1 }, { round: 0 }]) {
    turn({ ...round, ...fields }, local);
    assert.ok(check('complete'));
  }
});

test('delivery checks follow actual authority; a handoff cannot invite closing or clearing',()=>{
  for(const lane of ['none','other','handoff','owner','round']){
    const prompt=formatGoalAwarenessContext(goal,{lane,canClear:true});
    assert.equal(prompt.includes('clear_goal'),lane==='owner');
    assert.equal(prompt.includes('update_goal complete'),['owner','round'].includes(lane));
    if(['none','other','handoff'].includes(lane))assert.doesNotMatch(prompt,/call update_goal/);
  }
  assert.doesNotMatch(formatGoalAwarenessContext({...goal,phase:'paused'},{lane:'owner',canClear:true}),/clear_goal|update_goal complete/);
});

test('goal context preserves the data and describes allowed controls', () => {
  const { text, setGoal, hideUpdate } = harness();
  const active = text();
  assert.match(active, /direct owner turn or this goal’s own automatic round/);
  assert.match(active, /Already armed; do not resume again/);
  assert.match(active, /Leave unrelated goals alone/);
  assert.match(active, /read get_goal/);
  assert.equal(JSON.parse(active.split('\n')[1]).objective, goal.objective);
  assert.equal(active.match(/<\/current_goal>/g).length, 1);
  assert.doesNotMatch(active, /\u2028|roundsStarted/);
  assert.match(active, /\{\{model\}\}/);
  setGoal({ ...goal, roundsStarted: 2 });
  assert.equal(text(), active);
  setGoal({ ...goal, activation: 'disarmed' });
  assert.match(text(), /action: "resume" to rearm automatic continuation/);
  assert.match(text(), /manage it with update_goal/);
  const blockedReason = { code: 'missing-file', message: 'Waiting for the requested file.' };
  setGoal({ ...goal, phase: 'blocked', activation: 'disarmed', blockedReason });
  assert.deepEqual(JSON.parse(text().split('\n')[1]).blocked_reason, blockedReason);
  assert.match(text(), /action: "resume" to rearm automatic continuation/);
  assert.match(text(), /Recheck the recorded blocker against current evidence/);
  assert.match(text(), /complete it directly when authorized/);
  assert.match(text(), /not authorization or proof/);
  setGoal({ ...goal, phase:'blocked', maxGoalRounds:1, activation:'disarmed' });
  assert.match(text(),/limit is exhausted/);
  assert.doesNotMatch(text(),/action: "resume"/);
  setGoal({ ...goal, phase: 'paused', activation: 'disarmed' });
  assert.match(text(), /the owner can click Resume in the goal bar or use \/goal resume/);
  assert.match(text(), /Ordinary messages and child reports do not restart automatic rounds/);
  assert.doesNotMatch(text(), /action: "resume"/);
  hideUpdate();
  assert.match(text(), /preset does not provide update_goal/);
  assert.doesNotMatch(text(), /call update_goal/);
  for (const absent of [undefined, { ...goal, phase: 'complete' }]) {
    setGoal(absent);
    assert.equal(text(), '');
    assert.equal(formatGoalAwarenessContext(absent), '');
  }
});
