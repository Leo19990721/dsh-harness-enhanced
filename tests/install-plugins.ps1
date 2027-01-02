#requires -Version 5.1
[CmdletBinding()]
param([string]$PublishedPackages, [string]$DesktopInstallDir, [string]$PreviousDesktopInstallDir)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$installer = Join-Path $root 'docs\install-plugins.ps1'
$common = Join-Path $root 'docs\desktop-deploy-common.ps1'
function Assert([bool]$Condition, [string]$Message) {
    if (-not $Condition) { throw $Message }
}

foreach ($file in @($installer, $common)) {
    $tokens = $null
    $errors = $null
    $null = [Management.Automation.Language.Parser]::ParseFile($file, [ref]$tokens, [ref]$errors)
    Assert ($errors.Count -eq 0) ("PS5.1 parser failed on {0}: {1}" -f $file, ($errors.ErrorId -join ', '))
}
Write-Host 'PASS: scripts parse in Windows PowerShell 5.1'
$installText = [IO.File]::ReadAllText($installer)
$public = [regex]::Match($installText,'(?ms)^\$bundles = @\(\r?\n(.*?)^\)\r?$').Groups[1].Value
$files = @([regex]::Matches($public, "(?m)^\s*Asset = '([^']+\.tgz)'\s*$") | ForEach-Object { $_.Groups[1].Value })
$versions = @([regex]::Matches($public, "(?m)^\s*Version = '([^']+)'\s*$") | ForEach-Object { $_.Groups[1].Value })
$catalog = Join-Path $root 'docs\office-capabilities.json'
$writer = Join-Path $root 'docs\set-office-policy.ps1'
Assert ($files.Count -gt 0 -and $versions.Count -eq $files.Count) 'Unexpected office package declarations'
$toolboxAsset = $files[1]
$toolboxVersion = $versions[1]

$base = [IO.Path]::GetFullPath((Join-Path ([IO.Path]::GetTempPath()) ('dsh-office-test-' + [Guid]::NewGuid().ToString('N'))))
$oldHome = $env:DSH_HOME
$oldNode = $env:DSH_NODE_EXECUTABLE
$oldCa = [Environment]::GetEnvironmentVariable('NODE_USE_SYSTEM_CA', 'Process')
$utf8 = New-Object Text.UTF8Encoding($false)
function Write-TestText([string]$Path, [string]$Text) {
    [void][IO.Directory]::CreateDirectory((Split-Path -Parent $Path))
    [IO.File]::WriteAllText($Path, $Text, $utf8)
}
function Expect-Failure([scriptblock]$Action, [string]$Pattern) {
    $failure = $null
    try { & $Action } catch { $failure = $_.Exception.Message }
    Assert ($failure -match $Pattern) "Expected failure [$Pattern], got [$failure]"
}
function Expect-Preserved([scriptblock]$Action, [string]$Pattern) {
    $transcript = @(& $Action 3>&1)
    $exitCode = $LASTEXITCODE
    $warnings = $transcript | Where-Object { $_ -is [Management.Automation.WarningRecord] }
    Assert ($exitCode -eq 2 -and ($warnings -join "`n") -match $Pattern) "Expected exit 2 / [$Pattern], got exit $exitCode / [$warnings]"
}
function New-Fixture([string]$Name, [bool]$Initialize = $true) {
    $env:DSH_HOME = Join-Path $base $Name
    $script:stage = Join-Path $env:DSH_HOME 'plugin-packages'
    $script:profile = Join-Path $env:DSH_HOME 'profiles\desktop'
    $script:manifestFile = Join-Path $profile 'package.json'
    $script:patchFile = Join-Path $profile 'cordis.patch.yml'
    $script:manifest = [ordered]@{name='fixture'; private=$true; dependencies=[ordered]@{}; dsh=@{profile=@{bundles=@()}; fixture='preserve'}}
    if ($Initialize) {
        Write-TestText $patchFile "# fixture`n[]`n"
        Save-FixtureManifest
    }
}
function Save-FixtureManifest {
    Write-TestText $manifestFile ($manifest | ConvertTo-Json -Depth 8)
}
function Add-FixturePlugin([string]$Name, [string]$Version, [string]$Spec, [string]$Repo, [bool]$Enabled = $true) {
    $manifest.dependencies[$Name] = $Spec
    $manifest.dsh.profile.bundles = @($manifest.dsh.profile.bundles | Where-Object { $_ -cne $Name })
    if ($Enabled) { $manifest.dsh.profile.bundles += $Name }
    $doc = @{name=$Name; version=$Version; dsh=@{bundle=@{patch='./cordis.patch.yml'}}}
    if ($Repo) { $doc.repository = @{url=$Repo} }
    Write-TestText (Join-Path $profile "node_modules\$Name\package.json") ($doc | ConvertTo-Json -Depth 6)
    Save-FixtureManifest
}

# Scope all fixtures, mocks, and CLI calls to a fresh temp root, never the active profile.
try {
    $testScripts = Join-Path $base 'scripts'
    [void][IO.Directory]::CreateDirectory($testScripts)
    Copy-Item -LiteralPath $installer,$common,$catalog,$writer -Destination $testScripts
    $testInstall = Join-Path $testScripts 'install-plugins.ps1'
    $fakeDesktop = Join-Path $base 'Nonstandard Desktop'
    Write-TestText (Join-Path $fakeDesktop 'DeepSeek Harness.exe') ''
    Write-TestText (Join-Path $fakeDesktop 'resources\app.asar') ''
    Write-TestText (Join-Path $fakeDesktop 'resources\runtime\cli\bin\dsh.cmd') '@exit /b 6'
    . $common
    Assert ((Get-DesktopInstallDir $fakeDesktop) -eq $fakeDesktop) 'Explicit nonstandard Desktop was not located'
    $env:DSH_NODE_EXECUTABLE = Join-Path $fakeDesktop 'DeepSeek Harness.exe'
    $desktopRunning = $false
    function Get-Process {
        param($Name, $ErrorAction)
        if ($desktopRunning) { [pscustomobject]@{Path = (Join-Path $fakeDesktop 'DeepSeek Harness.exe')} }
    }
    Assert ((Get-DesktopInstallDir) -eq $fakeDesktop) 'Desktop runtime hint was ignored'
    Expect-Failure { Get-DesktopInstallDir (Join-Path $base 'not-installed') } 'DesktopInstallDir'
    Write-Host 'PASS: explicit and automatic nonstandard directory selection'

    # Most tests need no live network. Downloads are unexpected unless explicitly mocked below.
    $mockRelease = $null
    $mockAsset = $null
    $mockHash = $null
    $mockCounters = @{Downloads = 0}
    function Invoke-RestMethod {
        param([switch]$UseBasicParsing, $Uri, $Headers, $UserAgent, $MaximumRedirection, $TimeoutSec)
        if ($mockRelease -and $Uri -eq $mockRelease.Api) { return $mockRelease.Body }
        throw 'unexpected release API request'
    }
    function Invoke-WebRequest {
        param([switch]$UseBasicParsing, $Uri, $OutFile, $UserAgent, $MaximumRedirection, $TimeoutSec)
        if ($mockRelease -and $Uri -eq ($mockRelease.Url + '.sha256')) {
            return @{Content = "$mockHash  $mockAsset`n"}
        }
        if ($mockRelease -and $Uri -eq $mockRelease.Url -and $OutFile) {
            $mockCounters.Downloads++
            if ($mockCounters.Downloads -eq 1) {
                Write-TestText $OutFile 'incomplete download'
                throw (New-Object Net.WebException('network interrupted', [Net.WebExceptionStatus]::ReceiveFailure))
            }
            Copy-Item -LiteralPath $mockRelease.Path -Destination $OutFile -Force
            return
        }
        throw 'unexpected release download'
    }
    New-Fixture 'uninitialized' $false
    Expect-Failure { & $testInstall -PlanOnline -DesktopInstallDir $fakeDesktop } 'Desktop.+\u521d\u59cb\u5316'
    Expect-Failure { & $testInstall -Profile full -Install -DesktopInstallDir $fakeDesktop } 'Desktop.+\u521d\u59cb\u5316'
    Assert (-not (Test-Path -LiteralPath $env:DSH_HOME)) 'Uninitialized Desktop wrote to home'
    Write-Host 'PASS: no executable version required; missing profile rejected before writes'
    Expect-Failure { & $testInstall -Install -DesktopInstallDir $fakeDesktop } 'Desktop.+\u521d\u59cb\u5316'
    Assert (-not (Test-Path -LiteralPath $profile)) 'Installer wrote an uninitialized profile'

    New-Fixture 'already-installed'
    Add-FixturePlugin 'dsh-toolbox-ui' '1.1.0' '1.1.0'
    Add-FixturePlugin 'dshmarket' '1.0.0' '1.0.0' '' $false
    $higher = $toolboxVersion.Split('.')
    $higher[2] = ([int]$higher[2] + 1).ToString()
    $higherToolbox = ($higher -join '.') + '-rc.2'
    Add-FixturePlugin '@local/dsh-harness-enhanced' ($versions[0] + '+custom.1') ($versions[0] + '+custom.1')
    Add-FixturePlugin '@local/dsh-toolbox-enhanced' $higherToolbox $higherToolbox
    Add-FixturePlugin 'dsh-windows-mcp' $versions[2] $versions[2] '' $false
    Add-FixturePlugin 'dsh-subscriptions-enhanced' '9.0.0' '9.0.0'
    $before = (Get-FileHash -LiteralPath $manifestFile).Hash
    $patchBefore = (Get-FileHash -LiteralPath $patchFile).Hash
    Expect-Preserved { & $testInstall -Install -SkipCommunityPlugins -DesktopInstallDir $fakeDesktop } 'dsh-windows-mcp.+\u672a\u542f\u7528'
    Assert ($before -eq (Get-FileHash -LiteralPath $manifestFile).Hash) 'Unknown newer/disabled profiles were changed'
    Assert ($patchBefore -eq (Get-FileHash -LiteralPath $patchFile).Hash) 'Unknown newer/disabled patches were changed'
    Add-FixturePlugin 'dsh-windows-mcp' $versions[2] $versions[2] 'https://github.com/other/same-name'
    Expect-Preserved { & $testInstall -Install -DesktopInstallDir $fakeDesktop } 'dsh-windows-mcp@.+\u6765\u6e90'
    Add-FixturePlugin 'dsh-windows-mcp' $versions[2] $versions[2] '' $false
    $manifest.dependencies['dsh-plugin-subscriptions-enhanced'] = '0.2.8'
    Save-FixtureManifest
    Expect-Preserved { & $testInstall -Install -DesktopInstallDir $fakeDesktop } 'dsh-plugin-subscriptions-enhanced'
    Write-Host 'PASS: no-op, newer versions, disabled settings and both kinds of same-name conflict'

    New-Fixture 'unsigned-existing'
    Add-FixturePlugin 'dsh-toolbox-ui' '1.1.0' '1.1.0'
    Add-FixturePlugin 'dshmarket' '1.0.0' '1.0.0'
    $unsigned = Join-Path $stage 'custom.tgz'
    Write-TestText $unsigned 'local archive not verified as a release'
    Add-FixturePlugin '@local/dsh-harness-enhanced' '0.0.1' ('file:' + ($unsigned -replace '\\','/'))
    $snapshot = (Get-FileHash -LiteralPath $manifestFile).Hash
    Expect-Preserved { & $testInstall -Install -DesktopInstallDir $fakeDesktop } '@local/dsh-harness-enhanced.+\u6765\u6e90'
    Assert ((Get-FileHash -LiteralPath $manifestFile).Hash -eq $snapshot) 'Unidentified package was replaced'
    Add-FixturePlugin '@local/dsh-harness-enhanced' '0.0.1' ('file:' + ($unsigned -replace '\\','/')) 'https://github.com/Leo19990721/dsh-harness-enhanced' $false
    Expect-Preserved { & $testInstall -Install -DesktopInstallDir $fakeDesktop } '@local/dsh-harness-enhanced.+\u672a\u542f\u7528'
    Assert ('@local/dsh-harness-enhanced' -notin (Get-Content -LiteralPath $manifestFile -Raw -Encoding UTF8 | ConvertFrom-Json).dsh.profile.bundles) 'Disabled package was activated'

    New-Fixture 'network-spec'
    foreach ($spec in @('file:%5C%5Chost.invalid%5Cshare/a.tgz', 'file://host.invalid/share/a.tgz', 'file:Z:relative.tgz')) {
        Add-FixturePlugin 'dsh-toolbox-ui' '1.16.1' $spec
        # Guard before Test-Path. Do not issue an actual network probe even on regression.
        function Test-Path {
            param([string]$LiteralPath, [string]$PathType)
            if ($LiteralPath -match 'host\.invalid|^Z:') { throw 'unexpected network access' }
            if ($PathType) { return (Microsoft.PowerShell.Management\Test-Path -LiteralPath $LiteralPath -PathType $PathType) }
            return (Microsoft.PowerShell.Management\Test-Path -LiteralPath $LiteralPath)
        }
        try {
            $log = @(& $testInstall -PlanOnline -DesktopInstallDir $fakeDesktop 3>&1)
            Assert ($LASTEXITCODE -eq 2 -and ($log -join "`n") -match '\u4ec5\u652f\u6301\u672c\u673a') 'Unsafe spec not isolated from missing packages'
        }
        finally { Remove-Item -LiteralPath 'Function:\Test-Path' }
    }
    Write-Host 'PASS: ambiguous and non-local archive specs are rejected before file access'

    New-Fixture 'bad-toggle'
    Expect-Failure { & $testInstall -Install -Profile full -SkipCommunityPlugins -DesktopInstallDir $fakeDesktop } 'SkipCommunityPlugins'
    Add-FixturePlugin 'dsh-toolbox-ui' '1.1.0' '1.1.0' '' $false
    Expect-Preserved { & $testInstall -Install -DesktopInstallDir $fakeDesktop } 'dsh-toolbox-ui'

    if ($PublishedPackages) {
        $media = Join-Path $testScripts 'bundles'
        [void][IO.Directory]::CreateDirectory($media)
        foreach ($asset in $files) { Copy-Item -LiteralPath (Join-Path $PublishedPackages $asset) -Destination $media }
        New-Fixture 'portable' $false
        & $testInstall
        Assert (-not (Test-Path -LiteralPath $profile)) 'Staging touched profile'
        $timestamps = @{}
        foreach ($asset in $files) {
            $path = Join-Path $stage $asset
            Assert ((Get-FileHash -LiteralPath $path).Hash -eq (Get-FileHash -LiteralPath (Join-Path $media $asset)).Hash) "bad copy: $asset"
            $timestamps[$asset] = (Get-Item -LiteralPath $path).LastWriteTimeUtc
        }
        Rename-Item -LiteralPath $media -NewName 'unused-bundles'
        & $testInstall
        Rename-Item -LiteralPath (Join-Path $testScripts 'unused-bundles') -NewName 'bundles'
        foreach ($asset in $files) {
            Assert ((Get-Item -LiteralPath (Join-Path $stage $asset)).LastWriteTimeUtc -eq $timestamps[$asset]) "cache rewritten: $asset"
        }
        Write-TestText (Join-Path $stage $files[1]) 'not a tgz'
        $conflict = Get-FileHash -LiteralPath (Join-Path $stage $files[1])
        Expect-Failure { & $testInstall } ([regex]::Escape($files[1]))
        Assert ($conflict.Hash -eq (Get-FileHash -LiteralPath $conflict.Path).Hash) 'Conflicting staged archive was overwritten'
        Assert (@(Get-ChildItem -LiteralPath $stage -Filter '*.part').Count -eq 0) 'Left a partial file behind'
        Write-Host 'PASS: all pinned real assets stage offline, no rewrites, no clobber'

        New-Fixture 'interrupted-download' $false
        $mockAsset = $toolboxAsset
        $original = Join-Path $PublishedPackages $mockAsset
        $mockHash = (Get-FileHash -LiteralPath $original).Hash.ToLowerInvariant()
        $mockUrl = "https://github.com/Leo19990721/dsh-toolbox-enhanced/releases/download/v$toolboxVersion/$mockAsset"
        $mockRelease = @{
            Api = "https://api.github.com/repos/Leo19990721/dsh-toolbox-enhanced/releases/tags/v$toolboxVersion"
            Url = $mockUrl; Path = $original
            Body = @{tag_name="v$toolboxVersion"; draft=$false; assets=@(
                @{name=$mockAsset; state='uploaded'; size=(Get-Item -LiteralPath $original).Length; digest="sha256:$mockHash"; browser_download_url=$mockUrl},
                @{name="$mockAsset.sha256"; state='uploaded'; browser_download_url="$mockUrl.sha256"}
            )}
        }
        Write-TestText (Join-Path $media $mockAsset) 'counterfeit bundled archive'
        & $testInstall
        Assert ($mockCounters.Downloads -eq 2) 'Download was not retried exactly once'
        Assert (@(Get-ChildItem -LiteralPath $stage -Filter '*.part').Count -eq 0) 'Download retry left .part files'
        Assert ((Get-FileHash -LiteralPath (Join-Path $stage $mockAsset)).Hash -eq $mockHash) 'Installed cached archive did not match the trusted release'
        Copy-Item -LiteralPath $original -Destination (Join-Path $media $mockAsset) -Force
        $mockRelease = $null
        & $testInstall
        Assert ($mockCounters.Downloads -eq 2) 'Download ran again when cache could satisfy all assets'
        Write-Host 'PASS: rejects counterfeit media, retries interrupted HTTP and resumes from verified cache'

        New-Fixture 'running-desktop'
        Add-FixturePlugin 'dsh-toolbox-ui' '9.0.0' '9.0.0'
        Add-FixturePlugin 'dshmarket' '9.0.0' '9.0.0'
        $desktopRunning = $true
        $snapshot = (Get-FileHash -LiteralPath $manifestFile).Hash
        Expect-Failure { & $testInstall -Install } 'Desktop.+\u6258\u76d8'
        $desktopRunning = $false
        Assert ((Get-FileHash -LiteralPath $manifestFile).Hash -eq $snapshot) 'Running Desktop profile modified'
        Assert (@(Get-ChildItem -LiteralPath $stage -Filter '*.tgz').Count -eq @($files | Where-Object { $_ -notmatch 'compaction|session-memo' }).Count) 'Did not finish preparing media before telling user to quit'
        Write-Host 'PASS: running Desktop stages assets but leaves the profile untouched'

        # A refused CLI add must leave the unrelated additions eligible. Simulate only the
        # subprocess and its profile writes in a separate copy; run the actual planner and checks.
        New-Fixture 'partial-cli'
        $isolated = Join-Path $base 'partial-scripts'
        [void][IO.Directory]::CreateDirectory($isolated)
        Copy-Item -LiteralPath $installer,$common,$catalog -Destination $isolated
        Write-TestText (Join-Path $isolated 'set-office-policy.ps1') 'param($DesktopInstallDir)'
        Copy-Item -LiteralPath $media -Destination $isolated -Recurse
        $events = New-Object Collections.ArrayList
        [IO.File]::AppendAllText((Join-Path $isolated 'desktop-deploy-common.ps1'), @'

function Invoke-DesktopPatch { param($DesktopRoot,$Path,$Action,$BundleManifest); if ($Action -eq 'CheckBundle') { return 'accepted' }; if ($Action -in 'CheckMemo','CheckCompaction') { return 'clear' }; return 'unchanged' }
'@, $utf8)
        $partialScript = Join-Path $isolated 'install-plugins.ps1'
        $realSource = [IO.File]::ReadAllText($partialScript)
        $simulated = @'
[void]$events.Add($Label)
        if ($Label -eq 'dsh-windows-mcp') { $global:LASTEXITCODE = 6 } else {
            $info = Read-ArchiveManifest $Packages[0]
            $current = Read-PluginJson $profileManifestPath
            $current.dependencies | Add-Member -MemberType NoteProperty -Name $info.name -Value ('file:' + $Packages[0].Replace('\','/'))
            $current.dsh.profile.bundles += $info.name
            Write-TestText $profileManifestPath ($current | ConvertTo-Json -Depth 8)
            Write-TestText (Join-Path $profileDir "node_modules\$($info.name)\package.json") ($info | ConvertTo-Json -Depth 15)
            $global:LASTEXITCODE = 0
        }
'@
        [IO.File]::WriteAllText($partialScript, $realSource.Replace('& $launcher plugin --profile desktop add --ignore-scripts @Packages',$simulated), [Text.UTF8Encoding]::new($true))
        Expect-Failure { & $partialScript -Install -SkipCommunityPlugins -DesktopInstallDir $fakeDesktop } 'dsh-windows-mcp.+\u9000\u51fa\u7801 6'
        Assert ($events.Count -eq $files.Count -and $events[-1] -eq '@local/dsh-harness-enhanced') 'Independent items after a failed add were skipped'
        $partial = [IO.File]::ReadAllText($manifestFile) | ConvertFrom-Json
        Assert ('dsh-windows-mcp' -notin $partial.dsh.profile.bundles -and '@local/dsh-toolbox-enhanced' -in $partial.dsh.profile.bundles -and $partial.dsh.profile.bundles.Count -eq ($files.Count-1)) 'Independent Toolbox Enhanced install missing'
        Write-Host 'PASS: CLI failure isolated; remaining independent items installed'

        $oldHarnessFile = 'local-dsh-harness-enhanced-0.1.21.tgz'
        if ([IO.File]::Exists((Join-Path $PublishedPackages $oldHarnessFile))) {
            New-Fixture 'known-office-cache'
            Add-FixturePlugin 'dsh-toolbox-ui' '9.0.0' '9.0.0'
            Add-FixturePlugin 'dshmarket' '9.0.0' '9.0.0'
            [void][IO.Directory]::CreateDirectory($stage)
            $oldHarness = Join-Path $stage $oldHarnessFile
            Copy-Item -LiteralPath (Join-Path $PublishedPackages $oldHarnessFile) -Destination $oldHarness
            Add-FixturePlugin '@local/dsh-harness-enhanced' '0.1.21' ('file:' + ($oldHarness -replace '\\','/'))
            $desktopRunning = $true
            Expect-Failure { & $testInstall -Install } 'Desktop.+\u6258\u76d8'
            $desktopRunning = $false
            Assert (![IO.File]::Exists((Join-Path $stage $files[0])) -and [IO.File]::Exists((Join-Path $stage $files[1]))) 'Embedded main upgraded before Compaction confirmation or independent package skipped'
            Write-TestText $oldHarness 'replacement with same expected filename'
            $log = @(& $testInstall -PlanOnline 3>&1)
            Assert ($LASTEXITCODE -eq 3 -and ($log -join "`n") -match '@local/dsh-harness-enhanced.+\u6765\u6e90') 'Counterfeit release not isolated'
            Write-Host 'PASS: verified old main waits for Compaction confirmation; counterfeit old cache cannot upgrade'
        }
    }

    if ($PublishedPackages -and $DesktopInstallDir) {
        # Use bundled CLI in a disposable home. The other three enhancements are controlled fixture releases;
        # only their pins in the isolated test copy are changed. Toolbox remains the real public release.
        New-Fixture 'native-cli'
        $realCli = Join-Path $DesktopInstallDir 'resources\runtime\cli\bin\dsh.cmd'
        $communitySrc = Join-Path $base 'fixture-registry'
        [void][IO.Directory]::CreateDirectory($communitySrc)
        [void][IO.Directory]::CreateDirectory($stage)
        # Mirror rc.4 initProfile defaults; DSH supplies the peer packages. Isolate pnpm's store.
        $storeDir = (Join-Path $base 'pnpm-store') -replace '\\','/'
        Write-TestText (Join-Path $profile 'pnpm-workspace.yaml') ("packages:`n  - .`nnodeLinker: hoisted`nautoInstallPeers: false`nstoreDir: '$storeDir'`n")
        $nativeScript = [IO.File]::ReadAllText($testInstall)
        $pinPattern = '(?ms)^        Asset = ''{0}''\s*^        Name = ''[^'']+''\s*^        ExpectedSize = (\d+)\s*^        ExpectedHash = ''([0-9a-f]+)'''
        foreach ($role in 'dsh-toolbox-ui','dshmarket','@local/dsh-harness-enhanced','dsh-windows-mcp','dsh-subscriptions-enhanced') {
            $pinIndex = @{'@local/dsh-harness-enhanced'=0; 'dsh-windows-mcp'=2; 'dsh-subscriptions-enhanced'=3}[$role]
            $version = if ($null -eq $pinIndex) { '9.0.0' } else { $versions[$pinIndex] }
            Write-TestText (Join-Path $communitySrc 'package\package.json') (@{name=$role; version=$version; dsh=@{bundle=@{patch='./cordis.patch.yml'}}} | ConvertTo-Json -Depth 5)
            Write-TestText (Join-Path $communitySrc 'package\cordis.patch.yml') '[]'
            $asset = if ($null -eq $pinIndex) { "$role.tgz" } else { $files[$pinIndex] }
            $arc = Join-Path $stage $asset
            & tar.exe -czf $arc -C $communitySrc 'package'
            Assert ($LASTEXITCODE -eq 0) "failed to make fixture archive: $role"
            if ($null -ne $pinIndex) {
                $pinMatch = [regex]::Match($nativeScript, ($pinPattern -f [regex]::Escape($asset)))
                Assert $pinMatch.Success "failed to locate fixture pin: $asset"
                $size = (Get-Item -LiteralPath $arc).Length.ToString()
                $hash = (Get-FileHash -LiteralPath $arc).Hash.ToLowerInvariant()
                $replacement = $pinMatch.Value.Replace($pinMatch.Groups[1].Value, $size).Replace($pinMatch.Groups[2].Value, $hash)
                $nativeScript = $nativeScript.Substring(0, $pinMatch.Index) + $replacement + $nativeScript.Substring($pinMatch.Index + $pinMatch.Length)
            }
            if ($role -ne 'dshmarket' -or -not $PreviousDesktopInstallDir) {
                $manifest.dependencies[$role] = 'file:' + ($arc -replace '\\','/')
                $manifest.dsh.profile.bundles += $role
            }
        }
        $withBom = New-Object Text.UTF8Encoding($true)
        [IO.File]::WriteAllText($testInstall, $nativeScript, $withBom)
        Save-FixtureManifest
        & $realCli plugin --profile desktop install --ignore-scripts
        Assert ($LASTEXITCODE -eq 0) 'Native CLI fixture bootstrap failed'
        if ($PreviousDesktopInstallDir) {
            # Start from pnpm's actual registry spec + integrity on the old runtime.
            $oldCli = Join-Path $PreviousDesktopInstallDir 'resources\runtime\cli\bin\dsh.cmd'
            $env:NODE_USE_SYSTEM_CA = '1'
            & $oldCli plugin --profile desktop add --ignore-scripts 'dshmarket@1.88.0' '--registry=https://registry.npmjs.org'
            Assert ($LASTEXITCODE -eq 0) 'Old Desktop could not install public Marketplace 1.88.0'
            $marketVersion = (([IO.File]::ReadAllText($catalog) | ConvertFrom-Json).plugins | Where-Object name -ceq 'dshmarket').version
            Copy-Item -LiteralPath (Join-Path $PublishedPackages "dshmarket-$marketVersion.tgz") -Destination $media
            $savedMarket = Get-Content -LiteralPath $manifestFile -Raw -Encoding UTF8 | ConvertFrom-Json
            $savedMarket.dsh.profile.bundles = @($savedMarket.dsh.profile.bundles | Where-Object { $_ -ne 'dshmarket' })
            Write-TestText $manifestFile ($savedMarket | ConvertTo-Json -Depth 8)
            Expect-Preserved { & $testInstall -Install -DesktopInstallDir $DesktopInstallDir } 'dshmarket.+\u672a\u542f\u7528'
            $savedMarket.dsh.profile.bundles += 'dshmarket'
            $originalSpec = $savedMarket.dependencies.dshmarket
            $savedMarket.dependencies.dshmarket = 'file:' + ((Join-Path $stage 'dshmarket.tgz') -replace '\\','/')
            Write-TestText $manifestFile ($savedMarket | ConvertTo-Json -Depth 8)
            Expect-Preserved { & $testInstall -Install -DesktopInstallDir $DesktopInstallDir } 'dshmarket@1.88.0'
            $savedMarket.dependencies.dshmarket = $originalSpec
            Write-TestText $manifestFile ($savedMarket | ConvertTo-Json -Depth 8)
        }
        $oldToolboxAsset = 'dsh-toolbox-enhanced-0.1.9.tgz'
        $oldToolboxMedia = Join-Path $PublishedPackages $oldToolboxAsset
        if ($toolboxVersion -ne '0.1.9' -and [IO.File]::Exists($oldToolboxMedia)) {
            $archiveDir = Join-Path $profile 'plugin-data\harness-enhanced\safe-idle-upgrade\archives'
            [void][IO.Directory]::CreateDirectory($archiveDir)
            $oldToolboxReference = Join-Path $archiveDir (([Guid]::NewGuid().ToString()) + '.tgz')
            Copy-Item -LiteralPath $oldToolboxMedia -Destination $oldToolboxReference
            & $realCli plugin --profile desktop add --ignore-scripts $oldToolboxReference
            Assert ($LASTEXITCODE -eq 0) 'Could not install trusted old Toolbox through native CLI'
            Copy-Item -LiteralPath $oldToolboxMedia -Destination (Join-Path $stage $oldToolboxAsset)
            [IO.File]::Delete($oldToolboxReference)
            $lockPath = Join-Path $profile 'pnpm-lock.yaml'
            $manifestText = [IO.File]::ReadAllText($manifestFile)
            $lockText = [IO.File]::ReadAllText($lockPath)
            $marker = [regex]::Escape([IO.Path]::GetFileName($oldToolboxReference))
            $badLock = [regex]::Replace($lockText, '(?m)(^  [^\r\n]*' + $marker + '[^\r\n]*\r?\n    resolution: \{integrity: sha512-)[A-Za-z0-9+/]{86}==', '${1}' + ('A' * 86) + '==')
            Assert ($lockText -cne $badLock) 'Could not simulate incorrect locked integrity'
            Write-TestText $lockPath $badLock
            Expect-Preserved { & $testInstall -Install -DesktopInstallDir $DesktopInstallDir } '@local/dsh-toolbox-enhanced.+\u65e7\u672c\u5730\u5f52\u6863'
            Assert (-not [IO.File]::Exists($oldToolboxReference)) 'Unverified old archive was restored'
            Assert ($manifestText -ceq [IO.File]::ReadAllText($manifestFile)) 'Lock mismatch changed the profile manifest'
            Write-TestText $lockPath $lockText
            $disabled = $manifestText | ConvertFrom-Json
            $disabled.dsh.profile.bundles = @($disabled.dsh.profile.bundles | Where-Object { $_ -cne '@local/dsh-toolbox-enhanced' })
            Write-TestText $manifestFile ($disabled | ConvertTo-Json -Depth 8)
            Expect-Preserved { & $testInstall -Install -DesktopInstallDir $DesktopInstallDir } '@local/dsh-toolbox-enhanced.+\u672a\u542f\u7528'
            Assert (-not [IO.File]::Exists($oldToolboxReference)) 'Disabled old archive was restored'
            Write-TestText $manifestFile $manifestText
        }
        if ($oldToolboxReference) {
            $result = @(& $testInstall -Install -DesktopInstallDir $DesktopInstallDir 3>&1)
            if ($LASTEXITCODE -eq 2) { throw ($result -join "`n") }
        } else { & $testInstall -Install -DesktopInstallDir $DesktopInstallDir }
        if ($oldToolboxReference) {
            Assert ([IO.File]::Exists($oldToolboxReference)) 'Missing UUID archive with valid independent and lock digests was not recovered'
            Assert ((Get-FileHash -LiteralPath $oldToolboxReference).Hash -eq (Get-FileHash -LiteralPath $oldToolboxMedia).Hash) 'Wrong bytes restored'
            Write-Host 'PASS: native missing UUID archive recovered from trusted offline media; wrong lock and disabled states untouched'
        }
        if ($PreviousDesktopInstallDir) {
            $market = Get-Content -LiteralPath (Join-Path $profile 'node_modules\dshmarket\package.json') -Raw -Encoding UTF8 | ConvertFrom-Json
            Assert ($market.version -eq $marketVersion) "New Desktop did not upgrade Marketplace 1.88.0 to $marketVersion"
            Write-Host "PASS: real public Marketplace 1.88.0 to $marketVersion on new Desktop; disabled/custom installs preserved"
        }
        $toolbox = Get-Content -LiteralPath (Join-Path $profile 'node_modules\@local\dsh-toolbox-enhanced\package.json') -Raw -Encoding UTF8 | ConvertFrom-Json
        Assert ($toolbox.version -eq $toolboxVersion) 'Native CLI did not install the real Toolbox archive'
        $saved = Get-Content -LiteralPath $manifestFile -Raw -Encoding UTF8 | ConvertFrom-Json
        Assert ($saved.dsh.fixture -eq 'preserve' -and 'dshmarket' -in $saved.dsh.profile.bundles) 'Native install altered unrelated profile configuration'
        $snapshot = (Get-FileHash -LiteralPath $manifestFile).Hash
        & $testInstall -Install -DesktopInstallDir $DesktopInstallDir
        Assert ((Get-FileHash -LiteralPath $manifestFile).Hash -eq $snapshot) 'Native CLI no-op changed profile manifest'
        $saved.dsh.profile.bundles = @($saved.dsh.profile.bundles | Where-Object { $_ -ne '@local/dsh-toolbox-enhanced' })
        Write-TestText $manifestFile ($saved | ConvertTo-Json -Depth 8)
        $snapshot = (Get-FileHash -LiteralPath $manifestFile).Hash
        Expect-Preserved { & $testInstall -Install -DesktopInstallDir $DesktopInstallDir } '@local/dsh-toolbox-enhanced.+\u672a\u542f\u7528'
        Assert ((Get-FileHash -LiteralPath $manifestFile).Hash -eq $snapshot) 'Pending/disabled bundle was changed or activated'
        $saved.dsh.profile.bundles += '@local/dsh-toolbox-enhanced'
        $oldTgz = Join-Path $base 'lost-toolbox-source.tgz'
        $saved.dependencies.'@local/dsh-toolbox-enhanced' = 'file:' + ($oldTgz -replace '\\','/')
        Write-TestText $manifestFile ($saved | ConvertTo-Json -Depth 8)
        $snapshot = (Get-FileHash -LiteralPath $manifestFile).Hash
        Expect-Preserved { & $testInstall -Install -DesktopInstallDir $DesktopInstallDir } '\u65e7\u672c\u5730\u5f52\u6863\u5df2\u4e22\u5931'
        Assert ((Get-FileHash -LiteralPath $manifestFile).Hash -eq $snapshot) 'Arbitrary missing source changed the profile'
        Assert (-not (Test-Path -LiteralPath $oldTgz)) 'Installer wrote to arbitrary old source'
        # Restoring the original verified bytes allows the script to migrate this temporary reference.
        Copy-Item -LiteralPath (Join-Path $PublishedPackages $toolboxAsset) -Destination $oldTgz

        # The simulated CLI failure must not advance the profile and must restore the parent environment.
        # Forward only the first normalization to the real installed Desktop; the fake .cmd captures CA and fails.
        $realDesktop = $DesktopInstallDir
        $patchImpl = ${function:Invoke-DesktopPatch}
        # Override the isolated copy's patch helper, not the production source or real Desktop.
        $testCommon = Join-Path $testScripts 'desktop-deploy-common.ps1'
        [IO.File]::AppendAllText($testCommon, @'

function Invoke-DesktopPatch {
    param($DesktopRoot, $Path, $Action)
    & $patchImpl -DesktopRoot $realDesktop -Path $Path -Action $Action
}
'@, $utf8)
        $caFile = Join-Path $base 'child-ca.txt'
        Write-TestText (Join-Path $fakeDesktop 'resources\runtime\cli\bin\dsh.cmd') ("@echo off`r`n> `"$caFile`" echo %NODE_USE_SYSTEM_CA%`r`nexit /b 6`r`n")
        $snapshot = (Get-FileHash -LiteralPath $manifestFile).Hash
        [Environment]::SetEnvironmentVariable('NODE_USE_SYSTEM_CA', $null, 'Process')
        Expect-Failure { & $testInstall -Install -DesktopInstallDir $fakeDesktop } '\u9000\u51fa\u7801 6'
        Assert ((Get-Content -LiteralPath $caFile -Raw).Trim() -eq '1') 'System CA not enabled in CLI'
        Assert ($null -eq [Environment]::GetEnvironmentVariable('NODE_USE_SYSTEM_CA', 'Process')) 'System CA leaked to caller'
        $env:NODE_USE_SYSTEM_CA = '0'
        Expect-Failure { & $testInstall -Install -DesktopInstallDir $fakeDesktop } '\u9000\u51fa\u7801 6'
        Assert ((Get-Content -LiteralPath $caFile -Raw).Trim() -eq '0' -and $env:NODE_USE_SYSTEM_CA -eq '0') 'Explicit CA value overwritten'
        Assert ((Get-FileHash -LiteralPath $manifestFile).Hash -eq $snapshot) 'Failed CLI changed profile manifest'
        [Environment]::SetEnvironmentVariable('NODE_USE_SYSTEM_CA', $null, 'Process')
        & $testInstall -Install -DesktopInstallDir $realDesktop
        $repaired = Get-Content -LiteralPath $manifestFile -Raw -Encoding UTF8 | ConvertFrom-Json
        Assert ($repaired.dependencies.'@local/dsh-toolbox-enhanced' -match ([regex]::Escape($toolboxAsset))) 'Missing local reference was not repaired'
        Assert ('@local/dsh-toolbox-enhanced' -in $repaired.dsh.profile.bundles) 'Repair disabled an active bundle'
        Write-Host 'PASS: real Desktop CLI and real Toolbox publication, failed retry and same-version missing-source repair'
        Write-Host 'PASS: child uses system CA without overriding explicit choice or leaking settings on failure'
    }
} finally {
    $env:DSH_HOME = $oldHome
    $env:DSH_NODE_EXECUTABLE = $oldNode
    [Environment]::SetEnvironmentVariable('NODE_USE_SYSTEM_CA', $oldCa, 'Process')
    if ($base -like ([IO.Path]::GetFullPath([IO.Path]::GetTempPath()).TrimEnd('\') + '\dsh-office-test-*') -and (Test-Path -LiteralPath $base)) {
        Remove-Item -LiteralPath $base -Recurse -Force
    }
}
