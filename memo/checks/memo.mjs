// Explicit runner so the parent package does not depend on this package's stage.
import assert from 'node:assert/strict';
import test from 'node:test';
import {createRequire} from 'node:module';
import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import vm from 'node:vm';

const stage=join(import.meta.dirname,'..','stage');
const name='@dsh-local/view-e2ff5d59-9551-4521-add2-dac37b57e782';
const kind=name+':memo';
const code=readFileSync(join(stage,'client.js'),'utf8');
const peer=host=>'dsh-peer:'+JSON.stringify([host,'session','example']);

// Transaction double: two separate plugin lifetimes can share a persistent store.
// Synthetic inputs only. No real profile, browser, remote or OS clipboard.
function storage() {
  const local=new Map(),files=new Map(),broadcasts=[];
  const localStorage={getItem:k=>local.get(k)??null,setItem:(k,v)=>local.set(k,v),removeItem:k=>local.delete(k)};
  const indexedDB={open(dbName,version){
    assert.equal(dbName,kind+':files');assert.equal(version,1);
    const request={result:{close(){},transaction(table,mode){
      assert.equal(table,'files');
      const tx={objectStore(key){
        assert.equal(key,table);
        return {
          index(index){assert.equal(index,'owner');return {getAll:owner=>({result:[...files.values()].filter(x=>x.owner===owner)})}},
          add(row){assert.equal(mode,'readwrite');assert(!files.has(row.id));files.set(row.id,row)},
          delete(id){assert.equal(mode,'readwrite');files.delete(id)},
          put(row){assert.equal(mode,'readwrite');files.set(row.id,row)},
        };
      }};
      queueMicrotask(()=>tx.oncomplete());return tx;
    }}};
    queueMicrotask(()=>request.onsuccess());return request;
  }};
  class BroadcastChannel {constructor(key){assert.equal(key,kind+':files')}postMessage(payload){broadcasts.push(payload)} close(){}}
  return {env:{localStorage,indexedDB,BroadcastChannel},local,files,broadcasts};
}
function load(db,inspect=false){
  let mod;
  const window=new EventTarget();window.__ModuleLoader__={load:m=>mod=m};
  const env={...db.env,window,queueMicrotask,Blob,Response,crypto};
  // Only instrument this in-memory copy, never the shipped plugin.
  const entry=inspect?code.replace('    return {\n      inject:',`    globalThis.inspect={createFiles,createNotes,documentOf,encode,plain,initial,newline,pm};\n    return {\n      inject:`):code;
  vm.runInNewContext(entry,env,{timeout:2000});
  assert.equal(mod.id,name);
  const plugin=mod.factory(dep=>{assert.equal(dep,'react');return {}});
  env.document=new EventTarget();
  return {plugin,tools:env.inspect};
}
test('runtime exports, single native seat, teardown without chat/network automation',async()=>{
  const resolve=createRequire(join(stage,'index.js')).resolve;
  for(const suffix of ['','/client','/package.json','/locale/zh.json','/locale/en.json','/icon'])assert(resolve(name+suffix).startsWith(stage));
  const host=await import(pathToFileURL(resolve(name)));
  assert.deepEqual(Object.keys(host),['apply']);assert.equal(host.apply(),undefined);
  const {plugin}=load(storage());
  const cleanup=[],seats=new Map([['environment',true]]),menus=new Map();
  const ctx={effect:f=>cleanup.push(f()),locale:{register:()=>()=>{},bind:()=>k=>k},
    contextMenus:{register(def){menus.set(def.id,def);return ()=>menus.delete(def.id)}},
    slots:{inject:(key,f)=>f(),register(def,view){assert.equal(def.key??def.id,kind);assert(!seats.has(def.name));seats.set(def.name,view);return ()=>seats.delete(def.name)}}};
  assert.deepEqual(Array.from(plugin.inject).sort(),['contextMenus','conversation','locale','sessions','slots']);
  plugin.apply(ctx);
  assert.deepEqual([...seats.keys()],['environment','conversation.session.panel.section','conversation.session.panel.section.actions']);
  assert.deepEqual([...menus.keys()],[kind,kind+'.composer']);
  cleanup.reverse().forEach(fn=>fn());assert.equal(menus.size,0);assert.deepEqual([...seats.keys()],['environment']);
  assert.doesNotMatch(code,/sidebarRight|host\.call\(|\.prompt\(|beginSubmission|fileUpload\.|\bfetch\(|WebSocket|XMLHttpRequest/);
});
test('plain v1, inline v2, Enter, conflicts and malformed input',()=>{
  const db=storage();const {tools}=load(db,true);
  const {createFiles,createNotes,documentOf,encode,initial,newline}=tools;
  const files=createFiles(),notes=createNotes(files,k=>k);
  const key=kind+':v1:example';
  db.local.set(key,'  line 1\nline 2  ');
  const a=notes.connect('example');assert.equal(encode(a.snapshot().doc),db.local.get(key));
  const state=initial(documentOf(['abc']));newline(state,tr=>assert.equal(tr.doc.textContent,'\nabc'));
  const tag='\u001ememo:inline:2\u001e';
  assert(a.save(documentOf([tag+'literal'])));a.refresh();assert.equal(a.snapshot().doc.textContent,tag+'literal');
  db.local.set(key,'elsewhere');assert(!a.save(documentOf(['stale'])));assert.equal(a.snapshot().issue,'saveError');assert.equal(db.local.get(key),'elsewhere');
  db.local.set(key,tag+'{bad');const next=createNotes(files,k=>k).connect('example');assert.equal(next.snapshot().issue,'loadError');assert(!next.save(documentOf(['overwrite'])));assert.equal(db.local.get(key),tag+'{bad');
  files.dispose();
});
test('same local id on two remote hosts: text, file bytes, rollback, restart and deletion',async()=>{
  const db=storage(), ids=['example',peer('A'),peer('B')];
  function start(){const {tools}=load(db,true);const files=tools.createFiles();return {files,notes:tools.createNotes(files,k=>k),tools}}
  const first=start();
  for(const [i,id] of ids.entries()) {
    const data={blob:new Blob(['byte'+i],{type:'text/plain'}),name:'same.txt'};
    assert(await first.notes.append(id,['text'+i,data]));
    assert(db.local.get(kind+':v1:'+id).startsWith('\u001ememo:inline:2\u001e'));
  }
  first.files.dispose();assert.equal(db.files.size,3);assert.deepEqual(db.broadcasts,ids);
  const second=start();
  for(const [i,id] of ids.entries()){
    const store=second.notes.connect(id),doc=store.snapshot().doc;
    assert.equal(second.tools.plain(doc.content),'text'+i+'same.txt');
    await store.files.refresh();const rows=store.files.snapshot().items;
    assert.equal(rows.length,1);assert.equal(rows[0].owner,id);assert.equal(rows[0].id,doc.lastChild.attrs.id);
    assert.equal(await rows[0].blob.text(),'byte'+i);
    await store.files.remove([...db.files.values()].filter(row=>row.owner!==id));assert.equal(db.files.size,3);
  }
  const {notes,files}=second;let allowed=true;
  const result=notes.append(ids[1],[{blob:new Blob(['drop']),name:'discard.txt'}],()=>allowed);
  allowed=false;assert.equal(await result,false);assert.equal(db.files.size,3);
  const a=notes.connect(ids[1]);await a.files.refresh();const unsubscribe=a.subscribe(()=>{});
  assert(a.save(second.tools.documentOf([])));unsubscribe();await new Promise(resolve=>setImmediate(resolve));
  assert.equal(db.local.size,2);assert.equal(db.files.size,2);assert(!db.local.has(kind+':v1:'+ids[1]));
  assert.deepEqual([...db.files.values()].map(x=>x.owner),[ids[0],ids[2]]);
  files.dispose();
});
