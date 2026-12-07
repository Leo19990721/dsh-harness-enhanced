#requires -Version 5.1
<#
.SYNOPSIS
Installs Playwright MCP with Desktop's Node/pnpm and the existing Chrome or Edge.
.DESCRIPTION
Run after Desktop has initialized its profile and has fully quit. If the
profile already configures playwright, keep it as-is.
.PARAMETER DesktopInstallDir
Optional DeepSeek Harness program installation directory.
#>
[CmdletBinding()]
param([string]$DesktopInstallDir)

$ErrorActionPreference = 'Stop'
if ([Environment]::OSVersion.Platform -ne [PlatformID]::Win32NT) { throw '此脚本用于 Windows Desktop。' }
. (Join-Path $PSScriptRoot 'desktop-deploy-common.ps1')
$dshHome = Get-DshHome
$desktopRoot = Get-DesktopInstallDir $DesktopInstallDir
$patch = Get-DesktopPatchPath $dshHome
if ((Invoke-DesktopPatch -DesktopRoot $desktopRoot -Path $patch -Action FindPlaywright) -eq 'present') {
    Write-Host '已有 playwright 配置，已保留。'
    return
}

$runtimeDirs = @(
    (Join-Path $desktopRoot 'resources\runtime\primary-runtime\dependencies'),
    (Join-Path $dshHome 'dsh-runtimes\dsh-primary-runtime\dependencies')
)
$runtime = $runtimeDirs | Where-Object {
    (Test-Path -LiteralPath (Join-Path $_ 'node\bin\node.exe') -PathType Leaf) -and
    (Test-Path -LiteralPath (Join-Path $_ 'pnpm\bin\pnpm.cjs') -PathType Leaf)
} | Select-Object -First 1
if (-not $runtime) { throw '找不到 Desktop 自带的 Node 和 pnpm。请确认 Desktop 已完整安装并启动过一次。' }
$node = Join-Path $runtime 'node\bin\node.exe'
$pnpm = Join-Path $runtime 'pnpm\bin\pnpm.cjs'

function Find-BrowserExe([string]$Executable, [string]$RelativePath) {
    $candidates = @(foreach ($hive in @('HKCU:\Software', 'HKLM:\Software', 'HKLM:\Software\WOW6432Node')) {
        $key = Join-Path $hive "Microsoft\Windows\CurrentVersion\App Paths\$Executable"
        $appPath = Get-Item -LiteralPath $key -ErrorAction SilentlyContinue
        if ($appPath) { $appPath.GetValue('') }
    })
    foreach ($base in @($env:ProgramFiles, ${env:ProgramFiles(x86)}, $env:LOCALAPPDATA)) {
        if ($base) { $candidates += Join-Path $base $RelativePath }
    }
    foreach ($candidate in $candidates) {
        if ($candidate -and (Test-Path -LiteralPath $candidate -PathType Leaf)) { return $candidate }
    }
}

$browser = 'chrome'
$browserExe = Find-BrowserExe 'chrome.exe' 'Google\Chrome\Application\chrome.exe'
if (-not $browserExe) {
    $browser = 'msedge'
    $browserExe = Find-BrowserExe 'msedge.exe' 'Microsoft\Edge\Application\msedge.exe'
}
if (-not $browserExe) { throw '找不到 Chrome 或 Microsoft Edge。请装好其中一个浏览器，再重跑脚本。' }

$toolDir = Join-Path $dshHome 'tools\playwright-mcp'
[void][IO.Directory]::CreateDirectory($toolDir)
Push-Location -LiteralPath $toolDir
try {
    if (-not (Test-Path -LiteralPath (Join-Path $toolDir 'package.json') -PathType Leaf)) {
        # The default init pins npm's latest pnpm and downloads it on the next command.
        & $node $pnpm --dir $toolDir init --no-init-package-manager
        if ($LASTEXITCODE -ne 0) { throw "Playwright MCP 项目初始化失败（退出码 $LASTEXITCODE）。" }
    }
    & $node $pnpm --dir $toolDir add --ignore-scripts '@playwright/mcp'
    if ($LASTEXITCODE -ne 0) { throw "Playwright MCP 安装失败（退出码 $LASTEXITCODE）。" }
} finally {
    Pop-Location
}
$cli = Join-Path $toolDir 'node_modules\@playwright\mcp\cli.js'
if (-not (Test-Path -LiteralPath $cli -PathType Leaf)) { throw 'Playwright MCP 安装目录下缺少 cli.js。' }
& $node $cli --help | Out-Null
if ($LASTEXITCODE -ne 0) { throw "Playwright MCP 的 --help 检查失败（退出码 $LASTEXITCODE）。" }

$browserProfile = Join-Path $dshHome 'browser-profiles\playwright'
$outputDir = Join-Path $dshHome 'artifacts\playwright'
[void][IO.Directory]::CreateDirectory($browserProfile)
[void][IO.Directory]::CreateDirectory($outputDir)
$config = [ordered]@{
    serverName = 'playwright'
    transport = 'stdio'
    command = $node
    args = @(
        $cli, '--browser', $browser, '--executable-path', $browserExe, '--headless',
        '--user-data-dir', $browserProfile, '--output-dir', $outputDir,
        '--output-max-size', '104857600', '--codegen', 'none', '--console-level', 'warning'
    )
    cwd = $toolDir
    startupTimeoutMs = 30000
    toolCallTimeoutMs = 90000
    closeTimeoutMs = 10000
}
Assert-DesktopClosed
if ((Invoke-DesktopPatch -DesktopRoot $desktopRoot -Path $patch -Action AddPlaywright -PlaywrightConfig $config) -eq 'updated') {
    Write-Host "Playwright MCP 已配置，使用 $browser。请手动重开 Desktop 后试用。"
} else {
    Write-Host '已有 playwright 配置，已保留。'
}
