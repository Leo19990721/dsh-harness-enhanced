// Presentation only: preserve the sender ID for replies, copy, and compaction.
// A matching string is not evidence of origin or authority.
const collaborationHeader = /^【同机 AI 协作 · ((?:session-)?[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12})】(?=\r?\n)/iu;
export const collaborationRule = {
  id: 'harness-enhanced.local-collaboration', order: 20,
  match(text, from) {
    if (from !== 0) return;
    const match = collaborationHeader.exec(text);
    if (match) return { id: collaborationRule.id, start: 0, end: match[0].length, data: { sender: match[1] } };
  },
};

// The stored sender is local to the receiving Session's Host. Never try an
// unqualified lookup if that Host isn't represented in the current catalog.
function collaborationSender(sessionId, sender) {
  if (!sessionId || typeof sessionId !== 'string') return;
  if (!sessionId.startsWith('dsh-peer:')) return sender;
  try {
    const tuple = JSON.parse(sessionId.slice('dsh-peer:'.length));
    if (Array.isArray(tuple) && tuple.length === 3 && tuple[1] === 'session'
        && tuple.every(part => typeof part === 'string' && part)) {
      return 'dsh-peer:' + JSON.stringify([tuple[0], 'session', sender]);
    }
  } catch { /* Unknown Host: leave the original header visible. */ }
}

export function registerCollaborationLabel(ctx, React) {
  const name = 'conversation.user.text.node';
  if (typeof ctx.uiConversation.userText?.register !== 'function') return;
  ctx.effect(() => ctx.uiConversation.userText.register(collaborationRule), 'harness-enhanced: collaboration header');
  ctx.slots.inject(name, () => ctx.slots.register({ name, key: collaborationRule.id }, function CollaborationLabel({ sessionId, node, raw, useSessions }) {
    const { sender } = node.data;
    const id = collaborationSender(sessionId, sender);
    const title = useSessions(state => id && state.byId[id]?.title);
    const label = typeof title === 'string' && title.replace(/[\r\n\t\u2028\u2029]+/gu, ' ').trim();
    if (!label || label === sender) return raw;
    return React.createElement('span', { title: sender }, '【同机 AI 协作 · ', React.createElement('bdi', null, label), '】');
  }));
}
