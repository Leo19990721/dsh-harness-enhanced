#requires -Version 5.1
[CmdletBinding()]
param([switch]$Check, [string]$DesktopInstallDir)
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'desktop-deploy-common.ps1')
$root = Get-DshHome
Assert-OfficeHome $root
$patch = Get-DesktopPatchPath $root -ReadOnly
$desktop = Get-DesktopInstallDir $DesktopInstallDir
$office = Test-Path -LiteralPath (Join-Path (Split-Path -Parent $patch) 'office-profile.json')
if ($office -and -not $Check) {
    Write-Output '办公版不再自动写入隐藏清单。请在模型设置中按本人需要选择。'
    return
}
try { $provider = & (Join-Path $PSScriptRoot 'install-plugins.ps1') -CheckModelProvider } catch { $provider = $null }
if (-not $provider) { Write-Warning 'Harness Enhanced 来源或启用状态未确认，保留本机模型设置。'; exit 2 }
$action = if ($Check) { 'CheckModels' } else { 'OfficeModels' }
$result = Invoke-DesktopPatch -DesktopRoot $desktop -Action $action -Path $patch -HomePatchPath (Join-Path $root 'cordis.patch.yml') -Provider $provider
switch ($result) {
    'aligned' {
        if ($office) { Write-Output '检测到旧显示规则，已保留原文。办公模式下请按实际菜单核对旧模板豁免及个人定制。' }
        else { Write-Output '模型显示规则已对齐。' }
    }
    'updated' { Write-Output '已备份原配置，加入办公模型显示规则；请在本次升级重开后核对可见模型。' }
    'manual' { Write-Warning '保留订阅的手选清单。若需显示新增模型，请由本人核对“自动显示新模型”。'; exit 2 }
    'custom' { Write-Warning '模型规则有定制、停用或不明确的覆盖，保留原设置。'; exit 2 }
    'unavailable' { Write-Warning '请先核对 Harness Enhanced 的版本和启用状态。'; exit 2 }
    'missing' {
        if ($office) { Write-Output '沿用本机模型目录，没有额外隐藏清单。'; return }
        if ($Check) { Write-Output '待应用办公模型显示规则。'; exit 3 }; throw '未保存显示规则。'
    }
    default { throw '未取得模型显示规则的确认结果。' }
}
