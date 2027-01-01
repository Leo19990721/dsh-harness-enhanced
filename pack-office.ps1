#requires -Version 7.0
[CmdletBinding(DefaultParameterSetName='Pack')]
param(
    [Parameter(Mandatory,ParameterSetName='Pack')][string]$Packages,
    [Parameter(ParameterSetName='Pack')][string]$OutDir = '.local-install',
    [Parameter(Mandatory,ParameterSetName='Check')][switch]$CheckUpdates
)
$ErrorActionPreference = 'Stop'
$docs = Join-Path $PSScriptRoot 'docs'
. (Join-Path $docs 'desktop-deploy-common.ps1')
$source = [IO.File]::ReadAllText((Join-Path $docs 'install-plugins.ps1'))
# The source also serves a separate personal install. Strip its one explicit section,
# not matching lines inside arbitrary code; the distributed installer accepts only office.
$personal = [regex]::Matches($source, '(?ms)^#region PersonalProfile\r?\n.*?^#endregion PersonalProfile\r?\n')
if ($personal.Count -ne 1) { throw 'Expected exactly one personal profile section.' }
$source = $source.Remove($personal[0].Index,$personal[0].Length).Replace("[ValidateSet('office', 'full')]", "[ValidateSet('office')]")
if ($source -match "'full'|ds-harness-remote|dsh-remote-enhanced|PersonalProfile" -or -not $source.Contains("[ValidateSet('office')]")) { throw 'Office profile not isolated.' }
$parseErrors = $null
$null = [Management.Automation.Language.Parser]::ParseInput($source, [ref]$null, [ref]$parseErrors)
if ($parseErrors.Count) { throw 'Invalid office-only installer.' }
# Read only the data rows for the office profile, never run the installer while packing.
$office = [regex]::Match($source, '(?ms)^\$bundles = @\(\r?\n(.*?)^\)\r?$')
$rows = [regex]::Matches($office.Groups[1].Value, '(?s)@\{([^{}]+)\}')
# Security boundary independent of membership: only these public origins may supply releases.
$origins = @{
    '@local/dsh-harness-enhanced' = 'dsh-harness-enhanced'
    '@local/dsh-harness-compaction' = 'dsh-harness-enhanced'
    '@local/dsh-toolbox-enhanced' = 'dsh-toolbox-enhanced'
    'dsh-windows-mcp' = 'dsh-windows-mcp-enhanced'
    'dsh-subscriptions-enhanced' = 'dsh-plugin-subscriptions-enhanced'
    '@dsh-local/view-e2ff5d59-9551-4521-add2-dac37b57e782' = 'dsh-harness-enhanced'
}
$pins = foreach ($row in $rows) {
    $fields = @{}
    foreach ($m in [regex]::Matches($row.Groups[1].Value, "(\w+)\s*=\s*(?:'([^']+)'|(\d+))")) { $fields[$m.Groups[1].Value] = $m.Groups[2].Value + $m.Groups[3].Value }
    $memo = $fields.Name -clike '@dsh-local/view-*'
    if ($fields.Name -cnotin $origins.Keys -or $fields.Repo -cne $origins[$fields.Name] -or
        $fields.Version -cnotmatch '^\d+\.\d+\.\d+$' -or $fields.ExpectedSize -cnotmatch '^[1-9]\d*$' -or $fields.ExpectedHash -cnotmatch '^[a-f0-9]{64}$' -or
        $fields.Asset -cnotmatch '^[a-z0-9.-]+\.tgz$' -or !$fields.Asset.EndsWith("-$($fields.Version).tgz") -or
        ($memo -and ($fields.TagPrefix -cne 'memo-v' -or $fields.Asset -cne "dsh-session-memo-$($fields.Version).tgz")) -or
        (!$memo -and $fields.TagPrefix)) { throw "Invalid office package declaration: $($fields.Name)" }
    $fields
}
# The setup guide's Release URL owns the office revision. Bump rN in both guides
# even for a community-only change; never reuse an earlier public tag.
$baseVersion = ($pins | Where-Object Name -ceq '@local/dsh-harness-enhanced').Version
$setup = [IO.File]::ReadAllText((Join-Path $docs 'office-setup.md'))
$revision = [regex]::Match($setup, '/releases/tags/office-' + [regex]::Escape($baseVersion) + '-r([1-9]\d*)`')
if (-not $revision.Success) { throw 'Set the office revision in office-setup.md for this Harness version.' }
$release = "$baseVersion-r$($revision.Groups[1].Value)"
$tag = "office-$release"
$assetName = "dsh-office-$release.zip"
$npm = foreach ($m in [regex]::Matches($source, "(?m)^    Name = '(?<name>[a-z0-9-]+)'; Version = '(\d+\.\d+\.\d+)'; Asset = '([^']+)'\r?\n    RegistryUrl = '([^']+)'\r?\n    ExpectedSize = (\d+); ExpectedHash = '([0-9a-f]{64})'")) {
    $name = $m.Groups['name'].Value
    $version = $m.Groups[1].Value
    $asset = $m.Groups[2].Value
    if ($name -cnotin 'dsh-toolbox-ui','dshmarket' -or $asset -cne "$name-$version.tgz" -or $asset -cnotmatch '^[a-z0-9.-]+\.tgz$' -or
        $m.Groups[3].Value -cne "https://registry.npmjs.org/$name/-/$asset") { throw "Invalid npm pin: $name" }
    @{Name=$name;Version=$version;Asset=$asset;ExpectedSize=[long]$m.Groups[4].Value;ExpectedHash=$m.Groups[5].Value}
}
$all = @($pins) + @($npm)
$capabilities = Get-OfficeCapabilities $docs $all
if (@($all.Asset | Select-Object -Unique).Count -ne $all.Count) { throw 'Duplicate release asset' }
if ($CheckUpdates) {
    # Read-only upstream discovery. A newer tag is a review candidate, never an install instruction.
    $updates = @(); $errors = @(); $releases = @{}
    foreach ($pin in $all) {
        try {
            if ($pin.Repo) {
                if (-not $releases.ContainsKey($pin.Repo)) {
                    $releases[$pin.Repo] = Invoke-RestMethod "https://api.github.com/repos/Leo19990721/$($pin.Repo)/releases?per_page=100" -TimeoutSec 25
                }
                # Shared repository: a release counts only for its own tag family AND asset.
                $tagPrefix = $pin.TagPrefix ?? 'v'
                $prefix = $pin.Asset.Substring(0, $pin.Asset.Length - $pin.Version.Length - 4)
                $latest = $releases[$pin.Repo] | Where-Object {
                    -not $_.draft -and -not $_.prerelease -and $_.tag_name -cmatch ('^'+[regex]::Escape($tagPrefix)+'\d+\.\d+\.\d+$') -and
                    ($prefix + $_.tag_name.Substring($tagPrefix.Length) + '.tgz') -cin $_.assets.name
                } |
                    ForEach-Object { $_.tag_name.Substring($tagPrefix.Length) } | Sort-Object { [version]$_ } -Descending | Select-Object -First 1
            } else {
                $latest = (Invoke-RestMethod "https://registry.npmjs.org/$($pin.Name)/latest" -TimeoutSec 25).version
            }
            if ($latest -cnotmatch '^\d+\.\d+\.\d+$') { throw 'No stable release found' }
            if ([version]$latest -gt [version]$pin.Version) { $updates += @{name=$pin.Name; current=$pin.Version; latest=$latest} }
        } catch { $errors += @{name=$pin.Name;error=$_.Exception.Message} }
    }
    [ordered]@{tag=$tag;asset=$assetName;updates=$updates;errors=$errors} | ConvertTo-Json -Compress -Depth 4
    if ($errors.Count) { exit 1 }
    if ($updates.Count) { exit 2 }
    return
}
foreach ($guide in 'office-setup.md','office-update.md') {
    $text = [IO.File]::ReadAllText((Join-Path $docs $guide))
    if (-not $text.Contains("/releases/download/$tag/$assetName.sha256") -or -not $text.Contains("/releases/download/$tag/$assetName)")) { throw "Stale kit link: $guide" }
}
$refs = Invoke-RestMethod "https://api.github.com/repos/Leo19990721/dsh-harness-enhanced/git/matching-refs/tags/office-$baseVersion-r" -TimeoutSec 25
$last = 0
foreach ($ref in $refs) {
    if ($ref.ref -cmatch ('^refs/tags/office-' + [regex]::Escape($baseVersion) + '-r(\d+)$')) {
        $last = [Math]::Max($last, [int]$Matches[1])
    }
}
if ([int]$revision.Groups[1].Value -le $last) { throw "Office revision already published. Use office-$baseVersion-r$($last + 1) in both guides." }
$output = [IO.Path]::GetFullPath($OutDir, $PSScriptRoot)
[void][IO.Directory]::CreateDirectory($output)
$zip = Join-Path $output $assetName
$lock = [IO.Path]::ChangeExtension($zip, '.json')
if ((Test-Path -LiteralPath $zip) -or (Test-Path -LiteralPath "$zip.sha256") -or (Test-Path -LiteralPath $lock)) { throw 'Office kit already exists.' }
$stage = Join-Path $output ('kit-' + [guid]::NewGuid().ToString('N'))
$media = Join-Path $stage 'bundles'
[void][IO.Directory]::CreateDirectory($media)
try {
    $files = 'setup-office.cmd','setup-office.ps1','set-office-policy.ps1','check-office.ps1','check-office-slots.ps1','desktop-deploy-common.ps1','setup-playwright-office.ps1','update-office-rules.ps1','office-AGENTS.md','office-setup.md','office-update.md','office-models.json','update-office-models.ps1','office-capabilities.json'
    foreach ($file in $files) {
        $path = Join-Path $docs $file
        if ($file.EndsWith('.ps1') -and [BitConverter]::ToString([IO.File]::ReadAllBytes($path), 0, 3) -ne 'EF-BB-BF') { throw "Windows PowerShell requires UTF-8 BOM for this kit: $file" }
        Copy-Item -LiteralPath $path -Destination $stage
    }
    foreach ($fields in $pins) {
        $file = Join-Path $media $fields.Asset
        [IO.File]::Copy((Join-Path $Packages $fields.Asset), $file, $false)
        if ((Get-Item -LiteralPath $file).Length -ne [long]$fields.ExpectedSize -or (Get-FileHash -LiteralPath $file).Hash -ine $fields.ExpectedHash) { throw "Release mismatch: $($fields.Asset)" }
        $json = & tar.exe -xOzf $file 'package/package.json'
        if ($LASTEXITCODE) { throw 'Missing plugin manifest.' }
        $manifest = $json -join "`n" | ConvertFrom-Json
        if ($manifest.name -cne $fields.Name -or $manifest.version -cne $fields.Version -or -not $manifest.dsh.bundle.patch) { throw "Unexpected package: $($fields.Asset)" }
    }
    # Pin public community media instead of fetching the latest registry version on site.
    foreach ($pin in $npm) {
        $name = $pin.Name; $version = $pin.Version; $asset = $pin.Asset
        $file = Join-Path $media $asset
        [IO.File]::Copy((Join-Path $Packages $asset), $file, $false)
        if ((Get-Item -LiteralPath $file).Length -ne $pin.ExpectedSize -or (Get-FileHash -LiteralPath $file).Hash -ine $pin.ExpectedHash) { throw "Release mismatch: $asset" }
        $pkg = (& tar.exe -xOzf $file 'package/package.json' | Out-String) | ConvertFrom-Json
        if ($LASTEXITCODE -or $pkg.version -cne $version -or $pkg.name -cne $name -or -not $pkg.dsh.bundle.patch -or $pkg.license -cne 'MIT') { throw "Unexpected package: $name" }
        $license = & tar.exe -xOzf $file 'package/LICENSE' | Out-String
        if ($LASTEXITCODE -or $license -notmatch 'Permission is hereby granted') { throw "Missing license: $name" }
        [IO.File]::WriteAllText((Join-Path $media "$name-LICENSE.txt"), $license)
    }
    $recovery = Join-Path $stage 'recovery'
    [void][IO.Directory]::CreateDirectory($recovery)
    # Older Toolbox Enhanced, Subscriptions and Windows MCP contain retired behavior.
    # Support original references by exact pin, but never redistribute those old binaries.
    $previous = [regex]::Matches($source, "(?m)^    '((?:local-dsh-harness-enhanced|local-dsh-harness-compaction|dsh-toolbox-ui|dshmarket)-[0-9.]+\.tgz)' = @\((\d+), '([0-9a-f]{64})'\)")
    if ($previous.Count -ne 17) { throw 'Recheck the approved office recovery list.' }
    foreach ($m in $previous) {
        $asset = $m.Groups[1].Value
        $file = Join-Path $recovery $asset
        [IO.File]::Copy((Join-Path $Packages $asset), $file, $false)
        if ((Get-Item -LiteralPath $file).Length -ne [long]$m.Groups[2].Value -or (Get-FileHash -LiteralPath $file).Hash -ine $m.Groups[3].Value) { throw "Recovery media mismatch: $asset" }
        $pkg = (& tar.exe -xOzf $file 'package/package.json' | Out-String) | ConvertFrom-Json
        $prefix = $pkg.name.Replace('@local/', '')
        if ($pkg.name -cin '@local/dsh-harness-enhanced','@local/dsh-harness-compaction') { $prefix = 'local-' + $prefix }
        if ($LASTEXITCODE -or -not $pkg.dsh.bundle.patch -or $asset -cne "$prefix-$($pkg.version).tgz") { throw "Invalid rollback package: $asset" }
    }
    $plugins = foreach ($pin in $all) {
        [ordered]@{name=$pin.Name;version=$pin.Version;sha256=$pin.ExpectedHash;asset=$pin.Asset}
    }
    $staged = Get-OfficeCapabilities $stage $all
    if (($staged | ConvertTo-Json -Depth 10) -cne ($capabilities | ConvertTo-Json -Depth 10)) { throw 'Office capabilities changed during packaging.' }
    $manifest = [ordered]@{tag=$tag;asset=$assetName;plugins=$plugins;capabilities=$capabilities} | ConvertTo-Json -Depth 10
    [IO.File]::WriteAllText((Join-Path $stage 'office-manifest.json'), "$manifest`n")
    if (!$source.Contains("`$officeKitLock = ''")) { throw 'Missing office inventory verification.' }
    $lockHash = (Get-FileHash -LiteralPath (Join-Path $stage 'office-manifest.json')).Hash
    $source = $source.Replace("`$officeKitLock = ''", "`$officeKitLock = '$lockHash'")
    [IO.File]::WriteAllText((Join-Path $stage 'install-plugins.ps1'),$source,[Text.UTF8Encoding]::new($true))
    Compress-Archive -LiteralPath @(Get-ChildItem -LiteralPath $stage | ForEach-Object FullName) -DestinationPath $zip
    $hash = (Get-FileHash -LiteralPath $zip).Hash.ToLowerInvariant()
    [IO.File]::WriteAllText("$zip.sha256", "$hash  $([IO.Path]::GetFileName($zip))`n")
    [IO.File]::WriteAllText($lock, "$manifest`n")
    Write-Output "$zip $hash"
} finally {
    $resolved = (Resolve-Path -LiteralPath $stage).Path
    if ($resolved -ceq $stage -and (Split-Path $stage -Parent) -ceq $output -and (Split-Path $stage -Leaf) -match '^kit-[0-9a-f]{32}$') { Remove-Item -LiteralPath $resolved -Recurse -Force }
}
