#requires -Version 5.1
# Office kit only. Never used by an online plugin upgrade or the personal profile sync.
[CmdletBinding()]
param([string]$DesktopInstallDir)
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'desktop-deploy-common.ps1')
$desktop = Get-DesktopInstallDir $DesktopInstallDir
Assert-OfficeDesktop $desktop
$root = Get-DshHome
$null = Get-DesktopPatchPath $root
Assert-OfficeHome $root
function Invoke-OfficeSteps {
    $failed = @()
    $preserved = @()
    $steps = @(
        @{ Name = '办公插件'; File = 'install-plugins.ps1'; Options = @('-Profile', 'office', '-Install', '-DesktopInstallDir', $desktop) },
        @{ Name = '模型清单'; File = 'update-office-models.ps1'; Options = @('-DesktopInstallDir', $desktop) },
        @{ Name = '隔离浏览器'; File = 'setup-playwright-office.ps1'; Options = @('-DesktopInstallDir', $desktop) },
        @{ Name = '办公规则'; File = 'update-office-rules.ps1'; Options = @() }
    )
    foreach ($step in $steps) {
        if ($step.File -eq 'update-office-models.ps1' -and ($failed.Count -or $preserved.Count)) {
            Write-Warning '插件尚未确认，暂不写模型清单。'
            continue
        }
        Assert-DesktopClosed
        $options = $step.Options
        $file = Join-Path $PSScriptRoot $step.File
        Write-Host "`n── $($step.Name) ──"
        & "$env:SystemRoot\System32\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -ExecutionPolicy Bypass -File $file @options
        if ($LASTEXITCODE -eq 2) { $preserved += $step.Name }
        elseif ($LASTEXITCODE -ne 0) { $failed += $step.Name }
    }
    if ($preserved.Count) {
        Write-Host "`n保留原设置，尚未确认就绪：$($preserved -join '、')。请看对应说明，核对原有配置。" -ForegroundColor Yellow
    }
    if ($failed.Count) {
        Write-Host "`n尚需处理：$($failed -join '、')。请先看对应提示；修复后重新运行本入口，已对齐项目会复用。" -ForegroundColor Yellow
        exit 1
    }
    if ($preserved.Count) { exit 2 }
    Write-Host "`n已完成本机配置。现在打开 Desktop，在办公工作区验证插件和浏览器。" -ForegroundColor Green
    Write-Host '有需要时再启用桌控、登录模型账号；以 Desktop 实际运行结果为准。'
}

# Two double-clicks must not race on one profile, including the CLI and rule stages.
$sha = [Security.Cryptography.SHA256]::Create()
try { $id = [BitConverter]::ToString($sha.ComputeHash([Text.Encoding]::UTF8.GetBytes($root.TrimEnd('\', '/').ToLowerInvariant()))) }
finally { $sha.Dispose() }
$mutex = New-Object Threading.Mutex($false, ('Local\DSHOfficeUpdate-' + $id))
$locked = $false
try {
    try { $locked = $mutex.WaitOne(0) } catch [Threading.AbandonedMutexException] { $locked = $true }
    if (-not $locked) { throw '这台电脑已经在更新办公配置。请查看先打开的更新窗口，不要重复运行。' }
    Invoke-OfficeSteps
} finally {
    if ($locked) { $mutex.ReleaseMutex() }
    $mutex.Dispose()
}
