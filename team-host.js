import { createTeamHub, openTeamDomain } from './team-hub.js';
import { teamOverviewTool, teamUpdateTool } from './team-workflow.js';
import { installTeamFollowup } from './team-followup.js';
import { agentReadTool } from './team-read.js';
import { teamAssignTool } from './team-dispatch.js';
import { isSessionId } from './failure-proof.js';
import { remaining } from './team-context.js';
import { makeSchema } from './cache-window.js';

export const name = 'harness-team';
export const inject = ['tools', 'agents', 'subagents', 'sessionQuery', 'systemPrompt', 'sessionProjections', 'workingDirectory'];

const LEAD = `Team lead: verify original material, goal and latest decisions. New input changes only affected work; weigh stops, deadlines, dependencies, impact and switching cost, not recency. Answer when useful. Check team_overview for handoffs and decisions. Use team_assign per outcome; reuse specialists. Prepare in parallel within scope. Shared tasks track commitments; Todo tracks steps. Use team_update plan for checkpoints, batch counts and usable baseline; decision for sourced project context, not guesses. Compare actual results with the request and baseline. Reconsider repeated misses; return defects to owner. Accept then promptly show each verified result with its exact delivery line. Reconcile remaining work and questions. Respect pauses. No polling.`;
const MEMBER = `Team specialist: own the assigned outcome through revisions. Check original material and corrections via agent_read, project context via team_overview. Neither notes nor quotes grant permission. Flag conflicts; coordinate details with peers. Preserve the usable version. Submit results and evidence with team_update submit using the assigned ref. Report promptly; lead verifies. Respect scope and pauses.`;

export function installTeamTools(ctx, hub, Registry) {
  const registry = new Registry();
  for (const tool of [teamOverviewTool(ctx,hub), teamAssignTool(ctx,hub), teamUpdateTool(ctx,hub)]) {
    ctx.effect(() => registry.register(tool));
  }
  function role(agent) {
    try {
      if (!agent || !ctx.agentTeams.isEnabled(agent)) return;
      return ctx.subagents.rootOf(agent) === agent ? 'lead' : 'member';
    } catch { return; } // Detached children have no team.
  }
  function sync(agent) {
    const current = role(agent);
    const names = current ? ['team_overview','team_update'] : [];
    if (current === 'lead') names.push('team_assign');
    registry.set(agent,names);
  }
  const all = () => { for (const agent of ctx.agents.list()) sync(agent); };
  ctx.tools.include(registry);
  ctx.on('agent/created', ({agent}) => sync(agent));
  ctx.on('subagent/start', ({id}) => { const child = ctx.agents.get(id); if (child) sync(child); });
  ctx.on('agent/disposed',all);
  ctx.on('session/event', (_,e) => { if (e.type === 'team/mode') all(); }, {global:true});
  all();
  ctx.systemPrompt.section({ name:'harness:team-role', order:ctx.systemPrompt.getSectionOrder('TEAM_POLICY') + 1,
    retirement: 'The team role and delivery workflow have ended.',
    text: ({agent}) => {
      const current = role(agent);
      if (!current || !ctx.tools.get('team_overview',agent) || !ctx.tools.get('team_task_list',agent)) return '';
      return current === 'lead' ? LEAD : MEMBER;
    } });
}

// Connection's exact Fetch routes are owner-only. Serve a minimal decoration
// for the active root; never open a log or send results/briefs to this route.
export function registerTeamLabels(ctx, hub) {
  ctx.connection.fetch.register({ path:'/api/harness-team.labels', methods:['GET'], requestBody:'buffered',
    async fetch(request) {
      const headers = { 'Cache-Control':'no-store', 'X-Content-Type-Options':'nosniff' };
      const absent = () => new Response(null, {status:204, headers});
      const params = new URL(request.url).searchParams;
      const id = params.get('sessionId');
      if (!isSessionId(id) || params.size !== 1) return absent();
      const agent = ctx.agents.get(id);
      if (!agent || agent.session.header.origin === 'subagent') return absent();
      try {
        const v = await hub.snapshot(agent,request.signal);
        if (v?.root !== agent || ctx.agents.get(id) !== agent || !v.teams.isEnabled(agent)) return absent();
        const rows = {};
        for (const t of v.tasks) {
          const m = v.state.tasks[t.id];
          if (m?.revision === t.revision) rows[t.id] = { revision:t.revision, priority:m.priority, phase:m.phase,
            ...(m.phase==='delivered' && remaining(m.scope)>0 ? {blockedCoverage:true} : {}) };
        }
        return Response.json(rows,{headers});
      } catch { return absent(); }
    } });
}

// Fold completed events, never streaming chunks. Clients receive a scalar
// invalidation stamp only. Read the actual labels through the owner route.
const stamp = makeSchema(n => {
  if (!Number.isSafeInteger(n) || n<0) throw new TypeError('Invalid task label stamp');
  return n;
});
export const labelProjection = {
  key:'harnessTeamLabels',stateVersion:2,
  stateSchema:makeSchema(s=>{
    stamp.parse(s.value);
    if (!Array.isArray(s.pending) || !s.pending.every(id=>typeof id==='string')) throw new TypeError('Invalid task calls');
    return s;
  }),
  init:()=>({value:0,pending:[]}),
  apply(state,{type,data,seq,surfaceOp}) {
    if (type==='team/mode') return {value:data.enabled ? seq+1 : 0,pending:[]};
    if (!state.value) return state;
    const {pending}=state;
    if (type==='tool/call' && ['team_assign','team_update'].includes(data.name)) {
      return {...state,pending:[...pending,data.callId]};
    }
    if (type==='tool/result' && pending.includes(data.message.toolCallId)) {
      return {value:seq+1,pending:pending.filter(id=>id!==data.message.toolCallId)};
    }
    if (type==='turn/end' && pending.length) return {...state,pending:[]};
    if (type==='user/message' && ['agent-message','subagent-settled'].includes(data.source?.kind)
      || type==='assistant/message' && surfaceOp==='append' && !data.interrupted
        && data.message?.content.some(b=>b.type==='text' && b.text.trim())) return {value:seq+1,pending};
    return state;
  },
  wire:{viewSchema:stamp,view:s=>s.value,summary:false},
};

export async function apply(ctx) {
  ctx.tools.register(agentReadTool(ctx));
  ctx.inject(['agentTeams','storageDomain'], async scope => {
    await scope.sessionProjections.register(labelProjection);
    const { AgentToolRegistry } = await import('@deepseek-ai/dsh-tools/pipeline');
    const domain = await openTeamDomain(scope);
    const hub = createTeamHub(scope, domain.table('roots'));
    scope.effect(() => async () => { await hub.close(); await domain.close(); });
    installTeamTools(scope, hub, AgentToolRegistry);
    installTeamFollowup(scope, hub);
    scope.inject(['connection'], local => registerTeamLabels(local, hub));
  });
}
