#requires -Version 5.1
<#
.SYNOPSIS
Stages the office (default) or full set of Windows Desktop bundles.
.DESCRIPTION
-Install uses the bundled Desktop CLI after the release assets have been verified.
Open Desktop once and fully quit it from the tray before using -Install.
Keep the .tgz files in the DSH home's plugin-packages directory for future updates.
.PARAMETER SkipCommunityPlugins
Skip the npm add step. The corresponding community bundles must already be enabled.
.PARAMETER DesktopInstallDir
Optional DeepSeek Harness program installation directory, not a profile directory.
#>
[CmdletBinding()]
param(
    [ValidateSet('office', 'full')][string]$Profile = 'office',
    [switch]$Install,
    [switch]$SkipCommunityPlugins,
    [string]$DesktopInstallDir
)

$ErrorActionPreference = 'Stop'
if ([Environment]::OSVersion.Platform -ne [PlatformID]::Win32NT) { throw '此脚本用于 Windows Desktop。' }
$tar = Get-Command tar.exe -CommandType Application -ErrorAction SilentlyContinue
if (-not $tar) { throw '找不到 Windows 自带的 tar.exe，无法核对插件包。' }
. (Join-Path $PSScriptRoot 'desktop-deploy-common.ps1')
$dshHome = Get-DshHome

$community = @('dsh-toolbox-ui', 'dshmarket')
$requiredCommunity = @('dsh-toolbox-ui')
$bundles = @(
    @{
        Repo = 'dsh-harness-enhanced'
        Version = '0.1.14'
        Asset = 'local-dsh-harness-enhanced-0.1.14.tgz'
        Name = '@local/dsh-harness-enhanced'
        ExpectedSize = 112374
        ExpectedHash = '58aee38a874872b365279d015a9ba844d850f4b33769e3876cd135be1daf3465'
    }
    @{ Repo = 'dsh-toolbox-enhanced'; Version = '0.1.8'; Asset = 'dsh-toolbox-enhanced-0.1.8.tgz'; Name = '@local/dsh-toolbox-enhanced' }
    @{
        Repo = 'dsh-windows-mcp-enhanced'
        Version = '0.2.22'
        Asset = 'dsh-windows-mcp-0.2.22.tgz'
        Name = 'dsh-windows-mcp'
        ExpectedSize = 118577
        ExpectedHash = '74dc02cb20896a9390ab52233e390577319a71dde2ac297c6b5e058395f0046c'
    }
    @{
        Repo = 'dsh-plugin-subscriptions-enhanced'
        Version = '0.4.34'
        Asset = 'dsh-subscriptions-enhanced-0.4.34.tgz'
        Name = 'dsh-subscriptions-enhanced'
        ExpectedSize = 364064
        ExpectedHash = 'bd5823992a546ce35a02e8f5f97aa9b28e2222bd516a04bae94fb14d98c64c63'
    }
)
if ($Profile -eq 'full') {
    $community += 'ds-harness-remote'
    $requiredCommunity += 'ds-harness-remote'
    $bundles += @{
        Repo = 'dsh-remote-enhanced'
        Version = '0.1.16'
        Asset = 'dsh-remote-enhanced-0.1.16.tgz'
        Name = '@local/dsh-remote-enhanced'
        ExpectedSize = 85046
        ExpectedHash = '143a74adc49e3a480510d0692515dfc8c99fdcab3c40754b1c10b982c70e38cf'
    }
}

$stage = Join-Path $dshHome 'plugin-packages'
if ($Install) {
    $desktopRoot = Get-DesktopInstallDir $DesktopInstallDir
    $launcher = Join-Path $desktopRoot 'resources\runtime\cli\bin\dsh.cmd'
    if (-not (Test-Path -LiteralPath $launcher -PathType Leaf)) { throw '找不到 Desktop 自带的 dsh.cmd。请重新安装 Desktop。' }
    $patch = Get-DesktopPatchPath $dshHome
    # The shipped .cmd forwards arguments through cmd.exe, which can reinterpret these characters.
    if ($launcher -match '[%"&|<>^!\r\n]' -or $stage -match '[%"&|<>^!\r\n]') {
        throw '安装目录或 DSH 数据目录含 dsh.cmd 无法安全传递的字符。请去掉 -Install 仅暂存，之后从 Desktop 插件页安装。'
    }
    if ($SkipCommunityPlugins) {
        $profileDir = Split-Path -Parent $patch
        $manifest = Get-Content -LiteralPath (Join-Path $profileDir 'package.json') -Raw -Encoding UTF8 | ConvertFrom-Json
        foreach ($name in $requiredCommunity) {
            $package = Join-Path $profileDir "node_modules\$name\package.json"
            if ($name -notin $manifest.dsh.profile.bundles -or -not (Test-Path -LiteralPath $package -PathType Leaf)) {
                throw "缺少已启用的 $name。请去掉 -SkipCommunityPlugins，先装齐社区插件。"
            }
        }
    }
}

$protocol = [Net.ServicePointManager]::SecurityProtocol
if ($PSVersionTable.PSEdition -eq 'Desktop' -and $protocol -ne [Net.SecurityProtocolType]::SystemDefault -and
    -not ($protocol -band [Net.SecurityProtocolType]::Tls12)) {
    [Net.ServicePointManager]::SecurityProtocol = $protocol -bor [Net.SecurityProtocolType]::Tls12
}

[void][IO.Directory]::CreateDirectory($stage)
Write-Host "插件包目录：$stage"
$owner = 'Leo19990721'
$headers = @{ Accept = 'application/vnd.github+json'; 'X-GitHub-Api-Version' = '2022-11-28' }
$userAgent = 'DSH-Office-Plugin-Staging'
$paths = foreach ($bundle in $bundles) {
    $tag = 'v' + $bundle.Version
    $api = "https://api.github.com/repos/$owner/$($bundle.Repo)/releases/tags/$tag"
    $release = Invoke-RestMethod -UseBasicParsing -Uri $api -Headers $headers -UserAgent $userAgent -MaximumRedirection 0 -TimeoutSec 30
    $assets = @($release.assets | Where-Object { $_.name -ceq $bundle.Asset })
    if ($release.tag_name -cne $tag -or $release.draft -ne $false -or $assets.Count -ne 1) {
        throw "发布包不可用：$($bundle.Repo) $tag / $($bundle.Asset)。"
    }
    $asset = $assets[0]
    $releaseUrl = "https://github.com/$owner/$($bundle.Repo)/releases/download/$tag"
    $url = "$releaseUrl/$($bundle.Asset)"
    if ($asset.state -ne 'uploaded' -or $asset.browser_download_url -cne $url -or $asset.size -le 0 -or
        $asset.digest -notmatch '\Asha256:([0-9a-f]{64})\z') {
        throw "GitHub 发布包的摘要、大小或地址有误：$($bundle.Asset)。"
    }
    $expectedHash = $asset.digest.Substring(7)
    if ($bundle.ExpectedHash -and ($expectedHash -ine $bundle.ExpectedHash -or $asset.size -ne $bundle.ExpectedSize)) {
        throw "GitHub 摘要或包大小与固定发布值不符：$($bundle.Asset)。"
    }
    $checksumName = $bundle.Asset + '.sha256'
    $checksums = @($release.assets | Where-Object { $_.name -ceq $checksumName })
    if ($bundle.ExpectedHash -or $checksums.Count) {
        $checksumUrl = "$releaseUrl/$checksumName"
        if ($checksums.Count -ne 1 -or $checksums[0].state -ne 'uploaded' -or $checksums[0].browser_download_url -cne $checksumUrl) {
            throw "发布校验文件不可用：$checksumName。"
        }
        $response = Invoke-WebRequest -UseBasicParsing -Uri $checksumUrl -UserAgent $userAgent -MaximumRedirection 5 -TimeoutSec 30
        $checksum = if ($response.Content -is [byte[]]) { [Text.Encoding]::UTF8.GetString($response.Content) } else { $response.Content }
        if ($checksum.Trim() -notmatch ('\A([0-9a-f]{64})[ \t]+\*?' + [regex]::Escape($bundle.Asset) + '\z') -or $Matches[1] -ine $expectedHash) {
            throw "发布校验文件与 GitHub 摘要不符：$checksumName。"
        }
    }

    $file = Join-Path $stage $bundle.Asset
    $partial = "$file.$([Guid]::NewGuid().ToString('N')).part"
    try {
        Write-Host "正在下载 $($bundle.Asset)"
        Invoke-WebRequest -UseBasicParsing -Uri $url -OutFile $partial -UserAgent $userAgent -MaximumRedirection 5 -TimeoutSec 120
        if ((Get-Item -LiteralPath $partial).Length -ne $asset.size -or
            (Get-FileHash -LiteralPath $partial -Algorithm SHA256).Hash -ine $expectedHash) {
            throw "插件包大小或 SHA-256 不符：$($bundle.Asset)。"
        }

        # Read the manifest only; do not unpack or execute the bundle during verification.
        $manifestJson = & $tar.Source -xOzf $partial 'package/package.json'
        if ($LASTEXITCODE -ne 0) { throw "无法读取 $($bundle.Asset) 的包清单。" }
        $manifest = ($manifestJson -join "`n") | ConvertFrom-Json
        if ($manifest.name -cne $bundle.Name -or $manifest.version -cne $bundle.Version -or -not $manifest.dsh.bundle.patch) {
            throw "插件包名称、版本或 DSH bundle 声明不符：$($bundle.Asset)。"
        }
        if ([IO.File]::Exists($file)) {
            [IO.File]::Replace($partial, $file, [NullString]::Value)
        } else {
            [IO.File]::Move($partial, $file)
        }
    } finally {
        [IO.File]::Delete($partial)
    }
    Write-Host "已校验 $($bundle.Name)@$($bundle.Version)"
    $file
}

if (-not $Install) {
    Write-Host '已暂存，尚未安装。可加 -Install 重跑，或按办公手册安装。'
    $paths | ForEach-Object { Write-Host $_ }
    return
}

Assert-DesktopClosed
if ((Invoke-DesktopPatch -DesktopRoot $desktopRoot -Path $patch -Action Normalize) -eq 'updated') {
    Write-Host '已将空白补丁规范化为块序列。'
}
# "add" forwards to the bundled pnpm. Install the base bundles in a separate call
# so Desktop records them before the enhancements in its ordered bundle list.
if (-not $SkipCommunityPlugins) {
    Assert-DesktopClosed
    & $launcher plugin --profile desktop add --ignore-scripts @community
    if ($LASTEXITCODE -ne 0) { throw "社区插件安装失败（退出码 $LASTEXITCODE）；校验好的 .tgz 保留在 $stage。" }
}
Assert-DesktopClosed
& $launcher plugin --profile desktop add --ignore-scripts @paths
if ($LASTEXITCODE -ne 0) { throw "增强插件安装失败（退出码 $LASTEXITCODE）；校验好的 .tgz 保留在 $stage。" }
Write-Host "已完成 $Profile 插件安装。请保留 .tgz，手动重开 Desktop 后检查插件。"
