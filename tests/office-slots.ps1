#requires -Version 5.1
# Synthetic registrations only. No access to browser, accounts, market or live profile.
param([Parameter(Mandatory)][string]$Kit)
$ErrorActionPreference='Stop'
$catalog=[IO.File]::ReadAllText("$Kit\office-capabilities.json")|ConvertFrom-Json
$required=@($catalog.plugins|ForEach-Object { if ($_.slots) { $_.slots } })
$first=$required|Where-Object { !$_.conditional } | Select-Object -First 1
if (!$first) {throw 'No default client registrations to check'}
$tmp=Join-Path ([IO.Path]::GetTempPath()) ('office-slots-'+[guid]::NewGuid().ToString('N')+'.json')
$cli="$env:SystemRoot\System32\WindowsPowerShell\v1.0\powershell.exe"
$sample=@{machine=$env:COMPUTERNAME;capturedAt=[datetime]::UtcNow.ToString('o');slots=@()}
function Read-Checks([int]$Code,[switch]$WithoutFile) {
    $params=@()
    if (!$WithoutFile) {
        [IO.File]::WriteAllText($tmp,($sample|ConvertTo-Json -Depth 10 -Compress))
        $params=@('-Snapshot',$tmp)
    }
    $raw=& $cli -NoProfile -NonInteractive -File "$Kit\check-office-slots.ps1" @params
    if ($LASTEXITCODE -ne $Code) {throw "Expected slot status $Code, actual $LASTEXITCODE"}
    $audit=$raw|ConvertFrom-Json
    if ($audit.scope -cne 'slot-registration' -or $audit.functional -cne 'not-tested' -or $audit.checks.Count -ne $required.Count -or
        (($Code -eq 0) -ne ($audit.issues.Count -eq 0))) {throw 'Incorrect client audit result'}
    return $audit.checks
}
try {
    if (Test-Path $tmp) {throw 'Unexpected fixture path'}
    $pending=Read-Checks 0 -WithoutFile
    if (@($pending|Where-Object state -notin 'not-tested','conditional').Count) {throw 'Missing samples misclassified'}
    foreach ($group in $required|Group-Object name) {
        $sample.slots += @{name=$group.Name; occupants=@($group.Group|ForEach-Object {
            if ($_.name -ceq 'conversation.session.panel.section.actions') { @{key=$_.id;active=$true} }
            elseif ($_.registrant) { @{id=$_.id;active=$true;registrant=$_.registrant}; @{id=$_.id;active=$false;registrant='native'} }
            else { @{id=$_.id;active=$true} }
        })}
    }
    $matched=Read-Checks 0
    if (@($matched|Where-Object state -ne 'active').Count) {throw 'Active registration not detected'}
    $market=($sample.slots|Where-Object name -ceq 'sidebar.panellist').occupants|Where-Object registrant -ceq 'dsh-market'
    $market.registrant='unrelated'
    if (((Read-Checks 2)|Where-Object id -ceq 'plugins').state -cne 'missing') { throw 'Market impostor accepted' }
    $market.registrant='dsh-market'
    $native=($sample.slots|Where-Object name -ceq 'sidebar.panellist').occupants|Where-Object registrant -ceq 'native'
    $native.active=$true
    if (((Read-Checks 2)|Where-Object id -ceq 'plugins').state -cne 'duplicate') { throw 'Two active market entries accepted' }
    $native.active=$false
    $optional=$required|Where-Object conditional|Select-Object -First 1
    $optionalSlot=$sample.slots|Where-Object name -ceq $optional.name
    $optionalSlot.occupants=@($optionalSlot.occupants|Where-Object id -cne $optional.id)
    if (((Read-Checks 0)|Where-Object id -ceq $optional.id).state -cne 'conditional') {throw 'Conditional slot misclassified'}
    $sample.desktopOwner=$true
    if (((Read-Checks 2)|Where-Object id -ceq 'harness-enhanced.failed-message').state -cne 'missing') {throw 'Missing Desktop owner recovery registration accepted'}
    $sample.desktopOwner=$false
    $slot=$sample.slots|Where-Object name -ceq $first.name
    $sample.slots=@($slot)
    $partial=Read-Checks 0
    if (@($partial|Where-Object { $_.name -cne $first.name -and $_.state -notin 'not-tested','conditional' }).Count) {throw 'Partial observation misclassified'}
    $others=@($slot.occupants|Where-Object id -cne $first.id)
    foreach ($case in 'missing','inactive','duplicate') {
        $slot.occupants=$others
        if ($case -eq 'inactive') { $slot.occupants+=@{id=$first.id;active=$false} }
        if ($case -eq 'duplicate') { $slot.occupants+=@(@{id=$first.id;active=$true},@{id=$first.id;active=$true}) }
        $checks=Read-Checks 2
        if (($checks|Where-Object { $_.name -ceq $first.name -and $_.id -ceq $first.id }).state -cne $case) {throw "Missed slot discrepancy: $case"}
    }
    Write-Host "PASS: $($required.Count) client registrations; unobserved, partial, active, missing, inactive and duplicate distinguished"
} finally {
    $target=Get-Item -LiteralPath $tmp -ErrorAction SilentlyContinue
    if ($target -and $target.FullName -ceq $tmp -and $target.Name -cmatch '^office-slots-[a-f0-9]{32}\.json$' -and !($target.Attributes -band [IO.FileAttributes]::ReparsePoint)) { [IO.File]::Delete($tmp) }
}
