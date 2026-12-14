# Desktop's main-window close action only hides to tray. Use the application's
# own Quit command so its task inspection, cancel button and shutdown all run.
param([Parameter(Mandatory)][int]$HostProcess, [switch]$Inspect, [switch]$ManagedQuit)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes
Add-Type @'
using System;
using System.Runtime.InteropServices;
public static class DshTray {
  [StructLayout(LayoutKind.Sequential)] struct Icon { public int size; public IntPtr window; public uint id; public Guid guid; }
  [StructLayout(LayoutKind.Sequential)] struct Rect { public int left,top,right,bottom; }
  [DllImport("user32.dll",CharSet=CharSet.Unicode)] static extern IntPtr FindWindowEx(IntPtr parent,IntPtr after,string name,string label);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr win,out int id);
  [DllImport("shell32.dll")] static extern int Shell_NotifyIconGetRect(ref Icon icon, out Rect rect);
  [DllImport("user32.dll")] static extern bool PostMessage(IntPtr win,uint msg,IntPtr w,IntPtr l);
  public static bool Open(int pid) { return FindTray(pid,true); }
  public static bool Present(int pid) { return FindTray(pid,false); }
  static bool FindTray(int pid, bool open) {
    IntPtr win=IntPtr.Zero; int owner;
    while ((win=FindWindowEx(IntPtr.Zero,win,"Electron_NotifyIconHostWindow",null))!=IntPtr.Zero) {
      GetWindowThreadProcessId(win,out owner);
      if(owner!=pid)continue;
      // Electron shell/browser/ui/win/notify_icon_host.cc: first icon = kBaseIconId + 1.
      Icon icon = new Icon { size=Marshal.SizeOf(typeof(Icon)), window=win,id=3 }; Rect rect;
      if (Shell_NotifyIconGetRect(ref icon,out rect)<0) return false;
      return !open || PostMessage(win,0x8001,(IntPtr)icon.id,(IntPtr)0x007b);
    }
    return false;
  }
  public static void Dismiss(IntPtr popup, int pid) {
    int owner; GetWindowThreadProcessId(popup, out owner);
    if (owner==pid) PostMessage(popup,0x001f,IntPtr.Zero,IntPtr.Zero);
  }
}
'@
function Test-DesktopCommandLine([string]$CommandLine, [string]$ExePath) {
    if ([string]::IsNullOrWhiteSpace($CommandLine) -or [string]::IsNullOrWhiteSpace($ExePath) -or $ExePath.IndexOf('"') -ge 0) {
        return $false
    }
    $trimmed = $CommandLine.Trim(' ')
    $quotedExe = '"' + $ExePath + '"'
    if ($trimmed.StartsWith('"', [StringComparison]::Ordinal)) {
        if (!$trimmed.StartsWith($quotedExe, [StringComparison]::OrdinalIgnoreCase)) { return $false }
        $rest = $trimmed.Substring($quotedExe.Length)
    } else {
        if (!$trimmed.StartsWith($ExePath, [StringComparison]::OrdinalIgnoreCase)) { return $false }
        $rest = $trimmed.Substring($ExePath.Length)
    }
    if ($rest.Length -eq 0) { return $true }
    if (!$rest.StartsWith(' ', [StringComparison]::Ordinal)) { return $false }
    $flag = $rest.TrimStart(' ')
    return $flag -ceq '--updated' -or $flag -ceq '"--updated"'
}
$node = Get-Process -Id $HostProcess
$info = Get-CimInstance Win32_Process -Filter "ProcessId = $HostProcess"
$desktop = Get-Process -Id $info.ParentProcessId
$main = Get-CimInstance Win32_Process -Filter "ProcessId = $($desktop.Id)"
$exe = $desktop.Path
if ($node.Path -ne $exe -or $desktop.ProcessName -ne 'DeepSeek Harness' -or !(Test-DesktopCommandLine $main.CommandLine $exe) -or
    $node.SessionId -ne $desktop.SessionId -or $node.StartTime -lt $desktop.StartTime -or
    $info.CommandLine -notlike '*\@deepseek-ai\dsh-desktop-host\lib\index.js*') { throw 'wrong Desktop process' }
$au = [Windows.Automation.AutomationElement]
$owned = [Windows.Automation.PropertyCondition]::new($au::ProcessIdProperty, [int]$desktop.Id)
$item = [Windows.Automation.PropertyCondition]::new($au::ControlTypeProperty, [Windows.Automation.ControlType]::MenuItem)
function Get-Windows { $au::RootElement.FindAll([Windows.Automation.TreeScope]::Children,$owned) }
$helper = Get-CimInstance Win32_Process -Filter "ProcessId = $PID"
if (!$Inspect) {
    $relay = Get-CimInstance Win32_Process -Filter "ProcessId = $($helper.ParentProcessId)"
    $script = Join-Path $PSScriptRoot 'desktop-restart-relay.cjs'
    if ($relay.ParentProcessId -ne $node.Id -or $relay.ExecutablePath -ne $exe -or
        !($relay.CommandLine -match ('(?:^|[ "])' + [regex]::Escape($script) + '"?' + $(if ($ManagedQuit) { ' "?--managed-quit"?' } else { '' }) + '$')) -or
        $env:ELECTRON_RUN_AS_NODE -or $node.SessionId -ne $helper.SessionId -or $node.SessionId -ne $relay.SessionId) {
        throw 'not the Desktop Host helper'
    }
}
# Both Windows PowerShell 5.1 and PS7 must read this package without a BOM.
$zh = '{"open":"\u6253\u5f00 DeepSeek Harness","exit":"\u9000\u51fa DeepSeek Harness"}' | ConvertFrom-Json
$en = @{open='Open DeepSeek Harness'; exit='Quit DeepSeek Harness'}
# Keep both original process handles across the entire quit handshake.
$null = $node.Handle
$null = $desktop.Handle
function Confirm-Idle([string]$phase) {
    if ($Inspect -or $node.HasExited -or $desktop.HasExited) { return $false }
    [Console]::Out.WriteLine($phase)
    $clock = [Diagnostics.Stopwatch]::StartNew()
    $answer = [Console]::ReadLine()
    return $clock.ElapsedMilliseconds -lt 5500 -and $answer -ceq 'go' -and !$node.HasExited -and !$desktop.HasExited
}
function Get-Invoke($element) {
    if ($element.Current.ProcessId -ne $desktop.Id -or !$element.Current.IsEnabled -or $element.Current.IsOffscreen) { throw 'command unavailable' }
    return $element.GetCurrentPattern([Windows.Automation.InvokePattern]::Pattern)
}
function Test-QuitCopy($title, $body, $yes, $no) {
    $zhCopy = '{"title":"\u9000\u51fa DeepSeek Harness\uff1f","yes":"\u9000\u51fa","no":"\u53d6\u6d88","details":["\u5f53\u524d\u6b63\u5728\u8fd0\u884c\u7684\u4efb\u52a1\u5c06\u4f1a\u4e2d\u65ad","\u5e94\u7528\u5173\u95ed\u671f\u95f4\uff0c\u5b9a\u65f6\u4efb\u52a1\u4e0d\u4f1a\u8fd0\u884c","\u5f53\u524d\u6b63\u5728\u8fd0\u884c\u7684\u4efb\u52a1\u5c06\u4f1a\u4e2d\u65ad\uff0c\u4e14\u5e94\u7528\u5173\u95ed\u671f\u95f4\uff0c\u5b9a\u65f6\u4efb\u52a1\u4e0d\u4f1a\u8fd0\u884c"]}' | ConvertFrom-Json
    $enCopy = @{title='Quit DeepSeek Harness?'; yes='Quit'; no='Cancel'; details=@(
        'Running tasks will be interrupted.', 'Scheduled tasks will not run while the app is closed.',
        'Running tasks will be interrupted, and scheduled tasks will not run while the app is closed.'
    )}
    foreach ($copy in @($zhCopy, $enCopy)) {
        if ($title -ceq $copy.title -and $body -cin $copy.details -and $yes -ceq $copy.yes -and $no -ceq $copy.no) { return $true }
    }
    return $false
}
function Get-QuitDecision($win) {
    if ($win.Current.ClassName -cne '#32770' -or $win.Current.Name -cne 'DeepSeek Harness' -or
        $win.Current.ProcessId -ne $desktop.Id -or $before -contains $win.Current.NativeWindowHandle) { return }
    $parts = @{}
    foreach ($key in @('MainInstruction','ContentText','CommandButton_100','CommandButton_101')) {
        $prop = [Windows.Automation.PropertyCondition]::new($au::AutomationIdProperty, $key)
        $found = $win.FindAll([Windows.Automation.TreeScope]::Descendants,$prop)
        if ($found.Count -ne 1 -or $found[0].Current.ProcessId -ne $desktop.Id) { return }
        $parts[$key] = $found[0]
    }
    if (Test-QuitCopy $parts.MainInstruction.Current.Name $parts.ContentText.Current.Name $parts.CommandButton_100.Current.Name $parts.CommandButton_101.Current.Name) {
        return $parts
    }
}
$initial = @(Get-Windows)
if ($ManagedQuit -and ($initial | Where-Object { $_.Current.ClassName -eq '#32770' })) { exit 2 }
$before = @($initial | ForEach-Object { $_.Current.NativeWindowHandle })
if ($desktop.HasExited -or $node.HasExited -or ![DshTray]::Open($desktop.Id)) { throw 'tray not available' }
$timer = [Diagnostics.Stopwatch]::StartNew()
try {
    do {
        Start-Sleep -Milliseconds 60
        foreach ($win in Get-Windows) {
            if ($before -contains $win.Current.NativeWindowHandle) { continue }
            $items = $win.FindAll([Windows.Automation.TreeScope]::Descendants,$item)
            if ($Inspect -and $observed -ne "$($win.Current.ClassName):$($items.Count)") {
                $observed = "$($win.Current.ClassName):$($items.Count)"
                Write-Output "New Desktop window / menu items: $observed at $($timer.ElapsedMilliseconds) ms"
            }
            if ($win.Current.ClassName -ne 'Chrome_WidgetWin_1' -or $items.Count -ne 2) { continue }
            $first = $items[0].Current.Name
            $second = $items[1].Current.Name
            $labels = @($zh,$en) | Where-Object { $first -ceq $_.open -and $second -ceq $_.exit }
            if (!$labels) { continue }
            $popup = [IntPtr]$win.Current.NativeWindowHandle
            $quit = Get-Invoke $items[1]
            break
        }
    } until ($popup -or $timer.ElapsedMilliseconds -gt 4000)
    if (!$popup) { throw 'quit command unavailable' }
    if ($Inspect) { Write-Output 'Verified Desktop tray open/quit pair and Invoke pattern'; return }
    if (!(Confirm-Idle 'menu')) { exit 2 }
    if ($items[1].Current.Name -cne $labels.exit) { exit 2 }
    $quit.Invoke()
    $popup = $null
    [Console]::Out.WriteLine('invoked')
} finally {
    if ($popup) { [DshTray]::Dismiss($popup,$desktop.Id) }
}
# Never approve an existing, unrelated, replaced or already dismissed prompt.
$decision = [Diagnostics.Stopwatch]::StartNew()
$prompt = $null
$decided = $false
while (!$node.HasExited -and !$desktop.HasExited -and $decision.ElapsedMilliseconds -lt 30000) {
    if ($node.WaitForExit(200)) { break }
    $dialogs = @(Get-Windows | Where-Object { $_.Current.ClassName -eq '#32770' -and $before -notcontains $_.Current.NativeWindowHandle })
    if ($dialogs.Count -gt 0) {
        $prompt = $true
        if (!$decided -and $ManagedQuit -and $dialogs.Count -eq 1 -and $decision.ElapsedMilliseconds -lt 7000) {
            $parts = Get-QuitDecision $dialogs[0]
            if (!$parts) { continue }
            $decided = $true
            $handle = $dialogs[0].Current.NativeWindowHandle
            $allow = Confirm-Idle 'confirm'
            $again = @(Get-Windows | Where-Object { $_.Current.ClassName -eq '#32770' })
            if ($again.Count -ne 1 -or $again[0].Current.NativeWindowHandle -ne $handle) { exit 2 }
            $parts = Get-QuitDecision $again[0]
            if (!$parts) { exit 2 }
            if (!$allow) { (Get-Invoke $parts.CommandButton_101).Invoke(); exit 2 }
            (Get-Invoke $parts.CommandButton_100).Invoke()
        }
    }
    elseif ($prompt) { break }
}
# The native decision resolves just after the dialog disappears. Wait for the
# tray to be disposed; a retained icon means cancellation or an open prompt.
if (!$node.HasExited) {
    if (!$node.WaitForExit(500) -and [DshTray]::Present($desktop.Id)) { exit 2 }
}
# Desktop allows its Host ten seconds for graceful teardown after approval.
if (!$node.WaitForExit(10000) -or !$desktop.WaitForExit(15000)) { exit 2 }
if ($node.ExitCode -ne 0 -or $desktop.ExitCode -ne 0) { throw 'abnormal Desktop exit' }
if (Get-Process -Name 'DeepSeek Harness' -ErrorAction SilentlyContinue | Where-Object {
    $_.SessionId -eq (Get-Process -Id $PID).SessionId -and $_.Path -eq $exe -and $_.MainWindowHandle -ne 0
}) { return }
$launched = Start-Process -FilePath $exe -WorkingDirectory (Split-Path -Parent $exe) -PassThru
$health = [Diagnostics.Stopwatch]::StartNew()
do {
    Start-Sleep -Milliseconds 650
    if ($launched.HasExited) { throw 'Desktop already running or launch failed' }
    $child = Get-CimInstance Win32_Process -Filter "ParentProcessId = $($launched.Id)" | Where-Object {
        $_.ExecutablePath -eq $exe -and $_.CommandLine -like '*\@deepseek-ai\dsh-desktop-host\lib\index.js*'
    }
    if ($child -and (Get-NetTCPConnection -OwningProcess $child.ProcessId -State Listen -ErrorAction SilentlyContinue | Where-Object { $_.LocalAddress -eq '127.0.0.1' })) { return }
} while ($health.ElapsedMilliseconds -lt 60000)
throw 'Desktop Host has not started listening; open Desktop and review the startup error'
