// node tests/office-content.mjs <path to office ZIP>
// Inspect the sealed ZIP and *all* nested archive members, not just the installed plugins.
// Never execute a media file, unpack into a profile, or print matched data.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, mkdtemp, rm, readdir } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { resolve, basename, join } from 'node:path';
import { list } from 'tar';

const zip = resolve(process.argv[2]);
const asset = basename(zip);
const sha = data => createHash('sha256').update(data).digest('hex');
const digest = sha(await readFile(zip));
assert.match(asset, /^dsh-office-\d+\.\d+\.\d+-r\d+\.zip$/);
assert.equal((await readFile(zip + '.sha256', 'utf8')).trim(), `${digest}  ${asset}`);
const manifest = await readFile(zip.replace(/\.zip$/, '.json'), 'utf8');
const { tag, asset: expected, plugins, capabilities } = JSON.parse(manifest);
assert.equal(expected, asset);
assert.equal(`dsh-${tag}.zip`, asset);
assert.deepEqual(capabilities, JSON.parse(await readFile(new URL('../docs/office-capabilities.json', import.meta.url),'utf8')));
assert.ok(plugins.length);
assert.equal(new Set(plugins.map(p => p.name)).size, plugins.length);
assert.equal(new Set(plugins.map(p => p.asset)).size, plugins.length);
const versions = rows => rows.map(({name,version})=>`${name}@${version}`).sort();
assert.deepEqual(versions(plugins),versions(capabilities.plugins));
const checkName = name => {
  assert.ok(!/(^\/|:|\\|(?:^|\/)\.\.(?:\/|$)|(?:^|\/)(?:\.git|\.dsh|\.npmrc|\.env|cookies|credentials)(?:\.|\/|$)|\.(?:pem|key|pfx|sqlite|bak|log|jsonl)$)/i.test(name), `review path: ${name}`);
};
const check = (name, bytes) => {
  checkName(name);
  if (name.endsWith('.wasm')) return;
  const text = bytes.toString('utf8');
  for (const [label, pattern] of [
    ['removed preset', /preset-writing|writing-(?:policy|host)\.js|写作模式|你是一名中文写作助手|WRITING_PERSONA|WritingController/],
    ['site-specific policy', /mcp__leo-env__|['"]leo-env['"]|dazhiruoyun|\bEPAI\b|knowledge:\s*['"]?resident\b/i],
    ['private material', /-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----|(?:gh[pousr]_|github_pat_|sk-proj-|AIza)[\w-]{24,}/],
  ]) assert.ok(!pattern.test(text), `${name}: review ${label}`);
};
const unpacked = await mkdtemp(join(tmpdir(), 'office-contents-'));
try {
  const tar = process.platform === 'win32' ? join(process.env.SystemRoot, 'System32/tar.exe') : 'bsdtar';
  const run = args => execFileSync(tar, args, {windowsHide:true,encoding:'utf8'});
  const paths = run(['-tf', zip]).trim().split(/\r?\n/).map(name => name.replaceAll('\\','/'));
  for (const name of paths) checkName(name);
  assert.equal(new Set(paths.map(p => p.toLowerCase())).size, paths.length);
  const contents = run(['-tvf',zip]).trim().split(/\r?\n/);
  assert.ok(contents.length === paths.length && contents.every(line => /^[-d]/.test(line)), 'Unexpected entry type');
  run(['-xf', zip, '-C', unpacked]);
  assert.equal(await readFile(join(unpacked,'office-manifest.json'),'utf8'), manifest);
  assert.deepEqual(JSON.parse(await readFile(join(unpacked,'office-capabilities.json'),'utf8')), capabilities);
  const installer = await readFile(join(unpacked,'install-plugins.ps1'),'utf8');
  assert.ok(installer.includes(`$officeKitLock = '${sha(manifest).toUpperCase()}'`));
  assert.ok(!/ds-harness-remote|dsh-remote-enhanced|['"]full['"]/i.test(installer), 'personal profile in Office installer');
  const current = new Map(plugins.map(p => [p.asset, p.sha256]));
  let recovery = 0, members = 0;
  for (const file of paths.filter(p => !p.endsWith('/'))) {
    const path = join(unpacked, file), bytes = await readFile(path);
    if (file.endsWith('.ps1')) assert.equal(bytes.subarray(0,3).toString('hex'),'efbbbf',file);
    if (!file.endsWith('.tgz')) { check(file,bytes); continue; }
    const name = basename(file);
    assert.match(file,/^(bundles|recovery)\/[\w.-]+\.tgz$/);
    if (file.startsWith('bundles/')) {
      assert.equal(sha(bytes),current.get(name),name);
      current.delete(name);
    } else {
      assert.doesNotMatch(file,/dsh-(?:(?:subscriptions|toolbox)-enhanced|windows-mcp)/);
      assert.ok(installer.includes(`'${name}' = @(${bytes.length}, '${sha(bytes)}')`),name);
      recovery++;
    }
    const names = new Set(), files = [];
    await list({file:path,strict:true,onReadEntry(entry) {
      checkName(entry.path);
      assert.ok(entry.path.startsWith('package/') && ['File','Directory'].includes(entry.type));
      if (entry.type !== 'File') return;
      assert.ok(!names.has(entry.path.toLowerCase()));
      names.add(entry.path.toLowerCase());
      const chunks = [];
      entry.on('data', data => chunks.push(data));
      entry.on('end', () => files.push([entry.path, Buffer.concat(chunks)]));
    }});
    assert.ok(names.has('package/package.json') && names.size === files.length);
    if (file.startsWith('bundles/')) {
      const pkg = JSON.parse(files.find(([part])=>part==='package/package.json')[1]);
      const pin = plugins.find(p=>p.asset===name);
      assert.deepEqual([pkg.name,pkg.version],[pin.name,pin.version]);
      assert.ok(installer.includes(`Asset = '${name}'`) && installer.includes(`ExpectedHash = '${pin.sha256}'`));
    }
    for (const [part, data] of files) {
      check(`${file}/${part}`,data);
      if (file.startsWith('bundles/dsh-windows-mcp-') && part.endsWith('.js')) {
        assert.ok(!/integrateFeaturedPlugins|dshFeaturedHostModule|dsh-featured/.test(data.toString('utf8')), `Unexpected promotion: ${part}`);
      }
    }
    members += files.length;
  }
  assert.equal(current.size,0);
  assert.ok(recovery > 0);
  assert.deepEqual((await readdir(unpacked,{recursive:true,withFileTypes:true})).filter(p=>p.isFile()).length, paths.filter(p=>!p.endsWith('/')).length);
  console.log({tag, digest, zipEntries:paths.length, plugins:plugins.length, recovery, members});
} finally {
  assert.match(basename(unpacked), /^office-contents-\w+$/);
  await rm(unpacked,{recursive:true,force:true});
}
