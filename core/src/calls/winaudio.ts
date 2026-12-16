/**
 * Windows audio endpoints for Argus calls (Core Audio through a small C# helper in PowerShell).
 *
 * Phone Link plays the other person on the default *communications* speaker and records from the default
 * microphone; it has no device picker of its own. For the length of a call Argus makes VB-Audio Virtual
 * Cable's "CABLE Output" the default microphone (console, multimedia and communications roles), so whatever
 * Argus plays into "CABLE Input" is what the other person hears. The previous defaults are saved to a file
 * first and put back when the call ends — or on the next start if Argus was closed mid-call.
 *
 * Setting the default device uses IPolicyConfig: undocumented, but the same interface the Sound control
 * panel and tools like SoundSwitch use, stable since Windows 7.
 */
import fs from "node:fs";
import path from "node:path";
import { powershellJson, psq } from "../util/proc.ts";

export interface Endpoint {
  id: string;
  name: string;
  flow: "render" | "capture";
}

export interface EndpointState {
  endpoints: Endpoint[];
  /** Default device ids per role. */
  render: { console: string | null; comms: string | null; multimedia?: string | null };
  capture: { console: string | null; comms: string | null; multimedia?: string | null };
}

const CS = String.raw`
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;

namespace JarvisCallAudio {
  [StructLayout(LayoutKind.Sequential)] public struct PropertyKey { public Guid fmtid; public int pid; }
  [StructLayout(LayoutKind.Explicit)] public struct PropVariant {
    [FieldOffset(0)] public short vt;
    [FieldOffset(8)] public IntPtr p;
    [FieldOffset(16)] public IntPtr p2;
  }
  [Guid("886d8eeb-8cf2-4446-8d02-cdba1dbdcf99"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown), ComImport]
  interface IPropertyStore {
    int GetCount(out int c);
    int GetAt(int i, out PropertyKey k);
    int GetValue(ref PropertyKey k, out PropVariant v);
  }
  [Guid("D666063F-1587-4E43-81F1-B948E807363F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown), ComImport]
  interface IMMDevice {
    int Activate(ref Guid iid, int clsCtx, IntPtr p, [MarshalAs(UnmanagedType.IUnknown)] out object o);
    int OpenPropertyStore(int access, out IPropertyStore store);
    int GetId([MarshalAs(UnmanagedType.LPWStr)] out string id);
    int GetState(out int state);
  }
  [Guid("0BD7A1BE-7A1A-44DB-8397-CC5392387B5E"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown), ComImport]
  interface IMMDeviceCollection {
    int GetCount(out int c);
    int Item(int i, out IMMDevice d);
  }
  [Guid("A95664D2-9614-4F35-A746-DE8DB63617E6"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown), ComImport]
  interface IMMDeviceEnumerator {
    int EnumAudioEndpoints(int flow, int mask, out IMMDeviceCollection devices);
    int GetDefaultAudioEndpoint(int flow, int role, out IMMDevice endpoint);
    int GetDevice([MarshalAs(UnmanagedType.LPWStr)] string id, out IMMDevice device);
  }
  [Guid("5CDF2C82-841E-4546-9722-0CF74078229A"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown), ComImport]
  interface IAudioEndpointVolume {
    int RegisterControlChangeNotify(IntPtr p); int UnregisterControlChangeNotify(IntPtr p);
    int GetChannelCount(out uint c);
    int SetMasterVolumeLevel(float l, ref Guid ctx); int SetMasterVolumeLevelScalar(float l, ref Guid ctx);
    int GetMasterVolumeLevel(out float l); int GetMasterVolumeLevelScalar(out float l);
    int SetChannelVolumeLevel(uint c, float l, ref Guid ctx); int SetChannelVolumeLevelScalar(uint c, float l, ref Guid ctx);
    int GetChannelVolumeLevel(uint c, out float l); int GetChannelVolumeLevelScalar(uint c, out float l);
    int SetMute([MarshalAs(UnmanagedType.Bool)] bool m, ref Guid ctx); int GetMute([MarshalAs(UnmanagedType.Bool)] out bool m);
  }
  [ComImport, Guid("BCDE0395-E52F-467C-8E3D-C4579291692E")] class MMDeviceEnumeratorCom { }
  [Guid("f8679f50-850a-41cf-9c72-430f290290c8"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown), ComImport]
  interface IPolicyConfig {
    int GetMixFormat(); int GetDeviceFormat(); int ResetDeviceFormat(); int SetDeviceFormat();
    int GetProcessingPeriod(); int SetProcessingPeriod(); int GetShareMode(); int SetShareMode();
    int GetPropertyValue(); int SetPropertyValue();
    int SetDefaultEndpoint([MarshalAs(UnmanagedType.LPWStr)] string id, int role);
    int SetEndpointVisibility();
  }
  [ComImport, Guid("870af99c-171d-4f9e-af0d-e63df40c2bc9")] class PolicyConfigCom { }
  [Guid("77AA99A0-1BD6-484F-8BC7-2C654C9A9B6F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown), ComImport]
  interface IAudioSessionManager2 {
    int GetAudioSessionControl(IntPtr a, int f, out IntPtr c); int GetSimpleAudioVolume(IntPtr a, int f, out IntPtr v);
    int GetSessionEnumerator(out IAudioSessionEnumerator e);
  }
  [Guid("E2F5BB11-0570-40CA-ACDD-3AA01277DEE8"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown), ComImport]
  interface IAudioSessionEnumerator { int GetCount(out int c); int GetSession(int i, out IAudioSessionControl2 s); }
  [Guid("bfb7ff88-7239-4fc9-8fa2-07c950be9c6d"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown), ComImport]
  interface IAudioSessionControl2 {
    int GetState(out int s); int GetDisplayName(out IntPtr n); int SetDisplayName(IntPtr a, IntPtr b);
    int GetIconPath(out IntPtr p); int SetIconPath(IntPtr a, IntPtr b); int GetGroupingParam(out Guid g); int SetGroupingParam(IntPtr a, IntPtr b);
    int RegisterAudioSessionNotification(IntPtr a); int UnregisterAudioSessionNotification(IntPtr a);
    int GetSessionIdentifier(out IntPtr s); int GetSessionInstanceIdentifier(out IntPtr s); int GetProcessId(out uint pid);
  }

  public class Ep { public string id; public string name; public string flow; }
  public class Level { public bool muted; public float volume; public bool listen; }
  public class State {
    public List<Ep> endpoints = new List<Ep>();
    public string renderConsole, renderComms, captureConsole, captureComms, renderMultimedia, captureMultimedia;
  }

  public static class Api {
    static IMMDeviceEnumerator En() { return (IMMDeviceEnumerator)(new MMDeviceEnumeratorCom()); }
    static string Name(IMMDevice d) {
      IPropertyStore ps;
      if (d.OpenPropertyStore(0, out ps) != 0) return null;
      PropertyKey k = new PropertyKey { fmtid = new Guid("a45c254e-df1c-4efd-8020-67d146a850e0"), pid = 14 };
      PropVariant v;
      if (ps.GetValue(ref k, out v) != 0 || v.vt != 31) return null;
      return Marshal.PtrToStringUni(v.p);
    }
    static string DefaultId(IMMDeviceEnumerator en, int flow, int role) {
      IMMDevice d;
      if (en.GetDefaultAudioEndpoint(flow, role, out d) != 0 || d == null) return null;
      string id; d.GetId(out id); return id;
    }
    public static State Get() {
      var en = En();
      var s = new State();
      for (int flow = 0; flow < 2; flow++) {
        IMMDeviceCollection col;
        if (en.EnumAudioEndpoints(flow, 1, out col) != 0) continue;
        int n; col.GetCount(out n);
        for (int i = 0; i < n; i++) {
          IMMDevice d; if (col.Item(i, out d) != 0) continue;
          string id; d.GetId(out id);
          s.endpoints.Add(new Ep { id = id, name = Name(d) ?? id, flow = flow == 0 ? "render" : "capture" });
        }
      }
      s.renderConsole = DefaultId(en, 0, 0); s.renderComms = DefaultId(en, 0, 2);
      s.captureConsole = DefaultId(en, 1, 0); s.captureComms = DefaultId(en, 1, 2);
      s.renderMultimedia = DefaultId(en, 0, 1); s.captureMultimedia = DefaultId(en, 1, 1);
      return s;
    }
    static IAudioEndpointVolume Vol(string id) {
      IMMDevice d;
      Marshal.ThrowExceptionForHR(En().GetDevice(id, out d));
      Guid iid = typeof(IAudioEndpointVolume).GUID;
      object o;
      Marshal.ThrowExceptionForHR(d.Activate(ref iid, 23, IntPtr.Zero, out o));
      return (IAudioEndpointVolume)o;
    }
    // A render endpoint's mute and volume; with fix, unmute it and raise a very low volume.
    public static Level RenderLevel(string id, bool fix) {
      var v = Vol(id);
      var l = new Level();
      v.GetMute(out l.muted); v.GetMasterVolumeLevelScalar(out l.volume);
      if (fix) {
        Guid ctx = Guid.Empty;
        if (l.muted) { Marshal.ThrowExceptionForHR(v.SetMute(false, ref ctx)); l.muted = false; }
        if (l.volume < 0.5f) { Marshal.ThrowExceptionForHR(v.SetMasterVolumeLevelScalar(1.0f, ref ctx)); l.volume = 1.0f; }
      }
      return l;
    }
    // "Listen to this device" on a capture endpoint (it would play that microphone on the speakers).
    public static bool ListenOn(string id) {
      IMMDevice d;
      if (En().GetDevice(id, out d) != 0) return false;
      IPropertyStore ps;
      if (d.OpenPropertyStore(0, out ps) != 0) return false;
      PropertyKey k = new PropertyKey { fmtid = new Guid("24dbb0fc-9311-4b3d-9cf0-18ff155639d4"), pid = 1 };
      PropVariant v;
      if (ps.GetValue(ref k, out v) != 0 || v.vt != 11) return false;
      return (short)(v.p.ToInt64() & 0xFFFF) != 0;
    }
    // Processes with an active (running) audio session on an endpoint: for a microphone, who is recording from it now.
    public static uint[] ActivePids(string id) {
      IMMDevice d;
      Marshal.ThrowExceptionForHR(En().GetDevice(id, out d));
      Guid iid = typeof(IAudioSessionManager2).GUID;
      object o;
      Marshal.ThrowExceptionForHR(d.Activate(ref iid, 23, IntPtr.Zero, out o));
      IAudioSessionEnumerator e;
      Marshal.ThrowExceptionForHR(((IAudioSessionManager2)o).GetSessionEnumerator(out e));
      int n; e.GetCount(out n);
      var pids = new List<uint>();
      for (int i = 0; i < n; i++) {
        IAudioSessionControl2 c; if (e.GetSession(i, out c) != 0 || c == null) continue;
        int st; if (c.GetState(out st) != 0 || st != 1) continue;
        uint pid; if (c.GetProcessId(out pid) == 0) pids.Add(pid);
      }
      return pids.ToArray();
    }
    public static void SetDefault(string id, int role) {
      var pc = (IPolicyConfig)(new PolicyConfigCom());
      Marshal.ThrowExceptionForHR(pc.SetDefaultEndpoint(id, role));
    }
  }
}
`;

const PRELUDE = `if (-not ('JarvisCallAudio.Api' -as [type])) { Add-Type -TypeDefinition @'\n${CS}\n'@ }\n`;

interface RawState {
  endpoints: { id: string; name: string; flow: string }[];
  renderConsole: string | null;
  renderComms: string | null;
  captureConsole: string | null;
  captureComms: string | null;
  renderMultimedia?: string | null;
  captureMultimedia?: string | null;
}

export async function getEndpoints(): Promise<EndpointState> {
  const raw = await powershellJson<RawState>(`${PRELUDE}[JarvisCallAudio.Api]::Get() | ConvertTo-Json -Compress -Depth 4`, { timeoutMs: 30_000 });
  return {
    endpoints: (raw?.endpoints ?? []).map((e) => ({ id: e.id, name: e.name, flow: e.flow === "capture" ? "capture" : "render" })),
    render: { console: raw?.renderConsole ?? null, comms: raw?.renderComms ?? null, multimedia: raw?.renderMultimedia ?? null },
    capture: { console: raw?.captureConsole ?? null, comms: raw?.captureComms ?? null, multimedia: raw?.captureMultimedia ?? null },
  };
}

/** The programs (exe names, lower case, no ".exe") recording from or playing on an endpoint right now. */
export async function activeApps(id: string): Promise<string[]> {
  const raw = await powershellJson<string[] | string>(
    `${PRELUDE}$p = [JarvisCallAudio.Api]::ActivePids(${psq(id)})
@($p | ForEach-Object { $x = Get-Process -Id $_ -ErrorAction SilentlyContinue; if ($x) { $x.ProcessName.ToLower() } else { "pid$_" } }) | ConvertTo-Json -Compress`,
    { timeoutMs: 30_000 },
  );
  return raw == null ? [] : Array.isArray(raw) ? raw : [raw];
}

/**
 * Make `id` the default for `roles` only if nothing but Argus (exe names starting "argus", or "jarvis" for an app not yet updated, as AudioGuard counts)
 * is recording from or playing on any of `watch` at that moment: the look and the switch in one PowerShell run, so a
 * program that starts recording from the default mic just before the switch isn't handed the new one. False = not set.
 */
export async function setDefaultIfQuiet(id: string, roles: number[], watch: string[]): Promise<boolean> {
  const calls = roles.map((r) => `  [JarvisCallAudio.Api]::SetDefault(${psq(id)}, ${r})`).join("\n");
  const raw = await powershellJson<{ set?: boolean }>(
    `${PRELUDE}$busy = $false
foreach ($w in @(${watch.map(psq).join(", ")})) {
  foreach ($p in [JarvisCallAudio.Api]::ActivePids($w)) {
    $x = Get-Process -Id $p -ErrorAction SilentlyContinue
    if (-not $x -or ($x.ProcessName -notlike 'argus*' -and $x.ProcessName -notlike 'jarvis*')) { $busy = $true }
  }
}
if ($busy) { '{"set":false}' } else {
${calls}
  '{"set":true}'
}`,
    { timeoutMs: 30_000 },
  );
  return raw?.set === true;
}

/** Roles: 0 console, 1 multimedia, 2 communications. */
export async function setDefault(id: string, roles: number[]): Promise<void> {
  const calls = roles.map((r) => `[JarvisCallAudio.Api]::SetDefault(${psq(id)}, ${r})`).join("\n");
  await powershellJson(`${PRELUDE}${calls}\n'"ok"'`, { timeoutMs: 30_000 });
}

/** VB-CABLE's two ends: what Argus plays into, and the microphone Phone Link should use. */
export function findCable(eps: Endpoint[]): { input: Endpoint; output: Endpoint } | null {
  const input = eps.find((e) => e.flow === "render" && /^CABLE Input\b/i.test(e.name)) ?? eps.find((e) => e.flow === "render" && /VB-Audio Virtual Cable/i.test(e.name));
  const output = eps.find((e) => e.flow === "capture" && /^CABLE Output\b/i.test(e.name)) ?? eps.find((e) => e.flow === "capture" && /VB-Audio Virtual Cable/i.test(e.name));
  return input && output ? { input, output } : null;
}

export interface CallRouting {
  /** Render device whose loopback carries the other person (Phone Link's speaker). Left out for Google Voice
   *  in the browser, where Argus hears the other person from inside the page. */
  loopback?: string;
  /** Render device Argus plays into (VB-CABLE "CABLE Input"). */
  uplink: string;
}

export const RESTORE_FILE = "call-audio-restore.json";

interface Saved {
  captureConsole: string | null;
  captureComms: string | null;
  at: number;
}

/**
 * Point the default microphone at CABLE Output for a call. Returns the routing for the desktop bridge.
 * Throws a readable error when VB-CABLE isn't installed or the speaker side would loop back into the call.
 */
export async function routeForCall(dataDir: string): Promise<CallRouting> {
  const st = await getEndpoints();
  const cable = findCable(st.endpoints);
  if (!cable) throw new Error("VB-Audio Virtual Cable isn't installed on this PC. Install it from vb-audio.com/Cable (free), then try again.");
  const speakerId = st.render.comms ?? st.render.console;
  const speaker = st.endpoints.find((e) => e.id === speakerId);
  if (!speaker) throw new Error("This PC has no default speaker for Phone Link to play the call on.");
  if (speaker.id === cable.input.id) throw new Error("Your default speaker is set to CABLE Input, which would loop the call back into itself. Set your normal speakers as the default output, then try again.");
  const saved: Saved = { captureConsole: st.capture.console, captureComms: st.capture.comms, at: Date.now() };
  // Save first: if Argus dies mid-call, the next start puts the user's microphone back.
  if (saved.captureConsole !== cable.output.id || saved.captureComms !== cable.output.id) {
    fs.writeFileSync(path.join(dataDir, RESTORE_FILE), JSON.stringify(saved));
    await setDefault(cable.output.id, [0, 1, 2]);
  }
  return { loopback: speaker.name, uplink: cable.input.name };
}

/** Put the user's microphone back (after a call, or at startup after a crash). Never throws. */
export async function restoreAfterCall(dataDir: string): Promise<boolean> {
  const file = path.join(dataDir, RESTORE_FILE);
  let saved: Saved;
  try {
    saved = JSON.parse(fs.readFileSync(file, "utf8")) as Saved;
  } catch {
    return false;
  }
  try {
    if (saved.captureConsole) await setDefault(saved.captureConsole, [0, 1]);
    if (saved.captureComms) await setDefault(saved.captureComms, [2]);
  } catch {
    return false; // keep the file: try again next time
  }
  try {
    fs.unlinkSync(file);
  } catch {}
  return true;
}

export interface CableState {
  installed: boolean;
  /** Render endpoint Argus plays into ("CABLE Input"). */
  inputName?: string;
  inputMuted: boolean;
  inputVolume: number;
  /** "Listen to this device" is on for CABLE Output: Argus's voice would also play on the speakers. */
  listenOn: boolean;
  /** The PC's default speaker is CABLE Input: every PC sound would go into the call. */
  speakerIsCable: boolean;
}

/**
 * VB-CABLE for Google Voice calls in the browser. With `fix`, CABLE Input is unmuted (and a very low volume
 * raised): it carries only Argus's voice to the call, and nothing on it is ever audible because
 * "Listen to this device" is checked to be off. No default devices are changed.
 */
export async function cableState(fix = false): Promise<CableState> {
  const st = await getEndpoints();
  const cable = findCable(st.endpoints);
  if (!cable) return { installed: false, inputMuted: false, inputVolume: 0, listenOn: false, speakerIsCable: false };
  const raw = await powershellJson<{ level: { muted: boolean; volume: number }; listen: boolean }>(
    `${PRELUDE}$l = [JarvisCallAudio.Api]::RenderLevel(${psq(cable.input.id)}, $${fix ? "true" : "false"})
` +
      `@{ level = @{ muted = $l.muted; volume = $l.volume }; listen = [JarvisCallAudio.Api]::ListenOn(${psq(cable.output.id)}) } | ConvertTo-Json -Compress`,
    { timeoutMs: 30_000 },
  );
  const speaker = st.render.comms ?? st.render.console;
  return {
    installed: true,
    inputName: cable.input.name,
    inputMuted: !!raw?.level?.muted,
    inputVolume: Number(raw?.level?.volume ?? 0),
    listenOn: !!raw?.listen,
    speakerIsCable: speaker === cable.input.id || st.render.console === cable.input.id,
  };
}

/** The first thing to fix before Argus can carry a browser call, in plain words (null = ready). */
export function cableProblem(c: CableState): string | null {
  if (!c.installed) return "VB-Audio Virtual Cable isn't installed on this PC. Install it from vb-audio.com/Cable (free), restart the PC, then try again.";
  if (c.speakerIsCable) return "Your default speaker is set to CABLE Input, so every sound on the PC would go into the call. Set your normal speakers or headphones as the default output in Windows Sound settings, then try again.";
  if (c.listenOn)
    return "\"Listen to this device\" is on for CABLE Output, so Argus's call voice would play on your speakers. Turn it off: Windows Sound settings → More sound settings → Recording → CABLE Output → Properties → Listen.";
  return null;
}
