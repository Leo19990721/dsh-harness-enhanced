import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const SCRIPT_PATH = fileURLToPath(new URL('../desktop-restart.ps1', import.meta.url));
const NATIVE_FIXTURE_PATH = fileURLToPath(new URL('./fixtures/desktop-native-button.ps1', import.meta.url));
const PS5_EXE = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
const EXE = 'C:\\Program Files\\DeepSeek Harness\\DeepSeek Harness.exe';
const EXE_NO_SPACE = 'C:\\Apps\\DSH\\DeepSeekHarness.exe';
const EXE_META = 'C:\\Program Files (x86)\\DSH [1+2]\\DeepSeek Harness.exe';

const CASES = [
  // Positive cases: pure exe or strictly trailing standalone --updated flag.
  { name: 'pure quoted exe', cmd: `"${EXE}"`, exe: EXE, expected: true },
  { name: 'pure unquoted exe with spaces', cmd: EXE, exe: EXE, expected: true },
  { name: 'pure quoted exe with outer spaces', cmd: `  "${EXE}"   `, exe: EXE, expected: true },
  { name: 'pure unquoted exe with outer spaces', cmd: `  ${EXE}  `, exe: EXE, expected: true },
  { name: 'pure quoted exe case-insensitive path', cmd: `"${EXE.toLowerCase()}"`, exe: EXE, expected: true },
  { name: 'quoted exe with --updated', cmd: `"${EXE}" --updated`, exe: EXE, expected: true },
  { name: 'quoted exe with multiple spaces and --updated', cmd: `  "${EXE}"   --updated  `, exe: EXE, expected: true },
  { name: 'quoted exe case-insensitive path with --updated', cmd: `"${EXE.toLowerCase()}" --updated`, exe: EXE, expected: true },
  { name: 'quoted exe with paired-quoted --updated', cmd: `"${EXE}" "--updated"`, exe: EXE, expected: true },
  { name: 'quoted exe with spaces and paired-quoted --updated', cmd: `  "${EXE}"   "--updated"  `, exe: EXE, expected: true },
  { name: 'unquoted no-space exe with --updated', cmd: `${EXE_NO_SPACE} --updated`, exe: EXE_NO_SPACE, expected: true },
  { name: 'unquoted no-space exe with paired-quoted --updated', cmd: `${EXE_NO_SPACE} "--updated"`, exe: EXE_NO_SPACE, expected: true },
  { name: 'unquoted spaced exe with --updated', cmd: `${EXE} --updated`, exe: EXE, expected: true },
  { name: 'pure quoted exe with regex/wildcard metacharacters', cmd: `"${EXE_META}"`, exe: EXE_META, expected: true },
  { name: 'quoted exe with regex/wildcard metacharacters and --updated', cmd: `"${EXE_META}" --updated`, exe: EXE_META, expected: true },

  // Negative cases: null / empty / invalid exe.
  { name: 'null command line', cmd: null, exe: EXE, expected: false },
  { name: 'empty command line', cmd: '', exe: EXE, expected: false },
  { name: 'spaces only command line', cmd: '   ', exe: EXE, expected: false },
  { name: 'empty quotes only', cmd: '""', exe: EXE, expected: false },
  { name: 'null exe path', cmd: `"${EXE}"`, exe: null, expected: false },
  { name: 'empty exe path', cmd: `"${EXE}"`, exe: '', expected: false },
  { name: 'spaces only exe path', cmd: `"${EXE}"`, exe: '   ', expected: false },
  { name: 'exe path containing quote', cmd: '"C:\\a"b.exe"', exe: 'C:\\a"b.exe', expected: false },

  // Negative cases: other arguments, duplicate flags, wrong flag form or casing.
  { name: 'electron renderer argument', cmd: `"${EXE}" --type=renderer`, exe: EXE, expected: false },
  { name: 'extra argument after --updated', cmd: `"${EXE}" --updated --inspect`, exe: EXE, expected: false },
  { name: 'extra argument before --updated', cmd: `"${EXE}" --inspect --updated`, exe: EXE, expected: false },
  { name: 'duplicate --updated flags', cmd: `"${EXE}" --updated --updated`, exe: EXE, expected: false },
  { name: 'trailing empty quoted arg', cmd: `"${EXE}" ""`, exe: EXE, expected: false },
  { name: 'trailing empty quoted arg after --updated', cmd: `"${EXE}" --updated ""`, exe: EXE, expected: false },
  { name: 'leading empty quoted arg before --updated', cmd: `"${EXE}" "" --updated`, exe: EXE, expected: false },
  { name: 'truncated --update flag', cmd: `"${EXE}" --update`, exe: EXE, expected: false },
  { name: 'value suffix --updated=1', cmd: `"${EXE}" --updated=1`, exe: EXE, expected: false },
  { name: 'extra char suffix --updated2', cmd: `"${EXE}" --updated2`, exe: EXE, expected: false },
  { name: 'triple dash ---updated', cmd: `"${EXE}" ---updated`, exe: EXE, expected: false },
  { name: 'missing leading dashes updated', cmd: `"${EXE}" updated`, exe: EXE, expected: false },
  { name: 'slash flag /updated', cmd: `"${EXE}" /updated`, exe: EXE, expected: false },
  { name: 'uppercase --UPDATED', cmd: `"${EXE}" --UPDATED`, exe: EXE, expected: false },
  { name: 'mixed-case quoted "--Updated"', cmd: `"${EXE}" "--Updated"`, exe: EXE, expected: false },

  // Negative cases: path fragments, wrong executable, glued tokens.
  { name: 'basename only path fragment', cmd: 'DeepSeek Harness.exe --updated', exe: EXE, expected: false },
  { name: 'quoted basename only path fragment', cmd: '"DeepSeek Harness.exe" --updated', exe: EXE, expected: false },
  { name: 'different directory same filename', cmd: '"C:\\Other\\DeepSeek Harness.exe" --updated', exe: EXE, expected: false },
  { name: 'prefixed path suffix match trap', cmd: `"D:\\Fake\\${EXE}" --updated`, exe: EXE, expected: false },
  { name: 'quoted exe with .bak suffix', cmd: `"${EXE}.bak" --updated`, exe: EXE, expected: false },
  { name: 'unquoted exe with .bak suffix', cmd: `${EXE}.bak --updated`, exe: EXE, expected: false },
  { name: 'glued --updated after quoted exe', cmd: `"${EXE}"--updated`, exe: EXE, expected: false },
  { name: 'glued --updated after unquoted exe', cmd: `${EXE}--updated`, exe: EXE, expected: false },
  { name: 'glued quoted --updated after quoted exe', cmd: `"${EXE}""--updated"`, exe: EXE, expected: false },
  { name: 'path fragment ending in --updated', cmd: `"${EXE}" C:\\tmp\\--updated`, exe: EXE, expected: false },
  { name: 'path fragment starting with --updated', cmd: `"${EXE}" --updated\\foo`, exe: EXE, expected: false },
  { name: 'subpath appended to exe', cmd: `${EXE}\\--updated`, exe: EXE, expected: false },
  { name: 'token prefix before --updated', cmd: `"${EXE}" foo--updated`, exe: EXE, expected: false },
  { name: 'forward slash exe path', cmd: `"${EXE.replaceAll('\\', '/')}" --updated`, exe: EXE, expected: false },

  // Negative cases: unclosed, mismatched, nested, or misplaced quotes.
  { name: 'unclosed leading quote on exe', cmd: `"${EXE}`, exe: EXE, expected: false },
  { name: 'unmatched trailing quote on exe', cmd: `${EXE}"`, exe: EXE, expected: false },
  { name: 'extra leading quote on exe', cmd: `""${EXE}"`, exe: EXE, expected: false },
  { name: 'extra trailing quote on exe', cmd: `"${EXE}""`, exe: EXE, expected: false },
  { name: 'double-wrapped quotes on exe', cmd: `""${EXE}""`, exe: EXE, expected: false },
  { name: 'unclosed quote spanning exe and --updated', cmd: `"${EXE} --updated`, exe: EXE, expected: false },
  { name: 'single quote pair covering exe and --updated', cmd: `"${EXE} --updated"`, exe: EXE, expected: false },
  { name: 'missing opening quote on exe with --updated', cmd: `${EXE}" --updated`, exe: EXE, expected: false },
  { name: 'unclosed leading quote on --updated', cmd: `"${EXE}" "--updated`, exe: EXE, expected: false },
  { name: 'unmatched trailing quote on --updated', cmd: `"${EXE}" --updated"`, exe: EXE, expected: false },
  { name: 'double-wrapped quotes on --updated', cmd: `"${EXE}" ""--updated""`, exe: EXE, expected: false },
  { name: 'spaces inside exe quotes', cmd: `" ${EXE} "`, exe: EXE, expected: false },
  { name: 'leading space inside exe quotes with --updated', cmd: `" ${EXE}" --updated`, exe: EXE, expected: false },
  { name: 'trailing space inside exe quotes with --updated', cmd: `"${EXE} " --updated`, exe: EXE, expected: false },
  { name: 'spaces inside --updated quotes', cmd: `"${EXE}" " --updated "`, exe: EXE, expected: false },
  { name: 'trailing space inside --updated quotes', cmd: `"${EXE}" "--updated "`, exe: EXE, expected: false },
  { name: 'single-quoted exe', cmd: `'${EXE}' --updated`, exe: EXE, expected: false },
  { name: 'single-quoted --updated', cmd: `"${EXE}" '--updated'`, exe: EXE, expected: false },

  // Negative cases: non-space whitespace and control characters.
  { name: 'trailing newline on pure exe', cmd: `"${EXE}"\n`, exe: EXE, expected: false },
  { name: 'trailing newline after --updated', cmd: `"${EXE}" --updated\n`, exe: EXE, expected: false },
  { name: 'newline between exe and --updated', cmd: `"${EXE}"\n--updated`, exe: EXE, expected: false },
  { name: 'carriage return after --updated', cmd: `"${EXE}" --updated\r`, exe: EXE, expected: false },
  { name: 'tab between exe and --updated', cmd: `"${EXE}"\t--updated`, exe: EXE, expected: false },
  { name: 'non-breaking space between exe and --updated', cmd: `"${EXE}"\u00a0--updated`, exe: EXE, expected: false },
];

const EXTRACT_AND_TEST_PS = `
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
$payload = [Console]::In.ReadToEnd() | ConvertFrom-Json
$tokens = $null
$errors = $null
$ast = [System.Management.Automation.Language.Parser]::ParseFile($payload.scriptPath, [ref]$tokens, [ref]$errors)
if ($errors.Count -gt 0) {
  throw ('Parse errors: ' + (($errors | ForEach-Object { $_.Message }) -join '; '))
}
$defs = @($ast.FindAll({
  param($node)
  $node -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -eq 'Test-DesktopCommandLine'
}, $false))
if ($defs.Count -ne 1) {
  throw "Expected 1 Test-DesktopCommandLine definition, found $($defs.Count)"
}
$calls = @($ast.FindAll({
  param($node)
  $node -is [System.Management.Automation.Language.CommandAst] -and $node.GetCommandName() -eq 'Test-DesktopCommandLine'
}, $true))
if ($calls.Count -lt 1) {
  throw 'Expected desktop-restart.ps1 to call Test-DesktopCommandLine'
}
. ([scriptblock]::Create($defs[0].Extent.Text))
$copy = $ast.Find({ param($n) $n -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -eq 'Test-QuitCopy' }, $false)
. ([scriptblock]::Create($copy.Extent.Text))
foreach ($row in $payload.dialogs) {
  if ((Test-QuitCopy $row.title $row.body $row.yes $row.no) -ne $row.allowed) { throw 'incorrect dialog decision' }
}
$results = foreach ($c in $payload.cases) {
  $value = Test-DesktopCommandLine $c.cmd $c.exe
  if ($value -isnot [bool]) {
    throw "Non-boolean result for $($c.name)"
  }
  [pscustomobject]@{ name = $c.name; actual = $value }
}
[pscustomobject]@{
  version = $PSVersionTable.PSVersion.ToString()
  calls = $calls.Count
  results = @($results)
} | ConvertTo-Json -Depth 4 -Compress
`;

function toAsciiJson(value) {
  return JSON.stringify(value).replace(/[^\x00-\x7f]/g, ch => `\\u${ch.charCodeAt(0).toString(16).padStart(4, '0')}`);
}

function runPowerShell(executable, payload, script = EXTRACT_AND_TEST_PS) {
  return new Promise((resolve, reject) => {
    const encoded = Buffer.from(script, 'utf16le').toString('base64');
    const child = spawn(executable, ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], {
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.once('error', reject);
    child.once('close', code => {
      if (code !== 0) {
        reject(new Error(`${executable} exited ${code}: ${stderr.trim() || stdout.trim()}`));
        return;
      }
      try {
        resolve(JSON.parse(stdout.trim()));
      } catch (error) {
        reject(new Error(`Invalid JSON from ${executable}: ${stdout.trim()} (${error.message})`));
      }
    });
    child.stdin.end(toAsciiJson(payload));
  });
}

function startNativeButtonFixture(locale, mode) {
  return new Promise((resolve, reject) => {
    const child = spawn(PS5_EXE, [
      '-NoProfile', '-NonInteractive', '-File', NATIVE_FIXTURE_PATH,
      '-Locale', locale, '-Mode', mode, '-TimeoutMs', '25000',
    ], {
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stderr = '';
    let buffer = '';
    const waiters = [];
    let settled = false;

    function flushLine(line) {
      const trimmed = line.trim();
      if (!trimmed) return;
      if (!settled) {
        settled = true;
        try {
          const info = JSON.parse(trimmed);
          resolve({
            info,
            async command(cmd) {
              const next = new Promise((res, rej) => waiters.push({ res, rej }));
              child.stdin.write(`${cmd}\n`);
              return JSON.parse(await next);
            },
            async close() {
              if (child.exitCode !== null || child.killed) return;
              const done = new Promise(res => child.once('close', res));
              try { child.stdin.end('quit\n'); } catch {}
              const timer = setTimeout(() => { try { child.kill(); } catch {} }, 4000);
              await done;
              clearTimeout(timer);
            },
          });
        } catch (error) {
          child.kill();
          reject(new Error(`Invalid fixture handshake JSON: ${trimmed} (${error.message})`));
        }
        return;
      }
      const waiter = waiters.shift();
      if (waiter) waiter.res(trimmed);
    }

    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', chunk => {
      buffer += chunk;
      const lines = buffer.split('\n');
      buffer = lines.pop();
      for (const line of lines) flushLine(line);
    });
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.once('error', error => {
      if (!settled) { settled = true; reject(error); }
      while (waiters.length) waiters.shift().rej(error);
    });
    child.once('close', code => {
      const err = new Error(`Native fixture exited early (${code}): ${stderr.trim()}`);
      if (!settled) { settled = true; reject(err); }
      while (waiters.length) waiters.shift().rej(err);
    });
  });
}

const EXTRACT_AND_TEST_NATIVE_PS = `
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
$payload = [Console]::In.ReadToEnd() | ConvertFrom-Json
$tokens = $null
$errors = $null
$ast = [System.Management.Automation.Language.Parser]::ParseFile($payload.scriptPath, [ref]$tokens, [ref]$errors)
if ($errors.Count -gt 0) {
  throw ('Parse errors: ' + (($errors | ForEach-Object { $_.Message }) -join '; '))
}
$addTypes = @($ast.FindAll({
  param($n)
  $n -is [System.Management.Automation.Language.CommandAst] -and
  $n.GetCommandName() -eq 'Add-Type' -and
  $n.Extent.Text -like '*class DshTray*'
}, $true))
if ($addTypes.Count -ne 1) { throw "Expected 1 DshTray Add-Type block, found $($addTypes.Count)" }
$invokeCalls = @($ast.FindAll({
  param($n)
  $n -is [System.Management.Automation.Language.CommandAst] -and
  $n.GetCommandName() -eq 'Invoke-QuitDialogButton'
}, $true))
if ($invokeCalls.Count -ne 2) { throw "Expected 2 Invoke-QuitDialogButton calls, found $($invokeCalls.Count)" }
$clickCalls = @($ast.FindAll({
  param($n)
  $n -is [System.Management.Automation.Language.InvokeMemberExpressionAst] -and
  $n.Member.Extent.Text -eq 'ClickDialogButton'
}, $true))
if ($clickCalls.Count -ne 1) { throw "Expected 1 ClickDialogButton call inside helper, found $($clickCalls.Count)" }

Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes
. ([scriptblock]::Create($addTypes[0].Extent.Text))
foreach ($fnName in @('Test-QuitCopy', 'Invoke-QuitDialogButton', 'Get-QuitDecision')) {
  $fn = @($ast.FindAll({
    param($n)
    $n -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -eq $fnName
  }, $false))
  if ($fn.Count -ne 1) { throw "Expected 1 $fnName definition, found $($fn.Count)" }
  . ([scriptblock]::Create($fn[0].Extent.Text))
}

$au = [Windows.Automation.AutomationElement]
$fx = $payload.fixture
$desktop = [pscustomobject]@{ Id = [int]$fx.pid }
$before = @()
$yes = [string]$payload.yes
$no = [string]$payload.no
$otherYes = [string]$payload.otherYes

$dialogEl = $au::FromHandle([IntPtr][int64]$fx.dialog)

function Assert-Rejects([string]$label, [scriptblock]$action) {
  $threw = $false
  try {
    $null = & $action
  } catch {
    $threw = $true
  }
  if (!$threw) { throw "Expected rejection for: $label" }
}

if ($payload.phase -eq 'verify-rejections') {
  $btn100El = $au::FromHandle([IntPtr][int64]$fx.btn100)
  $otherDialogEl = $au::FromHandle([IntPtr][int64]$fx.otherDialog)
  $otherBtnEl = $au::FromHandle([IntPtr][int64]$fx.otherBtn)
  $disabledBtnEl = $au::FromHandle([IntPtr][int64]$fx.disabledBtn)
  $nonDialogEl = $au::FromHandle([IntPtr][int64]$fx.nonDialog)
  $nonDialogBtnEl = $au::FromHandle([IntPtr][int64]$fx.nonDialogBtn)
  $ownedPopupBtnEl = $au::FromHandle([IntPtr][int64]$fx.ownedPopupBtn)
  $parts = Get-QuitDecision $dialogEl
  if ($null -eq $parts) { throw 'Get-QuitDecision unexpectedly rejected valid dialog' }
  if ($parts.YesLabel -cne $yes -or $parts.NoLabel -cne $no) { throw 'Get-QuitDecision label mismatch' }
  if ($null -ne (Get-QuitDecision $otherDialogEl)) { throw 'Get-QuitDecision must reject unknown #32770 dialog' }
  if ($null -ne (Get-QuitDecision $nonDialogEl)) { throw 'Get-QuitDecision must reject non-#32770 window' }
  $before = @([int]$fx.dialog)
  if ($null -ne (Get-QuitDecision $dialogEl)) { throw 'Get-QuitDecision must reject pre-existing #32770 dialog' }
  $before = @()

  # Wrong PID (current test process PID, 0, -1)
  Assert-Rejects 'wrong pid' { Invoke-QuitDialogButton $dialogEl $btn100El $PID 'CommandButton_100' $yes }
  Assert-Rejects 'zero pid' { Invoke-QuitDialogButton $dialogEl $btn100El 0 'CommandButton_100' $yes }
  Assert-Rejects 'negative pid' { Invoke-QuitDialogButton $dialogEl $btn100El -1 'CommandButton_100' $yes }
  if ([DshTray]::ClickDialogButton([IntPtr][int64]$fx.dialog, [IntPtr][int64]$fx.btn100, $PID, $yes)) { throw 'ClickDialogButton must reject wrong pid' }

  # Wrong handles (zero, equal, bogus)
  if ([DshTray]::ClickDialogButton([IntPtr]::Zero, [IntPtr][int64]$fx.btn100, [int]$fx.pid, $yes)) { throw 'ClickDialogButton must reject zero dialog handle' }
  if ([DshTray]::ClickDialogButton([IntPtr][int64]$fx.dialog, [IntPtr]::Zero, [int]$fx.pid, $yes)) { throw 'ClickDialogButton must reject zero button handle' }
  if ([DshTray]::ClickDialogButton([IntPtr][int64]$fx.dialog, [IntPtr][int64]$fx.dialog, [int]$fx.pid, $yes)) { throw 'ClickDialogButton must reject equal handles' }
  if ([DshTray]::ClickDialogButton([IntPtr][int64]$fx.dialog, [IntPtr]0x12345678, [int]$fx.pid, $yes)) { throw 'ClickDialogButton must reject bogus button handle' }

  # Wrong parent window (cross-dialog button, cross-dialog parent, owned top-level popup)
  Assert-Rejects 'button from another dialog' { Invoke-QuitDialogButton $dialogEl $otherBtnEl ([int]$fx.pid) 'CommandButton_100' $yes }
  Assert-Rejects 'wrong parent dialog for real button' { Invoke-QuitDialogButton $otherDialogEl $btn100El ([int]$fx.pid) 'CommandButton_100' $yes }
  Assert-Rejects 'owned popup button (not WS_CHILD)' { Invoke-QuitDialogButton $otherDialogEl $ownedPopupBtnEl ([int]$fx.pid) 'CommandButton_100' $yes }
  if ([DshTray]::ClickDialogButton([IntPtr][int64]$fx.dialog, [IntPtr][int64]$fx.otherBtn, [int]$fx.pid, $yes)) { throw 'ClickDialogButton must reject button from another dialog' }
  if ([DshTray]::ClickDialogButton([IntPtr][int64]$fx.otherDialog, [IntPtr][int64]$fx.btn100, [int]$fx.pid, $yes)) { throw 'ClickDialogButton must reject wrong parent dialog' }
  if ([DshTray]::ClickDialogButton([IntPtr][int64]$fx.otherDialog, [IntPtr][int64]$fx.ownedPopupBtn, [int]$fx.pid, $yes)) { throw 'ClickDialogButton must reject owned popup' }

  # Wrong dialog class, wrong control class, non-pushbutton style, disabled, hidden
  Assert-Rejects 'non-#32770 dialog' { Invoke-QuitDialogButton $nonDialogEl $nonDialogBtnEl ([int]$fx.pid) 'CommandButton_100' $yes }
  Assert-Rejects 'disabled button' { Invoke-QuitDialogButton $otherDialogEl $disabledBtnEl ([int]$fx.pid) 'CommandButton_100' $yes }
  if ([DshTray]::ClickDialogButton([IntPtr][int64]$fx.nonDialog, [IntPtr][int64]$fx.nonDialogBtn, [int]$fx.pid, $yes)) { throw 'ClickDialogButton must reject non-#32770' }
  if ([DshTray]::ClickDialogButton([IntPtr][int64]$fx.otherDialog, [IntPtr][int64]$fx.staticCtrl, [int]$fx.pid, $yes)) { throw 'ClickDialogButton must reject Static control' }
  if ([DshTray]::ClickDialogButton([IntPtr][int64]$fx.otherDialog, [IntPtr][int64]$fx.checkboxBtn, [int]$fx.pid, $yes)) { throw 'ClickDialogButton must reject checkbox button' }
  if ([DshTray]::ClickDialogButton([IntPtr][int64]$fx.otherDialog, [IntPtr][int64]$fx.disabledBtn, [int]$fx.pid, $yes)) { throw 'ClickDialogButton must reject disabled button' }
  if ([DshTray]::ClickDialogButton([IntPtr][int64]$fx.otherDialog, [IntPtr][int64]$fx.hiddenBtn, [int]$fx.pid, $yes)) { throw 'ClickDialogButton must reject hidden button' }

  # Wrong automationId or wrong label
  Assert-Rejects 'unknown automationId' { Invoke-QuitDialogButton $dialogEl $btn100El ([int]$fx.pid) 'CommandButton_102' $yes }
  Assert-Rejects 'swapped automationId' { Invoke-QuitDialogButton $dialogEl $btn100El ([int]$fx.pid) 'CommandButton_101' $no }
  Assert-Rejects 'wrong label for yes button' { Invoke-QuitDialogButton $dialogEl $btn100El ([int]$fx.pid) 'CommandButton_100' $no }
  Assert-Rejects 'wrong locale label' { Invoke-QuitDialogButton $dialogEl $btn100El ([int]$fx.pid) 'CommandButton_100' $otherYes }
  if ([DshTray]::ClickDialogButton([IntPtr][int64]$fx.dialog, [IntPtr][int64]$fx.btn100, [int]$fx.pid, $no)) { throw 'ClickDialogButton must reject wrong button text' }

  # Mnemonic verification (without clicking)
  if (![DshTray]::VerifyDialogButton([IntPtr][int64]$fx.otherDialog, [IntPtr][int64]$fx.mnemonicBtn, [int]$fx.pid, $yes)) {
    throw 'VerifyDialogButton should accept single-& mnemonic matching label'
  }
  if ([DshTray]::VerifyDialogButton([IntPtr][int64]$fx.otherDialog, [IntPtr][int64]$fx.mnemonicBtn, [int]$fx.pid, $no)) {
    throw 'VerifyDialogButton must reject mismatched mnemonic label'
  }

  [pscustomobject]@{ version = $PSVersionTable.PSVersion.ToString(); ok = $true } | ConvertTo-Json -Compress
  return
}

if ($payload.phase -eq 'verify-destroyed') {
  if ([DshTray]::VerifyDialogButton([IntPtr][int64]$fx.otherDialog, [IntPtr][int64]$fx.otherBtn, [int]$fx.pid, $yes)) {
    throw 'VerifyDialogButton must reject destroyed handle'
  }
  if ([DshTray]::ClickDialogButton([IntPtr][int64]$fx.otherDialog, [IntPtr][int64]$fx.otherBtn, [int]$fx.pid, $yes)) {
    throw 'ClickDialogButton must reject destroyed handle'
  }
  [pscustomobject]@{ version = $PSVersionTable.PSVersion.ToString(); ok = $true } | ConvertTo-Json -Compress
  return
}

if ($payload.phase -eq 'invoke-both') {
  $parts = Get-QuitDecision $dialogEl
  if ($null -eq $parts) { throw 'Get-QuitDecision rejected valid dialog' }
  $first = Invoke-QuitDialogButton $dialogEl $parts.CommandButton_100 ([int]$fx.pid) 'CommandButton_100' $parts.YesLabel
  $second = Invoke-QuitDialogButton $dialogEl $parts.CommandButton_101 ([int]$fx.pid) 'CommandButton_101' $parts.NoLabel
  [pscustomobject]@{ version = $PSVersionTable.PSVersion.ToString(); first = $first; second = $second } | ConvertTo-Json -Compress
  return
}

if ($payload.phase -eq 'invoke-throws-no-replay') {
  $parts = Get-QuitDecision $dialogEl
  if ($null -eq $parts) { throw 'Get-QuitDecision rejected valid dialog' }
  $err = $null
  try {
    $null = Invoke-QuitDialogButton $dialogEl $parts.CommandButton_100 ([int]$fx.pid) 'CommandButton_100' $parts.YesLabel
  } catch {
    $err = $_.Exception.Message
  }
  if ([string]::IsNullOrEmpty($err)) { throw 'Expected post-invoke throw from UIA InvokePattern' }
  [pscustomobject]@{ version = $PSVersionTable.PSVersion.ToString(); threw = $true; message = $err } | ConvertTo-Json -Compress
  return
}

throw "Unknown phase: $($payload.phase)"
`;

test('desktop-restart.ps1 is pure ASCII without BOM and retains Desktop identity and helper guards', async () => {
  const raw = await readFile(SCRIPT_PATH);
  assert.equal(raw.length >= 3 && raw[0] === 0xef && raw[1] === 0xbb && raw[2] === 0xbf, false, 'must not have UTF-8 BOM');
  assert.equal(raw.length >= 2 && ((raw[0] === 0xff && raw[1] === 0xfe) || (raw[0] === 0xfe && raw[1] === 0xff)), false, 'must not have UTF-16 BOM');
  for (let i = 0; i < raw.length; i++) {
    assert.ok(raw[i] <= 0x7f, `non-ASCII byte 0x${raw[i].toString(16)} at offset ${i}`);
  }
  const source = raw.toString('ascii');
  assert.match(source, /function Test-DesktopCommandLine\(/);
  assert.ok(source.includes('!(Test-DesktopCommandLine $main.CommandLine $exe)'));
  assert.ok(source.includes("$node.Path -ne $exe"));
  assert.ok(source.includes("$desktop.ProcessName -ne 'DeepSeek Harness'"));
  assert.ok(source.includes('$node.SessionId -ne $desktop.SessionId'));
  assert.ok(source.includes('$node.StartTime -lt $desktop.StartTime'));
  assert.ok(source.includes("'*\\@deepseek-ai\\dsh-desktop-host\\lib\\index.js*'"));
  assert.ok(source.includes("'desktop-restart-relay.cjs'"));
  assert.ok(source.includes("throw 'not the Desktop Host helper'"));
  const probe = source.match(/^if \(\$Probe\) \{[\s\S]*?^\}/m)?.[0];
  assert.ok(probe && source.indexOf(probe) > source.indexOf("throw 'wrong Desktop process'"));
  assert.ok(source.indexOf(probe) < source.indexOf('[DshTray]::Open('));
  assert.match(probe, /CanReadDesktop\(\).*exit 10[\s\S]*Present\(\$desktop.Id\).*exit 11[\s\S]*exit 12[\s\S]*WriteLine\('ready'\)\s+exit 0/);
  assert.doesNotMatch(probe, /::Open\(|::Dismiss\(|Invoke|Confirm-Idle|Start-Process|PostMessage/);
  assert.match(source, /bool Present\(int pid\) \{ return FindTray\(pid,false\); \}/);
  assert.match(source, /return !open \|\| PostMessage\(/);
  // Native confirmation dialog safety gates: passive mode intact, no global input simulation,
  // TryGetCurrentPattern tried before verified BM_CLICK on ONLY the two native buttons.
  assert.ok(source.includes("if ($ManagedQuit -and ($initial | Where-Object { $_.Current.ClassName -eq '#32770' })) { exit 2 }"));
  assert.ok(source.includes('if (!$decided -and $ManagedQuit -and $dialogs.Count -eq 1 -and $decision.ElapsedMilliseconds -lt 7000)'));
  assert.ok(source.includes("$allow = Confirm-Idle 'confirm'"));
  assert.ok(source.includes('$quit = Get-Invoke $items[1]'));
  assert.match(source, /function Invoke-QuitDialogButton\(/);
  assert.ok(source.includes('TryGetCurrentPattern([Windows.Automation.InvokePattern]::Pattern'));
  assert.ok(source.includes('[DshTray]::VerifyDialogButton('));
  assert.ok(source.includes('[DshTray]::ClickDialogButton('));
  assert.ok(source.includes('0x00F5u'));
  assert.doesNotMatch(source, /SendKeys|keybd_event|mouse_event|SendInput/i);

  const fixtureRaw = await readFile(NATIVE_FIXTURE_PATH);
  assert.equal(fixtureRaw.length >= 3 && fixtureRaw[0] === 0xef && fixtureRaw[1] === 0xbb && fixtureRaw[2] === 0xbf, false, 'fixture must not have UTF-8 BOM');
  for (let i = 0; i < fixtureRaw.length; i++) {
    assert.ok(fixtureRaw[i] <= 0x7f, `fixture non-ASCII byte 0x${fixtureRaw[i].toString(16)} at offset ${i}`);
  }
});

test('Windows: extracted Test-DesktopCommandLine from real desktop-restart.ps1 parses cleanly and enforces strict --updated matching',
  { skip: process.platform !== 'win32', timeout: 25_000 }, async () => {
    const payload = {
      scriptPath: SCRIPT_PATH,
      dialogs: [
        {title:'退出 DeepSeek Harness？',body:'当前正在运行的任务将会中断，且应用关闭期间，定时任务不会运行',yes:'退出',no:'取消',allowed:true},
        {title:'退出 DeepSeek Harness？',body:'应用关闭期间，定时任务不会运行',yes:'退出',no:'取消',allowed:true},
        {title:'Quit DeepSeek Harness?',body:'Running tasks will be interrupted.',yes:'Quit',no:'Cancel',allowed:true},
        {title:'Quit DeepSeek Harness?',body:'Unexpected confirmation',yes:'Quit',no:'Cancel',allowed:false},
        {title:'Quit DeepSeek Harness?',body:'Running tasks will be interrupted.',yes:'Cancel',no:'Quit',allowed:false},
        {title:'退出其他应用？',body:'当前正在运行的任务将会中断',yes:'退出',no:'取消',allowed:false},
      ],
      cases: CASES.map(({ name, cmd, exe }) => ({ name, cmd, exe })),
    };

    const shells = [{ label: 'Windows PowerShell 5.1', exe: PS5_EXE, required: true }];
    shells.push({ label: 'PowerShell 7', exe: 'pwsh.exe', required: false });

    let verifiedCount = 0;
    for (const shell of shells) {
      let report;
      try {
        report = await runPowerShell(shell.exe, payload);
      } catch (error) {
        if (!shell.required && error?.code === 'ENOENT') continue;
        throw error;
      }
      verifiedCount++;
      assert.ok(report.calls >= 1, `${shell.label}: desktop-restart.ps1 must call Test-DesktopCommandLine`);
      assert.equal(report.results.length, CASES.length, `${shell.label}: result count mismatch`);
      for (let i = 0; i < CASES.length; i++) {
        assert.equal(report.results[i].name, CASES[i].name);
        assert.equal(
          report.results[i].actual,
          CASES[i].expected,
          `${shell.label} (${report.version}) failed case "${CASES[i].name}": cmd=${JSON.stringify(CASES[i].cmd)}`,
        );
      }
    }
    assert.ok(verifiedCount >= 1);
  });

test('Windows: extracted native quit-dialog button helper hits off-screen Win32 buttons via BM_CLICK fallback, prefers UIA Invoke without replay, and rejects invalid targets',
  { skip: process.platform !== 'win32', timeout: 60_000 }, async () => {
    const shells = [
      { label: 'Windows PowerShell 5.1', exe: PS5_EXE, required: true },
      { label: 'PowerShell 7', exe: 'pwsh.exe', required: false },
    ];

    async function runShell(shell, payload) {
      try {
        return await runPowerShell(shell.exe, payload, EXTRACT_AND_TEST_NATIVE_PS);
      } catch (error) {
        if (!shell.required && error?.code === 'ENOENT') return null;
        throw error;
      }
    }

    // Scenario A (zh, no-invoke): mirrors live PS 5.1 unsupported InvokePattern on TaskDialog buttons.
    {
      const fixture = await startNativeButtonFixture('zh', 'no-invoke');
      try {
        for (const shell of shells) {
          const rej = await runShell(shell, {
            scriptPath: SCRIPT_PATH,
            phase: 'verify-rejections',
            fixture: fixture.info,
            yes: '退出',
            no: '取消',
            otherYes: 'Quit',
          });
          if (!rej) continue;
          assert.equal(rej.ok, true, `${shell.label}: rejection checks must pass`);
        }

        const beforeClicks = await fixture.command('stats');
        assert.deepEqual(beforeClicks.nativeClicks, {}, 'rejected calls must never click any button');
        assert.deepEqual(beforeClicks.uiaInvokes, {}, 'rejected calls must never invoke UIA');

        await fixture.command('destroy_other');
        const destroyed = await runShell(shells[0], {
          scriptPath: SCRIPT_PATH,
          phase: 'verify-destroyed',
          fixture: fixture.info,
          yes: '退出',
          no: '取消',
          otherYes: 'Quit',
        });
        assert.equal(destroyed.ok, true);

        const hit = await runShell(shells[0], {
          scriptPath: SCRIPT_PATH,
          phase: 'invoke-both',
          fixture: fixture.info,
          yes: '退出',
          no: '取消',
          otherYes: 'Quit',
        });
        assert.equal(hit.first, 'native');
        assert.equal(hit.second, 'native');

        const afterClicks = await fixture.command('stats');
        assert.deepEqual(afterClicks.nativeClicks, {
          [String(fixture.info.btn100)]: 1,
          [String(fixture.info.btn101)]: 1,
        });
        assert.deepEqual(afterClicks.uiaInvokes, {});
      } finally {
        await fixture.close();
      }
    }

    // Scenario B (en, no-invoke): verifies English Quit/Cancel BM_CLICK fallback in PS 7 too.
    {
      const fixture = await startNativeButtonFixture('en', 'no-invoke');
      try {
        let ran = 0;
        for (const shell of shells) {
          const hit = await runShell(shell, {
            scriptPath: SCRIPT_PATH,
            phase: 'invoke-both',
            fixture: fixture.info,
            yes: 'Quit',
            no: 'Cancel',
            otherYes: '退出',
          });
          if (!hit) continue;
          ran++;
          assert.equal(hit.first, 'native', `${shell.label}: expected native BM_CLICK fallback`);
          assert.equal(hit.second, 'native', `${shell.label}: expected native BM_CLICK fallback`);
        }
        assert.ok(ran >= 1);
        const stats = await fixture.command('stats');
        assert.deepEqual(stats.nativeClicks, {
          [String(fixture.info.btn100)]: ran,
          [String(fixture.info.btn101)]: ran,
        });
        assert.deepEqual(stats.uiaInvokes, {});
      } finally {
        await fixture.close();
      }
    }

    // Scenario C (en, uia-ok): TryGetCurrentPattern succeeds -> UIA Invoke runs once, zero BM_CLICK.
    {
      const fixture = await startNativeButtonFixture('en', 'uia-ok');
      try {
        const rej = await runShell(shells[0], {
          scriptPath: SCRIPT_PATH,
          phase: 'verify-rejections',
          fixture: fixture.info,
          yes: 'Quit',
          no: 'Cancel',
          otherYes: '退出',
        });
        assert.equal(rej.ok, true);
        const beforeStats = await fixture.command('stats');
        assert.deepEqual(beforeStats.nativeClicks, {});
        assert.deepEqual(beforeStats.uiaInvokes, {});

        let ran = 0;
        for (const shell of shells) {
          const hit = await runShell(shell, {
            scriptPath: SCRIPT_PATH,
            phase: 'invoke-both',
            fixture: fixture.info,
            yes: 'Quit',
            no: 'Cancel',
            otherYes: '退出',
          });
          if (!hit) continue;
          ran++;
          assert.equal(hit.first, 'uia', `${shell.label}: expected UIA InvokePattern`);
          assert.equal(hit.second, 'uia', `${shell.label}: expected UIA InvokePattern`);
        }
        assert.ok(ran >= 1);

        const afterStats = await fixture.command('stats');
        assert.deepEqual(afterStats.uiaInvokes, {
          [String(fixture.info.btn100)]: ran,
          [String(fixture.info.btn101)]: ran,
        });
        assert.deepEqual(afterStats.nativeClicks, {}, 'must not send BM_CLICK when UIA InvokePattern succeeded');
      } finally {
        await fixture.close();
      }
    }

    // Scenario D (en, uia-throw): UIA Invoke dispatched then throws -> must NOT replay via BM_CLICK.
    {
      const fixture = await startNativeButtonFixture('en', 'uia-throw');
      try {
        let ran = 0;
        for (const shell of shells) {
          const res = await runShell(shell, {
            scriptPath: SCRIPT_PATH,
            phase: 'invoke-throws-no-replay',
            fixture: fixture.info,
            yes: 'Quit',
            no: 'Cancel',
            otherYes: '退出',
          });
          if (!res) continue;
          ran++;
          assert.equal(res.threw, true, `${shell.label}: expected post-invoke error to propagate`);
        }
        assert.ok(ran >= 1);

        const stats = await fixture.command('stats');
        assert.deepEqual(stats.uiaInvokes, { [String(fixture.info.btn100)]: ran });
        assert.deepEqual(stats.nativeClicks, {}, 'must never replay BM_CLICK after UIA Invoke was already sent');
      } finally {
        await fixture.close();
      }
    }
  });
