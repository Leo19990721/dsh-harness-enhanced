// Run with the installed Desktop Electron via tests/run-installed-goal-policy.ps1.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { createRequire, registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import * as awareness from '../../goal-awareness-host.js';
import { createLocalSessionsRuntime } from '../../local-sessions-host.js';
import { restartContinuation } from '../../restart-continuation.js';

const anchorPath = join(process.argv[2], 'package.json');
const anchor = pathToFileURL(anchorPath).href;
const require = createRequire(anchorPath);
registerHooks({ resolve(specifier, context, next) {
  return next(specifier, specifier.startsWith('@deepseek-ai/')
    && context.parentURL?.startsWith(new URL('../../', import.meta.url).href) ? { ...context, parentURL: anchor } : context);
} });
const native = name => import(pathToFileURL(require.resolve(`@deepseek-ai/${name}`)).href);
const modern = typeof (await native('dsh-tools')).ToolsService.prototype.setRoot === 'function';
const [cordis, loader, llm, session, projections, prompt, tools, nativeExecutor, agents, loop, presets, goal, goalDriver,
  commands] = await Promise.all([
  ...['cordis', 'cordis-plugin-loader', 'dsh-llm', modern ? 'dsh-session-store' : 'dsh-session', 'dsh-session-projection', 'dsh-system-prompt', 'dsh-tools',
    modern ? 'dsh-tool-registry-native' : 'dsh-tool-executor-native', 'dsh-agent', 'dsh-agent-loop', 'dsh-agent-preset-registry', 'dsh-goal', 'dsh-goal-round-driver',
    'dsh-commands'].map(native),
]);
const config = { blockedAfterConsecutiveRounds: 2 };
const text = value => [{ type: 'text', text: value }];
const entries = (...plugins) => plugins.map((name, i) => ({ id: `plugin-${i}`, name }));
const policyUrl = new URL('../../goal-tool-policy-host.js', import.meta.url).href;
const describe = assembly => assembly.sections.find(section => section.name === 'tool:goal')?.text;
const action = (action, view, extra = {}) => ({ action, goal_id: view.id, revision: view.revision, ...extra });
const intent = '/goal Verify repository';

// Deliberate tool calls are deterministic driver input. All admission, scopes,
// guards, tools, domain mutations, and events are the installed DSH implementation.
class DriverInput extends llm.LlmAdapter {
  requests = [];
  next = new Map();
  async resolveModel(provider, id) { return { provider, id, name: id, context: { contextWindow: 128_000 } }; }
  async *stream(request) {
    this.requests.push(request);
    const args = this.next.get(request.sessionId);
    this.next.delete(request.sessionId);
    const call = await args?.(request);
    const block = call ? { type: 'tool-call', id: randomUUID(), name: call[0], arguments: JSON.stringify(call[1]) }
      : { type: 'text', text: 'done' };
    yield { type: 'block-start', index: 0, blockType: block.type };
    yield { type: 'block-end', index: 0, block };
    yield { type: 'finish', reason: { kind: call ? 'tool-calls' : 'stop' } };
  }
}

async function host(t, { guarded = true, questions = false, continuity = false } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'dsh-goal-policy-'));
  const ctx = new cordis.Context();
  ctx.baseUrl = anchor;
  t.after(async () => {
    await ctx.fiber.dispose();
    // root was minted by mkdtemp above and contains only this isolated host's data.
    await rm(root, { recursive: true, force: true });
  });
  await ctx.plugin(loader.default);
  ctx.loader.builtins.group = loader.Group;
  for (const plugin of [llm.LlmRuntime, session.SessionStore, projections.SessionProjectionRegistry, prompt.SystemPrompt,
    tools.ToolsService, nativeExecutor, agents.AgentRegistry, goal.GoalService]) await ctx.plugin(plugin, {});
  for (const [name, settings] of [
    ['dsh-fs-local', {}], ['dsh-subprocess-local', {}], ['dsh-sandbox-local', {}],
    ['dsh-sandbox-policy', { mode: 'danger-full-access' }], ['dsh-ptc-runtime-node', {}],
    ['dsh-working-directory', { defaultDirectory: root }],
    ['dsh-storage', {}], ['dsh-storage-json', { root: join(root, 'storage') }], ['dsh-storage-domain', { backend: 'json' }],
    ['dsh-session-persistence-jsonl', { root: join(root, 'sessions'), compression: 'none' }],
    ['dsh-workspace', {}], ['dsh-typert-registry', {}], ['dsh-api-remote-access', {}], ['dsh-api-gateway', {}],
    ['dsh-credentials-local', { dshHome: root, watch: false }], ['dsh-client-connection', {}],
    ['dsh-agent-default-model', { provider: 'fixture', model: 'fixture' }],
    ['dsh-attachment-local', { dshHome: root }], ['dsh-session-query-sqlite', { path: ':memory:', openAt: 'startup' }],
  ]) { const mod = await native(name); await ctx.plugin(mod.default ?? mod, settings); }
  if (modern) await ctx.plugin((await native('dsh-session-data-persisted')).default);
  await ctx.plugin(commands.CommandRuntime);
  await ctx.plugin((await native('dsh-client-file-upload')).default);
  const { SessionController } = await native('dsh-api-session-controller');
  const controller = ctx.plugin(SessionController, modern ? {} : { nativeOpen: false });
  await controller;
  assert.ok(ctx.sessionController, `native controller ${controller.state}; missing ${SessionController.inject.filter(key => !ctx.get(key)).join(', ')}`);
  await ctx.plugin(presets.default, { default: 'fixture' });
  if(questions)await ctx.plugin((await native('dsh-user-questions')).default);
  await ctx.agentPresets.register({ id: 'fixture', plugins: [
    { id: 'tool-goal', name: guarded ? policyUrl : '@deepseek-ai/dsh-tool-goal', config },
    ...entries('@deepseek-ai/dsh-command-goal'),
    ...(questions?[{id:'ask',name:'@deepseek-ai/dsh-tool-ask-user',config:{mode:'legacy'}}]:[]),
    ...(continuity?[{id:'todo',name:'@deepseek-ai/dsh-tool-todo',config:{allowParallelInProgress:true}}]:[]),
  ] });
  await ctx.agentPresets.register({ id: 'ptc', plugins: [
    { id: 'tool-goal', name: policyUrl, config },
    ...entries(modern ? '@deepseek-ai/dsh-tool-registry-ptc' : '@deepseek-ai/dsh-tool-executor-ptc'),
  ] });
  const adapter = new DriverInput();
  const off = ctx.llm.registerAdapter(['fixture'], adapter);
  ctx.effect(() => off);
  if (guarded) await ctx.plugin(awareness);
  if (continuity) await ctx.plugin(await import('../../task-continuity-host.js'));
  await ctx.plugin(loop.default, modern ? {} : { agents: [] });
  const workspace = await ctx.workspaceRegistry.create(root, 'Isolated goal policy');
  function create(preset = 'fixture') {
    return ctx.sessionController.create({ workspaceId: workspace.id, agentPreset: preset })
      .then(({ sessionId }) => ctx.agents.get(sessionId));
  }
  const signal = new AbortController().signal;
  const send = async (agent, requestId, value, mode = 'steer') => {
    const reply = await ctx.sessionController.prompt({ sessionId: agent.id, requestId, content: text(value), mode }, signal);
    assert.equal(reply.accepted, true);
  };
  const errors = new Map();
  ctx.on('tools/result', (exec, result) => { if (result.isError) errors.set(exec.agent.id, result.error.info?.code); });
  return { ctx, adapter, workspace, create, send, errors, signal };
}

const events = (agent, type) => agent.session.snapshotEvents().filter(event => event.type === type);

const mark=(g,extra={})=>['goal_checkpoint',{goal_id:g.id,revision:g.revision,verified:'Unit checks passed',next:'Validate input',...extra}];
const lastResult=a=>JSON.parse(events(a,'tool/result').at(-1).data.message.content[0].text);
async function goalContext(h,a){
  const context={scope:a,agent:a,signal:h.signal};
  if(modern)context.toolStep=(await native('dsh-tools/pipeline')).ToolStep.capture(h.ctx.tools,a);
  else context.toolSet=await h.ctx.tools.resolve({agent:a,modelSelection:a.model.current(),signal:h.signal});
  try {return (await h.ctx.systemPrompt.assemble(context)).contexts.find(r=>r.name==='harness-enhanced:goal-awareness')?.text??'';}
  finally {context.toolSet?.dispose();}
}

test('first automatic round can wait for owner input, survive handoffs, then resume and close exactly once', {timeout:10000},async t=>{
  const h=await host(t), {ctx,adapter}=h;
  await ctx.plugin(goalDriver);
  const a=await h.create();
  assert.ok(ctx.tools.get('goal_checkpoint',a));
  const asked=Promise.withResolvers();
  adapter.next.set(a.id,()=>{
    const g=ctx.goals.get(a);
    assert.equal(g.roundsStarted,1);
    adapter.next.set(a.id,()=>{asked.resolve();});
    return mark(g,{wait_for:'Provide the workbook'});
  });
  const first=ctx.goals.create(a,{objective:'Check totals',maxGoalRounds:4});
  await asked.promise;await a.whenIdle();await ctx.sessions.flush(a.session);
  assert.equal(lastResult(a).ok,true,JSON.stringify(lastResult(a)));
  const held=ctx.goals.get(a);
  assert.deepEqual([held.phase,held.activation,held.revision,held.roundsStarted],['active','disarmed',first.revision,1]);
  assert.match(await goalContext(h,a),/Provide the workbook/);
  for(const kind of ['plugin:harness-restart','subagent-settled']){
    a.followup(llm.createUserMessage({source:{kind,senderSessionId:'child'},content:text('receipt')}));
    await a.whenIdle();assert.deepEqual(ctx.goals.get(a),held);
  }
  assert.deepEqual(events(a,'goal/change').map(e=>e.data.operation),['create']);
  const finished=Promise.withResolvers();
  adapter.next.set(a.id,()=>{
    adapter.next.set(a.id,()=>{adapter.next.set(a.id,()=>{
      const g=ctx.goals.get(a);assert.equal(g.roundsStarted,2);return ['update_goal',action('complete',g)];
    });});
    return ['update_goal',action('resume',held)];
  });
  ctx.on('goal/changed',({agent,change})=>{if(agent===a&&change.operation==='complete')finished.resolve()});
  await h.send(a,randomUUID(),'Workbook ready; continue checking totals');
  await finished.promise;await a.whenIdle();
  assert.deepEqual(events(a,'goal/change').map(e=>e.data.operation),['create','resume','complete']);
  assert.equal(await goalContext(h,a),'');
});

test('checkpoint replay follows the exact commissioned goal, not peers, stale references or a replacement',async t=>{
  const h=await host(t),a=await h.create(),{goals}=h.ctx;
  const call=async(tool,id=randomUUID())=>{h.adapter.next.set(a.id,()=>tool);await h.send(a,id,'Continue commissioned checks');await a.whenIdle();return lastResult(a)};
  const {goal:g}=await call(['create_goal',{objective:'Check installation'}]);
  assert.equal((await call(mark(g))).ok,true);
  assert.match(await goalContext(h,a),/Unit checks passed/);
  assert.equal((await call(mark(g,{wait_for:'Fake'}),'local-op:'+randomUUID())).ok,false);
  assert.equal((await call(mark(g,{revision:g.revision+1,wait_for:'Fake'}))).ok,false);
  assert.equal(goals.get(a).activation,'armed');
  const {goal:edited}=await call(['update_goal',action('edit',g,{objective:'Revised check'})]);
  const revised=await goalContext(h,a);assert.match(revised,/Revised check/);assert.doesNotMatch(revised,/Unit checks passed/);
  assert.match(revised,/requestSeq/);
  goals.pause(a,edited);assert.equal((await call(mark(goals.get(a)))).ok,false);
  assert.equal(goals.get(a).phase,'paused');
  goals.clear(a,goals.get(a));goals.create(a,{objective:'Independent work'});
  assert.doesNotMatch(await goalContext(h,a),/Unit checks passed|Revised check|requestSeq/);
});

test('native legacy answer during restart is cross-linked, never impersonated as an owner message',async t=>{
  const h=await host(t,{questions:true}),a=await h.create();
  const goal=h.ctx.goals.create(a,{objective:'Reconcile scope'});
  h.ctx.on('user-questions/request',async()=>({answers:[{id:'scope',selected:['both']}]}),{global:true,prepend:true});
  h.adapter.next.set(a.id,()=>['ask_user_question',{questions:[{id:'scope',question:'Which?',options:[{label:'one'},{label:'both'}]}]}]);
  a.followup(llm.createUserMessage({source:{kind:'plugin:harness-restart'},content:text('handoff')}));
  await a.whenIdle();
  const context=await goalContext(h,a);
  assert.match(context,/"options":\[2\]/);assert.doesNotMatch(context,/Which\?|both/);
  assert.deepEqual(h.ctx.goals.get(a),goal);
  assert.equal(events(a,'user/message').some(e=>e.data.source.kind==='user'),false);
});

test('installed PTC checkpoint obeys the same binding restrictions as native',async t=>{
  if(!modern)return t.skip();
  const h=await host(t),a=await h.create('ptc');
  const g=h.ctx.goals.create(a,{objective:'PTC check'});
  async function send(){
    h.adapter.next.set(a.id,()=>['run_code',{code:`console.log(JSON.stringify(await tools.goal_checkpoint(${JSON.stringify(mark(g)[1])})))`,description:'Track progress'}]);
    await h.send(a,randomUUID(),'Review progress');await a.whenIdle();
    return events(a,'tool/result').at(-1).data.message.content[0].text;
  }
  assert.match(await send(),/"ok"\s*:\s*true/);assert.match(await goalContext(h,a),/Unit checks passed/);
  const allow=a.ctx.tools.restrict({deny:['update_goal']});
  try{assert.match(await send(),/"ok"\s*:\s*false/)}finally{allow()}
});

test('upgrade handoff survives native goal rejection after cancellation of an owner turn', { timeout: 15_000 }, async t => {
  const h = await host(t);
  const { ctx } = h;
  await ctx.plugin(goalDriver);
  const agent = await h.create();
  const entered = Promise.withResolvers();
  h.adapter.next.set(agent.id, async req => {
    ctx.goals.create(agent, {objective: 'Keep working through upgrade', maxGoalRounds: 3});
    entered.resolve();
    await new Promise(resolve => req.signal.addEventListener('abort', resolve, {once:true}));
  });
  await h.send(agent, randomUUID(), 'Continue work across the upgrade', 'queue');
  await entered.promise;
  const g = ctx.goals.get(agent);
  assert.equal(g.activation, 'armed');
  // A reservation created before cancellation lands after the hook disarms
  // the goal. The installed pre-step guard must reject it, not run the model.
  const rejected = Promise.withResolvers();
  let submitted = false;
  const off = ctx.on('agent/status', ({agent: a, status}) => {
    if (a !== agent || status !== 'idle') return;
    if (submitted) { rejected.resolve(); return; }
    submitted = true;
    queueMicrotask(() => agent.followup(llm.createUserMessage({source:{kind:'goal',goalId:g.id,revision:g.revision,round:1},content:text('stale')})));
  });
  const state = {batches: {test: {}}};
  const rc = restartContinuation({get: name => ctx.get(name), shared:{}, signal:h.signal, pollMs:5, warn:assert.fail,
    freezeMessage:llm.freezeMessage, ledger:{read:async()=>state, change:fn=>fn(state,async()=>{})}});
  const activity = {sample:async()=>{await rejected.promise; return {active:[],ticket:1};}};
  const result = await rc.parkAll('test', {activity,stopTimeoutMs:5_000});
  off();
  assert.equal(events(agent,'turn/end').at(-1).data.reason.kind, 'blocked');
  assert.equal(ctx.goals.get(agent).activation, 'disarmed');
  assert.equal(result.ok, true);
  assert.equal(result.rows.length, 1);
  assert.equal(result.rows[0].hadCommittedStep, true);
  const interrupted = events(agent,'turn/end').at(-2).data.turn;
  agent.session.append('workspace/changes', {turn: interrupted});
  await rc.snapshotPreQuitInboxes('test');
  assert.equal(state.checkpoint.rows[0].exitSeq, agent.session.seq);
  const resumed = Promise.withResolvers();
  h.adapter.next.set(agent.id, () => {resumed.resolve(ctx.goals.get(agent).activation);ctx.goals.disarm(agent);});
  await rc.release('test',{outcome:'restart-required',restarted:true});
  assert.equal(await resumed.promise,'armed');
  await agent.whenIdle();
  assert.equal(events(agent,'user/message').filter(e=>e.data.source.kind==='plugin:harness-restart').length,1);
  assert.equal(state.batches.test.continuation.persisted,1);
});

test('native goal interrupted before settlement wakeup is rearmed and actually runs its next round', {timeout:15_000}, async t => {
  const h = await host(t);
  const {ctx} = h;
  await ctx.plugin(goalDriver);
  const agent = await h.create();
  const started = Promise.withResolvers(), bounced = Promise.withResolvers(), next = Promise.withResolvers();
  const hang = async req => new Promise(resolve => req.signal.addEventListener('abort', resolve, {once:true}));
  h.adapter.next.set(agent.id, req => { started.resolve(); return hang(req); });
  ctx.goals.create(agent, {objective:'Finish after an upgrade', maxGoalRounds:5});
  await started.promise;
  const original = ctx.goals.get(agent);
  assert.equal(original.roundsStarted,1);
  const off = ctx.on('agent/status', ({agent:a,status}) => {
    if (a !== agent || status !== 'idle') return;
    off();
    queueMicrotask(() => {
      agent.session.append('workspace/changes',{turn:events(agent,'turn/end').at(-1).data.turn});
      h.adapter.next.set(agent.id,req=>{bounced.resolve();return hang(req);});
      agent.followup(llm.createUserMessage({source:{kind:'subagent-settled',senderSessionId:'child'},content:text('settled')}));
    });
  });
  const state = {batches:{test:{}}};
  const rc = restartContinuation({get:name=>ctx.get(name),shared:{},signal:h.signal,pollMs:5,warn:assert.fail,
    freezeMessage:llm.freezeMessage,ledger:{read:async()=>state,change:fn=>fn(state,async()=>{})}});
  const activity = {sample:async()=>{await bounced.promise;return {active:agent.status==='idle'?[]:[{reason:'agent_busy'}],ticket:1};}};
  const parked = await rc.parkAll('test',{activity,stopTimeoutMs:5_000});
  assert.equal(parked.ok,true);
  assert.equal(ctx.goals.get(agent).phase,'paused');
  assert.equal(parked.rows[0]?.goal?.id,original.id);
  await rc.snapshotPreQuitInboxes('test');
  h.adapter.next.set(agent.id,()=>{
    h.adapter.next.set(agent.id,()=>{ next.resolve(ctx.goals.get(agent));ctx.goals.disarm(agent); });
  });
  await rc.release('test',{outcome:'restart-required',restarted:true});
  const resumed = await next.promise;
  assert.equal(resumed.activation,'armed');
  assert.equal(resumed.roundsStarted,2);
  await agent.whenIdle();
  assert.deepEqual(events(agent,'user/message').filter(e=>e.data.source.kind==='goal').map(e=>e.data.source.round),[1,2]);
  assert.deepEqual(state.batches.test.continuation.goals,{expected:1,armed:1});
});

for (const mode of ['restart','cancelled','completed-receipt','wake-during-abort','quiet-job']) {
  test(`native goal resumes after a finalized checkpoint and late settlement: ${mode}`, {timeout:15_000}, async t => {
    const h = await host(t);
    const {ctx} = h;
    await ctx.plugin(goalDriver);
    const agent = await h.create();
    const started = Promise.withResolvers(), bounced = Promise.withResolvers(), next = Promise.withResolvers();
    const hang = req => new Promise(resolve => req.signal.addEventListener('abort',resolve,{once:true}));
    h.adapter.next.set(agent.id, req => {started.resolve();return hang(req);});
    ctx.goals.create(agent,{objective:'Resume the same native goal after a late receipt',maxGoalRounds:5});
    await started.promise;
    const original = ctx.goals.get(agent);
    const state = {batches:{test:{}}};
    const engine = () => restartContinuation({get:name=>ctx.get(name),shared:{},signal:h.signal,pollMs:5,warn:assert.fail,
      freezeMessage:llm.freezeMessage,ledger:{read:async()=>structuredClone(state),change:fn=>fn(state,async()=>{})}});
    const activity = {sample:async()=>({active:agent.status==='idle'?[]:[{reason:'agent_busy'}],ticket:1})};
    const rc = engine();
    const first = await rc.parkAll('test',{activity,stopTimeoutMs:3_000});
    assert.equal(first.ok,true);
    assert.ok(Number.isSafeInteger(first.rows[0].stopSeq));
    assert.equal(first.rows[0].goal.id,original.id);
    assert.equal(ctx.goals.get(agent).phase,'paused');
    const child = () => llm.createUserMessage({source:{kind:'subagent-settled',form:'notice',senderSessionId:randomUUID()},content:text('done')});
    if (mode === 'quiet-job') {
      agent.inject(llm.createUserMessage({source:{kind:'tool-jobs',form:'notice'},content:text('quiet job')}));
    } else {
      h.adapter.next.set(agent.id, req => {
        if (mode === 'wake-during-abort') req.signal.addEventListener('abort',()=>agent.steer(child()),{once:true});
        bounced.resolve();
        if (mode !== 'completed-receipt') return hang(req);
      });
      agent.followup(child());
      await bounced.promise;
      if (mode === 'completed-receipt') await agent.whenIdle();
      else agent.inject(child());
    }
    if (mode === 'restart') {
      const parked = await rc.parkAll('test',{activity,stopTimeoutMs:3_000});
      assert.equal(parked.ok,true);
      assert.equal(parked.rows[0].messageId,first.rows[0].messageId);
      assert.equal(agent.status,'idle');
      await rc.snapshotPreQuitInboxes('test');
    }
    const onWrapper = ()=>{
      h.adapter.next.set(agent.id,()=>{next.resolve(ctx.goals.get(agent));ctx.goals.disarm(agent);});
    };
    h.adapter.next.set(agent.id,mode === 'wake-during-abort' ? req => {
      h.adapter.next.set(agent.id,onWrapper);
      return hang(req);
    } : onWrapper);
    const recovery = mode === 'restart' ? engine() : rc;
    await recovery.release('test',{outcome:mode==='restart'?'restart-required':'cancelled',restarted:mode==='restart'});
    assert.deepEqual(state.batches.test.continuation,{persisted:1,needsReview:0,goals:{expected:1,armed:1}});
    const resumed = await next.promise;
    assert.equal(resumed.id,original.id);
    assert.equal(resumed.activation,'armed');
    assert.equal(resumed.roundsStarted,2);
    await agent.whenIdle();
    await recovery.release('test',{outcome:'cancelled'});
    assert.equal(events(agent,'user/message').filter(e=>e.data.source.kind==='plugin:harness-restart').length,1);
    assert.deepEqual(events(agent,'user/message').filter(e=>e.data.source.kind==='goal').map(e=>e.data.source.round),[1,2]);
  });
}

// The stock and enhanced hosts receive the same native-steered RPC and call.
test('installed Native: local steering cannot change goals; direct mixed input can', { timeout: 30_000 }, async t => {
  for (const guarded of [false, true]) {
    const h = await host(t, { guarded });
    const target = await h.create();
    const req = `local-op:${randomUUID()}`;
    h.adapter.next.set(target.id, () => ['create_goal', { objective: 'Peer requested creation' }]);
    await h.send(target, req, intent);
    await target.whenIdle();
    assert.equal(Boolean(h.ctx.goals.get(target)), !guarded);
    assert.equal(events(target, 'user/message').filter(({ data }) => data.source.rpcId === req).length, 1);
    await h.send(target, req, 'Duplicate delivery');
    await target.whenIdle();
    assert.equal(events(target, 'user/message').filter(({ data }) => data.source.rpcId === req).length, 1);
    if (!guarded) continue;
    assert.equal(h.errors.get(target.id), 'GOAL_TOOL_AUTHORITY_REQUIRED');
    const request = h.adapter.requests[0];
    assert.match(request.tools.find(tool => tool.name === 'create_goal').description, /long-running objective/);
    assert.match(events(target, 'system/message')[0].data.message.content.map(block => block.text).join('\n'), /at least 2 consecutive goal rounds/);
    assert.equal(h.ctx.tools.get('get_goal', target).description, 'Read the current session goal, including the id and revision that update_goal requires.');

    h.adapter.next.set(target.id, () => ['get_goal', {}]);
    await h.send(target, randomUUID(), 'Implement the ordinary task with a todo.', 'queue');
    await target.whenIdle();
    assert.equal(h.ctx.goals.get(target), undefined);
    assert.ok(events(target, 'tool/result').some(({ data }) => data.message.content.some(block => block.text === '{"goal":null}')));

    // Steer lands inside the owner's existing turn, after this running request.
    const sender = await h.create();
    const local = createLocalSessionsRuntime(h.ctx);
    const entered = Promise.withResolvers(), release = Promise.withResolvers();
    h.adapter.next.set(target.id, async () => { entered.resolve(); await release.promise; });
    const ownerId = randomUUID();
    await h.send(target, ownerId, 'Keep running this check automatically until completion.', 'queue');
    await entered.promise;
    h.adapter.next.set(target.id, () => ['create_goal', { objective: 'Finish the owner’s check.' }]);
    const args = { sessionId: target.id, workspaceId: h.workspace.id, operationId: randomUUID(), message: 'Peer note.' };
    try {
      const sent = await local.executeSendMessage(args, { agent: sender, callId: randomUUID() });
      assert.equal(sent.requestId, `local-op:${args.operationId}`);
      assert.strictEqual(await local.executeSendMessage(args, { agent: sender, callId: randomUUID() }), sent);
      assert.equal(target.inbox.nextStep[0].source.rpcId, sent.requestId);
    } finally { release.resolve(); }
    await target.whenIdle();
    let view = h.ctx.goals.get(target);
    assert.equal(view.objective, 'Finish the owner’s check.');

    h.adapter.next.set(target.id, () => ['update_goal', action('edit', view, { objective: 'New objective' })]);
    await h.send(target, randomUUID(), 'Edit the goal to New objective.');
    await target.whenIdle();
    view = h.ctx.goals.get(target);
    assert.equal(view.objective, 'New objective');
    h.adapter.next.set(target.id, () => ['update_goal', action('pause', view)]);
    await h.send(target, randomUUID(), 'Pause the goal.');
    await target.whenIdle();
    view = h.ctx.goals.get(target);
    assert.equal(view.phase, 'paused');
    h.adapter.next.set(target.id, () => ['update_goal', action('resume', view)]);
    await h.send(target, randomUUID(), 'Resume the goal.');
    await target.whenIdle();
    assert.equal(h.errors.get(target.id), 'GOAL_TOOL_RESUME_PAUSED');
    assert.equal((await h.ctx.commands.execute(target, '/goal resume', [], h.signal)).result.kind, 'success');
    assert.equal(h.ctx.goals.get(target).activation, 'armed');
    h.ctx.goals.disarm(target);
    view = h.ctx.goals.get(target);
    h.adapter.next.set(target.id, () => ['update_goal', action('resume', view)]);
    await h.send(target, randomUUID(), 'Restore automatic continuation for this goal.');
    await target.whenIdle();
    assert.equal(h.ctx.goals.get(target).activation, 'armed');
  }
});

test('blocked original delivery with an independent pending follow-up gets one in-turn review; completion frees the slot',async t=>{
  const h=await host(t,{continuity:true}),a=await h.create(),{goals}=h.ctx;
  const g=goals.create(a,{objective:'Verify two installations'});
  goals.block(a,g,{code:'model-reported',message:'Further sidebar checks deferred'});
  const plan=status=>['todo_write',{todos:[{content:'Verify two installations',status},{content:'Sidebar check',status:'pending'}]}];
  let reviews=0;
  h.adapter.next.set(a.id,()=>{
    h.adapter.next.set(a.id,()=>{
      h.adapter.next.set(a.id,req=>{
        reviews=req.messages.filter(m=>m.content?.some?.(b=>b.text?.includes('A checked list alone is not proof'))).length;
        if(reviews!==1)return;
        h.adapter.next.set(a.id,()=>['update_goal',action('complete',lastResult(a).goal)]);
        return ['get_goal',{}];
      });return plan('completed');
    });return plan('in_progress');
  });
  await h.send(a,randomUUID(),'Both installation checks passed. The separate sidebar check remains deferred.');await a.whenIdle();
  assert.equal(reviews,1);assert.equal(events(a,'turn/start').length,1);
  assert.deepEqual(events(a,'goal/change').map(e=>e.data.operation),['create','block','complete']);
  assert.equal(events(a,'todo/write').at(-1).data.todos[1].status,'pending');
  assert.equal(await goalContext(h,a),'');
  h.adapter.next.set(a.id,()=>['create_goal',{objective:'Next commission'}]);
  await h.send(a,randomUUID(),'Start a new ongoing assignment');await a.whenIdle();
  assert.equal(goals.get(a).objective,'Next commission');
});

test('owner cancellation clears the exact read goal, never reports success or re-arms; the next goal can start',async t=>{
  const h=await host(t),{goals}=h.ctx;
  for(const preset of ['fixture','ptc']){
    const a=await h.create(preset),request='取消这个目标。';
    const g=goals.create(a,{objective:'Original outcome'});
    const held=goals.block(a,g,{code:'model-reported',message:'waiting'});
    const args={goal_id:g.id,revision:held.revision,request};
    if(preset==='ptc')h.adapter.next.set(a.id,()=>['run_code',{description:'Clear cancelled goal',code:`await tools.get_goal({}); console.log(JSON.stringify(await tools.clear_goal(${JSON.stringify(args)})))`}]);
    else h.adapter.next.set(a.id,()=>{h.adapter.next.set(a.id,()=>['clear_goal',args]);return ['get_goal',{}]});
    await h.send(a,randomUUID(),request);await a.whenIdle();
    assert.equal(goals.get(a),undefined,`${preset}: ${JSON.stringify(events(a,'tool/result').at(-1).data.message.content)}`);
    assert.deepEqual(events(a,'goal/change').map(e=>e.data.operation),['create','block','clear']);
    assert.equal(await goalContext(h,a),'');
    assert.notEqual(goals.create(a,{objective:'New work'}).id,g.id);
  }
});

test('clear removes an active goal, but cannot consume a new goal or a subsequent owner correction',async t=>{
  const h=await host(t),a=await h.create(),{goals}=h.ctx;
  const request='Clear the current goal.',g=goals.create(a,{objective:'Old commission'});
  const call=['clear_goal',{goal_id:g.id,revision:g.revision,request}];
  const ask=async()=>{await h.send(a,randomUUID(),request);await a.whenIdle()};
  h.adapter.next.set(a.id,()=>{
    h.adapter.next.set(a.id,async()=>{await h.send(a,randomUUID(),'Keep the goal instead');h.adapter.next.set(a.id,()=>call);});
    return ['get_goal',{}];
  });
  await ask();assert.deepEqual(goals.get(a),g);
  assert.ok(events(a,'tool/result').some(e=>e.data.message.content[0]?.text?.includes('"ok":false')));
  h.adapter.next.set(a.id,()=>{h.adapter.next.set(a.id,()=>call);return ['get_goal',{}]});
  await ask();assert.equal(goals.get(a),undefined);
  const fresh=goals.create(a,{objective:'Replacement'});
  h.adapter.next.set(a.id,()=>{h.adapter.next.set(a.id,()=>call);return ['get_goal',{}]});
  await ask();assert.deepEqual(goals.get(a),fresh);assert.equal(lastResult(a).reason,'recheck_goal');
});

test('no cancellation inferred from an unrelated turn, quoted request, stale read, receipt or denied native tool',async t=>{
  const h=await host(t),a=await h.create(),{goals}=h.ctx;
  const g=goals.create(a,{objective:'Keep this goal'}),request='取消这项目标';
  const clear=['clear_goal',{goal_id:g.id,revision:g.revision,request}];
  async function attempt(message,{id=randomUUID(),read=true,call=clear}={}){
    h.adapter.next.set(a.id,()=>{if(!read)return call;h.adapter.next.set(a.id,()=>call);return ['get_goal',{}]});
    await h.send(a,id,message);await a.whenIdle();assert.deepEqual(goals.get(a),g);assert.equal(lastResult(a).ok,false);
  }
  await attempt('帮我看下一件事');await attempt('先等等，别重启');await attempt('> '+request+'\n这行什么意思？');
  await attempt(`同事原话：\n${request}\n我不同意，保留原目标`);
  await attempt('```\n'+request+'\n```');
  for(const quote of [`> ${request}`,`「${request}」`,`‘${request}’`,`'${request}'`,'```\n'+request+'\n```'])await attempt(quote,{call:['clear_goal',{...clear[1],request:quote}]});
  await attempt(request,{read:false});await attempt(request,{id:'local-op:'+randomUUID()});
  await attempt(request,{call:['clear_goal',{...clear[1],revision:2}]});
  const allow=a.ctx.tools.restrict({deny:['update_goal']});try{await attempt(request)}finally{allow()}
  goals.pause(a,g);const paused=goals.get(a);
  for(const message of ['暂时别动，等通知','不要取消这个目标']){
    h.adapter.next.set(a.id,()=>{h.adapter.next.set(a.id,()=>['clear_goal',{...clear[1],request:message,revision:paused.revision}]);return ['get_goal',{}]});
    await h.send(a,randomUUID(),message);await a.whenIdle();assert.deepEqual(goals.get(a),paused);
    assert.equal(lastResult(a).reason,'paused_owner_control_only');
  }
  h.adapter.next.set(a.id,()=>{h.adapter.next.set(a.id,()=>['clear_goal',{...clear[1],revision:paused.revision}]);return ['get_goal',{}]});
  a.followup(llm.createUserMessage({source:{kind:'agent-message',form:'relay',senderSessionId:'other'},content:text(request)}));
  await a.whenIdle();assert.deepEqual(goals.get(a),paused);
});

test('a child report cannot change a blocked goal; a verified owner close skips redundant resume', async t => {
  const h = await host(t), target = await h.create(), { goals } = h.ctx;
  const original = goals.create(target, {objective:'Verify both installations'});
  const blocked = goals.block(target, original, {code:'model-reported', message:'Waiting for second install'});
  h.adapter.next.set(target.id, () => ['update_goal',action('complete',blocked)]);
  target.followup(llm.createUserMessage({source:{kind:'agent-message', form:'relay', senderSessionId:'test-child'},content:text('done')}));
  await target.whenIdle();
  assert.equal(h.errors.get(target.id),'GOAL_TOOL_AUTHORITY_REQUIRED');
  assert.equal(goals.get(target).phase,'blocked');
  h.adapter.next.set(target.id, () => ['update_goal',action('complete',goals.get(target))]);
  await h.send(target,randomUUID(),'Both installations are verified. Close this objective.');
  await target.whenIdle();
  assert.equal(goals.get(target).phase,'complete');
  assert.deepEqual(events(target,'goal/change').map(e=>e.data.operation),['create','block','complete']);
  assert.equal(await goalContext(h,target),'');
  assert.notEqual(goals.create(target,{objective:'Next commission'}).id,original.id);
});

test('owner continuation of a blocked objective re-arms it without a second request', async t => {
  const h = await host(t), target = await h.create(), { goals } = h.ctx;
  const original = goals.create(target, {objective:'Review the updated file'});
  const blocked = goals.block(target, original, {code:'model-reported', message:'Waiting for file'});
  h.adapter.next.set(target.id, () => ['update_goal', action('resume',blocked)]);
  await h.send(target,randomUUID(),'文件到了，接着做。');await target.whenIdle();
  assert.equal(goals.get(target).phase,'active');assert.equal(goals.get(target).activation,'armed');
  assert.equal(events(target,'goal/change').filter(e=>e.data.operation==='resume').length,1);
});

test('installed goal awareness follows the declared Native or PTC tools at assembly and refresh', { timeout: 25_000 }, async t => {
  const h = await host(t);
  for (const preset of ['ptc', 'fixture']) {
    const agent = await h.create(preset);
    h.ctx.goals.create(agent, { objective: 'Check the declared tool set' });
    h.ctx.goals.disarm(agent);
    async function check(allowed) {
      const context = { agent, scope: agent, signal: h.signal };
      if (modern) context.toolStep = (await native('dsh-tools/pipeline')).ToolStep.capture(h.ctx.tools, agent);
      else context.toolSet = await h.ctx.tools.resolve({ agent, modelSelection: agent.model.current(), signal: h.signal });
      try {
        const assembly = await h.ctx.systemPrompt.assemble(context);
        if (modern && preset === 'ptc') {
          const sdk = assembly.sections.find(section => section.name === 'tools:sdk').text;
          assert.equal(/^(?:  update_goal:|tools\.update_goal: \(args: )/mu.test(sdk), allowed);
        }
        // AgentLoop passes the running agent and its signal again, but not
        // the ToolStep during request admission (including retry/compaction).
        const refreshed = h.ctx.systemPrompt.refreshContext?.(assembly, { agent, scope: agent, signal: h.signal });
        for (const view of [assembly, refreshed].filter(Boolean)) {
          const goal = view.contexts.find(entry => entry.name === 'harness-enhanced:goal-awareness');
          assert.ok(goal?.text, 'goal state included');
          assert.equal(goal.text.includes('update_goal ('), allowed, `${preset}: ${goal.text}`);
          assert.equal(goal.text.includes('does not provide update_goal'), !allowed);
        }
      } finally { context.toolSet?.dispose(); }
    }
    await check(true);
    const allow = agent.ctx.tools.restrict({ deny: ['update_goal'] });
    try { await check(false); } finally { allow(); }
    await check(true);
  }
});

test('installed PTC SDK describes the same policy; native rounds retain their threshold', { timeout: 25_000 }, async t => {
  const h = await host(t);
  const agent = await h.create('ptc');
  const captured = modern ? { toolStep: (await native('dsh-tools/pipeline')).ToolStep.capture(h.ctx.tools, agent) }
    : { toolSet: await h.ctx.tools.resolve({ agent, modelSelection: agent.model.current(), signal: h.signal }) };
  const assembly = await h.ctx.systemPrompt.assemble({ scope: agent, agent, ...captured, signal: h.signal });
  captured.toolSet?.dispose();
  assert.deepEqual(assembly.tools.map(tool => tool.name), ['run_code']);
  assert.match(assembly.sections.find(section => section.name === 'tools:sdk').text, /long-running objective/);
  assert.match(describe(assembly), /at least 2 consecutive goal rounds/);
  assert.match(describe(assembly), /may infer goal intent/);
  h.adapter.next.set(agent.id, () => ['run_code', {
    code: modern ? 'console.log(JSON.stringify(await tools.get_goal({})));' : 'return await tools.get_goal({});', description: 'Read the current goal',
  }]);
  await h.send(agent, randomUUID(), 'Read the current goal.');
  await agent.whenIdle();
  assert.equal(h.errors.get(agent.id), undefined, JSON.stringify(events(agent, 'tool/result').map(event => event.data)));
  const ptcResult = events(agent, 'tool/result').at(-1)?.data.message.content;
  assert.match(ptcResult?.[0]?.text, /"goal"\s*:\s*null/, JSON.stringify(ptcResult));
  const nestedDenials = [];
  const unobserve = h.ctx.on('tools/result', (exec, result) => {
    if (exec.agent === agent && exec.name === 'create_goal') nestedDenials.push(result.error?.info?.code);
  });
  try {
    h.adapter.next.set(agent.id, () => ['run_code', {
      code: `${modern ? '' : 'return '}await tools.create_goal({ objective: "Peer request" });`, description: 'Try to create a goal',
    }]);
    await h.send(agent, `local-op:${randomUUID()}`, intent);
    await agent.whenIdle();
    assert.deepEqual(nestedDenials, ['GOAL_TOOL_AUTHORITY_REQUIRED']);
    assert.equal(h.ctx.goals.get(agent), undefined);
  } finally { unobserve(); }

  const target = await h.create();
  h.ctx.on('tools/result', (exec, result) => {
    if (exec.agent !== target || result.error?.info?.code !== 'GOAL_TOOL_BLOCK_THRESHOLD') return;
    h.adapter.next.set(target.id, () => ['update_goal', action('complete', h.ctx.goals.get(target))]);
  });
  await h.ctx.plugin(goalDriver);
  h.adapter.next.set(target.id, () => ['update_goal', action('blocked', h.ctx.goals.get(target), { blocked_reason: 'Missing input' })]);
  assert.equal((await h.ctx.commands.execute(target, '/goal Verify the test', [], h.signal)).result.kind, 'success');
  const complete = Promise.withResolvers();
  const off = h.ctx.on('goal/changed', ({ agent, change }) => {
    if (agent === target && change.operation === 'complete') complete.resolve();
  });
  try { await complete.promise; } finally { off(); }
  await target.whenIdle();
  assert.equal(h.errors.get(target.id), 'GOAL_TOOL_BLOCK_THRESHOLD');
  assert.equal(h.ctx.goals.get(target).phase, 'complete');
  assert.ok(events(target, 'user/message').some(({ data }) => data.source.kind === 'tool-goal'));
});
