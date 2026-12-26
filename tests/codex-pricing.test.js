import assert from 'node:assert/strict';
import test from 'node:test';
import { installCompaction, price } from '../compaction/compaction.js';
import { chooseChunkPrefix, choosePrefix, estimatedInput, SUMMARY_PROMPT_MARGIN } from '../compaction/compaction-policy.js';

const text = text => ({ type: 'text', text });
const thought = { type: 'reasoning', text: '过程'.repeat(40_000) };
const codex = { provider: 'codex', model: 'gpt-test' };
const acp = { provider: 'antigravity', model: 'gemini-test' };
const estimateMessage = ({ content }) => 4 + content.reduce((sum, block) =>
  sum + 4 + Math.ceil((block.text ?? JSON.stringify(block)).length / 4), 0);

function fixture(messages) {
  const events = messages.map((message, seq) => ({ seq, type: `${message.role}/message`, data: { message, turn: 1, step: 1 } }));
  const session = {
    id: 'fixture', seq: events.length, surface: { nodes: events.map(e => e.seq), contentGeneration: 0 },
    eventAt: seq => events[seq], deriveEventMessage: event => event.data.message,
    deriveMessages: () => messages, toolHistory: () => undefined,
  };
  const ctx = { tokenMeter: { estimateMessage }, llm: {} };
  const llmApi = { projectToolUpdates: (messages, tools) => ({ messages, tools }) };
  const view = (route = codex, info) => price(ctx, llmApi, { ...route, messages }, info, session);
  return { session, ctx, llmApi, view };
}

test('only subscription Codex removes reasoning from the estimate, including its empty frame, never the request', () => {
  const call = { type: 'tool-call', id: 't', name: 'read', arguments: '{"path":"中文"}' };
  const kept = [text('最终回复'), call, { type: 'future-extension', value: 'kept' }];
  const messages = [
    { id: 'a', role: 'assistant', source: acp, content: [thought, ...kept, thought] },
    { id: 'b', role: 'assistant', source: codex, content: [thought] },
    { id: 't', role: 'tool', content: [text('工具返回值')] },
  ];
  const before = structuredClone(messages);
  const { view } = fixture(messages);
  for (const model of ['gpt-test', '~account:test:gpt-test', 'pool']) {
    const { rows, heuristic } = view({ provider: 'codex', model });
    assert.deepEqual(rows.map(row => row.tokens), [estimateMessage({ content: kept }), 0, estimateMessage(messages[2])]);
    assert.equal(heuristic, rows[0].tokens + rows[2].tokens);
    assert.deepEqual(rows.map(row => row.summaryTokens), [estimateMessage(messages[0]), estimateMessage(messages[1]), undefined]);
    assert.equal(rows[1].message, messages[1]);
  }
  for (const route of [acp, { provider: 'relay', model: 'gpt-test' }, { provider: 'deepseek-account', model: 'deepseek' }]) {
    const { rows } = view(route);
    assert.deepEqual(rows.map(row => row.tokens), messages.map(estimateMessage));
    assert.ok(rows.every(row => row.summaryTokens === undefined));
  }
  assert.deepEqual(messages, before);
});

test('tool projection, files, image order and text-only replacements stay aligned with the durable rows', () => {
  const image = id => ({ type: 'image', attachment: { id, width: 64, height: 64 } });
  const messages = [
    { id: 'old', role: 'developer', content: [{ type: 'tool-removal', toolName: 'old' }] },
    { id: 'new', role: 'developer', content: [{ type: 'tool-addition', toolName: 'new' }] },
    { id: 'a', role: 'assistant', content: [thought, image(1)] },
    { id: 'u', role: 'user', content: [image(2), { type: 'file', attachment: { name: '报告' } }] },
  ];
  const { ctx, llmApi, view } = fixture(messages);
  const tools = [{ name: 'new', description: 'read', parameters: {} }];
  const toolHistory = { updates: [{ messageId: 'new', additions: tools }] };
  llmApi.projectToolUpdates = (input, _, mode, history) => {
    assert.equal(mode, 'addition-only');
    assert.equal(history, toolHistory);
    return { messages: input.slice(1), tools };
  };
  let calls = 0;
  ctx.llm.fileRequestText = file => file.name;
  ctx.llm.imageRequestPricing = () => ({ priceImages(images) {
    calls++;
    assert.deepEqual(images.map(i => i.attachment.id), [1, 2]);
    return [{ visualTokens: 101, text: 'first' }, { visualTokens: 202, text: 'second' }];
  } });
  const route = { ...codex, toolHistory };
  const info = { toolUpdate: 'addition-only' };
  const { rows, tools: cost, warmThrough } = view(route, info);
  assert.equal(rows[0].tokens, 0);
  assert.equal(rows[1].tokens, estimateMessage(messages[1]));
  assert.equal(rows[2].tokens, estimateMessage({ content: [text('first')] }) + 101);
  assert.equal(rows[2].summaryTokens, estimateMessage({ content: [thought, text('first')] }) + 101);
  assert.equal(rows[3].tokens, estimateMessage({ content: [text('second'), text('报告')] }) + 202);
  assert.equal(cost, Math.ceil(JSON.stringify(tools).length / 4) + 4);
  assert.equal(warmThrough, 1);
  llmApi.projectImagesForTextModel = input => input.map(m => ({ ...m, content: m.content.map(b => b.type === 'image' ? text('placeholder') : b) }));
  const plain = view(route, { ...info, inputModalities: ['text'] });
  assert.equal(plain.rows[2].tokens, estimateMessage({ content: [text('placeholder')] }));
  assert.equal(calls, 1);
});

test('summary replay keeps its own budget for same-route and switch planning, using a higher calibrated price if present', () => {
  const { view } = fixture([{ id: 'a', role: 'assistant', content: [thought, text('body'.repeat(20_000))] }]);
  const dest = view().rows;
  const original = view(acp).rows;
  const replay = original[0].tokens;
  for (const [rows, warmRows] of [[dest, dest], [dest, original], [original, dest]]) {
    const args = { start: 0, stop: 1, total: rows[0].tokens, target: 10_000, ceiling: 15_000,
      minimumGain: 0, auxiliaryBase: 0, warmRows, warmThrough: -1, balancedAfter: () => true };
    for (const choose of [choosePrefix, chooseChunkPrefix]) {
      const plan = limit => choose(rows, { ...args, summaryBudget: limit + SUMMARY_PROMPT_MARGIN });
      assert.equal(plan(replay - 1), undefined);
      assert.deepEqual(plan(replay), { start: 0, end: 0 });
      warmRows[0].priced = replay + 1;
      assert.equal(plan(replay), undefined);
      delete warmRows[0].priced;
    }
  }
});

test('same-model last output replaces a zero or mixed reply once; prior usage stays authoritative', () => {
  const prior = { heuristic: 100, usage: { inputTokens: 14, cacheReadTokens: 31, outputTokens: 20 } };
  for (const content of [[thought], [thought, text('visible')]]) {
    const { view } = fixture([{ id: 'a', role: 'assistant', content }]);
    const reply = view().rows[0].tokens;
    assert.equal(estimatedInput(100 + reply + 9, prior, reply), 74);
  }
});

test('switch admission and final stream both use the projected estimate, while visible pressure still triggers both', async () => {
  // Leave enough room above the 36k threshold for the 1,024-token summary margin.
  for (const count of [2_000, 36_100]) {
    const messages = [
      { id: 'u', role: 'user', source: { kind: 'user' }, content: [text('body'.repeat(count))] },
      { id: 'a', role: 'assistant', content: [thought] },
    ];
    const { ctx, llmApi, session } = fixture(messages);
    const hooks = new Map();
    const compactions = [];
    const warnings = [];
    const signal = new AbortController().signal;
    const window = 40_000;
    let active = acp;
    session.requestHeader = () => ({ config: active });
    session.requestContext = () => ({ ...active, contextWindow: active === acp ? 200_000 : window });
    ctx.llm.resolveModelInfo = async () => ({ context: { contextWindow: window } });
    ctx.on = (name, hook) => hooks.set(name, hook);
    ctx.effect = () => {};
    ctx.logger = { warn: msg => warnings.push(msg), info() {} };
    ctx.agents = { turnBoundaryOf: () => ({ openTurnStartSeq: 2, lastStepStartSeq: 3 }) };
    llmApi.isAgentLoopRequest = () => true;
    installCompaction(ctx, {
      llmApi, sessionApi: { headerEquals: () => true },
      compactionApi: { toolPairingBalancedBefore: () => true, toolPairingBalancedAfter: () => true },
      // Leave the input intact so both entry points see the exact same surface.
      engine: { async compactRegion() { compactions.push(active.provider); } },
    });
    await hooks.get('agent/pre-step')({ agent: { session }, turn: 2, step: 1, signal, modelSelection: codex }, async () => ({ kind: 'enter' }));
    await hooks.get('agent/request')({ signal }, async () => codex);
    active = codex;
    const request = { ...codex, signal, sessionId: session.id, messages };
    const output = await Array.fromAsync(hooks.get('llm/stream')(request, async function* () { yield 'dispatched'; }));
    assert.deepEqual(warnings, []);
    assert.deepEqual(compactions, count === 2_000 ? [] : ['antigravity', 'codex']);
    assert.deepEqual(output, ['dispatched']);
    assert.equal(request.messages[1].content[0], thought);
  }
});
