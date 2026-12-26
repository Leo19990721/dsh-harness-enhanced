// Run with the Desktop runtime in ELECTRON_RUN_AS_NODE mode. No profile,
// adapters, disk writers or live handles. A read-only byte cut is optional.
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { readFile } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';
import { install } from '../../history-memory-host.js';
import { registerForkMemoryHost, registerDelegation } from '../../fork-memory-host.js';
import { activity, watchSessions } from '../../memory-trends.js';

const load = createRequire(join(process.env.DSH_INSTALL_DIR, 'package.json'));
const native = n => load('@deepseek-ai/' + n);
const ctx = new (native('cordis').Context)();
const root = process.cwd();
const storage = new (native('dsh-session-persistence-jsonl').JsonlSessionPersistence)(ctx,
  { root, compression: 'zstd', listConcurrency: 1 });
const query = { _observations:{cacheCapacity:4,cache:new Map()}, _corpus:{_persistedReadConcurrency:3} };
const clean = [];
const mode = process.argv[2];
assert.ok(['read','write','verify','baseline','legacy'].includes(mode));
const optimized = !['baseline','legacy'].includes(mode);
if (optimized) {
  const guard = install(storage,query); assert.ok(guard); clean.push(guard.stop);
  const data = new (native('dsh-session-data-persisted').PersistedSessionDataService)(ctx);
  registerForkMemoryHost({ inject: (_, fn) => fn({ get: name => name === 'sessionData' ? data : storage,
    effect: cb => clean.push(cb()) }) });
  assert.ok(Object.hasOwn(storage,'encodeMaterialization'));
} else if (process.argv[5]) {
  const previous = await import(pathToFileURL(process.argv[5]));
  const guard = previous.install(storage,query); assert.ok(guard); clean.push(guard.stop);
}
function digest(log) {
  const hash = createHash('sha256');
  for (const v of [log.meta, log.inheritedEventCount, log.tornTruncateTo ?? null, ...log.events, ...log.recoveredTail]) {
    hash.update(JSON.stringify(v)).update('\n');
  }
  return hash.digest('hex');
}
if (mode === 'verify') {
  const h = native('dsh-session').buildSessionHeader(randomUUID(), { isSeeded:true, cwd:root });
  const title = text => ({title:text, messageSeqs:[], source:{kind:'user'}});
  const seed = Array.from({ length:2400 }, (_,seq) => ({ type:'session/title', seq, time:h.createdAt, data:title('中文-' + seq) }));
  seed.push({type:'session/end-seed', seq:seed.length, time:h.createdAt, data:{inherited:true}});
  const raw = await storage.encodeMaterialization(h,seed.length-1,seed);
  const log = await storage.readZstdPrefix(raw);
  assert.deepEqual(log.events,seed); assert.equal(log.inheritedEventCount,seed.length-1);
  const corrupt = Buffer.from(raw); corrupt[raw.length-1] ^= 1;
  await assert.rejects(storage.readZstdPrefix(corrupt));
  const torn = await storage.readZstdPrefix(raw.subarray(0,raw.length-3));
  assert.ok(torn.tornTruncateTo < raw.length);
  for (const name of ['dsh-llm','dsh-session-store','dsh-session-projection','dsh-system-prompt','dsh-tools','dsh-tool-registry-native','dsh-agent','dsh-fs-local','dsh-working-directory','dsh-subagent','dsh-agent-loop']) {
    const mod = native(name); await ctx.plugin(mod.default ?? mod);
  }
  ctx.subagents.registerProvider({ name:'fixture', capabilities:{agentOptions:true,depthLimit:true}, start(){assert.fail('no dispatch');} });
  for (const name of ['subagent','subagent_fork']) await ctx.plugin(native('dsh-tool-subagent'), {provider:'fixture', toolName:name});
  const trace=activity(),lane={trace};
  await ctx.plugin({ name:'memory-probe', apply(scope){registerDelegation(scope,lane);watchSessions(scope,trace);} });
  assert.equal(Object.hasOwn(ctx.subagents.manager,'materializeTracked'),true);
  const {agent} = await ctx.agents.create({sessionId:randomUUID(), agentOptions:{provider:'fixture',model:'fixture'}});
  assert.ok(ctx.tools.registered('subagent',agent));
  assert.ok(ctx.tools.registered('subagent_fork',agent));
  const exec = { agent, name:'subagent_fork', arguments:{} };
  assert.equal(ctx.tools.checkGuards(exec),undefined);
  for (let i=0;i<24000;i++) agent.session.append('session/title',title('memory check'));
  assert.equal(ctx.tools.checkGuards(exec),undefined);
  assert.equal(ctx.tools.checkGuards({...exec,name:'subagent'}),undefined);
  const result = {ok:true};
  const observed = await ctx.waterfall('tools/execute',exec,async()=>result);
  assert.equal(observed,result);
  assert.equal(trace.snapshot(Date.now()).at(-1).kind,'fork');
  const brief='Current decision: preserve the source; acceptance: digest matches.';
  const call=ctx.subagents.startActivation;
  const submitted=[];
  Object.defineProperty(ctx.subagents,'startActivation',{configurable:true,value:async args=>{
    submitted.push(args.prompt[0].text);return {name:'fixture-child'};
  }});
  try {
    for (const [name,prompt] of [['subagent','independent'],['subagent',brief],['subagent_fork','inherit']]) {
      const input={agent,name,signal:new AbortController().signal};
      const result=await ctx.waterfall('tools/execute',input,()=>ctx.tools.get(name).execute({description:'memory check',prompt},input));
      assert.equal(result.name,'fixture-child');
    }
    assert.deepEqual(submitted,['independent',brief,'inherit']);
  } finally { delete ctx.subagents.startActivation; }
  assert.equal(typeof call,'function');
  const info = {kind:'local',create:{parent:agent,forkAsOf:agent.session.seq},signal:AbortSignal.abort()};
  await assert.rejects(ctx.subagents.manager.materializeTracked(info,()=>{}),{name:'AbortError'});
  assert.equal(lane.forkPending,0);
  console.log('PASS native long-history fork policy, snapshot content, checksum, torn tail');
} else {
  const raw = (await readFile(process.argv[3])).subarray(0, Number(process.argv[4]));
  const t = performance.now();
  const parsed = await storage.readZstdPrefix(raw);
  const readMs = Math.round(performance.now()-t);
  const peak = () => Math.round(process.resourceUsage().maxRSS/1024);
  const readPeakMiB = peak();
  const fingerprint = digest(parsed);
  const out = { mode, count:parsed.events.length, readMs, readPeakMiB, fingerprint };
  if (mode === 'legacy' || mode === 'write') {
    assert.ok(parsed.meta.isSeeded && !parsed.meta.origin && parsed.tornTruncateTo === undefined);
    const t = performance.now();
    const result = await storage.encodeMaterialization(parsed.meta,parsed.inheritedEventCount,parsed.events);
    out.encodeMs = Math.round(performance.now()-t); out.encodePeakMiB = peak(); out.bytes = result.length;
    assert.equal(digest(await storage.readZstdPrefix(result)), fingerprint);
  }
  console.log(JSON.stringify(out));
}
for (const stop of clean.reverse()) stop();
await ctx.fiber.dispose();
