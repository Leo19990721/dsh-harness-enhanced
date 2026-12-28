// Run with the installed Electron (ELECTRON_RUN_AS_NODE=1): <absolute log> <first seq> <last seq>.
import { readFileSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { zstdDecompressSync } from 'node:zlib';
import { extractAssistantUsage, formatCacheHitPercent } from '../cache-window.js';

const discovery = new Set(['tool_catalog', 'tool_search', 'search_tools', 'list_tools', 'describe_tool']);
const failed = new Set(['failed', 'error', 'errored', 'canceled', 'cancelled', 'aborted', 'denied', 'rejected', 'timeout']);
const unknown = 'unknown';

function* events(file, first, last) {
  let raw = readFileSync(file);
  if (file.endsWith('.zstd')) {
    // Electron can consume multiple concatenated frames in a single decode.
    const chunks = [];
    while (raw.length) {
      const { buffer, engine } = zstdDecompressSync(raw, { info: true });
      if (!engine.bytesWritten) throw new Error();
      chunks.push(buffer);
      raw = raw.subarray(engine.bytesWritten);
    }
    raw = Buffer.concat(chunks);
  }
  for (const line of raw.toString('utf8').split('\n')) {
    if (!line.trim()) continue;
    const event = JSON.parse(line);
    if (event.type === 'session' || event.seq < first) continue;
    if (event.seq > last) break;
    if (!Number.isSafeInteger(event.seq)) throw new Error();
    yield event;
    if (event.seq === last) break;
  }
}

function tokens(rows) {
  if (!rows.length || rows.some(row => !row)) return unknown;
  function sum(key) {
    const value = rows.reduce((n, row) => n + row[key], 0);
    return Number.isSafeInteger(value) ? value : unknown;
  }
  const uncachedInput = sum('inputTokens'), output = sum('outputTokens');
  const cacheRead = sum('cacheReadTokens'), cacheWrite = sum('cacheWriteTokens');
  const input = uncachedInput + cacheRead + cacheWrite;
  const billedInput = Number.isSafeInteger(input) ? input : unknown;
  const cacheHitPercent = formatCacheHitPercent(cacheRead, billedInput, 1) ?? unknown;
  return { uncachedInput, cacheRead, cacheWrite, billedInput, output, cacheHitPercent };
}

export function probeEvents(events) {
  const native = [], pending = new Map(), agy = new Map(), steps = [];
  let count = 0, results = 0, lastStep, lastAgy;
  for (const event of events) {
    count++;
    const { type, data: d } = event;
    if (type === 'tool/call') {
      const call = { discovery: discovery.has(d.name) };
      native.push(call);
      if (d.callId != null) pending.set(d.callId, call);
    } else if (type === 'tool/result') {
      results++;
      const id = d.message?.toolCallId ?? d.toolCallId ?? d.callId;
      const call = pending.get(id);
      if (call) {
        pending.delete(id);
        call.done = true;
        call.failed = d.message?.isError === true || d.isError === true || !!d.error || failed.has(d.status);
      }
    } else if (type === 'plugin:subscriptions-enhanced/agy-tool') {
      if (!d.id) throw new Error();
      const call = agy.get(d.id) ?? {};
      const name = d.title?.replace(/^(?:Run )?(?:mcp_dsh[0-9a-f]*_)?/i, '');
      call.discovery ||= discovery.has(name);
      call.failed ||= failed.has(d.status) || d.isError === true || !!d.error;
      call.done ||= call.failed || ['completed', 'succeeded', 'success', 'done', 'ok'].includes(d.status);
      agy.set(d.id, call);
    } else if (type === 'llm/retry-started') {
      lastStep = undefined;
    } else if (type === 'assistant/message' || type === 'assistant/attempt') {
      const usage = extractAssistantUsage(event);
      const source = d.message?.source;
      const bridge = source?.provider === 'antigravity';
      // An attempt and its final message describe one step, unless a retry intervened.
      if (lastStep && d.turn != null && d.turn === lastStep.turn && d.step === lastStep.step) {
        if (bridge || usage) steps.pop();
        else continue;
      }
      lastStep = { turn: d.turn, step: d.step, bridge, usage };
      steps.push(lastStep);
      // AGY reports cumulative usage, not a delta attributable to the selected calls.
      if (bridge) {
        const v1 = source.kind === 'model' && source.replayState?.response?.agyUsage?.v === 1;
        lastAgy = v1 ? usage : undefined;
      }
    }
  }
  const calls = [...native, ...agy.values()];
  return {
    events: count,
    tools: {
      total: calls.length, nativeCalls: native.length, nativeResults: results, agyCalls: agy.size,
      failed: calls.filter(c => c.failed).length, unsettled: calls.filter(c => !c.done).length,
      discoveryCalls: calls.filter(c => c.discovery).length,
    },
    tokens: {
      nativeSteps: tokens(steps.filter(s => !s.bridge).map(s => s.usage)),
      agyLastCumulative: tokens([lastAgy]),
      agyRangeDelta: unknown,
    },
  };
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const [file, from, to] = args;
  const local = file && isAbsolute(file) && !/^[\\/]{2}/.test(file)
    && (process.platform !== 'win32' || /^[a-z]:[\\/][^:]+$/i.test(file));
  const seq = value => /^\d+$/.test(value) && Number.isSafeInteger(Number(value));
  if (args.length !== 3 || !local || !/\.jsonl(?:\.zstd)?$/.test(file) || !seq(from) || !seq(to) || +from > +to) {
    console.error('Expected one absolute local JSONL or JSONL.zstd log and two inclusive seq bounds.');
    process.exitCode = 2;
  } else {
    try {
      const report = probeEvents(events(file, +from, +to));
      if (!report.events) throw new Error();
      console.log(JSON.stringify(report, null, 2));
    } catch {
      console.error('Cannot read the log or selected events.');
      process.exitCode = 1;
    }
  }
}
