#requires -Version 7.0
param(
  [string]$Executable = $env:DSH_NODE_EXECUTABLE,
  [string]$InstallDir = $env:DSH_INSTALL_DIR
)
$ErrorActionPreference = 'Stop'
$root = Join-Path ([IO.Path]::GetTempPath()) ('dsh-routes-' + [guid]::NewGuid().ToString('N'))
$null = New-Item -ItemType Directory -Path $root
try {
  $psi = [Diagnostics.ProcessStartInfo]::new($Executable)
  $psi.WorkingDirectory = $root
  $psi.UseShellExecute = $false
  $psi.CreateNoWindow = $true
  $psi.RedirectStandardOutput = $psi.RedirectStandardError = $true
  $psi.StandardOutputEncoding = $psi.StandardErrorEncoding = [Text.Encoding]::UTF8
  $psi.Environment.Clear()
  foreach ($key in 'SystemRoot','SystemDrive','WINDIR','PATH','ComSpec') {
    $psi.Environment[$key] = [Environment]::GetEnvironmentVariable($key)
  }
  foreach ($key in 'HOME','USERPROFILE','TMP','TEMP','LOCALAPPDATA','APPDATA','DSH_PROFILE_DIR','DSH_HOME') {
    $psi.Environment[$key] = $root
  }
  $psi.Environment['ELECTRON_RUN_AS_NODE'] = '1'
  $psi.ArgumentList.Add((Join-Path $PSScriptRoot 'fixtures\installed-routes.mjs'))
  $psi.ArgumentList.Add($InstallDir)
  $child = [Diagnostics.Process]::Start($psi)
  try {
    $stdout = $child.StandardOutput.ReadToEndAsync()
    $stderr = $child.StandardError.ReadToEndAsync()
    if (!$child.WaitForExit(65000)) {
      $child.Kill($true)
      $child.WaitForExit()
      throw 'Isolated child route checks timed out.'
    }
    $stdout.GetAwaiter().GetResult()
    $stderr.GetAwaiter().GetResult()
    $code = $child.ExitCode
  } finally { $child.Dispose() }
} finally {
  $item = Get-Item -LiteralPath $root -Force
  if ($item.FullName -ne $root -or $item.LinkType -or $item.Name -notmatch '^dsh-routes-[a-f0-9]{32}$') {
    throw 'Unexpected child route fixture directory'
  }
  Remove-Item -LiteralPath $item.FullName -Recurse -Force
}
exit $code
