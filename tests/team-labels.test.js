import test from 'node:test';
import assert from 'node:assert/strict';
import { teamLabel } from '../team-labels-client.js';
import { registerTeamLabels } from '../team-host.js';

const task = {id:'task-1',revision:2,status:'completed'};
const meta = {revision:2,priority:'high',phase:'review',result:'private',delivery:'internal'};
test('native done is not publication; declutter normal, closed, disabled and outdated rows',()=>{
  assert.equal(teamLabel(task,meta,true).label,'高 · 待验收');
  assert.equal(teamLabel(task,{...meta,priority:'normal',phase:'accepted'},true).label,'待交付');
  assert.equal(teamLabel(task,{...meta,phase:'delivered'},false).label,'Shared');
  assert.equal(teamLabel({...task,status:'pending',ready:false},{...meta,phase:'working'},true).label,'高 · 待前置');
  for(const m of [undefined,{...meta,revision:3},{...meta,phase:'constructor'}]) assert.equal(teamLabel(task,m,true),undefined);
});

test('label transport exposes only matching card flags and never opens a session',async()=>{
  let route,enabled=true;
  const lead = {id:'s1',session:{header:{}}};
  const agents = new Map([['s1',lead],['child',{session:{header:{origin:'subagent'}}}]]);
  const ctx={connection:{fetch:{register:r=>route=r}},agents};
  const hub={snapshot:async agent=>({root:agent,tasks:[task,{id:'task-2',revision:4}],
    state:{tasks:{'task-1':meta,'task-2':meta}},teams:{isEnabled:()=>enabled}})};
  registerTeamLabels(ctx,hub);
  const request=id=>route.fetch(new Request(`http://localhost${route.path}?sessionId=${id}`));
  const result=await request('s1');
  assert.deepEqual(await result.json(),{'task-1':{revision:2,priority:'high',phase:'review'}});
  assert.equal(result.headers.get('Cache-Control'),'no-store');
  for (const id of ['s1&sessionId=s1','s2','child','../s1']) assert.equal((await request(id)).status,204);
  enabled=false;
  assert.equal((await request('s1')).status,204);
});
