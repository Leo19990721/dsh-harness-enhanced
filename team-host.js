import { createTeamHub, openTeamDomain } from './team-hub.js';
import { teamOverviewTool, teamUpdateTool } from './team-workflow.js';
import { installTeamFollowup } from './team-followup.js';
import { agentReadTool } from './team-read.js';
import { teamAssignTool } from './team-dispatch.js';
import { isSessionId } from './failure-proof.js';

export const name = 'harness-team';
export const inject = ['tools', 'agents', 'subagents', 'sessionQuery', 'systemPrompt', 'sessionProjections', 'workingDirectory'];

const LEAD = `Team lead: own understanding, coordination and delivery. Verify original material and latest decisions yourself; briefly state the approach. Clarify consequential uncertainty, otherwise proceed within scope. Use team_overview and team_assign for independently deliverable work. Reuse the named specialist for changes; relay corrections, don't take their work back. Shared tasks track commitments; Todo tracks immediate steps. Handle simple answers directly. Verify results against the request. Return defects to the owner. Use team_update accept, then promptly show each result with the agreed delivery line verbatim. Before stopping, reconcile open commitments and decisions. Respect pauses. No polling.`;
const MEMBER = `Team specialist: own the assigned outcome through verification and revisions. Check original user material and corrections via agent_read. Flag conflicting assumptions. Coordinate details directly with peers; tell lead about decisions and blockers. Use the assigned ref with team_update submit for concrete results and evidence; report promptly. A submission is not lead acceptance. Respect scope and pauses.`;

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
          if (m?.revision === t.revision) rows[t.id] = { revision:t.revision, priority:m.priority, phase:m.phase };
        }
        return Response.json(rows,{headers});
      } catch { return absent(); }
    } });
}

export async function apply(ctx) {
  ctx.tools.register(agentReadTool(ctx));
  ctx.inject(['agentTeams','storageDomain'], async scope => {
    const { AgentToolRegistry } = await import('@deepseek-ai/dsh-tools/pipeline');
    const domain = await openTeamDomain(scope);
    const hub = createTeamHub(scope, domain.table('roots'));
    scope.effect(() => async () => { await hub.close(); await domain.close(); });
    installTeamTools(scope, hub, AgentToolRegistry);
    installTeamFollowup(scope, hub);
    scope.inject(['connection'], local => registerTeamLabels(local, hub));
  });
}
