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
  const status = lang[phase];
  return { label: row.priority === 'normal' || ['cancelled','delivered'].includes(phase) ? status : `${priority} · ${status}`,
    title: `${zh ? '优先级：' : 'Priority: '}${priority} · ${status}` };
}

export function registerTeamLabelsClient(ctx, React, view = window) {
  const slot = 'conversation.session.panel.activity.item.actions';
  // One request shared by all mounted rows for this board revision. Refresh on
  // work settling (including user-facing delivery), not on every streamed token.
  const pending = new WeakMap();
  function load(board,id,running) {
    const prior = pending.get(board);
    if (prior?.id === id && prior.running === running) return prior.promise;
    const url = new URL('api/harness-team.labels',view.document.baseURI);
    if (url.host !== view.location.host || url.protocol !== view.location.protocol || url.username || url.password) return Promise.resolve();
    url.searchParams.set('sessionId',id);
    const promise = view.fetch(url,{ credentials:'same-origin', redirect:'error', cache:'no-store', signal:AbortSignal.timeout(4000) })
      .then(r => r.status === 200 ? r.json() : undefined).catch(() => undefined);
    const entry = {id,running,promise};
    pending.set(board,entry);
    promise.finally(() => { if (pending.get(board) === entry) pending.delete(board); });
    return promise;
  }
  function Label({itemId, sessionId, useProjection, useSession}) {
    const board = useProjection('agentTeam');
    const running = useSession(s => s.running);
    const [data, setData] = React.useState();
    React.useEffect(() => {
      if (!board?.enabled || board.failure || !board.tasks.length) return;
      let active = true;
      load(board,sessionId,running).then(rows => { if (active) setData({board,rows}); });
      return () => { active = false; };
    }, [board,sessionId,running]);
    if (!board?.enabled || board !== data?.board || !data.rows?.[itemId]) return null;
    const label = teamLabel(board.tasks.find(t => t.id === itemId), data.rows[itemId], ctx.locale.resolveText({zh:'zh', en:'en'}) === 'zh');
    if (!label) return null;
    return React.createElement('span',{ 'data-he-team-phase':'', title:label.title, 'aria-label':label.title,
      style:{ font:'inherit', color:'var(--dsw-alias-label-secondary)', whiteSpace:'nowrap', fontWeight:400, pointerEvents:'none' } },label.label);
  }
  ctx.slots.inject(slot, () => ctx.slots.register({name:slot,key:'shared-tasks'},Label));
}
