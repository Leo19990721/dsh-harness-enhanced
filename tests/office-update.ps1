#requires -Version 7.4
# Exercise Windows PowerShell against a local, already extracted office kit. Never run the CLI.
# -PriorPackages points to the verified 0.1.64-r1 recovery directory (or a separate copy
# of Toolbox Enhanced 0.1.11, Windows MCP 0.2.23 and Subscriptions 0.4.51). Do not redistribute.
param([Parameter(Mandatory)][string]$Kit, [Parameter(Mandatory)][string]$PriorPackages)
$ErrorActionPreference = 'Stop'
$kitDir = (Resolve-Path -LiteralPath $Kit).Path
$testDir = Join-Path ([IO.Path]::GetTempPath()) ('office-test-' + [guid]::NewGuid().ToString('N'))
$oldHome = $env:DSH_HOME
$oldModules = $env:PSModulePath
$oldMarket = $env:DSH_MARKET_POLICY
$oldProgramData = $env:ProgramData
$env:DSH_MARKET_POLICY = $null
$env:ProgramData = Join-Path $testDir 'program-data'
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
function Set-Packages([bool]$old, [switch]$NoCompaction) {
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
        if ($NoCompaction -and $key -eq 'local-dsh-harness-compaction') { continue }
        $orig = if ($old -and $key -cin 'dsh-toolbox-enhanced','dsh-subscriptions-enhanced','dsh-windows-mcp') {
            Get-Item -LiteralPath (Join-Path $PriorPackages $oldNames[$key])
        } elseif ($old -and $oldNames[$key]) { Get-Item -LiteralPath "$kitDir\recovery\$($oldNames[$key])" } else { $item }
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
    if ((Get-FileHash -LiteralPath "$PriorPackages\dsh-toolbox-enhanced-0.1.11.tgz").Hash -ine 'fc1a6e357f577c6f1cea38ae97a78aa8ae62a8318ddb23506dad29079397146c') { throw 'Unexpected prior Toolbox archive' }
    if ((Get-FileHash -LiteralPath "$PriorPackages\dsh-subscriptions-enhanced-0.4.51.tgz").Hash -ine 'b936f5c210762630b668cc6b9b94f54a2946ae24e870a7670d3e067bf3e544aa') { throw 'Unexpected prior subscription archive' }
    if ((Get-FileHash -LiteralPath "$PriorPackages\dsh-windows-mcp-0.2.23.tgz").Hash -ine '6e5b80c32d30a1da125fc891204a55b0e660fc86f69b7a0e887e3940a878a927') { throw 'Unexpected prior Windows MCP archive' }
    if (Get-ChildItem -LiteralPath "$kitDir\recovery" | Where-Object Name -match '^dsh-((toolbox|subscriptions)-enhanced|windows-mcp)-') { throw 'Legacy personal bundles in kit' }
    $scriptText = [IO.File]::ReadAllText("$kitDir\install-plugins.ps1")
    if ($scriptText -match "'full'|dsh-remote-enhanced|ds-harness-remote|PersonalProfile") { throw 'Personal installer content shipped' }
    [void][IO.Directory]::CreateDirectory($stage)
    $initial = "# original`r`n- insert: []`r`n...`r`n"
    Seed $patch $initial
    $backend = '@local/dsh-harness-compaction'
    $backendAsset = (Get-ChildItem "$kitDir\bundles" -Filter 'local-dsh-harness-compaction-*.tgz').Name
    function Migration-Plan([int]$exitCode, [switch]$Verified) {
        $params = @('-PlanOnline')
        if ($Verified) { $params += '-CompactionActive' }
        $lines = Run $exitCode install-plugins $params
        return (($lines -split "`n" | Where-Object { $_.StartsWith('OFFICE_PLAN=') }).Substring(12) | ConvertFrom-Json)
    }
    function Assert-Held($result) {
        if ($result.phase -cne 'verify-compaction' -or $result.enabled -or $result.paths.Count -ne 5 -or
            $result.paths -match 'local-dsh-harness-' -or -not $result.preserved.Count) { throw "Unsafe legacy upgrade: $($result|ConvertTo-Json -Compress)" }
    }
    Set-Packages $true -NoCompaction
    $null = Run 1 install-plugins @('-Profile','full','-Install')
    if ((Test-Path "$profileDir\office-profile.json") -or (Test-Path "$env:DSH_HOME\dsh-market\policy.json")) { throw 'Invalid profile selection wrote Office policy' }
    $first = Migration-Plan 0 -Verified
    if (-not $first.policyRequired -or 'office-policy:missing' -cnotin $first.audit -or (Test-Path "$profileDir\office-profile.json") -or (Test-Path "$env:DSH_HOME\dsh-market\policy.json")) { throw 'Unexpected online policy write or missing audit' }
    if ($first.phase -cne 'install-compaction' -or $first.paths.Count -ne 1 -or -not $first.enabled -or
        $first.paths[0] -cne "$stage\$backendAsset" -or $first.prepared -match 'local-dsh-harness-enhanced' -or
        (Get-FileHash "$stage\$backendAsset").Hash -ne (Get-FileHash "$kitDir\bundles\$backendAsset").Hash) { throw 'Expected standalone Compaction first' }
    Seed "$stage\$backendAsset" 'not verified'
    Assert-Held (Migration-Plan 0 -Verified)
    [IO.File]::Copy("$kitDir\bundles\$backendAsset", "$stage\$backendAsset", $true)
    foreach ($choice in "- id: harness-enhanced-preset-overlay`n  disabled: true", "- id: harness-compaction`n  config: {custom: true}") {
        Seed $patch $choice
        Assert-Held (Migration-Plan 0 -Verified)
        if ([IO.File]::ReadAllText($patch) -cne $choice) { throw 'Replaced disabled/custom overlay' }
    }
    Seed $patch $initial
    $homePatch = "$env:DSH_HOME\cordis.patch.yml"
    Seed $homePatch "- id: harness-compaction`n  disabled: true"
    Assert-Held (Migration-Plan 0 -Verified)
    Seed $homePatch '[]'
    foreach ($section in 'devDependencies','optionalDependencies','peerDependencies') {
        $manifest[$section] = @{ $backend = 'file:../../plugin-packages/private.tgz' }
        Seed "$profileDir\package.json" ($manifest | ConvertTo-Json -Depth 6)
        Assert-Held (Migration-Plan 0 -Verified)
        $manifest.Remove($section)
    }
    Set-Packages $true
    Assert-Held (Migration-Plan 0)
    $manifest.optionalDependencies = @{ $backend = 'file:../../plugin-packages/custom.tgz' }
    Seed "$profileDir\package.json" ($manifest | ConvertTo-Json -Depth 6)
    Assert-Held (Migration-Plan 0 -Verified)
    $manifest.Remove('optionalDependencies')
    $manifest.devDependencies = @{ 'dsh-plugin-subscriptions-enhanced' = 'npm:custom@1.0.0' }
    Seed "$profileDir\package.json" ($manifest | ConvertTo-Json -Depth 6)
    $alias = Migration-Plan 0 -Verified
    if ($alias.paths.Count -ne 5 -or $alias.paths -match 'subscriptions' -or -not $alias.preserved.Count) { throw 'Overrode a legacy subscription alias' }
    $manifest.Remove('devDependencies')
    Write-Host 'PASS: optional, dev, peer, duplicate and legacy alias dependencies preserved independently'
    foreach ($old in $true,$false) {
        Set-Packages $old
        $override = "- id: preset-standard`n  config:`n    plugins:`n      - name: '@local/dsh-harness-enhanced/compaction'"
        Seed $patch $override
        $held = if ($old) { Migration-Plan 0 -Verified } else { Migration-Plan 2 -Verified }
        if ($held.paths -match 'local-dsh-harness-' -or $held.enabled -or -not $held.preserved.Count -or
            ($old -and $held.paths.Count -ne 5) -or [IO.File]::ReadAllText($patch) -cne $override) { throw 'Legacy backend reference not preserved' }
    }
    Seed $patch $initial
    Set-Packages $true
    Write-Host 'PASS: explicit old backend reference protects legacy and current main package even after activation confirmation'
    $manifest.dsh.profile.bundles = @($manifest.dsh.profile.bundles | Where-Object { $_ -ne $backend })
    Seed "$profileDir\package.json" ($manifest | ConvertTo-Json -Depth 6)
    Assert-Held (Migration-Plan 0 -Verified)
    Set-Packages $true
    $manifest.dependencies[$backend] = 'file:../../plugin-packages/custom.tgz'
    Seed "$stage\custom.tgz" 'private copy'
    Seed "$profileDir\package.json" ($manifest | ConvertTo-Json -Depth 6)
    Assert-Held (Migration-Plan 0 -Verified)
    Write-Host 'PASS: standalone Compaction first; unavailable, unverified, disabled or custom backend keeps old Harness; independent items continue'
    Set-Packages $true
    $before = (Get-FileHash "$profileDir\package.json").Hash
    $manifest.dependencies.dshmarket = 'file://host.invalid/share/custom.tgz'
    Seed "$profileDir\package.json" ($manifest | ConvertTo-Json -Depth 6)
    $mixed = (Get-FileHash "$profileDir\package.json").Hash
    foreach ($mode in '-PlanOnline','-Install') {
        $response = Run 2 install-plugins @($mode,'-CompactionActive')
        $result = (($response -split "`n" | Where-Object { $_.StartsWith('OFFICE_PLAN=') }).Substring(12)) | ConvertFrom-Json
        if ($result.paths.Count -or $result.prepared.Count -ne 5 -or $result.prepared -match 'dshmarket-' -or
            $result.blockedBy.Count -ne 1 -or $result.blockedBy[0] -cne 'dshmarket' -or $response -match 'host\.invalid') { throw "Unsafe mixed plan: $response" }
        foreach ($candidate in $result.prepared) {
            if ((Split-Path $candidate -Parent) -cne $stage -or (Get-FileHash -LiteralPath $candidate).Hash -ne (Get-FileHash "$kitDir\bundles\$(Split-Path $candidate -Leaf)").Hash) { throw 'Invalid prepared media' }
        }
        if ($mixed -ne (Get-FileHash "$profileDir\package.json").Hash -or [IO.File]::ReadAllText($patch) -cne $initial) { throw 'Unsafe shared profile write' }
    }
    Write-Host 'PASS: unsafe market reference isolated online and offline; five verified candidates, zero submitted, profile untouched'
    if ((Test-Path "$profileDir\office-profile.json") -or (Test-Path "$env:DSH_HOME\dsh-market\policy.json")) { throw 'Blocked profile unexpectedly received Office policy' }
    Set-Packages $true
    $log = Run 0 install-plugins @('-PlanOnline','-CompactionActive')
    $plan = (($log -split "`n" | Where-Object { $_.StartsWith('OFFICE_PLAN=') }).Substring(12)) | ConvertFrom-Json
    $expected = @(([IO.File]::ReadAllText("$kitDir\office-manifest.json") | ConvertFrom-Json).plugins | Where-Object { $manifest.dependencies[$_.name] -and !$manifest.dependencies[$_.name].EndsWith('/'+$_.asset) } | ForEach-Object asset)
    if ($plan.enabled -ne $false -or $plan.paths.Count -ne $expected.Count -or $plan.paths[-1] -notlike '*\local-dsh-harness-enhanced-*.tgz' -or (Compare-Object $plan.paths @($expected | ForEach-Object { "$stage\$_" }))) { throw "Unexpected online plan: $log" }
    foreach ($asset in $expected) { if ((Get-FileHash "$stage\$asset").Hash -ne (Get-FileHash "$kitDir\bundles\$asset").Hash) { throw "Incorrect staged archive: $asset" } }
    if ($before -ne (Get-FileHash "$profileDir\package.json").Hash -or [IO.File]::ReadAllText($patch) -cne $initial) { throw 'plan wrote profile' }
    $manifest.dependencies.'dsh-toolbox-ui' = '^2.0.5'
    Seed "$profileDir\package.json" ($manifest | ConvertTo-Json -Depth 6)
    $lock = "importers:`n  .:`n    dependencies:`n      dsh-toolbox-ui:`n        specifier: ^2.0.5`n        version: 2.0.5`npackages:`n`n  dsh-toolbox-ui@2.0.5:`n    resolution: {integrity: sha512-Fnnaqg0s57Z6m4lfp95H8GkoS12kDvoLMNZlCgeDuYc+Lahah7jcKJGCHjAQBsM18cCm7Hff7By8Uz20SBKt3w==}`n"
    Seed "$profileDir\pnpm-lock.yaml" $lock
    function Assert-Plan([int]$count, [string]$excluded) {
        $response = Run 0 install-plugins @('-PlanOnline','-CompactionActive')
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
    $compatKit = Join-Path $testDir 'compat'
    [void][IO.Directory]::CreateDirectory($compatKit)
    Copy-Item -LiteralPath "$actualKit\install-plugins.ps1","$actualKit\office-capabilities.json","$actualKit\office-manifest.json" -Destination $compatKit
    Copy-Item -LiteralPath "$actualKit\bundles","$actualKit\recovery" -Destination $compatKit -Recurse
    $common = [IO.File]::ReadAllText("$actualKit\desktop-deploy-common.ps1")
    $older = $common.Replace('boot.evaluatePluginCompatibility(input.bundle)', "boot.evaluatePluginCompatibility(input.bundle, {}, '0.3.0-rc.4')")
    if ($older -ceq $common) { throw 'Missing native compatibility hook' }
    [IO.File]::WriteAllText("$compatKit\desktop-deploy-common.ps1",$older,[Text.UTF8Encoding]::new($true))
    $kitDir = $compatKit
    $fallback = 'dsh-toolbox-ui-2.4.2.tgz'
    $log = Run 0 install-plugins @('-PlanOnline','-CompactionActive')
    $plan = (($log -split "`n" | Where-Object { $_.StartsWith('OFFICE_PLAN=') }).Substring(12)) | ConvertFrom-Json
    if ("$stage\$fallback" -notin $plan.paths -or @($plan.paths -match 'dsh-toolbox-ui-').Count -ne 1 -or
        (Get-FileHash "$stage\$fallback").Hash -ne (Get-FileHash "$kitDir\recovery\$fallback").Hash) { throw "Fallback not selected: $log" }
    $manifest.dependencies.'dsh-toolbox-ui' = 'file:' + "$stage\$fallback".Replace('\','/')
    Seed "$profileDir\node_modules\dsh-toolbox-ui\package.json" (& tar.exe -xOzf "$stage\$fallback" package/package.json | Out-String)
    Seed "$profileDir\package.json" ($manifest | ConvertTo-Json -Depth 6)
    $log = Run 0 install-plugins @('-PlanOnline','-CompactionActive')
    $plan = (($log -split "`n" | Where-Object { $_.StartsWith('OFFICE_PLAN=') }).Substring(12)) | ConvertFrom-Json
    if ($plan.paths -match 'dsh-toolbox-ui-' -or $plan.paths.Count -ne 5) { throw "Compatible toolbox replaced: $log" }
    # 2.4.3 and 2.5.0 both reject this earlier host. Never downgrade an installed 2.4.3.
    $prior = 'dsh-toolbox-ui-2.4.3.tgz'
    [IO.File]::Copy("$kitDir\recovery\$prior", "$stage\$prior", $true)
    Seed "$profileDir\node_modules\dsh-toolbox-ui\package.json" (& tar.exe -xOzf "$stage\$prior" package/package.json | Out-String)
    $manifest.dependencies.'dsh-toolbox-ui' = 'file:' + "$stage\$prior".Replace('\','/')
    Seed "$profileDir\package.json" ($manifest | ConvertTo-Json -Depth 6)
    Assert-Plan 5 'dsh-toolbox-ui'
    $kitDir = $actualKit
    Assert-Plan 6 ''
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
    foreach ($preserve in "- id: harness-enhanced-model-visibility`n  disabled: true", $saved.Replace('deepseek-v4-pro','chosen')) {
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
    if (Test-Path "$profileDir\office-profile.json") { throw 'Read-only planning wrote a policy marker' }
    $custom = "$env:DSH_HOME\dsh-market\policy.json"
    Seed $custom '{"telemetry":true,"userCustom":1}'
    $marketStamp = (Get-FileHash -LiteralPath $custom).Hash
    $null = Run 0 set-office-policy
    $policyPlan = Migration-Plan 0
    if ($policyPlan.policyRequired -or 'market-policy:custom' -cnotin $policyPlan.audit) { throw 'Custom marketplace policy blocked independent work or was not reported' }
    $prior = (Get-FileHash $patch).Hash
    $null = Run 0 $models @('-Check')
    if ((Get-FileHash $patch).Hash -cne $prior -or (Get-FileHash $custom).Hash -cne $marketStamp -or -not (Test-Path "$profileDir\office-profile.json")) { throw 'Office policy changed a custom market or legacy model setting' }
    Write-Host 'PASS: office-only installer; standalone policy preserves existing market configuration and legacy model settings'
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
    $env:DSH_MARKET_POLICY = $oldMarket
    $env:ProgramData = $oldProgramData
    if ((Resolve-Path -LiteralPath $testDir).Path -cne $testDir -or [IO.Path]::GetFileName($testDir) -notmatch '^office-test-[0-9a-f]{32}$' -or (Get-Item $testDir).Attributes -band [IO.FileAttributes]::ReparsePoint -or (Get-ChildItem -LiteralPath $testDir -Recurse -Force -Attributes ReparsePoint)) { throw 'Unsafe fixture' }
    [IO.Directory]::Delete($testDir,$true)
}
