import assert from 'node:assert/strict';
import test from 'node:test';
import { install, projection } from '../task-continuity-host.js';
import { CONTINUITY_SOURCE, isDirectOwnerInput } from '../turn-source.js';

const owner = {kind:'user', rpcId:'request'};
const input = (source = owner, text = 'question') => ({role:'user', source, content:[{type:'text',text}]});
const open = (content, status='in_progress') => ({content, status});
function fixture({ cut=0, log=[], services={}, tools=['todo_write', 'subagent','team_task_list','team_task_get'],checkGuards }={}) {
  const events=[...log];
  let state=events.reduce(projection.apply,projection.init({},cut));
  const handlers={};
  const agent={id:'root',session:{header:{version:4,id:'root'},inheritedEventCount:cut,eventAt:i=>events[i],get seq(){return events.length;}},
    inbox:{nextTurn:[],nextStep:[]},steer:m=>agent.inbox.nextStep.push(m)};
  const ctx={on:(key,cb)=>handlers[key]=cb, get:key=>services[key],tools:{get:key=>tools.includes(key)?{}:undefined,checkGuards}};
  install(ctx,{stateOf:()=>state},m=>({role:'user',...m}));
  function emit(type,data={},surfaceOp) {
    const event={seq:events.length,type,data,surfaceOp};events.push(event);
    state=projection.apply(state,event);
    assert.deepEqual(projection.stateSchema.parse(JSON.parse(JSON.stringify(state))),state);
  }
  const message=m=>emit('user/message',m,'append');
  const args=()=>({agent,turn:state.turn,signal:new AbortController().signal});
  const prepare=async (...messages)=>{
    const d=await handlers['agent/pre-step'](args(),async()=>({kind:'enter',messages,startsRequestSeries:true}));
    assert.equal(d.startsRequestSeries,true);
    assert.deepEqual(d.messages.slice(0,messages.length),messages);
    const notes=d.messages.slice(messages.length);assert.ok(notes.length<=1);
    d.messages.forEach(message);
    if (!notes.length) return '';
    assert.equal(notes[0].source.kind,CONTINUITY_SOURCE);
    assert.equal(isDirectOwnerInput(notes[0].source),false);
    return notes[0].content[0].text;
  };
  const stop=()=>handlers['agent/turn-stopping'](args());
  const answer=()=>emit('assistant/message',{message:{content:[{type:'text',text:'ok'}]}});
  const write=(...todos)=>emit('todo/write',{todos});
  const start=(turn=1)=>emit('turn/start',{turn});
  const end=(reason={kind:'completed'})=>emit('turn/end',{reason});
  return {agent,handlers,emit,events,message,prepare,stop,answer,write,start,end,args};
}

test('steering and batched prompts reconcile even before a plan; messages are neither duplicated nor rewritten',async()=>{
  const h=fixture();h.start();assert.equal(await h.prepare(input()),'');
  const notice=await h.prepare(input());assert.match(notice,/arrival order.*priority/i);
  assert.match(notice,/natural checkpoint/i);assert.doesNotMatch(notice,/Answer side questions briefly then return/);
  assert.equal(await h.prepare(),'');
  h.end();h.start(2);const combined=await h.prepare(input(),input());
  assert.match(combined,/ongoing commitments/);
  const r=fixture({tools:[]});r.start();assert.doesNotMatch(await r.prepare(input(),input()),/delegate|whole-list|one writer/);
});

test('ordinary steering preserves a single displaced item past replacement, clearing it only on completion or clear',async()=>{
  const h=fixture();h.start();h.message(input());h.write(open('private original'));
  const seq=h.events.length-1;const first=await h.prepare(input(owner,'private steer'));
  assert.match(first,new RegExp(`Resume point:.*@${seq}`));assert.doesNotMatch(first,/private original|private steer/);
  h.write(open('second'));assert.match(await h.prepare(),/absent[\s\S]*private original/);
  h.answer();h.write(open('second','completed'));const check=await h.prepare();
  assert.match(check,/private original/);assert.equal(await h.prepare(),'');
  h.write(open('private original','completed'));assert.equal(await h.prepare(),'');
  h.emit('compaction/summary');assert.equal(await h.prepare(),'');
});

test('mixed steering references the active step and receipt count without copying private labels',async()=>{
  const h=fixture();h.start();h.message(input());h.write(open('private active'),open('private pending','pending'));
  const original=h.events.length-1;
  const note=await h.prepare(input({kind:'agent-message',senderSessionId:'first'},'private A'),input(owner,'private question'),
    input({kind:'subagent-settled',senderSessionId:'second'},'private B'));
  assert.match(note,new RegExp(`Resume point:.*@${original}.*in_progress.*pending`));assert.match(note,/2 child receipts/);
  assert.match(note,/arrival order.*priority/i);assert.doesNotMatch(note,/private/);
  h.answer();h.stop();assert.deepEqual(h.agent.inbox.nextStep,[]);
});

test('a burst of ten ordinary messages does not repeat the unchanged bookmark or let stale rows leak',async()=>{
  const h=fixture();h.start();h.message(input(owner,'private goal'));
  assert.match(await h.prepare(input()),/Resume point:.*owner input @1/);
  h.write(open('active'));const note=await h.prepare(input());assert.match(note,/Resume point: todo\/write/);
  for(let i=0;i<9;i++)assert.equal(await h.prepare(input()),'');
  h.write(open('next'));const changed=await h.prepare(input());
  assert.match(changed,/Resume point: todo\/write/);assert.doesNotMatch(changed,/"active"|"next"/);
  h.end();h.start(2);await h.prepare(input());h.end();h.start(3);assert.equal(await h.prepare(input()),'');
  const next=await h.prepare(input());assert.doesNotMatch(next,/todo\/write|active|"next"/);
});

test('a prior plan does not turn subsequent steering into repeated historical excerpts',async()=>{
  const h=fixture();h.start();h.message(input());h.write(open('older work'));h.end();h.start(2);
  assert.match(await h.prepare(input()),/Historical plan/);
  assert.match(await h.prepare(input()),/Resume point:/);
  for(let i=0;i<5;i++)assert.equal(await h.prepare(input()),'');
  h.write(open('temporary'));assert.match(await h.prepare(),/absent[\s\S]*older work/);
  h.write(open('temporary','completed'));assert.match(await h.prepare(),/older work/);
  h.write();assert.equal(await h.prepare(),'');h.end();h.start(3);assert.equal(await h.prepare(input()),'');
});

test('detect dropped open items, not ordinary completion, reordering or explicit clear',async()=>{
  const h=fixture();h.start();h.message(input());h.write(open('A'),open('B','pending'));
  h.write(open('B'),open('A','completed'));assert.equal(await h.prepare(),'');
  h.answer();h.write(open('C'));h.write(open('C','completed'));assert.match(await h.prepare(),/absent.*\n.*"B"/);
  assert.equal(await h.prepare(),'');h.write(open('D'));h.write();assert.equal(await h.prepare(),'');
  h.end();h.start(2);assert.equal(await h.prepare(input()),'');
});

test('first write across turns checks dropped work even after one intervening question, not indefinitely', async () => {
  const h=fixture();h.start();h.message(input());h.write(open('A'),open('B'),open('C','pending'));h.end();
  h.start(2);assert.match(await h.prepare(input()),/every still-relevant/);h.end();
  h.start(3);assert.equal(await h.prepare(input()),'');h.write(open('A'));
  assert.match(await h.prepare(),/absent[\s\S]*"B"[\s\S]*"C"/);assert.equal(await h.prepare(),'');
  h.write(open('new A'),open('new B'));h.end();
  for(const turn of [4,5]) {h.start(turn);await h.prepare(input());h.end();}
  h.start(6);assert.equal(await h.prepare(input()),'');
});

test('child results trigger one passive review, not periodic reminders', async () => {
  const h=fixture({services:{subagents:{capacityOf:()=>({running:1})}}});
  h.start();h.emit('step/start');h.message(input());
  for(const id of ['first','second']) {
    const text=await h.prepare(input({kind:'subagent-settled',senderSessionId:id},'sensitive receipt body'));
    assert.match(text,/each result promptly/);assert.doesNotMatch(text,/sensitive receipt body/);
  }
  h.emit('tool/call',{name:'send_message'});
  for(let i=0;i<4;i++){h.emit('step/start');assert.equal(await h.prepare(),'');}
  h.emit('step/start');assert.match(await h.prepare(),/who acts next/);
  const restored=fixture({log:h.events});restored.emit('step/start');assert.equal(await restored.prepare(),'');
  for(let i=0;i<14;i++){restored.emit('step/start');assert.equal(await restored.prepare(),'');}
  assert.equal(await restored.prepare(),'');assert.deepEqual(restored.agent.inbox.nextStep,[]);
  h.answer();h.stop();assert.equal(h.agent.inbox.nextStep.length,0);
});

const ask = text => input(owner,text);
const assigned = () => input();
const step = (h, name='read') => {h.emit('step/start');h.emit('tool/call',{name});h.emit('step/end');};
const team = {agentTeams:{isEnabled:()=>true,listTasks:()=>[]}};

test('owner message content is opaque to the continuity projection and pre-step',async()=>{
  for (const services of [{},team]) {
    const h=fixture({services});h.start();
    const message={role:'user',source:owner,get content(){throw Error('owner content must not be inspected');}};
    assert.equal(await h.prepare(message),'');
    for(let i=0;i<12;i++){step(h);assert.equal(await h.prepare(),'');}
    h.end();h.start(2);assert.equal(await h.prepare(message),'');
    assert.deepEqual(h.agent.inbox.nextStep,[]);
  }
});

test('repeated merges, checked replacements, compaction and cold replay keep only unresolved references',async()=>{
  const h=fixture();h.start();await h.prepare(assigned());h.write(open('alpha'),open('beta'),open('gamma'));
  h.write(open('alpha'),open('combined'));assert.match(await h.prepare(),/absent[\s\S]*"beta"[\s\S]*"gamma"/);
  assert.equal(await h.prepare(),'');h.answer();h.write(open('combined'),open('gamma','completed'));
  const second=await h.prepare();assert.match(second,/"beta"/);assert.match(second,/"alpha"/);assert.doesNotMatch(second,/"gamma"/);
  h.write(open('combined','completed'));assert.match(await h.prepare(),/"beta"/);assert.equal(await h.prepare(),'');h.end();
  const r=fixture({log:h.events});
  for(let turn=2;turn<7;turn++) {
    r.start(turn);const note=await r.prepare(ask('进度怎么样？'));
    if(turn===2)assert.match(note,/"alpha"[\s\S]*"beta"/);else assert.equal(note,'');
    assert.doesNotMatch(note,/"gamma"|"combined"/);
    r.emit('compaction/summary');assert.match(await r.prepare(),/"beta"/);assert.equal(await r.prepare(),'');r.end();
  }
  r.start(7);await r.prepare(ask('继续'));r.write(open('alpha','completed'),open('beta','completed'));r.end();
  r.start(8);assert.doesNotMatch(await r.prepare(ask('进度怎么样？')),/"beta"|"alpha"|Track owners/);
});

test('renaming the whole list after an intervening exchange preserves outstanding team evidence',async()=>{
  const h=fixture();h.start();h.message(input());h.write(open('A'),open('B'));
  await h.prepare(input({kind:'agent-message',senderSessionId:'worker'}));h.end();
  h.start(2);await h.prepare(input());h.end();
  h.start(3);assert.equal(await h.prepare(input()),'');h.write(open('merged'));
  const note=await h.prepare();assert.match(note,/worker @\d+/);assert.match(note,/"A"[\s\S]*"B"/);
  h.write();h.end();h.start(4);assert.equal(await h.prepare(input()),'');
});

test('distinct child receipt pointers survive questions without a plan, including a same-sender terminal result',async()=>{
  const h=fixture();h.start();h.message(input());
  for (const senderSessionId of ['A','B','C']) {
    h.emit('tool/call',{name:'send_message'});
    await h.prepare(input({kind:'agent-message',senderSessionId},'private-stage'));
  }
  assert.equal(await h.prepare(input({kind:'agent-message',senderSessionId:'C'},'private-stage')),'');
  assert.match(await h.prepare(input({kind:'agent-message',senderSessionId:'C'},'private-new-blocker')),/each result promptly/);
  for (const stopReason of ['error','completed']) {
    const final=await h.prepare(input({kind:'subagent-settled',senderSessionId:'C',stopReason},'private-final'));
    assert.match(final,/each result promptly/);assert.doesNotMatch(final,/private-final/);
  }
  h.emit('compaction/summary');assert.match(await h.prepare(),/A @\d+/);h.end();
  const r=fixture({log:h.events});r.agent.session.eventAt=()=>assert.fail('no history needed');
  for(let i=2;i<7;i++) {
    r.start(i);assert.equal(await r.prepare(input()),'');r.emit('compaction/summary');const note=await r.prepare();r.end();
    for(const id of ['A','B','C'])assert.match(note,new RegExp(id+' @\\d+'));
    assert.doesNotMatch(note,/private-/);
  }
  assert.doesNotMatch(JSON.stringify(r.events.reduce(projection.apply,projection.init({},0))),/private-/);
});

test('Team board works without a plan or role and remains silent on rejected sources',async()=>{
  let reads=0;
  const services={agentTeams:{isEnabled:()=>true,listTasks:()=>{reads++;return [
    {id:'t1',revision:1,status:'pending',subject:'unclaimed',ready:true,blockedBy:[]}]}}};
  for(const source of [{kind:'schedule'},{kind:'webhook'},{kind:'goal'},{...owner,principal:{kind:'guest'}}]) {
    const h=fixture({services});h.start();assert.equal(await h.prepare(input(source),assigned()),'');
    assert.equal(await h.prepare(),'');assert.equal(reads,0);
  }
  const h=fixture({services});h.start();assert.equal(await h.prepare(ask('进展如何？')),'');
  const board=await h.prepare(input({kind:'subagent-settled',senderSessionId:'worker'}));
  assert.match(board,/Team board[\s\S]*unclaimed/);
  for(let i=0;i<10;i++){step(h);assert.equal(await h.prepare(),'');}assert.equal(reads,1);
});

test('an enabled Team does not expose its backlog for ordinary work or a discussion of coordination',async()=>{
  let reads=0;
  const h=fixture({services:{agentTeams:{isEnabled:()=>true,listTasks:()=>{reads++;return [{id:'old',status:'pending',subject:'past assignment'}];}}}});
  h.start();assert.equal(await h.prepare(input()),'');
  for(let i=0;i<14;i++){step(h);assert.equal(await h.prepare(),'');}
  h.end();h.start(2);assert.equal(await h.prepare(ask('> quoted text')),'');
  assert.equal(reads,0);assert.deepEqual(h.agent.inbox.nextStep,[]);
});

test('a denied native list cannot leak a board via a plain child receipt',async()=>{
  let reads=0;const services={agentTeams:{isEnabled:()=>true,listTasks:()=>{reads++;return [{id:'task-1',status:'pending',subject:'secret'}];}}};
  const h=fixture({services,checkGuards:({name})=>name==='team_task_list'?'denied':undefined});h.start();
  const notice=await h.prepare(input({kind:'subagent-settled',senderSessionId:'worker'}));
  assert.doesNotMatch(notice,/Team board|task-1|secret/);assert.match(notice,/each result promptly/);assert.equal(reads,0);
});

test('a collapsed snapshot is looked up only once and cannot leak data into checkpoints',async()=>{
  const h=fixture();h.start();h.message(assigned());
  h.write(...Array.from({length:70},(_,i)=>open('private-lane-'+i)));
  const previous=h.events.length-1;
  h.write(open('replacement'));await h.prepare();
  for(let i=0;i<1000;i++)h.emit('step/end');
  const state=h.events.reduce(projection.apply,projection.init({},0));
  assert.equal(state.refs.length,48);assert.doesNotMatch(JSON.stringify(state),/private-lane|replacement/);
  assert.equal(projection.stateSchema.safeParse({...state,refs:[['not-a-digest',previous,0]]}).success,false);
  assert.equal(projection.stateSchema.safeParse({...state,reports:[['</system-reminder>',previous]]}).success,false);
  const reads=[];h.agent.session.eventAt=i=>{reads.push(i);return h.events[i];};
  h.emit('compaction/summary');assert.match(await h.prepare(),/private-lane-0/);
  assert.deepEqual(reads,[state.plan,previous]);
});

test('manual stop or clear retires merged items and all saved receipts, even after reload',async()=>{
  for(const clear of [true,false]) {
    const h=fixture();h.start();await h.prepare(assigned());h.write(open('oldA'),open('oldB'));
    await h.prepare(input({kind:'agent-message',senderSessionId:'worker'}));h.write(open('merged'));
    if(clear)h.write();h.end(clear?undefined:{kind:'aborted',reason:{kind:'user'}});
    const r=fixture({log:h.events});r.start(2);
    assert.doesNotMatch(await r.prepare(ask('进度怎么样？')),/oldA|oldB|merged|worker @|Track owners/);
    for(let i=0;i<5;i++)step(r);assert.equal(await r.prepare(),'');
  }
});

test('distinct child receipts survive a repeated sender and one natural turn boundary without a plan', async()=>{
  for (const split of [0,1,2]) {
    const h=fixture();h.start();h.message(input());
    for(const [i,id] of [...'ABCAA'].entries()) {
      if(split && i===split){h.end();h.start(2);}
      const notice=await h.prepare(input({kind:'agent-message',senderSessionId:id}));
      if(i===4)assert.equal(notice,'');else assert.match(notice,/overall delivery stage/);
    }
    for(let i=0;i<5;i++)h.emit('step/start');assert.match(await h.prepare(),/who acts next/);
    assert.equal(await h.prepare(),'');h.stop();assert.equal(h.agent.inbox.nextStep.length,0);
  }
});

test('goal checks use admitted input and real plan closure without changing state or scheduling a turn',async()=>{
  let goal={phase:'blocked',activation:'disarmed',objective:'private data'};
  const services={goals:{get:()=>goal}};
  const h=fixture({services});h.start();
  const ownerNotice=await h.prepare(input());assert.match(ownerNotice,/recheck its actual state/);
  assert.doesNotMatch(ownerNotice,/private data/);assert.equal(await h.prepare(),'');
  const reply=await h.prepare(input({kind:'agent-message',senderSessionId:'a'}));
  assert.match(reply,/never the authority/);assert.doesNotMatch(reply,/private data|recorded blocker/);
  h.emit('goal/change');assert.match(await h.prepare(input({kind:'tool-jobs'})),/cannot authorize a goal update/);
  for(let i=0;i<4;i++)assert.doesNotMatch(await h.prepare(input({kind:'tool-jobs'})),/recorded blocker/);
  goal={phase:'active',activation:'armed'};
  h.write(open('A'));h.write(open('A','completed'));
  assert.match(await h.prepare(),/checked list alone is not proof/);assert.equal(await h.prepare(),'');
  h.answer();h.stop();assert.deepEqual(h.agent.inbox.nextStep,[]);
  h.write(open('A'));h.end();h.start(2);await h.prepare(input());h.write(open('A','completed'));
  assert.match(await h.prepare(),/checked list alone is not proof/);
  h.write(open('A'),open('B'));h.write(open('A','completed'));
  const dropped=await h.prepare();assert.match(dropped,/"B"/);assert.doesNotMatch(dropped,/checked list alone/);
  for(const phase of ['paused','complete','active','blocked']) {
    goal={phase,activation:phase==='active'?'armed':'disarmed'};
    for(const source of [owner,{kind:'schedule'},{kind:'webhook'},{...owner,rpcId:'local-op:peer'},{...owner,principal:{kind:'guest'}}]) {
      const f=fixture({services});f.start();const text=await f.prepare(input(source));
      assert.equal(!!text,phase==='blocked' && source===owner);f.answer();f.stop();assert.equal(f.agent.inbox.nextStep.length,0);
    }
  }
});

test('delivery review after last running item even with independent pending work; never close just from a list',async()=>{
  const goal={phase:'blocked',activation:'disarmed'};
  const h=fixture({services:{goals:{get:()=>goal,complete:assert.fail,clear:assert.fail}}});
  h.start();await h.prepare(input());h.write(open('main'),open('later','pending'));
  h.write(open('main','completed'),open('later','pending'));
  const notice=await h.prepare();assert.match(notice,/use update_goal complete/);assert.match(notice,/required step is deferred/);
  assert.equal(await h.prepare(),'');h.write(open('main','completed'),open('later','pending'));
  assert.doesNotMatch(await h.prepare(),/use update_goal complete/);
  h.write(open('later'));h.write(open('later','pending'));assert.doesNotMatch(await h.prepare(),/use update_goal complete/);
  h.answer();h.stop();assert.deepEqual(h.agent.inbox.nextStep,[]);
});

test('cleared work, a foreign sender or a manual stop do not revive stale lanes',async()=>{
  const h=fixture();h.start();h.message(input());h.write(open('A'),open('B'));
  h.message(input({kind:'agent-message',senderSessionId:'a'}));h.write();
  for(let i=0;i<7;i++) h.emit('step/start');assert.equal(await h.prepare(),'');
  h.write(open('A'),open('B'));h.end({kind:'aborted',reason:{kind:'user'}});h.start(2);
  assert.equal(await h.prepare(input()),'');
  assert.equal(await h.prepare(input({kind:'subagent-settled',senderSessionId:'x',principal:{kind:'guest'}})),'');
});

test('a timer, guest, or stop cannot lend an unrelated late child the prior owner plan',async()=>{
  for(const mode of ['schedule','guest','stop']) {
    const h=fixture();h.start();h.message(input());h.write(open('A'),open('B'));
    if(mode!=='stop')h.message(input(mode==='guest'?{...owner,principal:{kind:'guest'}}:{kind:'schedule'}));
    h.end(mode==='stop'?{kind:'aborted',reason:{kind:'user'}}:undefined);h.start(2);
    assert.equal(await h.prepare(input({kind:'subagent-settled',senderSessionId:'late'})),'');
    h.write(open('stray'));assert.equal(await h.prepare(),'');h.end();h.start(3);
    const notice=await h.prepare(input());assert.doesNotMatch(notice,/stray/);
    if(mode==='stop') assert.equal(notice,'');else assert.match(notice,/"A"/);
  }
});

test('replay restores owner plan once across a timer, a child return and restart but not into an inherited prefix',async()=>{
  const a=fixture();a.start();a.message(input());a.write(open('original'));a.end();
  a.start(2);assert.equal(await a.prepare(input({kind:'schedule'})),'');a.write(open('timer'));a.end();
  for(const kind of ['plugin:harness-restart','subagent-settled','tool-jobs']) {
    const h=fixture({log:a.events});h.start(3);
    assert.equal(await h.prepare(input({kind})),'');h.answer();h.stop();assert.equal(h.agent.inbox.nextStep.length,0);
    const ordinary=fixture({log:a.events.slice(0,4)});ordinary.start(2);
    assert.match(await ordinary.prepare(input({kind})),/original/);
  }
  const b=fixture({log:a.events});b.start(3);assert.match(await b.prepare(input()),/original/);
  b.end();b.start(4);assert.equal(await b.prepare(input()),'');
  const child=fixture({log:a.events,cut:a.events.length});child.start(3);assert.equal(await child.prepare(input()),'');
});

test('scheduled changes differ from deliveries; manual stop and cleared work cannot revive',async()=>{
  const h=fixture();h.start();h.message(input());h.write(open('X'));
  h.message(input({kind:'schedule'},'[SCHEDULE CHANGE]\nupdated'));h.write();h.end();h.start(2);
  assert.equal(await h.prepare(input()),'');h.write(open('Y'));h.message(input({kind:'webhook'}));
  h.end({kind:'aborted',reason:{kind:'user'}});h.start(3);assert.equal(await h.prepare(input()),'');
});

test('unadmitted closing notice loses authority at turn boundary, including a recovered solo wakeup',async()=>{
  const h=fixture();h.start();h.message(input());h.write(open('A'));h.message(input());h.answer();h.stop();
  const [check]=h.agent.inbox.nextStep;assert.ok(check);h.end({kind:'aborted',reason:{kind:'user'}});h.start(2);
  const run=async messages=>h.handlers['agent/pre-step']({...h.args(),messages},async()=>({kind:'enter',messages:[...messages,input({kind:'runtime-context'})]}));
  assert.deepEqual((await run([check])).messages,[]);
  const fresh=input(owner,'changed my mind');assert.deepEqual((await run([check,fresh])).messages,[fresh,input({kind:'runtime-context'})]);
});

test('one same-turn closing check across re-registration; no extra call while waiting, after updates or on non-owner turns',async()=>{
  for(const mode of ['active','queued','delegated','busy','job','cleared','rewritten','guest','pending','cancelled','child','tool']) {
    const h=fixture({services:{subagents:{capacityOf:()=>({running:mode==='busy'?1:0})},jobs:{list:()=>mode==='job'?[{status:'running'}]:[]}}});
    h.start();h.message(input());h.write(open('A',mode==='pending'?'pending':'in_progress'));
    h.message(input());h.answer();
    if(mode==='queued') h.agent.inbox.nextTurn.push(input());
    if(mode==='delegated') h.emit('tool/call',{name:'remote_send_message'});
    if(mode==='cleared') h.write();
    if(mode==='rewritten') h.write(open('A'),open('B'));
    if(mode==='guest') h.message(input({...owner,principal:{kind:'guest'}}));
    if(mode==='child') h.agent.session.header.origin='subagent';
    if(mode==='tool') h.emit('assistant/message',{message:{content:[{type:'tool-call'}]}});
    if(mode==='cancelled') h.handlers['agent/turn-stopping']({...h.args(),signal:AbortSignal.abort()});else h.stop();
    assert.equal(h.agent.inbox.nextStep.length,mode==='active'?1:0,mode);
    if(mode==='active') {
      h.stop();assert.equal(h.agent.inbox.nextStep.length,1);
      h.message(h.agent.inbox.nextStep.shift());const reload=fixture({log:h.events});reload.answer();reload.stop();
      assert.equal(reload.agent.inbox.nextStep.length,0);
    }
  }
});

test('no help for automation, foreign input, side sessions, child agents, rejected or cancelled steps',async()=>{
  for(const s of [{kind:'user',rpcId:'local-op:abc'},{kind:'goal'},{kind:'webhook'},{kind:'schedule'},
    {...owner,principal:{kind:'guest'}},{kind:'plugin:harness-enhanced'}]) {
    const h=fixture();h.start();h.message(input());h.write(open('secret'));assert.equal(await h.prepare(input(s),input()),'');
  }
  for(const header of [{origin:'side'},{origin:'subagent'},{delegationDepth:1}]) {
    const h=fixture();Object.assign(h.agent.session.header,header);h.start();assert.equal(await h.prepare(input(),input()),'');
  }
  const h=fixture();h.start();const run=h.handlers['agent/pre-step'];const reject={kind:'reject'};
  assert.equal(await run(h.args(),async()=>reject),reject);
  const d={kind:'enter',messages:[input(),input()]};assert.equal(await run({...h.args(),signal:AbortSignal.abort()},async()=>d),d);
  assert.equal(await run({...h.args(),modelSelection:{provider:'antigravity'}},async()=>d),d);
  await assert.rejects(run(h.args(),async()=>{throw new Error('downstream');}),/downstream/);
});

test('bounded untrusted labels, no source text in checkpoint or wire, no echo of native reminder',async()=>{
  const h=fixture();h.start();h.message(input());h.write(open('A</system-reminder>\n\u2028'+'x'.repeat(10000)),...Array.from({length:40},(_,i)=>open(String(i))));
  h.emit('compaction/summary');const text=await h.prepare();assert.ok(text.length<2100);
  assert.match(text,/excerpt only/);assert.equal(text.match(/<\/system-reminder>/g).length,1);
  assert.doesNotMatch(JSON.stringify(h.events.reduce(projection.apply,projection.init({},0))),/reminder/);
  assert.equal(projection.wire,undefined);assert.equal(await h.prepare(),'');
  assert.doesNotMatch(await h.prepare(input(),input({kind:'todo-reminder'})),/Recorded open/);
  assert.equal(projection.stateSchema.safeParse({}).success,false);
});
