    const stop=e=>e.stopPropagation();
    const record=(files,id)=>files.snapshot().items.find(x=>x.id===id);
    const newline=(state,dispatch)=>{dispatch(state.tr.insertText('\n').scrollIntoView());return true;};
    function stepLink(direction){return (state,dispatch)=>{
      const sel=state.selection;
      if(!sel.empty)return false;
      const next=direction<0?sel.$from.nodeBefore:sel.$from.nodeAfter;
      if(next?.type!==schema.nodes.file)return false;
      dispatch(state.tr.setSelection(pm.TextSelection.create(state.doc,sel.from+direction)).scrollIntoView());return true;
    };}
    function initial(doc){
      return pm.EditorState.create({doc,plugins:[pm.history(),pm.keymap({ArrowLeft:stepLink(-1),ArrowRight:stepLink(1),Enter:newline,'Shift-Enter':newline,'Mod-Enter':newline,
        'Mod-z':pm.undo,'Mod-y':pm.redo,'Shift-Mod-z':pm.redo,'Mod-a':pm.selectAll}),pm.keymap(pm.baseKeymap)]});
    }
    function Editor({t,store,sessionId,useContextMenu,menu,files}){
      const note=React.useSyncExternalStore(store.subscribe,store.snapshot);
      const listing=React.useSyncExternalStore(files.subscribe,files.snapshot);
      const {getTriggerProps}=useContextMenu();
      const host=React.useRef(null),ref=React.useRef(null),timer=React.useRef(null);
      const [preview,setPreview]=React.useState(null),[rename,setRename]=React.useState(null);
      function close(){clearTimeout(timer.current);setPreview(null);}
      function hover(e){
        if(e.buttons)return;
        const anchor=e.target.closest?.('.memo-link');if(!anchor||anchor.contains(e.relatedTarget))return;
        const item=record(files,anchor.dataset.memoId);if(!item)return;
        clearTimeout(timer.current);timer.current=setTimeout(()=>{if(anchor.isConnected&&anchor.matches(':hover'))setPreview({anchor,item});},240);
      }
      // Use a mapped bookmark while the OS supplies the file bytes. Typing after paste stays after the link.
      const bookmarks=React.useRef(new Set());
      async function insert(incoming,range){
        const view=ref.current;if(!incoming.length||!view?.editable)return;
        const cursor={from:range.from,to:range.to};bookmarks.current.add(cursor);
        const keep=store.subscribe(()=>{}),retain=files.subscribe(()=>{});
        try{
          const rows=await files.add(incoming);if(!rows)return;
          const snap=store.snapshot(),frag=nodes(linked(rows,snap.doc,t));
          if(ref.current!==view||view.isDestroyed||cursor.changed||view.state.doc!==snap.doc){
            const doc=schema.node('doc',null,snap.doc.content.append(frag));store.save(doc,'changed');return;
          }
          const tr=pm.closeHistory(view.state.tr).replaceWith(cursor.from,cursor.to,frag);
          if(view.state.selection.from===cursor.from&&view.state.selection.to===cursor.to)tr.setSelection(pm.TextSelection.create(tr.doc,cursor.from+frag.size));
          view.dispatch(tr.scrollIntoView());
        }finally{bookmarks.current.delete(cursor);keep();retain();}
      }
      function paste(e){
        stop(e);const dt=e.clipboardData||e.dataTransfer,view=ref.current;if(!dt||!view?.editable)return;
        e.preventDefault();const items=Array.from(dt.files);
        const pos=e.type==='drop'&&e.clientX?view.posAtCoords({left:e.clientX,top:e.clientY})?.pos:null;
        const range=pos!=null?{from:pos,to:pos}:view.state.selection;
        if(items.length){void insert(items,range);return;}
        const text=dt.getData('text/plain').replace(/\r\n?/g,'\n');
        let frag=nodes([text]);
        try{
          const own=JSON.parse(dt.getData('application/x-dsh-memo'));
          if(own.sessionId===sessionId&&own.parts.every(x=>typeof x==='string'||(typeof x.label==='string'&&record(files,x.id)))&&plain(nodes(own.parts))===text)frag=nodes(own.parts);
        }catch{/* Ordinary clipboard: text only. */}
        if(frag.size)view.dispatch(pm.closeHistory(view.state.tr).replaceWith(range.from,range.to,frag).scrollIntoView());
      }
      // Clipboard and contextmenu events can precede the editor's selectionchange.
      function visibleSelection(v){
        const selection=v.dom.ownerDocument.getSelection();
        if(selection?.rangeCount&&v.dom.contains(selection.anchorNode)&&v.dom.contains(selection.focusNode)){
          const range=selection.getRangeAt(0);
          const from=v.posAtDOM(range.startContainer,range.startOffset,-1),to=v.posAtDOM(range.endContainer,range.endOffset,1);
          if(from>=0&&to>=from&&to<=v.state.doc.content.size)return {from,to};
        }
        return v.state.selection;
      }
      function copySelection(e){
        stop(e);const view=ref.current,s=visibleSelection(view);if(s.from===s.to)return;
        const fragment=view.state.doc.content.cut(s.from,s.to);e.preventDefault();
        e.clipboardData.setData('text/plain',plain(fragment));
        if(partsOf(fragment).some(x=>x.id))e.clipboardData.setData('application/x-dsh-memo',JSON.stringify({sessionId,parts:partsOf(fragment)}));
        if(e.type==='cut'&&view.editable)view.dispatch(pm.closeHistory(view.state.tr).delete(s.from,s.to));
      }
      React.useLayoutEffect(()=>{
        const view=new pm.EditorView(host.current,{
          state:initial(store.snapshot().doc),editable:()=>store.snapshot().issue!=='loadError',
          attributes:s=>({class:'memo-editor',role:'textbox','aria-label':t('title'),'aria-multiline':'true','data-hint':t('hint'),'data-empty':String(!s.doc.content.size),spellcheck:'false'}),
          handleClickOn(v,pos,node,nodePos,e,direct){
            if(!direct||node.type!==schema.nodes.file||e.shiftKey||!v.state.selection.empty&&v.state.selection.from<nodePos&&v.state.selection.to>nodePos+1)return false;
            v.dispatch(v.state.tr.setSelection(pm.NodeSelection.create(v.state.doc,nodePos)));return true;
          },
          dispatchTransaction(tr){
            for(const b of bookmarks.current){
              if(tr.docChanged&&b.from!==b.to&&tr.doc.textBetween(tr.mapping.map(b.from),tr.mapping.map(b.to),'','\ufffc')!==tr.before.textBetween(b.from,b.to,'','\ufffc'))b.changed=true;
              b.from=tr.mapping.map(b.from,-1);b.to=tr.mapping.map(b.to,-1);
            }
            view.updateState(view.state.apply(tr));
            if(tr.docChanged){close();setRename(null);store.save(view.state.doc);}
          },
        });
        ref.current=view;
        return ()=>{clearTimeout(timer.current);ref.current=null;view.destroy();};
      },[store]);
      React.useLayoutEffect(()=>{
        const v=ref.current;if(!v)return;
        if(!v.state.doc.eq(note.doc)){
          for(const b of bookmarks.current)b.changed=true;
          close();setRename(null);const at=Math.min(v.state.selection.from,note.doc.content.size);
          // Rebind after an external edit or an image moved from the composer.
          const state=initial(note.doc);v.updateState(state.apply(state.tr.setSelection(pm.TextSelection.create(note.doc,at))));
        }
        v.setProps({editable:()=>note.issue!=='loadError',attributes:s=>({class:'memo-editor',role:'textbox','aria-label':t('title'),'aria-multiline':'true','data-hint':note.issue?'':t('hint'),'data-empty':String(!s.doc.content.size),spellcheck:'false'})});
      },[note.doc,note.issue,t]);
      React.useEffect(()=>{
        const legacy=listing.items.filter(x=>!x.inline);
        if(!legacy.length||listing.pending||listing.error||note.issue)return;
        const base=store.snapshot();if(base!==note||!store.matches())return;
        const seen=new Set(partsOf(base.doc.content).map(x=>x.id));
        const extra=linked(legacy.filter(x=>!seen.has(x.id)),base.doc,t);
        if(extra.length){const gap=base.doc.content.size&&!offsets(base.doc).endsWith('\n')?'\n':'';
          if(!store.save(schema.node('doc',null,base.doc.content.append(nodes([gap,...extra])))))return;}
        void files.migrated(legacy);
      },[listing,note]);
      function trigger(e){
        const v=ref.current;if(!v?.editable||v.composing||e.nativeEvent.isComposing)return;
        const base=store.snapshot(),doc=v.state.doc;
        if(!base.doc.eq(doc))return;
        let {from:a,to:b}=visibleSelection(v);
        const link=e.target.closest?.('.memo-link');
        let single=false,line=false;
        if(link){
          const pos=v.posAtDOM(link,0,-1);
          if(a===b||pos<a||pos>=b){a=pos;b=pos+1;single=true;}
        }else if(a===b){
          line=true;
        }
        const frag=doc.content.cut(a,b),xs=partsOf(frag);
        single=single||xs.length===1&&!!xs[0]?.id;
        const valid=()=>ref.current===v&&!v.isDestroyed&&v.dom.isConnected&&store.snapshot()===base&&v.state.doc===doc;
        const actions=[];
        if(single){
          const item=record(files,xs[0].id),missing=!item;
          actions.push({id:'rename',label:t('rename'),run:()=>{if(valid())setRename({pos:a,doc,label:xs[0].label});}},
            {id:'download',label:t('saveAs'),disabled:missing,run:()=>{if(!valid()||!item)return;const a=document.createElement('a');const url=URL.createObjectURL(item.blob);a.href=url;a.download=item.name||'file';a.click();setTimeout(()=>URL.revokeObjectURL(url),30000);}},
            {id:'remove',label:t('remove'),run:()=>{if(valid())v.dispatch(pm.closeHistory(v.state.tr).delete(a,b));}});
        }
        const select=()=>{v.focus();v.dispatch(v.state.tr.setSelection(pm.TextSelection.create(doc,a,b)));};
        async function edit(id){
          if(!valid())return;
          v.focus();if(id==='undo'||id==='redo'||id==='selectAll')return void pm[id](v.state,v.dispatch);
          if(!line)select();
          if(id==='paste'){
            if(document.execCommand('paste'))return;
            const pasteAt=v.state.selection;
            if(navigator.clipboard.read){
              const clips=await navigator.clipboard.read(),incoming=[];
              for(const clip of clips){const type=clip.types.find(type=>imageType({type}));if(type)incoming.push(new File([await clip.getType(type)],'image.'+type.slice(6),{type}));}
              if(incoming.length){if(valid())await insert(incoming,pasteAt);return;}
            }
            const text=await navigator.clipboard.readText();if(valid()&&text)v.dispatch(v.state.tr.insertText(text,pasteAt.from,pasteAt.to));return;
          }
          if(!document.execCommand(id==='copySelection'?'copy':id))throw Error();
        }
        const editing=['undo','redo'].filter(id=>pm[id](v.state));
        const common=line?['paste','selectAll']:['cut','copySelection','paste','selectAll'];
        for(const id of [...editing,...common])actions.push({id,label:t(id),separatorBefore:actions.length>0&&(id===editing[0]||id===common[0]),failureLabel:t('editError'),run:()=>edit(id)});
        const value={sessionId,start:a,end:b};menu.set(value,actions);close();
        const handlers=getTriggerProps({kind,value});
        if(e.type==='contextmenu')handlers.onContextMenu(e);else handlers.onKeyDown(e);
      }
      function relabel(e){
        e.preventDefault();const v=ref.current;const label=rename.label.trim();if(!label||v.state.doc!==rename.doc)return;
        const original=rename.doc.nodeAt(rename.pos);v.dispatch(v.state.tr.setNodeMarkup(rename.pos,undefined,{...original.attrs,label}));setRename(null);v.focus();
      }
      return h('div',{className:'memo-e2ff5d59',onKeyDown:stop,onKeyPress:stop,onKeyUp:stop},
        h('style',null,css+attachmentCss),
        h('div',{className:'memo-field',onDropCapture:paste,onDragOverCapture:e=>{stop(e);e.preventDefault();}},
          h('div',{className:'memo-host',ref:host,onPasteCapture:paste,onCopyCapture:copySelection,onCutCapture:copySelection,
            onContextMenu:trigger,onPointerOver:hover,onPointerOut:e=>{if(e.target.closest?.('.memo-link'))close();},
            onKeyDown:e=>{if(e.key==='ContextMenu'||e.key==='F10'&&e.shiftKey)trigger(e);}})),
        preview&&h(Preview,{key:preview.item.id,...preview,close}),
        rename&&h('form',{className:'memo-rename',onSubmit:relabel},h('input',{autoFocus:true,'aria-label':t('rename'),value:rename.label,onFocus:e=>e.target.select(),onChange:e=>setRename({...rename,label:e.target.value}),onKeyDown:e=>{if(e.key==='Escape')setRename(null);}}),h('button',{type:'submit'},t('confirm')),h('button',{type:'button',onClick:()=>setRename(null)},t('cancel'))),
        [listing.error,note.notice].filter(Boolean).map(k=>h('div',{key:k,className:'memo-issue',role:'status'},t(k))),
        note.issue&&h('div',{className:'memo-issue',role:'alert'},t(note.issue),h('button',{type:'button',onClick:()=>note.issue==='loadError'?store.refresh():store.save(note.doc)},t('retry'))));
    }
