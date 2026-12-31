#requires -Version 5.1
# Run in a dedicated Windows PowerShell process; never launch Desktop or pass a user profile.
[CmdletBinding()]
param([Parameter(Mandatory)][string]$Kit, [Parameter(Mandatory)][string]$DesktopInstallDir, [switch]$LiveBrowser, [switch]$Upgrade, [string]$PreviousKit)
$ErrorActionPreference = 'Stop'
$Kit = (Resolve-Path -LiteralPath $Kit).Path
$root = Join-Path ([IO.Path]::GetTempPath()) ('office-native-' + [guid]::NewGuid().ToString('N'))
$dir = Join-Path $root 'profiles\desktop'
$exe = Join-Path $DesktopInstallDir 'DeepSeek Harness.exe'
$manifest = Join-Path $dir 'package.json'
$patch = Join-Path $dir 'cordis.patch.yml'
$lock = Join-Path $dir 'pnpm-lock.yaml'
$original = @{}
$isolated = @{
    DSH_HOME=$root; DSH_PROFILE_DIR=$dir; DSH_NODE_EXECUTABLE=$exe; DSH_SESSION_ID=$null; DSH_WEB_URL=$null
    DSH_INSTALL_DIR=(Join-Path $DesktopInstallDir 'resources\app.asar\dsh\node_modules\@deepseek-ai\dsh')
    HOME="$root\user"; USERPROFILE="$root\user"; APPDATA="$root\user\AppData\Roaming"; LOCALAPPDATA="$root\user\AppData\Local"
    PNPM_HOME="$root\pnpm"; NPM_CONFIG_USERCONFIG="$root\user\.npmrc"; NPM_CONFIG_CACHE="$root\cache\npm"
    XDG_CACHE_HOME="$root\cache"; XDG_DATA_HOME="$root\data"; XDG_CONFIG_HOME="$root\config"
    # Keep the short disposable TEMP supplied by the test runner: Chrome creates deeply nested paths.
    DSH_MCP_TOOL_SEARCH=$null
}
# Process-local stub for the offline script only. Keep the actual host, scripts, archives and CLI unchanged.
function Get-Process { param($Name,$ErrorAction) if ($Name -ne 'DeepSeek Harness') { throw 'Unexpected process query' } }
function Install-Kit {
    if ($env:DSH_HOME -cne $root -or $env:DSH_PROFILE_DIR -cne $dir) { throw 'Fixture escaped' }
    & "$Kit\install-plugins.ps1" -Install -Profile office -DesktopInstallDir $DesktopInstallDir
    if ($LASTEXITCODE) { throw "Installer exit: $LASTEXITCODE" }
}
function Snapshot { return (@(Get-FileHash -LiteralPath $manifest,$patch,$lock | ForEach-Object Hash) -join ':') }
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
            if ((Get-FileHash -LiteralPath $archive.FullName).Hash -cne (Get-FileHash -LiteralPath "$Kit\recovery\$($archive.Name)").Hash) { throw "Missing or changed recovery archive: $archive" }
            $changed[$old.name] = Join-Path "$root\plugin-packages" $nextArchive[0].Name
            $restore[$old.name] = $archive
        }
        if (-not $changed.Count) { throw 'Expected distinct kits for upgrade validation' }
        $stamp = Snapshot
        $output = @(& "$Kit\install-plugins.ps1" -PlanOnline -DesktopInstallDir $DesktopInstallDir)
        $plan = ($output | Where-Object { $_ -like 'OFFICE_PLAN=*' }).Substring(12) | ConvertFrom-Json
        if ($LASTEXITCODE -or $plan.paths.Count -ne $changed.Count -or (Compare-Object @($changed.Values) $plan.paths) -or
            $plan.enabled -ne $false -or $plan.blockedBy.Count -or $plan.repair.Count -or $plan.preserved.Count -or (Snapshot) -cne $stamp) { throw "Unexpected upgrade plan: $output" }
    } elseif ($Upgrade) {
        $stage = Join-Path $root 'plugin-packages'
        [void][IO.Directory]::CreateDirectory($stage)
        $previous = foreach ($name in 'dsh-toolbox-ui-2.0.5.tgz','dshmarket-1.88.8.tgz','dsh-toolbox-enhanced-0.1.11.tgz','local-dsh-harness-enhanced-0.1.35.tgz','dsh-windows-mcp-0.2.23.tgz','dsh-subscriptions-enhanced-0.4.51.tgz') {
            Copy-Item -LiteralPath "$Kit\recovery\$name" -Destination $stage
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
    }
    Install-Kit
    $doc = [IO.File]::ReadAllText($manifest) | ConvertFrom-Json
    if (@($doc.dependencies.PSObject.Properties).Count -ne 6 -or $doc.dsh.profile.bundles.Count -ne 9) { throw 'Incorrect bundle count' }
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
        if ((Compare-Object $before.dsh.profile.bundles $doc.dsh.profile.bundles) -or $config -cne $selection) { throw 'Prior choices changed' }
        Write-Host "PASS: upgrade changes only $($changed.Keys -join ', '), recovery archives, original selection and patch retained"
    } elseif ($Upgrade) {
        if ($config -cne $selection) { throw 'Toolbox user selection changed' }
    } elseif ($config -notmatch 'mode: recommended' -or $config -notmatch 'knowledge: resident') { throw 'Toolbox defaults missing' }
    $stamp = Snapshot
    Install-Kit
    if ((Snapshot) -cne $stamp) { throw 'Aligned rerun changed profile' }
    & "$Kit\update-office-models.ps1" -DesktopInstallDir $DesktopInstallDir
    & "$Kit\update-office-models.ps1" -DesktopInstallDir $DesktopInstallDir -Check
    if ($LASTEXITCODE -or [IO.File]::ReadAllText($patch) -notmatch 'hiddenModels') { throw 'Model patch missing' }
    Write-Host "PASS: native CLI (upgrade=$Upgrade), tool loading, aligned rerun, model visibility"
    if ($PreviousKit) {
        # Roll back just the changed packages in the disposable profile. Retain post-upgrade edits.
        $edited = (Get-FileHash -LiteralPath $patch).Hash
        foreach ($name in $restore.Keys) {
            $archive = $restore[$name]
            $file = Join-Path "$root\plugin-packages" $archive.Name
            if ($env:DSH_HOME -cne $root -or $env:DSH_PROFILE_DIR -cne $dir) { throw 'Fixture escaped' }
            [IO.File]::Copy("$Kit\recovery\$($archive.Name)", $file, $true)
            if ((Get-FileHash -LiteralPath $file).Hash -cne (Get-FileHash -LiteralPath $archive.FullName).Hash) { throw 'Rollback archive mismatch' }
            & "$DesktopInstallDir\resources\runtime\cli\bin\dsh.cmd" plugin --profile desktop add --ignore-scripts $file
            if ($LASTEXITCODE) { throw "Native rollback failed: $name" }
            $pkg = [IO.File]::ReadAllText("$dir\node_modules\$name\package.json") | ConvertFrom-Json
            if ($pkg.name -cne $name -or -not $archive.Name.EndsWith("-$($pkg.version).tgz")) { throw "Wrong restored version: $name" }
            Write-Host "PASS: native rollback to $name@$($pkg.version)"
        }
        $restored = [IO.File]::ReadAllText($manifest) | ConvertFrom-Json
        foreach ($dep in $before.dependencies.PSObject.Properties) {
            if ($restored.dependencies.($dep.Name) -cne $dep.Value) { throw "Rollback dependency mismatch: $($dep.Name)" }
        }
        if ((Compare-Object $before.dsh.profile.bundles $restored.dsh.profile.bundles) -or (Get-FileHash -LiteralPath $patch).Hash -cne $edited) { throw 'Rollback changed user selections' }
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
