/**
 * Computer use (1.14): the screen geometry (model picture ↔ physical pixels), key names, which steps ask first,
 * the step executor against a fake screen (coordinates, Argus's own windows, sensitive steps, the user taking over,
 * stopping), and computer_task through the real tool runner (asked once per task, never remembered, "full" doesn't
 * ask, one progress line). Nothing here touches the real screen: see screen-real.test.ts for that.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import type { AutonomyMode, ComputerUseState, Settings, ToolCallView } from "@jarvis/protocol";
import { fitScale, frameFor, inImage, monitorForRect, numberMonitors, regionToPhysical, toImage, toPhysical, unionRect, type MonitorInfo, type Rect } from "../src/screen/geometry.ts";
import { comboLabel, parseCombo, refusedCombo, STOP_KEY } from "../src/screen/keys.ts";
import type { ElementFacts, InputMark, MouseButton, ScreenDriver, WindowFacts } from "../src/screen/screen.ts";
import { hasCardNumber, sensitiveStep, type StepFacts } from "../src/computer/screen-sensitive.ts";
import { BANNER_TITLE, ComputerUse, computerStepTool, computerTaskTool, type ComputerArgs, type ScreenBrain } from "../src/computer/screen-use.ts";
import { decideCall, seesComputerUse } from "../src/autonomy.ts";
import { ToolRegistry, ToolRunner, type TurnToolState } from "../src/tools/runner.ts";
import type { ToolDef, ToolResult } from "../src/tools/types.ts";
import { LOCAL_GATEWAY_TOOLS } from "../src/providers/budget.ts";
import { createLogger } from "../src/util/log.ts";

const log = createLogger("test");

describe("screen geometry", () => {
  it("fits pictures in 1568 px on the long side and about 1.15 MP", () => {
    for (const [w, h] of [
      [1920, 1080],
      [2560, 1440],
      [3840, 2160],
      [3440, 1440],
      [1366, 768],
      [5120, 1440],
    ] as const) {
      const f = frameFor({ x: 0, y: 0, width: w, height: h }, "monitor", 1);
      assert.ok(f.imageWidth <= 1568 && f.imageHeight <= 1568, `${w}×${h} → ${f.imageWidth}×${f.imageHeight}`);
      assert.ok(f.imageWidth * f.imageHeight <= 1_150_000, `${w}×${h} → ${f.imageWidth * f.imageHeight} px`);
      // Aspect ratio kept to within a pixel.
      assert.ok(Math.abs(f.imageWidth / f.imageHeight - w / h) < 0.01);
    }
    assert.deepEqual([frameFor({ x: 0, y: 0, width: 1920, height: 1080 }, "monitor").imageWidth, frameFor({ x: 0, y: 0, width: 1920, height: 1080 }, "monitor").imageHeight], [1429, 804]);
    assert.equal(fitScale(800, 600), 1, "a small screen isn't enlarged");
  });

  it("maps picture coordinates to physical pixels exactly, on a monitor left of the main one", () => {
    const f = frameFor({ x: -2560, y: 0, width: 2560, height: 1440 }, "monitor", 1);
    assert.deepEqual(toPhysical(f, 0, 0), { x: -2560, y: 0 });
    const last = toPhysical(f, f.imageWidth - 1, f.imageHeight - 1);
    assert.ok(last.x <= -1 && last.x >= -3 && last.y >= 1437 && last.y <= 1439, JSON.stringify(last));
    // Every picture pixel maps back to itself.
    for (const [x, y] of [
      [0, 0],
      [100, 50],
      [715, 402],
      [f.imageWidth - 1, f.imageHeight - 1],
    ] as const) {
      const p = toPhysical(f, x, y);
      assert.deepEqual(toImage(f, p.x, p.y), { x, y });
    }
    assert.equal(toImage(f, 10, 10), null, "a point on another monitor isn't in this picture");
    assert.equal(inImage(f, f.imageWidth, 0), false);
    assert.equal(inImage(f, -1, 0), false);
  });

  it("zoom regions become physical rectangles, clipped to the screenshot", () => {
    const f = frameFor({ x: 0, y: 0, width: 2560, height: 1440 }, "monitor", 1);
    const r = regionToPhysical(f, [100, 100, 300, 200]);
    assert.ok(Math.abs(r.x - 100 / f.sx) <= 1 && Math.abs(r.width - 200 / f.sx) <= 2, JSON.stringify(r));
    const clipped = regionToPhysical(f, [f.imageWidth - 50, 0, f.imageWidth + 500, 50]);
    assert.ok(clipped.x + clipped.width <= 2560);
    assert.throws(() => regionToPhysical(f, [5, 5, 5, 50]), /empty/);
    assert.throws(() => regionToPhysical(f, [1, 2, 3]), /x0, y0, x1, y1/);
  });

  it("numbers monitors left to right and finds a window's monitor", () => {
    const ms = numberMonitors([
      { x: 0, y: 0, width: 1920, height: 1080, primary: true, dpi: 96, name: "B" },
      { x: -1920, y: 0, width: 1920, height: 1080, primary: false, dpi: 144, name: "A" },
    ]) as MonitorInfo[];
    assert.deepEqual(ms.map((m) => `${m.index}${m.name}`), ["1A", "2B"]);
    assert.deepEqual(unionRect(ms), { x: -1920, y: 0, width: 3840, height: 1080 });
    assert.equal(monitorForRect(ms, { x: -300, y: 100, width: 1000, height: 500 })?.name, "B");
  });
});

describe("computer use: keys", () => {
  it("reads xdotool and Windows names", () => {
    assert.deepEqual(parseCombo("ctrl+l").vks, [0x11, 0x4c]);
    assert.deepEqual(parseCombo("Return").names, ["enter"]);
    assert.deepEqual(parseCombo("alt+Tab").vks, [0x12, 0x09]);
    assert.deepEqual(parseCombo("win+r").vks, [0x5b, 0x52]);
    assert.deepEqual(parseCombo("Page_Down").vks, [0x22]);
    assert.deepEqual(parseCombo("shift+F10").vks, [0x10, 0x79]);
    assert.deepEqual(parseCombo("t+ctrl+shift").names, ["ctrl", "shift", "t"], "modifiers first");
    assert.deepEqual(parseCombo("ctrl++").vks, [0x11, -"+".charCodeAt(0)], "a character goes through the keyboard layout");
    assert.equal(comboLabel(parseCombo("ctrl+shift+t")), "Ctrl+Shift+T");
    assert.throws(() => parseCombo("ctrl+bogus"), /Unknown key "bogus"/);
    assert.throws(() => parseCombo(""), /No key/);
  });

  it("never presses the stop key, Ctrl+Alt+Delete or Win+L", () => {
    assert.equal(STOP_KEY, "Ctrl+Alt+End");
    assert.match(String(refusedCombo(parseCombo("ctrl+alt+end"))), /never press/);
    assert.match(String(refusedCombo(parseCombo("End+Alt+Control"))), /never press/);
    assert.match(String(refusedCombo(parseCombo("ctrl+alt+delete"))), /never press/);
    assert.match(String(refusedCombo(parseCombo("win+l"))), /locks/);
    assert.equal(refusedCombo(parseCombo("ctrl+end")), null);
    assert.equal(refusedCombo(parseCombo("win+r")), null);
  });
});

const el = (p: Partial<ElementFacts>): ElementFacts => ({ name: "", type: "Button", password: false, id: "", cls: "", help: "", parent: "", ...p });
const ask = (f: StepFacts) => sensitiveStep(f);

describe("computer use: which steps ask", () => {
  it("asks before typing into password and payment fields, and hides the text", () => {
    const pw = ask({ action: "type", text: "hunter2", window: { process: "chrome", title: "Sign in - Google Accounts - Google Chrome" }, element: el({ type: "Edit", password: true }) });
    assert.ok(pw?.secret && /password/.test(pw.title), JSON.stringify(pw));
    assert.match(String(ask({ action: "type", text: "4111", window: { process: "chrome", title: "Checkout" }, element: el({ type: "Edit", name: "Card number" }) })?.title), /card or bank/);
    assert.match(String(ask({ action: "type", text: "4111 1111 1111 1111", window: { process: "notepad", title: "x" }, element: el({ type: "Document" }) })?.title), /card number/);
    assert.equal(hasCardNumber("order 1234 5678 9012 3456"), false, "not Luhn-valid");
  });

  it("asks before running a command in a terminal or the Run box", () => {
    assert.match(String(ask({ action: "key", keys: ["enter"], window: { process: "WindowsTerminal", title: "PowerShell" } })?.title), /Run a command/);
    assert.match(String(ask({ action: "type", text: "dir\n", window: { process: "cmd", title: "Command Prompt" } })?.title), /Run a command/);
    assert.match(String(ask({ action: "key", keys: ["enter"], window: { process: "explorer", title: "Run" } })?.title), /Run box/);
    assert.match(String(ask({ action: "click", window: { process: "explorer", title: "Run" }, element: el({ name: "OK" }) })?.title), /Run box/);
    assert.equal(ask({ action: "type", text: "dir", window: { process: "cmd", title: "Command Prompt" } }), null, "typing without Enter runs nothing");
  });

  it("asks before sending, paying, deleting and installing", () => {
    assert.match(String(ask({ action: "key", keys: ["enter"], window: { process: "slack", title: "general - Acme - Slack" } })?.title), /Send in Slack/);
    assert.match(String(ask({ action: "key", keys: ["ctrl", "enter"], window: { process: "chrome", title: "Inbox (3) - me@example.com - Gmail - Google Chrome" } })?.title), /Send/);
    assert.match(String(ask({ action: "click", window: { process: "olk", title: "Mail - Outlook" }, element: el({ name: "Send" }) })?.why), /sends/);
    assert.match(String(ask({ action: "click", window: { process: "chrome", title: "Cart" }, element: el({ name: "Place your order" }) })?.why), /pays/);
    assert.match(String(ask({ action: "click", window: { process: "explorer", title: "Downloads" }, element: el({ name: "Delete", type: "MenuItem" }) })?.why), /deletes/);
    assert.match(String(ask({ action: "key", keys: ["shift", "delete"], window: { process: "explorer", title: "Downloads" } })?.title), /Permanently/);
    assert.match(String(ask({ action: "key", keys: ["delete"], window: { process: "explorer", title: "Downloads" } })?.title), /Delete the selected files/);
    assert.equal(ask({ action: "key", keys: ["delete"], window: { process: "notepad", title: "notes.txt - Notepad" } }), null, "Delete in an editor is editing");
    assert.match(String(ask({ action: "click", window: { process: "SystemSettings", title: "Settings" }, element: el({ name: "Uninstall", type: "Button" }) })?.why), /software|setting/);
    assert.match(String(ask({ action: "click", window: { process: "VSCodeUserSetup-x64", title: "Setup - Microsoft Visual Studio Code" }, element: el({ name: "Next", type: "Button" }) })?.why), /installer/);
    // Enter on a focused Send button is a click on it.
    assert.match(String(ask({ action: "key", keys: ["enter"], window: { process: "teams", title: "Chat" }, element: el({ name: "Send", type: "Button" }) })?.why), /sends|message/);
    // A long paragraph that mentions "send" isn't a button.
    assert.equal(ask({ action: "click", window: { process: "chrome", title: "Docs" }, element: el({ type: "Text", name: "When you send the form, we will reply to you within three working days, unless the office is closed for a holiday." }) }), null);
  });

  it("asks before changing Windows settings, but not for moving around them", () => {
    assert.match(String(ask({ action: "click", window: { process: "SystemSettings", title: "Settings" }, element: el({ name: "Bluetooth", type: "Button" }) })?.title), /Change a setting/);
    assert.equal(ask({ action: "click", window: { process: "SystemSettings", title: "Settings" }, element: el({ name: "Bluetooth & devices", type: "ListItem" }) }), null);
    assert.match(String(ask({ action: "click", window: { process: "explorer", title: "Windows Defender Firewall" }, element: null })?.title), /Change a setting/, "unknown element in a settings window: ask");
    assert.match(String(ask({ action: "type", text: "x", window: { process: "regedit", title: "Registry Editor" }, element: el({ type: "Edit" }) })?.title), /Change a setting/);
  });

  it("everyday steps don't ask; a step the model marks does", () => {
    assert.equal(ask({ action: "type", text: "Hello there", window: { process: "notepad", title: "Untitled - Notepad" }, element: el({ type: "Document" }) }), null);
    assert.equal(ask({ action: "click", window: { process: "EXCEL", title: "Budget.xlsx - Excel" }, element: el({ name: "Bold", type: "Button" }) }), null);
    assert.equal(ask({ action: "key", keys: ["ctrl", "s"], window: { process: "notepad", title: "x" } }), null);
    assert.match(String(ask({ action: "click", window: { process: "notepad", title: "a - Notepad" }, element: el({ name: "Whatever" }), declared: "sends the newsletter" })?.title), /Sends the newsletter in Notepad/);
  });
});

// ───────────── the step executor against a fake screen ─────────────

class FakeScreen implements ScreenDriver {
  log: string[] = [];
  mons: MonitorInfo[] = numberMonitors([
    { x: -1920, y: 0, width: 1920, height: 1080, primary: false, dpi: 96, name: "L" },
    { x: 0, y: 0, width: 2560, height: 1440, primary: true, dpi: 144, name: "R" },
  ]) as MonitorInfo[];
  fg: WindowFacts = { hwnd: 1, pid: 10, process: "notepad", title: "notes.txt - Notepad", minimized: false, foreground: true, x: 100, y: 100, width: 1200, height: 800 };
  jarvis: WindowFacts = { hwnd: 2, pid: 20, process: "Argus", title: "Argus", minimized: false, foreground: false, x: 1600, y: 0, width: 960, height: 1440 };
  facts: ElementFacts | null = { name: "", type: "Document", password: false, id: "", cls: "", help: "", parent: "" };
  mark: InputMark = { last: 1000, now: 1000, x: 5, y: 5 };
  sent = 1;
  async monitors() {
    return this.mons;
  }
  async capture(r: Rect, ow: number, oh: number) {
    this.log.push(`capture ${r.x},${r.y} ${r.width}x${r.height} → ${ow}x${oh}`);
    return "AAAA";
  }
  async cursor() {
    return { x: this.mark.x, y: this.mark.y };
  }
  private at(x: number, y: number) {
    this.mark = { ...this.mark, x, y, last: this.mark.last + 1 };
  }
  async move(x: number, y: number) {
    this.at(x, y);
    this.log.push(`move ${x},${y}`);
    return this.sent;
  }
  async click(x: number, y: number, b: MouseButton, n: number, mods: number[]) {
    this.at(x, y);
    this.log.push(`click ${b}×${n} ${x},${y}${mods.length ? ` mods ${mods.join(",")}` : ""}`);
    return this.sent;
  }
  async button(x: number, y: number, b: MouseButton, down: boolean) {
    this.at(x, y);
    this.log.push(`${down ? "down" : "up"} ${x},${y}`);
    return this.sent;
  }
  async drag(x0: number, y0: number, x1: number, y1: number) {
    this.at(x1, y1);
    this.log.push(`drag ${x0},${y0} → ${x1},${y1}`);
    return this.sent;
  }
  async scroll(x: number, y: number, dx: number, dy: number) {
    this.at(x, y);
    this.log.push(`scroll ${dx},${dy}`);
    return this.sent;
  }
  async type(text: string) {
    this.mark = { ...this.mark, last: this.mark.last + 1 };
    this.log.push(`type ${text}`);
    return this.sent;
  }
  async keys(vks: number[], hold: number, times: number) {
    this.mark = { ...this.mark, last: this.mark.last + 1 };
    this.log.push(`keys ${vks.join(",")} hold ${hold} ×${times}`);
    return this.sent;
  }
  async idle() {
    return this.mark;
  }
  async windows() {
    return [this.fg, this.jarvis, { hwnd: 3, pid: 30, process: "EXCEL", title: "Budget.xlsx - Excel", minimized: true, foreground: false, x: -1900, y: 10, width: 1000, height: 700 }];
  }
  async windowAt(x: number) {
    return x >= 1600 ? this.jarvis : this.fg;
  }
  async foreground() {
    return this.fg;
  }
  async focus(hwnd: number) {
    this.log.push(`focus ${hwnd}`);
    return "ok";
  }
  async element() {
    return this.facts;
  }
  dispose() {}
}

function rig() {
  const screen = new FakeScreen();
  const states: ComputerUseState[] = [];
  const use = new ComputerUse({ log, screen: () => screen, emit: (s) => states.push(s), sleep: async () => {} });
  const asks: string[] = [];
  let answer = true;
  const askFn = async (title: string, detail: string) => (asks.push(`${title} | ${detail}`), answer);
  const task = use.begin("tidy my notes", "c1", new AbortController().signal);
  const step = (a: Partial<ComputerArgs>) => use.exec(task, a as ComputerArgs, askFn);
  return { screen, states, use, asks, task, step, setAnswer: (v: boolean) => (answer = v) };
}

describe("computer use: steps", () => {
  it("needs a screenshot before clicking, then clicks exactly where the model pointed", async () => {
    const r = rig();
    await assert.rejects(r.step({ action: "click", coordinate: [10, 10] }), /Take a screenshot first/);
    const shot = await r.step({ action: "screenshot" });
    assert.match(shot.text, /Monitor 2 of 2 \(main\): 2560×1440, shown at 1429×804/);
    assert.equal(shot.images?.length, 1);
    assert.equal(shot.untrusted, "your screen");
    const res = await r.step({ action: "click", coordinate: [715, 402] });
    assert.match(res.text, /^Clicked at \(715, 402\) in Notepad/);
    // 2560 / 1429 physical pixels per picture pixel: picture (715, 402) is the centre of physical (1281, 720).
    assert.ok(r.screen.log.includes("click left×1 1281,720"), r.screen.log.join("\n"));
    await assert.rejects(r.step({ action: "click", coordinate: [5000, 10] }), /outside the last screenshot/);
    // The other monitor, then a click lands there (negative x).
    await r.step({ action: "screenshot", monitor: "1" });
    await r.step({ action: "double_click", coordinate: [0, 0], modifiers: "shift" });
    assert.ok(r.screen.log.includes("click left×2 -1920,0 mods 16"), r.screen.log.join("\n"));
    await assert.rejects(r.step({ action: "screenshot", monitor: "7" }), /no monitor 7/);
  });

  it("refuses Argus's own windows and the stop key", async () => {
    const r = rig();
    await r.step({ action: "screenshot" });
    await assert.rejects(r.step({ action: "click", coordinate: [1200, 100] }), /Argus's own window/);
    await assert.rejects(r.step({ action: "key", text: "ctrl+alt+end" }), /never press/);
    await r.step({ action: "windows" }).then((w) => assert.match(w.text, /\[Argus\] Argus.*off limits/));
    await assert.rejects(r.step({ action: "focus_window", window: "2" }), /Argus's own window/);
    const f = await r.step({ action: "focus_window", window: "budget" });
    assert.match(f.text, /Brought Excel/);
    assert.match(f.text, /Monitor 1 of 2/, "the next screenshot follows the window to its monitor");
    // The banner itself isn't "Argus's own window" (a click can land on it before it lets clicks through).
    r.screen.jarvis = { ...r.screen.jarvis, title: BANNER_TITLE };
    await r.step({ action: "screenshot", monitor: "2" });
    await r.step({ action: "click", coordinate: [1200, 100] });
    r.screen.fg = { ...r.screen.jarvis, title: "Argus" };
    await assert.rejects(r.step({ action: "type", text: "hi" }), /Argus's own window is in front/);
  });

  it("asks before a sensitive step, hides passwords, and stops for good after a no", async () => {
    const r = rig();
    await r.step({ action: "screenshot" });
    r.screen.facts = { name: "Password", type: "Edit", password: true, id: "", cls: "", help: "", parent: "" };
    await r.step({ action: "type", text: "s3cret!" });
    assert.equal(r.asks.length, 1);
    assert.match(r.asks[0]!, /Type into a password field in Notepad\?/);
    assert.doesNotMatch(r.asks[0]!, /s3cret/);
    assert.ok(r.screen.log.includes("type s3cret!"));
    r.setAnswer(false);
    r.screen.facts = { name: "Send", type: "Button", password: false, id: "", cls: "", help: "", parent: "" };
    const no = await r.step({ action: "click", coordinate: [50, 50] });
    assert.match(no.text, /said no/);
    assert.ok(!r.screen.log.some((l) => l.startsWith("click")), "the declined click never happened");
    await assert.rejects(r.step({ action: "screenshot" }), /said no/);
  });

  it("the model's own sensitive flag asks too", async () => {
    const r = rig();
    await r.step({ action: "screenshot" });
    await r.step({ action: "click", coordinate: [50, 50], sensitive: "submits the expense report" });
    assert.match(r.asks[0]!, /Submits the expense report in Notepad\?/);
  });

  it("pauses when the user takes over, and stops if they say so", async () => {
    const r = rig();
    await r.step({ action: "screenshot" });
    await r.step({ action: "click", coordinate: [100, 100] });
    // The user moves the mouse.
    r.screen.mark = { ...r.screen.mark, x: r.screen.mark.x + 40, last: r.screen.mark.last + 5 };
    const p = await r.step({ action: "type", text: "abc" });
    assert.match(r.asks[0]!, /Carry on using your screen to tidy my notes\?/);
    assert.match(p.text, /Paused: the user used the mouse or keyboard/);
    assert.ok(!r.screen.log.includes("type abc"), "nothing done on the step that found it");
    await r.step({ action: "type", text: "abc" });
    assert.ok(r.screen.log.includes("type abc"));
    // Keys this time, and they say stop.
    r.screen.mark = { ...r.screen.mark, last: r.screen.mark.last + 3 };
    r.setAnswer(false);
    await assert.rejects(r.step({ action: "key", text: "ctrl+s" }), /Stopped: you took over/);
    assert.equal(r.task.ac.signal.aborted, true);
  });

  it("stop() ends the task; the banner hears start, acting, thinking and the end", async () => {
    const r = rig();
    await r.step({ action: "screenshot" });
    await r.step({ action: "scroll", coordinate: [10, 10], direction: "down", amount: 5 });
    assert.ok(r.screen.log.includes("scroll 0,-5"));
    assert.deepEqual(r.states.map((s) => s.phase), ["thinking", "acting", "thinking"]);
    assert.equal(r.states[0]!.task, "tidy my notes");
    assert.equal(r.states[0]!.stopKey, "Ctrl+Alt+End");
    assert.equal(r.use.stop("you pressed Stop"), true);
    await assert.rejects(r.step({ action: "screenshot" }), /Stopped: you pressed Stop/);
    r.use.end(r.task);
    assert.equal(r.states.at(-1)!.active, false);
    assert.equal(r.use.state(), null);
    assert.equal(r.use.stop("again"), false);
  });

  it("one task at a time; blocked input says so", async () => {
    const r = rig();
    assert.throws(() => r.use.begin("another", "c2", new AbortController().signal), /already using the screen/);
    await r.step({ action: "screenshot" });
    r.screen.sent = 0;
    await assert.rejects(r.step({ action: "click", coordinate: [10, 10] }), /administrator/);
  });
});

// ───────────── computer_task through the real runner ─────────────

function harness(mode: AutonomyMode, script: Partial<ComputerArgs>[], brainOver?: Partial<ScreenBrain> | { wait: string }) {
  const screen = new FakeScreen();
  const use = new ComputerUse({ log, screen: () => screen, sleep: async () => {} });
  const results: { ok: boolean; result: ToolResult }[] = [];
  const brain: ScreenBrain =
    brainOver && "wait" in brainOver
      ? (brainOver as { wait: string })
      : {
          label: "Claude Opus 5.5",
          provider: "claude",
          async run(r) {
            assert.equal(r.tools.length, 1);
            assert.equal(r.tools[0]!.name, "computer");
            assert.match(r.prompt, /The task: rename the file/);
            for (const a of script) results.push(await r.exec("mcp__jarvis__computer", a));
            return "Renamed it.";
          },
          ...(brainOver as object),
        };
  const registry = new ToolRegistry(() => [], async () => ({ ok: false, result: "" }));
  registry.register([computerTaskTool({ use, brain: async () => brain, platform: "win32" }) as ToolDef]);
  const settings = { autonomy: mode } as Settings;
  const runner = new ToolRunner({ registry, log, dataDir: os.tmpdir(), settings: () => settings, isGranted: () => true, services: {} });
  const cards: string[] = [];
  const views: ToolCallView[] = [];
  const turn = (over: Partial<TurnToolState> = {}): TurnToolState => ({
    conversationId: "c",
    messageId: "m",
    tier: "frontier",
    voice: false,
    signal: new AbortController().signal,
    calls: [],
    emit: (v) => views.push(v),
    confirm: async (r) => (cards.push(`${r.toolName} [${r.risk}]: ${r.title}`), true),
    ...over,
  });
  return { runner, turn, cards, views, results, screen, use };
}

describe("computer_task", () => {
  it("asks once per task, even for a frontier model in auto, then runs freely", async () => {
    const h = harness("auto", [{ action: "screenshot" }, { action: "click", coordinate: [100, 100] }, { action: "key", text: "F2" }, { action: "type", text: "new name\n" }]);
    const r = await h.runner.exec(h.turn(), "computer_task", { task: "rename the file" });
    assert.equal(r.ok, true, r.result.text);
    assert.deepEqual(h.cards, ["computer_task [dangerous]: Let Argus use your screen to rename the file?"]);
    assert.match(r.result.text, /Renamed it\.\n\n\(4 steps on the screen, Claude Opus 5\.5\.\)/);
    assert.ok(h.results.every((x) => x.ok), JSON.stringify(h.results.map((x) => x.result.text)));
    assert.equal(h.results[0]!.result.images?.length, 1, "screenshots reach the model as images");
    // One line in the chat, its label moving along with the steps.
    const labels = [...new Set(h.views.map((v) => v.label))];
    assert.ok(labels.includes("Using your screen: rename the file · step 4, typing"), labels.join(" / "));
    assert.equal(new Set(h.views.map((v) => v.id)).size, 1, "one tool call view, not one per step");
    assert.equal(h.use.running(), false);
  });

  it("is never remembered, and \"full\" doesn't ask", async () => {
    const auto = harness("auto", []);
    await auto.runner.exec(auto.turn(), "computer_task", { task: "rename the file" });
    await auto.runner.exec(auto.turn(), "computer_task", { task: "rename the file" });
    assert.equal(auto.cards.length, 2, "a grant (isGranted: true) doesn't skip it");
    const full = harness("full", [{ action: "screenshot" }]);
    const r = await full.runner.exec(full.turn(), "computer_task", { task: "rename the file" });
    assert.equal(r.ok, true);
    assert.equal(full.cards.length, 0);
    // From a paired laptop it's a dangerous PC action: asked at the PC even in full (the device rules).
    assert.equal(decideCall({ mode: "full", tier: "frontier", risk: "dangerous", fromDevice: true, pcScoped: true, ask: "x" }).decision, "confirm");
  });

  it("a declined card runs nothing; no Claude means no task", async () => {
    const h = harness("auto", [{ action: "screenshot" }]);
    const r = await h.runner.exec(h.turn({ confirm: async () => false }), "computer_task", { task: "rename the file" });
    assert.equal(r.ok, false);
    assert.equal(h.screen.log.length, 0);
    const none = harness("full", [], { wait: "Claude isn't signed in." });
    const w = await none.runner.exec(none.turn(), "computer_task", { task: "x" });
    assert.match(w.result.text, /Claude isn't signed in\. Computer use needs Claude/);
    const codex = harness("full", [], { provider: "codex" });
    assert.match((await codex.runner.exec(codex.turn(), "computer_task", { task: "x" })).result.text, /needs Claude/);
  });

  it("a stop mid-task ends the loop and says so", async () => {
    let use!: ComputerUse;
    const h = harness("full", [], {
      async run(r) {
        await r.exec("computer", { action: "screenshot" });
        use.stop("you pressed Stop");
        const after = await r.exec("computer", { action: "click", coordinate: [1, 1] });
        assert.equal(after.ok, false);
        return "";
      },
    });
    use = h.use;
    const r = await h.runner.exec(h.turn(), "computer_task", { task: "rename the file" });
    assert.match(r.result.text, /^Stopped: you pressed Stop\./);
    assert.ok(!h.screen.log.some((l) => l.startsWith("click")));
  });

  it("asked from the phone, the card points at the phone's Stop; the task's line carries no picture (1.15)", async () => {
    const details: string[] = [];
    const h = harness("auto", [{ action: "screenshot" }]);
    const r = await h.runner.exec(h.turn({ source: "phone-voice", confirm: async (c) => (details.push(c.detail), true) }), "computer_task", { task: "rename the file" });
    assert.equal(r.ok, true, r.result.text);
    assert.match(details[0] ?? "", /Stop in the notification on this phone/);
    assert.doesNotMatch(details[0] ?? "", /banner/);
    const pc = harness("auto", []);
    await pc.runner.exec(pc.turn({ confirm: async (c) => (details.push(c.detail), true) }), "computer_task", { task: "rename the file" });
    assert.match(details[1] ?? "", /Ctrl\+Alt\+End or the Stop on the banner/);
    // Its screenshots went to the model only: the chat's one line has no image visual.
    assert.ok(h.views.every((v) => !v.visual), "no visual on the computer_task line");
  });

  it("who hears about it: the desktop and paired phones, never a paired PC (1.15)", () => {
    assert.equal(seesComputerUse({ auth: "local", device: {} }), true);
    assert.equal(seesComputerUse({ auth: "device", device: { kind: "android" } }), true);
    assert.equal(seesComputerUse({ auth: "device", device: { kind: "pc" } }), false);
    assert.equal(seesComputerUse({ auth: "device", device: {} }), false);
    assert.equal(seesComputerUse(null), false);
  });

  it("the step tool isn't a chat tool, and the local model reaches computer_task through more_tools", async () => {
    const step = computerStepTool();
    await assert.rejects(step.run({ action: "screenshot" }, {} as never), /only runs inside computer_task/);
    assert.equal(LOCAL_GATEWAY_TOOLS.computer_task, "this PC");
    assert.equal("computer" in LOCAL_GATEWAY_TOOLS, false);
  });
});

describe("Windows security prompts", () => {
  it("names an open firewall or consent prompt, never a minimized one or an ordinary app", async () => {
    const { blockingPrompt } = await import("../src/computer/screen-use.ts");
    assert.match(blockingPrompt([{ process: "PickerHost", title: "Windows Security" }]) ?? "", /security prompt is open.*Don't answer it yourself/);
    assert.equal(blockingPrompt([{ process: "PickerHost", title: "Windows Security", minimized: true }]), null);
    assert.equal(blockingPrompt([{ process: "chrome", title: "Windows Security - Google Search" }]), null);
  });
});
