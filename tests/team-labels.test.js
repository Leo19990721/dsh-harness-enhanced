import test from 'node:test';
import assert from 'node:assert/strict';
import { registerTeamLabelsClient, teamLabel } from '../team-labels-client.js';
import { labelProjection, registerTeamLabels } from '../team-host.js';

const task = {id:'task-1',revision:2,status:'completed'};
const meta = {revision:2,priority:'high',phase:'review',result:'private',delivery:'internal'};
test('native done is not publication; declutter normal, closed, disabled and outdated rows',()=>{
  assert.equal(teamLabel(task,meta,true).label,'高 · 待验收');
  assert.equal(teamLabel(task,{...meta,priority:'normal',phase:'accepted'},true).label,'待交付');
  assert.equal(teamLabel(task,{...meta,phase:'delivered'},false).label,'Shared');
  assert.equal(teamLabel({...task,status:'pending',ready:false},{...meta,phase:'working'},true).label,'高 · 待前置');
  for(const m of [undefined,{...meta,revision:3},{...meta,phase:'constructor'}]) assert.equal(teamLabel(task,m,true),undefined);
});

test('only an explicitly incomplete publication shows partial delivery',()=>{
  const partial = {...meta,phase:'delivered',blockedCoverage:true};
  assert.deepEqual(teamLabel(task,partial,true),{label:'部分交付',title:'优先级：高 · 部分交付'});
  assert.equal(teamLabel(task,partial,false).label,'Partial');
  assert.equal(teamLabel(task,{...partial,blockedCoverage:false},true).label,'已交付');
  assert.equal(teamLabel(task,{...partial,phase:'accepted'},true).label,'高 · 待交付');
});

// Keep each slot instance mounted across projection updates. React compares
// effect dependencies by identity and cleans up before the next effect runs.
function panel() {
  const requests = [];
  const view = {document:{baseURI:'https://localhost/app/'},location:new URL('https://localhost/'),
    fetch(url,options) {
      let respond;
      const promise = new Promise(resolve=>{ respond = resolve; });
      requests.push({url,options,async reply(rows) {
        respond({status:rows ? 200 : 204,json:()=>rows});
        await new Promise(resolve=>setImmediate(resolve));
      }});
      return promise;
    }};
  const board = {enabled:true,tasks:[task,{...task,id:'task-2'}]};
  const projections = {agentTeam:board,harnessTeamLabels:0};
  const session = {running:true,sessionId:'s1'};
  let Label, current;
  const React = {
    createElement:(_type,_props,text)=>text,
    useState() {
      const row = current;
      return [row.data,data=>{row.data = data;}];
    },
    useEffect(effect,deps) {
      const row = current;
      if (row.deps?.every((v,i)=>Object.is(v,deps[i]))) return;
      row.cleanup?.();
      row.deps = deps;
      row.cleanup = effect();
    },
  };
  registerTeamLabelsClient({locale:{resolveText:()=> 'zh'},slots:{
    inject:(_slot,install)=>install(), register:({key},component)=>{
      assert.equal(key,'shared-tasks'); Label = component;
    },
  }},React,view);
  const rows = board.tasks.map(()=>({}));
  function render() {
    return rows.map((row,i)=>{
      current = row;
      return Label({itemId:board.tasks[i].id,sessionId:session.sessionId,
        useProjection:key=>projections[key], useSession:select=>select(session)});
    });
  }
  return {requests,projections,session,render,view};
}

test('open rows share same-turn label refreshes without refetching for stream activity',async()=>{
  const {render,requests,projections,session} = panel();
  let state = labelProjection.init(), seq = 0;
  function commit(type,data,surfaceOp) {
    state = labelProjection.apply(state,{type,data,seq:seq++,surfaceOp});
    const stamp = labelProjection.wire.view(state);
    assert.ok(Number.isSafeInteger(stamp));
    projections[labelProjection.key] = stamp;
    render();
  }
  commit('team/mode',{enabled:true});
  assert.deepEqual(render(),[null,null]);
  assert.equal(requests.length,1);
  await requests[0].reply({'task-1':meta,'task-2':meta});
  assert.deepEqual(render(),['高 · 待验收','高 · 待验收']);
  for (let i=0;i<50;i++) { projections.tokenUsage = {tokens:i}; render(); }
  const step = {turn:1,step:3};
  const callId = 'accept-last';
  commit('tool/call',{...step,callId,name:'team_update',arguments:'{"action":"accept","task":"task-2@2"}'});
  commit('tool/call',{...step,callId:'read-only',name:'team_overview',arguments:'{}'});
  commit('tool/result',{...step,message:{role:'tool',toolCallId:'read-only',source:{kind:'tool',callId:'read-only'},content:[]}},'append');
  assert.equal(requests.length,1);
  // DSH stores the name on tool/call only. tool/result identifies its call by message.toolCallId.
  commit('tool/result',{...step,message:{role:'tool',toolCallId:callId,source:{kind:'tool',callId},
    content:[{type:'text',text:'{"ok":true,"task":"task-2@2","phase":"accepted"}'}]}},'append');
  assert.equal(requests.length,2);
  await requests[1].reply({'task-1':meta,'task-2':{...meta,phase:'accepted'}});
  assert.deepEqual(render(),['高 · 待验收','高 · 待交付']);
  commit('assistant/message',{turn:1,step:4,message:{role:'assistant',source:{kind:'model'},
    content:[{type:'text',text:'Verified.'}]}},'append');
  assert.equal(requests.length,3);
  await requests[2].reply({'task-1':meta,'task-2':{...meta,phase:'delivered'}});
  assert.deepEqual(render(),['高 · 待验收','已交付']);
  assert.equal(session.running,true);
  session.running = false;
  render();
  assert.equal(requests.length,3);
});

test('late responses cannot overwrite newer labels or leak between sessions',async()=>{
  const {render,requests,projections,session} = panel();
  render();
  projections.harnessTeamLabels++;
  render();
  assert.equal(requests.length,2);
  await requests[1].reply({'task-1':{...meta,phase:'delivered'}});
  await requests[0].reply({'task-1':meta});
  assert.deepEqual(render(),['已交付',null]);
  session.sessionId = 's2';
  assert.deepEqual(render(),[null,null]);
  assert.equal(requests[2].url.search,'?sessionId=s2');
  assert.equal(requests[2].options.credentials,'same-origin');
  assert.equal(requests[2].options.redirect,'error');
  await requests[2].reply();
  assert.deepEqual(render(),[null,null]);
});

test('missing signal retains lifecycle refresh and invalid boards or origins issue no request',async()=>{
  const {render,requests,projections,session,view} = panel();
  delete projections.harnessTeamLabels;
  render();
  await requests[0].reply({'task-1':meta});
  session.running = false;
  render();
  await requests[1].reply({'task-1':{...meta,phase:'delivered'}});
  assert.deepEqual(render(),['已交付',null]);
  const {agentTeam} = projections;
  for (const change of [{enabled:false},{failure:'invalid'},{tasks:[]}]) {
    projections.agentTeam = {...agentTeam,...change};
    assert.deepEqual(render(),[null,null]);
  }
  view.document.baseURI = 'https://other.invalid/';
  projections.agentTeam = {...agentTeam};
  assert.deepEqual(render(),[null,null]);
  assert.equal(requests.length,2);
});

test('label transport exposes only matching card flags and never opens a session',async()=>{
  let route,enabled=true;
  const lead = {id:'s1',session:{header:{}}};
  const agents = new Map([['s1',lead],['child',{session:{header:{origin:'subagent'}}}]]);
  const ctx={connection:{fetch:{register:r=>route=r}},agents};
  const tasks = {'task-1':{...meta,scope:{total:10,done:1}},'task-2':meta};
  const hub={snapshot:async agent=>({root:agent,tasks:[task,{id:'task-2',revision:4}],
    state:{tasks},teams:{isEnabled:()=>enabled}})};
  registerTeamLabels(ctx,hub);
  const request=id=>route.fetch(new Request(`http://localhost${route.path}?sessionId=${id}`));
  const result=await request('s1');
  assert.deepEqual(await result.json(),{'task-1':{revision:2,priority:'high',phase:'review'}});
  assert.equal(result.headers.get('Cache-Control'),'no-store');
  tasks['task-1'].phase = 'delivered';
  const delivered = {revision:2,priority:'high',phase:'delivered'};
  assert.deepEqual(await (await request('s1')).json(),{'task-1':{...delivered,blockedCoverage:true}});
  tasks['task-1'].scope.done = 10;
  assert.deepEqual(await (await request('s1')).json(),{'task-1':delivered});
  for (const id of ['s1&sessionId=s1','s2','child','../s1']) assert.equal((await request(id)).status,204);
  enabled=false;
  assert.equal((await request('s1')).status,204);
});
