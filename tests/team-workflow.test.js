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
