import { isSessionId, isCompactionId } from './failure-proof.js';

const contextCount = n => n < 1000 ? String(n) : n >= 1_000_000 ? `${Math.round(n / 10000) / 100}M` : `${Math.round(n / 100) / 10}K`;
const contextNames = new Map([['gpt-6.3-astra', 'Astra'], ['gpt-6.2-sol', 'Sol'], ['gemini-4-neon', 'Neon']]);
const contextModel = model => contextNames.get(model) ?? model;

export function cancelledCompaction(entries, node) {
  if (node?.data?.status !== 'ended' || node.data.error !== '[object Object]' || !isCompactionId(node.id)) return false;
  const index = entries.findLastIndex(row => row.type === 'event' && row.event.seq === node.anchorSeq);
  if (index < 0) return false;
  const at = offset => {
    const row = entries[index + offset];
    return row?.type === 'event' && row.event.seq === node.anchorSeq + offset ? row.event : undefined;
  };
  const start = at(0);
  const turn = start?.data?.turn;
  if (!Number.isSafeInteger(turn) || start.type !== 'compaction/start' || start.data.sourceCommandId !== undefined
    || start.data.compactionId !== node.id) return false;
  let i = 1;
  const next = () => {
    while (i < 4096 && ['agent/inbox/spliced', 'model/selection'].includes(at(i)?.type)) i++;
    return at(i++);
  };
  const end = next(), step = next(), stop = next();
  return end?.type === 'compaction/end' && end.data.turn === turn && end.data.compactionId === node.id
    && end.data.sourceCommandId === undefined && end.data.error === node.data.error
    && step?.type === 'step/end' && step.data.turn === turn && stop?.type === 'turn/end' && stop.data.turn === turn
    && stop.data.reason?.kind === 'aborted' && stop.data.reason.reason?.kind === 'user';
}

export function contextProgress(value, zh) {
  const fallback = zh ? '正在压缩早期对话，完成后继续…' : 'Compacting earlier messages to continue…';
  if (!value) return fallback;
  if (value.overflow) return zh ? '输入超出模型窗口，正在压缩…' : 'Input exceeded the model window. Compacting…';
  const { tokens, threshold, switching, part, model } = value;
  const target = switching ? `${contextModel(model)} · ` : '';
  const more = part > 1 ? (zh ? `第 ${part} 段` : ` part ${part}`) : '';
  if (tokens < threshold && part <= 1) return zh ? `输入约 ${contextCount(tokens)}，正在提前压缩…` : `Input ~${contextCount(tokens)}. Compacting early…`;
  return zh ? `${target}压缩${more} · ${switching ? '历史' : '输入'}约 ${contextCount(tokens)}，压缩线 ${contextCount(threshold)}`
    : `${target}${switching ? 'History' : 'Input'} ~${contextCount(tokens)}, trigger ${contextCount(threshold)}. Compacting${more}…`;
}

async function contextRead(view, sessionId, signal, compactionId) {
  if (!isSessionId(sessionId) || (compactionId !== undefined && !isCompactionId(compactionId))) return;
  const url = new URL('api/harness-compaction.context', view.document.baseURI);
  if (url.protocol !== view.location.protocol || url.host !== view.location.host || url.username || url.password) return;
  url.searchParams.set('sessionId', sessionId);
  if (compactionId) url.searchParams.set('compactionId', compactionId);
  const r = await view.fetch(url, { signal, credentials: 'same-origin', cache: 'no-store', redirect: 'error' });
  if (r.status !== 200) return;
  const v = await r.json();
  if (typeof v?.model === 'string' && [v.tokens, v.threshold, v.window].every(n => Number.isSafeInteger(n) && n >= 0)
    && v.threshold > 0 && v.threshold <= v.window) return v;
}

// The native popover lives in a portal. Match the exact anchor, never a different split pane.
export function contextPanel(dock) {
  const button = dock.querySelector('[style*="--dsh-context-"] > button[aria-expanded="true"]');
  const name = button?.parentElement.style.getPropertyValue('anchor-name').trim();
  if (!name?.startsWith('--dsh-context-')) return;
  for (const panel of dock.ownerDocument.querySelectorAll('[role="dialog"][style*="--dsh-context-"]')) {
    if (panel.style.getPropertyValue('position-anchor').trim() === name) return panel;
  }
}

export function registerContextUi(ctx, React, ReactDOM, view = window) {
  const { createElement: h, useRef, useLayoutEffect, useEffect, useState, useSyncExternalStore } = React;
  const local = ctx.connection.isLoopback === true && (view.__DSH_TRANSPORT__ === undefined
    || (view.__DSH_TRANSPORT__?.ownsHost === true && view.location.protocol === 'dsh-app:' && view.location.host === 'app'));
  const chinese = () => ctx.locale.resolveText({ zh: 'zh', en: 'en' }) === 'zh';
  function Figures({ sessionId, useProjection }) {
    const b = useProjection('contextBreakdown');
    const route = useProjection('modelSelection');
    const zh = chinese();
    const prior = route?.lastUsed, next = route?.next;
    const switching = prior && next && (prior.provider !== next.provider || prior.model !== next.model);
    const target = switching && next.provider === 'codex' && local ? next.model : null;
    const [preview, set] = useState();
    useEffect(() => {
      if (!target) return;
      const abort = new AbortController();
      contextRead(view, sessionId, abort.signal).then(v => {
        if (!abort.signal.aborted) set({ value: v?.model === target ? v : null, route });
      }).catch(() => { if (!abort.signal.aborted) set({ value: null, route }); });
      return () => abort.abort();
    }, [target, sessionId, route]);
    const total = b && [b.systemTokens, b.toolsTokens, b.messageTokens].every(Number.isFinite)
      ? contextCount(b.systemTokens + b.toolsTokens + b.messageTokens) : null;
    const source = prior?.model ? ` · ${contextModel(prior.model)}` : '';
    const v = target && preview?.route === route ? preview.value : null;
    const label = switching ? contextModel(next.model) : '';
    const result = v && (v.tokens >= v.threshold ? (zh ? '预计先压缩' : 'Compaction expected') : (zh ? '发送时再检查总量' : 'Full input checked on send'));
    return h('div', { 'data-he-context': '', style: { marginTop: 6, overflowWrap: 'anywhere', fontVariantNumeric: 'tabular-nums' } },
      total && h('div', { style: { display: 'flex', justifyContent: 'space-between', flexWrap: 'wrap', fontWeight: 500, color: 'var(--dsw-alias-label-primary)' } },
        zh ? '本地估算合计' : 'Local estimate', h('span', null, `~${total}`)),
      h('div', null, zh ? `顶部按最近请求估算窗口占用${source}` : `Window estimate based on last request${source}`),
      switching && h('div', { role: 'status', style: { marginTop: 8 } }, !v
        ? (target && preview?.route !== route ? (zh ? `正在估算 ${label} 历史…` : `Estimating ${label} history…`)
          : (zh ? `暂无预估，发送时按 ${label} 检查。` : `Preview unavailable. Checked on send for ${label}.`))
        : [h('div', { key: 'target' }, zh ? `${label} 历史约 ${contextCount(v.tokens)}（不含思考）` : `${label} history ~${contextCount(v.tokens)} (excludes reasoning)`),
          h('div', { key: 'line' }, `${zh ? '压缩线' : 'Trigger'} ${contextCount(v.threshold)} · ${result}`)]));
  }
  function Meter({ sessionId, useProjection }) {
    const marker = useRef(null);
    const [panel, setPanel] = useState();
    useLayoutEffect(() => {
      const dock = marker.current?.closest('[data-composer-dock]');
      if (!dock) return;
      const portal = new view.MutationObserver(() => sync());
      const sync = () => {
        const found = contextPanel(dock);
        setPanel(found);
        portal.disconnect();
        if (!found && dock.querySelector('[style*="--dsh-context-"] > button[aria-expanded="true"]')) {
          portal.observe(dock.ownerDocument.body, { childList: true, subtree: true });
        }
      };
      const observer = new view.MutationObserver(sync);
      observer.observe(dock, { attributes: true, attributeFilter: ['aria-expanded'], subtree: true, childList: true });
      sync();
      return () => { observer.disconnect(); portal.disconnect(); };
    }, [sessionId]);
    return h('span', { hidden: true, ref: marker }, panel && ReactDOM.createPortal(h(Figures, { sessionId, useProjection }), panel));
  }
  ctx.slots.inject('conversation.composer.dock', () => ctx.slots.register({
    name: 'conversation.composer.dock', id: 'harness-enhanced.context', locale: 'chat', order: 3,
  }, props => props.sessionId && props.useProjection ? h(Meter, props) : null));

  const name = 'conversation.chat.node';
  ctx.slots.inject(name, () => {
    let native, release;
    const update = () => {
      const entries = ctx.slots.entries(name).filter(e => e.options?.key === 'compaction' && e.component !== Enhanced);
      const entry = entries.some(e => e.options.priority < 0) ? undefined : entries.find(e => e.locale === 'chat'
        && (e.options.priority ?? 0) === 0 && typeof e.inject === 'function' && !e.children && !e.store);
      if (native === entry) return;
      release?.(); release = undefined; native = entry;
      if (entry) release = ctx.slots.register({ name, key: 'compaction', priority: -10, locale: entry.locale, inject: entry.inject }, Enhanced);
    };
    function Enhanced(props) {
      const { node, sessionId } = props;
      const component = native?.component;
      if (!component) return null;
      if (node.data.kind === 'compaction-progress') {
        if (node.data.status === 'running') return h(Running, { key: `${sessionId}:${node.id}`, component, props });
        if (node.data.status === 'ended' && node.data.error === '[object Object]') {
          const source = ctx.sessions.binding(sessionId)?.eventSource;
          if (source) return h(Stopped, { source, component, props });
        }
      }
      return h(component, props);
    }
    function Running({ component, props }) {
      const [value, set] = useState();
      useEffect(() => {
        if (!local) return;
        const abort = new AbortController();
        contextRead(view, props.sessionId, abort.signal, props.node.id).then(v => {
          if (!abort.signal.aborted && v) set(v);
        }).catch(() => {});
        return () => abort.abort();
      }, [props.sessionId, props.node.id]);
      return h(component, { ...props, t: (key, ...args) => key === 'message.compaction.running'
        ? contextProgress(value, chinese()) : props.t(key, ...args) });
    }
    function Stopped({ source, component, props }) {
      const node = props.node;
      const cancelled = useSyncExternalStore(source.subscribe, () => cancelledCompaction(source.getSnapshot().entries, node));
      if (!cancelled) return h(component, props);
      return h(component, { ...props, node: { ...node, data: { ...node.data, error: undefined } },
        t: (key, ...args) => key === 'command.done' ? (chinese() ? '已取消压缩' : 'Compaction cancelled') : props.t(key, ...args) });
    }
    const off = ctx.slots.subscribe(name, update);
    update();
    return () => { off(); release?.(); };
  });
}
