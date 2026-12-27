// QueueDock passes only text and formatting facts. Treat the text as a
// candidate, never as provenance. No queue mutation or transcript changes.
export const queuePreviewRule = {
  id: 'harness-enhanced.queue-preview', order: 18,
  match(text, from, context) {
    if (from !== 0 || !/^(?:\[SCHEDULE REMINDER(?: BATCH)?\]\r?\n|Background subagent |Agent [^\r\n]{1,128} sent a message: |background job )/u.test(text)
        || !context?.read?.('collapseWhitespace') || !context.read('trimWhitespace')) return;
    return { id: queuePreviewRule.id, start: 0, end: text.length, data: {} };
  },
};

function queuedSchedule(raw) {
  const lines = raw.split(/\r?\n/u);
  const batch = lines[0] === '[SCHEDULE REMINDER BATCH]';
  if (lines[1] !== 'This is a scheduled message from the user'
      || (batch ? lines.length !== 3 || !lines[2].startsWith('reminders_json: ')
        : lines.length !== 5 || !lines[2].startsWith('schedule_id_json: ') || !lines[3].startsWith('occurrence_at: ')
          || !lines[4].startsWith('reminder_prompt_json: '))) return;
  try {
    const reminders = batch ? JSON.parse(lines[2].replace(/^reminders_json: /u, ''))
      : [{ schedule_id: JSON.parse(lines[2].slice('schedule_id_json: '.length)), occurrence_at: lines[3].slice('occurrence_at: '.length),
        reminder_prompt: JSON.parse(lines[4].slice('reminder_prompt_json: '.length)) }];
    if (!Array.isArray(reminders) || !reminders.length || !reminders.every(item => typeof item?.schedule_id === 'string'
      && item.schedule_id && typeof item.reminder_prompt === 'string' && typeof item.occurrence_at === 'string'
      && /(?:Z|[+-]\d\d:\d\d)$/u.test(item.occurrence_at) && Number.isFinite(Date.parse(item.occurrence_at)))) return;
    if (reminders.length > 1) return `定时任务 · ${reminders.length} 项 · 本轮结束后执行`;
    const at = reminders[0].occurrence_at;
    const time = new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date(at));
    return `定时任务 · ${time} · 本轮结束后执行`;
  } catch { return; }
}

export function queuePreview(raw, rows, pending) {
  if (!Array.isArray(rows) || !Array.isArray(pending) || pending.some(m => m?.text === raw)) return;
  const matching = rows.filter(m => Array.isArray(m?.content)
    && m.content.filter(b => b?.type === 'text').map(b => b.text).join('') === raw);
  if (matching.length !== 1) return;
  const source = matching[0].source;
  if (source?.kind === 'schedule' && raw.startsWith('[SCHEDULE REMINDER')) return queuedSchedule(raw);
  if (source?.kind === 'tool-jobs' && source.form === 'notice' && raw.startsWith('background job ')) return '后台任务 · 结果待处理';
  if (!source?.senderSessionId) return;
  if (source.kind === 'agent-message' && source.form === 'relay') {
    const from = /^Agent ([\w-]{1,128}) sent a message: /u.exec(raw)?.[1];
    if (from) return `协作消息 · ${from} · 待处理`;
  }
  if (source.kind !== 'subagent-settled' || source.form !== 'notice') return;
  const child = /^Background subagent ([\w-]{1,128}) /u.exec(raw)?.[1];
  if (!child) return;
  const reason = new Map([['aborted', '中断'], ['completed', '完成'], ['error', '出错'],
    ['refusal', '未执行'], ['max-tokens', '达到长度上限']]).get(source.stopReason);
  return `子任务通知 · ${child} · ${reason ? '上一轮' + reason : '结果待处理'}`;
}

export function registerQueuePreview(ctx, React) {
  const name = 'conversation.user.text.node';
  if (typeof ctx.uiConversation.userText?.register !== 'function') return;
  ctx.effect(() => ctx.uiConversation.userText.register(queuePreviewRule), 'harness-enhanced: queue preview');
  ctx.slots.inject(name, () => ctx.slots.register({ name, key: queuePreviewRule.id }, function QueuePreview({ raw, useProjection, useSession }) {
    const inbox = useProjection?.('inbox');
    const pending = useSession?.(s => s.pendingSubmissions);
    const label = queuePreview(raw, inbox?.['next-turn'], pending);
    return label ? React.createElement('span', { title: label }, label) : raw.trim().replace(/\s+/gu, ' ');
  }));
}
