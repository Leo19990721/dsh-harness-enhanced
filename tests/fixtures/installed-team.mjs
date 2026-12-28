// Run with Desktop Electron through tests/run-installed-team.ps1. No profile composition or remote models.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createRequire, registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';

assert.ok(process.versions.electron);
assert.equal(process.cwd(), tmpdir());
assert.match(basename(tmpdir()), /^dsh-team-[a-f0-9]{32}$/);
const anchorPath = join(process.argv[2], 'package.json');
const anchor = pathToFileURL(anchorPath).href;
const require = createRequire(anchorPath);
const manifest = require(anchorPath);
assert.equal(manifest.name, '@deepseek-ai/dsh');
const project = new URL('../../', import.meta.url).href;
registerHooks({ resolve(specifier, context, next) {
  const shipped = specifier.startsWith('@deepseek-ai/') || specifier === 'zod';
  return next(specifier, shipped && context.parentURL?.startsWith(project) ? { ...context, parentURL: anchor } : context);
} });
const native = name => import(pathToFileURL(require.resolve(`@deepseek-ai/${name}`)).href);
const { Context } = await native('cordis');
const { LlmAdapter, createUserMessage } = await native('dsh-llm');
const { ToolStep } = await native('dsh-tools/pipeline');
const events = s => Array.from({ length: s.seq }, (_, i) => s.eventAt(i));
const text = value => [{ type: 'text', text: value }];
const model = { provider: 'fixture', model: 'offline' };

// Only model completions are scripted. Tool declarations, calls, message routing and task writes use DSH.
class Driver extends LlmAdapter {
  actions = new Map();
  results = new Map();
  requests = [];
  async resolveModel(provider, id) { return { provider, id, name: id, context: { contextWindow: 128_000 } }; }
  async *stream(request) {
    const agent = this.ctx.agents.get(request.sessionId);
    const name = this.ctx.subagents.namesOf(agent).self;
    const action = this.actions.get(name)?.shift();
    this.requests.push({ name, request, action });
    if (action?.pause) await action.pause(agent);
    const args = typeof action?.args === 'function' ? action.args(request) : action?.args;
    const block = action?.tool
      ? { type: 'tool-call', id: action.id, name: action.tool, arguments: JSON.stringify(args) }
      : { type: 'text', text: action?.reply ?? 'fixture done' };
    if (action?.streamed) {
      yield { type: 'text-delta', index: 0, text: block.text.slice(0, 4) };
      yield { type: 'text-delta', index: 0, text: block.text.slice(4) };
      yield { type: 'finish', reason: { kind: 'stop' } };
      return;
    }
    yield { type: 'block-start', index: 0, blockType: block.type };
    yield { type: 'block-end', index: 0, block };
    yield { type: 'finish', reason: { kind: action?.tool ? 'tool-calls' : 'stop' } };
  }
  push(name, action) {
    const queue = this.actions.get(name) ?? [];
    queue.push(action);
    this.actions.set(name, queue);
  }
  plan(name, tool, args = {}) {
    const action = { id: randomUUID(), tool, args };
    this.push(name, action);
    return (raw = false) => {
      const request = this.requests.find(row => row.action === action)?.request;
      assert.ok(request?.tools?.some(t => t.name === tool), `Not offered to ${name}: ${tool}`);
      const result = this.results.get(action.id);
      assert.ok(result, `Missing ${name}:${tool} after ${this.requests.length} requests`);
      if (raw) return result;
      assert.equal(result.isError, false, `${name}:${tool}: ${JSON.stringify(result)}`);
      return result.value;
    };
  }
}

async function mount(ctx, entry) {
  const extension = ctx.plugin(await import(`../../${entry}.js`), {});
  // Waiting for the parent alone does not await async ctx.inject() children.
  await extension.await();
  for (const plugin of ctx.registry.values()) for (const fiber of plugin.fibers) await fiber.await();
  return extension;
}

async function host(t, entry) {
  const root = join(tmpdir(), randomUUID());
  const ctx = new Context();
  ctx.baseUrl = anchor;
  let handle;
  t.after(async () => {
    try {
      if (handle) {
        await ctx.subagents.drainDescendants([handle.agent]);
        await handle.dispose();
      }
    } finally { await ctx.fiber.dispose(); }
  });
  for (const [key, settings] of [
    ['llm'], ['session-store'], ['session-projection'], ['system-prompt'], ['tools'], ['tool-registry-native'], ['agent'],
    ['fs-local'], ['working-directory', { defaultDirectory: tmpdir() }],
    ['storage'], ['storage-json', { root: join(root, 'storage') }], ['storage-domain', { backend: 'json' }],
    ['session-persistence-jsonl', { root: join(root, 'sessions'), compression: 'none' }],
    ['session-data-persisted'], ['session-query-sqlite', { path: ':memory:', openAt: 'startup' }], ['tool-session-query'],
    ['user-approval'],
    ['subagent'], ['subagent-spawn-in-process'], ['tool-subagent', { provider: 'spawn' }], ['tool-subagent-control'],
    ['agent-team'], ['tool-agent-team'], ['agent-loop'],
  ]) {
    const mod = await native('dsh-' + key);
    const plugin = mod.default ?? mod;
    await ctx.plugin(plugin, settings ?? {});
  }
  const extension = entry && await mount(ctx, entry);
  const driver = new Driver();
  driver.ctx = ctx;
  ctx.effect(() => ctx.llm.registerAdapter(['fixture'], driver));
  ctx.on('tools/result', (exec, result) => { driver.results.set(exec.callId, result); });
  handle = await ctx.agents.create({ sessionId: randomUUID(), meta: { cwd: tmpdir() }, agentOptions: model });
  async function turn(prompt = 'Run fixture step', attachments = []) {
    const { agent } = handle;
    agent.followup(createUserMessage({ source: { kind: 'user', rpcId: randomUUID() }, content: [...text(prompt), ...attachments] }));
    do { await agent.whenIdle(); } while (await ctx.subagents.waitForTreeWork(agent));
  }
  async function call(tool, args, prompt) {
    const read = driver.plan('lead', tool, args);
    await turn(prompt);
    return read();
  }
  async function reopen() {
    const { agent } = handle;
    await ctx.subagents.drainDescendants([agent]);
    await handle.dispose();
    handle = await ctx.agents.resume({ resumeSessionId: agent.id, agentOptions: model });
    return handle.agent;
  }
  return { ctx, driver, lead: handle.agent, turn, call, reopen, extension };
}

test(`Desktop ${manifest.version}: native team modes, child messaging and durable board`, async t => {
  const { ctx, driver, lead, call, reopen } = await host(t);
  const tools = () => ctx.tools.getAll(lead).map(tool => tool.name);
  const taskTools = () => tools().filter(name => name.startsWith('team_task_')).sort();
  assert.deepEqual(taskTools(), []);
  assert.ok(tools().includes('send_message'));
  const message = 'Child report ' + randomUUID();
  const sent = driver.plan('reviewer', 'send_message', { agent: 'lead', message });
  await call('subagent', { name: 'reviewer', description: 'Review example', prompt: 'Report review to lead.' });
  sent();
  const child = await ctx.subagents.resolveName(lead, 'reviewer');
  assert.notEqual(child, 'reviewer');
  assert.ok(events(lead.session).some(e => e.type === 'user/message' && e.data.source.kind === 'agent-message' && e.data.source.senderSessionId === child
    && JSON.stringify(e.data.content).includes(message)));
  const original = events(lead.session).find(e => e.type === 'user/message' && e.data.source.kind === 'user');
  const read = await call('session_event_read', { seq: original.seq });
  assert.ok(JSON.stringify(read).includes(original.data.id));
  await ctx.agentTeams.setEnabled(lead, true);
  assert.deepEqual(taskTools(), ['team_task_create', 'team_task_get', 'team_task_list', 'team_task_update']);
  const task = await call('team_task_create', { subject: 'Review', description: 'Check the example.' });
  assert.equal(task.status, 'pending');
  const assigned = await call('team_task_update', { action: 'reassign', task_id: task.id, expected_revision: task.revision, owner: 'reviewer' });
  assert.equal(assigned.owner, 'reviewer');
  assert.equal(ctx.agentTeams.getTask(lead, task.id).ownerId, child);
  assert.equal(assigned.status, 'in_progress');
  const inspect = driver.plan('reviewer', 'team_task_get', { task_id: assigned.id });
  await call('send_message', { agent: 'reviewer', message: 'Check your review task.' });
  assert.deepEqual(inspect(), assigned);
  await ctx.agentTeams.setEnabled(lead, false);
  assert.deepEqual(taskTools(), []);
  const resumed = await reopen();
  assert.equal(ctx.agentTeams.isEnabled(resumed), false);
  assert.equal(ctx.agents.get(child), undefined);
  const reply = driver.plan('reviewer', 'send_message', { agent: 'lead', message: 'Back online' });
  await call('send_message', { agent: 'reviewer', message: 'Check after resume' });
  reply();
  assert.ok(events(resumed.session).some(e => e.type === 'user/message' && e.data.source.senderSessionId === child
    && JSON.stringify(e.data.content).includes('Back online')));
  await ctx.agentTeams.setEnabled(resumed, true);
  assert.deepEqual((await call('team_task_list')).tasks, [assigned]);
});

const enhanced = 'task-continuity-host';
const workflow = ['team_assign', 'team_overview', 'team_update'];
const specialist = 'reviewer';
const taskSpec = { subject: 'Verify subtotal', description: 'Verify the three entries and report the sum.' };
const prompt = 'Please check 10 + 12 + 14. The original table is Sheet 7.';
const handoffs = s => events(s).filter(e => e.type === 'user/message' && e.data.source.kind === 'harness-task-continuity'
  && e.data.content.some(b => b.text?.includes('Team follow-up:')));

async function checkRole(ctx, agent, expected) {
  const assembly = await ctx.systemPrompt.assemble({ scope: agent, agent, signal: new AbortController().signal,
    toolStep: ToolStep.capture(ctx.tools, agent) });
  const role = assembly.sections.find(s => s.name === 'harness:team-role')?.text ?? '';
  assert.equal(role.includes('Team lead:'), expected === 'lead');
  assert.equal(role.includes('Team specialist:'), expected === 'member');
  const names = assembly.tools.map(t => t.name);
  if (expected === 'native') {
    assert.ok(!names.includes('agent_read') && !names.some(n => workflow.includes(n)));
    return role;
  }
  assert.ok(names.includes('agent_read'));
  assert.deepEqual(names.filter(n => workflow.includes(n)).sort(),
    expected === 'off' ? [] : expected === 'lead' ? workflow : workflow.slice(1));
  return role;
}

test('One lead, repeated identical requests: tool manifest and role stay stable in each mode', async t => {
  const { ctx, driver, lead, turn } = await host(t);
  async function measure(mode, expected = mode) {
    const rows = [];
    for (let i = 0; i < 2; i++) {
      await turn(prompt);
      const { request } = driver.requests.at(-1);
      assert.equal(request.sessionId, lead.id);
      assert.ok(request.messages.some(m => m.role === 'user' && m.content.some(b => b.text === prompt)));
      const role = await checkRole(ctx, lead, expected);
      const projected = JSON.stringify(request.tools);
      rows.push({ projected, role, names: request.tools.map(t => t.name) });
    }
    assert.deepEqual(rows[0], rows[1]);
    const { projected, role, names } = rows[0];
    t.diagnostic(`${mode}: ${names.length} tools, JSON ${Buffer.byteLength(projected)} UTF-8 bytes, role ${Buffer.byteLength(role)} UTF-8 bytes`);
    return rows[0];
  }
  const baseline = await measure('baseline', 'native');
  const plugin = await mount(ctx, enhanced);
  const off = await measure('off');
  assert.deepEqual(off.names.toSorted(), [...baseline.names, 'agent_read'].sort());
  await ctx.agentTeams.setEnabled(lead, true);
  const on = await measure('on', 'lead');
  assert.deepEqual(on.names.toSorted(), [...off.names, ...workflow, 'team_task_create', 'team_task_get', 'team_task_list', 'team_task_update'].sort());
  await ctx.agentTeams.setEnabled(lead, false);
  assert.deepEqual(await measure('off again', 'off'), off);
  await plugin.dispose();
  await ctx.agentTeams.setEnabled(lead, true);
  const nativeOn = await measure('native on', 'native');
  assert.deepEqual(on.names.toSorted(), [...nativeOn.names, 'agent_read', ...workflow].sort());
});

test('Team off: same-tree agent_read works live and cold, never resumes a cold member', async t => {
  const { ctx, driver, lead, turn, call, reopen } = await host(t, enhanced);
  await checkRole(ctx, lead, 'off');
  // Synthetic attachment references only; no image or document bytes are fetched.
  const image = { attachmentId: 'sha256:' + 'a'.repeat(64), name: 'chart.png', mediaType: 'image/png', bytes: 93, width: 3, height: 4 };
  const file = { attachmentId: 'sha256:' + 'b'.repeat(64), name: 'data.csv', bytes: 84 };
  await turn(prompt, [{ type: 'image', attachment: image }, { type: 'file', attachment: file }]);
  const original = events(lead.session).find(e => e.type === 'user/message' && e.data.source.kind === 'user');
  const read = driver.plan(specialist, 'agent_read', { agent: 'lead', seq: original.seq });
  const marker = 'Checked ' + randomUUID();
  const live = Promise.withResolvers(), resume = Promise.withResolvers();
  driver.push(specialist, { reply: marker, streamed: true, pause: agent => { live.resolve(agent); return resume.promise; } });
  const spawn = call('subagent', { name: specialist, description: 'Read table', prompt: 'Find the original prompt.' });
  try {
    const member = await Promise.race([live.promise, spawn.then(() => assert.fail('No live member'))]);
    await checkRole(ctx, member, 'off');
    await ctx.agentTeams.setEnabled(lead, true);
    await checkRole(ctx, lead, 'lead');
    await checkRole(ctx, member, 'member');
    await ctx.agentTeams.setEnabled(lead, false);
    await checkRole(ctx, member, 'off');
  } finally { resume.resolve(); await spawn; }
  const found = read();
  assert.ok(found.items.some(i => i.seq === original.seq && i.text?.includes(prompt)), JSON.stringify(found));
  assert.deepEqual(found.items[0].images, [image]);
  assert.deepEqual(found.items[0].files, [file]);
  const id = await ctx.subagents.resolveName(lead, specialist);
  const resumed = await reopen();
  assert.equal(ctx.agents.get(id), undefined);
  const prior = driver.requests.length;
  const recent = await call('agent_read', { agent: specialist });
  assert.ok(recent.items.some(i => i.text?.includes(marker)), JSON.stringify(recent));
  const queried = await call('agent_read', { agent: specialist, query: marker });
  assert.ok(queried.items.some(i => i.text?.includes(marker)));
  const restore = resumed.ctx.tools.restrict({ deny: ['session_event_read'] });
  try {
    const blocked = driver.plan('lead', 'agent_read', { agent: specialist });
    await turn();
    const outcome = blocked(true);
    assert.ok(outcome.isError || outcome.value?.ok === false, JSON.stringify(outcome));
    assert.ok(!JSON.stringify(outcome).includes(marker));
  } finally { restore(); }
  let guardCalls = 0;
  const unguard = resumed.ctx.tools.guard(exec => {
    if (exec.name === 'session_event_search' && exec.arguments.session_id === id) {
      guardCalls++;
      return 'History search denied in this test';
    }
  });
  try {
    const blocked = driver.plan('lead', 'agent_read', { agent: specialist, query: marker });
    await turn();
    assert.ok(guardCalls > 0);
    assert.equal(blocked(true).isError, true);
    assert.ok(!JSON.stringify(blocked(true)).includes(marker));
  } finally { unguard(); }
  assert.equal(ctx.agents.get(id), undefined);
  assert.ok(driver.requests.slice(prior).every(r => r.name === 'lead'));
  assert.equal(handoffs(resumed.session).length, 0);
  const foreign = await ctx.agents.create({ sessionId: 'other-root', meta: { cwd: tmpdir() }, agentOptions: model });
  try {
    const other = 'Different tree ' + randomUUID();
    foreign.agent.followup(createUserMessage({ source: { kind: 'user', rpcId: randomUUID() }, content: text(other) }));
    await foreign.agent.whenIdle();
    const source = events(foreign.agent.session).find(e => e.type === 'user/message' && e.data.source.kind === 'user');
    const blocked = driver.plan('lead', 'agent_read', { agent: foreign.agent.id, seq: source.seq });
    await turn();
    const outcome = blocked(true);
    assert.ok(outcome.isError || outcome.value?.ok === false, JSON.stringify(outcome));
    assert.ok(!JSON.stringify(outcome).includes(other));
  } finally { await foreign.dispose(); }
});

test('Native claim: specialist can submit a task created outside the enhanced workflow', async t => {
  const { ctx, driver, lead, call } = await host(t, enhanced);
  await ctx.agentTeams.setEnabled(lead, true);
  const task = await call('team_task_create', taskSpec);
  const claim = driver.plan(specialist, 'team_task_update', { task_id: task.id, expected_revision: task.revision, action: 'claim' });
  const submit = driver.plan(specialist, 'team_update', { task: `${task.id}@2`, action: 'submit', result: 'Recalculated: 36.' });
  await call('subagent', { name: specialist, description: taskSpec.subject, prompt: 'Claim task and submit.' });
  assert.equal(claim().owner, specialist);
  assert.equal(submit().phase, 'review');
  assert.equal(ctx.agentTeams.getTask(lead, task.id).status, 'completed');
  const { tasks } = await call('team_overview', { task: task.id });
  assert.equal(tasks[0].phase, 'review');
  assert.equal(tasks[0].ref, `${task.id}@3`);
});

test('A sibling reads a stopped specialist without activating it', async t => {
  const { ctx, driver, lead, call, reopen } = await host(t, enhanced);
  await ctx.agentTeams.setEnabled(lead, true);
  const marker = `Sibling evidence ${randomUUID()}`;
  driver.push(specialist, { reply: marker });
  await call('subagent', { name: specialist, description: 'Review', prompt: 'Report your findings.' });
  const id = await ctx.subagents.resolveName(lead, specialist);
  await reopen();
  assert.equal(ctx.agents.get(id), undefined);
  const started = [];
  ctx.on('subagent/start', info => { started.push(info.id); });
  const read = driver.plan('editor', 'agent_read', { agent: specialist });
  const prior = driver.requests.length;
  await call('subagent', { name: 'editor', description: 'Review evidence', prompt: 'Read the reviewer’s last findings.' });
  assert.equal(read().running, false);
  assert.ok(read().items.some(i => i.kind === 'assistant' && i.text === marker));
  assert.equal(started.length, 1);
  assert.notEqual(started[0], id);
  assert.ok(driver.requests.slice(prior).every(r => r.name !== specialist));
  assert.equal(ctx.agents.get(id), undefined);
});

test('Scoped native deny and ask: no derived disclosure, mutation, native dispatch or approval', async t => {
  const { ctx, driver, lead, call, turn } = await host(t, enhanced);
  assert.ok(ctx.get('approval'));
  await ctx.agentTeams.setEnabled(lead, true);
  const marker = `Restricted ${randomUUID()}`;
  await turn(marker);
  const source = events(lead.session).find(e => e.type === 'user/message' && e.data.source.kind === 'user');
  const card = await call('team_task_create', { subject: marker, description: marker });
  const before = lead.session.seq;
  const approvals = [], dispatches = [];
  ctx.on('approval/request', async (req, next) => { approvals.push(req.toolName); return next(); });
  ctx.on('tools/execute', async (exec, next) => { dispatches.push(exec.name); return next(); });
  for (const [nativeTool, tool, args] of [
    ['session_event_read', 'agent_read', { agent: 'lead', seq: source.seq }],
    ['session_event_search', 'agent_read', { agent: 'lead', query: 'Restricted' }],
    ['team_task_list', 'team_overview', {}],
    ['team_task_get', 'team_overview', { task: card.id }],
    ['team_task_update', 'team_update', { task: `${card.id}@1`, action: 'priority', priority: 'high' }],
  ]) {
    for (const kind of ['deny', 'ask']) {
      const policyCalls = [];
      const stop = lead.ctx.on('tools/pre-execute', async (exec, next) => {
        if (exec.name !== nativeTool) return next();
        policyCalls.push(exec.agent);
        return { kind, reason: 'Restricted by test policy' };
      });
      try {
        const read = driver.plan('lead', tool, args);
        await turn();
        const outcome = read(true);
        assert.ok(policyCalls.length && policyCalls.every(agent => agent === lead), `${kind} did not consult ${nativeTool}`);
        assert.ok(outcome.isError || outcome.value?.ok === false, `${kind} did not deny ${tool} via ${nativeTool}`);
        assert.ok(!JSON.stringify(outcome).includes(marker));
      } finally { stop(); }
    }
  }
  assert.equal(dispatches.length, 10);
  assert.ok(dispatches.every(name => ['agent_read','team_overview','team_update'].includes(name)));
  assert.deepEqual(approvals, []);
  assert.ok(!events(lead.session).slice(before).some(e => e.type.startsWith('approval/') || e.type === 'team/task'));
  assert.equal((await call('team_overview')).tasks[0].priority, 'normal');
  assert.equal((await call('agent_read', { agent: 'lead', seq: source.seq })).items[0].text, marker);
});

test('A new specialist resolves the original request via consecutive model-visible agent_read results', async t => {
  const { ctx, driver, lead, call } = await host(t, enhanced);
  await ctx.agentTeams.setEnabled(lead, true);
  const marker = randomUUID();
  const committed = [];
  ctx.on('session/event', (session, event) => {
    if (session.header.origin === 'subagent' && event.type === 'tool/result') committed.push(event);
  }, { global: true });
  const search = driver.plan(specialist, 'agent_read', { agent: 'lead', query: 'Sheet 7' });
  const lastResult = request => JSON.parse(request.messages.findLast(m => m.role === 'tool').content[0].text);
  const detail = driver.plan(specialist, 'agent_read', request => ({ agent: 'parent', seq: lastResult(request).items[0].seq }));
  const assignment = await call('team_assign', { ...taskSpec, owner: specialist, create: true }, `${prompt} ${marker}`);
  assert.equal(assignment.notification, 'accepted');
  const steps = driver.requests.filter(row => row.name === specialist).map(row => row.request);
  assert.equal(steps.length, 3);
  assert.ok(steps[0].messages.some(m => m.role === 'system' && JSON.stringify(m.content).includes('Team specialist:')));
  assert.ok(steps[0].messages.some(m => m.role === 'user' && JSON.stringify(m.content).includes(`seq:${assignment.sourceSeq}`)));
  assert.deepEqual(lastResult(steps[1]), search());
  assert.deepEqual(lastResult(steps[2]), detail());
  assert.equal(detail().items[0].seq, assignment.sourceSeq);
  assert.equal(detail().items[0].text, `${prompt} ${marker}`);
  assert.equal(committed.length, 2);
  assert.equal(committed[0].data.turn, committed[1].data.turn);
  assert.equal(committed[0].data.step + 1, committed[1].data.step);
  assert.deepEqual(committed.map(e => JSON.parse(e.data.message.content[0].text)), [search(), detail()]);
});

test('New work carries a pending review once without starting an extra step or turning a board read into another reminder', async t => {
  const { ctx, driver, lead, call } = await host(t, enhanced);
  await ctx.agentTeams.setEnabled(lead, true);
  const submit = driver.plan(specialist, 'team_update', { task: 'task-1@2', action: 'submit', result: 'The sum is 36.' });
  const original = await call('team_assign', { ...taskSpec, owner: specialist, create: true }, prompt);
  assert.equal(original.notification, 'accepted', JSON.stringify(original));
  assert.equal(submit().phase, 'review');
  const reviews = () => handoffs(lead.session).filter(e => JSON.stringify(e.data.content).includes('verify result'));
  assert.equal(reviews().length, 1);
  const blocker = await call('team_task_create', { subject: 'Data prerequisite', description: 'Provide the second table.' });
  assert.equal(reviews().length, 1, 'No source-linked assignment on a bare native card');
  const start = lead.session.seq;
  const second = await call('team_assign', { subject: 'A second question', description: 'Review next table.',
    owner: specialist, blockedBy: [blocker.id] }, 'Check the next table after the data arrives.');
  assert.equal(second.notification, 'blocked', JSON.stringify(second));
  const inTurn = events(lead.session).slice(start);
  assert.equal(inTurn.filter(e => e.type === 'turn/start').length, 1);
  assert.equal(inTurn.filter(e => e.type === 'step/start').length, 2);
  assert.equal(reviews().length, 2);
  const carried = reviews().at(-1);
  assert.ok(carried.seq > start && JSON.stringify(carried.data.content).includes('task-1'));
  await call('team_overview');
  assert.equal(reviews().length, 2);
});

test('Team assignment: original request, same owner correction, review, visible delivery and mode changes', async t => {
  const { ctx, driver, lead, turn, call, reopen, extension } = await host(t, enhanced);
  await ctx.agentTeams.setEnabled(lead, true);
  await checkRole(ctx, lead, 'lead');
  const first = await call('team_assign', { ...taskSpec, owner: specialist, priority: 'high', create: true }, prompt);
  assert.equal(first.notification, 'accepted', JSON.stringify(first));
  assert.equal(first.code, undefined, JSON.stringify(first));
  assert.equal(first.task, 'task-1@2');
  const child = await ctx.subagents.resolveName(lead, specialist);
  const task = ctx.agentTeams.getTask(lead, 'task-1');
  assert.equal(task.ownerId, child);
  assert.equal(task.status, 'in_progress');
  assert.equal(lead.session.eventAt(first.sourceSeq).data.content[0].text, prompt);
  const childRequest = driver.requests.find(row => row.name === specialist).request;
  const leadRequest = driver.requests.find(row => row.name === 'lead').request;
  assert.ok(JSON.stringify(leadRequest.messages).includes('Team lead:'));
  assert.ok(JSON.stringify(childRequest.messages).includes('Team specialist:'));
  assert.ok(!childRequest.tools.some(tool => tool.name === 'team_assign'));
  assert.ok(childRequest.tools.some(tool => tool.name === 'team_update'));
  assert.ok(childRequest.tools.some(tool => tool.name === 'team_overview'));
  const working = (await call('team_overview')).tasks[0];
  assert.equal(working.phase, 'working');
  assert.equal(working.priority, 'high');
  const read = driver.plan(specialist, 'agent_read', { agent: 'lead', seq: first.sourceSeq });
  const result = 'Sheet 7: total 36, checked against individual rows.';
  const submit = driver.plan(specialist, 'team_update', { task: 'task-1@3', action: 'submit', result });
  const correction = await call('team_assign', { task: first.task, message: 'Also confirm the sheet number.' });
  assert.equal(correction.notification, 'accepted', JSON.stringify(correction));
  assert.equal(correction.task, 'task-1@3');
  assert.ok(read().items.some(i => i.seq === first.sourceSeq && i.text?.includes(prompt)));
  assert.equal(submit().phase, 'review');
  assert.equal(submit().task, 'task-1@4');
  assert.equal(ctx.agentTeams.getTask(lead, task.id).ownerId, child);
  assert.equal(ctx.agentTeams.listTasks(lead).length, 1);
  const review = (await call('team_overview')).tasks[0];
  assert.equal(review.phase, 'review');
  assert.equal(review.result, result);
  const delivery = 'Verified sum on Sheet 7: 36.';
  const accepted = await call('team_update', { task: review.ref, action: 'accept', result: 'Independently summed the entries.', delivery });
  assert.equal(accepted.phase, 'accepted');
  assert.equal((await call('team_overview')).tasks[0].phase, 'accepted');
  const denial = `I cannot yet report “${delivery}” as delivered.`;
  driver.push('lead', { reply: denial });
  await turn('Is this delivered yet?');
  const quoted = events(lead.session).find(e => e.type === 'assistant/message'
    && e.data.message.content.some(b => b.type === 'text' && b.text === denial));
  assert.ok(quoted, 'The denial must actually reach the session log');
  const pending = (await call('team_overview', { task: task.id })).tasks[0];
  assert.equal(pending.phase, 'accepted', 'Quoting an undelivered result is not delivery');
  assert.equal(pending.deliveredAt, undefined);
  driver.push('lead', { reply: `Conclusion:\n${delivery}` });
  await turn('Show the verified answer.');
  const delivered = (await call('team_overview', { task: task.id })).tasks[0];
  assert.equal(delivered.phase, 'delivered');
  const proof = lead.session.eventAt(delivered.deliveredAt);
  assert.equal(proof.type, 'assistant/message');
  assert.ok(proof.seq > quoted.seq);
  assert.ok(proof.data.message.content.some(b => b.type === 'text' && b.text.split(/\r?\n/).includes(delivery)));
  assert.equal((await call('team_overview')).tasks.length, 0);
  const notes = handoffs(lead.session);
  const seenSteps = new Set();
  let step;
  for (const event of events(lead.session)) {
    if (event.type === 'step/start') step = event.seq;
    if (event.type === 'user/message' && event.data.source.kind === 'harness-task-continuity') {
      assert.ok(!seenSteps.has(step), `Duplicate standard and Team notices in step ${step}`);
      seenSteps.add(step);
      assert.ok(event.data.content.filter(b => b.text?.includes('Team follow-up:')).length <= 1);
    }
  }
  const reminders = notes.filter(e => JSON.stringify(e.data.content).includes('verify result'));
  const checks = notes.filter(e => JSON.stringify(e.data.content).includes('check actual delivery'));
  assert.ok(notes.every(e => e.seq < proof.seq), 'No reminders after visible delivery');
  const resumed = await reopen();
  assert.equal((await call('team_overview', { task: task.id })).tasks[0].phase, 'delivered');
  assert.equal(ctx.agents.get(child), undefined);
  // A correction after delivery must re-open the original card, not make a second worker or card.
  const beforeCorrection = resumed.session.seq;
  const stale = driver.plan(specialist, 'team_update', { task: review.ref, action: 'submit', result: 'Late stale total: 36' });
  const newAssignment = await call('team_assign', { task: review.ref, message: 'Add the missing row 4.' }, 'Adjust the verified total.');
  assert.equal(newAssignment.notification, 'accepted', JSON.stringify(newAssignment));
  assert.equal(newAssignment.code, undefined, JSON.stringify(newAssignment));
  const edits = events(resumed.session).slice(beforeCorrection)
    .filter(e => e.type === 'team/task' && e.data.task.id === task.id).map(e => e.data.task);
  assert.deepEqual(edits.map(card => card.status), ['pending', 'pending', 'in_progress']);
  assert.equal(edits[0].description, delivered.description, 'Reopen before modifying the completed task');
  assert.ok(edits[1].description.includes('Add the missing row 4.'));
  assert.equal(edits[2].ownerId, child);
  assert.equal(stale().reason, 'revision_changed');
  const updated = (await call('team_overview', { task: task.id })).tasks[0];
  assert.equal(updated.ref, newAssignment.task);
  assert.notEqual(updated.ref, review.ref);
  assert.equal(updated.phase, 'working');
  assert.equal(updated.status, 'in_progress');
  assert.equal(updated.result, undefined);
  assert.equal(ctx.agentTeams.getTask(resumed, task.id).ownerId, child);
  assert.equal(ctx.agentTeams.listTasks(resumed).length, 1);
  await ctx.agentTeams.setEnabled(resumed, false);
  await checkRole(ctx, resumed, 'off');
  await extension.dispose();
  assert.equal(ctx.tools.get('agent_read', resumed), undefined);
  assert.ok(ctx.tools.get('session_event_read', resumed));
  assert.deepEqual([reminders.length, checks.length], [1, 1], JSON.stringify(notes.map(e => [e.seq, e.data.source.summary])));
  assert.ok(JSON.stringify(reminders[0].data.content).includes(task.id));
  assert.ok(checks[0].data.source.summary.startsWith('Team follow-up · turn '));
});
