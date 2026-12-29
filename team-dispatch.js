import { createHash } from 'node:crypto';
import { carryForward, mergeSources } from './team-context.js';
import { latestRequest, ownerRequest } from './team-hub.js';
import { callNative } from './team-native.js';
import { onHold } from './team-workflow.js';
import { isDirectOwnerInput } from './turn-source.js';

const ref = task => `${task.id}@${task.revision}`;
const read = seq => `agent_read({agent:'lead',seq:${seq}})`;
const taskRef = /^(task-[1-9]\d*)(?:@([1-9]\d*))?$/;
const nonempty = value => typeof value === 'string' && value.trim();
const missing = (code, next) => ({ ok: false, notification: 'not_sent', code, next });
const verify = 'Check team_task_get, list_agents and the owner’s history before continuing. Do not resend blindly.';
const denied = new Set(['UNKNOWN_TOOL', 'APPROVAL_REJECTED', 'APPROVAL_CANCELLED', 'APPROVAL_UNAVAILABLE']);

function resumeRequired(task, phase) {
  return { ok: false, task: ref(task), phase, code: 'TEAM_RESUME_REQUIRED', notification: 'blocked',
    next: `Check the latest instructions. Only if authorized, use team_update({action:'resume',task:'${ref(task)}'}) before team_assign.` };
}

function report({ sentRefs, ...receipt }, replayed = false) {
  let next;
  if (receipt.stage === 'reopened') {
    next = 'Card reopened and unassigned. Edit unconfirmed. Read the latest user message and team_task_get before continuing with the original owner.';
  } else if (receipt.code === 'TEAM_REQUEST_CHANGED') {
    next = 'Check whether the latest user message affects this task. Keep unrelated work. '
      + (receipt.notification === 'accepted' ? 'Already sent; verify before any correction.' : receipt.task
        ? 'Continue via {task,message} on this ref. Link only relevant changes with sourceSeq.' : 'Use the original sourceSeq if still applicable.');
  } else if (receipt.code) next = verify;
  else if (receipt.notification === 'blocked') {
    next = `After dependencies clear, continue ${receipt.task} with team_assign({task,message}); add create:true only for a missing new specialist.`;
  }
  return { ok: !receipt.code, ...receipt, ...(replayed ? { replayed } : {}), ...(next ? { next } : {}) };
}

function notice(task, meta, revision, context) {
  const target = `${task.id}@${revision}`;
  const related = meta.sourceSeqs.filter(seq => seq !== meta.sourceSeq);
  return `${target} · ${meta.priority} · ${task.subject}\n${task.description}\n`
    + `Original request: ${read(meta.sourceSeq)}.${related.length ? ` Related seq: ${related.join(', ')}.` : ''} `
    + (context?.length ? 'Check project decisions in team_overview. ' : '')
    + `Verify version, owner and dependencies in team_task_get before acting. Report mismatches to lead. `
    + `Submit with team_update({action:'submit',task:'${target}',result:'outcome and evidence'}).`;
}

function sources(session, prior, task, { sourceSeq, sourceSeqs }) {
  const explicit = sourceSeq === undefined ? sourceSeqs : [sourceSeq, ...(sourceSeqs ?? [])];
  const linked = mergeSources(session, prior, explicit ?? (task ? undefined : [latestRequest(session)]));
  if (!linked.length) throw Object.assign(new Error('No linked request. Supply sourceSeq from this root.'), { code: 'TEAM_INVALID_SOURCE' });
  const result = { sourceSeq: prior?.sourceSeq ?? sourceSeq ?? linked[0], sourceSeqs: linked };
  if (explicit) {
    result.briefSeq = Math.max(...explicit);
    result.latestSeq = linked.at(-1);
  } else if (prior?.sourceSeqs?.includes(prior.latestSeq)) result.latestSeq = prior.latestSeq;
  return result;
}

async function assign(ctx, exec, args, floor, { root, teams, tree, state, tasks, save, check }) {
  if (exec.agent !== root) throw new Error('TEAM_LEAD_REQUIRED: only lead can assign work.');
  const { subject, description, message, create = false, blockedBy = [], writeScopes = [] } = args;
  const match = args.task === undefined ? null : taskRef.exec(args.task);
  if (args.task !== undefined && !match) throw new Error('Use a task reference such as task-1@3.');
  if (match ? !nonempty(message) || ['subject', 'description', 'priority', 'blockedBy', 'writeScopes'].some(k => k in args)
    : !nonempty(subject) || !nonempty(description) || !nonempty(args.owner) || message !== undefined) {
    throw new Error('Use {subject,description,owner} for new work or {task,message} to continue with its owner.');
  }
  let task = match && tasks.find(t => t.id === match[1]);
  if (match && !task) throw new Error('TEAM_TASK_NOT_FOUND: check team_task_list.');
  // Steering enters nextStep before user/message is committed. A queued
  // nextTurn, in contrast, explicitly leaves the current work uninterrupted.
  function changed() {
    if (root.inbox?.nextStep.some(m => isDirectOwnerInput(m.source))) return true;
    while (floor < root.session.seq) {
      if (ownerRequest(root.session, floor++)) return true;
    }
    return false;
  }
  if (changed()) return report({ notification: 'not_sent', code: 'TEAM_REQUEST_CHANGED', ...(task ? { task: ref(task) } : {}) });
  const prior = task && state.tasks[task.id];
  // Native edits change the revision, not the lead's decision to suspend work.
  if (onHold(prior?.phase)) return resumeRequired(task, prior.phase);
  const owner = task?.ownerName ?? prior?.owner ?? args.owner;
  if (!nonempty(owner) || owner === 'lead' || args.owner !== undefined && args.owner !== owner) {
    throw new Error('Use the current named teammate. Check list_agents and team_task_get.');
  }
  let links = sources(root.session, prior, task, args);
  const { sourceSeq, sourceSeqs, briefSeq } = links;
  const priority = prior?.priority ?? args.priority ?? 'normal';
  // Extra citations belong to the same card, even if creation lost its ack.
  const intent = task ? [task.id, owner, message] : [sourceSeq, owner, subject, description, priority, [...blockedBy].sort(), [...writeScopes].sort()];
  const digest = createHash('sha256').update(JSON.stringify(intent)).digest('base64url');
  // Pre-upgrade keys used the last turn, even when unrelated. The digest
  // already identifies the card, owner and message independently of it.
  const key = task ? Object.keys(state.operations).find(k => k.endsWith(`:${digest}`)) ?? `${sourceSeq}:${digest}` : digest;
  const last = state.operations[key];
  // Reuse wording for explicitly linked changes or a new completion. An
  // uncertain send never becomes a fresh intent merely because time passed.
  // A plan can link a correction without notifying the specialist. Compare
  // only the requested links to this message's last successful delivery.
  const delivered = last?.sentRefs?.split('.') ?? [];
  const newSource = briefSeq !== undefined && [args.sourceSeq, ...(args.sourceSeqs ?? [])].some(seq =>
    seq !== sourceSeq && sourceSeqs.includes(seq) && !delivered.includes(seq.toString(36)));
  const rework = last?.notification === 'accepted' && !last.code && task && (newSource || (briefSeq === undefined && task.status === 'completed'
    && args.task === ref(task) && Number(taskRef.exec(last.task)?.[2]) < task.revision));
  const resume = last?.code === 'TEAM_REQUEST_CHANGED' && last.notification === 'not_sent' && task && args.task === last.task && args.task === ref(task);
  const previous = rework || (resume && last.stage === 'reopened') ? undefined : last;
  // Preserve the actual delivery ref and ack. Native writers do not share
  // the hub lane and may have moved the card during the final table put.
  function confirmed(receipt, replayed = false) {
    if (receipt.task) {
      const current = ref(teams.getTask(root, receipt.task.split('@')[0]));
      if (current !== receipt.task) return report({ ...receipt, current, code: receipt.code ?? 'TEAM_TASK_STALE_REVISION' }, replayed);
    }
    return report(receipt, replayed);
  }
  const unmet = ids => ids.some(id => !tasks.some(t => t.id === id && t.status === 'completed'));
  if (previous) {
    const current = tasks.find(t => ref(t) === previous.task);
    if (!match && current && !previous.code && sourceSeqs.some(seq => !(state.tasks[current.id]?.sourceSeqs ?? [sourceSeq]).includes(seq))) {
      return { ...confirmed(previous, true), next: 'Link new sources on the same card with team_update plan, or team_assign {task,message,sourceSeqs} to notify.' };
    }
    if (!current || (!resume && previous.notification !== 'blocked')) return confirmed(previous, true);
    const saved = state.tasks[current.id];
    if (onHold(saved?.phase)) return resumeRequired(current, saved.phase);
    if (saved?.phase !== 'working' || saved.revision !== current.revision || (!resume && args.task !== previous.task
      && latestRequest(root.session) >= (saved.dispatchedAt ?? saved.sourceSeq + 1))) {
      return report({ ...previous, code: 'TEAM_REQUEST_CHANGED' }, true);
    }
    if (unmet(current.blockedBy)) return report(previous, true);
    task = current;
    if (!match) links = sources(root.session, saved, task, args);
  }
  if (match?.[2] && Number(match[2]) !== task.revision) throw new Error(`TEAM_TASK_STALE_REVISION: read ${ref(task)} before updating.`);
  const waiting = unmet(task?.blockedBy ?? blockedBy);
  const member = (await tree.listDescendants(root.id, exec.signal)).find(row => row.kind === 'child' && row.path === owner);
  if (member && member.mode !== 'continuable' || task?.ownerId && task.ownerId !== member?.id) {
    throw new Error('TEAM_MEMBER_NOT_FOUND: check the original continuable owner in list_agents.');
  }
  if (!member && (!create || !/^[a-z][a-z0-9-]{0,31}$/.test(owner))) {
    throw new Error('Use a name from list_agents, or create:true with a new direct child name.');
  }
  const notify = member ? 'send_message' : 'subagent';
  const needed = task ? [] : ['team_task_create'];
  if (match || !waiting) needed.push('team_task_update');
  if (!waiting) needed.push(notify);
  for (const name of needed) {
    const entry = ctx.tools.get(name, exec.agent);
    if (exec.parent || !entry || exec.toolStep && !exec.toolStep.declares(entry)) {
      return missing('UNKNOWN_TOOL', `Use permitted native entries directly (${needed.join(', ')}); ${name} is unavailable here.`);
    }
  }

  const receipt = { owner, sourceSeq, notification: 'not_sent' };
  if (prior?.owner && prior.owner !== owner) receipt.previousOwner = prior.owner;
  const saved = task && state.tasks[task.id];
  const meta = { ...carryForward(saved, task ?? undefined), owner, priority: saved?.priority ?? priority,
    phase: 'working', dispatchedAt: root.session.seq };
  // A crash after any native mutation must leave a durable stop sign. Never
  // persist the user text, prompt, or task description in the sidecar.
  async function record(fields) {
    if (task) receipt.task = ref(task);
    state.operations[key] = { ...receipt, ...fields };
    await save();
    return confirmed(state.operations[key]);
  }
  function current() {
    check();
    if (changed()) throw Object.assign(new Error(), { code: 'TEAM_REQUEST_CHANGED' });
    const live = teams.getTask(root, task.id);
    if (live.revision !== task.revision || live.status === 'deleted') throw Object.assign(new Error(), { code: 'TEAM_TASK_STALE_REVISION' });
    return live;
  }
  async function update(action, fields = {}) {
    const { id, revision } = current();
    const result = await callNative(ctx, exec, 'team_task_update', { task_id: id, expected_revision: revision, action, ...fields });
    if (result?.id !== id || result.revision !== revision + 1) throw new Error('Missing revision');
    task = result;
  }
  const uncertain = { code: 'TEAM_OUTCOME_UNKNOWN' };
  const initial = task && ref(task);
  await record(uncertain);
  try {
    if (!task) {
      if (changed()) throw Object.assign(new Error(), { code: 'TEAM_REQUEST_CHANGED' });
      const created = await callNative(ctx, exec, 'team_task_create', { subject, description, blocked_by: blockedBy, write_scopes: writeScopes });
      if (!/^task-[1-9]\d*$/.test(created?.id) || created.revision !== 1) throw new Error('Missing new card');
      task = created;
    } else if (!previous) {
      // Never leave an edited brief on a completed card. A successful reopen
      // clears the native owner, so checkpoint the specialist before editing.
      if (task.status === 'completed') {
        await update('reopen');
        state.tasks[task.id] = { ...meta, ...sources(root.session, prior, task, prior?.sourceSeq === undefined ? args : {}), revision: task.revision };
        receipt.stage = 'reopened';
        await record(uncertain);
      }
      const origin = briefSeq === undefined || briefSeq === sourceSeq ? '' : ` (${read(briefSeq)})`;
      await update('edit', { description: `${task.description}\n\nFollow-up${origin}: ${message}` });
      delete receipt.stage;
    }
    state.tasks[task.id] = meta;
    Object.assign(meta, links, { revision: task.revision });
    const blocked = live => live.blockedBy.some(id => teams.getTask(root, id).status !== 'completed');
    if (blocked(current()) || waiting) return record({ notification: 'blocked' });
    if (member && task.status === 'pending') {
      await update('reassign', { owner });
      meta.revision = task.revision;
    }
    await record({ ...uncertain, notification: 'unknown' });
    const live = current();
    if (blocked(live)) return record({ notification: 'blocked' });
    if (member ? live.ownerId !== member.id || live.status !== 'in_progress' : !live.ready) {
      return record({ notification: 'not_sent', code: 'TEAM_TASK_BLOCKED' });
    }
    const prompt = notice(live, meta, live.revision + (member ? 0 : 1), state.reminders.project?.context);
    receipt.notification = 'unknown';
    const ack = await callNative(ctx, exec, notify, member ? { agent: owner, message: prompt } : { name: owner, description: live.subject, prompt });
    if (member ? !nonempty(ack?.messageId) : ack?.kind !== 'activation' || ack.name !== owner) throw new Error('Missing notification receipt');
    receipt.notification = 'accepted';
    // Original source is already on the receipt. Pack only additional ids
    // for follow-ups, not the full record, brief or user text.
    if (match && links.sourceSeqs.length > 1) {
      receipt.sentRefs = links.sourceSeqs.filter(seq => seq !== sourceSeq).map(seq => seq.toString(36)).join('.');
    }
    if (member) receipt.messageId = ack.messageId;
    else {
      // The board can only assign a child that already exists.
      await record(uncertain);
      await update('reassign', { owner });
      meta.revision = task.revision;
    }
    current();
    return record({});
  } catch (error) {
    check();
    const code = error?.code || uncertain.code;
    if (receipt.notification === 'unknown' && denied.has(code)) receipt.notification = 'not_sent';
    if (!previous && (task && ref(task)) === initial && (denied.has(code) || code === 'TEAM_TASK_STALE_REVISION' || code === 'TEAM_REQUEST_CHANGED')) {
      // No native change was admitted. A fresh authorized call can try again.
      if (last) state.operations[key] = last;
      else delete state.operations[key];
      await save();
      return confirmed({ ...receipt, code });
    }
    return record({ code });
  }
}

export function teamAssignTool(ctx, hub) {
  return {
    name: 'team_assign', host: 'independent',
    description: 'Lead: delegate {subject,description,owner} or continue {task,message} with the same specialist. Accepted means received, not executed. Check next before retrying.',
    parameters: {
      type: 'object', additionalProperties: false,
      properties: {
        subject: { type: 'string' }, description: { type: 'string', description: 'Standalone instructions and acceptance criteria.' },
        owner: { type: 'string', description: 'Name from list_agents. Omit on follow-up.' },
        create: { type: 'boolean', description: 'Start a new named subagent only if absent.' },
        priority: { type: 'string', enum: ['high', 'normal', 'low'] },
        blockedBy: { type: 'array', items: { type: 'string' }, description: 'Dependency task ids. Register only until complete.' },
        writeScopes: { type: 'array', items: { type: 'string' }, description: 'Workspace-relative file or directory prefixes.' },
        sourceSeq: { type: 'integer', description: 'Relevant root user event. New cards default to latest; follow-ups keep linked sources.' },
        sourceSeqs: { type: 'array', items: { type: 'integer' }, description: 'Link multiple related user events (up to 8 total).' },
        task: { type: 'string', description: 'Use task-1@3 for a specific revision, task-1 for latest.' },
        message: { type: 'string', description: 'Additional instructions or corrections.' },
      },
    },
    output: { schema: { type: 'object', additionalProperties: true }, render: (_, value) => [{ type: 'text', text: JSON.stringify(value) }] },
    execute(args, exec) {
      const floor = exec.agent?.session?.seq;
      return hub.run(exec, view => assign(ctx, exec, args, floor, view));
    },
  };
}
