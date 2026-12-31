import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { isOfficeProfile } from '../profile-policy.js';
import { apply as models } from '../subagent-models-host.js';
import { apply as visibility, isModelHidden } from '../model-visibility-host.js';
import legacy from '../docs/office-models.json' with { type: 'json' };

async function profile(t) {
  const dir = await mkdtemp(join(tmpdir(), 'harness-policy-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return { dir, mark: (text = '{"office":true}') => writeFile(join(dir, 'office-profile.json'), text) };
}

test('office marker is profile-local, malformed markers stay protected, and reload samples the current profile', async t => {
  const {dir,mark} = await profile(t), personal = await profile(t);
  const old = process.env.DSH_PROFILE_DIR;
  t.after(() => { if (old === undefined) delete process.env.DSH_PROFILE_DIR; else process.env.DSH_PROFILE_DIR = old; });
  process.env.DSH_PROFILE_DIR = dir;
  assert.equal(isOfficeProfile(), false);
  for (const content of ['{', '', '{"office":false}', '{"office":true}']) {
    await mark(content);
    assert.equal(isOfficeProfile(), true);
    assert.equal(isOfficeProfile(personal.dir), false);
  }
  const original = () => undefined;
  const selection = { allowedRoutes: original };
  const llm = { listProviders: () => [{id:'extra'}], listModels: () => [{id:'alt'}] };
  const disposers = [];
  const ctx = { get: key => ({llm, subagentModelSelection:selection})[key], on() {}, effect(fn) { disposers.push(fn()); } };
  models(ctx);
  assert.equal(selection.allowedRoutes, original, 'DSH_PROFILE_DIR fallback');
  models({...ctx, get: key => key === 'profileContext' ? {dir:personal.dir} : ctx.get(key)});
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(selection.allowedRoutes(), [{provider:'extra',model:'alt'}]);
  while (disposers.length) disposers.pop()?.();
  models(ctx);
  assert.equal(selection.allowedRoutes, original);
});

test('office keeps native disabled, manual and legacy authorization without querying other providers', async t => {
  const {dir,mark} = await profile(t);
  await mark();
  for (const selection of [
    {allowedRoutes: () => undefined},
    {allowedRoutes: () => [{provider:'internal',model:'approved'}]},
    {config:{enabled:{get:()=>false}}},
  ]) {
    const previous = selection.allowedRoutes;
    const ctx = {get: key => ({profileContext:{dir},subagentModelSelection:selection,llm:{listProviders:assert.fail}})[key],
      on:assert.fail, effect:assert.fail, inject:assert.fail};
    models(ctx, {childPolicy:{fallback:{provider:'other',model:'not-approved'}}});
    assert.equal(selection.allowedRoutes,previous);
  }
});

test('office retires only the intact old hide template, preserving provider choices and custom filters', async t => {
  const {dir,mark} = await profile(t);
  const id = legacy.codex[0], other = 'another-model';
  const llm = { listModels: () => [{id}] };
  const ctx = {get:key=>({profileContext:{dir},llm})[key]};
  const unmount = visibility(ctx,{hiddenModels:structuredClone(legacy)});
  assert.equal(llm.listModels('codex').length,0,'personal profile retains existing behavior');
  unmount();
  await mark();
  for (const catalog of [[{id}], [{id},{id:other}]]) {
    llm.listModels = () => catalog;
    visibility(ctx,{hiddenModels:structuredClone(legacy)});
    assert.equal(llm.listModels('codex'),catalog);
    assert.equal(isModelHidden(llm,'codex',id),false);
  }
  for (const custom of [{codex:[id]}, {...legacy, codex:[...legacy.codex,'retired']}, {...legacy, codex:legacy.codex.slice(0,-1)}]) {
    const remove = visibility(ctx,{hiddenModels:custom});
    assert.deepEqual(llm.listModels('codex'),[{id:other}]);
    assert.equal(isModelHidden(llm,'codex',id),true);
    remove();
  }
});
