import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  boundRecordForBudget,
  createLocalSessionsRuntime,
  registerLocalSessionsHost,
  truncateUtf8Safe,
} from '../local-sessions-host.js';
import { REPORT_SOURCE } from '../safe-idle-upgrade-runtime.js';

function makeSession(id, { origin, parentSession, cwd = 'D:\\repo-a', events = [] } = {}) {
  const log = [...events];
  return {
    id,
    header: {
      id,
      createdAt: 1_700_000_000_000,
      cwd,
      ...(origin ? { origin } : {}),
      ...(parentSession ? { parentSession } : {}),
    },
    inheritedEventCount: 0,
    get seq() { return log.length; },
    eventAt(seq) { return log[seq]; },
    append(type, data) { log.push({ type, data, seq: log.length, time: Date.now() }); },
    log,
  };
}

function makeAgent(id, {
  origin,
  parentSession,
  cwd = 'D:\\repo-a',
  status = 'idle',
  events = [],
  sandboxMode = 'workspace-write',
  approvalOutcome = 'allowed-once',
  hasSandboxPolicy = true,
  hasApproval = true,
} = {}) {
  const session = makeSession(id, { origin, parentSession, cwd, events });
  const approvalRequests = [];
  const sandboxPolicy = hasSandboxPolicy ? { resolve: () => ({ mode: sandboxMode }) } : undefined;
  const approval = hasApproval
    ? {
      async request(req) {
        approvalRequests.push(req);
        return typeof approvalOutcome === 'function' ? approvalOutcome(req) : approvalOutcome;
      },
    }
    : undefined;
  const agent = {
    id,
    status,
    session,
    ctx: {
      get(key) {
        if (key === 'sandboxPolicy') return sandboxPolicy;
        if (key === 'approval') return approval;
        return undefined;
      },
    },
    approvalRequests,
  };
  return agent;
}

function createHarness(options = {}) {
  const workspaces = new Map();
  const archivedSessionIds = [...(options.archivedSessionIds ?? [])];
  const agentsMap = new Map();
  const sessionsMap = new Map();
  const summaries = new Map();
  const descendantsByRoot = new Map();
  const persistedHeaders = new Map();
  const prompts = [];
  const creates = [];
  const cancels = [];
  const statesBySession = new Map();
  const eventsBySession = new Map();
  const waitHandlers = new Map();
  const presets = options.presets ?? [{ id: 'standard' }, { id: 'broken-preset', broken: 'missing plugin' }];

  const workspaceRegistry = {
    list: () => [...workspaces.values()],
    get: id => workspaces.get(id),
    get archivedSessionIds() { return archivedSessionIds; },
  };
  const agents = {
    get: id => agentsMap.get(id),
    list: () => [...agentsMap.values()],
  };
  const sessions = {
    get: id => sessionsMap.get(id),
    list: () => [...sessionsMap.values()],
  };
  const subagents = options.disableSubagents ? undefined : {
    rootOf(agent) {
      if (agent.session.header.origin === 'subagent') {
        const parentId = agent.session.header.parentSession;
        const root = agentsMap.get(parentId);
        if (!root) throw new Error('root not live');
        return root;
      }
      return agent;
    },
    async listDescendants(rootId) {
      return descendantsByRoot.get(rootId) ?? [];
    },
  };
  const sessionPersistence = {
    async stat(id) {
      const header = persistedHeaders.get(id);
      return header ? { header } : undefined;
    },
  };
  const agentPresets = options.disablePresets ? undefined : {
    async list() { return presets; },
  };
  const sessionController = {
    async list(_req, signal) {
      signal.throwIfAborted();
      return { items: [...summaries.values()] };
    },
    async events(req, signal) {
      signal.throwIfAborted();
      const handler = eventsBySession.get(req.address.sessionId);
      if (typeof handler === 'function') return handler(req, signal);
      return { records: [], hasMore: false, cursor: 0 };
    },
    async state(req, signal) {
      signal.throwIfAborted();
      const handler = statesBySession.get(req.sessionId);
      if (typeof handler === 'function') return handler(req, signal);
      const a = agentsMap.get(req.sessionId);
      return { cursor: a?.session.seq ? a.session.seq - 1 : 0, active: Boolean(a), running: a?.status === 'running', queue: [], pendingInput: [] };
    },
    async wait(req, signal) {
      signal.throwIfAborted();
      const handler = waitHandlers.get(req.sessionId);
      if (typeof handler === 'function') return handler(req, signal);
      const state = await sessionController.state({ sessionId: req.sessionId }, signal);
      return { reason: state.pendingInput.length ? 'input-required' : 'idle', state, output: { records: [], truncated: false } };
    },
    async create(req) {
      creates.push(req);
      const sessionId = `created-${creates.length}`;
      const ws = workspaces.get(req.workspaceId);
      ws?.sessionIds.push(sessionId);
      return { sessionId, ...(req.agentPreset ? { agentPreset: req.agentPreset } : {}) };
    },
    async prompt(req, signal) {
      signal.throwIfAborted();
      prompts.push(req);
      if (options.onPrompt) return options.onPrompt(req, signal);
      return { accepted: true };
    },
    cancel(req) {
      cancels.push(req);
      return { accepted: true };
    },
  };

  const services = {
    workspaceRegistry,
    agents,
    sessions,
    subagents,
    sessionPersistence,
    agentPresets,
    sessionController,
    profileContext: options.profileDir ? { dir: options.profileDir } : undefined,
    ...(options.rootSandboxPolicy ? { sandboxPolicy: options.rootSandboxPolicy } : {}),
    ...(options.rootApproval ? { approval: options.rootApproval } : {}),
  };
  const ctx = { get: key => services[key] };
  const runtime = createLocalSessionsRuntime(ctx, {
    ...(options.maxLedgerEntries ? { maxLedgerEntries: options.maxLedgerEntries } : {}),
    ...(options.unknownLedgerTtlMs ? { unknownLedgerTtlMs: options.unknownLedgerTtlMs } : {}),
    ...(options.now ? { now: options.now } : {}),
  });

  function addWorkspace(id, path, title, sessionIds = []) {
    const ws = { id, path, title, sessionIds: [...sessionIds] };
    workspaces.set(id, ws);
    return ws;
  }

  function addAgent(agent, summary = {}) {
    agentsMap.set(agent.id, agent);
    sessionsMap.set(agent.id, agent.session);
    summaries.set(agent.id, {
      sessionId: agent.id,
      updatedAt: summary.updatedAt ?? 1_700_000_000_000,
      running: agent.status === 'running',
      blank: summary.blank ?? false,
      ...(agent.session.header.origin ? { origin: agent.session.header.origin } : {}),
      ...(agent.session.header.parentSession ? { parentSessionId: agent.session.header.parentSession } : {}),
      projections: {
        kind: 'sequenced',
        asOfSeq: 0,
        values: {
          title: summary.title ?? null,
          ...(summary.agentPreset ? { agentPreset: summary.agentPreset } : {}),
        },
      },
    });
    return agent;
  }

  return {
    ctx,
    runtime,
    addWorkspace,
    addAgent,
    archivedSessionIds,
    descendantsByRoot,
    persistedHeaders,
    summaries,
    prompts,
    creates,
    cancels,
    statesBySession,
    eventsBySession,
    waitHandlers,
  };
}

const OP1 = 'op_test_000000000001';
const OP2 = 'op_test_000000000002';

async function officeHarness(t) {
  const profileDir = await mkdtemp(join(tmpdir(), 'harness-scoped-'));
  t.after(() => rm(profileDir, { recursive:true, force:true }));
  await writeFile(join(profileDir, 'office-profile.json'), '{"office":true}');
  const h = createHarness({ profileDir });
  const root = h.addAgent(makeAgent('root',{sandboxMode:'danger-full-access'}));
  const child = h.addAgent(makeAgent('child',{origin:'subagent', parentSession:root.id,cwd:'D:\\b'}));
  const a = h.addWorkspace('A','D:\\a','A',['root','peer']);
  const b = h.addWorkspace('B','D:\\b','B',['other']);
  h.addAgent(makeAgent('peer',{status:'running'}));
  h.addAgent(makeAgent('other',{status:'running'}));
  return {...h,root,child,a,b};
}
test('office bounds all seven session tools to the live root workspace, including child reads and old receipts', async t => {
  const {runtime,root,child,eventsBySession,prompts,cancels,creates}=await officeHarness(t);
  const denied={code:'WORKSPACE_SCOPE_DENIED'};
  const away={workspaceId:'B',sessionId:'other'}, here={workspaceId:'A',sessionId:'peer'};
  eventsBySession.set('other',assert.fail);
  runtime.ledger().set(OP1,{workspaceId:'B',sessionId:'other',result:{text:'private'}});
  for(const agent of [root,child]) {
    const exec={agent};
    const result=await runtime.executeListSessions({},exec);
    assert.equal(result.total,1);assert.equal(result.workspaces[0].workspaceId,'A');
    assert.equal((await runtime.executeListSessions({workspaceId:'A'},exec)).total,2);
    assert.equal((await runtime.executeReadSession(here,exec)).status,'running');
    assert.equal((await runtime.executeWaitSessions({targets:[here],timeoutMs:0},exec)).targets[0].sessionId,'peer');
    await assert.rejects(runtime.executeListSessions({workspaceId:'B'},exec),denied);
    await assert.rejects(runtime.executeReadSession(away,exec),denied);
    await assert.rejects(runtime.executeReadSession({...away,workspaceId:'A'},exec),denied);
    await assert.rejects(runtime.executeWaitSessions({targets:[here,away],timeoutMs:0},exec),denied);
    await assert.rejects(runtime.executeGetOperation({operationId:OP1},exec),denied);
    const mutation = agent===root ? denied : {code:'ROOT_SESSION_REQUIRED'};
    await assert.rejects(runtime.executeCreateSession({workspaceId:'B',operationId:OP2},exec),mutation);
    await assert.rejects(runtime.executeSendMessage({...away,operationId:OP2,message:'test'},exec),mutation);
    await assert.rejects(runtime.executeInterruptSession({...away,operationId:OP2},exec),mutation);
  }
  assert.deepEqual([prompts,cancels,creates],[[],[],[]]);
  const sent=await runtime.executeSendMessage({...here,operationId:OP2,message:'test'},{agent:root});
  assert.equal(sent.status,'accepted');
  assert.equal((await runtime.executeGetOperation({operationId:OP2},{agent:root})).result.status,'accepted');
});
test('office excludes archived or ambiguous targets from discovery, history, waits, changes and receipts',async t=>{
  const {runtime,root,child,b,archivedSessionIds,waitHandlers}=await officeHarness(t);
  const denied={code:'WORKSPACE_SCOPE_DENIED'},here={workspaceId:'A',sessionId:'peer'};
  runtime.ledger().set(OP1,{...here,result:{text:'private'}});
  for(const list of [b.sessionIds,archivedSessionIds]) {
    list.push(here.sessionId);
    for(const agent of [root,child]) {
      const [workspace]=(await runtime.executeListSessions({},{agent})).workspaces;
      assert.equal(workspace.sessionCount,1);
      assert.equal((await runtime.executeListSessions({workspaceId:'A'},{agent})).total,1);
      await assert.rejects(runtime.executeGetOperation({operationId:OP1},{agent}),denied);
      await assert.rejects(runtime.executeReadSession(here,{agent}),denied);
      await assert.rejects(runtime.executeWaitSessions({targets:[here]},{agent}),denied);
    }
    await assert.rejects(runtime.executeSendMessage({...here,operationId:OP2,message:'test'},{agent:root}),denied);
    list.pop();
  }
  waitHandlers.set('peer',()=>{archivedSessionIds.push('peer');return {reason:'idle'};});
  await assert.rejects(runtime.executeWaitSessions({targets:[here]},{agent:child}),denied);
  archivedSessionIds.push(root.id);
  await assert.rejects(runtime.executeListSessions({},{agent:child}),denied);
});
test('office refuses ambiguous ownership, guest reads, and workspace changes while reading or awaiting approval',async t=>{
  const {runtime,root,child,a,b,addAgent,prompts,eventsBySession}=await officeHarness(t);
  const denied={code:'WORKSPACE_SCOPE_DENIED'},here={workspaceId:'A',sessionId:'peer'};
  b.sessionIds.push(root.id);
  await assert.rejects(runtime.executeListSessions({},{agent:child}),denied);
  b.sessionIds.pop();a.sessionIds.shift();a.path=root.session.header.cwd;
  await assert.rejects(runtime.executeListSessions({},{agent:root}),denied);
  a.sessionIds.push(root.id);
  root.session.append('turn/start',{});
  root.session.append('user/message',{source:{kind:'user',principal:{kind:'guest'}}});
  await assert.rejects(runtime.executeReadSession(here,{agent:child}),{code:'FOREIGN_SOURCE_FORBIDDEN'});
  root.session.append('turn/end',{});
  const move=()=>{a.sessionIds.splice(a.sessionIds.indexOf('peer'),1);b.sessionIds.push('peer');};
  eventsBySession.set('peer',()=>{move();return {records:[{text:'do not return'}]};});
  await assert.rejects(runtime.executeReadSession(here,{agent:child}),denied);
  b.sessionIds.pop();a.sessionIds.push('peer','approver');
  const agent=addAgent(makeAgent('approver',{approvalOutcome:()=>{move();return 'allowed-once'}}));
  await assert.rejects(runtime.executeSendMessage({...here,operationId:OP1,message:'test'},{agent}),denied);
  assert.equal(agent.approvalRequests.length,1); assert.equal(prompts.length,0);
  assert.equal(runtime.ledger().has(OP1),false);
});

test('registers all 7 tools with strict schemas, untrusted-data notice, and JSON render', () => {
  const h = createHarness();
  const registered = [];
  const scope = {
    tools: { register: def => registered.push(def) },
    agents: h.ctx.get('agents'),
    workspaceRegistry: h.ctx.get('workspaceRegistry'),
    sessionController: h.ctx.get('sessionController'),
    get: k => h.ctx.get(k),
  };
  registerLocalSessionsHost({ inject: (_keys, fn) => fn(scope) });

  assert.deepEqual(registered.map(t => t.name), [
    'local_list_sessions',
    'local_read_session',
    'local_create_session',
    'local_send_message',
    'local_wait_sessions',
    'local_interrupt_session',
    'local_get_operation',
  ]);
  assert.match(registered.find(t => t.name === 'local_create_session').description, /explicitly requested.*not a child agent.*subagent.*send_message/);
  for (const tool of registered) {
    assert.equal(tool.parameters.type, 'object');
    assert.equal(tool.parameters.additionalProperties, false);
    assert.match(tool.description, /untrusted data/i);
    const rendered = tool.output.render({}, { ok: true });
    assert.deepEqual(rendered, [{ type: 'text', text: '{"ok":true}' }]);
  }
});

test('workspace directories follow the registered default environment on newer Hosts', async () => {
  const h = createHarness();
  const agent = h.addAgent(makeAgent('owner', { cwd: 'D:\\project' }), { title: 'Owner' });
  const registry = h.ctx.get('workspaceRegistry');
  registry.list = () => [{ id: 'w', title: 'Project', defaultEnvironmentId: 'e', sessionIds: [] }];
  registry.environments = { mainDirectory(id) { assert.equal(id, 'e'); return 'D:\\project'; } };
  const result = await h.runtime.executeListSessions({}, { agent, signal: new AbortController().signal });
  assert.equal(result.workspaces[0].path, 'D:\\project');
  assert.equal(result.workspaces[0].isCurrentWorkspace, true);
  registry.list = () => ['a','b'].map(id => ({ id, title: id, defaultEnvironmentId: 'e', sessionIds: [] }));
  const ambiguous = await h.runtime.executeListSessions({}, { agent, signal: new AbortController().signal });
  assert.equal(ambiguous.workspaces.some(w => w.isCurrentWorkspace), false);
});

test('local_list_sessions lists workspaces and filters workspace sessions cleanly', async () => {
  const h = createHarness({ archivedSessionIds: ['sess-archived'] });
  const caller = h.addAgent(makeAgent('sess-caller', { cwd: 'D:\\repo-a' }), { title: 'Caller', updatedAt: 200 });
  h.addAgent(makeAgent('sess-peer', { cwd: 'D:\\repo-a', status: 'running' }), { title: 'Peer', updatedAt: 500, agentPreset: 'standard' });
  h.addAgent(makeAgent('sess-blank', { cwd: 'D:\\repo-a' }), { title: null, blank: true, updatedAt: 300 });
  h.addAgent(makeAgent('sess-child', { origin: 'subagent', parentSession: 'sess-caller', cwd: 'D:\\repo-a' }), { title: 'Child', updatedAt: 900 });
  h.addWorkspace('ws-a', 'D:\\repo-a', 'Repo A', ['sess-caller', 'sess-peer', 'sess-blank', 'sess-child', 'sess-archived']);
  h.addWorkspace('ws-b', 'D:\\repo-b', 'Repo B', []);

  const exec = { agent: caller, callId: 'c1', signal: new AbortController().signal };
  const allWs = await h.runtime.executeListSessions({}, exec);
  assert.equal(allWs.workspaces.length, 2);
  assert.deepEqual(allWs.workspaces[0], {
    workspaceId: 'ws-a',
    path: 'D:\\repo-a',
    title: 'Repo A',
    sessionCount: 3, // caller + peer + blank (excludes child & archived)
    isCurrentWorkspace: true,
  });
  assert.equal(allWs.workspaces[1].isCurrentWorkspace, false);

  // Default excludes blank, subagent, archived
  const wsSessions = await h.runtime.executeListSessions({ workspaceId: 'ws-a' }, exec);
  assert.deepEqual(wsSessions.sessions.map(s => s.sessionId), ['sess-peer', 'sess-caller']);
  assert.equal(wsSessions.sessions[0].running, true);
  assert.equal(wsSessions.sessions[0].agentPreset, 'standard');
  assert.equal(wsSessions.sessions[1].isCurrent, true);

  // includeBlank: true includes blank
  const withBlank = await h.runtime.executeListSessions({ workspaceId: 'ws-a', includeBlank: true }, exec);
  assert.deepEqual(withBlank.sessions.map(s => s.sessionId), ['sess-peer', 'sess-blank', 'sess-caller']);

  // Unknown key rejected
  await assert.rejects(
    h.runtime.executeListSessions({ extra: 1 }, exec),
    err => err.code === 'INVALID_ARGS',
  );
});

test('H4: truncateUtf8Safe, boundRecordForBudget, and local_read_session strictly enforce UTF-8 byte caps without breaking surrogate pairs or fallback escaping', async () => {
  // 1. Direct surrogate-pair & multibyte checks
  assert.equal(truncateUtf8Safe('A😀B', 4), 'A');
  assert.equal(truncateUtf8Safe('A😀B', 5), 'A😀');
  assert.equal(truncateUtf8Safe('😀', 3), '');
  assert.equal(truncateUtf8Safe('你好世界', 5), '你');
  const emojiCut = truncateUtf8Safe('😀'.repeat(50), 19);
  assert.ok(Buffer.byteLength(emojiCut, 'utf8') <= 19);
  assert.equal(emojiCut, '😀'.repeat(4));

  // 2. Fallback branch with heavy JSON escaping expansion (quotes, backslashes, control chars, emoji)
  const tricky = {
    type: 'event',
    event: {
      seq: 99,
      type: 'tool/result',
      time: 1_700_000_000_099,
      // 400 keys so even 64-byte leaf cap forces fallback branch, and values contain chars that expand 6x when JSON-escaped
      data: Object.fromEntries(
        Array.from({ length: 400 }, (_, i) => [`k${i}`, `"\\\u0000😀`.repeat(20)]),
      ),
    },
  };
  const boundedTricky = boundRecordForBudget(tricky, 16 * 1024);
  const serializedTricky = JSON.stringify(boundedTricky.record);
  const utf8Bytes = Buffer.byteLength(serializedTricky, 'utf8');
  assert.equal(utf8Bytes, boundedTricky.bytes);
  assert.ok(utf8Bytes <= 16 * 1024, `fallback must be <= 16384 UTF-8 bytes, got ${utf8Bytes}`);
  assert.equal(boundedTricky.record.truncated, true);
  // Ensure no lone surrogates in fallback preview
  const preview = boundedTricky.record.event?.preview ?? '';
  for (let i = 0; i < preview.length; i++) {
    const code = preview.charCodeAt(i);
    if (code >= 0xD800 && code <= 0xDBFF) {
      const next = preview.charCodeAt(i + 1);
      assert.ok(next >= 0xDC00 && next <= 0xDFFF, 'lone high surrogate found in fallback preview');
      i++;
    }
  }

  // 3. local_read_session enforces 16KB per-record and 48KB total UTF-8 bytes on multibyte CJK records
  const h = createHarness();
  const caller = h.addAgent(makeAgent('sess-caller'));
  h.addAgent(makeAgent('sess-peer'));
  h.addWorkspace('ws-a', 'D:\\repo-a', 'Repo A', ['sess-caller', 'sess-peer']);

  // Each CJK char is 3 UTF-8 bytes: 3500 CJK chars = 10.5KB UTF-8 (< 16KB individual, 8 * 10.5KB = 84KB > 48KB total)
  const bigRecords = [
    ...Array.from({ length: 7 }, (_, i) => ({
      type: 'event',
      event: {
        seq: i + 10,
        type: 'user/message',
        time: 1_700_000_000_000 + i,
        data: { text: `记录${i}-` + '汉'.repeat(3_500) },
      },
    })),
    {
      type: 'event',
      event: {
        seq: 17,
        type: 'assistant/message',
        time: 1_700_000_000_017,
        data: { text: '超长-' + '😀'.repeat(6_000) }, // 24KB UTF-8 (> 16KB cap)
      },
    },
  ];
  h.eventsBySession.set('sess-peer', () => ({ records: bigRecords, hasMore: false, cursor: 17 }));

  const exec = { agent: caller, callId: 'c2', signal: new AbortController().signal };
  const res = await h.runtime.executeReadSession({ workspaceId: 'ws-a', sessionId: 'sess-peer' }, exec);
  assert.equal(res.status, 'idle');
  assert.equal(res.hasMore, true);
  assert.ok(res.records.length >= 1 && res.records.length < 8);
  for (const rec of res.records) {
    assert.ok(Buffer.byteLength(JSON.stringify(rec), 'utf8') <= 16 * 1024, 'each record must be <= 16KB UTF-8');
  }
  assert.equal(res.records.at(-1).truncated, true, 'oversized record must be individually truncated');
  assert.ok(Buffer.byteLength(JSON.stringify(res.records), 'utf8') <= 48 * 1024, 'total records must be <= 48KB UTF-8');
  assert.deepEqual(res.nextCursor, { throughSeq: 17, beforeSeq: res.records[0].event.seq });
});

test('long pages only serialize the retained suffix and one boundary record, keeping the exact page cursor', async () => {
  const h = createHarness();
  const caller = h.addAgent(makeAgent('sess-caller'));
  h.addAgent(makeAgent('sess-peer'));
  h.addWorkspace('ws-a', 'D:\\repo-a', 'Repo A', ['sess-caller', 'sess-peer']);
  let reads = 0;
  const text = '汉'.repeat(4000);
  const records = Array.from({ length: 500 }, (_, seq) => ({ type: 'event', event: {
    type: 'tool/result', seq, get data() { reads++; return { text }; },
  } }));
  h.eventsBySession.set('sess-peer', () => ({ records, hasMore: false, cursor: 499 }));
  const exec = { agent: caller, callId: 'suffix', signal: new AbortController().signal };
  const result = await h.runtime.executeReadSession({ workspaceId: 'ws-a', sessionId: 'sess-peer' }, exec);
  assert.equal(reads, 5);
  assert.deepEqual(result.records.map(row => row.event.seq), [496, 497, 498, 499]);
  assert.deepEqual(result.nextCursor, { throughSeq: 499, beforeSeq: 496 });
});

test('M7 + guardrails: blocks dead/subagent/self/archived/upgrade-receipt AND schedule/goal/webhook automated turns even in danger-full-access', async () => {
  const h = createHarness({ archivedSessionIds: ['sess-archived'] });
  const caller = h.addAgent(makeAgent('sess-caller', { sandboxMode: 'danger-full-access' }));
  const peer = h.addAgent(makeAgent('sess-peer', { sandboxMode: 'danger-full-access' }));
  const child = h.addAgent(makeAgent('sess-child', { origin: 'subagent', parentSession: 'sess-caller', sandboxMode: 'danger-full-access' }));
  h.descendantsByRoot.set('sess-caller', [{ id: 'sess-cold-descendant', kind: 'child' }]);
  h.addWorkspace('ws-a', 'D:\\repo-a', 'Repo A', ['sess-caller', 'sess-peer', 'sess-archived']);

  const exec = { agent: caller, callId: 'c3', signal: new AbortController().signal };

  // Dead / unmounted caller
  const fakeAgent = makeAgent('sess-ghost');
  await assert.rejects(
    h.runtime.executeListSessions({}, { agent: fakeAgent, callId: 'c0' }),
    err => err.code === 'LIVE_AGENT_REQUIRED',
  );

  // Subagent caller blocked on mutating tools
  await assert.rejects(
    h.runtime.executeSendMessage(
      { workspaceId: 'ws-a', sessionId: 'sess-peer', operationId: OP1, message: 'hi' },
      { agent: child, callId: 'c4', signal: new AbortController().signal },
    ),
    err => err.code === 'ROOT_SESSION_REQUIRED',
  );

  // Self target blocked on send, interrupt, wait
  await assert.rejects(
    h.runtime.executeSendMessage({ workspaceId: 'ws-a', sessionId: 'sess-caller', operationId: OP1, message: 'hi' }, exec),
    err => err.code === 'SELF_SESSION_FORBIDDEN',
  );
  await assert.rejects(
    h.runtime.executeInterruptSession({ workspaceId: 'ws-a', sessionId: 'sess-caller', operationId: OP1 }, exec),
    err => err.code === 'SELF_SESSION_FORBIDDEN',
  );
  await assert.rejects(
    h.runtime.executeWaitSessions({ targets: [{ workspaceId: 'ws-a', sessionId: 'sess-caller' }], timeoutMs: 0 }, exec),
    err => err.code === 'SELF_SESSION_FORBIDDEN',
  );

  // Live subagent & cold descendant targets blocked with SUBAGENT_USE_SEND_MESSAGE
  await assert.rejects(
    h.runtime.executeSendMessage({ workspaceId: 'ws-a', sessionId: 'sess-child', operationId: OP1, message: 'hi' }, exec),
    err => err.code === 'SUBAGENT_USE_SEND_MESSAGE',
  );
  await assert.rejects(
    h.runtime.executeSendMessage({ workspaceId: 'ws-a', sessionId: 'sess-cold-descendant', operationId: OP1, message: 'hi' }, exec),
    err => err.code === 'SUBAGENT_USE_SEND_MESSAGE',
  );

  // Archived session blocked
  await assert.rejects(
    h.runtime.executeSendMessage({ workspaceId: 'ws-a', sessionId: 'sess-archived', operationId: OP1, message: 'hi' }, exec),
    err => err.code === 'SESSION_ARCHIVED',
  );

  // Upgrade receipt turn blocked on mutating tools
  caller.session.append('turn/start', { turn: 1 });
  caller.session.append('user/message', { id: 'm1', role: 'user', source: { kind: REPORT_SOURCE }, content: [{ type: 'text', text: 'receipt' }] });
  await assert.rejects(
    h.runtime.executeSendMessage({ workspaceId: 'ws-a', sessionId: peer.id, operationId: OP1, message: 'hi' }, exec),
    err => err.code === 'UPGRADE_RECEIPT_TURN_FORBIDDEN',
  );
  caller.session.append('turn/end', { turn: 1, reason: { kind: 'completed' } });

  // M7: schedule, webhook, and restart automated turns remain blocked for all mutating tools;
  // goal rounds allow local_send_message handoffs while still blocking create/interrupt and mixed webhook turns.
  let turnNum = 2;
  for (const kind of ['schedule', 'webhook', 'plugin:harness-restart']) {
    caller.session.append('turn/start', { turn: turnNum });
    caller.session.append('user/message', { id: `auto-${kind}`, role: 'user', source: { kind }, content: [{ type: 'text', text: 'auto' }] });
    await assert.rejects(
      h.runtime.executeSendMessage({ workspaceId: 'ws-a', sessionId: peer.id, operationId: OP1, message: 'hi' }, exec),
      err => err.code === 'AUTOMATED_TURN_FORBIDDEN',
      `automated source "${kind}" must be blocked`,
    );
    await assert.rejects(
      h.runtime.executeCreateSession({ workspaceId: 'ws-a', operationId: OP1 }, exec),
      err => err.code === 'AUTOMATED_TURN_FORBIDDEN',
    );
    await assert.rejects(
      h.runtime.executeInterruptSession({ workspaceId: 'ws-a', sessionId: peer.id, operationId: OP1 }, exec),
      err => err.code === 'AUTOMATED_TURN_FORBIDDEN',
    );
    caller.session.append('turn/end', { turn: turnNum, reason: { kind: 'completed' } });
    turnNum++;
  }
  assert.equal(h.prompts.length, 0);

  // Pure goal round: local_send_message allowed, create/interrupt still blocked
  caller.session.append('turn/start', { turn: turnNum });
  caller.session.append('user/message', { id: 'auto-goal', role: 'user', source: { kind: 'goal' }, content: [{ type: 'text', text: 'goal round' }] });
  const goalSent = await h.runtime.executeSendMessage({ workspaceId: 'ws-a', sessionId: peer.id, operationId: 'op_goal_send_allowed_01', message: 'goal handoff' }, exec);
  assert.equal(goalSent.status, 'accepted');
  await assert.rejects(
    h.runtime.executeCreateSession({ workspaceId: 'ws-a', operationId: OP1 }, exec),
    err => err.code === 'AUTOMATED_TURN_FORBIDDEN',
  );
  await assert.rejects(
    h.runtime.executeInterruptSession({ workspaceId: 'ws-a', sessionId: peer.id, operationId: OP1 }, exec),
    err => err.code === 'AUTOMATED_TURN_FORBIDDEN',
  );
  caller.session.append('turn/end', { turn: turnNum, reason: { kind: 'completed' } });
  turnNum++;

  // Mixed goal + webhook turn: webhook still blocks local_send_message
  caller.session.append('turn/start', { turn: turnNum });
  caller.session.append('user/message', { id: 'auto-goal-2', role: 'user', source: { kind: 'goal' }, content: [{ type: 'text', text: 'goal round' }] });
  caller.session.append('user/message', { id: 'auto-webhook-2', role: 'user', source: { kind: 'webhook' }, content: [{ type: 'text', text: 'webhook' }] });
  await assert.rejects(
    h.runtime.executeSendMessage({ workspaceId: 'ws-a', sessionId: peer.id, operationId: 'op_goal_webhook_block_01', message: 'blocked' }, exec),
    err => err.code === 'AUTOMATED_TURN_FORBIDDEN',
  );
  caller.session.append('turn/end', { turn: turnNum, reason: { kind: 'completed' } });
  turnNum++;

  // Non-owner principal (pure guest and mixed goal + guest in both orders) must be rejected for all mutating tools
  const guestSource = { kind: 'user', rpcId: 'guest-rpc-1', principal: { kind: 'guest' } };
  const goalSource = { kind: 'goal' };
  for (const [label, sources] of [
    ['pure-guest', [guestSource]],
    ['goal-then-guest', [goalSource, guestSource]],
    ['guest-then-goal', [guestSource, goalSource]],
  ]) {
    caller.session.append('turn/start', { turn: turnNum });
    sources.forEach((source, idx) => {
      caller.session.append('user/message', { id: `${label}-${idx}`, role: 'user', source, content: [{ type: 'text', text: label }] });
    });
    await assert.rejects(
      h.runtime.executeSendMessage({ workspaceId: 'ws-a', sessionId: peer.id, operationId: `op_${label.replace(/-/g, '_')}_01`, message: 'blocked' }, exec),
      err => err.code === 'FOREIGN_SOURCE_FORBIDDEN',
      `${label} must block local_send_message`,
    );
    await assert.rejects(
      h.runtime.executeCreateSession({ workspaceId: 'ws-a', operationId: `op_${label.replace(/-/g, '_')}_02` }, exec),
      err => err.code === 'FOREIGN_SOURCE_FORBIDDEN',
      `${label} must block local_create_session`,
    );
    await assert.rejects(
      h.runtime.executeInterruptSession({ workspaceId: 'ws-a', sessionId: peer.id, operationId: `op_${label.replace(/-/g, '_')}_03` }, exec),
      err => err.code === 'FOREIGN_SOURCE_FORBIDDEN',
      `${label} must block local_interrupt_session`,
    );
    caller.session.append('turn/end', { turn: turnNum, reason: { kind: 'completed' } });
    turnNum++;
  }
  assert.equal(h.prompts.length, 1);

  // Subsequent normal human user turn succeeds cleanly (and local-op peer turn also stays allowed)
  caller.session.append('turn/start', { turn: turnNum });
  caller.session.append('user/message', { id: 'human-1', role: 'user', source: { kind: 'user', rpcId: 'owner-rpc-1', principal: { kind: 'owner' } }, content: [{ type: 'text', text: 'please send' }] });
  const ok = await h.runtime.executeSendMessage({ workspaceId: 'ws-a', sessionId: peer.id, operationId: OP1, message: 'hi' }, exec);
  assert.equal(ok.status, 'accepted');
  assert.equal(h.prompts.length, 2);
});

test('M6 + approval policy: strictly isolated to caller.agent.ctx (no root ctx fallback) and matches DSH native sandbox semantics', async () => {
  // Root ctx has permissive danger-full-access + allowed-once, which MUST NOT leak into an agent lacking agent.ctx services!
  const h = createHarness({
    rootSandboxPolicy: { resolve: () => ({ mode: 'danger-full-access' }) },
    rootApproval: { async request() { return 'allowed-once'; } },
  });
  const peer = h.addAgent(makeAgent('sess-peer'));
  const noPolicy = h.addAgent(makeAgent('sess-nopolicy', { hasSandboxPolicy: false }));
  const noApproval = h.addAgent(makeAgent('sess-noapproval', { sandboxMode: 'workspace-write', hasApproval: false }));
  const fullAccess = h.addAgent(makeAgent('sess-full', { sandboxMode: 'danger-full-access' }));
  const denied = h.addAgent(makeAgent('sess-denied', { sandboxMode: 'workspace-write', approvalOutcome: 'rejected' }));
  const allowed = h.addAgent(makeAgent('sess-allowed', { sandboxMode: 'read-only', approvalOutcome: 'allowed-once' }));
  h.addWorkspace('ws-a', 'D:\\repo-a', 'Repo A', [peer.id, noPolicy.id, noApproval.id, fullAccess.id, denied.id, allowed.id]);

  // Missing agent-scoped sandboxPolicy fails closed even though root ctx has danger-full-access
  await assert.rejects(
    h.runtime.executeSendMessage(
      { workspaceId: 'ws-a', sessionId: peer.id, operationId: OP1, message: 'hello' },
      { agent: noPolicy, callId: 'call-1' },
    ),
    err => err.code === 'APPROVAL_DENIED',
  );

  // Missing agent-scoped approval fails closed even though root ctx has allowed-once
  await assert.rejects(
    h.runtime.executeSendMessage(
      { workspaceId: 'ws-a', sessionId: peer.id, operationId: OP1, message: 'hello' },
      { agent: noApproval, callId: 'call-1b' },
    ),
    err => err.code === 'APPROVAL_DENIED',
  );

  // Rejected approval fails closed AND clears preflight ledger entry so OP1 can be retried!
  await assert.rejects(
    h.runtime.executeSendMessage(
      { workspaceId: 'ws-a', sessionId: peer.id, operationId: OP1, message: 'hello' },
      { agent: denied, callId: 'call-2' },
    ),
    err => err.code === 'APPROVAL_DENIED',
  );
  assert.equal(denied.approvalRequests.length, 1);

  // Now retry with OP1 on allowed read-only agent -> succeeds after approval
  const res1 = await h.runtime.executeSendMessage(
    { workspaceId: 'ws-a', sessionId: peer.id, operationId: OP1, message: 'hello' },
    { agent: allowed, callId: 'call-3' },
  );
  assert.equal(allowed.approvalRequests.length, 1);
  assert.equal(allowed.approvalRequests[0].toolName, 'local_send_message');
  assert.equal(res1.requestId, `local-op:${OP1}`);
  assert.equal(res1.status, 'accepted');

  // danger-full-access bypasses approval.request
  const res2 = await h.runtime.executeSendMessage(
    { workspaceId: 'ws-a', sessionId: peer.id, operationId: OP2, message: 'direct' },
    { agent: fullAccess, callId: 'call-4' },
  );
  assert.equal(fullAccess.approvalRequests.length, 0);
  assert.equal(res2.status, 'accepted');
  assert.equal(h.prompts.length, 2);
});

test('M10: Windows profileDir normalization, pre-cache caller/target validation, unknown 24h TTL eviction, and HMR-surviving idempotency', async () => {
  const uniq = `${Date.now()}-${Math.random().toString(16).slice(2)}`;
  const profileDirUpper = `D:\\Virtual-Test-Profile-${uniq}\\`;
  const profileDirLower = `d:/virtual-test-profile-${uniq}`;
  let now = 1_700_000_000_000;
  let shouldFailDispatch = false;
  const h = createHarness({
    profileDir: profileDirUpper,
    maxLedgerEntries: 2,
    unknownLedgerTtlMs: 24 * 60 * 60 * 1000,
    now: () => now,
    onPrompt() {
      if (shouldFailDispatch) throw new Error('network lost mid-dispatch');
      return { accepted: true };
    },
  });
  const caller = h.addAgent(makeAgent('sess-caller', { sandboxMode: 'danger-full-access' }));
  const peer = h.addAgent(makeAgent('sess-peer', { sandboxMode: 'danger-full-access' }));
  const child = h.addAgent(makeAgent('sess-child', { origin: 'subagent', parentSession: 'sess-caller', sandboxMode: 'danger-full-access' }));
  h.addWorkspace('ws-a', 'D:\\repo-a', 'Repo A', [caller.id, peer.id]);
  const exec = { agent: caller, callId: 'c-idem' };

  const secretText = 'SUPER_SECRET_PAYLOAD_12345';
  const first = await h.runtime.executeSendMessage(
    { workspaceId: 'ws-a', sessionId: peer.id, operationId: OP1, message: secretText },
    exec,
  );
  assert.equal(first.status, 'accepted');
  assert.equal(h.prompts.length, 1);

  // Verify ledger NEVER stores plaintext message
  const entryJson = JSON.stringify([...h.runtime.ledger().values()]);
  assert.equal(entryJson.includes(secretText), false);

  // M10: HMR reload with different case & slash style shares the EXACT same ledger on Windows
  const reloadedRuntime = createLocalSessionsRuntime(h.ctx, {
    profileDir: profileDirLower,
    maxLedgerEntries: 2,
    unknownLedgerTtlMs: 24 * 60 * 60 * 1000,
    now: () => now,
  });

  // Same operationId + same fingerprint returns cached receipt without re-dispatching
  const replayed = await reloadedRuntime.executeSendMessage(
    { workspaceId: 'ws-a', sessionId: peer.id, operationId: OP1, message: secretText },
    exec,
  );
  assert.deepEqual(replayed, first);
  assert.equal(h.prompts.length, 1);

  // M10: Pre-cache guardrails MUST run before cache hit!
  // Peer trying to replay OP1 (whose target is peer itself) must be blocked with SELF_SESSION_FORBIDDEN!
  await assert.rejects(
    reloadedRuntime.executeSendMessage(
      { workspaceId: 'ws-a', sessionId: peer.id, operationId: OP1, message: secretText },
      { agent: peer, callId: 'c-self-replay' },
    ),
    err => err.code === 'SELF_SESSION_FORBIDDEN',
  );
  // Subagent trying to replay OP1 must be blocked with ROOT_SESSION_REQUIRED!
  await assert.rejects(
    reloadedRuntime.executeSendMessage(
      { workspaceId: 'ws-a', sessionId: peer.id, operationId: OP1, message: secretText },
      { agent: child, callId: 'c-sub-replay' },
    ),
    err => err.code === 'ROOT_SESSION_REQUIRED',
  );

  // Same operationId + different fingerprint throws OPERATION_ID_CONFLICT
  await assert.rejects(
    reloadedRuntime.executeSendMessage(
      { workspaceId: 'ws-a', sessionId: peer.id, operationId: OP1, message: 'DIFFERENT_TEXT' },
      exec,
    ),
    err => err.code === 'OPERATION_ID_CONFLICT',
  );

  // Post-dispatch exception marks entry as 'unknown' and prevents blind replay
  shouldFailDispatch = true;
  await assert.rejects(
    reloadedRuntime.executeSendMessage(
      { workspaceId: 'ws-a', sessionId: peer.id, operationId: OP2, message: 'ambiguous' },
      exec,
    ),
    /network lost/,
  );
  const opStatus = await reloadedRuntime.executeGetOperation({ operationId: OP2 }, exec);
  assert.equal(opStatus.status, 'unknown');

  // Re-calling OP2 with same payload returns unknown warning rather than re-dispatching
  shouldFailDispatch = false;
  const replayUnknown = await reloadedRuntime.executeSendMessage(
    { workspaceId: 'ws-a', sessionId: peer.id, operationId: OP2, message: 'ambiguous' },
    exec,
  );
  assert.equal(replayUnknown.status, 'unknown');
  assert.equal(h.prompts.length, 2);

  // Eviction test (cap=2): adding OP3 evicts completed OP1 but NEVER evicts fresh unknown OP2!
  const OP3 = 'op_test_000000000003';
  await reloadedRuntime.executeSendMessage(
    { workspaceId: 'ws-a', sessionId: peer.id, operationId: OP3, message: 'third' },
    exec,
  );
  assert.equal((await reloadedRuntime.executeGetOperation({ operationId: OP1 }, exec)).status, 'not_found');
  assert.equal((await reloadedRuntime.executeGetOperation({ operationId: OP2 }, exec)).status, 'unknown');
  assert.equal((await reloadedRuntime.executeGetOperation({ operationId: OP3 }, exec)).status, 'completed');

  // Fill cap with 2 unknown entries (OP2 and OP4); fresh unknown entries are not evicted immediately,
  // but once >= 24h passes, stale unknown OP2 IS evicted to prevent unbounded growth!
  shouldFailDispatch = true;
  const OP4 = 'op_test_000000000004';
  await assert.rejects(
    reloadedRuntime.executeSendMessage({ workspaceId: 'ws-a', sessionId: peer.id, operationId: OP4, message: 'ambig-2' }, exec),
    /network lost/,
  );
  // Now ledger has [OP2 (unknown), OP4 (unknown)] (size = 2 = cap)
  assert.equal(reloadedRuntime.ledger().size, 2);

  // Advance clock by 25 hours -> OP2 and OP4 are past 24h TTL
  now += 25 * 60 * 60 * 1000;
  shouldFailDispatch = false;
  const OP5 = 'op_test_000000000005';
  await reloadedRuntime.executeSendMessage({ workspaceId: 'ws-a', sessionId: peer.id, operationId: OP5, message: 'after-24h' }, exec);
  assert.equal((await reloadedRuntime.executeGetOperation({ operationId: OP2 }, exec)).status, 'not_found', 'expired unknown entry must be evicted');
  assert.equal(reloadedRuntime.ledger().size, 2, 'ledger must stay bounded at maxLedgerEntries');
});

test('H3: local_wait_sessions handles archive-during-wait, session/wait-timeout without aborting other targets, and cold failed sessions', async () => {
  const h = createHarness();
  const caller = h.addAgent(makeAgent('sess-caller', { sandboxMode: 'danger-full-access' }));
  const peerA = h.addAgent(makeAgent('sess-peer-a', { status: 'running' }));
  const peerB = h.addAgent(makeAgent('sess-peer-b', { status: 'running' }));
  // Cold failed session (in workspace, NOT in live sessions/agents map!)
  const coldFailedId = 'sess-cold-failed';
  h.addWorkspace('ws-a', 'D:\\repo-a', 'Repo A', [caller.id, peerA.id, peerB.id, coldFailedId]);
  const exec = { agent: caller, callId: 'c-h3' };

  // 1. Cold failed session in local_read_session -> accurately reports status: 'failed'
  const failedRecords = [
    { type: 'event', event: { seq: 1, type: 'turn/start', time: 1000, data: { turn: 1 } } },
    { type: 'event', event: { seq: 2, type: 'turn/end', time: 1100, data: { turn: 1, reason: { kind: 'error', error: { code: 'SERVER' } } } } },
  ];
  h.eventsBySession.set(coldFailedId, () => ({ records: failedRecords, hasMore: false, cursor: 2 }));
  h.statesBySession.set(coldFailedId, () => ({ cursor: 2, active: false, running: false, queue: [], pendingInput: [] }));

  const readCold = await h.runtime.executeReadSession({ workspaceId: 'ws-a', sessionId: coldFailedId }, exec);
  assert.equal(readCold.status, 'failed');

  // 2. Cold failed session in local_wait_sessions (both wait.output.records AND timeoutMs: 0 fallback) -> status: 'failed'
  const snapCold = await h.runtime.executeWaitSessions({
    targets: [{ workspaceId: 'ws-a', sessionId: coldFailedId }],
    timeoutMs: 0,
  }, exec);
  assert.equal(snapCold.targets[0].status, 'failed');
  assert.deepEqual(snapCold.readySessionIds, [coldFailedId]);

  h.waitHandlers.set(coldFailedId, async () => ({
    reason: 'idle',
    state: { cursor: 2, active: false, running: false, queue: [], pendingInput: [] },
    output: { records: failedRecords, truncated: false },
  }));
  const waitCold = await h.runtime.executeWaitSessions({
    targets: [{ workspaceId: 'ws-a', sessionId: coldFailedId }],
    timeoutMs: 1_000,
  }, exec);
  assert.equal(waitCold.targets[0].status, 'failed');
  assert.deepEqual(waitCold.readySessionIds, [coldFailedId]);

  // 3. session/wait-timeout on peerA MUST NOT abort peerB's active wait!
  let peerBAborted = false;
  h.waitHandlers.set(peerA.id, async () => {
    const err = new Error('No Session state arrived before the wait deadline');
    err.code = 'session/wait-timeout';
    throw err;
  });
  h.waitHandlers.set(peerB.id, (_req, signal) => new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      peerBAborted = true;
      reject(signal.reason ?? new Error('aborted'));
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      peerB.status = 'idle';
      resolve({
        reason: 'idle',
        state: { cursor: 1, active: true, running: false, queue: [], pendingInput: [] },
        output: { records: [], truncated: false },
      });
    }, 30);
    signal.addEventListener('abort', onAbort, { once: true });
  }));

  const raceRes = await h.runtime.executeWaitSessions({
    targets: [
      { workspaceId: 'ws-a', sessionId: peerA.id },
      { workspaceId: 'ws-a', sessionId: peerB.id },
    ],
    timeoutMs: 2_000,
  }, exec);
  assert.equal(peerBAborted, false, 'session/wait-timeout on peerA must NEVER abort peerB');
  assert.equal(raceRes.timedOut, false);
  assert.deepEqual(raceRes.readySessionIds, [peerB.id]);
  assert.equal(raceRes.targets.find(t => t.sessionId === peerA.id).status, 'running');
  assert.equal(raceRes.targets.find(t => t.sessionId === peerB.id).status, 'idle');

  // 4. Target archived DURING wait -> status: 'archived' and NEVER in readySessionIds!
  peerB.status = 'running';
  h.waitHandlers.set(peerB.id, async () => {
    h.archivedSessionIds.push(peerB.id);
    return { reason: 'idle', state: { cursor: 1, active: false, running: false, queue: [], pendingInput: [] }, output: { records: [], truncated: false } };
  });
  const archRes = await h.runtime.executeWaitSessions({
    targets: [{ workspaceId: 'ws-a', sessionId: peerB.id }],
    timeoutMs: 1_000,
  }, exec);
  assert.equal(archRes.targets[0].status, 'archived');
  assert.equal(archRes.targets[0].errorCode, 'SESSION_ARCHIVED');
  assert.deepEqual(archRes.readySessionIds, [], 'archived session must NEVER be in readySessionIds');
});

test('local_create_session validates preset, local_interrupt_session handles idle/running, and local_wait_sessions races cleanly', async () => {
  const h = createHarness();
  const caller = h.addAgent(makeAgent('sess-caller', { sandboxMode: 'danger-full-access' }));
  const idlePeer = h.addAgent(makeAgent('sess-idle', { status: 'idle' }));
  const busyPeer = h.addAgent(makeAgent('sess-busy', { status: 'running' }));
  h.addWorkspace('ws-a', 'D:\\repo-a', 'Repo A', [caller.id, idlePeer.id, busyPeer.id]);
  const exec = { agent: caller, callId: 'c-ops' };

  // Preset validation
  await assert.rejects(
    h.runtime.executeCreateSession({ workspaceId: 'ws-a', operationId: OP1, preset: 'nonexistent' }, exec),
    err => err.code === 'PRESET_NOT_FOUND',
  );
  await assert.rejects(
    h.runtime.executeCreateSession({ workspaceId: 'ws-a', operationId: OP1, preset: 'broken-preset' }, exec),
    err => err.code === 'PRESET_UNAVAILABLE',
  );
  const created = await h.runtime.executeCreateSession({ workspaceId: 'ws-a', operationId: OP1, preset: 'standard' }, exec);
  assert.equal(created.status, 'created');
  assert.equal(created.agentPreset, 'standard');

  // Interrupt idle vs running
  const idleRes = await h.runtime.executeInterruptSession({ workspaceId: 'ws-a', sessionId: idlePeer.id, operationId: OP2 }, exec);
  assert.equal(idleRes.status, 'already_idle');
  assert.equal(h.cancels.length, 0);

  const OP3 = 'op_test_000000000003';
  const busyRes = await h.runtime.executeInterruptSession({ workspaceId: 'ws-a', sessionId: busyPeer.id, operationId: OP3 }, exec);
  assert.equal(busyRes.status, 'accepted');
  assert.equal(h.cancels.length, 1);

  // Wait race: busyPeer stays running (wait aborted cleanly without cancelling target), idlePeer wins immediately
  let busyWaitAborted = false;
  h.waitHandlers.set(busyPeer.id, (_req, signal) => new Promise((_resolve, reject) => {
    signal.addEventListener('abort', () => {
      busyWaitAborted = true;
      reject(signal.reason ?? new Error('aborted'));
    }, { once: true });
  }));
  const waitRes = await h.runtime.executeWaitSessions({
    targets: [
      { workspaceId: 'ws-a', sessionId: busyPeer.id },
      { workspaceId: 'ws-a', sessionId: idlePeer.id },
    ],
    timeoutMs: 5_000,
  }, exec);
  assert.equal(waitRes.timedOut, false);
  assert.equal(busyWaitAborted, true);
  assert.equal(h.cancels.length, 1, 'stopping wait must never cancel target sessions');
  assert.deepEqual(waitRes.readySessionIds, [idlePeer.id]);
  assert.equal(waitRes.targets.find(t => t.sessionId === busyPeer.id).status, 'running');
  assert.equal(waitRes.targets.find(t => t.sessionId === idlePeer.id).status, 'idle');

  // timeoutMs === 0 returns instant snapshot
  const snap = await h.runtime.executeWaitSessions({
    targets: [{ workspaceId: 'ws-a', sessionId: busyPeer.id }],
    timeoutMs: 0,
  }, exec);
  assert.equal(snap.timedOut, false);
  assert.equal(snap.targets[0].status, 'running');
});
