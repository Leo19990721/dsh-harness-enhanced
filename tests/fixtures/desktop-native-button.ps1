param(
    [ValidateSet('en', 'zh')][string]$Locale = 'en',
    [ValidateSet('no-invoke', 'uia-ok', 'uia-throw')][string]$Mode = 'no-invoke',
    [int]$TimeoutMs = 20000
)
$ErrorActionPreference = 'Stop'

$copy = if ($Locale -eq 'zh') {
    '{"title":"\u9000\u51fa DeepSeek Harness\uff1f","body":"\u5e94\u7528\u5173\u95ed\u671f\u95f4\uff0c\u5b9a\u65f6\u4efb\u52a1\u4e0d\u4f1a\u8fd0\u884c","yes":"\u9000\u51fa","no":"\u53d6\u6d88"}' | ConvertFrom-Json
} else {
    [pscustomobject]@{
        title = 'Quit DeepSeek Harness?'
        body  = 'Scheduled tasks will not run while the app is closed.'
        yes   = 'Quit'
        no    = 'Cancel'
    }
}

Add-Type -ReferencedAssemblies UIAutomationProvider, UIAutomationTypes -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Windows.Automation;
using System.Windows.Automation.Provider;

public class DshFixtureControlProvider : IRawElementProviderSimple {
  readonly IntPtr _hwnd;
  readonly string _autoId;
  readonly string _name;
  readonly int _controlTypeId;
  public DshFixtureControlProvider(IntPtr hwnd, string autoId, string name, int controlTypeId) {
    _hwnd = hwnd;
    _autoId = autoId;
    _name = name;
    _controlTypeId = controlTypeId;
  }
  public ProviderOptions ProviderOptions { get { return ProviderOptions.ServerSideProvider; } }
  public IRawElementProviderSimple HostRawElementProvider { get { return AutomationInteropProvider.HostProviderFromHandle(_hwnd); } }
  public virtual object GetPatternProvider(int patternId) { return null; }
  public object GetPropertyValue(int propertyId) {
    if (propertyId == AutomationElementIdentifiers.AutomationIdProperty.Id) return _autoId;
    if (propertyId == AutomationElementIdentifiers.NameProperty.Id) return _name;
    if (propertyId == AutomationElementIdentifiers.ControlTypeProperty.Id) return _controlTypeId;
    if (propertyId == AutomationElementIdentifiers.IsOffscreenProperty.Id) return false;
    return null;
  }
}

public class DshFixtureInvokeButtonProvider : DshFixtureControlProvider, IInvokeProvider {
  readonly IntPtr _hwnd;
  readonly bool _throwAfterInvoke;
  readonly Action<IntPtr> _onInvoke;
  public DshFixtureInvokeButtonProvider(IntPtr hwnd, string autoId, string name, bool throwAfterInvoke, Action<IntPtr> onInvoke)
    : base(hwnd, autoId, name, ControlType.Button.Id) {
    _hwnd = hwnd;
    _throwAfterInvoke = throwAfterInvoke;
    _onInvoke = onInvoke;
  }
  public override object GetPatternProvider(int patternId) {
    if (patternId == InvokePatternIdentifiers.Pattern.Id) return this;
    return null;
  }
  public void Invoke() {
    _onInvoke(_hwnd);
    if (_throwAfterInvoke) {
      throw new InvalidOperationException("simulated post-invoke failure");
    }
  }
}

public static class DshNativeButtonFixture {
  public delegate IntPtr WndProc(IntPtr hWnd, uint msg, IntPtr wParam, IntPtr lParam);
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  public struct WNDCLASSEX {
    public uint cbSize, style;
    public WndProc lpfnWndProc;
    public int cbClsExtra, cbWndExtra;
    public IntPtr hInstance, hIcon, hCursor, hbrBackground;
    public string lpszMenuName, lpszClassName;
    public IntPtr hIconSm;
  }
  [StructLayout(LayoutKind.Sequential)]
  public struct MSG { public IntPtr hwnd; public uint message; public IntPtr wParam, lParam; public uint time; public int x, y; }

  [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern ushort RegisterClassEx(ref WNDCLASSEX wc);
  [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern IntPtr CreateDialogIndirectParam(IntPtr hInst, IntPtr lpTemplate, IntPtr hWndParent, WndProc lpDialogFunc, IntPtr dwInitParam);
  [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern IntPtr CreateWindowEx(uint exStyle, string cls, string title, uint style, int x, int y, int w, int h, IntPtr parent, IntPtr menu, IntPtr inst, IntPtr param);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern IntPtr DefWindowProc(IntPtr hWnd, uint msg, IntPtr wParam, IntPtr lParam);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern IntPtr CallWindowProc(IntPtr prev, IntPtr hWnd, uint msg, IntPtr wParam, IntPtr lParam);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern bool SetWindowText(IntPtr hWnd, string text);
  [DllImport("user32.dll")] static extern bool ShowWindow(IntPtr hWnd, int cmd);
  [DllImport("user32.dll")] static extern bool SetWindowPos(IntPtr hWnd, IntPtr after, int x, int y, int cx, int cy, uint flags);
  [DllImport("user32.dll")] static extern bool DestroyWindow(IntPtr hWnd);
  [DllImport("user32.dll")] static extern bool IsWindow(IntPtr hWnd);
  [DllImport("user32.dll")] static extern IntPtr SendMessage(IntPtr hWnd, uint msg, IntPtr wParam, IntPtr lParam);
  [DllImport("user32.dll")] static extern bool PostMessage(IntPtr hWnd, uint msg, IntPtr wParam, IntPtr lParam);
  [DllImport("user32.dll")] static extern int GetMessage(out MSG msg, IntPtr hWnd, uint min, uint max);
  [DllImport("user32.dll")] static extern bool PeekMessage(out MSG msg, IntPtr hWnd, uint min, uint max, uint remove);
  [DllImport("user32.dll")] static extern bool TranslateMessage(ref MSG msg);
  [DllImport("user32.dll")] static extern IntPtr DispatchMessage(ref MSG msg);
  [DllImport("user32.dll")] static extern void PostQuitMessage(int code);
  [DllImport("user32.dll")] static extern bool SetTimer(IntPtr hWnd, IntPtr id, uint ms, IntPtr proc);
  [DllImport("user32.dll", EntryPoint = "SetWindowLongPtrW")] static extern IntPtr SetWindowLongPtr64(IntPtr hWnd, int idx, IntPtr val);
  [DllImport("user32.dll", EntryPoint = "SetWindowLongW")] static extern IntPtr SetWindowLong32(IntPtr hWnd, int idx, IntPtr val);

  const uint EX_HIDDEN_NOACTIVATE = 0x080000A0u; // WS_EX_NOACTIVATE | WS_EX_TOOLWINDOW | WS_EX_TRANSPARENT
  const uint WS_POPUP = 0x80000000u;
  const uint WS_CHILD = 0x40000000u;
  const uint WS_VISIBLE = 0x10000000u;
  const uint WS_DISABLED = 0x08000000u;
  const uint WS_TABSTOP = 0x00010000u;
  const uint BS_PUSHBUTTON = 0x00000000u;
  const uint BS_DEFPUSHBUTTON = 0x00000001u;
  const uint BS_AUTOCHECKBOX = 0x00000003u;
  const uint WM_COMMAND = 0x0111u;
  const uint WM_TIMER = 0x0113u;
  const uint WM_GETOBJECT = 0x003Du;
  const uint WM_APP_STATS = 0x8001u;
  const uint WM_APP_QUIT = 0x8002u;
  const uint WM_APP_DESTROY_OTHER = 0x8003u;
  const int SW_SHOWNOACTIVATE = 4;
  const uint SWP_NOACTIVATE_NOZORDER = 0x0014u;

  static readonly object Sync = new object();
  static readonly Dictionary<long, int> NativeClicks = new Dictionary<long, int>();
  static readonly Dictionary<long, int> UiaInvokes = new Dictionary<long, int>();
  static readonly Dictionary<IntPtr, IntPtr> OrigProcs = new Dictionary<IntPtr, IntPtr>();
  static readonly Dictionary<IntPtr, IRawElementProviderSimple> Providers = new Dictionary<IntPtr, IRawElementProviderSimple>();
  static readonly List<IntPtr> TopWindows = new List<IntPtr>();
  static readonly List<WndProc> KeepAlive = new List<WndProc>();

  static IntPtr _owner;
  static IntPtr _dialog;
  static IntPtr _otherDialog;
  static IntPtr _otherBtn;
  static IntPtr _nonDialog;

  static IntPtr SetWndProc(IntPtr hwnd, WndProc proc) {
    IntPtr fn = Marshal.GetFunctionPointerForDelegate(proc);
    return IntPtr.Size == 8 ? SetWindowLongPtr64(hwnd, -4, fn) : SetWindowLong32(hwnd, -4, fn);
  }

  static void Increment(Dictionary<long, int> map, IntPtr hwnd) {
    long key = hwnd.ToInt64();
    lock (Sync) {
      int count;
      map[key] = map.TryGetValue(key, out count) ? count + 1 : 1;
    }
  }

  static void RecordCommand(IntPtr wParam, IntPtr lParam) {
    int code = ((int)wParam.ToInt64() >> 16) & 0xFFFF;
    if (code == 0 && lParam != IntPtr.Zero) {
      Increment(NativeClicks, lParam);
    }
  }

  static string MapToJson(Dictionary<long, int> map) {
    StringBuilder sb = new StringBuilder();
    sb.Append('{');
    bool first = true;
    lock (Sync) {
      foreach (KeyValuePair<long, int> kv in map) {
        if (!first) sb.Append(',');
        first = false;
        sb.Append('"').Append(kv.Key).Append("\":").Append(kv.Value);
      }
    }
    sb.Append('}');
    return sb.ToString();
  }

  static void DestroyAll() {
    for (int i = TopWindows.Count - 1; i >= 0; i--) {
      if (IsWindow(TopWindows[i])) DestroyWindow(TopWindows[i]);
    }
  }

  static IntPtr OwnerProc(IntPtr h, uint msg, IntPtr w, IntPtr l) {
    if (msg == WM_APP_STATS) {
      MSG pending;
      while (PeekMessage(out pending, IntPtr.Zero, 0, 0, 1)) {
        if (pending.message == WM_APP_QUIT) {
          DestroyAll();
          PostQuitMessage(0);
          return IntPtr.Zero;
        }
        TranslateMessage(ref pending);
        DispatchMessage(ref pending);
      }
      Console.Out.WriteLine("{\"nativeClicks\":" + MapToJson(NativeClicks) + ",\"uiaInvokes\":" + MapToJson(UiaInvokes) + "}");
      Console.Out.Flush();
      return IntPtr.Zero;
    }
    if (msg == WM_APP_DESTROY_OTHER) {
      if (IsWindow(_otherBtn)) DestroyWindow(_otherBtn);
      Console.Out.WriteLine("{\"destroyed\":true}");
      Console.Out.Flush();
      return IntPtr.Zero;
    }
    if (msg == WM_APP_QUIT || msg == WM_TIMER) {
      DestroyAll();
      PostQuitMessage(0);
      return IntPtr.Zero;
    }
    return DefWindowProc(h, msg, w, l);
  }

  static IntPtr DialogProc(IntPtr h, uint msg, IntPtr w, IntPtr l) {
    if (msg == WM_COMMAND) {
      RecordCommand(w, l);
      return (IntPtr)1;
    }
    return IntPtr.Zero;
  }

  static IntPtr SinkProc(IntPtr h, uint msg, IntPtr w, IntPtr l) {
    if (msg == WM_COMMAND) {
      return SendMessage(_dialog, msg, w, l);
    }
    return DefWindowProc(h, msg, w, l);
  }

  static IntPtr NonDialogProc(IntPtr h, uint msg, IntPtr w, IntPtr l) {
    if (msg == WM_COMMAND) {
      RecordCommand(w, l);
      return IntPtr.Zero;
    }
    return DefWindowProc(h, msg, w, l);
  }

  static IntPtr SubclassProc(IntPtr h, uint msg, IntPtr w, IntPtr l) {
    IRawElementProviderSimple prov;
    if (msg == WM_GETOBJECT && l.ToInt64() == -25 && Providers.TryGetValue(h, out prov)) {
      return AutomationInteropProvider.ReturnRawElementProvider(h, w, l, prov);
    }
    IntPtr orig;
    if (OrigProcs.TryGetValue(h, out orig)) {
      return CallWindowProc(orig, h, msg, w, l);
    }
    return DefWindowProc(h, msg, w, l);
  }

  static void AttachProvider(IntPtr hwnd, IRawElementProviderSimple provider, WndProc subclassProc) {
    Providers[hwnd] = provider;
    OrigProcs[hwnd] = SetWndProc(hwnd, subclassProc);
  }

  static IntPtr CreateOffscreenDialog(IntPtr owner, string title, WndProc dlgProc) {
    byte[] tpl = new byte[64];
    BitConverter.GetBytes(WS_POPUP).CopyTo(tpl, 0);
    BitConverter.GetBytes(EX_HIDDEN_NOACTIVATE).CopyTo(tpl, 4);
    IntPtr mem = Marshal.AllocHGlobal(tpl.Length);
    try {
      Marshal.Copy(tpl, 0, mem, tpl.Length);
      IntPtr dlg = CreateDialogIndirectParam(IntPtr.Zero, mem, owner, dlgProc, IntPtr.Zero);
      SetWindowText(dlg, title);
      SetWindowPos(dlg, IntPtr.Zero, -32000, -32000, 320, 180, SWP_NOACTIVATE_NOZORDER);
      TopWindows.Add(dlg);
      return dlg;
    } finally {
      Marshal.FreeHGlobal(mem);
    }
  }

  static IRawElementProviderSimple MakeButtonProvider(IntPtr hwnd, string autoId, string label, string mode) {
    if (mode == "uia-ok") {
      return new DshFixtureInvokeButtonProvider(hwnd, autoId, label, false, h => Increment(UiaInvokes, h));
    }
    if (mode == "uia-throw") {
      return new DshFixtureInvokeButtonProvider(hwnd, autoId, label, true, h => Increment(UiaInvokes, h));
    }
    return new DshFixtureControlProvider(hwnd, autoId, label, ControlType.Button.Id);
  }

  public static void Run(string titleText, string bodyText, string yesText, string noText, string mode, int timeoutMs) {
    WndProc ownerProc = OwnerProc;
    WndProc dialogProc = DialogProc;
    WndProc sinkProc = SinkProc;
    WndProc nonDialogProc = NonDialogProc;
    WndProc subclassProc = SubclassProc;
    KeepAlive.Add(ownerProc);
    KeepAlive.Add(dialogProc);
    KeepAlive.Add(sinkProc);
    KeepAlive.Add(nonDialogProc);
    KeepAlive.Add(subclassProc);

    string suffix = Guid.NewGuid().ToString("N");
    string ownerCls = "DshFixtureOwner_" + suffix;
    string sinkCls = "DshFixtureSink_" + suffix;
    string nonDlgCls = "DshFixtureNonDlg_" + suffix;

    WNDCLASSEX wcOwner = new WNDCLASSEX { cbSize = (uint)Marshal.SizeOf(typeof(WNDCLASSEX)), lpfnWndProc = ownerProc, lpszClassName = ownerCls };
    WNDCLASSEX wcSink = new WNDCLASSEX { cbSize = (uint)Marshal.SizeOf(typeof(WNDCLASSEX)), lpfnWndProc = sinkProc, lpszClassName = sinkCls };
    WNDCLASSEX wcNonDlg = new WNDCLASSEX { cbSize = (uint)Marshal.SizeOf(typeof(WNDCLASSEX)), lpfnWndProc = nonDialogProc, lpszClassName = nonDlgCls };
    RegisterClassEx(ref wcOwner);
    RegisterClassEx(ref wcSink);
    RegisterClassEx(ref wcNonDlg);

    _owner = CreateWindowEx(EX_HIDDEN_NOACTIVATE, ownerCls, "DshFixtureOwner", WS_POPUP, -32000, -32000, 100, 100, IntPtr.Zero, IntPtr.Zero, IntPtr.Zero, IntPtr.Zero);
    TopWindows.Add(_owner);
    ShowWindow(_owner, SW_SHOWNOACTIVATE);

    _dialog = CreateOffscreenDialog(_owner, "DeepSeek Harness", dialogProc);
    IntPtr mainText = CreateWindowEx(0, "Static", titleText, WS_CHILD | WS_VISIBLE, 10, 10, 280, 24, _dialog, IntPtr.Zero, IntPtr.Zero, IntPtr.Zero);
    IntPtr bodyCtrl = CreateWindowEx(0, "Static", bodyText, WS_CHILD | WS_VISIBLE, 10, 40, 280, 24, _dialog, IntPtr.Zero, IntPtr.Zero, IntPtr.Zero);
    IntPtr directUi = CreateWindowEx(0, sinkCls, "", WS_CHILD | WS_VISIBLE, 0, 70, 300, 80, _dialog, IntPtr.Zero, IntPtr.Zero, IntPtr.Zero);
    IntPtr sink1 = CreateWindowEx(0, sinkCls, "", WS_CHILD | WS_VISIBLE, 10, 10, 100, 40, directUi, IntPtr.Zero, IntPtr.Zero, IntPtr.Zero);
    IntPtr sink2 = CreateWindowEx(0, sinkCls, "", WS_CHILD | WS_VISIBLE, 120, 10, 100, 40, directUi, IntPtr.Zero, IntPtr.Zero, IntPtr.Zero);
    // Win32 ctrlId 0 on btn100 mirrors real DirectUI TaskDialogIndirect CtrlNotifySink buttons.
    IntPtr btn100 = CreateWindowEx(0, "Button", yesText, WS_CHILD | WS_VISIBLE | WS_TABSTOP | BS_PUSHBUTTON, 0, 0, 90, 32, sink1, IntPtr.Zero, IntPtr.Zero, IntPtr.Zero);
    IntPtr btn101 = CreateWindowEx(0, "Button", noText, WS_CHILD | WS_VISIBLE | WS_TABSTOP | BS_DEFPUSHBUTTON, 0, 0, 90, 32, sink2, (IntPtr)101, IntPtr.Zero, IntPtr.Zero);

    AttachProvider(mainText, new DshFixtureControlProvider(mainText, "MainInstruction", titleText, ControlType.Text.Id), subclassProc);
    AttachProvider(bodyCtrl, new DshFixtureControlProvider(bodyCtrl, "ContentText", bodyText, ControlType.Text.Id), subclassProc);
    AttachProvider(btn100, MakeButtonProvider(btn100, "CommandButton_100", yesText, mode), subclassProc);
    AttachProvider(btn101, MakeButtonProvider(btn101, "CommandButton_101", noText, mode), subclassProc);
    ShowWindow(_dialog, SW_SHOWNOACTIVATE);

    _otherDialog = CreateOffscreenDialog(IntPtr.Zero, "Other App", dialogProc);
    _otherBtn = CreateWindowEx(0, "Button", yesText, WS_CHILD | WS_VISIBLE | WS_TABSTOP | BS_PUSHBUTTON, 10, 10, 90, 32, _otherDialog, (IntPtr)100, IntPtr.Zero, IntPtr.Zero);
    IntPtr disabledBtn = CreateWindowEx(0, "Button", yesText, WS_CHILD | WS_VISIBLE | WS_DISABLED | BS_PUSHBUTTON, 10, 50, 90, 32, _otherDialog, (IntPtr)102, IntPtr.Zero, IntPtr.Zero);
    IntPtr hiddenBtn = CreateWindowEx(0, "Button", yesText, WS_CHILD | BS_PUSHBUTTON, 110, 50, 90, 32, _otherDialog, (IntPtr)103, IntPtr.Zero, IntPtr.Zero);
    IntPtr checkboxBtn = CreateWindowEx(0, "Button", yesText, WS_CHILD | WS_VISIBLE | BS_AUTOCHECKBOX, 10, 90, 90, 32, _otherDialog, (IntPtr)104, IntPtr.Zero, IntPtr.Zero);
    IntPtr staticCtrl = CreateWindowEx(0, "Static", yesText, WS_CHILD | WS_VISIBLE, 110, 90, 90, 32, _otherDialog, (IntPtr)105, IntPtr.Zero, IntPtr.Zero);
    IntPtr mnemonicBtn = CreateWindowEx(0, "Button", "&" + yesText, WS_CHILD | WS_VISIBLE | WS_TABSTOP | BS_PUSHBUTTON, 110, 10, 90, 32, _otherDialog, (IntPtr)106, IntPtr.Zero, IntPtr.Zero);
    AttachProvider(_otherBtn, MakeButtonProvider(_otherBtn, "CommandButton_100", yesText, "no-invoke"), subclassProc);
    AttachProvider(disabledBtn, MakeButtonProvider(disabledBtn, "CommandButton_100", yesText, "no-invoke"), subclassProc);
    ShowWindow(_otherDialog, SW_SHOWNOACTIVATE);

    _nonDialog = CreateWindowEx(EX_HIDDEN_NOACTIVATE, nonDlgCls, "DeepSeek Harness", WS_POPUP, -32000, -32000, 220, 120, IntPtr.Zero, IntPtr.Zero, IntPtr.Zero, IntPtr.Zero);
    TopWindows.Add(_nonDialog);
    IntPtr nonDialogBtn = CreateWindowEx(0, "Button", yesText, WS_CHILD | WS_VISIBLE | WS_TABSTOP | BS_PUSHBUTTON, 10, 10, 90, 32, _nonDialog, (IntPtr)100, IntPtr.Zero, IntPtr.Zero);
    AttachProvider(nonDialogBtn, MakeButtonProvider(nonDialogBtn, "CommandButton_100", yesText, "no-invoke"), subclassProc);
    ShowWindow(_nonDialog, SW_SHOWNOACTIVATE);

    // Owned top-level Button popup (WS_POPUP without WS_CHILD): GetParent returns _otherDialog, IsChild is false.
    IntPtr ownedPopupBtn = CreateWindowEx(EX_HIDDEN_NOACTIVATE, "Button", yesText, WS_POPUP | BS_PUSHBUTTON, -32000, -32000, 90, 32, _otherDialog, IntPtr.Zero, IntPtr.Zero, IntPtr.Zero);
    TopWindows.Add(ownedPopupBtn);
    AttachProvider(ownedPopupBtn, MakeButtonProvider(ownedPopupBtn, "CommandButton_100", yesText, "no-invoke"), subclassProc);
    ShowWindow(ownedPopupBtn, SW_SHOWNOACTIVATE);

    SetTimer(_owner, (IntPtr)1, (uint)Math.Max(1000, timeoutMs), IntPtr.Zero);

    Thread reader = new Thread(delegate() {
      try {
        string line;
        while ((line = Console.In.ReadLine()) != null) {
          string cmd = line.Trim();
          if (cmd == "stats") {
            PostMessage(_owner, WM_APP_STATS, IntPtr.Zero, IntPtr.Zero);
          } else if (cmd == "destroy_other") {
            PostMessage(_owner, WM_APP_DESTROY_OTHER, IntPtr.Zero, IntPtr.Zero);
          } else if (cmd == "quit") {
            break;
          }
        }
      } catch {
      } finally {
        PostMessage(_owner, WM_APP_QUIT, IntPtr.Zero, IntPtr.Zero);
      }
    });
    reader.IsBackground = true;
    reader.Start();

    Console.Out.WriteLine(string.Format(
      "{{\"pid\":{0},\"owner\":{1},\"dialog\":{2},\"btn100\":{3},\"btn101\":{4},\"otherDialog\":{5},\"otherBtn\":{6},\"disabledBtn\":{7},\"hiddenBtn\":{8},\"checkboxBtn\":{9},\"staticCtrl\":{10},\"mnemonicBtn\":{11},\"nonDialog\":{12},\"nonDialogBtn\":{13},\"ownedPopupBtn\":{14}}}",
      System.Diagnostics.Process.GetCurrentProcess().Id,
      _owner.ToInt64(),
      _dialog.ToInt64(),
      btn100.ToInt64(),
      btn101.ToInt64(),
      _otherDialog.ToInt64(),
      _otherBtn.ToInt64(),
      disabledBtn.ToInt64(),
      hiddenBtn.ToInt64(),
      checkboxBtn.ToInt64(),
      staticCtrl.ToInt64(),
      mnemonicBtn.ToInt64(),
      _nonDialog.ToInt64(),
      nonDialogBtn.ToInt64(),
      ownedPopupBtn.ToInt64()
    ));
    Console.Out.Flush();

    MSG msg;
    while (GetMessage(out msg, IntPtr.Zero, 0, 0) > 0) {
      TranslateMessage(ref msg);
      DispatchMessage(ref msg);
    }
    DestroyAll();
  }
}
'@

[DshNativeButtonFixture]::Run($copy.title, $copy.body, $copy.yes, $copy.no, $Mode, $TimeoutMs)
