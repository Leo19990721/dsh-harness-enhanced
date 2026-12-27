import { setImmediate as checkpoint } from 'node:timers/promises';

export const REPORT_SOURCE = 'plugin:harness-enhanced';
const REMOTE_REASONS = new Map([
  ['approval/request', 'approval_pending'],
  ['user-questions/request', 'question_pending'],
]);

export function* ownEventsBackwards(session) {
  // Session.seq is the next append position, unlike SessionQuery.cursor.
  for (let seq = session.seq - 1; seq >= session.inheritedEventCount; seq--) yield session.eventAt(seq);
}

export function isScheduleChangeNotice(message) {
  return message?.source?.kind === 'schedule'
    && Array.isArray(message.content)
    && message.content.length === 1
    && message.content[0]?.type === 'text'
    && typeof message.content[0].text === 'string'
    && message.content[0].text.startsWith('[SCHEDULE CHANGE]\n');
}

export function isPassiveInboxMessage(message) {
  return isScheduleChangeNotice(message) || message?.source?.kind === 'working-directory';
}

const hasActiveInbox = queue => Array.isArray(queue) && queue.some(message => !isPassiveInboxMessage(message));

// inject() alone cannot start an idle child. A hot install keeps its inbox;
// Desktop teardown, in contrast, can clear an unclaimed job result.
function heldChildNotice(agent) {
  return agent.status === 'idle' && agent.session.header.origin === 'subagent'
    && !hasActiveInbox(agent.inbox.nextTurn) && agent.inbox.nextStep?.length > 0
    && agent.inbox.nextStep.every(m => isPassiveInboxMessage(m) || (m.source?.kind === 'tool-jobs'
      && m.source.form === 'notice' && m.source.principal === undefined))
    && agent.inbox.nextStep.some(m => m.source?.kind === 'tool-jobs');
}

export function isReportTurn(session) {
  let receipt = false;
  for (const event of ownEventsBackwards(session)) {
    if (event.type === 'turn/end') return false;
    if (event.type === 'turn/start') return receipt;
    if (event.type === 'user/message' && event.data.source.kind === REPORT_SOURCE) receipt = true;
  }
  return false;
}

// Native stop can keep the inbox. A wake that can execute again changes the
// Agent to running synchronously (or is held by native maintenance).
export function stoppedWithInbox(session) {
  for (const event of ownEventsBackwards(session)) {
    if (event.type === 'turn/start') return false;
    if (event.type === 'turn/end') {
      const { reason } = event.data;
      return reason?.kind === 'aborted' && ['user', 'parent', 'disposed', 'hook'].includes(reason.reason?.kind);
    }
  }
  return false;
}

function* ancestry(agent, get) {
  const seen = new Set();
  let header = agent.session.header;
  for (;;) {
    if (seen.has(header.id)) return;
    seen.add(header.id);
    yield header;
    if (header.origin !== 'subagent' || !header.parentSession) return;
    const id = header.parentSession;
    header = get('agents').get(id)?.session.header ?? get('sessions')?.get(id)?.header;
    if (!header) { yield { id, unknown: true }; return; }
  }
}

export function rootOf(agent, get) {
  if (agent.session.header.origin === 'subagent' && typeof get('subagents')?.rootOf === 'function') {
    return get('subagents').rootOf(agent).id;
  }
  for (const header of ancestry(agent, get)) {
    if (!header.unknown && header.origin !== 'subagent') return header.id;
  }
  throw new Error('Cannot identify the original root session');
}

// An abort ends observation, not the underlying native operation.
export async function observeUntil(promise, signal) {
  const abort = Promise.withResolvers();
  const stop = () => abort.reject(signal.reason);
  signal.addEventListener('abort', stop, { once: true });
  if (signal.aborted) stop();
  try { return await Promise.race([promise, abort.promise]); }
  finally { signal.removeEventListener('abort', stop); }
}

function questionBlocker(projections, session) {
  if (!projections) return;
  try {
    const read = projections.getProjections ?? projections.snapshot;
    const state = read.call(projections, session, ['userQuestions']);
    // Stopped units publish their last accepted prefix, not current state. A
    // transition can even throw undefined, so check the error's presence.
    if (state.meta?.userQuestions?.error || Object.hasOwn(state, 'error')) return 'question_check_failed';
    if (state.values.userQuestions?.active.some(q => q.state === 'continued')) return 'question_continued';
  } catch { return 'question_check_failed'; }
}

export function upgradeActivity(get, on, warn) {
  let revision = 0;
  const pulse = () => { revision++; };
  const agents = () => get('agents').list();
  const confirmations = new WeakMap();
  const trees = new WeakMap();
  const external = new Map();
  let activeHolds;
  let gate;
  const paused = new Map();
  const runningRoot = agent => agent.session.header.origin === undefined && agent.status === 'running';
  function releaseSteps(id = gate?.id) {
    if (!gate || gate.id !== id) return;
    const window = gate;
    gate = undefined;
    for (const held of paused.values()) held.resume();
    window.off();
    pulse();
  }

  function beforeSelection(window, { agent, signal }) {
    if (gate !== window || !window.targets.has(agent) || signal.aborted) return;
    // The loop may have claimed steering between step/end and selection. Never
    // park the first step, an in-flight tool or a second reader for this agent.
    if (paused.has(agent)) return;
    for (const event of ownEventsBackwards(agent.session)) {
      if (!window.restart && event.type === 'agent/inbox/spliced') continue;
      if (event.type !== 'step/end') return;
      // Restart may end the turn. A splice after step/end can be an input
      // already claimed by preStep, absent from both visible queues.
      const { promise, resolve } = Promise.withResolvers();
      paused.set(agent, { seq: agent.session.seq, signal, resume: resolve });
      pulse();
      return observeUntil(promise, signal).finally(() => { paused.delete(agent); pulse(); });
    }
  }

  // Never replace the shared service. Keep the traced Cordis receiver and
  // intercept only reads by the AgentLoop fiber, not by plugins/tools.
  function loopRead(key, method, invoke) {
    return (ctx, name, _error, next) => {
      const service = next();
      if (name !== key || !service || !ctx.fiber?.provisions || ![...ctx.fiber.provisions].some(row => row.name === 'agentLoop')) return service;
      return new Proxy(service, {
        get(target, prop) {
          const value = Reflect.get(target, prop, target);
          if (typeof value !== 'function') return value;
          if (prop !== method) return value.bind(target);
          return input => invoke(ctx, input, value.bind(target));
        },
      });
    };
  }

  function useCapturedStep(loop, { agent, signal, toolStep }, captured) {
    // The loop keeps its original step in a local variable until execute().
    // Pair the exact capture used by assemble (including PTC's pinned SDK)
    // with that batch only. Agent ownership survives the upgrader's own HMR.
    const off = agent.ctx.on('internal/get', loopRead('tools', 'execute', (ctx, batch, execute) => {
      if (batch.toolStep !== toolStep) return execute(batch);
      if (ctx !== loop || batch.agent !== agent || batch.signal !== signal) throw new Error('Resumed tool step owner changed');
      return execute({ ...batch, toolStep: captured });
    }));
    const stop = agent.ctx.on('session/event', (session, event) => {
      if (session === agent.session && (event.type === 'step/end' || event.type === 'turn/end')) {
        off(); stop();
      }
    }, { global: true });
  }

  function watchSelections(window) {
    // The asynchronous executor resolves before assembly. Registry hosts
    // instead synchronously capture, then await assembly before agent/pre-step.
    // Without a supported boundary there is no hold: wait for natural idle.
    const tools = get('tools');
    if (typeof tools?.resolve === 'function') {
      return on('internal/get', loopRead('tools', 'resolve', async (_ctx, input, resolve) => {
        await beforeSelection(window, input);
        input.signal.throwIfAborted();
        return resolve(input);
      }));
    }
    if (typeof tools?.getAll !== 'function' || typeof tools.execute !== 'function') return;
    return on('internal/get', loopRead('systemPrompt', 'assemble', async (ctx, input, assemble) => {
      const { agent, toolStep, signal } = input;
      const ToolStep = toolStep?.constructor;
      if (!agent || !signal || toolStep?.agent !== agent || typeof ToolStep?.capture !== 'function'
        || typeof agent.ctx?.on !== 'function' || typeof ctx.get('tools')?.execute !== 'function') return assemble(input);
      const hold = beforeSelection(window, input);
      if (!hold) return assemble(input);
      await hold;
      signal.throwIfAborted();
      // Capture again only after a hold, before any prompt provider runs.
      // Do not change the registry, the original step, or the native guards.
      const captured = ToolStep.capture(ctx.tools, agent);
      useCapturedStep(ctx, input, captured);
      return assemble({ ...input, toolStep: captured });
    }));
  }

  function coordinate(batch, blockers, restart = false) {
    const roster = agents();
    // The queue tool has returned by step/end. Its caller can yield exactly
    // like another root for installation, without ending its turn or goal.
    // A true restart still requires the initiating session to finish.
    const targets = new Set(roster.filter(agent => runningRoot(agent) && (!restart || agent.id !== batch.rootId)));
    // During a hot install only the dependent root must keep draining child
    // work or jobs. Unknown ownership and process exit need a clear roster.
    for (const { reason, sessionId, agentId } of blockers) {
      if (!sessionId && !agentId) return releaseSteps(batch.id);
      const owner = get('agents').get(sessionId ?? agentId);
      if (!owner) return releaseSteps(batch.id);
      if (reason === 'agent_busy' || reason === 'inbox_next_turn' || reason === 'inbox_next_step') {
        if (runningRoot(owner) && (!restart || owner.id !== batch.rootId)) continue;
        if (owner.session.header.origin !== 'subagent') return releaseSteps(batch.id);
      }
      if (restart) return releaseSteps(batch.id);
      let root;
      try { root = rootOf(owner, get); }
      catch { return releaseSteps(batch.id); }
      targets.delete(get('agents').get(root));
    }
    if (!targets.size || (restart && (!safeRoster(roster) || [...targets].some(agent => !restart.eligible(agent))
      || [...paused].some(([agent, held]) => !targets.has(agent) || held.signal.aborted || agent.session.seq !== held.seq)))) {
      return releaseSteps(batch.id);
    }
    if (gate) {
      gate.targets = targets;
      for (const [agent, held] of paused) if (!targets.has(agent)) held.resume();
      return;
    }
    const window = { id: batch.id, targets, restart };
    window.off = watchSelections(window);
    if (window.off) gate = window;
  }

  on('agent/status', ({ status }) => { if (status === 'running') pulse(); }, { global: true });
  on('schedule/changed', pulse, { global: true });
  const managementActive = new Set();
  const managementUnknown = new Set();
  on('plugin-manager/operation', ({ id, phase }) => {
    if (phase === 'settled') {
      managementActive.delete(id);
      managementUnknown.delete(id);
    } else if (phase === 'unknown') {
      managementActive.delete(id);
      managementUnknown.add(id);
    } else {
      managementUnknown.delete(id);
      managementActive.add(id);
    }
    pulse();
  }, { global: true });
  get('sessionProjections')?.onChanged?.((_session, key, value) => {
    if (key === 'userQuestions' && value.active.some(question => question.state === 'continued')) pulse();
  });
  for (const name of ['agent/inbox/inserted', 'agent/inbox/discarded', 'agent/created', 'agent/disposed', 'workspace/session-archived', 'workspace/session-unarchiving']) {
    on(name, pulse, { global: true });
  }
  on('subagent/start', ({ local, runId, parentSessionId, id }) => {
    pulse();
    if (local !== false) return;
    // parentSessionId names the durable creator, not necessarily the tree
    // root. Resolve while the creator is resident, and pin this run only.
    // A backend's external id is not a local Agent identity.
    let owner;
    try {
      const creator = get('agents').get(parentSessionId);
      if (creator) owner = get('agents').get(rootOf(creator, get));
    } catch { /* An unknown owner blocks installation, but no root may be frozen. */ }
    external.set(runId, { runId, id, owner });
  }, { global: true });
  on('subagent/end', ({ runId }) => { external.delete(runId); pulse(); }, { global: true });
  for (const event of REMOTE_REASONS.keys()) {
    on(event, (_request, next) => { pulse(); return next(); }, { global: true });
  }
  const observedJobs = new Map();
  get('jobs')?.events?.subscribe?.({ owners: 'all' }, ({ type, job }) => {
    if (type === 'registered' || type === 'stopping') {
      observedJobs.set(job.id, { id: job.id, owner: job.owner, status: job.status });
      pulse();
    } else if (type === 'settled' || type === 'removed') observedJobs.delete(job.id);
  });

  function collectLiveJobs(roster = agents()) {
    const jobs = get('jobs');
    const liveJobs = new Map(observedJobs);
    const unowned = new Set();
    if (typeof jobs?.list === 'function') {
      for (const job of jobs.list(undefined)) {
        if (job.status === 'running' || job.status === 'stopping') {
          if (job.owner === undefined) unowned.add(job.id);
          liveJobs.set(job.id, { id: job.id, status: job.status, owner: job.owner });
        }
      }
      for (const agent of roster) {
        for (const job of jobs.list(agent.id)) {
          if (job.status === 'running' || job.status === 'stopping') {
            const owner = job.owner !== undefined ? job.owner : (unowned.has(job.id) ? undefined : agent.id);
            liveJobs.set(job.id, { id: job.id, status: job.status, owner });
          }
        }
      }
    }
    return [...liveJobs.values()];
  }

  function hasBlockingInbox(agent) {
    const { nextTurn, nextStep } = agent.inbox;
    const activeTurn = hasActiveInbox(nextTurn);
    const activeStep = hasActiveInbox(nextStep);
    if (!activeTurn && !activeStep) return { nextTurn: false, nextStep: false };
    const stopped = agent.status === 'idle' && stoppedWithInbox(agent.session);
    return { nextTurn: !stopped && activeTurn, nextStep: !stopped && activeStep };
  }

  function scan(roster, held, { force = false } = {}) {
    const rows = [];
    const add = (reason, sessionId, agentId) => rows.push({ reason, ...(sessionId && { sessionId }), ...(agentId && { agentId }) });
    const archived = new Set(get('workspaceRegistry')?.archivedSessionIds);
    const projections = get('sessionProjections');
    for (const agent of roster) {
      const waiting = paused.has(agent);
      if (!waiting && agent.status !== 'idle') add('agent_busy', agent.id);
      const parked = archived.size && [...ancestry(agent, get)].some(header => archived.has(header.id));
      if (!parked) {
        const inbox = hasBlockingInbox(agent);
        if (!waiting && inbox.nextTurn) add('inbox_next_turn', agent.id);
        if (!waiting && inbox.nextStep && !(force && heldChildNotice(agent))) add('inbox_next_step', agent.id);
        const reason = questionBlocker(projections, agent.session);
        if (reason && !(force && reason === 'question_continued')) add(reason, agent.id);
      }
      if (typeof agent.runMaintenance !== 'function') add('agent_maintenance_unavailable', agent.id);
      if (agent.status === 'idle' && !held?.has(agent)) {
        const state = confirmations.get(agent)?.state;
        if (state === 'pending') add('agent_maintenance', agent.id);
        if (state === 'failed') add('agent_idle_check_failed', agent.id);
      }
      const tree = trees.get(agent)?.state;
      if (tree === 'pending') add('subagent_work', agent.id);
      if (tree === 'failed') add('subagent_check_failed', agent.id);
    }
    for (const { owner } of external.values()) add('subagent_work', roster.includes(owner) ? owner.id : undefined);
    for (const job of collectLiveJobs(roster)) add(`job_${job.status}`, job.owner);
    for (const event of get('typertGateway')?.getPendingRemoteEvents?.() ?? []) {
      const reason = REMOTE_REASONS.get(event.event);
      if (reason) add(reason, undefined, typeof event.agentId === 'string' ? event.agentId : undefined);
    }
    return rows;
  }

  function observe(probes, agent, check) {
    if (probes.get(agent)?.state === 'pending') return;
    const record = { state: 'pending' };
    probes.set(agent, record);
    void Promise.resolve().then(check).then(
      joined => { record.state = 'idle'; if (joined === true) pulse(); },
      () => { record.state = 'failed'; },
    );
  }

  async function sample(signal, options) {
    const roster = agents();
    const subagents = get('subagents');
    const epoch = revision;
    for (const agent of roster) {
      if (agent.status === 'idle' && typeof agent.whenIdle === 'function') observe(confirmations, agent, () => agent.whenIdle());
      if (agent.session.header.origin !== 'subagent' && typeof subagents?.waitForTreeWork === 'function') {
        observe(trees, agent, () => subagents.waitForTreeWork(agent));
      }
    }
    // Native tree probes join live work, including unpublished starts. Do not
    // await ongoing work; one checkpoint distinguishes it from an idle probe.
    await checkpoint(undefined, { signal });
    const latest = agents();
    return { roster: latest, active: scan(latest, undefined, options), ticket: epoch === revision && latest.every(agent => roster.includes(agent)) ? revision : undefined };
  }

  async function claim(ticket, lifetime, operation, options) {
    if (ticket !== revision) return;
    const release = new AbortController();
    const maintenance = AbortSignal.any([lifetime, release.signal]);
    const held = new Set(), holds = new Set();

    function reserve(agent) {
      if (maintenance.aborted || agent.status !== 'idle' || typeof agent.runMaintenance !== 'function') return false;
      let done;
      try {
        done = agent.runMaintenance(async owner => {
          held.add(agent);
          try {
            const stop = AbortSignal.any([owner, maintenance]);
            if (!stop.aborted) await new Promise(resolve => stop.addEventListener('abort', resolve, { once: true }));
          } finally { held.delete(agent); }
        });
      } catch {
        return false; // Native work won the maintenance phase.
      }
      holds.add(done);
      void done.then(() => holds.delete(done), error => {
        holds.delete(done);
        warn('safe idle upgrade: Agent maintenance failed', error);
      });
      return held.has(agent);
    }

    function releaseMaintenance() {
      if (activeHolds === held) activeHolds = undefined;
      release.abort();
    }

    try {
      return await operation({
        releaseMaintenance,
        async admit(signal, deadline, action) {
          // Join known work after persisting intent, before our own holds can
          // make the native subagent tree probe wait on us.
          const current = await sample(signal, options);
          if (signal.aborted || current.ticket !== ticket || current.active.length) return;
          // A parked continuation already owns its running phase; native
          // runMaintenance is exclusively for agents between turns.
          for (const agent of current.roster) if (!paused.has(agent) && !reserve(agent)) return;
          const latest = agents();
          const blockers = scan(latest, held, options);
          if (maintenance.aborted || signal.aborted || Date.now() >= deadline || ticket !== revision
            || latest.length !== current.roster.length || latest.some(agent => !held.has(agent) && !paused.has(agent)) || blockers.length) return;
          // No await after the final check. Only this roster is held: an
          // earlier HMR transaction may create an Agent and await its turn.
          activeHolds = held;
          let native;
          try { native = Promise.resolve(action()); }
          catch (error) { native = Promise.reject(error); }
          void native.then(releaseMaintenance, releaseMaintenance);
          return { native };
        },
      });
    } finally {
      releaseMaintenance();
      await Promise.allSettled(holds);
    }
  }

  // A parked step, archived inbox or a manually stopped session with pending
  // input is safe for an install; in conservative restart mode we also require
  // no running terminals or non-passive unstopped inboxes.
  function safeRoster(roster, { force = false } = {}) {
    if (activeHolds || managementActive.size || (!force && managementUnknown.size)) return false;
    const projections = get('sessionProjections');
    if (force) {
      return roster.every(agent => agent.status === 'idle' && !hasBlockingInbox(agent).nextTurn && !hasBlockingInbox(agent).nextStep);
    }
    const terminals = get('terminalController');
    return typeof get('jobs')?.list === 'function' && typeof terminals?.list === 'function'
      && typeof get('typertGateway')?.getPendingRemoteEvents === 'function'
      && typeof get('subagents')?.waitForTreeWork === 'function' && typeof (projections?.getProjections ?? projections?.snapshot) === 'function'
      && roster.every(agent => {
        const inbox = hasBlockingInbox(agent);
        return !inbox.nextTurn && !inbox.nextStep
          && !terminals.list(agent.id).some(terminal => terminal.state === 'running')
          && !questionBlocker(projections, agent.session);
      });
  }
  function restartSteps(ticket, { force = false } = {}) {
    if (ticket === undefined || ticket !== revision || (gate && !gate.restart)) return;
    const roster = agents();
    if (!safeRoster(roster, { force }) || scan(roster, undefined, { force }).length) return;
    for (const agent of roster) {
      const held = paused.get(agent);
      if (held ? !gate?.targets.has(agent) || held.signal.aborted || agent.session.seq !== held.seq
        : agent.status !== 'idle' || confirmations.get(agent)?.state !== 'idle') return;
    }
    return [...paused.keys()];
  }
  const restartIdle = (ticket, options) => !gate && !paused.size && restartSteps(ticket, options)?.length === 0;
  return {
    sample, claim, coordinate, releaseSteps, restartSteps, restartIdle,
    pendingChildNotice: () => agents().some(a => heldChildNotice(a) && !stoppedWithInbox(a.session)),
    externalRuns: () => [...external.values()],
    liveJobs: () => collectLiveJobs(),
    active: () => scan(agents(), activeHolds),
  };
}

export const safeCode = value => typeof value === 'string' && /^[a-z\d_-]{1,80}$/i.test(value) ? value : undefined;
