import assert from 'node:assert/strict';
import test from 'node:test';
import { agentReadTool } from '../team-read.js';

const text = text => ({ type: 'text', text });
const image = { attachmentId: `sha256:${'a'.repeat(64)}`, mediaType: 'image/png', bytes: 87, width: 10, height: 20, name: '原图.png' };
const file = { attachmentId: `sha256:${'b'.repeat(64)}`, bytes: 10, name: '单据.xlsx' };
const invalid = { code: 'INVALID_ARGS' }, denied = { code: 'AGENT_READ_UNAVAILABLE' };

function fixture() {
  const live = new Map(), cold = new Map(), reads = [], observed = [], released = [];
  const permissions = new Map(['session_event_read', 'session_event_search'].map(name => [name, { name }]));
  function create(name, parent) {
    const id = `id-${name}`, path = parent && parent.path !== 'lead' ? `${parent.path}/${name}` : name;
    const header = { id, cwd: '/project', createdAt: 11, ...(parent && { origin: 'subagent', parentSession: parent.id }) };
    const log = [], projections = { workingDirectory: header.cwd, workingDirectoryHost: null, subagentCatalog: [] };
    const session = { header, inheritedEventCount: 0, get seq() { return log.length; }, projections,
      async readEvents(start, end) { reads.push({ path, start, end }); return log.slice(start, end); } };
    function append(type, data = {}, extra = {}) {
      const e = { type, data, seq: log.length, time: 100 + log.length, ...extra };
      log.push(e); return e;
    }
    function user(content, source = {}) {
      const m = { id: `message-${log.length}`, role: 'user', source: { kind: 'user', rpcId: `rpc-${log.length}`, ...source }, content };
      append('agent/inbox/spliced', { target: 'next-turn', inserted: [structuredClone(m)], start: 0 });
      append('turn/start', { turn: 1 });
      append('agent/inbox/spliced', { target: 'next-turn', inserted: [], removedCount: 1, start: 0 });
      append('step/start', { turn: 1, step: 1 });
      return append('user/message', m, { surfaceOp: 'append' });
    }
    function reply(value, extra = []) {
      const content = [text(value), ...extra];
      const message = { id: `reply-${log.length}`, role: 'assistant', source: { kind: 'model', provider: 'example', model: 'test', replayState: { response: 'HIDDEN' } }, content };
      const stream = content.map((b, index) => ({ type: 'chunk', chunk: { type: 'block-end', index, block: structuredClone(b) } }));
      return append('assistant/message', { message, stream }, { surfaceOp: 'append' });
    }
    if (parent) {
      parent.session.projections.subagentCatalog.push({ id, name, label: name, mode: 'continuable', createdAt: header.createdAt });
      projections.subagent = { mode: 'continuable', label: name, seq: append('subagent/descriptor').seq };
    }
    const agent = { id, path, parent, session, append, user, reply, log, status: 'idle' };
    live.set(id, agent);
    return agent;
  }
  const lead = create('lead'), worker = create('writer', lead), peer = create('peer', lead), nested = create('nested', worker);
  function cool(agent) { live.delete(agent.id); cold.set(agent.id, agent.session); }
  const stat = id => ({ header: cold.get(id).header, sizeBytes: 4096, revision: 'v1' });
  const ctx = {
    agents: { get: id => live.get(id), turnBoundaryOf: s => ({ lastStepStartSeq: s.seq }) },
    subagents: { rootOf: a => a.root ?? lead, namesOf: a => ({ self: a.path, parent: a.parent?.path }) },
    tools: { get: name => permissions.get(name), checkGuards() {} },
    workingDirectory: { get: s => s.projections.workingDirectory, host: s => s.projections.workingDirectoryHost ?? undefined },
    sessionProjections: { getProjections: s => ({ asOfSeq: s.seq - 1, values: s.projections }) },
    get: key => key === 'sessionPersistence' ? { stat } : undefined,
    sessionQuery: { async observeSession(id, { projectionMode }) {
      assert.equal(projectionMode, 'none'); observed.push(id);
      const data = cold.get(id);
      return { data, source: 'prepared', header: data.header, inheritedEventCount: data.inheritedEventCount,
        cursor: data.seq - 1, revision: 'v1', [Symbol.dispose]() { released.push(id); } };
    } },
  };
  const tool = agentReadTool(ctx), controller = new AbortController();
  const run = (args, agent = worker, options = {}) => tool.execute(args, { agent, signal: controller.signal,
    toolStep: { agent, declares: d => permissions.get(d.name) === d }, ...options });
  return { ctx, lead, worker, peer, nested, tool, run, reads, live, permissions, controller, cool, observed, released };
}

test('ordinary and team reads need no board; owner query is local to a line, seq retrieves verified image and file references', async () => {
  const { lead, run, tool } = fixture();
  assert.equal(tool.name, 'agent_read'); assert.deepEqual(tool.parameters.required, ['agent']);
  const { seq } = lead.user([text('unrelated\n确认第七页\nunrelated'),
    { type: 'image', attachment: { ...image, path: 'HIDDEN', data: 'HIDDEN' } },
    { type: 'file', attachment: { ...file, url: 'HIDDEN' } },
    { type: 'image', attachment: { ...image, attachmentId: 'https://invalid' } },
    ...['../x', 'C:\\x', 'con.txt', 'abc:ads', '.', 'x.', 'x\n', 'token=HIDDEN'].map(name => ({ type: 'file', attachment: { ...file, name } }))]);
  const query = await run({ agent: 'parent', query: '第七页' });
  assert.equal(query.agent, 'lead'); assert.equal(query.items[0].text, '确认第七页');
  assert.doesNotMatch(JSON.stringify(query), /HIDDEN|unrelated/);
  const full = (await run({ agent: 'lead', seq })).items[0];
  assert.deepEqual(full.images, [image]); assert.deepEqual(full.files, [file]);
  assert.equal(full.text, 'unrelated\n确认第七页\nunrelated');
  assert.equal((await run({ agent: 'lead', query: '单据' })).items[0].seq, seq);
  const recent = await run({ agent: 'lead' });
  assert.equal(recent.items[0].attachmentCount, 2);
  assert.doesNotMatch(JSON.stringify(recent), /确认|sha256|HIDDEN/);
});

test('a short quote hit keeps the surrounding correction once, with display-line formatting, original text and references intact', async () => {
  const { lead, run } = fixture();
  const original = '  > 建议把十项全部发出\r\n>> 现在执行\r\n\r\n先给我看，不要发。\r\n> 另一段引用\r\n这句先讨论。';
  const { seq } = lead.user([text(original), { type: 'image', attachment: image }, { type: 'file', attachment: file }]);
  for (const args of [{ query: '全部发出' }, { seq }]) {
    const result = await run({ agent: 'lead', ...args });
    const item = result.items[0];
    assert.equal(item.text, original);
    assert.equal(item.markdownQuoteLines, '1-2,5');
    assert.deepEqual(item.images, [image]); assert.deepEqual(item.files, [file]);
    assert.equal(JSON.stringify(result).split('现在执行').length, 2);
    assert.match(result.hint, /formatting only/i);
  }
});

test('mid-quote fragments keep their marker across pages; omitted context is recoverable without repeating text', async () => {
  const { lead, run } = fixture();
  const original = '> ' + '字'.repeat(1500) + '建议上传' + '尾'.repeat(640) + '\n先别上传。';
  const { seq } = lead.user([text(original)]);
  const hit = await run({ agent: 'lead', query: '建议上传' });
  assert.equal(hit.items[0].markdownQuoteLines, '1');
  assert.doesNotMatch(hit.items[0].text, /^>/);
  assert.ok(hit.items[0].text.length <= 320 && hit.items[0].offset > 0 && hit.items[0].next_offset);
  assert.match(hit.hint, /seq.*offset/);
  const first = (await run({ agent: 'lead', seq })).items[0];
  const second = (await run({ agent: 'lead', seq, offset: first.next_offset })).items[0];
  assert.equal(second.markdownQuoteLines, '1');
  assert.equal(first.text + second.text, original);
});

test('fenced code, indented code, comparisons and non-owner replies do not acquire quote metadata', async () => {
  const { lead, run } = fixture();
  const msg = lead.user([text('```js\n> literal\n```\n~~~\n> literal\n~~~\n    > code\nx > 0\n\\> literal')]);
  const reply = lead.reply('> model reply');
  for (const seq of [msg.seq, reply.seq]) {
    const result = await run({ agent: 'lead', seq });
    assert.equal(result.items[0].markdownQuoteLines, undefined);
    assert.equal(result.hint, undefined);
  }
});

test('quote metadata stays bounded, uses sanitized text and does not expose hidden or unmatched passages', async () => {
  const { lead, run } = fixture();
  const { seq } = lead.user([text('> api_key=HIDDEN\n' + '> proposal\nresponse\n'.repeat(40))]);
  const full = await run({ agent: 'lead', seq });
  assert.match(full.items[0].markdownQuoteLines, /^2,4,6,.*,…$/);
  assert.ok(full.items[0].markdownQuoteLines.length < 60);
  assert.doesNotMatch(JSON.stringify(full), /HIDDEN/);
  const match = await run({ agent: 'lead', query: 'response' });
  assert.equal(match.items[0].text, 'response');
  assert.equal(match.items[0].markdownQuoteLines, undefined);
  assert.match(match.hint, /seq.*offset/);
  assert.deepEqual((await run({ agent: 'lead', query: 'HIDDEN' })).items, []);
});

test('missing or restricted native history tools explain how to continue without accessing a cold target', async () => {
  for (const name of ['session_event_read', 'session_event_search']) {
    const h = fixture(); h.cool(h.peer); h.permissions.delete(name);
    await assert.rejects(h.run({ agent: 'peer', query: 'HIDDEN' }), error => {
      assert.equal(error.code, denied.code);
      assert.match(error.message, /session_event_read/); assert.match(error.message, /session_event_search/);
      assert.match(error.message, /lead/i); assert.doesNotMatch(error.message, /HIDDEN/);
      return true;
    });
    assert.deepEqual(h.observed, []); assert.deepEqual(h.reads, []);
  }
});

test('bounded live reads strip hidden payloads, inherited and replayed events, interrupted or changed replies, and secrets', async () => {
  const { lead, run, reads } = fixture();
  lead.reply('HIDDEN inherited'); lead.session.inheritedEventCount = 1;
  lead.append('system/message', { text: 'HIDDEN' }); lead.append('tool/result', { name: 'HIDDEN' });
  const tampered = lead.user([text('before')]); tampered.data.content[0].text = 'HIDDEN tampered';
  const first = lead.user([text('first')]);
  lead.append('user/message', first.data, { surfaceOp: 'append' });
  const replay = lead.user([text('HIDDEN replay')]); replay.sourceEventSeqs = [first.seq];
  lead.user([text('HIDDEN')], { kind: 'agent-message' });
  lead.user([text('HIDDEN')], { principal: { kind: 'guest' } });
  lead.user([text('HIDDEN')], { rpcId: 'local-op:123' });
  lead.reply('HIDDEN interrupted').data.interrupted = true;
  lead.reply('OK').data.message.content[0].text = 'HIDDEN changed';
  const reply = lead.reply('公开进展\nAuthorization: Bearer HIDDEN\napi_key=HIDDEN\n密码：HIDDEN\nsk-HIDDENmore', [
    { type: 'reasoning', text: 'HIDDEN' }, { type: 'tool-call', arguments: 'HIDDEN' }, { type: 'image', attachment: image }]);
  lead.append('tool/call', { name: 'read', arguments: 'HIDDEN' });
  lead.status = 'running';
  const recent = await run({ agent: 'lead' });
  assert.equal(recent.running, true); assert.equal(recent.items[0].name, 'read');
  assert.match(recent.items[1].text, /公开进展/);
  assert.doesNotMatch(JSON.stringify(recent), /HIDDEN|sha256/);
  assert.deepEqual((await run({ agent: 'lead', query: 'HIDDEN' })).items, []);
  assert.equal((await run({ agent: 'lead', query: 'first' })).items.length, 1);
  assert.deepEqual((await run({ agent: 'lead', seq: tampered.seq })).items, []);
  assert.deepEqual((await run({ agent: 'lead', seq: 0 })).items, []);
  assert.doesNotMatch(JSON.stringify(await run({ agent: 'lead', seq: reply.seq })), /HIDDEN/);
  assert.ok(reads.every(r => r.path === 'lead' && r.start >= 1 && r.end - r.start <= 768));
});

test('nested names, cold parent, and cold peer read only the selected path; every observation is released', async () => {
  const { worker, nested, peer, cool, observed, released, run } = fixture();
  worker.reply('parent result'); nested.reply('child result'); peer.reply('peer result'); cool(worker);
  assert.equal((await run({ agent: 'parent' }, nested)).items[0].text, 'parent result');
  assert.equal((await run({ agent: 'writer/nested' }, peer)).items[0].text, 'child result');
  cool(nested);
  assert.equal((await run({ agent: 'writer/nested', query: 'child' }, peer)).items[0].text, 'child result');
  assert.deepEqual(observed, [worker.id, worker.id, worker.id, nested.id]);
  assert.deepEqual(released, observed);
  nested.session.projections.workingDirectoryHost = { id: 'foreign', cwd: '/project' };
  await assert.rejects(run({ agent: 'writer/nested' }, peer), denied);
  assert.deepEqual(released, observed);
});

test('rejects replaced instances, changed cwd or host, unsupported membership, unauthorized reads and silent guard denials', async () => {
  for (const change of [
    h => h.live.set(h.lead.id, { ...h.lead }), h => h.live.delete(h.worker.id), h => { h.peer.root = h.peer; },
    h => { h.peer.session.header.parentSession = 'other'; }, h => { h.peer.session.header.cwd = '/elsewhere'; },
    h => { h.worker.session.projections.workingDirectory = '/elsewhere'; },
    h => { h.peer.session.projections.workingDirectoryHost = { id: 'elsewhere', cwd: '/project' }; },
    h => { h.peer.session.projections.subagent.mode = 'one-shot'; }, h => { h.peer.session.inheritedEventCount = 1; },
    h => { h.lead.session.projections.subagentCatalog[1].mode = 'external'; },
    h => { h.worker.session.projections.subagent.mode = 'one-shot'; },
    h => { h.permissions.delete('session_event_search'); }, h => { h.permissions.delete('session_event_read'); },
    h => { h.ctx.tools.checkGuards = () => ({ reason: 'HIDDEN' }); },
    h => { h.peer.session.readEvents = async () => { h.live.delete(h.lead.id); return []; }; },
    h => { h.peer.session.readEvents = async () => { h.permissions.clear(); return []; }; },
  ]) {
    const h = fixture(); h.peer.reply('HIDDEN'); change(h);
    await assert.rejects(h.run({ agent: 'peer', query: 'HIDDEN' }), denied);
  }
  const h = fixture();
  await assert.rejects(h.run({ agent: 'peer' }, h.worker, { toolStep: { agent: h.worker, declares: () => false } }), denied);
  await assert.rejects(h.run({ agent: 'missing' }), denied);
  assert.deepEqual(h.observed, []);
});

test('cold size ceiling, failure sanitization and cancellation release even an observation acquired late', async () => {
  const h = fixture(); h.cool(h.peer);
  const get = h.ctx.get;
  h.ctx.get = key => ({ stat: id => ({ ...get(key).stat(id), sizeBytes: 9 * 1024 * 1024 }) });
  await assert.rejects(h.run({ agent: 'peer' }), denied); assert.deepEqual(h.observed, []);
  h.ctx.get = get;
  h.peer.session.readEvents = async () => { throw new Error('HIDDEN'); };
  await assert.rejects(h.run({ agent: 'peer' }), e => e.code === denied.code && !e.message.includes('HIDDEN'));
  const observe = h.ctx.sessionQuery.observeSession;
  h.ctx.sessionQuery.observeSession = (...args) => { h.controller.abort(); return observe(...args); };
  await assert.rejects(h.run({ agent: 'peer' }), { name: 'AbortError' });
  assert.deepEqual(h.observed, [h.peer.id, h.peer.id]); assert.deepEqual(h.released, h.observed);
});

test('preflight checks search and each distinct returned seq once, including per-event denials', async t => {
  try { await import('@deepseek-ai/dsh-scope'); }
  catch (error) {
    if (error.code !== 'ERR_MODULE_NOT_FOUND') throw error;
    return t.skip('DSH scope peer absent; covered by the installed host suite');
  }
  const { ctx, run, lead } = fixture();
  const a = lead.reply('one hit'), b = lead.reply('another hit');
  const calls = [];
  let block;
  ctx.waterfall = async (_, event, request, next) => {
    assert.equal(event, 'tools/pre-execute');
    const key = request.arguments.seq ?? request.arguments.query;
    calls.push(key);
    return block?.key === key ? { kind: block.kind } : next();
  };
  const args = { agent: 'lead', query: 'hit' };
  const result = await run(args);
  assert.deepEqual(calls, [0, 'hit', b.seq]);
  assert.deepEqual(result.items.map(i => i.seq), [b.seq, a.seq]);
  calls.length = 0;
  await run({ agent: 'lead', seq: b.seq });
  assert.deepEqual(calls, [b.seq]);
  for (const key of ['hit', a.seq, b.seq]) for (const kind of ['deny', 'ask', 'cancel']) {
    block = { key, kind };
    await assert.rejects(run(args), denied);
  }
});

test('exclusive before_seq, seq text and attachment offsets continue without unrelated history', async () => {
  const { lead, run, reads } = fixture();
  const value = '字'.repeat(2047) + '🙂末尾';
  const { seq } = lead.user([text(value), ...Array.from({ length: 10 }, () => ({ type: 'image', attachment: image }))]);
  for (let i = 0; i < 600; i++) lead.append('tool/result', { content: '末尾' });
  const newer = await run({ agent: 'lead', query: '末尾' });
  assert.deepEqual(newer.items, []); assert.ok(newer.truncated); assert.ok(newer.before_seq > 0);
  const older = await run({ agent: 'lead', query: '末尾', before_seq: newer.before_seq });
  assert.equal(older.items[0].seq, seq); assert.match(older.items[0].text, /🙂末尾/);
  const a = (await run({ agent: 'lead', seq })).items[0];
  const b = (await run({ agent: 'lead', seq, offset: a.next_offset, attachment_offset: a.next_attachment_offset })).items[0];
  assert.equal(a.text + b.text, value); assert.equal(a.images.length + b.images.length, 10);
  assert.ok(reads.every(r => r.end - r.start <= 768));
  for (let i = 0; i < 10; i++) lead.reply('done');
  const first = await run({ agent: 'lead' }); assert.equal(first.items.length, 6);
  const next = await run({ agent: 'lead', before_seq: first.before_seq });
  assert.equal(next.items[0].seq + 1, first.items.at(-1).seq);
});

test('reject malformed arguments without resolving sessions', async () => {
  const { run, observed, reads } = fixture();
  for (const args of [{ agent: '../lead' }, { agent: 'a//b' }, { agent: 'lead/worker' }, { agent: '1-uuid' },
    { seq: -1 }, { query: ' ' }, { query: 'abc', seq: 0 }, { seq: 1, before_seq: 2 }, { offset: 1 },
    { query: 'q'.repeat(161) }, { seq: 1.5 }, { session_id: 'abc' }, { before_seq: Number.MAX_VALUE }]) {
    await assert.rejects(run({ agent: 'lead', ...args }), invalid);
  }
  assert.deepEqual(observed, []); assert.deepEqual(reads, []);
});
