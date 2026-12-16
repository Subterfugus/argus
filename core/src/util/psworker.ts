/**
 * Persistent hidden PowerShell worker.
 *
 * One long-lived `powershell.exe` (spawned lazily, hidden, -NoProfile -NonInteractive) runs a tiny REPL loop
 * that reads one base64-encoded script per stdin line and answers with a single tagged line
 * `<TAG> <id> ok|err <base64 utf8 output>`. Calls are serialized through a queue, each with its own timeout
 * (on timeout or abort the worker is killed and respawned on the next call). The worker exits after ~5 min idle.
 *
 * Native helpers (Core Audio volume, window enumeration/focus, SendInput, keybd_event, SetSuspendState, DPI)
 * are compiled once per machine via Add-Type into a cached DLL (keyed by a hash of the C# source) and loaded
 * into the worker on first use (`needs: ["native"]`), so warm calls take tens of ms.
 *
 * If the worker cannot be started (or crashes mid-call), calls fall back to a one-shot `powershell()`.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { cleanPsError, powershell, psq } from "./proc.ts";
import { createLogger, type Logger } from "./log.ts";

export type PsHelper = "native" | "forms";

export interface PsCallOptions {
  /** Per-call timeout (default 15 s). On timeout the worker is killed and respawned. */
  timeoutMs?: number;
  signal?: AbortSignal;
  /** Helper types/assemblies the script needs; loaded once per worker process. */
  needs?: PsHelper[];
}

export class PsError extends Error {
  readonly timedOut: boolean;
  constructor(message: string, timedOut = false) {
    super(message);
    this.name = "PsError";
    this.timedOut = timedOut;
  }
}

// ───────────────────────────── native helper source (C# 5, compiled by Windows PowerShell 5.1) ─────────────────────────────

export const NATIVE_CS = String.raw`
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

namespace JarvisNative {
  public static class Dpi {
    [DllImport("user32.dll")] static extern bool SetProcessDpiAwarenessContext(IntPtr value);
    [DllImport("user32.dll")] static extern bool SetProcessDPIAware();
    static bool done;
    public static void Aware() {
      if (done) return;
      done = true;
      try { if (SetProcessDpiAwarenessContext(new IntPtr(-4))) return; } catch (Exception) { }
      try { SetProcessDPIAware(); } catch (Exception) { }
    }
  }

  [Guid("5CDF2C82-841E-4546-9722-0CF74078229A"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown), ComImport]
  interface IAudioEndpointVolume {
    int RegisterControlChangeNotify(IntPtr p);
    int UnregisterControlChangeNotify(IntPtr p);
    int GetChannelCount(out uint count);
    int SetMasterVolumeLevel(float level, ref Guid ctx);
    int SetMasterVolumeLevelScalar(float level, ref Guid ctx);
    int GetMasterVolumeLevel(out float level);
    int GetMasterVolumeLevelScalar(out float level);
    int SetChannelVolumeLevel(uint ch, float level, ref Guid ctx);
    int SetChannelVolumeLevelScalar(uint ch, float level, ref Guid ctx);
    int GetChannelVolumeLevel(uint ch, out float level);
    int GetChannelVolumeLevelScalar(uint ch, out float level);
    int SetMute([MarshalAs(UnmanagedType.Bool)] bool mute, ref Guid ctx);
    int GetMute([MarshalAs(UnmanagedType.Bool)] out bool mute);
  }
  [Guid("D666063F-1587-4E43-81F1-B948E807363F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown), ComImport]
  interface IMMDevice {
    int Activate(ref Guid iid, int clsCtx, IntPtr activationParams, [MarshalAs(UnmanagedType.IUnknown)] out object iface);
  }
  [Guid("A95664D2-9614-4F35-A746-DE8DB63617E6"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown), ComImport]
  interface IMMDeviceEnumerator {
    int EnumAudioEndpoints(int dataFlow, int stateMask, out IntPtr devices);
    int GetDefaultAudioEndpoint(int dataFlow, int role, out IMMDevice endpoint);
  }
  [ComImport, Guid("BCDE0395-E52F-467C-8E3D-C4579291692E")] class MMDeviceEnumeratorCom { }

  public static class Audio {
    static IAudioEndpointVolume Endpoint() {
      IMMDeviceEnumerator en = (IMMDeviceEnumerator)(new MMDeviceEnumeratorCom());
      IMMDevice dev;
      Marshal.ThrowExceptionForHR(en.GetDefaultAudioEndpoint(0, 1, out dev));
      Guid iid = typeof(IAudioEndpointVolume).GUID;
      object o;
      Marshal.ThrowExceptionForHR(dev.Activate(ref iid, 23, IntPtr.Zero, out o));
      return (IAudioEndpointVolume)o;
    }
    public static int GetVolume() {
      float v; Marshal.ThrowExceptionForHR(Endpoint().GetMasterVolumeLevelScalar(out v));
      return (int)Math.Round(v * 100);
    }
    public static void SetVolume(int pct) {
      Guid g = Guid.Empty;
      float v = Math.Max(0, Math.Min(100, pct)) / 100f;
      Marshal.ThrowExceptionForHR(Endpoint().SetMasterVolumeLevelScalar(v, ref g));
    }
    public static bool GetMute() {
      bool m; Marshal.ThrowExceptionForHR(Endpoint().GetMute(out m)); return m;
    }
    public static void SetMute(bool mute) {
      Guid g = Guid.Empty; Marshal.ThrowExceptionForHR(Endpoint().SetMute(mute, ref g));
    }
  }

  public class WinInfo {
    public long Hwnd { get; set; }
    public int Pid { get; set; }
    public string Process { get; set; }
    public string Title { get; set; }
    public bool Minimized { get; set; }
    public bool Foreground { get; set; }
  }

  public static class Win {
    delegate bool EnumProc(IntPtr h, IntPtr l);
    [DllImport("user32.dll")] static extern bool EnumWindows(EnumProc cb, IntPtr l);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowTextW(IntPtr h, StringBuilder sb, int max);
    [DllImport("user32.dll")] static extern int GetWindowTextLengthW(IntPtr h);
    [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
    [DllImport("user32.dll")] static extern bool IsWindow(IntPtr h);
    [DllImport("user32.dll")] static extern bool IsIconic(IntPtr h);
    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
    [DllImport("user32.dll")] static extern IntPtr GetWindow(IntPtr h, uint cmd);
    [DllImport("user32.dll", EntryPoint = "GetWindowLongPtrW")] static extern IntPtr GetWindowLongPtr(IntPtr h, int idx);
    [DllImport("dwmapi.dll")] static extern int DwmGetWindowAttribute(IntPtr h, int attr, out int val, int size);
    [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr h);
    [DllImport("user32.dll")] static extern bool BringWindowToTop(IntPtr h);
    [DllImport("user32.dll")] static extern IntPtr SendMessageTimeoutW(IntPtr h, uint msg, IntPtr w, IntPtr l, uint flags, uint ms, out IntPtr result);
    [DllImport("user32.dll")] static extern bool AttachThreadInput(uint a, uint b, bool attach);
    [DllImport("kernel32.dll")] static extern uint GetCurrentThreadId();
    [DllImport("user32.dll")] static extern void keybd_event(byte vk, byte scan, uint flags, UIntPtr extra);

    public static List<WinInfo> List() {
      Dpi.Aware();
      List<WinInfo> res = new List<WinInfo>();
      Dictionary<uint, string> names = new Dictionary<uint, string>();
      IntPtr fg = GetForegroundWindow();
      EnumWindows(delegate (IntPtr h, IntPtr l) {
        if (!IsWindowVisible(h)) return true;
        if (GetWindow(h, 4) != IntPtr.Zero) return true; // owned (dialogs, popups)
        long ex = GetWindowLongPtr(h, -20).ToInt64();
        if ((ex & 0x80) != 0) return true; // WS_EX_TOOLWINDOW
        int cloaked = 0;
        if (DwmGetWindowAttribute(h, 14, out cloaked, 4) == 0 && cloaked != 0) return true;
        int len = GetWindowTextLengthW(h);
        if (len <= 0) return true;
        StringBuilder sb = new StringBuilder(len + 2);
        GetWindowTextW(h, sb, sb.Capacity);
        string title = sb.ToString();
        if (title == "Program Manager") return true;
        uint pid;
        GetWindowThreadProcessId(h, out pid);
        string pn;
        if (!names.TryGetValue(pid, out pn)) {
          try { pn = Process.GetProcessById((int)pid).ProcessName; } catch (Exception) { pn = "?"; }
          names[pid] = pn;
        }
        WinInfo w = new WinInfo();
        w.Hwnd = h.ToInt64(); w.Pid = (int)pid; w.Process = pn; w.Title = title; w.Minimized = IsIconic(h); w.Foreground = h == fg;
        res.Add(w);
        return true;
      }, IntPtr.Zero);
      return res;
    }

    public static string ForegroundTitle() {
      IntPtr h = GetForegroundWindow();
      if (h == IntPtr.Zero) return "";
      StringBuilder sb = new StringBuilder(512);
      GetWindowTextW(h, sb, sb.Capacity);
      return sb.ToString();
    }

    public static string Focus(long hwnd) {
      IntPtr h = new IntPtr(hwnd);
      if (!IsWindow(h)) return "gone";
      // No ShowWindow: this worker starts hidden, and Windows applies that start state to a process's FIRST ShowWindow
      // call, whichever window it's for (a first focus_window hid the user's window). SC_RESTORE restores without it.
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
      try {
        BringWindowToTop(h);
        SetForegroundWindow(h);
      } finally {
        if (a1) AttachThreadInput(me, fgThread, false);
        if (a2) AttachThreadInput(me, target, false);
      }
      if (GetForegroundWindow() != h) {
        // Foreground lock: a synthetic ALT press makes this process the last input source.
        keybd_event(0x12, 0, 0, UIntPtr.Zero);
        SetForegroundWindow(h);
        keybd_event(0x12, 0, 2, UIntPtr.Zero);
        BringWindowToTop(h);
      }
      return GetForegroundWindow() == h ? "ok" : "partial";
    }
  }

  public static class Input {
    [StructLayout(LayoutKind.Sequential)] struct MOUSEINPUT { public int dx; public int dy; public uint mouseData; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }
    [StructLayout(LayoutKind.Sequential)] struct KEYBDINPUT { public ushort wVk; public ushort wScan; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }
    [StructLayout(LayoutKind.Explicit)] struct INPUTUNION { [FieldOffset(0)] public MOUSEINPUT mi; [FieldOffset(0)] public KEYBDINPUT ki; }
    [StructLayout(LayoutKind.Sequential)] struct INPUT { public uint type; public INPUTUNION u; }
    [DllImport("user32.dll", SetLastError = true)] static extern uint SendInput(uint n, INPUT[] inputs, int size);
    [DllImport("user32.dll")] static extern void keybd_event(byte vk, byte scan, uint flags, UIntPtr extra);
    [DllImport("user32.dll")] static extern short GetAsyncKeyState(int vk);

    static INPUT Make(ushort vk, ushort scan, uint flags) {
      INPUT i = new INPUT();
      i.type = 1;
      i.u.ki.wVk = vk; i.u.ki.wScan = scan; i.u.ki.dwFlags = flags;
      return i;
    }
    static void AddVk(List<INPUT> l, ushort vk) { l.Add(Make(vk, 0, 0)); l.Add(Make(vk, 0, 2)); }

    /** Wait (up to maxMs) until Ctrl/Alt/Shift/Win are released so typed text is not turned into shortcuts. */
    public static bool WaitModifiersUp(int maxMs) {
      int[] mods = new int[] { 0x10, 0x11, 0x12, 0x5B, 0x5C };
      int waited = 0;
      while (waited < maxMs) {
        bool any = false;
        foreach (int m in mods) if ((GetAsyncKeyState(m) & 0x8000) != 0) { any = true; break; }
        if (!any) return true;
        Thread.Sleep(25); waited += 25;
      }
      return false;
    }

    public static int TypeText(string text, bool enter) {
      List<INPUT> l = new List<INPUT>();
      foreach (char c in text) {
        if (c == '\r') continue;
        if (c == '\n') { AddVk(l, 0x0D); continue; }
        if (c == '\t') { AddVk(l, 0x09); continue; }
        l.Add(Make(0, c, 4)); l.Add(Make(0, c, 4 | 2)); // KEYEVENTF_UNICODE, |KEYUP
      }
      if (enter) AddVk(l, 0x0D);
      int size = Marshal.SizeOf(typeof(INPUT));
      int sent = 0;
      const int chunk = 64;
      for (int i = 0; i < l.Count; i += chunk) {
        INPUT[] part = l.GetRange(i, Math.Min(chunk, l.Count - i)).ToArray();
        sent += (int)SendInput((uint)part.Length, part, size);
        Thread.Sleep(8);
      }
      return sent;
    }

    public static void Key(byte vk) {
      keybd_event(vk, 0, 1, UIntPtr.Zero);      // KEYEVENTF_EXTENDEDKEY
      keybd_event(vk, 0, 1 | 2, UIntPtr.Zero);  // | KEYEVENTF_KEYUP
    }
  }

  public static class Launch {
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    struct STARTUPINFO {
      public int cb; public string lpReserved; public string lpDesktop; public string lpTitle;
      public int dwX, dwY, dwXSize, dwYSize, dwXCountChars, dwYCountChars, dwFillAttribute, dwFlags;
      public short wShowWindow, cbReserved2; public IntPtr lpReserved2, hStdInput, hStdOutput, hStdError;
    }
    [StructLayout(LayoutKind.Sequential)]
    struct PROCESS_INFORMATION { public IntPtr hProcess, hThread; public int dwProcessId, dwThreadId; }
    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    static extern bool CreateProcessW(string app, StringBuilder cmd, IntPtr pa, IntPtr ta, bool inherit, uint flags, IntPtr env, string cwd, ref STARTUPINFO si, out PROCESS_INFORMATION pi);
    [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr h);
    // Start a process OUTSIDE the desktop app's kill-on-close job, so things Argus opens outlive Argus.
    // Returns 0 on success, else the Win32 error (5 = this job doesn't allow breakaway).
    public static int Detached(string exe, string cmdline) {
      var si = new STARTUPINFO();
      si.cb = Marshal.SizeOf(typeof(STARTUPINFO));
      PROCESS_INFORMATION pi;
      const uint flags = 0x01000000 | 0x08000000; // CREATE_BREAKAWAY_FROM_JOB | CREATE_NO_WINDOW
      if (!CreateProcessW(exe, new StringBuilder(cmdline), IntPtr.Zero, IntPtr.Zero, false, flags, IntPtr.Zero, null, ref si, out pi)) return Marshal.GetLastWin32Error();
      CloseHandle(pi.hThread);
      CloseHandle(pi.hProcess);
      return 0;
    }
  }

  public static class Power {
    [DllImport("powrprof.dll", SetLastError = true)] static extern bool SetSuspendState(bool hibernate, bool force, bool disableWakeEvent);
    public static bool Sleep() { return SetSuspendState(false, false, false); }
  }
}
`;

const NATIVE_HASH = createHash("sha1").update(NATIVE_CS).digest("hex").slice(0, 12);
let cacheDir = path.join(os.tmpdir(), "jarvis-cache");

/** Where the compiled native helper DLL is cached (default %TEMP%\jarvis-cache). */
export function setPsCacheDir(dir: string): void {
  cacheDir = dir;
}

/** Where compiled helper DLLs are cached (other workers with their own C#, e.g. src/screen, use it too). */
export function psCacheDir(): string {
  return cacheDir;
}

function helperScript(h: PsHelper): string {
  if (h === "forms") return "Add-Type -AssemblyName System.Drawing, System.Windows.Forms\n";
  const dll = path.join(cacheDir, `jarvis-native-${NATIVE_HASH}.dll`);
  // Load the cached DLL if present; otherwise compile it (to the cache when possible) and load.
  return `if (-not ('JarvisNative.Win' -as [type])) {
  $__dll = ${psq(dll)}
  if (Test-Path -LiteralPath $__dll) { try { Add-Type -LiteralPath $__dll } catch { } }
  if (-not ('JarvisNative.Win' -as [type])) {
    $__src = ${psq(NATIVE_CS)}
    try {
      [void][IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($__dll))
      $__tmp = $__dll + '.' + $PID + '.tmp'
      Add-Type -TypeDefinition $__src -OutputAssembly $__tmp -OutputType Library
      Move-Item -LiteralPath $__tmp -Destination $__dll -Force -ErrorAction SilentlyContinue
      if (Test-Path -LiteralPath $__dll) { Add-Type -LiteralPath $__dll } else { Add-Type -LiteralPath $__tmp }
    } catch { }
    if (-not ('JarvisNative.Win' -as [type])) { Add-Type -TypeDefinition $__src }
  }
  [JarvisNative.Dpi]::Aware()
}
`;
}

const PRELUDE =
  "$ProgressPreference='SilentlyContinue';$ErrorActionPreference='Stop';" +
  "[Console]::OutputEncoding=New-Object System.Text.UTF8Encoding $false;$OutputEncoding=[Console]::OutputEncoding\n";

function bootScript(tag: string): string {
  return (
    PRELUDE +
    `$__in = [Console]::In
while ($true) {
  $__line = $__in.ReadLine()
  if ($null -eq $__line) { break }
  if ($__line.Length -eq 0) { continue }
  $__sp = $__line.IndexOf(' ')
  if ($__sp -lt 1) { continue }
  $__id = $__line.Substring(0, $__sp)
  $__st = 'ok'
  try {
    $__code = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($__line.Substring($__sp + 1)))
    $__o = @(& ([ScriptBlock]::Create($__code)))
    $__r = ($__o | ForEach-Object { if ($_ -is [string]) { $_ } else { ($_ | Out-String -Width 4096).TrimEnd() } }) -join "\`n"
  } catch {
    $__st = 'err'
    $__r = $_.Exception.Message
  }
  [Console]::Out.WriteLine('${tag} ' + $__id + ' ' + $__st + ' ' + [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes([string]$__r)))
  [Console]::Out.Flush()
}
`
  );
}

interface Job {
  id: string;
  script: string;
  opts: PsCallOptions;
  resolve: (s: string) => void;
  reject: (e: Error) => void;
  timer?: NodeJS.Timeout;
  onAbort?: () => void;
  started: boolean;
}

export class PsWorker {
  private child: ChildProcess | null = null;
  private tag = "";
  private buf = "";
  private queue: Job[] = [];
  private current: Job | null = null;
  private idleTimer: NodeJS.Timeout | null = null;
  private seq = 0;
  private spawnFailures = 0;
  private disabledUntil = 0;
  private log: Logger;
  readonly idleMs: number;

  constructor(opts: { idleMs?: number; log?: Logger } = {}) {
    // 90 s (was 5 min): each worker holds ~85 MB (~67 MB private); starting one again costs ~0.3 s (+~45 ms for the
    // native helper from its cached DLL), measured 2026-12-08. A follow-up within 90 s still finds it warm.
    this.idleMs = opts.idleMs ?? 90_000;
    this.log = opts.log ?? createLogger("psworker");
  }

  setLogger(log: Logger): void {
    this.log = log;
  }

  /** Run a script; resolves with its output (strings joined by newlines, objects via Out-String). */
  run(script: string, opts: PsCallOptions = {}): Promise<string> {
    return new Promise<string>((resolve, reject) => {
      if (opts.signal?.aborted) {
        reject(new PsError("Cancelled"));
        return;
      }
      const job: Job = { id: String(++this.seq), script, opts, resolve, reject, started: false };
      if (opts.signal) {
        job.onAbort = () => {
          if (!job.started) {
            this.queue = this.queue.filter((j) => j !== job);
            this.settle(job, new PsError("Cancelled"));
          } else if (this.current === job) {
            this.kill("aborted");
            this.current = null;
            this.settle(job, new PsError("Cancelled"));
            this.pump();
          }
        };
        opts.signal.addEventListener("abort", job.onAbort, { once: true });
      }
      this.queue.push(job);
      this.pump();
    });
  }

  /** Run a script whose output is JSON (e.g. ends with `| ConvertTo-Json -Compress`). Empty output → null. */
  async json<T = unknown>(script: string, opts: PsCallOptions = {}): Promise<T> {
    const out = (await this.run(script, opts)).trim();
    if (!out) return null as T;
    try {
      return JSON.parse(out) as T;
    } catch {
      throw new PsError(`PowerShell returned unexpected output: ${out.slice(0, 200)}`);
    }
  }

  /** Spawn the worker (and optionally load helpers) ahead of time. */
  async warm(needs: PsHelper[] = []): Promise<void> {
    await this.run("1", { needs, timeoutMs: 30_000 }).catch(() => {});
  }

  get alive(): boolean {
    return this.child !== null;
  }

  dispose(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = null;
    for (const j of this.queue.splice(0)) this.settle(j, new PsError("PowerShell worker stopped"));
    if (this.current) this.settle(this.current, new PsError("PowerShell worker stopped"));
    this.current = null;
    this.shutdown();
  }

  // ───────────── internals ─────────────

  private settle(job: Job, err: Error | null, value = ""): void {
    if (job.timer) clearTimeout(job.timer);
    job.timer = undefined;
    if (job.onAbort) job.opts.signal?.removeEventListener("abort", job.onAbort);
    job.onAbort = undefined;
    if (err) job.reject(err);
    else job.resolve(value);
  }

  private compose(job: Job): string {
    let s = "";
    for (const h of new Set(job.opts.needs ?? [])) s += helperScript(h);
    return s + job.script;
  }

  private pump(): void {
    if (this.current || this.queue.length === 0) return;
    const job = this.queue.shift()!;
    this.current = job;
    job.started = true;
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = null;
    this.setRef(true);

    if (Date.now() < this.disabledUntil || !this.ensure()) {
      this.current = null;
      void this.oneShot(job).finally(() => this.pump());
      return;
    }
    const timeoutMs = job.opts.timeoutMs ?? 15_000;
    job.timer = setTimeout(() => {
      if (this.current !== job) return;
      this.log.warn("PowerShell worker call timed out; restarting worker", { timeoutMs });
      this.kill("timeout");
      this.current = null;
      this.settle(job, new PsError(`Timed out after ${Math.round(timeoutMs / 1000)} s`, true));
      this.pump();
    }, timeoutMs);
    const payload = Buffer.from(this.compose(job), "utf8").toString("base64");
    try {
      this.child!.stdin!.write(`${job.id} ${payload}\n`);
    } catch (e) {
      this.onCrash(`stdin write failed: ${(e as Error).message}`);
    }
  }

  private async oneShot(job: Job): Promise<void> {
    try {
      const r = await powershell(this.compose(job), { timeoutMs: job.opts.timeoutMs ?? 15_000, signal: job.opts.signal });
      if (r.timedOut) this.settle(job, new PsError(`Timed out after ${Math.round((job.opts.timeoutMs ?? 15_000) / 1000)} s`, true));
      else if (job.opts.signal?.aborted) this.settle(job, new PsError("Cancelled"));
      else if (r.code !== 0) this.settle(job, new PsError(cleanPsError(r.stderr) || `PowerShell exited with ${r.code}`));
      else this.settle(job, null, r.stdout.replace(/\r\n/g, "\n").replace(/\n+$/, ""));
    } catch (e) {
      this.settle(job, new PsError((e as Error).message));
    }
  }

  private ensure(): boolean {
    if (this.child) return true;
    this.tag = "\u0001JVW" + randomBytes(6).toString("hex");
    const enc = Buffer.from(bootScript(this.tag), "utf16le").toString("base64");
    let child: ChildProcess;
    try {
      child = spawn(
        "powershell.exe",
        ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-WindowStyle", "Hidden", "-EncodedCommand", enc],
        { windowsHide: true, stdio: ["pipe", "pipe", "pipe"] },
      );
    } catch (e) {
      this.noteSpawnFailure((e as Error).message);
      return false;
    }
    this.child = child;
    this.buf = "";
    child.stdout!.setEncoding("utf8");
    child.stderr!.setEncoding("utf8");
    child.stdout!.on("data", (d: string) => this.onData(d));
    child.stderr!.on("data", () => {}); // CLIXML noise from Write-Host etc.; errors arrive via the tagged line
    child.stdin!.on("error", () => {});
    child.on("error", (e) => {
      if (this.child === child) {
        this.noteSpawnFailure(e.message);
        this.onCrash(e.message);
      }
    });
    child.on("exit", (code) => {
      if (this.child === child) this.onCrash(`exited with code ${code}`);
    });
    return true;
  }

  private noteSpawnFailure(msg: string): void {
    this.spawnFailures++;
    this.log.warn("PowerShell worker failed", { error: msg, failures: this.spawnFailures });
    if (this.spawnFailures >= 3) this.disabledUntil = Date.now() + 10 * 60_000;
  }

  private onCrash(why: string): void {
    this.child = null;
    const job = this.current;
    this.current = null;
    if (job) {
      // Crashed mid-call (not a timeout/abort, those detach first): retry once one-shot.
      if (job.timer) clearTimeout(job.timer);
      job.timer = undefined;
      this.log.warn("PowerShell worker died mid-call; falling back to one-shot", { why });
      void this.oneShot(job).finally(() => this.pump());
      return;
    }
    this.pump();
  }

  private onData(d: string): void {
    this.buf += d;
    let i: number;
    while ((i = this.buf.indexOf("\n")) >= 0) {
      const line = this.buf.slice(0, i).trimEnd();
      this.buf = this.buf.slice(i + 1);
      const k = line.indexOf(this.tag);
      if (k < 0) continue;
      const [id, st, b64] = line.slice(k + this.tag.length + 1).split(" ");
      const job = this.current;
      if (!job || job.id !== id) continue;
      this.current = null;
      this.spawnFailures = 0;
      const text = Buffer.from(b64 ?? "", "base64").toString("utf8");
      if (st === "ok") this.settle(job, null, text);
      else this.settle(job, new PsError(text.trim() || "PowerShell error"));
      this.scheduleIdle();
      this.pump();
    }
    if (this.buf.length > 64 * 1024 * 1024) this.buf = ""; // runaway stray output guard
  }

  private scheduleIdle(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    if (this.current || this.queue.length) return;
    // While idle, don't keep the Node process alive just for the worker.
    this.setRef(false);
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      if (!this.current && this.queue.length === 0) this.shutdown();
    }, this.idleMs);
    this.idleTimer.unref();
  }

  private setRef(on: boolean): void {
    const c = this.child;
    if (!c) return;
    for (const s of [c.stdin, c.stdout, c.stderr] as unknown as ({ ref?(): void; unref?(): void } | null)[]) {
      if (on) s?.ref?.();
      else s?.unref?.();
    }
    if (on) c.ref();
    else c.unref();
  }

  private kill(why: string): void {
    const c = this.child;
    this.child = null;
    if (!c) return;
    this.log.debug("killing PowerShell worker", { why });
    try {
      c.kill();
    } catch {}
  }

  private shutdown(): void {
    const c = this.child;
    this.child = null;
    if (!c) return;
    try {
      c.stdin!.end();
    } catch {}
    const t = setTimeout(() => {
      try {
        c.kill();
      } catch {}
    }, 2000);
    t.unref();
    c.once("exit", () => clearTimeout(t));
  }
}

/** Shared worker for tools. */
export const psw = new PsWorker();

/**
 * ShellExecute a target (app shortcut, document, URL) so the launched program is NOT a member of the
 * desktop app's kill-on-close job — closing Argus must not close the user's browser or apps.
 * A hidden broker PowerShell is created with CREATE_BREAKAWAY_FROM_JOB and runs Start-Process; if the
 * current job forbids breakaway (dev runs, nested jobs) it falls back to an in-job Start-Process.
 */
export async function shellOpenDetached(target: string, opts: { timeoutMs?: number; signal?: AbortSignal } = {}): Promise<void> {
  const inner = Buffer.from(`Start-Process -FilePath ${psq(target)}`, "utf16le").toString("base64");
  await psw.run(
    `$__ps = Join-Path $env:SystemRoot 'System32\\WindowsPowerShell\\v1.0\\powershell.exe'
$__r = [JarvisNative.Launch]::Detached($__ps, ('"' + $__ps + '" -NoProfile -NonInteractive -WindowStyle Hidden -EncodedCommand ${inner}'))
if ($__r -ne 0) { Start-Process -FilePath ${psq(target)} }`,
    { timeoutMs: opts.timeoutMs ?? 15_000, signal: opts.signal, needs: ["native"] },
  );
}

process.once("exit", () => {
  psw.dispose();
});
