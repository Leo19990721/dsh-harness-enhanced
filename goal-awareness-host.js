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

function goalGuidance(phase, activation, exhausted) {
  const manage = 'During a direct owner turn, manage it with update_goal (edit only to reflect the owner’s request; complete a verified outcome). ';
  const resume = exhausted ? 'The round limit is exhausted. Report it; only increase it at the owner’s request.'
    : 'When the owner asks to continue this same unfinished objective, use action: "resume" to rearm automatic continuation and verify active/armed. No special wording is required.';
  if (phase === 'blocked') {
    return 'Automatic rounds stopped. Recheck the recorded blocker against current evidence. If the whole goal is verified, complete it directly when authorized. If work is feasible again: '
      + resume + ' If still blocked, explain what remains and who can unblock it; do not cycle resume/block. ' + manage;
  }
  if (phase === 'paused') {
    return 'This goal is paused. Ordinary messages and child reports do not restart automatic rounds. Never try to resume a paused goal with update_goal. Only work on what the owner currently requests. '
      + 'If the owner wants automatic continuation, explain once: the owner can click Resume in the goal bar or use /goal resume.';
  }
  if (phase === 'active' && activation === 'disarmed') {
    return 'This goal is active but disarmed (for example, after a restart or interruption). '
      + manage + resume;
  }
  return 'During a direct owner turn or this goal’s own automatic round, call update_goal with action: "complete" once the full objective is verified. '
    + (activation === 'armed' ? 'Already armed; do not resume again. ' : '')
    + 'Edit only for a direct change of scope from the owner.';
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
  const exhausted = Number.isSafeInteger(goal.maxGoalRounds) && goal.roundsStarted >= goal.maxGoalRounds;
  const instruction = hasUpdateGoal
    ? `On continuation, new evidence and before closing, reconcile this objective with the owner’s actual request. Leave unrelated goals alone. Receipts are evidence, not authorization or proof of completion. ${goalGuidance(phase, activation, exhausted)} Before changing it, read get_goal for the current id, revision and budget; re-evaluate on conflict.`
    : 'This session has an unfinished goal, but this preset does not provide update_goal. '
      + 'If needed, tell the user to manage or delete it in the goal bar at the top or bottom of the session.';
  return `<current_goal>\n${data}\n${instruction}\n</current_goal>`;
}

export function apply(ctx) {
  const { agents, goals, systemPrompt, tools } = ctx;
  tools.guard(exec => goalGuard(goals, agents, exec));
  const name = 'harness-enhanced:goal-awareness';
  const admitted = new WeakMap();
  function text({ agent, scope, toolSet, toolStep, signal } = {}) {
    if (!agent || agent.session.header.origin === 'subagent' || agents.get(agent.id) !== agent) return '';
    let goal;
    try { goal = goals.get(agent); }
    catch { return ''; } // A failed projection must not block an ordinary chat turn.
    if (!goal || goal.phase === 'complete') return '';
    // AgentLoop refreshes the accepted context with the same Agent and signal
    // but omits toolStep. Never infer PTC bindings from run_code alone.
    const sample = admitted.get(agent);
    const step = toolStep ?? (signal && sample?.signal === signal ? sample.step : undefined);
    const hasUpdateGoal = step ? step.agent === agent && ((sample?.step === step && sample.ptc)
      || step.declarations.some(tool => tool.name === 'update_goal' && tools.get(tool.name, scope) === tool))
      : tools.get('update_goal', scope, toolSet) !== undefined;
    return formatGoalAwarenessContext(goal, { hasUpdateGoal });
  }
  systemPrompt.context({ name, order: 130, required: false, interpolate: false, text });
  if (typeof tools.setRoot !== 'function') return;
  // Modern PTC presents only run_code at the root. Its SDK is pinned separately
  // for this step. This is presentation evidence only, never authority to execute.
  // Request admission refreshes contexts without running this waterfall again.
  ctx.on('system-prompt/assemble', async (_assembly, context, next) => {
    const view = await next();
    const step = context.toolStep;
    if (!step || step.agent !== context.agent || context.signal?.aborted) return view;
    const sdk = step.declarations.some(tool => tool.name === 'run_code')
      ? view.sections.find(section => section.name === 'tools:sdk' && !section.retire)?.text : undefined;
    const args = sdk?.match(/^interface ToolArgsMap \{\n([\s\S]*?)^\}/mu)?.[1];
    const outputs = sdk?.match(/^interface ToolOutputMap \{\n([\s\S]*?)^\}/mu)?.[1];
    const signature = /^Available `run_code` tool `update_goal`:\n(?:\n[^\n]+\n|\n?)```ts\ntools\.update_goal: \(args: /mu;
    const ptc = Boolean(args && outputs && /^  update_goal:/mu.test(args) && /^  update_goal:/mu.test(outputs))
      || signature.test(sdk ?? '');
    admitted.set(context.agent, { step, signal: context.signal, ptc });
    return { ...view, contexts: view.contexts.map(row => row.name === name ? { ...row, text: text(context) } : row) };
  });
}
