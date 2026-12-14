// The preset keeps its own compaction realm, /compact command and native pruner.
// This small entry point can start the stock backend even if the policy fails to load.
import BasicCompactionEngine from '@deepseek-ai/dsh-compaction-basic';

// The documented summarize hook owns only the auxiliary call. The native
// region transaction still owns validation, shrink checks, framing and storage.
async function summarize(ctx, config, input, agent, signal, { BlockAssembler, contentHasImage, LlmError }, { summaryMessages, summaryDeclarations }) {
  const latest = agent.session.requestHeader()?.config;
  const options = agent.options;
  const conversation = latest?.provider && latest.model ? latest : options;
  const policy = config.modelPolicies.find(row => row.provider === conversation.provider && row.model === conversation.model);
  const configuredProvider = policy?.summarizationProvider ?? config.summarizationProvider;
  const configuredModel = policy?.summarizationModel ?? config.summarizationModel;
  const provider = configuredProvider || (latest ?? options).provider;
  const model = configuredProvider ? configuredModel : (latest ?? options).model;
  if (!provider || !model) throw new Error('no provider/model available for summarization: set both BasicCompactionConfig summarization fields, route one request, or set both AgentOptions fields');
  const maxTokens = policy?.maxTokens ?? config.maxTokens;
  const history = agent.session.toolHistory();
  // Check current capabilities before replaying a saved effort: pinned routes,
  // changed defaults and retired levels must not break /compact on resume.
  let info;
  if (!configuredProvider && provider === 'codex' && model === latest?.model && latest.provider === provider
    && (latest.reasoningEffort || history?.updates?.length)) {
    try { info = await ctx.llm.resolveModelInfo(provider, model, signal); }
    catch { signal?.throwIfAborted(); }
  }
  const effort = info?.reasoning?.efforts?.find(row => row.id === latest?.reasoningEffort)?.id;
  const assembler = new BlockAssembler();
  for await (const chunk of ctx.llm.stream({
    provider, model, maxTokens, messages: summaryMessages(input.messages, agent.session.header.origin === 'subagent'),
    ...summaryDeclarations(input, history, info?.toolUpdate),
    ...(effort === undefined ? {} : { reasoningEffort: effort }),
    sessionId: agent.session.id, purpose: 'compaction', ...(signal === undefined ? {} : { signal }),
  })) assembler.push(chunk);

  const finish = assembler.finish;
  if (finish.kind === 'error' || finish.kind === 'aborted') throw LlmError.fromFailure(finish.failure);
  if (finish.kind === 'max-tokens') {
    const error = new Error('summarization truncated at the token cap (incomplete checkpoint)');
    error.code = 'MAX_TOKENS';
    throw error;
  }
  const rawOutput = assembler.blocks();
  if (contentHasImage(rawOutput)) throw new LlmError('compaction summary cannot contain image output', 'UNSUPPORTED_CONTENT');
  const summary = rawOutput.filter(block => block.type === 'text');
  if (!summary.some(block => block.text.trim())) throw new Error('summarization produced no text summary content');
  return { summary, rawOutput, llmStreamCall: true, provider, model, maxTokens,
    ...(assembler.usage === undefined ? {} : { usage: assembler.usage }) };
}

export const name = 'harness-enhanced-compaction';
export const inject = ['llm', 'sessions', 'tokenMeter', 'agents'];

export async function apply(ctx, { enhanced = true, ...config } = {}) {
  let policy;
  let manual;
  let backend;
  try {
    if (enhanced) {
      const [llmApi, rules] = await Promise.all([
        import('@deepseek-ai/dsh-llm'), import('./compaction-policy.js'),
      ]);
      const { SUMMARY_CAP } = rules;
      class GovernedCompaction extends BasicCompactionEngine {
        summarize(input, agent, signal) {
          return summarize(this.ctx, this.config, input, agent, signal, llmApi, rules);
        }
      }
      if (config.auto === false) {
        manual = ctx.plugin(GovernedCompaction, config);
        await manual;
        return;
      }
      const [{ installCompaction }, session, compactionApi] = await Promise.all([
        import('./compaction.js'), import('@deepseek-ai/dsh-session'), import('@deepseek-ai/dsh-compaction'),
      ]);
      // Request header equality moved with the Session Store, not the event types.
      const sessionApi = typeof session.headerEquals === 'function' ? session : await import('@deepseek-ai/dsh-session-store');
      // Both paths use the same summarizer. The command retains its native
      // settings; only the isolated automatic engine uses the smaller cap.
      manual = ctx.plugin(GovernedCompaction, { ...config, auto: false });
      await manual;
      backend = ctx.isolate('compaction').plugin(GovernedCompaction, { auto: false, maxTokens: SUMMARY_CAP });
      await backend;
      const engine = backend.ctx.get('compaction');
      if (!engine) throw new Error('automatic compaction engine unavailable');
      policy = ctx.plugin({
        name: 'harness-enhanced-compaction-policy',
        apply(scope) { installCompaction(scope, { engine, llmApi, sessionApi, compactionApi }); },
      });
      await policy;
      return;
    }
  } catch {
    await policy?.dispose();
    await backend?.dispose();
    await manual?.dispose();
    ctx.logger.warn('harness-enhanced-compaction: 新策略未能启动，使用原生压缩。');
  }
  await ctx.plugin(BasicCompactionEngine, config);
}
