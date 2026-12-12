import assert from 'node:assert/strict';
import test from 'node:test';
import {
  DIAGNOSTIC_MARKER,
  HARD_FAILURE_CODES,
  SUBAGENT_DIAGNOSTICS_KEY,
  classifyProviderHealth,
  createSubagentDiagnosticsRuntime,
  getProviderHealthRecord,
  isProviderHardFailing,
  recordProviderFailure,
  recordProviderSuccess,
  registerSubagentDiagnosticsHost,
  sanitizeDiagnosticMessage,
} from '../subagent-diagnostics-host.js';

function createFakeCtx({ providers = [], modelsByProvider = {}, observeSession, stat, sessions } = {}) {
  const listeners = new Map();
  const registeredTools = [];
  const cleanups = [];
  const root = {};
  const llm = {
    listProviders: () => providers,
    async listModels(providerId) {
      const entry = modelsByProvider[providerId];
      if (typeof entry === 'function') return entry();
      return entry ?? [];
    },
  };
  const sessionQuery = observeSession ? { observeSession } : undefined;
  const sessionPersistence = stat ? { stat } : undefined;
  const ctx = {
    root,
    llm,
    tools: { register: def => registeredTools.push(def) },
    get(key) {
      if (key === 'llm') return llm;
      if (key === 'tools') return ctx.tools;
      if (key === 'sessionQuery') return sessionQuery;
      if (key === 'sessionPersistence') return sessionPersistence;
      if (key === 'sessions') return sessions;
      return undefined;
    },
    inject(keys, fn) {
      if (keys.every(k => ctx.get(k) !== undefined)) fn(ctx);
    },
    effect(fn) {
      const dispose = fn();
      if (typeof dispose === 'function') cleanups.push(dispose);
      return dispose;
    },
    dispose() {
      while (cleanups.length) cleanups.pop()();
      listeners.clear();
    },
    on(event, fn) {
      const list = listeners.get(event) ?? [];
      list.push(fn);
      listeners.set(event, list);
      return () => {
        const idx = list.indexOf(fn);
        if (idx >= 0) list.splice(idx, 1);
      };
    },
    emit(event, ...args) {
      for (const fn of listeners.get(event) ?? []) fn(...args);
    },
    async waterfall(event, payload, fallback) {
      const list = listeners.get(event) ?? [];
      const dispatch = idx => idx < list.length ? list[idx](payload, () => dispatch(idx + 1)) : fallback();
      return dispatch(0);
    },
    registeredTools,
  };
  return ctx;
}

test('pool diagnostics never echo a subscription identity, even from earlier host records', () => {
  const raw = 'pool "public-model" exhausted: every member is cooling down; codex/["test-tenant","user","private-member"]/public-model (SERVER) recovers in 5m03s';
  const result = sanitizeDiagnosticMessage(raw);
  assert.doesNotMatch(result, /test-tenant|private-member/);
  assert.match(result, /public-model .*\(SERVER\) recovers in 5m03s/);
  assert.doesNotMatch(sanitizeDiagnosticMessage('last claude/["tenant-id","user","private-name"]/* (RATE_LIMIT)'), /tenant-id|private-name/);
});

test('pre-upgrade cache rows cannot leak subscription keys through any read surface', async () => {
  const ctx = createFakeCtx({ providers: [{ id: 'codex' }] });
  const prior = createSubagentDiagnosticsRuntime(ctx);
  const data = { at: Date.now(), model: 'public-model', code: 'SERVER', message: 'pool exhausted: last codex/fixture-private@example.invalid/public-model (SERVER); claude/fixture-private/*; grok/["fixture-private","user","name"]/x' };
  prior.failureStore.set('child', data);
  prior.routeHealthStore.set('codex', { lastFailure: data });
  registerSubagentDiagnosticsHost(ctx);
  const shared = ctx.root[SUBAGENT_DIAGNOSTICS_KEY];
  const fresh = createSubagentDiagnosticsRuntime(ctx);
  for (const snapshot of [shared.getFailure('child'), shared.formatDiagnostic('child'), await shared.resolveDiagnostic('child'), await fresh.listModelRouteHealth({})]) {
    assert.match(JSON.stringify(snapshot), /public-model/);
    assert.doesNotMatch(JSON.stringify(snapshot), /fixture-private/);
  }
});

test('HMR rejects pool identity fragments even when truncated in a previous release', async () => {
  for (const member of ['claude/private-account@example.invalid/model', 'grok/["private-account","user","name"]/model']) {
    const ctx = createFakeCtx({ providers: [{ id: 'pool' }] });
    const old = createSubagentDiagnosticsRuntime(ctx);
    const raw = 'pool exhausted: '.padEnd(376, 'x') + ' ' + member;
    const message = raw.slice(0, 399) + '…';
    assert.match(message, /private-/);
    const prior = { provider: 'pool', model: 'public-model', at: Date.now(), code: 'SERVER', status: 503, message };
    old.failureStore.set('truncated', prior);
    old.routeHealthStore.set('pool', { lastFailure: prior });
    registerSubagentDiagnosticsHost(ctx);
    const handle = ctx.root[SUBAGENT_DIAGNOSTICS_KEY];
    for (const result of [handle.getFailure('truncated'), handle.formatDiagnostic('truncated'),
      await handle.resolveDiagnostic('truncated'), await createSubagentDiagnosticsRuntime(ctx).listModelRouteHealth({})]) {
      assert.match(JSON.stringify(result), /public-model/);
      assert.doesNotMatch(JSON.stringify(result), /private-/);
    }
  }
});

test('M8: sanitizeDiagnosticMessage redacts cookies before line-join, URL creds, bare Auth, key prefixes, and preserves surrogate pairs', () => {
  const raw = [
    'Cookie: session_id=supersecret; sid=abc123',
    'Set-Cookie: auth=topsecret_cookie; HttpOnly',
    'Upstream failed at https://alice:s3cr3tPass@api.example.com/v1 Authorization: bare_secret_xyz',
    'Keys: github_pat_11ABCDEF12345678 AKIAIOSFODNN7EXAMPLE glpat-abc123456789 passwd=p1 pwd=p2 private_key=pk123 credential=cred999 eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3OCJ9.sig12345678',
    '    at Adapter.stream (file:///C:/secret/path.js:42:10)',
  ].join('\n');

  const clean = sanitizeDiagnosticMessage(raw, 1000);
  // Line after Cookie/Set-Cookie MUST NOT be swallowed!
  assert.ok(clean.includes('Upstream failed at https://[REDACTED]@api.example.com/v1'));
  assert.ok(clean.includes('Authorization: [REDACTED]'));
  assert.equal(clean.includes('supersecret'), false);
  assert.equal(clean.includes('topsecret_cookie'), false);
  assert.equal(clean.includes('s3cr3tPass'), false);
  assert.equal(clean.includes('bare_secret_xyz'), false);
  assert.equal(clean.includes('github_pat_11ABCDEF12345678'), false);
  assert.equal(clean.includes('AKIAIOSFODNN7EXAMPLE'), false);
  assert.equal(clean.includes('glpat-abc123456789'), false);
  assert.equal(clean.includes('p1'), false);
  assert.equal(clean.includes('p2'), false);
  assert.equal(clean.includes('pk123'), false);
  assert.equal(clean.includes('cred999'), false);
  assert.equal(clean.includes('eyJhbGci'), false);
  assert.equal(clean.includes('Adapter.stream'), false);

  // Surrogate pair boundary check: 'a'.repeat(9) + '😀' (length 11), cap to 11? No, cap to 11 fits; cap to 11 with extra chars
  const emojiText = 'a'.repeat(9) + '😀' + 'b'.repeat(20);
  // maxChars = 11 -> cut = 10 lands right between high surrogate (index 9) and low surrogate (index 10)
  const truncated = sanitizeDiagnosticMessage(emojiText, 11);
  assert.ok(truncated.length <= 11);
  assert.ok(truncated.endsWith('…'));
  const beforeEllipsis = truncated.charCodeAt(truncated.length - 2);
  assert.equal(beforeEllipsis >= 0xD800 && beforeEllipsis <= 0xDBFF, false, 'must never leave a lone high surrogate');

  const veryLong = 'Quota exhausted: ' + 'z'.repeat(1_000);
  const bounded = sanitizeDiagnosticMessage(veryLong);
  assert.ok(bounded.length <= 400);
  assert.ok(bounded.endsWith('…'));
});

test('B1: Antigravity parent preserves exact M0 reference untouched while exposing closure-bound Symbol handle with clean unload', async () => {
  const ctx = createFakeCtx();
  registerSubagentDiagnosticsHost(ctx);

  // Root Symbol handle exists with version: 1 and destructurable closure methods (no `this`)
  const handle = ctx.root[SUBAGENT_DIAGNOSTICS_KEY];
  assert.ok(handle);
  assert.equal(handle.version, 1);
  assert.equal(Object.isFrozen(handle), true);
  const { getFailure, formatDiagnostic, resolveDiagnostic } = handle;

  // Record a child failure
  ctx.emit('agent/error', {
    agent: {
      id: 'child-agy-1',
      session: { id: 'child-agy-1' },
      model: { current: () => ({ provider: 'codex', model: 'gpt-6.2-sol' }) },
    },
    turn: 1,
    step: 1,
    error: {
      name: 'LlmError',
      failure: {
        code: 'ACCOUNT_QUOTA_EXCEEDED',
        status: 429,
        retryAfterMs: 30_000,
        message: 'Quota exceeded Bearer secret_tok_99999999',
      },
    },
  });

  // Destructured calls work without `this`
  const failure = getFailure('child-agy-1');
  assert.equal(failure.provider, 'codex');
  assert.equal(failure.model, 'gpt-6.2-sol');
  assert.equal(failure.code, 'ACCOUNT_QUOTA_EXCEEDED');
  const formatted = formatDiagnostic('child-agy-1');
  assert.ok(formatted.startsWith(DIAGNOSTIC_MARKER));
  assert.equal(formatted.includes('secret_tok_99999999'), false);
  const resolved = await resolveDiagnostic('child-agy-1');
  assert.equal(resolved, formatted);

  const originalMsg = Object.freeze({
    id: 'notice-agy',
    role: 'user',
    source: Object.freeze({
      kind: 'subagent-settled',
      form: 'notice',
      summary: 'Background subagent worker failed before it finished.',
      stopReason: 'error',
      senderSessionId: 'child-agy-1',
    }),
    content: Object.freeze([Object.freeze({ type: 'text', text: 'Background subagent worker failed before it finished.' })]),
  });
  const baseDecision = Object.freeze({ kind: 'enter', messages: Object.freeze([originalMsg]) });

  // Antigravity parent MUST pass through exact decision and M0 reference untouched!
  const agyPayload = {
    agent: { model: { current: () => ({ provider: 'antigravity', model: 'gemini-4-neon' }) } },
    signal: new AbortController().signal,
  };
  const agyResult = await ctx.waterfall('agent/pre-step', agyPayload, async () => baseDecision);
  assert.equal(agyResult, baseDecision, 'Antigravity parent decision reference must be untouched');
  assert.equal(agyResult.messages[0], originalMsg, 'Antigravity parent M0 object reference must be untouched');
  assert.equal(originalMsg.content.length, 1);

  // Non-Antigravity parent immutably clones and appends [Subagent error details] idempotently
  const codexPayload = {
    agent: { model: { current: () => ({ provider: 'codex', model: 'gpt-6.2-sol' }) } },
    signal: new AbortController().signal,
  };
  const enriched = await ctx.waterfall('agent/pre-step', codexPayload, async () => baseDecision);
  assert.notEqual(enriched, baseDecision);
  assert.equal(originalMsg.content.length, 1);
  assert.ok(enriched.messages[0].content[1].text.startsWith(DIAGNOSTIC_MARKER));
  assert.ok(enriched.messages[0].content[1].text.includes('provider=codex'));
  assert.ok(enriched.messages[0].content[1].text.includes('model=gpt-6.2-sol'));

  const secondPass = await ctx.waterfall('agent/pre-step', codexPayload, async () => enriched);
  assert.equal(secondPass, enriched, 'second pass must be idempotent');

  // Unload cleans up root Symbol handle; never clobbers a newer generation's handle
  const newGenCtx = { ...ctx, root: ctx.root, effect: () => {}, on: () => {}, inject: () => {} };
  registerSubagentDiagnosticsHost(newGenCtx);
  const newHandle = ctx.root[SUBAGENT_DIAGNOSTICS_KEY];
  assert.notEqual(newHandle, handle);
  ctx.dispose();
  assert.equal(ctx.root[SUBAGENT_DIAGNOSTICS_KEY], newHandle, 'old generation cleanup must not delete newer handle');

  // Direct cleanup of single generation deletes the handle
  const ctx2 = createFakeCtx();
  registerSubagentDiagnosticsHost(ctx2);
  assert.ok(ctx2.root[SUBAGENT_DIAGNOSTICS_KEY]);
  ctx2.dispose();
  assert.equal(ctx2.root[SUBAGENT_DIAGNOSTICS_KEY], undefined);
});

test('H2: non-LLM errors never penalize Provider, retries deduplicate consecutiveFailures, and HARD_FAILURE_CODES is strictly 4 codes', () => {
  let now = 1_700_000_000_000;
  const ctx = createFakeCtx();
  registerSubagentDiagnosticsHost(ctx, { now: () => now });

  assert.deepEqual(
    new Set(HARD_FAILURE_CODES),
    new Set(['ACCOUNT_SIGN_IN_REQUIRED', 'ACCOUNT_TOKEN_INVALID', 'ACCOUNT_QUOTA_EXCEEDED', 'AGY_LOGIN_REQUIRED']),
  );

  const agent = {
    id: 'sess-h2',
    session: { id: 'sess-h2' },
    model: { current: () => ({ provider: 'codex', model: 'gpt-6.2-sol' }) },
  };

  // 1. Tool / MCP 401 AUTH error in agent/error + turn/end MUST NOT penalize provider health
  ctx.emit('agent/error', {
    agent,
    turn: 1,
    step: 1,
    error: Object.assign(new Error('MCP server returned 401'), { name: 'McpError', code: 'AUTH', status: 401 }),
  });
  ctx.emit('session/event', { id: 'sess-h2' }, {
    type: 'turn/end',
    data: { turn: 1, reason: { kind: 'error', error: { code: 'AUTH', status: 401, message: 'MCP 401' } } },
  });
  assert.equal(getProviderHealthRecord(ctx, 'codex'), undefined, 'non-LLM error must not create provider failure');

  // Direct turn/end with generic AUTH (no LLM failure shape) also does not penalize provider
  ctx.emit('session/event', { id: 'sess-tool-only' }, {
    type: 'request/context',
    data: { provider: 'codex', model: 'gpt-6.2-sol' },
  });
  ctx.emit('session/event', { id: 'sess-tool-only' }, {
    type: 'turn/end',
    data: { turn: 1, reason: { kind: 'error', error: { code: 'AUTH', status: 401, message: 'tool auth fail' } } },
  });
  assert.equal(getProviderHealthRecord(ctx, 'codex'), undefined);

  // 2. Real LLM failure with retries: request-error (x2) + agent/error + turn/end for same (session, turn, step, code) counts ONCE!
  const llmErr = {
    name: 'LlmError',
    failure: { code: 'SERVER', status: 503, message: 'upstream 503' },
  };
  ctx.emit('agent/request-error', { agent, turn: 2, step: 1, provider: 'codex', failure: llmErr.failure }, () => {});
  ctx.emit('agent/request-error', { agent, turn: 2, step: 1, provider: 'codex', failure: llmErr.failure }, () => {});
  ctx.emit('agent/error', { agent, turn: 2, step: 1, error: llmErr });
  ctx.emit('session/event', { id: 'sess-h2' }, {
    type: 'turn/end',
    data: { turn: 2, reason: { kind: 'error', error: llmErr.failure } },
  });
  const rec = getProviderHealthRecord(ctx, 'codex');
  assert.equal(rec.consecutiveFailures, 1, 'same (session, turn, step, code) must only count once');
  assert.equal(rec.lastFailure.model, 'gpt-6.2-sol', 'model resolved from agent.model.current() without request/context');

  // Next turn increments to 2
  ctx.emit('agent/error', { agent, turn: 3, step: 1, error: llmErr });
  assert.equal(getProviderHealthRecord(ctx, 'codex').consecutiveFailures, 2);

  // 3. Ordinary AUTH / QUOTA_EXCEEDED / RATE_LIMIT are NOT hard failures (never freeze new-session policy)
  recordProviderFailure(ctx, 'p-auth', { code: 'AUTH', status: 401, message: 'unauthorized' }, now);
  recordProviderFailure(ctx, 'p-quota', { code: 'QUOTA_EXCEEDED', status: 429, message: 'quota' }, now);
  recordProviderFailure(ctx, 'p-rate', { code: 'RATE_LIMIT', status: 429, message: 'rate limit' }, now);
  recordProviderFailure(ctx, 'p-agy', { code: 'AGY_LOGIN_REQUIRED', status: 401, message: 'sign in' }, now);
  recordProviderFailure(ctx, 'p-agy-window', { code: 'AGY_QUOTA_EXHAUSTED', message: 'quota window exhausted' }, now);
  assert.equal(classifyProviderHealth(1, getProviderHealthRecord(ctx, 'p-agy-window'), { now }), 'failing');
  assert.equal(isProviderHardFailing(ctx, 'p-agy-window', { now }), false, 'other AGY quota groups may still be available');

  assert.equal(isProviderHardFailing(ctx, 'p-auth', { now }), false);
  assert.equal(isProviderHardFailing(ctx, 'p-quota', { now }), false);
  assert.equal(isProviderHardFailing(ctx, 'p-rate', { now }), false);
  assert.equal(isProviderHardFailing(ctx, 'p-agy', { now }), true);

  assert.equal(classifyProviderHealth(1, getProviderHealthRecord(ctx, 'p-auth'), { now }), 'failing');
  assert.equal(classifyProviderHealth(1, getProviderHealthRecord(ctx, 'p-quota'), { now }), 'failing');
  assert.equal(classifyProviderHealth(1, getProviderHealthRecord(ctx, 'p-rate'), { now }), 'degraded');
  assert.equal(classifyProviderHealth(1, getProviderHealthRecord(ctx, 'p-agy'), { now }), 'failing');
});

test('H5: fallbackObserveChildFailure enforces timeout, file-size gate, and stops reverse scan on non-error turn/end', async () => {
  // 1. Timeout protection + late observation disposal
  let lateDisposed = 0;
  let resolveLate;
  const timeoutCtx = createFakeCtx({
    observeSession() {
      return new Promise(resolve => {
        resolveLate = resolve;
      });
    },
  });
  const timeoutRuntime = createSubagentDiagnosticsRuntime(timeoutCtx, { observeTimeoutMs: 40 });
  const timedOut = await timeoutRuntime.resolveDiagnostic('child-slow');
  assert.equal(timedOut, undefined);
  // Late resolution must still dispose cleanly
  resolveLate({ events: [], [Symbol.dispose]() { lateDisposed++; } });
  await new Promise(r => setTimeout(r, 10));
  assert.equal(lateDisposed, 1);

  // 2. File-size gate skips observeSession when cold file > 8 MiB
  let observeCalled = 0;
  const hugeCtx = createFakeCtx({
    stat: async () => ({ formatStatus: 'current', sizeBytes: 10 * 1024 * 1024 }),
    observeSession: async () => { observeCalled++; return { events: [], [Symbol.dispose]() {} }; },
  });
  const hugeRuntime = createSubagentDiagnosticsRuntime(hugeCtx);
  assert.equal(await hugeRuntime.resolveDiagnostic('child-huge'), undefined);
  assert.equal(observeCalled, 0, 'oversized cold session must not be opened');

  // 3. Reverse scan stops at non-error turn/end (never pairs old turn-1 failure with turn-2 success/context)
  let disposed = 0;
  const staleCtx = createFakeCtx({
    async observeSession(id) {
      if (id === 'child-recovered') {
        return {
          events: [
            { type: 'request/context', data: { provider: 'codex', model: 'gpt-6.2-sol' }, time: 1000 },
            { type: 'turn/end', data: { turn: 1, reason: { kind: 'error', error: { code: 'SERVER', status: 503, message: 'old fail' } } }, time: 1100 },
            { type: 'request/context', data: { provider: 'antigravity', model: 'gemini-4-neon' }, time: 2000 },
            { type: 'turn/end', data: { turn: 2, reason: { kind: 'completed' } }, time: 2100 },
          ],
          [Symbol.dispose]() { disposed++; },
        };
      }
      return {
        events: [
          { type: 'request/context', data: { provider: 'antigravity', model: 'gemini-4-neon' }, time: 1000 },
          { type: 'turn/end', data: { turn: 1, reason: { kind: 'error', error: { code: 'SERVER', status: 503, message: 'upstream unavailable' } } }, time: 2000 },
        ],
        [Symbol.dispose]() { disposed++; },
      };
    },
  });
  const staleRuntime = createSubagentDiagnosticsRuntime(staleCtx);
  assert.equal(await staleRuntime.resolveDiagnostic('child-recovered'), undefined, 'must not return stale turn-1 error after turn-2 completed');
  const valid = await staleRuntime.resolveDiagnostic('child-cold');
  assert.match(valid, /provider=antigravity.*model=gemini-4-neon.*code=SERVER.*status=503/);
  assert.equal(disposed, 2);
});

test('M9: list_model_route_health reports all health states, tracks recovery, and rethrows abort instead of returning fake failing rows', async () => {
  let now = 1_700_000_000_000;
  const ctx = createFakeCtx({
    providers: [
      { id: 'antigravity', name: 'Antigravity' },
      { id: 'codex', name: 'Codex' },
      { id: 'deepseek-account', name: 'DeepSeek Account' },
      { id: 'company-epai', name: 'Company EPAI' },
      { id: 'claude', name: 'Claude' },
    ],
    modelsByProvider: {
      antigravity: [{ id: 'gemini-4-neon' }],
      codex: [],
      'deepseek-account': [{ id: 'deepseek-v4' }],
      'company-epai': [{ id: 'epai-pro' }],
      claude: () => { throw new Error('connection refused'); },
    },
  });
  registerSubagentDiagnosticsHost(ctx, { now: () => now, cooldownMs: 60_000 });

  recordProviderSuccess(ctx, 'antigravity', 'gemini-4-neon', now - 1_000);
  recordProviderFailure(ctx, 'deepseek-account', { code: 'ACCOUNT_TOKEN_INVALID', status: 401, message: 'token expired' }, now - 500);
  recordProviderFailure(ctx, 'company-epai', { code: 'RATE_LIMIT', status: 429, message: 'slow down' }, now - 500);

  const tool = ctx.registeredTools.find(t => t.name === 'list_model_route_health');
  assert.ok(tool);
  assert.equal(tool.parameters.additionalProperties, false);

  const report = await tool.execute({}, { signal: new AbortController().signal });
  const byId = new Map(report.providers.map(p => [p.providerId, p]));
  assert.equal(byId.get('antigravity').health, 'healthy');
  assert.equal(byId.get('codex').health, 'no_models');
  assert.equal(byId.get('deepseek-account').health, 'failing');
  assert.equal(byId.get('company-epai').health, 'degraded');
  assert.equal(byId.get('claude').health, 'failing');
  assert.equal(isProviderHardFailing(ctx, 'deepseek-account', { now, cooldownMs: 60_000 }), true);
  assert.equal(isProviderHardFailing(ctx, 'company-epai', { now, cooldownMs: 60_000 }), false);

  // Subsequent success recovers deepseek-account to healthy
  now += 5_000;
  ctx.emit('session/event', { id: 's-ok' }, {
    type: 'assistant/message',
    data: { message: { source: { provider: 'deepseek-account', model: 'deepseek-v4' } } },
  });
  assert.equal(isProviderHardFailing(ctx, 'deepseek-account', { now, cooldownMs: 60_000 }), false);
  const filtered = await tool.execute({ provider: 'deepseek-account' }, { signal: new AbortController().signal });
  assert.equal(filtered.providers.length, 1);
  assert.equal(filtered.providers[0].health, 'healthy');

  // M9: Pre-aborted signal MUST throw instead of returning fake all-failing report
  const preAborted = new AbortController();
  preAborted.abort(new Error('user_cancelled'));
  await assert.rejects(tool.execute({}, { signal: preAborted.signal }), /user_cancelled/);

  // M9: Mid-flight abort during listModels MUST throw instead of marking providers failing
  const abortCtx = createFakeCtx({
    providers: [{ id: 'slow-a' }, { id: 'slow-b' }],
    modelsByProvider: {
      'slow-a': () => new Promise(() => {}),
      'slow-b': () => new Promise(() => {}),
    },
  });
  const abortRuntime = createSubagentDiagnosticsRuntime(abortCtx);
  const ac = new AbortController();
  setTimeout(() => ac.abort(new Error('mid_flight_abort')), 20);
  await assert.rejects(abortRuntime.listModelRouteHealth({}, { signal: ac.signal }), /mid_flight_abort/);

  // Unknown key rejected
  await assert.rejects(tool.execute({ bad: true }), err => err.code === 'INVALID_ARGS');
  assert.equal(classifyProviderHealth(2, undefined, { now }), 'unknown');
});
