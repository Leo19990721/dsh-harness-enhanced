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
  plan(name, tool, args = {}, pause) {
    const action = { id: randomUUID(), tool, args, pause };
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

async function host(t, entry, { defaultEnabled = false, restore } = {}) {
  const root = restore?.root ?? join(tmpdir(), randomUUID());
  const ctx = new Context();
  ctx.baseUrl = anchor;
  let handle;
  let closed = false;
  async function close() {
    if (closed) return;
    closed = true;
    try {
      if (handle) {
        await ctx.subagents.drainDescendants([handle.agent]);
        await handle.dispose();
      }
    } finally { await ctx.fiber.dispose(); }
  }
  t.after(close);
  for (const [key, settings] of [
    ['llm'], ['session-store'], ['session-projection'], ['system-prompt'], ['tools'], ['tool-registry-native'], ['agent'],
    ['fs-local'], ['working-directory', { defaultDirectory: tmpdir() }],
    ['storage'], ['storage-json', { root: join(root, 'storage') }], ['storage-domain', { backend: 'json' }],
    ['session-persistence-jsonl', { root: join(root, 'sessions'), compression: 'none' }],
    ['session-data-persisted'], ['session-query-sqlite', { path: ':memory:', openAt: 'startup' }], ['tool-session-query'],
    ['user-approval'],
    ['subagent'], ['subagent-spawn-in-process'], ['tool-subagent', { provider: 'spawn' }], ['tool-subagent-control'],
    ['agent-team', { defaultEnabled }], ['tool-agent-team'], ['agent-loop'],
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
  handle = restore ? await ctx.agents.resume({ resumeSessionId: restore.id, agentOptions: model })
    : await ctx.agents.create({ sessionId: randomUUID(), meta: { cwd: tmpdir() }, agentOptions: model });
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
  async function cold() {
    const id = handle.agent.id;
    await close();
    const restored = await host(t, entry, { defaultEnabled, restore: { root, id } });
    assert.equal(restored.driver.requests.length, 0, 'Restoring the Host cannot initiate a turn');
    assert.equal(restored.lead.status, 'idle');
    return restored;
  }
  return { ctx, driver, lead: handle.agent, turn, call, reopen, cold, extension };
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

function labelStamp(ctx, lead) {
  const snapshot = ctx.sessionProjections.getProjections(lead.session, ['harnessTeamLabels']);
  assert.equal(snapshot.asOfSeq, lead.session.seq - 1);
  const value = snapshot.values.harnessTeamLabels;
  assert.ok(Number.isSafeInteger(value) && value >= 0, 'Only a numeric refresh signal may reach the wire');
  return value;
}

test('Native default-on stores its mode before the first prompt, and restoration respects an explicit off', async t => {
  const h = await host(t, enhanced, { defaultEnabled: true });
  const modes = events(h.lead.session).filter(e => e.type === 'team/mode');
  assert.equal(h.driver.requests.length, 0);
  assert.deepEqual(modes.map(e => e.data.enabled), [true]);
  const initial = labelStamp(h.ctx, h.lead);
  assert.ok(initial > 0);
  assert.ok(!Array.from(h.ctx.sessionProjections.summaryKeys()).includes('harnessTeamLabels'));
  await h.ctx.agentTeams.setEnabled(h.lead, false);
  assert.equal(labelStamp(h.ctx, h.lead), 0);
  const restored = await h.cold();
  assert.equal(labelStamp(restored.ctx, restored.lead), 0);
  await checkRole(restored.ctx, restored.lead, 'off');
  t.diagnostic(`Native default-on: team/mode @${modes[0].seq}, initial stamp ${initial}`);
});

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
  // Same isolated composition and prompt on 83ee858 (0.1.60), not token estimates.
  const bytes = row => Buffer.byteLength(row.projected);
  t.diagnostic(`Delta from 0.1.60 UTF-8: off ${bytes(off) - 9257} B, on ${bytes(on) - 14772} B, lead role ${Buffer.byteLength(on.role) - 704} B`);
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
  const beforeAcceptance = labelStamp(ctx, lead);
  let atResult;
  const stop = ctx.on('session/event', (session, event) => {
    if (session === lead.session && event.type === 'tool/result' && !atResult
      && session.eventAt(event.sourceEventSeqs[0]).data.name === 'team_update') {
      atResult = { stamp: labelStamp(ctx, lead), seq: event.seq };
    }
  }, { global: true });
  const accepted = await call('team_update', { task: review.ref, action: 'accept', result: 'Independently summed the entries.', delivery });
  stop();
  assert.equal(accepted.phase, 'accepted');
  assert.ok(atResult?.stamp > beforeAcceptance, JSON.stringify({ beforeAcceptance, atResult }));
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
  const beforeReply = labelStamp(ctx, lead);
  driver.push('lead', { reply: `Conclusion:\n${delivery}` });
  await turn('Show the verified answer.');
  const afterReply = labelStamp(ctx, lead);
  assert.ok(afterReply > beforeReply);
  t.diagnostic(`Label projection: accept ${beforeAcceptance} -> ${atResult.stamp}, reply ${beforeReply} -> ${afterReply}`);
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

function steer(agent, value) {
  agent.steer(createUserMessage({ source: { kind: 'user', rpcId: randomUUID() }, content: text(value) }));
}

test('Ordinary steering without a todo keeps the initial event and does not repeat the same bookmark', async t => {
  const { lead, driver, turn } = await host(t, enhanced);
  const changes = ['This is a clarification only.', 'A further note; nothing else changes.'];
  for (const change of changes) driver.push('lead', { reply: 'Working on the original.', pause: agent => steer(agent, change) });
  await turn('Reconcile the annual report.');
  const log = events(lead.session);
  const inputs = log.filter(e => e.type === 'user/message' && e.data.source.kind === 'user');
  assert.equal(inputs.length, 3);
  assert.equal(driver.requests.length, 3);
  const notices = log.filter(e => e.type === 'user/message' && e.data.source.kind === 'harness-task-continuity');
  assert.equal(notices.length, 1);
  const message = notices[0].data.content.map(b => b.text).join('');
  assert.ok(message.includes(`first owner input @${inputs[0].seq}`));
  assert.ok(!message.includes('Work snapshot:'));
  assert.equal(log.filter(e => e.type === 'turn/start').length, 1);
});

test('Ordinary mode preserves a return point for interrupted work without a Team board or an extra turn', async t => {
  const { ctx, lead, driver, turn } = await host(t, enhanced);
  await ctx.plugin(await native('dsh-tool-todo'), { allowParallelInProgress: true, reminder: { enabled: false } }).await();
  const label = 'Original confidential working label ' + randomUUID();
  const question = 'Side question: when is lunch?';
  const write = driver.plan('lead', 'todo_write', { todos: [{ content: label, status: 'in_progress' }] });
  const finish = driver.plan('lead', 'todo_write', { todos: [{ content: label, status: 'completed' }] });
  const stop = ctx.on('tools/result', exec => {
    if (exec.name !== 'todo_write') return;
    stop();
    steer(lead, question);
  });
  await turn('Review the annual report.');
  write(); finish();
  const log = events(lead.session);
  const first = log.find(e => e.type === 'todo/write');
  assert.equal(log.filter(e => e.type === 'turn/start').length, 1);
  assert.equal(log.filter(e => e.type === 'todo/write').length, 2);
  assert.equal(driver.requests.length, 3);
  const { messages } = driver.requests[1].request;
  assert.ok(messages.some(m => m.source?.kind === 'user' && m.content.some(b => b.text === question)));
  const notices = messages.filter(m => m.source?.kind === 'harness-task-continuity');
  assert.equal(notices.length, 1);
  const notice = notices[0].content.map(b => b.text).join('');
  assert.ok(notice.includes(`todo/write @${first.seq}`));
  assert.match(notice, /in_progress \[0\]/);
  assert.ok(!notice.includes(label));
  assert.match(notice, /arrival order does not set priority/i);
  assert.ok(!log.some(e => e.type.startsWith('team/')));
  assert.equal(handoffs(lead.session).length, 0);
  t.diagnostic(`Ordinary steering: ${Buffer.byteLength(notice)} notice bytes, ${driver.requests.length} steps including both todo writes`);
});

test('Ten steering inputs and two real handoffs arrive together; pausing publication leaves the other results intact', async t => {
  const { ctx, driver, lead, turn, call } = await host(t, enhanced);
  await ctx.agentTeams.setEnabled(lead, true);
  const upload = await call('team_assign', { subject: 'Publish', description: 'Prepare for upload only.',
    owner: 'publisher', create: true, priority: 'high' }, 'Prepare the report, hold the upload until instructed.');
  assert.equal(upload.notification, 'accepted');
  const start = lead.session.seq;
  const release = Promise.withResolvers();
  const submissions = ['writer', 'designer'].map((owner, i) => {
    const subject = ['Annual summary', 'Slide layout'][i];
    const assigned = driver.plan('lead', 'team_assign', { subject, description: `Verify ${subject}`, owner, create: true });
    const result = `${subject}: ${randomUUID()}`;
    const submitted = driver.plan(owner, 'team_update', { task: `task-${i + 2}@2`, action: 'submit', result }, () => release.promise);
    const sent = driver.plan(owner, 'send_message', { agent: 'lead', message: result });
    return { assigned, submitted, sent, result, owner };
  });
  const inputs = ['Keep the title.', 'Use last year’s data.', 'Verify the chart.', 'Preserve the footer.',
    'Do not change slide 3.', 'Pause publication only.', 'Keep working on layout.', 'Check the source date.',
    'Show me the summary first.', 'One side question: when is lunch?'];
  let parallel;
  // Both workers are resident while the lead is mid-generation. Release their replies
  // into the same inbox as the owner's steering, without timers or manufacturing events.
  driver.push('lead', { reply: 'Checking both drafts.', pause: async agent => {
    parallel = ctx.subagents.capacityOf(agent).running;
    for (const value of inputs) steer(agent, value);
    release.resolve();
    await ctx.subagents.waitForTreeWork(agent);
  } });
  const pause = driver.plan('lead', 'team_update', { task: upload.task, action: 'pause', result: 'Pause publication only.' });
  const board = driver.plan('lead', 'team_overview');
  try { await turn('Review the annual summary and slide layout in parallel.'); }
  finally { release.resolve(); }
  assert.equal(parallel, 2);
  assert.equal(pause().phase, 'paused');
  const rows = board().tasks;
  assert.equal(rows.length, 3);
  assert.equal(rows.find(row => row.owner === 'publisher').phase, 'paused');
  const batch = events(lead.session).slice(start);
  const steered = batch.filter(e => e.type === 'user/message' && e.data.source.kind === 'user').slice(1);
  assert.deepEqual(steered.map(e => e.data.content[0].text), inputs);
  const replies = batch.filter(e => e.type === 'user/message' && e.data.source.kind === 'agent-message');
  assert.equal(replies.length, 2);
  const mixed = [...steered, ...replies];
  const step = e => batch.findLast(x => x.type === 'step/start' && x.seq < e.seq)?.seq;
  assert.equal(new Set(mixed.map(step)).size, 1, 'Inputs and both receipts were admitted in the same step');
  const notices = batch.filter(e => e.type === 'user/message' && e.data.source.kind === 'harness-task-continuity' && step(e) === step(steered[0]));
  assert.equal(notices.length, 1);
  const notice = notices[0].data.content.map(b => b.text).join('');
  const receipts = batch.filter(e => e.type === 'user/message' && step(e) === step(steered[0])
    && ['agent-message', 'subagent-settled'].includes(e.data.source.kind));
  assert.equal(new Set(receipts.map(e => e.data.source.senderSessionId)).size, 2);
  assert.ok(notice.includes(`${receipts.length} child receipts`));
  assert.ok(notice.includes('distinct senders: 2'));
  assert.match(notice, /arrival order does not set priority/i);
  assert.match(notice, /Work snapshot:/);
  for (const label of ['task-2@3 review', 'task-3@3 review', 'task-1@2 working high']) {
    assert.equal(notice.split(label).length, 2, `Expected ${label} exactly once`);
  }
  assert.ok(inputs.every(value => !notice.includes(value)));
  assert.ok(submissions.every(sub => !notice.includes(sub.result)));
  assert.ok(driver.requests.some(r => r.name === 'lead' && r.action?.args?.action === 'pause'
    && [...mixed, ...notices].every(e => r.request.messages.some(m => m.id === e.data.id))));
  assert.equal(batch.filter(e => e.type === 'turn/start').length, 1);
  for (const { owner, assigned, submitted, sent, result } of submissions) {
    assert.equal(assigned().notification, 'accepted');
    assert.equal(submitted().phase, 'review');
    sent();
    const row = rows.find(r => r.owner === owner);
    assert.equal(row.phase, 'review');
    assert.equal(row.result, result);
    const id = await ctx.subagents.resolveName(lead, owner);
    assert.ok(replies.some(e => e.data.source.senderSessionId === id && e.data.content.some(b => b.text === result)));
  }
  const attempts = driver.requests.length;
  const rejected = await call('team_assign', { task: upload.task, message: 'Try again.' }, 'What is on hold?');
  assert.equal(rejected.code, 'TEAM_RESUME_REQUIRED');
  assert.ok(driver.requests.slice(attempts).every(r => r.name === 'lead'));
  t.diagnostic(`Mixed step ${step(steered[0])}: ${steered.length} inputs + ${replies.length} replies; ${batch.filter(e => e.type === 'step/start').length} lead steps, ${Buffer.byteLength(notice)} notice bytes`);
});

async function ownerInput(h, value) {
  const start = h.lead.session.seq;
  await h.turn(value);
  const entry = events(h.lead.session).slice(start).find(e => e.type === 'user/message'
    && e.data.source.kind === 'user' && e.data.content[0]?.text === value);
  assert.ok(entry);
  return entry.seq;
}

test('Board guard also governs automatic snapshots when an owner interjects during a real child handoff', async t => {
  const { ctx, lead, driver, turn, call } = await host(t, enhanced);
  await ctx.agentTeams.setEnabled(lead, true);
  const card = await call('team_assign', { ...taskSpec, owner: specialist, create: true }, prompt);
  assert.equal(card.notification, 'accepted');
  const visible = await call('team_assign', { subject: 'Layout', description: 'Verify layout.', owner: 'designer', create: true });
  assert.equal(visible.task, 'task-2@2');
  async function receive(withOwner) {
    const start = lead.session.seq;
    const release = Promise.withResolvers();
    const sent = driver.plan(specialist, 'send_message', { agent: 'lead', message: 'Evidence arrived.' }, () => release.promise);
    const ask = driver.plan('lead', 'send_message', { agent: specialist, message: 'Report your progress.' });
    driver.push('lead', { reply: 'Reviewing.', pause: async agent => {
      if (withOwner) steer(agent, 'One more note about the deadline.');
      release.resolve();
      await ctx.subagents.waitForTreeWork(agent);
    } });
    try { await turn('Check the latest progress.'); } finally { release.resolve(); }
    ask(); sent();
    const notes = events(lead.session).slice(start).filter(e => e.type === 'user/message' && e.data.source.kind === 'harness-task-continuity');
    const value = notes.flatMap(e => e.data.content.map(b => b.text)).join('\n');
    assert.match(value, withOwner ? /child receipts? arrived with owner input/ : /handoff or notification/i);
    return value;
  }
  assert.match(await receive(true), /Work snapshot:.*task-1@2/);
  assert.match(await receive(false), /Team board:[\s\S]+task-1/);
  let hits = 0;
  const stop = lead.ctx.tools.guard(exec => {
    if (exec.name === 'team_task_list') { hits++; return 'Board hidden for the current agent'; }
  });
  try {
    for (const withOwner of [true, false]) {
      const before = hits;
      const restricted = await receive(withOwner);
      assert.doesNotMatch(restricted, /Work snapshot:|Team follow-up:|Team board:|task-[12]|Verify subtotal|Layout/);
      assert.ok(hits > before, 'The notification path must consult the actual agent guard');
    }
  } finally { stop(); }
  const hideCard = lead.ctx.tools.guard(exec => {
    if (exec.name === 'team_task_get' && exec.arguments.task_id === 'task-1') {
      hits++;
      return 'Hide the first card only';
    }
  });
  try {
    for (const withOwner of [true, false]) {
      const before = hits;
      const restricted = await receive(withOwner);
      assert.doesNotMatch(restricted, /task-1|Verify subtotal/);
      assert.ok(hits > before, 'The automatic board must check the individual task');
      assert.match(restricted, withOwner ? /Work snapshot:.*task-2@2/ : /Team board:[\s\S]+task-2/);
    }
  } finally { hideCard(); }
  assert.match(await receive(true), /Work snapshot:.*task-1@2/);
});

test('Explicit follow-up sources exclude a later side question, retain the named owner and survive a fresh host', async t => {
  const h = await host(t, enhanced);
  await h.ctx.agentTeams.setEnabled(h.lead, true);
  const initial = await h.call('team_assign', { ...taskSpec, owner: specialist, create: true }, prompt);
  const id = await h.ctx.subagents.resolveName(h.lead, specialist);
  const b = await ownerInput(h, 'Add a fourth row to the sum.');
  const c = await ownerInput(h, 'The fourth row is 9. Keep the number format.');
  const unrelated = await ownerInput(h, 'What time is the staff meeting?');
  const args = { task: initial.task, message: 'Check all four rows again.', sourceSeq: c, sourceSeqs: [b, c] };
  const first = h.driver.plan('lead', 'team_assign', args);
  const retry = h.driver.plan('lead', 'team_assign', args);
  const start = h.driver.requests.length;
  await h.turn('Was the agenda sent?');
  assert.equal(first().notification, 'accepted', JSON.stringify(first()));
  assert.equal(retry().replayed, true, JSON.stringify(retry()));
  const childSteps = h.driver.requests.slice(start).filter(r => r.name === specialist);
  assert.equal(childSteps.length, 1, 'A repeated instruction in this turn must not wake the owner twice');
  const message = childSteps[0].request.messages.findLast(m => m.source?.kind === 'agent-message');
  assert.ok(JSON.stringify(message.content).includes('Check all four rows again.'));
  assert.ok(JSON.stringify(message.content).includes(`Related seq: ${b}, ${c}.`));
  const restored = await h.cold();
  const detail = (await restored.call('team_overview', { task: 'task-1' })).tasks[0];
  assert.equal(detail.ref, first().task);
  assert.equal(detail.sourceSeq, initial.sourceSeq);
  assert.equal(detail.latestSeq, c);
  assert.deepEqual(detail.sourceSeqs, [initial.sourceSeq, b, c]);
  assert.ok(!detail.sourceSeqs.includes(unrelated));
  assert.equal(restored.ctx.agentTeams.getTask(restored.lead, detail.id).ownerId, id);
  assert.equal(restored.ctx.agents.get(id), undefined);
  const unlinked = await restored.call('team_assign', { task: detail.ref, message: 'Recheck the same evidence.' }, 'When is lunch?');
  assert.equal(unlinked.notification, 'accepted');
  const after = (await restored.call('team_overview', { task: detail.id })).tasks[0];
  assert.deepEqual(after.sourceSeqs, detail.sourceSeqs, 'A routine verification must not silently adopt an unrelated question');
  assert.equal(after.latestSeq, c);
});

test('Project decisions and progress survive switches and a fresh Host; only lead can revise or withdraw', async t => {
  let h = await host(t, enhanced);
  await h.ctx.agentTeams.setEnabled(h.lead, true);
  const assigned = await h.call('team_assign', { owner: 'editor', create: true, subject: 'Staff profiles',
    description: 'Refresh ten profiles, retaining the approved slide.' }, 'Keep version 2 available and revise all ten profiles.');
  const task = assigned.task, key = 'style';
  const original = assigned.sourceSeq;
  const firstSource = await ownerInput(h, 'Use the approved outline and titles.');
  const decision = { task, action: 'decision', key, result: 'Keep original titles.', sourceSeqs: [firstSource] };
  const first = await h.call('team_update', decision);
  assert.ok(first.ok && Number.isSafeInteger(first.decisionSeq), JSON.stringify(first));
  const correction = await ownerInput(h, 'Use short titles but keep outline 2. Only the first profile has changed.');
  const current = { ...decision, result: 'Use short titles.', expectedSeq: first.decisionSeq, sourceSeqs: [firstSource, correction] };
  const revised = await h.call('team_update', current);
  assert.ok(revised.ok && revised.decisionSeq > first.decisionSeq, JSON.stringify(revised));
  const plan = { task, action: 'plan', baseline: 'Approved slide v2', next: 'Revise the remaining nine profiles.',
    due: 'Before the 10:00 review', scope: { total: 10, done: 1, confirmed: 10, verified: 0 }, sourceSeqs: [correction] };
  assert.equal((await h.call('team_update', plan)).ok, true);
  const inspect = async () => {
    const view = await h.call('team_overview');
    assert.equal(view.decisions.length, 1);
    const choice = view.decisions[0];
    assert.equal(choice.key, key);
    assert.equal(choice.text, current.result);
    assert.deepEqual(choice.sourceSeqs, current.sourceSeqs);
    assert.equal(choice.decisionSeq, revised.decisionSeq);
    const card = (await h.call('team_overview', { task })).tasks[0];
    assert.deepEqual(card.scope, plan.scope);
    assert.deepEqual(card.sourceSeqs, [original, correction]);
    for (const field of ['baseline', 'next', 'due']) assert.equal(card[field], plan[field]);
    return choice;
  };
  const shared = await inspect();
  const unrelated = await h.ctx.agents.create({ sessionId: randomUUID(), meta: { cwd: tmpdir() }, agentOptions: model });
  try {
    await h.ctx.agentTeams.setEnabled(unrelated.agent, true);
    const overview = h.driver.plan('lead', 'team_overview');
    unrelated.agent.followup(createUserMessage({ source: {kind:'user', rpcId:randomUUID()}, content: text('What is our style?') }));
    await unrelated.agent.whenIdle();
    assert.deepEqual(overview().decisions, []);
    assert.deepEqual(overview().tasks, []);
    assert.ok(!JSON.stringify(overview()).includes(shared.text));
  } finally { await unrelated.dispose(); }
  const hide = h.lead.ctx.tools.guard(e => e.name === 'team_task_get' && e.arguments.task_id === shared.task
    ? 'Decision source card is not available' : undefined);
  try {
    const limited = await h.call('team_overview');
    assert.ok(!JSON.stringify(limited).includes(shared.text));
    assert.deepEqual(limited.decisions, []);
  } finally { hide(); }
  const falseSource = events(h.lead.session).find(e => e.type === 'assistant/message').seq;
  const untrusted = await h.call('team_update', { ...decision, key: 'fabricated', sourceSeqs: [falseSource] });
  assert.equal(untrusted.ok, false, 'An assistant message must not become a direct user source');
  const guard = h.lead.ctx.tools.guard(e => e.name === 'team_task_update' ? 'Project is read only' : undefined);
  try {
    for (const args of [{ ...plan, next: 'Overwritten' }, { ...current, expectedSeq: shared.decisionSeq, result: 'Overwritten' }]) {
      const blocked = h.driver.plan('lead', 'team_update', args);
      await h.turn();
      assert.ok(blocked(true).isError || blocked(true).value?.ok === false, 'Restricted native updates must also protect project metadata');
    }
  } finally { guard(); }
  await inspect();
  const memberView = h.driver.plan('editor', 'team_overview');
  const badPlan = h.driver.plan('editor', 'team_update', { ...plan, scope: { total: 10, done: 10 } });
  const revoke = { task, action: 'withdraw', key, expectedSeq: revised.decisionSeq };
  const badRevoke = h.driver.plan('editor', 'team_update', revoke);
  await h.call('send_message', { agent: 'editor', message: 'Check current style and progress.' });
  assert.deepEqual(memberView().decisions, [shared]);
  for (const blocked of [badPlan, badRevoke]) assert.ok(blocked(true).isError || blocked(true).value?.ok === false);
  await h.ctx.agentTeams.setEnabled(h.lead, false);
  await checkRole(h.ctx, h.lead, 'off');
  const start = h.driver.requests.length;
  await h.turn('How late is the meeting?');
  assert.equal(h.driver.requests.length, start + 1, 'Team off must not wake specialists or add a closing step');
  await h.ctx.agentTeams.setEnabled(h.lead, true);
  await inspect();
  h = await h.cold();
  await inspect();
  const stale = await h.call('team_update', { ...revoke, expectedSeq: first.decisionSeq });
  assert.equal(stale.ok, false);
  assert.deepEqual((await h.call('team_overview')).decisions, [shared]);
  const paused = await h.call('team_update', { task, action: 'pause', result: 'Wait for the final roster.' });
  assert.equal(paused.phase, 'paused');
  const withdrawn = await h.call('team_update', revoke, 'Withdraw the title rule; do not resume editing.');
  assert.equal(withdrawn.ok, true, JSON.stringify(withdrawn));
  const after = await h.call('team_overview');
  assert.deepEqual(after.decisions, []);
  assert.equal(after.tasks[0].phase, 'paused');
  assert.ok(h.driver.requests.every(r => r.name === 'lead'));
  h = await h.cold();
  const restored = await h.call('team_overview');
  assert.deepEqual(restored.decisions, []);
  assert.equal(restored.tasks[0].phase, 'paused');
  const taskCopy = (await h.call('team_overview', { task })).tasks[0];
  assert.equal(taskCopy.baseline, plan.baseline);
  assert.deepEqual(taskCopy.scope, plan.scope);
  assert.ok(h.driver.requests.every(r => r.name === 'lead'));
});

test('Partial verified preview can be shown without silently completing the other nine items', async t => {
  const h = await host(t, enhanced);
  await h.ctx.agentTeams.setEnabled(h.lead, true);
  const assigned = await h.call('team_assign', { ...taskSpec, owner: specialist, create: true }, 'Update ten items. Show me an example first.');
  const scope = { total: 10, done: 1, confirmed: 10, verified: 1 };
  const baseline = 'Use approved draft v2 while optimizing.';
  const plan = await h.call('team_update', { task: assigned.task, action: 'plan', baseline, scope, next: 'Prepare nine more items.' });
  assert.equal(plan.ok, true);
  const submit = h.driver.plan(specialist, 'team_update', { task: assigned.task, action: 'submit', result: 'Preview 1 of 10 checked.' });
  await h.call('send_message', { agent: specialist, message: 'Submit only the requested preview.' });
  assert.equal(submit().phase, 'review');
  const delivery = 'Preview: item 1 verified; nine remain.';
  const accepted = await h.call('team_update', { task: submit().task, action: 'accept', result: 'Checked this preview only.', delivery });
  assert.equal(accepted.phase, 'accepted');
  h.driver.push('lead', { reply: delivery });
  await h.turn('Show the example.');
  const cold = await h.cold();
  const item = (await cold.call('team_overview', { task: 'task-1' })).tasks[0];
  assert.equal(item.phase, 'delivered');
  assert.deepEqual(item.scope, scope);
  assert.equal(item.baseline, baseline);
  const open = await cold.call('team_overview');
  assert.ok(open.tasks.some(t => t.id === item.id && t.remaining === 9 && t.scope?.total - t.scope?.done === 9), JSON.stringify(open));
  const correction = await cold.call('team_assign', { task: item.ref, message: 'Improve the draft separately.' }, 'Keep the preview while refining.');
  assert.equal(correction.notification, 'accepted');
  const next = (await cold.call('team_overview', { task: item.id })).tasks[0];
  assert.equal(next.phase, 'working');
  assert.equal(next.reworks, 1);
  assert.equal(next.baseline, baseline);
  assert.equal(next.delivery, undefined);
  assert.deepEqual(next.previousDelivery, { line: delivery, seq: item.deliveredAt, revision: 3 });
  const restored = await cold.cold();
  const latest = (await restored.call('team_overview', { task: item.id })).tasks[0];
  assert.deepEqual(latest.previousDelivery, next.previousDelivery);
  assert.equal(latest.baseline, baseline);
  assert.equal(latest.reworks, 1);
  assert.equal(latest.remaining, 9);
});
