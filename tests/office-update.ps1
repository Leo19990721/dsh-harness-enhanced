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
        $oldNames = @{'local-dsh-harness-enhanced-0.1.25.tgz'='local-dsh-harness-enhanced-0.1.23.tgz';'dsh-windows-mcp-0.2.23.tgz'='dsh-windows-mcp-0.2.22.tgz';'dsh-toolbox-enhanced-0.1.10.tgz'='dsh-toolbox-enhanced-0.1.9.tgz';'dsh-subscriptions-enhanced-0.4.46.tgz'='dsh-subscriptions-enhanced-0.4.41.tgz'}
        $orig = if ($old -and $oldNames[$item.Name]) { Get-Item -LiteralPath "$kitDir\recovery\$($oldNames[$item.Name])" } else { $item }
        $path = Join-Path $stage $orig.Name
        if (-not (Test-Path $path)) { [IO.File]::Copy($orig.FullName,$path) }
        $pkg = (& tar.exe -xOzf $path package/package.json | Out-String)
        if ($LASTEXITCODE) { throw 'Missing manifest' }
        $name = ($pkg | ConvertFrom-Json).name
        $deps[$name] = 'file:' + $path.Replace('\','/')
        Seed "$profileDir\node_modules\$name\package.json" $pkg
        if ($name -eq '@local/dsh-harness-enhanced') { Seed "$profileDir\node_modules\$name\cordis.patch.yml" (& tar.exe -xOzf $path package/cordis.patch.yml | Out-String) }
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
    $log = Run 0 install-plugins @('-PlanOnline')
    $plan = (($log -split "`n" | Where-Object { $_.StartsWith('OFFICE_PLAN=') }).Substring(12)) | ConvertFrom-Json
    if ($plan.enabled -ne $false -or $plan.paths.Count -ne 4 -or $plan.paths[-1] -notlike '*harness-enhanced-0.1.25.tgz' -or @($plan.paths | Where-Object { -not $_.StartsWith($stage+'\') -or -not (Test-Path -LiteralPath $_) }).Count) { throw "Unexpected online plan: $log" }
    if ($before -ne (Get-FileHash "$profileDir\package.json").Hash -or [IO.File]::ReadAllText($patch) -cne $initial) { throw 'plan wrote profile' }
    $models = 'update-office-models'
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
    $null = Run 2 install-plugins @('-PlanOnline')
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
    Write-Host 'PASS: real bundles 4 upgrades / aligned / disabled / missing / synced profile; models add, idempotency, manual, disabled, custom, empty, explicit YAML end'
} finally {
    $env:DSH_HOME = $oldHome
    $env:PSModulePath = $oldModules
    if ((Resolve-Path -LiteralPath $testDir).Path -cne $testDir -or [IO.Path]::GetFileName($testDir) -notmatch '^office-test-[0-9a-f]{32}$' -or (Get-Item $testDir).Attributes -band [IO.FileAttributes]::ReparsePoint -or (Get-ChildItem -LiteralPath $testDir -Recurse -Force -Attributes ReparsePoint)) { throw 'Unsafe fixture' }
    [IO.Directory]::Delete($testDir,$true)
}
