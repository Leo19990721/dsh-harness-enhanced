#requires -Version 5.1
<#
.SYNOPSIS
Checks, installs or repairs the office Playwright MCP configuration.
.DESCRIPTION
-Check does not install anything, write configuration or launch a browser. For changes,
quit Desktop from the tray first. Custom/disabled entries and existing browser data are preserved.
.PARAMETER DesktopInstallDir
Optional DeepSeek Harness program installation directory.
.PARAMETER Check
Report static readiness; return nonzero if absent, customized or in need of attention.
#>
[CmdletBinding()]
param([string]$DesktopInstallDir, [switch]$Check)

$ErrorActionPreference = 'Stop'
if ([Environment]::OSVersion.Platform -ne [PlatformID]::Win32NT) { throw '此脚本用于 Windows Desktop。' }
. (Join-Path $PSScriptRoot 'desktop-deploy-common.ps1')

function Find-OfficeBrowser([string]$Channel) {
    if ($Channel -eq 'chrome') { $relative = 'Google\Chrome\Application\chrome.exe' }
    else { $relative = 'Microsoft\Edge\Application\msedge.exe' }
    $exe = "$Channel.exe"
    $candidates = @(foreach ($hive in @('HKCU:\Software', 'HKLM:\Software', 'HKLM:\Software\WOW6432Node')) {
        $key = Get-Item -LiteralPath "$hive\Microsoft\Windows\CurrentVersion\App Paths\$exe" -ErrorAction SilentlyContinue
        if ($key) { $key.GetValue('') }
    })
    foreach ($base in @($env:ProgramFiles, ${env:ProgramFiles(x86)}, $env:LOCALAPPDATA)) {
        if ($base) { $candidates += Join-Path $base $relative }
    }
    foreach ($candidate in $candidates) {
        if (-not $candidate) { continue }
        $candidate = [Environment]::ExpandEnvironmentVariables($candidate.Trim().Trim('"'))
        if ($candidate -match '^[A-Za-z]:[\\/]' -and (Split-Path -Leaf $candidate) -eq $exe -and
            (Test-Path -LiteralPath $candidate -PathType Leaf)) { return [IO.Path]::GetFullPath($candidate) }
    }
}

function Get-OfficeRuntime([string]$DesktopRoot, [string]$DshHome) {
    foreach ($dir in @((Join-Path $DesktopRoot 'resources\runtime\primary-runtime\dependencies'),
        (Join-Path $DshHome 'dsh-runtimes\dsh-primary-runtime\dependencies'))) {
        $node = Join-Path $dir 'node\bin\node.exe'
        if (-not (Test-Path -LiteralPath $node -PathType Leaf)) { continue }
        $pnpm = @('pnpm\bin\pnpm.cjs', 'pnpm\bin\pnpm.mjs') | ForEach-Object {
            $p = Join-Path $dir $_
            if (Test-Path -LiteralPath $p -PathType Leaf) { $p }
        } | Select-Object -First 1
        [pscustomobject]@{ Node = $node; Pnpm = $pnpm }
    }
}

function Get-OfficePackageState([string]$ToolDir) {
    if (-not (Test-Path -LiteralPath $ToolDir)) { return 'absent' }
    $dir = Get-Item -LiteralPath $ToolDir -Force
    if (-not $dir.PSIsContainer -or $dir.Attributes -band [IO.FileAttributes]::ReparsePoint) { return 'custom' }
    $manifest = Join-Path $ToolDir 'package.json'
    if (-not (Test-Path -LiteralPath $manifest -PathType Leaf)) { return 'custom' }
    try { $project = [IO.File]::ReadAllText($manifest) | ConvertFrom-Json }
    catch { return 'custom' }
    $dep = $project.dependencies
    $declared = if ($dep) { $dep.'@playwright/mcp' }
    $exact = $dep -and @($dep.PSObject.Properties).Count -eq 1 -and $dep.'@playwright/mcp' -match '^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$'
    $owned = $project.name -ceq 'dsh-office-playwright-mcp' -and $project.private -eq $true -and $project.dshOfficePlaywright -eq 1 -and
        @($project.PSObject.Properties.Name | Where-Object { $_ -cnotin @('name', 'private', 'dshOfficePlaywright', 'dependencies') }).Count -eq 0 -and
        (-not $project.PSObject.Properties['dependencies'] -or $exact) -and
        @(Get-ChildItem -LiteralPath $ToolDir -Force | Where-Object { ($_.Attributes -band [IO.FileAttributes]::ReparsePoint) -or
            $_.Name -cnotin @('package.json', 'pnpm-lock.yaml', 'node_modules', '.dsh-package') }).Count -eq 0
    $legacy = $project.name -ceq 'playwright-mcp' -and $declared -and @($dep.PSObject.Properties).Count -eq 1 -and
        -not $project.devDependencies -and -not $project.optionalDependencies
    $installed = Join-Path $ToolDir 'node_modules\@playwright\mcp'
    if (($owned -or $legacy) -and $declared -and (Test-Path -LiteralPath (Join-Path $installed 'cli.js') -PathType Leaf)) {
        try {
            $mcp = [IO.File]::ReadAllText((Join-Path $installed 'package.json')) | ConvertFrom-Json
            if ($mcp.name -ceq '@playwright/mcp' -and $mcp.bin.'playwright-mcp' -ceq 'cli.js' -and
                (-not $owned -or $mcp.version -ceq $dep.'@playwright/mcp')) {
                if ($owned) { return 'owned-ready' }
                return 'existing-ready'
            }
        } catch { }
    }
    if ($owned) { return 'owned-incomplete' }
    return 'custom'
}

function New-OfficePackageStage([string]$Stage) {
    $seed = "$Stage.seed-$([guid]::NewGuid().ToString('N'))"
    [void][IO.Directory]::CreateDirectory($seed)
    try {
        [IO.File]::WriteAllText((Join-Path $seed 'package.json'), '{"name":"dsh-office-playwright-mcp","private":true,"dshOfficePlaywright":1}')
        # Do not claim an existing directory (even an empty one). Both renames must be no-replace.
        [IO.Directory]::Move($seed, $Stage)
    } finally {
        if ([IO.Directory]::Exists($seed)) { [IO.Directory]::Delete($seed, $true) }
    }
}

function Install-OfficePackage($Runtime, [string]$ToolDir) {
    if (-not $Runtime.Pnpm) { throw '当前 Desktop 运行时缺少 pnpm。请确认 Desktop 安装完整；不会改用全局 npm。' }
    $manifest = Join-Path $ToolDir 'package.json'
    if ((Get-OfficePackageState $ToolDir) -ne 'owned-incomplete') { throw '依赖目录在检查后发生变化，已停止安装。请重跑 -Check。' }
    $project = [IO.File]::ReadAllText($manifest) | ConvertFrom-Json
    $cache = Join-Path $ToolDir '.dsh-package'
    $lock = Join-Path $ToolDir 'pnpm-lock.yaml'
    if (Test-Path -LiteralPath $lock -PathType Leaf) {
        # A lock without the manifest dependency can be the result of interrupted first install.
        # Never discard or regenerate a lock automatically.
        if (-not $project.dependencies) { throw 'Playwright 安装中断，锁文件和清单不一致。已保留现场，请让维护人员核对后再重试。' }
        $install = 'install --frozen-lockfile'
    } elseif ($project.dependencies) {
        $install = 'add --save-exact "@playwright/mcp@' + $project.dependencies.'@playwright/mcp' + '"'
    } else { $install = 'add --save-exact "@playwright/mcp@0.0.87"' }
    $start = New-Object Diagnostics.ProcessStartInfo
    $start.FileName = $Runtime.Node
    $start.WorkingDirectory = $ToolDir
    # A hoisted project has no pnpm package junctions referring to the staging path after rename.
    $start.Arguments = '"{0}" --dir "{1}" {2} --ignore-scripts --node-linker=hoisted --config.manage-package-manager-versions=false --config.fetch-retries=0 --store-dir "{3}"' -f $Runtime.Pnpm, $ToolDir, $install, (Join-Path $cache 'store')
    $start.UseShellExecute = $false
    $start.CreateNoWindow = $true
    $start.RedirectStandardOutput = $true
    $start.RedirectStandardError = $true
    $start.EnvironmentVariables['PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD'] = '1'
    # Respect the Windows trust store for enterprise TLS without disabling certificate checks.
    if (-not $start.EnvironmentVariables.ContainsKey('NODE_USE_SYSTEM_CA')) { $start.EnvironmentVariables['NODE_USE_SYSTEM_CA'] = '1' }
    $start.EnvironmentVariables.Remove('NODE_OPTIONS')
    $start.EnvironmentVariables.Remove('NODE_PATH')
    $start.EnvironmentVariables.Remove('ELECTRON_RUN_AS_NODE')
    $start.EnvironmentVariables['XDG_CACHE_HOME'] = Join-Path $cache 'cache'
    $start.EnvironmentVariables['XDG_DATA_HOME'] = Join-Path $cache 'data'
    $process = [Diagnostics.Process]::Start($start)
    try {
        $stdout = $process.StandardOutput.ReadToEndAsync()
        $stderr = $process.StandardError.ReadToEndAsync()
        if (-not $process.WaitForExit(180000)) {
            if (-not $process.HasExited) { $process.Kill() }
            throw 'Playwright MCP 依赖安装超时，未发布配置。请检查单位允许的 npm 源、代理或网络后重试。'
        }
        if ($process.ExitCode -ne 0) {
            # pnpm errors may contain credentials. Print only recognizable diagnostic codes.
            $message = $stdout.GetAwaiter().GetResult() + $stderr.GetAwaiter().GetResult()
            $codes = @([regex]::Matches($message, '\b(?:ERR_PNPM_[A-Z0-9_]+|EAI_AGAIN|ENOTFOUND|ECONNREFUSED|ETIMEDOUT|ECONNRESET|EACCES|EPERM)\b') | ForEach-Object Value | Sort-Object -Unique)
            throw "Playwright MCP 依赖安装失败（退出码 $($process.ExitCode) $($codes -join ', ')），未发布配置。请检查 npm 源、单位允许的代理或网络后重试。"
        }
    } finally { $process.Dispose() }
    if ((Get-OfficePackageState $ToolDir) -ne 'owned-ready') { throw '安装结束，但 Playwright MCP 清单或入口校验未通过，未发布配置。' }
}

function Invoke-OfficePlaywrightSetup {
    $dshHome = Get-DshHome
    $desktopRoot = Get-DesktopInstallDir $DesktopInstallDir
    $profile = Join-Path $dshHome 'profiles\desktop'
    $patch = Join-Path $profile 'cordis.patch.yml'
    if (-not (Test-Path -LiteralPath (Join-Path $profile 'package.json') -PathType Leaf) -or
        -not (Test-Path -LiteralPath $patch -PathType Leaf)) {
        throw 'Desktop 尚未初始化。请打开 Desktop 等主界面加载，再运行检查。'
    }
    $inspectArgs = @{ DesktopRoot = $desktopRoot; Path = $patch; HomePatchPath = (Join-Path $dshHome 'cordis.patch.yml') }
    $seen = Invoke-DesktopPatch @inspectArgs -Action InspectPlaywright | ConvertFrom-Json
    if ($seen.state -eq 'custom') {
        $diagnosis = switch ($seen.reason) {
            'home-patch' { 'DSH 主目录补丁有 Playwright 条目或覆盖' }
            'multiple' { '发现多个 Playwright 条目或覆盖' }
            'bundle-patch' { '已有启用的插件包提供 Playwright，或含不能安全判定的 MCP 配置' }
            'bundle-unknown' { '已选插件包的声明或配置无法静态核对' }
            default { '发现已有自定义、禁用或无法确认所有权的 Playwright 配置' }
        }
        Write-Warning "$diagnosis，已保留且未执行其中的命令。请在 Desktop 的 MCP 或连接器页面及相应补丁核对。"
        return 2
    }
    $toolDir = Join-Path $dshHome 'tools\playwright-mcp'
    $browserProfile = Join-Path $dshHome 'browser-profiles\playwright'
    $outputDir = Join-Path $dshHome 'artifacts\playwright'
    $managed = $seen.state -eq 'managed'
    $state = Get-OfficePackageState $toolDir
    if ($state -eq 'custom' -or ($managed -and $state -eq 'absent') -or (-not $managed -and $state -eq 'existing-ready')) {
        throw 'Playwright MCP 依赖目录缺失或归属不明。未安装、重建或覆盖依赖；请由维护人员核对 tools\playwright-mcp。'
    }
    # Do not hand off an existing browser data directory to a newly chosen channel.
    if (-not $managed -and ((Test-Path -LiteralPath $browserProfile) -or (Test-Path -LiteralPath $outputDir))) {
        throw '已有 Playwright 浏览器目录或产物目录，但没有可确认归属的配置。已保留原目录，不会接管、迁移或重建。'
    }
    foreach ($dir in @((Split-Path -Parent $toolDir), (Split-Path -Parent $browserProfile),
        (Split-Path -Parent $outputDir), $browserProfile, $outputDir)) {
        if (Test-Path -LiteralPath $dir) {
            $item = Get-Item -LiteralPath $dir -Force
            if (-not $item.PSIsContainer -or $item.Attributes -band [IO.FileAttributes]::ReparsePoint) {
                throw 'Playwright 浏览器目录或产物目录被文件占用或重定向，请核对后重试。'
            }
        }
    }
    $runtimes = @(Get-OfficeRuntime $desktopRoot $dshHome)
    if (-not $runtimes.Count) { throw '找不到 Desktop 自带的 Node。请确认 Desktop 已完整安装。' }
    if ($managed) {
        $channel = $seen.config.args[2]
        $exe = $seen.config.args[4]
        if (-not (Test-Path -LiteralPath $exe -PathType Leaf)) { $exe = Find-OfficeBrowser $channel }
        if (-not $exe) { throw "原用 $channel 已找不到。请修复同一浏览器，本脚本不会让另一浏览器接管现有目录。" }
        # Prefer the runtime belonging to the selected Desktop; preserve its equivalent standalone fallback.
        $runtime = $runtimes[0]
    } else {
        $channel = 'chrome'
        $exe = Find-OfficeBrowser $channel
        if (-not $exe) { $channel = 'msedge'; $exe = Find-OfficeBrowser $channel }
        if (-not $exe) { throw '找不到已安装的 Chrome 或 Microsoft Edge，不会自动下载安装浏览器。' }
        $runtime = $runtimes[0]
    }
    if ($state -in @('absent', 'owned-incomplete') -and -not $runtime.Pnpm) {
        $runtime = $runtimes | Where-Object Pnpm | Select-Object -First 1
        if (-not $runtime) { throw '找不到 Desktop 自带的 pnpm，未安装依赖。' }
    }
    $ready = $state -in @('owned-ready', 'existing-ready')
    $cli = Join-Path $toolDir 'node_modules\@playwright\mcp\cli.js'
    if ($managed -and $seen.wrapped -and $ready -and $seen.config.command -ieq $runtime.Node -and $seen.config.args[4] -ieq $exe) {
        Write-Host "Playwright MCP 托管配置、运行时、依赖入口和 $channel 路径检查通过；未改动配置、未启动浏览器。"
        if (-not (Test-Path -LiteralPath $browserProfile -PathType Container)) {
            Write-Host '浏览器专用目录尚不存在；未创建。首次实际使用前可确认无需恢复旧目录或登录态。'
        }
        return
    }
    if ($Check) {
        if (-not $managed) { throw '尚未配置 Playwright MCP。首次安装请退出 Desktop 后运行本脚本（不加 -Check）。' }
        if (-not $ready) { throw '托管依赖安装未完成。请退出 Desktop 后重跑本脚本（不加 -Check）。' }
        throw 'Playwright MCP 需要更新托管启动器、Desktop Node 或浏览器路径。请退出 Desktop 后重跑本脚本（不加 -Check）。'
    }

    Assert-DesktopClosed
    $stage = "$toolDir.dsh-stage"
    $probeTool = $toolDir
    if ($state -eq 'absent') {
        $stageState = Get-OfficePackageState $stage
        if ($stageState -eq 'absent') {
            [void][IO.Directory]::CreateDirectory((Split-Path -Parent $toolDir))
            New-OfficePackageStage $stage
            $stageState = Get-OfficePackageState $stage
        }
        if ($stageState -eq 'owned-incomplete') { Install-OfficePackage $runtime $stage }
        elseif ($stageState -ne 'owned-ready') { throw 'Playwright 安装暂存目录归属不明，已保留。请让维护人员核对 tools\playwright-mcp.dsh-stage。' }
        $probeTool = $stage
    } elseif (-not $ready) { Install-OfficePackage $runtime $toolDir }
    $config = [ordered]@{
        serverName = 'playwright'; transport = 'stdio'; command = $runtime.Node
        args = @($cli, '--browser', $channel, '--executable-path', $exe, '--headless',
            '--user-data-dir', $browserProfile, '--output-dir', $outputDir,
            '--output-max-size', '104857600', '--codegen', 'none', '--console-level', 'warning')
        cwd = $toolDir; startupTimeoutMs = 30000; toolCallTimeoutMs = 90000; closeTimeoutMs = 10000
    }
    $temp = Join-Path ([IO.Path]::GetTempPath()) ('dsh-office-playwright-probe-' + [guid]::NewGuid().ToString('N'))
    [void][IO.Directory]::CreateDirectory($temp)
    try {
        $probe = @{ command = $config.command; cwd = $probeTool; args = $config.args.Clone() }
        $probe.args[0] = Join-Path $probeTool 'node_modules\@playwright\mcp\cli.js'
        $probe.args[7] = Join-Path $temp 'browser'
        $probe.args[9] = Join-Path $temp 'output'
        if ((Invoke-DesktopPatch -DesktopRoot $desktopRoot -Action ProbePlaywright -PlaywrightConfig $probe) -ne 'verified') {
            throw 'Playwright MCP 无头验证未完成，未发布配置。'
        }
    } finally {
        try { [IO.Directory]::Delete($temp, $true) } catch { Write-Warning "未能清理临时验证目录：$temp" }
    }
    Assert-DesktopClosed
    if ($probeTool -eq $stage) {
        $now = Invoke-DesktopPatch @inspectArgs -Action InspectPlaywright | ConvertFrom-Json
        if ($now.revision -cne $seen.revision -or $now.state -ne 'missing') {
            Write-Warning '配置在安装时发生变化。未覆盖配置，也未发布依赖；保留已验证的暂存依赖。请用 -Check 核对。'
            return 2
        }
        if ((Get-OfficePackageState $stage) -ne 'owned-ready') { throw '暂存依赖在验证后发生变化，未发布。' }
        if ((Get-OfficePackageState $toolDir) -ne 'absent') { throw '依赖目标目录已有内容，未覆盖。' }
        [IO.Directory]::Move($stage, $toolDir)
        if ((Get-OfficePackageState $toolDir) -ne 'owned-ready') { throw '依赖发布后入口校验失败，未发布配置。' }
    }
    $action = if ($managed) { 'RepairPlaywright' } else { 'AddPlaywright' }
    $result = Invoke-DesktopPatch @inspectArgs -Action $action -PlaywrightConfig $config -ExpectedRevision $seen.revision
    if ($result -eq 'updated') {
        Write-Host "Playwright MCP 已通过隔离无头验证并写入配置，使用 $channel。请手动打开 Desktop 后试用。"
    } elseif ($result -eq 'unchanged') {
        Write-Host "Playwright MCP 依赖已恢复并通过隔离无头验证，无需改写配置。请手动打开 Desktop 后试用。"
    } else {
        Write-Warning '配置在检查后发生变化，未覆盖。请先用 -Check 核对，再决定是否重试。'
        return 2
    }
}

if ($Check) { exit (Invoke-OfficePlaywrightSetup) }
# Serialize this script's installer without affecting read-only checks or other profiles.
$sha256 = [Security.Cryptography.SHA256]::Create()
try { $name = [Convert]::ToBase64String($sha256.ComputeHash([Text.Encoding]::UTF8.GetBytes((Get-DshHome).ToLowerInvariant()))) }
finally { $sha256.Dispose() }
$mutex = New-Object Threading.Mutex($false, ('Local\DSHOfficePlaywright-' + $name.Replace('/', '_')))
$locked = $false
try {
    try { $locked = $mutex.WaitOne(0) } catch [Threading.AbandonedMutexException] { $locked = $true }
    if (-not $locked) { throw '另一条 Playwright 办公配置命令正在运行；请等其结束再重试。' }
    $result = Invoke-OfficePlaywrightSetup
} finally {
    if ($locked) { $mutex.ReleaseMutex() }
    $mutex.Dispose()
}
exit $result
