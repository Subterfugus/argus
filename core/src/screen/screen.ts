/**
 * The screen layer for computer use (Windows only): monitors, screenshots scaled for the model, a full-resolution
 * zoom, mouse and keyboard input, the cursor, windows, and UI Automation facts about an element (its name and type,
 * whether it's a password box) for the safety checks. Physical pixels everywhere; geometry.ts maps the model's
 * picture coordinates.
 *
 * One long-lived PowerShell worker of its own (util/psworker.ts's PsWorker) with a C# helper (native.ts) compiled
 * once and cached as a DLL, so a warm screenshot is one BitBlt + resize + JPEG in-process (≈ 60-150 ms for a 1440p
 * monitor, measured in screen-real.test.ts), and never waits behind the other PC tools.
 *
 * `ScreenDriver` is the interface the computer tool uses, so tests drive it with a fake.
 */
import { PsWorker } from "../util/psworker.ts";
import { psq } from "../util/proc.ts";
import type { Logger } from "../util/log.ts";
import { numberMonitors, type MonitorInfo, type Rect } from "./geometry.ts";
import { loaderScript, NOT_LOADED, QUICK_PRELUDE, uiaScript } from "./native.ts";

export interface WindowFacts extends Rect {
  hwnd: number;
  pid: number;
  process: string;
  title: string;
  minimized: boolean;
  foreground: boolean;
}

/** What UI Automation says about an element (empty strings when it says nothing). */
export interface ElementFacts {
  name: string;
  /** "Button", "Edit", "CheckBox", "ListItem"… */
  type: string;
  password: boolean;
  id: string;
  cls: string;
  help: string;
  /** The parent's name (a toolbar, a dialog, a form group). */
  parent: string;
}

/** Windows' last-input clock, now, and the cursor: compared across steps to notice the user taking over. */
export interface InputMark {
  last: number;
  now: number;
  x: number;
  y: number;
}

export type MouseButton = "left" | "right" | "middle";

export interface ScreenDriver {
  monitors(signal?: AbortSignal): Promise<MonitorInfo[]>;
  /** A physical rectangle as a picture of ow × oh. */
  capture(r: Rect, ow: number, oh: number, opts?: { png?: boolean; quality?: number; signal?: AbortSignal }): Promise<string>;
  cursor(signal?: AbortSignal): Promise<{ x: number; y: number }>;
  /** Each returns how many input events Windows accepted (0 = blocked, e.g. an elevated window under the pointer). */
  move(x: number, y: number, signal?: AbortSignal): Promise<number>;
  click(x: number, y: number, button: MouseButton, count: number, modifiers: number[], signal?: AbortSignal): Promise<number>;
  button(x: number, y: number, button: MouseButton, down: boolean, signal?: AbortSignal): Promise<number>;
  drag(x0: number, y0: number, x1: number, y1: number, signal?: AbortSignal): Promise<number>;
  scroll(x: number, y: number, dx: number, dy: number, modifiers: number[], signal?: AbortSignal): Promise<number>;
  type(text: string, signal?: AbortSignal): Promise<number>;
  /** -1 = a character this keyboard layout can't type. */
  keys(vks: number[], holdMs: number, times: number, signal?: AbortSignal): Promise<number>;
  idle(signal?: AbortSignal): Promise<InputMark>;
  windows(signal?: AbortSignal): Promise<WindowFacts[]>;
  windowAt(x: number, y: number, signal?: AbortSignal): Promise<WindowFacts | null>;
  foreground(signal?: AbortSignal): Promise<WindowFacts | null>;
  /** "ok" | "partial" (Windows only flashed it) | "gone". */
  focus(hwnd: number, signal?: AbortSignal): Promise<string>;
  /** UI Automation facts at a physical point, or about the focused element (null point). Null when unknown. */
  element(point: { x: number; y: number } | null, signal?: AbortSignal): Promise<ElementFacts | null>;
  dispose(): void;
}

type RawWin = { Hwnd: number; Pid: number; Process: string; Title: string; Minimized: boolean; Foreground: boolean; X: number; Y: number; Width: number; Height: number };
const win = (w: RawWin | null): WindowFacts | null =>
  w && typeof w === "object" && "Hwnd" in w
    ? { hwnd: Number(w.Hwnd), pid: Number(w.Pid), process: String(w.Process ?? ""), title: String(w.Title ?? ""), minimized: !!w.Minimized, foreground: !!w.Foreground, x: w.X, y: w.Y, width: w.Width, height: w.Height }
    : null;

const int = (n: number) => String(Math.trunc(Number(n) || 0));
const arr = (vks: number[]) => `@(${vks.map(int).join(",") || "0"})`;
const btn = (b: MouseButton) => (b === "right" ? "'right'" : b === "middle" ? "'middle'" : "'left'");

/** Press modifiers (ctrl/shift/alt held during a click or scroll), run `body`, release them. */
function withMods(mods: number[], body: string): string {
  if (!mods.length) return body;
  return `$__m = ${arr(mods)}
foreach ($__k in $__m) { [void][JarvisScreen.S]::KeyDown($__k) }
try {
${body}
} finally { [array]::Reverse($__m); foreach ($__k in $__m) { [void][JarvisScreen.S]::KeyUp($__k) } }`;
}

export class WindowsScreen implements ScreenDriver {
  private worker: PsWorker;

  constructor(opts: { log?: Logger; worker?: PsWorker } = {}) {
    // 2 min (was 10): a screen task's steps are seconds apart; the next task after a pause pays ~0.33 s to start it again.
    this.worker = opts.worker ?? new PsWorker({ idleMs: 2 * 60_000, ...(opts.log ? { log: opts.log } : {}) });
  }

  /** Run a script with the helper loaded (loading it only when this worker process hasn't yet). */
  private async run(script: string, timeoutMs = 10_000, signal?: AbortSignal): Promise<string> {
    try {
      return await this.worker.run(QUICK_PRELUDE + script, { timeoutMs, ...(signal ? { signal } : {}) });
    } catch (e) {
      if (!String((e as Error)?.message ?? e).includes(NOT_LOADED)) throw e;
      return this.worker.run(loaderScript() + script, { timeoutMs: Math.max(timeoutMs, 60_000), ...(signal ? { signal } : {}) });
    }
  }

  private async json<T>(script: string, timeoutMs?: number, signal?: AbortSignal): Promise<T> {
    const out = (await this.run(script, timeoutMs, signal)).trim();
    if (!out || out === "null") return null as T;
    return JSON.parse(out) as T;
  }

  /** Start the worker and load the helper ahead of the first screenshot. */
  async warm(): Promise<void> {
    await this.run("1", 60_000).catch(() => {});
  }

  async monitors(signal?: AbortSignal): Promise<MonitorInfo[]> {
    const r = await this.json<{ X: number; Y: number; Width: number; Height: number; Primary: boolean; Dpi: number; Name: string }[] | { X: number } | null>(
      "ConvertTo-Json -Compress -InputObject @([JarvisScreen.S]::Monitors())",
      10_000,
      signal,
    );
    const list = (Array.isArray(r) ? r : r ? [r] : []) as { X: number; Y: number; Width: number; Height: number; Primary: boolean; Dpi: number; Name: string }[];
    return numberMonitors(list.map((m) => ({ x: m.X, y: m.Y, width: m.Width, height: m.Height, primary: !!m.Primary, dpi: Number(m.Dpi) || 96, name: String(m.Name ?? "") })));
  }

  async capture(r: Rect, ow: number, oh: number, opts: { png?: boolean; quality?: number; signal?: AbortSignal } = {}): Promise<string> {
    const b64 = (
      await this.run(`[JarvisScreen.S]::Capture(${int(r.x)}, ${int(r.y)}, ${int(r.width)}, ${int(r.height)}, ${int(ow)}, ${int(oh)}, ${opts.png ? "$true" : "$false"}, ${int(opts.quality ?? 80)})`, 15_000, opts.signal)
    ).trim();
    if (!b64) throw new Error("The screen capture came back empty (is the PC locked?).");
    return b64;
  }

  async cursor(signal?: AbortSignal): Promise<{ x: number; y: number }> {
    const m = await this.json<{ X: number; Y: number }>("ConvertTo-Json -Compress -InputObject ([JarvisScreen.S]::Cursor())", 5_000, signal);
    return { x: m.X, y: m.Y };
  }

  async move(x: number, y: number, signal?: AbortSignal): Promise<number> {
    return Number((await this.run(`[JarvisScreen.S]::MoveTo(${int(x)}, ${int(y)})`, 5_000, signal)).trim()) || 0;
  }

  async click(x: number, y: number, button: MouseButton, count: number, modifiers: number[], signal?: AbortSignal): Promise<number> {
    const body = `$__s = [JarvisScreen.S]::MoveTo(${int(x)}, ${int(y)}); Start-Sleep -Milliseconds 40; $__s += [JarvisScreen.S]::Click(${btn(button)}, ${int(Math.max(1, Math.min(3, count)))})`;
    const out = await this.run(`${withMods(modifiers, body)}\n$__s`, 8_000, signal);
    return Number(out.trim()) || 0;
  }

  async button(x: number, y: number, button: MouseButton, down: boolean, signal?: AbortSignal): Promise<number> {
    return Number((await this.run(`$__s = [JarvisScreen.S]::MoveTo(${int(x)}, ${int(y)}); Start-Sleep -Milliseconds 30; $__s + [JarvisScreen.S]::Button(${btn(button)}, ${down ? "$true" : "$false"})`, 5_000, signal)).trim()) || 0;
  }

  async drag(x0: number, y0: number, x1: number, y1: number, signal?: AbortSignal): Promise<number> {
    return Number((await this.run(`[JarvisScreen.S]::Drag(${int(x0)}, ${int(y0)}, ${int(x1)}, ${int(y1)})`, 10_000, signal)).trim()) || 0;
  }

  async scroll(x: number, y: number, dx: number, dy: number, modifiers: number[], signal?: AbortSignal): Promise<number> {
    const body = `$__s = [JarvisScreen.S]::MoveTo(${int(x)}, ${int(y)}); Start-Sleep -Milliseconds 30; $__s += [JarvisScreen.S]::Scroll(${int(dx)}, ${int(dy)})`;
    return Number((await this.run(`${withMods(modifiers, body)}\n$__s`, 10_000, signal)).trim()) || 0;
  }

  async type(text: string, signal?: AbortSignal): Promise<number> {
    const out = await this.run(`[void][JarvisScreen.S]::ModifiersUp(2000)\n[JarvisScreen.S]::Type(${psq(text)})`, 60_000, signal);
    return Number(out.trim()) || 0;
  }

  async keys(vks: number[], holdMs: number, times: number, signal?: AbortSignal): Promise<number> {
    const out = await this.run(`[void][JarvisScreen.S]::ModifiersUp(1500)\n[JarvisScreen.S]::Keys(${arr(vks)}, ${int(holdMs)}, ${int(times)})`, Math.max(10_000, holdMs + 8_000), signal);
    return Number(out.trim()) || 0;
  }

  async idle(signal?: AbortSignal): Promise<InputMark> {
    const m = await this.json<{ Last: number; Now: number; X: number; Y: number }>("ConvertTo-Json -Compress -InputObject ([JarvisScreen.S]::Idle())", 5_000, signal);
    return { last: Number(m.Last), now: Number(m.Now), x: m.X, y: m.Y };
  }

  async windows(signal?: AbortSignal): Promise<WindowFacts[]> {
    const r = await this.json<RawWin[] | RawWin | null>("ConvertTo-Json -Compress -InputObject @([JarvisScreen.S]::Windows())", 10_000, signal);
    return (Array.isArray(r) ? r : r ? [r] : []).map(win).filter((w): w is WindowFacts => !!w);
  }

  async windowAt(x: number, y: number, signal?: AbortSignal): Promise<WindowFacts | null> {
    return win(await this.json<RawWin | null>(`$__w = [JarvisScreen.S]::At(${int(x)}, ${int(y)}); if ($__w) { ConvertTo-Json -Compress -InputObject $__w } else { 'null' }`, 5_000, signal));
  }

  async foreground(signal?: AbortSignal): Promise<WindowFacts | null> {
    return win(await this.json<RawWin | null>("$__w = [JarvisScreen.S]::Foreground(); if ($__w) { ConvertTo-Json -Compress -InputObject $__w } else { 'null' }", 5_000, signal));
  }

  async focus(hwnd: number, signal?: AbortSignal): Promise<string> {
    return (await this.run(`[JarvisScreen.S]::Focus(${int(hwnd)})`, 8_000, signal)).trim();
  }

  async element(point: { x: number; y: number } | null, signal?: AbortSignal): Promise<ElementFacts | null> {
    try {
      const r = await this.json<Partial<ElementFacts> | null>(uiaScript(point), 6_000, signal);
      if (!r) return null;
      return { name: String(r.name ?? ""), type: String(r.type ?? ""), password: !!r.password, id: String(r.id ?? ""), cls: String(r.cls ?? ""), help: String(r.help ?? ""), parent: String(r.parent ?? "") };
    } catch (e) {
      if (signal?.aborted) throw e;
      return null; // UI Automation can't see it (or the app hung): the checks fall back to the window and the words
    }
  }

  dispose(): void {
    this.worker.dispose();
  }
}
