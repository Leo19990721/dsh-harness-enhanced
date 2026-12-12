import { isDirectOwnerInput } from './turn-source.js';

export const name = 'harness-enhanced-goal-awareness';
export const inject = ['systemPrompt', 'tools', 'goals', 'agents'];

const GOAL_AUTHORITY_DENIAL = {
  reason: 'Goal changes require the owner’s own request. Only the current automatic goal round also allows complete or blocked.',
  info: { name: 'HarnessError', code: 'GOAL_TOOL_AUTHORITY_REQUIRED' },
};

function goalGuard(goals, agents, { agent, name, arguments: args }) {
  const create = name === 'create_goal';
  if (!create && name !== 'update_goal') return;
  const action = args?.action;
  const terminal = action === 'complete' || action === 'blocked';
  if (!create && !terminal && action !== 'edit' && action !== 'pause' && action !== 'resume') return;
  if (!agent || agent.session.header.origin === 'subagent') return GOAL_AUTHORITY_DENIAL;

  const { session } = agent;
  const { openTurnStartSeq } = agents.turnBoundaryOf(session);
  if (openTurnStartSeq === null) return GOAL_AUTHORITY_DENIAL;
  let goal;
  let matchingRound = false;
  let otherUser = false;
  for (let seq = session.seq - 1; seq > openTurnStartSeq; seq--) {
    const event = session.eventAt(seq);
    if (event.type !== 'user/message') continue;
    const { source } = event.data;
    if (source.kind === 'user') {
      if (event.surfaceOp === 'append' && isDirectOwnerInput(source)) return;
      otherUser = true;
    } else if (terminal && source.kind === 'goal') {
      goal ??= goals.get(agent);
      matchingRound ||= goal !== undefined && source.goalId === goal.id
        && source.revision === goal.revision && source.round === goal.roundsStarted;
    }
  }
  if (!matchingRound) return GOAL_AUTHORITY_DENIAL;
  // Native checks the round floor only when it classifies the call as a goal-round
  // call. An unverified `user` in a mixed round would select its human branch.
  if (action === 'blocked' && otherUser) return {
    ...GOAL_AUTHORITY_DENIAL,
    reason: 'Wait for a goal round without unverified user input before marking the goal blocked, or have the owner act directly.',
  };
}

function goalGuidance(phase, activation) {
  const remove = 'If the goal is outdated or unrelated, tell the owner they can delete it from the goal bar.';
  const complete = 'During a direct owner turn, once the objective is achieved and verified, call update_goal with action: "complete". ';
  const resume = 'Call update_goal with action: "resume" only when the owner explicitly asks to restore automatic continuation. ';
  if (phase === 'blocked') {
    return 'This goal is blocked and no longer continues automatically. ' + complete + resume + remove;
  }
  if (phase === 'paused') {
    return 'This goal is paused. ' + complete
      + 'To resume, the owner can click Resume in the goal bar or use /goal resume. ' + remove;
  }
  if (phase === 'active' && activation === 'disarmed') {
    return 'This goal is active but not armed for automatic continuation (for example, after a restart or interruption). '
      + complete + resume + remove;
  }
  return 'This goal is in progress. During a direct owner turn or this goal’s own automatic round, '
    + 'once the objective is achieved and verified, call update_goal with action: "complete".';
}

export function formatGoalAwarenessContext(goal, { hasUpdateGoal = true } = {}) {
  if (!goal || goal.phase === 'complete') return '';

  const { id, revision, phase, activation, objective, blockedReason } = goal;
  // Omit roundsStarted so merely admitting another round does not change the snapshot.
  const snapshot = { id, revision, phase };
  if (typeof activation === 'string') snapshot.activation = activation;
  snapshot.objective = objective;
  if (phase === 'blocked' && blockedReason?.message) {
    snapshot.blocked_reason = { code: blockedReason.code, message: blockedReason.message };
  }

  // Keep the JSON on one line, and never let data introduce a raw prompt tag.
  const data = JSON.stringify(snapshot)
    .replaceAll('<', '\\u003c')
    .replaceAll('\u2028', '\\u2028')
    .replaceAll('\u2029', '\\u2029');
  const instruction = hasUpdateGoal
    ? `${goalGuidance(phase, activation)} For update_goal, use the id above as goal_id and the revision as shown.`
    : 'This session has an unfinished goal, but this preset does not provide update_goal. '
      + 'If needed, tell the user to manage or delete it in the goal bar at the top or bottom of the session.';
  return `<current_goal>\n${data}\n${instruction}\n</current_goal>`;
}

export function apply(ctx) {
  const { agents, goals, systemPrompt, tools } = ctx;
  tools.guard(exec => goalGuard(goals, agents, exec));
  systemPrompt.context({
    name: 'harness-enhanced:goal-awareness',
    order: 130,
    required: false,
    interpolate: false,
    text: ({ agent, scope, toolSet } = {}) => {
      if (!agent || agent.session.header.origin === 'subagent' || agents.get(agent.id) !== agent) return '';
      let goal;
      try {
        goal = goals.get(agent);
      } catch {
        // A failed native goal projection must not block the ordinary chat turn.
        return '';
      }
      if (!goal || goal.phase === 'complete') return '';
      const hasUpdateGoal = tools.get('update_goal', scope, toolSet) !== undefined;
      return formatGoalAwarenessContext(goal, { hasUpdateGoal });
    },
  });
}
