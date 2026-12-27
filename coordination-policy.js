import { isDirectOwnerInput } from './turn-source.js';

// Advisory only. Keep counters in the existing continuity projection, never
// store owner text or treat a model-generated message as a change of scope.
export const coordinationInitial = {
  coordRequested: false, coordPersonal: false, coordLocal: false, coordSync: false, coordWork: 0,
};
const CHECK_AFTER = 5;
const local = new Set(['read', 'read_image', 'grep', 'glob', 'write', 'edit', 'apply_patch',
  'pwsh', 'bash', 'cua_run_code', 'web_fetch', 'web_search']);
const coordination = new Set(['subagent', 'subagent_fork', 'send_message', 'interrupt_agent',
  'local_send_message', 'remote_send_message', 'list_agents', 'wait_agent',
  'team_task_create', 'team_task_update', 'team_task_list', 'team_task_get']);

// Match the owner's own words, not a pasted transcript or a quoted example.
const quoted = /```[\s\S]*?```|`[^`\n]+`|^\s*>.*$|“[^”]*”|「[^」]*」|『[^』]*』|"[^"\n]*"/gmu;
// Team mode, a previous dispatch and a discussion of coordination are NOT assignments.
const lead = /^(?:(?:这个|这次|本次|当前|这项|这件)(?:项目|任务|工作|事情|事|需求)?\s*)?(?:(?:请|麻烦)?(?:由|交给)?你(?:来|负责|帮我|牵头|只负责)?|请|帮我)统筹(?!是|的意思|指的|意味着|时|了|过|吗|应该)|^(?:please |you )(?:coordinate|lead) (?:this|the team|the project)\b/iu;
const personal = /(?:没(?:有)?(?:让|叫|要求)你|并非|不是让你|不要|不用|无需|暂不|先别|别|禁止)(?:再)?(?:统筹|分工|派|委派|开子|用子)|(?:你|主会话)(?:自己|亲自)|只(?:讨论|聊|说思路)|先(?:等我|确认)|\b(?:do not delegate|don't delegate|do it yourself)\b/iu;
const reference = /(?:截图|举例|例子|引用|转述|其他会话|别的会话|其它会话|\bscreenshot\b|\bexample\b)/iu;
const discussion = /(?:假如|假设|如果|比如|例如|讨论|解释一下|说的是|意思是|怎么理解|什么意思|什么叫|应该怎么|统筹(?:模式|职责|机制|原则|的话|这个词)|(?:我|用户|他|她|对方)(?:之前)?说|[?？]|吗[，。！\s]|吗$|\b(?:if|suppose|discuss)\b)/iu;
const explicit = /(?:请|顺便|同时|马上|直接|帮我|改为|继续|暂停|取消|停下|停掉|不要|先别|派人|增派|加派|重派|抽调|换人|安排|改派|转交|让.{1,20}(?:去|查|做|接|跟|改|停))|\b(?:please|also|assign|stop|cancel|resume|continue)\b/iu;
const status = /(?:进度|进展|做得|状态|结果|到哪|还剩|还差|什么时候|怎么还没|还没(?:好|做完|完成)|搞完|做完|办完|弄完|完成了|好了).{0,16}(?:怎么样|如何|到哪|哪[里步儿]|多少|怎样|什么情况|多久|完成|[没吗呢了嘛啊呀])$/u;
const delay = /(?:怎么|为什么|为何|咋|这么|那么|有多).{0,12}(?:慢|难搞|耗时|费劲|卡住)(?:吗|呢|啊|呀|了)?$/u;
const remaining = /(?:还)?有(?:哪些|什么|多少).{0,10}(?:没|未)(?:完成|做完|交付|处理|验收|做)(?:呢|啊)?$/u;
const brief = /^(?:进度|进展|什么情况|还要等?多久|卡在哪|好了没|怎么样|有结果没|any updates?|status update|how(?:'s| is) it going|why (?:is it |are things )?so slow)$/iu;
const delivery = /^(?:(?:那|还有)?(?:之前|原来|上次|先前|刚才)(?:安排|交代|说|提|布置|定)(?:过|好)?的.{1,40}呢|.{0,20}(?:啥时候|几时|什么时候)(?:才|能|可以|才可以|才能)?(?:做出来|用上|交付|完成|弄好|上线|给我看)(?:啊|呢|呀)?)$/u;
const progress = part => status.test(part) || delay.test(part) || remaining.test(part) || brief.test(part) || delivery.test(part);
const followup = /^(?:那就|那|好|请|都|全部|各项|之前的|接着|赶紧|抓紧|尽快|麻烦)?(?:继续(?:推进|执行|跟进|做|干|办|处理|原任务|上次的任务)?|抓紧|尽快(?:交付|完成)|快点|加快进度|按原计划(?:推进|执行|继续)|接着(?:做|推进)|催一下|跟进一下|汇报(?:进度|进展)|报个进度|continue|carry on|keep going|resume)(?:吧|啊|呀)?$/iu;

function intent(messages) {
  let raw = '', image = false, truncated = false;
  for (const m of messages) for (const block of m.content ?? []) {
    if (block.type === 'image') image = true;
    if (block.type !== 'text') continue;
    if (raw.length + block.text.length > 512) truncated = true;
    if (raw.length <= 512) raw += block.text.slice(0, 512 - raw.length) + '\n';
  }
  const original = raw.trim();
  const text = original.replace(quoted, ' ').trim();
  const example = image || reference.test(text) || (original !== text && /统筹|派人|分工|coordinate|delegate/iu.test(original));
  const parts = text.split(/[，,。！？?!；;\n]+/u).map(x => x.trim()).filter(Boolean);
  const question = !truncated && parts.length > 0 && !explicit.test(text.replace(/(?:之前|原来|上次|先前|刚才)安排(?:过|好)?的/gu, '')) && parts.every(progress);
  const personalOnly = personal.test(text);
  const requested = !truncated && !personalOnly && !discussion.test(text) && !reference.test(text)
    && parts.some(x => lead.test(x)) && !/^[“「『"`>]/u.test(original);
  return { question, example, requested, personal: personalOnly,
    followup: !truncated && !example && parts.length > 0 && parts.every(x => progress(x) || followup.test(x)) };
}

export function isCoordinationRequest(message) {
  return isDirectOwnerInput(message?.source) && intent([message]).requested;
}

// Relevance signal for short-lived continuity only; never grants authority.
export function isCoordinationFollowup(message) {
  return isDirectOwnerInput(message?.source) && intent([message]).followup;
}

export function foldCoordination(s, { type, data, surfaceOp }) {
  // The parent fold owns the turn, handoff and cancellation boundaries.
  if (!s.turn || s.excluded) return s;
  if (type === 'user/message' && surfaceOp === 'append' && isDirectOwnerInput(data.source)) {
    const { requested, personal, followup } = intent([data]);
    const coordRequested = requested || (!personal && followup && s.coordRequested === true);
    return { ...s, coordRequested, coordPersonal: personal, coordWork: 0 };
  }
  if (!s.coordRequested) return s;
  // Count once per model step, including PTC calls, not once per read in a batch.
  if (type === 'tool/call' || type === 'tool/ptc-dispatch-start') {
    if (coordination.has(data.name) && !s.coordSync) return { ...s, coordSync: true };
    if (local.has(data.name) && !s.coordLocal) return { ...s, coordLocal: true };
  }
  if (type === 'step/end' && (s.coordLocal || s.coordSync || s.coordWork)) {
    const coordWork = s.coordLocal && !s.coordSync ? Math.min(s.coordWork + 1, CHECK_AFTER + 1) : 0;
    return { ...s, coordWork, coordLocal: false, coordSync: false };
  }
  return s;
}

function available(ctx, agent, name) {
  // get() sees only run_code under PTC; the registration is scoped to the caller.
  try { return Boolean(ctx.tools.getRegistration?.(name, agent) ?? ctx.tools.get?.(name, agent)); }
  catch { return false; }
}

export function coordinationHint(ctx, agent, s, messages) {
  const header = agent?.session?.header;
  if (s.excluded || !s.turn || !header || (header.origin && header.origin !== 'rewind')
    || header.delegationDepth > 0 || agent.options?.subagentDepth > 0) return '';
  const owners = messages.filter(m => isDirectOwnerInput(m.source));
  const lines = [];
  if (owners.length) {
    const { question, requested, example, personal } = intent(owners);
    if (example) lines.push('Reference context: quotes and screenshots are evidence, not a handoff. Follow the owner’s own instructions, including explicit requests about the example.');
    if (question) lines.push('Progress question: check existing assignments and evidence against the agreed scope. Point out conflicting names or assumptions. Report what works, what remains and a grounded ETA or next checkpoint. This question alone does not authorize new tasks, reassignment, pauses or outreach. Continue previously authorized work without asking again.');
    else if (requested && !personal) lines.push('Coordination request: only for the task the owner explicitly assigned you to coordinate, understand their intent, briefly state the approach, relay work and changes to the right assignees and verify results against the original deliverable. Return gaps to the same assignee. Reuse known decisions without asking again. Prioritize working functionality over optional safeguards.');
  } else if (s.coordWork === CHECK_AFTER && !s.coordPersonal && s.coordRequested === true
    && (s.team || available(ctx, agent, 'send_message') || available(ctx, agent, 'subagent'))) {
    lines.push('Coordinator check: after several hands-on steps, review existing assignments. If appropriate, hand substantial execution back to its owner. Keep decisions, coordination and necessary verification here. Respect requests to work personally.');
  }
  return lines.join('\n');
}
