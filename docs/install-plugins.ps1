#requires -Version 5.1
<#
.SYNOPSIS
Stages Windows Desktop bundles. The default profile is office.
.DESCRIPTION
-Install uses the bundled Desktop CLI after the release assets have been verified.
Open Desktop once and fully quit it from the tray before using -Install.
Keep the .tgz files in the DSH home's plugin-packages directory for future updates.
.PARAMETER PlanOnline
Verify and stage office upgrades. New Compaction and Memo get separate batches. Prints one OFFICE_PLAN JSON line.
No CLI, profile writes or installation. Do not submit paths while policyRequired is true.
.PARAMETER CompactionActive
Use only after verifying the live harness-compaction row. Required to replace an embedded backend.
.PARAMETER SkipCommunityPlugins
Skip installing missing community bundles. The required community bundles must already be installed and enabled.
.PARAMETER DesktopInstallDir
Optional DeepSeek Harness program installation directory, not a profile directory.
#>
[CmdletBinding()]
param(
    [ValidateSet('office', 'full')][string]$Profile = 'office',
    [switch]$Install,
    [switch]$PlanOnline,
    [switch]$CompactionActive,
    [switch]$CheckModelProvider,
    [switch]$SkipCommunityPlugins,
    [string]$DesktopInstallDir
)

$ErrorActionPreference = 'Stop'
if ([Environment]::OSVersion.Platform -ne [PlatformID]::Win32NT) { throw '此脚本用于 Windows Desktop。' }
$tar = Join-Path ([Environment]::SystemDirectory) 'tar.exe'
if (-not (Test-Path -LiteralPath $tar -PathType Leaf)) {
    # A 32-bit PowerShell on 64-bit Windows needs the non-redirected System32 alias.
    $tar = Join-Path $env:WINDIR 'Sysnative\tar.exe'
}
if (-not (Test-Path -LiteralPath $tar -PathType Leaf)) { throw '找不到 Windows 自带的 tar.exe，无法核对插件包。' }
. (Join-Path $PSScriptRoot 'desktop-deploy-common.ps1')
$dshHome = Get-DshHome

$community = @('dsh-toolbox-ui', 'dshmarket')
$requiredCommunity = @()
$bundles = @(
    @{
        Repo = 'dsh-harness-enhanced'
        Version = '0.1.67'
        Asset = 'local-dsh-harness-enhanced-0.1.67.tgz'
        Name = '@local/dsh-harness-enhanced'
        ExpectedSize = 270597
        ExpectedHash = '99989bee7689fe51e0a7962dfe6e3ebd3a918778132f4f998c3df11fe207e36d'
    }
    @{
        Repo = 'dsh-toolbox-enhanced'
        Version = '0.1.17'
        Asset = 'dsh-toolbox-enhanced-0.1.17.tgz'
        Name = '@local/dsh-toolbox-enhanced'
        ExpectedSize = 48337
        ExpectedHash = 'a08323e99ff6d1553305d662c715a94d8b297ed1253521bea544434310f44f1e'
    }
    @{
        Repo = 'dsh-windows-mcp-enhanced'
        Version = '0.2.25'
        Asset = 'dsh-windows-mcp-0.2.25.tgz'
        Name = 'dsh-windows-mcp'
        ExpectedSize = 112339
        ExpectedHash = '1aedc715634ab573cbc792a3c6de92df27138996966c92f9e54425dc9e37211c'
    }
    @{
        Repo = 'dsh-plugin-subscriptions-enhanced'
        Version = '0.4.59'
        Asset = 'dsh-subscriptions-enhanced-0.4.59.tgz'
        Name = 'dsh-subscriptions-enhanced'
        ExpectedSize = 396310
        ExpectedHash = '9ddadf3ba070d5d15de8c6df1631c60f0d7612213bcd4272d02ad3ba2a65f65c'
    }
    @{
        Repo = 'dsh-harness-enhanced'
        Version = '0.1.49'
        Asset = 'local-dsh-harness-compaction-0.1.49.tgz'
        Name = '@local/dsh-harness-compaction'
        ExpectedSize = 21172
        ExpectedHash = '0dd0304d07d93df6e128306896a5a0374b60201909750cd2e2fb201c5fec4825'
    }
    @{
        Repo = 'dsh-harness-enhanced'
        TagPrefix = 'memo-v'
        Version = '1.5.1'
        Asset = 'dsh-session-memo-1.5.1.tgz'
        Name = '@dsh-local/view-e2ff5d59-9551-4521-add2-dac37b57e782'
        ExpectedSize = 79508
        ExpectedHash = '982788430c0e389a917dd6bd2752c4c93edf5af05ecb5a0a7777fce3a99e97d4'
    }
)
$memoName = ($bundles | Where-Object TagPrefix -ceq 'memo-v').Name
$compactionName = '@local/dsh-harness-compaction'
$harnessName = '@local/dsh-harness-enhanced'

$stage = Join-Path $dshHome 'plugin-packages'
$owner = 'Leo19990721'
# Known prior media, not inferred from the profile. Old Toolbox Enhanced, Windows MCP and subscription
# archives are identified by digest for in-place upgrades but never redistributed.
$knownReleases = @{
    'dsh-toolbox-ui-2.5.0.tgz' = @(1096954, 'a93ed4fa8d9ff114d47f4037a83401c2a88acb45ab5080baec0ceb166c05818c')
    'dshmarket-1.89.3.tgz' = @(1389491, 'b6cc0f34bc0ee68d0bc629665f90c8b929d161a415c7b32fb7ebe24df236e60a')
    'local-dsh-harness-enhanced-0.1.66.tgz' = @(265968, '8688f57508a86ba6bd9a949eb7e3ca3e6d5dde0a5b5eb94b975461f7dd133473')
    'local-dsh-harness-enhanced-0.1.65.tgz' = @(265543, 'd68e023fd63313137c3674c2bcca8029b4a07addce18d21ba7de6838dce4649a')
    'local-dsh-harness-enhanced-0.1.64.tgz' = @(262914, '7ec48646069617a3982a3422fe6c1e0425ab6f96a17bbfbc048f4d2dfdef110e')
    'dsh-toolbox-enhanced-0.1.16.tgz' = @(48281, '4e42ca520258767980f01859c6ea0192e644d026c6d188b1e317a53e0eb43428')
    'dsh-windows-mcp-0.2.24.tgz' = @(121589, '633bc66db6f0e90a155647f662cf0274285f21362a8a5ffbb90818fc1d2231d4')
    'dsh-subscriptions-enhanced-0.4.58.tgz' = @(393834, 'bcd956b623207030e76f57226d2e1ff5d17841074bbfe3b39aae057212d0f7ec')
    # 0.1.64-r2 was an unpublished candidate. Only recognize its exact subscription archive.
    'dsh-subscriptions-enhanced-0.4.57.tgz' = @(394114, '1a1f2116c58fee4f3ad9c9591214739388862628f36a828b7bb4d304bea8474e')
    'dsh-subscriptions-enhanced-0.4.56.tgz' = @(393639, '99a298d2100e633bcd798fa016426fe71be3f5272deddf93d4c2fdccbc97cf47')
    'local-dsh-harness-enhanced-0.1.62.tgz' = @(255164, '4e64f817090061581b27c119395b233d8ce53b8e81852e65ab2fffc2b9c7f0e6')
    'dsh-toolbox-ui-2.4.3.tgz' = @(1091557, '17ad436bcbd02b5b5aee279ce0908a6d77435748128bcd65bdda28dab51efff2')
    'dsh-toolbox-ui-2.4.2.tgz' = @(1127714, '65b6eb7d3c19b6e42966144979468f9fcfd9aab893f0fdff0e43077b8d55f324')
    'local-dsh-harness-enhanced-0.1.35.tgz' = @(185492, 'c094ef5a557f0a1df01479305698a63dd99aa274814962ed19e855f674d7fe4c')
    'dsh-toolbox-enhanced-0.1.11.tgz' = @(39303, 'fc1a6e357f577c6f1cea38ae97a78aa8ae62a8318ddb23506dad29079397146c')
    'dsh-windows-mcp-0.2.23.tgz' = @(121130, '6e5b80c32d30a1da125fc891204a55b0e660fc86f69b7a0e887e3940a878a927')
    'dsh-subscriptions-enhanced-0.4.51.tgz' = @(389411, 'b936f5c210762630b668cc6b9b94f54a2946ae24e870a7670d3e067bf3e544aa')
    'dsh-toolbox-ui-2.0.5.tgz' = @(902722, '157ed10abc1488efe08d6adffa3665669922fccc10564f25692f6382e0e0bdfe')
    'dshmarket-1.88.5.tgz' = @(1249819, '512cc34168b2451c1ccd6380c1316b4b81192b3588b6237a91218b17e24eda82')
    'dshmarket-1.88.8.tgz' = @(1298187, '54d567236caea2c1ff67b0afca5e31f8a90460e5fb5e18c2cdf60b9ae879c99d')
    'local-dsh-harness-enhanced-0.1.21.tgz' = @(138712, '36358d67deccfff9fa0289143e43ae22aaca17751ff147efe3e29ad79e1f2818')
    'local-dsh-harness-enhanced-0.1.22.tgz' = @(143043, 'db0d20e017d53c1a8a60b52bb02e4efdff5e8eb1579232a58dfa7716e47b47bd')
    'local-dsh-harness-enhanced-0.1.23.tgz' = @(146552, 'a671f467c18c8cd205c1a55cdabf6fb3f3767b2caa485d931de05171772599f5')
    'local-dsh-harness-enhanced-0.1.24.tgz' = @(148364, '8bbcc80f7c26c283f2b0e5f9018e8c1c9d3f9b0c36f2849659ff9856f449279d')
    'local-dsh-harness-enhanced-0.1.25.tgz' = @(147717, '167554b5074b2626bf07a3c713ed1ad925ced242485dd152caf2b2e846ffde59')
    'dsh-toolbox-enhanced-0.1.9.tgz' = @(25893, '2810b117294963ba2ba603efa55f53b2208a95b43bfdbe278b5329d1ed711274')
    'dsh-toolbox-enhanced-0.1.10.tgz' = @(27771, 'd2708f5714e6d807e8d6f02433bcf09ca6b36747ed684c1af0e2e13f79f25671')
    'dsh-windows-mcp-0.2.21.tgz' = @(116722, '2402b5323036c44d216936b6e268bf663d7c20e472207d446f83a38eb0ed6c32')
    'dsh-windows-mcp-0.2.22.tgz' = @(118577, '74dc02cb20896a9390ab52233e390577319a71dde2ac297c6b5e058395f0046c')
    'dsh-subscriptions-enhanced-0.4.39.tgz' = @(368003, '835448318918473061d2f51811d74765537cca651ee1cad0d40b1fd73f6a3b41')
    'dsh-subscriptions-enhanced-0.4.40.tgz' = @(360366, 'e4cf0e3bd62ff02a84b59e10b74a496057cc5e33c9e3a9e4add0e499c84fa52b')
    'dsh-subscriptions-enhanced-0.4.41.tgz' = @(368120, 'c8d92f0b8bf4398de35aeafa66027cfe65969733062d8df5dc47032e9c5423f8')
    'dsh-subscriptions-enhanced-0.4.46.tgz' = @(373666, 'a63a238ea78e563c2a2a04d05c8b97d796c99d91c05adca6a8bdb3e5433e5617')
    'dsh-toolbox-ui-1.16.1.tgz' = @(789103, 'd01b6dd64e896906c30f4dce51d3cfefc9866381cf892c111fb7808bb8f35c4e')
    'dshmarket-1.88.1.tgz' = @(1224659, 'd25ee822a1b1bbd61ac153036ee58cb2a8c899785ed4259a2803e45d53a135e7')
}

function Invoke-ReleaseRequest([hashtable]$Request, [switch]$Json) {
    for ($attempt = 1; $attempt -le 3; $attempt++) {
        try {
            if ($Json) { return (Invoke-RestMethod -UseBasicParsing -UserAgent 'DSH-Office-Plugin-Staging' @Request) }
            return (Invoke-WebRequest -UseBasicParsing -UserAgent 'DSH-Office-Plugin-Staging' @Request)
        } catch {
            $response = $_.Exception.Response
            $status = if ($response -and $response.StatusCode) { [int]$response.StatusCode } else { 0 }
            $transient = $status -in @(408, 429, 500, 502, 503, 504) -or
                ($status -eq 0 -and $_.Exception -is [Net.WebException] -and $_.Exception.Status -in @(
                    'Timeout', 'ConnectFailure', 'ConnectionClosed', 'NameResolutionFailure', 'ProxyNameResolutionFailure',
                    'SendFailure', 'ReceiveFailure', 'KeepAliveFailure', 'RequestCanceled'))
            if ($attempt -eq 3 -or -not $transient) { throw }
            Write-Warning "连接中断或服务暂不可用（第 $attempt 次）：$($Request.Uri)。正在重试。"
            Start-Sleep -Seconds $attempt
        }
    }
}

function Get-ReleaseAsset([hashtable]$Bundle) {
    $tag = if ($Bundle.TagPrefix) { $Bundle.TagPrefix + $Bundle.Version } else { 'v' + $Bundle.Version }
    $api = "https://api.github.com/repos/$owner/$($Bundle.Repo)/releases/tags/$tag"
    $headers = @{ Accept = 'application/vnd.github+json'; 'X-GitHub-Api-Version' = '2022-11-28' }
    $release = Invoke-ReleaseRequest @{ Uri = $api; Headers = $headers; MaximumRedirection = 0; TimeoutSec = 30 } -Json
    $assets = @($release.assets | Where-Object { $_.name -ceq $bundle.Asset })
    if ($release.tag_name -cne $tag -or $release.draft -ne $false -or $release.prerelease -eq $true -or $assets.Count -ne 1) {
        throw "发布包不可用：$($bundle.Repo) $tag / $($bundle.Asset)。"
    }
    $asset = $assets[0]
    $releaseUrl = "https://github.com/$owner/$($bundle.Repo)/releases/download/$tag"
    $url = "$releaseUrl/$($bundle.Asset)"
    if ($asset.state -ne 'uploaded' -or $asset.browser_download_url -cne $url -or $asset.size -le 0 -or
        $asset.digest -notmatch '\Asha256:([0-9a-f]{64})\z') {
        throw "GitHub 发布包的摘要、大小或地址有误：$($Bundle.Asset)。"
    }
    $expectedHash = $asset.digest.Substring(7)
    if ($Bundle.ExpectedHash -and ($expectedHash -ine $Bundle.ExpectedHash -or $asset.size -ne $Bundle.ExpectedSize)) {
        throw "GitHub 摘要或包大小与固定发布值不符：$($Bundle.Asset)。"
    }
    $checksumName = $Bundle.Asset + '.sha256'
    $checksums = @($release.assets | Where-Object { $_.name -ceq $checksumName })
    $checksumUrl = "$releaseUrl/$checksumName"
    if ($checksums.Count -ne 1 -or $checksums[0].state -ne 'uploaded' -or $checksums[0].browser_download_url -cne $checksumUrl) {
        throw "发布校验文件不可用：$checksumName。"
    }
    $response = Invoke-ReleaseRequest @{ Uri = $checksumUrl; MaximumRedirection = 5; TimeoutSec = 30 }
    $checksum = if ($response.Content -is [byte[]]) { [Text.Encoding]::UTF8.GetString($response.Content) } else { $response.Content }
    if ($checksum.Trim() -notmatch ('\A([0-9a-f]{64})[ \t]+\*?' + [regex]::Escape($Bundle.Asset) + '\z') -or $Matches[1] -ine $expectedHash) {
        throw "发布校验文件与 GitHub 摘要不符：$checksumName。"
    }
    return @{ Url = $url; Hash = $expectedHash; Size = $asset.size }
}

function Read-ArchiveManifest([string]$Path) {
    # Read only package.json; do not unpack or execute any bundle.
    $json = & $tar -xOzf $Path 'package/package.json' 2>$null
    if ($LASTEXITCODE -ne 0) { throw "无法读取插件包清单：$Path。" }
    return (($json -join "`n") | ConvertFrom-Json)
}

function Test-ReleaseArchive([string]$Path, [hashtable]$Bundle, [string]$Hash, [long]$Size) {
    if (-not [IO.File]::Exists($Path) -or (Get-Item -LiteralPath $Path).Length -ne $Size -or
        (Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash -ine $Hash) { return $false }
    $manifest = Read-ArchiveManifest $Path
    return ($manifest.name -ceq $Bundle.Name -and $manifest.version -ceq $Bundle.Version -and [bool]$manifest.dsh.bundle.patch)
}

function Save-ReleaseArchive([hashtable]$Bundle, [string]$OriginalPath) {
    [void][IO.Directory]::CreateDirectory($stage)
    $file = Join-Path $stage $Bundle.Asset
    $release = $null
    $hash = $Bundle.ExpectedHash
    $size = $Bundle.ExpectedSize
    if (-not $hash) {
        # Same-version repair of a non-pinned release needs independently verified metadata before using local media.
        $release = Get-ReleaseAsset $Bundle
        $hash = $release.Hash
        $size = $release.Size
    }
    if (Test-Path -LiteralPath $file) {
        if (-not (Test-ReleaseArchive $file $Bundle $hash $size)) {
            throw "插件目录有同名但不匹配的文件：$file。未覆盖或安装；请先将冲突文件移到其他位置，再重跑。"
        }
        Write-Host "复用已校验缓存：$($Bundle.Asset)"
        return $file
    }

    $source = $null
    foreach ($candidate in @((Join-Path $PSScriptRoot "bundles\$($Bundle.Asset)"), $OriginalPath)) {
        if (-not $candidate -or -not (Test-Path -LiteralPath $candidate -PathType Leaf)) { continue }
        if (Test-ReleaseArchive $candidate $Bundle $hash $size) { $source = $candidate; break }
        Write-Warning "介质未通过发布包校验，不使用：$candidate"
    }
    $partial = "$file.$([Guid]::NewGuid().ToString('N')).part"
    try {
        if ($source) {
            [IO.File]::Copy($source, $partial)
            Write-Host "复用已校验介质：$source"
        } else {
            if (-not $release) {
                $release = if ($Bundle.RegistryUrl) { @{ Url = $Bundle.RegistryUrl } } else { Get-ReleaseAsset $Bundle }
            }
            Write-Host "正在下载 $($Bundle.Asset)"
            $null = Invoke-ReleaseRequest @{ Uri = $release.Url; OutFile = $partial; MaximumRedirection = 5; TimeoutSec = 120 }
        }
        if (-not (Test-ReleaseArchive $partial $Bundle $hash $size)) {
            throw "插件包大小、SHA-256、名称、版本或 DSH bundle 声明不符：$($Bundle.Asset)。"
        }
        # Move is intentionally no-clobber, including if a second installer arrives meanwhile.
        try { [IO.File]::Move($partial, $file) } catch {
            if (-not (Test-ReleaseArchive $file $Bundle $hash $size)) { throw }
        }
    } finally {
        [IO.File]::Delete($partial)
    }
    $origin = if ($source) { '本机介质' } elseif ($Bundle.RegistryUrl) { 'npm 公共注册表' } else { "GitHub $owner/$($Bundle.Repo)" }
    Write-Host "已校验 $($Bundle.Name)@$($Bundle.Version)（$origin）"
    return $file
}

function Compare-BundleVersion([string]$Left, [string]$Right) {
    # Numeric components need not fit in Int32. Compare without truncating; ignore build metadata.
    $pattern = '\A(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?\z'
    $a = [regex]::Match($Left, $pattern)
    $b = [regex]::Match($Right, $pattern)
    if (-not $a.Success -or -not $b.Success -or $a.Groups[4].Value -match '(?:^|\.)0[0-9]+(?:\.|$)' -or
        $b.Groups[4].Value -match '(?:^|\.)0[0-9]+(?:\.|$)') { throw "无法比较插件版本：[$Left] / [$Right]。" }
    for ($i = 1; $i -le 3; $i++) {
        $x = $a.Groups[$i].Value; $y = $b.Groups[$i].Value
        if ($x.Length -ne $y.Length) { return ($x.Length - $y.Length) }
        if ($x -cne $y) { return [string]::CompareOrdinal($x, $y) }
    }
    if ($a.Groups[4].Success -ne $b.Groups[4].Success) {
        if ($a.Groups[4].Success) { return -1 }
        return 1
    }
    $leftIds = $a.Groups[4].Value.Split('.')
    $rightIds = $b.Groups[4].Value.Split('.')
    for ($i = 0; $i -lt [Math]::Min($leftIds.Count, $rightIds.Count); $i++) {
        $x = $leftIds[$i]; $y = $rightIds[$i]
        if ($x -ceq $y) { continue }
        $xn = $x -cmatch '\A[0-9]+\z'; $yn = $y -cmatch '\A[0-9]+\z'
        if ($xn -ne $yn) { if ($xn) { return -1 }; return 1 }
        if ($xn -and $x.Length -ne $y.Length) { return ($x.Length - $y.Length) }
        return [string]::CompareOrdinal($x, $y)
    }
    return ($leftIds.Count - $rightIds.Count)
}

function Read-PluginJson([string]$Path) {
    try { return (Get-Content -LiteralPath $Path -Raw -Encoding UTF8 | ConvertFrom-Json) } catch {
        throw "不能读取插件清单：$Path。未更改 profile，请先修复清单。"
    }
}

function Get-LocalPluginSource([string]$Spec) {
    $Spec = $Spec.Trim()
    if ($Spec -match '^(?:[\\/]{2}|(?:file|link):\s*$)') { throw '仅支持本机插件归档。引用不明确，已保留。' }
    if ($Spec -notmatch '^(?:file|link):(.+)$') { return }
    $source = $Matches[1].Trim()
    # Never probe an ambiguous rooted or network path while checking a local installation.
    if ($source -match '^///[a-z]:/') { $source = $source.Substring(3) }
    $decoded = [Uri]::UnescapeDataString($source)
    foreach ($path in @($source, $decoded)) {
        if ($path.Trim() -match '^[\\/]|^[a-z]:(?![\\/])' -or $path -replace '^[a-z]:','' -match ':') {
            throw '仅支持本机插件归档。检测到非本机或不明确的路径，未访问该路径，请核对插件来源。'
        }
    }
    if ($source.Contains('%')) {
        # Prefer the literal file name used by pnpm; only try decoding if that name does not exist.
        $literal = if ([IO.Path]::IsPathRooted($source)) { $source } else { Join-Path $profileDir $source }
        if (-not (Test-Path -LiteralPath $literal)) { $source = $decoded }
    }
    if (-not [IO.Path]::IsPathRooted($source)) { $source = Join-Path $profileDir $source }
    return [IO.Path]::GetFullPath($source)
}

function Test-AlternateDependency([object]$Manifest, [string]$Name) {
    foreach ($section in 'optionalDependencies','devDependencies','peerDependencies') {
        if ($Manifest.$section -and $Manifest.$section.PSObject.Properties[$Name]) { return $true }
    }
    return $false
}

function Get-ProfilePlugin([object]$Manifest, [string]$Name) {
    if (Test-AlternateDependency $Manifest $Name) {
        throw "$Name 存在其他依赖区段的声明，保留原来源及启用选择。"
    }
    $property = if ($Manifest.dependencies) { $Manifest.dependencies.PSObject.Properties[$Name] }
    if ($property -and ($property.Value -isnot [string] -or [string]::IsNullOrWhiteSpace($property.Value))) {
        throw "$Name 存在未识别的依赖声明，保留原样。"
    }
    $spec = if ($property) { [string]$property.Value }
    $source = Get-LocalPluginSource $spec
    $installedPath = Join-Path $profileDir "node_modules\$Name\package.json"
    $installed = if (Test-Path -LiteralPath $installedPath -PathType Leaf) { Read-PluginJson $installedPath }
    if ($installed -and ($installed.name -cne $Name -or -not $installed.dsh.bundle.patch -or -not $installed.version)) {
        throw "发现同名但不是预期 DSH bundle 的插件：$installedPath。未更换，请先核对来源。"
    }
    $temp = $false
    if ($source -and (Split-Path -Parent $source) -ine $stage) {
        foreach ($tempRoot in @($env:TEMP, $env:TMP, [IO.Path]::GetTempPath())) {
            if ($tempRoot -and $source.StartsWith(([IO.Path]::GetFullPath($tempRoot).TrimEnd('\', '/') + '\'), [StringComparison]::OrdinalIgnoreCase)) {
                $temp = $true
            }
        }
    }
    return @{
        Spec = $spec; Enabled = $Name -cin $Manifest.dsh.profile.bundles
        Installed = $installed; Source = $source; Temporary = $temp
        Broken = $source -and -not (Test-Path -LiteralPath $source)
    }
}

function Get-BundleRelease([hashtable]$Bundle, [string]$Version) {
    if ($Version -ceq $Bundle.Version) { return $Bundle }
    $release = $Bundle.Clone()
    $release.Asset = $Bundle.Asset.Substring(0, $Bundle.Asset.Length - $Bundle.Version.Length - 4) + $Version + '.tgz'
    $release.Version = $Version
    $pin = $knownReleases[$release.Asset]
    $release.ExpectedSize = if ($pin) { $pin[0] } else { $null }
    $release.ExpectedHash = if ($pin) { $pin[1] } else { $null }
    return $release
}

function Test-InstalledRelease([hashtable]$State, [hashtable]$Release, [switch]$AllowOnline) {
    if ($State.Spec -notmatch '^file:' -or -not $State.Source -or -not [IO.File]::Exists($State.Source)) { return $false }
    if ($Release.ExpectedHash) {
        return (Test-ReleaseArchive $State.Source $Release $Release.ExpectedHash $Release.ExpectedSize)
    }
    # Unpinned historical versions may be verified online, but only for the expected release filename.
    if ($AllowOnline -and [IO.Path]::GetFileName($State.Source) -ceq $Release.Asset) {
        try { $metadata = Get-ReleaseAsset $Release } catch { return $false }
        if (Test-ReleaseArchive $State.Source $Release $metadata.Hash $metadata.Size) {
            $Release.ExpectedHash = $metadata.Hash
            $Release.ExpectedSize = $metadata.Size
            return $true
        }
    }
    return $false
}

function Get-ArchiveIntegrity([string]$Path) {
    $sha512 = (Get-FileHash -LiteralPath $Path -Algorithm SHA512).Hash
    $bytes = [byte[]]::new(64)
    for ($i = 0; $i -lt $bytes.Length; $i++) { $bytes[$i] = [Convert]::ToByte($sha512.Substring($i * 2, 2), 16) }
    return ('sha512-' + [Convert]::ToBase64String($bytes))
}

function Get-LockedArchiveIntegrity([string]$Name, [string]$Source) {
    $lock = Join-Path $profileDir 'pnpm-lock.yaml'
    if (-not [IO.File]::Exists($lock)) { return }
    # Accept the native v9 single-profile lock format only. Refuse uncertain encodings or layouts.
    $text = [IO.File]::ReadAllText($lock)
    $packages = [regex]::Match($text, '(?m)^packages:\r?\n(?<body>(?:^[ \t][^\r\n]*\r?\n|^\r?\n)+)')
    if (-not $packages.Success) { return }
    $pattern = '(?m)^  (?<quote>[\x27\x22]?)' + [regex]::Escape($Name) + '@(?<spec>file:[^\r\n]+?)\k<quote>:\r?\n    resolution: \{(?<resolution>[^\r\n]+)\}\r?\n'
    $matchesForSource = @(foreach ($line in [regex]::Matches($packages.Groups['body'].Value, $pattern)) {
        $spec = $line.Groups['spec'].Value
        if ($spec.Contains('''') -or $spec.Contains('"')) { continue }
        try { $resolved = Get-LocalPluginSource $spec } catch { continue }
        if ($resolved -ine $Source) { continue }
        $integrity = [regex]::Match($line.Groups['resolution'].Value, '(?:^|, )integrity: (sha512-[A-Za-z0-9+/]{86}==)(?:,|$)')
        if ($integrity.Success) { $integrity.Groups[1].Value }
    })
    if ($matchesForSource.Count -eq 1) { return $matchesForSource[0] }
}

function Test-RestorableArchivePath([string]$Path, [string]$Asset) {
    $parent = Split-Path -Parent $Path
    $name = [IO.Path]::GetFileName($Path)
    $safeIdle = Join-Path $profileDir 'plugin-data\harness-enhanced\safe-idle-upgrade\archives'
    if (-not (($parent -ieq $stage -and $name -ieq $Asset) -or
        ($parent -ieq $safeIdle -and $name -imatch '\A[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\.tgz\z'))) { return $false }
    # Do not follow junctions, symlinks or mount points when writing a recovered archive.
    for ($dir = $parent; $dir; $dir = Split-Path -Parent $dir) {
        $item = Get-Item -LiteralPath $dir -Force -ErrorAction SilentlyContinue
        if (-not $item -or -not $item.PSIsContainer -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) { return $false }
        if ($dir -eq [IO.Path]::GetPathRoot($dir)) { break }
    }
    return $true
}

function Find-LockedReleaseMedia([hashtable]$Release, [string]$Integrity) {
    if (-not $Release.ExpectedHash -or -not $Integrity) { return }
    foreach ($candidate in @((Join-Path $stage $Release.Asset), (Join-Path $PSScriptRoot "bundles\$($Release.Asset)"), (Join-Path $PSScriptRoot "recovery\$($Release.Asset)"))) {
        if ((Test-ReleaseArchive $candidate $Release $Release.ExpectedHash $Release.ExpectedSize) -and
            (Get-ArchiveIntegrity $candidate) -ceq $Integrity) { return $candidate }
    }
}

function Test-OriginalDownload([hashtable]$Release) {
    return $Release.Name -cin '@local/dsh-toolbox-enhanced','dsh-subscriptions-enhanced','dsh-windows-mcp' -and
        $Release.Asset -cne 'dsh-subscriptions-enhanced-0.4.57.tgz' -and $knownReleases.ContainsKey($Release.Asset)
}

function Restore-LockedRelease([hashtable]$Recovery, [hashtable]$State) {
    $file = $State.Source
    $release = $Recovery.Release
    if (-not (Test-RestorableArchivePath $file $release.Asset)) { throw "$($release.Name) 的旧归档目录不再符合自动恢复条件。" }
    $partial = "$file.$([Guid]::NewGuid().ToString('N')).part"
    try {
        if ($Recovery.Media) {
            [IO.File]::Copy($Recovery.Media, $partial)
        } elseif (Test-OriginalDownload $release) {
            # Restore only the exact missing reference, never install or rebuild the prior version.
            $asset = Get-ReleaseAsset $release
            $null = Invoke-ReleaseRequest @{ Uri = $asset.Url; OutFile = $partial; MaximumRedirection = 5; TimeoutSec = 120 }
        } else { throw '缺少已核准的原始归档。' }
        if (-not (Test-ReleaseArchive $partial $release $release.ExpectedHash $release.ExpectedSize) -or
            (Get-ArchiveIntegrity $partial) -cne $Recovery.Integrity) {
            throw "$($release.Name) 的旧版恢复介质校验失败，未写回原归档。"
        }
        # Never replace any file that has appeared after planning.
        [IO.File]::Move($partial, $file)
    } finally {
        [IO.File]::Delete($partial)
    }
    Write-Host "已补回校验通过的旧归档：$($release.Name)@$($release.Version)"
}

# Only known public npm archives may be migrated, including prior office kits.
$communityIntegrity = @{
    'dsh-toolbox-ui@2.5.0' = 'sha512-8gpkOt0zZNrJzmQM6GRzkkRXB8eq6WjP0xhGOXPRH+sy0FDy6hgJ0Ulm/C0IT/cqxKWaSlkQh/u447TK5hC3MA=='
    'dshmarket@1.89.3' = 'sha512-Hn9decDrhXv57yDbaHkxjAlj1LcBUu7iIiWJMy9TKtqyTl3z6QGp+bxjaFP+qwfTn5zOY/fJtlXGCLiysZ/3eA=='
    'dsh-toolbox-ui@2.4.3' = 'sha512-WhHtBYvLxSd48SxtJkgmGFC0H35+DI80bcmQ2f4eimeIFwslD4/pjNgZX42g25iSrNuRKpK8svZkxfxQhCKNJA=='
    'dsh-toolbox-ui@2.4.2' = 'sha512-cLJ/OXkSK3QLUTFZP4/tY+vuJH1h7jjCF6iTZO6xlVKgP3waqlswUjWLeGX8GcWqGRMLc6ujRU6kKLLutiClJg=='
    'dsh-toolbox-ui@2.0.5' = 'sha512-Fnnaqg0s57Z6m4lfp95H8GkoS12kDvoLMNZlCgeDuYc+Lahah7jcKJGCHjAQBsM18cCm7Hff7By8Uz20SBKt3w=='
    'dshmarket@1.88.5' = 'sha512-XkwuOIWZI5Qk1/KtDohW2wIMTy3wTOjvCvEZHvK37g5nkKBM1glZw5M+gZIvu+W//5LkRJNWcqfwvhINU3ebWg=='
    'dshmarket@1.88.8' = 'sha512-cTuFGUcswTWHlo3eFz+yefy19LCNwAYUMQtTOyeYC7kVp48apkhYLhzfyNfRf+XuBME2E51XfD3eKqc48E6/4w=='
    'dshmarket@1.88.0' = 'sha512-jBkZjn8RSrChyF7V/NOphru8uiaYXg85vhj+fG0LiUkoaWiCqs6p7WWhyzmFd7Quloo9NBZt5xaRcJh8TPoLLA=='
    'dshmarket@1.88.1' = 'sha512-OFog5T8jn+Nf8WjiLTBHBfR2QuIgLSOe1Opn3ywA8IeiquKKjNixdESzt9g6kxo5JD7MVYvD0efK9SdPpfUBsQ=='
    'dsh-toolbox-ui@1.16.1' = 'sha512-2G0AzY/04+yA5qhe1HaYwJoh8rVO9/UBt1751+vs2T+6a30oT7/8I1vD0wnKacvobKdLL55gd3ogbchE0mcNAA=='
}
$toolboxUiRelease = @{
    Name = 'dsh-toolbox-ui'; Version = '2.6.0'; Asset = 'dsh-toolbox-ui-2.6.0.tgz'
    RegistryUrl = 'https://registry.npmjs.org/dsh-toolbox-ui/-/dsh-toolbox-ui-2.6.0.tgz'
    ExpectedSize = 1150193; ExpectedHash = '7c5952bd44410105bac85dfb169a4ecdcb7a947d88722551fd5e088c3c549790'
    FallbackVersion = '2.4.2'
}
$marketRelease = @{
    Name = 'dshmarket'; Version = '1.89.4'; Asset = 'dshmarket-1.89.4.tgz'
    RegistryUrl = 'https://registry.npmjs.org/dshmarket/-/dshmarket-1.89.4.tgz'
    ExpectedSize = 1391881; ExpectedHash = '3dd61bcfe2f2be5f98792e59986d5ff1dee27c62fe380ce033152e09a37f00d7'
}
#region PersonalProfile
if ($Profile -eq 'full') {
    $bundles = @($bundles | Where-Object { $_.Name -cnotin $compactionName,$memoName })
    $community += 'ds-harness-remote'
    $requiredCommunity += 'dsh-toolbox-ui','ds-harness-remote'
    $bundles += @{
        Repo = 'dsh-remote-enhanced'
        Version = '0.1.20'
        Asset = 'dsh-remote-enhanced-0.1.20.tgz'
        Name = '@local/dsh-remote-enhanced'
        ExpectedSize = 89427
        ExpectedHash = '0057bb04f3cb57667c5a0665ba59774d2f229dacef2954138f0a31450e874598'
    }
    $knownReleases['dsh-remote-enhanced-0.1.18.tgz'] = @(87575, 'e6711186756a984338984bc8c7caec05187d28035fc57f2baaf5b0c0a148402b')
    $knownReleases['dsh-remote-enhanced-0.1.19.tgz'] = @(88963, 'b6dbcb914b429198d1d76237d177760c23fa88f76d2dd64d845a4afabc9ece69')
    # Keep the separate personal installation on its original pins.
    $bundles[0] = Get-BundleRelease $bundles[0] '0.1.25'
    $bundles[1] = Get-BundleRelease $bundles[1] '0.1.10'
    $bundles[2] = Get-BundleRelease $bundles[2] '0.2.23'
    $bundles[3] = Get-BundleRelease $bundles[3] '0.4.46'
    $toolboxUiRelease = Get-BundleRelease $toolboxUiRelease '1.16.1'
    $marketRelease = Get-BundleRelease $marketRelease '1.88.1'
    foreach ($pin in $toolboxUiRelease,$marketRelease) { $pin.RegistryUrl = "https://registry.npmjs.org/$($pin.Name)/-/$($pin.Asset)" }
}
#endregion PersonalProfile
$communityReleases = @{ 'dsh-toolbox-ui' = $toolboxUiRelease; 'dshmarket' = $marketRelease }
$officeKitLock = ''
if ($Profile -eq 'office') {
    $pins = @($bundles) + @($communityReleases.Values)
    $catalog = Get-OfficeCapabilities $PSScriptRoot $pins
    if ($officeKitLock) {
        $inventory = Join-Path $PSScriptRoot 'office-manifest.json'
        if ((Get-FileHash -LiteralPath $inventory).Hash -cne $officeKitLock) { throw '办公包清单损坏，请重新核对介质。' }
        $locked = Read-PluginJson $inventory
        if (($locked.capabilities | ConvertTo-Json -Depth 10) -cne ($catalog | ConvertTo-Json -Depth 10) -or
            $locked.plugins.Count -ne $pins.Count) { throw '办公包功能清单不一致，请重新核对介质。' }
        foreach ($pin in $pins) {
            $row = @($locked.plugins | Where-Object { $_.name -ceq $pin.Name })
            if ($row.Count -ne 1 -or $row[0].version -cne $pin.Version -or $row[0].asset -cne $pin.Asset -or
                $row[0].sha256 -cne $pin.ExpectedHash) { throw "办公包安装项与清单不符：$($pin.Name)" }
        }
    }
}

function Test-PublicCommunity([hashtable]$State) {
    $version = $State.Installed.version
    $key = "$($State.Installed.name)@$version"
    $expected = $communityIntegrity[$key]
    if (-not $expected -and $Profile -eq 'office' -and $version -cmatch '^\d+\.\d+\.\d+$') {
        # A colleague may have updated through the market since the last office release.
        # Query the exact installed version, never install an unreviewed latest release.
        $name = $State.Installed.name
        $meta = Invoke-ReleaseRequest @{ Uri = "https://registry.npmjs.org/$name/$version"; MaximumRedirection = 0; TimeoutSec = 15 } -Json
        if ($meta.name -cne $name -or $meta.version -cne $version -or $meta.dist.tarball -cne "https://registry.npmjs.org/$name/-/$name-$version.tgz" -or
            $meta.dist.integrity -cnotmatch '^sha512-[A-Za-z0-9+/]{86}==$') { return $false }
        $expected = $meta.dist.integrity
    }
    if (-not $expected) { return $false }
    if ($State.Source) {
        return ($State.Spec -cmatch '^file:' -and [IO.File]::Exists($State.Source) -and (Get-ArchiveIntegrity $State.Source) -ceq $expected)
    }
    $lock = Join-Path $profileDir 'pnpm-lock.yaml'
    if (-not [IO.File]::Exists($lock)) { return $false }
    # Both the active importer and the resolved archive must match; a same-name transitive
    # package or a registry alias does not prove the installed source.
    $proof = @{ name = $State.Installed.name; version = $version; spec = $State.Spec; integrity = $expected }
    return (Invoke-DesktopPatch -DesktopRoot $desktopRoot -Path $lock -Action CheckRegistry -Provider $proof) -eq 'verified'
}

function Get-PluginPlan([object]$Manifest) {
    $pending = @()
    $restore = @()
    $trustedHarness = $false
    $embedded = $false
    $verifiedCompaction = $false
    $missingCommunity = @()
    $unresolved = @()
    $legacy = 'dsh-plugin-subscriptions-enhanced'
    $legacyFound = (Test-AlternateDependency $Manifest $legacy) -or ($Manifest.dependencies -and $Manifest.dependencies.PSObject.Properties[$legacy]) -or
        $legacy -cin $Manifest.dsh.profile.bundles -or
        (Test-Path -LiteralPath (Join-Path $profileDir "node_modules\$legacy\package.json") -PathType Leaf)
    $row = 'clear'
    if ($Profile -eq 'office') {
        try { $row = Invoke-DesktopPatch -Action CheckCompaction -DesktopRoot $desktopRoot -Path $patch -HomePatchPath (Join-Path $dshHome 'cordis.patch.yml') }
        catch { $row = 'unknown' }
        if ($row -ceq 'legacy-reference') {
            $unresolved += "${harnessName}：个人补丁直接引用旧压缩后端；请先核对并调整该引用，保留现有主包和压缩配置。"
        }
    }
    foreach ($name in $community) {
        try {
            $state = Get-ProfilePlugin $Manifest $name
            $target = $communityReleases[$name]
            if (-not $state.Spec -and -not $state.Installed -and -not $state.Enabled) {
                if ($SkipCommunityPlugins -and $name -in $requiredCommunity) {
                    throw "缺少已启用的 $name。请去掉 -SkipCommunityPlugins 后重跑。"
                }
                if (-not $SkipCommunityPlugins) {
                    if ($target) {
                        $pending += @{ Bundle = $target; State = $state }
                    } else { $missingCommunity += $name }
                }
            } elseif (-not $state.Enabled) {
                if (-not $SkipCommunityPlugins -or $name -in $requiredCommunity) {
                    $unresolved += "$name 已安装但未启用。无法区分主动停用和上次安装中断，已保留原状态；如需使用，请在 Desktop 插件管理核对并手动启用。"
                }
            } elseif (-not $state.Spec -or -not $state.Installed -or $state.Broken -or $state.Temporary) {
                throw "$name 有残留、未安装完整或本地引用失效。未重新安装未知版本；请先在 Desktop 插件管理中修复该包。"
            } elseif (($Profile -eq 'office' -and $target -and (Compare-BundleVersion $state.Installed.version $target.Version) -lt 0) -or
                ($name -ceq 'dshmarket' -and $state.Installed.version -ceq '1.88.0')) {
                if ($SkipCommunityPlugins -or -not (Test-PublicCommunity $state)) {
                    $unresolved += "$name@$($state.Installed.version) 已保留：未核实 npm 发布来源，或已指定 -SkipCommunityPlugins。请在 Desktop 插件管理核对后升级到 $($target.Version) 或更新版。"
                } else {
                    $pending += @{ Bundle = $target; State = $state }
                }
            } else {
                if ($Profile -eq 'office' -and $target -and -not (Test-OfficeSupport $state.Installed)) {
                    $unresolved += "$name@$($state.Installed.version) 已保留；宿主不接受此版本声明，请单独核对上游。"
                    continue
                }
                Write-Host "保留社区插件 $name@$($state.Installed.version) 及启用状态。"
            }
        } catch {
            if ($Profile -ne 'office') { throw }
            $unresolved += "${name}：$($_.Exception.Message)"
        }
    }
    foreach ($bundle in $bundles) {
        if ($row -ceq 'legacy-reference' -and $bundle.Name -ceq $compactionName) { continue }
        if ($legacyFound -and $bundle.Name -ceq 'dsh-subscriptions-enhanced') {
            $unresolved += "检测到历史订阅增强包 $legacy，保留现有配置，请核对后再处理订阅增强。"
            continue
        }
        try {
            $state = Get-ProfilePlugin $Manifest $bundle.Name
            if ($bundle.Name -ceq $memoName) {
                if ($state.Spec -and ($state.Spec -notmatch '^file:.+\.tgz$' -or $state.Temporary)) {
                    $unresolved += "${memoName}：保留原开发链接或自定义来源，不重复安装备忘录。"
                    continue
                }
                $choice = Invoke-DesktopPatch -Action CheckMemo -DesktopRoot $desktopRoot -Path $patch -HomePatchPath (Join-Path $dshHome 'cordis.patch.yml') -Provider @{name=$memoName}
                if ($choice -cne 'clear') {
                    $unresolved += "${memoName}：保留已停用、自定义或无法核实的备忘录入口，不重复安装。"
                    continue
                }
            }
            if ($bundle.Name -ceq $harnessName -and $row -ceq 'legacy-reference' -and -not $state.Broken) { continue }
            if ($bundle.Name -ceq $compactionName -and $row -cne 'clear') {
                $unresolved += "${compactionName}：保留已停用、自定义或无法核实的压缩配置，请核对实际运行状态。"
                continue
            }
            if (-not $state.Spec -and ($state.Installed -or $state.Enabled)) {
                $unresolved += "$($bundle.Name) 有安装文件或启用记录，但没有依赖记录。未覆盖；请先在 Desktop 插件管理中核查这项。"
                continue
            }
            if (-not $state.Spec) {
                # Do not introduce a new backend alongside an unknown or disabled Harness.
                if ($bundle.Name -ceq $compactionName -and -not $trustedHarness) {
                    $unresolved += "${compactionName}：主包缺失、停用或来源待核实，暂不新增独立压缩。"
                    continue
                }
                if ($bundle.Name -ceq $harnessName -and -not $PlanOnline) { $trustedHarness = $true }
                $pending += @{ Bundle = $bundle; State = $state }
                continue
            }
            if (-not $state.Enabled) {
                $unresolved += "$($bundle.Name) 已登记但未启用。无法区分主动停用和上次安装中断，未更新、未自动启用；如需使用，请在 Desktop 插件管理核对版本、来源后手动启用。"
                continue
            }
            $installed = $state.Installed
            $recovery = $null
            if ($state.Broken -and (-not $installed.version -or $state.Spec -notmatch '^file:')) {
                $unresolved += "$($bundle.Name) 的旧本地归档已丢失，无法确认实装版本或来源。请恢复原引用对应的同版本归档，或在 Desktop 插件管理修复，再重跑。"
                continue
            }
            if (-not $installed -and $state.Source -and [IO.File]::Exists($state.Source) -and $state.Source -match '\.tgz\z') {
                try { $installed = Read-ArchiveManifest $state.Source } catch { }
            }
            $currentVersion = if ($installed.version) { $installed.version } else { $state.Spec }
            try { $comparison = Compare-BundleVersion $currentVersion $bundle.Version } catch {
                $unresolved += "$($bundle.Name) 的当前版本或来源无法确认，未替换。请在 Desktop 插件管理核对原包。"
                continue
            }
            $previous = Get-BundleRelease $bundle $currentVersion
            if ($state.Broken) {
                if (Test-RestorableArchivePath $state.Source $previous.Asset) {
                    $integrity = Get-LockedArchiveIntegrity $bundle.Name $state.Source
                    $media = Find-LockedReleaseMedia $previous $integrity
                    $download = $Profile -eq 'office' -and $integrity -and (Test-OriginalDownload $previous)
                    if ($media -or $download) { $recovery = @{ Release = $previous; Integrity = $integrity; Media = $media } }
                }
                if (-not $recovery) {
                    $unresolved += "$($bundle.Name) 的旧本地归档已丢失；没有同时匹配原锁定摘要和核准摘要的介质，或原路径不适合安全恢复。请恢复原引用对应的同版本归档，或在 Desktop 插件管理修复，再重跑。"
                    continue
                }
                # Source repair is independent of replacement. Even a deferred legacy main may be
                # required by pnpm when it resolves an unrelated package in the same profile.
                if ($Profile -eq 'office') {
                    $restore += @{ State = $state; Recovery = $recovery }
                    if ($bundle.Name -ceq $harnessName -and $row -ceq 'legacy-reference') { continue }
                }
            } elseif ($comparison -gt 0 -and $state.Installed) {
                Write-Host "保留已装较新版 $($bundle.Name)@$currentVersion，请在 Desktop 核对运行状态。"
                continue
            } elseif (-not (Test-InstalledRelease $state $previous -AllowOnline)) {
                $unresolved += "$($bundle.Name)@$currentVersion 来源未通过核准归档校验（可能为同名自定义包）；已保留，不覆盖也不降级。请在 Desktop 插件管理确认要保留的版本。"
                continue
            }
            if ($Profile -eq 'office' -and $bundle.Name -ceq $harnessName) {
                $archive = if ($recovery) { $recovery.Media } else { $state.Source }
                $embedded = [bool](Read-ArchiveManifest $archive).exports.'./compaction'
                $trustedHarness = $true
            }
            if ($comparison -ge 0 -and $state.Installed -and -not $state.Temporary -and -not $recovery) {
                if ($bundle.Name -ceq $compactionName) {
                    $verifiedCompaction = Test-OfficeSupport $state.Installed
                    if (-not $verifiedCompaction) { throw '宿主未接受当前压缩组件声明。' }
                }
                Write-Host "保留已校验的 $($bundle.Name)@$currentVersion，无需重复安装。"
                continue
            }
            $target = if ($comparison -ge 0) { $previous } else { $bundle }
            $pending += @{ Bundle = $target; State = $state; Recovery = $recovery }
        } catch {
            if ($Profile -ne 'office') { throw }
            $unresolved += "$($bundle.Name)：$($_.Exception.Message)"
        }
    }
    $phase = 'update'
    if ($embedded -and (-not $verifiedCompaction -or -not $CompactionActive)) {
        # CLI cannot confirm activation. Keep the embedded backend until a live check.
        $phase = 'verify-compaction'
        $pending = @($pending | Where-Object { $_.Bundle.Name -cne $harnessName })
        $unresolved += "${harnessName}：保留原内嵌压缩。请打开 Desktop，核对独立 harness-compaction 已实际激活后再按更新指引继续。"
    }
    return @{ Community = $missingCommunity; Packages = $pending; Unresolved = $unresolved; Phase = $phase; EnableNew = $false; Restore = $restore }
}

function Get-UnsafeSources([object]$Manifest, [array]$Restore = @()) {
    # pnpm may resolve the entire graph even for a single add. Inspect references without
    # probing UNC paths; distinguish a shared transaction block from a package rejection.
    foreach ($section in 'dependencies','devDependencies','optionalDependencies') {
        foreach ($dep in $Manifest.$section.PSObject.Properties) {
            if (-not $dep) { continue }
            try {
                $path = Get-LocalPluginSource ([string]$dep.Value)
                if ($section -eq 'dependencies' -and $path -and -not (Test-Path -LiteralPath $path) -and
                    ($PlanOnline -or $path -notin $Restore.State.Source)) { $dep.Name }
            } catch { $dep.Name }
        }
    }
}

function Assert-OtherSourcesPresent([object]$Manifest, [string[]]$Repairing) {
    foreach ($dep in $Manifest.dependencies.PSObject.Properties) {
        if ($dep.Name -cin $Repairing) { continue }
        $source = Get-LocalPluginSource ([string]$dep.Value)
        if ($source -and -not (Test-Path -LiteralPath $source)) {
            throw "其他插件 $($dep.Name) 的本地依赖已丢失。未改动该插件；请从 profile 清单核对引用、恢复文件，或通过 Desktop 插件管理修复，再重跑。"
        }
    }
}

function Invoke-PluginAdd([string[]]$Packages, [string]$Label) {
    Assert-DesktopClosed
    # Desktop's Node/pnpm may be behind a proxy whose CA is trusted by Windows.
    $oldCa = [Environment]::GetEnvironmentVariable('NODE_USE_SYSTEM_CA', 'Process')
    $exitCode = 1
    try {
        if ($null -eq $oldCa) { $env:NODE_USE_SYSTEM_CA = '1' }
        & $launcher plugin --profile desktop add --ignore-scripts @Packages
        $exitCode = $LASTEXITCODE
    } finally {
        if ($null -eq $oldCa) { [Environment]::SetEnvironmentVariable('NODE_USE_SYSTEM_CA', $null, 'Process') }
    }
    if ($exitCode -ne 0) {
        throw "$Label 失败（退出码 $exitCode）。已校验的包保留在 $stage；请处理上方错误后原样重跑，脚本会重新核对已经完成的项目。"
    }
}

function Assert-BundleInstallResult([object[]]$Items, [string[]]$NewCommunity) {
    $current = Read-PluginJson $profileManifestPath
    foreach ($name in $NewCommunity) {
        $state = Get-ProfilePlugin $current $name
        if (-not $state.Installed -or -not $state.Spec -or -not $state.Enabled) {
            throw "$name 没有完整安装并启用。请检查 Desktop 插件管理；不会盲目重装或更改原开关。"
        }
    }
    foreach ($item in $Items) {
        $name = $item.Bundle.Name
        $state = Get-ProfilePlugin $current $name
        $expectedEnabled = -not $item.State.Spec -or $item.State.Enabled
        if ($state.Installed.version -cne $item.Bundle.Version -or -not $state.Spec -or $state.Broken -or
            $state.Source -ine $item.Path -or $state.Enabled -ne $expectedEnabled) {
            throw "$name 的版本、本地引用或启用状态未按预期保存。请先核对 Desktop 插件管理，不要反复强装。"
        }
    }
}

function Test-OfficeSupport([object]$Metadata) {
    # Desktop without the optional preflight API still has the native install/load check.
    try {
        $result = Invoke-DesktopPatch -DesktopRoot $desktopRoot -Action CheckBundle -BundleManifest $Metadata
    } catch { $result = 'unknown' }
    if ($result -eq 'unknown') { Write-Warning "$($Metadata.name)：此宿主没有可用的声明预检，交由原生插件管理器检查。" }
    return $result -ne 'incompatible'
}

function Prepare-OfficeItems([hashtable]$Plan) {
    $ready = @()
    $repair = @()
    foreach ($item in ($Plan.Packages | Sort-Object { if ($_.Bundle.Name -ceq $compactionName) { -2 } elseif ($_.Bundle.Name -ceq 'dsh-toolbox-ui') { -1 } elseif ($_.Bundle.Name -ceq $harnessName) { 1 } else { 0 } })) {
        $name = $item.Bundle.Name
        $newCompaction = $name -ceq $compactionName -and -not $item.State.Spec
        $newMemo = $name -ceq $memoName -and -not $item.State.Spec
        if ($PlanOnline -and -not ($newCompaction -or $newMemo) -and ($item.Recovery -or -not $item.State.Installed -or -not $item.State.Enabled -or
            $item.State.Temporary -or $item.State.Broken -or (Compare-BundleVersion $item.State.Installed.version $item.Bundle.Version) -ge 0)) {
            $repair += $name
            continue
        }
        try {
            $destination = Join-Path $stage $item.Bundle.Asset
            if ($item.Recovery -and $item.State.Source -ieq $destination) {
                $item.Path = $destination
                $checkPath = $item.Recovery.Media
            } else {
                $item.Path = Save-ReleaseArchive $item.Bundle $item.State.Source
                $checkPath = $item.Path
            }
            if (-not (Test-OfficeSupport (Read-ArchiveManifest $checkPath))) {
                if (-not $item.Bundle.FallbackVersion) { throw '宿主不接受此包的兼容声明，请核对已适配的上游版本。' }
                # Only a native refusal may select the approved fallback. Never replace an equal/newer install.
                $fallback = Get-BundleRelease $item.Bundle $item.Bundle.FallbackVersion
                if ($item.State.Installed -and (Compare-BundleVersion $item.State.Installed.version $fallback.Version) -ge 0) {
                    if (-not (Test-OfficeSupport $item.State.Installed)) { throw '本机插件和新版声明均未通过，请单独核对上游。' }
                    Write-Host "宿主未接受新版，保留 $name@$($item.State.Installed.version)。"
                    continue
                }
                if (-not $fallback.ExpectedHash) { throw '缺少已核准的备用包摘要。' }
                $fallback.RegistryUrl = "https://registry.npmjs.org/$name/-/$($fallback.Asset)"
                $item.Path = Save-ReleaseArchive $fallback (Join-Path $PSScriptRoot "recovery\$($fallback.Asset)")
                $manifestForCheck = Read-ArchiveManifest $item.Path
                if ((Invoke-DesktopPatch -DesktopRoot $desktopRoot -Action CheckBundle -BundleManifest $manifestForCheck) -ne 'accepted') {
                    throw '备用包未通过宿主原生兼容检查，保留现状。'
                }
                $item.Bundle = $fallback
                Write-Host "宿主未接受新版，改用通过原生检查的 $name@$($fallback.Version)。"
            }
            $ready += $item
            if ($PlanOnline -and $name -ceq $compactionName) {
                $Plan.Phase = 'install-compaction'
                $Plan.EnableNew = $newCompaction
            } elseif ($PlanOnline -and $newMemo -and $Plan.Phase -ne 'install-compaction') {
                $Plan.Phase = 'install-memo'
                $Plan.EnableNew = $true
            }
        } catch { $Plan.Unresolved += "${name}：$($_.Exception.Message)" }
    }
    $Plan.Packages = $ready
    $Plan.Repair = $repair
}

function Install-OfficeItems([hashtable]$Plan) {
    $failed = @()
    foreach ($item in $Plan.Packages) {
        $name = $item.Bundle.Name
        Assert-DesktopClosed
        if ((Get-FileHash -LiteralPath $profileManifestPath).Hash -ne $manifestStamp) { throw '安装期间清单已变，请重新检查。' }
        try {
            if (-not (Test-ReleaseArchive $item.Path $item.Bundle $item.Bundle.ExpectedHash $item.Bundle.ExpectedSize)) { throw '安装介质在规划后发生变化。' }
            Invoke-PluginAdd @($item.Path) $name
            Assert-BundleInstallResult @($item) @()
            if ($name -ceq 'dsh-toolbox-ui') {
                if (-not $item.State.Spec) {
                    try {
                        $result = Invoke-DesktopPatch -DesktopRoot $desktopRoot -Path $patch -HomePatchPath (Join-Path $dshHome 'cordis.patch.yml') -Action OfficeToolbox
                        if ($result -eq 'updated') { Write-Host '工具箱首装已启用推荐的按需加载模式。' }
                        else { Write-Host '保留已有工具加载配置。' }
                    } catch { $failed += "工具箱按需加载配置：$($_.Exception.Message)" }
                }
            }
            Write-Host "已核对 $name@$($item.Bundle.Version) 的安装记录和启用选择。"
        } catch {
            $failed += "${name}：$($_.Exception.Message)"
            # A failed CLI may have committed a partial write. Never assume ownership of concurrent edits.
            if ((Get-FileHash -LiteralPath $profileManifestPath).Hash -ne $manifestStamp) { throw ($failed -join "`n") }
            continue
        }
        $manifestStamp = (Get-FileHash -LiteralPath $profileManifestPath).Hash
    }
    if ($failed.Count) { throw ($failed -join "`n") }
}

function Invoke-OfficeInstallation {
    if ($CompactionActive -and ($Profile -ne 'office' -or (-not $Install -and -not $PlanOnline))) { throw '压缩运行确认仅用于办公版升级。' }
    if ($CheckModelProvider) {
        if ($Install -or $PlanOnline -or $Profile -ne 'office') { throw '模型来源核对只能单独运行。' }
        Assert-OfficeHome $dshHome
        $profileDir = Split-Path -Parent (Get-DesktopPatchPath $dshHome -ReadOnly)
        $file = Join-Path $profileDir 'package.json'
        $stamp = (Get-FileHash -LiteralPath $file).Hash
        $state = Get-ProfilePlugin (Read-PluginJson $file) '@local/dsh-harness-enhanced'
        if (-not $state.Enabled -or -not $state.Installed -or $state.Broken -or $state.Temporary) { return }
        $version = $state.Installed.version
        $null = Compare-BundleVersion $version $bundles[0].Version
        $release = Get-BundleRelease $bundles[0] $version
        if (-not (Test-InstalledRelease $state $release -AllowOnline)) { return }
        return @{ manifest = $stamp; archive = $state.Source; sha256 = $release.ExpectedHash; tar = $tar }
    }
    if ($PlanOnline) {
        if ($Install -or $SkipCommunityPlugins -or $Profile -ne 'office') { throw '在线规划只接受办公版，不得同时安装。' }
    }
    if (-not $Install -and -not $PlanOnline) {
        if ($SkipCommunityPlugins -or $DesktopInstallDir) { Write-Warning '只暂存插件包；-SkipCommunityPlugins 和 -DesktopInstallDir 仅在 -Install 时生效。' }
        $failed = @()
        foreach ($bundle in $bundles) {
            try { Write-Host (Save-ReleaseArchive $bundle) } catch { $failed += $_.Exception.Message }
        }
        if ($failed.Count) { throw ($failed -join "`n") }
        Write-Host '已暂存，尚未安装。可加 -Install 重跑。'
        return
    }

    $desktopRoot = Get-DesktopInstallDir $DesktopInstallDir
    if ($Profile -eq 'office') {
        Assert-OfficeHome $dshHome
    }
    $patch = Get-DesktopPatchPath $dshHome -ReadOnly
    $profileDir = Split-Path -Parent $patch
    $profileManifestPath = Join-Path $profileDir 'package.json'
    $manifestStamp = (Get-FileHash -LiteralPath $profileManifestPath -Algorithm SHA256).Hash
    $manifest = Read-PluginJson $profileManifestPath
    $blockedBy = @()
    $plan = Get-PluginPlan $manifest
    if ($Profile -eq 'office') { Prepare-OfficeItems $plan }
    if ($plan.Unresolved.Count) {
        Write-Warning ("以下项目保留原状：`n- " + ($plan.Unresolved -join "`n- "))
        if ($Profile -ne 'office') { exit 2 }
    }
    if ($Profile -eq 'office') {
        $blockedBy = @(Get-UnsafeSources $manifest $plan.Restore | Select-Object -Unique)
        $restoreNames = @($plan.Restore | ForEach-Object { $_.Recovery.Release.Name })
        if ($PlanOnline) { $plan.Repair = @(($plan.Repair + $restoreNames) | Select-Object -Unique) }
        $prepared = @($plan.Packages | ForEach-Object {
            if ($_.Recovery -and $_.State.Source -ieq $_.Path) { $_.Recovery.Media } else { $_.Path }
        })
        if ($blockedBy.Count) {
            Write-Warning "以下依赖的本地引用不安全或无法解析：$($blockedBy -join '、')。共享包管理器可能访问这些引用，暂缓插件写入；已校验其余介质。核实原引用后再规划，其他配置可单独检查。"
        }
    }
    if ($PlanOnline -or $blockedBy.Count) {
        $issues = $null
        $policy = $null
        if ($PlanOnline -and (Test-Path -LiteralPath "$PSScriptRoot\office-manifest.json" -PathType Leaf) -and
            (Test-Path -LiteralPath "$PSScriptRoot\check-office.ps1" -PathType Leaf)) {
            try {
                $audit = & "$PSScriptRoot\check-office.ps1" -DesktopInstallDir $desktopRoot -Json | ConvertFrom-Json
                if ($null -eq $audit.issues) { throw 'Missing audit result' }
                $issues = @($audit.issues)
                $policy = $audit.policy
            } catch { $issues = @('请单独运行 check-office.ps1 核对功能状态。') }
        }
        if ($PlanOnline -and -not $policy -and (Test-Path -LiteralPath "$PSScriptRoot\set-office-policy.ps1" -PathType Leaf)) {
            try { $policy = & "$PSScriptRoot\set-office-policy.ps1" -DesktopInstallDir $desktopRoot -Check } catch { $policy = $null }
        }
        $policyRequired = $policy.office -ne 'ready' -or $policy.market -notin 'ready','custom','overridden'
        if ($PlanOnline -and $policyRequired) {
            Write-Warning '办公策略未就绪；本次 paths 仅供预览。请在本人确认安装或更新后运行 set-office-policy.ps1，再重新规划，禁止直接提交本次路径。'
        }
        if ((Get-FileHash -LiteralPath $profileManifestPath).Hash -ne $manifestStamp) { throw '清单已变，请重新检查。' }
        $paths = @()
        if (-not $blockedBy.Count) {
            if ($plan.Phase -eq 'install-compaction') {
                $paths = @($plan.Packages | Where-Object { $_.Bundle.Name -ceq $compactionName } | ForEach-Object Path)
            } elseif ($plan.Phase -eq 'install-memo') {
                $paths = @($plan.Packages | Where-Object { $_.Bundle.Name -ceq $memoName } | ForEach-Object Path)
            } else { $paths = $prepared }
        }
        Write-Output ('OFFICE_PLAN=' + (@{ phase = $plan.Phase; paths = $paths; prepared = $prepared; blockedBy = $blockedBy; enabled = ($plan.EnableNew -and $paths.Count -gt 0); preserved = $plan.Unresolved; repair = $plan.Repair; restore = $restoreNames; audit = $issues; policyRequired = $policyRequired } | ConvertTo-Json -Compress))
        if ($blockedBy.Count) { exit 2 }
        if (-not $paths.Count -and $plan.Repair.Count) { exit 3 }
        if (-not $paths.Count -and $plan.Unresolved.Count) { exit 2 }
        return
    }
    $aligned = -not $plan.Community.Count -and -not $plan.Packages.Count -and -not $plan.Restore.Count
    if ($Profile -eq 'office' -and $Install) {
        # Policy must precede the first add, even when upgrading from an unmarked,
        # already-aligned profile. A marker alone says nothing about code or live state.
        if ($aligned -and $plan.Unresolved.Count) { exit 2 }
        Assert-DesktopClosed
        if ((Get-FileHash -LiteralPath $profileManifestPath).Hash -ne $manifestStamp) { throw '插件清单已变，请重新检查。' }
        & "$PSScriptRoot\set-office-policy.ps1" -DesktopInstallDir $desktopRoot
        if ($plan.Unresolved.Count) { Write-Warning '部分插件保留原状。办公标记不能替代插件升级，请另行核验这些功能。' }
    }
    if ($aligned) {
        if ($plan.Unresolved.Count) { exit 2 }
        Write-Host '所选插件无需重装。请正常重开 Desktop 后核对实际功能。'
        return
    }
    $launcher = Join-Path $desktopRoot 'resources\runtime\cli\bin\dsh.cmd'
    if (-not (Test-Path -LiteralPath $launcher -PathType Leaf)) { throw "所选 Desktop 缺少自带 dsh.cmd：$launcher。请检查安装目录。" }
    # The shipped .cmd forwards arguments through cmd.exe, which can reinterpret these characters.
    if ($launcher -match '[%"&|<>^!\r\n]' -or $stage -match '[%"&|<>^!\r\n]') {
        throw '安装目录或 DSH 数据目录含 dsh.cmd 无法安全传递的字符。可去掉 -Install，仅暂存后在 Desktop 插件页安装。'
    }
    if ($Profile -ne 'office') {
        $repairing = @($plan.Packages | ForEach-Object { $_.Bundle.Name })
        Assert-OtherSourcesPresent $manifest $repairing
    }
    foreach ($item in $plan.Packages) {
        if ($item.Path) { continue }
        $destination = Join-Path $stage $item.Bundle.Asset
        if ($item.Recovery -and $item.State.Source -ieq $destination) {
            $item.Path = $destination # This exact archive will be copied after the final safety checks.
        } else {
            $item.Path = Save-ReleaseArchive $item.Bundle $item.State.Source
        }
    }
    if (Get-Process -Name 'DeepSeek Harness' -ErrorAction SilentlyContinue) {
        throw "Desktop 仍在运行；已准备待安装介质（$stage），办公配置可能已写入，尚未安装插件。请从右下角托盘彻底退出，再原样重跑。"
    }
    if ((Get-FileHash -LiteralPath $profileManifestPath -Algorithm SHA256).Hash -ne $manifestStamp) {
        throw '准备介质期间 Desktop 的插件清单有变更。已保留校验好的包，未继续安装；请原样重跑重新核对。'
    }
    $repairs = if ($Profile -eq 'office') { $plan.Restore } else { $plan.Packages }
    foreach ($item in $repairs) {
        if ($item.Recovery) {
            Assert-DesktopClosed
            if ((Get-LockedArchiveIntegrity $item.Recovery.Release.Name $item.State.Source) -cne $item.Recovery.Integrity) {
                throw '准备介质期间旧归档的锁定摘要有变更，未写回。请原样重跑重新核对。'
            }
            Restore-LockedRelease $item.Recovery $item.State
        }
    }
    if (-not $plan.Packages.Count -and -not $plan.Community.Count) { exit 2 }
    # Normalize only immediately before an actual install; nonempty user patches are left untouched.
    try {
        if ((Invoke-DesktopPatch -DesktopRoot $desktopRoot -Path $patch -Action Normalize) -eq 'updated') {
            Write-Host '已将空白补丁规范化为块序列。'
        }
    } catch {
        if ($Profile -ne 'office') { throw }
        Write-Warning '无法处理补丁格式，保留原补丁；仅暂缓依赖此格式的 Windows MCP。'
        if ($plan.Packages.Bundle.Name -contains 'dsh-windows-mcp') {
            $plan.Unresolved += 'dsh-windows-mcp：补丁格式待核实。'
            $plan.Packages = @($plan.Packages | Where-Object { $_.Bundle.Name -ne 'dsh-windows-mcp' })
        }
    }
    # Keep the base layer first for new installs; native CLI preserves the selection of existing dependencies.
    if ($plan.Community.Count) {
        Invoke-PluginAdd $plan.Community '安装缺少的社区插件'
        Assert-BundleInstallResult @() $plan.Community
    }
    if ($Profile -eq 'office') {
        Install-OfficeItems $plan
        if ($plan.Unresolved.Count) { exit 2 }
    } elseif ($plan.Packages.Count) {
        Invoke-PluginAdd @($plan.Packages.Path) '安装或修复增强插件'
        Assert-BundleInstallResult $plan.Packages @()
    }
    Write-Host "已完成 $Profile 插件安装。请保留 .tgz，手动重开 Desktop 后检查插件。"
}

$protocol = [Net.ServicePointManager]::SecurityProtocol
try {
    if ($PSVersionTable.PSEdition -eq 'Desktop' -and $protocol -ne [Net.SecurityProtocolType]::SystemDefault -and
        -not ($protocol -band [Net.SecurityProtocolType]::Tls12)) {
        [Net.ServicePointManager]::SecurityProtocol = $protocol -bor [Net.SecurityProtocolType]::Tls12
    }
    Write-Host "插件包目录：$stage"
    Invoke-OfficeInstallation
} finally {
    if ([Net.ServicePointManager]::SecurityProtocol -ne $protocol) { [Net.ServicePointManager]::SecurityProtocol = $protocol }
}
