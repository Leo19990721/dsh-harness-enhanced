window.__ModuleLoader__.load({
  id: PACKAGE_ID,
  factory(require) {
    const React = require('react');
    const h = React.createElement;
    const kind = PACKAGE_ID + ':memo';
    const prefix = kind + ':v1:';
    const dictionaries = DICTIONARIES;

    // Brownfield M2 · dsh-client-ui-theme/src/styles/{base,design-platform}.css · SessionPanel / HoverCard.
    // Full-width text row, native selection menu, anchored media preview. L1 transient status; L2 inline retry.
    // Filled card -> seamless row; always-underlined files -> hover link; stacked help -> filename + size.
    const css = `
      .memo-e2ff5d59 {
        --memo-link:var(--dsw-alias-link,var(--dsw-alias-state-business-primary));
        --memo-hover:var(--dsw-alias-interactive-bg-hover,var(--dsw-alias-border-l1));
        min-width:0; margin:0; font:var(--dsw-font-xs-13,13px/20px var(--dsw-font-family,sans-serif)); color:var(--dsw-alias-label-primary);
      }
      .memo-e2ff5d59 .memo-field {
        position:relative; border-radius:var(--dsw-radius-sm,8px); min-width:0; cursor:text;
      }
      .memo-e2ff5d59 button {
        display:inline-flex; align-items:center; justify-content:center; flex:none;
        min-width:32px; min-height:32px; padding:0 6px; font:inherit;
        border:0; border-radius:var(--dsw-radius-sm,8px); color:var(--dsw-alias-label-secondary); background:transparent; cursor:pointer;
      }
      @media (hover:hover) {
        .memo-e2ff5d59 button:hover {background:var(--memo-hover);color:var(--dsw-alias-label-primary)}
        .memo-e2ff5d59 .memo-field:hover:not(:focus-within) { background:color-mix(in srgb,var(--memo-hover) 58%,transparent) }
      }
      .memo-e2ff5d59 button:active {background:var(--dsw-alias-interactive-bg-active,var(--dsw-alias-border-l2))}
      .memo-e2ff5d59 .memo-host {min-width:0;padding:3px 0}
      .memo-e2ff5d59 .memo-editor {
        display:block;min-width:0;width:100%;box-sizing:border-box;margin:0;padding:0 6px;border:0;background:transparent;color:inherit;
        font:inherit;font-size:13px;line-height:22px;overflow-wrap:anywhere;min-height:1lh;max-height:8lh;position:relative;white-space:break-spaces;
        overflow-y:auto;overscroll-behavior:contain;scrollbar-width:thin;user-select:text;color-scheme:inherit;font-variant-ligatures:none;caret-color:var(--memo-link);
      }
      .memo-e2ff5d59 .memo-field:has(.memo-editor:focus) {box-shadow:inset 0 0 0 1px var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-1,transparent)}
      .memo-e2ff5d59 .memo-editor[data-empty=true]::before { position:absolute;inset-inline:6px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;pointer-events:none;content:attr(data-hint);color:var(--dsw-alias-label-secondary) }
      .memo-e2ff5d59 .memo-link {margin-inline:2px;cursor:pointer;font:inherit;overflow-wrap:anywhere;user-select:text;
        color:color-mix(in srgb,var(--memo-link) 85%,var(--dsw-alias-label-primary));text-decoration:none;text-underline-offset:3px;text-decoration-thickness:1px}
      .memo-e2ff5d59 .memo-editor .ProseMirror-selectednode {background:color-mix(in srgb,var(--memo-link) 13%,transparent);border-radius:var(--dsw-radius-xs,4px)}
      .memo-e2ff5d59 .memo-editor::selection,.memo-e2ff5d59 .memo-link::selection {color:var(--dsw-alias-label-primary);background:color-mix(in srgb,var(--memo-link) 24%,transparent)}
      .memo-e2ff5d59 .memo-editor img.ProseMirror-separator {display:inline!important;margin:0!important;border:0!important}
      .memo-e2ff5d59 .memo-rename {display:flex;align-items:center;gap:2px;margin:4px 0 2px;padding-inline:4px}
      .memo-e2ff5d59 .memo-rename input {flex:1;min-width:0;border-radius:var(--dsw-radius-sm,8px);font:inherit;background:transparent;border:1px solid var(--dsw-alias-border-l2);color:inherit;padding:4px 8px}
      .memo-e2ff5d59 .memo-rename button[type=submit] {color:color-mix(in srgb,var(--memo-link) 84%,var(--dsw-alias-label-primary))}
      @media (hover:hover) { .memo-e2ff5d59 .memo-link:hover {text-decoration-line:underline} }
      .memo-e2ff5d59 button:focus-visible,.memo-e2ff5d59 .memo-rename input:focus-visible {
        outline:var(--dsw-focus-ring-width,1px) solid var(--dsw-focus-ring-color,var(--memo-link));outline-offset:-1px;
      }
      .memo-e2ff5d59 .memo-editor:focus { outline:1px solid transparent; }
      .memo-e2ff5d59 .memo-issue {display:flex;align-items:center;gap:6px;padding:3px 6px;color:var(--dsw-alias-label-secondary);font-size:12px;line-height:18px;overflow-wrap:anywhere}
      .memo-e2ff5d59 .memo-issue[role=alert] {color:var(--dsw-alias-state-error-label,var(--dsw-alias-label-primary))}
      .memo-e2ff5d59 .memo-issue button { text-decoration:underline; }
      @media (forced-colors:active) { .memo-e2ff5d59 .memo-field:focus-within{outline:1px solid Highlight} .memo-e2ff5d59 .memo-link{color:LinkText;text-decoration:underline} }
      @media (pointer:coarse), (max-width:767px) {
        .memo-e2ff5d59 .memo-editor { font-size:16px; line-height:25px; }
        .memo-e2ff5d59 .memo-host {padding:9.5px 0}
        .memo-e2ff5d59 button {min-width:44px;min-height:44px}
      }`;

    /* EDITOR_ENGINE */
    /* INSERT attachments */
    /* INSERT notes */
    /* INSERT editor */
    /* INSERT composer */
    return {
      inject: ['slots', 'locale', 'contextMenus', 'sessions', 'conversation'],
      apply(ctx) {
        const attachments=createFiles();
        const notes = createNotes(attachments,ctx.locale.bind(kind));
        ctx.effect(()=>()=>attachments.dispose());
        const menu = new WeakMap();
        ctx.effect(()=>ctx.contextMenus.register({id:kind, target:kind, order:0, resolve:value=>menu.get(value) ?? []}));
        const translate = ctx.locale.bind(kind);
        const title = () => translate('title');
        function Saved({ t, store, files }) {
          const note = React.useSyncExternalStore(store.subscribe, store.snapshot);
          const listing=React.useSyncExternalStore(files.subscribe,files.snapshot);
          const [recent,show]=React.useState(false);
          const previous=React.useRef(note.raw);
          React.useEffect(()=>{
            if(note.raw!==previous.current){previous.current=note.raw;show(true);}
            const timer=setTimeout(()=>show(false),1800);return ()=>clearTimeout(timer);
          },[note.raw,listing.pending]);
          const state=listing.pending?'saving':recent&&note.doc.content.size&&!note.issue&&!note.notice&&!listing.error?'saved':'';
          return state?h('span',{role:'status',title:t('local'),style:{display:'inline-flex',alignItems:'center',gap:4,font:'var(--dsw-font-xxs-12,12px/18px sans-serif)',color:'var(--dsw-alias-label-secondary)'}},
            state==='saved'&&h('svg',{width:12,height:12,viewBox:'0 0 16 16',fill:'none','aria-hidden':true},h('path',{d:'m3 8 3.2 3.2L13 4.5',stroke:'currentColor',strokeWidth:1.5,strokeLinecap:'round',strokeLinejoin:'round'})),t(state)):null;
        }
        ctx.effect(() => ctx.locale.register(kind, dictionaries));
        installComposer(ctx,notes.append);
        const section = 'conversation.session.panel.section';
        function seat(name, position, Component) {
          function Part({sessionId, t, useContextMenu}) {
            const store = React.useMemo(() => sessionId && notes.connect(sessionId), [sessionId]);
            return store ? h(Component, {key:sessionId, store, t, sessionId, useContextMenu, menu,files:store.files}) : null;
          }
          ctx.effect(() => ctx.slots.inject(name, () => ctx.slots.register({name, ...position, locale:kind}, Part)));
        }
        seat(section, {id:kind, order:50, label:title}, Editor);
        seat(section + '.actions', {key:kind}, Saved);
        ctx.effect(() => {
          window.addEventListener('storage', notes.storage);
          return () => window.removeEventListener('storage', notes.storage);
        });
      },
    };
  },
});
