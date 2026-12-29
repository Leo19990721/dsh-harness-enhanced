import assert from 'node:assert/strict';
import test from 'node:test';
import { installTeamFollowup } from '../team-followup.js';
import { createTeamHub } from '../team-hub.js';
import { CONTINUITY_SOURCE } from '../turn-source.js';

const owner = {kind:'user',rpcId:'direct'};
const receipt = (senderSessionId='worker',stopReason='completed') => ({kind:'subagent-settled',senderSessionId,stopReason});
const text = m => m?.content.map(b=>b.text).join('\n') ?? '';
function fixture({provider='fixture',origin,cut=0}={}) {
  let n=0, turn=0, sourceSeq;
  const events=[], handlers={}, control=new AbortController(), agents=new Map();
  const message = (source,body='sensitive message') => ({id:`m${++n}`,role:'user',source,content:[{type:'text',text:body}]});
  const create = data => ({...message(data.source),...data});
  const session={id:'root',header:{id:'root',version:4,origin},get seq(){return events.length;},inheritedEventCount:cut,eventAt:i=>events[i]};
  const inbox={nextStep:[],nextTurn:[]}, agent={id:'root',session,inbox,status:'running',model:{current:()=>({provider})},
    inject:m=>inbox.nextStep.push(m)};
  agents.set(agent.id,agent);
  const tasks=[], state={tasks:{},reminders:{},operations:{}}, requests=[];
  const services={agents,goals:{get:()=>h.goal},agentTeams:{isEnabled:()=>h.enabled,listTasks:()=>tasks},
    subagents:{rootOf:a=>a.root??agent},typertGateway:{getPendingRemoteEvents:()=>requests}};
  const ctx={...services,get:k=>services[k],on:(k,handler)=>{handlers[k]=handler;},tools:{get:name=>({name})}};
  const realHub=createTeamHub(ctx,{get:()=>state});
  const hub={async snapshot(...args) { h.reads++; await h.race?.();return realHub.snapshot(...args); }};
  installTeamFollowup(ctx,hub,create);
  function emit(type,data={},surfaceOp) {
    const event={type,data,surfaceOp,seq:events.length};events.push(event);
    handlers['session/event'](session,event);return event.seq;
  }
  const commit=m=>emit('user/message',m,'append');
  const start=(source=owner)=>{agent.status='running';emit('turn/start',{turn:++turn});if(source)sourceSeq=commit(message(source));};
  const answer=(body='done',extra={})=>emit('assistant/message',{turn,message:{role:'assistant',source:{kind:'model',provider},content:[{type:'text',text:body}]},...extra},'append');
  const end=(reason={kind:'completed'})=>{emit('turn/end',{turn,reason});agent.status='idle';};
  const payload=()=>({agent,turn,signal:control.signal});
  const stop=async()=>{await handlers['agent/turn-stopping'](payload());return inbox.nextStep[0];};
  const prepare=async(messages,extra={},next=async()=>({kind:'enter',messages,startsRequestSeries:true}))=>{
    return handlers['agent/pre-step']({...payload(),messages,...extra},next);
  };
  function card(id,meta={},details={}) {
    const task={id,revision:1,status:'pending',ready:true,blockedBy:[],subject:'private title',...details};
    tasks.push(task);state.tasks[id]={priority:'normal',sourceSeq,phase:'working',revision:task.revision,result:'private result',...meta};
    emit('team/task',{version:2,teamId:agent.id,task});return task;
  }
  const h={handler:handlers,session,agent,inbox,requests,control,agents,services,ctx,enabled:true,reads:0,events,state,tasks,emit,
    start,end,answer,stop,prepare,card,commit,message,reset:()=>installTeamFollowup(ctx,hub,create)};
  return h;
}

const assigned={status:'in_progress',ready:false,ownerId:'worker',ownerName:'person'};
const complete={...assigned,status:'completed'};
const worker=(status='running')=>({id:'worker',status,inbox:{nextStep:[],nextTurn:[]}});

test('read guards, missing declarations and rejected admission never expose Team facts or consume the notice',async()=>{
  for(const mode of ['team_overview','team_task_list','throw','toolStep','changed']) {
    const h=fixture();h.start();h.card('task-1',{phase:'review'},complete);
    let denied=mode!=='changed';const checks=[];
    h.ctx.tools.getRegistration=()=>({});
    h.ctx.tools.checkGuards=req=>{
      checks.push(req);if(mode==='throw')throw Error('policy failed');
      return denied && (mode===req.name || mode==='changed')?'denied':undefined;
    };
    if(mode==='changed')h.race=()=>{denied=true;};
    const messages=[h.message(owner),h.message(receipt())],selection={provider:'fixture'};
    const extra={step:3,modelSelection:selection,...(mode==='toolStep'?{toolStep:{declares:()=>false}}:{})};
    const d=await h.prepare(messages,extra);assert.equal(d.messages,messages,mode);
    if(mode!=='changed')assert.equal(h.reads,0);
    if(mode!=='toolStep') {
      assert.ok(checks.length);assert.ok(checks.every(c=>c.agent===h.agent && c.step===3 && c.turn===1 && c.signal===h.control.signal));
      h.answer();assert.equal(await h.stop(),undefined);
    }
    h.ctx.tools.checkGuards=()=>undefined;h.race=undefined;
    const open=await h.prepare(messages);assert.match(text(open.messages[2]),/Work snapshot/);
  }
  const h=fixture();h.start();h.card('task-1',{phase:'review'},complete);h.answer();assert.ok(await h.stop());
  h.ctx.tools.checkGuards=({name})=>name==='team_task_list'?'denied':undefined;
  assert.deepEqual((await h.prepare(h.inbox.nextStep.splice(0))).messages,[]);
});

test('idle worker handoff is explicitly visible before deduplication; hidden gaps still reach closing review',async()=>{
  const h=fixture();h.start();h.agents.set('worker',worker('idle'));
  for(let i=1;i<=9;i++)h.card(`task-${i}`,{},assigned);
  const d=await h.prepare([h.message(owner)]);assert.match(text(d.messages[1]),/task-1@1 working normal.*owner inactive/);
  d.messages.forEach(h.commit);h.answer();const extra=text(await h.stop());
  assert.match(extra,/"task-9": owner inactive/);assert.doesNotMatch(extra,/"task-1":/);
});

test('one worker failure is reported once at owner level, never as separate card outcomes',async()=>{
  const h=fixture();h.start();h.card('task-1',{},assigned);h.card('task-2',{},assigned);
  const d=await h.prepare([h.message(owner),h.message(receipt('worker','error'))]);const body=text(d.messages[2]);
  assert.equal(body.match(/error/g)?.length,1);assert.match(body,/owner.*error.*task-1.*task-2/i);
  assert.equal(body.match(/owner stopped unexpectedly/g)?.length,1);
  assert.doesNotMatch(body,/receipt=error|private|worker/);d.messages.forEach(h.commit);h.answer();assert.equal(await h.stop(),undefined);
});

test('per-card policy removes hidden rows, counts and pending notices with bounded preflight',async()=>{
  const h=fixture();h.start();const checked=new Set();let denied=new Set(['task-1']);
  h.ctx.tools.checkGuards=({name,arguments:args})=>{
    if(name==='team_task_get') {checked.add(args.task_id);return denied.has(args.task_id)?'denied':undefined;}
  };
  h.card('task-1',{phase:'review',scope:{total:42,done:2}},complete);
  h.card('task-2',{phase:'accepted'},complete);
  const d=await h.prepare([h.message(owner),h.message(receipt())]);
  assert.match(text(d.messages[2]),/task-2@1 accepted/);assert.doesNotMatch(text(d.messages[2]),/task-1|42|more/);
  d.messages.forEach(h.commit);h.answer();assert.equal(await h.stop(),undefined);
  denied.clear();const pending=await h.stop();assert.match(text(pending),/task-1/);
  denied.add('task-1');assert.deepEqual((await h.prepare(h.inbox.nextStep.splice(0))).messages,[]);
  for(let i=3;i<203;i++)h.card(`task-${i}`,{phase:'review'},complete);
  checked.clear();const batch=await h.prepare([h.message(owner)]);
  assert.ok(checked.size>0&&checked.size<=8);assert.doesNotMatch(text(batch.messages.at(-1)),/task-1@|\+\d+ more/);
});

test('a new owner message and two receipts share the admitted step with verified board facts, not content',async()=>{
  for(const order of [0,1,2]) {
    const h=fixture();h.start();
    h.card('task-1',{phase:'review',priority:'normal',reviewAtMs:Date.now()-7*60000,due:'private date'},complete);
    h.card('task-2',{phase:'accepted',priority:'low'},{...complete,ownerId:'second'});
    h.card('task-3',{priority:'high'},{...assigned,ownerId:'live'});
    h.card('task-4',{}, {blockedBy:['task-3'],ready:false});
    h.card('task-5',{phase:'paused'},complete);h.card('task-6',{phase:'cancelled'},complete);
    h.card('task-7',{phase:'delivered'},complete);h.end();h.start(null);
    const batch=[h.message(receipt()),h.message(receipt('second'))];batch.splice(order,0,h.message(owner));
    const old=h.message({kind:CONTINUITY_SOURCE,form:'notice',summary:'Checking task continuity'},'Existing reminder');
    const d=await h.prepare(batch,{},async()=>({kind:'enter',messages:[...batch,old],startsRequestSeries:true}));
    assert.equal(d.messages.length,4);batch.forEach((m,i)=>assert.equal(d.messages[i],m));
    const body=text(d.messages[3]);assert.match(body,/Existing reminder[\s\S]*Work snapshot:/);
    assert.match(body,/task-1[^;]*review[^;]*normal[^;]*7m/);assert.match(body,/task-2[^;]*accepted[^;]*low/);
    assert.match(body,/task-3[^;]*working[^;]*high/);assert.match(body,/task-4[^;]*blocked/);
    assert.doesNotMatch(body,/private|sensitive|task-[567]|person/);assert.ok(body.length<1000);
    d.messages.forEach(h.commit);h.answer();assert.equal(await h.stop(),undefined);assert.deepEqual(h.inbox.nextTurn,[]);
  }
});

test('owner steering carries changed facts only and never force-wakes a partially covered delivery',async()=>{
  const h=fixture();h.start();h.card('task-1',{phase:'delivered',scope:{total:10,done:9,verified:8}},complete);
  h.card('task-2',{phase:'review',priority:'private-priority',reviewAtMs:Date.now()+500000},complete);
  h.card('task-3',{phase:'waiting',scope:{total:10,done:1}},complete);
  const steer=async()=>{const d=await h.prepare([h.message(owner)]);d.messages.forEach(h.commit);return text(d.messages[1]);};
  const first=await steer();assert.match(first,/task-1[^;]*9\/10[^;]*8\/10/);assert.match(first,/task-2[^;]*review/);
  assert.doesNotMatch(first,/task-3|private|sensitive|NaN/);
  for(let i=0;i<9;i++)assert.equal(await steer(),'');
  h.state.tasks['task-2'].phase='accepted';assert.match(await steer(),/task-2[^;]*accepted/);
  h.answer();assert.equal(await h.stop(),undefined);assert.deepEqual(h.inbox.nextStep,[]);
});

test('queued later input cannot hide facts in an already admitted mixed step',async()=>{
  const h=fixture();h.start();h.card('task-1',{phase:'review'},complete);
  h.inbox.nextTurn.push(h.message(owner));const mixed=[h.message(owner),h.message(receipt())];
  const d=await h.prepare(mixed);assert.match(text(d.messages[2]),/task-1[^;]*review/);
  assert.equal(h.inbox.nextTurn.length,1);assert.equal(h.inbox.nextStep.length,0);
});

test('recent handoffs from this batch stay visible on a crowded board, and no owner/label strings escape',async()=>{
  const h=fixture();h.start();
  for(let i=1;i<=14;i++) h.card(`task-${i}`,{phase:'review'}, {...complete,ownerId:`member-${i}`});
  h.card('private-id',{phase:'review'},complete);h.card('task-15',{phase:'accepted',revision:99},complete);
  const d=await h.prepare([h.message(owner),h.message(receipt('member-14')),h.message(receipt('member-13'))]);
  const body=text(d.messages.at(-1));assert.match(body,/task-13@1 review/);assert.match(body,/task-14@1 review/);
  assert.match(body,/excerpt/);assert.doesNotMatch(body,/private|member-|task-15|\+6 more/);
});

test('a scheduling snapshot never converts a worker failure into a healthy in-progress signal',async()=>{
  const h=fixture();h.start();h.card('task-1',{},assigned);
  const batch=[h.message(receipt('worker','error')),h.message(owner)];
  const d=await h.prepare(batch);assert.match(text(d.messages[2]),/Owner-level receipts.*error.*owner stopped unexpectedly.*task-1/);
  d.messages.forEach(h.commit);h.answer();assert.equal(await h.stop(),undefined);
});

test('regular owner batches still respect exclusions, changed card versions and the original pre-step selection',async()=>{
  for(const mode of ['cancel','stale','mixed','route','foreign','paused','disable']) {
    const h=fixture();h.start();h.card('task-1',{phase:'review'},complete);
    const messages=[h.message(owner),h.message(receipt())];
    if(mode==='cancel')h.race=()=>h.control.abort();
    if(mode==='stale')h.race=()=>h.emit('team/task',{version:2,teamId:'root',task:h.tasks[0]});
    if(mode==='mixed')messages.push(h.message({kind:'schedule'}));
    if(mode==='foreign')messages.push(h.message({...owner,principal:{kind:'guest'}}));
    if(mode==='paused')h.goal={phase:'paused'};
    if(mode==='disable')h.race=()=>h.enabled=false;
    const d=await h.prepare(messages,mode==='route'?{modelSelection:{provider:'antigravity'}}:{});
    assert.equal(d.messages,messages,mode);assert.deepEqual(h.inbox.nextStep,[]);
  }
});

test('an idle owner with live jobs is not stalled; another owner’s handoff still needs review',async()=>{
  for(const status of ['running','stopping']) {
    const h=fixture();h.start();h.agents.set('worker',worker('idle'));h.card('busy',{priority:'high'},assigned);
    const calls=[];
    h.services.jobs={list(id){calls.push(id);return [{owner:'worker',status}];}};
    h.answer();assert.equal(await h.stop(),undefined,status);assert.deepEqual(calls,['worker']);
    h.card('other',{phase:'review'},{...complete,ownerId:'second'});h.answer();
    const note=await h.stop();assert.match(text(note),/"other": verify result/);assert.doesNotMatch(text(note),/"busy"|inactive/);
    assert.deepEqual(calls,['worker','worker']);
  }
});

test('unowned and settled jobs do not mask inactivity; a failed job lookup does not suppress other cards',async()=>{
  const h=fixture();h.start();h.agents.set('worker',worker('idle'));h.card('idle',{},assigned);
  h.services.jobs={list:()=>[{status:'running'},{owner:'worker',status:'completed'},{owner:'worker',status:'failed'}]};
  h.answer();assert.match(text(await h.stop()),/"idle": owner inactive/);
  h.services.jobs.list=()=>{throw new Error('jobs unavailable');};
  assert.deepEqual((await h.prepare(h.inbox.nextStep.splice(0))).messages,[]);
  h.card('other',{phase:'review'},{...complete,ownerId:'second'});h.answer();
  assert.match(text(await h.stop()),/"other": verify result/);
});

test('prioritize concrete gaps only, not priority, and close with one non-waking next step',async()=>{
  const h=fixture();h.start();h.agents.set('worker',worker());
  h.card('healthy-high',{priority:'high'},assigned);
  h.card('unassigned',{priority:'low'});h.card('unblocked',{}, {blockedBy:['parent']});
  h.card('parent',{priority:'high',phase:'review'},complete);
  h.card('ready-to-publish',{phase:'accepted'},complete);
  h.card('blocked',{priority:'high'},{blockedBy:['healthy-high'],ready:false});
  h.card('stale',{revision:3});h.card('self',{}, {...assigned,ownerId:'root'});
  h.card('no-meta');delete h.state.tasks['no-meta'];
  for(const phase of ['paused','cancelled','waiting','delivered'])h.card(`omit-${phase}`,{phase});
  h.answer();const note=await h.stop();
  assert.equal(note.source.kind,CONTINUITY_SOURCE);assert.equal(note.source.summary,'Team follow-up · turn 1');
  assert.match(text(note),/Team follow-up:.*parent.*verify.*unblocked.*dependencies cleared.*ready-to-publish.*delivery.*unassigned and ready/);
  assert.doesNotMatch(text(note),/private|sensitive|healthy-high|"blocked"|stale|self|no-meta|omit-/);
  await h.stop();assert.equal(h.inbox.nextStep.length,1);
  const d=await h.prepare(h.inbox.nextStep.splice(0));assert.equal(d.messages[0],note);h.commit(note);
  h.card('another');h.answer();assert.equal(await h.stop(),undefined);assert.deepEqual(h.inbox.nextTurn,[]);
});

test('a previous A stays visible when B is added; old gaps alone cannot spend another call',async()=>{
  const h=fixture();h.start();h.card('A',{phase:'review'},complete);h.answer();
  assert.match(text(await h.stop()),/"A"/);h.commit(h.inbox.nextStep.shift());h.end();
  h.start();h.agents.set('worker',worker());h.card('B',{priority:'high'},assigned);
  const d=await h.prepare([]);assert.match(text(d.messages[0]),/"A"/);h.commit(d.messages[0]);
  assert.deepEqual((await h.prepare([])).messages,[]);h.answer();assert.equal(await h.stop(),undefined);h.end();
  h.start();h.answer('unrelated');assert.equal(await h.stop(),undefined);h.end();
  h.start();h.card('C');h.answer();assert.match(text(await h.stop()),/"C".*"A"/);
});

test('overview reads after receipt or acceptance never repeat the same gap, even across turns',async()=>{
  const h=fixture();h.start();h.card('A',{phase:'review'},complete);h.end();h.start(null);
  const report=await h.prepare([h.message(receipt())]);assert.match(text(report.messages[1]),/verify result/);
  report.messages.forEach(h.commit);
  async function overview() {
    for(const type of ['tool/call','tool/ptc-dispatch-start']) {
      h.emit(type,{name:'team_overview'});assert.deepEqual((await h.prepare([])).messages,[]);
    }
    h.answer();assert.equal(await h.stop(),undefined);h.end();
  }
  await overview();h.start();await overview();
  h.start();Object.assign(h.state.tasks.A,{phase:'accepted',acceptedAt:h.session.seq,delivery:'verified statement'});
  h.answer('not yet');const check=await h.stop();assert.match(text(check),/check actual delivery/);
  h.commit(h.inbox.nextStep.shift());await overview();h.start();await overview();
  h.start();h.emit('team/task',{version:2,teamId:'root',task:{id:'existing',revision:2}});await overview();
  h.start();h.emit('tool/call',{name:'team_overview'});assert.deepEqual((await h.prepare([])).messages,[]);
  h.card('B',{},assigned);const extra=await h.prepare([]);
  assert.match(text(extra.messages[0]),/"A": accepted; check actual delivery/);h.commit(extra.messages[0]);await overview();
});

test('a native report adds actionable context to the existing continuity note, preserving input identity',async()=>{
  const h=fixture();h.start();h.card('A',{},assigned);h.end();h.start(null);
  const result=h.message(receipt('worker','error'));
  const old=h.message({kind:CONTINUITY_SOURCE,form:'notice',summary:'Checking task continuity'},'Existing summary');
  const d=await h.prepare([result],{},async()=>({kind:'enter',messages:[result,old],startsRequestSeries:true}));
  assert.equal(d.startsRequestSeries,true);assert.equal(d.messages.length,2);assert.equal(d.messages[0],result);
  assert.equal(d.messages[1].id,old.id);assert.match(text(d.messages[1]),/Existing summary[\s\S]*owner stopped unexpectedly/);
  assert.equal(text(old),'Existing summary');assert.equal(h.inbox.nextStep.length,0);
  d.messages.forEach(h.commit);h.answer();assert.equal(await h.stop(),undefined);h.end();
  h.start(null);assert.equal((await h.prepare([h.message(receipt('worker','error'))])).messages.length,1);
});

test('passive native events never wake idle; delivery uses actual lead output, not an assertion',async()=>{
  for (const delivered of [true,false]) {
    const h=fixture();h.goal={phase:'complete',activation:'disarmed'};h.start();
    h.card('publication',{phase:'accepted',delivery:'final example',acceptedAt:h.session.seq},complete);
    h.answer(delivered?'Verified:\nfinal example\nEnd.':'not yet ready');
    assert.equal(!!(await h.stop()),!delivered);h.inbox.nextStep.length=0;h.end();
    h.card('fresh');assert.equal(await h.stop(),undefined);assert.deepEqual(h.inbox.nextTurn,[]);
  }
});

test('accepting prior review in a later turn is a new gap unless just published',async()=>{
  const h=fixture();h.start();h.card('A',{phase:'review'},complete);h.answer();
  h.commit(await h.stop());h.inbox.nextStep.shift();h.end();
  h.start();Object.assign(h.state.tasks.A,{phase:'accepted',acceptedAt:h.session.seq,delivery:'distinctive excerpt'});
  h.answer('done');assert.match(text(await h.stop()),/"A": accepted; check actual delivery/);
});

test('a real ready transition and child completion can be reviewed together after wait_agent',async()=>{
  const h=fixture();h.start();h.card('parent',{},assigned);
  const task=h.card('dependent',{}, {blockedBy:['parent'],ready:false});h.answer();assert.equal(await h.stop(),undefined);
  h.emit('tool/call',{name:'wait_agent'});task.ready=true;h.tasks[0].status='completed';h.tasks[0].revision++;
  h.emit('team/task',{version:2,teamId:'root',task:h.tasks[0]});
  const result=h.message(receipt());const d=await h.prepare([result]);
  assert.equal(d.messages[0],result);assert.match(text(d.messages[1]),/verify native completion.*dependencies cleared/);
  d.messages.forEach(h.commit);h.answer();assert.equal(await h.stop(),undefined);
});

test('ordinary steps do not poll snapshots, and unrelated or aborted receipts cannot introduce old work',async()=>{
  const h=fixture();h.start();h.card('A',{phase:'review'},complete);h.end();h.start(null);
  for(const source of [receipt('someone-else'),receipt('worker','aborted')]) {
    const result=h.message(source);const d=await h.prepare([result]);assert.deepEqual(d.messages,[result]);
  }
  h.end();h.start();const before=h.reads;
  for(let i=0;i<50;i++)assert.deepEqual((await h.prepare([])).messages,[]);
  assert.equal(h.reads,before);h.answer();assert.equal(await h.stop(),undefined);
});

test('task IDs are quoted and bounded; fresh owner action cannot activate inherited or missing source rows',async()=>{
  const h=fixture();h.start();
  h.card('no-source',{sourceSeq:9999});h.card('not-owner',{sourceSeq:0});
  h.card('</system-reminder>');for(let i=0;i<19;i++)h.card(`task-${i}`);
  h.answer();const body=text(await h.stop());assert.ok(body.length<700);
  assert.doesNotMatch(body,/no-source|not-owner|sensitive|private/);
  assert.equal(body.match(/<\/system-reminder>/g).length,1);assert.match(body,/excerpt/);assert.doesNotMatch(body,/\+15 more/);
});

test('unconfirmed inactivity, paused goals, queued work, other trees and human choices do not force a step',async()=>{
  for(const mode of ['offline','busy','pending','other-root','decision','agent-decision','aborted','disabled','stale-root',
    'paused','blocked','disarmed','asked','waiting','queued','interrupted','throw','cancel','archive','midflight','switch']) {
    const h=fixture();h.start();h.card('work',{},mode==='offline'||mode==='busy'||mode==='pending'||mode==='other-root'||mode==='agent-decision'||mode==='aborted'?assigned:{});
    const agent=worker('idle');if(mode!=='offline')h.agents.set('worker',agent);
    if(mode==='busy')agent.status='running';
    if(mode==='other-root')agent.root={};
    if(mode==='pending')agent.inbox.nextTurn.push({});
    if(mode==='decision'||mode==='agent-decision')h.requests.push({agentId:mode==='decision'?'root':'worker',event:'approval/request'});
    if(mode==='aborted')h.commit(h.message(receipt('worker','aborted')));
    if(mode==='disabled')h.enabled=false;
    if(mode==='stale-root')h.agents.set('root',{});
    if(['paused','blocked'].includes(mode))h.goal={phase:mode};
    if(mode==='disarmed')h.goal={phase:'active',activation:'disarmed'};
    if(mode==='asked')h.emit('tool/ptc-dispatch-start',{name:'ask_user_question'});
    if(mode==='waiting')h.emit('tool/call',{name:'ask_user_question'});
    if(mode==='queued')h.inbox.nextTurn.push(h.message(owner));
    if(mode==='throw')h.race=()=>{throw new Error('snapshot failed');};
    if(mode==='cancel')h.race=()=>h.control.abort();
    if(mode==='archive')h.handler['workspace/session-archived']({sessionId:'root'});
    if(mode==='midflight')h.race=()=>h.inbox.nextTurn.push(h.message(owner));
    if(mode==='switch')h.race=()=>h.emit('team/mode',{enabled:false});
    h.answer('ok',{interrupted:mode==='interrupted'});assert.equal(await h.stop(),undefined,mode);
  }
});

test('stop, archive, disable, reattachment and non-owner input cannot revive old source pointers',async()=>{
  for(const mode of ['stop','archive','switch','resume','cold','inherit','guest','webhook','schedule','goal','plugin:event','external']) {
    const h=fixture({cut:mode==='inherit'?2:0});h.start();h.card('old',{phase:'review'},complete);
    if(mode==='archive')h.handler['workspace/session-archived']({sessionId:'root'});
    if(mode==='switch'){h.emit('team/mode',{enabled:false});h.emit('team/mode',{enabled:true});}
    if(mode==='resume')h.emit('session/end-seed');
    if(mode==='cold')h.reset();
    if(mode==='guest')h.commit(h.message({...owner,principal:{kind:'guest'}}));
    if(mode==='external')h.commit(h.message({...owner,rpcId:'local-op:peer'}));
    if(['webhook','schedule','goal','plugin:event'].includes(mode))h.commit(h.message({kind:mode}));
    h.end(mode==='stop'?{kind:'aborted',reason:{kind:'user'}}:undefined);h.start(null);
    const r=h.message(receipt());assert.deepEqual((await h.prepare([r])).messages,[r],mode);
    h.commit(r);h.answer();assert.equal(await h.stop(),undefined,mode);
  }
});

test('stale standalone claim is removed after cancellation, fresh owner input is preserved',async()=>{
  const h=fixture();h.start();h.card('old');h.answer();const check=await h.stop();h.inbox.nextStep.shift();
  h.end({kind:'aborted',reason:{kind:'user'}});h.start(null);
  const context=h.message({kind:'runtime-context'});
  const run=messages=>h.prepare(messages,{},async()=>({kind:'enter',messages:[...messages,context]}));
  assert.deepEqual((await run([check])).messages,[]);
  const fresh=h.message(owner);assert.deepEqual((await run([check,fresh])).messages,[fresh,context]);
});

test('drop a pending check if the owner pauses, the goal pauses, or the card closes before admission',async()=>{
  for(const mode of ['cancelled','delivered','paused','goal','switch','AGY','owner']) {
    const h=fixture();h.start();h.card('A',{phase:'review'},complete);h.answer();await h.stop();
    const messages=h.inbox.nextStep.splice(0);
    if(mode==='goal')h.goal={phase:'paused'};
    else if(mode==='switch')h.enabled=false;
    else if(mode==='owner')messages.push(h.message(owner));
    else if(mode!=='AGY')h.state.tasks.A.phase=mode;
    const d=await h.prepare(messages,mode==='AGY'?{modelSelection:{provider:'antigravity'}}:{});
    assert.deepEqual(d.messages,messages.slice(1),mode);
  }
});

test('on cold attachment an explicit board read can show older review as read-only, never a closing step',async()=>{
  const h=fixture();h.start();h.card('A',{phase:'review'},complete);h.card('B',{phase:'waiting'},complete);
  h.card('C',{phase:'accepted',revision:2},complete);h.end();h.reset();h.start();
  assert.deepEqual((await h.prepare([])).messages,[]);
  h.emit('tool/call',{name:'team_overview'});
  const d=await h.prepare([]);assert.match(text(d.messages[0]),/"A": historical handoff; read only/);
  assert.doesNotMatch(text(d.messages[0]),/"B"|"C"/);h.commit(d.messages[0]);
  h.emit('tool/call',{name:'team_overview'});assert.deepEqual((await h.prepare([])).messages,[]);
  h.answer();assert.equal(await h.stop(),undefined);h.end();h.start();
  h.emit('tool/call',{name:'team_overview'});assert.deepEqual((await h.prepare([])).messages,[]);
});

test('verified rework after reattachment or Team re-enable follows the original owner into the next receipt turn',async()=>{
  for(const mode of ['cold','switch','dispatch-only']) {
    const h=fixture();h.start();const task=h.card('A',{phase:'review'},complete);
    h.card('old',{phase:'review'},complete);const original=h.state.tasks.A.sourceSeq;h.end();
    if(mode==='cold')h.reset();else {h.emit('team/mode',{enabled:false});h.emit('team/mode',{enabled:true});}
    h.start();const latestSeq=h.session.seq-1;
    const link=mode==='dispatch-only'?{dispatchedAt:h.session.seq}:{latestSeq,briefSeq:latestSeq};
    Object.assign(h.state.tasks.A,{phase:'working',...link,revision:2});Object.assign(task,assigned,{revision:2});
    h.emit('team/task',{version:2,teamId:'root',task});h.answer();assert.equal(await h.stop(),undefined);h.end();
    Object.assign(task,complete,{revision:3});h.emit('team/task',{version:2,teamId:'root',task});
    Object.assign(h.state.tasks.A,{phase:'review',revision:3,submittedAt:h.session.seq});h.start(null);
    const result=h.message(receipt()),d=await h.prepare([result]);
    assert.equal(d.messages[0],result);assert.match(text(d.messages[1]),/"A": verify result/,mode);
    assert.doesNotMatch(text(d.messages[1]),/"old"|historical/);assert.equal(h.state.tasks.A.sourceSeq,original);
    d.messages.forEach(h.commit);h.answer();assert.equal(await h.stop(),undefined);
  }
});

test('fresh owner action on an older card restores acceptance and resume checks only for that card',async()=>{
  for(const phase of ['review','accepted','working']) {
    const h=fixture();h.start();h.card('A',{phase:'paused'},phase==='working'?{}:complete);
    h.card('other',{phase:'accepted'},complete);h.end();h.reset();h.start();
    Object.assign(h.state.tasks.A,{phase,leadActionAt:h.session.seq});
    h.answer();const note=await h.stop();
    assert.match(text(note),phase==='review'?/"A": verify result/:phase==='accepted'?/"A": accepted; check actual delivery/:/"A": unassigned/);
    assert.doesNotMatch(text(note),/other|historical/);h.commit(h.inbox.nextStep.shift());h.end();
    h.start();h.answer();assert.equal(await h.stop(),undefined);
  }
});

test('a native card without an original pointer needs an explicit verified lead action, not a receipt or guessed origin',async()=>{
  const h=fixture();h.start();h.card('native',{phase:'review'},complete);delete h.state.tasks.native.sourceSeq;
  h.end();h.reset();h.start();const action=h.session.seq-1;
  h.state.tasks.native.latestSeq=action;h.commit(h.message(receipt()));h.answer();assert.equal(await h.stop(),undefined);
  Object.assign(h.state.tasks.native,{phase:'accepted',leadActionAt:h.session.seq,delivery:'accepted result',acceptedAt:h.session.seq});
  h.answer('not yet: accepted result');assert.match(text(await h.stop()),/"native": accepted; check actual delivery/);
  assert.equal(h.state.tasks.native.sourceSeq,undefined);
});

test('legacy latest user references cannot reattach a dormant card when unrelated messages arrive',async()=>{
  const h=fixture();h.start();h.card('task-1',{phase:'review'},complete);h.end();h.reset();h.start();
  const latest=h.session.seq-1;
  Object.assign(h.state.tasks['task-1'],{latestSeq:latest,leadActionSeq:latest,submittedAt:h.session.seq});
  const batch=[h.message(owner),h.message(receipt())];
  assert.deepEqual((await h.prepare(batch)).messages,batch);batch.forEach(h.commit);h.answer();assert.equal(await h.stop(),undefined);
  h.emit('tool/call',{name:'team_overview'});assert.match(text((await h.prepare([])).messages[0]),/historical handoff/);
});

test('a stale pointer, receipt, synthetic replacement or invalid origin cannot grant an old card a fresh scope',async()=>{
  for(const pointer of ['latestSeq','leadActionSeq','briefSeq'])for(const invalid of ['stale','receipt','future','replace','invalid-origin','guest']) {
    const h=fixture();h.start();h.card('A',{phase:'review'},complete);h.end();h.reset();h.start();
    const seq=h.session.seq-1,meta=h.state.tasks.A;
    if(invalid==='invalid-origin')meta.sourceSeq=0;
    meta[pointer]=invalid==='stale'?meta.sourceSeq:invalid==='receipt'?h.commit(h.message(receipt())):
      invalid==='future'?999999:invalid==='replace'?h.emit('user/message',h.message(owner),{op:'replace'}):
      invalid==='guest'?h.emit('user/message',h.message({...owner,principal:{kind:'guest'}}),'append'):seq;
    meta.submittedAt=h.session.seq;h.answer();assert.equal(await h.stop(),undefined,`${pointer}/${invalid}`);
  }
});

test('Antigravity keeps exact native frames and never receives a Team check, even with a mixed-route handoff',async()=>{
  for(const provider of ['antigravity','fixture']) {
    const h=fixture({provider});h.start();h.card('A',{phase:'review'},complete);
    const result=Object.freeze(h.message(receipt('worker','error')));
    const d=Object.freeze({kind:'enter',messages:Object.freeze([result]),startsRequestSeries:true});
    const decision=await h.prepare([result],{modelSelection:{provider:'antigravity'}},async()=>d);
    assert.equal(decision,d);assert.equal(decision.messages[0],result);assert.equal(h.reads,0);
    h.answer('AGY',{message:{source:{provider:'antigravity'},content:[{type:'text',text:'output'}]}});
    assert.equal(await h.stop(),undefined);assert.equal(h.reads,0);
  }
});
