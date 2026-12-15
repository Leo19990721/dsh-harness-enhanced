export const CACHE_WINDOW_PROJECTION_KEY = 'harnessEnhancedCacheWindow2h';
export const CACHE_WINDOW_STATE_VERSION = 2;
export const CACHE_WINDOW_MS = 2 * 60 * 60 * 1000;
// Keep a small deterministic clock-skew buffer beyond the 2-hour display window.
// Never merge across milliseconds: a cold rebuild can outweigh a whole minute.
export const CACHE_WINDOW_RETENTION_MS = CACHE_WINDOW_MS + 5 * 60 * 1000;
export const CACHE_WINDOW_EMPTY_TEXT = '—';

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function isNonNegSafeInt(value) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && !Object.is(value, -0);
}

function hasExactKeys(value, expected) {
  const keys = Object.keys(value);
  if (keys.length !== expected.length) return false;
  for (const key of expected) {
    if (!Object.hasOwn(value, key)) return false;
  }
  return true;
}

function isValidUsage(usage) {
  if (!usage || typeof usage !== 'object') return false;
  if (!isNonNegSafeInt(usage.inputTokens) || !isNonNegSafeInt(usage.outputTokens)) return false;
  if (usage.cacheReadTokens !== undefined && !isNonNegSafeInt(usage.cacheReadTokens)) return false;
  if (usage.cacheWriteTokens !== undefined && !isNonNegSafeInt(usage.cacheWriteTokens)) return false;
  const billed = usage.inputTokens + (usage.cacheReadTokens ?? 0) + (usage.cacheWriteTokens ?? 0);
  return Number.isSafeInteger(billed);
}

function classifyAgyUsage(event) {
  if (event.type !== 'assistant/message') return undefined;
  const source = event.data.message?.source;
  if (!isPlainObject(source) || source.kind !== 'model' || source.provider !== 'antigravity') return undefined;
  const agy = source.replayState?.response?.agyUsage;
  if (!isPlainObject(agy) || agy.v !== 1) return undefined;
  if (agy.kind !== 'reported') return { kind: 'exclude' };
  if (agy.cacheReadKnown !== undefined) {
    if (typeof agy.cacheReadKnown !== 'boolean' || agy.cacheReadKnown === false) return { kind: 'exclude' };
  }
  if (!isNonNegSafeInt(agy.inputTokens) || !isNonNegSafeInt(agy.outputTokens)
    || !isNonNegSafeInt(agy.cacheReadTokens) || !isNonNegSafeInt(agy.cacheWriteTokens)) {
    return { kind: 'exclude' };
  }
  const billed = agy.inputTokens + agy.cacheReadTokens + agy.cacheWriteTokens;
  const totalSum = billed + agy.outputTokens;
  if (!Number.isSafeInteger(billed) || !Number.isSafeInteger(totalSum)) return { kind: 'exclude' };
  if (agy.totalTokens !== undefined) {
    if (!isNonNegSafeInt(agy.totalTokens) || agy.totalTokens !== totalSum) return { kind: 'exclude' };
  }
  return {
    kind: 'usage',
    usage: {
      inputTokens: agy.inputTokens,
      outputTokens: agy.outputTokens,
      cacheReadTokens: agy.cacheReadTokens,
      cacheWriteTokens: agy.cacheWriteTokens,
    },
  };
}

function classifyAssistantUsage(event) {
  if (!event || typeof event !== 'object' || !event.data || typeof event.data !== 'object') return { kind: 'none' };
  const agy = classifyAgyUsage(event);
  if (agy !== undefined) return agy;
  if (event.type === 'assistant/message' && event.data.usage !== undefined) {
    return isValidUsage(event.data.usage) ? { kind: 'usage', usage: event.data.usage } : { kind: 'none' };
  }
  if (event.type !== 'assistant/message' && event.type !== 'assistant/attempt') return { kind: 'none' };
  const { stream } = event.data;
  if (!Array.isArray(stream)) return { kind: 'none' };
  for (let index = stream.length - 1; index >= 0; index -= 1) {
    const record = stream[index];
    if (record?.type === 'chunk' && record.chunk?.type === 'usage') {
      return isValidUsage(record.chunk.usage) ? { kind: 'usage', usage: record.chunk.usage } : { kind: 'none' };
    }
  }
  return { kind: 'none' };
}

/**
 * Mirror @deepseek-ai/dsh-token-meter/src/usage-projection.ts:81-86,
 * preferring verified adapter-private Antigravity v1 cumulative usage when present.
 * Accepts only durable assistant/message and assistant/attempt settlements,
 * excluding standalone compaction/summary and every other event type.
 */
export function extractAssistantUsage(event) {
  const classified = classifyAssistantUsage(event);
  return classified.kind === 'usage' ? classified.usage : undefined;
}

function bucketsFromUsage(usage) {
  return {
    uncachedInputTokens: usage.inputTokens,
    outputTokens: usage.outputTokens,
    cacheReadTokens: usage.cacheReadTokens ?? 0,
    cacheWriteTokens: usage.cacheWriteTokens ?? 0,
  };
}

function bucketsEqual(left, right) {
  return left.uncachedInputTokens === right.uncachedInputTokens
    && left.outputTokens === right.outputTokens
    && left.cacheReadTokens === right.cacheReadTokens
    && left.cacheWriteTokens === right.cacheWriteTokens;
}

function billedInputOf(buckets) {
  return buckets.uncachedInputTokens + buckets.cacheReadTokens + buckets.cacheWriteTokens;
}

export function createInitialCacheWindowState() {
  return { watermark: 0, buckets: [], last: null };
}

/**
 * Pure deterministic fold mirroring @deepseek-ai/dsh-token-meter/src/usage-projection.ts:116-141.
 * Only [timeMs, cacheReadTokens, billedInputTokens] crosses the wire. Expire
 * against event.time, not Date.now(), so cold replay is deterministic.
 */
export function foldCacheWindowEvent(state, event) {
  if (!event || typeof event !== 'object' || !event.data || typeof event.data !== 'object') return state;
  if (event.type === 'llm/retry-started') {
    if (state.last !== null && state.last.turn === event.data.turn && state.last.step === event.data.step) {
      return { watermark: state.watermark, buckets: state.buckets, last: null };
    }
    return state;
  }
  if (event.type !== 'assistant/message' && event.type !== 'assistant/attempt') {
    return state;
  }
  const classified = classifyAssistantUsage(event);
  if (classified.kind === 'none') return state;
  const { turn, step } = event.data;
  const { time } = event;
  if (!isNonNegSafeInt(turn) || !isNonNegSafeInt(step) || !isNonNegSafeInt(time)) return state;

  if (classified.kind === 'exclude') {
    if (state.last === null || state.last.turn !== turn || state.last.step !== step) return state;
    const watermark = Math.max(state.watermark, time);
    const retainCutoff = watermark > CACHE_WINDOW_RETENTION_MS ? watermark - CACHE_WINDOW_RETENTION_MS : 0;
    const prevBilled = billedInputOf(state.last);
    const prevBucketId = state.last.bucketId;
    let start = 0;
    while (start < state.buckets.length && state.buckets[start][0] < retainCutoff) start++;
    let nextBuckets = state.buckets;
    if (start || prevBilled) {
      nextBuckets = state.buckets.slice(start);
      if (prevBilled) {
        const i = nextBuckets.findLastIndex(row => row[0] === prevBucketId);
        if (i >= 0) {
          const [, read, billed] = nextBuckets[i];
          if (billed === prevBilled) nextBuckets.splice(i, 1);
          else nextBuckets[i] = [prevBucketId, read - state.last.cacheReadTokens, billed - prevBilled];
        }
      }
    }
    return { watermark, buckets: nextBuckets, last: null };
  }

  const usageBuckets = bucketsFromUsage(classified.usage);
  const replacing = state.last !== null && state.last.turn === turn && state.last.step === step;
  if (replacing && bucketsEqual(state.last, usageBuckets)) return state;

  const watermark = Math.max(state.watermark, time);
  const retainCutoff = watermark > CACHE_WINDOW_RETENTION_MS ? watermark - CACHE_WINDOW_RETENTION_MS : 0;
  const newBilled = billedInputOf(usageBuckets);
  const keepNew = newBilled > 0 && time >= retainCutoff;
  const prevBilled = replacing ? billedInputOf(state.last) : 0;
  const prevBucketId = replacing ? state.last.bucketId : -1;

  let start = 0;
  while (start < state.buckets.length && state.buckets[start][0] < retainCutoff) start++;
  let nextBuckets = state.buckets;
  if (start || prevBilled || keepNew) {
    nextBuckets = state.buckets.slice(start);
    if (prevBilled) {
      const i = nextBuckets.findLastIndex(row => row[0] === prevBucketId);
      if (i >= 0) {
        const [, read, billed] = nextBuckets[i];
        if (billed === prevBilled) nextBuckets.splice(i, 1);
        else nextBuckets[i] = [prevBucketId, read - state.last.cacheReadTokens, billed - prevBilled];
      }
    }
    if (keepNew) {
      let i = nextBuckets.length;
      while (i > 0 && nextBuckets[i - 1][0] > time) i--;
      const before = nextBuckets[i - 1];
      if (before?.[0] === time) {
        const mergedRead = before[1] + usageBuckets.cacheReadTokens;
        const mergedBilled = before[2] + newBilled;
        if (!Number.isSafeInteger(mergedRead) || !Number.isSafeInteger(mergedBilled)) return state;
        nextBuckets[i - 1] = [time, mergedRead, mergedBilled];
      } else {
        nextBuckets.splice(i, 0, [time, usageBuckets.cacheReadTokens, newBilled]);
      }
    }
  }

  return {
    watermark,
    buckets: nextBuckets,
    last: {
      turn,
      step,
      bucketId: time,
      uncachedInputTokens: usageBuckets.uncachedInputTokens,
      outputTokens: usageBuckets.outputTokens,
      cacheReadTokens: usageBuckets.cacheReadTokens,
      cacheWriteTokens: usageBuckets.cacheWriteTokens,
    },
  };
}

function parseBucketList(value) {
  if (!Array.isArray(value)) {
    throw new TypeError('cacheWindow view must be an array of [time, cacheRead, billedInput] tuples');
  }
  const out = new Array(value.length);
  let prevBucketId = -1;
  for (let i = 0; i < value.length; i += 1) {
    const item = value[i];
    if (!Array.isArray(item) || item.length !== 3) {
      throw new TypeError(`cacheWindow bucket[${i}] must be a 3-element tuple`);
    }
    const [time, cacheRead, billedInput] = item;
    if (!isNonNegSafeInt(time) || !isNonNegSafeInt(cacheRead) || !isNonNegSafeInt(billedInput)
      || billedInput === 0 || cacheRead > billedInput) {
      throw new TypeError(`cacheWindow bucket[${i}] carries invalid token counts`);
    }
    if (time <= prevBucketId) {
      throw new TypeError(`cacheWindow bucket[${i}] must have strictly increasing timestamps`);
    }
    prevBucketId = time;
    out[i] = [time, cacheRead, billedInput];
  }
  return out;
}

const STATE_KEYS = ['watermark', 'buckets', 'last'];
const LAST_KEYS = ['turn', 'step', 'bucketId', 'uncachedInputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens'];

function parseCacheWindowState(value) {
  if (!isPlainObject(value) || !hasExactKeys(value, STATE_KEYS)) {
    throw new TypeError('cacheWindow state must carry { watermark, buckets, last }');
  }
  if (!isNonNegSafeInt(value.watermark)) {
    throw new TypeError('cacheWindow watermark must be a non-negative safe integer');
  }
  const buckets = parseBucketList(value.buckets);
  let last = null;
  if (value.last !== null) {
    if (!isPlainObject(value.last) || !hasExactKeys(value.last, LAST_KEYS)) {
      throw new TypeError('cacheWindow last must be null or a valid slot object');
    }
    const {
      turn, step, bucketId, uncachedInputTokens, outputTokens, cacheReadTokens, cacheWriteTokens,
    } = value.last;
    if (!isNonNegSafeInt(turn) || !isNonNegSafeInt(step) || !isNonNegSafeInt(bucketId)
      || !isNonNegSafeInt(uncachedInputTokens) || !isNonNegSafeInt(outputTokens)
      || !isNonNegSafeInt(cacheReadTokens) || !isNonNegSafeInt(cacheWriteTokens)) {
      throw new TypeError('cacheWindow last fields are invalid');
    }
    const billed = uncachedInputTokens + cacheReadTokens + cacheWriteTokens;
    if (!Number.isSafeInteger(billed)) {
      throw new TypeError('cacheWindow last billed input overflows safe integer');
    }
    if (billed > 0) {
      const match = buckets.find(entry => entry[0] === bucketId);
      if (match !== undefined && (match[1] < cacheReadTokens || match[2] < billed)) {
        throw new TypeError('cacheWindow bucket does not cover last slot contribution');
      }
    }
    last = {
      turn, step, bucketId, uncachedInputTokens, outputTokens, cacheReadTokens, cacheWriteTokens,
    };
  }
  return { watermark: value.watermark, buckets, last };
}

function makeSchema(parser) {
  return {
    parse: parser,
    safeParse(value) {
      try {
        return { success: true, data: parser(value) };
      } catch (error) {
        return { success: false, error };
      }
    },
  };
}

export const cacheWindowViewSchema = makeSchema(parseBucketList);
export const cacheWindowStateSchema = makeSchema(parseCacheWindowState);

export function createCacheWindowProjectionDefinition() {
  return {
    key: CACHE_WINDOW_PROJECTION_KEY,
    stateVersion: CACHE_WINDOW_STATE_VERSION,
    stateSchema: cacheWindowStateSchema,
    init: createInitialCacheWindowState,
    apply: foldCacheWindowEvent,
    wire: {
      viewSchema: cacheWindowViewSchema,
      view: state => state.buckets,
      summary: false,
    },
  };
}

/** Exact port of @deepseek-ai/dsh-client-ui-chat/src/client/chat/token-format.ts. */
function roundedPercentUnits(cacheReadTokens, denominator, decimalPlaces) {
  const unitsPerPercent = decimalPlaces === 0 ? 1 : 10;
  const scale = unitsPerPercent * 100;
  const doubledScale = scale * 2;
  const denominatorQuotient = Math.floor(denominator / doubledScale);
  const denominatorRemainder = denominator % doubledScale;
  let lower = 0;
  let upper = scale;
  while (lower < upper) {
    const candidate = Math.floor((lower + upper + 1) / 2);
    const factor = candidate * 2 - 1;
    const threshold = factor * denominatorQuotient
      + Math.ceil((factor * denominatorRemainder) / doubledScale);
    if (cacheReadTokens >= threshold) lower = candidate;
    else upper = candidate - 1;
  }
  return lower;
}

function displayPercentUnits(units, decimalPlaces) {
  if (decimalPlaces === 0) return String(units);
  const whole = Math.floor(units / 10);
  const tenths = units % 10;
  return tenths === 0 ? String(whole) : `${whole}.${tenths}`;
}

export function formatCacheHitPercent(cacheReadTokens, promptTokens, decimalPlaces = 0) {
  if (!Number.isSafeInteger(promptTokens) || promptTokens <= 0) return null;
  const clampedRead = !Number.isSafeInteger(cacheReadTokens) || cacheReadTokens <= 0
    ? 0
    : Math.min(cacheReadTokens, promptTokens);
  const missedInputTokens = promptTokens - clampedRead;
  if (missedInputTokens === 0) return '100';

  const roundedUnits = roundedPercentUnits(clampedRead, promptTokens, decimalPlaces);
  const fullHitUnits = decimalPlaces === 0 ? 100 : 1_000;
  if (roundedUnits < fullHitUnits) return displayPercentUnits(roundedUnits, decimalPlaces);

  let distinguishingPlaces = 1;
  let scaledDoubleGap = missedInputTokens * 200;
  const denominatorTens = Math.floor(promptTokens / 10);
  while (scaledDoubleGap <= denominatorTens) {
    scaledDoubleGap *= 10;
    distinguishingPlaces += 1;
  }
  const denominatorOnes = promptTokens % 10;
  let roundedLoss = 5;
  for (let loss = 1; loss < 5; loss += 1) {
    const factor = loss * 2 + 1;
    const threshold = factor * denominatorTens + Math.floor((factor * denominatorOnes) / 10);
    if (scaledDoubleGap <= threshold) {
      roundedLoss = loss;
      break;
    }
  }
  return `99.${'9'.repeat(distinguishingPlaces - 1)}${10 - roundedLoss}`;
}

export function summarizeCacheWindow(buckets, now, windowMs = CACHE_WINDOW_MS) {
  if (!Array.isArray(buckets) || !Number.isFinite(now) || !Number.isFinite(windowMs) || windowMs <= 0) {
    return {
      cacheReadTokens: 0,
      billedInputTokens: 0,
      percent: null,
      text: CACHE_WINDOW_EMPTY_TEXT,
      nextExpiryAt: null,
    };
  }
  const cutoff = now - windowMs;
  let cacheReadTokens = 0;
  let billedInputTokens = 0;
  let nextExpiryAt = null;

  for (let i = 0; i < buckets.length; i += 1) {
    const entry = buckets[i];
    if (!Array.isArray(entry) || entry.length < 3) continue;
    const [time, cacheRead, billedInput] = entry;
    if (!Number.isFinite(time) || !Number.isSafeInteger(billedInput) || billedInput <= 0) continue;
    if (time < cutoff) continue;
    if (time > now) {
      nextExpiryAt = Math.min(nextExpiryAt ?? Infinity, time);
      continue;
    }
    const safeRead = Number.isSafeInteger(cacheRead) && cacheRead > 0 ? Math.min(cacheRead, billedInput) : 0;
    cacheReadTokens += safeRead;
    billedInputTokens += billedInput;
    nextExpiryAt = Math.min(nextExpiryAt ?? Infinity, time + windowMs + 1);
  }

  const percent = formatCacheHitPercent(cacheReadTokens, billedInputTokens);
  return {
    cacheReadTokens,
    billedInputTokens,
    percent,
    text: percent === null ? CACHE_WINDOW_EMPTY_TEXT : `${percent}%`,
    nextExpiryAt,
  };
}
