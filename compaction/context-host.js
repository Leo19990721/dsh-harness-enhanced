import { inputBudget } from './compaction-policy.js';
import { activePressure, price } from './compaction.js';

const isSessionId = id => typeof id === 'string' && /^[A-Za-z0-9_-]{1,200}$/.test(id);
const isCompactionId = id => typeof id === 'string' && /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(id);

// Read only the selected route of an already loaded local session. No prompt,
// generation, history fetch, session activation or client-supplied model to resolve.
export async function previewSwitch(ctx, agent, llmApi, signal) {
  const session = agent.session;
  const previous = session.requestHeader();
  const target = agent.model.current();
  if (!previous || target?.provider !== 'codex' || (previous.config.provider === target.provider
    && previous.config.model === target.model)) return;
  const seq = session.seq;
  const info = await ctx.llm.resolveModelInfo(target.provider, target.model, signal);
  signal.throwIfAborted();
  if (seq !== session.seq) return;
  const window = info.context?.contextWindow;
  const { threshold } = inputBudget({ ...target, window });
  if (!threshold) return;
  const request = { ...target, tools: previous.tools, messages: session.deriveMessages(), toolHistory: session.toolHistory() };
  const view = price(ctx, llmApi, request, info, session);
  return { model: target.model, window, threshold, tokens: view.heuristic - view.tools - view.system };
}

export function registerContextHost(ctx) {
  ctx.inject(['connection', 'agents', 'llm', 'tokenMeter'], scope => {
    let pending = 0;
    const lifetime = new AbortController();
    scope.effect(() => () => lifetime.abort());
    scope.connection.fetch.register({
      path: '/api/harness-compaction.context', methods: ['GET'], requestBody: 'buffered',
      async fetch(request) {
        const headers = { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' };
        const absent = () => new Response(null, { status: 204, headers });
        const params = new URL(request.url).searchParams;
        const id = params.get('sessionId'), compact = params.get('compactionId');
        if (!isSessionId(id) || (compact !== null && !isCompactionId(compact)) || params.size !== (compact ? 2 : 1)) return absent();
        const agent = scope.agents.get(id);
        if (!agent || ![undefined, 'rewind'].includes(agent.session.header.origin)) return absent();
        if (compact) {
          const value = activePressure(agent.session, compact);
          return value ? Response.json(value, { headers }) : absent();
        }
        if (pending >= 2) return absent();
        pending++;
        try {
          const signal = AbortSignal.any([request.signal, lifetime.signal, AbortSignal.timeout(5000)]);
          const value = await previewSwitch(scope, agent, await import('@deepseek-ai/dsh-llm'), signal);
          return value && !signal.aborted && scope.agents.get(id)?.session === agent.session
            ? Response.json(value, { headers }) : absent();
        } catch { return absent(); }
        finally { pending--; }
      },
    });
  });
}
