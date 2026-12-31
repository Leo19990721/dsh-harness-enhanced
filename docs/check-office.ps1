#requires -Version 5.1
# Static, offline audit. No profile mutation, account queries, browser launch or plugin execution.
[CmdletBinding()]
param([switch]$Json, [string]$DesktopInstallDir)
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'desktop-deploy-common.ps1')
$root = Get-DshHome
Assert-OfficeHome $root
$desktop = Get-DesktopInstallDir $DesktopInstallDir
$patch = Get-DesktopPatchPath $root -ReadOnly
try {
    $raw = Invoke-DesktopPatch -Action CheckOffice -DesktopRoot $desktop -Path $patch -HomePatchPath (Join-Path $root 'cordis.patch.yml')
    $audit = $raw | ConvertFrom-Json
    if ($audit.scope -ne 'disk-and-selection' -or -not $audit.checks) { throw 'No audit result' }
} catch {
    throw '无法静态核对。请确认介质已完整解压、宿主可读取插件清单，再用 Desktop 核查实际运行项。'
}
if ($Json) { Write-Output $raw; return }
Write-Host '办公版静态自检：仅核对介质、实装文件和配置，实际运行需在 Desktop 中确认。'
foreach ($entry in $audit.checks) {
    $name = $entry.name
    $items = @($audit.issues | Where-Object { $_.StartsWith($name + ':') })
    if ($items) { Write-Warning ($items -join '，') }
    else { Write-Host ("{0} {1}：已核对 {2} 个文件。" -f $name,$entry.target,$entry.files.count) }
}
if ($audit.issues -contains 'other-layer-unreadable') { Write-Warning '有其他配置层无法读取，请在插件管理中检查实际加载。' }
if ($audit.policy.office -ne 'ready') { Write-Warning '办公保护标记缺失或有定制，不能认定已限制跨项目访问、自动切换账号和后台整理。' }
if ($audit.policy.market -ne 'ready') { Write-Warning '市场策略缺失、另有配置或受组织管理，请核对统计和赞助是否关闭。' }
if ($audit.policy.office -eq 'ready' -and $audit.policy.market -eq 'ready') { Write-Host '已核对办公标记和市场策略文件。首次应用后请正常重开，再确认插件实载。' }
if ($audit.policy.exceptions.Count) { Write-Warning ("保留本机选择，请核对是否符合单位要求：" + ($audit.policy.exceptions -join '、')) }
if (-not $audit.agyFound) { Write-Host '可选 Google：常用位置未找到 agy.exe；若需使用，请在 Google Antigravity 管理页重新检查自定义路径或安装官方 CLI。' }
if ($audit.bridge -ne 'selected') { Write-Host '可选 Windows MCP 桥接未确认启用。需要时再按插件页提示配置运行环境，保留本人原选择。' }
Write-Host '请按手册“现场验收”核对使用中的版本、订阅额度、调速、压缩、目标工具和浏览器。'
if ($audit.issues.Count) {
    Write-Warning '存在待核项。file-drift 表示实装文件缺失或变化；disabled / not-selected 表示停用；other-version 表示版本不同。请先核对原因，不直接覆盖。'
    exit 2
}
