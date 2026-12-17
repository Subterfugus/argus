/**
 * What the model sees for phone calls: the tool list with phones connected, and the two call tools' text.
 *
 * Root cause this guards (docs/calls.md → "How the model picks the tool"): the local model saw call_and_talk
 * on every turn, but its description read as a narrow, guarded exception while phones described phone_call as
 * the generic "Place a phone call … to a contact name or a phone number". With ~80 tools and some history in
 * view, the model refused ("I can't dial an arbitrary number") or dialled with phone_call. The fix is the text
 * itself, so this pins it. Real-model check: `npm --prefix core run call-eval` (needs a running llama-server).
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import type { ToolSpec } from "@jarvis/protocol";
import { CALL_TOOL, CALL_TOOL_CONTACT, CALL_TOOL_DESCRIPTION, CALL_TOOL_GOAL, CALLS_OFF_ERROR } from "../src/calls/manager.ts";
import { Core } from "../src/core.ts";
import { PHONE_CALL_DESCRIPTION } from "../src/tools/runner.ts";
import { SCHEDULE_CALL_DESCRIPTION, SCHEDULE_CALL_TOOL } from "../src/calls/scheduled.ts";
import { gpuToolSet } from "../src/providers/budget.ts";
import { createLogger } from "../src/util/log.ts";
import { PHONE_CALL_140, PHONE_TOOL_SPECS } from "./fixtures/phone-tools.ts";
import { tempDir } from "./tmp-dirs.ts";

const PHONE_TOOLS_KT = path.resolve(import.meta.dirname, "../../android/app/src/main/java/dev/jarvis/app/tools/PhoneTools.kt");

/** A real Core (temp data dir, nothing started) with fake connected phones advertising `phoneTools`. */
function withCore<T>(phoneTools: ToolSpec[], phones: number, fn: (core: Core) => T): T {
  const dataDir = tempDir("jarvis-callroute-");
  const core = new Core({ dataDir, log: createLogger("test"), dev: true, noVoice: true, noLlm: true });
  const srcs = Array.from({ length: phones }, (_, i) => ({ deviceId: `p${i}`, deviceName: `Phone ${i + 1}`, kind: "phone", tools: phoneTools, connectedAt: i + 1 }));
  (core.hub as { phoneToolSources: unknown }).phoneToolSources = () => srcs;
  // The list below is the one on a PC with T3 Code installed (the main PC); a test machine may not have it.
  core.t3.available = () => true;
  try {
    return fn(core);
  } finally {
    core.timers.dispose();
    core.db.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
}

/** The whole list, in order. Adding or removing a tool changes what the local model weighs on every turn:
 *  update this list, and re-run `npm --prefix core run call-eval` when the tool touches calls or the phone. */
const EXPECTED_TOOLS = [
  "open_app", "open_target", "set_volume", "media_control", "clipboard_read", "clipboard_write", "screenshot", "list_windows", "focus_window", "type_text",
  "lock_pc", "sleep_pc", "run_powershell", "system_status", "find_files", "read_file", "write_file", "web_search", "fetch_page", "weather",
  "news", "find_place", "nearby_places", "directions", "wikipedia", "calculate", "show_map", "show_chart", "show_table", "show_card",
  "show_timeline", "show_steps", "show_diagram", "show_quiz", "remember", "recall", "forget", "search_my_files", "study", "catch_up",
  "set_timer", "set_reminder", "set_routine", "list_timers", "cancel_timer", "update_timer", "parking", "list", "jarvis_settings", "calendar",
  "lights_preset", "lights_save_preset", "lights_list", "lights_set", "t3_list_projects", "t3_list_threads", "t3_thread_status", "t3_start_thread", "t3_send_message", "agent_wall",
  "ask_frontier", "errand", "briefing", "briefing_feedback", "save_report", "open_report", "watch", "list_watchers", "pause_watcher", "remove_watcher", "automation", "stock_analysis", "money",
  "read_aloud", "read_aloud_control", "fact_check", "call_and_talk", "schedule_call", "chrome", "browser", "browser_task", "computer_task", "windows_setting", "manage_files", "save_macro", "macro", "app_guide", "logins",
  "commitments", "goals", "missed_notices", "phone_set_alarm", "phone_set_timer", "phone_call", "phone_send_sms", "phone_open_app", "phone_flashlight", "phone_battery",
  "phone_notifications", "phone_messages", "phone_reply", "phone_dnd", "phone_media_control", "phone_find", "phone_find_stop", "phone_location", "phone_navigate", "phone_open_url",
  "phone_shell",
];

test("tool list with phones connected: pinned; exactly three call tools; the call engine's phone tools stay hidden", () => {
  withCore(PHONE_TOOL_SPECS, 2, (core) => {
    const specs = core.registry.specs();
    assert.deepEqual(specs.map((s) => s.name), EXPECTED_TOOLS);
    // Only call_and_talk (now), schedule_call (later, to the user) and phone_call talk about placing calls;
    // nothing else competes for "call …".
    const callish = specs.filter((s) => /phone call|\bdials?\b|place (a|the) call|\bcalls? (any|a|the) (phone )?(number|person|contact)/i.test(s.description)).map((s) => s.name);
    assert.deepEqual(callish.sort(), [CALL_TOOL, "phone_call", SCHEDULE_CALL_TOOL]);
  });
});

test("call_and_talk is always in the list with the same text, calls on or off (the cached prefix doesn't change; the model never thinks it has no tool)", () => {
  withCore(PHONE_TOOL_SPECS, 1, (core) => {
    const on = () => JSON.stringify(core.registry.specs());
    core.settings.patch({ calls: { enabled: false, maxMinutes: 3, via: "gvweb" } });
    const off = on();
    core.settings.patch({ calls: { enabled: true, maxMinutes: 3, via: "gvweb" } });
    assert.equal(on(), off);
    core.settings.patch({ calls: { enabled: true, maxMinutes: 3, via: "phone" } });
    assert.equal(on(), off);
    const spec = core.registry.specs().find((s) => s.name === CALL_TOOL)!;
    assert.equal(spec.description, CALL_TOOL_DESCRIPTION);
    assert.deepEqual(spec.parameters.required, ["contact", "goal"]);
    assert.equal((spec.parameters.properties as Record<string, { description: string }>).contact.description, CALL_TOOL_CONTACT);
    assert.equal((spec.parameters.properties as Record<string, { description: string }>).goal.description, CALL_TOOL_GOAL);
  });
});

test("phone_call: the PC's text wins over what the phone advertises (phones on 1.4.0 said 'Place a phone call…')", () => {
  for (const phones of [1, 2]) {
    const tools = PHONE_TOOL_SPECS.map((t) => (t.name === "phone_call" ? PHONE_CALL_140 : t));
    withCore(tools, phones, (core) => {
      const spec = core.registry.specs().find((s) => s.name === "phone_call")!;
      assert.ok(spec.description.startsWith(PHONE_CALL_DESCRIPTION + " (Runs on "), spec.description);
      assert.ok(!spec.description.includes("Place a phone call"), "the old generic text is gone");
    });
  }
});

test("routing text: call_and_talk = Argus talks, to any number; phone_call = the user talks; no wording that reads as a restriction", () => {
  const cat = CALL_TOOL_DESCRIPTION;
  assert.match(cat, /^Phone call where YOU \(Argus\) do the talking\./, "leads with who talks");
  assert.match(cat, /any phone number the user gives/);
  assert.match(cat, /415-555-0123/, "shows a dashed number");
  assert.match(cat, /user's own number/, '"call me at …" is fine');
  assert.match(cat, /answer their questions/);
  assert.match(cat, /phone_call is different: it only dials so the USER can talk/);
  assert.match(cat, /don't refuse/);
  assert.match(cat, /tell the user exactly what it says/, "errors (calls off, Google Voice not set up) get relayed");
  assert.match(PHONE_CALL_DESCRIPTION, /hand the call to the USER/);
  assert.match(PHONE_CALL_DESCRIPTION, /Argus says nothing on this call/);
  assert.match(PHONE_CALL_DESCRIPTION, /use call_and_talk instead/);
  // These made the model treat call_and_talk as a narrow exception it may not use for a plain number.
  for (const bad of [/\bREAL\b/, /only when/i, /saved contact/i, /simple errand/i, /only call/i, /explicitly/i])
    for (const [name, text] of [["call_and_talk", cat], ["phone_call", PHONE_CALL_DESCRIPTION]] as const) assert.doesNotMatch(text, bad, `${name}: ${bad}`);
  assert.ok(cat.length < 1100 && PHONE_CALL_DESCRIPTION.length < 350, "short enough for a ~3B-active model to read whole");
  assert.match(CALLS_OFF_ERROR, /Settings → Calls for me/);
});

test("routing text: schedule_call = a call to the user later or on a repeat; call_and_talk = now, anyone", () => {
  const sc = SCHEDULE_CALL_DESCRIPTION;
  assert.match(sc, /^Schedule a phone call from you \(Argus\) to the user at a later time or on a repeat/, "leads with when and to whom");
  assert.match(sc, /their own number saved in Settings/, "no number argument: the model never supplies one");
  for (const ex of [/call me at 6:30 tomorrow to wake me up/, /every weekday at 7:45 with my briefing/, /remind me to leave for the dentist/, /check in on my week/, /call me in 20 minutes/]) assert.match(sc, ex);
  assert.match(sc, /For a call right now, or to anyone else, use call_and_talk/);
  assert.match(sc, /tell the user exactly what it says/);
  assert.ok(CALL_TOOL_DESCRIPTION.includes(" To call the user later: schedule_call."), "call_and_talk points at schedule_call for later");
  // The test call ("call me now and say hi") stays call_and_talk's.
  assert.match(CALL_TOOL_DESCRIPTION, /including the user's own number for a test call/);
  for (const bad of [/\bREAL\b/, /only when/i, /simple errand/i, /explicitly/i]) assert.doesNotMatch(sc, bad);
  assert.ok(sc.length < 900, `short enough to read whole (${sc.length})`);
});

test("schedule_call: the local GPU model reaches it through more_tools, so its prompt doesn't grow", () => {
  withCore(PHONE_TOOL_SPECS, 1, (core) => {
    const gpu = gpuToolSet(core.registry.specs());
    assert.ok(!gpu.some((t) => t.name === SCHEDULE_CALL_TOOL));
    assert.ok(gpu.some((t) => t.name === CALL_TOOL), "call_and_talk stays a tool of its own");
    assert.match(gpu.find((t) => t.name === "more_tools")!.description, /schedule_call\(purpose, kind, …\)/);
  });
});

/** The string literals of a Kotlin expression, joined (handles "a" + "b" and \" escapes). */
function kotlinString(expr: string): string {
  return [...expr.matchAll(/"((?:[^"\\]|\\.)*)"/g)].map((m) => m[1]!.replace(/\\"/g, '"').replace(/\\\\/g, "\\")).join("");
}

test("Android parity: PhoneTools.kt advertises the same phone_call text, and the fixture mirrors its tool list", () => {
  const kt = fs.readFileSync(PHONE_TOOLS_KT, "utf8");
  const m = kt.match(/spec\(\s*"phone_call",\s*([\s\S]*?),\s*Risk\.RISKY/);
  assert.ok(m, "phone_call spec found in PhoneTools.kt");
  assert.equal(kotlinString(m[1]!), PHONE_CALL_DESCRIPTION);
  const fixture = PHONE_TOOL_SPECS.find((t) => t.name === "phone_call")!;
  assert.equal(fixture.description, PHONE_CALL_DESCRIPTION);
  const ktNames = [...kt.matchAll(/spec\(\s*"(phone_[a-z_]+)"/g)].map((x) => x[1]);
  assert.deepEqual(PHONE_TOOL_SPECS.map((t) => t.name), ktNames);
});
