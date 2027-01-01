// Run via pack.mjs; no real composer or session is touched.
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';
const doc=new EventTarget(),disposers=[];
const install=vm.runInNewContext(readFileSync(new URL('../src/composer.ts',import.meta.url),'utf8')+'\ninstallComposer;', {kind:'memo',document:doc,Blob});
let sid='A',provider,menu=[],saved=0,revoked=0,removed=0,notice,bind,move;
const state={phase:'plain',attachmentIds:['x','y'],draft:'untouched'};
const card={closest:()=>null,getAttribute:()=>sid,contains:el=>el===button};
const image={getAttribute:()=>url};let url='blob:x';
const button={isConnected:true,closest:q=>q==='button'?button:card,contains:el=>el===image,querySelector:()=>image,getBoundingClientRect:()=>({left:50,bottom:60})};
const el={isContentEditable:true,closest:()=>card};
const data=['x','y'].map(id=>({id,kind:'image',file:new File([id],'image.png',{type:'image/png'}),previewUrl:'blob:'+id}));
const shell={editor:{getRootElement:()=>el},state:{getSnapshot:()=>state},notify:(l,v)=>notice=v,removeAttachment:key=>{assert.equal(key,'x');removed++;state.attachmentIds=['y'];return true}};
const original={ctx:{}};bind=original;
const ctx={effect:f=>disposers.push(f()),sessions:{binding:()=>bind},locale:{bind:()=>s=>s},
  contextMenus:{register(p){provider=p;return()=>provider=null},open({value}){menu=provider.resolve(value)}},
  conversation:{input:{for:()=>shell},resolveDraftAttachments:ids=>data.filter(d=>ids.includes(d.id)),releaseDraftAttachment:key=>{assert.equal(key,'x');revoked++}}};
install(ctx,async(id,parts,current)=>{assert.equal(id,'A');assert.equal(parts.length,1);assert.equal(parts[0].blob,data[0].file);saved++;return move(current)});
function open(key){menu=[];const e=new Event(key?'keydown':'contextmenu',{cancelable:true});Object.defineProperties(e,{target:{value:button},key:{value:key}});doc.dispatchEvent(e);assert.equal(e.defaultPrevented,!!menu.length);return menu[0]}
assert.equal(open('ContextMenu').label,'toMemo');assert(!open('Enter'));
let row=open();url='blob:y';await row.run();url='blob:x';assert.equal(saved,0);
row=open();bind={ctx:{}};await row.run();bind=original;assert.equal(saved,0);
state.phase='sending';assert(!open());state.phase='plain';url='unknown';assert(!open());url='blob:x';
move=async valid=>{sid='B';assert(!valid());return false};await open().run();sid='A';assert(!removed&&!revoked);
move=async()=>false;await open().run();assert.equal(notice,'moveFailed');assert(!removed&&!revoked);
move=async valid=>{state.draft='typing';assert(valid());return true};row=open();await Promise.all([row.run(),row.run()]);assert.equal(saved,3);assert.equal(removed,1);assert.equal(revoked,1);assert.equal(state.draft,'typing');assert.deepEqual(state.attachmentIds,['y']);
url='blob:y';row=open();disposers.reverse().forEach(fn=>fn());assert(!open());await row.run();assert.equal(saved,3);console.log('PASS stale URL, session swap, failed save, keyboard menu, duplicate clicks, concurrent typing, disposal');
