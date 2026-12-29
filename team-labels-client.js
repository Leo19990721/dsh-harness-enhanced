// Native task text, disclosure, owner and hover details stay in their own slots.
const teamLabels = {
  zh: { high:'高', low:'低', normal:'普通', working:'进行中', pending:'待安排', blocked:'待前置', review:'待验收',
    accepted:'待交付', delivered:'已交付', waiting:'等待中', paused:'已暂停', cancelled:'已取消' },
  en: { high:'High', low:'Low', normal:'Normal', working:'Active', pending:'Ready', blocked:'Blocked', review:'Review',
    accepted:'To share', delivered:'Shared', waiting:'Waiting', paused:'Paused', cancelled:'Cancelled' },
};

export function teamLabel(task, row, zh) {
  if (!task || !row || task.revision !== row.revision || task.status === 'deleted') return;
  const phase = row.phase === 'working' && task.status === 'pending' ? task.ready ? 'pending' : 'blocked' : row.phase;
  const lang = teamLabels[zh ? 'zh' : 'en'];
  if (!Object.hasOwn(lang, phase) || !['high','normal','low'].includes(row.priority)) return;
  const priority = lang[row.priority];
  const status = phase === 'delivered' && row.blockedCoverage === true ? (zh ? '部分交付' : 'Partial') : lang[phase];
  return { label: row.priority === 'normal' || ['cancelled','delivered'].includes(phase) ? status : `${priority} · ${status}`,
    title: `${zh ? '优先级：' : 'Priority: '}${priority} · ${status}` };
}

export function registerTeamLabelsClient(ctx, React, view = window) {
  const slot = 'conversation.session.panel.activity.item.actions';
  // Acceptance and delivery do not change the native board revision. Share one
  // request per board and workflow signal, even when every row updates together.
  const pending = new WeakMap();
  function load(board,id,signal) {
    const prior = pending.get(board);
    if (prior?.id === id && prior.signal === signal) return prior.promise;
    const url = new URL('api/harness-team.labels',view.document.baseURI);
    if (url.host !== view.location.host || url.protocol !== view.location.protocol || url.username || url.password) return Promise.resolve();
    url.searchParams.set('sessionId',id);
    const promise = view.fetch(url,{ credentials:'same-origin', redirect:'error', cache:'no-store', signal:AbortSignal.timeout(4000) })
      .then(r => r.status === 200 ? r.json() : undefined).catch(() => undefined);
    const entry = {id,signal,promise};
    pending.set(board,entry);
    promise.finally(() => { if (pending.get(board) === entry) pending.delete(board); });
    return promise;
  }
  function Label({itemId, sessionId, useProjection, useSession}) {
    const board = useProjection('agentTeam');
    const revision = useProjection('harnessTeamLabels');
    // Keep the lifecycle fallback for Hosts without the workflow projection.
    const running = useSession(s => s.running);
    const signal = revision ?? running;
    const [data, setData] = React.useState();
    React.useEffect(() => {
      if (!sessionId || !board?.enabled || board.failure !== undefined || !board.tasks.length) return;
      let active = true;
      load(board,sessionId,signal).then(rows => { if (active) setData({board,sessionId,rows}); });
      return () => { active = false; };
    }, [board,sessionId,signal]);
    if (!board?.enabled || board !== data?.board || sessionId !== data.sessionId || !data.rows?.[itemId]) return null;
    const label = teamLabel(board.tasks.find(t => t.id === itemId), data.rows[itemId], ctx.locale.resolveText({zh:'zh', en:'en'}) === 'zh');
    if (!label) return null;
    return React.createElement('span',{ 'data-he-team-phase':'', title:label.title, 'aria-label':label.title,
      style:{ font:'inherit', color:'var(--dsw-alias-label-secondary)', whiteSpace:'nowrap', fontWeight:400, pointerEvents:'none' } },label.label);
  }
  ctx.slots.inject(slot, () => ctx.slots.register({name:slot,key:'shared-tasks'},Label));
}
