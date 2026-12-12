import { setImmediate as checkpoint, setTimeout as delay } from 'node:timers/promises';

export const REPORT_SOURCE = 'plugin:harness-enhanced';
const REMOTE_REASONS = new Map([
  ['approval/request', 'approval_pending'],
  ['user-questions/request', 'question_pending'],
]);

function* ownEventsBackwards(session) {
  // Session.seq is the next append position, unlike SessionQuery.cursor.
  for (let seq = session.seq - 1; seq >= session.inheritedEventCount; seq--) yield session.eventAt(seq);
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

// A flushed enqueue can still be removed or stopped before a model replies.
// Match the exact admitted message to its own terminal event, even after HMR.
export function completedReport(session, id) {
  let end;
  for (const event of ownEventsBackwards(session)) {
    if (event.type === 'turn/end') end = event.data;
    if (event.type === 'turn/start') end = undefined;
    if (event.type === 'user/message' && event.data.id === id && event.data.source.kind === REPORT_SOURCE) {
      return end?.reason.kind === 'completed';
    }
    if (event.type === 'agent/inbox/spliced' && event.data.inserted.some(message => message.id === id)) return false;
  }
  return false;
}

export function hasReport(session, id) {
  for (const event of ownEventsBackwards(session)) {
    if (event.type === 'user/message' && event.data.id === id) return true;
    if (event.type === 'agent/inbox/spliced' && event.data.inserted.some(message => message.id === id)) return true;
  }
  return false;
}

// Native stop can keep the inbox. A wake that can execute again changes the
// Agent to running synchronously (or is held by native maintenance).
function stoppedWithInbox(session) {
  for (const event of ownEventsBackwards(session)) {
    if (event.type === 'turn/start') return false;
    if (event.type === 'turn/end') {
      const { reason } = event.data;
      return reason.kind === 'aborted' && ['user', 'parent', 'disposed'].includes(reason.reason.kind);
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
  const peer = (agent, rootId) => agent.id !== rootId && agent.session.header.origin === undefined && agent.status === 'running';
  function releaseSteps(id = gate?.id) {
    if (!gate || gate.id !== id) return;
    const window = gate;
    gate = undefined;
    window.done.resolve();
    window.off();
    pulse();
  }

  async function beforeSelection(window, { agent, signal }) {
    if (gate !== window || !window.targets.has(agent) || signal.aborted) return;
    // The loop may have claimed steering between step/end and selection. Never
    // park the first step, an in-flight tool or a second reader for this agent.
    if (paused.has(agent)) return;
    for (const event of ownEventsBackwards(agent.session)) {
      if (!window.restart && event.type === 'agent/inbox/spliced') continue;
      if (event.type !== 'step/end') return;
      // Restart may end the turn. A splice after step/end can be an input
      // already claimed by preStep, absent from both visible queues.
      paused.set(agent, { seq: agent.session.seq, signal });
      pulse();
      try { await observeUntil(window.done.promise, signal); }
      finally { paused.delete(agent); pulse(); }
      return;
    }
  }

  function watchSelections(window) {
    // agent/pre-step is too late: both the declarations and the executable
    // registrations have already been captured. Use Cordis's read waterfall
    // only on the loop's own tools reference; never replace the shared service.
    return on('internal/get', (ctx, key, _error, next) => {
      const tools = next();
      if (key !== 'tools' || !ctx.fiber?.provisions || ![...ctx.fiber.provisions].some(row => row.name === 'agentLoop')) return tools;
      return new Proxy(tools, {
        get(target, prop) {
          const value = Reflect.get(target, prop, target);
          if (typeof value !== 'function') return value;
          // Preserve Cordis's traced receiver for native and PTC dispatch.
          if (prop !== 'resolve') return value.bind(target);
          return async input => {
            await beforeSelection(window, input);
            input.signal.throwIfAborted();
            return value.call(target, input);
          };
        },
      });
    });
  }

  function coordinate(batch, blockers, restart = false) {
    // Child completion, approvals and jobs may need a root to make progress.
    // Do not freeze other tasks while waiting for one of those dependencies.
    const ready = blockers.every(({ reason, sessionId }) => {
      if (reason !== 'agent_busy' && reason !== 'inbox_next_turn' && reason !== 'inbox_next_step') return false;
      const agent = get('agents').get(sessionId);
      return agent && peer(agent, batch.rootId);
    });
    if (!ready) return releaseSteps(batch.id);
    const roster = agents();
    const targets = new Set(roster.filter(agent => peer(agent, batch.rootId)));
    if (!targets.size || (restart && (!safeRoster(roster) || [...targets].some(agent => !restart.eligible(agent))
      || [...paused].some(([agent, held]) => !targets.has(agent) || held.signal.aborted || agent.session.seq !== held.seq)))) {
      return releaseSteps(batch.id);
    }
    if (gate) { gate.targets = targets; return; }
    const window = { id: batch.id, targets, restart, done: Promise.withResolvers() };
    window.off = watchSelections(window);
    gate = window;
  }

  on('agent/status', ({ status }) => { if (status === 'running') pulse(); }, { global: true });
  on('schedule/changed', pulse, { global: true });
  const management = new Set();
  on('plugin-manager/operation', ({ id, phase }) => {
    if (phase === 'settled') management.delete(id);
    else management.add(id);
    pulse();
  }, { global: true });
  get('sessionProjections')?.onChanged?.((_session, key, value) => {
    if (key === 'userQuestions' && value.active.some(question => question.state === 'continued')) pulse();
  });
  for (const name of ['agent/inbox/inserted', 'agent/created', 'agent/disposed', 'workspace/session-archived', 'workspace/session-unarchiving']) {
    on(name, pulse, { global: true });
  }
  on('subagent/start', ({ local, runId, parentSessionId, id }) => {
    pulse();
    if (local === false) external.set(runId, { parentSessionId, id });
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

  function scan(roster, held) {
    const rows = [];
    const add = (reason, sessionId, agentId) => rows.push({ reason, ...(sessionId && { sessionId }), ...(agentId && { agentId }) });
    const archived = new Set(get('workspaceRegistry')?.archivedSessionIds);
    const projections = get('sessionProjections');
    for (const agent of roster) {
      const waiting = paused.has(agent);
      if (!waiting && agent.status !== 'idle') add('agent_busy', agent.id);
      const parked = archived.size && [...ancestry(agent, get)].some(header => archived.has(header.id));
      if (!parked) {
        const { nextTurn, nextStep } = agent.inbox;
        const stopped = (nextTurn.length || nextStep.length) && agent.status === 'idle'
          && agent.session.header.origin === 'subagent' && stoppedWithInbox(agent.session);
        if (!waiting && !stopped && nextTurn.length) add('inbox_next_turn', agent.id);
        if (!waiting && !stopped && nextStep.length) add('inbox_next_step', agent.id);
        const questions = projections?.snapshot(agent.session, ['userQuestions']).values.userQuestions;
        if (questions?.active.some(question => question.state === 'continued')) add('question_continued', agent.id);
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
    for (const { parentSessionId, id } of external.values()) add('subagent_work', parentSessionId, id);
    const jobs = get('jobs');
    const liveJobs = new Map(observedJobs);
    if (typeof jobs?.list === 'function') {
      for (const id of [undefined, ...roster.map(agent => agent.id)]) {
        for (const job of jobs.list(id)) {
          if (job.status === 'running' || job.status === 'stopping') liveJobs.set(job.id, { status: job.status, owner: job.owner ?? id });
        }
      }
    }
    for (const job of liveJobs.values()) add(`job_${job.status}`, job.owner);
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

  async function sample(signal) {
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
    return { roster: latest, active: scan(latest), ticket: epoch === revision && latest.every(agent => roster.includes(agent)) ? revision : undefined };
  }

  async function claim(ticket, lifetime, operation) {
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
          const current = await sample(signal);
          if (signal.aborted || current.ticket !== ticket || current.active.length) return;
          // A parked continuation already owns its running phase; native
          // runMaintenance is exclusively for agents between turns.
          for (const agent of current.roster) if (!paused.has(agent) && !reserve(agent)) return;
          const latest = agents();
          const blockers = scan(latest, held);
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

  // A parked step, archived inbox or a manually stopped child with pending
  // input is safe for an install, but not for closing the Desktop process.
  function safeRoster(roster) {
    const terminals = get('terminalController');
    return !activeHolds && !management.size && typeof get('jobs')?.list === 'function' && typeof terminals?.list === 'function'
      && typeof get('typertGateway')?.getPendingRemoteEvents === 'function'
      && typeof get('subagents')?.waitForTreeWork === 'function' && typeof get('sessionProjections')?.snapshot === 'function'
      && roster.every(agent => !agent.inbox.nextTurn.length && !agent.inbox.nextStep.length
        && !terminals.list(agent.id).some(terminal => terminal.state === 'running')
        && !get('sessionProjections').snapshot(agent.session, ['userQuestions']).values.userQuestions?.active.some(q => q.state === 'continued'));
  }
  function restartSteps(ticket) {
    if (ticket === undefined || ticket !== revision || (gate && !gate.restart)) return;
    const roster = agents();
    if (!safeRoster(roster) || scan(roster).length) return;
    for (const agent of roster) {
      const held = paused.get(agent);
      if (held ? !gate?.targets.has(agent) || held.signal.aborted || agent.session.seq !== held.seq
        : agent.status !== 'idle' || confirmations.get(agent)?.state !== 'idle') return;
    }
    return [...paused.keys()];
  }
  const restartIdle = ticket => !gate && !paused.size && restartSteps(ticket)?.length === 0;
  return { sample, claim, coordinate, releaseSteps, restartSteps, restartIdle, active: () => scan(agents(), activeHolds) };
}

export async function deliverUpgradeReport(batch, { get, freezeMessage, signal, waitMs, flushWaitMs, pollMs, mark }) {
  const { rootId, reportMessageId } = batch;
  const end = Date.now() + waitMs;
  const archived = () => get('workspaceRegistry')?.archivedSessionIds?.includes(rootId);
  const noDelivery = (status, reason) => batch.report.status === 'enqueued'
    ? { status: 'enqueued', reason: 'flush_not_available' }
    : { status, reason };
  let resolving, intent = false;
  async function persist(session) {
    // Persist enqueue evidence before attempting the optional durability barrier.
    await mark({ status: 'enqueued', reason: 'flush_pending' });
    const sessions = get('sessions');
    const timeout = AbortSignal.timeout(flushWaitMs);
    try {
      const flushed = await observeUntil(sessions?.flush?.(session), AbortSignal.any([signal, timeout]));
      return flushed === true ? { status: 'reported' } : { status: 'enqueued', reason: 'flush_not_available' };
    } catch {
      signal.throwIfAborted();
      return { status: 'enqueued', reason: timeout.aborted ? 'flush_timeout' : 'flush_failed' };
    }
  }
  for (;;) {
    signal.throwIfAborted();
    if (archived()) return noDelivery('skipped', 'session_archived');
    let agent = get('agents').get(rootId);
    const controller = get('sessionController');
    if (!agent && typeof controller?.resolveAgent === 'function') {
      if (!resolving) {
        const probe = resolving = {};
        void Promise.resolve().then(() => controller.resolveAgent(rootId)).then(
          result => { probe.result = result; },
          () => { probe.result = { error: {} }; },
        );
      }
      if (resolving.result?.error?.code === 'session/not-found') return noDelivery('skipped', 'session_not_found');
      agent = resolving.result?.agent;
    }
    if (agent && (agent.id !== rootId || agent.session.header.origin === 'subagent')) return noDelivery('skipped', 'session_not_root');
    if (agent && batch.report.status !== 'pending' && hasReport(agent.session, reportMessageId)) return persist(agent.session);
    if (!intent && batch.report.status !== 'pending' && (agent || Date.now() >= end)) {
      // Neither a prior send intent nor a lost in-memory inbox event authorizes another delivery.
      return noDelivery('uncertain', 'delivery_unverified');
    }
    const ready = () => {
      const provider = agent?.model?.current?.()?.provider ?? agent?.options?.provider;
      return provider && (agent.ctx?.get?.('llm') ?? get('llm'))?.listProviders().some(row => row.id === provider);
    };
    if (agent && ready() && get('agents').get(rootId) === agent) {
      if (!intent) { await mark({ status: 'sending' }); intent = true; }
      signal.throwIfAborted();
      if (archived()) return { status: 'skipped', reason: 'session_archived' };
      if (get('agents').get(rootId) === agent && ready()) {
        const lines = [`插件升级批次 ${batch.id}：${batch.status}`,
          ...batch.items.map(item => {
            const detail = safeCode(item.error?.code ?? item.result?.error?.code ?? item.result?.restartReason);
            return `- ${item.name}@${item.version}：${item.status}${detail ? ` (${detail})` : ''}`;
          }),
          ...(batch.restart?.status === 'waiting' ? ['安装已保存，Desktop 需要重启一次。请先处理草稿、附件和待办确认。能安全续跑的长任务会在步骤结束时暂停，重开或取消后在原会话接着做。如有退出提示，请在 30 秒内确认；重开后用 status 核实生效情况。'] : []),
          ...(batch.blockers?.length ? [`等待原因：${[...new Set(batch.blockers.map(row => row.reason))].join(', ')}`] : [])];
        const message = freezeMessage({ id: reportMessageId, role: 'user', source: { kind: REPORT_SOURCE }, content: [{ type: 'text', text: lines.join('\n') }] });
        try { agent.followup(message); }
        catch { if (!hasReport(agent.session, reportMessageId)) return { status: 'rejected', reason: 'enqueue_rejected' }; }
        return persist(agent.session);
      }
    }
    if (Date.now() >= end) return { status: 'unavailable', reason: agent ? 'provider_unavailable' : 'session_unavailable' };
    await delay(Math.min(pollMs, end - Date.now()), undefined, { signal, ref: false });
  }
}

export const safeCode = value => typeof value === 'string' && /^[a-z\d_-]{1,80}$/i.test(value) ? value : undefined;
