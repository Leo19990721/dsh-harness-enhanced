import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';
import { queuePreview, queuePreviewRule } from '../queue-preview-client.js';

const sample = { schedule_id:'schedule-abc', occurrence_at:'2026-12-27T09:00:00.000Z', reminder_prompt:'private task' };
const batch = `[SCHEDULE REMINDER BATCH]\nThis is a scheduled message from the user\nreminders_json: ${JSON.stringify([sample])}`;
const once = `[SCHEDULE REMINDER]\nThis is a scheduled message from the user\nschedule_id_json: "abc"\noccurrence_at: ${sample.occurrence_at}\nreminder_prompt_json: "private task"`;
const stopped = 'Background subagent skill-audit was stopped before it finished.';
const row = (source,...blocks) => ({source,content:blocks.map(text => ({type:'text',text}))});
const notice = {kind:'subagent-settled',form:'notice',stopReason:'aborted',senderSessionId:'worker'};
const schedule = {kind:'schedule'};
const facts = {read:k=>k==='collapseWhitespace'||k==='trimWhitespace'};

test('the preview is queue-only and requires exact live provenance, including pending echoes',()=>{
  assert.equal(queuePreviewRule.match(batch,0,facts).end,batch.length);
  for(const text of [batch,once,stopped]) {
    assert.equal(queuePreviewRule.match(text,0),undefined);
    assert.equal(queuePreviewRule.match(text,1,facts),undefined);
    assert.equal(queuePreviewRule.match(text,0,{read:k=>k==='trimWhitespace'}),undefined);
    const item=row(text===stopped?notice:schedule,text), owner=row({kind:'user'},text);
    for(const rows of [[owner],[item,owner],[item,item],[],undefined])assert.equal(queuePreview(text,rows,[]),undefined);
    assert.equal(queuePreview(text,[item],[{text}]),undefined);
    assert.equal(queuePreview(text,[item],undefined),undefined);
    assert.equal(queuePreview(text,[item],[]).includes('private'),false);
  }
});

test('native batch, single reminder and multipart child messages have compact local labels',()=>{
  const show=(source,...blocks)=>queuePreview(blocks.join(''),[row(source,...blocks)],[]);
  for(const text of [batch,once])assert.match(show(schedule,text),/^定时任务 · \d\d:\d\d · 本轮结束后执行$/u);
  assert.match(show(schedule,batch.replace(JSON.stringify([sample]),JSON.stringify([sample,sample]))),/2 项/u);
  for(const invalid of [batch+'x',batch.replace('09:00','58:00'),batch.replace('reminders_json','other'),once.replace('occurrence_at','x')])assert.equal(show(schedule,invalid),undefined);
  assert.equal(show(notice,stopped,'It left no closing message.'),'子任务通知 · skill-audit · 上一轮中断');
  assert.equal(show({...notice,stopReason:'error'},'Background subagent qa failed before it finished.'),'子任务通知 · qa · 上一轮出错');
  assert.equal(show({...notice,kind:'agent-message',form:'relay'},'Agent qa sent a message: ','private'),'协作消息 · qa · 待处理');
  assert.equal(show({kind:'tool-jobs',form:'notice'},'background job abc (private) finished.'),'后台任务 · 结果待处理');
});

test('the built client reads current queue data, never rewrites messages and disposes the rule',async()=>{
  let mod,render;const rules=new Set(),off=[];
  runInNewContext(await readFile(new URL('../client.js',import.meta.url),'utf8'),{window:{__ModuleLoader__:{load(m){mod=m;}}}});
  const scope={uiConversation:{userText:{register(rule){rules.add(rule.id);return ()=>rules.delete(rule.id);}}},
    effect(fn){off.push(fn());},slots:{inject(key,fn){if(key==='conversation.user.text.node')fn();},
      register({key},fn){if(key===queuePreviewRule.id)render=fn;}}};
  mod.factory(()=>({createElement:(_,props,label)=>({props,label})})).apply({slots:scope.slots,effect(){},inject(deps,fn){if(deps.includes('uiConversation'))fn(scope);}});
  const rows=[row(schedule,batch)],original=JSON.stringify(rows);
  const props={raw:batch,useProjection:key=>key==='inbox'?{'next-turn':rows}:undefined,useSession:fn=>fn({pendingSubmissions:[]})};
  assert.ok(rules.has(queuePreviewRule.id));assert.match(render(props).label,/定时任务/u);assert.equal(original,JSON.stringify(rows));
  rows[0].source={kind:'user'};assert.equal(render(props),batch.replaceAll('\n',' '));
  assert.equal(render({raw:stopped}),stopped);off.forEach(fn=>fn());assert.equal(rules.size,0);
});
