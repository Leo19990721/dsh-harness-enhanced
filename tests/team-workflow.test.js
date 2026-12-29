import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createTeamHub } from '../team-hub.js';
import { teamOverviewTool, teamUpdateTool } from '../team-workflow.js';

function setup() {
  const events = [{type:'user/message',surfaceOp:'append',data:{source:{kind:'user',rpcId:'first'}}}];
  const session = { header:{id:'lead'}, get seq(){return events.length;},eventAt:i=>events[i] };
  const root = {id:'lead',session}, specialist = {id:'child',status:'running'}, peer={id:'peer'};
  const agents = new Map([root,specialist,peer].map(a=>[a.id,a]));
  const task = { id:'task-1', revision:2, status:'in_progress', ownerName:'survey', ownerId:'child', subject:'Survey' };
  const cards = [task];
  const original = {priority:'high',phase:'working',owner:'survey',sourceSeq:0,revision:2};
  const db = new Map([['lead',{tasks:{'task-1':original},operations:{},reminders:{}}]]);
  const table = {get:id=>db.get(id),put:(id,state)=>db.set(id,state)};
  const service = { isEnabled:()=>true, listTasks:()=>structuredClone(cards),getTask:(_,id)=>cards.find(t=>t.id===id) };
  const ctx = {agents,agentTeams:service,subagents:{rootOf:()=>root},tools:{ get:()=>({}),
    async execute({calls:[call],agent}) {
      const args=JSON.parse(call.arguments);
      assert.equal(call.name,'team_task_update');
      assert.equal(args.expected_revision,task.revision);
      assert.equal(agent.id,task.ownerId);
      assert.equal(args.action,'complete');
      task.status='completed';task.revision++;
      return {results:[{callId:call.id,result:{isError:false,value:task}}],additionalContexts:[]};
    } }};
  const hub = createTeamHub(ctx,table);
  const exec = agent=>({agent, signal:new AbortController().signal});
  return {events,db,table,task,cards,ctx,root,specialist,peer,hub,exec,
    update:(args,agent=root)=>teamUpdateTool(ctx,hub).execute(args,exec(agent)),
    overview:(args={})=>teamOverviewTool(ctx,hub).execute(args,exec(root)),
    answer:(text,extra={})=>events.push({type:'assistant/message',surfaceOp:'append',data:{message:{role:'assistant',
      source:{kind:'model'},content:[{type:'text',text}]},...extra}}) };
}

const delivery = '查看调研页面第 2 版预览';
const submit={task:'task-1@2',action:'submit',result:'Second design and evidence'};
const accept={task:'task-1@3',action:'accept',result:'Matched current reference',delivery};

const plan={task:'task-1@2',action:'plan',next:'Compare the remaining nine',due:'before the review',
  scope:{total:10,done:1,verified:1,confirmed:10},baseline:'Published A',sourceSeqs:[0]};
const decision={task:plan.task,action:'decision',key:'Audience',result:'Annual review; use actual outcomes.',sourceSeqs:[0]};

test('a later aside never supplies the evidence for acceptance; partial work stays visible after publication',async()=>{
  const h=setup();
  h.events.push({type:'user/message',surfaceOp:'append',data:{source:{kind:'user',rpcId:'unrelated'}}});
  assert.equal((await h.update(plan)).ok,true);
  assert.equal((await h.update(submit,h.specialist)).phase,'review');
  const receipt=await h.update(accept);
  assert.equal(receipt.remaining,9);
  h.answer(delivery);
  const v=await h.overview();
  assert.equal(v.total,1);assert.equal(v.tasks[0].phase,'delivered');
  assert.equal(v.tasks[0].remaining,9);assert.equal(v.tasks[0].next,plan.next);
  assert.equal(v.tasks[0].baseline,'Published A');
  assert.equal(h.db.get('lead').tasks['task-1'].leadActionSeq,undefined);
  assert.equal((await h.update({task:accept.task,action:'plan',scope:{total:10,done:10,verified:8}})).remaining,2);
  assert.equal((await h.update({task:accept.task,action:'plan',scope:{total:10,done:10}})).remaining,2);
  assert.equal((await h.update({task:accept.task,action:'pause',result:'wait'})).phase,'paused');
  assert.equal((await h.update({task:accept.task,action:'resume'})).phase,'delivered');
  assert.equal((await h.update({task:accept.task,action:'plan',scope:{total:10,done:10,verified:10}})).ok,true);
  assert.equal((await h.overview()).tasks[0].phase,'review');
  assert.equal((await h.overview({task:accept.task})).tasks[0].previousDelivery.line,delivery);
  assert.equal((await h.update({...accept,delivery:'Fully verified'})).phase,'accepted');
  h.answer('Fully verified');
  assert.equal((await h.overview()).total,0);
});

test('a count change before publication cannot extend preview acceptance to the entire batch',async()=>{
  const h=setup();
  await h.update(plan);await h.update(submit,h.specialist);await h.update(accept);
  const same=await h.update({...plan,task:accept.task});
  assert.equal(same.phase,'accepted');
  const changed=await h.update({...plan,task:accept.task,scope:{total:10,done:10,verified:10}});
  assert.equal(changed.phase,'review');
  h.answer(delivery);
  assert.equal((await h.overview()).tasks[0].phase,'review');
});

test('only lead maintains scoped decisions, concurrent edits cannot silently supersede or revive withdrawn facts',async()=>{
  const h=setup();
  assert.equal((await h.update(decision,h.specialist)).reason,'not_owner');
  assert.equal((await h.update({...decision,sourceSeqs:[1]})).ok,false);
  const first=await h.update(decision);
  assert.ok(first.decisionSeq>0);
  const repeat=await h.update(decision);
  assert.equal(repeat.decisionSeq,first.decisionSeq);
  assert.equal((await h.update({...decision,result:'Replace'})).ok,false);
  const edits=await Promise.all(['New audience','Not this one'].map(result=>h.update({...decision,result,expectedSeq:first.decisionSeq})));
  assert.deepEqual(edits.map(r=>r.ok),[true,false]);
  const cold=createTeamHub(h.ctx,h.table);
  const read=()=>teamOverviewTool(h.ctx,cold).execute({},h.exec(h.specialist));
  assert.equal((await read()).decisions[0].text,'New audience');
  const remove={task:plan.task,action:'withdraw',key:'Audience',expectedSeq:edits[0].decisionSeq};
  assert.equal((await h.update(remove)).ok,true);
  assert.deepEqual((await read()).decisions??[],[]);
  assert.equal((await h.update({...decision,expectedSeq:first.decisionSeq})).ok,false);
  const stale=await h.update(decision);
  assert.equal(stale.ok,false);
  assert.deepEqual((await read()).decisions,[]);
  const fresh=await h.update({...decision,expectedSeq:stale.decisionSeq});
  assert.ok(fresh.decisionSeq>remove.expectedSeq);
  assert.equal((await h.update(remove)).ok,false);
  h.ctx.tools.checkGuards=({name})=>name==='team_task_get'?'deny':undefined;
  assert.equal(JSON.stringify(await read()).includes('Annual review'),false);
});

test('a deleted source does not strand a decision; per-card guards also filter overview metadata',async()=>{
  const h=setup();
  const first=await h.update(decision);
  await h.update(plan);
  h.ctx.tools.checkGuards=({name})=>name==='team_task_get'?'denied':undefined;
  const filtered=await h.overview();
  assert.deepEqual(filtered.tasks,[]);assert.deepEqual(filtered.decisions,[]);
  assert.equal(filtered.restricted,true);
  delete h.ctx.tools.checkGuards;
  h.cards.splice(0,1,{...h.task,id:'task-2'});
  assert.deepEqual((await h.overview()).decisions,[]);
  const update={...decision,task:'task-2@2'};
  assert.equal((await h.update(update)).ok,false);
  assert.equal((await h.update({...update,expectedSeq:first.decisionSeq})).ok,true);
  assert.equal((await h.overview()).decisions[0].task,'task-2');
});

test('plan metadata never grants new work, overwrites a wait, or accepts foreign messages and inconsistent counts',async()=>{
  const h=setup();h.answer('quoted');
  h.events.push({type:'user/message',surfaceOp:'append',data:{source:{kind:'user',rpcId:'local-op:other'}}});
  h.events.push({...h.events[0],sourceEventSeqs:[0]},{...h.events[0],ignorable:true});
  for (const patch of [{task:'task-1'},{sourceSeqs:[1]},{sourceSeqs:[2]},{sourceSeqs:[3]},{sourceSeqs:[4]},{scope:{total:1,done:2}},
    {scope:{total:10,done:1,verified:3}},{next:'\n'},{due:'x'.repeat(150)}]) {
    assert.equal((await h.update({...plan,...patch})).ok,false);
  }
  assert.equal((await h.update(plan,h.specialist)).ok,false);
  await h.update({task:plan.task,action:'pause',result:'Wait for the right policy'});
  assert.equal((await h.update(plan)).reason,'on_hold');
  assert.equal((await h.overview()).tasks[0].phase,'paused');
  assert.equal(h.task.revision,2);
});

test('a report, old preview, tool arguments, interrupted answer and Todo are not evidence of publication',async()=>{
  const h=setup();
  h.answer(delivery);
  assert.equal((await h.update(submit,h.specialist)).phase,'review');
  assert.equal(h.task.status,'completed');
  assert.equal((await h.overview()).tasks[0].phase,'review');
  assert.equal((await h.update(submit,h.specialist)).unchanged,true);
  assert.equal((await h.update(accept)).phase,'accepted');
  h.answer(delivery,{interrupted:true});
  h.events.push({type:'tool/result',data:{text:delivery}},{type:'todo/write',data:{todos:[]}});
  h.answer('B completed',{message:{role:'assistant',source:{kind:'model'},content:[{type:'tool-call',arguments:delivery}]}});
  assert.equal((await h.overview()).tasks[0].phase,'accepted');
  h.answer(`我还不能说「${delivery}」。`);
  assert.equal((await h.overview()).tasks[0].phase,'accepted');
  h.answer(`已核实：\n${delivery}`);
  assert.equal((await h.overview()).total,0);
  assert.equal((await h.overview({all:true})).tasks[0].phase,'delivered');
  const cold=createTeamHub(h.ctx,h.table);
  await cold.run(h.exec(h.root),({state})=>assert.equal(state.tasks['task-1'].deliveredAt,h.events.length-1));
  assert.equal(h.db.get('lead').tasks['task-1'].phase,'delivered');
  Object.assign(h.task,{revision:4,status:'pending',ownerId:undefined,ownerName:undefined});
  const [reopened]=(await h.overview()).tasks;
  assert.deepEqual([reopened.owner,reopened.phase,reopened.changed,reopened.result],['survey','working',true,undefined]);
});

test('only the latest assignee submits, only lead accepts; concurrent requirement edits invalidate evidence',async()=>{
  const h=setup();
  assert.equal((await h.update(submit,h.peer)).reason,'not_owner');
  assert.equal((await h.update(accept,h.specialist)).reason,'not_owner');
  h.task.revision++;
  assert.equal((await h.update(submit,h.specialist)).reason,'revision_changed');
  assert.equal((await h.update({...submit,task:'task-1'},h.specialist)).reason,'revision_changed');
  assert.equal((await h.update({...submit,task:'task-1@3'},h.specialist)).phase,'review');
  assert.equal((await h.update(accept)).reason,'revision_changed');
  assert.equal((await h.update({...accept,task:'task-1@4'})).phase,'accepted');
  h.task.revision++;h.answer(delivery);
  assert.equal((await h.overview()).tasks[0].phase,'review');
});

test('a hidden native tool or guard rejection disables the corresponding enhancement', async()=>{
  const h=setup();
  h.ctx.tools.checkGuards=({name})=>name === 'team_task_update' || name === 'team_task_get' ? 'denied' : undefined;
  assert.equal((await h.overview({task:'task-1'})).reason,'unavailable');
  assert.equal((await h.update(submit,h.specialist)).reason,'unavailable');
  assert.equal(h.task.status,'in_progress');
  const exec={...h.exec(h.root),toolStep:{declares:()=>false}};
  assert.equal((await teamOverviewTool(h.ctx,h.hub).execute({},exec)).ok,false);
});

test('completed history before installation remains inspectable without becoming new work',async()=>{
  const h=setup();
  h.cards.push({id:'task-2',revision:9,subject:'Old task',status:'completed'});
  assert.equal((await h.overview()).total,1);
  assert.equal((await h.overview({all:true})).total,2);
  assert.equal((await h.overview({task:'task-2'})).tasks[0].subject,'Old task');
});

test('priority changes ordering, a wait is not a reassignment, resume restores prior phase',async()=>{
  const h=setup();
  h.cards.unshift({id:'task-2',subject:'B',status:'pending',ready:true,revision:1});
  assert.equal((await h.overview()).tasks[0].id,'task-1');
  const task='task-1@2';
  await h.update({task,action:'wait',result:'choose image'},h.specialist);
  assert.equal((await h.update(submit,h.specialist)).ok,false);
  assert.equal((await h.update({task,action:'resume'})).phase,'working');
  await h.update({task,action:'priority',priority:'low'});
  assert.equal((await h.overview()).tasks[0].id,'task-2');
  assert.equal((await h.update({task,action:'cancel',result:'withdrawn'})).phase,'cancelled');
  assert.equal((await h.overview()).total,1);
  assert.equal(h.task.ownerName,'survey');
});

test('a worker cannot undo a hold; native edits preserve the stop until explicit lead resumption',async()=>{
  for (const action of ['pause','cancel','wait']) {
    const h=setup(), task='task-1@2';
    const hold=await h.update({task,action,result:'decision pending'});
    assert.equal((await h.update({task,action:'wait',result:'overwritten'},h.specialist)).ok,false);
    h.task.revision++;
    const card=(await h.overview({task:'task-1'})).tasks[0];
    assert.equal(card.phase,hold.phase);
    assert.equal((await h.update({...submit,task:card.ref},h.specialist)).reason,'on_hold');
    assert.equal((await h.update({task:card.ref,action:'resume'})).phase,'working');
    assert.equal((await h.update({...submit,task:card.ref},h.specialist)).phase,'review');
  }
});

test('an external edit during the durable write cannot yield an obsolete acceptance receipt',async()=>{
  const h=setup();
  await h.update(submit,h.specialist);
  h.table.put=(key,value)=>{h.db.set(key,value);h.task.revision++;};
  const receipt=await h.update(accept);
  assert.equal(receipt.reason,'revision_changed');
  assert.equal(receipt.task,'task-1@4');
  assert.equal((await h.overview()).tasks[0].phase,'review');
});

test('scope and gates survive a queued write; failed persistence never changes prior metadata',async()=>{
  const h=setup(),gate=Promise.withResolvers(),entered=Promise.withResolvers();
  const first=h.hub.run(h.exec(h.root),async ({state,save})=>{
    state.tasks['task-1'].priority='low';entered.resolve();await gate.promise;await save();
  });
  await entered.promise;
  const second=h.hub.run(h.exec(h.root),()=>assert.fail('revoked'));
  assert.equal((await h.overview()).tasks[0].priority,'high');
  h.ctx.agentTeams.isEnabled=()=>false;
  gate.resolve();
  await Promise.all([first,second].map(p=>assert.rejects(p,/TEAM_CHANGED/)));
  assert.equal((await h.overview()).ok,false);
  h.ctx.agentTeams.isEnabled=()=>true;
  h.table.put=()=>{throw new Error('disk')};
  await assert.rejects(h.update({task:'task-1@2',action:'pause',result:'defer'}),/disk/);
  assert.equal(h.db.get('lead').tasks['task-1'].phase,'working');
  h.ctx.tools.get=()=>undefined;
  assert.equal((await h.update(submit,h.specialist)).reason,'unavailable');
  h.ctx.tools.get=()=>({});
  await assert.rejects(h.update(submit,{...h.specialist}),/TEAM_DISABLED/);
});
