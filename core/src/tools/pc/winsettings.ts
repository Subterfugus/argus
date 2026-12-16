/**
 * windows_setting: common Windows settings, read or changed. Dark/light mode, night light, screen brightness,
 * the default speakers and microphone, Bluetooth and Wi-Fi radios, Focus (Do not disturb), the power plan, and
 * opening any Settings page.
 *
 * Reading is safe. Changing is risky (`check`), and switching Wi-Fi off is dangerous: it can take this PC, and a
 * paired phone's link to Argus, off the network. All PowerShell goes through the shared worker and `psq`.
 * Tests use a fake runner (`WinSettingsDeps`); the user's real settings are never flipped by a test.
 */
import { defineTool, ToolError, type CallCheck, type ToolDef } from "../types.ts";
import { psw, shellOpenDetached } from "../../util/psworker.ts";
import { psq } from "../../util/proc.ts";
import { errMsg } from "../../util/misc.ts";

export const WIN_SETTINGS = ["theme", "night_light", "brightness", "audio_output", "audio_input", "bluetooth", "wifi", "focus", "power_plan", "page"] as const;
export type WinSetting = (typeof WIN_SETTINGS)[number];

export interface WinSettingsDeps {
  /** Run a script in the PowerShell worker; returns its output. */
  ps(script: string, timeoutMs?: number): Promise<string>;
  /** Open a URI (ms-settings:…) detached. */
  open(target: string): Promise<void>;
}

export const realWinDeps: WinSettingsDeps = {
  ps: (script, timeoutMs = 20_000) => psw.run(script, { timeoutMs }),
  open: (t) => shellOpenDetached(t),
};

// ───────────── pure helpers (unit-tested) ─────────────

/** "on"/"off" from what the model or user said, or null. */
export function onOff(v: string | undefined): "on" | "off" | null {
  const s = String(v ?? "").trim().toLowerCase();
  if (/^(on|true|yes|enable|enabled|start|1)$/.test(s)) return "on";
  if (/^(off|false|no|disable|disabled|stop|0)$/.test(s)) return "off";
  return null;
}

/**
 * Night light's state blob (CloudStore …bluelightreductionstate Data) switched on or off, or null when it isn't
 * the layout this knows (then Argus opens the Night light page instead of guessing). Off = 41 bytes with 0x13 at
 * 18; on = 43 bytes with 0x15 at 18 and 0x10 0x00 at 23. The timestamp at 10–14 is bumped so Windows applies it.
 */
export function nightLightBlob(data: Uint8Array, on: boolean): Uint8Array | null {
  const isOn = data.length === 43 && data[18] === 0x15 && data[23] === 0x10 && data[24] === 0x00;
  const isOff = data.length === 41 && data[18] === 0x13;
  if (!isOn && !isOff) return null;
  let out: Uint8Array;
  if (on === isOn) out = Uint8Array.from(data);
  else if (on) {
    out = new Uint8Array(43);
    out.set(data.subarray(0, 23), 0);
    out[23] = 0x10;
    out[24] = 0x00;
    out.set(data.subarray(23), 25);
    out[18] = 0x15;
  } else {
    out = new Uint8Array(41);
    out.set(data.subarray(0, 23), 0);
    out.set(data.subarray(25), 23);
    out[18] = 0x13;
  }
  for (let i = 10; i < 15; i++) {
    if (out[i] !== 0xff) {
      out[i] = out[i]! + 1;
      break;
    }
  }
  return out;
}

export function nightLightState(data: Uint8Array): "on" | "off" | "unknown" {
  if (data.length === 43 && data[18] === 0x15) return "on";
  if (data.length === 41 && data[18] === 0x13) return "off";
  return "unknown";
}

export interface PowerPlan {
  guid: string;
  name: string;
  active: boolean;
}

/** `powercfg /list` output → plans. */
export function parsePowerPlans(out: string): PowerPlan[] {
  const plans: PowerPlan[] = [];
  for (const line of out.split(/\r?\n/)) {
    const m = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\s+\((.+)\)\s*(\*)?\s*$/i.exec(line);
    if (m) plans.push({ guid: m[1]!.toLowerCase(), name: m[2]!.trim(), active: !!m[3] });
  }
  return plans;
}

export interface AudioDevice {
  id: string;
  name: string;
  isDefault: boolean;
}

/** Fuzzy pick by name: exact, then starts-with, then contains (all words), case-insensitive. */
export function pickByName<T extends { name: string }>(items: T[], want: string): { hit?: T; options: T[] } {
  const w = want.trim().toLowerCase();
  if (!w) return { options: items };
  const exact = items.filter((i) => i.name.toLowerCase() === w);
  if (exact.length === 1) return { hit: exact[0], options: exact };
  const starts = items.filter((i) => i.name.toLowerCase().startsWith(w));
  if (starts.length === 1) return { hit: starts[0], options: starts };
  const words = w.split(/\s+/).filter(Boolean);
  const all = items.filter((i) => words.every((x) => i.name.toLowerCase().includes(x)));
  if (all.length === 1) return { hit: all[0], options: all };
  return { options: all.length ? all : starts.length ? starts : items };
}

/** Friendly names for Settings pages → their ms-settings: URIs. */
export const SETTINGS_PAGES: Record<string, string> = {
  home: "ms-settings:",
  display: "ms-settings:display",
  "night light": "ms-settings:nightlight",
  sound: "ms-settings:sound",
  "sound devices": "ms-settings:sound-devices",
  bluetooth: "ms-settings:bluetooth",
  devices: "ms-settings:devices",
  printers: "ms-settings:printers",
  mouse: "ms-settings:mousetouchpad",
  keyboard: "ms-settings:keyboard",
  wifi: "ms-settings:network-wifi",
  "wi-fi": "ms-settings:network-wifi",
  network: "ms-settings:network",
  vpn: "ms-settings:network-vpn",
  notifications: "ms-settings:notifications",
  focus: "ms-settings:focus",
  "do not disturb": "ms-settings:notifications",
  power: "ms-settings:powersleep",
  battery: "ms-settings:batterysaver",
  storage: "ms-settings:storagesense",
  apps: "ms-settings:appsfeatures",
  "default apps": "ms-settings:defaultapps",
  startup: "ms-settings:startupapps",
  personalization: "ms-settings:personalization",
  background: "ms-settings:personalization-background",
  colors: "ms-settings:colors",
  themes: "ms-settings:themes",
  "lock screen": "ms-settings:lockscreen",
  taskbar: "ms-settings:taskbar",
  accounts: "ms-settings:yourinfo",
  "sign-in options": "ms-settings:signinoptions",
  "date and time": "ms-settings:dateandtime",
  language: "ms-settings:regionlanguage",
  "windows update": "ms-settings:windowsupdate",
  "windows security": "ms-settings:windowsdefender",
  privacy: "ms-settings:privacy",
  microphone: "ms-settings:privacy-microphone",
  camera: "ms-settings:privacy-webcam",
  location: "ms-settings:privacy-location",
  about: "ms-settings:about",
  "gaming": "ms-settings:gaming-gamemode",
  "multitasking": "ms-settings:multitasking",
  "clipboard": "ms-settings:clipboard",
};

/** The ms-settings: URI for a page name or URI, or null. */
export function settingsPageUri(v: string): string | null {
  const s = v.trim().toLowerCase();
  if (/^ms-settings:[a-z0-9-]*$/.test(s)) return s;
  if (SETTINGS_PAGES[s]) return SETTINGS_PAGES[s]!;
  const key = Object.keys(SETTINGS_PAGES).find((k) => s.includes(k) || k.includes(s));
  return key ? SETTINGS_PAGES[key]! : null;
}

// ───────────── PowerShell ─────────────

const THEME_KEY = "HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Themes\\Personalize";
const NIGHT_KEY =
  "HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\CloudStore\\Store\\DefaultAccount\\Current\\default$windows.data.bluelightreduction.bluelightreductionstate\\windows.data.bluelightreduction.bluelightreductionstate";

/** Tell running apps the colour mode changed (the taskbar and Settings pick it up from the broadcast). */
const BROADCAST_CS = String.raw`
using System; using System.Runtime.InteropServices;
public static class JarvisBroadcast {
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern IntPtr SendMessageTimeout(IntPtr h, uint msg, UIntPtr w, string l, uint flags, uint timeout, out UIntPtr result);
  public static void Setting(string what) { UIntPtr r; SendMessageTimeout((IntPtr)0xffff, 0x001A, UIntPtr.Zero, what, 2, 1000, out r); }
}`;

const AUDIO_CS = String.raw`
using System; using System.Runtime.InteropServices; using System.Text;
namespace JarvisAudioDev {
  [StructLayout(LayoutKind.Sequential)] public struct PKEY { public Guid fmtid; public int pid; }
  [StructLayout(LayoutKind.Explicit)] public struct PROPVAR { [FieldOffset(0)] public short vt; [FieldOffset(8)] public IntPtr p; [FieldOffset(16)] public IntPtr pad; }
  [ComImport, Guid("886d8eeb-8cf2-4446-8d02-cdba1dbdcf99"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface IPropertyStore { int GetCount(out int c); int GetAt(int i, out PKEY k); int GetValue(ref PKEY k, out PROPVAR v); int SetValue(ref PKEY k, ref PROPVAR v); int Commit(); }
  [ComImport, Guid("D666063F-1587-4E43-81F1-B948E807363F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface IMMDevice { int Activate(ref Guid iid, int ctx, IntPtr p, [MarshalAs(UnmanagedType.IUnknown)] out object o); int OpenPropertyStore(int access, out IPropertyStore ps); int GetId([MarshalAs(UnmanagedType.LPWStr)] out string id); int GetState(out int s); }
  [ComImport, Guid("0BD7A1BE-7A1A-44DB-8397-CC5392387B5E"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface IMMDeviceCollection { int GetCount(out int c); int Item(int i, out IMMDevice d); }
  [ComImport, Guid("A95664D2-9614-4F35-A746-DE8DB63617E6"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface IMMDeviceEnumerator { int EnumAudioEndpoints(int flow, int mask, out IMMDeviceCollection c); int GetDefaultAudioEndpoint(int flow, int role, out IMMDevice d); }
  [ComImport, Guid("BCDE0395-E52F-467C-8E3D-C4579291692E")] class MMDeviceEnumeratorCom { }
  [ComImport, Guid("f8679f50-850a-41cf-9c72-430f290290c8"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface IPolicyConfig { int A(); int B(); int C(); int D(); int E(); int F(); int G(); int H(); int I(); int J(); int SetDefaultEndpoint([MarshalAs(UnmanagedType.LPWStr)] string id, int role); int K(); }
  [ComImport, Guid("870af99c-171d-4f9e-af0d-e63df40c2bc9")] class PolicyConfigClient { }
  public static class Devices {
    static string Name(IMMDevice d) {
      IPropertyStore ps; d.OpenPropertyStore(0, out ps);
      PKEY k = new PKEY(); k.fmtid = new Guid("a45c254e-df1c-4efd-8020-67d146a850e0"); k.pid = 14;
      PROPVAR v; ps.GetValue(ref k, out v);
      return v.vt == 31 ? Marshal.PtrToStringUni(v.p) : "";
    }
    public static string List(int flow) {
      var en = (IMMDeviceEnumerator)new MMDeviceEnumeratorCom();
      string def = ""; IMMDevice dd;
      if (en.GetDefaultAudioEndpoint(flow, 1, out dd) == 0) dd.GetId(out def);
      IMMDeviceCollection c; en.EnumAudioEndpoints(flow, 1, out c);
      int n; c.GetCount(out n); var sb = new StringBuilder();
      for (int i = 0; i < n; i++) { IMMDevice d; c.Item(i, out d); string id; d.GetId(out id); sb.Append(id).Append('\t').Append(Name(d)).Append('\t').Append(id == def ? "1" : "0").Append('\n'); }
      return sb.ToString();
    }
    public static void SetDefault(string id) { var p = (IPolicyConfig)new PolicyConfigClient(); for (int r = 0; r < 3; r++) Marshal.ThrowExceptionForHR(p.SetDefaultEndpoint(id, r)); }
  }
}`;

const addType = (name: string, cs: string) => `if (-not ([System.Management.Automation.PSTypeName]${psq(name)}).Type) { Add-Type -TypeDefinition ${psq(cs)} -Language CSharp }`;

/** WinRT await helper + the radios, as JSON [{kind,state,name}]. `set`: [kind, "On"|"Off"]. */
function radiosScript(set?: [string, "On" | "Off"]): string {
  return `Add-Type -AssemblyName System.Runtime.WindowsRuntime
$__at = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object { $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation\`1' })[0]
function Wait-Op($op, [Type]$t) { $task = $__at.MakeGenericMethod($t).Invoke($null, @($op)); [void]$task.Wait(15000); $task.Result }
$null = [Windows.Devices.Radios.Radio,Windows.System.Devices,ContentType=WindowsRuntime]
$null = Wait-Op ([Windows.Devices.Radios.Radio]::RequestAccessAsync()) ([Windows.Devices.Radios.RadioAccessStatus])
$radios = Wait-Op ([Windows.Devices.Radios.Radio]::GetRadiosAsync()) ([System.Collections.Generic.IReadOnlyList[Windows.Devices.Radios.Radio]])
${set ? `$__r = @($radios | Where-Object { [string]$_.Kind -eq ${psq(set[0])} })
if (-not $__r.Count) { throw 'NO_RADIO' }
foreach ($x in $__r) { $s = Wait-Op ($x.SetStateAsync(${psq(set[1])})) ([Windows.Devices.Radios.RadioAccessStatus]); if ([string]$s -ne 'Allowed') { throw ('DENIED ' + $s) } }
Start-Sleep -Milliseconds 400
$radios = Wait-Op ([Windows.Devices.Radios.Radio]::GetRadiosAsync()) ([System.Collections.Generic.IReadOnlyList[Windows.Devices.Radios.Radio]])` : ""}
ConvertTo-Json -Compress @($radios | ForEach-Object { @{ kind = [string]$_.Kind; state = [string]$_.State; name = [string]$_.Name } })`;
}

const FOCUS_TYPE = "[Windows.UI.Shell.FocusSessionManager,Windows.UI.Shell,ContentType=WindowsRuntime]";

function parseJson<T>(out: string, fallback: T): T {
  try {
    const s = out.trim();
    return s ? (JSON.parse(s) as T) : fallback;
  } catch {
    return fallback;
  }
}

// ───────────── the settings ─────────────

interface Handler {
  get(d: WinSettingsDeps): Promise<string>;
  set(d: WinSettingsDeps, value: string): Promise<string>;
}

async function readAudio(d: WinSettingsDeps, flow: 0 | 1): Promise<AudioDevice[]> {
  const out = await d.ps(`${addType("JarvisAudioDev.Devices", AUDIO_CS)}\n[JarvisAudioDev.Devices]::List(${flow})`);
  return out
    .split(/\r?\n/)
    .map((l) => l.split("\t"))
    .filter((p) => p.length >= 3 && p[0])
    .map(([id, name, def]) => ({ id: id!, name: name || id!, isDefault: def === "1" }));
}

function audioHandler(flow: 0 | 1): Handler {
  const what = flow === 0 ? "speakers" : "microphone";
  return {
    async get(d) {
      const list = await readAudio(d, flow);
      if (!list.length) return `No ${what} are connected.`;
      const def = list.find((x) => x.isDefault);
      return `Default ${what}: ${def?.name ?? "none"}. Available: ${list.map((x) => x.name).join("; ")}.`;
    },
    async set(d, value) {
      const list = await readAudio(d, flow);
      const { hit, options } = pickByName(list, value);
      if (!hit) throw new ToolError(`Which one? ${options.length ? `Options: ${options.map((x) => x.name).join("; ")}` : `No ${what} match "${value}".`}`);
      if (hit.isDefault) return `${hit.name} is already the default ${what}.`;
      await d.ps(`${addType("JarvisAudioDev.Devices", AUDIO_CS)}\n[JarvisAudioDev.Devices]::SetDefault(${psq(hit.id)})`);
      return `Default ${what} is now ${hit.name}.`;
    },
  };
}

function radioHandler(kind: "Bluetooth" | "WiFi", label: string): Handler {
  const read = async (d: WinSettingsDeps, set?: [string, "On" | "Off"]) => {
    const list = parseJson<{ kind: string; state: string; name: string }[] | { kind: string; state: string; name: string }>(await d.ps(radiosScript(set), 30_000), []);
    return (Array.isArray(list) ? list : [list]).filter((r) => r.kind === kind);
  };
  return {
    async get(d) {
      const rs = await read(d);
      if (!rs.length) return `This PC has no ${label} radio Windows can see${kind === "Bluetooth" ? " (or the Bluetooth service is off)" : ""}.`;
      let extra = "";
      if (kind === "WiFi" && rs.some((r) => r.state === "On")) {
        const ssid = /^\s*SSID\s*:\s*(.+)$/m.exec(await d.ps("netsh wlan show interfaces").catch(() => ""));
        if (ssid) extra = ` Connected to ${ssid[1]!.trim()}.`;
      }
      return `${label} is ${rs.map((r) => r.state.toLowerCase()).join(", ")}.${extra}`;
    },
    async set(d, value) {
      const want = onOff(value);
      if (!want) throw new ToolError(`Say on or off for ${label}.`);
      let rs;
      try {
        rs = await read(d, [kind, want === "on" ? "On" : "Off"]);
      } catch (e) {
        const m = errMsg(e);
        if (/NO_RADIO/.test(m)) throw new ToolError(`This PC has no ${label} radio Windows can switch.`);
        if (/DENIED/.test(m)) throw new ToolError(`Windows didn't let Argus switch ${label} (${m.replace(/.*DENIED\s*/, "")}). Use the quick settings panel.`);
        throw e;
      }
      return `${label} is now ${rs.map((r) => r.state.toLowerCase()).join(", ") || want}.`;
    },
  };
}

const HANDLERS: Record<Exclude<WinSetting, "page">, Handler> = {
  theme: {
    async get(d) {
      const r = parseJson<{ apps?: number; system?: number }>(await d.ps(`$p = Get-ItemProperty ${psq(THEME_KEY)} -ErrorAction SilentlyContinue; ConvertTo-Json -Compress @{ apps = $p.AppsUseLightTheme; system = $p.SystemUsesLightTheme }`), {});
      const mode = (v: number | undefined) => (v === 0 ? "dark" : "light");
      return r.apps === r.system ? `Windows is in ${mode(r.apps)} mode.` : `Apps are in ${mode(r.apps)} mode; Windows itself (taskbar, Start) is in ${mode(r.system)} mode.`;
    },
    async set(d, value) {
      const v = value.trim().toLowerCase();
      const light = /^(light|day|bright)/.test(v) ? 1 : /^(dark|night|black)/.test(v) ? 0 : null;
      if (light === null) throw new ToolError("Say dark or light.");
      await d.ps(`if (-not (Test-Path ${psq(THEME_KEY)})) { New-Item -Path ${psq(THEME_KEY)} -Force | Out-Null }
Set-ItemProperty -Path ${psq(THEME_KEY)} -Name AppsUseLightTheme -Value ${light} -Type DWord
Set-ItemProperty -Path ${psq(THEME_KEY)} -Name SystemUsesLightTheme -Value ${light} -Type DWord
${addType("JarvisBroadcast", BROADCAST_CS)}
[JarvisBroadcast]::Setting('ImmersiveColorSet')`);
      return `Switched Windows to ${light ? "light" : "dark"} mode.`;
    },
  },
  night_light: {
    async get(d) {
      const b64 = (await d.ps(`$v = (Get-ItemProperty -Path ${psq(NIGHT_KEY)} -Name Data -ErrorAction SilentlyContinue).Data; if ($v) { [Convert]::ToBase64String($v) }`)).trim();
      if (!b64) return "Night light has never been set on this PC (it's off).";
      const st = nightLightState(Buffer.from(b64, "base64"));
      return st === "unknown" ? "Couldn't tell whether night light is on." : `Night light is ${st}.`;
    },
    async set(d, value) {
      const want = onOff(value);
      if (!want) throw new ToolError("Say on or off for night light.");
      const b64 = (await d.ps(`$v = (Get-ItemProperty -Path ${psq(NIGHT_KEY)} -Name Data -ErrorAction SilentlyContinue).Data; if ($v) { [Convert]::ToBase64String($v) }`)).trim();
      const next = b64 ? nightLightBlob(Buffer.from(b64, "base64"), want === "on") : null;
      if (!next) {
        await d.open("ms-settings:nightlight");
        return `Windows doesn't let apps switch night light directly here, so I've opened the Night light page: press "Turn ${want}" there.`;
      }
      if (nightLightState(Buffer.from(b64, "base64")) === want) return `Night light is already ${want}.`;
      await d.ps(`Set-ItemProperty -Path ${psq(NIGHT_KEY)} -Name Data -Type Binary -Value ([Convert]::FromBase64String(${psq(Buffer.from(next).toString("base64"))}))`);
      return `Night light is now ${want}.`;
    },
  },
  brightness: {
    async get(d) {
      const out = (await d.ps(`try { (Get-CimInstance -Namespace root/wmi -ClassName WmiMonitorBrightness -ErrorAction Stop | Select-Object -First 1).CurrentBrightness } catch { 'NONE' }`)).trim();
      if (!/^\d+$/.test(out)) return "This PC's screen doesn't report its brightness to Windows (external monitors usually don't); use the monitor's own buttons.";
      return `Screen brightness is ${out}%.`;
    },
    async set(d, value) {
      const m = /(\d{1,3})/.exec(value);
      let pct = m ? Number(m[1]) : NaN;
      if (/^(up|brighter|higher)$/i.test(value.trim()) || /^(down|dimmer|lower)$/i.test(value.trim())) {
        const cur = Number((await d.ps(`try { (Get-CimInstance -Namespace root/wmi -ClassName WmiMonitorBrightness -ErrorAction Stop | Select-Object -First 1).CurrentBrightness } catch { 'NONE' }`)).trim());
        if (!Number.isFinite(cur)) throw new ToolError("This screen doesn't let Windows set brightness; use the monitor's own buttons.");
        pct = cur + (/^(up|brighter|higher)$/i.test(value.trim()) ? 20 : -20);
      }
      if (!Number.isFinite(pct)) throw new ToolError("Give a brightness from 0 to 100.");
      pct = Math.max(0, Math.min(100, Math.round(pct)));
      const out = (await d.ps(`try { $m = Get-CimInstance -Namespace root/wmi -ClassName WmiMonitorBrightnessMethods -ErrorAction Stop; if (-not $m) { 'NONE' } else { $m | Invoke-CimMethod -MethodName WmiSetBrightness -Arguments @{ Timeout = 1; Brightness = [byte]${pct} } | Out-Null; 'OK' } } catch { 'NONE' }`)).trim();
      if (out !== "OK") throw new ToolError("This screen doesn't let Windows set brightness (external monitors usually don't); use the monitor's own buttons.");
      return `Screen brightness set to ${pct}%.`;
    },
  },
  audio_output: audioHandler(0),
  audio_input: audioHandler(1),
  bluetooth: radioHandler("Bluetooth", "Bluetooth"),
  wifi: radioHandler("WiFi", "Wi-Fi"),
  focus: {
    async get(d) {
      const out = (await d.ps(`$t = ${FOCUS_TYPE}; if (-not $t::IsSupported) { 'UNSUPPORTED' } else { [string]$t::GetDefault().IsFocusActive }`)).trim();
      if (out === "UNSUPPORTED") return "Focus isn't available on this version of Windows.";
      return `Focus (Do not disturb) is ${/true/i.test(out) ? "on" : "off"}.`;
    },
    async set(d, value) {
      const want = onOff(value);
      if (!want) throw new ToolError("Say on or off for Focus.");
      const out = (
        await d.ps(`$t = ${FOCUS_TYPE}; if (-not $t::IsSupported) { 'UNSUPPORTED' } else { $m = $t::GetDefault(); ${want === "on" ? "if (-not $m.IsFocusActive) { [void]$m.TryStartFocusSession() }" : "if ($m.IsFocusActive) { $m.DeactivateFocus() }"}; Start-Sleep -Milliseconds 300; [string]$m.IsFocusActive }`)
      ).trim();
      if (out === "UNSUPPORTED") throw new ToolError("Focus isn't available on this version of Windows.");
      const on = /true/i.test(out);
      if (on !== (want === "on")) throw new ToolError(`Windows didn't ${want === "on" ? "start" : "end"} Focus. Use the clock in the taskbar.`);
      return `Focus (Do not disturb) is now ${want}.`;
    },
  },
  power_plan: {
    async get(d) {
      const plans = parsePowerPlans(await d.ps("powercfg /list"));
      if (!plans.length) return "Couldn't read the power plans.";
      return `Power plan: ${plans.find((p) => p.active)?.name ?? "unknown"}. Available: ${[...new Set(plans.map((p) => p.name))].join("; ")}.`;
    },
    async set(d, value) {
      const plans = parsePowerPlans(await d.ps("powercfg /list"));
      const { hit, options } = pickByName(plans, value);
      const target = hit ?? (options.length > 1 && options.every((o) => o.name === options[0]!.name) ? options[0] : undefined);
      if (!target) throw new ToolError(`Which plan? ${[...new Set(options.map((p) => p.name))].join("; ")}.`);
      if (target.active) return `${target.name} is already the power plan.`;
      await d.ps(`powercfg /setactive ${target.guid}; if ($LASTEXITCODE -ne 0) { throw 'powercfg failed' }`);
      return `Power plan is now ${target.name}.`;
    },
  },
};

export function windowsSettingTool(deps: WinSettingsDeps = realWinDeps): ToolDef {
  return defineTool<{ setting: WinSetting; value?: string }>({
    name: "windows_setting",
    description:
      "Read (no value) or change a Windows setting. theme: dark/light; night_light, bluetooth, wifi, focus: on/off; brightness: 0-100; audio_output/audio_input, power_plan: a name (read for options); page: open a Settings page.",
    parameters: {
      type: "object",
      properties: {
        setting: { type: "string", enum: [...WIN_SETTINGS] },
        value: { type: "string" },
      },
      required: ["setting"],
    },
    risk: "safe",
    check(a): CallCheck | undefined {
      const v = String(a.value ?? "").trim();
      if (!v || a.setting === "page") return undefined;
      if (a.setting === "wifi" && onOff(v) === "off") return { risk: "dangerous" };
      return { risk: "risky" };
    },
    label: (a) => (a.value ? (a.setting === "page" ? `Opening ${a.value} settings` : `Setting ${String(a.setting).replace(/_/g, " ")} to ${a.value}`) : `Checking ${String(a.setting).replace(/_/g, " ")}`),
    confirm: (a) => ({
      title: `${String(a.setting).replace(/_/g, " ").replace(/^./, (c) => c.toUpperCase())}: ${a.value}?`,
      detail: a.setting === "wifi" && onOff(a.value) === "off" ? "Turning Wi-Fi off can take this PC off the network, and cut a paired phone's link to Argus." : `Change Windows's ${String(a.setting).replace(/_/g, " ")} to ${a.value}.`,
    }),
    timeoutMs: 45_000,
    async run(a) {
      const value = String(a.value ?? "").trim();
      if (a.setting === "page") {
        if (!value) return `Pages: ${Object.keys(SETTINGS_PAGES).join(", ")}.`;
        const uri = settingsPageUri(value);
        if (!uri) throw new ToolError(`There's no Settings page called "${value}". Try: ${Object.keys(SETTINGS_PAGES).slice(0, 20).join(", ")}…`);
        await deps.open(uri);
        return `Opened Settings (${uri}).`;
      }
      const h = HANDLERS[a.setting as Exclude<WinSetting, "page">];
      if (!h) throw new ToolError(`Unknown setting "${a.setting}".`);
      try {
        return value ? await h.set(deps, value) : await h.get(deps);
      } catch (e) {
        if (e instanceof ToolError) throw e;
        throw new ToolError(`Couldn't ${value ? "change" : "read"} ${String(a.setting).replace(/_/g, " ")}: ${errMsg(e).slice(0, 200)}`);
      }
    },
  }) as ToolDef;
}
