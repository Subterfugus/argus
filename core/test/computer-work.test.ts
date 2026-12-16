/**
 * Computer and digital work: the browser agent's step rules, windows_setting (with a fake PowerShell runner: the
 * user's real settings are never flipped), file management in a temp folder, the system monitor's rules and
 * debounce, and macros run through the real tool runner.
 */
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Risk, Settings } from "@jarvis/protocol";
import { refuseTyping, sensitiveReason } from "../src/browser/sensitive.ts";
import { normRef, type ElementFacts } from "../src/browser/snapshot.ts";
import { parseUrl, type BrowserSession } from "../src/browser/session.ts";
import { browserAgentModel, chromeTool } from "../src/browser/tools.ts";
import { agentLaunchArgs, agentProfileDir, chromeProfileDir, legacyProfileDir, migrateAgentProfile, profileInUse, shortcutArguments } from "../src/browser/launch.ts";
import { nightLightBlob, nightLightState, onOff, parsePowerPlans, pickByName, settingsPageUri, windowsSettingTool, type WinSettingsDeps } from "../src/tools/pc/winsettings.ts";
import { assertMovable, bucketFor, describePlan, fileManageDeps, freeName, manageFilesTool, planOrganize } from "../src/tools/pc/filemanage.ts";
import { assertFileToolPath } from "../src/tools/pc/files.ts";
import { backupProblems, deviceProblems, diskProblems, healthProblems, securityProblems, Sustained, updateProblems, type Problem } from "../src/monitor/checks.ts";
import { SystemMonitor } from "../src/monitor/monitor.ts";
import { briefingSection, monitorFindings, sectionFrom, setBriefingMonitor } from "../src/monitor/briefing.ts";
import { checkMacro, describeMacro, fillInput, MacroStore, macroTools, type RecipeBrain, type ToolLookup } from "../src/macros.ts";
import { stricterMode, ToolRegistry, ToolRunner, type TurnToolState } from "../src/tools/runner.ts";
import { defineTool, type ToolContext, type ToolDef } from "../src/tools/types.ts";
import { validateArgs } from "../src/tools/validate.ts";
import { createLogger } from "../src/util/log.ts";
import { tempDir } from "./tmp-dirs.ts";

const log = createLogger("test");
const GB = 1024 ** 3;

function facts(p: Partial<ElementFacts>): ElementFacts {
  return { tag: "button", type: "", role: "", name: "", label: "", context: "", href: "", password: false, cardField: false, inForm: false, submits: false, searchForm: false, formHasPassword: false, formPasswordFilled: false, formHasCard: false, formAction: "", ...p };
}

describe("browser agent: which steps ask", () => {
  it("asks before paying, ordering, booking, sending, signing in, accepting terms and submitting forms", () => {
    assert.match(String(sensitiveReason(facts({ name: "Place order" }))), /pays for, orders or books/);
    assert.match(String(sensitiveReason(facts({ name: "Pay $42.00" }))), /pays/);
    assert.match(String(sensitiveReason(facts({ name: "Book a table" }))), /books/);
    assert.match(String(sensitiveReason(facts({ name: "Proceed to checkout" }))), /pays/);
    assert.match(String(sensitiveReason(facts({ name: "Send" }))), /sends or posts/);
    assert.match(String(sensitiveReason(facts({ name: "Sign in" }))), /signs in/);
    assert.match(String(sensitiveReason(facts({ name: "Continue", submits: true, inForm: true, formHasPassword: true, formPasswordFilled: true }))), /password that's already filled in/);
    assert.match(String(sensitiveReason(facts({ name: "I agree" }))), /accepts terms/);
    assert.match(String(sensitiveReason(facts({ tag: "input", type: "checkbox", name: "on", label: "I accept the terms of service" }))), /accepts terms/);
    assert.match(String(sensitiveReason(facts({ name: "Next", submits: true, inForm: true, formHasCard: true }))), /card details/);
    assert.match(String(sensitiveReason(facts({ name: "Continue", submits: true, inForm: true, formAction: "/apply" }))), /submits a form \(to \/apply\)/);
    // Pressing Enter in a form is a submit too.
    assert.match(String(sensitiveReason(facts({ tag: "input", type: "text", name: "Your message", inForm: true }), "submit")), /submits a form/);
  });

  it("always asks before deleting, removing, cancelling an order or subscription, or unsubscribing", () => {
    for (const name of ["Delete", "Delete conversation", "Remove", "Remove from cart", "Discard draft", "Unsubscribe", "Cancel order", "Cancel my subscription", "Cancel membership", "Close account", "Empty trash", "Deactivate"]) {
      assert.match(String(sensitiveReason(facts({ tag: "a", name, href: "https://example.com/x" }))), /deletes, removes or cancels/, name);
    }
    // Even inside a cookie banner, and on a plain link.
    assert.match(String(sensitiveReason(facts({ name: "Remove all", context: "cookie" }))), /deletes/);
    // "Subscribe" is still a payment-like step; "Unsubscribe" is the destructive one (\bsubscribe never matched it).
    assert.match(String(sensitiveReason(facts({ name: "Subscribe" }))), /pays/);
    // A dialog's plain Cancel isn't destructive.
    assert.equal(sensitiveReason(facts({ name: "Cancel" })), null);
  });

  it("doesn't ask for ordinary steps, searches or cookie banners", () => {
    assert.equal(sensitiveReason(facts({ tag: "a", name: "Menu", href: "https://example.com/menu" })), null);
    assert.equal(sensitiveReason(facts({ name: "Next page" })), null);
    assert.equal(sensitiveReason(facts({ tag: "input", type: "text", name: "Search", inForm: true, searchForm: true }), "submit"), null);
    assert.equal(sensitiveReason(facts({ name: "Accept all", context: "cookie" })), null);
    assert.equal(sensitiveReason(facts({ name: "Accept all cookies" })), null);
  });

  it("in the owner's signed-in Chrome: asks before account and security changes, public actions, invitations and app access", () => {
    for (const name of ["Change password", "Update email address", "Turn off 2-Step Verification", "Forget this device", "Sign out of all sessions", "Add a passkey", "Revoke access", "Authorize app"]) {
      assert.match(String(sensitiveReason(facts({ name }))), /account or security setting/, name);
    }
    for (const name of ["Like", "Follow", "Upvote", "Join group", "Block user", "Report"]) assert.match(String(sensitiveReason(facts({ name }))), /publicly under your account/, name);
    assert.equal(sensitiveReason(facts({ tag: "a", name: "Sites like this", href: "https://example.com/x" })), null, "a link that merely says like");
    for (const name of ["Forward", "Reply all", "Retweet"]) assert.match(String(sensitiveReason(facts({ name }))), /sends or posts/, name);
    for (const name of ["RSVP", "Accept invitation", "Decline invite"]) assert.match(String(sensitiveReason(facts({ name }))), /answers an invitation/, name);
    // Saves, switches and choices on an account / settings page.
    assert.match(String(sensitiveReason(facts({ name: "Save", pageUrl: "https://myaccount.google.com/personal-info" }))), /setting on your account/);
    assert.match(String(sensitiveReason(facts({ tag: "input", type: "checkbox", label: "Show my email", pageUrl: "https://example.com/settings/privacy" }))), /setting on your account/);
    assert.match(String(sensitiveReason(facts({ tag: "select", label: "Who can see this" , pageUrl: "https://social.example.com/account/privacy" }), "choose")), /setting on your account/);
    assert.equal(sensitiveReason(facts({ tag: "select", label: "Party size", pageUrl: "https://bistro.example.com/book" }), "choose"), null);
    assert.equal(sensitiveReason(facts({ name: "Next page", pageUrl: "https://example.com/news" })), null);
    // An app asking for access to the account (OAuth consent).
    assert.match(String(sensitiveReason(facts({ name: "Allow", pageUrl: "https://accounts.example.com/o/oauth2/consent?client_id=x" }))), /gives an app access/);
    // Enter in a chat box outside any form may send; in a search box it doesn't ask.
    assert.match(String(sensitiveReason(facts({ tag: "div", role: "textbox", name: "Message #general" }), "submit")), /may send a message/);
    assert.equal(sensitiveReason(facts({ tag: "input", type: "search", name: "Search mail" }), "submit"), null);
    // Payments and transfers.
    assert.match(String(sensitiveReason(facts({ name: "Confirm transfer" }))), /pays/);
    assert.match(String(sensitiveReason(facts({ name: "Buy again" }))), /pays/);
    assert.equal(sensitiveReason(facts({ name: "Add to cart" })), null, "adding to a cart isn't buying");
  });

  it("never types passwords, card, bank or identity numbers", () => {
    assert.match(String(refuseTyping(facts({ tag: "input", type: "text", idField: true, label: "Routing number" }))), /bank account or identity/);
    assert.equal(refuseTyping(facts({ tag: "input", type: "text", oneTimeCode: true, label: "Verification code" })), null, "a one-time code is asked about (session.ts), not refused");
  });

  it("never types passwords or card numbers", () => {
    assert.match(String(refuseTyping(facts({ tag: "input", type: "password", password: true }))), /never type passwords/);
    assert.match(String(refuseTyping(facts({ tag: "input", type: "text", label: "PIN" }))), /password/);
    assert.match(String(refuseTyping(facts({ tag: "input", type: "text", cardField: true }))), /card/);
    assert.equal(refuseTyping(facts({ tag: "input", type: "email", label: "Email" })), null);
  });

  it("refs and URLs", () => {
    assert.equal(normRef("e12"), "e12");
    assert.equal(normRef("[E7]"), "e7");
    assert.equal(normRef("ref=e3"), "e3");
    assert.equal(normRef("button"), null);
    assert.equal(parseUrl("example.com/a").toString(), "https://example.com/a");
    assert.equal(parseUrl("localhost:8080").host, "localhost:8080");
    assert.throws(() => parseUrl("javascript:alert(1)"), /only opens http and https/);
    assert.throws(() => parseUrl("file:///C:/x"), /only opens http and https/);
  });

  it("browserAgentModel is Opus 5.5 medium first, then the active brain", () => {
    assert.deepEqual(browserAgentModel({ provider: "codex", model: "gpt-6.2-terra" }), [
      { provider: "claude", model: "claude-opus-5-5", effort: "medium" },
      { provider: "codex", model: "gpt-6.2-terra" },
    ]);
    assert.deepEqual(browserAgentModel({ provider: "claude", model: "claude-opus-5-5" }), [{ provider: "claude", model: "claude-opus-5-5", effort: "medium" }]);
  });
});

describe("Argus's Chrome: where its profile lives, the move out of the install folder, the shortcut", () => {
  const env = { LOCALAPPDATA: "C:\\Users\\Me\\AppData\\Local" } as NodeJS.ProcessEnv;
  const OLD = "C:\\Users\\Me\\AppData\\Local\\Jarvis\\agent-browser";
  const NEW = "C:\\Users\\Me\\AppData\\Local\\Argus Chrome";
  /** Where it was from 1.14 until the app was renamed (1.20): a PC that has it keeps using it. */
  const NAMED_BEFORE = "C:\\Users\\Me\\AppData\\Local\\Jarvis Chrome";
  const fsOf = (have: string[]) => {
    const set = new Set(have.map((p) => p.toLowerCase()));
    const renames: [string, string][] = [];
    return {
      renames,
      exists: (p: string) => set.has(p.toLowerCase()),
      rename(a: string, b: string) {
        renames.push([a, b]);
        set.delete(a.toLowerCase());
        set.add(b.toLowerCase());
      },
    };
  };

  it("lives outside the install folder; the old folder is used only until it moves", () => {
    assert.equal(chromeProfileDir(env), NEW);
    assert.equal(legacyProfileDir(env), OLD);
    assert.equal(agentProfileDir(env, fsOf([]).exists), NEW);
    assert.equal(agentProfileDir(env, fsOf([OLD]).exists), OLD);
    assert.equal(agentProfileDir(env, fsOf([OLD, NEW]).exists), NEW);
    // Renamed to Argus: a PC that already has "Jarvis Chrome" goes on using it, even when "Argus Chrome" appears too.
    assert.equal(chromeProfileDir(env, fsOf([NAMED_BEFORE]).exists), NAMED_BEFORE);
    assert.equal(agentProfileDir(env, fsOf([NAMED_BEFORE]).exists), NAMED_BEFORE);
    assert.equal(agentProfileDir(env, fsOf([NAMED_BEFORE, NEW, OLD]).exists), NAMED_BEFORE);
  });

  it("moves the old profile once, never while a browser has it open, and leaves it on a failure", () => {
    let io = fsOf([OLD]);
    assert.deepEqual(migrateAgentProfile(env, io), { moved: true, to: NEW });
    assert.deepEqual(io.renames, [[OLD, NEW]]);
    assert.deepEqual(migrateAgentProfile(env, io), { moved: false, why: "nothing to move" });
    io = fsOf([OLD, `${OLD}\\lockfile`]);
    assert.deepEqual(migrateAgentProfile(env, io), { moved: false, why: "in use" });
    assert.equal(io.renames.length, 0);
    io = fsOf([OLD, NEW]);
    assert.deepEqual(migrateAgentProfile(env, io), { moved: false, why: "already moved" });
    io = fsOf([OLD, NAMED_BEFORE]);
    assert.deepEqual(migrateAgentProfile(env, io), { moved: false, why: "already moved" });
    const failing = { exists: fsOf([OLD]).exists, rename: () => { throw new Error("EBUSY: resource busy"); } };
    const r = migrateAgentProfile(env, failing);
    assert.equal(r.moved, false);
    assert.equal(!r.moved && r.why, "failed");
    assert.equal(profileInUse(OLD, fsOf([`${OLD}\\lockfile`]).exists), true);
  });

  it("always runs with the debugging port on 127.0.0.1, shown; the shortcut carries the same flags", () => {
    const shown = agentLaunchArgs(NEW, false);
    assert.ok(shown.includes(`--user-data-dir=${NEW}`));
    assert.ok(shown.includes("--remote-debugging-port=0"));
    assert.ok(shown.includes("--remote-debugging-address=127.0.0.1"));
    assert.ok(!shown.some((a) => a.startsWith("--headless")), "the owner's browser is never headless");
    assert.ok(!shown.some((a) => a.startsWith("--disable-features")), "the owner's browser keeps translate and autofill");
    assert.ok(agentLaunchArgs(NEW, true).includes("--headless=new"));
    assert.equal(shortcutArguments(NEW), `--user-data-dir="${NEW}" --remote-debugging-port=0 --remote-debugging-address=127.0.0.1 --no-first-run --no-default-browser-check --disable-backgrounding-occluded-windows`);
  });

  it("the chrome tool: reading is safe and outside text; closing a tab is risky; a home-network page asks", async () => {
    const fake = { privateReason: async (u: URL) => (u.hostname === "192.168.1.1" ? "your home network" : undefined) } as unknown as BrowserSession;
    const t = chromeTool(() => fake);
    assert.equal(t.risk, "safe");
    assert.equal(t.untrusted, "web pages");
    const ctx = {} as ToolContext;
    assert.equal(await t.check!({ action: "read" }, ctx), undefined);
    assert.deepEqual(await t.check!({ action: "close", tab: "t2" }, ctx), { risk: "risky" });
    assert.deepEqual(await t.check!({ action: "open", url: "http://192.168.1.1/" }, ctx), { ask: "192.168.1.1 is your home network, not the public web.", risk: "risky" });
    assert.equal(await t.check!({ action: "open", url: "https://example.com" }, ctx), undefined);
    assert.ok(validateArgs(t.parameters, { action: "read", tab: "all" }).ok);
    assert.ok(!validateArgs(t.parameters, { action: "scrape" }).ok);
  });
});

// ───────────── windows_setting ─────────────

function fakePs(answers: [RegExp, string | ((s: string) => string)][]): WinSettingsDeps & { scripts: string[]; opened: string[] } {
  const scripts: string[] = [];
  const opened: string[] = [];
  return {
    scripts,
    opened,
    async ps(script) {
      scripts.push(script);
      for (const [re, out] of answers) if (re.test(script)) return typeof out === "function" ? out(script) : out;
      return "";
    },
    async open(t) {
      opened.push(t);
    },
  };
}

const NL_OFF = Uint8Array.from(Buffer.from("43420100 0a020100 2a06a9ac d2c6062a 2b0e1343 420100d0 0a02c614 9ddfb2af 8fb78bee 01000000 00".replace(/\s/g, ""), "hex"));

describe("windows_setting", () => {
  const ctx = {} as ToolContext;
  it("parses what it reads", () => {
    assert.equal(onOff("On"), "on");
    assert.equal(onOff("disable"), "off");
    assert.equal(onOff("maybe"), null);
    const plans = parsePowerPlans(`Existing Power Schemes (* Active)\n-----\nPower Scheme GUID: 381b4222-f694-41f0-9685-ff5bb260df2e  (Balanced)\nPower Scheme GUID: 8c5e7fda-e8bf-4a96-9a85-a6e23a8c635c  (High performance) *`);
    assert.deepEqual(plans, [
      { guid: "381b4222-f694-41f0-9685-ff5bb260df2e", name: "Balanced", active: false },
      { guid: "8c5e7fda-e8bf-4a96-9a85-a6e23a8c635c", name: "High performance", active: true },
    ]);
    assert.equal(pickByName([{ name: "Speakers (Realtek)" }, { name: "Headphones (USB)" }], "headphones").hit?.name, "Headphones (USB)");
    assert.equal(pickByName([{ name: "Speakers A" }, { name: "Speakers B" }], "speakers").hit, undefined);
    assert.equal(settingsPageUri("Bluetooth"), "ms-settings:bluetooth");
    assert.equal(settingsPageUri("ms-settings:display"), "ms-settings:display");
    assert.equal(settingsPageUri("windows update please"), "ms-settings:windowsupdate");
    assert.equal(settingsPageUri("ms-settings:x;calc"), null);
  });

  it("switches night light's blob both ways and refuses a layout it doesn't know", () => {
    assert.equal(nightLightState(NL_OFF), "off");
    const on = nightLightBlob(NL_OFF, true)!;
    assert.equal(on.length, 43);
    assert.equal(nightLightState(on), "on");
    assert.deepEqual([...on.subarray(23, 25)], [0x10, 0x00]);
    assert.equal(on[10], NL_OFF[10]! + 1, "timestamp bumped");
    const off = nightLightBlob(on, false)!;
    assert.equal(nightLightState(off), "off");
    assert.deepEqual([...off.subarray(0, 10)], [...NL_OFF.subarray(0, 10)]);
    assert.deepEqual([...off.subarray(19)], [...NL_OFF.subarray(19)]);
    assert.equal(nightLightBlob(new Uint8Array(30), true), null);
  });

  it("reading is safe; changing is risky; Wi-Fi off is dangerous", async () => {
    const t = windowsSettingTool(fakePs([]));
    assert.equal(t.risk, "safe");
    assert.equal(await t.check!({ setting: "theme" }, ctx), undefined);
    assert.deepEqual(await t.check!({ setting: "theme", value: "dark" }, ctx), { risk: "risky" });
    assert.deepEqual(await t.check!({ setting: "wifi", value: "off" }, ctx), { risk: "dangerous" });
    assert.deepEqual(await t.check!({ setting: "wifi", value: "on" }, ctx), { risk: "risky" });
    assert.equal(await t.check!({ setting: "page", value: "display" }, ctx), undefined);
  });

  it("theme: reads and writes both keys", async () => {
    const d = fakePs([[/ConvertTo-Json -Compress @\{ apps/, '{"apps":0,"system":1}']]);
    const t = windowsSettingTool(d);
    assert.match(await t.run({ setting: "theme" }, ctx) as string, /Apps are in dark mode; Windows itself .* light mode/);
    assert.match(await t.run({ setting: "theme", value: "light" }, ctx) as string, /light mode/);
    const w = d.scripts.at(-1)!;
    assert.match(w, /AppsUseLightTheme -Value 1/);
    assert.match(w, /SystemUsesLightTheme -Value 1/);
    assert.match(w, /ImmersiveColorSet/);
    await assert.rejects(t.run({ setting: "theme", value: "purple" }, ctx), /dark or light/);
  });

  it("night light: writes the switched blob, or opens the page for a layout it doesn't know", async () => {
    const d = fakePs([[/ToBase64String/, Buffer.from(NL_OFF).toString("base64")]]);
    const t = windowsSettingTool(d);
    assert.equal(await t.run({ setting: "night_light" }, ctx), "Night light is off.");
    assert.equal(await t.run({ setting: "night_light", value: "on" }, ctx), "Night light is now on.");
    const b64 = /FromBase64String\('([^']+)'\)/.exec(d.scripts.at(-1)!)![1]!;
    assert.equal(nightLightState(Buffer.from(b64, "base64")), "on");
    const odd = fakePs([[/ToBase64String/, Buffer.from([1, 2, 3]).toString("base64")]]);
    assert.match(await windowsSettingTool(odd).run({ setting: "night_light", value: "on" }, ctx) as string, /opened the Night light page/);
    assert.deepEqual(odd.opened, ["ms-settings:nightlight"]);
    assert.ok(!odd.scripts.some((s) => /Set-ItemProperty/.test(s)), "never writes a blob it doesn't understand");
  });

  it("radios, Focus, brightness, audio and power plan go through the right calls", async () => {
    const d = fakePs([
      [/SetStateAsync\('Off'\)/, '[{"kind":"Bluetooth","state":"Off","name":"Bluetooth"}]'],
      [/GetRadiosAsync/, '[{"kind":"Bluetooth","state":"On","name":"Bluetooth"},{"kind":"WiFi","state":"On","name":"Wi-Fi"}]'],
      [/netsh wlan/, "    SSID                   : ExampleNet\n"],
      [/DeactivateFocus/, "False"],
      [/TryStartFocusSession/, "True"],
      [/IsFocusActive/, "False"],
      [/WmiSetBrightness/, "NONE"],
      [/WmiMonitorBrightness/, "NONE"],
      [/::List\(0\)/, "{0.0.0.00000000}.{a}\tSpeakers (Realtek)\t1\n{0.0.0.00000000}.{b}\tHeadphones (USB)\t0\n"],
      [/powercfg \/list/, "Power Scheme GUID: 381b4222-f694-41f0-9685-ff5bb260df2e  (Balanced) *\nPower Scheme GUID: a1841308-3541-4fab-bc81-f71556f20b4a  (Power saver)"],
    ]);
    const t = windowsSettingTool(d);
    assert.equal(await t.run({ setting: "bluetooth" }, ctx), "Bluetooth is on.");
    assert.equal(await t.run({ setting: "wifi" }, ctx), "Wi-Fi is on. Connected to ExampleNet.");
    assert.equal(await t.run({ setting: "bluetooth", value: "off" }, ctx), "Bluetooth is now off.");
    assert.match(d.scripts.at(-1)!, /Kind -eq 'Bluetooth'/);
    assert.equal(await t.run({ setting: "focus", value: "on" }, ctx), "Focus (Do not disturb) is now on.");
    await assert.rejects(t.run({ setting: "brightness", value: "50" }, ctx), /monitor's own buttons/);
    assert.match(await t.run({ setting: "audio_output" }, ctx) as string, /Default speakers: Speakers \(Realtek\)/);
    assert.equal(await t.run({ setting: "audio_output", value: "headphones" }, ctx), "Default speakers is now Headphones (USB).");
    assert.match(d.scripts.at(-1)!, /SetDefault\('\{0\.0\.0\.00000000\}\.\{b\}'\)/);
    assert.equal(await t.run({ setting: "power_plan", value: "saver" }, ctx), "Power plan is now Power saver.");
    assert.match(d.scripts.at(-1)!, /powercfg \/setactive a1841308-3541-4fab-bc81-f71556f20b4a/);
    assert.equal(await t.run({ setting: "page", value: "sound" }, ctx), "Opened Settings (ms-settings:sound).");
    assert.deepEqual(d.opened, ["ms-settings:sound"]);
  });

  it("quotes device names with psq", async () => {
    const d = fakePs([[/::List\(1\)/, "{x}.{it's}\tMic 'Pro'\t0\n"]]);
    await windowsSettingTool(d).run({ setting: "audio_input", value: "mic" }, ctx);
    assert.match(d.scripts.at(-1)!, /SetDefault\('\{x\}\.\{it''s\}'\)/);
  });
});

// ───────────── file management ─────────────

describe("file management", () => {
  let dir = "";
  const ctx = () => ({ dataDir: path.join(dir, "data"), signal: new AbortController().signal, log } as unknown as ToolContext);
  before(() => {
    dir = tempDir("jarvis-files-");
  });
  after(() => fs.rmSync(dir, { recursive: true, force: true }));

  it("moves, copies, renames and makes folders without overwriting", async () => {
    const a = path.join(dir, "a.txt");
    fs.writeFileSync(a, "A");
    fs.mkdirSync(path.join(dir, "box"));
    let r = (await manageFilesTool.run({ action: "copy", path: a, to: path.join(dir, "box") }, ctx())) as { text: string };
    assert.match(r.text, /Copied .*a\.txt → .*box[\\/]a\.txt/);
    r = (await manageFilesTool.run({ action: "copy", path: a, to: path.join(dir, "box") }, ctx())) as { text: string };
    assert.match(r.text, /a \(2\)\.txt.*was taken/);
    r = (await manageFilesTool.run({ action: "rename", path: a, to: "b.txt" }, ctx())) as { text: string };
    assert.ok(fs.existsSync(path.join(dir, "b.txt")) && !fs.existsSync(a));
    r = (await manageFilesTool.run({ action: "move", path: path.join(dir, "b.txt"), to: path.join(dir, "box", "c.txt") }, ctx())) as { text: string };
    assert.equal(fs.readFileSync(path.join(dir, "box", "c.txt"), "utf8"), "A");
    r = (await manageFilesTool.run({ action: "make_folder", path: path.join(dir, "new", "deep") }, ctx())) as { text: string };
    assert.ok(fs.statSync(path.join(dir, "new", "deep")).isDirectory());
    await assert.rejects(manageFilesTool.run({ action: "rename", path: path.join(dir, "box"), to: "x/y" }, ctx()), /just the new name/);
    await assert.rejects(manageFilesTool.run({ action: "move", path: path.join(dir, "box"), to: path.join(dir, "box", "inner") + path.sep }, ctx()), /inside itself/);
  });

  it("deletes only to the Recycle Bin, and only on drives that have one", async () => {
    const f = path.join(dir, "old.log");
    fs.writeFileSync(f, "x");
    const real = { ...fileManageDeps };
    const recycled: string[] = [];
    fileManageDeps.recycle = async (p) => void recycled.push(p);
    try {
      fileManageDeps.driveType = async () => "Fixed";
      const r = (await manageFilesTool.run({ action: "delete", path: f }, ctx())) as { text: string };
      assert.match(r.text, /Recycle Bin/);
      assert.deepEqual(recycled, [f]);
      fileManageDeps.driveType = async () => "Removable";
      await assert.rejects(manageFilesTool.run({ action: "delete", path: f }, ctx()), /no Recycle Bin/);
      assert.equal(recycled.length, 1);
    } finally {
      Object.assign(fileManageDeps, real);
    }
  });

  it("refuses system folders, whole drives and the home folder; credential folders are ordinary (the owner's choice)", async () => {
    assert.throws(() => assertMovable("C:\\"), /whole drive/);
    assert.throws(() => assertMovable(os.homedir()), /home folder/);
    assert.throws(() => assertMovable(path.join(process.env.SystemRoot || "C:\\Windows", "System32", "drivers")), /belongs to Windows/);
    assert.throws(() => assertMovable(path.join(os.homedir(), "Downloads")), /main folders/);
    assert.doesNotThrow(() => assertFileToolPath(path.join(os.homedir(), ".ssh", "id_rsa")));
    assert.doesNotThrow(() => assertFileToolPath(path.join(process.env.APPDATA ?? os.homedir(), "Argus", "local-token")));
    // Network paths are allowed for file tools (the owner's choice); devices and raw disks aren't.
    await assert.rejects(manageFilesTool.run({ action: "copy", path: "\\\\.\\PhysicalDrive0", to: dir }, ctx()), /device or raw disk path/);
    await assert.rejects(manageFilesTool.run({ action: "copy", path: path.join(dir, "x.txt"), to: "\\\\?\\GLOBALROOT\\Device\\Harddisk0" }, ctx()), /device or raw disk path/);
  });

  it("Startup and a PowerShell profile are dangerous; moving an installer is just risky", async () => {
    const startup = path.join(os.homedir(), "AppData", "Roaming", "Microsoft", "Windows", "Start Menu", "Programs", "Startup");
    assert.deepEqual(await manageFilesTool.check!({ action: "copy", path: path.join(dir, "box", "c.txt"), to: path.join(startup, "x.bat") }, ctx()), { risk: "dangerous" });
    const profile = path.join(os.homedir(), "Documents", "WindowsPowerShell", "Microsoft.PowerShell_profile.ps1");
    assert.deepEqual(await manageFilesTool.check!({ action: "copy", path: path.join(dir, "x.ps1"), to: profile }, ctx()), { risk: "dangerous" });
    assert.deepEqual(await manageFilesTool.check!({ action: "move", path: path.join(dir, "setup.exe"), to: dir }, ctx()), { risk: "risky" });
    assert.deepEqual(await manageFilesTool.check!({ action: "delete", path: path.join(dir, "x.txt") }, ctx()), { risk: "risky" });
  });

  it("plans a sort by type or date, leaving hidden files and downloads in progress", () => {
    const now = Date.UTC(2026, 10, 22, 12);
    const files = [
      { name: "a.jpg", size: 10, mtimeMs: Date.UTC(2026, 9, 3) },
      { name: "b.pdf", size: 20, mtimeMs: Date.UTC(2026, 10, 1) },
      { name: "setup.exe", size: 30, mtimeMs: Date.UTC(2025, 0, 5) },
      { name: "weird.xyz", size: 1, mtimeMs: Date.UTC(2026, 0, 1) },
      { name: "desktop.ini", size: 1, mtimeMs: 0 },
      { name: "movie.mp4.crdownload", size: 1, mtimeMs: 0 },
      { name: "fresh.png", size: 1, mtimeMs: now - 1000 },
    ];
    const byType = planOrganize(files, "type", now);
    assert.deepEqual(byType.moves.map((m) => `${m.name}>${m.folder}`), ["a.jpg>Images", "b.pdf>Documents", "setup.exe>Installers", "weird.xyz>Other"]);
    assert.equal(byType.skipped, 3);
    assert.equal(bucketFor(files[0]!, "month"), "2026-10");
    assert.equal(bucketFor(files[2]!, "year"), "2025");
    assert.match(describePlan("D", byType, 61), /4 files .* into 4 folders/);
    assert.equal(freeName("/nope/a.txt", (p) => p === "/nope/a.txt" || p === "/nope/a (2).txt"), "/nope/a (3).txt");
  });

  it("organize previews without moving, then moves on apply; the card shows the plan", async () => {
    const dl = path.join(dir, "dl");
    fs.mkdirSync(dl);
    for (const n of ["p.png", "q.docx", "r.zip"]) {
      fs.writeFileSync(path.join(dl, n), n);
      const old = new Date(Date.now() - 86400_000);
      fs.utimesSync(path.join(dl, n), old, old);
    }
    fs.mkdirSync(path.join(dl, "Images"));
    fs.writeFileSync(path.join(dl, "Images", "p.png"), "existing");
    assert.equal(manageFilesTool.risk, "safe");
    assert.equal(await manageFilesTool.check!({ action: "organize", path: dl }, ctx()), undefined, "a preview needs no OK");
    assert.deepEqual(await manageFilesTool.check!({ action: "organize", path: dl, apply: true }, ctx()), { risk: "risky" });
    const preview = (await manageFilesTool.run({ action: "organize", path: dl }, ctx())) as string;
    assert.match(preview, /Preview \(nothing moved yet\)/);
    assert.ok(fs.existsSync(path.join(dl, "p.png")));
    const card = await manageFilesTool.prepare!({ action: "organize", path: dl, apply: true }, ctx());
    assert.match(card.detail, /Images\\ \(1\): p\.png/);
    const r = (await manageFilesTool.run({ action: "organize", path: dl, apply: true }, ctx())) as { text: string };
    assert.match(r.text, /moved 3 files into 3 folders/);
    assert.equal(fs.readFileSync(path.join(dl, "Images", "p.png"), "utf8"), "existing", "nothing overwritten");
    assert.equal(fs.readFileSync(path.join(dl, "Images", "p (2).png"), "utf8"), "p.png");
    assert.ok(fs.existsSync(path.join(dl, "Archives", "r.zip")));
  });
});

// ───────────── system monitor ─────────────

describe("system monitor", () => {
  const now = Date.UTC(2026, 10, 22, 9);

  it("disk space, disk health and restarts", () => {
    const p = diskProblems({ disks: [{ id: "C:", size: 1000 * GB, free: 93 * GB }, { id: "D:", size: 500 * GB, free: 15 * GB }, { id: "E:", size: 100 * GB, free: 1.5 * GB }, { id: "R:", size: 0.5 * GB, free: 0 }] });
    assert.deepEqual(p.map((x) => `${x.id}:${x.sig}`), ["disk:D::low", "disk:E::critical"]);
    assert.match(p[1]!.body, /1\.5 GB free of 100 GB/);
    assert.equal(healthProblems({ physical: [{ name: "NVMe A", health: "Healthy" }, { name: "HDD B", health: "Warning", status: "Predictive Failure" }] })[0]!.body, 'Windows reports the disk "HDD B" as Warning (Predictive Failure). Back up what\'s on it soon.');
  });

  it("Defender, threats and the firewall, minding third-party products", () => {
    const off = securityProblems({ defender: { rtp: false, av: true, sigAgeDays: 9, mode: "Normal" }, firewall: [{ name: "Public", enabled: false }, { name: "Private", enabled: true }] }, now);
    assert.deepEqual(off.map((x) => `${x.id}:${x.sig}`), ["defender:rtp:off", "defender:signatures:week", "firewall:Public"]);
    const third = securityProblems({ defender: { rtp: false, sigAgeDays: 30, mode: "Passive Mode" }, otherAv: ["Example AV"], firewall: [{ name: "Public", enabled: false }], otherFirewall: ["Example FW"] }, now);
    assert.deepEqual(third, []);
    const threats = securityProblems({ threats: [{ id: "2", name: "Trojan:Example", at: now - 3600_000 }, { id: "1", name: "Old", at: now - 3600_000, resolved: true }] }, now);
    assert.equal(threats[0]!.sig, "2");
  });

  it("only failed updates that haven't installed since", () => {
    const day = 86400_000;
    const p = updateProblems(
      {
        updates: [
          { title: "2026-11 Cumulative Update (KB5099001)", at: now - 1 * day, result: 2 },
          { title: "2026-11 Cumulative Update (KB5099001)", at: now - 2 * day, result: 4 },
          { title: "Driver update (KB1234567)", at: now - 3 * day, result: 4 },
          { title: "Ancient (KB7654321)", at: now - 40 * day, result: 4 },
        ],
      },
      now,
    );
    assert.equal(p.length, 1);
    assert.equal(p[0]!.sig, "KB1234567");
  });

  it("backups and paired devices", () => {
    const up = now - 5 * 3600_000;
    assert.deepEqual(backupProblems({ newestAt: now - 3600_000 }, now, up), []);
    assert.equal(backupProblems({ newestAt: now - 3 * 86400_000 }, now, up)[0]!.sig, "overdue");
    assert.equal(backupProblems({ newestAt: now - 3 * 86400_000 }, now, now - 60_000).length, 0, "not right after a start");
    assert.equal(backupProblems({ newestAt: now, lastError: "Not enough space" }, now, up)[0]!.sig, "failed");
    const d = deviceProblems(
      [
        { id: "p1", name: "Example Phone", kind: "android", online: false, pairedAt: now - 30 * 86400_000, lastSeenAt: now - 3 * 86400_000 },
        { id: "p2", name: "Laptop", kind: "pc", online: false, pairedAt: now - 30 * 86400_000, lastSeenAt: now - 3 * 86400_000 },
        { id: "p3", name: "Online", kind: "android", online: true, lastSeenAt: now - 9 * 86400_000 },
        { id: "p4", name: "Never", kind: "android", online: false, pairedAt: now - 30 * 86400_000 },
      ],
      now,
    );
    assert.deepEqual(d.map((x) => x.id), ["device:p1"]);
    const s = new Sustained(3);
    assert.deepEqual([s.feed(true), s.feed(true), s.feed(false), s.feed(true), s.feed(true), s.feed(true)], [false, false, false, false, false, true]);
  });

  it("raises each problem once, again when it changes or comes back, retries held ones, and remembers across restarts", async () => {
    let disk: { id: string; size: number; free: number }[] = [{ id: "C:", size: 1000 * GB, free: 3 * GB }];
    let heavyOk = true;
    const raised: string[] = [];
    let atPc = false;
    let saved: string | null = null;
    const store = { load: () => saved, save: (j: string) => void (saved = j) };
    let t = now;
    const mk = () =>
      new SystemMonitor({
        log,
        now: () => t,
        probe: async (w) => {
          if (w === "light") return { disks: disk, physical: [], rebootPending: false };
          if (!heavyOk) throw new Error("probe failed");
          return { defender: { rtp: true, av: true, sigAgeDays: 0, mode: "Normal" }, firewall: [] };
        },
        backups: () => ({ newestAt: t }),
        devices: () => [],
        memory: () => ({ freeMiB: 8000, totalMiB: 32000 }),
        raise: (p) => (raised.push(`${p.id}:${p.sig}:${atPc}`), atPc),
        store,
      });
    const m = mk();
    await m.tick();
    assert.deepEqual(raised, ["disk:C::low:false"], "offered; held (user away)");
    await m.tick();
    assert.equal(raised.length, 2, "held: offered again");
    atPc = true;
    await m.tick();
    await m.tick();
    assert.equal(raised.length, 3, "given once, then quiet");
    disk = [{ id: "C:", size: 1000 * GB, free: 1 * GB }];
    t += 31 * 60_000;
    await m.tick();
    assert.equal(raised.at(-1), "disk:C::critical:true", "raised again when it got worse");
    // A restart doesn't repeat it.
    const m2 = mk();
    await m2.tick();
    assert.equal(raised.length, 4);
    // Gone, then back: raised again.
    disk = [{ id: "C:", size: 1000 * GB, free: 500 * GB }];
    t += 31 * 60_000;
    await m2.tick();
    disk = [{ id: "C:", size: 1000 * GB, free: 1 * GB }];
    t += 31 * 60_000;
    await m2.tick();
    assert.equal(raised.length, 5);
    assert.equal(m2.problems().length, 1);
    // A failed probe isn't "all clear".
    heavyOk = false;
    t += 7 * 3600_000;
    await m2.tick();
    assert.equal(raised.length, 5);
  });

  it("memory pressure only when it lasts", async () => {
    const raised: string[] = [];
    let free = 1000;
    const m = new SystemMonitor({ log, probe: async () => ({}), backups: () => ({ newestAt: Date.now() }), devices: () => [], memory: () => ({ freeMiB: free, totalMiB: 32000 }), raise: (p) => (raised.push(p.id), true) });
    await m.tick();
    await m.tick();
    assert.deepEqual(raised, []);
    await m.tick();
    assert.deepEqual(raised, ["memory"]);
    free = 16000;
    await m.tick();
    assert.equal(m.problems().length, 0);
  });

  it("the briefing section lists what's wrong, most serious first", async () => {
    const p = (id: string, severity: Problem["severity"]): Problem => ({ id, sig: "x", severity, title: id, body: `${id} body`, speech: id });
    assert.equal(sectionFrom([]), null);
    const s = sectionFrom([p("a", "warn"), p("b", "critical")])!;
    assert.deepEqual(s, { id: "system", title: "Your PC", lines: ["b body", "a body"], priority: 80 });
    assert.equal(await briefingSection(), null);
    setBriefingMonitor({ problems: () => [p("disk", "warn")] });
    assert.deepEqual((await briefingSection())?.lines, ["disk body"]);
    // "Any problems with my PC?" (system_status) sees the same findings.
    assert.deepEqual(monitorFindings(), ["disk body"]);
    setBriefingMonitor({ problems: () => [] });
    assert.deepEqual(monitorFindings(), [], "a monitor that found nothing");
    setBriefingMonitor(null);
    assert.equal(monitorFindings(), null, "no monitor: system_status says nothing about health checks");
  });
});

// ───────────── macros (through the real runner) ─────────────

function harness(mode: Settings["autonomy"], extra: ToolDef[] = [], brain?: RecipeBrain) {
  const ran: string[] = [];
  const mk = (name: string, risk: Risk) =>
    defineTool<{ value?: string }>({
      name,
      description: name,
      parameters: { type: "object", properties: { value: { type: "string" } } },
      risk,
      label: () => name,
      async run(a) {
        ran.push(`${name}(${a.value ?? ""})`);
        return `${name} ok`;
      },
    }) as ToolDef;
  const base = [mk("set_volume", "safe"), mk("type_text", "risky"), mk("run_powershell", "dangerous"), ...extra];
  const registry = new ToolRegistry(() => [], async () => ({ ok: false, result: "" }));
  const lookup: ToolLookup = {
    risk: (n) => registry.get(n)?.risk,
    validate: (n, args) => {
      const t = registry.get(n);
      const v = t ? validateArgs(t.parameters, args) : { ok: false as const, error: "no tool" };
      return v.ok ? undefined : v.error;
    },
  };
  let saved: string | null = null;
  const store = new MacroStore({ load: () => saved, save: (j) => void (saved = j) });
  registry.register([...base, ...macroTools(store, { tools: lookup, recipeBrain: async () => brain ?? { wait: "no brain" } })]);
  const settings = { autonomy: mode } as Settings;
  const runner = new ToolRunner({ registry, log, dataDir: os.tmpdir(), settings: () => settings, isGranted: () => false, services: {} });
  const confirms: string[] = [];
  let answer = true;
  const turn = (): TurnToolState => ({
    conversationId: "c",
    messageId: "m",
    tier: "frontier",
    voice: false,
    signal: new AbortController().signal,
    calls: [],
    emit: () => {},
    confirm: async (r) => (confirms.push(`${r.toolName}: ${r.title}`), answer),
  });
  return { runner, store, settings, ran, confirms, turn, lookup, setAnswer: (v: boolean) => (answer = v), saved: () => saved };
}

describe("macros", () => {
  it("checks steps before saving", () => {
    const h = harness("auto");
    assert.throws(() => checkMacro({ name: "x", steps: [{ tool: "nope", args: {} }] }, h.lookup), /no tool called nope/);
    assert.throws(() => checkMacro({ name: "x", steps: [{ tool: "macro", args: {} }] }, h.lookup), /can't macro/);
    assert.throws(() => checkMacro({ name: "x", steps: [{ tool: "set_volume", args: {} }], recipe: "y", tools: ["set_volume"] }, h.lookup), /not both/);
    assert.throws(() => checkMacro({ name: "x", recipe: "do it" }, h.lookup), /list of tools/);
    assert.doesNotThrow(() => checkMacro({ name: "x", steps: [{ tool: "type_text", args: { value: "{{input}}" } }] }, h.lookup));
    assert.deepEqual(fillInput({ a: "Hi {{ input }}!", b: ["{{input}}"], c: 3 }, "Sam"), { a: "Hi Sam!", b: ["Sam"], c: 3 });
    assert.match(describeMacro({ name: "x", steps: [{ tool: "set_volume", args: { value: "30" } }, { tool: "run_powershell", args: { value: "Get-Date" } }] }, h.lookup), /1\. set_volume \(value: 30\)\n2\. run_powershell \(value: Get-Date\) \[dangerous, asks every time\]/);
  });

  it("saving always shows the steps and asks, even in full mode", async () => {
    const h = harness("full");
    const r = await h.runner.exec(h.turn(), "save_macro", { name: "Morning", steps: [{ tool: "set_volume", args: { value: "30" } }, { tool: "type_text", args: { value: "{{input}}" } }] });
    assert.equal(r.ok, true, r.result.text);
    assert.equal(h.confirms.length, 1);
    assert.match(h.confirms[0]!, /save_macro: Save the macro "Morning"\?/);
    assert.equal(h.store.list()[0]!.savedMode, "full");
    h.setAnswer(false);
    const denied = await h.runner.exec(h.turn(), "save_macro", { name: "Other", steps: [{ tool: "set_volume", args: {} }] });
    assert.equal(denied.ok, false);
    assert.equal(h.store.list().length, 1);
  });

  it("runs the steps through the runner: never more autonomy than when saved, dangerous steps always ask", async () => {
    const h = harness("auto");
    await h.runner.exec(h.turn(), "save_macro", { name: "Tidy", steps: [{ tool: "set_volume", args: { value: "30" } }, { tool: "type_text", args: { value: "{{input}}" } }, { tool: "run_powershell", args: { value: "Get-Date" } }] });
    h.confirms.length = 0;
    // Saved under "auto"; the user later switches to "full": the run still asks as "auto" would (frontier tier:
    // risky allowed), and the dangerous step asks anyway.
    h.settings.autonomy = "full";
    const r = await h.runner.exec(h.turn(), "macro", { action: "run", name: "tidy", input: "hello" });
    assert.equal(r.ok, true, r.result.text);
    assert.deepEqual(h.ran, ["set_volume(30)", "type_text(hello)", "run_powershell(Get-Date)"]);
    assert.deepEqual(h.confirms, ["run_powershell: Run powershell?"]);
    // Saved under "confirm-all": every step asks, even when the user is now in "full".
    h.settings.autonomy = "confirm-all";
    await h.runner.exec(h.turn(), "save_macro", { name: "Careful", steps: [{ tool: "set_volume", args: { value: "10" } }] });
    h.settings.autonomy = "full";
    h.confirms.length = 0;
    await h.runner.exec(h.turn(), "macro", { action: "run", name: "Careful" });
    assert.deepEqual(h.confirms, ["set_volume: Set volume?"]);
    // A declined step stops the macro.
    h.setAnswer(false);
    h.ran.length = 0;
    const stopped = await h.runner.exec(h.turn(), "macro", { action: "run", name: "Tidy", input: "x" });
    assert.match(stopped.result.text, /stopped at step 3 of 3/);
    assert.equal(h.store.list().find((m) => m.name === "Tidy")!.runs, 2);
    await assert.doesNotReject(async () => {
      const missing = await h.runner.exec(h.turn(), "macro", { action: "run", name: "Tidy" });
      assert.match(missing.result.text, /needs input/);
    });
  });

  it("a recipe runs on a model loop limited to its tools", async () => {
    const brain: RecipeBrain = {
      label: "scripted",
      async run(r) {
        assert.deepEqual(r.tools, ["set_volume"]);
        const ok = await r.exec("mcp__jarvis__set_volume", { value: "20" });
        const no = await r.exec("run_powershell", { value: "x" });
        return `${ok.result.text}; ${no.ok ? "ran" : "refused"}`;
      },
    };
    const h = harness("auto", [], brain);
    await h.runner.exec(h.turn(), "save_macro", { name: "Quiet", recipe: "Lower the volume", tools: ["set_volume"] });
    const r = await h.runner.exec(h.turn(), "macro", { action: "run", name: "Quiet" });
    assert.match(r.result.text, /set_volume ok; refused/);
    assert.deepEqual(h.ran, ["set_volume(20)"]);
    const list = await h.runner.exec(h.turn(), "macro", { action: "list" });
    assert.match(list.result.text, /Quiet: recipe using set_volume/);
    const del = await h.runner.exec(h.turn(), "macro", { action: "delete", name: "quiet" });
    assert.equal(del.ok, true);
    assert.equal(h.store.list().length, 0);
  });

  it("stricterMode", () => {
    assert.equal(stricterMode("full", "auto"), "auto");
    assert.equal(stricterMode("confirm-all", "auto"), "confirm-all");
    assert.equal(stricterMode("auto", "confirm-risky"), "confirm-risky");
  });
});
