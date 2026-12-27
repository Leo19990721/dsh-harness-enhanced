import { setTimeout as delay } from 'node:timers/promises';
import { contextOwner, inputBudget, pressurePlan, trimToolContent, choosePrefix, chooseChunkPrefix, estimatedInput, SUMMARY_CAP } from './compaction-policy.js';

const REBUILD = 'HARNESS_ENHANCED_REBUILD_REQUEST';
const TOO_LARGE = 'HARNESS_ENHANCED_INPUT_TOO_LARGE';
const OVERFLOW = 'CONTEXT_WINDOW_EXCEEDED';
const TRANSIENT = new Set(['TRANSPORT', 'TIMEOUT', 'STREAM_CLOSED']);
const sameRoute = (a, b) => a?.provider === b.provider && a?.model === b.model;
const fail = (code, message) => ({ type: 'finish', reason: { kind: 'error', failure: { code, message } } });
const toolTokens = tools => tools?.length ? Math.ceil(JSON.stringify(tools).length / 4) + 4 : 0;
const managed = route => ['codex', 'fallback'].includes(contextOwner(route));
// Transient diagnostics only; never persist prompts, estimated counts or cancellation text.
const pendingPressure = new WeakMap();
export function activePressure(session, id) {
  const record = pendingPressure.get(session);
  if (!record) return;
  for (let i = session.seq - 1; i >= record.start; i--) {
    const event = session.eventAt(i);
    if (event?.type === 'compaction/end') return;
    if (event?.type === 'compaction/start') return event.data.compactionId === id ? record.value : undefined;
  }
}

/** Price the actual outbound transcript, before any replacement; use the native message estimator. */
export function price(ctx, llmApi, request, info, session) {
  const { toolHistory } = request;
  const projected = llmApi.projectToolUpdates(request.messages, request.tools, info?.toolUpdate, toolHistory);
  const messages = info?.inputModalities && !info.inputModalities.includes('image')
    ? llmApi.projectImagesForTextModel(projected.messages) : projected.messages;
  const images = messages.flatMap(message => message.content.filter(block => block.type === 'image'));
  const pricing = images.length ? ctx.llm.imageRequestPricing(request.provider, request.model) : undefined;
  const imagePrices = pricing?.priceImages(images);
  if (imagePrices && imagePrices.length !== images.length) throw new Error('image price count mismatch');

  let imageIndex = 0;
  const prices = new Map();
  for (const message of messages) {
    let visualTokens = 0;
    const content = message.content.map(block => {
      if (block.type === 'file') return { type: 'text', text: ctx.llm.fileRequestText(block.attachment) };
      if (block.type !== 'image') return block;
      const priced = imagePrices?.[imageIndex++];
      if (!priced) {
        if (!block.offloaded) {
          // The route did not declare an image calculator. Leave a coarse visual allowance.
          const { width, height } = block.attachment;
          visualTokens += Math.max(128, Math.ceil(width / 512) * Math.ceil(height / 512) * 256);
        }
        return block;
      }
      visualTokens += priced.visualTokens;
      return { type: 'text', text: priced.text };
    });
    // The subscription Codex Responses adapter omits plain assistant reasoning.
    // Do not infer that contract for GPT relays, or change the replay sent to
    // the summary engine. A reasoning-only reply emits no message framing.
    const estimate = blocks => ctx.tokenMeter.estimateMessage({ ...message, content: blocks }) + visualTokens;
    if (request.provider === 'codex' && message.role === 'assistant' && content.some(block => block.type === 'reasoning')) {
      const visible = content.filter(block => block.type !== 'reasoning');
      prices.set(message.id, { tokens: visible.length ? estimate(visible) : 0, summaryTokens: estimate(content) });
    } else {
      prices.set(message.id, { tokens: estimate(content) });
    }
  }
  const rows = session.surface.nodes.map(seq => {
    const event = session.eventAt(seq);
    const message = session.deriveEventMessage(event);
    return { seq, event, message, ...(prices.get(message?.id) ?? { tokens: 0 }) };
  });
  const tools = toolTokens(projected.tools);
  const system = rows.reduce((total, row) => total + (row.event.type === 'system/message' ? row.tokens : 0), 0);
  const updates = new Set(info?.toolUpdate ? toolHistory?.updates.map(update => update.messageId) : []);
  const warmThrough = rows.findLastIndex(row => updates.has(row.message?.id));
  return { rows, tools, system, warmThrough, heuristic: tools + rows.reduce((sum, row) => sum + row.tokens, 0) };
}

// Only fallback policies and provider-confirmed overflow may trim old tools.
function planPrunes(ctx, rows, { turn, step }, early, unread) {
  const proposals = [];
  for (const [i, { seq, event, message }] of rows.entries()) {
    if (i >= unread) break;
    if (event.type !== 'tool/result' || !message || event.surfaceOp?.op === 'replace'
      || (event.data.turn === turn && event.data.step >= step - 1)) continue;
    if (early && (message.isError || (event.data.turn === turn && event.data.step >= step - 2))) continue;
    const content = trimToolContent(message.content);
    if (!content) continue;
    const replacement = { ...message, content };
    const before = ctx.tokenMeter.estimateMessage(message);
    const saved = before - ctx.tokenMeter.estimateMessage(replacement);
    if (saved > 0) proposals.push({ seq, event, replacement, before, saved });
  }
  return proposals;
}

// The fallback checkpoint cuts only after a completed older exchange.
function recentExchange(rows, turn, { openTurnStartSeq }) {
  const ends = new Set();
  let reply = rows.length;
  let newerTurn;
  const human = rows.findLastIndex(({ event, seq, message }) => seq < openTurnStartSeq && event.type === 'user/message'
    && message?.source?.kind === 'user' && !message.source.rpcId?.startsWith('local-op:'));
  for (let i = rows.length - 1; i >= 0; i--) {
    const { event, message, seq } = rows[i];
    if (event.type !== 'assistant/message' || event.data.turn >= turn || event.data.turn === newerTurn) continue;
    newerTurn = event.data.turn;
    if (!message || message.content.some(block => block.type === 'tool-call')) continue;
    if (reply === rows.length) reply = i;
    else if (human < 0 || i < human) ends.add(seq);
  }
  return { ends, reply, human };
}

function commitPrunes(session, proposals) {
  session.append(proposals.flatMap(({ seq, event, replacement, before }) => [
    ['compaction/prune', { shadowedRange: { start: seq, end: seq }, shadowedSeqs: [seq], shadowedTokenCount: before }],
    ['tool/result', { ...event.data, message: replacement }, {
      surfaceOp: { op: 'replace', startSeq: seq, endSeq: seq }, sourceEventSeqs: [seq],
    }],
  ]));
}

const budgetOf = ({ provider, model, maxTokens }, window) => inputBudget({ provider, model, window, maxTokens });
// A live instruction protects that message, not every tool result that follows it.
// Keep the most recent tool batch intact until the model has actually seen it.
function inspectSurface(view, { openTurnStartSeq, lastStepStartSeq }, { turn, step }) {
  const spans = [];
  // A stopped turn can have delivered its results to the log without ever
  // having made the following request. Protect the entire unconsumed batch.
  const lastAnswer = view.rows.findLastIndex(row => row.event.type === 'assistant/message');
  const lastResult = view.rows.findLastIndex(row => row.event.type === 'tool/result');
  const unread = lastResult > lastAnswer ? Math.max(0, lastAnswer) : view.rows.length;
  let start = 0;
  let protectedTokens = view.tools;
  for (const [i, { event, message, seq, tokens }] of view.rows.entries()) {
    const source = message?.source?.kind;
    const instruction = event.type === 'user/message' && source !== 'compact-checkpoint'
      && ((source === 'user' && openTurnStartSeq !== null && seq > openTurnStartSeq)
        || (lastStepStartSeq !== null && seq > lastStepStartSeq));
    const recent = (event.type === 'assistant/message' || event.type === 'tool/result')
      && (i >= unread || (event.data.turn === turn && event.data.step >= step - 1));
    const stepContext = lastStepStartSeq !== null && seq > lastStepStartSeq
      && (event.type === 'system/message' || event.type === 'developer/message');
    if (!(i === 0 && event.type === 'system/message') && !stepContext && !instruction && !recent) continue;
    if (start < i) spans.push({ start, stop: i });
    protectedTokens += tokens;
    start = i + 1;
  }
  if (start < view.rows.length) spans.push({ start, stop: view.rows.length });
  const explanation = `预计输入 ${view.total} token，可用 ${view.budget}；系统提示、工具定义、本轮指令和最新结果需保留 ${protectedTokens} token。可缩短本次输入、减少工具，或选上下文更大的模型。`;
  return { spans, protectedTokens, explanation, unread };
}

function summaryFailure(error) {
  const code = error?.failure?.code ?? 'HARNESS_ENHANCED_SUMMARY_FAILED';
  const reason = TRANSIENT.has(code) ? '摘要传输中断' : '上下文摘要失败';
  return { code, message: `${reason}。已完成的压缩会保留，恢复后可继续本轮任务。` };
}

// A restart can change the available tools before the first request. Recover the
// previous prompt and its matching usage, not the new declaration set. Never carry
// the adjustment across a replacement or reuse a shadowed assistant as an anchor.
function replaySample(session, view, header, sessionApi) {
  let anchor;
  for (let seq = session.seq - 1; seq >= 0; seq--) {
    const event = session.eventAt(seq);
    if (!anchor) {
      if (event.surfaceOp?.op === 'replace' || event.type === 'compaction/prune' || event.type === 'image/offload') return;
      if (event.type !== 'assistant/message') continue;
      if (!event.data.usage || event.surfaceOp !== 'append') return;
      anchor = event;
    } else if (event.type === 'request/header') {
      const previous = event.data.header;
      if (!sessionApi.headerEquals({ ...previous, tools: header.tools }, header)) return;
      const index = view.rows.findIndex(row => row.seq === anchor.seq);
      if (index < 0) return;
      const heuristic = view.rows.slice(0, index).reduce((sum, row) => sum + row.tokens, toolTokens(previous.tools));
      return { usage: anchor.data.usage, heuristic };
    }
  }
}

/** One policy per preset scope. This only acts on this scope's own loop-built requests. */
export function installCompaction(ctx, { engine, llmApi, sessionApi, compactionApi, sourceSummary }) {
  if (typeof llmApi.isAgentLoopRequest !== 'function' || typeof llmApi.projectToolUpdates !== 'function'
    || typeof sessionApi.headerEquals !== 'function' || typeof compactionApi.toolPairingBalancedAfter !== 'function') {
    throw new Error('unsupported compaction hooks');
  }
  const lifetime = new AbortController();
  ctx.effect(() => () => lifetime.abort());
  const active = new WeakMap();
  const samples = new WeakMap();
  const diagnostics = new Set();
  const warn = text => ctx.logger.warn(`harness-enhanced-compaction: ${text}`);

  async function snapshot(record, request, { info, window, calibrate = true } = {}) {
    const session = record.agent.session;
    const hasToolUpdates = request.toolHistory?.updates.length || request.tools?.some(tool => tool.deferLoading);
    if (!info && (hasToolUpdates || request.messages.some(message => message.content.some(block => block.type === 'image')))) {
      info = await ctx.llm.resolveModelInfo(request.provider, request.model, request.signal);
    }
    request.signal.throwIfAborted();
    const budget = budgetOf(request, window);
    const view = price(ctx, llmApi, request, info, session);
    const header = session.requestHeader();
    const owner = contextOwner(request);
    const sample = samples.get(session);
    let previous;
    if (calibrate && header && sameRoute(header.config, request)) {
      if (!sample) previous = replaySample(session, view, header, sessionApi);
      else if ((owner === 'codex' || sample.window === window) && sample.generation === session.surface.contentGeneration
        && sessionApi.headerEquals(owner === 'codex' ? { ...sample.header, tools: header.tools } : sample.header, header)) {
        previous = sample;
      }
    }
    const anchor = previous ? view.rows.findLastIndex(row => row.event.type === 'assistant/message') : -1;
    const reply = owner === 'codex' ? view.rows[anchor] : undefined;
    let total = estimatedInput(view.heuristic, previous, reply?.tokens);
    if (previous?.heuristic > 0 && (reply || total > view.heuristic)) {
      // Only the old prefix can be repriced. Even removing all previous tools
      // must not discount newly admitted instructions, results or declarations.
      const output = previous.usage.outputTokens;
      const metered = previous.usage.inputTokens + (previous.usage.cacheReadTokens ?? 0) + (previous.usage.cacheWriteTokens ?? 0);
      if (reply && Number.isSafeInteger(output) && output > 0 && Number.isSafeInteger(metered) && metered > 0) reply.priced = output;
      const correction = total - view.heuristic - (reply?.priced === undefined ? 0 : reply.priced - reply.tokens);
      const prefix = view.rows.slice(0, anchor).reduce((sum,row) => sum + row.tokens, 0);
      const change = Math.max(-prefix, correction);
      total += change - correction;
      const factor = 1 + change / Math.max(1, change < 0 ? prefix : previous.heuristic);
      for (let i = 0; i < anchor; i++) view.rows[i].priced = Math.floor(view.rows[i].tokens * factor);
    }
    return { ...view, ...budget, owner, info, window, header, total };
  }

  async function reduce(record, view, { overflow = false, switchSource, checkOnly = false } = {}) {
    const { agent, request } = record;
    const { session } = agent;
    const signal = AbortSignal.any([record.signal, lifetime.signal]);
    if (view.problem) {
      const key = `${request.provider}/${request.model}: ${view.problem}`;
      if (!diagnostics.has(key)) { diagnostics.add(key); warn(key); }
      if (overflow || !switchSource && Number.isSafeInteger(view.window)) return view.problem;
      return;
    }
    // Before admitting a switch, only trigger if the old conversation alone
    // crosses the destination line. Later we'll see the assembled envelope.
    const plan = pressurePlan(view, { overflow, switchSource });
    if (!plan) return;
    const boundary = ctx.agents.turnBoundaryOf(session);
    const initial = inspectSurface(view, boundary, record);
    if (!switchSource && initial.protectedTokens > view.budget) return initial.explanation;
    if (checkOnly) return view.total > view.budget ? initial.explanation : undefined;

    const early = plan.stage === 'trim' || plan.stage === 'checkpoint';
    const minimumGain = overflow ? Math.max(128, Math.floor(view.total * 0.05))
      : early ? Math.max(1024, Math.floor(view.total * 0.08)) : 0;
    const candidates = view.owner === 'codex' && !overflow ? [] : planPrunes(ctx, view.rows, record, early, initial.unread);
    const saved = candidates.reduce((sum, item) => sum + item.saved, 0);
    const trim = () => {
      if (saved <= minimumGain) return;
      signal.throwIfAborted();
      commitPrunes(session, candidates);
      ctx.logger.info(`harness-enhanced-compaction: tool result trim, ${view.total} → ~${view.total - saved} input tokens`);
      return 'changed';
    };
    if (plan.stage === 'trim' || (saved > minimumGain && view.total - saved <= plan.pruneLimit)) return trim();

    // When moving from a large DeepSeek history to a smaller Codex window,
    // the destination determines pressure but DSH owns the source summary.
    const source = switchSource && sourceSummary?.(agent, switchSource);
    const replayRoute = source?.route ?? switchSource;
    const summaryCap = source?.maxTokens ?? SUMMARY_CAP;
    let warmWindow;
    let warmInfo;
    if (switchSource) {
      const context = session.requestContext();
      warmWindow = sameRoute(context, replayRoute) ? context.contextWindow : undefined;
      if (warmWindow === undefined) {
        try {
          warmInfo = await ctx.llm.resolveModelInfo(replayRoute.provider, replayRoute.model, signal);
          warmWindow = warmInfo?.context?.contextWindow;
        } catch {
          signal.throwIfAborted();
        }
      }
    }

    let currentRequest = request;
    let currentView = view;
    // A tool batch is indivisible, so two adjacent full chunks need not
    // each fill the window. Allow two per source window, never an open retry loop.
    const summaryBudget = budgetOf({ ...(replayRoute ?? request), maxTokens: summaryCap }, switchSource ? warmWindow : view.window).budget;
    if (!summaryBudget) return !switchSource && (overflow || view.total > view.budget) ? initial.explanation : undefined;
    const passLimit = Math.max(8, 2 * Math.ceil(view.total / summaryBudget));
    let changed = false;
    let retried = false;
    for (let pass = 0; pass < passLimit; pass++) {
      const { spans, protectedTokens, explanation } = pass === 0 ? initial : inspectSurface(currentView, boundary, record);
      const { rows, total, budget } = currentView;
      const { ends, reply, human } = recentExchange(rows, record.turn, boundary);
      if (early && !ends.size) return trim();
      const ceiling = overflow ? budget : plan.ceiling;
      if (!switchSource && protectedTokens > budget) return changed ? 'changed' : explanation;

      const summaryRoute = switchSource ? { ...currentRequest, ...replayRoute, maxTokens: summaryCap, signal } : currentRequest;
      const warm = switchSource
        ? await snapshot(record, summaryRoute, { info: warmInfo, window: warmWindow, calibrate: false })
        : currentView;
      if (switchSource && warm.info) warmInfo = warm.info;
      signal.throwIfAborted();

      // Usage calibration covers the whole previous prompt. A small replay region
      // doesn't inherit the entire discrepancy between that prompt and its estimate.
      const auxiliaryBase = Math.max(warm.tools, toolTokens(summaryRoute.tools))
        + (rows[0]?.event.type === 'system/message' ? (warm.rows[0].priced ?? warm.rows[0].tokens) : 0);
      const balancedAfter = seq => (!early || ends.has(seq)) && compactionApi.toolPairingBalancedAfter(session, seq);
      const options = { total, target: plan.target, preferExchange: view.owner === 'codex',
        ceiling, minimumGain: early ? Math.floor(total * 0.10) : overflow ? Math.max(128, Math.floor(total * 0.05)) : 0,
        summaryCap, summaryBudget, auxiliaryBase, warmRows: warm.rows, warmThrough: warm.warmThrough, balancedAfter };
      let range;
      let chunk;
      for (const span of spans) {
        if (!compactionApi.toolPairingBalancedBefore(session, rows[span.start].seq)) continue;
        const bounds = { ...options, ...span };
        // A tighter cut must still include the active tool declaration update;
        // otherwise an addition-only provider replays different tool schemas.
        if (!early && human > span.start && human < span.stop && human > warm.warmThrough) {
          range = choosePrefix(rows, { ...bounds, stop: human });
        }
        if (!early && reply > span.start && reply < span.stop && reply > warm.warmThrough) {
          range ??= choosePrefix(rows, { ...bounds, stop: reply });
        }
        range ??= choosePrefix(rows, bounds);
        if (range) break;
        if (!early && total > ceiling) chunk ??= chooseChunkPrefix(rows, bounds);
      }
      const selection = range ?? chunk;
      if (!selection) {
        if (early) return trim();
        if (changed) return 'changed';
        warn(`没有能安全缩短请求的历史段。${explanation}`);
        if (overflow || !switchSource && total > budget) return explanation;
        return;
      }
      signal.throwIfAborted();
      const generation = session.surface.contentGeneration;
      const compact = async () => {
        const value = { model: request.model, switching: !!switchSource, overflow,
          tokens: switchSource ? total - currentView.tools - currentView.system : total,
          threshold: currentView.threshold, window: currentView.window, part: pass + 1 };
        pendingPressure.set(session, { start: session.seq, value });
        try { return await (source?.engine ?? engine).compactRegion(selection.start, selection.end, agent, signal); }
        finally { pendingPressure.delete(session); }
      };
      try {
        await compact();
      } catch (error) {
        signal.throwIfAborted();
        // Native compaction closes its own failed transaction. Retry just this
        // region once, never a committed checkpoint or the entire user turn.
        const failure = error?.failure;
        if (switchSource || retried || (!overflow && total <= budget) || session.surface.contentGeneration !== generation
          || !TRANSIENT.has(failure?.code)) throw error;
        const policy = ctx.llm.providerRetryPolicy(request.provider);
        const wait = failure.providerRetryAfterMs ?? policy.initialDelayMs;
        if (wait > policy.maxDelayMs || (policy.mode === 'normal'
          && (policy.maxRetries === 0 || !policy.retryableCodes.includes(failure.code)))) throw error;
        retried = true;
        await delay(wait, undefined, { signal });
        if (session.surface.contentGeneration !== generation) throw error;
        await compact();
      }
      if (range) return 'changed';
      changed = true;
      const nextRequest = { ...currentRequest, messages: session.deriveMessages(), toolHistory: session.toolHistory(), signal };
      const nextView = await snapshot(record, nextRequest, { info: currentView.info, window: currentView.window, calibrate: false });
      signal.throwIfAborted();
      if (nextView.problem || !(nextView.total < currentView.total)) {
        warn(`分段压缩未能继续缩短请求（${currentView.total} → ${nextView.total}），中止继续分段。`);
        return 'changed';
      }
      currentRequest = nextRequest;
      currentView = nextView;
      if (currentView.total <= ceiling) return 'changed';
    }
    return changed ? 'changed' : undefined;
  }

  ctx.on('agent/pre-step', async (payload, next) => {
    const decision = await next();
    if (decision.kind === 'enter' && managed(payload.modelSelection)) {
      const { agent, turn, step, signal } = payload;
      const previous = active.get(signal);
      active.set(signal, { agent, turn, step, signal, overflowTried: previous?.turn === turn && previous.overflowTried });
    } else if (decision.kind === 'enter') {
      active.delete(payload.signal);
      samples.delete(payload.agent.session);
    }
    return decision;
  });

  // rc.5 retains this seam for the existing native model-switch behavior. Only
  // use it before admission, so the original failed-message proof still works.
  ctx.on('agent/request', async ({ signal }, next) => {
    const config = await next();
    const record = active.get(signal);
    const session = record?.agent.session;
    const previous = session?.requestHeader();
    if (!previous || sameRoute(previous.config, config) || signal.aborted || lifetime.signal.aborted
      || !managed(config)) return config;
    let generation;
    try {
      const request = { ...config, signal, tools: previous.tools, messages: session.deriveMessages(), toolHistory: session.toolHistory() };
      record.request = request;
      const info = await ctx.llm.resolveModelInfo(config.provider, config.model, signal);
      request.maxTokens ??= info.defaultMaxTokens;
      const view = await snapshot(record, request, { info, window: info.context?.contextWindow, calibrate: false });
      generation = session.seq;
      await reduce(record, view, { switchSource: previous.config });
    } catch (error) {
      signal.throwIfAborted();
      // Keep the recovery route unchanged for same-provider switches: only a genuine,
      // closed native compaction attempt before input admission can produce this failure code.
      const closed = session.seq > 0 ? session.eventAt(session.seq - 1) : undefined;
      let hasClosedFailure = false;
      if (generation !== undefined && closed?.type === 'compaction/end' && closed.data.error !== undefined) {
        for (let seq = session.seq - 2; seq >= generation; seq--) {
          const event = session.eventAt(seq);
          if (event?.type === 'compaction/start' && event.data.compactionId === closed.data.compactionId) {
            hasClosedFailure = true;
            break;
          }
        }
      }
      if (hasClosedFailure) {
        if (previous.config.provider === config.provider) {
          throw new llmApi.LlmError('切换模型前的上下文摘要失败。可取回尚未发送的文字后重试。', 'MODEL_SWITCH_COMPACTION_FAILED', { cause: error });
        }
        warn(`跨服务商切换（${previous.config.provider} → ${config.provider}）预压缩失败，将交由目标模型接力压缩。`);
      } else {
        warn('切换模型预检未完成，将按实际请求检查。');
      }
    }
    return config;
  }, { prepend: true });

  ctx.on('llm/stream', async function* (request, next) {
    const record = request.signal && active.get(request.signal);
    if (!record || lifetime.signal.aborted || !managed(request)
      || record.agent.session.id !== request.sessionId || !llmApi.isAgentLoopRequest(request)) {
      yield* next();
      return;
    }
    const session = record.agent.session;
    const context = session.requestContext();
    const window = sameRoute(context, request) ? context.contextWindow : undefined;
    const generation = session.surface.contentGeneration;
    record.request = request;
    record.dispatched = false;
    record.view = undefined;
    let outcome;
    try {
      record.view = await snapshot(record, request, { window });
      const checkOnly = record.checked;
      record.checked = true;
      outcome = await reduce(record, record.view, { checkOnly });
    } catch (error) {
      request.signal.throwIfAborted();
      record.summaryFailure = summaryFailure(error);
      warn(record.summaryFailure.message);
    }
    request.signal.throwIfAborted();
    if (session.surface.contentGeneration > generation) {
      record.localCode = REBUILD;
      yield fail(REBUILD, 'Rebuild the request from the committed compaction surface.');
      return;
    }
    if (record.summaryFailure && record.view?.total > record.view?.budget) {
      const { code, message } = record.summaryFailure;
      record.localCode = code;
      yield fail(code, message);
      return;
    }
    if (outcome && outcome !== 'changed') {
      record.localCode = TOO_LARGE;
      yield fail(TOO_LARGE, outcome);
      return;
    }
    record.dispatched = true;
    let usage;
    for await (const chunk of next()) {
      if (chunk.type === 'usage') usage = chunk.usage;
      if (chunk.type === 'finish' && !['error', 'aborted'].includes(chunk.reason.kind)) {
        if (usage && record.view?.header) {
          samples.set(session, { usage, heuristic: record.view.heuristic, header: record.view.header, window, generation });
        } else samples.delete(session);
      }
      yield chunk;
    }
  });

  // Older loops report failed attempts separately. Newer ones dispatch a
  // single finish waterfall for both successful and failed attempts.
  async function recover({ signal, agent, turn, step }, failure, next) {
    const record = active.get(signal);
    if (!record || signal.aborted || !failure?.code || record.agent !== agent || record.turn !== turn || record.step !== step) return next();
    if (record.dispatched === false && record.localCode === failure.code) {
      record.localCode = undefined;
      return failure.code === REBUILD ? { kind: 'retry' } : undefined;
    }
    if (failure.code !== OVERFLOW || !record.dispatched || lifetime.signal.aborted) return next();
    // Own this one exact failure to keep an 'always retry' provider policy
    // from resending the oversized request unchanged.
    if (record.overflowTried || !record.view) return;
    record.overflowTried = true;
    record.checked = true;
    const session = record.agent.session;
    const before = session.surface.replaceGeneration;
    let outcome;
    try {
      outcome = await reduce(record, record.view, { overflow: true });
    } catch (error) {
      if (signal.aborted) return;
      throw llmApi.LlmError.fromFailure(summaryFailure(error));
    }
    if (signal.aborted) return;
    if (session.surface.replaceGeneration > before) return { kind: 'retry' };
    if (outcome && outcome !== 'changed') {
      throw llmApi.LlmError.fromFailure({ ...failure, message: `${failure.message}\n${outcome}` });
    }
  }
  ctx.on('agent/request-error', (payload, next) => recover(payload, payload.failure, next), { prepend: true });
  ctx.on('agent/request-finish', (payload, next) => payload.reason?.kind === 'error'
    ? recover(payload, payload.reason.failure, next) : next(), { prepend: true });
}
