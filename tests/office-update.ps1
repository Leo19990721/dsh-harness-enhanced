#requires -Version 7.4
# Exercise Windows PowerShell against a local, already extracted office kit. Never run the CLI.
param([Parameter(Mandatory)][string]$Kit)
$ErrorActionPreference = 'Stop'
$kitDir = (Resolve-Path -LiteralPath $Kit).Path
$testDir = Join-Path ([IO.Path]::GetTempPath()) ('office-test-' + [guid]::NewGuid().ToString('N'))
$oldHome = $env:DSH_HOME
$oldModules = $env:PSModulePath
$env:DSH_HOME = Join-Path $testDir '办公 目录'
$env:PSModulePath = "$env:SystemRoot\System32\WindowsPowerShell\v1.0\Modules"
$profileDir = Join-Path $env:DSH_HOME 'profiles\desktop'
$patch = Join-Path $profileDir 'cordis.patch.yml'
$prefs = Join-Path $env:DSH_HOME 'plugins\subscriptions\provider-settings.json'
$stage = Join-Path $env:DSH_HOME 'plugin-packages'
function Seed([string]$file,[string]$text) {
    [void][IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($file))
    [IO.File]::WriteAllText($file,$text)
}
function Run([int]$code, [string]$script, [string[]]$options) {
    $log = & "$env:SystemRoot\System32\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -File "$kitDir\$script.ps1" @options 2>&1
    if ($LASTEXITCODE -ne $code) { throw "$script expected $code got $LASTEXITCODE : $log" }
    return ($log -join "`n")
}
function Set-Packages([bool]$old) {
    $deps = [ordered]@{}
    foreach ($item in Get-ChildItem "$kitDir\bundles" -Filter '*.tgz') {
        # Earlier office deployment, plus the observed independently updated marketplace.
        $oldNames = @{
            'local-dsh-harness-enhanced' = 'local-dsh-harness-enhanced-0.1.35.tgz'
            'dsh-toolbox-enhanced' = 'dsh-toolbox-enhanced-0.1.11.tgz'
            'dsh-windows-mcp' = 'dsh-windows-mcp-0.2.23.tgz'
            'dsh-subscriptions-enhanced' = 'dsh-subscriptions-enhanced-0.4.51.tgz'
            'dsh-toolbox-ui' = 'dsh-toolbox-ui-2.0.5.tgz'
            'dshmarket' = 'dshmarket-1.88.8.tgz'
        }
        $key = $item.Name -replace '-[0-9.]+\.tgz$',''
        $orig = if ($old) { Get-Item -LiteralPath "$kitDir\recovery\$($oldNames[$key])" } else { $item }
        $path = Join-Path $stage $orig.Name
        if (-not (Test-Path $path)) { [IO.File]::Copy($orig.FullName,$path) }
        $pkg = (& tar.exe -xOzf $path package/package.json | Out-String)
        if ($LASTEXITCODE) { throw 'Missing manifest' }
        $name = ($pkg | ConvertFrom-Json).name
        $deps[$name] = 'file:' + $path.Replace('\','/')
        Seed "$profileDir\node_modules\$name\package.json" $pkg
        if ($name -eq '@local/dsh-harness-enhanced') {
            & tar.exe -xzf $path -C "$profileDir\node_modules\$name" --strip-components 1 package/package.json package/cordis.patch.yml package/model-visibility-host.js
            if ($LASTEXITCODE) { throw 'Missing model provider' }
        }
    }
    $script:manifest = @{dependencies=$deps;dsh=@{profile=@{bundles=@($deps.Keys)}}}
    Seed "$profileDir\package.json" ($manifest|ConvertTo-Json -Depth 6)
}
try {
    [void][IO.Directory]::CreateDirectory($stage)
    $initial = "# original`r`n- insert: []`r`n...`r`n"
    Seed $patch $initial
    Set-Packages $true
    $before = (Get-FileHash "$profileDir\package.json").Hash
    $manifest.dependencies.dshmarket = 'file://host.invalid/share/custom.tgz'
    Seed "$profileDir\package.json" ($manifest | ConvertTo-Json -Depth 6)
    $mixed = (Get-FileHash "$profileDir\package.json").Hash
    foreach ($mode in '-PlanOnline','-Install') {
        $response = Run 2 install-plugins @($mode)
        $result = (($response -split "`n" | Where-Object { $_.StartsWith('OFFICE_PLAN=') }).Substring(12)) | ConvertFrom-Json
        if ($result.paths.Count -or $result.prepared.Count -ne 5 -or $result.prepared -match 'dshmarket-' -or
            $result.blockedBy.Count -ne 1 -or $result.blockedBy[0] -cne 'dshmarket' -or $response -match 'host\.invalid') { throw "Unsafe mixed plan: $response" }
        foreach ($candidate in $result.prepared) {
            if ((Split-Path $candidate -Parent) -cne $stage -or (Get-FileHash -LiteralPath $candidate).Hash -ne (Get-FileHash "$kitDir\bundles\$(Split-Path $candidate -Leaf)").Hash) { throw 'Invalid prepared media' }
        }
        if ($mixed -ne (Get-FileHash "$profileDir\package.json").Hash -or [IO.File]::ReadAllText($patch) -cne $initial) { throw 'Unsafe shared profile write' }
    }
    Write-Host 'PASS: unsafe market reference isolated online and offline; five verified candidates, zero submitted, profile untouched'
    Set-Packages $true
    $log = Run 0 install-plugins @('-PlanOnline')
    $plan = (($log -split "`n" | Where-Object { $_.StartsWith('OFFICE_PLAN=') }).Substring(12)) | ConvertFrom-Json
    $expected = @(Get-ChildItem "$kitDir\bundles" -Filter '*.tgz' | ForEach-Object Name)
    if ($plan.enabled -ne $false -or $plan.paths.Count -ne 6 -or $plan.paths[-1] -notlike '*\local-dsh-harness-enhanced-*.tgz' -or (Compare-Object $plan.paths @($expected | ForEach-Object { "$stage\$_" }))) { throw "Unexpected online plan: $log" }
    foreach ($asset in $expected) { if ((Get-FileHash "$stage\$asset").Hash -ne (Get-FileHash "$kitDir\bundles\$asset").Hash) { throw "Incorrect staged archive: $asset" } }
    if ($before -ne (Get-FileHash "$profileDir\package.json").Hash -or [IO.File]::ReadAllText($patch) -cne $initial) { throw 'plan wrote profile' }
    $manifest.dependencies.'dsh-toolbox-ui' = '^2.0.5'
    Seed "$profileDir\package.json" ($manifest | ConvertTo-Json -Depth 6)
    $lock = "importers:`n  .:`n    dependencies:`n      dsh-toolbox-ui:`n        specifier: ^2.0.5`n        version: 2.0.5`npackages:`n`n  dsh-toolbox-ui@2.0.5:`n    resolution: {integrity: sha512-Fnnaqg0s57Z6m4lfp95H8GkoS12kDvoLMNZlCgeDuYc+Lahah7jcKJGCHjAQBsM18cCm7Hff7By8Uz20SBKt3w==}`n"
    Seed "$profileDir\pnpm-lock.yaml" $lock
    function Assert-Plan([int]$count, [string]$excluded) {
        $response = Run 0 install-plugins @('-PlanOnline')
        $result = (($response -split "`n" | Where-Object { $_.StartsWith('OFFICE_PLAN=') }).Substring(12)) | ConvertFrom-Json
        if ($result.paths.Count -ne $count -or ($excluded -and ($result.paths -match $excluded -or -not $result.preserved.Count))) { throw $response }
    }
    Assert-Plan 6 ''
    Seed "$profileDir\pnpm-lock.yaml" $lock.Replace('sha512-Fn','sha512-0n')
    Assert-Plan 5 'toolbox-ui'
    Set-Packages $true
    $manifest.dependencies.dshmarket = '^1.88.5'
    Seed "$profileDir\package.json" ($manifest | ConvertTo-Json -Depth 6)
    $marketLock = @'
lockfileVersion: '9.0'
importers:
  .:
    dependencies:
      dshmarket:
        specifier: ^1.88.5
        version: 1.88.8(@deepseek-ai/cordis@4.3.0)
packages:
  dshmarket@1.88.8:
    resolution: {integrity: sha512-cTuFGUcswTWHlo3eFz+yefy19LCNwAYUMQtTOyeYC7kVp48apkhYLhzfyNfRf+XuBME2E51XfD3eKqc48E6/4w==}
'@
    Seed "$profileDir\pnpm-lock.yaml" $marketLock
    Assert-Plan 6 ''
    foreach ($bad in $marketLock.Replace('sha512-cT','sha512-0T'), $marketLock.Replace('version: 1.88.8','version: 1.88.7'),
        $marketLock.Replace('specifier: ^1.88.5','specifier: ^1.88.4'), $marketLock.Replace('{integrity:', '{tarball: https://host.invalid/private.tgz, integrity:')) {
        Seed "$profileDir\pnpm-lock.yaml" $bad
        Assert-Plan 5 'dshmarket'
    }
    $manifest.dependencies.dshmarket = '^1.89.0'
    Seed "$profileDir\package.json" ($manifest | ConvertTo-Json -Depth 6)
    Seed "$profileDir\pnpm-lock.yaml" $marketLock.Replace('^1.88.5','^1.89.0')
    Assert-Plan 5 'dshmarket'
    Write-Host 'PASS: verified ^1.88.5 -> 1.88.8; bad hash, importer, private tarball and out-of-range install isolated'
    Set-Packages $true
    $manifest.dsh.profile.bundles = @($manifest.dsh.profile.bundles | Where-Object { $_ -ne 'dsh-toolbox-ui' })
    Seed "$profileDir\package.json" ($manifest | ConvertTo-Json -Depth 6)
    Assert-Plan 5 'toolbox-ui'
    Set-Packages $true
    Seed "$stage\dshmarket-1.88.8.tgz" 'custom archive'
    Assert-Plan 5 'dshmarket'
    [IO.File]::Copy("$kitDir\recovery\dshmarket-1.88.8.tgz", "$stage\dshmarket-1.88.8.tgz", $true)
    $market = "$profileDir\node_modules\dshmarket\package.json"
    $newer = [IO.File]::ReadAllText($market) | ConvertFrom-Json
    $newer.version = '9.0.0'
    Seed $market ($newer | ConvertTo-Json -Depth 30)
    Assert-Plan 5 ''
    Set-Packages $true
    Write-Host 'PASS: 0.1.35 + market 1.88.8 -> 6 upgrades; bad source, newer version, lock mismatch isolated'
    # Exercise the real compatibility evaluator against an earlier Desktop's declarations.
    # Only the fixture's runtime-version argument changes; no live settings or exemptions.
    $actualKit = $kitDir
    $kitDir = Join-Path $testDir 'compat'
    [void][IO.Directory]::CreateDirectory($kitDir)
    Copy-Item -LiteralPath "$actualKit\install-plugins.ps1" -Destination $kitDir
    Copy-Item -LiteralPath "$actualKit\bundles","$actualKit\recovery" -Destination $kitDir -Recurse
    $common = [IO.File]::ReadAllText("$actualKit\desktop-deploy-common.ps1")
    $older = $common.Replace('boot.evaluatePluginCompatibility(input.bundle)', "boot.evaluatePluginCompatibility(input.bundle, {}, '0.3.0-rc.4')")
    if ($older -ceq $common) { throw 'Missing native compatibility hook' }
    [IO.File]::WriteAllText("$kitDir\desktop-deploy-common.ps1",$older,[Text.UTF8Encoding]::new($true))
    $fallback = 'dsh-toolbox-ui-2.4.2.tgz'
    $log = Run 0 install-plugins @('-PlanOnline')
    $plan = (($log -split "`n" | Where-Object { $_.StartsWith('OFFICE_PLAN=') }).Substring(12)) | ConvertFrom-Json
    if ("$stage\$fallback" -notin $plan.paths -or $plan.paths -match 'dsh-toolbox-ui-2\.4\.3' -or
        (Get-FileHash "$stage\$fallback").Hash -ne (Get-FileHash "$kitDir\recovery\$fallback").Hash) { throw "Fallback not selected: $log" }
    $manifest.dependencies.'dsh-toolbox-ui' = 'file:' + "$stage\$fallback".Replace('\','/')
    Seed "$profileDir\node_modules\dsh-toolbox-ui\package.json" (& tar.exe -xOzf "$stage\$fallback" package/package.json | Out-String)
    Seed "$profileDir\package.json" ($manifest | ConvertTo-Json -Depth 6)
    $log = Run 0 install-plugins @('-PlanOnline')
    $plan = (($log -split "`n" | Where-Object { $_.StartsWith('OFFICE_PLAN=') }).Substring(12)) | ConvertFrom-Json
    if ($plan.paths -match 'dsh-toolbox-ui-' -or $plan.paths.Count -ne 5) { throw "Compatible toolbox replaced: $log" }
    $kitDir = $actualKit
    Set-Packages $true
    Write-Host 'PASS: native declaration refusal selects verified fallback, preserves equal install and independent upgrades'
    $models = 'update-office-models'
    $manifest.dependencies.'@local/dsh-harness-enhanced' = 'file:../../plugin-packages/unverified.tgz'
    Seed "$stage\unverified.tgz" 'same-name counterfeit'
    Seed "$profileDir\package.json" ($manifest | ConvertTo-Json -Depth 6)
    $null = Run 2 $models
    Set-Packages $true
    Seed "$profileDir\node_modules\@local\dsh-harness-enhanced\model-visibility-host.js" 'modified'
    $null = Run 2 $models
    if ([IO.File]::ReadAllText($patch) -cne $initial -or @(Get-ChildItem "$patch.office-*.bak").Count) { throw 'Untrusted provider changed model settings' }
    Write-Host 'PASS: standalone model updates reject counterfeit sources and modified provider code'
    Set-Packages $true
    $null = Run 3 $models @('-Check')
    $null = Run 0 $models
    $saved = [IO.File]::ReadAllText($patch)
    if ($saved -notmatch 'gpt-6.2-astra' -or $saved -match 'visibleModels' -or -not $saved.EndsWith("...`r`n") -or -not $saved.StartsWith("# original`r`n- insert: []")) { throw 'unexpected model patch' }
    $null = Run 0 $models
    if ([IO.File]::ReadAllText($patch) -cne $saved -or @(Get-ChildItem "$patch.office-*.bak").Count -ne 1) { throw 'unnecessary write' }
    foreach ($inputRow in '[]', '["hand-picked"]') {
        Seed $prefs ('{"providers":{"codex":{"visibleModels":' + $inputRow + '}},"toolHistory":[]}')
        $stamp = (Get-FileHash $prefs).Hash
        $null = Run 2 $models
        if ($stamp -ne (Get-FileHash $prefs).Hash) { throw 'changed manual selection' }
    }
    Seed $prefs '{"providers":{},"toolHistory":[]}'
    foreach ($preserve in @('- id: harness-enhanced-model-visibility' + "`n  disabled: true", $saved.Replace('deepseek-v4-pro','chosen'))) {
        Seed $patch $preserve
        $null = Run 2 $models
        if ([IO.File]::ReadAllText($patch) -cne $preserve) { throw 'overwrote local override' }
    }
    Seed $patch '[]'
    $null = Run 0 $models
    $null = Run 0 $models @('-Check')
    $manifest.dsh.profile.bundles = @($manifest.dsh.profile.bundles | Where-Object { $_ -ne 'dshmarket' })
    Seed "$profileDir\package.json" ($manifest|ConvertTo-Json -Depth 6)
    Assert-Plan 5 'dshmarket'
    Set-Packages $false
    $log = Run 0 install-plugins @('-PlanOnline')
    if ($log -notmatch '"paths":\[\]') { throw 'expected empty plan' }
    $manifest.dsh.profile.bundles = @($manifest.dsh.profile.bundles | Where-Object { $_ -ne 'dshmarket' })
    $manifest.dependencies.Remove('dshmarket')
    Seed "$profileDir\package.json" ($manifest|ConvertTo-Json -Depth 6)
    $missing = (Resolve-Path -LiteralPath "$profileDir\node_modules\dshmarket").Path
    if ($missing -cne "$testDir\办公 目录\profiles\desktop\node_modules\dshmarket" -or (Get-Item $missing).Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'fixture mismatch' }
    [IO.Directory]::Move($missing,"$testDir\missing")
    $null = Run 3 install-plugins @('-PlanOnline')
    Seed "$env:DSH_HOME\plugin-sync\dsh-env-sync\skills-managed.json" '{}'
    $prior = (Get-FileHash $patch).Hash
    $null = Run 1 install-plugins @('-PlanOnline')
    $null = Run 1 $models
    if ($prior -ne (Get-FileHash $patch).Hash) { throw 'edited synchronized profile' }
    Write-Host 'PASS: aligned / disabled / missing / synced profile; models add, idempotency, manual, disabled, custom, empty, explicit YAML end'
} finally {
    $env:DSH_HOME = $oldHome
    $env:PSModulePath = $oldModules
    if ((Resolve-Path -LiteralPath $testDir).Path -cne $testDir -or [IO.Path]::GetFileName($testDir) -notmatch '^office-test-[0-9a-f]{32}$' -or (Get-Item $testDir).Attributes -band [IO.FileAttributes]::ReparsePoint -or (Get-ChildItem -LiteralPath $testDir -Recurse -Force -Attributes ReparsePoint)) { throw 'Unsafe fixture' }
    [IO.Directory]::Delete($testDir,$true)
}
