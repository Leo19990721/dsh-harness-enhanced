# Desktop's main-window close action only hides to tray. Use the application's
# own Quit command so its task inspection, cancel button and shutdown all run.
param([Parameter(Mandatory)][int]$HostProcess, [switch]$Inspect, [switch]$ManagedQuit, [switch]$Probe)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes
Add-Type @'
using System;
using System.Runtime.InteropServices;
using System.Text;
public static class DshTray {
  [StructLayout(LayoutKind.Sequential)] struct Icon { public int size; public IntPtr window; public uint id; public Guid guid; }
  [StructLayout(LayoutKind.Sequential)] struct Rect { public int left,top,right,bottom; }
  [DllImport("user32.dll",CharSet=CharSet.Unicode)] static extern IntPtr FindWindowEx(IntPtr parent,IntPtr after,string name,string label);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr win,out int id);
  [DllImport("shell32.dll")] static extern int Shell_NotifyIconGetRect(ref Icon icon, out Rect rect);
  [DllImport("user32.dll")] static extern bool PostMessage(IntPtr win,uint msg,IntPtr w,IntPtr l);
  [DllImport("user32.dll")] static extern bool IsWindow(IntPtr win);
  [DllImport("user32.dll")] static extern bool IsWindowEnabled(IntPtr win);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr win);
  [DllImport("user32.dll")] static extern bool IsIconic(IntPtr win);
  [DllImport("user32.dll")] static extern bool IsChild(IntPtr parent,IntPtr child);
  [DllImport("user32.dll")] static extern IntPtr OpenInputDesktop(uint flags,bool inherit,uint access);
  [DllImport("user32.dll")] static extern bool CloseDesktop(IntPtr desktop);
  public static bool CanReadDesktop() {
    IntPtr input = OpenInputDesktop(0,false,1); // DESKTOP_READOBJECTS, never switch desktops.
    if (input == IntPtr.Zero) return false;
    return CloseDesktop(input);
  }
  [DllImport("user32.dll")] static extern IntPtr GetAncestor(IntPtr win,uint flags);
  [DllImport("user32.dll",CharSet=CharSet.Unicode)] static extern int GetClassName(IntPtr win,StringBuilder name,int max);
  [DllImport("user32.dll",EntryPoint="GetWindowLongW")] static extern int GetWindowLong(IntPtr win,int index);
  [DllImport("user32.dll",CharSet=CharSet.Unicode)] static extern IntPtr SendMessageTimeout(IntPtr win,uint msg,IntPtr w,IntPtr l,uint flags,uint timeout,out IntPtr result);
  [DllImport("user32.dll",CharSet=CharSet.Unicode)] static extern IntPtr SendMessageTimeout(IntPtr win,uint msg,IntPtr w,StringBuilder l,uint flags,uint timeout,out IntPtr result);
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
  static string ClassOf(IntPtr win) {
    StringBuilder sb = new StringBuilder(64);
    int len = GetClassName(win, sb, sb.Capacity);
    return len > 0 ? sb.ToString(0, len) : string.Empty;
  }
  static bool OwnedBy(IntPtr win, int pid) {
    int owner;
    return GetWindowThreadProcessId(win, out owner) != 0 && owner == pid;
  }
  static string StripMnemonic(string text) {
    if (string.IsNullOrEmpty(text) || text.IndexOf('&') < 0) return text;
    StringBuilder sb = new StringBuilder(text.Length);
    for (int i = 0; i < text.Length; i++) {
      if (text[i] == '&') {
        if (i + 1 < text.Length && text[i + 1] == '&') { sb.Append('&'); i++; }
        continue;
      }
      sb.Append(text[i]);
    }
    return sb.ToString();
  }
  static bool ButtonTextMatches(IntPtr button, string expected) {
    if (string.IsNullOrEmpty(expected)) return false;
    StringBuilder sb = new StringBuilder(128);
    IntPtr copied;
    if (SendMessageTimeout(button, 0x000Du, (IntPtr)sb.Capacity, sb, 0x0022u, 1000u, out copied) == IntPtr.Zero) return false;
    long len = copied.ToInt64();
    if (len <= 0 || len >= sb.Capacity - 1 || sb.Length != (int)len) return false;
    string actual = sb.ToString();
    return string.Equals(actual, expected, StringComparison.Ordinal) ||
      string.Equals(StripMnemonic(actual), expected, StringComparison.Ordinal);
  }
  public static bool VerifyDialogButton(IntPtr dialog, IntPtr button, int pid, string expectedText) {
    if (pid <= 0 || dialog == IntPtr.Zero || button == IntPtr.Zero || dialog == button || string.IsNullOrEmpty(expectedText)) return false;
    if (!IsWindow(dialog) || !IsWindow(button)) return false;
    if (!OwnedBy(dialog, pid) || !OwnedBy(button, pid)) return false;
    if (!string.Equals(ClassOf(dialog), "#32770", StringComparison.Ordinal)) return false;
    if (!string.Equals(ClassOf(button), "Button", StringComparison.OrdinalIgnoreCase)) return false;
    if (!IsWindowVisible(dialog) || !IsWindowEnabled(dialog) || IsIconic(dialog)) return false;
    if (!IsWindowVisible(button) || !IsWindowEnabled(button)) return false;
    uint style = (uint)GetWindowLong(button, -16);
    if ((style & 0x40000000u) == 0) return false;
    uint buttonType = style & 0x0Fu;
    if (buttonType != 0u && buttonType != 1u && buttonType != 0x0Bu && buttonType != 0x0Eu && buttonType != 0x0Fu) return false;
    if (!IsChild(dialog, button) || GetAncestor(button, 2u) != dialog) return false;
    IntPtr cur = GetAncestor(button, 1u);
    int depth = 0;
    while (cur != IntPtr.Zero && cur != dialog && depth < 16) {
      if (!OwnedBy(cur, pid) || !IsWindowVisible(cur) || !IsWindowEnabled(cur)) return false;
      cur = GetAncestor(cur, 1u);
      depth++;
    }
    if (cur != dialog) return false;
    return ButtonTextMatches(button, expectedText);
  }
  public static bool ClickDialogButton(IntPtr dialog, IntPtr button, int pid, string expectedText) {
    if (!VerifyDialogButton(dialog, button, pid, expectedText)) return false;
    IntPtr result;
    return SendMessageTimeout(button, 0x00F5u, IntPtr.Zero, IntPtr.Zero, 0x0022u, 5000u, out result) != IntPtr.Zero;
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
# Unlike -Inspect, this path must never open a menu, dismiss a popup or invoke Quit.
# Present uses the same shell lookup required by Open, not window visibility.
if ($Probe) {
    if (![DshTray]::CanReadDesktop()) { exit 10 }
    if (![DshTray]::Present($desktop.Id)) { exit 11 }
    if ($ManagedQuit -and (Get-Windows | Where-Object { $_.Current.ClassName -eq '#32770' })) { exit 12 }
    [Console]::Out.WriteLine('ready')
    exit 0
}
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
function Invoke-QuitDialogButton($dialog, $button, [int]$expectedPid, [string]$expectedAutomationId, [string]$expectedLabel) {
    if ($null -eq $dialog -or $null -eq $button -or $expectedPid -le 0 -or [string]::IsNullOrEmpty($expectedLabel)) {
        throw 'command unavailable'
    }
    if ($expectedAutomationId -cnotin @('CommandButton_100', 'CommandButton_101')) { throw 'command unavailable' }
    $allowedLabels = '{"CommandButton_100":["\u9000\u51fa","Quit"],"CommandButton_101":["\u53d6\u6d88","Cancel"]}' | ConvertFrom-Json
    if ($expectedLabel -cnotin @($allowedLabels.$expectedAutomationId)) { throw 'command unavailable' }
    $dialogCurrent = $dialog.Current
    $buttonCurrent = $button.Current
    if ($dialogCurrent.ProcessId -ne $expectedPid -or $dialogCurrent.ClassName -cne '#32770' -or $dialogCurrent.NativeWindowHandle -eq 0) {
        throw 'command unavailable'
    }
    if ($buttonCurrent.ProcessId -ne $expectedPid -or $buttonCurrent.AutomationId -cne $expectedAutomationId -or
        $buttonCurrent.Name -cne $expectedLabel -or !$buttonCurrent.IsEnabled -or $buttonCurrent.IsOffscreen -or
        $buttonCurrent.NativeWindowHandle -eq 0) {
        throw 'command unavailable'
    }
    $dialogHwnd = [IntPtr]$dialogCurrent.NativeWindowHandle
    $buttonHwnd = [IntPtr]$buttonCurrent.NativeWindowHandle
    if (![DshTray]::VerifyDialogButton($dialogHwnd, $buttonHwnd, $expectedPid, $expectedLabel)) {
        throw 'command unavailable'
    }
    $pattern = $null
    $hasInvoke = $false
    try {
        $hasInvoke = $button.TryGetCurrentPattern([Windows.Automation.InvokePattern]::Pattern, [ref]$pattern)
    } catch [InvalidOperationException] {
        $hasInvoke = $false
        $pattern = $null
    } catch [NotSupportedException] {
        $hasInvoke = $false
        $pattern = $null
    }
    if ($hasInvoke -and $null -ne $pattern) {
        # Never replay via native BM_CLICK once UIA InvokePattern has been dispatched.
        $pattern.Invoke()
        return 'uia'
    }
    if (![DshTray]::ClickDialogButton($dialogHwnd, $buttonHwnd, $expectedPid, $expectedLabel)) {
        throw 'command unavailable'
    }
    return 'native'
}
function Get-QuitDecision($win) {
    $winCurrent = $win.Current
    if ($winCurrent.ClassName -cne '#32770' -or $winCurrent.Name -cne 'DeepSeek Harness' -or
        $winCurrent.ProcessId -ne $desktop.Id -or $winCurrent.NativeWindowHandle -eq 0 -or
        $before -contains $winCurrent.NativeWindowHandle) { return }
    $parts = @{}
    foreach ($key in @('MainInstruction','ContentText','CommandButton_100','CommandButton_101')) {
        $prop = [Windows.Automation.PropertyCondition]::new($au::AutomationIdProperty, $key)
        $found = $win.FindAll([Windows.Automation.TreeScope]::Descendants,$prop)
        if ($found.Count -ne 1 -or $found[0].Current.ProcessId -ne $desktop.Id) { return }
        $parts[$key] = $found[0]
    }
    $yesName = $parts.CommandButton_100.Current.Name
    $noName = $parts.CommandButton_101.Current.Name
    $yesHwnd = $parts.CommandButton_100.Current.NativeWindowHandle
    $noHwnd = $parts.CommandButton_101.Current.NativeWindowHandle
    if ($yesHwnd -eq 0 -or $noHwnd -eq 0 -or $yesHwnd -eq $noHwnd -or
        $yesHwnd -eq $winCurrent.NativeWindowHandle -or $noHwnd -eq $winCurrent.NativeWindowHandle) { return }
    if (Test-QuitCopy $parts.MainInstruction.Current.Name $parts.ContentText.Current.Name $yesName $noName) {
        $winHwnd = [IntPtr]$winCurrent.NativeWindowHandle
        if (![DshTray]::VerifyDialogButton($winHwnd, [IntPtr]$yesHwnd, $desktop.Id, $yesName) -or
            ![DshTray]::VerifyDialogButton($winHwnd, [IntPtr]$noHwnd, $desktop.Id, $noName)) { return }
        $parts['YesLabel'] = $yesName
        $parts['NoLabel'] = $noName
        return $parts
    }
}
# Only retry before the first menu handshake. Never re-post after observing
# a new window (including an incomplete, dismissed or unrecognised popup).
function Read-TrayMenu($win) {
    $items = $win.FindAll([Windows.Automation.TreeScope]::Descendants,$item)
    if ($items.Count -ne 2) { return 16 }
    $first = $items[0].Current.Name
    $second = $items[1].Current.Name
    $labels = @($zh,$en) | Where-Object { $first -ceq $_.open -and $second -ceq $_.exit }
    if (!$labels) { return 17 }
    try { $quit = Get-Invoke $items[1] } catch { return 18 }
    if (!$quit) { return 18 }
    return @{ Quit=$quit; Handle=$win.Current.NativeWindowHandle; Label=$second }
}
function Find-TrayMenu {
    $reason = 15
    for ($attempt=1; $attempt -le 2; $attempt++) {
        if ($desktop.HasExited -or $node.HasExited) { return 13 }
        if (![DshTray]::CanReadDesktop()) { return 10 }
        if ($attempt -gt 1) {
            Start-Sleep -Milliseconds 350
            if (@(Get-Windows | Where-Object { $before -notcontains $_.Current.NativeWindowHandle }).Count) { return 20 }
            if ($desktop.HasExited -or $node.HasExited) { return 13 }
            if (![DshTray]::CanReadDesktop()) { return 10 }
        }
        if (![DshTray]::Open($desktop.Id)) { $reason = 14; continue }
        $timer = [Diagnostics.Stopwatch]::StartNew()
        $reason = 15
        $seen = $false
        $candidate = $null
        do {
            Start-Sleep -Milliseconds 100
            if ($desktop.HasExited -or $node.HasExited) { return 13 }
            try {
                $fresh = @(Get-Windows | Where-Object { $before -notcontains $_.Current.NativeWindowHandle })
                if (!$fresh.Count) {
                    if ($seen) { return 19 }
                    continue
                }
                $seen = $true
                if ($fresh.Count -ne 1 -or $fresh[0].Current.ClassName -ne 'Chrome_WidgetWin_1') { return 20 }
                $handle = $fresh[0].Current.NativeWindowHandle
                if (!$handle -or ($candidate -and $candidate -ne $handle)) { return 20 }
                $candidate = $handle
                $result = Read-TrayMenu $fresh[0]
                if ($result -is [hashtable]) { return $result }
                $reason = $result
            } catch { if (!$candidate) { return 21 }; $seen = $true; $reason = 21 }
        } while ($timer.ElapsedMilliseconds -lt 10000)
        if ($seen) { break }
    }
    return $reason
}
$initial = @(Get-Windows)
if ($ManagedQuit -and ($initial | Where-Object { $_.Current.ClassName -eq '#32770' })) { exit 2 }
$before = @($initial | ForEach-Object { $_.Current.NativeWindowHandle })
$menu = Find-TrayMenu
if ($menu -isnot [hashtable]) { exit ([int]$menu) }
$popup = $menu.Handle
try {
    if ($Inspect) { Write-Output 'Verified Desktop tray open/quit pair and Invoke pattern'; return }
    $authorization = [Diagnostics.Stopwatch]::StartNew()
    if (!(Confirm-Idle 'menu')) { exit 2 }
    $windows = @(Get-Windows)
    if ($ManagedQuit -and ($windows | Where-Object { $_.Current.ClassName -eq '#32770' })) { exit 2 }
    $again = @($windows | Where-Object { $before -notcontains $_.Current.NativeWindowHandle })
    if ($again.Count -ne 1 -or $again[0].Current.NativeWindowHandle -ne $popup -or
        $again[0].Current.ClassName -ne 'Chrome_WidgetWin_1' -or ![DshTray]::CanReadDesktop()) { exit 2 }
    $target = Read-TrayMenu $again[0]
    if ($target -isnot [hashtable] -or $target.Label -cne $menu.Label -or $target.Handle -ne $popup -or
        $desktop.HasExited -or $node.HasExited -or ![DshTray]::CanReadDesktop() -or
        $authorization.ElapsedMilliseconds -ge 5500) { exit 2 }
    $target.Quit.Invoke()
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
            $yesHandle = $parts.CommandButton_100.Current.NativeWindowHandle
            $noHandle = $parts.CommandButton_101.Current.NativeWindowHandle
            $detail = $parts.ContentText.Current.Name
            $allow = Confirm-Idle 'confirm'
            $again = @(Get-Windows | Where-Object { $_.Current.ClassName -eq '#32770' })
            if ($again.Count -ne 1 -or $again[0].Current.NativeWindowHandle -ne $handle) { exit 2 }
            $parts = Get-QuitDecision $again[0]
            if (!$parts -or $desktop.HasExited -or $node.HasExited -or $parts.ContentText.Current.Name -cne $detail -or
                $parts.CommandButton_100.Current.NativeWindowHandle -ne $yesHandle -or
                $parts.CommandButton_101.Current.NativeWindowHandle -ne $noHandle) { exit 2 }
            if (!$allow) { $null = Invoke-QuitDialogButton $again[0] $parts.CommandButton_101 $desktop.Id 'CommandButton_101' $parts.NoLabel; exit 2 }
            $null = Invoke-QuitDialogButton $again[0] $parts.CommandButton_100 $desktop.Id 'CommandButton_100' $parts.YesLabel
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
