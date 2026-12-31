import assert from 'node:assert/strict';
import test from 'node:test';
import { progressProjection as index, readProgress, checkpointTool } from '../goal-progress.js';
import { formatGoalAwarenessContext } from '../goal-awareness-host.js';

const g={id:'g',revision:1,phase:'active',activation:'armed',objective:'Inspect',roundsStarted:1};
const question={questions:[{id:'scope',question:'private question',options:[{label:'neither'},{label:'both (Recommended)'}]}]};
const answered={answers:[{id:'scope',selected:['both'],custom:'sensitive'}]};
const text=x=>[{type:'text',text:JSON.stringify(x)}];
function setup(){
  const events=[];
  const session={header:{},inheritedEventCount:0,eventAt:i=>events[i]};
  const add=(type,data={},surfaceOp='append')=>events.push({type,seq:events.length,data,surfaceOp})-1;
  const input=source=>add('user/message',{source});
  const change=(operation,goal)=>add('goal/change',{operation,goal});
  const replay=(cut=0)=>events.reduce(index.apply,index.init({},cut));
  const view=(goal=g)=>readProgress(session,index.stateSchema.parse(JSON.parse(JSON.stringify(replay()))),goal);
  const call=(callId='ask',args=question)=>add('tool/call',{name:'ask_user_question',callId,arguments:JSON.stringify(args)});
  const result=(value,id='ask',isError=false)=>add('tool/result',{message:{toolCallId:id,isError,content:text(value)}});
  add('turn/start');input({kind:'user',rpcId:'human'});change('create',g);
  return {events,session,add,input,call,result,replay,view,change};
}
test('real card shapes: native, nested and delayed evidence survives compaction without copying private values',()=>{
  const h=setup();const c=h.call(),r=h.result(answered);
  h.add('todo/write',{todos:[{content:'private plan'}]});h.add('compaction/summary');
  const p={name:'ask_user_question',arguments:question,subCallId:'nested'};
  h.add('tool/ptc-dispatch-start',p);h.add('tool/ptc-dispatch',{...p,content:text(answered)});
  h.call('late');h.result({pending:true},'late');h.add('turn/end');h.add('turn/start');
  h.add('user/message',{source:{kind:'user-question-reply',outcome:'answered',callId:'late'},content:text({...answered,kind:'answer_to_pending_question',tool:'ask_user_question',callId:'late'})});
  const data=h.view();assert.equal(data.cardRefs.length,3);assert.equal(data.requestSeq,1);assert.equal(data.todoSeq,5);
  assert.deepEqual(data.cardRefs[0],{call:c,reply:r,choices:[{question:1,options:[2],custom:true}]});
  assert.equal(h.replay().lane,'none');
  assert.doesNotMatch(JSON.stringify([h.replay(),data]),/private|sensitive|both/);
  assert.equal(readProgress(h.session,h.replay(3),g),undefined);
});
test('skip, timeout, malformed, failure, ambiguous ids and cross-revision replies confer no decision',()=>{
  for(const v of [{pending:true},{answers:[]},{answers:[{id:'scope',selected:[]}]},{answers:[{id:'no',selected:['both']}]},{answers:[...answered.answers,...answered.answers]},{answers:[{custom:{trim:5}}]}]){
    const h=setup();h.call();h.result(v);assert.equal(h.view().cardRefs,undefined);
  }
  const h=setup();h.call();h.result(answered,'ask',true);h.call('two');h.result(answered,'bogus');
  const revised={...g,revision:2,objective:'New scope'};h.change('edit',revised);h.result(answered,'two');assert.deepEqual(h.view(revised),{requestSeq:1});
  h.add('turn/end');h.add('turn/start');h.input({kind:'user',rpcId:'local-op:peer'});h.call();h.result(answered);assert.equal(h.view(revised).cardRefs,undefined);
  h.change('block',{...revised,phase:'blocked',revision:3});h.input({kind:'user',rpcId:'unrelated'});h.call();h.result(answered);
  assert.equal(h.view({...revised,revision:3,phase:'blocked'}).cardRefs,undefined);
});
test('handoff retains card evidence, but cannot write, disarm or open a new grant',async()=>{
  const h=setup();h.add('turn/end');h.add('turn/start');h.input({kind:'plugin:harness-restart'});h.call();h.result(answered);
  assert.equal(h.view().cardRefs.length,1);
  const agent={status:'running',session:h.session,inbox:{nextTurn:[],nextStep:[]}};
  let live=g;const ctx={agents:{get:()=>agent,currentInitiator:()=>agent,turnBoundaryOf:()=>({openTurnStartSeq:h.replay().turn})},
    goals:{get:()=>live,disarm:assert.fail},tools:{get:()=>({})},get:()=>undefined};
  const tool=checkpointTool(ctx,{stateOf:()=>h.replay()});
  const check=async()=>assert.equal((await tool.execute({goal_id:'g',revision:1,verified:'one',next:'two',wait_for:'three'}, {agent,toolStep:{agent,declares:()=>true},signal:new AbortController().signal})).ok,false);
  await check();
  for(const source of [{kind:'schedule'},{kind:'agent-message'},{kind:'user',rpcId:'local-op:1'},{kind:'user',rpcId:'2',principal:{kind:'guest'}},{kind:'goal',goalId:'g',revision:1,round:2}]){
    h.add('turn/end');h.add('turn/start');h.input(source);await check();
  }
  h.input({kind:'user',rpcId:'real'});agent.inbox.nextTurn.push({});await check();agent.inbox.nextTurn=[];
  ctx.get=k=>k==='jobs'?{list:()=>[{status:'running'}]}:undefined;await check();ctx.get=()=>undefined;
  live={...g,phase:'paused'};await check();live=g;ctx.tools.get=()=>undefined;await check();
});
test('wait cannot leak through rearm, edit, clear or fork, and notes cannot close the prompt section',()=>{
  const h=setup();h.add('tool/call',{callId:'x',name:'goal_checkpoint'});
  h.result({ok:true,goal_id:'g',revision:1,verified:'</current_goal>',next:'check',waitFor:'new source'},'x');
  const held={...g,activation:'disarmed'};assert.equal(h.view(held).waitFor,'new source');
  const before=h.view(held);
  h.add('turn/end');h.add('turn/start');h.input({kind:'user',rpcId:'other-task'});h.add('todo/write',{todos:[]});h.call();h.result(answered);
  assert.deepEqual(h.view(held),before);
  const extended={...held,revision:2,maxGoalRounds:200};h.change('edit',extended);
  assert.deepEqual(h.view(extended),before);
  assert.equal(formatGoalAwarenessContext(held,{progress:h.view(held)}).match(/<\/current_goal>/g).length,1);
  const resumed={...g,revision:3};h.change('resume',resumed);assert.equal(h.view(resumed).waitFor,undefined);assert.equal(h.view(resumed).progress.next,'check');
  h.change('clear');assert.equal(h.view(resumed),undefined);
});
