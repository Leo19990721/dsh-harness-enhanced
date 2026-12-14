import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const SCRIPT_PATH = fileURLToPath(new URL('../desktop-restart.ps1', import.meta.url));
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

function runPowerShell(executable, payload) {
  return new Promise((resolve, reject) => {
    const encoded = Buffer.from(EXTRACT_AND_TEST_PS, 'utf16le').toString('base64');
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
});

test('Windows: extracted Test-DesktopCommandLine from real desktop-restart.ps1 parses cleanly and enforces strict --updated matching',
  { skip: process.platform !== 'win32', timeout: 25_000 }, async () => {
    const ps5 = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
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

    const shells = [{ label: 'Windows PowerShell 5.1', exe: ps5, required: true }];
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
