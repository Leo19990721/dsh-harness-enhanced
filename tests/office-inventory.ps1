#requires -Version 7.4
# Negative packaging checks. Invoke only on repository sources and a trusted extracted kit.
param([Parameter(Mandatory)][string]$Kit)
$ErrorActionPreference='Stop'
$repo=Split-Path -Parent $PSScriptRoot
$root=Join-Path ([IO.Path]::GetTempPath()) ('office-inventory-'+[guid]::NewGuid().ToString('N'))
$docs=Join-Path $root 'docs'
$file=Join-Path $docs 'office-capabilities.json'
$envBefore=$env:DSH_HOME
function Invoke-RestMethod { throw 'Unexpected network access' }
function Check-Refusal([string]$Case,[scriptblock]$Change) {
    $list=[IO.File]::ReadAllText("$Kit\office-capabilities.json")|ConvertFrom-Json
    & $Change $list
    [IO.File]::WriteAllText($file,($list|ConvertTo-Json -Depth 10))
    $rejected=$false
    try { & "$root\pack-office.ps1" -Packages "$Kit\bundles" -OutDir "$root\output" }
    catch { if ($_.Exception.Message -notmatch '办公|功能清单') { throw }; $rejected=$true }
    if (!$rejected -or (Test-Path -LiteralPath "$root\output")) {throw "Unexpected output: $Case"}
    Write-Host "PASS: pack refuses $Case before any download or output"
}
try {
    [void][IO.Directory]::CreateDirectory($docs)
    $env:DSH_HOME="$root\fixture"
    Copy-Item -LiteralPath "$repo\pack-office.ps1" -Destination $root
    Copy-Item -LiteralPath "$repo\docs\desktop-deploy-common.ps1","$repo\docs\install-plugins.ps1","$repo\docs\office-setup.md","$repo\docs\office-update.md" -Destination $docs
    Check-Refusal 'missing package' {param($c) $c.plugins=@($c.plugins|Select-Object -Skip 1)}
    Check-Refusal 'extra package' {param($c) $c.plugins+=@{name='unapproved';version='0.0.0';features=@('多余')}}
    Check-Refusal 'duplicate name' {param($c) $c.plugins[0]=$c.plugins[1]}
    Check-Refusal 'wrong version' {param($c) $c.plugins[0].version='999.0.0'}
    Check-Refusal 'blank feature' {param($c) $c.plugins[0].features=@(' ')}
    # The sealed installer cannot ignore changes to just the features or to both JSON files.
    Copy-Item -LiteralPath "$Kit\install-plugins.ps1","$Kit\office-manifest.json" -Destination $docs -Force
    $inventory=[IO.File]::ReadAllText("$Kit\office-manifest.json")|ConvertFrom-Json
    $inventory.capabilities.plugins[0].features=@('未核准功能')
    [IO.File]::WriteAllText($file,($inventory.capabilities|ConvertTo-Json -Depth 10))
    foreach ($changeLock in $false,$true) {
        if ($changeLock) { [IO.File]::WriteAllText("$docs\office-manifest.json",($inventory|ConvertTo-Json -Depth 10)) }
        $rejected=$false
        try { & "$docs\install-plugins.ps1" -PlanOnline }
        catch { if ($_.Exception.Message -notmatch '办公包.*清单') { throw }; $rejected=$true }
        if (!$rejected -or (Test-Path $env:DSH_HOME)) {throw 'Tampered capability metadata accepted'}
    }
    Write-Host 'PASS: installer rejects changed capabilities and replaced inventory before touching any profile'
} finally {
    $env:DSH_HOME=$envBefore
    if ((Resolve-Path $root).Path -cne $root -or (Split-Path $root -Leaf) -cnotmatch '^office-inventory-[a-f0-9]{32}$' -or
        (Get-Item $root).LinkType -or (Get-ChildItem -LiteralPath $root -Recurse -Force -Attributes ReparsePoint)) {throw 'Unexpected inventory fixture'}
    [IO.Directory]::Delete($root,$true)
}
