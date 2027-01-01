// node tests/office-parity.mjs <extracted, trusted Office release>
// Verify the outer ZIP independently first: this executes code from the archives.
// Only the packaged policy writer may run, against a throwaway profile. No installer, user data or network.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { extract } from 'tar';

const tests = import.meta.dirname;
const base = resolve(tests, '../.local-install/office-policy-test');
const { DSH_NODE_EXECUTABLE: electron, DSH_INSTALL_DIR: cli, SystemRoot, PATH } = process.env;
assert.ok(electron && cli, 'Run from Windows Desktop with DSH_NODE_EXECUTABLE and DSH_INSTALL_DIR');
assert.equal(process.argv.length, 3, 'Usage: node tests/office-parity.mjs <trusted extracted kit>');
const kit = resolve(process.argv[2]);
const files = (await readdir(join(kit, 'bundles'))).filter(f => f.endsWith('.tgz'));
const main = '@local/dsh-harness-enhanced', backend = '@local/dsh-harness-compaction';
const json = async file => JSON.parse(await readFile(file, 'utf8'));
const catalog = await json(join(tests,'../docs/office-capabilities.json'));
assert.deepEqual(await json(join(kit,'office-capabilities.json')),catalog);
const required = catalog.plugins.map(p=>p.name);
assert.equal(new Set(required).size,required.length);
const manifest = await json(join(kit, 'office-manifest.json')).catch(error => {
  if (error.code !== 'ENOENT') throw error;
  const missing = files.some(file => file.startsWith('local-dsh-harness-compaction-')) ? '' : `; missing ${backend}`;
  throw Error(`Missing office-manifest.json${missing}`);
});
const { plugins } = manifest;
assert.deepEqual(manifest.capabilities,catalog);
assert.deepEqual(plugins.map(p => p.name).sort(), required.sort(), 'Office capability set differs from the common bundles');
assert.deepEqual(plugins.map(p => p.asset).sort(), files.sort(), 'The manifest must cover exactly the shipped archives');
console.log(`${manifest.tag}: ${plugins.map(p => `${p.name}@${p.version}`).join(', ')}`);

await mkdir(base, { recursive: true });
const root = await mkdtemp(join(base, 'run-'));
const app = join(root, 'main');
const env = { ELECTRON_RUN_AS_NODE: '1', GIT_CONFIG_COUNT: '0', SystemRoot, PATH, TEMP: root, TMP: root, HOME: root,
  USERPROFILE: root, LOCALAPPDATA: root, APPDATA: root, ProgramData: join(root, 'program-data'), DSH_HOME: join(root, 'home') };
function run(script, arg, names = [], environment = env) {
  const filter = names.length ? ['--test-reporter=tap', `--test-name-pattern=^(${names.join('|')})`] : [];
  const p = spawnSync(electron, [...filter, script, arg], { cwd: root, env: environment, windowsHide: true, timeout: 60000, encoding: 'utf8' });
  if (p.error) throw p.error;
  if (p.status !== 0) throw Error(`${script}: ${p.stderr}\n${p.stdout}`);
  if (!names.length) return process.stdout.write(p.stdout);
  // A renamed, skipped or silently filtered case is not a passing check.
  const ok = p.stdout.split(/\r?\n/).filter(line => /^ok \d+ - /.test(line) && !/# (SKIP|TODO)/.test(line));
  for (const name of names) assert.ok(ok.some(line => line.split(' - ')[1].startsWith(name)), `Missing result: ${name}`);
  console.log(ok.join('\n'));
}

try {
  await copyFile(join(kit,'office-capabilities.json'),join(root,'office-capabilities.json'));
  for (const { name, asset, version, sha256 } of plugins) {
    const file = join(kit, 'bundles', asset);
    assert.equal(createHash('sha256').update(await readFile(file)).digest('hex'), sha256, `Bad digest: ${asset}`);
    const cwd = name === main ? app : name === backend ? join(app, 'compaction') : join(root, name);
    await mkdir(cwd, { recursive: true });
    await extract({ file, cwd, strip: 1, strict: true, filter: (path, entry) =>
      path.startsWith('package/') && ['File', 'Directory'].includes(entry.type) });
    const pkg = await json(join(cwd, 'package.json'));
    assert.deepEqual([pkg.name, pkg.version], [name, version], asset);
  }
  const failures = [];
  function check(label, fn) {
    try { fn(); } catch (error) { failures.push(`${label}: ${error.message}`); }
  }
  check('host & client', () => run(join(tests, 'fixtures/office-parity-host.mjs'), cli));

  // Copy only test drivers, not implementation files. Their relative imports,
  // new URL() references and preset paths now resolve inside the actual release.
  const modelFile = join(app, 'docs/office-models.json');
  const shippedModels = await json(modelFile).catch(error => { if (error.code !== 'ENOENT') throw error; });
  if (shippedModels) assert.deepEqual(shippedModels, await json(join(kit, 'office-models.json')), 'Different managed model templates');
  else { // Exercise all original cases on older releases, but fail the policy checks below.
    await mkdir(dirname(modelFile), { recursive: true });
    await copyFile(join(kit, 'office-models.json'), modelFile);
  }
  await mkdir(join(app, 'tests/fixtures'), { recursive: true });
  for (const [file, anchor, names] of [
    ['fixtures/installed-goal-policy.mjs', cli, ['first automatic round can wait', 'blocked original delivery', 'owner cancellation clears']],
    ['fixtures/installed-compaction.mjs', resolve(cli, '../../..'), ['installed overlays preserve', 'live session projection backfills',
      'Astra keeps 100k unchanged', 'at 91% Codex compaction', 'Scenario B: antigravity']],
    ['tps-window.test.js', cli, ['weighted decode excludes', 'TPS samples expire']],
    ['model-visibility.test.js', cli, ['office visibility follows']],
  ]) {
    const target = join(app, 'tests', file);
    await copyFile(join(tests, file), target);
    check(file, () => run(target, anchor, names));
  }
  // Never run the installer. The released writer must produce both marker and market policy.
  const home = join(root, 'office'), profile = join(home, 'profiles/desktop');
  const isolated = { ...env, DSH_HOME: home, DSH_PROFILE_DIR: profile, DSH_PROFILE: 'desktop' };
  await mkdir(profile, { recursive: true });
  await writeFile(join(profile, 'package.json'), JSON.stringify({ private: true, dependencies: {}, dsh: { profile: { bundles: [] } } }));
  await writeFile(join(profile, 'cordis.patch.yml'), '[]\n');
  if (!shippedModels) failures.push('no managed model template inside the main archive');
  if ((await readdir(kit)).includes('set-office-policy.ps1')) {
    const shell = join(SystemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe');
    const writer = spawnSync(shell, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File',
      join(kit, 'set-office-policy.ps1'), '-DesktopInstallDir', dirname(electron)],
    { cwd: root, env: isolated, windowsHide: true, timeout: 30000, encoding: 'utf8' });
    if (writer.error || writer.status !== 0) failures.push(`policy writer: ${writer.error ?? writer.stderr + writer.stdout}`);
  } else {
    failures.push('missing set-office-policy.ps1');
    // Old kits still need to demonstrate whether the plugin respects an Office marker.
    await writeFile(join(profile, 'office-profile.json'), '{"office":true}');
  }
  check('office policy', () => run(join(tests, 'fixtures/office-policy-host.mjs'), cli,
    ['packaged market policy', 'workspace permissions', 'native model selection', 'managed model list', 'lossless child history',
      'retired writing preset'], isolated));
  assert.match(await readFile(join(kit, 'setup-office.cmd'), 'utf8'), /setup-office\.ps1/i);
  const setup = await readFile(join(kit, 'setup-office.ps1'), 'utf8');
  assert.ok((await readFile(join(kit, 'desktop-deploy-common.ps1'))).length, 'Missing deployment helper');
  for (const file of ['install-plugins.ps1', 'setup-playwright-office.ps1', 'update-office-rules.ps1', 'check-office.ps1']) {
    assert.ok(setup.includes(file), `Setup does not dispatch ${file}`);
    assert.ok((await readFile(join(kit, file))).length, file);
  }
  const installer = await readFile(join(kit, 'install-plugins.ps1'), 'utf8');
  if (!installer.includes('set-office-policy.ps1')) failures.push('installer does not dispatch policy writer');
  if (setup.includes('update-office-models.ps1')) failures.push('setup applies the optional model list without consent');
  assert.ok((await readFile(join(kit, 'update-office-models.ps1'))).length, 'Missing optional model controls');
  const browser = await readFile(join(kit, 'setup-playwright-office.ps1'), 'utf8');
  for (const key of ['--headless', '--user-data-dir', 'ProbePlaywright']) assert.ok(browser.includes(key), key);
  const rules = await readFile(join(kit, 'office-AGENTS.md'), 'utf8');
  assert.match(rules, /\/docs\/office-update\.md/);
  assert.match(rules, /\bGoal\b/i, 'Missing Office Goal guidance');
  if (failures.length) throw Error(`Office parity failed:\n${failures.join('\n')}`);
  console.log('PASS [delivery only] Setup steps, browser isolation/probe, managed rules update link and offline audit');
} finally {
  assert.equal(dirname(root), base);
  await rm(root, { recursive: true, force: true, maxRetries: 3 });
}
