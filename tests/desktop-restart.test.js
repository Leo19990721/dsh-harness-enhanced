import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import test from 'node:test';
import { copyFile, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { draftProbe, probeDesktop, requestQuit } from '../desktop-restart.js';
import { RESTART_HEADER, RESTART_PATH } from '../local-link-path.js';
import { attachRestartReader } from '../restart-client.js';

test('Desktop capability probe is hidden, bounded by its signal, and accepts only the read-only acknowledgement',
  { skip: process.platform !== 'win32' }, async () => {
    const controller = new AbortController(), { signal } = controller;
    for (const force of [true, false]) {
      const ok = await probeDesktop(signal, force, async (exe, args, options) => {
        assert.match(exe, /WindowsPowerShell\\v1\.0\\powershell\.exe$/i);
        assert.deepEqual(args.slice(0, 3), ['-NoProfile', '-NonInteractive', '-File']);
        assert.match(args[3], /\\desktop-restart\.ps1$/);
        assert.deepEqual(args.slice(4), ['-HostProcess', String(process.pid), '-Probe', ...(force ? ['-ManagedQuit'] : [])]);
        assert.equal(options.windowsHide, true);
        assert.equal(options.signal, signal);
        assert.equal(Object.keys(options.env).some(k => /^(DSH_|ELECTRON_|NODE_)|KEY|SECRET|TOKEN|PASSWORD/i.test(k)), false);
        return { stdout: 'ready\r\n' };
      });
      assert.equal(ok, true);
    }
    for (const stdout of ['', 'menu', 'ready\ninvoked']) {
      assert.equal(await probeDesktop(signal, true, async () => ({ stdout })), false);
    }
    const fail = code => async () => { throw Object.assign(new Error('fixture'), { code }); };
    assert.equal(await probeDesktop(signal, true, fail(3)), false);
    await assert.rejects(probeDesktop(signal, true, fail(1)), /fixture/);
    controller.abort();
    await assert.rejects(probeDesktop(signal, true, assert.fail), { name: 'AbortError' });
  });

test('Windows: isolated -Probe branch refuses an absent icon, inaccessible desktop, or pre-existing managed dialog',
  { skip: process.platform !== 'win32', timeout: 20_000 }, async t => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh probe '));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const script = join(dir, 'probe.ps1');
    const source = await readFile(new URL('../desktop-restart.ps1', import.meta.url), 'ascii');
    // Extract only the probe block. No native APIs, real tray, or Quit path exist here.
    const branch = source.match(/^if \(\$Probe\) \{[\s\S]*?^\}/m)[0];
    await writeFile(script, `param([int]$HostProcess,[switch]$ManagedQuit,[switch]$Probe)
$ErrorActionPreference = 'Stop'
class DshTray {
  static [bool] CanReadDesktop() { return $env:CASE -ne 'locked' }
  static [bool] Present([int]$owner) { return $owner -eq 42 -and $env:CASE -ne 'absent' }
}
$desktop = @{Id=42}
function Get-Windows { if ($env:CASE -eq 'dialog') { @{Current=@{ClassName='#32770'}} } }
${branch}
throw 'unexpected fallthrough'`);
    const run = promisify(execFile);
    for (const [scenario, force, expected] of [['ready', true, true], ['locked', true, 'desktop_inaccessible'], ['absent', false, 'tray_not_found'],
      ['dialog', true, 'dialog_present'], ['dialog', false, true]]) {
      const ok = await probeDesktop(AbortSignal.timeout(5000), force, (exe, args, options) => {
        args[3] = script;
        options.env.CASE = scenario;
        return run(exe, args, options);
      });
      assert.equal(ok, expected, scenario);
    }
  });

test('Windows: retry only an unseen tray, wait for readiness and never replay Quit',
  {skip: process.platform !== 'win32', timeout: 30000}, async t => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh tray fixture '));
    t.after(()=>rm(dir,{recursive:true,force:true}));
    const source = await readFile(new URL('../desktop-restart.ps1',import.meta.url),'ascii');
    const flow = source.slice(source.indexOf('function Read-TrayMenu'),source.indexOf('# Never approve an existing'))
      .replace('10000)','400)').replace('Milliseconds 350','Milliseconds 1').replace('Milliseconds 100','Milliseconds 4');
    assert.match(flow,/function Find-TrayMenu/);
    const script=join(dir,'menu.ps1');
    // Only the real selection/approval logic, with synthetic windows, no native APIs.
    await writeFile(script,`param([string]$scenario)
$ErrorActionPreference='Stop'
Add-Type -AssemblyName UIAutomationTypes
class DshTray {
  static [int]$calls=0
  static [bool] CanReadDesktop(){return $true}
  static [bool] Open([int]$owner){[DshTray]::calls++;return $global:mode -ne 'failed'}
  static [void] Dismiss([int]$win,[int]$owner){}
}
$global:mode=$scenario
$ManagedQuit=$true
$desktop=$node=@{Id=42;HasExited=$false}
$en=@{open='Open';exit='Quit'}; $zh=@{open='A';exit='B'}
$win=[pscustomobject]@{Current=@{NativeWindowHandle=7;ClassName='Chrome_WidgetWin_1'}}
$win | Add-Member ScriptMethod FindAll {
  if ($global:mode -eq 'labels') { return @(@{Current=@{Name='Other'}},@{Current=@{Name='Quit'}}) }
  if ($global:mode -eq 'incomplete') { return @() }
  if ($global:mode -eq 'read') { throw 'unavailable' }
  return @(@{Current=@{Name='Open'}},@{Current=@{Name='Quit'}})
}
$fake=[pscustomobject]@{}
$fake | Add-Member ScriptMethod Invoke { [Console]::WriteLine('quit') }
$script:reads=0
function Get-Invoke($element){
  $script:reads++
  if ($scenario -in 'gone','disabled' -or ($scenario -eq 'slow' -and $script:reads -eq 1)) { throw 'not ready' }
  return $fake
}
function Confirm-Idle($name){
  [Console]::WriteLine('menu')
  if ($scenario -eq 'swapped') { $win.Current.NativeWindowHandle=9 }
  return $scenario -ne 'veto'
}
function Get-Windows {
  if (![DshTray]::calls -or $scenario -in 'missing','failed' -or ($scenario -eq 'retry' -and [DshTray]::calls -eq 1)) { return }
  if ($scenario -eq 'gone' -and $script:reads) { return }
  if ($scenario -eq 'unexpected') { return @{Current=@{NativeWindowHandle=8;ClassName='#32770'}} }
  return $win
}
try {
${flow}
} finally { [Console]::WriteLine('calls='+[DshTray]::calls) }`);
    const shell=join(process.env.SystemRoot,'System32','WindowsPowerShell','v1.0','powershell.exe');
    for (const [mode,code,calls,events] of [['failed',14,2,[]],['missing',15,2,[]],['gone',19,1,[]],
      ['incomplete',16,1,[]],['labels',17,1,[]],['disabled',18,1,[]],['unexpected',20,1,[]],['read',21,1,[]],
      ['retry',0,2,['menu','quit','invoked']],['slow',0,1,['menu','quit','invoked']],['swapped',2,1,['menu']],['veto',2,1,['menu']]]) {
      const result=await promisify(execFile)(shell,['-NoProfile','-NonInteractive','-File',script,mode],{windowsHide:true,timeout:5000}).catch(e=>e);
      assert.equal(result.code??0,code,`${mode}: ${result.stderr}`);
      assert.deepEqual(result.stdout.trim().split(/\r?\n/),[...events,`calls=${calls}`],mode);
    }
  });

test('Windows: an empty exit 0 is not a quit; only a complete handshake survives the initiating process',
  { skip: process.platform !== 'win32', timeout: 20_000 }, async t => {
    // The isolated relay only sees a harmless fixture beside its own copy, never the Desktop script.
    const dir = await mkdtemp(join(tmpdir(), 'dsh helper '));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const relay = join(dir, 'desktop-restart-relay.cjs');
    await copyFile(new URL('../desktop-restart-relay.cjs', import.meta.url), relay);
    const script = join(dir, 'desktop-restart.ps1');
    await writeFile(script, 'param([int]$HostProcess)\nexit 0');
    const signal = AbortSignal.timeout(12_000);
    assert.equal(await requestQuit(async () => assert.fail(), signal, assert.fail, relay), 'helper_failed');
    await writeFile(script, 'param([int]$HostProcess)\nexit 3');
    assert.equal(await requestQuit(assert.fail, signal, assert.fail, relay), 'quit_unavailable');
    await writeFile(script, 'param([int]$HostProcess)\nexit 15');
    assert.deepEqual(await requestQuit(assert.fail, signal, assert.fail, relay), {status:'quit_unavailable',reason:'menu_not_seen'});
    await writeFile(script, `param([int]$HostProcess)
[Console]::Out.WriteLine('menu')
if ([Console]::ReadLine() -ceq 'go') { exit 15 }
exit 2`);
    assert.equal(await requestQuit(async()=>true, signal, assert.fail, relay), 'helper_failed');
    await writeFile(script, `param([int]$HostProcess)
$ErrorActionPreference='Stop'
$parent=Get-Process -Id $HostProcess
$null=$parent.Handle
if ($env:ELECTRON_RUN_AS_NODE -or $env:DSH_PROFILE_DIR) { throw 'environment leaked' }
[Console]::Out.WriteLine('menu')
if ([Console]::ReadLine() -cne 'go') { exit 2 }
[Console]::Out.WriteLine('invoked')
if ($parent.WaitForExit(5000) -and $parent.ExitCode -eq 0) { Set-Content (Join-Path $PSScriptRoot 'done') 'exited' }`);
    assert.equal(await requestQuit(async () => false, signal, assert.fail, relay), 'cancelled');
    const src = `import { requestQuit } from ${JSON.stringify(new URL('../desktop-restart.js', import.meta.url).href)};
      await requestQuit(async () => true, AbortSignal.timeout(6000), () => process.exit(0), process.argv[1]);
      process.exit(1);`;
    const child = spawn(process.execPath, ['--input-type=module', '-e', src, relay], { windowsHide: true, stdio: 'inherit' });
    const status = await new Promise((resolve, reject) => child.once('exit', resolve).once('error', reject));
    assert.equal(status, 0);
    for (;;) {
      try { if ((await readFile(join(dir, 'done'), 'utf8')).trim() === 'exited') break; }
      // Windows PowerShell can hold the newly created file exclusively until Set-Content closes it.
      catch (error) { if (!['ENOENT', 'EBUSY'].includes(error.code)) throw error; }
      await delay(30, undefined, { signal });
    }
  });

test('managed restart checks again after the native warning; passive mode never sends a second go',
  {skip:process.platform !== 'win32', timeout:20_000}, async t => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh confirmation '));
    t.after(() => rm(dir, {recursive:true, force:true}));
    const relay = join(dir, 'desktop-restart-relay.cjs');
    await copyFile(new URL('../desktop-restart-relay.cjs', import.meta.url), relay);
    await writeFile(join(dir, 'desktop-restart.ps1'), `param([int]$HostProcess,[switch]$ManagedQuit)
[Console]::Out.WriteLine('menu')
if ([Console]::ReadLine() -cne 'go') {exit 3}
if (!$ManagedQuit) {
  if ($null -ne [Console]::ReadLine()) {exit 4}
  [Console]::Out.WriteLine('invoked')
  exit 2
}
[Console]::Out.Write("invoked\nconfirm\n")
$reply = [Console]::ReadLine()
if ($reply -cnotin @('go','stop')) {exit 5}
Set-Content -Path (Join-Path $PSScriptRoot $reply) -Value 'seen' -Encoding ASCII
exit 2`);
    for (const mode of [true, false, undefined]) {
      const calls = [];
      const check = async () => { calls.push('menu'); return true; };
      const invoked = async () => { await delay(10); calls.push('invoked'); };
      const confirm = mode === undefined ? undefined : async () => {calls.push('confirm'); return mode;};
      assert.equal(await requestQuit(check, AbortSignal.timeout(5_000), invoked, relay, confirm), 'cancelled');
      assert.deepEqual(calls, mode === undefined ? ['menu','invoked'] : ['menu','invoked','confirm']);
      if (mode !== undefined) assert.equal((await readFile(join(dir, mode ? 'go':'stop'), 'ascii')).trim(), 'seen');
    }
  });

async function mount(t) {
  const probe = draftProbe(), browserPeer = { principal: { kind: 'owner' } };
  const route = probe.route({ browserPeer, admit: req => req.headers['x-fixture'] === 'app' ? { peer: browserPeer } : { rejection: 401 } });
  const server = createServer(route.handler);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { probe.close(); server.closeAllConnections(); server.close(); });
  const endpoint = `http://127.0.0.1:${server.address().port}${RESTART_PATH}`;
  const post = (extra, body) => fetch(endpoint, { method: 'POST', headers: { [RESTART_HEADER]: '1', 'x-fixture': 'app', ...extra }, body });
  return { probe, post, endpoint };
}

test('Desktop accepts only a current no-body challenge from its own loopback page', async t => {
  const { probe, post } = await mount(t);
  const signal = AbortSignal.timeout(4000);
  const first = probe.ready('first', signal);
  for (const bad of [{ 'x-fixture': 'guest' }, { 'x-forwarded-for': '127.0.0.1' }, { origin: 'https://example.org' }, { 'sec-fetch-site': 'same-origin' }]) {
    assert.equal((await post(bad)).status, 403);
  }
  assert.equal((await post({}, 'unexpected')).status, 413);
  const old = (await post()).headers.get('x-dsh-probe');
  assert.ok(old);
  await post({ 'x-dsh-probe': old, 'x-dsh-draft': 'busy' });
  assert.equal(await first, false);
  const second = probe.ready('second', signal);
  await post({ 'x-dsh-probe': old, 'x-dsh-draft': 'clear' });
  const current = await post();
  assert.equal(current.headers.get('x-dsh-update'), 'second');
  assert.notEqual(current.headers.get('x-dsh-probe'), old);
  await post({ 'x-dsh-probe': current.headers.get('x-dsh-probe'), 'x-dsh-draft': 'busy' });
  assert.equal(await second, false);
});

test('Desktop notice has its own acknowledged challenge and cannot clear a draft probe', async t => {
  const { probe, post } = await mount(t);
  const signal = AbortSignal.timeout(4000);
  const capable = { 'x-dsh-notice-capable': '1' };
  const notice = probe.notify('batch', '插件更新完成', signal);
  const oldReaders = [post(), post()];
  // One old connection parks a long poll; the other receives 409.
  assert.equal((await Promise.race(oldReaders)).status, 409);
  const response = await post(capable);
  for (const old of await Promise.all(oldReaders)) assert.equal(old.headers.has('x-dsh-notice'), false);
  const token = response.headers.get('x-dsh-notice');
  assert.ok(token);
  assert.equal(decodeURIComponent(response.headers.get('x-dsh-notice-text')), '插件更新完成');
  assert.equal(response.headers.get('x-dsh-update'), 'batch');
  await post({ ...capable, 'x-dsh-probe': token, 'x-dsh-draft': 'clear' });
  await post({ ...capable, 'x-dsh-notice': token });
  assert.equal(await notice, true);
  const ready = probe.ready('batch', signal);
  const draft = (await post()).headers.get('x-dsh-probe');
  await post({ ...capable, 'x-dsh-notice': draft });
  await post({ 'x-dsh-probe': draft, 'x-dsh-draft': 'busy' });
  assert.equal(await ready, false);
});

test('the Desktop reader acknowledges a rendered native notice separately from fresh draft checks', async t => {
  const { probe, endpoint } = await mount(t);
  const notices = [], alerts = [], listening = Promise.withResolvers();
  let clean = true, generation = 1, requests = 0, onRender;
  const ctx = { connection: { isLoopback: true, generation: { getSnapshot: () => generation } },
    contextMenus: { notify(message) { notices.push(message); clean = false; } } };
  const view = { location: new URL('dsh-app://app/'), __DSH_TRANSPORT__: { ownsHost: true },
    document: { visibilityState: 'visible', querySelectorAll: () => alerts },
    MutationObserver: class {
      constructor(callback) { onRender = callback; }
      observe() {}
      disconnect() { onRender = undefined; }
    },
    clearTimeout, setTimeout: () => assert.fail('connected Desktop must not depend on timers'),
    fetch(path, options) {
      requests++;
      assert.equal(path, RESTART_PATH); assert.equal(options.body, undefined);
      listening.resolve();
      return fetch(endpoint, { ...options, headers: { ...options.headers, 'x-fixture': 'app' } });
    } };
  assert.equal(attachRestartReader(ctx, () => true, { ...view, location: new URL('http://127.0.0.1/') }), undefined);
  assert.equal(requests, 0);
  const seen = [];
  const dispose = attachRestartReader(ctx, parked => { seen.push(parked && [...parked]); return clean; }, view);
  try {
    await listening.promise;
    const signal = AbortSignal.timeout(4000);
    let confirmed = false;
    const text = '插件已保存，准备重启。';
    const toast = probe.notify('one', text, signal).then(value => { confirmed = value; });
    for (; !notices.length;) await delay(5, undefined, { signal });
    assert.equal(confirmed, false);
    alerts.push({ textContent: 'unrelated', getClientRects: () => [{}] });
    onRender();
    await delay(10);
    assert.equal(confirmed, false);
    alerts.push({ textContent: text, getClientRects: () => [{}] });
    onRender();
    await toast;
    assert.equal(confirmed, true);
    assert.equal(await probe.ready('one', signal), false);
    clean = true; generation = undefined;
    assert.equal(await probe.ready('one', signal), false);
    generation = 2;
    assert.equal(await probe.ready('one', signal, ['busy-1', 'busy-2']), true);
    assert.deepEqual(seen.at(-1), ['busy-1', 'busy-2']);
    assert.equal(await probe.ready('one', signal), true);
    assert.equal(seen.at(-1), undefined);
    assert.deepEqual(notices, [text]);
  } finally { dispose(); }
});
