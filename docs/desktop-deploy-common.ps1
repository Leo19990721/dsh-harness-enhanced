#requires -Version 5.1

function Get-DshHome {
    if ([string]::IsNullOrWhiteSpace($env:DSH_HOME)) {
        return (Join-Path $env:USERPROFILE '.dsh')
    }
    return $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($env:DSH_HOME)
}

function Get-DesktopInstallDir([string]$RequestedDir) {
    if ($RequestedDir) {
        $candidates = @($ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($RequestedDir))
    } else {
        $candidates = @(Get-ItemProperty -Path @(
            'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\*',
            'HKLM:\Software\Microsoft\Windows\CurrentVersion\Uninstall\*',
            'HKLM:\Software\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall\*'
        ) -ErrorAction SilentlyContinue | Where-Object DisplayName -eq 'DeepSeek Harness' | ForEach-Object { $_.InstallLocation })
        $candidates += Join-Path $env:LOCALAPPDATA 'Programs\DeepSeek Harness'
        foreach ($programFiles in @($env:ProgramFiles, ${env:ProgramFiles(x86)})) {
            if ($programFiles) { $candidates += Join-Path $programFiles 'DeepSeek Harness' }
        }
    }
    foreach ($candidate in $candidates) {
        if (-not $candidate) { continue }
        $root = $candidate.Trim('"')
        if ((Test-Path -LiteralPath (Join-Path $root 'DeepSeek Harness.exe') -PathType Leaf) -and
            (Test-Path -LiteralPath (Join-Path $root 'resources\app.asar') -PathType Leaf)) {
            return $root
        }
    }
    throw '找不到 DeepSeek Harness Desktop。请先安装 Desktop，或用 -DesktopInstallDir 指定软件安装目录。'
}

function Assert-DesktopClosed {
    if (Get-Process -Name 'DeepSeek Harness' -ErrorAction SilentlyContinue) {
        throw 'Desktop 仍在运行。请从右下角托盘彻底退出 Desktop，再重跑脚本。'
    }
}

function Get-DesktopPatchPath([string]$DshHome) {
    $dir = Join-Path $DshHome 'profiles\desktop'
    $patch = Join-Path $dir 'cordis.patch.yml'
    if (-not (Test-Path -LiteralPath (Join-Path $dir 'package.json') -PathType Leaf) -or
        -not (Test-Path -LiteralPath $patch -PathType Leaf)) {
        throw 'Desktop 尚未初始化。请打开 Desktop 等主界面加载完，从右下角托盘彻底退出，再重跑脚本。'
    }
    Assert-DesktopClosed
    return $patch
}

function Invoke-DesktopPatch {
    param(
        [string]$DesktopRoot,
        [string]$Path,
        [ValidateSet('Normalize', 'FindPlaywright', 'AddPlaywright')][string]$Action,
        [System.Collections.IDictionary]$PlaywrightConfig
    )

    # The bundled standalone node.exe runs pnpm and MCP; only Desktop's Electron Node mode reads app.asar.
    $inputJson = @{ action = $Action; config = $PlaywrightConfig } | ConvertTo-Json -Compress -Depth 5
    $js = @'
const fs = require('node:fs');
const path = require('node:path');
const { createRequire } = require('node:module');
const { pathToFileURL } = require('node:url');
const load = createRequire(path.join(process.argv[2], 'package.json'));
const file = process.argv[3];
const { isDeepStrictEqual } = require('node:util');

async function update() {
  const yaml = load('yaml');
  function parse(text) {
    const doc = yaml.parseDocument(text, {
      prettyErrors: false,
      customTags: [{ tag: 'tag:yaml.org,2002:js', resolve: value => value }]
    });
    if (doc.errors.length) throw new Error(`Invalid YAML (${doc.errors[0].code})`);
    if (!yaml.isSeq(doc.contents) || !doc.contents.items.every(yaml.isMap)) {
      throw new Error('Expected a YAML sequence of Cordis patches');
    }
    return doc;
  }
  function findPlaywright(doc) {
    let found;
    yaml.visit(doc, { Map(_key, node) {
      const config = node.get('config', true);
      const mapping = yaml.isAlias(config) ? config.resolve(doc) : config;
      if (node.get('id') === 'mcp-playwright' ||
          (node.get('name') === '@deepseek-ai/dsh-mcp-client' && mapping?.get?.('serverName') === 'playwright')) {
        found = node;
        return yaml.visit.BREAK;
      }
    } });
    return found;
  }
  if (input.action === 'FindPlaywright') {
    return findPlaywright(parse(fs.readFileSync(file, 'utf8'))) ? 'present' : 'missing';
  }

  const { withFileLock, writeFileAtomic } = await import(pathToFileURL(load.resolve('@deepseek-ai/dsh-atomic-write')).href);
  return withFileLock(path.join(path.dirname(file), 'package.json'), async () => {
    const source = fs.readFileSync(file, 'utf8');
    const doc = parse(source);
    const root = doc.contents;
    const eol = source.includes('\r\n') ? '\r\n' : '\n';
    let next;
    if (input.action === 'Normalize') {
      if (root.items.length) return 'unchanged';
      // Keep the stock comments byte-for-byte. The Windows MCP installer appends a block at column zero.
      const [start, end] = root.range;
      const lineStart = source.lastIndexOf('\n', start - 1) + 1;
      const prefix = source.slice(lineStart, start).replace(/\uFEFF/g, '').trimEnd();
      if (source.slice(start, end) === '[]' && !prefix) {
        next = source.slice(0, lineStart).replace(/^\uFEFF/, '') + '- insert: []' + source.slice(end);
      } else {
        root.flow = false;
        root.add(doc.createNode({ insert: [] }));
        next = doc.toString().replace(/\n/g, eol);
      }
    } else {
      if (findPlaywright(doc)) return 'present';
      const row = { id: 'mcp-playwright', name: '@deepseek-ai/dsh-mcp-client', config: input.config };
      const addition = new yaml.Document([{ insert: [row] }]);
      yaml.visit(addition, { Scalar(_key, scalar) {
        if (typeof scalar.value === 'string' && path.win32.isAbsolute(scalar.value)) {
          scalar.type = yaml.Scalar.QUOTE_SINGLE;
        }
      } });
      const only = root.items.length === 1 ? root.items[0] : null;
      const placeholder = only?.items.length === 1 && only.get('insert', true);
      if (root.flow || (yaml.isSeq(placeholder) && placeholder.items.length === 0)) {
        // Empty lists (or a flow root) must become a block list before adding a block.
        root.flow = false;
        if (!root.items.length || !yaml.isSeq(placeholder) || placeholder.items.length) {
          root.add(addition.contents.items[0]);
        } else {
          placeholder.flow = false;
          placeholder.add(addition.contents.items[0].get('insert', true).items[0]);
        }
        next = doc.toString({ lineWidth: 0 }).replace(/\n/g, eol);
      } else {
        // Append after trailing managed comments, but before an explicit YAML document end.
        const [start, , end] = root.range;
        const endMarker = /^\.\.\.(?=[ \t\r\n]|$)/m.exec(source.slice(end));
        const offset = endMarker ? end + endMarker.index : source.length;
        const before = source.slice(0, offset);
        const indent = ' '.repeat(start - (source.lastIndexOf('\n', start - 1) + 1));
        const block = addition.toString({ lineWidth: 0 }).trimEnd().split('\n').map(line => indent + line).join(eol);
        next = (before.endsWith('\n') ? before : before + eol) + block + eol + source.slice(offset);
      }
    }
    next = next.replace(/^\uFEFF/, '');
    const validated = parse(next);
    if (input.action === 'AddPlaywright' &&
        !isDeepStrictEqual(findPlaywright(validated)?.get('config', true)?.toJSON(), input.config)) {
      throw new Error('Playwright config did not round-trip');
    }
    await writeFileAtomic(file, next, { mode: 0o600 });
    return 'updated';
  });
}

update().then(status => console.log(status)).catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
'@
    $asar = Join-Path $DesktopRoot 'resources\app.asar\dsh'
    $start = New-Object System.Diagnostics.ProcessStartInfo
    $start.FileName = Join-Path $DesktopRoot 'DeepSeek Harness.exe'
    $start.Arguments = '- "{0}" "{1}"' -f $asar, $Path
    $start.EnvironmentVariables['ELECTRON_RUN_AS_NODE'] = '1'
    $start.UseShellExecute = $false
    $start.CreateNoWindow = $true
    $start.RedirectStandardInput = $true
    $start.RedirectStandardOutput = $true
    $start.RedirectStandardError = $true
    $start.StandardOutputEncoding = [Text.Encoding]::UTF8
    $start.StandardErrorEncoding = [Text.Encoding]::UTF8
    $process = [Diagnostics.Process]::Start($start)
    try {
        $stderr = $process.StandardError.ReadToEndAsync()
        $stdout = $process.StandardOutput.ReadToEndAsync()
        $bytes = [Text.Encoding]::UTF8.GetBytes("const input = $inputJson;`n$js")
        $process.StandardInput.BaseStream.Write($bytes, 0, $bytes.Length)
        $process.StandardInput.Close()
        $process.WaitForExit()
        if ($process.ExitCode -ne 0) {
            throw "Desktop 的 YAML 检查或写入失败：$($stderr.GetAwaiter().GetResult().Trim())"
        }
        return $stdout.GetAwaiter().GetResult().Trim()
    } finally {
        $process.Dispose()
    }
}
