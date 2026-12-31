import { createReadStream } from 'node:fs';
import { mkdir, open, lstat, readFile, readdir, realpath, rename, utimes, unlink } from 'node:fs/promises';
import { pipeline } from 'node:stream/promises';
import { randomUUID } from 'node:crypto';
import { basename, dirname, join } from 'node:path';
import { promisify, isDeepStrictEqual } from 'node:util';
import { constants, createZstdDecompress, zstdCompress, zstdDecompress } from 'node:zlib';
import { createInterface } from 'node:readline';
import { execFile } from 'node:child_process';
import { setTimeout as wait } from 'node:timers/promises';
import { isOfficeProfile } from './profile-policy.js';

const DAY = 86400000;
const ID = /^(?:session-)?[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const expiryId = id => typeof id === 'string' && ID.test(id.replace(/^codex-(?:desktop|handoff)-(?=[0-9a-f]{8}-)/, ''));
const compress = promisify(zstdCompress);
const decompress = promisify(zstdDecompress);
const readOnlyTools = new Set(['read', 'grep', 'ops_read_files', 'ops_inspect_local_file', 'ops_grep']);
const limits = { maxOutputLength: 64 * 1024 * 1024 };
const settings = { params: { [constants.ZSTD_c_checksumFlag]: 1, [constants.ZSTD_c_compressionLevel]: 6 } };

// Read only settlement receipts from the parent, never open a live Session or
// collect the parent log in memory. Queued but undelivered inbox items do not count.
async function receipts(path, signal) {
  const result = new Map();
  const input = createReadStream(path, { signal });
  const stream = createZstdDecompress();
  input.on('error', err => stream.destroy(err));
  const lines = createInterface({ input: input.pipe(stream), crlfDelay: Infinity });
  try {
    for await (const line of lines) {
      if (!line.includes('subagent-settled')) continue;
      const entry = JSON.parse(line);
      const src = entry.data?.source;
      if (entry.type === 'user/message' && src?.kind === 'subagent-settled') {
        result.set(src.senderSessionId, entry.time);
      }
    }
  } finally { lines.close(); input.destroy(); stream.destroy(); }
  return result;
}

// Preserve the complete inherited prefix, descriptor, all prompts and assistant
// messages, write/command results, errors, attachments and explicit path lines.
function brief(text) {
  if (text.length < 2048) return text;
  const paths = text.split(/\r?\n/).filter(line => /[\\/]|(?:^|\s)[^\s.]+\.[a-z0-9]{1,10}\b/i.test(line));
  const shorter = '[DSH 历史清理已收起过期的文件读取或检索内容。需要时请重新读取原文件。]\n' + paths.join('\n');
  return shorter.length < text.length / 2 ? shorter : text;
}

export function inspectChild(lines, header, delivered, now, trim) {
  const calls = new Map(), jobs = new Set(), queues = { 'next-step': [], 'next-turn': [] };
  let turn, end, descriptor = false, final = false, assignment = false, changed = 0;
  const start = header.inheritedEventCount ?? 0;
  if (!Number.isSafeInteger(start) || start < 0 || header.isSeeded !== (start > 0)) return;
  for (let i = start; i < lines.length; i++) {
    const e = JSON.parse(lines[i]), v = e.data;
    if (e.seq !== i || !Number.isSafeInteger(e.time) || e.time > now - 7 * DAY) return;
    switch (e.type) {
      case 'subagent/descriptor':
        if (descriptor) return;
        descriptor = true;
        break;
      case 'subagent/catalog': return;
      case 'agent/inbox/spliced': {
        const list = queues[v.target], count = v.removedCount ?? 0;
        if (!Array.isArray(list) || !Array.isArray(v.inserted) || !Number.isInteger(v.start)
          || !Number.isInteger(count) || count < 0 || v.start < 0 || v.start + count > list.length) return;
        list.splice(v.start, count, ...v.inserted);
        break;
      }
      case 'turn/start':
        if (turn !== undefined) return;
        turn = v.turn; final = false;
        break;
      case 'user/message':
        if (v.source?.kind === 'user' || v.source?.kind === 'agent-message') assignment = true;
        break;
      case 'assistant/message':
        final = v.message?.content?.some(x => x.type === 'text' && x.text?.trim());
        break;
      case 'turn/end':
        if (turn === undefined || turn !== v.turn) return;
        turn = undefined;
        end = v.reason?.kind === 'completed' ? e.time : undefined;
        break;
      case 'job/registered': jobs.add(v.jobId); break;
      case 'job/settled': jobs.delete(v.jobId); break;
      case 'tool/call': calls.set(v.callId, v.name); break;
      case 'tool/result': {
        const msg = v.message, tool = calls.get(msg.toolCallId);
        calls.delete(msg.toolCallId);
        if (!trim || !readOnlyTools.has(tool) || msg.isError !== false) break;
        let altered = false;
        for (const block of msg.content) {
          if (block.type !== 'text' || typeof block.text !== 'string') continue;
          const value = brief(block.text);
          if (value !== block.text) { block.text = value; altered = true; }
        }
        if (altered) { lines[i] = JSON.stringify(e); changed++; }
        break;
      }
    }
  }
  if (!descriptor || !assignment || !final || !end || turn !== undefined || jobs.size || calls.size
    || queues['next-turn'].length || queues['next-step'].length || !Number.isSafeInteger(delivered)
    || end > now - (trim ? 30 : 7) * DAY || delivered < end || delivered > now - (trim ? 30 : 7) * DAY
    || JSON.parse(lines.at(-1)).type !== 'turn/end') return;
  return { changed, end };
}

async function encode(bytes, h, delivered, now, trim, store, signal) {
  const source = await decompress(bytes, limits);
  const split = source.indexOf(10) + 1;
  if (!split || source.at(-1) !== 10) return;
  const head = source.subarray(0, split);
  const meta = JSON.parse(head);
  if (meta.type !== 'session' || meta.version !== 4 || meta.origin !== 'subagent'
    || meta.id !== h.id || meta.parentSession !== h.parentSession || meta.createdAt !== h.createdAt) return;
  const lines = source.toString('utf8', split, source.length - 1).split('\n');
  // v4 stores the cut as an inherited end-seed marker, not a header field.
  if (meta.isSeeded) {
    meta.inheritedEventCount = lines.findLastIndex(line => {
      if (!line.includes('session/end-seed')) return false;
      const item = JSON.parse(line);
      return item.type === 'session/end-seed' && item.data?.inherited === true;
    });
  }
  const info = inspectChild(lines, meta, delivered, now, trim);
  if (!info) return;
  const body = info.changed ? Buffer.from(lines.join('\n') + '\n') : source.subarray(split);
  const first = await compress(head, settings), rest = await compress(body, settings);
  const output = Buffer.concat([first, rest]);
  if (output.length >= bytes.length) return { output: bytes, changed: 0 };
  if (!(await decompress(first, limits)).equals(head) || !(await decompress(rest, limits)).equals(body)) throw Error('roundtrip');
  const before = await store.readZstdPrefix(bytes, signal);
  if (before.tornTruncateTo != null || before.events.length !== lines.length || !isDeepStrictEqual(before.meta, h)
    || before.inheritedEventCount !== (meta.inheritedEventCount ?? 0)) throw Error('native-source');
  const parsed = await store.readZstdPrefix(output, signal);
  if (parsed.tornTruncateTo != null || !isDeepStrictEqual(parsed.meta, h)
    || parsed.events.length !== lines.length || parsed.inheritedEventCount !== (meta.inheritedEventCount ?? 0)) throw Error('native-read');
  return { output, changed: info.changed };
}

const fileName = 'session.v4.jsonl.zstd';
async function checkedPath(root, row) {
  const path = row.location?.path;
  if (!path || row.location.kind !== 'jsonl' || row.formatStatus !== 'current'
    || basename(path) !== fileName || basename(dirname(path)) !== row.header.id
    || dirname(dirname(dirname(path))) !== root || await realpath(path) !== path) return;
  const stat = await lstat(path);
  if (stat.isFile() && stat.nlink === 1 && stat.size === row.sizeBytes) return { path, stat };
}

async function save(file, bytes) {
  const handle = await open(file, 'wx', 0o600);
  try { await handle.writeFile(bytes); await handle.sync(); } finally { await handle.close(); }
}

async function atomicJson(file, data) {
  const temp = file + '.' + randomUUID() + '.tmp';
  await save(temp, JSON.stringify(data, null, 2));
  await rename(temp, file);
}

// Only our own new batch of verified copies can go to the Recycle Bin. If
// Windows refuses, leave the originals in the recovery directory for review.
async function recycle(dir) {
  const script = [
    "$ErrorActionPreference='Stop'",
    'Add-Type -AssemblyName Microsoft.VisualBasic',
    '$dir=$env:DSH_RETENTION_BACKUP',
    "if ((Split-Path -Leaf $dir) -notmatch '^originals-[0-9a-f-]{36}$' -or (Get-Item -LiteralPath $dir).Attributes.HasFlag([IO.FileAttributes]::ReparsePoint)) {throw 'bad backup'}",
    'foreach ($item in Get-ChildItem -Force -LiteralPath $dir) { if ($item.PSIsContainer -or $item.LinkType -or $item.Name -notmatch "^(session-)?[0-9a-f-]{36}[.]jsonl[.]zstd$") {throw "bad content"} }',
    '[Microsoft.VisualBasic.FileIO.FileSystem]::DeleteDirectory($dir,[Microsoft.VisualBasic.FileIO.UIOption]::OnlyErrorDialogs,[Microsoft.VisualBasic.FileIO.RecycleOption]::SendToRecycleBin)',
  ].join('\n');
  await promisify(execFile)(join(process.env.SystemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe'),
    ['-NoProfile', '-NonInteractive', '-Command', script],
    { windowsHide: true, timeout: 60000, env: { ...process.env, DSH_RETENTION_BACKUP: dir } });
}

function protectedNow(get, id, parent) {
  const agents = get('agents'), registry = get('workspaceRegistry');
  return get('sessions').get(id) != null || agents.get(id) != null
    || agents.get(parent)?.status === 'running' || registry.pinnedSessionIds.includes(id)
    || get('jobs').list(id).some(j => ['running', 'stopping'].includes(j.status))
    || !!get('sessionPersistence').tracker?.writers?.has(id);
}

async function publish({ store, row, file, original, output, recovery, guarded, signal }) {
  const h = row.header;
  const lease = await store.acquireLease(h.id, h.cwd, dirname(file.path));
  try {
    const current = await lstat(file.path);
    if (guarded() || current.nlink !== 1 || current.ino !== file.stat.ino || await realpath(file.path) !== file.path
      || current.mtimeMs !== file.stat.mtimeMs || !(await readFile(file.path)).equals(original)) return false;
    const tmp = file.path + '.' + randomUUID() + '.tmp';
    const backup = join(recovery, h.id + '.jsonl.zstd');
    await mkdir(recovery, { recursive: true, mode: 0o700 });
    await save(backup, original);
    if (!(await readFile(backup)).equals(original)) throw Error('backup');
    await save(tmp, output);
    try {
      if (!(await readFile(tmp)).equals(output)) throw Error('staging');
      await utimes(tmp, current.atime, current.mtime);
      signal.throwIfAborted();
      if (guarded()) return false;
      await rename(tmp, file.path);
      store.coldLogMemo?.delete(h.id);
      return true;
    } finally { await unlink(tmp).catch(() => {}); }
  } finally { await lease.release(); }
}

// One scan at a time. Parent IDs come from the native listing and are read only.
// Keep just the file identity and policy stage so the next scan ignores unchanged work.
export async function collect({ get, dir, signal, now = Date.now(), preview = false, trash = recycle, pause = 20 }) {
  const losslessOnly = isOfficeProfile(get('profileContext')?.dir);
  const store = get('sessionPersistence');
  const root = await realpath(store.root);
  const index = join(dir, 'archive.json');
  const previous = await readFile(index, 'utf8').then(JSON.parse, err => {
    if (err.code !== 'ENOENT') throw err;
    return {};
  });
  const rows = await store.list({ signal });
  const protectedIds = new Set(rows.map(r => r.header.parentSession).filter(Boolean));
  const catalog = await get('schedule').catalog();
  if (!Array.isArray(catalog)) throw Error('schedule');
  const schedule = JSON.stringify(catalog);
  const parents = new Map(rows.filter(r => r.header.origin === undefined && r.header.version === 4)
    .map(r => [r.header.id, r]));
  const queue = new Map(), archived = {};
  const recovery = join(dir, 'originals-' + randomUUID());
  const result = { checked: 0, eligible: 0, rewritten: 0, summarized: 0, removedBlocks: 0, savedBytes: 0,
    skipped: 0, errors: 0, oversized: 0, recovery: null };
  for (const row of rows) {
    signal.throwIfAborted();
    const h = row.header;
    if (h.origin !== 'subagent' || h.version !== 4 || !ID.test(h.id) || !ID.test(h.parentSession)
      || !parents.has(h.parentSession) || protectedIds.has(h.id) || h.delegationDepth !== 1) continue;
    result.checked++;
    try {
      const file = await checkedPath(root, row);
      if (!file || file.stat.mtimeMs > now - 7 * DAY || schedule.includes(h.id) || protectedNow(get, h.id, h.parentSession)) continue;
      const trim = !losslessOnly && file.stat.mtimeMs <= now - 30 * DAY;
      const old = previous[h.id];
      if (old && old.size === file.stat.size && old.modified === file.stat.mtimeMs && old.trim === trim
        && old.ino === String(file.stat.ino)) { archived[h.id] = old; continue; }
      if (!queue.has(h.parentSession)) queue.set(h.parentSession, []);
      queue.get(h.parentSession).push({ row, file, trim });
    } catch { result.errors++; }
  }
  for (const [parent, group] of queue) {
    signal.throwIfAborted();
    let proof;
    try {
      const src = await checkedPath(root, parents.get(parent));
      if (!src) { result.skipped += group.length; continue; }
      proof = await receipts(src.path, signal);
    } catch { result.errors++; continue; }
    for (const { row, file, trim } of group) {
      if (pause) await wait(pause, undefined, { signal });
      signal.throwIfAborted();
      const id = row.header.id;
      const guarded = () => protectedNow(get, id, parent);
      try {
        if (!proof.has(id) || guarded()) { result.skipped++; continue; }
        const original = await readFile(file.path);
        const candidate = await encode(original, row.header, proof.get(id), now, trim, store, signal);
        if (!candidate) { result.skipped++; continue; }
        result.eligible++;
        const { output, changed } = candidate;
        if (output !== original) {
          if (!preview && !await publish({ store, row, file, original, output, recovery, guarded, signal })) {
            result.skipped++; continue;
          }
          result.savedBytes += original.length - output.length;
          result.rewritten++;
          if (changed) { result.summarized++; result.removedBlocks += changed; }
        }
        const after = await lstat(file.path);
        archived[id] = { trim, modified: after.mtimeMs, size: after.size, ino: String(after.ino), changed };
      } catch (e) {
        if (e.code === 'ERR_BUFFER_TOO_LARGE') result.oversized++;
        else result.errors++;
      }
    }
  }
  signal.throwIfAborted();
  if (!preview) {
    await atomicJson(index, archived);
    if (result.rewritten) {
      try { await trash(recovery); } catch { result.recovery = basename(recovery); }
    }
  }
  return { ...result, archived: Object.keys(archived).length };
}

// Opt in per local profile only. Never call deleteSession here: its cascade
// includes children whose own activity may be much newer than their parent's.
async function policy(dir) {
  const path = join(dir, 'expiry.json');
  const stat = await lstat(path).catch(e => { if (e.code !== 'ENOENT') throw e; });
  if (!stat) return false;
  if (!stat.isFile() || stat.nlink !== 1 || await realpath(path) !== path) throw Error('expiry path');
  const value = JSON.parse(await readFile(path, 'utf8'));
  if (value?.enabled === false) return false;
  if (value?.enabled === true && value.days === 60 && !('rootDays' in value) && !('childDays' in value)) {
    return { rootDays: 60, childDays: 60 };
  }
  if (value?.enabled === true && !('days' in value) && value.rootDays === 30 && value.childDays === 15) {
    return { rootDays: 30, childDays: 15 };
  }
  throw Error('expiry policy');
}

function isChild(header) {
  return (header.origin === 'subagent' || header.origin === 'side') && !!header.parentSession;
}

// Read all physical frames, including legacy chunk batches. Refuse incomplete
// input, sequence gaps, active turns/jobs or mail that has not been consumed.
export async function expiryProof(path, header, cutoff, signal, version = basename(path) === fileName ? 4 : 0) {
  const decoder = createZstdDecompress();
  let seq = 0, first = true, turn, last = header.createdAt, carry = '', idle = true;
  const jobs = new Set(), inbox = new Map([['next-turn', []], ['next-step', []]]);
  let pending = [], interrupted = [];
  let holds = false, media = false, seed = 0, needsCut = false, paused = false;
  const stamp = n => {
    if (!Number.isSafeInteger(n) || n <= 0) throw Error('time');
    last = Math.max(last, n);
  };
  function accept(line) {
    const e = JSON.parse(line), d = e.data;
    if (first) {
      if (e.type !== 'session' || e.id !== header.id || e.createdAt !== header.createdAt
        || e.version !== version) throw Error('identity');
      seed = e.version === 0 ? e.seedLength ?? 0 : 0;
      needsCut = e.version === 4 && e.isSeeded === true;
      if (!Number.isSafeInteger(seed) || seed < 0) throw Error('seed');
      first = false;
      stamp(e.createdAt);
      return;
    }
    if ((e.seq ?? e.seq0) !== seq || !d || !e.type) throw Error('sequence');
    if (/"(?:attachmentId|imageId|fileAttachmentId)"\s*:/.test(line)) media = true;
    if (e.seq === undefined) {
      if (!['text-chunks','reasoning-chunks','tool-call-chunks'].includes(e.type) || !Array.isArray(d.dt)) throw Error('batch');
      let time = e.time0;
      stamp(time);
      for (const delta of d.dt) {
        if (!Number.isSafeInteger(delta)) throw Error('delta');
        stamp(time += delta);
      }
      seq += 1 + d.dt.length;
      return;
    }
    stamp(e.time);
    // Match the native inbox projection: removal claims messages; the first
    // step admits them. Fork cuts clear claims but retain queued input.
    if (e.type === 'agent/inbox/spliced') {
      const queue = inbox.get(d.target), remove = d.removedCount ?? 0;
      if (!queue || !Number.isSafeInteger(d.start) || d.start < 0 || !Number.isSafeInteger(remove)
        || remove < 0 || d.start + remove > queue.length || !Array.isArray(d.inserted)) throw Error('inbox');
      const removed = queue.splice(d.start, remove, ...d.inserted.map(m => ({ id: m.id, kind: m.source?.kind })));
      if (d.outcome !== 'canceled') pending.push(...removed);
      else {
        const discarded = new Set(removed.map(m => m.id).filter(Boolean));
        for (const m of d.inserted) discarded.delete(m.id);
        pending = pending.filter(m => !discarded.has(m.id));
        interrupted = interrupted.filter(m => !discarded.has(m.id));
      }
    } else if (e.type === 'step/start') pending = [];
    else if (e.type === 'turn/end') {
      interrupted = d.reason?.kind === 'interrupted' ? pending : [];
      pending = [];
    }
    if ((e.type === 'session/end-seed' && d.inherited === true) || seq + 1 === seed) {
      pending = []; interrupted = [];
    }
    if (seq++ < seed) return;
    if (e.type === 'session/end-seed' && d.inherited === true) {
      // A fork may still need a matching turn/end immediately after the cut.
      needsCut = false;
      holds = paused = false; jobs.clear();
      idle = turn === undefined;
    } else if (e.type === 'turn/start') {
      if (turn !== undefined || !Number.isSafeInteger(d.turn)) throw Error('turn');
      turn = d.turn; idle = false;
    } else if (e.type === 'turn/end') {
      if (turn === undefined || turn !== d.turn || !d.reason?.kind) throw Error('end');
      turn = undefined; idle = true;
    } else if (e.type === 'user/message' || e.type === 'command/run') {
      idle = false;
    } else if (e.type === 'command/done' && turn === undefined) {
      idle = true;
    } else if (e.type === 'job/registered') jobs.add(d.jobId);
    else if (e.type === 'job/settled') jobs.delete(d.jobId);
    const change = e.type === 'goal/change' ? d : e.type === 'user/message' && d.source?.kind === 'goal' ? d.source.change : undefined;
    if (change) {
      paused = ['pause', 'edit'].includes(change.operation) && change.goal?.phase === 'paused';
      holds = !(change.operation === 'clear' || (change.operation === 'complete' && change.goal?.phase === 'complete'));
    }
  }
  await pipeline(createReadStream(path), decoder, async stream => {
    stream.setEncoding('utf8');
    for await (const text of stream) {
      const lines = (carry + text).split('\n');
      carry = lines.pop();
      for (const line of lines) accept(line);
    }
  }, { signal });
  if (first || carry || decoder.bytesWritten !== (await lstat(path)).size || seed > seq || needsCut) throw Error('incomplete');
  const messages = [...inbox.values(), pending, interrupted].flat();
  // A previous process cannot still own a turn. Only release historical
  // interruptions after a restart and a second live check under the native
  // lock. Never discard queued human input, unknown sources or active goals.
  const expired = last < cutoff && idle && !holds && !jobs.size && !messages.length;
  const historical = last < cutoff && last < Date.now() - process.uptime() * 1000
    && (!holds || paused) && messages.every(({ kind }) => kind === 'agent-message' || kind === 'tool-jobs');
  return { stale: last < cutoff, expired, historical, media };
}

async function snapshotFiles(root, row) {
  const path = row.location?.path;
  if (row.location?.kind !== 'jsonl' || !path || basename(dirname(path)) !== row.header.id
    || dirname(dirname(dirname(path))) !== root || await realpath(path) !== path) throw Error('location');
  const folder = dirname(path), files = [];
  for (const name of (await readdir(folder)).sort()) {
    if (![fileName, 'session.jsonl.zstd'].includes(name)) throw Error('unexpected file');
    const file = join(folder, name), s = await lstat(file, { bigint: true });
    if (!s.isFile() || s.nlink !== 1n || await realpath(file) !== file) throw Error('link');
    files.push({ file, size: Number(s.size), identity: `${s.dev}:${s.ino}:${s.mtimeNs}:${s.ctimeNs}` });
  }
  if (!files.some(f => f.file === path && f.size === row.sizeBytes)) throw Error('changed');
  return files;
}

async function removeEntry(path, id, createdAt) {
  const s = await lstat(path).catch(e => { if (e.code !== 'ENOENT') throw e; });
  if (!s) return;
  if (!s.isFile() || s.nlink !== 1 || await realpath(path) !== path) throw Error('cache path');
  const raw = await readFile(path, 'utf8'), value = JSON.parse(raw);
  const table = createdAt === undefined ? value : value.tables?.sessions;
  if (createdAt !== undefined && (value.unit?.name !== 'session_projcache' || value.unit.version !== 3 || !table)) throw Error('legacy cache');
  if (!Object.hasOwn(table, id)) return;
  if (createdAt !== undefined && table[id].identity?.createdAt !== createdAt) throw Error('cache identity');
  delete table[id];
  if (await readFile(path, 'utf8') !== raw) throw Error('cache race');
  await atomicJson(path, value);
}

// Older opt-out runs put batches of compressed originals in the Recycle Bin.
// Inspect the shell's original location, then verify the file's own lifecycle.
// Never empty a batch: a sibling can belong to a still-retained session.
async function oldOriginals(dir) {
  const script = [
    "$ErrorActionPreference='Stop'",
    "foreach($item in (New-Object -ComObject Shell.Application).Namespace(10).Items()) {",
    "if($item.IsFolder -and $item.Name -match '^originals-[0-9a-f-]{36}$' -and $item.ExtendedProperty('System.Recycle.DeletedFrom') -eq $env:DSH_RETENTION_DIR){$item.Path}}",
  ].join('\n');
  const { stdout } = await promisify(execFile)(join(process.env.SystemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe'),
    ['-NoProfile', '-NonInteractive', '-Command', script],
    { windowsHide: true, timeout: 60000, env: { ...process.env, DSH_RETENTION_DIR: dir } });
  const folders = stdout.split(/\r?\n/).filter(p => /^[A-Z]:\\\$RECYCLE\.BIN\\S-1-[0-9-]+\\\$R[0-9A-Z]+$/i.test(p));
  for (const f of await readdir(dir)) if (f.startsWith('originals-') && ID.test(f.slice(10))) folders.push(join(dir, f));
  return folders;
}

export async function purgeOriginals(folders, id, createdAt, cutoff, signal) {
  if (!expiryId(id)) throw Error('original identity');
  for (const folder of folders) {
    const path = join(folder, id + '.jsonl.zstd');
    const file = await lstat(path, { bigint: true }).catch(e => { if (e.code !== 'ENOENT') throw e; });
    if (!file) continue;
    if (!file.isFile() || file.nlink !== 1n || (await realpath(path)).toLowerCase() !== path.toLowerCase()) throw Error('original path');
    const proof = await expiryProof(path, { id, createdAt }, cutoff, signal, 4);
    const current = await lstat(path, { bigint: true });
    if (!proof.stale || current.ino !== file.ino || current.ctimeNs !== file.ctimeNs) throw Error('original changed');
    signal.throwIfAborted();
    await unlink(path);
  }
}

async function forget(get, dir, root, id, createdAt, onRemoved) {
  const reg = get('workspaceRegistry'), store = get('sessionPersistence');
  const table = get('sessionProjectionCache').table;
  const record = table.get(id);
  if (record && record.identity?.createdAt !== createdAt) throw Error('projection identity');
  // Cold logs never emit session/disposed. Retire the list row before
  // detaching workspace membership or clearing the archive flag; otherwise
  // the existing sidebar renders that cached summary as a new loose session.
  if (await store.stat(id) || get('sessions').get(id)) throw Error('recreated');
  onRemoved(id);
  const { gone } = await reg.enqueueOperation(() => reg.forgetDeletedSessions([id]));
  if (!gone.includes(id)) throw Error('still present');
  reg.announceDeletion(gone);
  store.drainFlushed();
  if (await store.stat(id) || get('sessions').get(id)) throw Error('recreated');
  await table.delete(id);
  await removeEntry(join(dirname(root), 'storages', 'session_projcache.json'), id, createdAt);
  await removeEntry(join(dir, 'archive.json'), id);
  const search = get('sessionSearch');
  if (search) {
    try { await search.searchSession({ sessionId: id, query: 'expiry', limit: 1 }); throw Error('search entry retained'); }
    catch (e) { if (e.code !== 'SESSION_SEARCH_SESSION_NOT_FOUND') throw e; }
  }
}

export async function expire({ get, dir, signal, now = Date.now(), preview = false, onRemoved = () => {} }) {
  const store = get('sessionPersistence'), reg = get('workspaceRegistry'), limits = await policy(dir);
  if (!limits || !store.reserveDeletion || !reg.enqueueOperation || !reg.forgetDeletedSessions
    || !reg.announceDeletion || !get('sessionProjectionCache')?.table?.delete) throw Error('expiry unavailable');
  const root = await realpath(store.root), rows = await store.list({ signal });
  const report = { ...limits, scanned: rows.length, eligible: 0, deleted: 0, roots: 0, children: 0, historical: 0, held: 0, errors: 0, media: 0 };
  let folders;
  const cleanup = async (id, createdAt, cutoff) => {
    await forget(get, dir, root, id, createdAt, onRemoved);
    if (process.platform === 'win32' && basename(dir) === 'subagent-retention') {
      folders ??= await oldOriginals(dir);
      await purgeOriginals(folders, id, createdAt, cutoff, signal);
    }
  };
  // Keep only the lifecycle key across a crash. Never use a journal entry to
  // remove a log: a surviving or recreated log always needs a fresh proof.
  const journal = join(dir, 'expiry-pending.json');
  const pending = await readFile(journal, 'utf8').then(JSON.parse, e => {
    if (e.code !== 'ENOENT') throw e;
    return {};
  });
  const finish = async id => {
    delete pending[id];
    if (Object.keys(pending).length) await atomicJson(journal, pending);
    else await unlink(journal);
  };
  if (!preview) for (const [id, item] of Object.entries(pending)) {
    signal.throwIfAborted();
    const { createdAt, cutoff } = typeof item === 'number' ? { createdAt: item, cutoff: now - 60 * DAY } : item;
    if (!expiryId(id) || !Number.isSafeInteger(createdAt) || !Number.isSafeInteger(cutoff)
      || cutoff > now - 15 * DAY || createdAt >= cutoff) throw Error('journal identity');
    try {
      if (!await store.stat(id) && !get('sessions').get(id)) await cleanup(id, createdAt, cutoff);
      await finish(id);
    } catch (err) {
      signal.throwIfAborted();
      report.errors++;
      report.code = err.code ?? err.name;
    }
  }
  const counts = new Map();
  for (const { header: h } of rows) counts.set(h.id, 1 + (counts.get(h.id) ?? 0));
  for (const row of rows) {
    signal.throwIfAborted();
    const { id, createdAt } = row.header;
    const child = isChild(row.header), cutoff = now - (child ? limits.childDays : limits.rootDays) * DAY;
    if (!expiryId(id) || !Number.isSafeInteger(createdAt) || createdAt >= cutoff || counts.get(id) !== 1) continue;
    const busy = () => get('sessions').get(id) != null || get('agents').get(id) != null
      || get('jobs').list(id).some(j => ['running', 'stopping'].includes(j.status));
    try {
      if (busy() || store.tracker?.writers?.has(id)) { report.held++; continue; }
      const files = await snapshotFiles(root, row);
      const proofs = [];
      for (const { file } of files) proofs.push(await expiryProof(file, row.header, cutoff, signal));
      if (!proofs.every(p => p.stale)) continue;
      const proof = proofs[files.findIndex(f => f.file === row.location.path)];
      if (!proof.expired && !(limits.rootDays === 30 && proof.historical)) { report.held++; continue; }
      const reservation = await store.reserveDeletion(id, { signal });
      try {
        const current = await store.stat(id, { signal }), tasks = await get('schedule').catalog();
        if (current?.header.createdAt !== createdAt || isChild(current.header) !== child || !Array.isArray(tasks)
          || tasks.some(t => !t.target || (t.target.sessionId === id && (t.status !== 'ended' || t.executionActive)))
          || !isDeepStrictEqual(files, await snapshotFiles(root, current)) || !isDeepStrictEqual(limits, await policy(dir)) || busy()) {
          report.held++; continue;
        }
        signal.throwIfAborted();
        report.eligible++;
        if (proofs.some(p => p.media)) report.media++;
        if (preview) continue;
        pending[id] = { createdAt, cutoff };
        await atomicJson(journal, pending);
        signal.throwIfAborted();
        if (busy() || !isDeepStrictEqual(files, await snapshotFiles(root, current))) { report.held++; await finish(id); continue; }
        await reservation.delete();
        report.deleted++;
        if (!proof.expired) report.historical++;
        report[child ? 'children' : 'roots']++;
        await cleanup(id, createdAt, cutoff);
        await finish(id);
      } finally { await reservation.release(); }
    } catch (err) {
      signal.throwIfAborted();
      report.errors++;
      report.code = err.code ?? err.name;
    }
  }
  return report;
}

export function registerRetention(ctx) {
  ctx.inject(['profileContext', 'sessionPersistence', 'sessions', 'agents', 'workspaceRegistry', 'schedule', 'jobs'], scope => {
    const get = name => scope.get(name);
    const store = get('sessionPersistence');
    if (process.platform !== 'win32' || store?.constructor?.name !== 'JsonlSessionPersistence'
      || store.compression !== 'zstd' || store.generationFormat?.currentVersion !== 4
      || typeof store.acquireLease !== 'function' || typeof store.readZstdPrefix !== 'function') return;
    const dir = join(get('profileContext').dir, 'plugin-data', 'harness-enhanced', 'subagent-retention');
    scope.effect(() => {
      const controller = new AbortController();
      let timer;
      const run = async () => {
        const started = Date.now();
        try {
          await mkdir(dir, { recursive: true, mode: 0o700 });
          const report = { pid: process.pid, started };
          const write = data => atomicJson(join(dir, 'status.json'), { ...report, ...data });
          await write({ state: 'running' });
          try {
            const maintain = await policy(dir) ? expire : collect;
            const summary = await maintain({ get, dir, signal: controller.signal,
              onRemoved: id => scope.emit('api-session/removed', id) });
            await write({ state: 'complete', completed: Date.now(), ...summary });
          } catch (err) {
            await write({ state: controller.signal.aborted ? 'stopped' : 'failed', code: err.code ?? err.name });
          }
        } catch { scope.logger.warn('Subagent archive status unavailable'); }
        if (!controller.signal.aborted) timer = setTimeout(run, DAY);
      };
      timer = setTimeout(run, 30000);
      return () => { controller.abort(); clearTimeout(timer); };
    }, 'harness-enhanced: archive completed local subagents');
  });
}
