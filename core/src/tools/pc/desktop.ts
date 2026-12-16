/**
 * Desktop control tools: open_target, set_volume, media_control, clipboard, screenshot, windows,
 * type_text, lock/sleep, run_powershell.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { defineTool, ToolError, type ToolDef } from "../types.ts";
import { psw, shellOpenDetached } from "../../util/psworker.ts";
import { psq, run } from "../../util/proc.ts";
import { truncate, errMsg } from "../../util/misc.ts";
import { resolveUserPath, RUNNABLE_EXT } from "./files.ts";
import { normalizeName, scoreName } from "./apps.ts";

function psFail(what: string, e: unknown): ToolError {
  return new ToolError(`${what}: ${errMsg(e)}`);
}

// ───────────────────────────── open_target ─────────────────────────────

/** Programs and scripts: open_app launches applications, open_target never does. */
const BLOCKED_EXT = new Set(".exe .com .bat .cmd .ps1 .psm1 .vbs .vbe .js .jse .wsf .wsh .msi .msp .scr .hta .reg .cpl .pif .jar .lnk .appref-ms".split(" "));
/** Documents, pictures, music and video: opened in their app without asking. Anything else asks first. */
const SAFE_OPEN_EXT = new Set(
  ".pdf .txt .md .log .csv .tsv .json .rtf .doc .docx .odt .xls .xlsx .ods .ppt .pptx .odp .epub .jpg .jpeg .png .gif .bmp .webp .heic .heif .tif .tiff .avif .ico .mp3 .wav .flac .m4a .aac .ogg .wma .opus .mid .midi .mp4 .mkv .mov .avi .wmv .webm .m4v .mpg .mpeg .3gp .srt".split(" "),
);
/** App links that only open a page in a known app (ShellExecute takes them as one literal argument). */
const SAFE_SCHEMES = new Set(["mailto", "ms-settings", "spotify", "ms-windows-store"]);
/** Never opened: these run script or reach files and shares by other routes. */
const REFUSED_SCHEMES = new Set(["javascript", "vbscript", "data", "file", "about", "blob"]);

export type Target = ({ kind: "url"; value: string } | { kind: "path"; value: string; folder: boolean }) & {
  /** Open only after asking (CallCheck): why, and how risky it is. */
  ask?: { why: string; risk: "risky" | "dangerous" };
};

/** Classify and validate an open_target argument. Throws ToolError on anything not allowed. */
export function classifyTarget(raw: string): Target {
  const t = String(raw ?? "").trim().replace(/^["']|["']$/g, "");
  if (!t) throw new ToolError("Nothing to open.");
  if (/^https?:\/\//i.test(t)) {
    try {
      return { kind: "url", value: new URL(t).toString() };
    } catch {
      throw new ToolError(`Not a valid URL: ${t}`);
    }
  }
  if (/^www\.[^\s]+\.[a-z]{2,}/i.test(t) || /^[a-z0-9-]+(\.[a-z0-9-]+)*\.(com|org|net|io|dev|ai|co|uk|edu|gov|app|me|tv|gg)(\/\S*)?$/i.test(t)) {
    return { kind: "url", value: new URL("https://" + t).toString() };
  }
  if (/^[a-z][a-z0-9+.-]{1,}:/i.test(t) && !/^[a-z]:[\\/]/i.test(t)) {
    const scheme = t.slice(0, t.indexOf(":")).toLowerCase();
    // Passed to ShellExecute as a single literal argument (no shell parsing), so no escaping concerns.
    if (SAFE_SCHEMES.has(scheme)) return { kind: "url", value: t };
    if (REFUSED_SCHEMES.has(scheme)) throw new ToolError(`"${scheme}:" links can't be opened. Use a web link, or a file path for a file. Use open_app for applications.`);
    // Other app links go to whatever registered them, and several have run code (ms-msdt:, search-ms:…).
    return { kind: "url", value: t, ask: { why: `"${scheme}:" links are handed to whichever app registered them, and some of those can run programs.`, risk: "dangerous" } };
  }
  const p = resolveUserPath(t);
  let st: fs.Stats;
  try {
    st = fs.statSync(p);
  } catch {
    throw new ToolError(`Not found: ${p}. Use find_files to locate it.`);
  }
  if (st.isDirectory()) return { kind: "path", value: p, folder: true };
  const ext = path.extname(p).toLowerCase();
  if (BLOCKED_EXT.has(ext)) {
    throw new ToolError(`${path.basename(p)} is a program or script; open_target only opens documents, folders and links. Use open_app to launch applications.`);
  }
  if (SAFE_OPEN_EXT.has(ext)) return { kind: "path", value: p, folder: false };
  const runs = RUNNABLE_EXT.has(ext);
  return {
    kind: "path",
    value: p,
    folder: false,
    ask: runs
      ? { why: `${ext} files can run code or mount a disk when opened.`, risk: "dangerous" }
      : { why: `${ext ? `${ext} isn't a file type I open without asking` : "It has no file type, so I can't tell what will open it"}.`, risk: "risky" },
  };
}

const openTarget = defineTool<{ target: string }>({
  name: "open_target",
  description:
    "Open a URL, an ms-settings: page, a mailto: link, a file with its default app, or a folder in Explorer. Relative paths are under the user's home (\"Downloads\" works). For apps use open_app.",
  parameters: {
    type: "object",
    properties: {
      target: { type: "string" },
    },
    required: ["target"],
  },
  risk: "safe",
  label: (a) => `Opening ${truncate(String(a.target ?? ""), 50)}`,
  check(a) {
    const t = classifyTarget(a.target);
    return t.ask ? { ask: t.ask.why, risk: t.ask.risk } : undefined;
  },
  confirm: (a) => ({ title: `Open ${truncate(String(a.target ?? ""), 80)}?`, detail: String(a.target ?? "") }),
  async run(a, ctx) {
    const t = classifyTarget(a.target);
    if (t.ask && !ctx.approved) throw new ToolError(`${t.ask.why} Ask the user before opening it.`);
    try {
      if (t.kind === "path" && t.folder) {
        const c = spawn("explorer.exe", [t.value], { windowsHide: true, detached: true, stdio: "ignore" });
        c.on("error", () => {});
        c.unref();
      } else {
        await shellOpenDetached(t.value, { signal: ctx.signal });
      }
    } catch (e) {
      throw psFail(`Couldn't open ${t.value}`, e);
    }
    if (t.kind === "url") return `Opened ${t.value}.`;
    return t.folder ? `Opened folder ${t.value} in File Explorer.` : `Opened ${t.value} with its default app.`;
  },
});

// ───────────────────────────── volume & media ─────────────────────────────

type VolAction = "set" | "up" | "down" | "mute" | "unmute" | "get";

const setVolume = defineTool<{ action: VolAction; level?: number }>({
  name: "set_volume",
  description:
    "Read or change the PC's master volume. set: level 0-100; up/down: step by level (default 10); mute/unmute; get. Setting or raising the volume also unmutes.",
  parameters: {
    type: "object",
    properties: {
      action: { type: "string", enum: ["set", "up", "down", "mute", "unmute", "get"] },
      level: { type: "integer" },
    },
    required: ["action"],
  },
  risk: "safe",
  label: (a) =>
    a.action === "get" ? "Checking volume" : a.action === "mute" ? "Muting" : a.action === "unmute" ? "Unmuting" : a.action === "set" ? `Setting volume to ${a.level ?? "?"}%` : `Turning volume ${a.action}`,
  async run(a, ctx) {
    const A = "[JarvisNative.Audio]";
    let body: string;
    const clamp = (n: number) => Math.max(0, Math.min(100, Math.round(n)));
    switch (a.action) {
      case "get":
        body = "";
        break;
      case "set":
        if (a.level == null || Number.isNaN(Number(a.level))) throw new ToolError("action=set needs a level from 0 to 100.");
        body = `${A}::SetVolume(${clamp(a.level)}); if (${clamp(a.level)} -gt 0) { ${A}::SetMute($false) }`;
        break;
      case "up":
      case "down": {
        const step = clamp(Math.abs(a.level ?? 10)) * (a.action === "down" ? -1 : 1);
        body = `${A}::SetVolume([Math]::Max(0, [Math]::Min(100, ${A}::GetVolume() + (${step})))); ${step > 0 ? `${A}::SetMute($false)` : ""}`;
        break;
      }
      case "mute":
        body = `${A}::SetMute($true)`;
        break;
      case "unmute":
        body = `${A}::SetMute($false)`;
        break;
      default:
        throw new ToolError("Unknown action; use set, up, down, mute, unmute or get.");
    }
    let r: { v: number; m: boolean };
    try {
      r = await psw.json(`${body}\nConvertTo-Json -Compress -InputObject @{ v = ${A}::GetVolume(); m = ${A}::GetMute() }`, {
        needs: ["native"],
        timeoutMs: 20_000,
        signal: ctx.signal,
      });
    } catch (e) {
      throw psFail("Couldn't reach the audio device", e);
    }
    const state = `Volume is ${r.v}%${r.m ? " (muted)" : ""}.`;
    return a.action === "get" ? state : `Done. ${state}`;
  },
});

const MEDIA_VK: Record<string, [number, string]> = {
  play_pause: [0xb3, "Toggled play/pause"],
  next: [0xb0, "Skipped to the next track"],
  previous: [0xb1, "Went to the previous track"],
  stop: [0xb2, "Stopped playback"],
  mute: [0xad, "Toggled mute"],
};

const mediaControl = defineTool<{ action: string }>({
  name: "media_control",
  description:
    "Press a media key for whatever is playing (Spotify, browser video…): play_pause, next, previous, stop or mute (toggle). It can't confirm what the player did.",
  parameters: {
    type: "object",
    properties: {
      action: { type: "string", enum: ["play_pause", "next", "previous", "stop", "mute"] },
    },
    required: ["action"],
  },
  risk: "safe",
  label: (a) =>
    ({ play_pause: "Toggling playback", next: "Skipping track", previous: "Previous track", stop: "Stopping playback", mute: "Toggling mute" })[a.action] ??
    "Sending media key",
  async run(a, ctx) {
    const m = MEDIA_VK[a.action];
    if (!m) throw new ToolError("Unknown action; use play_pause, next, previous, stop or mute.");
    try {
      await psw.run(`[JarvisNative.Input]::Key(${m[0]})`, { needs: ["native"], timeoutMs: 15_000, signal: ctx.signal });
    } catch (e) {
      throw psFail("Couldn't send the media key", e);
    }
    return `${m[1]}.`;
  },
});

// ───────────────────────────── clipboard ─────────────────────────────

const CLIP_MAX = 4000;

const clipboardRead = defineTool<Record<string, never>>({
  name: "clipboard_read",
  description:
    "Read the clipboard text (up to ~4000 characters; says so if it holds files or an image). For 'what I copied'.",
  parameters: { type: "object", properties: {} },
  risk: "safe",
  untrusted: "clipboard text",
  label: () => "Reading the clipboard",
  async run(_a, ctx) {
    let r: { k: string; v?: string; files?: string[]; w?: number; h?: number };
    try {
      r = await psw.json(
        `if ([Windows.Forms.Clipboard]::ContainsText()) { $o = @{ k = 'text'; v = [Windows.Forms.Clipboard]::GetText() } }
elseif ([Windows.Forms.Clipboard]::ContainsFileDropList()) { $o = @{ k = 'files'; files = @([Windows.Forms.Clipboard]::GetFileDropList()) } }
elseif ([Windows.Forms.Clipboard]::ContainsImage()) { $i = [Windows.Forms.Clipboard]::GetImage(); $o = @{ k = 'image'; w = $i.Width; h = $i.Height }; $i.Dispose() }
else { $o = @{ k = 'empty' } }
ConvertTo-Json -Compress -InputObject $o`,
        { needs: ["forms"], timeoutMs: 10_000, signal: ctx.signal },
      );
    } catch (e) {
      throw psFail("Couldn't read the clipboard", e);
    }
    if (r.k === "text") {
      const v = r.v ?? "";
      if (!v.trim()) return "The clipboard is empty.";
      return v.length > CLIP_MAX ? `Clipboard text (${v.length} chars, truncated):\n${v.slice(0, CLIP_MAX)}…` : `Clipboard text:\n${v}`;
    }
    if (r.k === "files") return `The clipboard holds ${r.files?.length ?? 0} copied file(s):\n${(r.files ?? []).slice(0, 50).join("\n")}`;
    if (r.k === "image") return `The clipboard holds an image (${r.w}×${r.h}); use screenshot if you need to see the screen.`;
    return "The clipboard is empty.";
  },
});

/** Put text on the clipboard (empty clears it). Used by clipboard_write and activity undo. */
export async function setClipboardText(text: string, signal?: AbortSignal): Promise<void> {
  if (text) await psw.run(`[Windows.Forms.Clipboard]::SetText(${psq(text)})`, { needs: ["forms"], timeoutMs: 10_000, signal });
  else await psw.run(`[Windows.Forms.Clipboard]::Clear()`, { needs: ["forms"], timeoutMs: 10_000, signal });
}

const clipboardWrite = defineTool<{ text: string }>({
  name: "clipboard_write",
  description: "Put text on the clipboard for the user to paste ('copy that').",
  parameters: {
    type: "object",
    properties: { text: { type: "string" } },
    required: ["text"],
  },
  risk: "safe",
  label: () => "Copying to the clipboard",
  async run(a, ctx) {
    const text = String(a.text ?? "");
    // Activity log: remember the previous text (or emptiness) so this can be undone.
    let prev: string | null = null;
    try {
      const r = await psw.json<{ k: string; v?: string }>(
        `if ([Windows.Forms.Clipboard]::ContainsText()) { $o = @{ k = 'text'; v = [Windows.Forms.Clipboard]::GetText() } } elseif ([Windows.Forms.Clipboard]::GetDataObject().GetFormats().Count -eq 0) { $o = @{ k = 'empty' } } else { $o = @{ k = 'other' } }
ConvertTo-Json -Compress -InputObject $o`,
        { needs: ["forms"], timeoutMs: 10_000, signal: ctx.signal },
      );
      if (r.k === "text" && (r.v ?? "").length <= 1_000_000) prev = r.v ?? "";
      else if (r.k === "empty") prev = "";
    } catch {}
    try {
      await setClipboardText(text, ctx.signal);
    } catch (e) {
      throw psFail("Couldn't write the clipboard", e);
    }
    return {
      text: text ? `Copied ${text.length} characters to the clipboard.` : "Cleared the clipboard.",
      summary: text ? `Copied ${text.length} characters to the clipboard` : "Cleared the clipboard",
      ...(prev !== null ? { undo: { kind: "clipboard" as const, text: prev } } : {}),
    };
  },
});

// ───────────────────────────── screenshot ─────────────────────────────

const MAX_SIDE = 1568;

const screenshot = defineTool<{ scope?: "primary" | "all"; format?: "jpeg" | "png" }>({
  name: "screenshot",
  description:
    "Capture the screen and attach it as an image, to see what the user sees ('what's this error?', 'read this').",
  parameters: {
    type: "object",
    properties: {
      scope: { type: "string", enum: ["primary", "all"], description: "Default primary." },
      format: { type: "string", enum: ["jpeg", "png"], description: "jpeg (default) or png (sharper text)." },
    },
  },
  risk: "safe",
  label: () => "Taking a screenshot",
  timeoutMs: 30_000,
  untrusted: "a screenshot",
  async run(a, ctx) {
    const all = a.scope === "all";
    const png = a.format === "png";
    const script = `
$b = $(if (${all ? "$true" : "$false"}) { [Windows.Forms.SystemInformation]::VirtualScreen } else { [Windows.Forms.Screen]::PrimaryScreen.Bounds })
$bmp = New-Object Drawing.Bitmap $b.Width, $b.Height
$g = [Drawing.Graphics]::FromImage($bmp)
try { $g.CopyFromScreen($b.Left, $b.Top, 0, 0, $b.Size) } finally { $g.Dispose() }
$scale = [Math]::Min(1.0, ${MAX_SIDE} / [Math]::Max($b.Width, $b.Height))
$w = [int][Math]::Round($b.Width * $scale); $h = [int][Math]::Round($b.Height * $scale)
$out = $bmp
if ($scale -lt 1) {
  $out = New-Object Drawing.Bitmap $w, $h
  $g2 = [Drawing.Graphics]::FromImage($out)
  $g2.InterpolationMode = [Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
  $g2.PixelOffsetMode = [Drawing.Drawing2D.PixelOffsetMode]::HighQuality
  $g2.DrawImage($bmp, 0, 0, $w, $h)
  $g2.Dispose(); $bmp.Dispose()
}
$ms = New-Object IO.MemoryStream
if (${png ? "$true" : "$false"}) { $out.Save($ms, [Drawing.Imaging.ImageFormat]::Png) }
else {
  $enc = [Drawing.Imaging.ImageCodecInfo]::GetImageEncoders() | Where-Object { $_.MimeType -eq 'image/jpeg' } | Select-Object -First 1
  $ep = New-Object Drawing.Imaging.EncoderParameters 1
  $ep.Param[0] = New-Object Drawing.Imaging.EncoderParameter ([Drawing.Imaging.Encoder]::Quality), ([long]82)
  $out.Save($ms, $enc, $ep)
}
$out.Dispose()
ConvertTo-Json -Compress -InputObject @{ w = $b.Width; h = $b.Height; ow = $w; oh = $h; n = [Windows.Forms.Screen]::AllScreens.Count; d = [Convert]::ToBase64String($ms.ToArray()) }
`;
    let r: { w: number; h: number; ow: number; oh: number; n: number; d: string };
    try {
      r = await psw.json(script, { needs: ["native", "forms"], timeoutMs: 25_000, signal: ctx.signal });
    } catch (e) {
      throw psFail("Couldn't capture the screen", e);
    }
    if (!r?.d) throw new ToolError("Screen capture returned no image (is the PC locked?).");
    const what = all ? `all ${r.n} monitor${r.n === 1 ? "" : "s"}` : r.n > 1 ? `the primary monitor (of ${r.n})` : "the screen";
    const scaled = r.ow !== r.w ? `, downscaled to ${r.ow}×${r.oh}` : "";
    return {
      text: `Screenshot of ${what}: ${r.w}×${r.h}${scaled}. The image is attached.`,
      images: [{ base64: r.d, mime: png ? "image/png" : "image/jpeg" }],
    };
  },
});

// ───────────────────────────── windows ─────────────────────────────

export interface WindowInfo {
  Hwnd: number;
  Pid: number;
  Process: string;
  Title: string;
  Minimized: boolean;
  Foreground: boolean;
}

async function listWindowsRaw(signal?: AbortSignal): Promise<WindowInfo[]> {
  const r = await psw.json<WindowInfo[] | WindowInfo | null>("ConvertTo-Json -Compress -InputObject @([JarvisNative.Win]::List())", {
    needs: ["native"],
    timeoutMs: 15_000,
    signal,
  });
  return Array.isArray(r) ? r : r ? [r] : [];
}

/** Rank windows for a fuzzy title/process query. Windows are in z-order (topmost first), which breaks ties. */
export function matchWindows(query: string, wins: WindowInfo[]): { win: WindowInfo; score: number }[] {
  const q = normalizeName(query).replace(/\s+(window|app)$/, "");
  if (!q) return [];
  const out: { win: WindowInfo; score: number }[] = [];
  wins.forEach((w, i) => {
    const proc = normalizeName(w.Process);
    let s = 0;
    if (proc === q || proc === q.replace(/ /g, "")) s = 950;
    s = Math.max(s, scoreName(q, w.Title) * 0.9);
    // titles often end with " - App Name": score that segment too
    for (const seg of w.Title.split(/\s[-–—|]\s/)) s = Math.max(s, scoreName(q, seg));
    if (s <= 0 && proc.includes(q.replace(/ /g, ""))) s = 450;
    if (s > 0) out.push({ win: w, score: s - i * 0.01 });
  });
  return out.sort((a, b) => b.score - a.score);
}

const listWindows = defineTool<Record<string, never>>({
  name: "list_windows",
  description: "List the open windows (process, title, minimized, which is focused).",
  parameters: { type: "object", properties: {} },
  risk: "safe",
  label: () => "Listing windows",
  async run(_a, ctx) {
    let wins: WindowInfo[];
    try {
      wins = await listWindowsRaw(ctx.signal);
    } catch (e) {
      throw psFail("Couldn't list windows", e);
    }
    if (!wins.length) return "No visible windows.";
    return (
      `${wins.length} open windows (topmost first):\n` +
      wins.map((w, i) => `${i + 1}. [${w.Process}] ${truncate(w.Title, 120)}${w.Foreground ? " (focused)" : ""}${w.Minimized ? " (minimized)" : ""}`).join("\n")
    );
  },
});

const focusWindow = defineTool<{ query: string }>({
  name: "focus_window",
  description:
    "Bring an already-open window to the front, matched by title or process name (\"chrome\", \"budget.xlsx\"). To start an app use open_app.",
  parameters: {
    type: "object",
    properties: { query: { type: "string" } },
    required: ["query"],
  },
  risk: "safe",
  label: (a) => `Switching to ${truncate(String(a.query ?? ""), 40)}`,
  async run(a, ctx) {
    let wins: WindowInfo[];
    try {
      wins = await listWindowsRaw(ctx.signal);
    } catch (e) {
      throw psFail("Couldn't list windows", e);
    }
    const m = matchWindows(a.query, wins);
    if (!m.length || m[0].score < 150) {
      const open = wins.slice(0, 8).map((w) => `[${w.Process}] ${truncate(w.Title, 60)}`);
      throw new ToolError(`No open window matches "${a.query}". Open windows: ${open.join("; ") || "none"}.`);
    }
    const w = m[0].win;
    let r: string;
    try {
      r = (await psw.run(`[JarvisNative.Win]::Focus(${Math.trunc(Number(w.Hwnd)) || 0})`, { needs: ["native"], timeoutMs: 10_000, signal: ctx.signal })).trim();
    } catch (e) {
      throw psFail("Couldn't focus the window", e);
    }
    if (r === "gone") throw new ToolError(`The window "${w.Title}" just closed.`);
    const desc = `[${w.Process}] ${truncate(w.Title, 100)}`;
    if (r === "partial") return `Restored ${desc}, but Windows may have only flashed it in the taskbar instead of bringing it to the front.`;
    return `Focused ${desc}${w.Minimized ? " (restored from minimized)" : ""}.`;
  },
});

// ───────────────────────────── typing ─────────────────────────────

const typeText = defineTool<{ text: string; press_enter?: boolean }>({
  name: "type_text",
  description:
    "Type text into the focused window as if on the keyboard (newlines are Enter). Call focus_window first if needed.",
  parameters: {
    type: "object",
    properties: {
      text: { type: "string" },
      press_enter: { type: "boolean", description: "Default false." },
    },
    required: ["text"],
  },
  risk: "risky",
  label: () => "Typing text",
  confirm: (a) => ({ title: "Type into the focused window?", detail: `${truncate(String(a.text ?? ""), 600)}${a.press_enter ? "\n[then press Enter]" : ""}` }),
  timeoutMs: 60_000,
  async run(a, ctx) {
    const text = String(a.text ?? "");
    if (!text && !a.press_enter) throw new ToolError("Nothing to type.");
    if (text.length > 20_000) throw new ToolError("That's too much text to type (max 20000 characters); use write_file or clipboard_write instead.");
    let r: { n: number; t: string; m: boolean };
    try {
      r = await psw.json(
        `$m = [JarvisNative.Input]::WaitModifiersUp(2000)
$t = [JarvisNative.Win]::ForegroundTitle()
$n = [JarvisNative.Input]::TypeText(${psq(text)}, ${a.press_enter ? "$true" : "$false"})
ConvertTo-Json -Compress -InputObject @{ n = $n; t = $t; m = $m }`,
        { needs: ["native"], timeoutMs: 50_000, signal: ctx.signal },
      );
    } catch (e) {
      throw psFail("Couldn't type", e);
    }
    if (r.n === 0) throw new ToolError("Windows blocked the keystrokes (the focused window may belong to an elevated/admin app).");
    const where = r.t ? ` into "${truncate(r.t, 80)}"` : "";
    return `Typed ${text.length} characters${where}${a.press_enter ? " and pressed Enter" : ""}.`;
  },
});

// ───────────────────────────── power ─────────────────────────────

const lockPc = defineTool<Record<string, never>>({
  name: "lock_pc",
  description: "Lock the PC (Win+L).",
  parameters: { type: "object", properties: {} },
  risk: "risky",
  // Nothing is lost by it (apps stay open) and it only affects the owner: done on their own request (1.18), as on a call.
  check: () => ({ ownerOnly: true }),
  label: () => "Locking the PC",
  confirm: () => ({ title: "Lock the PC?", detail: "Shows the Windows lock screen; apps stay open." }),
  async run() {
    const r = await run("rundll32.exe", ["user32.dll,LockWorkStation"], { timeoutMs: 10_000 });
    if (r.code !== 0 && r.code !== null) throw new ToolError(`Locking failed (exit ${r.code}).`);
    return "Locked the PC.";
  },
});

const sleepPc = defineTool<Record<string, never>>({
  name: "sleep_pc",
  description: "Put the PC to sleep. Only when the user asks to sleep or suspend it.",
  parameters: { type: "object", properties: {} },
  risk: "dangerous",
  label: () => "Putting the PC to sleep",
  confirm: () => ({ title: "Put the PC to sleep?", detail: "Suspends the computer in 3 seconds. Running tasks pause and network connections drop." }),
  async run(_a, ctx) {
    // Warm the native helper now so a failure is reported, then suspend shortly after replying.
    try {
      await psw.run("1", { needs: ["native"], timeoutMs: 20_000, signal: ctx.signal });
    } catch (e) {
      throw psFail("Couldn't prepare sleep", e);
    }
    const t = setTimeout(() => {
      psw.run("[JarvisNative.Power]::Sleep()", { needs: ["native"], timeoutMs: 30_000 }).catch((e) => ctx.log.warn("sleep failed", { error: errMsg(e) }));
    }, 3000);
    t.unref?.();
    return "Going to sleep in 3 seconds.";
  },
});

// ───────────────────────────── run_powershell ─────────────────────────────

const PS_OUT_MAX = 8000;

function killTree(pid: number | undefined): void {
  if (!pid) return;
  const k = spawn("taskkill.exe", ["/PID", String(pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
  k.on("error", () => {});
}

export function wrapUserPowerShell(command: string): string {
  return `$ProgressPreference='SilentlyContinue'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false
$OutputEncoding = [Console]::OutputEncoding
$ErrorActionPreference = 'Continue'
$global:__jvErr = $false
try {
  $__sb = [ScriptBlock]::Create(${psq(command)})
  & $__sb *>&1 | ForEach-Object {
    if ($_ -is [System.Management.Automation.ErrorRecord]) { $global:__jvErr = $true; 'ERROR: ' + $_.ToString() }
    elseif ($_ -is [System.Management.Automation.WarningRecord]) { 'WARNING: ' + $_.Message }
    elseif ($_ -is [System.Management.Automation.InformationRecord]) { [string]$_.MessageData }
    else { $_ }
  } | Out-String -Width 200 -Stream
} catch { $global:__jvErr = $true; 'ERROR: ' + $_.Exception.Message }
if ($LASTEXITCODE) { exit $LASTEXITCODE } elseif ($global:__jvErr) { exit 1 } else { exit 0 }
`;
}

const runPowershell = defineTool<{ command: string; timeout_seconds?: number }>({
  name: "run_powershell",
  description:
    "Run Windows PowerShell 5.1 code on this PC (hidden, non-interactive, in the home folder); returns the exit code and output (up to ~8000 characters). For tasks no other tool covers: never to read a web page or web API (fetch_page does that, and PowerShell needs the user's OK after web text).",
  parameters: {
    type: "object",
    properties: {
      command: { type: "string" },
      timeout_seconds: { type: "integer", description: "Default 30, max 300." },
    },
    required: ["command"],
  },
  risk: "dangerous",
  label: (a) => `Running PowerShell: ${truncate(String(a.command ?? ""), 40)}`,
  confirm: (a) => ({ title: "Run this PowerShell command?", detail: String(a.command ?? "") }),
  timeoutMs: 310_000,
  async run(a, ctx) {
    const command = String(a.command ?? "").trim();
    if (!command) throw new ToolError("No command given.");
    const timeoutMs = Math.max(1, Math.min(300, Math.round(a.timeout_seconds ?? 30))) * 1000;
    const enc = Buffer.from(wrapUserPowerShell(command), "utf16le").toString("base64");
    // Stopped before it started: never start it (the abort listener below would never fire).
    if (ctx.signal.aborted) return "Cancelled before it ran.";
    const t0 = Date.now();
    const res = await new Promise<{ code: number | null; out: string; err: string; timedOut: boolean; aborted: boolean }>((resolve) => {
      const child = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-WindowStyle", "Hidden", "-EncodedCommand", enc], {
        cwd: os.homedir(),
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
      });
      let out = "";
      let err = "";
      let timedOut = false;
      let aborted = false;
      child.stdout.setEncoding("utf8");
      child.stderr.setEncoding("utf8");
      child.stdout.on("data", (d: string) => {
        if (out.length < 1_000_000) out += d;
      });
      child.stderr.on("data", (d: string) => {
        if (err.length < 200_000) err += d;
      });
      const timer = setTimeout(() => {
        timedOut = true;
        killTree(child.pid);
      }, timeoutMs);
      const onAbort = () => {
        aborted = true;
        killTree(child.pid);
      };
      ctx.signal.addEventListener("abort", onAbort, { once: true });
      child.on("error", (e) => {
        err += e.message;
      });
      child.on("close", (code) => {
        clearTimeout(timer);
        ctx.signal.removeEventListener("abort", onAbort);
        resolve({ code, out, err, timedOut, aborted });
      });
    });
    const secs = ((Date.now() - t0) / 1000).toFixed(1);
    const out = res.out.replace(/\r\n/g, "\n").replace(/[ \t]+$/gm, "").replace(/\n{3,}/g, "\n\n").trim();
    const err = res.err
      .replace(/#< CLIXML[\s\S]*/m, "")
      .trim();
    const head = res.timedOut
      ? `Timed out after ${timeoutMs / 1000} s (process killed).`
      : res.aborted
        ? "Cancelled."
        : `Exit code ${res.code ?? "?"} (${secs} s).`;
    const parts = [head];
    if (out) parts.push(out.length > PS_OUT_MAX ? out.slice(0, PS_OUT_MAX) + `\n[… ${out.length - PS_OUT_MAX} more chars truncated]` : out);
    else parts.push("(no output)");
    if (err) parts.push("STDERR:\n" + truncate(err, 2000));
    return parts.join("\n");
  },
});

export const desktopTools: ToolDef[] = [
  openTarget,
  setVolume,
  mediaControl,
  clipboardRead,
  clipboardWrite,
  screenshot,
  listWindows,
  focusWindow,
  typeText,
  lockPc,
  sleepPc,
  runPowershell,
] as ToolDef[];
