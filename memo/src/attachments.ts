    // M2 / SessionPanel, base.css, Menu and HoverCard. Compact link instead of
    // a thumbnail, a local top-layer preview instead of a modal, explicit opt-in
    // instead of attaching every note. Inline feedback only. No file upload on paste.
    const imageType = f => /^image\/(png|jpeg|gif|webp)$/i.test(f.type);
    const attachmentCss = `
      .memo-e2ff5d59 .memo-preview {position:fixed;inset:auto;margin:0;box-sizing:border-box;pointer-events:none;
        width:max-content;min-width:min(220px,80vw);max-width:min(360px,80vw);max-height:70vh;overflow:hidden;
        font:var(--dsw-font-xs-13,13px/20px var(--dsw-font-family,sans-serif));color:var(--dsw-alias-label-primary);
        padding:8px;border:0;background:var(--dsw-alias-bg-layer-1,var(--dsw-alias-bg-base));
        border-radius:var(--dsw-radius-lg,16px);box-shadow:var(--dsw-elevation-panel,0 0 0 1px var(--dsw-alias-border-l2));overflow-wrap:anywhere}
      .memo-e2ff5d59 .memo-preview img {display:block;max-width:100%;max-height:42vh;object-fit:contain;margin:0 auto 6px;border-radius:var(--dsw-radius-sm,8px)}
      .memo-e2ff5d59 .memo-preview pre {font:inherit;margin:0 4px 4px;padding:4px 0 8px;white-space:pre-wrap;max-height:min(12em,36vh);overflow:hidden;border-bottom:1px solid var(--dsw-alias-border-l2)}
      .memo-e2ff5d59 .memo-meta {display:flex;align-items:baseline;gap:12px;justify-content:space-between;padding:2px 4px;min-width:0}
      .memo-e2ff5d59 .memo-filename {font-weight:500;min-width:0;overflow-wrap:anywhere}
      .memo-e2ff5d59 .memo-size {color:var(--dsw-alias-label-secondary);font-size:12px;line-height:18px}
      .memo-e2ff5d59 .memo-size {flex:none;font-variant-numeric:tabular-nums}
`;

    // Only the session id crosses this same-origin notification channel. Keep
    // attachment keys independent of localStorage, including identical filenames.
    function createFiles() {
      let opening;
      const views = new Map();
      const channel = typeof BroadcastChannel === 'function' ? new BroadcastChannel(kind+':files') : null;
      function db() {
        if (!opening) opening = new Promise((resolve,reject)=>{
          const request = indexedDB.open(kind+':files',1);
          request.onupgradeneeded = () => request.result.createObjectStore('files',{keyPath:'id'}).createIndex('owner','owner');
          request.onsuccess = () => {
            const database = request.result;
            database.onversionchange=()=>{database.close();opening=undefined;};
            resolve(database);
          };
          request.onerror = ()=>reject(request.error);
        }).catch(err=>{opening=undefined;throw err;});
        return opening;
      }
      async function transact(mode, run) {
        const database = await db();
        return new Promise((resolve,reject)=>{
          const tx=database.transaction('files',mode);
          let req;
          tx.oncomplete=()=>resolve(req?.result);
          tx.onabort=()=>reject(tx.error);
          try {req=run(tx.objectStore('files'));} catch(err){tx.abort();reject(err);}
        });
      }
      function connect(owner) {
        if (views.has(owner)) return views.get(owner);
        const subs=new Set();
        let data={items:[],pending:0,error:'',ready:false}, revision=0;
        function update(fields){data={...data,...fields}; for(const fn of subs)fn();}
        function release(){if (!subs.size && !data.pending && views.get(owner)===api) views.delete(owner);}
        async function refresh(){
          const rev=++revision;
          try {
            const rows=await transact('readonly',s=>s.index('owner').getAll(owner));
            if(rev===revision) update({items:rows.sort((a,b)=>a.time-b.time || a.index-b.index),error:'',ready:true});
          }catch{if(rev===revision)update({error:'readFiles'});}
        }
        async function change(operation){
          update({pending:data.pending+1,error:''});
          try {
            const result=await operation();
            channel?.postMessage(owner);
            await refresh();
            return result ?? true;
          } catch {update({error:'fileError'});return false;}
          finally{update({pending:data.pending-1}); release();}
        }
        const api={snapshot:()=>data,refresh,
          subscribe(fn){subs.add(fn);views.set(owner,api);if(subs.size===1)void refresh();return ()=>{subs.delete(fn);release();};},
          add(files){
            const time=Date.now();
            return change(async()=>{
              // Snapshot bytes, not a Chromium disk-backed reference to the source file.
              const items=[];
              for(const file of files){
                const source=file.blob??file;
                const blob=await new Response(source.stream(),{headers:{'Content-Type':source.type||'application/octet-stream'}}).blob();
                items.push({owner,id:crypto.randomUUID(),time,index:items.length,name:file.name,blob,inline:true});
              }
              await transact('readwrite',s=>{for(const item of items)s.add(item);});
              return items;
            });
          },
          migrated(items){return change(()=>transact('readwrite',s=>{for(const item of items)if(item.owner===owner)s.put({...item,inline:true});}));},
          remove(items){return change(()=>transact('readwrite',s=>{for(const item of items)if(item.owner===owner)s.delete(item.id);}));},
        };
        views.set(owner,api);
        return api;
      }
      if(channel)channel.onmessage=e=>views.get(e.data)?.refresh();
      return {connect,dispose(){channel?.close();opening?.then(d=>d.close(),()=>{});}};
    }

    function previewText(item) {
      return /^text\//.test(item.blob.type)||/\.(txt|md|csv|tsv|json|log|xml|yaml|yml|js|ts|py|css|html?)$/i.test(item.name);
    }
    function Preview({item, anchor, close}) {
      const ref=React.useRef(null);
      const [url,setUrl]=React.useState('');
      const [excerpt,setExcerpt]=React.useState('');
      React.useEffect(()=>{
        let alive=true;
        if(imageType(item.blob)){
          const u=URL.createObjectURL(item.blob);setUrl(u);return ()=>URL.revokeObjectURL(u);
        }
        if(previewText(item))item.blob.slice(0,2048).text().then(text=>{if(alive)setExcerpt(text.slice(0,480));},()=>{});
        return ()=>{alive=false;};
      },[item]);
      React.useLayoutEffect(()=>{
        const el=ref.current;
        function place(){
          if(!anchor.isConnected)return;
          const r=anchor.getBoundingClientRect(),w=el.offsetWidth,h=el.offsetHeight;
          const edge=anchor.closest('.memo-e2ff5d59').getBoundingClientRect();
          const x=edge.left>w+16?edge.left-w-8:edge.right+w+16<innerWidth?edge.right+8:Math.min(r.left,innerWidth-w-8);
          const y=x+w<=edge.left||x>=edge.right?r.top:edge.bottom+h+16<=innerHeight?edge.bottom+8:
            edge.top>=h+16?edge.top-h-8:r.bottom+h+16<=innerHeight?r.bottom+8:r.top-h-8;
          el.style.left=Math.max(8,x)+'px';el.style.top=Math.max(8,Math.min(y,innerHeight-h-8))+'px';
        }
        el.setAttribute('popover','manual');el.showPopover();place();
        const ro=new ResizeObserver(place);ro.observe(el);
        const cancel=e=>{if(e.type!=='keydown'||e.key==='Escape')close();};
        for(const name of ['resize','scroll','keydown','pointerdown','contextmenu'])window.addEventListener(name,cancel,true);
        return ()=>{ro.disconnect();for(const name of ['resize','scroll','keydown','pointerdown','contextmenu'])window.removeEventListener(name,cancel,true);if(el.matches(':popover-open'))el.hidePopover();};
      },[anchor]);
      const bytes=item.blob.size;
      const size=bytes>=1048576?(bytes/1048576).toFixed(1)+' MB':bytes>=1024?Math.ceil(bytes/1024)+' KB':bytes+' B';
      return h('div',{ref,className:'memo-preview',role:'tooltip'},
        url && h('img',{src:url,alt:item.name,onError:()=>setUrl('')}),excerpt && h('pre',null,excerpt),
        h('div',{className:'memo-meta'},h('span',{className:'memo-filename'},item.name),h('span',{className:'memo-size'},size)));
    }
