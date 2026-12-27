import test from 'node:test';
import assert from 'node:assert/strict';
import { coordinationHint, coordinationInitial, foldCoordination,
  isCoordinationFollowup, isCoordinationRequest } from '../coordination-policy.js';

const owner = { kind: 'user', rpcId: 'synthetic' };
const input = (text, source = owner, ...blocks) => ({ source, content: [{ type: 'text', text }, ...blocks] });
const root = { session: { header: {} } };
const tools = { get: name => name === 'send_message' ? {} : undefined };
const state = () => ({ ...coordinationInitial, turn: 1, child: -1 });
const hint = (...messages) => coordinationHint({ tools }, root, state(), messages);
const accept = (s, message) => foldCoordination(s, { type: 'user/message', data: message, surfaceOp: 'append' });
function step(s, names = ['read'], ptc = false) {
  if (ptc) s = foldCoordination(s, { type: 'tool/call', data: { name: 'run_code' } });
  for (const name of names) s = foldCoordination(s, {
    type: ptc ? 'tool/ptc-dispatch-start' : 'tool/call', data: { name },
  });
  return foldCoordination(s, { type: 'step/end' });
}

test('progress questions preserve ongoing work without treating frustration as new authority', () => {
  for (const text of ['为什么这么慢，合同评审和问答这么难搞吗', '进度怎么样？', '现在进展如何', '还要多久？', 'Any updates?',
    '还有哪些没完成？', '还有哪些没做完', '到哪了', '还要等多久', '进度呢', '进展如何', '之前安排的会议纪要呢？', '到底啥时候能做出来啊',
    '为啥感觉进度这么慢呢，合同评审数字员工和知识问答数字员工这么难搞吗。。']) {
    const message = input(text);
    assert.equal(isCoordinationFollowup(message), true, text);
    const result = hint(message);
    assert.match(result, /Progress question:.*does not authorize.*reassignment.*pauses.*outreach/);
    assert.match(result, /Continue previously authorized work without asking again/);
    assert.doesNotMatch(result, /合同评审|Coordination request/);
  }
  for (const text of ['各项继续', '继续推进', '抓紧', '按原计划执行', '汇报进展']) {
    assert.equal(isCoordinationFollowup(input(text)), true, text);
    assert.doesNotMatch(hint(input(text)), /Progress question/);
  }
});

test('mixed requests, new work, personal decisions and stops are not status-only', () => {
  for (const text of ['？', '你觉得这个办法好吗？', '现在就办了吗？', '进度怎么样？再派人查 X', '进度怎么样，暂停甲',
    '为什么这么慢？让小王去查', '进展如何？继续原任务', '停止所有任务', '先别动', '换个话题']) {
    assert.doesNotMatch(hint(input(text)), /Progress question|Coordinator check/, text);
  }
  assert.doesNotMatch(hint(input('进度？'), input('安排甲检查新问题')), /Progress question/);
});

test('only direct, affirmative coordination of this task selects the coordinator role', () => {
  for (const text of ['你统筹分工，我要你验收结果', '这个项目你来统筹', '请你负责统筹本次交付', '由你统筹这件事']) {
    const m = input(text);
    assert.equal(isCoordinationRequest(m), true, text);
    assert.match(hint(m), /Coordination request:.*verify results/);
    assert.equal(accept(state(), m).coordRequested, true);
  }
  for (const text of ['我没让你统筹，我说的是如果我说统筹了ai应该怎么做', '“你统筹”是什么含义',
    '如果我说，你统筹，应该怎么做', '用户说：“你来统筹这件事”', '对方说，你来统筹这个项目', '你统筹是什么意思？', '你统筹时应该怎么做',
    '你统筹，先等我确认', '你统筹吗？', '讨论一下统筹流程', '开两个子会话协作', '请分工', '请你自己做', '不要统筹',
    '你统筹的话会怎么做', '统筹说白了就是理解我的意思，然后分工传话验收结果这些', '优化解决', '我没让你统筹']) {
    assert.equal(isCoordinationRequest(input(text)), false, text);
    assert.doesNotMatch(hint(input(text)), /Coordination request/, text);
  }
});

test('a quoted or pictured example grants nothing; the owner can still direct action alongside it', () => {
  const image = { type: 'image', attachment: { attachmentId: 'only-an-example' } };
  const m = input('其他会话截图，举例说明重复确认的问题', owner, image);
  assert.match(hint(m), /Reference context:.*not a handoff/);
  assert.equal(isCoordinationRequest(m), false);
  assert.equal(isCoordinationRequest(input('你来统筹本次验证', owner, image)), true);
  assert.match(hint(input('你来统筹本次验证', owner, image)), /Coordination request/);
  assert.match(hint(input('进度怎么样？', owner, image)), /Progress question/);
  assert.equal(isCoordinationRequest(input('你统筹' + 'x'.repeat(600) + '只是个例子')), false);
});

test('foreign input, synthetic messages and replacement history cannot select this role', () => {
  for (const source of [{ kind: 'user' }, { ...owner, principal: { kind: 'guest' } }, { ...owner, rpcId: 'local-op:synthetic' },
    { kind: 'schedule' }, { kind: 'goal' }, { kind: 'agent-message' }, { kind: 'subagent-settled' }]) {
    const m = input('你来统筹本次验证', source);
    assert.equal(isCoordinationRequest(m), false);
    assert.equal(isCoordinationFollowup(input('继续', source)), false);
    assert.equal(accept(state(), m).coordRequested, false);
    assert.equal(hint(m), '');
  }
  const m = input('你统筹项目');
  assert.equal(foldCoordination(state(), { type: 'user/message', data: m, surfaceOp: { op: 'replace' } }).coordRequested, false);
  for (const origin of ['side', 'subagent']) {
    assert.equal(coordinationHint({ tools }, { session: { header: { origin } } }, state(), [m]), '');
  }
});

test('count completed local steps in native or PTC, never individual tools; break streak on coordination', () => {
  for (const ptc of [false, true]) {
    const ctx = ptc ? { tools: { get: () => undefined, getRegistration: tools.get } } : { tools };
    const check = s => coordinationHint(ctx, root, s, []);
    let s = accept(state(), input('你来统筹项目'));
    s = step(s, Array(10).fill('read'), ptc);
    assert.equal(s.coordWork, 1);
    s = step(s, ['read', 'send_message'], ptc);
    assert.equal(s.coordWork, 0);
    for (const name of ['read', 'grep', 'edit', 'pwsh', 'apply_patch']) {
      assert.equal(check(s), '');
      s = step(s, [name], ptc);
    }
    assert.match(check(s), /Coordinator check:.*necessary verification/);
    assert.doesNotMatch(JSON.stringify(s), /统筹项目/);
    const replay = JSON.parse(JSON.stringify(s));
    assert.equal(check(replay), check(s));
    assert.equal(check(step(replay, ['write'], ptc)), '');
    assert.equal(check(step(s, [], ptc)), '');
    assert.equal(coordinationHint({ tools: {} }, root, s, []), '');
    assert.equal(check({ ...s, excluded: true }), '');
  }
});

test('team availability, delegated work and child receipts never imply special coordinator scope', () => {
  const prior = accept(state(), input('这个项目你统筹'));
  assert.equal(accept(prior, input('各项继续')).coordRequested, true);
  const synthetic = { ...state(), team: true, delegated: true, multi: true, child: 31, coordWork: 5 };
  assert.equal(coordinationHint({ tools }, root, synthetic, []), '');
  for (const text of ['新问题：查一下天气', '先别派人', '我没让你统筹', '你自己做', '只讨论', '暂停']) {
    let s = accept(prior, input(text));
    for (let i = 0; i < 5; i++) s = step(s);
    assert.equal(s.coordRequested, false, text);
    assert.equal(coordinationHint({ tools }, root, { ...s, team: true }, []), '');
  }
});
