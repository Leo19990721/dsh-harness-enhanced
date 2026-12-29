import { ownerRequest } from './team-hub.js';

// A message can be newer than the brief without changing it. Keep evidence
// pointers, not transcripts. Legacy latestSeq was inferred from unrelated input.
export function mergeSources(session, prior, seqs) {
  const invalid = () => { throw Object.assign(new Error('Use 1–8 original user event numbers from this root.'), { code:'TEAM_INVALID_SOURCE' }); };
  if (seqs !== undefined && (!Array.isArray(seqs) || !seqs.length || seqs.length > 8)) invalid();
  const first = prior?.sourceSeq;
  const merged = [...new Set([...(first == null ? [] : [first]), ...(prior?.sourceSeqs ?? []), ...(seqs ?? [])])];
  if (merged.some(seq => !ownerRequest(session,seq))) invalid();
  merged.sort((a,b) => a-b);
  if (merged.length <= 32) return merged;
  const pinned = first ?? merged[0];
  return [pinned,...merged.filter(n => n !== pinned).slice(-31)].sort((a,b) => a-b);
}

// A new attempt must not inherit approval of the old work. Retain only the
// last published checkpoint, distinct from the lead's chosen usable baseline.
export function carryForward(prior, task) {
  if (!prior) return {};
  const out = {};
  for (const k of ['due','scope','baseline','previousDelivery','reworks','checkpoint']) {
    if (prior[k] !== undefined) out[k] = prior[k];
  }
  if (prior.phase === 'delivered' && prior.delivery && Number.isSafeInteger(prior.deliveredAt)) {
    out.previousDelivery = { revision:prior.revision, line:prior.delivery, seq:prior.deliveredAt };
  }
  if (task?.status === 'completed') out.reworks = (prior.reworks ?? 0) + 1;
  return out;
}

const reject = (reason,next) => ({ok:false,reason,next});
const short = (s,n) => typeof s === 'string' && s.trim() && s.length <= n && !/[\u0000-\u001f]/.test(s);

// Keep execution, confirmation and final verification independent. Omitting
// verification means it isn't tracked, not that it has been performed.
export function remaining(scope) {
  if (!scope) return;
  return scope.total - Math.min(scope.done,scope.verified ?? scope.total,scope.confirmed ?? scope.total);
}

export function setPlan(session,meta,args) {
  const { next,due,baseline,sourceSeqs } = args;
  const scope = args.scope === undefined ? undefined : {...meta.scope,...args.scope};
  if ([next,due,baseline,scope,sourceSeqs].every(v=>v===undefined)) return reject('empty_plan','Supply the changed fields.');
  if (scope !== undefined) {
    if (!args.scope || Array.isArray(args.scope) || !Object.hasOwn(args.scope,'total') || !Object.hasOwn(args.scope,'done')
      || !Number.isSafeInteger(scope.total) || scope.total < 1
      || !Number.isSafeInteger(scope.done) || Object.entries(scope).some(([k,n]) =>
        !['total','done','confirmed','verified'].includes(k) || !Number.isSafeInteger(n) || n<0 || n>scope.total)
      || scope.verified > scope.done) return reject('scope','Use full counts: verified ≤ done ≤ total; confirmed ≤ total.');
    // Revising counts is not proof that the remaining work was shown. Keep
    // the original publication as a checkpoint and allow a new acceptance.
    const changed=Object.keys(scope).some(k=>scope[k]!==meta.scope?.[k]);
    if (changed && (meta.phase==='accepted' || meta.phase==='delivered' && remaining(scope)===0)) {
      Object.assign(meta,carryForward(meta),{phase:'review',reviewAtMs:Date.now()});
      for (const k of ['evidence','delivery','deliveredAt','acceptedAt','result']) delete meta[k];
    }
    meta.scope = scope;
  }
  for (const [key,value,limit] of [['checkpoint',next,360],['due',due,96],['baseline',baseline,512]]) {
    if (value === undefined) continue;
    if (value === '') delete meta[key];
    else if (!short(value,limit)) return reject('plan',`Use one line up to ${limit} characters, or empty to clear.`);
    else meta[key]=value.trim();
  }
  if (sourceSeqs!==undefined) {
    try { meta.sourceSeqs=mergeSources(session,meta,sourceSeqs); }
    catch { return reject('sources','Use original user event numbers in this root.'); }
    meta.sourceSeq ??= meta.sourceSeqs[0];
    meta.latestSeq=meta.sourceSeqs.at(-1);
  }
}

// Root-local team notes only. A monotonic serial survives withdrawal, so an
// old reference cannot overwrite a later decision with the same human key.
export function editDecision(session,state,card,args,tasks) {
  const {action,key,result,sourceSeqs,expectedSeq} = args;
  if (!short(key,64)) return reject('key','Give a short project decision key.');
  const items=state.context ??= [];
  // A deleted source card cannot be selected to withdraw its notes. Retire
  // those keys on the next decision write, without making the old text public.
  const live=new Set(tasks.filter(t=>t.status!=='deleted').map(t=>t.id));
  for (let i=items.length-1;i>=0;i--) if (!live.has(items[i].task)) {
    (state.retired??=[]).push({key:items[i].key,decisionSeq:items[i].decisionSeq});
    items.splice(i,1);
  }
  const index=items.findIndex(d=>d.key===key.trim());
  const current=items[index];
  const retired=state.retired?.find(d=>d.key===key.trim());
  const conflict=()=>reject('decision_changed','Read team_overview and use the current decisionSeq as expectedSeq.');
  if (current && current.task!==card.id) return conflict();
  let sources;
  if (action==='decision') {
    if (!short(result,360) || !sourceSeqs) return reject('decision','Supply one line of agreed context (≤360 chars) and its sourceSeqs.');
    try { sources=mergeSources(session,undefined,sourceSeqs); }
    catch { return reject('sources','Cite only direct user messages in this root.'); }
    if (current?.text===result.trim() && current.sourceSeqs.join()===sources.join()) {
      return {ok:true,decisionSeq:current.decisionSeq,unchanged:true};
    }
  } else if (!current) return conflict();
  if (!current && retired && expectedSeq!==retired.decisionSeq) {
    return {...reject('decision_changed','Withdrawn. Only if intentionally reinstating, pass this decisionSeq as expectedSeq.'),decisionSeq:retired.decisionSeq};
  }
  if ((current?.decisionSeq ?? retired?.decisionSeq)!==expectedSeq) return conflict();
  if (index<0 && items.length>=16) return reject('context_full','Replace or withdraw an obsolete entry.');
  const decisionSeq=(state.decisionSeq??0)+1;
  state.decisionSeq=decisionSeq;
  if (current) items.splice(index,1);
  if (retired) state.retired.splice(state.retired.indexOf(retired),1);
  if (action==='withdraw') (state.retired??=[]).push({key:current.key,decisionSeq});
  if (action==='decision') items.push({task:card.id, key:key.trim(), text:result.trim(), sourceSeqs:sources, decisionSeq});
  return {ok:true,decisionSeq};
}
