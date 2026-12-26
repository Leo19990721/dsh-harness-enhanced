// Desktop ELECTRON_RUN_AS_NODE=1: memory-isolation.mjs <read-only v4.zstd> [prefix bytes]
// Run the two trials serially in fresh processes. Only the coordinator knows
// the file name. Its one fixed compressed input is outside both measurements.
import { fork } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { open } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { getHeapStatistics } from 'node:v8';
import assert from 'node:assert/strict';
import { install } from '../../history-memory-host.js';

const MiB = 1024 ** 2;
const mib = n => Math.round(n / MiB);
const peak = () => Math.round(process.resourceUsage().maxRSS / 1024);
const limit = () => mib(getHeapStatistics().heap_size_limit);
const elapsed = t => Math.round(performance.now() - t);

async function receive(stream, size) {
  assert.ok(Number.isSafeInteger(size) && size > 0 && size <= 128 * MiB);
  const bytes = Buffer.allocUnsafe(size);
  let pos = 0;
  for await (const chunk of stream) {
    bytes.set(chunk, pos);
    pos += chunk.length;
  }
  assert.equal(pos, size);
  return bytes;
}

function digest(log) {
  const hash = createHash('sha256');
  const add = row => hash.update(JSON.stringify(row)).update('\n');
  add([log.meta, log.inheritedEventCount, log.tornTruncateTo ?? null]);
  for (const rows of [log.events, log.recoveredTail]) {
    add(rows.length);
    for (const row of rows) add(row);
  }
  return hash.digest('hex');
}

// A single outstanding batch, with positive acknowledgement after appending.
// Advanced IPC preserves JS values without stringifying the entire event graph.
async function transmit(log) {
  const { events, recoveredTail, ...header } = log;
  let batches = 0;
  for (const [key, rows] of Object.entries({ events, recoveredTail })) {
    for (let i = 0; i < rows.length; i += 32) {
      const ack = once(process, 'message');
      process.send({ key, rows: rows.slice(i, i + 32), rss: process.memoryUsage.rss() });
      await ack;
      rows.fill(null, i, i + 32);
      batches++;
    }
  }
  return { header, batches, childPeakMiB: peak() };
}

async function run(mode, bytes, log) {
  const child = fork(import.meta.filename, [mode, String(bytes?.length ?? 0)], {
    execArgv: mode === 'limit' ? ['--max-old-space-size=6144'] : ['--expose-gc'],
    windowsHide: true, serialization: 'advanced', stdio: ['pipe', 'ignore', 'ignore', 'ipc'],
  });
  const closed = once(child, 'close');
  const timeout = setTimeout(() => child.kill(), 120000);
  let result, pairSampleMiB = 0, received = 0;
  child.on('message', message => {
    if (!message.key) { result = message; return; }
    log[message.key].push(...message.rows);
    received++;
    pairSampleMiB = Math.max(pairSampleMiB, mib(message.rss + process.memoryUsage.rss()));
    child.send('ack', err => { if (err) child.kill(); });
  });
  try {
    // Include the cost of getting the compressed buffer to the parser. The
    // real host already has these bytes when it calls readZstdPrefix.
    const input = pipeline(async function* () {
      if (!bytes) return;
      for (let i = 0; i < bytes.length; i += MiB) yield bytes.subarray(i, i + MiB);
    }, child.stdin);
    const [[code]] = await Promise.all([closed, input]);
    if (code === 17 && received === 1 && !result) throw new Error('partial transfer');
    assert.equal(code, 0);
    assert.ok(result);
    if (log) {
      assert.equal(result.batches, received);
      Object.assign(log, result.header);
      delete result.header;
      result.pairSampleMiB = pairSampleMiB;
    }
    return result;
  } finally {
    clearTimeout(timeout);
    if (child.exitCode === null && !child.signalCode) child.kill();
  }
}

async function trial(mode) {
  const load = createRequire(join(process.env.DSH_INSTALL_DIR, 'package.json'));
  const ctx = new (load('@deepseek-ai/cordis').Context)();
  const store = new (load('@deepseek-ai/dsh-session-persistence-jsonl').JsonlSessionPersistence)(ctx,
    { root: process.cwd(), compression: 'zstd', listConcurrency: 1 });
  const guard = install(store, { _observations: { cacheCapacity: 4, cache: new Map() },
    _corpus: { _persistedReadConcurrency: 3 } });
  assert.ok(guard);
  try {
    const raw = await receive(process.stdin, Number(process.argv[3]));
    global.gc();
    const startMiB = mib(process.memoryUsage.rss());
    const t = performance.now();
    let log, stats;
    if (mode === 'isolated') {
      log = { events: [], recoveredTail: [] };
      stats = await run('parser', raw, log);
    } else {
      log = await store.readZstdPrefix(raw);
      stats = { parseMs: elapsed(t), splitReads: guard.sample().splitReads };
      if (mode === 'parser') return { ...stats, ...await transmit(log) };
    }
    // Record before validation. Hold both the input and restored graph through GC.
    const ms = elapsed(t), parentPeakMiB = peak();
    global.gc();
    const retainedHeapMiB = mib(process.memoryUsage().heapUsed);
    const report = { startMiB, ms, parentPeakMiB, retainedHeapMiB, ...stats,
      bytes: raw.length, events: log.events.length, digest: digest(log) };
    if (mode === 'isolated') {
      await assert.rejects(run('fail', null, { events: [] }), /partial transfer/);
      report.survivedPartialFailure = digest(log) === report.digest;
      assert.ok(report.survivedPartialFailure);
    }
    return report;
  } finally {
    guard.stop();
    await ctx.fiber.dispose();
  }
}

async function main() {
  assert.ok(process.versions.electron && process.env.ELECTRON_RUN_AS_NODE === '1');
  if (process.send) {
    const mode = process.argv[2];
    if (mode === 'fail') {
      await transmit({ events: [{}], recoveredTail: [] });
      process.exit(17); // after ACK, before a commit message
    }
    process.send(mode === 'limit' ? { limitMiB: limit() } : await trial(mode));
    return;
  }
  const file = await open(process.argv[2], 'r');
  let raw;
  try {
    const size = (await file.stat()).size;
    const count = process.argv[3] === undefined ? size : Number(process.argv[3]);
    assert.ok(count > 0 && count <= size);
    // Freeze the boundary even when a live writer appends to the same file.
    raw = await receive(file.createReadStream({ autoClose: false, end: count - 1 }), count);
  }
  finally { await file.close(); }
  const requested = await run('limit');
  const direct = await run('direct', raw);
  const isolated = await run('isolated', raw);
  const equal = direct.digest === isolated.digest;
  delete direct.digest;
  delete isolated.digest;
  console.log(JSON.stringify({ defaultLimitMiB: limit(), requested6144MiB: requested.limitMiB,
    direct, isolated, equal }));
  assert.ok(equal);
}

// Native errors can contain private paths or records. Never echo them.
main().catch(() => { console.error('Isolation check failed'); process.exitCode = 1; });
