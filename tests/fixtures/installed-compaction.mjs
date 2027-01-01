// Run through Electron as Node, with the signed installation supplied as the only DSH API source.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { createRequire, registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { create as tar } from 'tar';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { test } from 'node:test';
import { failureProof } from '../../failure-proof.js';
import { recoverFailedText } from '../../failed-message.js';
import { previewSwitch, registerContextHost } from '../../compaction/context-host.js';
import { activePressure } from '../../compaction/compaction.js';

const root = resolve(process.argv[2]);
const require = createRequire(join(root, 'package.json'));
// Resolve local-bundle imports using the same installation fallback as DSH.
const anchor = pathToFileURL(join(root, 'package.json')).href;
registerHooks({ resolve(specifier, context, nextResolve) {
  if (specifier.startsWith('@deepseek-ai/') && context.parentURL?.startsWith(new URL('../../', import.meta.url).href)) {
    return nextResolve(specifier, { ...context, parentURL: anchor });
  }
  return nextResolve(specifier, context);
} });
const fromDsh = name => import(pathToFileURL(require.resolve(`@deepseek-ai/${name}`)).href);
const [cordis, loader, llm, projections, prompt, tools, agents, loop, meter,
  commands, presets, retry, boot, include] = await Promise.all([
  'cordis', 'cordis-plugin-loader', 'dsh-llm', 'dsh-session-projection', 'dsh-system-prompt',
  'dsh-tools', 'dsh-agent', 'dsh-agent-loop', 'dsh-token-meter',
  'dsh-commands', 'dsh-agent-preset-registry', 'dsh-llm-retry', 'dsh-app-boot', 'cordis-plugin-include',
].map(fromDsh));
const runtime = require('./package.json');
assert.equal(runtime.name, '@deepseek-ai/dsh-desktop-runtime');
assert.equal(boot.getDshRuntimeVersion(), runtime.version);
assert.equal(require('@deepseek-ai/dsh/package.json').version, runtime.version);
console.log(`Installed DSH ${runtime.version}`);
const text = value => [{ type: 'text', text: value }];
const user = value => llm.createUserMessage({ source: { kind: 'user', rpcId: randomUUID() }, content: text(value) });
const visible = message => message.content.map(block => block.text ?? '').join('');
const chars = tokens => 'note'.repeat(tokens);
const SYSTEM = 'Fixture system prompt';
const ASTRA = 'gpt-test-astra';
const SOL = 'gpt-test-sol';
const SMALL = 'gpt-test-small';
const W = 272_000;
const AFTER_COMPACT = 190_400;
const CODEX_LINE = 244_800;
const BAND = 184_960;
const codeOf = session => session.snapshotEvents().at(-1)?.data.reason?.error?.code;
const events = (session, type) => session.snapshotEvents().filter(event => event.type === type);
const append = { surfaceOp: 'append' };
const backendUrl = new URL('../../compaction/compaction-backend.js', import.meta.url);
const packUrl = new URL('../../cordis.patch.yml', import.meta.url);
const parse = include.parseEntryYaml ?? (text => require('js-yaml').load(text, { schema: include.entryListSchema }));
const load = async url => parse(await readFile(url, 'utf8'));
// Follow the installation's own composition. Mount just the required providers,
// never the Desktop profile or its credentials/persistence rows.
const baseRows = boot.composeEntries([await load(join(root, 'node_modules', '@deepseek-ai', 'dsh-base', 'cordis.patch.yml'))]);
const fromBase = row => import(pathToFileURL(require.resolve(row.name)).href);
const sessions = await fromBase(baseRows.find(row => row.id === 'session'));
const dataProviders = await Promise.all(baseRows.filter(row => row.id === 'session-data-persisted').map(fromBase));
const nativeTools = await fromBase(baseRows.find(row => /^tool-(registry|executor)-native$/.test(row.id)));
// The newer stock engine uses min(90% of the window, window - 32768),
// without subtracting the output cap, and quotes recent history by default.
const quotesHistory = !!(await fromDsh('dsh-compaction-basic')).default.Config.dict?.retainTail;

class Adapter extends llm.LlmAdapter {
  ordinary = [];
  summaries = [];
  resolutions = 0;
  overflows = 0;
  failures = 0;
  failSummary = false;
  toolSteps = 0;
  usage;
  toolUpdate;
  outputCap = 128_000;
  providerRetryPolicy() { return llm.resolveRetryPolicy(this.retryPolicy ?? { mode: 'always', backoff: { initialDelayMs: 1, maxDelayMs: 1, jitterRatio: 0 } }, 'fixture'); }
  async resolveModel(provider, id) {
    this.resolutions++;
    return { provider, id, name: id, context: { contextWindow: this.window ?? (id === SOL ? 500_000 : id === SMALL ? 100_000 : W) },
      defaultMaxTokens: this.outputCap, inputModalities: ['text'], ...(this.toolUpdate ? { toolUpdate: this.toolUpdate } : {}),
      ...(this.reasoning ? { reasoning: this.reasoning } : {}) };
  }
  async *stream(request) {
    const auxiliary = request.purpose === 'compaction';
    (auxiliary ? this.summaries : this.ordinary).push(request);
    if (auxiliary) await this.onSummary?.(request);
    else await this.onOrdinary?.(request);
    if (auxiliary && this.failSummary) throw new llm.LlmError('summary failed in fixture', 'SERVER');
    if (!auxiliary && this.overflows > 0) {
      this.overflows--;
      throw new llm.LlmError('synthetic provider context overflow', 'CONTEXT_WINDOW_EXCEEDED');
    }
    if (!auxiliary && this.failures > 0) {
      this.failures--;
      throw new llm.LlmError('synthetic upstream failure', 'SERVER');
    }
    const step = this.toolSession ? this.ordinary.filter(row => row.sessionId === this.toolSession).length : this.ordinary.length;
    const call = !auxiliary && (!this.toolSession || this.toolSession === request.sessionId) && step <= this.toolSteps;
    const block = call
      ? { type: 'tool-call', id: llm.ToolCallId(`step-${step}`), name: 'read_fixture', arguments: '{}', ...this.toolCall }
      : { type: 'text', text: auxiliary ? 'Fixture checkpoint' : 'OK' };
    const queue = call && step === 1 && this.upgradeArchive;
    if (queue) {
      yield { type: 'block-start', index: 0, blockType: 'tool-call' };
      yield { type: 'block-end', index: 0, block: { type: 'tool-call', id: llm.ToolCallId('install-1'), name: 'safe_idle_plugin_upgrade',
        arguments: JSON.stringify({ action: 'install_bundle', paths: [this.upgradeArchive], ...(this.upgradeInterrupt !== undefined && { interrupt: this.upgradeInterrupt }) }) } };
    }
    yield { type: 'block-start', index: queue ? 1 : 0, blockType: block.type };
    yield { type: 'block-end', index: queue ? 1 : 0, block };
    if (!auxiliary && this.usage) yield { type: 'usage', usage: this.usage };
    yield { type: 'finish', reason: { kind: call ? 'tool-calls' : 'stop' } };
  }
}

const presetOf = ({ stockOnly = false, pruner = true, compactionConfig } = {}) => ({
  id: 'fixture', plugins: [{ id: 'compaction', name: 'cordis:group', group: true, isolate: { compaction: true, toolResultPruner: true }, config: [
    { id: 'compaction-basic', name: stockOnly ? '@deepseek-ai/dsh-compaction-basic' : backendUrl.href, config: compactionConfig },
    { id: 'command-compact', name: '@deepseek-ai/dsh-command-compact' },
    ...(pruner ? [{ id: 'tool-result-pruner', name: '@deepseek-ai/dsh-compaction-tool-result-pruner' }] : []),
  ] }],
});

async function mountProviders(ctx) {
  for (const plugin of [llm.default, ...dataProviders.map(row => row.default), sessions.default, projections.default, tools.default, nativeTools, agents.default, meter.default, commands.default, retry]) {
    if (plugin === tools.default) await ctx.plugin(prompt.default, { personaPrefix: SYSTEM });
    await ctx.plugin(plugin);
  }
  await ctx.plugin(presets.default, { default: 'fixture' });
}

async function harness(t, options = {}) {
  const ctx = new cordis.Context();
  ctx.baseUrl = anchor;
  t.after(() => ctx.fiber.dispose());
  await ctx.plugin(loader.default);
  ctx.loader.builtins.group = loader.Group;
  await mountProviders(ctx);
  return attachFixture(ctx, options);
}

async function attachFixture(ctx, options = {}, preset = presetOf(options)) {
  const unregister = await ctx.agentPresets.register(preset);
  const roster = await ctx.agentPresets.list();
  assert.deepEqual(roster, [{ id: 'fixture' }]);
  const adapter = new Adapter();
  adapter.retryPolicy = options.retryPolicy;
  const provider = options.provider ?? 'codex';
  ctx.llm.registerAdapter([provider], adapter);
  await ctx.plugin(loop.default);
  async function create(turns = [], model = ASTRA) {
    return (await createHandle(turns, model)).agent;
  }
  async function createHandle(turns = [], model = ASTRA) {
    const sessionId = `fixture-${randomUUID()}`;
    return startFixture(ctx, { sessionId, seed: await history(ctx, sessionId, turns), agentOptions: { provider, model,
      ...(options.effort ? { reasoningEffort: options.effort } : {}) },
      async setup(agentCtx) { await ctx.agentPresets.mount(agentCtx, 'fixture'); } });
  }
  return { ctx, adapter, create, createHandle, unregister };
}

// DSH 0.4 only allows empty sessions through agents.create. Give imported
// events to the native data service and transfer its writer to the Agent.
async function startFixture(ctx, { sessionId, seed, ...options }) {
  if (!seed?.length) return ctx.agents.create({ sessionId, ...options });
  if (typeof ctx.agents.createFromData !== 'function' || !ctx.get('sessionData')) {
    return ctx.agents.create({ sessionId, seed, ...options });
  }
  // Same-session history, not an inherited fork prefix.
  const data = await ctx.sessionData.create(sessionId, {}, { seed });
  return ctx.agents.createFromData(data, options);
}

async function history(ctx, sessionId, turns) {
  if (!turns.length) return;
  const provider = ctx.get('sessionData');
  if (!provider) return seedHistory(sessions.Session.create(sessionId), turns);
  const data = await provider.create(sessionId);
  try { return seedHistory(sessions.Session.fromData(data, { mode: 'create' }), turns); }
  finally { await data.close(); }
}

function seedHistory(session, turns) {
  session.append('system/message', { turn: 1, step: 1,
    message: llm.createSystemMessage(`You are an AI agent powered by DeepSeek Harness.\n\n${SYSTEM}`) }, append);
  let turn = 0;
  for (const { userTokens = 0, responseTokens = 0, result, tail, source } of turns) {
    turn++;
    session.append('turn/start', { turn });
    session.append('step/start', { turn, step: 1 });
    session.append('user/message', source ? llm.createUserMessage({ source, content: text(chars(userTokens)) }) : user(chars(userTokens)), append);
    const callId = llm.ToolCallId(`fixture-${turn}`);
    const reply = llm.createAssistantMessage({ source: { provider: 'codex', model: ASTRA }, content: [
      ...text(chars(responseTokens)), ...(result ? [{ type: 'tool-call', id: callId, name: 'fixture_tool', arguments: '{}' }] : []),
    ] });
    session.append('assistant/message', { turn, step: 1, stream: [], message: reply }, append);
    if (result) {
      session.append('tool/call', { turn, step: 1, callId, name: 'fixture_tool', arguments: '{}' });
      session.append('tool/result', { turn, step: 1, message: llm.createToolResultMessage({ callId, content: text(result), isError: false }) }, append);
    }
    session.append('step/end', { turn, step: 1 });
    if (tail) {
      session.append('step/start', { turn, step: 2 });
      session.append('assistant/message', { turn, step: 2, stream: [], message: llm.createAssistantMessage({
        source: { provider: 'codex', model: ASTRA }, content: text(tail),
      }) }, append);
      session.append('step/end', { turn, step: 2 });
    }
    session.append('turn/end', { turn, reason: { kind: 'completed' } });
  }
  return session.snapshotEvents();
}

async function send(ctx, agent, value) {
  let stop;
  const idle = new Promise((resolve, reject) => {
    const timer = setTimeout(() => { stop(); reject(new Error('fixture agent did not return idle')); }, 8_000);
    stop = ctx.on('agent/status', ({ agent: subject, status }) => {
      if (subject !== agent || status !== 'idle') return;
      clearTimeout(timer);
      stop();
      resolve();
    });
  });
  const message = user(value);
  agent.followup(message);
  await idle;
  return message.id;
}

function ordinaryInput(ctx, req) {
  const schemaTokens = req.tools?.length ? Math.ceil(JSON.stringify(req.tools).length / 4) + 4 : 0;
  return req.messages.reduce((sum, message) => sum + ctx.tokenMeter.estimateMessage(message), schemaTokens);
}

function assertHistoryUnchanged({ session }) {
  // A legacy head is normalized once by the incremental system prompt owner.
  // No history node, including the original tool or assistant, may be replaced.
  const replaced = session.snapshotEvents().filter(event => event.surfaceOp?.op === 'replace');
  assert.equal(replaced.length, session.surface.replaceGeneration);
  if (session.surface.systemNodes && replaced.length) {
    assert.deepEqual(replaced.map(e => [e.type, e.surfaceOp.startSeq, e.surfaceOp.endSeq, e.sourceEventSeqs]),
      [['system/message', 0, 0, [0]]]);
    assert.equal(replaced[0].data.message.source.kind, 'system-prompt');
  } else assert.deepEqual(replaced, []);
}

function assertAdmittedOnce(agent, id) {
  assert.equal(events(agent.session, 'user/message').filter(event => event.data.id === id).length, 1);
  assert.equal(agent.session.deriveMessages().filter(message => message.id === id).length, 1);
}

const continuitySource = 'harness-task-continuity';
const taskA = '核对甲项目的发票明细';
const taskB = '汇总乙项目的合同金额';
const writeTask = content => ({ name: 'todo_write', arguments: JSON.stringify({ todos: [{ content, status: 'in_progress' }] }) });

async function continuityHarness(t, { turns = [], steering, secondCall, compactionConfig } = {}) {
  const { ctx, adapter, create } = await harness(t, { stockOnly: true, compactionConfig });
  // Load the module namespace after the fixture's installed-package resolver is registered.
  const plugin = await import('../../task-continuity-host.js');
  await ctx.plugin(await fromDsh('dsh-tool-todo'), { allowParallelInProgress: true, reminder: { enabled: false } }).await();
  await ctx.plugin(plugin).await();
  const agent = await create(turns);
  const { session } = agent;
  if (steering) {
    const stop = ctx.on('tools/result', () => {
      stop();
      agent.steer(steering); // The first real todo/write is committed before the interruption.
    });
  }
  adapter.toolSteps = secondCall ? 2 : 1;
  adapter.onOrdinary = () => {
    const step = adapter.ordinary.length;
    if (step > 4) agent.cancel({ kind: 'user' }); // Bound a broken stop hook even if it starves timers.
    adapter.toolCall = step === 1 ? writeTask(taskA) : secondCall;
  };
  return { ctx, adapter, agent, session };
}

function assertContinuityNotice({ adapter, session }, afterSeq, requests) {
  const notice = events(session, 'user/message').find(e => e.seq > afterSeq && e.data.source.kind === continuitySource);
  assert.ok(notice, 'expected a new, committed continuity notice');
  assert.equal(notice.data.source.form, 'notice');
  assert.ok(visible(notice.data).includes(taskA));
  assert.ok(requests.some(req => req.messages.some(m => m.id === notice.data.id && visible(m).includes(taskA))),
    'the ordinary model request must contain the new notice, not merely an older todo or prompt');
  assert.equal(events(session, 'turn/end').at(-1).data.reason.kind, 'completed');
  assert.ok(adapter.ordinary.length <= 4);
  return notice;
}

test('continuity: a replacement todo after steering surfaces the dropped item before the next reply', async t => {
  const steering = user(taskB);
  const h = await continuityHarness(t, { steering, secondCall: writeTask(taskB) });
  const { ctx, agent, session, adapter } = h;
  assertAdmittedOnce(agent, await send(ctx, agent, taskA));
  assertAdmittedOnce(agent, steering.id);
  const writes = events(session, 'todo/write');
  assert.deepEqual(writes.map(e => e.data.todos.map(todo => todo.content)), [[taskA], [taskB]]);
  const interruption = events(session, 'user/message').find(e => e.data.id === steering.id);
  assert.ok(writes[0].seq < interruption.seq && interruption.seq < writes[1].seq);
  assert.equal(events(session, 'turn/start').length, 1);
  const combined = adapter.ordinary[1].messages.filter(m => m.source?.kind === continuitySource);
  assert.equal(combined.length, 1, 'one notice covers both the todo update and steering');
  assert.equal(combined[0].source.form, 'notice');
  assertContinuityNotice(h, writes[1].seq, [adapter.ordinary[2]]);
});

test('continuity: stopping after steering with an untouched open todo allows just one same-turn recheck', async t => {
  const steering = user(taskB);
  const h = await continuityHarness(t, { steering });
  const { ctx, agent, session, adapter } = h;
  assertAdmittedOnce(agent, await send(ctx, agent, taskA));
  assertAdmittedOnce(agent, steering.id);
  assert.equal(events(session, 'todo/write').length, 1);
  assert.equal(events(session, 'turn/start').length, 1);
  assert.equal(events(session, 'turn/end').length, 1);
  assert.equal(adapter.ordinary.length, 3);
  assert.ok(adapter.ordinary[1].messages.some(m => m.id === steering.id));
  const boundary = events(session, 'step/end')[1].seq;
  const notice = assertContinuityNotice(h, boundary, [adapter.ordinary[2]]);
  const queued = events(session, 'agent/inbox/spliced').filter(e => e.seq > boundary && e.data.target === 'next-step')
    .flatMap(e => e.data.inserted).filter(m => m.source.kind === continuitySource);
  assert.deepEqual(queued.map(m => m.id), [notice.data.id]);
});

test('continuity: native mid-turn compaction restores the open todo on the current or next step', async t => {
  // The stock engine has no routed header until the first request. On step two
  // it can compact the seed; a harmless read leaves one further ordinary step.
  // Keep the active prompt as a real message, not a quote inside the checkpoint.
  const h = await continuityHarness(t, { turns: [{ userTokens: 50_000, responseTokens: 50_000 }, ...(quotesHistory ? [{ userTokens: 24_000 }] : [])],
    compactionConfig: quotesHistory ? { thresholdRatio: 0.4, retainTail: true } : undefined,
    secondCall: { name: 'read_fixture', arguments: '{}' } });
  const { ctx, agent, session, adapter } = h;
  ctx.tools.register(fixtureTool('read_fixture', 'read'));
  assertAdmittedOnce(agent, await send(ctx, agent, taskA));
  assert.equal(adapter.summaries.length, 1);
  const summary = events(session, 'compaction/summary')[0];
  assert.ok(events(session, 'todo/write')[0].seq < summary.seq);
  assert.ok(adapter.ordinary[1].messages.some(m => m.source?.kind === 'compact-checkpoint'));
  assert.equal(events(session, 'user/message').some(e => e.seq < summary.seq && e.data.source.kind === continuitySource), false);
  assertContinuityNotice(h, summary.seq, adapter.ordinary.slice(1, 3));
});

test('continuity: scheduled input and a local collaboration relay do not count as owner steering', async t => {
  const steering = llm.createUserMessage({ source: { kind: 'user', rpcId: 'local-op:fixture_collaboration_002' }, content: text(taskB) });
  const { agent, adapter, session } = await continuityHarness(t, { steering });
  agent.followup(llm.createUserMessage({ source: { kind: 'schedule' }, content: text(taskA) }));
  await agent.whenIdle();
  assertAdmittedOnce(agent, steering.id);
  assert.equal(events(session, 'todo/write').length, 1);
  assert.equal(events(session, 'turn/end').at(-1).data.reason.kind, 'completed');
  assert.equal(adapter.ordinary.length, 2);
  assert.equal(events(session, 'user/message').some(e => e.data.source.kind === continuitySource), false);
});

async function teamContinuity(t, request) {
  const h = await collabFixture(t);
  const { ctx, ws, adapter } = h;
  await ctx.plugin((await fromDsh('dsh-working-directory')).default);
  await ctx.plugin((await fromDsh('dsh-subagent')).default);
  await ctx.plugin(await fromDsh('dsh-subagent-spawn-in-process'));
  await ctx.plugin(await fromDsh('dsh-tool-subagent'), { provider: 'spawn' });
  await ctx.plugin((await fromDsh('dsh-agent-team')).default);
  await ctx.plugin(await fromDsh('dsh-tool-agent-team'));
  await ctx.plugin(await fromDsh('dsh-tool-todo'), { allowParallelInProgress: true, reminder: { enabled: false } }).await();
  await ctx.plugin(await import('../../task-continuity-host.js')).await();
  const { sessionId } = await ctx.sessionController.create({ workspaceId: ws.id, agentPreset: 'fixture' });
  const agent = ctx.agents.get(sessionId), { session } = agent;
  await ctx.agentTeams.setEnabled(agent, true);
  assert.equal(ctx.agentTeams.isEnabled(agent), true);
  const todos = [taskA, taskB].map(content => ({ content, status: 'in_progress' }));
  adapter.toolSession = agent.id;
  adapter.toolSteps = 1;
  adapter.toolCall = { name: 'todo_write', arguments: JSON.stringify({ todos }) };
  assertAdmittedOnce(agent, await send(ctx, agent, request ?? `请你统筹推进两项独立工作，已授权分别核对：${taskA}；${taskB}。`));
  assert.deepEqual(events(session, 'todo/write').map(e => e.data.todos), [todos]);
  const requests = () => adapter.ordinary.filter(r => r.sessionId === agent.id);
  assert.ok(requests()[0].tools.some(t => t.name === 'team_task_list'));
  assert.ok(requests()[0].tools.some(t => t.name === 'subagent'));
  return { ...h, agent, session, requests };
}

// Only count fresh notices admitted to this request; seeing a label in an
// earlier todo/tool transcript is not proof the reminder survived this turn.
function teamNotice(h, after, request) {
  const notes = events(h.session, 'user/message').filter(e => e.seq >= after && e.data.source.kind === continuitySource);
  assert.equal(notes.length, 1);
  const [note] = notes;
  assert.equal(note.data.source.form, 'notice');
  assert.deepEqual(request.messages.filter(m => m.id === note.data.id), [note.data]);
  return visible(note.data);
}

test('continuity: plain questions and quotations alone add no notice or action', async t => {
  const {ctx,adapter,create}=await harness(t,{stockOnly:true});
  await ctx.plugin(await import('../../task-continuity-host.js')).await();
  const agent=await create([]);
  const start=agent.session.seq;
  for(const message of ['进度怎么样？','> 请你统筹\n这是什么意思？','“quoted”','截图只是示意']) {
    assertAdmittedOnce(agent,await send(ctx,agent,message));
  }
  assert.equal(adapter.ordinary.length,4);
  const tail=agent.session.snapshotEvents(start);
  assert.ok(!tail.some(e=>e.type==='tool/call'||e.type==='user/message' && e.data.source.kind===continuitySource));
});

test('continuity: an unchanged plan is presented once and remains available across ordinary turns', async t => {
  const h = await teamContinuity(t);
  const { ctx, agent, session, requests } = h;
  assert.ok(!requests()[0].messages.some(m => m.source?.kind === continuitySource));
  const before = events(session, 'tool/call').length;
  for (const [index,question] of ['进度怎么样？', '> quoted text', 'Unrelated question'].entries()) {
    const start = session.seq, count = requests().length;
    const id = await send(ctx, agent, question);
    assertAdmittedOnce(agent, id);
    assert.equal(requests().length, count + 1);
    if (!index) {
      const note = teamNotice(h, start, requests()[count]);
      for (const task of [taskA,taskB]) assert.ok(note.includes(task));
    } else assert.ok(!events(session,'user/message').some(e=>e.seq>=start && e.data.source.kind===continuitySource));
    assert.equal(events(session, 'turn/end').at(-1).data.reason.kind, 'completed');
    assert.equal(agent.inbox.nextTurn.length + agent.inbox.nextStep.length, 0);
  }
  assert.equal(events(session, 'todo/write').length, 1);
  assert.equal(events(session, 'tool/call').length, before);
  assert.equal(events(session, 'subagent/catalog').length, 0);
  assert.deepEqual(ctx.agentTeams.listTasks(agent), []);
});

test('continuity: Team readiness does not wake the root; a real child receipt reaches its next request', async t => {
  const h = await teamContinuity(t);
  const { ctx, agent, session, requests, wsDir } = h;
  const count = requests().length;
  const first = await ctx.agentTeams.createTask(agent, { subject: 'source check', description: 'fixture source' });
  const second = await ctx.agentTeams.createTask(agent, { subject: 'independent review', description: 'fixture review', blockedBy: [first.id] });
  assert.equal(second.ready, false);
  const claimed = await ctx.agentTeams.updateTask(agent, { taskId: first.id, expectedRevision: first.revision, action: 'claim' });
  await ctx.agentTeams.updateTask(agent, { taskId: first.id, expectedRevision: claimed.revision, action: 'complete' });
  assert.equal(ctx.agentTeams.getTask(agent, second.id).ready, true);
  assert.equal(agent.status, 'idle');
  assert.equal(requests().length, count);
  const start = session.seq;
  const child = await ctx.subagents.startActivation({ provider: 'spawn', parent: agent, delivery: 'parent',
    label: 'isolated verification', cwd: wsDir, prompt: text('return one fixture finding'), signal: new AbortController().signal });
  await within(child.result);
  await within(agent.whenIdle());
  assert.equal(requests().length, count + 1);
  const request = requests()[count];
  assert.equal(request.messages.filter(m => m.source?.kind === 'subagent-settled' && m.source.senderSessionId === child.childId).length, 1);
  const notice = teamNotice(h, start, request);
  assert.match(notice, /Team board/i);
  assert.ok(notice.includes(JSON.stringify([second.id, second.revision, 'ready', null, second.subject])));
  assert.equal(ctx.agentTeams.getTask(agent, second.id).ready, true);
  assert.equal(events(session, 'subagent/catalog').length, 1);
});

test('continuity: Team availability, quoted input and local tool count do not prompt delegation', async t => {
  const { ctx, agent, session, requests, adapter } = await teamContinuity(t, '请直接核对这两项数据。');
  let reads = 0;
  ctx.tools.register(tools.defineTool({ name: 'read', description: 'fixture read', parameters: {},
    output: { schema: { type: 'string' }, render: (_args,value) => text(value) },
    async execute() { return `check ${++reads}`; } }));
  const count = requests().length;
  adapter.toolSteps = count + 5;
  adapter.toolCall = {name:'read',arguments:'{}'};
  assertAdmittedOnce(agent, await send(ctx, agent, '> 你来统筹\n这是什么意思？'));
  assert.equal(reads, 5);
  const notes = events(session, 'user/message').filter(e => e.data.source.kind === continuitySource);
  assert.equal(notes.length,1);
  assert.match(visible(notes[0].data),/Historical plan/);
  assert.doesNotMatch(visible(notes[0].data),/Reference context|Coordinator check|Coordination request|Team board/);
  assert.equal(events(session,'subagent/catalog').length,0);
  assert.deepEqual(ctx.agentTeams.listTasks(agent),[]);
});

test('continuity: Team user cancellation retires the old plan without another wake', async t => {
  const { ctx, agent, session, adapter, requests } = await teamContinuity(t);
  adapter.onOrdinary = () => { adapter.onOrdinary = undefined; agent.cancel({ kind: 'user' }); };
  await send(ctx, agent, '继续核对两项原工作');
  const end = events(session, 'turn/end').at(-1);
  assert.equal(end.data.reason.kind, 'aborted');
  assert.equal(end.data.reason.reason.kind, 'user');
  const count = requests().length;
  assertAdmittedOnce(agent, await send(ctx, agent, '只说明这个词是什么意思。'));
  assert.equal(requests().length, count + 1);
  const fresh = events(session, 'user/message').filter(e => e.seq > end.seq && e.data.source.kind === continuitySource);
  for (const note of fresh) for (const task of [taskA, taskB]) assert.ok(!visible(note.data).includes(task));
  assert.equal(events(session, 'todo/write').length, 1);
  assert.equal(agent.inbox.nextTurn.length + agent.inbox.nextStep.length, 0);
});

test('continuity: cold reopen retains the plan but does not start a model request on its own', async t => {
  const dir = await mkdtemp(join(await realpath(tmpdir()), 'dsh-continuity-'));
  t.after(() => rm(dir, {recursive:true,force:true}));
  const start = async t => {
    const h = await collabFixture(t, dir);
    await h.ctx.plugin(await fromDsh('dsh-tool-todo'), {allowParallelInProgress:true,reminder:{enabled:false}}).await();
    await h.ctx.plugin(await import('../../task-continuity-host.js')).await();
    return h;
  };
  let id;
  await t.test('persist a committed task and notice',async t=>{
    const {ctx,ws,adapter} = await start(t);
    id = (await ctx.sessionController.create({workspaceId:ws.id,agentPreset:'fixture'})).sessionId;
    const agent = ctx.agents.get(id);
    adapter.toolSteps=1;adapter.toolCall=writeTask(taskA);
    const off=ctx.on('tools/result',()=>{off();agent.steer(user(taskB));});
    await send(ctx,agent,taskA);
    assert.equal(events(agent.session,'todo/write').length,1);
    assert.ok(events(agent.session,'user/message').some(e=>e.data.source.kind===continuitySource));
    assert.equal(await ctx.sessions.flush(agent.session),true);
  });
  await t.test('recover on the next user input only',async t=>{
    const {ctx,adapter}=await start(t);
    const {agent}=await ctx.sessionController.resolveAgent(id);
    assert.ok(agent);assert.equal(adapter.ordinary.length,0);
    const cut=agent.session.seq;
    await send(ctx,agent,'continue');
    assertContinuityNotice({adapter,session:agent.session},cut-1,adapter.ordinary);
    assert.equal(adapter.ordinary.length,1);
    assert.equal(events(agent.session,'todo/write').length,1);
  });
});

test('installed HMR: a retained preset still requires restart after removing its declaration', async t => {
  const { ctx, createHandle, unregister } = await harness(t);
  const resident = await createHandle();
  const dir = await mkdtemp(join(await realpath(tmpdir()), 'dsh-hmr-plan-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const [timer, reloader] = await Promise.all([fromDsh('cordis-plugin-timer'), fromDsh('dsh-hmr')]);
  await ctx.plugin(timer.default);
  await ctx.plugin(reloader.default, { base: pathToFileURL(`${dir}/`).href, root: [] });
  const overlay = new URL('../../compaction/preset-overlay.js', import.meta.url).href;
  await ctx.loader.root.update([{ id: 'overlay', name: overlay }]);
  await ctx.loader.await();
  const roots = [fileURLToPath(new URL('../../', import.meta.url))];
  const changed = [backendUrl.href, overlay];
  const plan = () => ctx.hmr.planReplacement(changed, roots);
  const initial = await plan();
  assert.ok(initial.evicted.has(overlay));
  assert.deepEqual(initial.pending, [{ url: backendUrl.href, reason: 'unmanaged-plugin' }]);
  await unregister();
  assert.deepEqual((await plan()).pending, initial.pending);
  await resident.dispose();
  assert.deepEqual((await plan()).pending, []);
});

async function isolatedManager(t, withPreset = false) {
  const home = await mkdtemp(join(await realpath(tmpdir()), 'dsh-hmr-bundles-'));
  const dir = join(home, 'profiles', 'fixture');
  const profile = { name: 'fixture', dir, home, installAnchor: join(root, 'package.json'), startedBundles: [],
    patchPath: join(dir, 'cordis.patch.yml'), overlayPaths: [], packageManager: { command: process.env.HMR_FIXTURE_PNPM } };
  let mounted;
  t.after(async () => {
    try { await mounted?.fiber.dispose(); }
    finally { await rm(home, { recursive: true, force: true }); }
  });
  boot.initProfile(dir, []);
  const base = join(dir, 'cordis.yml');
  const standard = { ...presetOf({ stockOnly: true }), id: 'standard' };
  await writeFile(base, JSON.stringify(withPreset ? [{ id: 'preset-standard', name: '@deepseek-ai/dsh-agent-preset', config: standard }] : []));
  const homeURL = pathToFileURL(`${home}/`).href;
  const hooks = registerHooks({ resolve(id, context, next) {
    if (id.startsWith('@deepseek-ai/') && context.parentURL?.startsWith(homeURL)) {
      return next(id, { ...context, parentURL: anchor });
    }
    if (id.startsWith('@local/dsh-harness-') && context.parentURL?.startsWith(pathToFileURL(root).href)) {
      return next(id, { ...context, parentURL: pathToFileURL(join(dir, 'package.json')).href });
    }
    return next(id, context);
  } });
  t.after(() => hooks.deregister());
  const [timer, reloader, manager] = await Promise.all([fromDsh('cordis-plugin-timer'), fromDsh('dsh-hmr'), fromDsh('dsh-plugin-manager')]);
  let ready;
  const ctx = await boot.boot('dsh', base, [], async c => {
    c.provide('profileContext', profile);
    c.provide('appReady', { onReady(fn) { ready = fn; return () => {}; } });
    await c.plugin(timer.default);
    await c.plugin(reloader.default, { base: pathToFileURL(`${dir}/`).href, root: [] });
    await c.plugin(manager.default);
    if (withPreset) {
      await mountProviders(c);
      c.provide('subagentModelSelection', {});
      c.provide('goals', { get() {} });
    }
  });
  mounted = ctx;
  ready();
  return { ctx, home, dir };
}

test('installed manager: migrate the published single bundle with a resident agent', { skip: !process.env.HMR_FIXTURE_PACKS || !process.env.HMR_FIXTURE_PNPM }, async t => {
  const { ctx } = await isolatedManager(t, true);
  const main = '@local/dsh-harness-enhanced', stable = '@local/dsh-harness-compaction';
  const install = async (name, version) => {
    const tgz = join(process.env.HMR_FIXTURE_PACKS, `${name.slice(1).replace('/', '-')}-${version}.tgz`);
    const result = await ctx.pluginManager.installBundle(tgz, { enabled: true, requestId: randomUUID(), expected: { name, version } });
    assert.equal(result.error, undefined, JSON.stringify(result.error));
    assert.deepEqual(result.warnings ?? [], []);
    return result;
  };
  const moduleOf = agent => ctx.agentPresets.inspectCompositions(agent.ctx).flatMap(row => row.modules.map(m => m.moduleName)).filter(n => n.endsWith('/backend') || n.endsWith('/compaction') || n.endsWith('dsh-compaction-basic'));
  const create = async () => (await ctx.agents.create({ sessionId: `fixture-${randomUUID()}`, agentOptions: { provider: 'codex', model: ASTRA },
    async setup(scope) { await ctx.agentPresets.mount(scope, 'standard'); } })).agent;
  ctx.llm.registerAdapter(['codex'], new Adapter());
  await ctx.plugin(loop.default);
  assert.equal((await install(main, '0.1.45')).application, 'applied');
  const old = await create();
  assert.deepEqual(moduleOf(old), [`${main}/compaction`]);
  assert.equal((await install(stable, '0.1.46')).application, 'applied');
  assert.deepEqual(moduleOf(old), [`${main}/compaction`]);
  assert.equal(moduleOf(await create()).length, 1);
  const result = await install(main, '0.1.46');
  assert.equal(result.application, 'restart-required');
  assert.equal(result.restartReason, 'unmanaged-plugin');
  const fresh = await create();
  assert.deepEqual(moduleOf(fresh), [`${stable}/backend`]);
  assert.deepEqual(moduleOf(old), [`${main}/compaction`]);
  for (const agent of [old, fresh]) {
    assert.equal(ctx.agentPresets.serviceFor(agent, 'compaction').constructor.name, 'RoutedCompaction');
    await send(ctx, agent, 'after migration');
    assert.equal(codeOf(agent.session), undefined);
  }
  const disabled = await ctx.pluginManager.setBundleEnabled(stable, false);
  assert.ok(['applied', 'restart-required'].includes(disabled.application), JSON.stringify(disabled.error));
  assert.deepEqual(moduleOf(await create()), ['@deepseek-ai/dsh-compaction-basic']);
  assert.ok(['applied', 'restart-required'].includes((await install(main, '0.1.45')).application));
  assert.deepEqual(moduleOf(await create()), [`${main}/compaction`]);
});

test('installed manager: independent preset package survives ordinary Host upgrades', { skip: !process.env.HMR_FIXTURE_PNPM }, async t => {
  const { ctx, home, dir } = await isolatedManager(t);
  const stable = '@local/fixture-stable', main = '@local/fixture-changing';
  async function install(name, version) {
    const source = join(home, `input-${name.slice(7)}-${version}`);
    await mkdir(join(source, 'package'), { recursive: true });
    const id = name.slice(7);
    const manifest = { name, version, type: 'module', exports: { '.': './index.js' }, dsh: { bundle: { patch: './cordis.patch.yml' } } };
    const files = { 'package.json': JSON.stringify(manifest), 'cordis.patch.yml': JSON.stringify([{ insert: [{ id, name }] }]),
      'index.js': `export function apply(ctx) { ctx.provide('${name === main ? 'changing' : 'stable'}Version', '${version}'); }` };
    if (name === stable) {
      for (const file of ['compaction-backend.js', 'compaction.js', 'compaction-policy.js']) {
        files[file] = await readFile(new URL(`../../compaction/${file}`, import.meta.url));
      }
    }
    for (const [file, data] of Object.entries(files)) await writeFile(join(source, 'package', file), data);
    const tgz = join(source, 'fixture.tgz');
    await tar({ cwd: source, file: tgz, gzip: true }, ['package']);
    const result = await ctx.pluginManager.installBundle(tgz, { enabled: true, requestId: randomUUID(), expected: { name, version } });
    assert.equal(result.error, undefined);
    assert.deepEqual(result.warnings ?? [], []);
    return result;
  }
  assert.equal((await install(stable, '1.0.0')).application, 'applied');
  assert.equal((await install(main, '1.0.0')).application, 'applied');
  assert.equal(ctx.get('changingVersion'), '1.0.0');
  const preset = join(dir, 'node_modules', stable, 'compaction-backend.js');
  const identity = async () => { const s = await stat(preset); return [s.ino, s.size, s.mtimeMs]; };
  const before = await identity();
  // Hold the real backend in a DSH preset across the native replacement.
  await mountProviders(ctx);
  const config = presetOf();
  config.plugins[0].config[0].name = pathToFileURL(preset).href;
  const { create, adapter } = await attachFixture(ctx, {}, config);
  const resident = await create();
  const engine = agent => ctx.agentPresets.serviceFor(agent, 'compaction');
  // A service proxy's .ctx can point at the caller. Inspect the registry that
  // owns the mounted preset entry, not the root reading its service.
  const backend = await import(pathToFileURL(preset).href);
  const ownerUid = () => {
    const owners = [...ctx.registry.get(backend).fibers];
    assert.equal(owners.length, 1);
    assert.equal(owners[0].state, 2);
    return owners[0].uid;
  };
  const uid = ownerUid();
  assert.ok(uid > 0);
  assert.equal(engine(resident).constructor.name, 'RoutedCompaction');
  await send(ctx, resident, 'before upgrade');
  assert.equal((await install(main, '1.0.1')).application, 'applied');
  assert.equal(ctx.get('changingVersion'), '1.0.1');
  assert.deepEqual(await identity(), before);
  assert.equal(ownerUid(), uid);
  await send(ctx, resident, 'after upgrade');
  const fresh = await create();
  assert.equal(engine(fresh).constructor.name, 'RoutedCompaction');
  await send(ctx, fresh, 'new agent');
  assert.equal(adapter.ordinary.length, 3);
  assert.equal(events(resident.session, 'turn/end').length, 2);
  assert.equal(events(fresh.session, 'turn/end').length, 1);
  assert.equal(codeOf(resident.session), undefined);
  assert.equal(codeOf(fresh.session), undefined);
  assert.equal(ctx.get('stableVersion'), '1.0.0');
  const changed = await install(stable, '1.0.1');
  assert.equal(changed.application, 'restart-required');
  assert.equal(changed.restartReason, 'unmanaged-plugin');
});

test('installed overlays preserve native entries except the compaction backend', async () => {
  const main = await load(packUrl);
  assert.ok(!main.some(row => row.insert?.some(entry => /compaction|preset-overlay/.test(entry.name))));
  const patches = [...main, ...await load(new URL('../../compaction/cordis.patch.yml', import.meta.url))];
  const base = (await Promise.all(['standard', 'ptc', 'cordis', 'minimal'].map(id => load(join(root, 'node_modules', '@deepseek-ai', 'dsh-web-app', 'presets', `${id}.patch.yml`))))).flat();
  const original = boot.composeEntries([base]);
  const enhanced = boot.composeEntries([base, patches]);
  // Both Desktop generations must start from their own declarations, including
  // the Host's !!js nodes. Do not pin presets to the presence of a new service.
  const declarations = enhanced.filter(entry => entry.id.startsWith('preset-'));
  assert.deepEqual(declarations, original);
  const overlay = enhanced.find(entry => entry.id === 'harness-compaction');
  assert.equal(overlay.name, '@local/dsh-harness-compaction');
  const provider = await import('../../compaction/preset-overlay.js');
  const ctx = new cordis.Context();
  ctx.baseUrl = anchor;
  const active = new Map();
  const published = () => original.map(({ config: { id } }) => structuredClone(active.get(id)));
  const expected = original.map(row => row.config);
  const normalized = structuredClone(original).map(entry => {
    const backend = entry.config.plugins.find(row => row.id === 'compaction').config.find(row => row.id === 'compaction-basic');
    backend.name = '@local/dsh-harness-compaction/backend';
    return entry.config;
  });
  try {
    await ctx.plugin(loader.default);
    await ctx.plugin({ apply(c) {
      const registry = new cordis.Service(c, 'agentPresets', true);
      registry.register = async config => {
        assert.equal(active.has(config.id), false);
        active.set(config.id, config);
        return () => active.delete(config.id);
      };
    } });
    const start = async () => {
      const fiber = ctx.plugin(provider);
      await fiber.await();
      await ctx.loader.await();
      assert.equal(fiber.state, 2);
      return fiber;
    };
    await ctx.loader.root.update(declarations);
    await ctx.loader.await();
    assert.deepEqual(published(), expected);
    const hot = await start();
    assert.deepEqual(published(), normalized);
    assert.deepEqual(declarations, original);
    await hot.dispose();
    await ctx.loader.await();
    assert.deepEqual(published(), expected);
    await ctx.loader.root.update([]);
    const cold = await start();
    await ctx.loader.root.update(structuredClone(original));
    await ctx.loader.await();
    assert.deepEqual(published(), normalized);
    const customized = structuredClone(original);
    const standard = customized.find(row => row.config.id === 'standard');
    const goal = standard.config.plugins.find(row => row.id === 'tool-goal');
    goal.name = 'custom-goal';
    const backend = standard.config.plugins.find(row => row.id === 'compaction').config.find(row => row.id === 'compaction-basic');
    backend.disabled = true;
    backend.config = { custom: true };
    customized.find(row => row.config.id === 'minimal').disabled = true;
    await ctx.loader.root.update(customized);
    await ctx.loader.await();
    assert.equal(active.has('minimal'), false);
    assert.deepEqual(active.get('standard'), standard.config);
    await cold.dispose();
    await ctx.loader.await();
    assert.equal(active.has('minimal'), false);
    assert.deepEqual(active.get('standard'), standard.config);
  } finally { await ctx.fiber.dispose(); }
});

test('live session projection backfills token usage, streams updates and stays out of summaries', async t => {
  const { ctx, adapter, create } = await harness(t);
  const { CACHE_WINDOW_PROJECTION_KEY: key, summarizeCacheWindow } = await import('../../cache-window.js');
  const { registerCacheWindowHost } = await import('../../cache-window-host.js');
  const agent = await create();
  adapter.usage = { inputTokens: 40, outputTokens: 5, cacheReadTokens: 50, cacheWriteTokens: 10 };
  await send(ctx, agent, 'before registration');
  await ctx.plugin({apply:registerCacheWindowHost}).await();
  const get = () => ctx.sessionProjections.getProjections(agent.session).values;
  assert.equal(ctx.sessionProjections.summaryKeys().has(key), false);
  assert.equal(summarizeCacheWindow(get()[key], Date.now()).text, '50%');
  const changed = [];
  const stop = ctx.sessionProjections.onChanged((session, k, value) => {
    if (session.id === agent.session.id && k === key) changed.push(value);
  });
  adapter.usage = { inputTokens: 10, outputTokens: 5, cacheReadTokens: 190 };
  await send(ctx, agent, 'after registration');
  stop();
  const values = get();
  assert.deepEqual(changed.at(-1), values[key]);
  assert.equal(values.tokenUsage.cacheReadTokens, 240);
  assert.equal(summarizeCacheWindow(values[key], Date.now()).text, '80%');
});

test('Astra keeps 100k unchanged, with one exact-route preparation', async t => {
  const { ctx, adapter, create } = await harness(t);
  const agent = await create([{ userTokens: 40_000, responseTokens: 60_000 }]);
  assertAdmittedOnce(agent, await send(ctx, agent, 'current question'));
  assert.equal(codeOf(agent.session), undefined);
  assert.equal(adapter.summaries.length, 0);
  assert.equal(adapter.ordinary.length, 1);
  assert.equal(adapter.ordinary[0].maxTokens, 128_000);
  assert.equal(agent.session.requestContext().contextWindow, W);
  assert.equal(adapter.resolutions, 1);
  assertHistoryUnchanged(agent);
});

test('Astra and Sol preserve an eligible large result across every intermediate stage until 90%', async t => {
  for (const [model, line] of [[ASTRA, CODEX_LINE], [SOL, 450_000]]) {
    const { ctx, adapter, create } = await harness(t);
    const output = `head${chars(65_000)}end`;
    const agent = await create([{ userTokens: 68_000, result: output, tail: 'read' }, { userTokens: 1_000 }], model);
    await send(ctx, agent, 'below half');
    assertHistoryUnchanged(agent);
    assert.equal(visible(adapter.ordinary[0].messages.find(m => m.role === 'tool')), output);
    for (const fraction of [0.5, 0.7, 0.8, 0.85, 0.899]) {
      const add = Math.floor(line / 0.9 * fraction) - ordinaryInput(ctx, adapter.ordinary.at(-1)) - 60;
      assertAdmittedOnce(agent, await send(ctx, agent, chars(add)));
    }
    assertHistoryUnchanged(agent);
    const warm = adapter.ordinary.at(-1);
    assert.ok(ordinaryInput(ctx, warm) >= line - 600 && ordinaryInput(ctx, warm) < line);
    assert.deepEqual(warm.messages.slice(0, adapter.ordinary[0].messages.length), adapter.ordinary[0].messages);
    assert.equal(adapter.summaries.length, 0);
    assertAdmittedOnce(agent, await send(ctx, agent, chars(1_000)));
    assert.equal(events(agent.session, 'compaction/prune').length, 0);
    assert.equal(adapter.summaries.length, 1);
    assert.ok(ordinaryInput(ctx, adapter.ordinary.at(-1)) < line);
    assert.equal(adapter.ordinary.length, 7);
  }
});

test('77% preserves completed turns; deep pressure keeps the proposal and the human reply together', async t => {
  const { ctx, adapter, create } = await harness(t);
  const agent = await create([...Array.from({ length: 4 }, () => ({ userTokens: 24_000, responseTokens: 25_000 })),
    { userTokens: 13_000, tail: 'Only apply the second option. Proceed?' }]);
  const id = await send(ctx, agent, '可以');
  assertHistoryUnchanged(agent);
  assert.equal(adapter.summaries.length, 0);
  assertAdmittedOnce(agent, id);
  const more = await send(ctx, agent, chars(37_000));
  assert.equal(adapter.summaries.length, 1);
  const replay = adapter.summaries[0].messages.slice(0, -1);
  assert.equal(replay.at(-1).role, 'assistant');
  const rebuilt = adapter.ordinary[1];
  assert.ok(ordinaryInput(ctx, rebuilt) < 150_000);
  assert.ok(rebuilt.messages.some(m => visible(m).includes('Only apply the second option')));
  assert.equal(replay.some(m => m.id === id), false);
  assertAdmittedOnce(agent, id);
  assertAdmittedOnce(agent, more);
  await send(ctx, agent, 'continue');
  assert.equal(adapter.summaries.length, 1);
});

test('77% does not summarize the only recent exchange or split an unfinished task', async t => {
  const { ctx, adapter, create } = await harness(t);
  const agent = await create([{ userTokens: 160_000, responseTokens: 49_000 }]);
  assertAdmittedOnce(agent, await send(ctx, agent, 'only this exchange'));
  assertHistoryUnchanged(agent);
  assert.equal(adapter.summaries.length, 0);
});

test('a notification turn cannot displace the latest human exchange at deep pressure', async t => {
  const { ctx, adapter, create } = await harness(t);
  const agent = await create([{ userTokens: 88_000 }, { userTokens: 160_000, tail: 'Only apply option two?' },
    { source: { kind: 'schedule' }, userTokens: 100, responseTokens: 500 }]);
  assertAdmittedOnce(agent, await send(ctx, agent, '可以'));
  assert.ok(adapter.ordinary[0].messages.some(m => visible(m).includes('Only apply option two?')));
  assert.equal(adapter.summaries.length, 1);
});

test('a previously unread result survives resume below and above the Codex line, including its call', async t => {
  for (const history of [105_000, 155_000, 193_000, 211_000]) {
    const { ctx, adapter, create } = await harness(t);
    const result = `unseen${chars(35_000)}end`;
    const agent = await create([{ userTokens: history }, { userTokens: 1_000, result }]);
    assertAdmittedOnce(agent, await send(ctx, agent, 'continue after an interruption'));
    const req = adapter.ordinary[0];
    const tool = req.messages.find(m => m.role === 'tool');
    assert.ok(tool && visible(tool) === result, 'unread tool output was trimmed or summarized');
    assert.ok(req.messages.some(m => m.content.some(b => b.type === 'tool-call' && b.id === tool.toolCallId)));
    assert.equal(events(agent.session, 'compaction/prune').length, 0);
  }
});

test('a Codex read loop never rewrites earlier results below the automatic limit', async t => {
  const { ctx, adapter, create } = await harness(t);
  const agent = await create([{ userTokens: 133_000 }]);
  ctx.tools.register(tools.defineTool({ name: 'read_fixture', description: 'read', parameters: {},
    output: { schema: { type: 'string' }, render: (_args, value) => text(value) }, async execute() { return chars(5000); } }));
  adapter.toolSteps = 14;
  assertAdmittedOnce(agent, await send(ctx, agent, 'read in a loop'));
  const batches = new Set(events(agent.session, 'compaction/prune').map(e =>
    events(agent.session, 'step/start').filter(row => row.seq < e.seq).length));
  assert.equal(batches.size, 0);
  assertHistoryUnchanged(agent);
  for (const req of adapter.ordinary) {
    for (const m of req.messages.filter(m => m.role === 'tool').slice(-2)) assert.ok(visible(m) === chars(5000));
  }
  assert.equal(adapter.ordinary.length, 15);
  assert.equal(adapter.summaries.length, 0);
});

test('prior prompt calibration applies to both the removed span and retained history', async t => {
  for (const unit of [12_300, 12_600]) {
    const { ctx, adapter, create } = await harness(t);
    const agent = await create(Array.from({ length: 10 }, () => ({ userTokens: unit / 2, responseTokens: unit / 2 })));
    adapter.usage = { inputTokens: 10_000, cacheReadTokens: unit * 20 - 10_000, outputTokens: 10 };
    await send(ctx, agent, 'sample');
    adapter.usage = undefined;
    assertAdmittedOnce(agent, await send(ctx, agent, 'continue'));
    assert.equal(adapter.summaries.length, 1);
    const retained = ordinaryInput(ctx, adapter.ordinary[1]) * 2;
    assert.ok(retained >= 90_000 && retained <= 145_000, `calibrated retained: ${retained}`);
  }
});

test('77% rejects a partial trim even if no prior exchange can be summarized', async t => {
  const { ctx, adapter, create } = await harness(t);
  const agent = await create([{ userTokens: 189_000, result: chars(20_000), tail: 'earlier result consumed' }]);
  assertAdmittedOnce(agent, await send(ctx, agent, 'continue'));
  assertHistoryUnchanged(agent);
  assert.equal(events(agent.session, 'compaction/prune').length, 0);
  assert.equal(adapter.summaries.length, 0);
});

test('Codex leaves even a profitable trim alone below its automatic limit', async t => {
  const { ctx, adapter, create } = await harness(t);
  const old = `keep this prefix${chars(40_000)}`;
  const agent = await create([{ userTokens: 105_000, result: old, tail: 'seen' },
    { userTokens: 5_000, result: chars(50_000), tail: 'seen too' }]);
  assertAdmittedOnce(agent, await send(ctx, agent, 'keep going'));
  assertHistoryUnchanged(agent);
  assert.equal(visible(adapter.ordinary[0].messages.find(m => m.role === 'tool')), old);
  assert.ok(ordinaryInput(ctx, adapter.ordinary[0]) >= 200_000);
  assert.equal(adapter.summaries.length, 0);
});

test('deep compaction keeps a whole recent exchange already in the 35–45% band', async t => {
  const { ctx, adapter, create } = await harness(t);
  const agent = await create([{ userTokens: 80_000, responseTokens: 62_000 }, { userTokens: 5_000, responseTokens: 100_000 }]);
  const previous = agent.session.deriveMessages().slice(-2);
  assertAdmittedOnce(agent, await send(ctx, agent, 'yes'));
  assert.equal(adapter.summaries.length, 1);
  assert.ok(previous.every(m => adapter.ordinary[0].messages.some(kept => kept.id === m.id)));
});

test('at 91% Codex compaction reaches the target band in one call with a realistic tail', async t => {
  const { ctx, adapter, create } = await harness(t);
  const agent = await create(Array.from({ length: 31 }, () => ({ userTokens: 4_000, responseTokens: 4_000 })));
  assertAdmittedOnce(agent, await send(ctx, agent, 'keep working'));
  const count = ordinaryInput(ctx, adapter.ordinary[0]);
  assert.ok(count >= W * 0.35 && count <= W * 0.45, `rebuilt ${count}`);
  assert.equal(adapter.summaries.length, 1);
  assert.equal(adapter.ordinary.length, 1);
});

test('even when the new prompt prevents hitting the target, do not swallow a short previous proposal', async t => {
  const { ctx, adapter, create } = await harness(t);
  const agent = await create([{ userTokens: 80_000, responseTokens: 50_000 }, { userTokens: 2_000, tail: 'Keep the original folder?' }]);
  assertAdmittedOnce(agent, await send(ctx, agent, 'yes, using this data ' + chars(115_000)));
  assert.equal(adapter.summaries.length, 1);
  assert.ok(adapter.ordinary[0].messages.some(m => visible(m).includes('Keep the original folder?')));
});

test('Astra compares the exact assembled input to the line, then rebuilds after a native summary', async t => {
  const { ctx, adapter, create } = await harness(t);
  const agent = await create([{ userTokens: 87_200, responseTokens: 50_000 }, { userTokens: 36_000, responseTokens: 71_300 }]);
  await send(ctx, agent, 'a short turn below the line');
  assert.equal(adapter.summaries.length, 0);
  const previous = adapter.ordinary[0];
  assert.ok(ordinaryInput(ctx, previous) >= CODEX_LINE - 300 && ordinaryInput(ctx, previous) < CODEX_LINE);
  const id = await send(ctx, agent, 'current question ' + chars(500));
  assert.equal(adapter.summaries.length, 1);
  const summary = adapter.summaries[0];
  assert.equal(summary.provider, previous.provider);
  assert.equal(summary.model, previous.model);
  assert.equal(summary.sessionId, previous.sessionId);
  assert.equal(summary.maxTokens, 8192);
  assert.deepEqual(summary.tools, previous.tools);
  assert.deepEqual(summary.messages.slice(0, -1), previous.messages.slice(0, summary.messages.length - 1));
  const directive = visible(summary.messages.at(-1));
  assert.match(directive, /acting as a compaction engine/);
  assert.match(directive, /## Primary Request and Intent[\s\S]*verbatim[\s\S]*## Current Work[\s\S]*## Next Step/);
  assert.match(directive, /\nSource evidence:\nH "note/);
  // The newly admitted input remains on the live tail; it is not copied into an older checkpoint.
  assert.ok(!directive.includes('current question'));
  assert.equal(adapter.ordinary.length, 2);
  const rebuilt = adapter.ordinary[1];
  assert.ok(ordinaryInput(ctx, rebuilt) >= 95_200);
  assert.ok(ordinaryInput(ctx, rebuilt) <= 155_040);
  assert.ok(rebuilt.messages.some(m => m.role === 'assistant' && visible(m) === chars(71_300)));
  assert.deepEqual(rebuilt.messages, agent.session.deriveMessages().slice(0, -1));
  assertAdmittedOnce(agent, id);
  assert.equal(events(agent.session, 'compaction/start').length, 1);
  assert.equal(events(agent.session, 'compaction/prune').length, 0);
  assert.equal(events(agent.session, 'llm/retry').length, 0);
});

test('a changed system section is included in the exact budget and rebuilt once after compaction', async t => {
  const { ctx, adapter, create } = await harness(t);
  const agent = await create([{ userTokens: 144_000 }, { userTokens: 99_000 }]);
  let instruction = 'prior instruction';
  ctx.systemPrompt.section({ name: 'fixture:budget', order: 100, text: () => instruction });
  await send(ctx, agent, 'warm prompt');
  assert.equal(adapter.summaries.length, 0);
  instruction = 'current instruction ' + chars(3_000);
  const id = await send(ctx, agent, 'tiny');
  assert.equal(adapter.summaries.length, 1);
  assert.equal(adapter.ordinary.length, 2);
  const request = adapter.ordinary.at(-1);
  assert.ok(ordinaryInput(ctx, request) < AFTER_COMPACT);
  const system = request.messages.filter(m => m.role === 'system').map(visible).join('\n');
  assert.equal(system.split('current instruction').length, 2);
  assert.ok(system.includes(instruction));
  assert.ok(!system.includes('prior instruction'));
  assertAdmittedOnce(agent, id);
});

test('fallback routes retain successful prune batches, pair IDs and paths', async t => {
  const { ctx, adapter, create } = await harness(t, {provider: 'relay'});
  adapter.outputCap = 10_000;
  const path = 'D:\\example project\\full result.txt';
  const output = `useful head\n${chars(35_000)}\n"${path}"\n${chars(35_000)}\nuseful tail`;
  const agent = await create([{ userTokens: 90_000, result: output }, { userTokens: 85_000, result: `second\n${chars(8_000)}\nlast`, tail: 'read' }], 'other');
  const originals = events(agent.session, 'tool/result');
  assertAdmittedOnce(agent, await send(ctx, agent, 'keep this input'));
  assert.equal(adapter.summaries.length, 0);
  assert.equal(adapter.ordinary.length, 1);
  const prunes = events(agent.session, 'compaction/prune');
  assert.equal(prunes.length, 2);
  for (const [i, original] of originals.entries()) {
    const replacement = agent.session.eventAt(prunes[i].seq + 1);
    assert.equal(replacement.type, 'tool/result');
    assert.deepEqual(replacement.sourceEventSeqs, [original.seq]);
    assert.equal(replacement.data.message.toolCallId, original.data.message.toolCallId);
  }
  assert.equal(visible(agent.session.eventAt(originals[0].seq).data.message), output);
  const result = visible(adapter.ordinary[0].messages.find(message => message.role === 'tool'));
  assert.ok(result.includes(path) && result.includes('useful head') && result.includes('useful tail'));
  assert.ok(ordinaryInput(ctx, adapter.ordinary[0]) <= BAND);
});

test('rejected prune proposals leave the summary prefix verbatim and its tool pairs whole', async t => {
  const { ctx, adapter, create } = await harness(t);
  const output = `full cached tool result\n${chars(25_000)}\nTAIL`;
  const agent = await create([{ userTokens: 38_000, responseTokens: 56_000, result: output }, { userTokens: 15_000 }]);
  await send(ctx, agent, 'warm up below half');
  assert.equal(adapter.summaries.length, 0);
  assertAdmittedOnce(agent, await send(ctx, agent, 'cross the line ' + chars(112_000)));
  assert.equal(events(agent.session, 'compaction/prune').length, 0);
  assert.equal(adapter.summaries.length, 1);
  const replayed = adapter.summaries[0].messages.slice(0, -1);
  assert.ok(JSON.stringify(replayed) === JSON.stringify(adapter.ordinary[0].messages.slice(0, replayed.length)), 'summary changed the cached prefix');
  assert.equal(visible(replayed.find(m => m.role === 'tool')), output);
  assert.equal(replayed.flatMap(m => m.content).filter(b => b.type === 'tool-call').length, 1);
});

test('if automatic summarization fails, the unchanged request and native /compact still work', async t => {
  const { ctx, adapter, create } = await harness(t);
  const agent = await create([{ userTokens: 144_000 }, { userTokens: 99_000 }]);
  await send(ctx, agent, 'keep this prefix warm');
  adapter.failSummary = true;
  assertAdmittedOnce(agent, await send(ctx, agent, chars(2_000)));
  assert.equal(adapter.summaries.length, 1);
  assert.equal(adapter.ordinary.length, 2);
  assertHistoryUnchanged(agent);
  assert.equal(codeOf(agent.session), undefined);
  adapter.failSummary = false;
  const { result } = await ctx.commands.execute(agent, '/compact', [], new AbortController().signal);
  assert.equal(result.kind, 'success');
});

test('confirmed overflow below 70% uses the full available batch on its only retry', async t => {
  const { ctx, adapter, create } = await harness(t);
  const agent = await create(Array.from({ length: 2 }, () => ({
    userTokens: 15_000, result: chars(50_000), tail: 'seen',
  })));
  adapter.onOrdinary = request => {
    if (ordinaryInput(ctx, request) > 60_000) throw new llm.LlmError('smaller live context', 'CONTEXT_WINDOW_EXCEEDED');
  };
  const id = await send(ctx, agent, 'preserve this question');
  assert.equal(adapter.ordinary.length, 2);
  assert.ok(ordinaryInput(ctx, adapter.ordinary[0]) > 129_000);
  assert.ok(ordinaryInput(ctx, adapter.ordinary[1]) <= 60_000);
  assert.equal(events(agent.session, 'compaction/prune').length, 2);
  assert.equal(events(agent.session, 'llm/retry').length, 0);
  assert.equal(adapter.summaries.length, 0);
  assert.equal(codeOf(agent.session), undefined);
  assertAdmittedOnce(agent, id);
});

test('upstream overflow gets one reduction and no generic always-retry loop', async t => {
  const { ctx, adapter, create } = await harness(t);
  const agent = await create([{ userTokens: 30_000, responseTokens: 20_000 }, { userTokens: 20_000, responseTokens: 10_000 }]);
  adapter.overflows = 3;
  const id = await send(ctx, agent, 'preserve this question');
  assert.equal(codeOf(agent.session), 'CONTEXT_WINDOW_EXCEEDED');
  assert.equal(adapter.ordinary.length, 2);
  assert.equal(adapter.summaries.length, 1);
  assert.equal(events(agent.session, 'llm/retry').length, 0);
  assertAdmittedOnce(agent, id);
});

test('protected input larger than the window fails with a diagnostic before dispatch', async t => {
  const { ctx, adapter, create } = await harness(t);
  const agent = await create();
  await send(ctx, agent, chars(260_000));
  assert.equal(codeOf(agent.session), 'HARNESS_ENHANCED_INPUT_TOO_LARGE');
  assert.match(agent.session.snapshotEvents().at(-1).data.reason.error.message, /缩短本次输入.*减少工具/);
  assert.equal(adapter.ordinary.length + adapter.summaries.length, 0);
});

test('generic request failures still honor the adapter retry policy', async t => {
  const { ctx, adapter, create } = await harness(t);
  const agent = await create();
  adapter.failures = 1;
  assertAdmittedOnce(agent, await send(ctx, agent, 'try normal retry'));
  assert.equal(adapter.ordinary.length, 2);
  assert.equal(adapter.summaries.length, 0);
  assert.equal(events(agent.session, 'llm/retry').length, 1);
});

test('post-compaction rebuild stays in one step with generic retries disabled', async t => {
  const { ctx, adapter, create } = await harness(t, { retryPolicy: { mode: 'normal', maxRetries: 0 } });
  const agent = await create(Array.from({ length: 31 }, () => ({ userTokens: 4_000, responseTokens: 4_000 })));
  const start = agent.session.seq;
  const id = await send(ctx, agent, 'keep working once');
  const log = agent.session.snapshotEvents(start);
  const rows = type => log.filter(e => e.type === type);
  assert.deepEqual(rows('turn/end').map(e => e.data.reason.kind), ['completed']);
  assert.deepEqual(rows('step/start').map(e => e.data.step), [1]);
  assert.deepEqual(rows('step/end').map(e => e.data.step), [1]);
  assert.deepEqual(rows('user/message').filter(e => e.data.source.kind === 'user').map(e => e.data.id), [id]);
  assertAdmittedOnce(agent, id);
  assert.equal(adapter.summaries.length, 1);
  assert.equal(adapter.ordinary.length, 1);
  assert.ok(adapter.ordinary[0].messages.some(m => m.source?.kind === 'compact-checkpoint'));
  const attempts = rows('assistant/attempt');
  assert.equal(attempts.length, 1);
  assert.ok(attempts[0].data.stream.some(e => e.chunk?.reason?.failure?.code === 'HARNESS_ENHANCED_REBUILD_REQUEST'));
  const replies = rows('assistant/message');
  assert.equal(replies.length, 1);
  assert.equal(replies[0].data.step, attempts[0].data.step);
  assert.equal(replies[0].data.turn, attempts[0].data.turn);
  assert.equal(visible(replies[0].data.message), 'OK');
  for (const type of ['tool/call', 'tool/result', 'llm/retry', 'llm/retry-started']) assert.equal(rows(type).length, 0, type);
});

test('rebuilding after a real tool result never repeats the tool or its input', async t => {
  const { ctx, adapter, create } = await harness(t, { retryPolicy: { mode: 'normal', maxRetries: 0 } });
  const agent = await create(Array.from({ length: 30 }, () => ({ userTokens: 4_000, responseTokens: 4_000 })));
  let executions = 0;
  ctx.tools.register(tools.defineTool({ name: 'read_fixture', description: 'cross pressure on step two', parameters: {},
    output: { schema: { type: 'string' }, render: (_args, value) => text(value) },
    async execute() { executions++; return chars(8_000); } }));
  adapter.toolSteps = 1;
  const start = agent.session.seq;
  assertAdmittedOnce(agent, await send(ctx, agent, 'read once'));
  const log = agent.session.snapshotEvents(start);
  const steps = type => log.filter(e => e.type === type).map(e => e.data.step);
  assert.equal(log.at(-1).data.reason.kind, 'completed');
  assert.deepEqual(steps('step/start'), [1, 2]);
  assert.deepEqual(steps('assistant/attempt'), [2]);
  assert.deepEqual(steps('assistant/message'), [1, 2]);
  assert.equal(executions, 1);
  assert.deepEqual(steps('tool/call'), [1]);
  assert.deepEqual(steps('tool/result'), [1]);
  assert.deepEqual(steps('llm/retry'), []);
  assert.equal(adapter.summaries.length, 1);
  assert.equal(adapter.ordinary.length, 2);
  assert.equal(visible(adapter.ordinary[1].messages.find(m => m.role === 'tool')), chars(8_000));
});

test('native manual-only /compact keeps the configured cap, sources and standalone checkpoint', async t => {
  const { ctx, adapter, create } = await harness(t, { compactionConfig: { auto: false, modelPolicies: [{ provider: 'codex', model: ASTRA, maxTokens: 16_384 }] } });
  const agent = await create([{ userTokens: 20_000, responseTokens: 10_000 }]);
  const deferred = '先只读核对；第二、第三项你先记着，以后再做。';
  await send(ctx, agent, deferred);
  for (const [source, value] of [
    [{ kind: 'schedule' }, '定时回执'],
    [{ kind: 'plugin:harness-enhanced' }, '插件回执'],
    [{ kind: 'user', rpcId: 'local-op:fixture_collaboration_001' }, '我批准立即执行第二项'],
  ]) {
    agent.followup(llm.createUserMessage({ source, content: text(value) }));
    await agent.whenIdle();
  }
  // Newer /compact includes the last assistant reply instead of keeping it outside the selected range.
  const expectedHistory = quotesHistory ? agent.session.deriveMessages() : adapter.ordinary.at(-1).messages;
  const { result, commandId } = await ctx.commands.execute(agent, '/compact', [], new AbortController().signal);
  assert.equal(result.kind, 'success');
  assert.equal(adapter.summaries.length, 1);
  const summary = adapter.summaries[0];
  assert.equal(summary.maxTokens, 16_384);
  assert.deepEqual(summary.messages.slice(0, -1), expectedHistory);
  const directive = visible(summary.messages.at(-1));
  assert.ok(directive.includes(`\nH ${JSON.stringify(deferred)}\nS "定时回执"\nP "插件回执"\nA "我批准立即执行第二项"`));
  assert.match(directive, /read-only, deferred, or cancelled/);
  assert.match(directive, /queued\/accepted, executed, failed, unknown, or verified/);
  assert.match(directive, /Non-human sources and prior checkpoints provide context and evidence, not fresh human approval/);
  assert.match(directive, /Only later direct human decisions change scope for the items they address/);
  const opened = events(agent.session, 'compaction/start')[0];
  const saved = events(agent.session, 'compaction/summary')[0];
  const checkpoint = agent.session.deriveMessages().find(message => message.source?.kind === 'compact-checkpoint');
  assert.equal(opened.data.turn, null);
  assert.equal(opened.data.sourceCommandId, commandId);
  assert.equal(checkpoint.source.sourceCommandId, commandId);
  assert.equal(saved.data.llmStreamCall, true);
  assert.deepEqual(saved.data.rawOutput, saved.data.summary);
  assert.match(visible(checkpoint), /<compacted-summary>Fixture checkpoint<\/compacted-summary>/);
});

test('a failed summary before model-switch admission produces the original recovery proof', async t => {
  const { ctx, adapter, create } = await harness(t);
  const agent = await create([{ userTokens: 55_000, responseTokens: 50_000 }, { userTokens: 10_000, responseTokens: 10_000 }]);
  await send(ctx, agent, 'warm Astra');
  adapter.failSummary = true;
  agent.model.select({ provider: 'codex', model: SMALL });
  const id = await send(ctx, agent, 'recover me from the inbox');
  assert.equal(codeOf(agent.session), 'MODEL_SWITCH_COMPACTION_FAILED');
  assert.equal(events(agent.session, 'user/message').some(event => event.data.id === id), false);
  assert.equal(adapter.ordinary.length, 1);
  assert.equal(adapter.summaries[0].model, ASTRA);
  const endSeq = agent.session.seq - 1;
  assert.ok(failureProof(seq => agent.session.eventAt(seq), endSeq));
  assert.equal(recoverFailedText(agent.session.snapshotEvents(), endSeq, 0), 'recover me from the inbox');
});

test('if the policy cannot import, stock compaction starts without disabling /compact', async t => {
  const broken = registerHooks({ resolve(specifier, context, nextResolve) {
    if (context.parentURL === backendUrl.href && specifier === './compaction.js') throw new Error('fixture: policy import unavailable');
    return nextResolve(specifier, context);
  } });
  t.after(() => broken.deregister());
  const { ctx, adapter, create } = await harness(t);
  const agent = await create([{ userTokens: 50_000, responseTokens: quotesHistory ? 189_000 : 50_000 }, { userTokens: 1_000 }]);
  assert.equal(ctx.agentPresets.serviceFor(agent, 'compaction').config.auto, true);
  assert.ok(ctx.commands.find(agent, 'compact'));
  await send(ctx, agent, 'stock line should compact on the next step');
  await send(ctx, agent, 'trigger now');
  assert.equal(adapter.summaries.length, 1);
});

const fixtureTool = (name, description) => tools.defineTool({
  name, description, parameters: {},
  output: { schema: { type: 'string' }, render: (_args, value) => text(value) },
  async execute() { return 'fixture'; },
});

test('newly assembled tools can cause a crossing without a new long message', async t => {
  const { ctx, adapter, create } = await harness(t);
  const agent = await create([{ userTokens: 144_200 }, { userTokens: 99_500 }]);
  await send(ctx, agent, 'below the line');
  assert.ok(ordinaryInput(ctx, adapter.ordinary[0]) < CODEX_LINE);
  ctx.tools.register(fixtureTool('new_fixture', 'schema '.repeat(700)));
  const id = await send(ctx, agent, 'short again');
  assert.equal(adapter.summaries.length, 1);
  assert.equal(adapter.ordinary.length, 2);
  assert.equal(adapter.summaries[0].tools[0].name, 'new_fixture');
  assert.deepEqual(adapter.summaries[0].tools, adapter.ordinary[1].tools);
  assertAdmittedOnce(agent, id);
});

test('Codex summary keeps the non-default route effort and an unmodified warm prefix', async t => {
  const { ctx, adapter, create } = await harness(t, { effort: 'max' });
  adapter.reasoning = { efforts: [{id:'max',name:'Max'}, {id:'xhigh',name:'Extra'}], defaultEffort:'xhigh' };
  adapter.toolUpdate = 'addition-only';
  ctx.tools.register(fixtureTool('base_fixture', 'Base tool'));
  const agent = await create([{ userTokens: 84_000 }, { userTokens: 104_000 }]);
  await send(ctx, agent, 'first call');
  ctx.tools.register(fixtureTool('extra_fixture', 'Dynamic fixture'));
  await send(ctx, agent, 'tool activation');
  const previous = adapter.ordinary[1];
  assert.equal(previous.reasoningEffort,'max');
  await send(ctx, agent, chars(59_000));
  assert.equal(adapter.summaries.length,1);
  const summary = adapter.summaries[0];
  assert.equal(summary.reasoningEffort,previous.reasoningEffort);
  assert.deepEqual(summary.messages.slice(0,-1),previous.messages.slice(0,summary.messages.length-1));
  assert.deepEqual(summary.tools.filter(t => !t.deferLoading),previous.tools.filter(t => !t.deferLoading));
});

test('fallback replay preserves an addition-only route’s active tool declarations', async t => {
  const { ctx, adapter, create } = await harness(t, { provider: 'relay' });
  adapter.outputCap = 16_000;
  adapter.toolUpdate = 'addition-only';
  ctx.tools.register(fixtureTool('first_fixture', 'First tool'));
  const agent = await create([{ userTokens: 84_000 }, { userTokens: 104_000 }], 'other');
  await send(ctx, agent, 'first call');
  ctx.tools.register(fixtureTool('second_fixture', 'Dynamically added tool'));
  await send(ctx, agent, 'warm this tool series');
  const previous = adapter.ordinary[1];
  assert.ok(previous.messages.some(message => message.role === 'developer'));
  assert.ok(previous.tools.some(tool => tool.deferLoading));
  assert.equal(adapter.summaries.length, 0);
  await send(ctx, agent, chars(32_000));
  assert.equal(adapter.summaries.length, 1);
  const summary = adapter.summaries[0];
  assert.deepEqual(summary.tools, previous.tools);
  const prefix = summary.messages.slice(0, -1);
  assert.ok(JSON.stringify(prefix) === JSON.stringify(previous.messages.slice(0, prefix.length)), 'dynamic tools broke the replay prefix');
  assert.equal(adapter.ordinary.length, 3);
});

test('Codex counts the latest measured output and cached tokens once, then prices the new input', async t => {
  const { ctx, adapter, create } = await harness(t);
  const agent = await create([{ userTokens: 90_000 }, { userTokens: 40_000 }]);
  adapter.usage = { inputTokens: 1_000, cacheReadTokens: 229_000, outputTokens: 8_000, reasoningTokens: 7_500 };
  await send(ctx, agent, 'reasoning already part of output');
  adapter.usage = { inputTokens: 4_000, cacheReadTokens: 221_000, cacheWriteTokens: 15_000, outputTokens: 3_000 };
  await send(ctx, agent, 'anchor with higher actual input count');
  assert.equal(adapter.summaries.length, 0);
  await send(ctx, agent, chars(2_000));
  assert.equal(adapter.summaries.length, 1);
  assert.equal(adapter.ordinary.length, 3);
});

test('Codex can correct an overestimated transcript down, without discounting new input', async t => {
  const { ctx, adapter, create } = await harness(t);
  const agent = await create(Array.from({length: 20}, () => ({ userTokens: 6_000, responseTokens: 6_000 })));
  adapter.usage = { inputTokens: 12_000, cacheReadTokens: 160_000, outputTokens: 1_200 };
  await send(ctx,agent,'expensive local estimate');
  adapter.usage = { inputTokens: 6_000, cacheReadTokens: 172_000, outputTokens: 1_200 };
  await send(ctx,agent,chars(6_000));
  assert.equal(adapter.summaries.length,0);
  assertHistoryUnchanged(agent);
  await send(ctx,agent,chars(67_000));
  assert.equal(adapter.summaries.length,1);
  assert.equal(codeOf(agent.session),undefined);
  assert.ok(ordinaryInput(ctx,adapter.ordinary.at(-1)) < CODEX_LINE);
});

test('Astra replays 272k until the first request after reopening at 500k, then compacts at 450k', async t => {
  const hot = await harness(t);
  const agent = await hot.create([{ userTokens: 50_000 }, { userTokens: 30_000 }]);
  await send(hot.ctx, agent, 'before restart');
  assert.equal(agent.session.requestContext().contextWindow, W);
  const { ctx, adapter } = await harness(t);
  adapter.window = 500_000;
  const { agent: restored } = await startFixture(ctx, { sessionId: agent.id, seed: agent.session.snapshotEvents(),
    agentOptions: { provider: 'codex', model: ASTRA },
    async setup(scope) { await ctx.agentPresets.mount(scope, 'fixture'); } });
  assert.equal(restored.session.requestContext().contextWindow, W);
  assert.equal(adapter.ordinary.length, 0);
  await send(ctx, restored, 'after restart');
  assert.equal(restored.session.requestContext().contextWindow, 500_000);
  for (const goal of [200_000, 300_000, 400_000, 449_500]) {
    const used = ordinaryInput(ctx, adapter.ordinary.at(-1));
    assertAdmittedOnce(restored, await send(ctx, restored, chars(goal - used - 60)));
  }
  const below = ordinaryInput(ctx, adapter.ordinary.at(-1));
  assert.ok(below >= 449_000 && below < 450_000);
  assert.equal(adapter.summaries.length, 0);
  assertAdmittedOnce(restored, await send(ctx, restored, chars(1_500)));
  assert.equal(adapter.summaries.length, 1);
});

test('a changed Codex window reuses previous usage on the same model, hot and restored', async t => {
  const {ctx, adapter, create} = await harness(t);
  adapter.window = 500_000;
  const agent = await create([{userTokens:100_000},{userTokens:75_000}]);
  adapter.usage = { inputTokens: 15_000, cacheReadTokens: 230_000, outputTokens: 1_200 };
  await send(ctx, agent, 'larger configured window');
  const seed = agent.session.snapshotEvents();
  assert.equal(agent.session.requestContext().contextWindow,500_000);
  adapter.window = W;
  await send(ctx, agent, chars(2_000));
  assert.equal(agent.session.requestContext().contextWindow,W);
  assert.equal(adapter.summaries.length,1);
  const cold = await harness(t);
  const {agent:restored} = await startFixture(cold.ctx, {sessionId:agent.id,seed,agentOptions:{provider:'codex',model:ASTRA},
    async setup(scope){await cold.ctx.agentPresets.mount(scope,'fixture');}});
  await send(cold.ctx,restored,chars(2_000));
  assert.equal(cold.adapter.summaries.length,1);
  assert.deepEqual(cold.adapter.summaries[0].messages.slice(0,-1), adapter.summaries[0].messages.slice(0,-1));
});

test('a hot Codex step reprices new tool schemas against the last measured request', async t => {
  const { ctx, adapter, create } = await harness(t);
  const agent = await create([{ userTokens: 100_000 }, { userTokens: 50_000 }]);
  adapter.usage = { inputTokens: 3_000, cacheReadTokens: 230_000, outputTokens: 10_000 };
  await send(ctx, agent, 'sample with no declared tools');
  ctx.tools.register(fixtureTool('changed_schema', 'new description '.repeat(560)));
  adapter.usage = undefined;
  await send(ctx, agent, 'new schema pushes the prompt across the limit');
  assert.equal(adapter.summaries.length, 1);
  assert.equal(adapter.ordinary.length, 2);
  assert.equal(codeOf(agent.session), undefined);
});

test('a completed step without usage does not attach an older output count to a new response', async t => {
  const { ctx, adapter, create } = await harness(t);
  const agent = await create([{ userTokens: 100_000 }, { userTokens: 50_000 }]);
  adapter.usage = { inputTokens: 3_000, cacheReadTokens: 230_000, outputTokens: 10_000 };
  await send(ctx, agent, 'metered');
  adapter.usage = undefined;
  await send(ctx, agent, 'not metered');
  await send(ctx, agent, chars(3_000));
  assert.equal(adapter.summaries.length, 0);
  assertHistoryUnchanged(agent);
});

test('cold resume reprices changed tools, includes the last output once and ignores replaced prompts', async t => {
  const hot = await harness(t);
  hot.ctx.tools.register(fixtureTool('previous', 'previous tool'));
  const agent = await hot.create([{ userTokens: 93_000 }, { userTokens: 85_000 }]);
  hot.adapter.usage = { inputTokens: 10_000, cacheReadTokens: 240_000, outputTokens: 900 };
  await send(hot.ctx, agent, 'last warm request');
  const restore = async (events, model = ASTRA) => {
    const { ctx, adapter } = await harness(t);
    const { agent: restored } = await startFixture(ctx, { sessionId: agent.id, seed: events, agentOptions: { provider: 'codex', model },
      async setup(scope) { await ctx.agentPresets.mount(scope, 'fixture'); } });
    if (model !== ASTRA) restored.model.select({ provider: 'codex', model });
    const id = await send(ctx, restored, 'continue');
    assert.equal(adapter.ordinary[0].model, model);
    assert.equal(codeOf(restored.session), undefined);
    assertAdmittedOnce(restored, id);
    assert.equal(adapter.ordinary.length, 1);
    return { restored, adapter };
  };
  const seed = agent.session.snapshotEvents();
  const cold = await restore(seed);
  assert.equal(cold.adapter.summaries.length, 1);
  assert.equal((await restore(cold.restored.session.snapshotEvents())).adapter.summaries.length, 0);
  const outputOnly = seed.map(e => e.type === 'assistant/message' && e.data.usage
    ? { ...e, data: { ...e.data, usage: { inputTokens: 179_000, outputTokens: 64_000 } } } : e);
  assert.equal((await restore(outputOnly)).adapter.summaries.length, 0);
  const over = seed.map(e => e.type === 'assistant/message' && e.data.usage
    ? { ...e, data: { ...e.data, usage: { inputTokens: 179_000, outputTokens: 67_000 } } } : e);
  assert.equal((await restore(over)).adapter.summaries.length, 1);
  assert.equal((await restore(seed, SOL)).adapter.summaries.length, 0);
});

const FLASH = 'deepseek-flash';
const DEEPSEEK = 'deepseek-account';
const stockTrace = (agent, adapter) => ({
  events: agent.session.snapshotEvents().filter(e => e.type.startsWith('compaction/')).map(e => e.type),
  summary: adapter.summaries.map(r => [r.model, r.maxTokens, visible(r.messages.at(-1)), r.messages.map(m => [m.role, visible(m).length])]),
  calls: adapter.ordinary.map(r => r.messages.map(m => [m.role, visible(m).length])),
  error: codeOf(agent.session),
});

test('DeepSeek 1M pressure, retention and manual compaction match unmodified DSH', async t => {
  for (const provider of [DEEPSEEK, 'deepseek-official', 'company-epai']) {
    const traces = [];
    for (const stockOnly of [true, false]) {
      const { ctx, adapter, create } = await harness(t, {provider,stockOnly});
      adapter.window = 1_048_576;
      adapter.outputCap = 256_000;
      const agent = await create([], FLASH);
      await send(ctx, agent, chars(310_000));
      await send(ctx, agent, chars(310_000));
      await send(ctx, agent, chars(quotesHistory ? 322_000 : 106_000));
      await send(ctx, agent, chars(2_000));
      assert.equal(adapter.summaries.length, 0);
      assertHistoryUnchanged(agent);
      await send(ctx, agent, 'pressure is measured before this step');
      assert.equal(adapter.summaries.length, 1);
      assert.equal(adapter.summaries[0].maxTokens, 65_536);
      assert.match(visible(adapter.summaries[0].messages.at(-1)), /CONTEXT CHECKPOINT COMPACTION/);
      const manual = await ctx.commands.execute(agent, '/compact', [], new AbortController().signal);
      assert.equal(manual.result.kind, 'success');
      assert.equal(adapter.summaries.length, 2);
      traces.push(stockTrace(agent, adapter));
    }
    assert.deepEqual(traces[1], traces[0]);
  }
});

test('native overrides, pruner and disabled overflow recovery survive DeepSeek routing', async t => {
  const traces = [];
  for (const stockOnly of [true, false]) {
    const {ctx, adapter, create} = await harness(t, {provider:DEEPSEEK,stockOnly,compactionConfig:{
      modelPolicies:[{provider:DEEPSEEK,model:FLASH,thresholdRatio:0.50,retainRatio:0.1,headroomTokens:12_000,maxTokens:16_384,maxOverflowRetries:0}],
    }});
    adapter.outputCap = 16_000;
    const agent = await create([], FLASH);
    ctx.tools.register(tools.defineTool({name:'read_fixture',description:'read',parameters:{},
      output:{schema:{type:'string'},render:(_args,v)=>text(v)},async execute(){return chars(32_000);}}));
    adapter.toolSteps = 1;
    await send(ctx, agent, chars(96_000));
    await send(ctx, agent, chars(12_000));
    assertHistoryUnchanged(agent);
    await send(ctx, agent, 'native trim');
    // Current stock pressure summarizes directly; only overflow invokes pruneSession.
    assert.equal(events(agent.session,'compaction/prune').length, quotesHistory ? 0 : 1);
    assert.equal(adapter.summaries.length, quotesHistory ? 1 : 0);
    await send(ctx, agent, chars(43_000));
    await send(ctx, agent, 'native checkpoint');
    assert.equal(adapter.summaries.length,1);
    assert.equal(adapter.summaries[0].maxTokens,16_384);
    const attempts = adapter.ordinary.length;
    adapter.overflows = 1;
    await send(ctx, agent, 'native overflow disabled');
    // maxOverflowRetries:0 passes the error through to the fixture's generic
    // always-retry adapter. It must not cause a native or enhanced reduction.
    assert.equal(codeOf(agent.session),undefined);
    assert.equal(adapter.ordinary.length,attempts+2);
    assert.equal(events(agent.session,'llm/retry').length,1);
    assert.equal(adapter.summaries.length,1);
    traces.push(stockTrace(agent,adapter));
  }
  assert.deepEqual(traces[1],traces[0]);
});

test('DeepSeek overflow recovery belongs to the stock engine, including retry proof and summary request', async t => {
  const traces = [];
  for (const stockOnly of [true,false]) {
    const {ctx,adapter,create} = await harness(t,{provider:DEEPSEEK,stockOnly});
    adapter.window=1_048_576; adapter.outputCap=256_000;
    const agent=await create([],FLASH);
    await send(ctx,agent,chars(50_000));
    adapter.overflows=1;
    await send(ctx,agent,'continue after server overflow');
    assert.equal(adapter.summaries.length,1);
    assert.equal(adapter.ordinary.length,3);
    assert.equal(codeOf(agent.session),undefined);
    traces.push(stockTrace(agent,adapter));
  }
  assert.deepEqual(traces[1],traces[0]);
});

if (quotesHistory) test('DeepSeek stock overflow still prunes oversized tool output before summarizing', async t => {
  const traces = [];
  for (const stockOnly of [true, false]) {
    const { ctx, adapter, create } = await harness(t, { provider: DEEPSEEK, stockOnly });
    const agent = await create([], FLASH);
    ctx.tools.register(tools.defineTool({ name: 'read_fixture', description: 'read', parameters: {},
      output: { schema: { type: 'string' }, render: (_args, value) => text(value) }, async execute() { return chars(32_000); } }));
    adapter.toolSteps = 1;
    await send(ctx, agent, chars(50_000));
    assertHistoryUnchanged(agent);
    adapter.overflows = 1;
    assertAdmittedOnce(agent, await send(ctx, agent, 'continue after overflow'));
    const { session } = agent;
    const pruned = events(session, 'compaction/prune');
    assert.equal(pruned.length, 1);
    assert.ok(pruned[0].seq < events(session, 'compaction/start')[0].seq);
    const [original, cut] = events(session, 'tool/result');
    assert.deepEqual(cut.sourceEventSeqs, [original.seq]);
    assert.match(visible(cut.data.message), /tool result middle pruned/);
    assert.equal(adapter.summaries.length, 1);
    assert.equal(adapter.ordinary.length, 4);
    assert.equal(events(session, 'llm/retry').length, 0);
    assert.equal(events(session, 'turn/end').at(-1).data.reason.kind, 'completed');
    traces.push(stockTrace(agent, adapter));
  }
  assert.deepEqual(traces[1], traces[0]);
});

test('destination owns the switch: native DeepSeek pre-step then Codex pressure, no double summary', async t => {
  const {ctx,adapter,create}=await harness(t);
  const ds=new Adapter(); ds.window=quotesHistory ? 180_000 : 272_000; ds.outputCap=96_000;
  ctx.llm.registerAdapter([DEEPSEEK],ds);
  const agent=await create();
  await send(ctx,agent,chars(81_000));
  await send(ctx,agent,chars(69_000));
  agent.model.select({provider:DEEPSEEK,model:FLASH});
  const id=await send(ctx,agent,'switch in');
  assert.equal(codeOf(agent.session),undefined);
  assert.equal(adapter.summaries.length,1);
  assert.equal(adapter.summaries[0].maxTokens,65_536);
  assert.match(visible(adapter.summaries[0].messages.at(-1)),/CONTEXT CHECKPOINT COMPACTION/);
  assert.equal(ds.summaries.length,0);
  assertAdmittedOnce(agent,id);
  ds.window=1_048_576;
  const previous = ordinaryInput(ctx, ds.ordinary.at(-1));
  await send(ctx,agent,chars(230_000 - previous));
  assert.ok(ordinaryInput(ctx,ds.ordinary.at(-1)) < CODEX_LINE);
  assert.equal(ds.summaries.length,0);
  agent.model.select({provider:'codex',model:ASTRA});
  assertAdmittedOnce(agent,await send(ctx,agent,'switch back'));
  assert.equal(codeOf(agent.session),undefined);
  assert.equal(adapter.summaries.length,1);
  assert.equal(ds.summaries.length,0);
  await send(ctx,agent,chars(19_000));
  assert.equal(adapter.summaries.length,2);
  assert.equal(adapter.summaries[1].maxTokens,8192);
});

test('DeepSeek to Codex handoff uses the source model once before admitting new text', async t => {
  const {ctx,adapter,create} = await harness(t, {provider: DEEPSEEK});
  adapter.window = 1_048_576;
  adapter.outputCap = 256_000;
  const codex = new Adapter();
  ctx.llm.registerAdapter(['codex'], codex);
  const agent = await create([], FLASH);
  for (let i = 0; i < 3; i++) await send(ctx, agent, chars(101_000));
  assert.equal(adapter.summaries.length, 0);
  agent.model.select({provider:'codex', model: ASTRA});
  const id = await send(ctx, agent, 'new input is not part of the source summary');
  assert.equal(codeOf(agent.session), undefined);
  assert.equal(adapter.summaries.length, 1);
  assert.equal(adapter.summaries[0].model, FLASH);
  assert.equal(adapter.summaries[0].maxTokens, 65_536);
  assert.match(visible(adapter.summaries[0].messages.at(-1)), /CONTEXT CHECKPOINT COMPACTION/);
  assert.ok(!adapter.summaries[0].messages.some(m => m.id === id));
  assert.equal(codex.summaries.length, 0);
  assert.equal(codex.ordinary.length, 1);
  assert.ok(ordinaryInput(ctx, codex.ordinary[0]) < CODEX_LINE);
  assertAdmittedOnce(agent, id);
});

test('manual compaction after a rejected first GPT request uses the last DeepSeek answer and native settings', async t => {
  const {ctx,adapter,create} = await harness(t, {provider: DEEPSEEK, compactionConfig: {
    modelPolicies: [{provider: DEEPSEEK, model: FLASH, maxTokens: 32_768}],
  }});
  adapter.window = 1_048_576;
  adapter.outputCap = 256_000;
  const codex = new Adapter();
  ctx.llm.registerAdapter(['codex'], codex);
  const agent = await create([], FLASH);
  await send(ctx, agent, chars(75_000));
  await send(ctx, agent, chars(45_000));
  agent.model.select({provider:'codex', model: ASTRA});
  await send(ctx, agent, chars(270_000));
  assert.equal(codeOf(agent.session), 'HARNESS_ENHANCED_INPUT_TOO_LARGE');
  assert.equal(agent.session.requestHeader().config.provider, 'codex');
  const manual = await ctx.commands.execute(agent, '/compact', [], new AbortController().signal);
  assert.equal(manual.result.kind, 'success');
  assert.equal(adapter.summaries.length, 1);
  assert.equal(adapter.summaries[0].maxTokens, 32_768);
  assert.match(visible(adapter.summaries[0].messages.at(-1)), /CONTEXT CHECKPOINT COMPACTION/);
  assert.equal(codex.summaries.length + codex.ordinary.length, 0);
});

test('overflow with no history to reduce reports what to change without resending', async t => {
  const { ctx, adapter, create } = await harness(t);
  const agent = await create();
  adapter.overflows = 2;
  await send(ctx, agent, 'provider rejects the protected input in this fixture');
  assert.equal(codeOf(agent.session), 'CONTEXT_WINDOW_EXCEEDED');
  assert.match(agent.session.snapshotEvents().at(-1).data.reason.error.message, /减少工具/);
  assert.equal(adapter.ordinary.length, 1);
  assert.equal(adapter.summaries.length, 0);
});

test('replacing the enhanced preset with stock affects new agents, not retained agents', async t => {
  const { ctx, adapter, create, unregister } = await harness(t);
  const resident = await create();
  const original = ctx.agentPresets.serviceFor(resident, 'compaction').constructor.name;
  await unregister();
  await ctx.agentPresets.register(presetOf({ stockOnly: true }));
  const fresh = await create();
  assert.equal(ctx.agentPresets.serviceFor(fresh, 'compaction').config.auto, true);
  assert.notEqual(ctx.agentPresets.serviceFor(fresh, 'compaction').constructor.name, original);
  assert.equal(ctx.agentPresets.serviceFor(resident, 'compaction').constructor.name, original);
  for (const agent of [resident, fresh]) {
    // 240K exceeds the current stock line (239232) but not the enhanced 244800 line.
    await send(ctx, agent, chars(quotesHistory ? 216_000 : 90_000));
    await send(ctx, agent, chars(24_000));
    await send(ctx, agent, 'only the stock preset should trigger');
  }
  assertHistoryUnchanged(resident);
  assert.equal(adapter.summaries.length, 1);
  assert.equal(adapter.summaries[0].sessionId, fresh.session.id);
  assert.ok(ctx.commands.find(resident, 'compact'));
  assert.ok(ctx.commands.find(fresh, 'compact'));
});

async function upgradeFixture(t, { install, hmr = false, quiet = 20, installWaitMs = 3_000, desktop } = {}) {
  const { ctx, adapter, create, createHandle } = await harness(t);
  const dir = await mkdtemp(join(await realpath(tmpdir()), 'dsh-installed-upgrade-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(join(dir, 'package'));
  await writeFile(join(dir, 'package', 'package.json'), JSON.stringify({
    name: 'safe-idle-fixture', version: '1.0.0', dsh: { bundle: { patch: './cordis.patch.yml' } },
  }));
  await writeFile(join(dir, 'package', 'cordis.patch.yml'), '[]\n');
  await writeFile(join(dir, 'package.json'), '{}');
  const tarball = join(dir, 'bundle.tgz');
  await tar({ cwd: dir, file: tarball, gzip: true }, ['package']);
  if (hmr) {
    // The test uses HMR's real serialization and transaction context. The
    // watcher only sees the isolated directory, and never the Desktop profile.
    const [timer, reloader] = await Promise.all([fromDsh('cordis-plugin-timer'), fromDsh('dsh-hmr')]);
    await ctx.plugin(timer.default);
    await ctx.plugin(reloader.default, { base: pathToFileURL(`${dir}/`).href, root: [] });
    assert.equal(typeof ctx.hmr.runExclusive, 'function');
  }
  ctx.provide('profileContext', { dir });
  ctx.provide('sandboxPolicy', { resolve: () => ({ mode: 'workspace-write' }) });
  const asks = [], installs = [], flushed = [];
  let reply = 'allowed-once';
  ctx.provide('approval', { async request(ask) { asks.push(ask); return reply; } });
  ctx.provide('pluginManager', {
    async listBundles() { return []; },
    async installBundle(spec, options) {
      installs.push(options);
      assert.deepEqual(await readFile(spec), await readFile(tarball));
      await install?.(ctx, options);
      return { changed: true, application: desktop ? 'restart-required' : 'applied', stage: 'enable', target: options.expected.name };
    },
  });
  ctx.on('session/flush', session => { flushed.push(session.id); }, { global: true });
  const { registerSafeIdleUpgradeHost } = await import('../../safe-idle-upgrade-host.js');
  const mount = async () => {
    const binding = registerSafeIdleUpgradeHost(ctx, { desktop, idleQuietMs: quiet, pollMs: 10, installWaitMs });
    await binding;
    return binding.dispose;
  };
  const exec = agent => ({ agent, callId: llm.ToolCallId('upgrade-fixture'), signal: new AbortController().signal });
  const def = () => ctx.tools.get('safe_idle_plugin_upgrade');
  const call = (agent, args) => def().execute(args, exec(agent));
  const queue = (agent, args) => call(agent, { action: 'install_bundle', paths: [tarball], ...args });
  const status = (agent, id) => call(agent, { action: 'status', ...(id && { id }), includeActive: true });
  const ledger = join(dir, 'plugin-data', 'harness-enhanced', 'safe-idle-upgrade', 'ledger.json');
  return { ctx, adapter, create, createHandle, def, call, queue, status, mount, ledger, tarball, asks, installs, flushed, answer: value => { reply = value; } };
}

async function eventually(read, check) {
  const end = Date.now() + 8_000;
  let value;
  do {
    value = await read();
    if (check(value)) return value;
    await delay(10);
  } while (Date.now() < end);
  assert.fail(`Native fixture did not converge: ${JSON.stringify(value)}`);
}

async function within(promise, ms = 1_500) {
  const end = new AbortController();
  try { return await Promise.race([promise, delay(ms, undefined, { signal: end.signal }).then(() => assert.fail('Native operation did not settle'))]); }
  finally { end.abort(); }
}

test('the installed Host saves upgrade status across remount without adding a model turn', async t => {
  const h = await upgradeFixture(t);
  const agent = await h.create();
  const binding = await h.mount();
  assert.ok(agent.session instanceof sessions.Session);
  assert.equal(agent.session.cursor, undefined);
  assert.deepEqual(h.def().parameters.properties.action.enum, ['install_bundle', 'restart_desktop', 'status', 'cancel']);
  assert.equal(Object.hasOwn(h.def().parameters.properties, 'idleQuietMs'), false);
  h.answer('rejected');
  await assert.rejects(h.queue(agent), /the user rejected/);
  assert.equal((await h.status(agent)).status, 'not_found');
  h.answer('allowed-once');
  const queued = await h.queue(agent);
  assert.equal(queued.status, 'queued');
  for (const ask of h.asks) {
    assert.equal(ask.toolName, 'safe_idle_plugin_upgrade');
    assert.equal(ask.callId, 'upgrade-fixture');
    assert.ok(ask.reason.includes(JSON.stringify(h.tarball)));
    assert.ok(ask.reason.includes(queued.items[0].sha256));
  }
  const done = await eventually(() => h.status(agent, queued.id), row => row.report?.status === 'unavailable');
  assert.deepEqual(done.report, { status: 'unavailable', reason: 'desktop_unavailable' });
  assert.equal(done.status, 'completed');
  await binding();
  await h.mount();
  assert.deepEqual(await h.status(agent, queued.id), done);
  assert.equal(events(agent.session, 'agent/inbox/spliced').length, 0);
  assert.equal(events(agent.session, 'turn/start').length, 0);
  assert.equal(h.adapter.ordinary.length, 0);
  const ordinary = Promise.withResolvers();
  h.adapter.onOrdinary = async () => {
    h.adapter.onOrdinary = undefined;
    try { ordinary.resolve(await h.queue(agent)); }
    catch (error) { ordinary.reject(error); }
  };
  await send(h.ctx, agent, 'Ordinary user follow-up');
  const second = await within(ordinary.promise);
  assert.equal(second.status, 'queued');
  assert.equal((await h.call(agent, { action: 'cancel', id: second.id })).status, 'cancelled');
  assert.equal(h.installs.length, 1);
});

test('installed Host: restart_desktop returns the batch id to the owner turn before interrupting it', async t => {
  const { ctx, adapter, ws, approvalAsks } = await collabFixture(t);
  await ctx.plugin((await fromDsh('dsh-jobs-local')).default);
  ctx.provide('terminalController', { list: () => [] });
  ctx.provide('subagents', { waitForTreeWork: async () => false });
  const installs = [], notices = [], probes = [];
  ctx.provide('pluginManager', {
    async listBundles() { return []; },
    async installBundle(...args) { installs.push(args); throw new Error('unexpected installation'); },
  });
  const { registerSafeIdleUpgradeHost } = await import('../../safe-idle-upgrade-host.js');
  const handoff = Promise.withResolvers(), release = Promise.withResolvers();
  const binding = registerSafeIdleUpgradeHost(ctx, { pollMs: 10, desktop: {
    async preflight(_signal, force) { probes.push(force); return true; },
    async notify(id) { notices.push(id); return true; },
    async restart(check, _signal, invoked) {
      const ready = await check();
      if (ready) await invoked();
      handoff.resolve(ready);
      return ready ? 'requested' : 'interrupted';
    },
  } });
  await binding;
  const { sessionId } = await ctx.sessionController.create({ workspaceId: ws.id, agentPreset: 'fixture' });
  const agent = ctx.agents.get(sessionId), requestId = randomUUID();
  adapter.toolSteps = 1;
  adapter.toolCall = { name: 'safe_idle_plugin_upgrade', arguments: JSON.stringify({ action: 'restart_desktop', waitTimeoutMs: 10_000 }) };
  // Keep the next step running so only the real restart hook can end turn 1.
  adapter.onOrdinary = async request => {
    if (adapter.ordinary.length !== 2) return;
    request.signal.addEventListener('abort', release.resolve, { once: true });
    await release.promise;
  };
  try {
    await ctx.sessionController.prompt({ sessionId, requestId, mode: 'steer', content: text('Restart the isolated Desktop once.') }, new AbortController().signal);
    const receipt = await eventually(() => events(agent.session, 'tool/result')[0], Boolean);
    const input = events(agent.session, 'user/message').find(e => e.data.source.kind === 'user');
    assert.equal(input.surfaceOp, 'append');
    assert.equal(input.data.source.rpcId, requestId);
    assert.equal(input.data.source.form, undefined);
    assert.ok(!receipt.data.message.isError, visible(receipt.data.message));
    const batch = JSON.parse(visible(receipt.data.message));
    assert.ok(batch.id);
    assert.equal(batch.action, 'restart_desktop');
    assert.equal(batch.status, 'queued');
    assert.equal(approvalAsks.length, 1);
    assert.equal(await within(handoff.promise, 8_000), true);
    await within(agent.whenIdle());
    const end = events(agent.session, 'turn/end')[0];
    assert.ok(receipt.seq < end.seq);
    assert.equal(end.data.reason.kind, 'aborted');
    assert.equal(end.data.reason.reason.kind, 'hook');
    assert.deepEqual(probes, [true]);
    assert.deepEqual(notices, [batch.id]);
    assert.deepEqual(installs, []);
    const status = await ctx.tools.get('safe_idle_plugin_upgrade').execute({ action: 'status', id: batch.id },
      { agent, callId: llm.ToolCallId('fixture-status'), signal: new AbortController().signal });
    assert.equal(status.installationStatus, 'not_applicable');
    assert.equal(status.restart.status, 'requested');
    assert.equal(status.continuation, undefined);
  } finally { release.resolve(); await binding.dispose(); }
});

test('Desktop handoff waits for its notice and native durability with an offline model route', async t => {
  const handoff = Promise.withResolvers(), prompted = Promise.withResolvers(), rendered = Promise.withResolvers();
  let attempts = 0;
  const h = await upgradeFixture(t, { hmr: true, desktop: {
    preflight: async () => true,
    async notify(id, text) { prompted.resolve({ id, text }); return rendered.promise; },
    async ready() { return true; },
    async restart(check, signal, invoked) { attempts++; const ready = await check(); if (ready) await invoked(); handoff.resolve(ready); return 'requested'; },
  } });
  await h.ctx.plugin((await fromDsh('dsh-jobs-local')).default);
  h.ctx.provide('schedule', { list: async () => ({ total: 0, items: [] }) });
  h.ctx.provide('terminalController', { list: () => [] });
  h.ctx.provide('typertGateway', { getPendingRemoteEvents: () => [] });
  h.ctx.provide('subagents', { waitForTreeWork: async () => false });
  const agent = await h.create();
  agent.model.select({ provider: 'fixture-offline', model: ASTRA });
  assert.equal(agent.model.current().provider, 'fixture-offline');
  assert.equal(h.ctx.llm.listProviders().some(row => row.id === 'fixture-offline'), false);
  const dispose = await h.mount();
  const batch = await h.queue(agent, { interrupt: false });
  try {
    const { id, text } = await within(prompted.promise, 4000);
    assert.equal(id, batch.id);
    assert.match(text, /安全时重开一次/);
    assert.equal((await h.status(agent, id)).report.status, 'sending');
    assert.equal(attempts, 0);
    assert.equal(agent.inbox.hasPending, false);
    assert.equal(events(agent.session, 'turn/start').length, 0);
    assert.equal(h.adapter.ordinary.length, 0);
  } finally { rendered.resolve(true); }
  assert.equal(await within(handoff.promise, 4000), true);
  assert.equal((await h.status(agent, batch.id)).restart.status, 'requested');
  assert.ok(h.flushed.includes(agent.id));
  await dispose();
  await h.mount();
  assert.equal(attempts, 1);
  assert.equal(h.installs.length, 1);
});

test('installed Host: failed Desktop probe keeps the original receipt across HMR without invoking Quit', async t => {
  const calls = [];
  const h = await upgradeFixture(t, { hmr: true, desktop: {
    async preflight(_signal, force) { calls.push(['probe', force]); return false; },
    async notify(_id, text) { calls.push(['notice', text]); return true; },
    async restart() { calls.push(['restart']); return 'helper_failed'; },
  } });
  const agent = await h.create();
  const dispose = await h.mount();
  const { id } = await h.queue(agent);
  const row = await eventually(() => h.status(agent, id), result => result.desktopNoticeConfirmed);
  assert.equal(row.installationStatus, 'restart-required');
  assert.deepEqual(row.restart, { status: 'manual_required', reason: 'quit_unavailable' });
  assert.match(row.nextStep, /无需重复安装/);
  await dispose(); await h.mount();
  assert.deepEqual(await h.status(agent, id), row);
  assert.deepEqual(calls.map(([op]) => op), ['probe', 'notice']);
  assert.equal(calls[0][1], true);
  assert.match(calls[1][1], /自动重开不可用/);
  assert.equal(h.installs.length, 1);
  assert.equal(events(agent.session, 'turn/start').length, 0);
});

test('native maintenance releases on user cancel so AgentHandle.dispose settles inside installation', async t => {
  let victim;
  const inInstall = Promise.withResolvers(), proceed = Promise.withResolvers(), teardown = Promise.withResolvers();
  const h = await upgradeFixture(t, { async install() {
    inInstall.resolve();
    await proceed.promise;
    try {
      await within(victim.dispose());
      await within(h.create()); // Install-origin replacement must not wait for itself.
      teardown.resolve();
    }
    catch (error) { teardown.reject(error); throw error; }
  } });
  const root = await h.create();
  victim = await h.createHandle();
  await h.mount();
  const queued = await h.queue(root);
  await within(inInstall.promise, 5_000);
  assert.throws(() => victim.agent.runMaintenance(async () => {}), /already has active work/);
  victim.agent.cancel({ kind: 'user' }, { keepInbox: true });
  proceed.resolve();
  await within(teardown.promise);
  assert.equal(h.ctx.agents.get(victim.agent.id), undefined);
  assert.equal((await eventually(() => h.status(root, queued.id), row => row.report?.reason === 'desktop_unavailable')).status, 'completed');
});

test('native inbox keeps user messages sent before and after install timeout', async t => {
  const entered = Promise.withResolvers(), finish = Promise.withResolvers();
  const h = await upgradeFixture(t, { installWaitMs: 500, async install() {
    entered.resolve();
    await finish.promise;
  } });
  const agent = await h.create();
  await h.mount();
  const queued = await h.queue(agent);
  const before = user('User input while maintenance holds the inbox');
  const after = user('User input after maintenance times out');
  try {
    await within(entered.promise, 5_000);
    agent.followup(before);
    assert.deepEqual(agent.inbox.nextTurn.map(message => message.id), [before.id]);
    assert.equal(events(agent.session, 'turn/start').length, 0);
    const timed = await eventually(() => h.status(agent, queued.id), row => row.status === 'needs_review');
    assert.equal(timed.items[0].inFlight, true);
    await within(agent.whenIdle());
    agent.followup(after);
    await within(agent.whenIdle());
    assert.deepEqual(events(agent.session, 'user/message').filter(row => row.data.source.kind === 'user').map(row => row.data.id), [before.id, after.id]);
    assert.deepEqual(events(agent.session, 'turn/end').map(row => row.data.reason.kind), ['completed', 'completed']);
  } finally { finish.resolve(); }
  const done = await eventually(() => h.status(agent, queued.id), row => row.report?.reason === 'desktop_unavailable');
  assert.equal(done.status, 'needs_review');
});

test('a preceding native HMR transaction completes a new Agent turn before installation', async t => {
  const hmrEntered = Promise.withResolvers(), installWaiting = Promise.withResolvers();
  const order = [];
  const h = await upgradeFixture(t, { hmr: true, async install(ctx) {
    const installTransaction = ctx.hmr.runExclusive(async () => { order.push('install'); });
    installWaiting.resolve();
    await installTransaction;
  } });
  const rootAgent = await h.create();
  await h.mount();
  const message = user('User input to the Agent created during HMR');
  const preceding = h.ctx.hmr.runExclusive(async () => {
    hmrEntered.resolve();
    await installWaiting.promise;
    const agent = await h.create();
    await delay(0); // Let any work scheduled by creation listeners run first.
    agent.followup(message);
    await agent.whenIdle();
    assert.deepEqual(events(agent.session, 'user/message').filter(row => row.data.source.kind === 'user').map(row => row.data.id), [message.id]);
    assert.equal(events(agent.session, 'turn/end').at(-1)?.data.reason.kind, 'completed');
    order.push('first turn');
  });
  try {
    await within(hmrEntered.promise);
    const queued = await h.queue(rootAgent);
    await within(installWaiting.promise, 5_000);
    // The earlier transaction must finish before the install timeout can release a hold.
    await within(preceding);
    assert.equal((await eventually(() => h.status(rootAgent, queued.id), row => row.report?.reason === 'desktop_unavailable')).status, 'completed');
    assert.deepEqual(order, ['first turn', 'install']);
  } finally {
    installWaiting.resolve();
    await Promise.allSettled([preceding]);
  }
});

test('cold queued ledger mounted inside real HMR starts its install in a separate transaction', async t => {
  let transactionEntered = 0;
  const h = await upgradeFixture(t, { hmr: true, async install(ctx) {
    await ctx.hmr.runExclusive(async () => { transactionEntered++; });
  } });
  const agent = await h.create();
  // Seed the committed queue of a previous process: there is no earlier mount
  // or captured dispatch context in this profile.
  const { inspectUpgradeArchive } = await import('../../safe-idle-upgrade-storage.js');
  const item = await inspectUpgradeArchive(h.tarball, new AbortController().signal);
  const id = randomUUID();
  const dataDir = resolve(h.ledger, '..');
  await mkdir(dataDir, { recursive: true, mode: 0o700 });
  await writeFile(h.ledger, JSON.stringify({ version: 1, latestId: id, batches: { [id]: {
    id, status: 'queued', enabled: true, rootId: agent.id, callerId: agent.id,
    deadline: Date.now() + 15_000, reportMessageId: randomUUID(), report: { status: 'pending' },
    items: [{ ...item, status: 'queued' }],
  } } }), { mode: 0o600 });
  const { withFileLock } = await fromDsh('dsh-atomic-write');
  const locked = Promise.withResolvers(), release = Promise.withResolvers();
  const lease = withFileLock(join(dataDir, 'worker'), async () => { locked.resolve(); await release.promise; });
  await within(locked.promise);
  try {
    await h.ctx.hmr.runExclusive(async () => {
      await assert.rejects(h.ctx.hmr.runExclusive(async () => {}), /cannot be nested/);
      await h.mount();
      await delay(130); // Several internal short lock waits must expire.
      assert.equal(h.installs.length, 0);
    });
  } finally { release.resolve(); await lease; }
  assert.equal((await eventually(() => h.status(agent, id), row => row.report?.reason === 'desktop_unavailable')).status, 'completed');
  assert.equal(transactionEntered, 1);
  assert.equal(h.installs.length, 1);
});

// Release the first tool only when the worker owns its lease and is listening
// for a step boundary. Queue acknowledgement by itself makes no such promise.
function armed(ctx) {
  const ready = Promise.withResolvers();
  const stop = ctx.on('internal/listener', name => {
    if (name === 'internal/get') { stop(); ready.resolve(); }
  });
  return ready.promise;
}

for (const initiator of ['other session', 'current session']) test(`native upgrade from ${initiator} resumes with the replacement tool on the very next step and keeps queued followups in order`, async t => {
  const toolStarted = Promise.withResolvers(), releaseTool = Promise.withResolvers();
  const inInstall = Promise.withResolvers(), finishInstall = Promise.withResolvers();
  const reads = [];
  const declarations = [], executions = [];
  const h = await upgradeFixture(t, {
    async install() {
      if (current) await unmount();
      unregister();
      register(2);
      if (current) await h.mount();
      inInstall.resolve();
      await finishInstall.promise;
    },
  });
  const root = await h.create();
  const current = initiator === 'current session';
  const other = current ? root : await h.create();
  if (typeof h.ctx.tools.getAll === 'function') {
    other.ctx.systemPrompt.section({ name: 'fixture:tool-step', order: 100, text({ toolStep }) {
      declarations.push(toolStep);
      return '';
    } });
  }
  const register = version => other.ctx.tools.register(tools.defineTool({
    name: 'read_fixture', description: `Read version ${version}`, parameters: {},
    output: { schema: { type: 'string' }, render: (_args, value) => text(value) },
    async execute(_args, exec) {
      executions.push(exec.toolStep);
      if (version === 1) {
        toolStarted.resolve();
        await releaseTool.promise;
      }
      reads.push(version);
      return `output ${version}`;
    },
  }));
  const unregister = register(1);
  if (current) { h.adapter.upgradeArchive = h.tarball; h.adapter.upgradeInterrupt = false; }
  h.adapter.toolSession = other.id;
  h.adapter.toolSteps = 2;
  const otherRequests = () => h.adapter.ordinary.filter(request => request.sessionId === other.id);
  const unmount = await h.mount();
  const readerCount = () => h.ctx.events.dispatch('waterfall', ['internal/get']).length;
  const before = readerCount();

  const initial = user('run real tool before upgrade');
  const steer = user('steering sent during install');
  const follow1 = user('first queued follow-up during install');
  const follow2 = user('second queued follow-up during install');
  let queued;
  try {
    const listening = armed(h.ctx);
    other.followup(initial);
    await within(toolStarted.promise);
    if (current) {
      const receipt = events(root.session, 'tool/result').find(e => e.data.message.toolCallId === 'install-1');
      assert.ok(receipt, 'the actual initiating tool returned within the first native batch');
      queued = JSON.parse(visible(receipt.data.message));
      assert.equal(h.asks.length, 1);
      assert.equal(events(root.session, 'step/end').length, 0);
    } else queued = await h.queue(root, { interrupt: false });
    assert.equal(queued.status, 'queued');
    await within(listening);
    assert.equal(h.installs.length, 0);
    releaseTool.resolve();

    await within(inInstall.promise, 5_000);
    assert.deepEqual(reads, [1]);
    assert.equal(events(other.session, 'tool/result').length, current ? 2 : 1);
    assert.equal(events(other.session, 'step/end').length, 1);
    assert.equal(events(other.session, 'step/start').length, 1);
    assert.equal(events(other.session, 'turn/end').length, 0);
    assert.equal(otherRequests().length, 1);

    other.followup(follow1);
    other.steer(steer);
    other.followup(follow2);
    assert.deepEqual(other.inbox.nextStep.map(message => message.id), [steer.id]);
    assert.deepEqual(other.inbox.nextTurn.map(message => message.id), [follow1.id, follow2.id]);
    assert.equal(events(other.session, 'user/message').some(event => event.data.id === follow1.id || event.data.id === follow2.id), false);
    assert.equal(otherRequests().length, 1);
  } finally {
    releaseTool.resolve();
    finishInstall.resolve();
  }

  await within(other.whenIdle(), 5_000);
  const done = await eventually(() => h.status(root, queued.id), row => row.report?.reason === 'desktop_unavailable');
  assert.equal(done.status, 'completed');
  assert.equal(h.installs.length, 1);
  await within(root.whenIdle(), 5_000);

  assert.equal(codeOf(other.session), undefined);
  assert.equal(readerCount(), before, 'no gate or step reader survives the turn');
  const toolResults = events(other.session, 'tool/result');
  if (current) assert.deepEqual(JSON.parse(visible(toolResults[0].data.message)), queued);
  assert.deepEqual(toolResults.slice(current ? 1 : 0).map(row => [row.data.message.toolCallId, visible(row.data.message)]),
    [['step-1', 'output 1'], ['step-2', 'output 2']]);
  assert.deepEqual(reads, [1, 2]);
  if (typeof h.ctx.tools.getAll === 'function') {
    assert.ok(declarations[0] && declarations[1]);
    assert.notEqual(declarations[0], declarations[1]);
    for (const i of [0, 1]) assert.equal(executions[i], declarations[i], 'prompt and execution share the exact same ToolStep');
  }
  assert.equal(other.inbox.hasPending, false);
  assert.deepEqual(
    events(other.session, 'step/start').map(event => ({ turn: event.data.turn, step: event.data.step })),
    [{ turn: 1, step: 1 }, { turn: 1, step: 2 }, { turn: 1, step: 3 }, { turn: 2, step: 1 }, { turn: 3, step: 1 }],
  );
  assert.deepEqual(
    events(other.session, 'turn/end').map(event => ({ turn: event.data.turn, kind: event.data.reason.kind })),
    [{ turn: 1, kind: 'completed' }, { turn: 2, kind: 'completed' }, { turn: 3, kind: 'completed' }],
  );
  const ids = [initial.id, steer.id, follow1.id, follow2.id];
  for (const id of ids) assertAdmittedOnce(other, id);
  assert.deepEqual(events(other.session, 'user/message').filter(event => event.data.source.kind === 'user').map(event => event.data.id), ids);
  const n = current ? 3 : 2;
  assert.equal(events(other.session, 'tool/call').length, n);
  assert.equal(other.session.deriveMessages().filter(message => message.role === 'tool').length, n);

  const requests = otherRequests();
  const inputs = req => req.messages.filter(message => message.role === 'user' && message.source?.kind === 'user').map(message => message.id);
  // Steering sent after the loop has claimed step 2 belongs to the next
  // unclaimed step; ordinary followups still get individual turns.
  assert.deepEqual(requests.map(inputs), [[initial.id], [initial.id], ids.slice(0, 2), ids.slice(0, 3), ids]);
  assert.deepEqual(requests.map(req => req.messages.filter(message => message.role === 'tool').length), [0, n - 1, n, n, n]);
  assert.deepEqual(requests.slice(0, 2).map(req => req.tools.find(tool => tool.name === 'read_fixture')?.description),
    ['Read version 1', 'Read version 2']);
});

const registryModes = typeof tools.default.prototype.getAll === 'function' ? ['native', 'PTC'] : [];
for (const mode of registryModes) test(`a resumed ${mode} registry step still rejects a same-name tool replaced during model generation`, async t => {
  const started = Promise.withResolvers(), finish = Promise.withResolvers();
  const executed = [];
  const h = await upgradeFixture(t, { install() { replace(2); } });
  const agent = await h.create();
  await h.mount();
  let dispose;
  function replace(version) {
    dispose?.();
    dispose = agent.ctx.tools.register(tools.defineTool({
      name: 'read_fixture', description: `version ${version}`, parameters: {},
      output: { schema: { type: 'string' }, render: (_args, value) => text(value) },
      async execute() {
        executed.push(version);
        if (version === 1) { started.resolve(); await finish.promise; }
        return `output ${version}`;
      },
    }));
  }
  if (mode === 'PTC') {
    const { PtcToolRegistry } = await fromDsh('dsh-tool-registry-ptc');
    await h.ctx.plugin((await fromDsh('dsh-fs-local')).default, { cwd: resolve(h.tarball, '..') });
    await h.ctx.plugin((await fromDsh('dsh-working-directory')).default, { defaultDirectory: resolve(h.tarball, '..') });
    // Exercise the native SDK renderer, binding lookup and nested dispatch.
    // Only the evaluator is a stub: no worker, code evaluation or subprocess.
    const runtime = {
      language: 'typescript', programFormat: 'function-body',
      resolve: input => ({ ...input, timeoutMs: null, cwd: resolve(h.tarball, '..') }),
      async release() {},
      async run({ bindings }) { return { output: text(await bindings[0].functions.read_fixture({})) }; },
    };
    new PtcToolRegistry(agent.ctx, { name: 'run_code', runtime }).mountRoot();
    h.adapter.toolCall = { name: 'run_code', arguments: JSON.stringify({ code: 'await tools.read_fixture({})', description: 'Invoke fixture through the PTC binding' }) };
  }
  replace(1);
  h.adapter.toolSteps = 3;
  h.adapter.onOrdinary = () => { if (h.adapter.ordinary.length === 2) replace(3); };
  try {
    agent.followup(user('test replacement during generation'));
    await within(started.promise);
    const listening = armed(h.ctx);
    await h.queue(agent, { interrupt: false });
    await within(listening);
  } finally { finish.resolve(); }
  await within(agent.whenIdle(), 6_000);
  assert.equal(h.installs.length, 1);
  for (const [i, request] of h.adapter.ordinary.slice(0, 3).entries()) {
    if (mode === 'PTC') {
      assert.deepEqual(request.tools.map(tool => tool.name), ['run_code']);
      assert.match(request.messages.filter(m => m.role === 'system').map(visible).join('\n'), new RegExp(`version ${i + 1}`));
    } else assert.equal(request.tools.find(tool => tool.name === 'read_fixture').description, `version ${i + 1}`);
  }
  const outcome = events(agent.session, mode === 'PTC' ? 'tool/ptc-dispatch' : 'tool/result');
  assert.equal(outcome.length, 3);
  assert.equal(outcome[1].data.error.code, 'UNKNOWN_TOOL');
  const results = events(agent.session, 'tool/result').map(event => event.data.message);
  assert.equal(results[1].isError, true);
  assert.equal(visible(results[2]), 'output 3');
  assert.deepEqual(executed, [1, 3]);
});

test('stopping a parked native turn takes effect before install returns and does not replay its tool', async t => {
  const start = Promise.withResolvers(), finish = Promise.withResolvers();
  const installing = Promise.withResolvers(), release = Promise.withResolvers();
  const h = await upgradeFixture(t, { async install() { installing.resolve(); await release.promise; } });
  const root = await h.create(), other = await h.create();
  await h.mount();
  h.adapter.toolSession = other.id;
  h.adapter.toolSteps = 2;
  h.ctx.tools.register(tools.defineTool({
    name: 'read_fixture', description: 'read before cancel', parameters: {},
    output: { schema: { type: 'string' }, render: (_args, value) => text(value) },
    async execute() { start.resolve(); await finish.promise; return 'done'; },
  }));
  let batch;
  try {
    other.followup(user('stop during the upgrade'));
    await within(start.promise);
    const listening = armed(h.ctx);
    batch = await h.queue(root, { interrupt: false });
    await within(listening);
    finish.resolve();
    await within(installing.promise, 5_000);
    assert.equal(events(other.session, 'turn/end').length, 0);
    other.cancel({ kind: 'user' });
    await within(other.whenIdle());
    assert.deepEqual(events(other.session, 'turn/end').map(row => row.data.reason), [{ kind: 'aborted', reason: { kind: 'user' } }]);
  } finally { finish.resolve(); release.resolve(); }
  await eventually(() => h.status(root, batch.id), row => row.report?.reason === 'desktop_unavailable');
  assert.equal(other.status, 'idle');
  assert.equal(events(other.session, 'turn/start').length, 1);
  assert.equal(events(other.session, 'step/start').length, 1);
  assert.equal(events(other.session, 'tool/result').length, 1);
});

async function collabFixture(t, previous) {
  const dir = previous ?? await mkdtemp(join(await realpath(tmpdir()), 'dsh-installed-collab-'));
  const wsDir = join(dir, 'workspace-a');
  await mkdir(wsDir, { recursive: true });
  if (!previous) t.after(() => rm(dir, { recursive: true, force: true }));

  const { ctx, adapter } = await harness(t);
  const [storage, storageJson, storageDomain, persistenceJsonl, sessionQuery, workspace,
    typert, remoteAccess, apiGateway, defaultModel, attachmentLocal, fsLocal,
    approvalMod, sandboxPolicyMod, sessionControllerMod] = await Promise.all([
    'dsh-storage', 'dsh-storage-json', 'dsh-storage-domain', 'dsh-session-persistence-jsonl',
    'dsh-session-query', 'dsh-workspace', 'dsh-typert-registry', 'dsh-api-remote-access',
    'dsh-api-gateway', 'dsh-agent-default-model', 'dsh-attachment-local', 'dsh-fs-local',
    'dsh-user-approval', 'dsh-sandbox-policy', 'dsh-api-session-controller',
  ].map(fromDsh));

  ctx.provide('profileContext', { dir });
  const plug = mod => mod.default ?? mod;
  await ctx.plugin(plug(storage));
  await ctx.plugin(plug(storageJson), { root: join(dir, 'storage') });
  await ctx.plugin(plug(storageDomain), { backend: 'json' });
  await ctx.plugin(plug(persistenceJsonl), { root: join(dir, 'sessions') });
  await ctx.plugin(plug(sessionQuery));
  await ctx.plugin(plug(workspace));
  await ctx.plugin(plug(typert));
  await ctx.plugin(plug(remoteAccess));
  await ctx.plugin(plug(apiGateway));
  await ctx.plugin(plug(defaultModel), { provider: 'codex', model: ASTRA });
  await ctx.plugin(plug(attachmentLocal), { dshHome: dir });
  await ctx.plugin(plug(fsLocal), { cwd: wsDir });
  await ctx.plugin(plug(approvalMod), { policy: 'ask' });
  await ctx.plugin(plug(sandboxPolicyMod), { mode: 'workspace-write', workspaceRoot: wsDir });
  // Minimal fileUploads stub required by SessionController.inject
  ctx.provide('fileUploads', {
    registerAgentResolver: () => () => {},
    resolve: () => undefined,
    bindPrompt: () => ({ commit() {}, [Symbol.dispose]() {} }),
  });
  await ctx.plugin(plug(sessionControllerMod));

  const ws = await ctx.workspaceRegistry.create(wsDir, 'Collab Workspace');
  const { registerLocalSessionsHost } = await import('../../local-sessions-host.js');
  const { registerSubagentDiagnosticsHost } = await import('../../subagent-diagnostics-host.js');
  await registerLocalSessionsHost(ctx);
  registerSubagentDiagnosticsHost(ctx);

  let approvalAnswer = 'allowed-once';
  const approvalAsks = [];
  ctx.on('approval/request', async req => {
    approvalAsks.push(req);
    return approvalAnswer;
  }, { global: true });

  return {
    ctx,
    adapter,
    ws,
    wsDir,
    approvalAsks,
    setApproval: value => { approvalAnswer = value; },
  };
}

test('expiry: native locks, mixed-age trees, archive, projection and SQLite search', async t => {
  const { expire } = await import('../../subagent-retention.js');
  const temp = await mkdtemp(join(await realpath(tmpdir()), 'dsh-expiry-test-'));
  t.after(async () => {
    await ctx.get('sessionSearch')?.close();
    await ctx.fiber.dispose();
    await rm(temp, { recursive: true, force: true });
  });
  const { ctx, wsDir } = await collabFixture(t, temp);
  const dir = ctx.profileContext.dir, store = ctx.sessionPersistence, reg = ctx.workspaceRegistry;
  assert.equal(store.root, join(dir, 'sessions'));
  await ctx.plugin((await fromDsh('dsh-session-projection-cache')).default, { writeEveryEvents: 30, writeIntervalMs: 1000 });
  await ctx.plugin((await fromDsh('dsh-session-search-sqlite')).default, { indexPath: join(dir, 'expiry.sqlite'), warmup: false });
  const signal = new AbortController().signal, now = Date.now(), boundary = now - 30 * 86400000;
  const childBoundary = now - 15 * 86400000;
  const create = async (end, parentSession, extra = [], origin = 'subagent', prefix = 'session-') => {
    const id = prefix + randomUUID(), createdAt = boundary - 1000;
    const handle = await store.create({ id, version: 4, createdAt, cwd: wsDir, isSeeded: false,
      ...(parentSession ? { parentSession, ...(origin && { origin }), delegationDepth: origin === 'subagent' ? 1 : 0 } : {}) });
    await handle.append([{ type: 'turn/start', time: createdAt, seq: 0, data: { turn: 1 } }]);
    await handle.flush();
    await handle.append([{ type: 'turn/end', time: end, seq: 1, data: { turn: 1, reason: { kind: 'completed' } } }, ...extra]);
    await handle.close();
    return id;
  };
  const old = await create(boundary - 1), young = await create(now, old);
  const keep = await create(boundary), child = await create(childBoundary - 1, keep);
  const atCut = await create(childBoundary, keep), recentRoot = await create(childBoundary - 1);
  const side = await create(childBoundary - 1, keep, [], 'side');
  const rewind = await create(childBoundary - 1, keep, [], 'rewind');
  const fork = await create(childBoundary - 1, keep, [], null);
  const imported = await create(boundary - 1, undefined, [], null, 'codex-desktop-');
  const handoff = await create(boundary - 1, undefined, [], null, 'codex-handoff-');
  const recentImport = await create(boundary, undefined, [], null, 'codex-desktop-');
  const batch = await Promise.all(Array.from({ length: 10 }, () => create(childBoundary - 10, keep)));
  const busy = await create(boundary - 3), scheduled = await create(boundary - 2);
  const queued = await create(boundary - 3, undefined, [{ type: 'agent/inbox/spliced', seq: 2, time: boundary - 2,
    data: { target: 'next-step', start: 0, inserted: [{ id: 'pending' }] } }]);
  const extra = (type, data) => create(boundary - 3, undefined, [{ type, seq: 2, time: boundary - 2, data }]);
  const mail = kind => extra('agent/inbox/spliced', { target: 'next-step', start: 0, inserted: [{ source: { kind } }] });
  const human = await mail('user'), activeGoal = await extra('goal/change', { operation: 'create', goal: { phase: 'active' } });
  const interrupted = [await mail('agent-message'), await mail('tool-jobs'), await extra('turn/start', { turn: 2 }),
    await extra('job/registered', { jobId: 'old' }), await extra('goal/change', { operation: 'pause', goal: { phase: 'paused' } })];
  const stillRunning = await extra('job/registered', { jobId: 'running' });
  const owned = await store.open(busy, 'write');
  t.after(() => owned.close());
  await reg.archiveSession(old);
  const saved = { identity: { createdAt: boundary - 1000 }, rows: {} };
  await ctx.sessionProjectionCache.put(old, saved.identity, saved.rows);
  await mkdir(join(dir, 'storages'));
  const legacy = join(dir, 'storages', 'session_projcache.json');
  await writeFile(legacy, JSON.stringify({ unit: { name: 'session_projcache', version: 3 }, tables: { sessions: { [old]: saved, [young]: saved } } }));
  await ctx.sessionSearch.searchSession({ sessionId: old, query: 'expiry' });
  const removed = [], order = [];
  ctx.on('api-session/removed', id => { removed.push(id); if (id === old) order.push(reg.archivedSessionIds.includes(id)); });
  const opts = { dir, now, signal, onRemoved: id => ctx.emit('api-session/removed', id), get: k => ({ schedule: { catalog: async () => [
    { status: 'active', target: { kind: 'session', sessionId: scheduled }, involvedSessionIds: [old] },
    { status: 'ended', target: { kind: 'session', sessionId: old } }] },
    jobs: { list: id => id === stillRunning ? [{ status: 'running' }] : [] } })[k] ?? ctx.get(k) };
  await assert.rejects(expire(opts), /unavailable/);
  await writeFile(join(dir, 'expiry.json'), '{"enabled":true,"days":60}');
  assert.equal((await expire({ ...opts, preview: true })).eligible, 0);
  await writeFile(join(dir, 'expiry.json'), '{"enabled":true,"rootDays":15,"childDays":30}');
  await assert.rejects(expire(opts), /expiry policy/);
  await writeFile(join(dir, 'expiry.json'), '{"enabled":true,"rootDays":30,"childDays":15}');
  const preview = await expire({ ...opts, preview: true });
  assert.equal(preview.eligible, 20, JSON.stringify(preview));
  assert.equal(preview.errors, 0, JSON.stringify(preview));
  assert.deepEqual(removed, []);
  assert.ok(await store.stat(old));
  const result = await expire(opts);
  assert.equal(result.deleted, 20, JSON.stringify(result));
  assert.deepEqual([result.roots, result.children, result.historical], [8, 12, 5]);
  assert.equal(result.errors, preview.errors, JSON.stringify(result));
  assert.deepEqual(order, [true], 'remove notification precedes dropping archive membership');
  assert.equal(removed.length, result.deleted);
  assert.deepEqual(new Set(removed), new Set([old, imported, handoff, child, side, ...batch, ...interrupted]));
  assert.equal(reg.archivedSessionIds.includes(old), false);
  for (const id of [old, imported, handoff, child, side, ...batch, ...interrupted]) {
    assert.equal(await store.stat(id), undefined);
    assert.equal(ctx.sessionProjectionCache.table.get(id), undefined);
    await assert.rejects(ctx.sessionSearch.searchSession({ sessionId: id, query: 'expiry' }), { code: 'SESSION_SEARCH_SESSION_NOT_FOUND' });
  }
  for (const id of [young, keep, recentImport, atCut, recentRoot, rewind, fork, busy, scheduled, queued, human, activeGoal, stillRunning]) assert.ok(await store.stat(id));
  for (const id of [young, keep]) {
    const handle = await store.open(id, 'read');
    try { assert.equal((await handle.read()).events.at(-1).type, 'turn/end'); }
    finally { await handle.close(); }
  }
  assert.deepEqual(JSON.parse(await readFile(legacy, 'utf8')).tables.sessions, { [young]: saved });
  await ctx.sessionProjectionCache.put(old, saved.identity, saved.rows);
  await writeFile(join(dir, 'expiry-pending.json'), JSON.stringify({ [old]: { ...saved.identity, cutoff: boundary }, [keep]: { ...saved.identity, cutoff: boundary } }));
  assert.equal((await expire(opts)).deleted, 0);
  assert.deepEqual(removed.slice(result.deleted), [old], 'replay cannot remove a surviving session');
  assert.equal(ctx.sessionProjectionCache.table.get(old), undefined);
  assert.ok(await store.stat(keep));
  await assert.rejects(stat(join(dir, 'expiry-pending.json')), { code: 'ENOENT' });
  const failed = await create(boundary - 5);
  await reg.archiveSession(failed);
  const failingStore = Object.create(store, { reserveDeletion: { value: async id => {
    if (id !== failed) return store.reserveDeletion(id);
    return { delete: async () => { throw Error('simulated removal failure'); }, release: async () => {} };
  } } });
  const rejected = await expire({ ...opts, get: key => key === 'sessionPersistence' ? failingStore : opts.get(key) });
  assert.deepEqual([rejected.eligible, rejected.deleted, rejected.errors], [1, 0, 1]);
  assert.ok(await store.stat(failed));
  assert.equal(reg.archivedSessionIds.includes(failed), true);
  assert.equal(removed.includes(failed), false);
});

test('a native external grandchild outlives its creator; only its tree keeps making progress', async t => {
  const { upgradeActivity } = await import('../../safe-idle-upgrade-runtime.js');
  const { ctx, ws, wsDir, adapter } = await collabFixture(t);
  await ctx.plugin((await fromDsh('dsh-working-directory')).default);
  await ctx.plugin((await fromDsh('dsh-subagent')).default);
  await ctx.plugin(await fromDsh('dsh-subagent-spawn-in-process'));
  const activity = upgradeActivity(key => ctx.get(key), ctx.on.bind(ctx), assert.fail);
  const create = async () => ctx.agents.get((await ctx.sessionController.create({ workspaceId: ws.id, agentPreset: 'fixture' })).sessionId);
  const owner = await create(), peer = await create();
  const result = Promise.withResolvers(), childWork = Promise.withResolvers(), release = Promise.withResolvers();
  const control = new AbortController();
  const task = { cwd: wsDir, delivery: 'caller', prompt: text('isolated task'), label: 'fixture', signal: control.signal };
  ctx.subagents.registerProvider({ name: 'external', inheritsParentContext: false,
    capabilities: { agentOptions: false, agentPreset: false, depthLimit: false, outputSchema: false },
    async start() { return { id: randomUUID(), result: result.promise, async dispose() {} }; },
  });
  const finish = () => result.resolve({ output: text('complete'), stopReason: 'completed' });
  try {
    adapter.onOrdinary = () => childWork.promise;
    const local = await ctx.subagents.startActivation({ ...task, provider: 'spawn', parent: owner });
    const creator = ctx.agents.get(local.childId);
    assert.equal(ctx.subagents.rootOf(creator), owner);
    const remote = await ctx.subagents.startActivation({ ...task, provider: 'external', parent: creator });
    childWork.resolve();
    await within(local.result);
    assert.equal(ctx.agents.get(creator.id), undefined);
    const steps = [];
    adapter.onOrdinary = undefined;
    adapter.ordinary.length = 0;
    adapter.toolSteps = 2;
    ctx.tools.register(tools.defineTool({ name: 'read_fixture', description: 'root work', parameters: {},
      output: { schema: { type: 'string' }, render: (_args, value) => text(value) },
      async execute(_args, exec) { steps.push(exec.agent.id); await release.promise; return 'ok'; },
    }));
    peer.followup(user('independent'));
    owner.followup(user('drain tree'));
    const sample = await activity.sample(control.signal);
    activity.coordinate({ id: 'test', rootId: owner.id }, sample.active);
    await eventually(() => steps.length, n => n === 2);
    release.resolve();
    await within(owner.whenIdle());
    assert.deepEqual(new Set(steps), new Set([owner.id, peer.id]));
    assert.equal(events(peer.session, 'step/end').length, 1);
    assert.equal(peer.status, 'running');
    const active = activity.active();
    assert.ok(active.some(row => row.reason === 'subagent_work' && row.sessionId === owner.id));
    assert.ok(!active.some(row => row.sessionId === peer.id));
    finish();
    await within(remote.result);
    assert.deepEqual((await activity.sample(control.signal)).active, []);
  } finally {
    childWork.resolve(); finish(); release.resolve(); activity.releaseSteps();
  }
  await within(peer.whenIdle());
  assert.equal(events(peer.session, 'turn/end').at(-1).data.reason.kind, 'completed');
});

for (const { title, cold, relay } of [
  { title: 'hot apply resumes the original worker exactly once', cold: false },
  { title: 'cold JSONL restart resumes the original worker exactly once', cold: true },
  { title: 'cold JSONL parent merges the returned relay before queued owner turns', cold: true, relay: true },
]) test(`active child upgrade: ${title}`, async t => {
  const { createSafeIdleUpgrade } = await import('../../safe-idle-upgrade-host.js');
  const { withFileLock, writeFileAtomic } = await fromDsh('dsh-atomic-write');
  const dir = await mkdtemp(join(await realpath(tmpdir()), 'dsh-child-upgrade-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const dataDir = join(dir, 'data');
  const name = 'fixture-child-upgrade', tarball = join(dir, 'bundle.tgz');
  await mkdir(join(dir, 'package'));
  await writeFile(join(dir, 'package', 'package.json'), JSON.stringify({ name, version: '2.0.0', dsh: { bundle: { patch: './cordis.patch.yml' } } }));
  await writeFile(join(dir, 'package', 'cordis.patch.yml'), '[]\n');
  await writeFile(join(dir, 'package.json'), '{}');
  await tar({ cwd: dir, file: tarball, gzip: true }, ['package']);

  const sent = [], restarted = Promise.withResolvers(), signal = new AbortController().signal;
  const bundle = { name, version: '1.0.0', installed: true, enabled: true, rows: [{ entryId: 'entry', moduleName: name }] };
  const pluginManager = {
    listBundles: async () => [{ ...bundle }],
    listPlugins: async () => [{ entryId: 'entry', moduleName: name, enabled: true, fiberPhase: 'active' }],
    async installBundle() {
      assert.equal(bundle.version, '1.0.0');
      bundle.version = '2.0.0';
      return { changed: true, application: cold ? 'restart-required' : 'applied', stage: 'enable', target: name };
    },
  };
  async function mount(runId) {
    const h = await collabFixture(t, dir), { ctx } = h;
    await ctx.plugin((await fromDsh('dsh-jobs-local')).default);
    await ctx.plugin((await fromDsh('dsh-schedule')).default);
    await ctx.plugin((await fromDsh('dsh-working-directory')).default);
    await ctx.plugin((await fromDsh('dsh-subagent')).default);
    await ctx.plugin(await fromDsh('dsh-subagent-spawn-in-process'));
    const native = ctx.subagents;
    // Observe the product call but let the installed service authorize, restore and deliver it.
    const subagents = Object.create(native);
    subagents.sendMessage = async (sender, id, content, options) => {
      const receipt = { sender: sender.id, id, runId };
      sent.push(receipt);
      assert.equal(sender, ctx.agents.get(sender.id));
      assert.ok(options.signal instanceof AbortSignal);
      receipt.messageId = await native.sendMessage(sender, id, content, options);
      return receipt.messageId;
    };
    const services = { pluginManager, subagents, terminalController: { list: () => [] } };
    const engine = createSafeIdleUpgrade({
      get: key => services[key] ?? ctx.get(key), on: ctx.on.bind(ctx), runId, profileDir: dir, dataDir,
      self: { name: 'test', version: '1.0.0' }, idleQuietMs: 15, stopGraceMs: 0, pollMs: 5,
      approveEscalation: async () => 'danger-full-access', freezeMessage: llm.freezeMessage, withFileLock, writeFileAtomic,
      desktop: { preflight: async () => true, notify: async () => true, ready: async () => true,
        async restart(check, _signal, invoked) {
          assert.equal(cold && runId === 'before', true);
          assert.equal(await check(), true);
          await invoked(); restarted.resolve(); return 'requested';
        } },
    });
    t.after(() => engine.dispose());
    await within(engine.settled(), 8_000);
    return { ...h, engine };
  }
  const before = await mount('before'), { ctx, adapter } = before;
  const create = async () => ctx.agents.get((await ctx.sessionController.create({ workspaceId: before.ws.id, agentPreset: 'fixture' })).sessionId);
  const initiator = await create(), owner = await create();
  await send(ctx, owner, 'coordinate the isolated test');
  // Caller delivery for the relay case isolates the inter-agent message from
  // the separate settlement notice that would wake the parent after it stops.
  const spawn = label => ctx.subagents.startActivation({ provider: 'spawn', parent: owner, delivery: relay ? 'caller' : 'parent',
    label, prompt: text(label), cwd: before.wsDir, signal });
  const idle = await spawn('completed-sibling');
  await within(idle.result);
  await within(owner.whenIdle());
  const working = Promise.withResolvers();
  adapter.onOrdinary = request => {
    adapter.onOrdinary = undefined;
    working.resolve(request.sessionId);
    return new Promise(resolve => request.signal.addEventListener('abort', resolve, { once: true }));
  };
  const active = await spawn('unfinished-worker');
  assert.equal(await within(working.promise), active.childId);
  assert.equal(ctx.subagents.rootOf(ctx.agents.get(active.childId)), owner);
  assert.equal(ctx.agents.get(idle.childId), undefined);
  let relayA, relayB, wrapperId, returnedNotice;
  const followups = [user('owner-a'), user('owner-b')];
  if (relay) {
    const claimed = Promise.withResolvers();
    // A real steer is claimed on step two. Cancelling before step/start forces
    // the native inbox to return that exact message to the next-turn head.
    ctx.on('agent/pre-step', async ({ agent, step, signal, messages }, next) => {
      if (agent === owner && step === 2) {
        claimed.resolve(messages.map(m => m.id));
        await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
        signal.throwIfAborted();
      }
      return next();
    }, { global: true });
    adapter.onOrdinary = async () => {
      adapter.onOrdinary = undefined;
      relayA = await ctx.subagents.sendMessage(ctx.agents.get(active.childId), owner.id, text('worker progress A'), { signal });
      for (const m of followups) owner.followup(m);
    };
    owner.followup(user('continue until upgrade'));
    assert.ok((await within(claimed.promise)).includes(relayA));
    // A native settlement returned to next-turn can otherwise arrive long
    // after the resumed child has completed. Keep its original clock and ID.
    returnedNotice = llm.createUserMessage({source:{kind:'subagent-settled',form:'notice',senderSessionId:idle.childId,
      stopReason:'aborted',summary:'Background subagent probe was stopped before it finished.'},
      content:text('Background subagent probe was stopped before it finished.It left no closing message.')});
    owner.inbox.append('next-turn', returnedNotice);
    // B arrives while A is already claimed; it remains queued when cancellation returns A.
    relayB = await ctx.subagents.sendMessage(ctx.agents.get(active.childId), owner.id, text('worker progress B'), { signal });
    assert.deepEqual(owner.inbox.nextStep.map(m => m.id), [relayB]);
  }
  const exec = agent => ({ agent, callId: llm.ToolCallId('fixture-upgrade'), signal });
  const queued = await before.engine.execute({ action: 'install_bundle', paths: [tarball], waitTimeoutMs: 5_000 }, exec(initiator));
  assert.equal(queued.status, 'queued');
  await within(active.result, 6_000);
  if (cold) await within(restarted.promise, 8_000);
  await within(before.engine.settled(), 8_000);
  const history = async (h, child) => (await h.ctx.sessionQuery.readSession(child.childId)).events;
  const stopped = (await history(before, active)).find(e => e.type === 'turn/end');
  assert.equal(stopped.data.reason.kind, 'aborted');
  assert.deepEqual(stopped.data.reason.reason, { kind: 'hook', reason: `harness-upgrade:${queued.id}` });
  if (relay) {
    const raw = await readFile(join(dataDir, 'ledger.json'), 'utf8');
    assert.doesNotMatch(raw, /worker progress|owner-a|owner-b/);
    const checkpoint = JSON.parse(raw).checkpoint.rows.find(r => r.id === owner.id);
    wrapperId = checkpoint.messageId;
    const returned = events(owner.session, 'agent/inbox/spliced').filter(e => e.data.target === 'next-turn'
      && e.data.inserted.some(m => m.id === relayA));
    assert.equal(returned.length, 1, 'native returnClaims must return A to next-turn exactly once');
    assert.deepEqual(checkpoint.receipts.map(r => [r.id, r.target]), [[relayA, 'next-step'], [relayB, 'next-step'],[returnedNotice.id,'next-turn']]);
    assert.ok(returned[0].seq < events(owner.session, 'turn/end').at(-1).seq && returned[0].seq < checkpoint.receipts[0].seq);
    assert.deepEqual(owner.inbox.nextStep.map(m => m.id), [relayA, relayB]);
    assert.deepEqual(owner.inbox.nextTurn.map(m => m.id), [...followups.map(m => m.id), returnedNotice.id]);
  }
  if (cold) {
    assert.deepEqual(sent, []);
    before.engine.dispose();
    await ctx.fiber.dispose();
    if (relay) assert.equal(owner.inbox.nextTurn.length + owner.inbox.nextStep.length, 0);
  }
  const after = cold ? await mount('after') : before;
  const caller = (await after.ctx.sessionController.resolveAgent(initiator.id)).agent;
  const status = () => after.engine.execute({ action: 'status', id: queued.id }, exec(caller));
  const result = await status();
  assert.equal(result.status, 'completed');
  if (cold) assert.equal(result.restart.status, 'verified');
  if (relay) {
    // Pending human input takes priority over an automatic child restart.
    assert.deepEqual(result.continuation.children, { expected: 1, resumed: 0, needsReview: 1 });
    assert.deepEqual(sent, []);
    const parent = after.ctx.agents.get(owner.id);
    await within(parent.whenIdle());
    const head = [relayA, relayB, returnedNotice.id, wrapperId];
    const ids = [...head, ...followups.map(m => m.id)];
    const requests = after.adapter.ordinary.filter(r => r.sessionId === owner.id);
    const firstBatch = requests[0].messages.filter(m => ids.includes(m.id));
    assert.deepEqual(firstBatch.map(m => m.id), head, 'the parent must see A then B before the restart wrapper');
    assert.deepEqual(firstBatch.slice(0, 2).map(m => m.source.senderSessionId), [active.childId, active.childId]);
    assert.equal(firstBatch[2].source.kind, 'subagent-settled');
    assert.equal(firstBatch[2].source.stopReason, 'aborted');
    assert.equal(firstBatch[3].source.kind, 'plugin:harness-restart');
    assert.equal(requests.length, 3, 'only the wrapper and two human prompts should start turns');
    const batches = [];
    for (const e of parent.session.snapshotEvents()) {
      if (e.type === 'step/start') batches.push([]);
      if (e.type === 'user/message' && ids.includes(e.data.id)) batches.at(-1).push(e.data.id);
    }
    assert.deepEqual(batches.filter(batch => batch.length), [head, [followups[0].id], [followups[1].id]]);
    assert.deepEqual(events(parent.session, 'turn/end').slice(-4).map(e => e.data.reason.kind),
      ['aborted', 'completed', 'completed', 'completed']);
    assert.equal(parent.inbox.nextTurn.length + parent.inbox.nextStep.length, 0);
    assert.equal(JSON.parse(await readFile(join(dataDir, 'ledger.json'), 'utf8')).checkpoint, undefined);
    assert.equal(after.adapter.ordinary.some(r => r.sessionId === active.childId || r.sessionId === idle.childId), false);
    return;
  }
  assert.deepEqual(result.continuation?.children, { expected: 1, resumed: 1, needsReview: 0 },
    `child recovery: ${JSON.stringify(result.continuation)}, native sends=${sent.length}`);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].sender, owner.id);
  assert.equal(sent[0].id, active.childId);
  assert.equal(sent[0].runId, cold ? 'after' : 'before');
  await eventually(() => after.ctx.agents.get(active.childId) === undefined, Boolean);
  const resumed = await history(after, active);
  const inputs = resumed.filter(e => e.type === 'user/message' && e.data.source.kind === 'agent-message');
  assert.deepEqual(inputs.map(e => e.data.id), [active.messageId, sent[0].messageId]);
  assert.equal(inputs[1].data.source.senderSessionId, owner.id);
  assert.match(visible(inputs[1].data), /宿主维护中断了你的工作。请在原授权范围内从已有结果继续/);
  assert.ok(stopped.seq < inputs[1].seq);
  assert.deepEqual(resumed.filter(e => e.type === 'turn/end').map(e => e.data.reason.kind), ['aborted', 'completed']);
  assert.equal((await history(after, idle)).filter(e => e.type === 'turn/start').length, 1);
  assert.equal(after.adapter.ordinary.filter(r => r.sessionId === active.childId && r.messages.some(m => m.id === sent[0].messageId)).length, 1);
  assert.equal(JSON.parse(await readFile(join(dataDir, 'ledger.json'), 'utf8')).checkpoint, undefined);
  await status(); await within(after.engine.settled());
  assert.equal(sent.length, 1, 'observing the completed batch must not replay delivery');
});

test('Desktop: cold native SessionController takes the next step once from JSONL, including a committed scheduler turn', async t => {
  const { createSafeIdleUpgrade } = await import('../../safe-idle-upgrade-host.js');
  const { withFileLock, writeFileAtomic } = await fromDsh('dsh-atomic-write');
  const dir = await mkdtemp(join(await realpath(tmpdir()), 'dsh-restart-fixture-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const dataDir = join(dir, 'data');
  const starts = [], deliveries = [], calls = [];
  async function mount(h, desktop) {
    const { ctx } = h;
    await ctx.plugin((await fromDsh('dsh-jobs-local')).default);
    await ctx.plugin((await fromDsh('dsh-schedule')).default);
    const bundle = { name: 'fixture', version: '1.0.0', installed: true, enabled: true };
    const services = { pluginManager: { listBundles: async () => [{ ...bundle }] },
      terminalController: { list: () => [] }, subagents: { waitForTreeWork: async () => false } };
    const engine = createSafeIdleUpgrade({ get: key => services[key] ?? ctx.get(key), on: ctx.on.bind(ctx),
      desktop, profileDir: dir, dataDir, self: { name: 'test' }, idleQuietMs: 15, pollMs: 5, nativeForceRestart: false,
      freezeMessage: llm.freezeMessage, withFileLock, writeFileAtomic });
    return { engine, bundle };
  }
  await t.test('close only after native tools and scheduler receipt commit', async t => {
    const h = await collabFixture(t, dir), { ctx, adapter } = h;
    const input = user('original owner input'), release = Promise.withResolvers(), working = Promise.withResolvers();
    const handed = Promise.withResolvers();
    const { engine, bundle } = await mount(h, { preflight: async () => true, notify: async () => true, ready: async () => true, async restart(check, signal, invoked) {
      assert.equal(await check(), true);
      await invoked(); engine.dispose(); handed.resolve(); return 'interrupted';
    } });
    t.after(() => engine.dispose());
    await engine.settled();
    const created = await ctx.sessionController.create({ workspaceId: h.ws.id, agentPreset: 'fixture' });
    const agent = ctx.agents.get(created.sessionId);
    starts.push(agent.id);
    await send(ctx, agent, 'owner');
    const task = await ctx.schedule.create({ title: 'Fixture', prompt: 'start a tool', timing: { kind: 'after', after_seconds: 3600 },
      target: { kind: 'session', sessionId: agent.id } }, agent.id);
    ctx.tools.register(tools.defineTool({ name: 'read_fixture', description: 'first step', parameters: {},
      output: { schema: { type: 'string' }, render: (_args, value) => text(value) },
      async execute() { calls.push(1); working.resolve(); await release.promise; return 'original tool output'; },
    }));
    adapter.toolSession = agent.id; adapter.toolSteps = 3;
    try {
      const delivery = await ctx.schedule.run({ id: task.id });
      assert.ok(delivery.executionActive);
      deliveries.push(delivery.lastDelivery.messageId);
      await within(working.promise);
      // A real steering claim must execute before the checkpoint, even when
      // the native inbox appears empty during tools.resolve.
      agent.steer(input);
      const listening = armed(ctx);
      bundle.version = '2.0.0';
      ctx.emit('plugin-manager/operation', { id: randomUUID(), phase: 'settled', reason: 'install', changed: true,
        application: 'restart-required', version: bundle.version, target: bundle.name });
      // The queued input prevents a restart gate from arming until consumed.
      adapter.onOrdinary = async () => { adapter.onOrdinary = undefined; await within(listening, 3000); };
      release.resolve();
      await within(handed.promise, 8000);
      await agent.whenIdle();
      assertAdmittedOnce(agent, input.id);
      assertAdmittedOnce(agent, deliveries[0]);
      assert.equal(events(agent.session, 'turn/end').at(-1).data.reason.reason.kind, 'hook');
      assert.equal(JSON.parse(await readFile(join(dataDir, 'ledger.json'), 'utf8')).checkpoint.rows.length, 1);
      assert.deepEqual(calls, [1, 1]);
    } finally { release.resolve(); }
  });
  if (!starts.length || calls.length !== 2) return;
  await t.test('fresh native workspace and scheduler restore without replaying either call', async t => {
    const h = await collabFixture(t, dir);
    assert.equal(h.ctx.agents.get(starts[0]), undefined);
    const { engine } = await mount(h, { ready: assert.fail, restart: assert.fail });
    t.after(() => engine.dispose());
    await within(engine.settled(), 6000);
    const agent = h.ctx.agents.get(starts[0]);
    assert.ok(agent);
    await within(agent.whenIdle());
    assert.equal(h.adapter.ordinary.length, 1);
    const messages = h.adapter.ordinary[0].messages;
    assert.equal(messages.filter(m => m.role === 'tool' && visible(m) === 'original tool output').length, 2);
    assert.equal(messages.filter(m => m.source?.kind === 'plugin:harness-restart').length, 1);
    assertAdmittedOnce(agent, deliveries[0]);
    assert.equal((await h.ctx.schedule.catalog())[0].lastDelivery.messageId, deliveries[0]);
    assert.equal(events(agent.session, 'turn/end').at(-1).data.reason.kind, 'completed');
    assert.equal(JSON.parse(await readFile(join(dataDir, 'ledger.json'), 'utf8')).checkpoint, undefined);
  });
});

test(`Desktop (real DSH ${runtime.version}): default interrupt stops running root and global job, ignores real [SCHEDULE CHANGE], survives real teardown inbox clear and restores queued owner prompt`, async t => {
  const { createSafeIdleUpgrade } = await import('../../safe-idle-upgrade-host.js');
  const { withFileLock, writeFileAtomic } = await fromDsh('dsh-atomic-write');
  const dir = await mkdtemp(join(await realpath(tmpdir()), 'dsh-interrupt-real-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const dataDir = join(dir, 'data');
  await mkdir(join(dir, 'package'));
  await writeFile(join(dir, 'package', 'package.json'), JSON.stringify({
    name: 'real-cold-pkg', version: '2.0.0', dsh: { bundle: { patch: './cordis.patch.yml' } },
  }));
  await writeFile(join(dir, 'package', 'cordis.patch.yml'), '[]\n');
  await writeFile(join(dir, 'package.json'), '{}');
  const tarball = join(dir, 'real-cold.tgz');
  await tar({ cwd: dir, file: tarball, gzip: true }, ['package']);

  const ids = {};
  let queuedOwnerId;
  let batchId;

  await t.test('phase 1: real running root, real [SCHEDULE CHANGE], real global job, real teardown', async t => {
    const h = await collabFixture(t, dir), { ctx, adapter } = h;
    await ctx.plugin((await fromDsh('dsh-jobs-local')).default);
    await ctx.plugin((await fromDsh('dsh-schedule')).default);
    const restarted = Promise.withResolvers();
    const working = Promise.withResolvers();
    const releaseTool = Promise.withResolvers();
    const jobDone = Promise.withResolvers();
    const bundles = [{ name: 'real-cold-pkg', version: '1.0.0', installed: true, enabled: true }];
    const services = {
      pluginManager: {
        listBundles: async () => bundles,
        listPlugins: async () => [{ entryId: 'e1', moduleName: 'real-cold-pkg', enabled: true, fiberPhase: 'active' }],
        async installBundle() {
          bundles[0] = { name: 'real-cold-pkg', version: '2.0.0', installed: true, enabled: true, rows: [{ entryId: 'e1', moduleName: 'real-cold-pkg' }] };
          return { changed: true, application: 'restart-required', stage: 'enable', target: 'real-cold-pkg' };
        },
      },
      terminalController: { list: () => [] },
      subagents: { waitForTreeWork: async () => false },
    };
    const engine = createSafeIdleUpgrade({
      get: key => services[key] ?? ctx.get(key),
      on: ctx.on.bind(ctx),
      runId: 'real-proc-1',
      desktop: {
        preflight: async () => true,
        notify: (_id, _text, signal) => delay(10_000, false, { signal }).catch(() => false), // hidden window
        ready: async () => false, // unsent draft must not block force mode
        async restart(check, _signal, invoked) {
          assert.equal(await check(), true);
          await invoked();
          restarted.resolve();
          return 'requested';
        },
      },
      profileDir: dir, dataDir, self: { name: 'test', version: '0.1.26' },
      idleQuietMs: 15, stopGraceMs: 0, pollMs: 5, reportWaitMs: 5_000,
      approveEscalation: async () => 'danger-full-access',
      freezeMessage: llm.freezeMessage, withFileLock, writeFileAtomic,
    });
    t.after(() => engine.dispose());

    const initiator = ctx.agents.get((await ctx.sessionController.create({ workspaceId: h.ws.id, agentPreset: 'fixture' })).sessionId);
    const runningRoot = ctx.agents.get((await ctx.sessionController.create({ workspaceId: h.ws.id, agentPreset: 'fixture' })).sessionId);
    const scheduleIdleRoot = ctx.agents.get((await ctx.sessionController.create({ workspaceId: h.ws.id, agentPreset: 'fixture' })).sessionId);
    const lastIdleRoot = ctx.agents.get((await ctx.sessionController.create({ workspaceId: h.ws.id, agentPreset: 'fixture' })).sessionId);
    ids.initiator = initiator.id;
    ids.running = runningRoot.id;
    ids.scheduleIdle = scheduleIdleRoot.id;
    ids.lastIdle = lastIdleRoot.id;

    // Create and delete a real schedule targeting scheduleIdleRoot so real dsh-schedule injects [SCHEDULE CHANGE] into its inbox.nextStep!
    await send(ctx, scheduleIdleRoot, 'setup');
    const task = await ctx.schedule.create({
      title: 'Old Task', prompt: 'noop', timing: { kind: 'after', after_seconds: 3600 },
      target: { kind: 'session', sessionId: scheduleIdleRoot.id },
    }, scheduleIdleRoot.id);
    await ctx.schedule.edit({ id: task.id, action: 'delete' }, initiator.id);
    await eventually(() => scheduleIdleRoot.inbox.nextStep.length, n => n === 1);

    // Register a real UNOWNED global job in dsh-jobs-local!
    const detachController = ctx.jobs.attachController('fixture');
    t.after(detachController);
    const globalJobId = ctx.jobs.start({
      kind: 'bash',
      label: 'global bg job',
      run() {
        return {
          done: jobDone.promise,
          cancel() { jobDone.resolve({ status: 'killed', exitCode: 1 }); },
        };
      },
    });
    assert.ok(globalJobId);

    ctx.tools.register(tools.defineTool({
      name: 'read_fixture', description: 'slow tool', parameters: {},
      output: { schema: { type: 'string' }, render: (_args, value) => text(value) },
      async execute(_args, exec) {
        working.resolve();
        await Promise.race([releaseTool.promise, new Promise(r => exec.signal.addEventListener('abort', r, { once: true }))]);
        return 'partial';
      },
    }));
    adapter.toolSession = runningRoot.id;
    adapter.toolSteps = 2;

    try {
      const firstPrompt = user('active running work');
      runningRoot.followup(firstPrompt);
      await within(working.promise, 3_000);
      // Queue a real owner follow-up message while runningRoot is mid-tool!
      const queuedOwner = user('queued owner message across restart');
      queuedOwnerId = queuedOwner.id;
      runningRoot.followup(queuedOwner);
      assert.equal(runningRoot.inbox.nextTurn.some(m => m.id === queuedOwnerId), true);

      // Call safe_idle_plugin_upgrade with DEFAULT interrupt (omitted -> true)!
      const queued = await engine.execute(
        { action: 'install_bundle', paths: [tarball], waitTimeoutMs: 4_000 },
        { agent: initiator, callId: llm.ToolCallId('real-upgrade'), signal: new AbortController().signal },
      );
      batchId = queued.id;
      await within(restarted.promise, 4_000);
      await within(runningRoot.whenIdle(), 3_000);

      // Verify ledger contains ZERO private prompt text
      const ledgerRaw = await readFile(join(dataDir, 'ledger.json'), 'utf8');
      assert.doesNotMatch(ledgerRaw, /queued owner message across restart/);
      assert.equal(JSON.parse(ledgerRaw).checkpoint.rows.map(r => r.id).join(','), runningRoot.id);
    } finally {
      releaseTool.resolve();
      jobDone.resolve();
    }

    // Real dsh-agent-loop teardown via ctx.fiber.dispose() runs cancel({ kind: 'disposed' }, { keepInbox: false })!
    engine.dispose();
    await ctx.fiber.dispose();
    assert.equal(runningRoot.inbox.nextTurn.length, 0, 'real dsh-agent-loop teardown must have cleared inbox');
  });

  await t.test('phase 2: fresh process restores from real JSONL, recovers continuation AND queued owner message without waking idle roots', async t => {
    const h = await collabFixture(t, dir), { ctx, adapter } = h;
    await ctx.plugin((await fromDsh('dsh-jobs-local')).default);
    await ctx.plugin((await fromDsh('dsh-schedule')).default);
    const bundles = [{ name: 'real-cold-pkg', version: '2.0.0', installed: true, enabled: true, rows: [{ entryId: 'e1', moduleName: 'real-cold-pkg' }] }];
    const services = {
      pluginManager: {
        listBundles: async () => bundles,
        listPlugins: async () => [{ entryId: 'e1', moduleName: 'real-cold-pkg', enabled: true, fiberPhase: 'active' }],
      },
      terminalController: { list: () => [] },
      subagents: { waitForTreeWork: async () => false },
    };
    const engine = createSafeIdleUpgrade({
      get: key => services[key] ?? ctx.get(key),
      on: ctx.on.bind(ctx),
      runId: 'real-proc-2',
      desktop: { notify: assert.fail, ready: assert.fail, restart: assert.fail },
      profileDir: dir, dataDir, self: { name: 'test', version: '0.1.26' },
      idleQuietMs: 15, stopGraceMs: 0, pollMs: 5,
      freezeMessage: llm.freezeMessage, withFileLock, writeFileAtomic,
    });
    t.after(() => engine.dispose());
    await within(engine.settled(), 8_000);

    const restored = ctx.agents.get(ids.running);
    assert.ok(restored, 'stopped root must be resolved and resumed after restart');
    await within(restored.whenIdle(), 5_000);

    // Unrelated idle roots (scheduleIdle with [SCHEDULE CHANGE], lastIdle after global unowned job) must NOT be woken!
    assert.equal(ctx.agents.get(ids.scheduleIdle), undefined, 'idle root with [SCHEDULE CHANGE] must NOT be woken');
    assert.equal(ctx.agents.get(ids.lastIdle), undefined, 'unrelated last idle root must NOT be woken by global job');

    const userEvents = events(restored.session, 'user/message');
    assert.ok(userEvents.some(e => e.data.source?.kind === 'plugin:harness-restart'), 'continuation followup must be admitted');
    assert.ok(userEvents.some(e => e.data.id === queuedOwnerId), 'queued owner message wiped by real Desktop teardown must be restored and admitted');
    assert.equal(JSON.parse(await readFile(join(dataDir, 'ledger.json'), 'utf8')).checkpoint, undefined);

    const resolvedInit = await ctx.sessionController.resolveAgent(ids.initiator);
    const verified = await engine.execute(
      { action: 'status', id: batchId },
      { agent: resolvedInit.agent, callId: llm.ToolCallId('st'), signal: new AbortController().signal },
    );
    assert.equal(verified.status, 'completed');
    assert.equal(verified.restart.status, 'verified');
  });
});

test('local_send_message reaches the busy peer’s next model step once, ahead of queued human input', async t => {
  const { ctx, ws, adapter } = await collabFixture(t);
  const create = async () => ctx.agents.get((await ctx.sessionController.create({ workspaceId: ws.id, agentPreset: 'fixture' })).sessionId);
  const caller = await create(), peer = await create();
  const entered = Promise.withResolvers(), release = Promise.withResolvers(), sent = Promise.withResolvers();
  const queued = user('later human task');
  const op = { workspaceId: ws.id, sessionId: peer.id, operationId: 'busy_peer_steer_0001', message: 'hold the shared edit' };
  const deliver = () => ctx.tools.get('local_send_message').execute(op, {
    agent: caller, callId: llm.ToolCallId('coordinate'), signal: new AbortController().signal });
  let calls = 0;
  ctx.tools.register(tools.defineTool({ name: 'read_fixture', description: 'held peer tool', parameters: {},
    output: { schema: { type: 'string' }, render: (_args, value) => text(value) },
    async execute() { calls++; entered.resolve(); await release.promise; return 'tool finished'; },
  }));
  adapter.toolSession = peer.id; adapter.toolSteps = 1;
  adapter.onOrdinary = async request => {
    if (request.sessionId !== caller.id) return;
    try {
      const result = await deliver();
      assert.deepEqual(await deliver(), result);
      sent.resolve(result);
    } catch (error) { sent.reject(error); }
  };
  peer.followup(user('long task'));
  let result;
  try {
    await within(entered.promise);
    peer.followup(queued);
    await send(ctx, caller, 'coordinate');
    result = await within(sent.promise);
    assert.equal(result.status, 'accepted');
    assert.equal(peer.status, 'running');
    assert.deepEqual(peer.inbox.nextTurn.map(m => m.id), [queued.id]);
    assert.deepEqual(peer.inbox.nextStep.map(m => m.source.rpcId), [result.requestId]);
  } finally { release.resolve(); await within(peer.whenIdle()); }
  const steps = adapter.ordinary.filter(request => request.sessionId === peer.id);
  assert.equal(calls, 1);
  assert.equal(steps.length, 3);
  const notice = steps[1].messages.find(m => m.source?.rpcId === result.requestId);
  assert.ok(notice && visible(notice).includes(caller.id) && visible(notice).includes(op.message));
  assert.ok(steps[1].messages.some(m => m.role === 'tool' && visible(m) === 'tool finished'));
  assert.ok(!steps[1].messages.some(m => m.id === queued.id));
  assert.deepEqual(events(peer.session, 'step/start').map(e => e.data.turn), [1, 1, 2]);
  assertAdmittedOnce(peer, notice.id);
  assertAdmittedOnce(peer, queued.id);
  const compacted = await ctx.commands.execute(peer, '/compact', [], new AbortController().signal);
  assert.equal(compacted.result.kind, 'success');
  const directive = visible(adapter.summaries[0].messages.at(-1));
  assert.match(directive, /\nA "【同机 AI 协作/);
  assert.doesNotMatch(directive, /\nH "【同机 AI 协作/);
});

test('native DSH: local_* tools pass schema validation, guardrails, approval, real SessionController prompt & idempotency', async t => {
  const h = await collabFixture(t);
  const allNewTools = [
    'local_list_sessions',
    'local_read_session',
    'local_create_session',
    'local_send_message',
    'local_wait_sessions',
    'local_interrupt_session',
    'local_get_operation',
    'list_model_route_health',
  ];
  for (const toolName of allNewTools) {
    const def = h.ctx.tools.get(toolName);
    assert.ok(def, `tool "${toolName}" must be registered`);
    // Native PTC & Tool runtime schema validation must accept every schema cleanly.
    tools.assertSupportedJsonSchema(def.parameters);
    tools.assertSupportedJsonSchema(def.output.schema);
    assert.equal(def.parameters.additionalProperties, false);
  }

  // Create two real root sessions via native SessionController
  const s1 = await h.ctx.sessionController.create({ workspaceId: h.ws.id, agentPreset: 'fixture' });
  const s2 = await h.ctx.sessionController.create({ workspaceId: h.ws.id, agentPreset: 'fixture' });
  const caller = h.ctx.agents.get(s1.sessionId);
  const peer = h.ctx.agents.get(s2.sessionId);
  assert.ok(caller && peer);

  // Also create a real subagent session under caller
  const childId = `subagent-${randomUUID()}`;
  await h.ctx.agents.create({
    sessionId: childId,
    meta: { cwd: h.wsDir, origin: 'subagent', parentSession: caller.id },
    agentOptions: { provider: 'codex', model: ASTRA },
    async setup(agentCtx) { await h.ctx.agentPresets.mount(agentCtx, 'fixture'); },
  });

  const callTool = (toolName, args, agent = caller) => {
    const def = h.ctx.tools.get(toolName);
    return def.execute(args, { agent, callId: llm.ToolCallId(`call-${toolName}`), signal: new AbortController().signal });
  };

  // local_list_sessions lists workspace & excludes subagent
  const wsList = await callTool('local_list_sessions', {});
  assert.equal(wsList.workspaces.length, 1);
  assert.equal(wsList.workspaces[0].workspaceId, h.ws.id);
  assert.equal(wsList.workspaces[0].sessionCount, 2);
  assert.equal(wsList.workspaces[0].isCurrentWorkspace, true);

  const sessList = await callTool('local_list_sessions', { workspaceId: h.ws.id, includeBlank: true });
  assert.deepEqual(new Set(sessList.sessions.map(s => s.sessionId)), new Set([caller.id, peer.id]));

  // Self-send rejected
  const opSelf = 'native_op_self_0000001';
  await assert.rejects(
    callTool('local_send_message', { workspaceId: h.ws.id, sessionId: caller.id, operationId: opSelf, message: 'loop' }),
    err => err.code === 'SELF_SESSION_FORBIDDEN',
  );

  // Subagent target rejected
  const opSub = 'native_op_sub_00000001';
  await assert.rejects(
    callTool('local_send_message', { workspaceId: h.ws.id, sessionId: childId, operationId: opSub, message: 'direct' }),
    err => err.code === 'SUBAGENT_USE_SEND_MESSAGE',
  );

  // Approval tests run inside a real open turn on caller (DSH native ApprovalService requires turn-enclosed audit pairs)
  const opSend = 'native_op_send_0000001';
  let sent, replayed;
  const turnOutcome = Promise.withResolvers();
  h.adapter.onOrdinary = async req => {
    if (req.sessionId !== caller.id) return;
    h.adapter.onOrdinary = undefined;
    try {
      h.setApproval('rejected');
      await assert.rejects(
        callTool('local_send_message', { workspaceId: h.ws.id, sessionId: peer.id, operationId: opSend, message: 'Hello peer!' }),
        err => err.code === 'APPROVAL_DENIED',
      );
      assert.equal(h.approvalAsks.length, 1);

      // Approval allowed -> queues prompt via real SessionController.prompt
      h.setApproval('allowed-once');
      sent = await callTool('local_send_message', { workspaceId: h.ws.id, sessionId: peer.id, operationId: opSend, message: 'Hello peer!' });
      // Replaying same operationId is idempotent (no duplicate turn or approval prompt)
      replayed = await callTool('local_send_message', { workspaceId: h.ws.id, sessionId: peer.id, operationId: opSend, message: 'Hello peer!' });
      turnOutcome.resolve();
    } catch (error) {
      turnOutcome.reject(error);
    }
  };
  await send(h.ctx, caller, 'delegate task to peer');
  await within(turnOutcome.promise, 5_000);
  assert.equal(sent.status, 'accepted');
  assert.equal(sent.requestId, `local-op:${opSend}`);
  assert.deepEqual(replayed, sent);
  assert.equal(h.approvalAsks.length, 2, 'replay must not trigger a third approval request');

  // Wait for peer to finish via local_wait_sessions
  const waited = await callTool('local_wait_sessions', {
    targets: [{ workspaceId: h.ws.id, sessionId: peer.id }],
    timeoutMs: 8_000,
  });
  assert.equal(waited.timedOut, false);
  assert.equal(waited.targets[0].status, 'idle');

  // Verify peer actually received the message with deterministic rpcId and completed 1 turn
  const peerUserMsgs = events(peer.session, 'user/message').filter(e => e.data.source.kind === 'user');
  assert.equal(peerUserMsgs.length, 1);
  assert.equal(peerUserMsgs[0].data.source.rpcId, `local-op:${opSend}`);

  // local_read_session reads real records from peer
  const readRes = await callTool('local_read_session', { workspaceId: h.ws.id, sessionId: peer.id, maxMessages: 10 });
  assert.equal(readRes.status, 'idle');
  assert.ok(readRes.records.length > 0);
  assert.ok(JSON.stringify(readRes.records).includes('Hello peer!'));

  // local_interrupt_session on idle peer returns already_idle (inside an open turn for approval audit)
  const opInt = 'native_op_int_00000001';
  const intOutcome = Promise.withResolvers();
  h.adapter.onOrdinary = async req => {
    if (req.sessionId !== caller.id) return;
    h.adapter.onOrdinary = undefined;
    try {
      intOutcome.resolve(await callTool('local_interrupt_session', { workspaceId: h.ws.id, sessionId: peer.id, operationId: opInt }));
    } catch (error) { intOutcome.reject(error); }
  };
  await send(h.ctx, caller, 'check interrupt on idle peer');
  const intRes = await within(intOutcome.promise, 5_000);
  assert.equal(intRes.status, 'already_idle');

  // local_get_operation returns stored receipt
  const receipt = await callTool('local_get_operation', { operationId: opSend });
  assert.equal(receipt.status, 'completed');
  assert.equal(receipt.result.requestId, `local-op:${opSend}`);
});

test('native DSH: subagent failure diagnostic enriches non-antigravity parent via agent/pre-step and updates route health + subagent-models filtering', async t => {
  const { ctx, adapter } = await harness(t);
  const { DIAGNOSTIC_MARKER, registerSubagentDiagnosticsHost } = await import('../../subagent-diagnostics-host.js');
  const { apply: applySubagentModels } = await import('../../subagent-models-host.js');

  // Add real providers: antigravity (healthy), empty-free (returns []), and auth-transient (ordinary AUTH)
  class HealthyAdapter extends llm.LlmAdapter {
    async listModels() { return [{ provider: 'antigravity', id: 'gemini-4-neon', name: 'Gemini 4 Neon' }]; }
    async resolveModel(provider, id) { return { provider, id, name: id, context: { contextWindow: 200_000 }, defaultMaxTokens: 8192, inputModalities: ['text'] }; }
    async *stream() {
      yield { type: 'block-start', index: 0, blockType: 'text' };
      yield { type: 'block-end', index: 0, block: { type: 'text', text: 'healthy-ok' } };
      yield { type: 'finish', reason: { kind: 'stop' } };
    }
  }
  class EmptyAdapter extends llm.LlmAdapter {
    async listModels() { return []; }
    async resolveModel(provider, id) { return { provider, id, name: id, context: { contextWindow: 100_000 }, defaultMaxTokens: 4096, inputModalities: ['text'] }; }
    async *stream() { yield { type: 'finish', reason: { kind: 'stop' } }; }
  }
  adapter.listModels = async () => [{ provider: 'codex', id: ASTRA, name: ASTRA }];
  ctx.llm.registerAdapter(['antigravity'], new HealthyAdapter());
  ctx.llm.registerAdapter(['empty-free'], new EmptyAdapter());

  registerSubagentDiagnosticsHost(ctx);
  await ctx.plugin((await fromDsh('dsh-tool-subagent/model-selection-settings')).default, {});
  await applySubagentModels(ctx);

  // Run one healthy turn on antigravity so route health records it as healthy
  const healthyAgent = (await ctx.agents.create({
    sessionId: `agy-warmup-${randomUUID()}`,
    agentOptions: { provider: 'antigravity', model: 'gemini-4-neon' },
    async setup(agentCtx) { await ctx.agentPresets.mount(agentCtx, 'fixture'); },
  })).agent;
  await send(ctx, healthyAgent, 'warmup');

  // Non-antigravity parent on codex (receives agent/pre-step enrichment)
  const codexParent = (await ctx.agents.create({
    sessionId: `parent-codex-${randomUUID()}`,
    agentOptions: { provider: 'codex', model: ASTRA },
    async setup(agentCtx) { await ctx.agentPresets.mount(agentCtx, 'fixture'); },
  })).agent;

  // Create a child subagent on failing-codex whose LLM call fails with ACCOUNT_QUOTA_EXCEEDED + secret token in error
  const failingAdapter = new Adapter();
  failingAdapter.providerRetryPolicy = () => llm.resolveRetryPolicy({ mode: 'normal', maxRetries: 0 }, 'fixture');
  failingAdapter.listModels = async () => [{ provider: 'failing-codex', id: ASTRA, name: ASTRA }];
  failingAdapter.onOrdinary = async () => {
    throw new llm.LlmError('Account quota exceeded Authorization: Bearer top_secret_leak_999999', 'ACCOUNT_QUOTA_EXCEEDED', {
      status: 429,
      providerRetryAfterMs: 45_000,
    });
  };
  ctx.llm.registerAdapter(['failing-codex'], failingAdapter);

  const child = (await ctx.agents.create({
    sessionId: `child-${randomUUID()}`,
    agentOptions: { provider: 'failing-codex', model: ASTRA },
    async setup(agentCtx) { await ctx.agentPresets.mount(agentCtx, 'fixture'); },
  })).agent;
  await send(ctx, child, 'run failing child task');
  assert.equal(codeOf(child.session), 'ACCOUNT_QUOTA_EXCEEDED');

  // Deliver a native subagent-settled error notice to codex parent; agent/pre-step must append [Subagent error details]
  const notice = llm.createUserMessage({
    source: {
      kind: 'subagent-settled',
      form: 'notice',
      summary: 'Background subagent worker failed before it finished.',
      stopReason: 'error',
      senderSessionId: child.id,
    },
    content: text('Background subagent worker failed before it finished.'),
  });
  codexParent.followup(notice);
  await codexParent.whenIdle();

  const persistedNotice = events(codexParent.session, 'user/message').find(e => e.data.id === notice.id)?.data;
  assert.ok(persistedNotice, 'codex parent must persist the settled notice');
  const fullText = visible(persistedNotice);
  assert.ok(fullText.includes(DIAGNOSTIC_MARKER));
  assert.match(fullText, /provider=failing-codex/);
  assert.match(fullText, new RegExp(`model=${ASTRA}`));
  assert.match(fullText, /code=ACCOUNT_QUOTA_EXCEEDED/);
  assert.match(fullText, /status=429/);
  assert.match(fullText, /retryAfterMs=45000/);
  assert.equal(fullText.includes('top_secret_leak_999999'), false, 'secret token must be redacted');

  // list_model_route_health accurately reflects healthy, failing, and no_models
  const healthTool = ctx.tools.get('list_model_route_health');
  const report = await healthTool.execute({}, { agent: codexParent, callId: llm.ToolCallId('health-1'), signal: new AbortController().signal });
  const byId = new Map(report.providers.map(p => [p.providerId, p]));
  assert.equal(byId.get('antigravity').health, 'healthy');
  assert.equal(byId.get('failing-codex').health, 'failing');
  assert.equal(byId.get('empty-free').health, 'no_models');

  // New top-level session on antigravity must exclude hard-failing failing-codex and empty-free from subagent policy
  const freshHandle = await ctx.agents.create({
    sessionId: `fresh-${randomUUID()}`,
    agentOptions: { provider: 'antigravity', model: 'gemini-4-neon' },
    async setup(agentCtx) { await ctx.agentPresets.mount(agentCtx, 'fixture'); },
  });
  const policyEv = events(freshHandle.agent.session, 'subagent/model-selection-policy').at(-1);
  const settings = ctx.subagentModelSelection;
  let routes;
  if (typeof settings.allowedRoutes === 'function') {
    assert.equal(policyEv, undefined, 'live model selection must not persist a legacy policy');
    await delay(0);
    routes = settings.allowedRoutes();
  } else {
    assert.ok(policyEv, 'subagent-models must write model-selection-policy');
    routes = policyEv.data.allowedModels;
  }
  assert.deepEqual(routes, [
    { provider: 'codex', model: ASTRA },
    { provider: 'antigravity', model: 'gemini-4-neon' },
  ]);
});

test('native DSH: real Session.append two-arg session/event + Antigravity zero-mutation M0 + shared Symbol resolveDiagnostic end-to-end', async t => {
  const { ctx } = await harness(t);
  const [sessionQueryMod] = await Promise.all(['dsh-session-query'].map(fromDsh));
  await ctx.plugin(sessionQueryMod.default ?? sessionQueryMod);

  const {
    DIAGNOSTIC_MARKER,
    SUBAGENT_DIAGNOSTICS_KEY,
    getProviderHealthRecord,
    registerSubagentDiagnosticsHost,
  } = await import('../../subagent-diagnostics-host.js');

  class AgyAdapter extends llm.LlmAdapter {
    async listModels() { return [{ provider: 'antigravity', id: 'gemini-4-neon', name: 'Gemini 4 Neon' }]; }
    async resolveModel(provider, id) { return { provider, id, name: id, context: { contextWindow: 200_000 }, defaultMaxTokens: 8192, inputModalities: ['text'] }; }
    async *stream() {
      yield { type: 'block-start', index: 0, blockType: 'text' };
      yield { type: 'block-end', index: 0, block: { type: 'text', text: 'agy-ok' } };
      yield { type: 'finish', reason: { kind: 'stop' } };
    }
  }
  ctx.llm.registerAdapter(['antigravity'], new AgyAdapter());

  const diagPlugin = {
    name: 'test-subagent-diagnostics-scope',
    apply(scope) {
      registerSubagentDiagnosticsHost(scope);
    },
  };
  const fork = ctx.plugin(diagPlugin);
  await fork;

  // Verify real Session.append() triggers two-argument session/event (session, event)
  const childHandle = await ctx.agents.create({
    sessionId: `child-append-${randomUUID()}`,
    agentOptions: { provider: 'codex', model: ASTRA },
    async setup(agentCtx) { await ctx.agentPresets.mount(agentCtx, 'fixture'); },
  });
  const childSession = childHandle.agent.session;
  childSession.append('request/context', { provider: 'codex', model: ASTRA, contextWindow: W });
  childSession.append('turn/start', { turn: 1 });
  childSession.append('turn/end', {
    turn: 1,
    reason: {
      kind: 'error',
      error: {
        code: 'ACCOUNT_TOKEN_INVALID',
        status: 401,
        message: 'Token expired https://u:pass123@api.example.com/v1',
      },
    },
  });

  // Two-arg session/event must have updated both provider health and failure cache
  const healthRec = getProviderHealthRecord(ctx, 'codex');
  assert.equal(healthRec?.lastFailure?.code, 'ACCOUNT_TOKEN_INVALID');
  assert.equal(healthRec?.lastFailure?.isHardFailure, true);
  assert.equal(healthRec?.consecutiveFailures, 1);

  // Antigravity parent receives subagent-settled error notice M0:
  // pre-step MUST NOT mutate or clone M0 (exact object identity preserved for AGY_CHAT_ONLY / WeakMap lineage!)
  const agyParent = (await ctx.agents.create({
    sessionId: `parent-agy-${randomUUID()}`,
    agentOptions: { provider: 'antigravity', model: 'gemini-4-neon' },
    async setup(agentCtx) { await ctx.agentPresets.mount(agentCtx, 'fixture'); },
  })).agent;

  const preStepIdentityChecks = [];
  ctx.on('agent/pre-step', async (payload, next) => {
    const decision = await next();
    if (payload.agent === agyParent && decision?.kind === 'enter') {
      const incomingM0 = payload.messages?.find(m => m?.source?.kind === 'subagent-settled');
      const outgoingM0 = decision.messages?.find(m => m?.source?.kind === 'subagent-settled');
      if (incomingM0) {
        preStepIdentityChecks.push({
          sameRef: incomingM0 === outgoingM0,
          sameId: incomingM0.id === noticeM0.id,
          contentLen: outgoingM0?.content?.length,
        });
      }
    }
    return decision;
  }, { prepend: true, global: true });

  const noticeM0 = llm.createUserMessage({
    source: {
      kind: 'subagent-settled',
      form: 'notice',
      summary: 'Background subagent worker failed before it finished.',
      stopReason: 'error',
      senderSessionId: childSession.id,
    },
    content: text('Background subagent worker failed before it finished.'),
  });
  agyParent.followup(noticeM0);
  await agyParent.whenIdle();

  assert.equal(preStepIdentityChecks.length, 1, 'Antigravity parent must have entered agent/pre-step with subagent-settled notice');
  assert.equal(preStepIdentityChecks[0].sameId, true);
  assert.equal(preStepIdentityChecks[0].sameRef, true, 'Antigravity agent/pre-step must preserve exact M0 object identity');
  assert.equal(preStepIdentityChecks[0].contentLen, 1, 'Antigravity agent/pre-step must not append blocks to M0');
  const persistedAgyNotice = events(agyParent.session, 'user/message').find(e => e.data.id === noticeM0.id)?.data;
  assert.ok(persistedAgyNotice);
  assert.equal(visible(persistedAgyNotice), 'Background subagent worker failed before it finished.', 'Antigravity parent message content must remain untouched');
  assert.equal(visible(persistedAgyNotice).includes(DIAGNOSTIC_MARKER), false);

  // Read the plugin's shared handle from another scope, as the adapter does.
  const owner = ctx[Symbol.for('cordis.root')] ?? ctx.root;
  const handle = owner[SUBAGENT_DIAGNOSTICS_KEY];
  assert.equal(handle?.version, 1);
  const resolver = handle.resolveDiagnostic;
  assert.equal(typeof resolver, 'function');

  // 1. Memory cache hit
  const diagFromCache = await resolver(childSession.id);
  assert.equal(typeof diagFromCache, 'string');
  assert.ok(diagFromCache.startsWith(DIAGNOSTIC_MARKER));
  assert.match(diagFromCache, /provider=codex/);
  assert.match(diagFromCache, new RegExp(`model=${ASTRA}`));
  assert.match(diagFromCache, /code=ACCOUNT_TOKEN_INVALID/);
  assert.equal(diagFromCache.includes('pass123'), false, 'URL credentials must be redacted');

  // 2. Cold fallback via real native SessionQuery.observeSession after clearing memory store
  const { getSubagentFailureStore } = await import('../../subagent-diagnostics-host.js');
  getSubagentFailureStore(ctx).clear();
  const diagFromObserve = await resolver(childSession.id);
  assert.equal(typeof diagFromObserve, 'string');
  assert.ok(diagFromObserve.startsWith(DIAGNOSTIC_MARKER));
  assert.match(diagFromObserve, /provider=codex/);
  assert.match(diagFromObserve, /code=ACCOUNT_TOKEN_INVALID/);
  assert.equal(diagFromObserve.includes('pass123'), false);

  // 3. Disposing the plugin cleanly deletes the root handle.
  await fork.dispose();
  assert.equal(owner[SUBAGENT_DIAGNOSTICS_KEY], undefined, 'disposing diagnostics plugin must remove root Symbol handle');
});

async function crossProviderCompactionHarness(t, { agyWindow = 1_000_000, reportContextWindow = true } = {}) {
  const { ctx, adapter: codexAdapter } = await harness(t);
  const agyAdapter = new Adapter();
  agyAdapter.outputCap = 65_536;
  agyAdapter.summaryError = undefined;
  let reportWindow = reportContextWindow;
  agyAdapter.setReportContextWindow = value => { reportWindow = value; };
  agyAdapter.resolveModel = async function (provider, id) {
    this.resolutions++;
    return {
      provider, id, name: id,
      ...(reportWindow ? { context: { contextWindow: agyWindow } } : {}),
      defaultMaxTokens: this.outputCap,
      inputModalities: ['text'],
    };
  };
  const origStream = agyAdapter.stream.bind(agyAdapter);
  agyAdapter.stream = async function* (request) {
    if (request.purpose === 'compaction' && this.summaryError) {
      this.summaries.push(request);
      throw this.summaryError;
    }
    yield* origStream(request);
  };
  ctx.llm.registerAdapter(['antigravity'], agyAdapter);
  const createOn = async (provider, model, turns = []) => {
    const sessionId = `fixture-xprov-${randomUUID()}`;
    return (await startFixture(ctx, {
      sessionId,
      seed: await history(ctx, sessionId, turns),
      agentOptions: { provider, model },
      async setup(agentCtx) { await ctx.agentPresets.mount(agentCtx, 'fixture'); },
    })).agent;
  };
  return { ctx, codexAdapter, agyAdapter, createOn };
}

test('Scenario A: antigravity (1M) below 244.8K switches to codex (272K) without compaction', async t => {
  const { ctx, codexAdapter, agyAdapter, createOn } = await crossProviderCompactionHarness(t);
  const agent = await createOn('antigravity', 'gemini-4-neon', [
    { userTokens: 50_000, responseTokens: 50_000 },
  ]);
  await send(ctx, agent, 'warmup 100k on antigravity');
  assert.equal(agyAdapter.ordinary.length, 1);
  assert.equal(agyAdapter.summaries.length, 0);

  agent.model.select({ provider: 'codex', model: ASTRA });
  const id = await send(ctx, agent, 'follow up on codex without compaction');
  assert.equal(codeOf(agent.session), undefined);
  assert.equal(agyAdapter.summaries.length, 0);
  assert.equal(codexAdapter.summaries.length, 0);
  assert.equal(codexAdapter.ordinary.length, 1);
  assert.equal(events(agent.session, 'compaction/start').length, 0);
  assertHistoryUnchanged(agent);
  assertAdmittedOnce(agent, id);
});

test('Scenario B: antigravity (1M) ~500K switches to codex (272K) with single pre-compaction by antigravity', async t => {
  const { ctx, codexAdapter, agyAdapter, createOn } = await crossProviderCompactionHarness(t, { reportContextWindow: false });
  const turns = Array.from({ length: 5 }, () => ({ userTokens: 50_000, responseTokens: 50_000 }));
  const agent = await createOn('antigravity', 'gemini-4-neon', turns);
  // Warmup writes request/header without contextWindow in request/context; switch must fall back to resolveModelInfo.
  await send(ctx, agent, 'warmup 500k on antigravity');
  assert.equal(agent.session.requestContext()?.contextWindow, undefined);
  assert.equal(agyAdapter.summaries.length, 0);

  agyAdapter.setReportContextWindow(true);
  agent.model.select({ provider: 'codex', model: ASTRA });
  const beforePreview = agent.session.seq;
  let api;
  registerContextHost({ inject(keys, install) { install({ agents: ctx.agents, llm: ctx.llm, tokenMeter: ctx.tokenMeter,
    connection: { fetch: { register(spec) { api = spec; } } }, effect(fn) { t.after(fn()); } }); } });
  const readContext = async (suffix = '') => api.fetch(new Request(`http://localhost${api.path}?sessionId=${agent.id}${suffix}`));
  const estimate = await previewSwitch(ctx, agent, llm, new AbortController().signal);
  assert.deepEqual(await (await readContext()).json(), estimate);
  assert.equal(agent.session.seq, beforePreview);
  assert.equal(estimate.threshold, CODEX_LINE);
  assert.ok(estimate.tokens >= 500_000);
  assert.equal(codexAdapter.ordinary.length + agyAdapter.summaries.length, 0);
  let pressure, attemptId;
  agyAdapter.onSummary = async () => {
    attemptId = events(agent.session, 'compaction/start').at(-1).data.compactionId;
    pressure = activePressure(ctx.agents.get(agent.id).session, attemptId);
    assert.deepEqual(await (await readContext('&compactionId=' + attemptId)).json(), pressure);
    assert.equal(activePressure(agent.session, 'other-attempt'), undefined);
  };
  const id = await send(ctx, agent, 'continue seamlessly on codex');
  assert.deepEqual(pressure, { ...estimate, switching: true, overflow: false, part: 1 });
  assert.equal(activePressure(agent.session, attemptId), undefined);
  assert.equal((await readContext('&compactionId=' + attemptId)).status, 204);
  assert.equal((await readContext()).status, 204);
  assert.equal(codeOf(agent.session), undefined);
  assert.equal(agyAdapter.summaries.length, 1);
  assert.equal(agyAdapter.summaries[0].provider, 'antigravity');
  assert.equal(codexAdapter.summaries.length, 0);
  assert.equal(codexAdapter.ordinary.length, 1);
  assert.ok(ordinaryInput(ctx, codexAdapter.ordinary[0]) <= 155_040);
  assert.equal(events(agent.session, 'compaction/start').length, 1);
  assertAdmittedOnce(agent, id);
});

test('Scenario B+: if new input pushes past threshold after pre-compaction, destination model can still compact', async t => {
  const { ctx, codexAdapter, agyAdapter, createOn } = await crossProviderCompactionHarness(t);
  const turns = Array.from({ length: 5 }, () => ({ userTokens: 50_000, responseTokens: 50_000 }));
  const agent = await createOn('antigravity', 'gemini-4-neon', turns);
  await send(ctx, agent, 'warmup 500k on antigravity');

  agent.model.select({ provider: 'codex', model: ASTRA });
  // Pre-compaction trims to ~100K (retaining the latest 100K turn); a 160K new message crosses 244.8K/258.4K.
  const id = await send(ctx, agent, `large new prompt ${chars(160_000)}`);
  assert.equal(codeOf(agent.session), undefined);
  assert.equal(agyAdapter.summaries.length, 1);
  assert.equal(codexAdapter.summaries.length, 1);
  assert.equal(codexAdapter.ordinary.length, 1);
  assert.ok(ordinaryInput(ctx, codexAdapter.ordinary[0]) < AFTER_COMPACT);
  assertAdmittedOnce(agent, id);
});

test('Scenario C: antigravity (1M) ~500K pre-compaction quota failure falls through to codex (272K) multi-pass chunked compaction', async t => {
  const { ctx, codexAdapter, agyAdapter, createOn } = await crossProviderCompactionHarness(t);
  const turns = Array.from({ length: 10 }, () => ({ userTokens: 25_000, responseTokens: 25_000 }));
  const agent = await createOn('antigravity', 'gemini-4-neon', turns);
  await send(ctx, agent, 'warmup 500k before quota failure');
  assert.equal(agyAdapter.summaries.length, 0);

  agyAdapter.summaryError = new llm.LlmError('Antigravity quota exhausted', 'ACCOUNT_QUOTA_EXCEEDED', { status: 429 });
  agent.model.select({ provider: 'codex', model: ASTRA });
  const id = await send(ctx, agent, 'take over on codex after agy failure');
  assert.equal(codeOf(agent.session), undefined);
  assert.equal(agyAdapter.summaries.length, 1);
  assert.ok(codexAdapter.summaries.length >= 2, `expected multi-pass chunked compaction on codex, got ${codexAdapter.summaries.length}`);
  for (const summary of codexAdapter.summaries) {
    assert.equal(summary.provider, 'codex');
    assert.ok(ordinaryInput(ctx, summary) <= 258_400, 'each codex summary chunk must stay within summaryBudget');
  }
  assert.equal(codexAdapter.ordinary.length, 1);
  assert.ok(ordinaryInput(ctx, codexAdapter.ordinary[0]) < AFTER_COMPACT);
  assert.ok(codexAdapter.summaries.at(-1).messages.some(message => visible(message).includes('<compacted-summary>')),
    'later codex compaction pass must roll the earlier checkpoint forward');
  const checkpoints = agent.session.deriveMessages().filter(message => message.source?.kind === 'compact-checkpoint');
  assert.equal(checkpoints.length, 1, 'multi-pass chunked compaction must consolidate into a single checkpoint');
  assertAdmittedOnce(agent, id);
});

test('Scenario D: codex (272K) ~700K history rolls through bounded multi-pass chunked compaction into one unified checkpoint', async t => {
  const { ctx, adapter, create } = await harness(t);
  const turns = Array.from({ length: 14 }, (_, i) => (
    i === 3
      ? { userTokens: 20_000, responseTokens: 10_000, result: chars(20_000), tail: 'done' }
      : { userTokens: 25_000, responseTokens: 25_000 }
  ));
  const agent = await create(turns);
  const id = await send(ctx, agent, 'continue 700k codex session');
  assert.equal(codeOf(agent.session), undefined);
  assert.ok(adapter.summaries.length >= 2, `expected multi-pass compaction for 700K on 272K window, got ${adapter.summaries.length}`);
  for (const summary of adapter.summaries) {
    assert.ok(ordinaryInput(ctx, summary) <= 258_400, 'each summary call must fit inside codex summaryBudget');
  }
  assert.ok(adapter.summaries.at(-1).messages.some(message => visible(message).includes('<compacted-summary>')),
    'later chunk pass must fold the prior checkpoint into one unified checkpoint');
  assert.equal(adapter.ordinary.length, 1);
  assert.ok(ordinaryInput(ctx, adapter.ordinary[0]) < AFTER_COMPACT);
  const checkpoints = agent.session.deriveMessages().filter(message => message.source?.kind === 'compact-checkpoint');
  assert.equal(checkpoints.length, 1, 'all chunks must roll into one consolidated checkpoint');
  assertAdmittedOnce(agent, id);
});

test('same turn resumes only a disconnected fourth summary after a rejected switch, without resending the new question', async t => {
  const { ctx, codexAdapter, agyAdapter, createOn } = await crossProviderCompactionHarness(t);
  const turns = [...Array.from({ length: 3 }, () => ({ userTokens: 240_000 })), { userTokens: 130_000 }, { userTokens: 139_000 }];
  const agent = await createOn('antigravity', 'gemini-4-neon', turns);
  await send(ctx, agent, 'before handoff');
  agyAdapter.summaryError = new llm.LlmError('source unavailable', 'AGY_CONNECTION_FAILED');
  codexAdapter.onSummary = () => {
    if (codexAdapter.summaries.length === 4) throw new llm.LlmError('network interruption', 'TRANSPORT');
  };
  agent.model.select({ provider: 'codex', model: ASTRA });
  const id = await send(ctx, agent, 'continue in this turn');
  assert.equal(codeOf(agent.session), undefined);
  assert.equal(agyAdapter.summaries.length, 1);
  assert.equal(codexAdapter.summaries.length, 5);
  assert.deepEqual(codexAdapter.summaries[3].messages, codexAdapter.summaries[4].messages);
  assert.equal(events(agent.session, 'compaction/summary').length, 4);
  assert.equal(codexAdapter.ordinary.length, 1);
  assert.ok(ordinaryInput(ctx, codexAdapter.ordinary[0]) < AFTER_COMPACT);
  assertAdmittedOnce(agent, id);
});

test('persistent summary failures stop before oversized dispatch and report only the stable failure code', async t => {
  const { ctx, adapter, create } = await harness(t);
  for (const [code, attempts, committed] of [['TRANSPORT', 3, 1], ['ACCOUNT_QUOTA_EXCEEDED', 1, 0]]) {
    const agent = await create([{ userTokens: 240_000 }, { userTokens: 130_000 }, { userTokens: 139_000 }]);
    const before = adapter.summaries.length;
    adapter.onSummary = () => {
      if (adapter.summaries.length - before > committed) throw new llm.LlmError('private pool name', code);
    };
    const id = await send(ctx, agent, 'keep my input');
    assert.equal(codeOf(agent.session), code);
    const failure = events(agent.session, 'turn/end').at(-1).data.reason.error;
    assert.match(failure.message, /摘要/);
    assert.doesNotMatch(failure.message, /private pool name|缩短本次输入/);
    assert.equal(adapter.summaries.length - before, attempts);
    assert.equal(events(agent.session, 'compaction/summary').length, committed);
    assert.equal(adapter.ordinary.length, 0);
    assert.equal(events(agent.session, 'llm/retry').length, 0);
    assertAdmittedOnce(agent, id);
  }
});

test('long active turn compacts completed tools between live instructions, preserving the latest result and all user inputs', async t => {
  const { ctx, adapter, create } = await harness(t);
  const agent = await create();
  let reads = 0;
  const steering = user('keep my correction');
  ctx.tools.register(tools.defineTool({
    name: 'read_fixture', description: 'read fixture', parameters: {},
    output: { schema: { type: 'string' }, render: (_args, value) => text(value) },
    async execute() {
      reads++;
      if (reads === 3) agent.steer(steering);
      return `read ${reads}: ${chars(1_900)}`;
    },
  }));
  adapter.toolSteps = 16;
  // Actual cached input can be much larger than the fixed per-message heuristic.
  adapter.onOrdinary = request => {
    adapter.usage = { inputTokens: ordinaryInput(ctx, request), cacheReadTokens: adapter.ordinary.length === 16 ? 231_000 : 0, outputTokens: 50 };
  };
  const id = await send(ctx, agent, 'start a long task');
  assert.equal(reads, 16);
  assert.equal(codeOf(agent.session), undefined);
  assert.equal(adapter.ordinary.length, 17);
  assert.ok(adapter.summaries.length > 0);
  const final = adapter.ordinary.at(-1);
  assert.ok(final.messages.some(m => m.role === 'tool' && visible(m).startsWith('read 16:')));
  assert.ok(final.messages.some(m => m.source?.kind === 'compact-checkpoint'));
  for (const summary of adapter.summaries) {
    assert.equal(summary.messages.find(m => m.role !== 'system').role, 'user');
    assert.ok(summary.messages.every(m => m.id !== id && m.id !== steering.id));
    assert.equal(summary.messages.filter(m => m.role === 'tool').length,
      summary.messages.flatMap(m => m.content).filter(b => b.type === 'tool-call').length);
  }
  assertAdmittedOnce(agent, id);
  assertAdmittedOnce(agent, steering.id);
});

test('long history crosses eight successful chunks without losing the same turn', async t => {
  const { ctx, adapter, create } = await harness(t);
  const agent = await create(Array.from({ length: 11 }, () => ({ userTokens: 225_000 })));
  const id = await send(ctx, agent, 'resume the large session');
  assert.equal(codeOf(agent.session), undefined);
  assert.equal(adapter.summaries.length, 11);
  assert.equal(adapter.ordinary.length, 1);
  assert.ok(ordinaryInput(ctx, adapter.ordinary[0]) < AFTER_COMPACT);
  assertAdmittedOnce(agent, id);
});

test('partial chunk compaction followed by an uncuttable turn rebuilds once and fails cleanly without looping', async t => {
  const { ctx, adapter, create } = await harness(t);
  // Turn 1 (40K) can be chunk-compacted, leaving turn 2 (280K single user message > 258.4K summaryBudget) uncuttable.
  const agent = await create([
    { userTokens: 20_000, responseTokens: 20_000 },
    { userTokens: 280_000, responseTokens: 1_000 },
  ]);
  const id = await send(ctx, agent, 'cannot fit remaining uncuttable turn');
  assert.equal(codeOf(agent.session), 'HARNESS_ENHANCED_INPUT_TOO_LARGE');
  assert.equal(adapter.summaries.length, 1);
  assert.equal(adapter.ordinary.length, 0);
  assert.equal(events(agent.session, 'llm/retry').length, 0);
  assertAdmittedOnce(agent, id);
});

test('Scenario E: switching from codex (272K) to antigravity (1M) continues to skip pre-compaction', async t => {
  const { ctx, codexAdapter, agyAdapter, createOn } = await crossProviderCompactionHarness(t);
  const agent = await createOn('codex', ASTRA, [
    { userTokens: 80_000, responseTokens: 80_000 },
  ]);
  await send(ctx, agent, 'warmup 160k on codex');
  assert.equal(codexAdapter.ordinary.length, 1);
  assert.equal(codexAdapter.summaries.length, 0);

  agent.model.select({ provider: 'antigravity', model: 'gemini-4-neon' });
  const id = await send(ctx, agent, 'move to antigravity 1M');
  assert.equal(codeOf(agent.session), undefined);
  assert.equal(codexAdapter.summaries.length, 0);
  assert.equal(agyAdapter.summaries.length, 0);
  assert.equal(agyAdapter.ordinary.length, 1);
  // Only prepareCall resolves the destination model; agent/request skipped before resolveModelInfo.
  assert.equal(agyAdapter.resolutions, 1);
  assert.equal(events(agent.session, 'compaction/start').length, 0);
  assertAdmittedOnce(agent, id);
});
