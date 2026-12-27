// Stage locally, compare to the source allowlist, then publish locally without clobbering.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants, copyFileSync, existsSync, globSync, lstatSync, mkdirSync, mkdtempSync,
  readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, sep } from 'node:path';
import { list } from 'tar';

const component = process.argv[2] ?? '.';
assert.ok(['.', 'compaction'].includes(component) && process.argv.length <= 3, 'Usage: node pack-verified.mjs [compaction]');
const cwd = join(import.meta.dirname, component);
const manifest = JSON.parse(readFileSync(join(cwd, 'package.json'), 'utf8'));
assert.match(manifest.version, /^\d+\.\d+\.\d+$/);
assert.equal(manifest.name, `@local/dsh-harness-${component === '.' ? 'enhanced' : 'compaction'}`);
const name = `${manifest.name.slice(1).replace('/', '-')}-${manifest.version}.tgz`;
const dir = join(import.meta.dirname, '.local-install', `v${manifest.version}`, 'release');
const archive = join(dir, name);
const expected = new Set(['package.json']);
for (const pattern of manifest.files) {
  const files = globSync(pattern, { cwd });
  assert.ok(files.length, `Empty package pattern: ${pattern}`);
  for (const file of files) {
    assert.ok(lstatSync(join(cwd, file)).isFile(), `Not a regular file: ${file}`);
    expected.add(file.split(sep).join('/'));
  }
}
mkdirSync(dir, {recursive:true});
const stage = mkdtempSync(join(dir, 'verify-'));
try {
  const pnpm = process.platform === 'win32' ? 'pnpm.exe' : 'pnpm';
  execFileSync(pnpm, ['pack', '--pack-destination', stage], {cwd, windowsHide:true, stdio:['ignore','ignore','inherit']});
  const file = join(stage, name);
  const contents = new Map();
  await list({file, strict:true, onReadEntry(entry) {
    const chunks = [];
    entry.on('data', b => chunks.push(b));
    entry.on('end', () => contents.set(entry.path, {type:entry.type, bytes:Buffer.concat(chunks), duplicate:contents.has(entry.path)}));
  }});
  assert.equal(contents.size, expected.size, 'Unexpected archive file count');
  for (const path of expected) {
    const entry = contents.get(`package/${path}`);
    assert.ok(entry?.type === 'File' && !entry.duplicate, `Missing, duplicate or non-file entry: ${path}`);
    if (path === 'package.json') assert.deepEqual(JSON.parse(entry.bytes), manifest);
    else assert.ok(entry.bytes.equals(readFileSync(join(cwd,path))), `Source mismatch: ${path}`);
  }
  const bytes = readFileSync(file);
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const sum = `${sha256}  ${name}\n`;
  const reuse = existsSync(archive);
  const hasSum = existsSync(`${archive}.sha256`);
  if (reuse) assert.ok(readFileSync(archive).equals(bytes), 'Different archive already exists; check version');
  if (hasSum) assert.equal(readFileSync(`${archive}.sha256`, 'utf8').trim(), sum.trim());
  if (!reuse) copyFileSync(file, archive, constants.COPYFILE_EXCL);
  if (!hasSum) writeFileSync(`${archive}.sha256`, sum, {flag:'wx'});
  console.log(JSON.stringify({ archive, files:contents.size, bytes:bytes.length, sha256, reuse }));
} finally {
  // stage is exclusively the directory this invocation minted under dir.
  if (stage.startsWith(join(dir, 'verify-'))) rmSync(stage, { recursive:true, force:true });
}
