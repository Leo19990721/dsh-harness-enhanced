#requires -Version 5.1
[CmdletBinding()]
param([Parameter(Mandatory)][string]$DesktopInstallDir, [switch]$LiveBrowsers)
$ErrorActionPreference = 'Stop'
$docs = Join-Path (Split-Path -Parent $PSScriptRoot) 'docs'
. ([scriptblock]::Create([IO.File]::ReadAllText((Join-Path $docs 'desktop-deploy-common.ps1'))))
$root = Join-Path ([IO.Path]::GetTempPath()) ('dsh-office-playwright-test-' + [guid]::NewGuid().ToString('N'))
$desktop = Join-Path $root 'profiles\desktop'
$patch = Join-Path $desktop 'cordis.patch.yml'
$upper = Join-Path $root 'cordis.patch.yml'
[void][IO.Directory]::CreateDirectory($desktop)
$encoding = New-Object Text.UTF8Encoding($false)
function Set-Fixture([string]$Path, [string]$Text) { [IO.File]::WriteAllText($Path, $Text, $encoding) }
function Assert-Equal($Actual, $Expected, [string]$Label) {
    if ($Actual -cne $Expected) { throw "$Label`: expected $Expected, got $Actual" }
}
function Assert-Throws([scriptblock]$Action, [string]$Pattern) {
    try { & $Action | Out-Null }
    catch { if ($_.Exception.Message -match $Pattern) { return }; throw }
    throw "Expected failure matching $Pattern"
}
$source = Join-Path $docs 'setup-playwright-office.ps1'
$homeBefore = $env:DSH_HOME
$npmBefore = $env:NPM_CONFIG_USERCONFIG
try {
    # Load functions from the actual script in this isolated scope (without its entry point).
    # Only the real Desktop-running guard is replaced; nothing touches the active profile.
    $functionAst = [System.Management.Automation.Language.Parser]::ParseFile($source, [ref]$null, [ref]$null)
    foreach ($function in $functionAst.EndBlock.Statements | Where-Object { $_ -is [System.Management.Automation.Language.FunctionDefinitionAst] }) {
        . ([scriptblock]::Create($function.Extent.Text))
    }
    function Assert-DesktopClosed { }
    $env:DSH_HOME = $root
    $env:NPM_CONFIG_USERCONFIG = Join-Path $root 'test-npmrc'
    $localArgs = @{ DesktopRoot = $DesktopInstallDir; Path = $patch; HomePatchPath = $upper }
    function Inspect { Invoke-DesktopPatch @localArgs -Action InspectPlaywright | ConvertFrom-Json }
    Set-Fixture (Join-Path $desktop 'package.json') '{}'
    $settings = "- id: mcp-manager`r`n  config:`r`n    servers:`r`n      playwright:`r`n        enabled: false`r`n        transport: stdio`r`n        command: never-run-this`r`n"
    Set-Fixture $patch $settings
    Assert-Equal (Invoke-DesktopPatch @localArgs -Action FindPlaywright) 'present' 'Settings reservation'
    Assert-Equal (Inspect).state 'custom' 'Disabled Settings reservation'
    $Check = $true
    Assert-Equal (Invoke-OfficePlaywrightSetup) 2 'Custom settings exit status'
    Assert-Equal ([IO.File]::ReadAllText($patch)) $settings 'Settings retained'
    Assert-Equal (Test-Path (Join-Path $root 'tools')) $false 'Check does not install'
    Write-Host 'PASS: disabled Settings reservation; check is read-only.'

    $dynamic = "- insert:`n  - id: other-browser`n    name: '@deepseek-ai/dsh-mcp-client'`n    config:`n      serverName: !!js 'throw new Error()'`n"
    Set-Fixture $patch $dynamic
    Assert-Equal (Inspect).state 'custom' 'Dynamic client namespace is not evaluated or ignored'
    Set-Fixture $patch "- id: mcp-manager`n  disabled: true`n"
    Assert-Equal (Inspect).state 'custom' 'Disabled manager is honored'
    Set-Fixture $patch "- insert:`n  - id: mcp-server-playwright`n    name: '@deepseek-ai/dsh-mcp-manager/server'`n    disabled: true`n    config:`n      serverName: playwright`n"
    Assert-Equal (Inspect).state 'custom' 'Disabled newer Connectors row is honored'
    $standalone = & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $source -DesktopInstallDir $DesktopInstallDir -Check
    Assert-Equal $LASTEXITCODE 2 'Actual script exits nonzero for existing connector'
    Assert-Equal (Test-Path (Join-Path $root 'tools')) $false 'Existing connector does not install dependencies'

    $bundle = Join-Path $desktop 'node_modules\fixture-mcp'
    [void][IO.Directory]::CreateDirectory($bundle)
    Set-Fixture (Join-Path $bundle 'package.json') '{"name":"fixture-mcp","dsh":{"bundle":{"patch":"./layer.yml"}},"main":"never-execute.js"}'
    $bundleLayer = Join-Path $bundle 'layer.yml'
    Set-Fixture $bundleLayer $dynamic
    $stockBundles = '{"dsh":{"profile":{"bundles":["@deepseek-ai/dsh-base","@deepseek-ai/dsh-web-app","fixture-mcp"]}}}'
    Set-Fixture (Join-Path $desktop 'package.json') $stockBundles
    Set-Fixture $patch '[]'
    Assert-Equal (Inspect).reason 'bundle-patch' 'A selected bundle reserves Playwright namespace'
    Set-Fixture $bundleLayer '[]'
    Assert-Equal (Inspect).state 'missing' 'Stock bundles and neutral third-party layer do not block setup'
    Set-Fixture (Join-Path $bundle 'package.json') '{"name":"fixture-mcp","peerDependencies":{"@deepseek-ai/dsh-mcp-manager":"*"},"dsh":{"bundle":{"patch":"./layer.yml"}},"main":"never-execute.js"}'
    Assert-Equal (Inspect).reason 'bundle-unknown' 'Runtime connector registration is not guessed'
    Set-Fixture (Join-Path $bundle 'package.json') '{"name":"fixture-mcp","dsh":{"bundle":{"patch":"./layer.yml"}}}'
    Set-Fixture $bundleLayer '!!invalid: [broken'
    Assert-Equal (Inspect).reason 'bundle-unknown' 'Unreadable bundle declaration blocks setup'
    Set-Fixture $bundleLayer '[]'
    if ($DesktopInstallDir -like '*030rc1*') {
        Set-Fixture (Join-Path $desktop 'package.json') ($stockBundles.Replace('"fixture-mcp"','"@deepseek-ai/dsh-client-ui-connectors","fixture-mcp"'))
        Assert-Equal (Inspect).state 'missing' 'Official Connectors UI alone does not reserve Playwright'
    }
    Set-Fixture (Join-Path $desktop 'package.json') '{}'
    Write-Host 'PASS: dynamic, disabled, newer Connectors, selected bundle, and unknown bundle cases.'

    $Check = $false
    Set-Fixture $patch "# stock`r`n[]`r`n"
    Set-Fixture $upper $settings
    Assert-Equal (Inspect).reason 'home-patch' 'Home override'
    Assert-Equal (Invoke-DesktopPatch @localArgs -Action Normalize) 'updated' 'Stock normalize'
    Assert-Equal ([IO.File]::ReadAllText($patch)) "# stock`r`n- insert: []`r`n" 'Stock comment and CRLF'
    $saved = @(Get-ChildItem -LiteralPath $desktop -Filter 'cordis.patch.yml.office-*.bak')
    Assert-Equal $saved.Count 1 'Patch copy before first edit'
    Assert-Equal ([IO.File]::ReadAllText($saved[0].FullName)) "# stock`r`n[]`r`n" 'Original patch preserved verbatim'
    [IO.File]::Delete($upper)
    $oldSource = "# unrelated`r`n- id: sample`r`n  config:`r`n    value: !!js '1 + 1' # preserve me`r`n...`r`n"
    Set-Fixture $patch $oldSource
    $tool = Join-Path $root 'tools\playwright-mcp'
    $profile = Join-Path $root 'browser-profiles\playwright'
    $artifacts = Join-Path $root 'artifacts\playwright'
    $oldNode = Join-Path $root 'stale\primary-runtime\dependencies\node\bin\node.exe'
    $config = [ordered]@{
        serverName = 'playwright'; transport = 'stdio'; command = $oldNode
        args = @((Join-Path $tool 'node_modules\@playwright\mcp\cli.js'), '--browser', 'chrome', '--executable-path', (Join-Path $root 'stale\chrome.exe'), '--headless',
            '--user-data-dir', $profile, '--output-dir', $artifacts, '--output-max-size', '104857600', '--codegen', 'none', '--console-level', 'warning')
        cwd = $tool; startupTimeoutMs = 30000; toolCallTimeoutMs = 90000; closeTimeoutMs = 10000
    }
    $missing = Inspect
    Set-Fixture $upper $settings
    Assert-Equal (Invoke-DesktopPatch @localArgs -Action AddPlaywright -PlaywrightConfig $config -ExpectedRevision $missing.revision) 'changed' 'Concurrent home override'
    [IO.File]::Delete($upper)
    Assert-Equal (Invoke-DesktopPatch @localArgs -Action AddPlaywright -PlaywrightConfig $config -ExpectedRevision $missing.revision) 'updated' 'First patch'
    $owned = [IO.File]::ReadAllText($patch)
    Assert-Equal ($owned.StartsWith($oldSource.Replace("...`r`n", '')) -and $owned.EndsWith("...`r`n")) $true 'Unrelated content and end marker'
    Assert-Equal (Inspect).wrapped $true 'New rows store the hardened launcher'
    # Strip only the three new prefix args: reconstruct the released legacy shape with its original YAML spacing.
    $owned = [regex]::Replace($owned, '(?m)^([ ]*)- -e\r?\n\1- for \(const key of Object\.keys\(process\.env\)\).*\r?\n\1- --\r?\n', '')
    Set-Fixture $patch $owned
    $seen = Inspect
    Assert-Equal $seen.state 'managed' 'Legacy signature'
    Assert-Equal $seen.wrapped $false 'Legacy rows are upgraded in place'
    $config.command = (Get-OfficeRuntime $DesktopInstallDir $root | Select-Object -First 1).Node
    $config.args[4] = Find-OfficeBrowser chrome
    Set-Fixture $patch ($owned + '# edited after check')
    Assert-Equal (Invoke-DesktopPatch @localArgs -Action RepairPlaywright -PlaywrightConfig $config -ExpectedRevision $seen.revision) 'changed' 'Concurrent patch edit'
    Set-Fixture $patch $owned
    Assert-Equal (Invoke-DesktopPatch @localArgs -Action RepairPlaywright -PlaywrightConfig $config -ExpectedRevision $seen.revision) 'updated' 'Repair runtime and browser path'
    $fixed = Inspect
    Assert-Equal $fixed.config.command $config.command 'New runtime'
    Assert-Equal $fixed.config.args[4] $config.args[4] 'New executable'
    Assert-Equal $fixed.config.args[7] $profile 'Browser data path retained'
    $stable = [IO.File]::ReadAllText($patch)
    Assert-Equal (Invoke-DesktopPatch @localArgs -Action RepairPlaywright -PlaywrightConfig $config -ExpectedRevision $fixed.revision) 'unchanged' 'No-op repair'
    Assert-Equal ([IO.File]::ReadAllText($patch)) $stable 'No-op is byte stable'
    Set-Fixture $patch ($stable.Replace('toolCallTimeoutMs: 90000', 'toolCallTimeoutMs: 120000'))
    Assert-Equal (Inspect).state 'custom' 'Custom values do not imply ownership'
    Assert-Equal (Invoke-DesktopPatch @localArgs -Action AddPlaywright -PlaywrightConfig $config) 'present' 'No duplicate custom row'
    Write-Host 'PASS: home precedence, CAS, safe path repair, custom preservation and byte-stable repeat.'

    Set-Fixture $patch $stable
    Assert-Throws { Invoke-OfficePlaywrightSetup } 'tools\\playwright-mcp'
    Assert-Equal (Test-Path $tool) $false 'Managed row with absent unowned dependency not reconstructed'
    [void][IO.Directory]::CreateDirectory($tool)
    Set-Fixture (Join-Path $tool 'package.json') '{"name":"other-project"}'
    Assert-Throws { Invoke-OfficePlaywrightSetup } 'tools\\playwright-mcp'
    Assert-Equal ([IO.File]::ReadAllText((Join-Path $tool 'package.json'))) '{"name":"other-project"}' 'User manifest retained'
    [IO.File]::Delete((Join-Path $tool 'package.json'))
    [IO.Directory]::Delete($tool)
    Set-Fixture $patch '[]'
    [void][IO.Directory]::CreateDirectory($tool)
    Assert-Throws { Invoke-OfficePlaywrightSetup } 'tools\\playwright-mcp'
    Assert-Equal @((Get-ChildItem -LiteralPath $tool -Force)).Count 0 'Empty target stays unowned'
    [IO.Directory]::Delete($tool)
    $stage = "$tool.dsh-stage"
    [void][IO.Directory]::CreateDirectory($stage)
    Assert-Throws { Invoke-OfficePlaywrightSetup } 'playwright-mcp\.dsh-stage'
    Assert-Equal (Test-Path $tool) $false 'Unknown stage does not publish target'
    Assert-Equal @((Get-ChildItem -LiteralPath $stage -Force)).Count 0 'Empty stage stays unowned'
    [IO.Directory]::Delete($stage)
    Write-Host 'PASS: existing or empty unknown target and stage are untouched.'

    if ($LiveBrowsers) {
        Set-Fixture $patch "# stock`r`n[]`r`n"
        New-OfficePackageStage $stage
        Assert-Equal (Get-OfficePackageState $stage) 'owned-incomplete' 'Early installation checkpoint'
        Assert-Equal (Test-Path $tool) $false 'Early interruption leaves target free'
        $cdpBefore = $env:PLAYWRIGHT_MCP_CDP_ENDPOINT
        $portBefore = $env:PLAYWRIGHT_MCP_PORT
        $env:PLAYWRIGHT_MCP_CDP_ENDPOINT = 'not-a-real-endpoint'
        $env:PLAYWRIGHT_MCP_PORT = 'not-a-port'
        try { Invoke-OfficePlaywrightSetup } finally {
            Assert-Equal $env:PLAYWRIGHT_MCP_CDP_ENDPOINT 'not-a-real-endpoint' 'Parent CDP variable preserved'
            Assert-Equal $env:PLAYWRIGHT_MCP_PORT 'not-a-port' 'Parent port variable preserved'
            $env:PLAYWRIGHT_MCP_CDP_ENDPOINT = $cdpBefore
            $env:PLAYWRIGHT_MCP_PORT = $portBefore
        }
        Assert-Equal (Test-Path $stage) $false 'Successful stage was atomically promoted'
        Assert-Equal (Get-OfficePackageState $tool) 'owned-ready' 'Fresh install'
        Assert-Equal (Inspect).state 'managed' 'Fresh publication after actual smoke test'
        Assert-Equal (Test-Path $profile) $false 'No persistent browser data created by setup'
        $firstRun = [IO.File]::ReadAllText($patch)
        $initialTime = [IO.File]::GetLastWriteTimeUtc($patch)
        $Check = $true
        Invoke-OfficePlaywrightSetup
        $Check = $false
        Invoke-OfficePlaywrightSetup
        Assert-Equal ([IO.File]::GetLastWriteTimeUtc($patch)) $initialTime 'Healthy rerun not written'
        Assert-Equal ([IO.File]::ReadAllText($patch)) $firstRun 'Healthy rerun unchanged'
        $testEdge = @{ command = $config.command; cwd = $config.cwd; args = $config.args.Clone() }
        $testEdge.args[2] = 'msedge'
        $testEdge.args[4] = Find-OfficeBrowser msedge
        if (-not $testEdge.args[4]) { throw 'Microsoft Edge is required for -LiveBrowsers.' }
        $testEdge.args[7] = Join-Path $root 'edge-test-profile'
        $testEdge.args[9] = Join-Path $root 'edge-test-artifacts'
        Assert-Equal (Invoke-DesktopPatch -DesktopRoot $DesktopInstallDir -Action ProbePlaywright -PlaywrightConfig $testEdge) 'verified' 'Real Edge headless + tools/list + local page'
        $testEdge.args[4] = Join-Path $root 'not-a-browser.exe'
        Assert-Throws { Invoke-DesktopPatch -DesktopRoot $DesktopInstallDir -Action ProbePlaywright -PlaywrightConfig $testEdge } 'headless browser navigation'
        Assert-Equal ([IO.File]::ReadAllText($patch)) $firstRun 'Failed probe does not change patch'
        # Simulate interruption after the manifest and lock were written, before the next install linked anything.
        $lock = Join-Path $tool 'pnpm-lock.yaml'
        $lockBefore = [IO.File]::ReadAllText($lock)
        $modules = (Resolve-Path -LiteralPath (Join-Path $tool 'node_modules')).Path
        if ($modules -cne (Join-Path $tool 'node_modules')) { throw 'Wrong fixture modules path' }
        [IO.Directory]::Move($modules, (Join-Path $root 'interrupted-modules'))
        Assert-Equal (Get-OfficePackageState $tool) 'owned-incomplete' 'Managed interrupted install detected'
        Invoke-OfficePlaywrightSetup
        Assert-Equal (Get-OfficePackageState $tool) 'owned-ready' 'Frozen lock install recovers managed links'
        Assert-Equal ([IO.File]::ReadAllText($lock)) $lockBefore 'Recovery respects lock bytes'
        Assert-Equal ([IO.File]::GetLastWriteTimeUtc($patch)) $initialTime 'Dependency recovery does not rewrite config'
        Write-Host 'PASS: actual managed install, headless Chrome and Edge, failed probe, idempotence, frozen-lock recovery, and ambient override isolation.'
    }
} finally {
    $env:DSH_HOME = $homeBefore
    $env:NPM_CONFIG_USERCONFIG = $npmBefore
    if ([IO.Directory]::Exists($root) -and (Split-Path -Leaf $root) -match '^dsh-office-playwright-test-[a-f0-9]{32}$') {
        [IO.Directory]::Delete($root, $true)
    }
}
