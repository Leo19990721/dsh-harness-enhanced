    // M2, existing InputBar / ComposerAttachments / ContextMenus, theme base.css.
    // One native row instead of a second popup; thumbnail instead of whole draft;
    // stable preview URL + id instead of file name or rail position. Inline errors only.
    function installComposer(ctx, append) {
      const t=ctx.locale.bind(kind), target=kind+'.composer', menus=ctx.contextMenus;
      const actions=new WeakMap(), moving=new Set();
      let alive=true;
      function capture(button){
        const card=button?.closest('[data-composer-session]');
        const id=card?.getAttribute('data-composer-session');
        const image=button?.querySelector('img');
        const url=image?.getAttribute('src');
        if(!id || !url || !alive)return;
        const controller=ctx.conversation, binding=ctx.sessions.binding?.(id);
        if(!binding || !controller?.resolveDraftAttachments || !controller.releaseDraftAttachment)return;
        const shell=controller.input?.for(binding.ctx), editor=shell?.editor?.getRootElement?.();
        if(!editor || !shell.removeAttachment)return;
        const state=shell.state.getSnapshot();
        const matches=controller.resolveDraftAttachments(state.attachmentIds).filter(a=>a.kind==='image' && a.previewUrl===url);
        if(matches.length!==1 || !(matches[0].file instanceof Blob))return;
        const {id:key,file}=matches[0];
        function current(){
          if(!alive || !button.isConnected || !card.contains(button) || !button.contains(image) ||
            card.getAttribute('data-composer-session')!==id || image.getAttribute('src')!==url ||
            !editor.isContentEditable || editor.closest('[data-composer-session]')!==card || card.closest('[hidden],[inert]') ||
            ctx.sessions.binding(id)!==binding || shell.editor.getRootElement()!==editor || shell.editor.isComposing?.())return false;
          const now=shell.state.getSnapshot();
          if(now.phase!=='plain' || !now.attachmentIds.includes(key))return false;
          const item=controller.resolveDraftAttachments([key])[0];
          return item?.kind==='image' && item.id===key && item.file===file && item.previewUrl===url;
        }
        if(!current())return;
        async function run(){
          if(moving.has(id) || !current())return;
          moving.add(id);
          let saved=false;
          try {
            saved=await append(id,[{blob:file,name:file.name}],current);
            if(!saved || !current() || !shell.removeAttachment(key))throw Error();
            controller.releaseDraftAttachment(key);
            shell.actions?.persistDraft?.();
          } catch {
            if(alive && ctx.sessions.binding(id)===binding && card.getAttribute('data-composer-session')===id)
              shell.notify('error',t(saved?'draftChanged':'moveFailed'));
          } finally {moving.delete(id);}
        }
        return {id,run};
      }
      function open(e){
        if(!alive || e.defaultPrevented || e.isComposing || e.shiftKey && e.type==='contextmenu' && e.button===2)return;
        if(e.type==='keydown' && (e.repeat||e.altKey||e.ctrlKey||e.metaKey||!(e.key==='ContextMenu'||e.key==='F10'&&e.shiftKey)))return;
        const button=e.target?.closest?.('button');
        let source;
        try {source=capture(button);}catch{return;}
        if(!source)return;
        const value={sessionId:source.id};
        actions.set(value,[{id:'toMemo',label:t('toMemo'),disabled:moving.has(source.id),run:source.run,failureLabel:t('moveFailed')}]);
        const bounds=button.getBoundingClientRect();
        e.preventDefault();e.stopPropagation();
        menus.open({kind:target,value},e.clientX||e.clientY?{x:e.clientX,y:e.clientY}:{x:bounds.left,y:bounds.bottom});
      }
      ctx.effect(()=>menus.register({id:target,target,order:0,resolve:value=>actions.get(value)??[]}));
      ctx.effect(()=>{
        document.addEventListener('contextmenu',open,true);document.addEventListener('keydown',open,true);
        return ()=>{alive=false;document.removeEventListener('contextmenu',open,true);document.removeEventListener('keydown',open,true);};
      });
    }
