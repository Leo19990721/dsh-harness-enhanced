import { makeSchema } from './cache-window.js';
import { createHash } from 'node:crypto';
import { isDirectOwnerInput, isForeignSource } from './turn-source.js';
import { ownerRequest } from './team-hub.js';

// A replayable index into this session, not a parallel goal database. Only
// successful native tool records are materialized; no message bodies in state.
const ASK = 'ask_user_question', MARK = 'goal_checkpoint';
const initial = cut => ({cut, id:'', rev:0, scope:'', waiting:false, active:false, round:0, start:-1, owner:-1, origin:-1, plan:-1, mark:-1,
  turn:-1, lane:'none', pending:[], cards:[]});
const offset = n => Number.isSafeInteger(n) && n >= -1;
const schema = makeSchema(s => {
  if (!s || typeof s.id !== 'string' || typeof s.scope!=='string' || typeof s.waiting!=='boolean' || typeof s.active!=='boolean'|| !offset(s.round) || !['none','owner','round','handoff','other'].includes(s.lane)
      || !['cut','rev','start','owner','origin','plan','mark','turn'].every(k => offset(s[k]))
      || !Array.isArray(s.pending) || s.pending.length > 16 || !s.pending.every(x => Array.isArray(x)
        && typeof x[0]==='string' && [ASK,MARK].includes(x[1]) && offset(x[2]) && typeof x[3]==='boolean')
      || !Array.isArray(s.cards) || s.cards.length>4 || !s.cards.every(x => Array.isArray(x) && x.length===2 && x.every(offset))) {
    throw new TypeError('Invalid goal progress index');
  }
  return s;
});
function resultOf(e) {
  const d=e?.data, msg=d?.message ?? d;
  if (!msg || d.error || msg.isError) return;
  const text=msg.content?.find?.(x=>x.type==='text')?.text;
  if (typeof text!=='string' || text.length>65536) return;
  try { return JSON.parse(text); } catch { return; }
}
function argsOf(event) {
  const raw=event?.data?.arguments;
  if (typeof raw==='object') return raw;
  try { return JSON.parse(raw); } catch { return; }
}
function fold(s,e) {
  const {seq,type,data:d}=e;
  if(seq<s.cut)return s;
  if(type==='turn/start'||type==='turn/end')return {...s,turn:type==='turn/start'?seq:-1,owner:-1,lane:'none',pending:s.pending.filter(x=>x[3])};
  if(type==='goal/change') {
    const g=d.goal;
    if(!g || g.phase==='complete')return {...initial(s.cut),turn:s.turn,owner:s.owner,lane:s.lane};
    const scope=createHash('sha256').update(g.objective).digest('hex');
    if(d.operation==='create'||g.id!==s.id)return {...initial(s.cut),id:g.id,rev:g.revision,scope,active:g.phase==='active',start:seq,
      origin:s.owner,turn:s.turn,owner:s.owner,lane:s.lane};
    // Re-arming changes the execution revision, not the original commission.
    // An actual objective edit invalidates all old guidance and open cards.
    return {...s,rev:g.revision,scope,active:g.phase==='active',
      pending:d.operation==='edit'&&s.scope===scope?s.pending.filter(r=>r[3]):[],
      waiting:d.operation==='edit'&&s.scope===scope&&s.waiting,
      ...(s.lane==='round' && {lane:'other',round:0}),
      ...(s.scope!==scope && {start:seq,mark:-1,plan:-1,cards:[]})};
  }
  if(type==='user/message' && e.surfaceOp==='append'){
    const src=d.source;
    if(isDirectOwnerInput(src))return {...s,owner:seq,lane:'owner'};
    if(isForeignSource(src)||['user','schedule','webhook'].includes(src?.kind))return {...s,lane:'other'};
    if(s.lane==='none' && src?.kind==='goal' && src.goalId===s.id && src.revision===s.rev && offset(src.round) && src.round>0)return {...s,lane:'round',round:src.round};
    if(s.lane==='none' && src?.kind==='plugin:harness-restart')return {...s,lane:'handoff'};
  }
  if(!s.id || !s.active || s.turn<0)return s;
  const eligible=!s.waiting && ['round','owner','handoff'].includes(s.lane);
  if(type==='todo/write' && eligible)return {...s,plan:seq};
  if(type==='tool/call'||type==='tool/ptc-dispatch-start'){
    const id=d.subCallId??d.callId;
    if(!eligible || ![MARK,ASK].includes(d.name) || typeof id!=='string' || !id || id.length>256)return s;
    if(s.pending.some(x=>x[0]===id))return {...s,pending:s.pending.filter(x=>x[0]!==id)};
    return {...s,pending:[...s.pending.slice(-15),[id,d.name,seq,false]]};
  }
  if(!s.pending.length)return s;
  const late=type==='user/message' && e.surfaceOp==='append' && d.source?.kind==='user-question-reply';
  const id=late?d.source.callId:type==='tool/result'?d.message?.toolCallId:type==='tool/ptc-dispatch'?d.subCallId:null;
  const row=s.pending.find(x=>x[0]===id && x[3]===late);
  if(!row)return s;
  const rest={...s,pending:s.pending.filter(x=>x!==row)};
  if(type==='tool/ptc-dispatch' && d.name!==row[1] || !late && !eligible)return rest;
  const value=resultOf(e);
  if(row[1]===MARK)return value?.ok===true && value.goal_id===s.id && value.revision===s.rev
    ? {...rest,mark:seq,waiting:typeof value.waitFor==='string'&&!!value.waitFor} : rest;
  if(!late && value?.pending===true)return {...rest,pending:[...rest.pending,[id,ASK,row[2],true]]};
  if(late && (d.source.outcome!=='answered'||value?.callId!==id||value?.tool!==ASK))return rest;
  if(!Array.isArray(value?.answers)||!value.answers.some(a=>Array.isArray(a?.selected)&&a.selected.length||typeof a?.custom==='string'&&a.custom.trim()))return rest;
  return {...rest,cards:[...s.cards.slice(-3),[row[2],seq]]};
}
export const progressProjection={key:'harnessGoalProgress',stateVersion:1,stateSchema:schema,init:(_,cut)=>initial(cut),apply:fold};

// Card replies carry no owner principal. Include source offsets and option
// indices, not free text or labels that could leak secrets or grant authority.
function card(session,[call,reply]){
  const qs=argsOf(session.eventAt(call))?.questions,answers=resultOf(session.eventAt(reply))?.answers;
  if(!Array.isArray(qs)||!Array.isArray(answers)||!qs.length||qs.length!==answers.length||qs.length>32
    ||new Set(qs.map(q=>q?.id)).size!==qs.length)return;
  const choices=[];
  for(const [i,q] of qs.entries()){
    if(typeof q?.id!=='string'||!q.id)return;
    const a=answers.find(x=>x?.id===q.id);
    if(!Array.isArray(a?.selected)||a.selected.some(x=>typeof x!=='string')||a.custom!==undefined&&typeof a.custom!=='string')return;
    if(!a.selected.length&&!a.custom?.trim())continue;
    const options=Array.isArray(q.options)?q.options:[];
    const picked=a.selected.map(label=>{
      const indices=options.flatMap((o,j)=>typeof o?.label==='string' && (o.label===label || o.label.replace(/ \(Recommended\)$/u,'')===label)?[j+1]:[]);
      return indices.length===1?indices[0]:'?';
    });
    choices.push({question:i+1,options:picked.slice(0,8),...(a.custom?.trim()&&{custom:true})});
  }
  if(choices.length)return {call,reply,choices:choices.slice(0,6)};
}
export function readProgress(session,s,g) {
  if(!g || !s || g.id!==s.id || g.revision!==s.rev || g.phase==='complete' || s.start<session.inheritedEventCount)return;
  const data={};
  if(s.origin>=s.cut)data.requestSeq=s.origin;
  if(s.plan>s.start)data.todoSeq=s.plan;
  const cards=s.cards.map(row=>card(session,row)).filter(Boolean);
  if(cards.length)data.cardRefs=cards;
  const m=s.mark>s.start && resultOf(session.eventAt(s.mark));
  if(m?.ok && m.goal_id===g.id && typeof m.verified==='string' && typeof m.next==='string'){
    data.progress={seq:s.mark,verified:m.verified.slice(0,480),next:m.next.slice(0,320)};
    if(s.waiting && typeof m.waitFor==='string' && g.phase==='active' && g.activation==='disarmed')data.waitFor=m.waitFor.slice(0,320);
  }
  return Object.keys(data).length ? data : undefined;
}

// Capture exact scope registrations, never infer authorization from SDK text.
// A nested call must also pass the native program dispatcher and its guards.
export function nestedBindings(tools,step,name=MARK){
  if(!step?.agent || !tools.getRegistration || !step.declarations.some(t=>t.name==='run_code' && tools.get(t.name,step.agent)===t))return;
  const entries=['get_goal','update_goal',name].map(key=>tools.getRegistration(key,step.agent));
  if(entries.every(Boolean))return entries;
}

function permitted(ctx,exec,name,pinned){
  const {agent,signal,toolStep:step}=exec,{agents,tools}=ctx;
  if(!agent || agent.session.header.origin==='subagent' || agent.status!=='running' || agents.get(agent.id)!==agent
    || agents.currentInitiator()!==agent || signal.aborted || step?.agent!==agent)return false;
  if(exec.parent){
    const entries=pinned.get(step);
    return !!entries && !!nestedBindings(tools,step,name)?.every((entry,i)=>entry===entries[i]);
  }
  return ['get_goal','update_goal',name].every(key=>{
    const entry=tools.get(key,agent);
    return entry && step.declares(entry);
  });
}

// Only the latest direct owner message can cancel a goal that already existed
// when the request arrived. Never interpret a tool receipt or a quoted line as
// cancellation. Intent is a model judgment, not a keyword matcher.
export function clearTool(ctx,handle,pinned=new WeakMap()){
  return {name:'clear_goal',host:'independent',
    description:'Clear only on a direct, unambiguous owner cancellation of this goal. For verified success use update_goal complete. Leave pauses, delays, questions, negation, quotes, reports and unrelated goals alone.',
    parameters:{type:'object',additionalProperties:false,required:['goal_id','revision','request'],properties:{
      goal_id:{type:'string',description:'Exact id from get_goal.'},revision:{type:'integer'},
      request:{type:'string',description:'Entire latest direct owner request to cancel this goal, not an excerpt. If uncertain keep the goal.'},
    }},output:{schema:{type:'object',additionalProperties:true},render:(_,v)=>[{type:'text',text:JSON.stringify(v)}]},
    async execute(args,exec){
      const deny=reason=>({ok:false,reason});
      if(!permitted(ctx,exec,'clear_goal',pinned))return deny('direct_owner_required');
      const {agent}=exec,{session}=agent,s=handle.stateOf(session);
      const g=ctx.goals.get(agent);
      if(!g || g.id!==args.goal_id || g.revision!==args.revision || s.id!==g.id || s.rev!==g.revision)return deny('recheck_goal');
      if(g.phase==='paused')return deny('paused_owner_control_only');
      if(s.turn<0 || s.turn!==ctx.agents.turnBoundaryOf(session).openTurnStartSeq || s.lane!=='owner' || s.owner<=s.turn
          || s.owner<=s.start || agent.inbox.nextStep.length || agent.inbox.nextTurn.length)return deny('direct_owner_required');
      const input=ownerRequest(session,s.owner)?.data.content,quote=args.request.trim();
      if(!quote || input?.length!==1 || input[0].type!=='text' || input[0].text.trim()!==quote
          || /^(?:[>＞`「『\p{Quotation_Mark}]|~~~)|[\r\n\u2028\u2029]/u.test(quote))return deny('check_owner_request');
      // Invalidate old instructions on any intervening edit, pause or newer
      // request. A successful native read after the request pins the target.
      let read=false;
      for(let i=session.seq-1;i>s.owner;i--){
        const e=session.eventAt(i);
        if(e.type==='goal/change' || e.type==='user/message' && (isForeignSource(e.data.source) || ['user','schedule','webhook','agent-message','user-question-reply'].includes(e.data.source?.kind)))return deny('recheck_goal');
        if(read || !['tool/result','tool/ptc-dispatch'].includes(e.type))continue;
        const call=e.type==='tool/result' && e.sourceEventSeqs?.length===1 && e.sourceEventSeqs[0]>s.owner ? session.eventAt(e.sourceEventSeqs[0]):undefined;
        if(e.type==='tool/result' ? call?.type!=='tool/call' || call.data.name!=='get_goal' || call.data.callId!==e.data.message.toolCallId : e.data.name!=='get_goal')continue;
        const seen=resultOf(e)?.goal;
        read=seen?.id===g.id && seen.revision===g.revision;
      }
      if(!read)return deny('read_get_goal_first');
      exec.signal.throwIfAborted();
      const cleared=ctx.goals.clear(agent,{id:g.id,revision:g.revision});
      return ctx.goals.get(agent)===undefined ? {ok:true,goal:null,cleared} : deny('recheck_goal');
    }};
}

export function checkpointTool(ctx,handle,pinned=new WeakMap()){
  const string=description=>({type:'string',description});
  return {name:MARK,host:'independent',description:'Keep verified progress and next step for this active goal through handoffs. Does not change scope, permissions or completion. Omit wait_for while work remains.',
    parameters:{type:'object',additionalProperties:false,required:['goal_id','revision','verified','next'],properties:{
      goal_id:string('Current get_goal id.'),revision:{type:'integer'},verified:string('Evidence or result to retain, up to 480 characters. No secrets.'),
      next:string('Next outstanding step or acceptance check, up to 320 characters.'),
      wait_for:string('Only when all remaining work needs owner input: what the owner must supply. Stops automatic rounds until owner continuation, not a blocked report.'),
    }},output:{schema:{type:'object',additionalProperties:true},render:(_,v)=>[{type:'text',text:JSON.stringify(v)}]},
    async execute(args,exec){
      const {agent,signal}=exec, {agents,goals}=ctx;
      const deny=reason=>({ok:false,reason});
      if(!permitted(ctx,exec,MARK,pinned))return deny('live_root_required');
      const g=goals.get(agent), s=handle.stateOf(agent.session);
      if(!g || g.id!==args.goal_id || g.revision!==args.revision || g.phase!=='active'||g.activation!=='armed'
        ||s.id!==g.id||s.rev!==g.revision||s.turn<0||s.turn!==agents.turnBoundaryOf(agent.session).openTurnStartSeq)return deny('recheck_goal');
      if(!(s.lane==='owner' && s.owner>s.turn || s.lane==='round' && s.round===g.roundsStarted))return deny('owner_or_goal_round_required');
      const verified=args.verified?.trim(),next=args.next?.trim(),waitFor=args.wait_for?.trim();
      if(!verified || !next || verified.length>480 || next.length>320 || waitFor?.length>320)return deny('invalid_checkpoint');
      if(waitFor){
        if(typeof goals.disarm!=='function' || agent.inbox.nextStep.length || agent.inbox.nextTurn.length
          ||ctx.get('subagents')?.capacityOf(agent)?.running || ctx.get('jobs')?.list(agent.id).some(j=>['running','stopping'].includes(j.status)))return deny('pending_work_or_unavailable');
        // No await between the live authority check and the one-way stop.
        signal.throwIfAborted();
        goals.disarm(agent);
        const after=goals.get(agent);
        if(after?.activation!=='disarmed'||after.phase!=='active'||after.id!==g.id||after.revision!==g.revision)return deny('recheck_goal');
      }
      return {ok:true,goal_id:g.id,revision:g.revision,verified,next,...(waitFor && {waitFor,activation:'disarmed'})};
    }};
}
