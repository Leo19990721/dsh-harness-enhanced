#requires -Version 7.0
[CmdletBinding()]
param([Parameter(Mandatory)][string]$Packages, [string]$OutDir = '.local-install')
$ErrorActionPreference = 'Stop'
$docs = Join-Path $PSScriptRoot 'docs'
$source = [IO.File]::ReadAllText((Join-Path $docs 'install-plugins.ps1'))
# Read only the data rows for the office profile, never run the installer while packing.
$office = [regex]::Match($source, '(?ms)^\$bundles = @\(\r?\n(.*?)^\)\r?$')
$rows = [regex]::Matches($office.Groups[1].Value, '(?s)@\{([^{}]+)\}')
if ($rows.Count -ne 4) { throw 'Expected four office release declarations.' }
$names = @('@local/dsh-harness-enhanced','@local/dsh-toolbox-enhanced','dsh-windows-mcp','dsh-subscriptions-enhanced')
$release = (Get-Content -LiteralPath (Join-Path $PSScriptRoot 'package.json') -Raw | ConvertFrom-Json).version
$output = [IO.Path]::GetFullPath($OutDir, $PSScriptRoot)
[void][IO.Directory]::CreateDirectory($output)
$zip = Join-Path $output "dsh-office-$release.zip"
if ((Test-Path -LiteralPath $zip) -or (Test-Path -LiteralPath "$zip.sha256")) { throw 'Office kit already exists.' }
$stage = Join-Path $output ('kit-' + [guid]::NewGuid().ToString('N'))
$media = Join-Path $stage 'bundles'
[void][IO.Directory]::CreateDirectory($media)
try {
    $files = 'setup-office.cmd','setup-office.ps1','install-plugins.ps1','desktop-deploy-common.ps1','setup-playwright-office.ps1','update-office-rules.ps1','office-AGENTS.md','office-setup.md','office-update.md','office-models.json','update-office-models.ps1'
    foreach ($file in $files) {
        $path = Join-Path $docs $file
        if ($file.EndsWith('.ps1') -and [BitConverter]::ToString([IO.File]::ReadAllBytes($path), 0, 3) -ne 'EF-BB-BF') { throw "Windows PowerShell requires UTF-8 BOM for this kit: $file" }
        Copy-Item -LiteralPath $path -Destination $stage
    }
    foreach ($row in $rows) {
        $fields = @{}
        foreach ($m in [regex]::Matches($row.Groups[1].Value, "(\w+)\s*=\s*(?:'([^']+)'|(\d+))")) { $fields[$m.Groups[1].Value] = $m.Groups[2].Value + $m.Groups[3].Value }
        if ($fields.Name -cnotin $names -or $fields.Asset -cnotmatch '^[a-z0-9.-]+\.tgz$' -or
            ($fields.Name -eq '@local/dsh-harness-enhanced' -and $fields.Version -cne $release)) { throw 'Check office package list and release versions.' }
        $names = @($names | Where-Object { $_ -cne $fields.Name })
        $file = Join-Path $media $fields.Asset
        [IO.File]::Copy((Join-Path $Packages $fields.Asset), $file, $false)
        if ((Get-Item -LiteralPath $file).Length -ne [long]$fields.ExpectedSize -or (Get-FileHash -LiteralPath $file).Hash -ine $fields.ExpectedHash) { throw "Release mismatch: $($fields.Asset)" }
        $json = & tar.exe -xOzf $file 'package/package.json'
        if ($LASTEXITCODE) { throw 'Missing plugin manifest.' }
        $manifest = $json -join "`n" | ConvertFrom-Json
        if ($manifest.name -cne $fields.Name -or $manifest.version -cne $fields.Version -or -not $manifest.dsh.bundle.patch) { throw "Unexpected package: $($fields.Asset)" }
    }
    # Pin public community media instead of fetching the latest registry version on site.
    foreach ($name in 'dsh-toolbox-ui','dshmarket') {
        $m = [regex]::Match($source, "(?ms)^    Name = '$name'; Version = '([^']+)'; Asset = '([^']+)'\r?\n    RegistryUrl = '[^']+'\r?\n    ExpectedSize = (\d+); ExpectedHash = '([0-9a-f]{64})'")
        if (-not $m.Success) { throw "Missing npm pin: $name" }
        $version = $m.Groups[1].Value
        $asset = $m.Groups[2].Value
        if ($asset -cne "$name-$version.tgz" -or $asset -cnotmatch '^[a-z0-9.-]+\.tgz$') { throw 'Invalid asset name' }
        $file = Join-Path $media $asset
        [IO.File]::Copy((Join-Path $Packages $asset), $file, $false)
        if ((Get-Item -LiteralPath $file).Length -ne [long]$m.Groups[3].Value -or (Get-FileHash -LiteralPath $file).Hash -ine $m.Groups[4].Value) { throw "Release mismatch: $asset" }
        $pkg = (& tar.exe -xOzf $file 'package/package.json' | Out-String) | ConvertFrom-Json
        if ($LASTEXITCODE -or $pkg.version -cne $version -or $pkg.name -cne $name -or -not $pkg.dsh.bundle.patch -or $pkg.license -cne 'MIT') { throw "Unexpected package: $name" }
        $license = & tar.exe -xOzf $file 'package/LICENSE' | Out-String
        if ($LASTEXITCODE -or $license -notmatch 'Permission is hereby granted') { throw "Missing license: $name" }
        [IO.File]::WriteAllText((Join-Path $media "$name-LICENSE.txt"), $license)
    }
    $recovery = Join-Path $stage 'recovery'
    [void][IO.Directory]::CreateDirectory($recovery)
    $previous = [regex]::Matches($source, "(?m)^    '((?:local-dsh-harness-enhanced|dsh-toolbox-enhanced|dsh-windows-mcp|dsh-subscriptions-enhanced|dsh-toolbox-ui|dshmarket)-[0-9.]+\.tgz)' = @\((\d+), '([0-9a-f]{64})'\)")
    if ($previous.Count -ne 15) { throw 'Recheck the approved office recovery list.' }
    foreach ($m in $previous) {
        $asset = $m.Groups[1].Value
        $file = Join-Path $recovery $asset
        [IO.File]::Copy((Join-Path $Packages $asset), $file, $false)
        if ((Get-Item -LiteralPath $file).Length -ne [long]$m.Groups[2].Value -or (Get-FileHash -LiteralPath $file).Hash -ine $m.Groups[3].Value) { throw "Recovery media mismatch: $asset" }
    }
    Compress-Archive -LiteralPath @(Get-ChildItem -LiteralPath $stage | ForEach-Object FullName) -DestinationPath $zip
    $hash = (Get-FileHash -LiteralPath $zip).Hash.ToLowerInvariant()
    [IO.File]::WriteAllText("$zip.sha256", "$hash  $([IO.Path]::GetFileName($zip))`n")
    Write-Output "$zip $hash"
} finally {
    $resolved = (Resolve-Path -LiteralPath $stage).Path
    if ($resolved -ceq $stage -and (Split-Path $stage -Parent) -ceq $output -and (Split-Path $stage -Leaf) -match '^kit-[0-9a-f]{32}$') { Remove-Item -LiteralPath $resolved -Recurse -Force }
}
