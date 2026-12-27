// Isolated visual regression: use the installed Conversation queue and its
// text evaluator, stub only surrounding slots, icons and the session store.
// NODE_PATH: playwright-core, esbuild, react and react-dom. No live session.
const {execFileSync} = require('node:child_process');
const {readFileSync} = require('node:fs');
const {join} = require('node:path');
const assert = require('node:assert/strict');
const {chromium} = require('playwright-core');
const esbuild = require('esbuild');
const root = process.argv[3] || join(process.env.DSH_INSTALL_DIR,'../dsh-client-ui-conversation/src/client');
const names = ['queue/QueueDock.tsx','queue/QueueDock.module.css','conversation/user-text-document.ts','user-text/whitespace-rules.ts','user-text/UserText.module.css'];
const [dock,css,documentSource,space,ellipsis] = JSON.parse(execFileSync(process.env.DSH_NODE_EXECUTABLE,
  ['-e',"const fs=require('node:fs');process.stdout.write(JSON.stringify(process.argv.slice(1).map(f=>fs.readFileSync(f,'utf8'))))",...names.map(f=>join(root,f))],
  {windowsHide:true,env:{...process.env,ELECTRON_RUN_AS_NODE:'1'},encoding:'utf8'}));
const render = esbuild.buildSync({stdin:{contents:`
  import React, {useCallback,useEffect,useId,useMemo,useState} from 'react';
  import {createRoot} from 'react-dom/client';
  const css=new Proxy({}, {get:(_,key)=>key});
  const NS='conversation', extractTextContent=c=>c.filter(x=>x.type==='text').map(x=>x.text).join('');
  const IconQueueOutlineRegular=()=> <span>◷</span>,Tooltip=({children})=>children;
  ${dock.slice(dock.indexOf('const EMPTY_QUEUE'),dock.indexOf('export const queueDockEntry'))}
  ${documentSource.replace(/import type [^;]*?from '[^']+';?/g,'')}
  ${space.replace(/import type [^;]*?from '[^']+';?/g,'')}
  let mod, rule, Label;window.__ModuleLoader__={load(m){mod=m}};
  ${readFileSync(join(__dirname,'../../client.js'),'utf8')}
  const key='harness-enhanced.queue-preview';
  const scope={effect:fn=>fn(),uiConversation:{userText:{register:r=>{if(r.id===key)rule=r}}},slots:{
    inject(n,fn){if(n==='conversation.user.text.node')fn()},register(o,fn){if(o.key===key) Label=fn}}};
  mod.factory(()=>React).apply({effect(){},slots:scope.slots,inject(deps,fn){if(deps.includes('uiConversation'))fn(scope)}});
  function Example({item, enhanced}) {
    const store={subagent:{address:{mode:'caller'}},pendingSubmissions:[],running:true};
    const props={input:{},useSession:f=>f(store),useProjection:()=>({'next-turn':[item]})};
    function renderFactorySlot(k,input){
      const nodes=new UserTextDocument().evaluate(input,enhanced?[rule,trimWhitespaceRule,collapseWhitespaceRule]:[trimWhitespaceRule,collapseWhitespaceRule]);
      return <span className="ellipsis">{nodes.map(n=>n.id===key?<Label key={n.start} {...props} raw={input.text.slice(n.start,n.end)} />:n.data.display??input.text.slice(n.start,n.end))}</span>;
    }
    return <QueueDock {...props} renderFactorySlot={renderFactorySlot}/>;
  }
  const row=(source,...texts)=>({id:'item',source,content:texts.map(text=>({type:'text',text}))});
  const batch='[SCHEDULE REMINDER BATCH]\\nThis is a scheduled message from the user\\nreminders_json: '+JSON.stringify([{schedule_id:'schedule-example',occurrence_at:'2026-12-27T09:00:00.000Z',reminder_prompt:'Example'}]);
  const stop='Background subagent skill-audit was stopped before it finished.';
  const samples=[row({kind:'schedule'},batch),row({kind:'subagent-settled',form:'notice',stopReason:'aborted',senderSessionId:'worker'},stop,'It left no closing message.')];
  createRoot(document.getElementById('app')).render(<>{[false,true].map(active=><section key={String(active)}><strong>{active?'更新后':'更新前'}</strong>{samples.map((item,i)=><Example key={i} item={item} enhanced={active}/>)}</section>)}<aside><Example item={row({kind:'user'},batch)} enhanced={true}/></aside></>);
  `,loader:'tsx',resolveDir:process.cwd()},nodePaths:process.env.NODE_PATH.split(require('path').delimiter),bundle:true,write:false,define:{'process.env.NODE_ENV':'"production"'}}).outputFiles[0].text;
(async()=>{
  const browser=await chromium.launch({headless:true,channel:'chrome'});
  try {
    const page=await browser.newPage({viewport:{width:680,height:400},timezoneId:'Asia/Shanghai'});
    const errors=[];page.on('pageerror',e=>errors.push(e.message));
    await page.setContent('<meta charset="utf-8"><div id="app"></div><style>'+css+ellipsis+`
      body{margin:0;background:white;color:#24262a;font:15px "Microsoft YaHei UI",sans-serif;--dsh-composer-side-clearance:0px;--dsh-composer-dock-inset:0px;--dsh-composer-card-max-width:800px;--dsh-composer-stack-gap:0px;--dsw-font-family:"Microsoft YaHei UI",sans-serif;--dsw-font-xs-13:14px/24px sans-serif;--dsw-alias-border-l1:#e4e6e8;--dsw-specific-menu:#f7f8f9;--dsw-radius-lg:10px}
      section{display:grid;grid-template-columns:minmax(0,1fr);gap:9px;padding:14px 20px 16px}aside{display:none}strong{font-weight:600}
    </style>`);
    await page.addScriptTag({content:render});
    await page.waitForSelector('section:nth-child(2) .preview',{timeout:3000}).catch(e=>{throw new Error(JSON.stringify(errors)||e.message)});
    const previews=await page.locator('.preview').allTextContents();
    assert.deepEqual(errors,[]);assert.equal(previews.length,5);assert.equal(previews[0],previews[4]);
    assert.equal(previews[2],'定时任务 · 17:00 · 本轮结束后执行');assert.equal(previews[3],'子任务通知 · skill-audit · 上一轮中断');
    if(process.argv[2])await page.locator('#app').screenshot({path:process.argv[2]});
    await page.setViewportSize({width:360,height:500});
    assert.equal(await page.evaluate(()=>document.body.scrollWidth>innerWidth),false);
    console.log('PASS: original user text, two internal notices, 680/360, no page errors');
  } finally {await browser.close()}
})().catch(e=>{console.error(e);process.exitCode=1});
