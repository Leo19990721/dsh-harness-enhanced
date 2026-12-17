import { CACHE_WINDOW_RETENTION_MS, TPS_WINDOW_PROJECTION_KEY, makeSchema, validWindowRoute, windowRoute } from './cache-window.js';

// Same token predicate as assistantStreamFirstTokenTime, without expanding runs.
export function firstTokenTime(stream) {
  for (const record of stream ?? []) {
    if (record.type === 'chunk') {
      const { chunk } = record;
      if ((chunk.type === 'text-delta' || chunk.type === 'reasoning-delta') && chunk.text) return record.time;
      if (chunk.type === 'tool-call-delta' && (chunk.name !== undefined || chunk.argumentsDelta)) return record.time;
      continue;
    }
    const tool = record.type === 'tool-call-chunks';
    if (tool && record.name !== undefined) return record.time0;
    const fragments = tool ? record.args : record.texts;
    let time = record.time0;
    for (let i = 0; i < fragments.length; i++) {
      if (i) time += record.dt[i - 1];
      if (fragments[i] !== '') return time;
    }
  }
  return null;
}

const nonnegative = n => Number.isFinite(n) && n >= 0;
const index = n => Number.isSafeInteger(n) && n >= 0;

function parseSamples(rows) {
  if (!Array.isArray(rows) || rows.some((row, i) => !Array.isArray(row) || row.length !== 4
    || !index(row[0]) || (i > 0 && rows[i - 1][0] > row[0]) || !nonnegative(row[1])
    || !nonnegative(row[2]) || !validWindowRoute(row[3]))) throw new TypeError('Invalid TPS samples');
  return rows;
}

function parseState(state) {
  const { watermark, samples, open } = state;
  if (!index(watermark) || Object.keys(state).length !== 3 || (open !== null &&
    (!index(open.turn) || !index(open.step) || Object.keys(open).length !== 3
      || (open.firstTokenTime !== null && !nonnegative(open.firstTokenTime))))) throw new TypeError('Invalid TPS state');
  return { watermark, samples: parseSamples(samples), open };
}

function fold(state, event) {
  const { type, time, data } = event;
  const { open } = state;
  if (type === 'step/start') return { ...state, open: { turn: data.turn, step: data.step, firstTokenTime: null } };
  if (!open) return state;
  if (type === 'step/end') return { ...state, open: null };
  if (type !== 'assistant/attempt' && type !== 'assistant/message') return state;
  if (data.turn !== open.turn || data.step !== open.step) return state;
  const first = open.firstTokenTime ?? firstTokenTime(data.stream);
  // Unlike usage accounting, retry-started never resets the step's first token.
  if (type === 'assistant/attempt') {
    return first === open.firstTokenTime ? state : { ...state, open: { ...open, firstTokenTime: first } };
  }
  const watermark = Math.max(state.watermark, time);
  const cutoff = watermark - CACHE_WINDOW_RETENTION_MS;
  let start = 0;
  while (start < state.samples.length && state.samples[start][0] < cutoff) start++;
  const tokens = data.usage?.outputTokens;
  const ms = first === null ? null : Math.max(0, time - first);
  const keep = time >= cutoff && nonnegative(tokens) && nonnegative(ms) && (tokens > 0 || ms > 0);
  const samples = start || keep ? state.samples.slice(start) : state.samples;
  if (keep) {
    let i = samples.length;
    while (i > 0 && samples[i - 1][0] > time) i--;
    samples.splice(i, 0, [time, tokens, ms, windowRoute(data.message?.source)]);
  }
  return { watermark, samples, open: null };
}

export const tpsWindowProjection = {
  key: TPS_WINDOW_PROJECTION_KEY,
  stateVersion: 1,
  stateSchema: makeSchema(parseState),
  init: () => ({ watermark: 0, samples: [], open: null }),
  apply: fold,
  wire: { viewSchema: makeSchema(parseSamples), view: state => state.samples, summary: false },
};
