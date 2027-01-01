#requires -Version 5.1
# The managed block is replaceable only if its contents still match its marker.
$ErrorActionPreference = 'Stop'
$utf8 = [Text.UTF8Encoding]::new($false, $true)
function Get-RuleDigest([string]$Text) {
    $sha = [Security.Cryptography.SHA256]::Create()
    try { return [BitConverter]::ToString($sha.ComputeHash($utf8.GetBytes($Text.Replace("`r`n", "`n")))).Replace('-', '').ToLowerInvariant() }
    finally { $sha.Dispose() }
}
. (Join-Path $PSScriptRoot 'desktop-deploy-common.ps1')
$root = Get-DshHome
if ([IO.File]::Exists((Join-Path $root 'plugin-sync\dsh-env-sync\skills-managed.json'))) { throw 'Synchronized profile; office rules not applied.' }
$file = Join-Path $root 'AGENTS.md'
if (-not [IO.Directory]::Exists($root)) { throw 'Open DSH first to create its home directory.' }
if (Test-Path -LiteralPath $file) {
    $item = Get-Item -LiteralPath $file -Force
    if ($item.PSIsContainer -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) { throw 'Unexpected AGENTS.md type; no change.' }
}
$template = [IO.File]::ReadAllText((Join-Path $PSScriptRoot 'office-AGENTS.md'), $utf8).Replace("`r`n", "`n").TrimEnd()
if (-not $template.StartsWith('# ') -or $template.Contains('<!-- dsh-office:')) { throw 'Invalid office template.' }
$exists = [IO.File]::Exists($file)
$before = if ($exists) { [IO.File]::ReadAllText($file, $utf8) } else { '' }
if ($before -match 'dsh-env-(sync|release)') { throw 'Existing synchronized rules need a scoped merge. No changes made.' }
$nl = if ($before.Contains("`r`n")) { "`r`n" } else { "`n" }
$begin = '<!-- dsh-office:begin '
$end = '<!-- dsh-office:end -->'
$block = $begin + (Get-RuleDigest $template) + ' -->' + $nl + $template.Replace("`n", $nl) + $nl + $end
if ($before.Contains('<!-- dsh-office:')) {
    $match = [regex]::Match($before, '(?ms)^<!-- dsh-office:begin ([a-f0-9]{64}) -->\r?\n(.*?)\r?\n<!-- dsh-office:end -->(?=\r?$)')
    if (-not $match.Success -or [regex]::Matches($before,'<!-- dsh-office:').Count -ne 2 -or (Get-RuleDigest $match.Groups[2].Value) -cne $match.Groups[1].Value) {
        throw 'Office block was edited or its markers are ambiguous. Preserve it and review the changes before updating.'
    }
    $after = $before.Remove($match.Index, $match.Length).Insert($match.Index, $block)
} else {
    # Migrate only an exact released prefix, not arbitrary edited office text.
    $legacy = $null
    foreach ($release in @(
        @{ Lines=21; Digest='4157a66db896becd394a7007cc7c478a604cd540ab2ffd204f15e013052b85e1' },
        @{ Lines=23; Digest='723202cd60087bdc14a43088a08568b425a641b0bed456bf966d1cab17ff0929' },
        @{ Lines=22; Digest='8363f304db9696dafd2dabb17d96848638ced5f5f9f1fc51b295e50c1329a46f' },
        @{ Lines=26; Digest='2a6bbb090fcb55bcda6658488b042d1c0a0f859e3e2216b09127004afe4713d4' },
        @{ Lines=27; Digest='909557fcade7f3ecc85802579f2c8ff7cbd8165fa2c38c75936ced47d9fb4741' },
        @{ Lines=28; Digest='8b61e87255bc129b24538c051ca275c7899feb51855d86aca7c73cc1bd8b744f' },
        @{ Lines=($template -split "`n").Count; Digest=(Get-RuleDigest $template) }
    )) {
        $prefix = [regex]::Match($before, ('\A(?:[^\r\n]*\r?\n){' + ($release.Lines - 1) + '}[^\r\n]*'))
        if ($prefix.Success -and (Get-RuleDigest $prefix.Value) -ceq $release.Digest) { $legacy = $prefix; break }
    }
    if ($legacy) {
        $after = $block + $before.Substring($legacy.Length)
    } elseif (-not [string]::IsNullOrWhiteSpace($before)) {
        Write-Warning '保留已有的非托管规则，未插入办公模板。需要时请本人确认后按段合并。'
        exit 2
    } else {
        $after = $block + $nl
    }
}
if ($after -ceq $before) { Write-Output 'Office rules already aligned.'; return }
$temp = $file + '.' + [guid]::NewGuid().ToString('N') + '.tmp'
try {
    [IO.File]::WriteAllText($temp, $after, $utf8)
    if ($exists) {
        if ([IO.File]::ReadAllText($file, $utf8) -cne $before) { throw 'AGENTS.md changed while preparing the update.' }
        $backup = $file + '.' + [DateTime]::UtcNow.ToString('yyyyMMddTHHmmssfffffffZ') + '.bak'
        [IO.File]::Replace($temp, $file, $backup)
        Write-Output "Previous file: $backup"
    } else { [IO.File]::Move($temp, $file) }
    Write-Output "Office rules updated: $file"
} finally {
    if ([IO.File]::Exists($temp) -and ([IO.Path]::GetDirectoryName($temp) -eq [IO.Path]::GetDirectoryName($file)) -and ([IO.Path]::GetFileName($temp) -match '^AGENTS\.md\.[a-f0-9]{32}\.tmp$')) { [IO.File]::Delete($temp) }
}
