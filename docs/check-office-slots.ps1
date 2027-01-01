#requires -Version 5.1
[CmdletBinding()]
param([string]$Snapshot,[switch]$Json)
$ErrorActionPreference = 'Stop'
$utf8 = [Text.UTF8Encoding]::new($false,$true)
[Console]::OutputEncoding = $utf8
function Load-Object([string]$File) {
    if (!$File -or $File -match '^[\\/]|^(?![a-z]:[\\/]).*:' -or $File.Substring([Math]::Min($File.Length,2)).Contains(':')) { throw 'Local path required' }
    if (![IO.Path]::IsPathRooted($File)) { $File = [IO.Path]::Combine($PWD.ProviderPath,$File) }
    $File = [IO.Path]::GetFullPath($File)
    if ($File -notmatch '^[a-z]:[\\/]' -or [IO.DriveInfo]::new($File.Substring(0,3)).DriveType -ne 'Fixed') { throw 'Local drive required' }
    $folder = [IO.DirectoryInfo]::new([IO.Path]::GetDirectoryName($File))
    while ($folder) {
        if ($folder.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Redirected input' }
        $folder = $folder.Parent
    }
    $item = Get-Item -LiteralPath $File -Force
    if ($item.PSIsContainer -or $item.Length -gt 4MB -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) { throw 'Invalid input' }
    return [IO.File]::ReadAllText($item.FullName,$utf8) | ConvertFrom-Json
}
try {
    $catalog = Load-Object (Join-Path $PSScriptRoot 'office-capabilities.json')
    $roots = [Collections.Generic.Dictionary[string,object]]::new([StringComparer]::Ordinal)
    $desktopOwner = $false
    if ($PSBoundParameters.ContainsKey('Snapshot')) {
        $data = Load-Object $Snapshot
        if ($data -is [array] -or $data.machine -isnot [string] -or $data.machine -ine [Environment]::MachineName -or $data.slots -isnot [array]) { throw 'Invalid machine or slots' }
        if ($data.PSObject.Properties['desktopOwner']) {
            if ($data.desktopOwner -isnot [bool]) { throw 'Invalid owner flag' }
            $desktopOwner = $data.desktopOwner
        }
        $at = if ($data.capturedAt -is [datetime]) { $data.capturedAt.ToUniversalTime() } else {
            if ($data.capturedAt -isnot [string] -or $data.capturedAt -cnotmatch '^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d{1,7})?Z$') { throw 'Invalid timestamp' }
            [DateTimeOffset]::Parse($data.capturedAt,[cultureinfo]::InvariantCulture).UtcDateTime
        }
        $age = ([datetime]::UtcNow - $at).TotalSeconds
        if ($age -gt 600 -or $age -lt -60) { throw 'Stale timestamp' }
        foreach ($root in $data.slots) {
            if ($root.name -isnot [string] -or !$root.name -or $root.occupants -isnot [array] -or $roots.ContainsKey($root.name)) { throw 'Invalid slot' }
            foreach ($row in $root.occupants) {
                if ($row.active -isnot [bool] -or ($row.id -isnot [string] -and $row.key -isnot [string])) { throw 'Invalid occupant' }
            }
            $roots.Add($root.name,$root)
        }
    }
    $issues = @()
    $checks = @(foreach ($plugin in $catalog.plugins) {
        foreach ($slot in $plugin.slots) {
            $state = 'not-tested'
            if ($roots.ContainsKey($slot.name)) {
                $all = @($roots[$slot.name].occupants | Where-Object { $_.id -ceq $slot.id -or $_.key -ceq $slot.id })
                $matchesHere = @($all | Where-Object { !$slot.registrant -or $_.registrant -ceq $slot.registrant })
                $active = @($all | Where-Object { $_.active -eq $true })
                if ($active.Count -eq 1 -and $slot.registrant -and $active[0].registrant -cne $slot.registrant) { $active = @() }
                $state = if ($active.Count -gt 1) { 'duplicate' } elseif ($active.Count -eq 1) { 'active' } elseif ($slot.conditional -and !$desktopOwner) { 'conditional' } elseif ($matchesHere.Count) { 'inactive' } else { 'missing' }
                if ($state -in 'duplicate','missing','inactive') { $issues += ($slot.name+':'+$slot.id+':'+$state) }
            }
            [ordered]@{name=$slot.name;id=$slot.id;feature=$slot.feature;state=$state}
        }
    })
    if (!$checks.Count) { throw 'Empty catalog' }
    [ordered]@{scope='slot-registration';functional='not-tested';checks=$checks;issues=$issues} | ConvertTo-Json -Depth 6 -Compress
    if ($issues.Count) { exit 2 }
} catch { [Console]::Error.WriteLine('Invalid catalog or snapshot. Use current local slot metadata only.'); exit 1 }
