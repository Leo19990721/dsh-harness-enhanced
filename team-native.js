import { randomUUID } from 'node:crypto';

export function permitsNative(ctx, exec, name, args) {
  const definition = exec.agent && ctx.tools.get(name,exec.agent);
  return !!definition && !exec.parent && (!exec.toolStep || exec.toolStep.declares(definition))
    && !ctx.tools.checkGuards?.({ ...exec, name, definition, arguments:args });
}

// For derived summaries there is no native operation to dispatch. Honour a
// stricter policy on the backing read too. Never simulate an approval: defer
// to the actual native tool whenever that access would require interaction.
export async function nativeAllowed(ctx, exec, name, args) {
  if (!permitsNative(ctx,exec,name,args)) return false;
  if (!ctx.waterfall) return !exec.token; // isolated non-Cordis test harness
  try {
    const { scopeTarget } = await import('@deepseek-ai/dsh-scope');
    const definition = ctx.tools.get(name,exec.agent);
    const request = Object.freeze({ ...exec, name, definition, callId:randomUUID(), arguments:Object.freeze({...args}) });
    const gate = await ctx.waterfall(scopeTarget(ctx.tools,exec.agent), 'tools/pre-execute',request,
      async () => ({kind:'allow'}));
    return !exec.signal.aborted && gate?.kind === 'allow' && definition === ctx.tools.get(name,exec.agent)
      && permitsNative(ctx,exec,name,args);
  } catch { return false; }
}

// A composite action uses the caller's *declared* native entry. Re-enter the
// policy pipeline, not the definition's execute() method or a service backdoor.
export async function callNative(ctx, exec, name, args) {
  const { agent, signal, toolStep } = exec;
  signal.throwIfAborted();
  const entry = agent && ctx.tools.get(name, agent);
  if (!entry || exec.parent || toolStep && !toolStep.declares(entry)) {
    throw Object.assign(new Error(`Use the available native ${name} entry directly.`), { code: 'UNKNOWN_TOOL' });
  }
  const id = randomUUID();
  const batch = await ctx.tools.execute({ agent, signal, toolStep,
    calls: [{ type: 'tool-call', name, id, arguments: JSON.stringify(args) }] });
  for (const message of batch.additionalContexts) exec.deferContext(message);
  if (batch.concluded) exec.concludeTurn();
  const result = batch.results.find(r => r.callId === id)?.result;
  if (!result || result.isError) {
    const code = result?.error?.info?.code || 'TEAM_OUTCOME_UNKNOWN';
    throw Object.assign(new Error(`${name}: ${code}. Recheck the board before retrying.`), { code });
  }
  return result.value;
}
