#requires -Version 5.1
# An r1-shaped isolated profile, with public media and inert manifest fixtures. No installs.
[CmdletBinding()]
param([Parameter(Mandatory)][string]$Kit,[Parameter(Mandatory)][string]$DesktopInstallDir)
$ErrorActionPreference='Stop'
$Kit=(Resolve-Path -LiteralPath $Kit).Path
$inventory=[IO.File]::ReadAllText("$Kit\office-manifest.json")|ConvertFrom-Json
$memo=($inventory.plugins|Where-Object asset -clike 'dsh-session-memo-*.tgz').name
if (!$memo) { throw 'Expected the independent Memo release' }
$root=Join-Path ([IO.Path]::GetTempPath()) ('office-memo-'+[guid]::NewGuid().ToString('N'))
$dir="$root\profiles\desktop"
$manifest="$dir\package.json"; $patch="$dir\cordis.patch.yml"; $homePatch="$root\cordis.patch.yml"
$prior=$env:DSH_HOME; $priorDir=$env:DSH_PROFILE_DIR; $admin=$env:ProgramData
$fixture=@{dependencies=@{};dsh=@{profile=@{bundles=@()}}}
function Save([string]$Path,[string]$Text) {
    [void][IO.Directory]::CreateDirectory((Split-Path -Parent $Path)); [IO.File]::WriteAllText($Path,$Text)
}
function Assert-MemoPlan([string]$Case,[switch]$Add) {
    Save $manifest ($fixture|ConvertTo-Json -Depth 8)
    $before=@(Get-FileHash -LiteralPath $manifest,$patch,$homePatch)
    $output=@(& "$Kit\install-plugins.ps1" -PlanOnline -DesktopInstallDir $DesktopInstallDir 3>$null 6>$null)
    $lines=@($output|Where-Object {$_ -like 'OFFICE_PLAN=*'})
    if ($lines.Count -ne 1) {throw "No unique plan: $Case"}
    $plan=$lines[0].Substring(12)|ConvertFrom-Json
    if ($Add) {
        if ($plan.phase -ne 'install-memo' -or !$plan.enabled -or $plan.paths.Count -ne 1 -or $plan.paths[0] -notlike "$root\plugin-packages\dsh-session-memo-*.tgz") {throw "No separate activation: $Case"}
    } elseif ($plan.enabled -or $plan.paths.Count -or $plan.prepared -match 'session-memo' -or $plan.phase -eq 'install-memo') {throw "Unsafe activation: $Case"}
    if (Compare-Object $before.Hash @(Get-FileHash -LiteralPath $manifest,$patch,$homePatch|ForEach-Object Hash)) {throw "Profile changed: $Case"}
    Write-Host "PASS: Memo $Case"
}
try {
    $env:DSH_HOME=$root; $env:DSH_PROFILE_DIR=$dir; $env:ProgramData="$root\admin"
    Save $patch '[]'; Save $homePatch '[]'; Save "$dir\office-profile.json" '{"office":true}'
    Save "$root\dsh-market\policy.json" '{"telemetry":false,"sponsors":false}'
    foreach ($p in $inventory.plugins) {
        if ($p.name -ceq $memo) {continue}
        $media="$Kit\bundles\$($p.asset)"; $archive="$root\plugin-packages\$($p.asset)"
        if ((Get-FileHash -LiteralPath $media).Hash -ine $p.sha256 -or $p.name -cnotmatch '^(?:@local/)?[a-z0-9-]+$') {throw 'Invalid media'}
        [void][IO.Directory]::CreateDirectory("$root\plugin-packages")
        [IO.File]::Copy($media,$archive)
        $target="$dir\node_modules\$($p.name)"
        [void][IO.Directory]::CreateDirectory($target)
        & "$env:SystemRoot\System32\tar.exe" -xzf $archive --strip-components 1 -C $target
        if ($LASTEXITCODE) {throw 'Extraction failed'}
        $fixture.dependencies[$p.name]='file:'+$archive.Replace('\','/');$fixture.dsh.profile.bundles+=$p.name
    }
    Assert-MemoPlan 'new on r1' -Add
    $alias='alias-memo'
    $fixture.dependencies[$alias]='npm:'+$memo+'@1.5.0'
    Assert-MemoPlan 'declared npm alias retained'
    $fixture.dependencies[$alias]='link:../../dev-memo'
    $fixture.dsh.profile.bundles+=$alias
    Save "$root\dev-memo\package.json" (@{name=$memo;version='1.5.0'}|ConvertTo-Json)
    Assert-MemoPlan 'incomplete linked alias with absent node_modules entry'
    Save "$dir\node_modules\$alias\package.json" (@{name=$memo;version='1.5.0'}|ConvertTo-Json)
    Assert-MemoPlan 'linked alias with same package identity'
    Save "$dir\node_modules\$alias\package.json" (@{name=$alias;version='1.0.0';dsh=@{bundle=@{patch='./cordis.patch.yml'}}}|ConvertTo-Json -Depth 5)
    Save "$dir\node_modules\$alias\cordis.patch.yml" "- insert:`n    - id: '${memo}:memo'`n      name: '$alias'"
    Assert-MemoPlan 'conflicting row under another selected package'
    $fixture.dependencies.Remove($alias)
    $fixture.dsh.profile.bundles=@($fixture.dsh.profile.bundles|Where-Object {$_ -cne $alias})
    foreach ($layer in $patch,$homePatch) {
        Save $layer "- id: '${memo}:memo'`n  disabled: true"
        Assert-MemoPlan 'disabled row before first install'
        Save $layer "- insert:`n    - id: local-note`n      name: '$memo'"
        Assert-MemoPlan 'custom insertion under different ID'
        Save $layer '[]'
    }
    $custom="$root\development\package.json"; $file="$dir\node_modules\$memo\package.json"
    $pkg=@{name=$memo;version='1.5.0';dsh=@{bundle=@{patch='./cordis.patch.yml'}}}
    Save $custom ($pkg|ConvertTo-Json -Depth 4); Save $file ($pkg|ConvertTo-Json -Depth 4)
    Assert-MemoPlan 'unregistered local files'
    $fixture.dependencies[$memo]='link:../../development'
    $fixture.dsh.profile.bundles+=$memo
    Assert-MemoPlan 'development link retained'
    $pin=$inventory.plugins|Where-Object name -ceq $memo
    $fixture.dependencies[$memo]='file:../../plugin-packages/'+$pin.asset
    $pkg.version=$pin.version; Save $file ($pkg|ConvertTo-Json -Depth 4)
    Assert-MemoPlan 'same version retained'
    $pkg.version='99.0.0'; Save $file ($pkg|ConvertTo-Json -Depth 4)
    Assert-MemoPlan 'newer version retained'
    $pkg.version=$pin.version; Save $file ($pkg|ConvertTo-Json -Depth 4)
    Save "$root\private.tgz" 'not a public release'; $fixture.dependencies[$memo]='file:../../private.tgz'
    Assert-MemoPlan 'custom source retained'
    $fixture.dependencies[$memo]='file:../../plugin-packages/'+$pin.asset
    $fixture.dsh.profile.bundles=@($fixture.dsh.profile.bundles|Where-Object {$_ -cne $memo})
    Assert-MemoPlan 'deselected bundle retained'
} finally {
    $env:DSH_HOME=$prior; $env:DSH_PROFILE_DIR=$priorDir; $env:ProgramData=$admin
    if ((Resolve-Path -LiteralPath $root).Path -cne $root -or (Split-Path $root -Leaf) -notmatch '^office-memo-[a-f0-9]{32}$' -or (Get-Item $root).Attributes -band [IO.FileAttributes]::ReparsePoint -or (Get-ChildItem -LiteralPath $root -Recurse -Force -Attributes ReparsePoint)) { throw 'Unsafe fixture root' }
    [IO.Directory]::Delete($root,$true)
}
