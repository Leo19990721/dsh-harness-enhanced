import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, open, readFile, readdir, realpath, unlink } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, posix, resolve, sep } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { createGunzip } from 'node:zlib';
import semver from 'semver';
import { list as listTar } from 'tar';

const PACKAGE_NAME = /^(?:@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9][a-z0-9._~-]*$/;
const MANAGED_COPY = /^[a-f\d]{8}-[a-f\d]{4}-4[a-f\d]{3}-[89ab][a-f\d]{3}-[a-f\d]{12}\.tgz(?:\.tmp)?$/;
const MAX_MANIFEST = 1024 * 1024;
const MAX_ARCHIVE = 512 * 1024 * 1024;
const MANIFEST = 'package/package.json';
const isWindows = process.platform === 'win32';
const pathKey = path => isWindows ? path.toLowerCase() : path;
const run = promisify(execFile);

async function secureWindowsDirectory(directory, signal) {
  const system32 = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32');
  const options = { windowsHide: true, signal, timeout: 10_000, maxBuffer: 64 * 1024 };
  // Node modes do not set Windows ACLs. Install the owner-only DACL in one
  // operation before staging bytes; do not temporarily restore inherited access.
  const protect = `
    $ErrorActionPreference = 'Stop'
    $dir = Get-Item -LiteralPath $env:DSH_UPGRADE_ARCHIVES
    if ($dir.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Archive directory is a reparse point' }
    $owner = [Security.Principal.WindowsIdentity]::GetCurrent().User
    $acl = New-Object Security.AccessControl.DirectorySecurity
    $acl.SetAccessRuleProtection($true, $false)
    $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($owner, 'FullControl', 'ContainerInherit,ObjectInherit', 'None', 'Allow'))
    $dir.SetAccessControl($acl)
  `;
  await run(join(system32, 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
    ['-NoProfile', '-NonInteractive', '-Command', protect], {
      ...options, env: { SystemRoot: dirname(system32), DSH_UPGRADE_ARCHIVES: directory },
    });
}

async function localDirectory(path) {
  const entry = await lstat(path);
  if (!entry.isDirectory() || pathKey(await realpath(path)) !== pathKey(path)) throw new Error('Unsafe profile data directory');
  return entry;
}

async function profileDirectory(path, create) {
  let entry;
  try { entry = await localDirectory(path); }
  catch (error) {
    if (!create || error.code !== 'ENOENT') throw error;
    // Check the first existing ancestor before recursive mkdir can follow it.
    let parent = dirname(path);
    for (;;) {
      try { await localDirectory(parent); break; }
      catch (cause) { if (cause.code !== 'ENOENT' || dirname(parent) === parent) throw cause; }
      parent = dirname(parent);
    }
    await mkdir(path, { recursive: true, mode: 0o700 });
    entry = await localDirectory(path);
  }
  if (!isWindows && (entry.uid !== process.getuid() || (entry.mode & 0o077) !== 0)) throw new Error('Profile data directory must be owner-only');
}

export async function prepareUpgradeDirectory(directory, signal) {
  await profileDirectory(directory, true);
  if (isWindows) await secureWindowsDirectory(directory, signal);
  signal.throwIfAborted();
}

function sameFile(a, b) {
  return a.isFile() && b.isFile() && a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.nlink === b.nlink
    && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
}

// lstat rejects links before open; fstat plus the path witness rejects a
// replacement at open. All consuming reads then use that same descriptor.
async function withLocalFile(path, signal, consume, manifest = false) {
  const options = { bigint: true };
  signal.throwIfAborted();
  const before = await lstat(path, options);
  if (!before.isFile() || (!manifest && before.nlink !== 1n) || before.size === 0n || before.size > BigInt(manifest ? MAX_MANIFEST : MAX_ARCHIVE)
    || pathKey(await realpath(path)) !== pathKey(path)) throw new Error('Expected a regular local bundle file without symbolic links');
  const fd = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const opened = await fd.stat(options);
    if (!sameFile(before, opened) || !sameFile(opened, await lstat(path, options))) throw new Error('archive_changed');
    const result = await consume(fd, Number(opened.size));
    if (!sameFile(opened, await fd.stat(options)) || !sameFile(opened, await lstat(path, options))
      || pathKey(await realpath(path)) !== pathKey(path)) throw new Error('archive_changed');
    return result;
  } finally { await fd.close(); }
}

const withArchive = (path, signal, consume) => withLocalFile(path, signal, consume);

async function* archiveBytes(fd, size) {
  // Positional reads avoid auto-close and keep the original fd for final fstat.
  for (let offset = 0; offset < size;) {
    const buffer = Buffer.allocUnsafe(Math.min(128 * 1024, size - offset));
    const { bytesRead } = await fd.read(buffer, 0, buffer.length, offset);
    if (!bytesRead) break;
    offset += bytesRead;
    yield buffer.subarray(0, bytesRead);
  }
}

function meter(limit, hash) {
  let bytes = 0;
  const stream = new Transform({ transform(chunk, _encoding, done) {
    bytes += chunk.length;
    if (bytes > limit) return done(new Error(hash ? 'archive_changed' : 'Bundle expands beyond 512 MiB'));
    hash?.update(chunk);
    done(null, chunk);
  } });
  return { stream, bytes: () => bytes };
}

export async function inspectUpgradeArchive(raw, signal) {
  if (typeof raw !== 'string' || !isAbsolute(raw) || !/\.tgz$/i.test(raw)
      || (isWindows && (!/^[a-z]:[\\/]/i.test(raw) || raw.slice(2).includes(':')))) {
    throw new Error('Expected an absolute local .tgz path');
  }
  const path = resolve(raw);
  try {
    return await withArchive(path, signal, async (fd, size) => {
      const hash = createHash('sha256');
      const input = meter(size, hash);
      const files = new Map(), chunks = [];
      const parser = listTar({ strict: true, onReadEntry(entry) {
        if (entry.path.includes('\\')) return;
        const archivePath = posix.normalize(entry.path).replace(/\/$/, '');
        const regular = (entry.type === 'File' || entry.type === 'OldFile') && !files.has(archivePath);
        files.set(archivePath, regular);
        if (archivePath === MANIFEST && regular && entry.size <= MAX_MANIFEST) entry.on('data', chunk => chunks.push(chunk));
      } });
      let ended = false;
      parser.on('eof', () => { ended = true; });
      await pipeline(Readable.from(archiveBytes(fd, size)), input.stream, createGunzip(), meter(MAX_ARCHIVE).stream, parser, { signal });
      if (!ended) throw new Error('Missing tar end marker');
      if (input.bytes() !== size) throw new Error('archive_changed');
      if (!files.get(MANIFEST) || !chunks.length) throw new Error('Expected exactly one small package/package.json');
      const { name, version, dsh } = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      if (typeof name !== 'string' || name.length > 214 || !PACKAGE_NAME.test(name)) throw new Error('Invalid npm package name');
      if (typeof version !== 'string' || !semver.valid(version)) throw new Error('Invalid npm package version');
      const patch = dsh?.bundle?.patch;
      const patches = typeof patch === 'string' ? [patch] : patch;
      if (!Array.isArray(patches) || !patches.every(file => {
        if (typeof file !== 'string' || !file.trim() || /[\\:\0]/.test(file) || posix.isAbsolute(file)) return false;
        const target = posix.normalize(file);
        return target !== '..' && !target.startsWith('../') && files.get(`package/${target}`);
      })) throw new Error('Invalid dsh.bundle.patch or patch file absent from the archive');
      return { name, version, path, size, sha256: hash.digest('hex') };
    });
  } catch (error) {
    signal.throwIfAborted();
    // JSON parse errors can quote arbitrary package contents.
    throw new Error(`Invalid bundle ${JSON.stringify(path)}: ${error instanceof SyntaxError ? 'invalid package.json' : error.message}`);
  }
}

export async function stageUpgradeArchive(item, destination, signal) {
  let created = false;
  try {
    await profileDirectory(dirname(destination), false);
    await withArchive(item.path, signal, async (source, size) => {
      if (item.size !== undefined && item.size !== size) throw new Error('archive_changed');
      const output = await open(destination, 'wx', 0o600);
      created = true;
      try {
        const hash = createHash('sha256');
        let bytes = 0;
        for await (const chunk of archiveBytes(source, size)) {
          signal.throwIfAborted();
          bytes += chunk.length;
          hash.update(chunk);
          for (let start = 0; start < chunk.length;) {
            const { bytesWritten } = await output.write(chunk, start, chunk.length - start);
            if (!bytesWritten) throw new Error('Could not write the private archive');
            start += bytesWritten;
          }
        }
        if (bytes !== size || hash.digest('hex') !== item.sha256) throw new Error('archive_changed');
        await output.sync();
      } finally { await output.close(); }
    });
    return null;
  } catch (error) {
    if (created) await unlink(destination);
    signal.throwIfAborted();
    return error.code === 'ENOENT' ? 'archive_missing' : error.message === 'archive_changed' ? 'archive_changed' : 'archive_unreadable';
  }
}

function fileDependency(value, profileDir) {
  if (typeof value !== 'string' || !value.startsWith('file:')) return;
  const location = value.startsWith('file://') ? fileURLToPath(value)
    : resolve(profileDir, value.slice(5).replace(/^~(?=$|[\\/])/, () => homedir()));
  return pathKey(location);
}

function referencedArchives(manifest, profileDir) {
  const paths = new Set();
  const values = [manifest];
  while (values.length) {
    const value = values.pop();
    if (value && typeof value === 'object') values.push(...Object.values(value));
    const location = fileDependency(value, profileDir);
    if (location) paths.add(location);
  }
  return paths;
}

// Check only declared dependencies under this profile. Do not resolve from
// the live module cache (it can retain the old pathname), import code, or
// open a path supplied by the diagnostic. Ambiguity leaves a warning only.
export async function hoistedDependency(profileDir, { name, entry, line }, version, signal) {
  if (!PACKAGE_NAME.test(name)) return false;
  const modules = join(profileDir, 'node_modules');
  const consumer = join(modules, name);
  const prefix = `${entry} (${name}): failed to import: Error: ENOENT: no such file or directory, open '`;
  if (!line.startsWith(prefix + join(consumer, 'node_modules') + sep)) return false;
  const manifest = async module => {
    let dir = modules;
    for (const component of module.split('/')) {
      dir = join(dir, component);
      await localDirectory(dir);
    }
    return withLocalFile(join(dir, 'package.json'), signal, async fd => JSON.parse(await fd.readFile('utf8')), true);
  };
  try {
    await localDirectory(modules);
    const pkg = await manifest(name);
    if (pkg.name !== name || pkg.version !== version) return false;
    for (const [dependency, range] of Object.entries(pkg.dependencies ?? {})) {
      if (!PACKAGE_NAME.test(dependency) || typeof range !== 'string') continue;
      const nested = join(consumer, 'node_modules', dependency);
      if (!line.startsWith(prefix + nested + sep)) continue;
      const shared = join(modules, dependency);
      const dep = await manifest(dependency);
      if (dep.name !== dependency || dep.exports !== undefined || !semver.satisfies(dep.version, range)) continue;
      const main = dep.main ?? 'index.js';
      if (typeof main !== 'string' || !/^(?:\.\/)?(?:[\w-]+\/)*[\w.-]+\.[cm]?js$/u.test(main)
          || line !== `${prefix}${join(nested, main)}'`) continue;
      let dir = shared;
      for (const component of main.split('/').slice(0, -1)) await localDirectory(dir = join(dir, component));
      if (!(await lstat(join(shared, main))).isFile()) continue;
      let parent = consumer;
      for (const component of ['node_modules', ...dependency.split('/')]) {
        parent = join(parent, component);
        try { await lstat(parent); } catch (error) { return error.code === 'ENOENT'; }
        await localDirectory(parent);
      }
    }
  } catch { /* Missing, unreadable or replaced files do not authorize a restart. */ }
  return false;
}

// A pnpm tree can outlive the process that owned the native profile lock.
// Use the native manager's run witness conservatively; never kill or unlink it.
async function recordedRunPending(profileDir) {
  let record;
  try { record = await readFile(join(profileDir, '.plugin-manager', 'run.json'), 'utf8'); }
  catch (error) { if (error.code === 'ENOENT') return false; throw error; }
  let run;
  try { run = JSON.parse(record); } catch { return true; }
  if (!Number.isSafeInteger(run?.pid) || run.pid < 1 || run.pid > 0x7fffffff || typeof run.grouped !== 'boolean') return true;
  try { process.kill(!isWindows && run.grouped ? -run.pid : run.pid, 0); return true; }
  catch (error) { if (error.code === 'ESRCH') return false; if (error.code === 'EPERM') return true; throw error; }
}

export function readInstallWitness(profileDir, item, spec, withFileLock, signal) {
  const filename = join(profileDir, 'package.json');
  return withFileLock(filename, async () => {
    if (await recordedRunPending(profileDir)) return { pending: true };
    let manifest;
    try { manifest = JSON.parse(await readFile(filename, 'utf8')); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    return { stagedDependency: fileDependency(manifest?.dependencies?.[item.name], profileDir) === pathKey(spec) };
  }, { signal });
}

export async function cleanUpgradeArchives(profileDir, directory, withFileLock, signal) {
  let names;
  try {
    await profileDirectory(directory, false);
    names = (await readdir(directory, { withFileTypes: true })).filter(row => row.isFile() && MANAGED_COPY.test(row.name));
  } catch (error) { if (error.code === 'ENOENT') return; throw error; }
  if (!names.length) return;
  const filename = join(profileDir, 'package.json');
  // Same writer lock as the native manager; package.json, not ChangeResult.changed,
  // is the authority. If we cannot read it, keep the archives intact.
  await withFileLock(filename, async () => {
    if (await recordedRunPending(profileDir)) return;
    const refs = referencedArchives(JSON.parse(await readFile(filename, 'utf8')), profileDir);
    for (const { name } of names) {
      const candidate = join(directory, name);
      if (!refs.has(pathKey(candidate))) await unlink(candidate);
    }
  }, { signal });
}

export function upgradeLedger(filename, withFileLock, writeFileAtomic, shared) {
  function serialized(action) {
    // Windows may reject a rename while the previous file is still open here.
    const task = (shared.ledgerIo ?? Promise.resolve()).then(action);
    shared.ledgerIo = task.then(() => {}, () => {});
    return task;
  }
  async function read() {
    try {
      await profileDirectory(dirname(filename), false);
      const value = JSON.parse(await readFile(filename, 'utf8'));
      if (value.version !== 1) throw new Error('Unsupported safe idle upgrade ledger');
      return value;
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      return { version: 1, latestId: null, batches: {} };
    }
  }
  async function change(update, signal) {
    await (shared.ledgerProtection ??= prepareUpgradeDirectory(dirname(filename), signal).catch(error => {
      delete shared.ledgerProtection;
      throw error;
    }));
    return serialized(() => withFileLock(filename, async () => {
      const ledger = await read();
      const save = () => writeFileAtomic(filename, `${JSON.stringify(ledger)}\n`, { mode: 0o600, dirMode: 0o700 });
      return update(ledger, save);
    }, { signal }));
  }
  return { read: () => serialized(read), change };
}
