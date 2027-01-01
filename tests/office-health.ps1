#requires -Version 5.1
# Invoke from Windows PowerShell with a verified extracted kit. No user profile or network.
[CmdletBinding()]
param([Parameter(Mandatory)][string]$Kit,[Parameter(Mandatory)][string]$DesktopInstallDir,[string]$PreviousKit)
$ErrorActionPreference='Stop'
$Kit=(Resolve-Path -LiteralPath $Kit).Path
$manifest=[IO.File]::ReadAllText("$Kit\office-manifest.json")|ConvertFrom-Json
$root=Join-Path ([IO.Path]::GetTempPath()) ('office-health-'+[guid]::NewGuid().ToString('N'))
$profileDir=Join-Path $root 'profiles\desktop'
$patch=Join-Path $profileDir 'cordis.patch.yml'
$userPatch=Join-Path $root 'cordis.patch.yml'
$rules=Join-Path $root 'AGENTS.md'
$oldHome=$env:DSH_HOME; $oldDir=$env:DSH_PROFILE_DIR
$oldProgramData=$env:ProgramData; $oldMarket=$env:DSH_MARKET_POLICY
$cli="$env:SystemRoot\System32\WindowsPowerShell\v1.0\powershell.exe"
function Assert-Audit([string]$Problem='') {
    $before=Get-FileHash -LiteralPath $patch,$userPatch,"$profileDir\package.json"
    $raw=& $cli -NoProfile -ExecutionPolicy Bypass -File "$Kit\check-office.ps1" -DesktopInstallDir $DesktopInstallDir -Json
    if ($LASTEXITCODE -ne 0 -or !$raw) {throw 'Audit failed'}
    $a=$raw|ConvertFrom-Json
    $static = if ($Problem) { 'review' } else { 'passed' }
    if ($a.static -ne $static -or $a.live -ne 'not-tested' -or $a.functional -ne 'not-tested' -or $a.liveIssues.Count -or
        @($a.observed | Where-Object state -ne 'not-tested').Count -or $a.checks.Count -ne $manifest.plugins.Count -or ($a.issues -join ',') -cne $Problem) {throw "Expected '$Problem', saw $raw"}
    $after=Get-FileHash -LiteralPath $patch,$userPatch,"$profileDir\package.json"
    if (Compare-Object $before.Hash $after.Hash) {throw 'Audit modified the profile'}
    if (!$Problem) {
        if ($a.bridge -ne 'disabled' -or @($a.checks|Where-Object {!$_.files.count -or $_.files.different}).Count) {throw 'Unexpected packaged contents'}
        Write-Host "PASS: $($a.checks.Count) package selections, $((($a.checks|ForEach-Object {$_.files.count})|Measure-Object -Sum).Sum) files, optional bridge disabled; live verification required"
    } else {Write-Host "PASS: $Problem"}
}
try {
    $env:DSH_HOME=$root; $env:DSH_PROFILE_DIR=$profileDir
    $env:ProgramData="$root\admin"; $env:DSH_MARKET_POLICY=$null
    [void][IO.Directory]::CreateDirectory($profileDir)
    [IO.File]::WriteAllText($patch,'[]'); [IO.File]::WriteAllText($userPatch,'[]')
    $names=@('@deepseek-ai/dsh-base','@deepseek-ai/dsh-web-app','@deepseek-ai/dsh-desktop-host')
    foreach($p in $manifest.plugins) {
        $archive=Join-Path "$Kit\bundles" $p.asset
        if ((Get-FileHash -LiteralPath $archive).Hash -ine $p.sha256 -or $p.name -cnotmatch '^(?:@(?:local|dsh-local)/)?[a-z0-9-]+$') {throw 'Invalid fixture'}
        $dest=Join-Path "$profileDir\node_modules" $p.name
        [void][IO.Directory]::CreateDirectory($dest)
        & "$env:SystemRoot\System32\tar.exe" -xzf $archive --strip-components 1 -C $dest
        if ($LASTEXITCODE) {throw 'Extraction failed'}
        $names+=$p.name
    }
    [IO.File]::WriteAllText("$profileDir\package.json",(@{dsh=@{profile=@{bundles=$names}}}|ConvertTo-Json -Depth 6))
    $policyScript="$Kit\set-office-policy.ps1"
    $marker="$profileDir\office-profile.json"; $market="$root\dsh-market\policy.json"
    Assert-Audit 'office-policy:missing,market-policy:missing'
    $initial=& $policyScript -DesktopInstallDir $DesktopInstallDir -Check
    if ($initial.office -ne 'missing' -or $initial.market -ne 'missing' -or (Test-Path $marker) -or (Test-Path $market)) {throw 'Unexpected policy mutation'}
    & $policyScript -DesktopInstallDir $DesktopInstallDir
    $written=@(Get-Item $marker,$market|ForEach-Object {$_.LastWriteTimeUtc.Ticks})
    & $policyScript -DesktopInstallDir $DesktopInstallDir
    if (Compare-Object $written @(Get-Item $marker,$market|ForEach-Object {$_.LastWriteTimeUtc.Ticks})) {throw 'Office policy not idempotent'}
    if ([IO.File]::ReadAllText($marker).Trim() -cne '{"office":true}') {throw 'Marker missing'}
    if ([IO.File]::ReadAllText($market).Trim() -cne '{"telemetry":false,"sponsors":false}') {throw 'Market policy missing'}
    $savedMarket=[IO.File]::ReadAllBytes($market)
    foreach ($custom in @('{}','{"allow":[],"telemetry":true}','invalid')) {
        [IO.File]::WriteAllText($market,$custom)
        & $policyScript -DesktopInstallDir $DesktopInstallDir -WarningAction SilentlyContinue
        if ([IO.File]::ReadAllText($market) -cne $custom) {throw 'User market policy overwritten'}
        Assert-Audit 'market-policy:custom'
    }
    [IO.File]::WriteAllBytes($market,$savedMarket)
    $env:DSH_MARKET_POLICY="$root\policy-elsewhere.json"; Assert-Audit 'market-policy:overridden'; $env:DSH_MARKET_POLICY=$null
    [IO.File]::WriteAllText($userPatch,"- id: dsh-market`n  config: {policy: 'D:\unit-policy.json'}")
    Assert-Audit 'market-policy:overridden'
    [IO.File]::WriteAllText($userPatch,'[]')
    $savedMarker=[IO.File]::ReadAllBytes($marker); [IO.File]::WriteAllText($marker,'{"office":false}')
    $refused=$false; try { & $policyScript -DesktopInstallDir $DesktopInstallDir } catch { $refused=$true }
    if (!$refused -or [IO.File]::ReadAllText($marker) -cne '{"office":false}') {throw 'Replaced unmanaged marker'}
    [IO.File]::WriteAllBytes($marker,$savedMarker)
    [IO.File]::WriteAllText("$root\dsh-windows-mcp.settings.json",'{"plugin":{"autoCheckUpdates":true,"defaultGrant":true}}')
    [IO.File]::WriteAllText($userPatch,"- id: llm-subscriptions-enhanced`n  config: {allowCodexCredits: true, pool: {enabled: true}, imageAccountPool: true, remoteQuotaPort: 47100}")
    $raw=& $cli -NoProfile -ExecutionPolicy Bypass -File "$Kit\check-office.ps1" -DesktopInstallDir $DesktopInstallDir -Json
    $exceptions=($raw|ConvertFrom-Json).policy.exceptions
    if ($LASTEXITCODE -or (Compare-Object $exceptions @('allowCodexCredits','pool.enabled','imageAccountPool','remoteQuotaPort','windows.autoCheckUpdates','windows.defaultGrant'))) {throw 'Unreported opt-ins'}
    [IO.File]::WriteAllText($userPatch,"- id: llm-subscriptions-enhanced`n  config: {pool: {autoAccounts: true}, codexTaste: {enabled: true}}")
    $raw=& $cli -NoProfile -ExecutionPolicy Bypass -File "$Kit\check-office.ps1" -DesktopInstallDir $DesktopInstallDir -Json
    if ($LASTEXITCODE -or (Compare-Object ($raw|ConvertFrom-Json).policy.exceptions @('pool.custom','codexTaste.enabled','windows.autoCheckUpdates','windows.defaultGrant'))) {throw 'Indirect opt-in not identified'}
    [IO.File]::WriteAllText($userPatch,'[]')
    Write-Host 'PASS: consent flags reported, personal and inherited policies preserved'
    Assert-Audit
    $memo=($manifest.capabilities.plugins | Where-Object { $_.entries -match ':memo$' }).name
    $memoId="${memo}:memo"
    $snapshot="$root\snapshot.json"
    function Read-Snapshot([switch]$Rejected) {
        [IO.File]::WriteAllText($snapshot,($live | ConvertTo-Json -Depth 8))
        if ($Rejected) {
            $blocked=$false
            try { $null=& "$Kit\check-office.ps1" -DesktopInstallDir $DesktopInstallDir -Json -LiveSnapshot $snapshot }
            catch { $blocked=$_.Exception.Message.Contains('10 分钟') }
            if (!$blocked) {throw 'Accepted stale/foreign snapshot'}
            return
        }
        $data=& $cli -NoProfile -NonInteractive -File "$Kit\check-office.ps1" -DesktopInstallDir $DesktopInstallDir -Json -LiveSnapshot $snapshot
        if ($LASTEXITCODE) { throw 'Unexpected snapshot error' }
        $result=$data|ConvertFrom-Json
        if ($result.static -ne 'passed' -or $result.live -ne 'snapshot-only' -or $result.functional -ne 'not-tested') { throw 'Misleading live result' }
        return $result
    }
    $fresh=& "$Kit\check-office.ps1" -DesktopInstallDir $DesktopInstallDir -Json | ConvertFrom-Json
    $live=@{machine=$env:COMPUTERNAME; capturedAt=[datetime]::UtcNow.ToString('o'); tools=@(); entries=@()}
    foreach ($check in $fresh.checks) {
        $live.tools += $check.tools
        foreach ($id in $check.entries) {
            $mod=($check.rows|Where-Object id -ceq $id).moduleName
            if (!$mod) {throw "Missing module: $id"}
            $phase='active'
            if ($id -ceq 'dsh-market') { $phase=$null }
            $live.entries += @{patchId=$id;moduleName=$mod;enabled=$true;fiberPhase=$phase}
        }
    }
    $a=Read-Snapshot
    if ($a.liveIssues.Count -or @($a.observed|Where-Object state -eq 'pending').Count -ne 1 -or
        ($a.observed|Where-Object entry -eq 'dsh-market').state -ne 'pending') {throw 'Market null phase misclassified'}
    $live.entries=@($live.entries|Where-Object patchId -cne $memoId)
    ($live.entries|Where-Object patchId -ceq 'goal-awareness').moduleName='other-module'
    ($live.entries|Where-Object patchId -ceq 'harness-compaction').moduleName=$null
    $live.tools=@($live.tools|Where-Object {$_ -cnotin 'goal_checkpoint','tool_search'})
    $a=Read-Snapshot
    if ("${memo}:${memoId}:missing" -cnotin $a.liveIssues -or '@local/dsh-harness-enhanced:goal-awareness:wrong-module' -cnotin $a.liveIssues -or
        '@local/dsh-harness-enhanced:goal_checkpoint:missing-tool' -cnotin $a.liveIssues -or ($a.observed|Where-Object entry -eq 'harness-compaction').state -ne 'pending' -or
        ($a.observed|Where-Object tool -eq 'tool_search').state -ne 'pending' -or 'dsh-toolbox-ui:tool_search:missing-tool' -cin $a.liveIssues) { throw 'Missed a runtime discrepancy' }
    $live.machine='another-host'; Read-Snapshot -Rejected
    $live.machine=$env:COMPUTERNAME; $live.capturedAt=[datetime]::UtcNow.AddHours(-1).ToString('o'); Read-Snapshot -Rejected
    Write-Host 'PASS: stale and foreign snapshots rejected, absent entries/tools, mismatched modules and unresolved client phase distinguished'
    $memoPatch="$profileDir\node_modules\$memo\cordis.patch.yml"
    $savedMemo=[IO.File]::ReadAllBytes($memoPatch)
    [IO.File]::WriteAllText($memoPatch,'[]')
    Assert-Audit "${memo}:file-drift,${memo}:check-entries,${memo}:${memoId}:missing-entry"
    [IO.File]::WriteAllBytes($memoPatch,$savedMemo)
    [IO.File]::WriteAllText($userPatch,"- id: '$memoId'`n  disabled: true")
    Assert-Audit "${memo}:${memoId}:disabled"
    [IO.File]::WriteAllText($userPatch,'[]')
    [IO.File]::WriteAllText($patch,"- id: harness-enhanced`n  disabled: true")
    Assert-Audit '@local/dsh-harness-enhanced:harness-enhanced:disabled'
    [IO.File]::WriteAllText($patch,'[]')
    [IO.File]::WriteAllText($userPatch,"- id: llm-subscriptions-enhanced`n  disabled: true")
    Assert-Audit 'dsh-subscriptions-enhanced:llm-subscriptions-enhanced:disabled'
    [IO.File]::WriteAllText($userPatch,'[]')
    $client=Join-Path $profileDir 'node_modules\@local\dsh-harness-enhanced\client.js'
    $bytes=[IO.File]::ReadAllBytes($client)
    if ((Resolve-Path -LiteralPath $client).Path -cne $client -or !$client.StartsWith("$root\profiles\desktop\node_modules\")) {throw 'Unsafe fixture'}
    [IO.File]::Delete($client)
    Assert-Audit '@local/dsh-harness-enhanced:file-drift'
    $bytes[0]=$bytes[0] -bxor 1; [IO.File]::WriteAllBytes($client,$bytes)
    Assert-Audit '@local/dsh-harness-enhanced:file-drift'
    . "$Kit\desktop-deploy-common.ps1"
    foreach($id in 'harness-enhanced-preset-overlay','harness-compaction') {
        [IO.File]::WriteAllText($userPatch,"- id: $id`n  disabled: true")
        if ((Invoke-DesktopPatch -DesktopRoot $DesktopInstallDir -Path $patch -HomePatchPath $userPatch -Action CheckCompaction) -ne 'disabled') {throw 'Disabled overlay'}
        [IO.File]::WriteAllText($userPatch,"- id: $id`n  disabled: !!js 'throw new Error()'")
        if ((Invoke-DesktopPatch -DesktopRoot $DesktopInstallDir -Path $patch -HomePatchPath $userPatch -Action CheckCompaction) -ne 'custom') {throw 'Dynamic overlay'}
    }
    foreach ($layer in @($patch,$userPatch)) {
        [IO.File]::WriteAllText($patch,'[]'); [IO.File]::WriteAllText($userPatch,'[]')
        [IO.File]::WriteAllText($layer,"- id: preset-standard`n  config:`n    plugins:`n      - id: compaction`n        config:`n          - id: compaction-basic`n            name: '@local/dsh-harness-enhanced/compaction'`n")
        if ((Invoke-DesktopPatch -DesktopRoot $DesktopInstallDir -Path $patch -HomePatchPath $userPatch -Action CheckCompaction) -ne 'legacy-reference') {throw 'Legacy backend override'}
        [IO.File]::WriteAllText($layer,"- id: preset-standard`n  config:`n    backend: &old '@local/dsh-harness-enhanced/compaction'`n    plugins:`n      - id: compaction-basic`n        name: *old")
        if ((Invoke-DesktopPatch -DesktopRoot $DesktopInstallDir -Path $patch -HomePatchPath $userPatch -Action CheckCompaction) -ne 'legacy-reference') {throw 'Aliased legacy backend'}
    }
    Write-Host 'PASS: old and new compression controls protected, legacy backend references detected, dynamic config never evaluated'
    foreach($source in @("# Department`r`nOnly save in this project.","unaltered text`n",'<!-- dsh-office:begin invalid -->')) {
        [IO.File]::WriteAllText($rules,$source)
        if ($source.StartsWith('<!--')) {
            $refused=$false
            try { & "$Kit\update-office-rules.ps1"|Out-Null } catch { $refused=$_.Exception.Message.Contains('markers are ambiguous') }
            if (!$refused) { throw 'Damaged marker accepted' }
        } else {
            & $cli -NoProfile -ExecutionPolicy Bypass -File "$Kit\update-office-rules.ps1" | Out-Null
            if ($LASTEXITCODE -ne 2) {throw 'Expected an explicit preservation notice'}
        }
        if ([IO.File]::ReadAllText($rules) -cne $source -or @(Get-ChildItem -LiteralPath $root -Filter 'AGENTS.md.*.bak').Count) {throw 'Non-office rules not preserved'}
    }
    [IO.File]::WriteAllText($rules,'')
    & "$Kit\update-office-rules.ps1"|Out-Null
    if (![IO.File]::ReadAllText($rules).Contains('<!-- dsh-office:begin ')) {throw 'Blank profile not initialized'}
    Write-Host 'PASS: existing unrelated rules unchanged; empty file initialized'
    if ($PreviousKit) {
        $prior=[IO.File]::ReadAllText((Join-Path $PreviousKit 'office-AGENTS.md')).TrimEnd()
        [IO.File]::WriteAllText($rules,$prior+"`r`n`r`nLocal note")
        & "$Kit\update-office-rules.ps1"|Out-Null
        $updated=[IO.File]::ReadAllText($rules)
        if (!$updated.EndsWith('Local note') -or !$updated.Replace("`r`n","`n").Contains([IO.File]::ReadAllText("$Kit\office-AGENTS.md").TrimEnd().Replace("`r`n","`n"))) {throw 'Rules migration'}
        & "$Kit\update-office-rules.ps1"|Out-Null
        if ([IO.File]::ReadAllText($rules) -cne $updated) {throw 'Rules rewritten'}
        $custom=$updated.Replace('# ', '# Custom '); [IO.File]::WriteAllText($rules,$custom)
        $refused=$false; try { & "$Kit\update-office-rules.ps1"|Out-Null } catch { $refused=$true }
        if (!$refused -or [IO.File]::ReadAllText($rules) -cne $custom) {throw 'Custom rule not preserved'}
        Write-Host 'PASS: rule migration keeps user addition; repeat is idempotent; edited block preserved'
    }
} finally {
    $env:DSH_HOME=$oldHome; $env:DSH_PROFILE_DIR=$oldDir
    $env:ProgramData=$oldProgramData; $env:DSH_MARKET_POLICY=$oldMarket
    if ((Resolve-Path -LiteralPath $root).Path -cne $root -or (Split-Path $root -Leaf) -notmatch '^office-health-[a-f0-9]{32}$' -or (Get-Item $root).Attributes -band [IO.FileAttributes]::ReparsePoint -or (Get-ChildItem -LiteralPath $root -Recurse -Force -Attributes ReparsePoint)) {throw 'Unsafe cleanup'}
    [IO.Directory]::Delete($root,$true)
}
