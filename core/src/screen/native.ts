/**
 * The screen worker's native side: C# (C# 5, compiled once per machine by Windows PowerShell 5.1's Add-Type into a
 * cached DLL, like util/psworker.ts's helpers) for capture, input, monitors and windows, plus the PowerShell snippets
 * that call it. It runs in its OWN long-lived PowerShell worker (screen.ts), so a screenshot never waits behind the
 * other PC tools' calls, and the thread is per-monitor DPI aware (physical pixels everywhere).
 */
import { createHash } from "node:crypto";
import path from "node:path";
import { psq } from "../util/proc.ts";
import { psCacheDir } from "../util/psworker.ts";

export const SCREEN_CS = String.raw`
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

namespace JarvisScreen {
  public class Mon {
    public int X { get; set; } public int Y { get; set; } public int Width { get; set; } public int Height { get; set; }
    public bool Primary { get; set; } public int Dpi { get; set; } public string Name { get; set; }
  }
  public class WinFacts {
    public long Hwnd { get; set; } public int Pid { get; set; } public string Process { get; set; } public string Title { get; set; }
    public bool Minimized { get; set; } public bool Foreground { get; set; }
    public int X { get; set; } public int Y { get; set; } public int Width { get; set; } public int Height { get; set; }
  }
  public class Mark { public long Last { get; set; } public long Now { get; set; } public int X { get; set; } public int Y { get; set; } public int Sent { get; set; } }

  public static class S {
    [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left, Top, Right, Bottom; }
    [StructLayout(LayoutKind.Sequential)] public struct POINT { public int X, Y; }
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    struct MONITORINFOEX { public int cbSize; public RECT rcMonitor; public RECT rcWork; public uint dwFlags; [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 32)] public string szDevice; }
    [StructLayout(LayoutKind.Sequential)] struct LASTINPUTINFO { public uint cbSize; public uint dwTime; }
    [StructLayout(LayoutKind.Sequential)] struct MOUSEINPUT { public int dx; public int dy; public uint mouseData; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }
    [StructLayout(LayoutKind.Sequential)] struct KEYBDINPUT { public ushort wVk; public ushort wScan; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }
    [StructLayout(LayoutKind.Explicit)] struct INPUTUNION { [FieldOffset(0)] public MOUSEINPUT mi; [FieldOffset(0)] public KEYBDINPUT ki; }
    [StructLayout(LayoutKind.Sequential)] struct INPUT { public uint type; public INPUTUNION u; }

    delegate bool MonProc(IntPtr hMon, IntPtr hdc, ref RECT rc, IntPtr data);
    delegate bool EnumProc(IntPtr h, IntPtr l);
    [DllImport("user32.dll")] static extern IntPtr SetThreadDpiAwarenessContext(IntPtr ctx);
    [DllImport("user32.dll")] static extern bool SetProcessDpiAwarenessContext(IntPtr ctx);
    [DllImport("user32.dll")] static extern bool EnumDisplayMonitors(IntPtr hdc, IntPtr clip, MonProc cb, IntPtr data);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern bool GetMonitorInfoW(IntPtr hMon, ref MONITORINFOEX mi);
    [DllImport("shcore.dll")] static extern int GetDpiForMonitor(IntPtr hMon, int type, out uint dx, out uint dy);
    [DllImport("user32.dll")] static extern bool GetCursorPos(out POINT p);
    [DllImport("user32.dll")] static extern bool SetCursorPos(int x, int y);
    [DllImport("user32.dll")] static extern int GetSystemMetrics(int i);
    [DllImport("user32.dll", SetLastError = true)] static extern uint SendInput(uint n, INPUT[] inputs, int size);
    [DllImport("user32.dll")] static extern bool GetLastInputInfo(ref LASTINPUTINFO li);
    [DllImport("user32.dll")] static extern short GetAsyncKeyState(int vk);
    [DllImport("user32.dll")] static extern uint MapVirtualKeyW(uint code, uint type);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern short VkKeyScanW(char c);
    [DllImport("user32.dll")] static extern bool EnumWindows(EnumProc cb, IntPtr l);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowTextW(IntPtr h, StringBuilder sb, int max);
    [DllImport("user32.dll")] static extern int GetWindowTextLengthW(IntPtr h);
    [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
    [DllImport("user32.dll")] static extern bool IsWindow(IntPtr h);
    [DllImport("user32.dll")] static extern bool IsIconic(IntPtr h);
    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
    [DllImport("user32.dll")] static extern IntPtr GetWindow(IntPtr h, uint cmd);
    [DllImport("user32.dll")] static extern IntPtr GetAncestor(IntPtr h, uint flags);
    [DllImport("user32.dll")] static extern IntPtr WindowFromPoint(POINT p);
    [DllImport("user32.dll", EntryPoint = "GetWindowLongPtrW")] static extern IntPtr GetWindowLongPtr(IntPtr h, int idx);
    [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr h, out RECT r);
    [DllImport("dwmapi.dll")] static extern int DwmGetWindowAttribute(IntPtr h, int attr, out int val, int size);
    [DllImport("dwmapi.dll")] static extern int DwmGetWindowAttribute(IntPtr h, int attr, out RECT val, int size);
    [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr h);
    [DllImport("user32.dll")] static extern bool BringWindowToTop(IntPtr h);
    [DllImport("user32.dll")] static extern bool ShowWindow(IntPtr h, int cmd);
    [DllImport("user32.dll")] static extern bool AttachThreadInput(uint a, uint b, bool attach);
    [DllImport("kernel32.dll")] static extern uint GetCurrentThreadId();
    [DllImport("user32.dll")] static extern void keybd_event(byte vk, byte scan, uint flags, UIntPtr extra);

    static bool procDone;
    /** Physical pixels for this thread (and the process, when nothing set it before). */
    public static void Aware() {
      if (!procDone) { procDone = true; try { SetProcessDpiAwarenessContext(new IntPtr(-4)); } catch (Exception) { } }
      try { SetThreadDpiAwarenessContext(new IntPtr(-4)); } catch (Exception) { }
    }

    // ------------- monitors and capture -------------

    public static List<Mon> Monitors() {
      List<Mon> res = new List<Mon>();
      EnumDisplayMonitors(IntPtr.Zero, IntPtr.Zero, delegate (IntPtr h, IntPtr hdc, ref RECT rc, IntPtr d) {
        MONITORINFOEX mi = new MONITORINFOEX();
        mi.cbSize = Marshal.SizeOf(typeof(MONITORINFOEX));
        Mon m = new Mon();
        if (GetMonitorInfoW(h, ref mi)) {
          m.X = mi.rcMonitor.Left; m.Y = mi.rcMonitor.Top; m.Width = mi.rcMonitor.Right - mi.rcMonitor.Left; m.Height = mi.rcMonitor.Bottom - mi.rcMonitor.Top;
          m.Primary = (mi.dwFlags & 1) != 0; m.Name = mi.szDevice;
        } else {
          m.X = rc.Left; m.Y = rc.Top; m.Width = rc.Right - rc.Left; m.Height = rc.Bottom - rc.Top; m.Name = "";
        }
        uint dx, dy;
        try { m.Dpi = GetDpiForMonitor(h, 0, out dx, out dy) == 0 ? (int)dx : 96; } catch (Exception) { m.Dpi = 96; }
        res.Add(m);
        return true;
      }, IntPtr.Zero);
      return res;
    }

    static ImageCodecInfo jpeg;
    /** The physical rectangle (x, y, w, h) as a base64 JPEG (or PNG) of ow × oh pixels. */
    public static string Capture(int x, int y, int w, int h, int ow, int oh, bool png, int quality) {
      using (Bitmap bmp = new Bitmap(w, h, PixelFormat.Format24bppRgb)) {
        using (Graphics g = Graphics.FromImage(bmp)) {
          g.CopyFromScreen(x, y, 0, 0, new Size(w, h), CopyPixelOperation.SourceCopy);
        }
        Bitmap outB = bmp;
        try {
          if (ow != w || oh != h) {
            outB = new Bitmap(ow, oh, PixelFormat.Format24bppRgb);
            using (Graphics g2 = Graphics.FromImage(outB)) {
              g2.InterpolationMode = InterpolationMode.HighQualityBilinear;
              g2.PixelOffsetMode = PixelOffsetMode.HighQuality;
              g2.CompositingQuality = CompositingQuality.HighSpeed;
              using (ImageAttributes ia = new ImageAttributes()) {
                ia.SetWrapMode(WrapMode.TileFlipXY);
                g2.DrawImage(bmp, new Rectangle(0, 0, ow, oh), 0, 0, w, h, GraphicsUnit.Pixel, ia);
              }
            }
          }
          using (MemoryStream ms = new MemoryStream()) {
            if (png) outB.Save(ms, ImageFormat.Png);
            else {
              if (jpeg == null) foreach (ImageCodecInfo c in ImageCodecInfo.GetImageEncoders()) if (c.MimeType == "image/jpeg") jpeg = c;
              using (EncoderParameters ep = new EncoderParameters(1)) {
                ep.Param[0] = new EncoderParameter(System.Drawing.Imaging.Encoder.Quality, (long)quality);
                outB.Save(ms, jpeg, ep);
              }
            }
            return Convert.ToBase64String(ms.ToArray());
          }
        } finally {
          if (!object.ReferenceEquals(outB, bmp)) outB.Dispose();
        }
      }
    }

    // ------------- input -------------

    static INPUT Mouse(int dx, int dy, uint data, uint flags) {
      INPUT i = new INPUT(); i.type = 0;
      i.u.mi.dx = dx; i.u.mi.dy = dy; i.u.mi.mouseData = data; i.u.mi.dwFlags = flags;
      return i;
    }
    static int Send(INPUT[] a) { return (int)SendInput((uint)a.Length, a, Marshal.SizeOf(typeof(INPUT))); }

    public static Mark Cursor() { POINT p; GetCursorPos(out p); Mark m = new Mark(); m.X = p.X; m.Y = p.Y; return m; }

    /** Real mouse input to (x, y), physical; corrected with SetCursorPos when rounding missed by a pixel. */
    public static int MoveTo(int x, int y) {
      int vx = GetSystemMetrics(76), vy = GetSystemMetrics(77), vw = GetSystemMetrics(78), vh = GetSystemMetrics(79);
      int nx = (int)Math.Round((x - vx) * 65535.0 / Math.Max(1, vw - 1));
      int ny = (int)Math.Round((y - vy) * 65535.0 / Math.Max(1, vh - 1));
      int sent = Send(new INPUT[] { Mouse(nx, ny, 0, 0x0001 | 0x8000 | 0x4000) });
      Thread.Sleep(8);
      POINT p; GetCursorPos(out p);
      if (p.X != x || p.Y != y) SetCursorPos(x, y);
      return sent;
    }

    static uint Flag(string button, bool down) {
      if (button == "right") return down ? 0x0008u : 0x0010u;
      if (button == "middle") return down ? 0x0020u : 0x0040u;
      return down ? 0x0002u : 0x0004u;
    }

    public static int Button(string button, bool down) { return Send(new INPUT[] { Mouse(0, 0, 0, Flag(button, down)) }); }

    public static int Click(string button, int count) {
      int sent = 0;
      for (int i = 0; i < count; i++) {
        sent += Send(new INPUT[] { Mouse(0, 0, 0, Flag(button, true)), Mouse(0, 0, 0, Flag(button, false)) });
        if (i + 1 < count) Thread.Sleep(45);
      }
      return sent;
    }

    public static int Drag(int x0, int y0, int x1, int y1) {
      int sent = MoveTo(x0, y0);
      Thread.Sleep(40);
      sent += Button("left", true);
      Thread.Sleep(60);
      for (int i = 1; i <= 14; i++) {
        MoveTo(x0 + (x1 - x0) * i / 14, y0 + (y1 - y0) * i / 14);
        Thread.Sleep(16);
      }
      Thread.Sleep(60);
      sent += Button("left", false);
      return sent;
    }

    /** Wheel notches: dy > 0 scrolls up, dx > 0 scrolls right. */
    public static int Scroll(int dx, int dy) {
      int sent = 0;
      for (int i = 0; i < Math.Abs(dy); i++) { sent += Send(new INPUT[] { Mouse(0, 0, (uint)(dy > 0 ? 120 : -120), 0x0800) }); Thread.Sleep(18); }
      for (int i = 0; i < Math.Abs(dx); i++) { sent += Send(new INPUT[] { Mouse(0, 0, (uint)(dx > 0 ? 120 : -120), 0x1000) }); Thread.Sleep(18); }
      return sent;
    }

    static bool Extended(int vk) {
      return (vk >= 0x21 && vk <= 0x28) || vk == 0x2D || vk == 0x2E || vk == 0x2C || vk == 0x5B || vk == 0x5C || vk == 0x5D || vk == 0x6F || vk == 0x90 || vk == 0xA3 || vk == 0xA5;
    }
    static INPUT Key(int vk, bool up) {
      INPUT i = new INPUT(); i.type = 1;
      i.u.ki.wVk = (ushort)vk; i.u.ki.wScan = (ushort)MapVirtualKeyW((uint)vk, 0);
      i.u.ki.dwFlags = (up ? 2u : 0u) | (Extended(vk) ? 1u : 0u);
      return i;
    }

    /** Resolve negative codes (characters) through the keyboard layout. Returns null if one can't be typed. */
    static List<int> Resolve(int[] vks) {
      List<int> res = new List<int>();
      foreach (int v in vks) {
        if (v > 0) { res.Add(v); continue; }
        short s = VkKeyScanW((char)(-v));
        if (s == -1) return null;
        int vk = s & 0xFF, shift = (s >> 8) & 0xFF;
        if ((shift & 1) != 0 && !res.Contains(0x10)) res.Insert(0, 0x10);
        if ((shift & 2) != 0 && !res.Contains(0x11)) res.Insert(0, 0x11);
        if ((shift & 4) != 0 && !res.Contains(0x12)) res.Insert(0, 0x12);
        res.Add(vk);
      }
      return res;
    }

    /** Press the keys in order, hold holdMs, release in reverse; repeated (times). -1 = a character with no key here. */
    public static int Keys(int[] vks, int holdMs, int times) {
      List<int> keys = Resolve(vks);
      if (keys == null) return -1;
      int sent = 0;
      for (int t = 0; t < Math.Max(1, times); t++) {
        foreach (int k in keys) { sent += Send(new INPUT[] { Key(k, false) }); Thread.Sleep(12); }
        Thread.Sleep(Math.Max(15, holdMs));
        for (int j = keys.Count - 1; j >= 0; j--) { sent += Send(new INPUT[] { Key(keys[j], true) }); Thread.Sleep(8); }
        if (t + 1 < times) Thread.Sleep(40);
      }
      return sent;
    }

    public static int KeyDown(int vk) { return Send(new INPUT[] { Key(vk, false) }); }
    public static int KeyUp(int vk) { return Send(new INPUT[] { Key(vk, true) }); }

    static INPUT Uni(char c, bool up) {
      INPUT i = new INPUT(); i.type = 1;
      i.u.ki.wScan = c; i.u.ki.dwFlags = 4u | (up ? 2u : 0u);
      return i;
    }

    /** Type text as Unicode key events (newline = Enter, tab = Tab), in small chunks. */
    public static int Type(string text) {
      List<INPUT> l = new List<INPUT>();
      foreach (char c in text) {
        if (c == '\r') continue;
        if (c == '\n') { l.Add(Key(0x0D, false)); l.Add(Key(0x0D, true)); continue; }
        if (c == '\t') { l.Add(Key(0x09, false)); l.Add(Key(0x09, true)); continue; }
        l.Add(Uni(c, false)); l.Add(Uni(c, true));
      }
      int sent = 0;
      for (int i = 0; i < l.Count; i += 40) {
        sent += Send(l.GetRange(i, Math.Min(40, l.Count - i)).ToArray());
        Thread.Sleep(10);
      }
      return sent;
    }

    /** Wait until the user's Ctrl/Alt/Shift/Win are up, so typed text doesn't turn into shortcuts. */
    public static bool ModifiersUp(int maxMs) {
      int[] mods = new int[] { 0x10, 0x11, 0x12, 0x5B, 0x5C };
      for (int waited = 0; waited < maxMs; waited += 25) {
        bool any = false;
        foreach (int m in mods) if ((GetAsyncKeyState(m) & 0x8000) != 0) { any = true; break; }
        if (!any) return true;
        Thread.Sleep(25);
      }
      return false;
    }

    /** The last input Windows saw (any source), the clock now, and where the cursor is: for "did the user take over". */
    public static Mark Idle() {
      LASTINPUTINFO li = new LASTINPUTINFO(); li.cbSize = (uint)Marshal.SizeOf(typeof(LASTINPUTINFO));
      GetLastInputInfo(ref li);
      POINT p; GetCursorPos(out p);
      Mark m = new Mark(); m.Last = li.dwTime; m.Now = (uint)Environment.TickCount; m.X = p.X; m.Y = p.Y;
      return m;
    }

    // ------------- windows -------------

    static Dictionary<uint, string> names = new Dictionary<uint, string>();
    static string ProcName(uint pid) {
      string pn;
      if (names.TryGetValue(pid, out pn)) return pn;
      try { pn = System.Diagnostics.Process.GetProcessById((int)pid).ProcessName; } catch (Exception) { pn = "?"; }
      if (names.Count > 500) names.Clear();
      names[pid] = pn;
      return pn;
    }

    static WinFacts Facts(IntPtr h, IntPtr fg) {
      WinFacts w = new WinFacts();
      w.Hwnd = h.ToInt64();
      int len = GetWindowTextLengthW(h);
      StringBuilder sb = new StringBuilder(Math.Max(1, len) + 2);
      if (len > 0) GetWindowTextW(h, sb, sb.Capacity);
      w.Title = sb.ToString();
      uint pid; GetWindowThreadProcessId(h, out pid);
      w.Pid = (int)pid; w.Process = ProcName(pid);
      w.Minimized = IsIconic(h); w.Foreground = h == fg;
      RECT r;
      if (DwmGetWindowAttribute(h, 9, out r, Marshal.SizeOf(typeof(RECT))) != 0) GetWindowRect(h, out r);
      w.X = r.Left; w.Y = r.Top; w.Width = r.Right - r.Left; w.Height = r.Bottom - r.Top;
      return w;
    }

    /** Top-level app windows in z-order (topmost first), like the taskbar shows them. */
    public static List<WinFacts> Windows() {
      List<WinFacts> res = new List<WinFacts>();
      IntPtr fg = GetForegroundWindow();
      EnumWindows(delegate (IntPtr h, IntPtr l) {
        if (!IsWindowVisible(h)) return true;
        if (GetWindow(h, 4) != IntPtr.Zero) return true;
        long ex = GetWindowLongPtr(h, -20).ToInt64();
        if ((ex & 0x80) != 0) return true;
        int cloaked = 0;
        if (DwmGetWindowAttribute(h, 14, out cloaked, 4) == 0 && cloaked != 0) return true;
        if (GetWindowTextLengthW(h) <= 0) return true;
        WinFacts w = Facts(h, fg);
        if (w.Title == "Program Manager") return true;
        res.Add(w);
        return true;
      }, IntPtr.Zero);
      return res;
    }

    /** The top-level window under a physical point. */
    public static WinFacts At(int x, int y) {
      POINT p; p.X = x; p.Y = y;
      IntPtr h = WindowFromPoint(p);
      if (h == IntPtr.Zero) return null;
      IntPtr root = GetAncestor(h, 2);
      return Facts(root != IntPtr.Zero ? root : h, GetForegroundWindow());
    }

    public static WinFacts Foreground() {
      IntPtr h = GetForegroundWindow();
      return h == IntPtr.Zero ? null : Facts(h, h);
    }

    [DllImport("user32.dll")] static extern IntPtr SendMessageTimeoutW(IntPtr h, uint msg, IntPtr w, IntPtr l, uint flags, uint ms, out IntPtr result);

    /** Bring a window to the front (restoring it when minimized). No ShowWindow: this worker was started hidden, and
     *  Windows applies a hidden process's start state to its FIRST ShowWindow call, whichever window it's for (a
     *  first focus would hide the user's window). WM_SYSCOMMAND SC_RESTORE restores without that. */
    public static string Focus(long hwnd) {
      IntPtr h = new IntPtr(hwnd);
      if (!IsWindow(h)) return "gone";
      IntPtr res;
      if (IsIconic(h)) { SendMessageTimeoutW(h, 0x0112, new IntPtr(0xF120), IntPtr.Zero, 2, 2000, out res); Thread.Sleep(120); }
      IntPtr fg = GetForegroundWindow();
      if (fg == h) return "ok";
      uint dummy;
      uint me = GetCurrentThreadId();
      uint fgThread = GetWindowThreadProcessId(fg, out dummy);
      uint target = GetWindowThreadProcessId(h, out dummy);
      bool a1 = fgThread != 0 && fgThread != me && AttachThreadInput(me, fgThread, true);
      bool a2 = target != 0 && target != me && target != fgThread && AttachThreadInput(me, target, true);
      try { BringWindowToTop(h); SetForegroundWindow(h); }
      finally { if (a1) AttachThreadInput(me, fgThread, false); if (a2) AttachThreadInput(me, target, false); }
      if (GetForegroundWindow() != h) {
        keybd_event(0x12, 0, 0, UIntPtr.Zero);
        SetForegroundWindow(h);
        keybd_event(0x12, 0, 2, UIntPtr.Zero);
        BringWindowToTop(h);
      }
      Thread.Sleep(60);
      return GetForegroundWindow() == h ? "ok" : "partial";
    }
  }
}
`;

const HASH = createHash("sha1").update(SCREEN_CS).digest("hex").slice(0, 12);
export const NOT_LOADED = "JARVIS_SCREEN_NOT_LOADED";

/** Run before each call: fails fast (NOT_LOADED) when this worker hasn't loaded the helper yet. */
export const QUICK_PRELUDE = `if (-not ('JarvisScreen.S' -as [type])) { throw '${NOT_LOADED}' }\n[JarvisScreen.S]::Aware()\n`;

/** Loads (or compiles once and caches) the helper, then makes the thread per-monitor DPI aware. */
export function loaderScript(): string {
  const dll = path.join(psCacheDir(), `jarvis-screen-${HASH}.dll`);
  return `if (-not ('JarvisScreen.S' -as [type])) {
  Add-Type -AssemblyName System.Drawing
  $__dll = ${psq(dll)}
  if (Test-Path -LiteralPath $__dll) { try { Add-Type -LiteralPath $__dll } catch { } }
  if (-not ('JarvisScreen.S' -as [type])) {
    $__src = ${psq(SCREEN_CS)}
    try {
      [void][IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($__dll))
      $__tmp = $__dll + '.' + $PID + '.tmp'
      Add-Type -TypeDefinition $__src -ReferencedAssemblies System.Drawing -OutputAssembly $__tmp -OutputType Library
      Move-Item -LiteralPath $__tmp -Destination $__dll -Force -ErrorAction SilentlyContinue
      if (Test-Path -LiteralPath $__dll) { Add-Type -LiteralPath $__dll } else { Add-Type -LiteralPath $__tmp }
    } catch { }
    if (-not ('JarvisScreen.S' -as [type])) { Add-Type -TypeDefinition $__src -ReferencedAssemblies System.Drawing }
  }
}
[JarvisScreen.S]::Aware()
`;
}

/** UI Automation facts about the element at a physical point (or the focused one): its name, type, password flag. */
export function uiaScript(point: { x: number; y: number } | null): string {
  const get = point
    ? `[System.Windows.Automation.AutomationElement]::FromPoint((New-Object System.Windows.Point(${Math.trunc(point.x)}, ${Math.trunc(point.y)})))`
    : "[System.Windows.Automation.AutomationElement]::FocusedElement";
  return `if (-not ('System.Windows.Automation.AutomationElement' -as [type])) { Add-Type -AssemblyName WindowsBase, UIAutomationClient, UIAutomationTypes }
$__e = $null
try { $__e = ${get} } catch { }
if ($null -eq $__e) { 'null' } else {
  $__c = $__e.Current
  $__p = $null
  try { $__p = [System.Windows.Automation.TreeWalker]::ControlViewWalker.GetParent($__e) } catch { }
  $__pn = ''; if ($__p) { try { $__pn = $__p.Current.Name } catch { } }
  ConvertTo-Json -Compress -InputObject @{ name = [string]$__c.Name; type = ([string]$__c.ControlType.ProgrammaticName).Replace('ControlType.', ''); password = [bool]$__c.IsPassword; id = [string]$__c.AutomationId; cls = [string]$__c.ClassName; help = [string]$__c.HelpText; parent = [string]$__pn }
}`;
}
