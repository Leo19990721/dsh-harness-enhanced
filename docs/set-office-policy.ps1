#requires -Version 5.1
# Only for an expressly requested Office install or migration. No plugin code runs here.
[CmdletBinding()]
param([string]$DesktopInstallDir, [switch]$Check)
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'desktop-deploy-common.ps1')
$root = Get-DshHome
Assert-OfficeHome $root
$patch = Get-DesktopPatchPath $root -ReadOnly
$desktop = Get-DesktopInstallDir $DesktopInstallDir
$action = if ($Check) { 'CheckOfficePolicy' } else { 'SetOfficePolicy' }
try {
    $result = Invoke-DesktopPatch -DesktopRoot $desktop -Path $patch -HomePatchPath (Join-Path $root 'cordis.patch.yml') -Action $action | ConvertFrom-Json
} catch { throw '无法核对办公标记或已有配置，保留原件。请核实本机 Desktop 数据目录、文件类型和访问权限。' }
if (-not $result.office -or -not $result.market) { throw '未取得办公策略状态。' }
if ($Check) { return $result }
if ($result.office -ne 'ready') { throw '办公标记未就绪；请先核对已有配置。' }
if ($result.created -contains 'office') { Write-Host '已设置办公模式。升级后请保存工作，正常重开 Desktop 一次，再验收新策略。' }
else { Write-Host '已核对办公模式标记。' }
if ($result.market -eq 'ready') { Write-Host '已核对市场策略：关闭使用统计、赞助推广。' }
else { Write-Warning '市场策略由本机或单位另行管理，保留原配置。请核对统计和推广是否关闭。' }
