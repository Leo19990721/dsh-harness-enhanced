    // Flat inline document: one file = one editor position. Plain notes keep their exact v1 storage format.
    const tag='\u001ememo:inline:2\u001e';
    const schema=new pm.Schema({nodes:{
      doc:{content:'inline*',whitespace:'pre',code:true},text:{group:'inline'},
      file:{group:'inline',inline:true,atom:true,selectable:true,attrs:{id:{},label:{}},
        toDOM:n=>['span',{class:'memo-link',role:'link','data-memo-id':n.attrs.id,contenteditable:'false','aria-label':n.attrs.label},abbrev(n.attrs.label)]}
    }});
    function abbrev(s){const chars=Array.from(s);return chars.length>22?chars.slice(0,12).join('')+'…'+chars.slice(-8).join(''):s;}
    const nodes=xs=>pm.Fragment.fromArray(xs.filter(Boolean).map(x=>typeof x==='string'?schema.text(x):schema.node('file',x)));
    const documentOf=xs=>schema.node('doc',null,nodes(xs));
    function partsOf(fragment){const out=[];fragment.forEach(n=>out.push(n.isText?n.text:n.attrs));return out;}
    const plain=fragment=>partsOf(fragment).map(x=>typeof x==='string'?x:x.label).join('');
    const offsets=doc=>doc.textBetween(0,doc.content.size,'','\ufffc');
    function encode(doc){const xs=partsOf(doc.content);return xs.some(x=>typeof x!=='string')||doc.textContent.startsWith(tag)?tag+JSON.stringify(xs):doc.textContent;}
    function readNote(key){
      try {
        const raw=localStorage.getItem(key)??'';
        const xs=raw.startsWith(tag)?JSON.parse(raw.slice(tag.length)):[raw];
        if(!Array.isArray(xs)||!xs.every(x=>typeof x==='string'||(typeof x?.id==='string'&&typeof x.label==='string')))throw Error();
        return {doc:documentOf(xs),raw};
      }catch{return {doc:documentOf([]),issue:'loadError'};}
    }
    function linked(parts,doc,t){
      const used=new Set(partsOf(doc.content).map(x=>x.label));let index=1;
      return parts.map(x=>{
        if(typeof x==='string')return x.replace(/\r\n?/g,'\n');
        let label=x.name||t('file');
        if(imageType(x.blob)&&/^(image|screenshot|图片|截图)([ ._-]?\d+)?\.(png|jpe?g|gif|webp)$/i.test(label)){
          do{label=t('image')+' '+index++;}while(used.has(label));
        }
        used.add(label);return {id:x.id,label};
      });
    }
    function createNotes(attachments,translateNote){
      const active=new Map();
      function connect(id){
        const key=prefix+id;
        if(active.has(key))return active.get(key);
        const files=attachments.connect(id),listeners=new Set();
        let note=readNote(key), retired=new Map(), editing=0;
        function publish(next){note=next;for(const fn of listeners)fn();}
        function matches(){try{return (localStorage.getItem(key)??'')===note.raw;}catch{return false;}}
        function save(doc,notice='',strict=false){
          if(note.issue==='loadError')return false;
          const raw=encode(doc);
          try{
            if(!matches())throw Error('conflict');
            if(raw)localStorage.setItem(key,raw);else localStorage.removeItem(key);
          }catch{
            if(!strict)publish({...note,doc,issue:'saveError',notice:''});
            return false;
          }
          for(const x of partsOf(note.doc.content))if(x.id)retired.set(x.id,x);
          for(const x of partsOf(doc.content))if(x.id)retired.delete(x.id);
          publish({doc,raw,notice});return true;
        }
        function refresh(){if(note.issue!=='saveError'){
          const next=readNote(key);for(const part of partsOf(next.doc.content))if(part.id)retired.delete(part.id);
          publish(next);
        }}
        function release(){
          if(listeners.size||editing||note.issue==='saveError'||active.get(key)!==store)return;
          active.delete(key);
          // Removed file data stays available to local undo until the editor closes.
          if(retired.size&&matches()){
            const gone=files.snapshot().items.filter(x=>retired.has(x.id));
            if(gone.length)void files.remove(gone);
          }
        }
        async function appendParts(parts,valid,t){
          if(note.issue||!valid())return false;
          editing++;
          const keep=files.subscribe(()=>{});
          try{
            const inputs=parts.filter(x=>typeof x!=='string');
            const rows=inputs.length?await files.add(inputs):[];
            if(!rows)return false;
            let i=0;
            const xs=linked(parts.map(x=>typeof x==='string'?x:rows[i++]),note.doc,t);
            const join=note.doc.content.size&&!offsets(note.doc).endsWith('\n')?'\n':'';
            const doc=schema.node('doc',null,note.doc.content.append(nodes([join,...xs])));
            if(!valid()||note.issue||!save(doc,'',true)){
              if(rows.length)await files.remove(rows);return false;
            }
            return true;
          }finally{keep();editing--;release();}
        }
        const store={files,save,refresh,matches,appendParts,snapshot:()=>note,
          subscribe(fn){active.set(key,store);listeners.add(fn);return ()=>{listeners.delete(fn);queueMicrotask(release);};}};
        active.set(key,store);return store;
      }
      function storage(e){if(e.key===null)for(const s of active.values())s.refresh();else active.get(e.key)?.refresh();}
      return {connect,storage,append:(id,parts,valid=()=>true)=>connect(id).appendParts(parts,valid,translateNote)};
    }
