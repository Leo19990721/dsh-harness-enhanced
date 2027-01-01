#requires -Version 7.4
# Post-pack checks for a trusted local build. Does not install plugins, query accounts,
# or modify a live Desktop. Use office-native.ps1 separately for the CLI upgrade matrix.
[CmdletBinding()]
param(
    [Parameter(Mandatory)][string]$Zip,
    [string]$DesktopInstallDir = (Split-Path -Parent $env:DSH_NODE_EXECUTABLE),
    [string]$PreviousKit
)
$ErrorActionPreference = 'Stop'
$zipPath = (Resolve-Path -LiteralPath $Zip).Path
$before = (Get-FileHash -LiteralPath $zipPath).Hash
& node "$PSScriptRoot\office-content.mjs" $zipPath
if ($LASTEXITCODE -ne 0) { throw 'Office archive verification failed' }
$dir = Join-Path ([IO.Path]::GetTempPath()) ('office-verify-' + [guid]::NewGuid().ToString('N'))
$savedKit = $env:OFFICE_VERIFIED_KIT
$savedModules = $env:PSModulePath
try {
    [IO.Compression.ZipFile]::ExtractToDirectory($zipPath, $dir)
    if ((Get-FileHash -LiteralPath $zipPath).Hash -cne $before) { throw 'ZIP changed during verification' }
    & "$PSScriptRoot\office-inventory.ps1" -Kit $dir
    & node "$PSScriptRoot\office-parity.mjs" $dir
    if ($LASTEXITCODE -ne 0) { throw 'Host or policy parity failed' }
    $env:OFFICE_VERIFIED_KIT = $dir
    & node --test --test-name-pattern='office stages' "$PSScriptRoot\safe-idle-upgrade.test.js"
    if ($LASTEXITCODE -ne 0) { throw 'Staged upgrade checks failed' }
    $env:PSModulePath = "$env:SystemRoot\System32\WindowsPowerShell\v1.0\Modules"
    $opts = @('-Kit', $dir, '-DesktopInstallDir', $DesktopInstallDir)
    & "$env:SystemRoot\System32\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -File "$PSScriptRoot\office-slots.ps1" -Kit $dir
    if ($LASTEXITCODE -ne 0) { throw 'Client slot evidence checks failed' }
    & "$env:SystemRoot\System32\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -File "$PSScriptRoot\office-memo.ps1" @opts
    if ($LASTEXITCODE -ne 0) { throw 'Memo migration checks failed' }
    if ($PreviousKit) { $opts += @('-PreviousKit', (Resolve-Path -LiteralPath $PreviousKit).Path) }
    & "$env:SystemRoot\System32\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -File "$PSScriptRoot\office-health.ps1" @opts
    if ($LASTEXITCODE -ne 0) { throw 'Windows PowerShell deployment audit failed' }
    Write-Host "PASS: verified Office release $before"
} finally {
    $env:OFFICE_VERIFIED_KIT = $savedKit
    $env:PSModulePath = $savedModules
    if ([IO.Directory]::Exists($dir)) {
        if ((Resolve-Path -LiteralPath $dir).Path -cne $dir -or (Split-Path $dir -Leaf) -cnotmatch '^office-verify-[a-f0-9]{32}$' -or
            (Get-Item -LiteralPath $dir).LinkType -or (Get-ChildItem -LiteralPath $dir -Recurse -Force -Attributes ReparsePoint)) { throw 'Unexpected verification directory' }
        [IO.Directory]::Delete($dir, $true)
    }
}
