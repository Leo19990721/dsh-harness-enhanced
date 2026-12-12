#requires -Version 7.0
param(
  [string]$Executable = $env:DSH_NODE_EXECUTABLE,
  [string]$InstallDir = $env:DSH_INSTALL_DIR
)
$ErrorActionPreference = 'Stop'
$psi = [System.Diagnostics.ProcessStartInfo]::new($Executable)
$psi.WorkingDirectory = Split-Path -Parent $PSScriptRoot
$psi.UseShellExecute = $false
$psi.CreateNoWindow = $true
$psi.RedirectStandardOutput = $true
$psi.RedirectStandardError = $true
$psi.StandardOutputEncoding = [System.Text.Encoding]::UTF8
$psi.StandardErrorEncoding = [System.Text.Encoding]::UTF8
$psi.Environment['ELECTRON_RUN_AS_NODE'] = '1'
$psi.ArgumentList.Add((Join-Path $PSScriptRoot 'fixtures\installed-goal-policy.mjs'))
$psi.ArgumentList.Add($InstallDir)
$child = [System.Diagnostics.Process]::Start($psi)
$stdout = $child.StandardOutput.ReadToEndAsync()
$stderr = $child.StandardError.ReadToEndAsync()
if (!$child.WaitForExit(65000)) {
  $child.Kill($true)
  $child.WaitForExit()
  throw 'Isolated goal policy checks timed out.'
}
$stdout.GetAwaiter().GetResult()
$stderr.GetAwaiter().GetResult()
exit $child.ExitCode
