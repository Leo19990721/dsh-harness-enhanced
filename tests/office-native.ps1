#requires -Version 5.1
# Run in a dedicated Windows PowerShell process; never launch Desktop or pass a user profile.
# -PreviousKit: verified extracted prior Office ZIP, used for real in-place upgrades and rollbacks.
# -MainOnly: require the main archive to be the only change, then restore it from recovery without a warm cache.
# -Upgrade: supply -PriorPackages from the verified 0.1.64-r1 recovery directory for legacy
# Toolbox Enhanced 0.1.11, Windows MCP 0.2.23 and Subscriptions 0.4.51. Do not redistribute.
[CmdletBinding()]
param([Parameter(Mandatory)][string]$Kit, [Parameter(Mandatory)][string]$DesktopInstallDir, [switch]$LiveBrowser, [switch]$Upgrade, [string]$PreviousKit, [string]$PriorPackages, [switch]$MainOnly)
$ErrorActionPreference = 'Stop'
if ($MainOnly -and !$PreviousKit) { throw '-MainOnly requires a verified previous kit' }
$Kit = (Resolve-Path -LiteralPath $Kit).Path
$catalog = [IO.File]::ReadAllText("$Kit\office-capabilities.json") | ConvertFrom-Json
$memo = ($catalog.plugins | Where-Object { $_.entries -match ':memo$' }).name
if (!$memo) { throw 'Missing memo capability' }
$root = Join-Path ([IO.Path]::GetTempPath()) ('office-native-' + [guid]::NewGuid().ToString('N'))
$dir = Join-Path $root 'profiles\desktop'
$exe = Join-Path $DesktopInstallDir 'DeepSeek Harness.exe'
$manifest = Join-Path $dir 'package.json'
$patch = Join-Path $dir 'cordis.patch.yml'
$lock = Join-Path $dir 'pnpm-lock.yaml'
$marker = Join-Path $dir 'office-profile.json'
$marketPolicy = Join-Path $root 'dsh-market\policy.json'
$original = @{}
$isolated = @{
    DSH_HOME=$root; DSH_PROFILE_DIR=$dir; DSH_NODE_EXECUTABLE=$exe; DSH_SESSION_ID=$null; DSH_WEB_URL=$null
    DSH_INSTALL_DIR=(Join-Path $DesktopInstallDir 'resources\app.asar\dsh\node_modules\@deepseek-ai\dsh')
    HOME="$root\user"; USERPROFILE="$root\user"; APPDATA="$root\user\AppData\Roaming"; LOCALAPPDATA="$root\user\AppData\Local"
    PNPM_HOME="$root\pnpm"; NPM_CONFIG_USERCONFIG="$root\user\.npmrc"; NPM_CONFIG_CACHE="$root\cache\npm"; NPM_CONFIG_IGNORE_SCRIPTS='true'
    XDG_CACHE_HOME="$root\cache"; XDG_DATA_HOME="$root\data"; XDG_CONFIG_HOME="$root\config"
    # Keep the short disposable TEMP supplied by the test runner: Chrome creates deeply nested paths.
    DSH_MCP_TOOL_SEARCH=$null
    ProgramData="$root\program-data"; DSH_MARKET_POLICY=$null
}
# Process-local stub for the offline script only. Keep the actual host, scripts, archives and CLI unchanged.
function Get-Process {
    param($Name,$ErrorAction)
    if ($Name -ne 'DeepSeek Harness') { throw 'Unexpected process query' }
    if ($simulatedOpen) { [pscustomobject]@{Path=$exe} }
}
function Install-Kit([int]$Expected = 0, [switch]$Verified) {
    if ($env:DSH_HOME -cne $root -or $env:DSH_PROFILE_DIR -cne $dir) { throw 'Fixture escaped' }
    $argsForKit = @{}
    if ($Verified) { $argsForKit.CompactionActive = $true }
    & "$Kit\install-plugins.ps1" -Install -Profile office -DesktopInstallDir $DesktopInstallDir @argsForKit
    if ($LASTEXITCODE -ne $Expected) { throw "Installer exit: $LASTEXITCODE, expected $Expected" }
}
function Snapshot {
    return (@(foreach ($file in $manifest,$patch,$lock,$marker,$marketPolicy) {
        if (Test-Path -LiteralPath $file) { (Get-FileHash -LiteralPath $file).Hash } else { '-' }
    }) -join ':')
}
function Assert-OfficePolicy {
    $status = & "$Kit\set-office-policy.ps1" -DesktopInstallDir $DesktopInstallDir -Check
    if ($status.office -ne 'ready' -or $status.market -ne 'ready' -or ([IO.File]::ReadAllText($marker) | ConvertFrom-Json).office -ne $true) { throw 'Missing or incorrect office policy' }
}
function Get-OnlinePlan {
    $stamp = Snapshot
    $output = @(& "$Kit\install-plugins.ps1" -PlanOnline -DesktopInstallDir $DesktopInstallDir)
    $lines = @($output | Where-Object { $_ -like 'OFFICE_PLAN=*' })
    if ($LASTEXITCODE -or $lines.Count -ne 1 -or (Snapshot) -cne $stamp) { throw "Unexpected planning result: $output" }
    return ($lines[0].Substring(12) | ConvertFrom-Json)
}
$compression = '@local/dsh-harness-compaction'
$priorOnly = '@local/dsh-toolbox-enhanced','dsh-subscriptions-enhanced','dsh-windows-mcp'
$cli = "$DesktopInstallDir\resources\runtime\cli\bin\dsh.cmd"
function Assert-CompressionActive {
    # Boot only this verified component under the installed Loader. Do not start Desktop, other plugins or model services.
    $js = @'
const fs = require('node:fs'), path = require('node:path');
const {createRequire} = require('node:module');
const {pathToFileURL} = require('node:url');
const anchor = path.join(process.env.DSH_INSTALL_DIR, 'package.json');
const boot = createRequire(anchor)('@deepseek-ai/dsh-app-boot');
const dir = process.env.DSH_PROFILE_DIR, home = process.env.DSH_HOME;
(async () => {
  const profile = boot.loadProfileDirectory('dsh', dir, anchor);
  const layer = profile.layers.find(x => x.packageName === '@local/dsh-harness-compaction');
  if (!layer) throw Error('Independent compaction not admitted');
  const rows = boot.composeEntries([layer.patches, profile.patches]);
  const row = rows.find(x => x.id === 'harness-compaction');
  if (row?.disabled || row?.name !== layer.packageName) throw Error('Independent compaction row disabled or missing');
  const file = path.join(dir, 'verification.yml');
  fs.writeFileSync(file, '[]');
  const resolution = await boot.createRuntimeResolution({installAnchor: anchor, profile, home});
  const ctx = await boot.boot('office-test', file, [{insert:[row]}], async ctx => {
    ctx.provide('profileContext', {dir, home, installAnchor: anchor});
    await ctx.plugin(boot.PluginPackages, {resolution});
  }, pathToFileURL(path.join(dir,'package.json')).href);
  try {
    const entry = [...ctx.loader.entries()].find(e => e.options.id === row.id);
    if (entry?.fiber?.state !== 2 || entry.disabled) throw Error('Independent compaction fiber not active');
  } finally { await ctx.fiber.dispose(); }
})().catch(err=>{console.error(err);process.exitCode=1});
'@
    $start = New-Object Diagnostics.ProcessStartInfo
    $start.FileName = $exe; $start.Arguments = '--expose-internals -'
    $start.UseShellExecute = $false; $start.CreateNoWindow = $true; $start.EnvironmentVariables['ELECTRON_RUN_AS_NODE'] = '1'
    $start.RedirectStandardInput = $true; $start.RedirectStandardError = $true
    $p = [Diagnostics.Process]::Start($start)
    $p.StandardInput.Write($js); $p.StandardInput.Close()
    $text = $p.StandardError.ReadToEnd(); $p.WaitForExit()
    if ($p.ExitCode) { throw "Compaction did not activate: $text" }
    Write-Host 'PASS: verified independent harness-compaction active in installed Cordis Loader'
}
try {
    [void][IO.Directory]::CreateDirectory($dir)
    foreach ($key in $isolated.Keys) {
        $original[$key] = [Environment]::GetEnvironmentVariable($key, 'Process')
        [Environment]::SetEnvironmentVariable($key,$isolated[$key], 'Process')
    }
    [void][IO.Directory]::CreateDirectory($env:LOCALAPPDATA)
    [void][IO.Directory]::CreateDirectory($env:APPDATA)
    $start = New-Object Diagnostics.ProcessStartInfo
    $start.FileName = $exe
    $start.UseShellExecute = $false; $start.CreateNoWindow = $true; $start.EnvironmentVariables['ELECTRON_RUN_AS_NODE'] = '1'
    $start.RedirectStandardError = $true
    $start.Arguments = '-e "const req=require(''node:module'').createRequire(process.env.DSH_INSTALL_DIR+''/package.json'');req(''@deepseek-ai/dsh-app-boot'').initProfile(process.env.DSH_PROFILE_DIR,[...req(''@deepseek-ai/dsh-official-bundles'').PROFILE_TEMPLATES.web.bundles,''@deepseek-ai/dsh-desktop-host''])"'
    $p = [Diagnostics.Process]::Start($start)
    $errorText = $p.StandardError.ReadToEnd(); $p.WaitForExit()
    if ($p.ExitCode) { throw $errorText }
    [IO.File]::AppendAllText("$dir\pnpm-workspace.yaml", "`nstoreDir: '$($root.Replace('\','/'))/store'`n")
    $nativeBundles = @(([IO.File]::ReadAllText($manifest) | ConvertFrom-Json).dsh.profile.bundles)
    if ($PreviousKit) {
        if ($Upgrade) { throw 'Choose either the legacy fixture or an earlier extracted kit' }
        $next = $Kit
        $Kit = (Resolve-Path -LiteralPath $PreviousKit).Path
        Install-Kit
        $Kit = $next
        $selection = [IO.File]::ReadAllText($patch).Replace('mode: recommended', 'mode: all-resident')
        if ($selection -notmatch 'mode: all-resident') { throw 'Missing prior toolbox settings' }
        [IO.File]::WriteAllText($patch, $selection)
        $before = [IO.File]::ReadAllText($manifest) | ConvertFrom-Json
        # Derive the expected upgrade from the actual two kits, independently of the installer.
        $changed = @{}
        $restore = @{}
        foreach ($archive in Get-ChildItem -LiteralPath "$PreviousKit\bundles" -Filter '*.tgz') {
            $old = (& tar.exe -xOzf $archive.FullName package/package.json | Out-String) | ConvertFrom-Json
            if ($LASTEXITCODE -or -not $old.name) { throw "Invalid prior bundle: $archive" }
            $nextArchive = @(Get-ChildItem -LiteralPath "$Kit\bundles" -Filter '*.tgz' | Where-Object {
                ($_.Name -replace '-[0-9.]+\.tgz$','') -ceq ($archive.Name -replace '-[0-9.]+\.tgz$','')
            })
            if ($nextArchive.Count -ne 1) { throw "Missing or duplicate replacement for $($old.name)" }
            if ($nextArchive[0].Name -ceq $archive.Name) {
                if ((Get-FileHash -LiteralPath $archive.FullName).Hash -cne (Get-FileHash -LiteralPath $nextArchive[0].FullName).Hash) { throw "Repacked archive: $archive" }
                continue
            }
            if ($old.name -cin $priorOnly) {
                if (Test-Path -LiteralPath "$Kit\recovery\$($archive.Name)") { throw 'Redistributed site-specific legacy bundle' }
                $originalFile = Join-Path "$root\plugin-packages" $archive.Name
            } else { $originalFile = Join-Path "$Kit\recovery" $archive.Name }
            if ((Get-FileHash -LiteralPath $archive.FullName).Hash -cne (Get-FileHash -LiteralPath $originalFile).Hash) { throw "Missing or changed recovery archive: $archive" }
            $changed[$old.name] = Join-Path "$root\plugin-packages" $nextArchive[0].Name
            $restore[$old.name] = $archive
        }
        $added = $compression -cnotin $before.dsh.profile.bundles
        $addMemo = $memo -cnotin $before.dsh.profile.bundles
        if ($MainOnly) {
            if ($changed.Count -ne 1 -or !$changed.ContainsKey('@local/dsh-harness-enhanced') -or
                (Compare-Object $catalog.plugins.name @($before.dependencies.PSObject.Properties.Name) -CaseSensitive)) { throw 'Expected a main-only revision; other package set or contents changed' }
            Write-Host 'PASS: exact prior plugin set; only the Harness Enhanced archive differs'
        }
        $marked = (Test-Path $marker) -and (Test-Path $marketPolicy)
        if ($marked) { Assert-OfficePolicy }
        $candidate = $restore['dsh-subscriptions-enhanced']
        if ($candidate.Name -ceq 'dsh-subscriptions-enhanced-0.4.57.tgz') {
            $oldPath = "$root\plugin-packages\$($candidate.Name)"
            $held = "$root\detached-subscriptions.tgz"
            if ((Resolve-Path -LiteralPath $oldPath).Path -cne $oldPath -or (Test-Path $held) -or $root -cne $env:DSH_HOME) { throw 'Unexpected prior subscription file' }
            [IO.File]::Move($oldPath,$held)
            try {
                $stamp = Snapshot
                $output = @(& "$Kit\install-plugins.ps1" -PlanOnline -DesktopInstallDir $DesktopInstallDir)
                $broken = ($output | Where-Object { $_ -like 'OFFICE_PLAN=*' }).Substring(12) | ConvertFrom-Json
                if ($LASTEXITCODE -ne 2 -or $broken.paths.Count -or 'dsh-subscriptions-enhanced' -cnotin $broken.blockedBy -or
                    'dsh-subscriptions-enhanced' -cin $broken.restore -or (Test-Path $oldPath) -or (Snapshot) -cne $stamp) { throw 'Unpublished source was considered recoverable online' }
                Write-Host 'PASS: unpublished r2 subscription archive is local-only, not eligible for remote repair'
            } finally {
                if ((Resolve-Path $held).Path -cne $held -or (Test-Path $oldPath)) { throw 'Unexpected prior subscription fixture path' }
                [IO.File]::Move($held,$oldPath)
            }
        }
        if ($added) {
            $first = Get-OnlinePlan
            if ($first.phase -cne 'install-compaction' -or -not $first.enabled -or $first.paths.Count -ne 1 -or
                "$($compression):missing" -cnotin $first.audit -or $first.paths[0] -cnotlike "$root\plugin-packages\local-dsh-harness-compaction-*.tgz") { throw 'Expected a dedicated compaction batch' }
            if (-not $first.policyRequired -or 'office-policy:missing' -cnotin $first.audit) { throw "Unmarked profile was not reported: $($first.audit)" }
            & "$Kit\set-office-policy.ps1" -DesktopInstallDir $DesktopInstallDir
            Assert-OfficePolicy
            $first = Get-OnlinePlan
            if ($first.policyRequired -or $first.phase -ne 'install-compaction' -or $first.paths.Count -ne 1 -or -not $first.enabled) { throw 'Office policy did not clear install precondition' }
            & $cli plugin --profile desktop add --ignore-scripts $first.paths[0]
            if ($LASTEXITCODE) { throw 'Independent compaction add failed' }
            Assert-CompressionActive
        }
        if ($addMemo) {
            $stageMemo = Get-OnlinePlan
            if ($stageMemo.phase -cne 'install-memo' -or !$stageMemo.enabled -or $stageMemo.paths.Count -ne 1 -or
                $stageMemo.paths[0] -cnotlike "$root\plugin-packages\dsh-session-memo-*.tgz" -or "${memo}:missing" -cnotin $stageMemo.audit -or
                $stageMemo.policyRequired) { throw "Expected separate Memo activation: $($stageMemo|ConvertTo-Json -Compress)" }
            & $cli plugin --profile desktop add --ignore-scripts $stageMemo.paths[0]
            if ($LASTEXITCODE) { throw 'Memo add failed' }
            Write-Host 'PASS: only Memo newly enabled in an independent batch'
        }
        if (!$addMemo -and -not $added -and -not $changed.Count) { throw 'Expected distinct kits for upgrade validation' }
        $plan = Get-OnlinePlan
        if (!$marked -and -not $added -and (-not $plan.policyRequired -or 'office-policy:missing' -cnotin $plan.audit)) { throw "Unmarked profile was not reported: $($plan.audit)" }
        if ($plan.phase -cne 'update' -or $plan.paths.Count -ne $changed.Count -or ($changed.Count -and (Compare-Object @($changed.Values) $plan.paths)) -or
            $plan.enabled -ne $false -or $plan.blockedBy.Count -or $plan.repair.Count -or $plan.preserved.Count) { throw "Unexpected upgrade plan: $($plan | ConvertTo-Json -Compress)" }
    } elseif ($Upgrade) {
        $stage = Join-Path $root 'plugin-packages'
        [void][IO.Directory]::CreateDirectory($stage)
        $priorHashes = @{
            'dsh-toolbox-enhanced-0.1.11.tgz' = 'fc1a6e357f577c6f1cea38ae97a78aa8ae62a8318ddb23506dad29079397146c'
            'dsh-subscriptions-enhanced-0.4.51.tgz' = 'b936f5c210762630b668cc6b9b94f54a2946ae24e870a7670d3e067bf3e544aa'
            'dsh-windows-mcp-0.2.23.tgz' = '6e5b80c32d30a1da125fc891204a55b0e660fc86f69b7a0e887e3940a878a927'
        }
        $previous = foreach ($name in (@('dsh-toolbox-ui-2.0.5.tgz','dshmarket-1.88.8.tgz','local-dsh-harness-enhanced-0.1.35.tgz') + $priorHashes.Keys)) {
            $src = if ($priorHashes[$name]) { Join-Path $PriorPackages $name } else { "$Kit\recovery\$name" }
            if ($priorHashes[$name] -and (Get-FileHash -LiteralPath $src).Hash -ine $priorHashes[$name]) { throw "Unexpected prior fixture $name" }
            Copy-Item -LiteralPath $src -Destination $stage
            Join-Path $stage $name
        }
        # Model an existing profile left by an earlier Desktop. No version exemptions.
        $doc = [IO.File]::ReadAllText($manifest) | ConvertFrom-Json
        foreach ($file in $previous) {
            $pkg = (& tar.exe -xOzf $file package/package.json | Out-String) | ConvertFrom-Json
            $doc.dependencies | Add-Member -MemberType NoteProperty -Name $pkg.name -Value ('file:' + $file.Replace('\','/'))
            $doc.dsh.profile.bundles += $pkg.name
        }
        [IO.File]::WriteAllText($manifest, ($doc | ConvertTo-Json -Depth 8))
        # Seed inert prior files only: today's CLI correctly refuses to install the old market anew.
        # No plugin is started. All upgrade writes below go through the original Desktop CLI.
        $runtime = "$DesktopInstallDir\resources\runtime\primary-runtime\dependencies"
        & "$runtime\node\bin\node.exe" "$runtime\pnpm\bin\pnpm.mjs" --dir $dir install --ignore-scripts
        if ($LASTEXITCODE) { throw 'Failed to seed the old profile' }
        $selection = "- id: mcp-manager-ui`n  name: dsh-toolbox-ui`n  config:`n    toolLoading:`n      mode: all-resident`n"
        [IO.File]::WriteAllText($patch, $selection)
        # An embedded backend can have a missing file: source. Preserve its locked archive
        # separately from the deferred upgrade so pnpm can still resolve the complete graph.
        $legacyFile = "$stage\local-dsh-harness-enhanced-0.1.35.tgz"
        $oldDigest = (Get-FileHash -LiteralPath $legacyFile).Hash
        $held = "$root\detached-legacy.tgz"
        if ((Resolve-Path -LiteralPath $legacyFile).Path -cne $legacyFile -or (Test-Path $held) -or $env:DSH_HOME -cne $root) { throw 'Unexpected legacy source' }
        [IO.File]::Move($legacyFile,$held)
        # No retired archive ships in the kit. Exercise the real recovery downloader
        # against the exact original tags; never point it at a user's local files.
        $missing = @{}
        foreach ($name in $priorHashes.Keys) {
            $oldPath = "$stage\$name"
            if ((Resolve-Path -LiteralPath $oldPath).Path -cne $oldPath -or (Test-Path "$root\$name")) { throw 'Unexpected old fixture file' }
            $missing[$name] = (Get-FileHash -LiteralPath $oldPath).Hash
            [IO.File]::Move($oldPath, "$root\$name")
        }
        $stamp = Snapshot
        $output = @(& "$Kit\install-plugins.ps1" -PlanOnline -DesktopInstallDir $DesktopInstallDir)
        $broken = ($output | Where-Object { $_ -like 'OFFICE_PLAN=*' }).Substring(12) | ConvertFrom-Json
        $mainName = '@local/dsh-harness-enhanced'
        foreach ($name in $priorOnly) {
            if ($name -cnotin $broken.restore -or $name -cnotin $broken.blockedBy -or $name -cnotin $broken.repair) { throw "Unsafe repair: $name" }
        }
        foreach ($name in $missing.Keys) { if (Test-Path "$stage\$name") { throw 'Planning restored an old file' } }
        if ($LASTEXITCODE -ne 2 -or $broken.paths.Count -or $broken.enabled -or $mainName -cnotin $broken.restore -or
            $mainName -cnotin $broken.repair -or $mainName -cnotin $broken.blockedBy -or (Test-Path $legacyFile) -or (Snapshot) -cne $stamp) { throw "Unsafe broken source plan: $output" }
        Install-Kit -Expected 2
        Assert-OfficePolicy
        foreach ($name in $missing.Keys) {
            if ((Get-FileHash -LiteralPath "$stage\$name").Hash -cne $missing[$name]) { throw "Incorrect downloaded legacy archive $name" }
        }
        Write-Host 'PASS: locked Toolbox, Windows MCP and Subscriptions originals restored from exact release tags'
        if ((Get-FileHash -LiteralPath $legacyFile).Hash -cne $oldDigest) { throw 'Locked legacy source not restored' }
        Write-Host 'PASS: missing locked source blocked online submission; offline restored original legacy archive without upgrading it'
        $main = "$dir\node_modules\@local\dsh-harness-enhanced\package.json"
        if (([IO.File]::ReadAllText($main) | ConvertFrom-Json).version -cne '0.1.35') { throw 'Legacy backend replaced before verified activation' }
        Assert-CompressionActive
        Write-Host 'PASS: embedded backend still installed at confirmation boundary'
    }
    if (-not $PreviousKit -and -not $Upgrade) {
        $simulatedOpen = $true
        $blocked = $false
        try { Install-Kit } catch { $blocked = $_.Exception.Message -match '托盘|退出|运行' } finally { $simulatedOpen = $false }
        if (-not $blocked -or (Test-Path $marker) -or (Test-Path $marketPolicy)) { throw 'Policy written while Desktop still running' }
        [IO.File]::WriteAllText($marker,'{"office":false,"userCustom":true}')
        $beforeFailure = Snapshot
        $blocked = $false
        try { Install-Kit } catch { $blocked = $_.Exception.Message -match '办公标记' }
        if (-not $blocked -or $beforeFailure -cne (Snapshot) -or (Test-Path $marketPolicy)) { throw 'Conflicting marker allowed installation or was changed' }
        if ((Resolve-Path $marker).Path -cne $marker -or $dir -cne $env:DSH_PROFILE_DIR -or (Test-Path "$root\conflict.json")) { throw 'Unexpected marker path' }
        [IO.File]::Move($marker, "$root\conflict.json")
        Write-Host 'PASS: running Desktop and conflicting policy stop before any profile or plugin changes'
    }
    Install-Kit -Verified:$Upgrade
    Assert-OfficePolicy
    $doc = [IO.File]::ReadAllText($manifest) | ConvertFrom-Json
    if ((Compare-Object $catalog.plugins.name @($doc.dependencies.PSObject.Properties.Name) -CaseSensitive) -or
        (Compare-Object ($nativeBundles + $catalog.plugins.name) $doc.dsh.profile.bundles -CaseSensitive)) { throw 'Installed bundles differ from the public inventory' }
    Assert-CompressionActive
    foreach ($item in Get-ChildItem "$Kit\bundles" -Filter '*.tgz') {
        $package = (& tar.exe -xOzf $item.FullName package/package.json | Out-String) | ConvertFrom-Json
        $installed = [IO.File]::ReadAllText("$dir\node_modules\$($package.name)\package.json") | ConvertFrom-Json
        if ($package.name -cnotin $doc.dsh.profile.bundles -or $package.version -cne $installed.version) { throw $package.name }
        Write-Host "PASS: installed and selected $($package.name)@$($package.version)"
    }
    $config = [IO.File]::ReadAllText($patch)
    if ($PreviousKit) {
        foreach ($dep in $before.dependencies.PSObject.Properties) {
            if (-not $changed.ContainsKey($dep.Name) -and $doc.dependencies.($dep.Name) -cne $dep.Value) { throw "Unrelated dependency changed: $($dep.Name)" }
        }
        $expected = @($before.dsh.profile.bundles)
        if ($added) { $expected += $compression }
        if ($addMemo) { $expected += $memo }
        if ((Compare-Object $expected $doc.dsh.profile.bundles) -or $config -cne $selection) { throw 'Prior choices changed' }
        Write-Host "PASS: added Compaction=$added, replacements=[$($changed.Keys -join ', ')], recovery archives, original selection and patch retained"
    } elseif ($Upgrade) {
        if ($config -cne $selection) { throw 'Toolbox user selection changed' }
    } elseif ($config -notmatch 'mode: recommended' -or $config -match 'knowledge: resident|hiddenModels') { throw 'Unexpected office defaults' }
    if (-not $PreviousKit -and -not $Upgrade) {
        $held = "$root\detached-marker.json"
        if ((Resolve-Path -LiteralPath $marker).Path -cne $marker -or $env:DSH_PROFILE_DIR -cne $dir -or (Test-Path $held)) { throw 'Unexpected fixture marker' }
        [IO.File]::Move($marker,$held)
        $unmarked = Get-OnlinePlan
        if ($unmarked.paths.Count -or -not $unmarked.policyRequired -or 'office-policy:missing' -cnotin $unmarked.audit -or (Test-Path $marker)) { throw 'Expected a read-only policy warning' }
        Install-Kit
        Assert-OfficePolicy
        Write-Host 'PASS: aligned profile missing only the office flag; plan left it untouched, offline install supplied it'
    }
    $stamp = Snapshot
    Install-Kit
    if ((Snapshot) -cne $stamp) { throw 'Aligned rerun changed profile' }
    & "$Kit\update-office-models.ps1" -DesktopInstallDir $DesktopInstallDir -Check
    if ($LASTEXITCODE -or (Snapshot) -cne $stamp -or [IO.File]::ReadAllText($patch) -match 'hiddenModels') { throw 'Unexpected model filtering' }
    Write-Host "PASS: native CLI (upgrade=$Upgrade), office policy, tool loading, aligned rerun, no automatic model filter"
    $aligned = Get-OnlinePlan
    if ($aligned.paths.Count -or $aligned.policyRequired -or $null -eq $aligned.audit -or $aligned.audit.Count) { throw "Expected clean static audit: $($aligned.audit)" }
    if (-not $PreviousKit -and -not $Upgrade) {
        $saved = [IO.File]::ReadAllBytes($patch)
        try {
            [IO.File]::AppendAllText($patch, "`n- id: harness-enhanced`n  disabled: true`n")
            $disabled = Get-OnlinePlan
            if ($disabled.paths.Count -or '@local/dsh-harness-enhanced:harness-enhanced:disabled' -cnotin $disabled.audit) { throw 'Disabled row not reported' }
        } finally { [IO.File]::WriteAllBytes($patch,$saved) }
        # Never edit pnpm's linked content. Move only the verified temporary directory entry and restore it afterwards.
        $client = "$dir\node_modules\@local\dsh-harness-enhanced\client.js"
        $held = "$root\fixture-client.js"
        if ((Resolve-Path -LiteralPath $client).Path -cne $client -or (Test-Path -LiteralPath $held) -or $env:DSH_PROFILE_DIR -cne $dir) { throw 'Unexpected fixture path' }
        [IO.File]::Move($client,$held)
        try {
            $drift = Get-OnlinePlan
            if ($drift.paths.Count -or '@local/dsh-harness-enhanced:file-drift' -cnotin $drift.audit) { throw 'Missing client not reported' }
        } finally {
            if ((Resolve-Path -LiteralPath $held).Path -cne $held -or (Test-Path -LiteralPath $client)) { throw 'Unexpected restore path' }
            [IO.File]::Move($held,$client)
        }
        Write-Host 'PASS: no upgrade needed, but disabled row and missing client still reported without overwriting changes'
    }
    if ($PreviousKit) {
        # Roll back just the changed packages in the disposable profile. Retain post-upgrade edits.
        [IO.File]::AppendAllText($patch, "`n# user edit since upgrade`n")
        $edited = (Get-FileHash -LiteralPath $patch).Hash
        if ($addMemo) {
            if ($env:DSH_HOME -cne $root -or $env:DSH_PROFILE_DIR -cne $dir) { throw 'Fixture escaped' }
            & $cli plugin --profile desktop remove --config.ignore-scripts=true $memo
            if ($LASTEXITCODE) { throw 'Memo rollback failed' }
        }
        if ($added) {
            if ($env:DSH_HOME -cne $root -or $env:DSH_PROFILE_DIR -cne $dir) { throw 'Fixture escaped' }
            # pnpm 11's remove rejects the add-only --ignore-scripts flag; pass the config explicitly.
            & $cli plugin --profile desktop remove --config.ignore-scripts=true $compression
            if ($LASTEXITCODE) { throw 'Compaction rollback failed' }
        }
        foreach ($name in $restore.Keys) {
            $archive = $restore[$name]
            $file = Join-Path "$root\plugin-packages" $archive.Name
            if ($env:DSH_HOME -cne $root -or $env:DSH_PROFILE_DIR -cne $dir) { throw 'Fixture escaped' }
            if ($MainOnly) {
                # Exercise the kit's rollback media, not just the warm install cache.
                $held = "$root\prior-main-cache.tgz"
                if ((Resolve-Path -LiteralPath $file).Path -cne $file -or (Test-Path -LiteralPath $held) -or
                    $archive.Name -cnotmatch '^local-dsh-harness-enhanced-\d+\.\d+\.\d+\.tgz$' -or
                    (Get-FileHash -LiteralPath $file).Hash -cne (Get-FileHash -LiteralPath $archive.FullName).Hash) { throw 'Unexpected main cache path or digest' }
                [IO.File]::Move($file,$held)
            }
            if ($name -cnotin $priorOnly -and -not (Test-Path -LiteralPath $file)) {
                [IO.File]::Copy("$Kit\recovery\$($archive.Name)", $file)
                Write-Host "PASS: restored rollback archive from sealed recovery media: $($archive.Name)"
            }
            if ((Get-FileHash -LiteralPath $file).Hash -cne (Get-FileHash -LiteralPath $archive.FullName).Hash) { throw 'Rollback archive mismatch' }
            & "$DesktopInstallDir\resources\runtime\cli\bin\dsh.cmd" plugin --profile desktop add --ignore-scripts $file
            if ($LASTEXITCODE) { throw "Native rollback failed: $name" }
            $pkg = [IO.File]::ReadAllText("$dir\node_modules\$name\package.json") | ConvertFrom-Json
            if ($pkg.name -cne $name -or -not $archive.Name.EndsWith("-$($pkg.version).tgz")) { throw "Wrong restored version: $name" }
            Write-Host "PASS: native rollback to $name@$($pkg.version)"
        }
        $restored = [IO.File]::ReadAllText($manifest) | ConvertFrom-Json
        if ($addMemo -and $restored.dependencies.PSObject.Properties[$memo]) { throw 'New memo dependency left behind' }
        if ($added -and $restored.dependencies.PSObject.Properties[$compression]) { throw 'New compaction dependency left behind' }
        foreach ($dep in $before.dependencies.PSObject.Properties) {
            if ($restored.dependencies.($dep.Name) -cne $dep.Value) { throw "Rollback dependency mismatch: $($dep.Name)" }
        }
        if ((Compare-Object $before.dsh.profile.bundles $restored.dsh.profile.bundles) -or (Get-FileHash -LiteralPath $patch).Hash -cne $edited) { throw 'Rollback changed user selections' }
        Assert-OfficePolicy
        $afterRollback = Get-OnlinePlan
        if (-not $afterRollback.paths.Count -or ($addMemo -and "${memo}:missing" -cnotin $afterRollback.audit)) { throw 'Rollback not detected' }
        foreach ($name in $restore.Keys) {
            if ("${name}:other-version" -cnotin $afterRollback.audit) { throw "Rolled-back code reported as current: $name" }
        }
        Write-Host 'PASS: rollback retained prior dependencies, selection and subsequent settings'
    }
    if ($LiveBrowser) {
        & "$Kit\setup-playwright-office.ps1" -DesktopInstallDir $DesktopInstallDir
        if ($LASTEXITCODE) { throw 'Browser setup failed' }
        & "$Kit\setup-playwright-office.ps1" -DesktopInstallDir $DesktopInstallDir -Check
        if ($LASTEXITCODE) { throw 'Browser check failed' }
        Write-Host 'PASS: isolated headless Playwright probe and check'
    }
} finally {
    foreach ($key in $original.Keys) { [Environment]::SetEnvironmentVariable($key,$original[$key], 'Process') }
    if ((Resolve-Path -LiteralPath $root).Path -cne $root -or (Split-Path $root -Leaf) -notmatch '^office-native-[0-9a-f]{32}$' -or (Get-Item $root).Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Unsafe fixture root' }
    for ($attempt = 0; $attempt -lt 6; $attempt++) {
        try { [IO.Directory]::Delete($root,$true); break }
        catch { if ($attempt -eq 5) { throw }; Start-Sleep -Milliseconds 400 }
    }
}
