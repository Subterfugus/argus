import { test } from "node:test";
import assert from "node:assert/strict";
import { ConfirmManager, decide, parseYesNo } from "../src/autonomy.ts";
import { modelTier } from "../src/providers/catalog.ts";
import { Db } from "../src/db.ts";

test("model tiers", () => {
  assert.equal(modelTier("claude", "claude-opus-5-5"), "frontier");
  assert.equal(modelTier("claude", "claude-fable-5-2"), "frontier");
  assert.equal(modelTier("claude", "claude-sonnet-5-5"), "standard");
  assert.equal(modelTier("claude", "claude-haiku-5-5"), "standard");
  assert.equal(modelTier("codex", "gpt-6.2-sol"), "frontier");
  assert.equal(modelTier("codex", "gpt-6.1-terra"), "frontier");
  assert.equal(modelTier("codex", "gpt-6.2-astra"), "frontier");
  assert.equal(modelTier("codex", "gpt-6-luna"), "standard");
  assert.equal(modelTier("local", "jarvis"), "standard");
  assert.equal(modelTier("ollama", "qwen3.5:2b-q4_K_M"), "standard");
});

test("autonomy: auto mode by tier", () => {
  for (const risk of ["safe", "risky", "dangerous"] as const) assert.equal(decide("auto", "frontier", risk), "allow");
  assert.equal(decide("auto", "standard", "safe"), "allow");
  assert.equal(decide("auto", "standard", "risky"), "confirm");
  assert.equal(decide("auto", "standard", "dangerous"), "confirm");
});

test("autonomy: overrides", () => {
  for (const tier of ["frontier", "standard"] as const) {
    for (const risk of ["safe", "risky", "dangerous"] as const) {
      assert.equal(decide("full", tier, risk), "allow");
      assert.equal(decide("confirm-all", tier, risk), "confirm");
    }
    assert.equal(decide("confirm-risky", tier, "safe"), "allow");
    assert.equal(decide("confirm-risky", tier, "risky"), "confirm");
    assert.equal(decide("confirm-risky", tier, "dangerous"), "confirm");
  }
});

test("autonomy: remembered grants apply to risky only, never dangerous or confirm-all", () => {
  assert.equal(decide("auto", "standard", "risky", true), "allow");
  assert.equal(decide("confirm-risky", "standard", "risky", true), "allow");
  assert.equal(decide("auto", "standard", "dangerous", true), "confirm");
  assert.equal(decide("confirm-all", "standard", "risky", true), "confirm");
});

test("spoken yes/no parsing", () => {
  for (const y of ["Yes.", "yeah go ahead", "Sure, do it", "okay", "Yes please", "go for it", "absolutely", "Make it so."]) assert.equal(parseYesNo(y), true, y);
  for (const n of ["No.", "nope", "don't", "Cancel that", "no thanks", "never mind", "hold on", "No, don't."]) assert.equal(parseYesNo(n), false, n);
  for (const u of ["", "what's the weather", "maybe later today we can talk"]) assert.equal(parseYesNo(u), null, u);
  assert.equal(parseYesNo("yes, cancel the meeting"), true);
  assert.equal(parseYesNo("no, go ahead"), false);
});

test("spoken yes/no: agreeing 'no' phrases and conditional yeses", () => {
  const table: [string, boolean | null][] = [
    ["No problem, go ahead.", true],
    ["no worries, do it", true],
    ["I don't mind.", true],
    ["Why not?", true],
    ["go on", true],
    ["Go on then.", true],
    ["Not a problem.", true],
    ["Yes, but make it 5 o'clock.", null],
    ["Yes except the second one", null],
    ["Okay, change it to Tuesday.", null],
    ["Sure, send it to Mom instead.", null],
    ["Yeah, wait.", null],
    ["Yes, hold on a second.", null],
    ["Okay but only the first part", null],
    ["yes, but first tell me what it does exactly", null],
    ["No, wait.", false],
    ["No, but thanks.", false],
    ["Hold on.", false],
    ["Yes.", true],
    ["No.", false],
  ];
  for (const [t, want] of table) assert.equal(parseYesNo(t), want, t);
});

test("confirm manager: respond, expiry, grants", async () => {
  const db = new Db(":memory:");
  const events: string[] = [];
  const cm = new ConfirmManager(db, { request: (r) => events.push(`req:${r.toolName}`), resolved: (id, ok) => events.push(`res:${ok}`) });
  const a = cm.request({ conversationId: "c", toolName: "write_file", title: "Write?", detail: "x", risk: "risky" });
  assert.equal(cm.latestFor("c")?.confirmId, a.confirmId);
  assert.ok(cm.respond(a.confirmId, true, true));
  assert.equal(await a.promise, true);
  assert.ok(cm.isGranted("write_file"));
  assert.equal(cm.respond(a.confirmId, true), false, "second response is rejected");

  const b = cm.request({ conversationId: "c", toolName: "run_powershell", title: "Run?", detail: "x", risk: "dangerous" }, { ttlMs: 30 });
  assert.equal(await b.promise, false, "expiry denies");
  const c = cm.request({ conversationId: "c", toolName: "run_powershell", title: "Run?", detail: "x", risk: "dangerous" });
  cm.respond(c.confirmId, true, true);
  assert.equal(await c.promise, true);
  assert.equal(cm.isGranted("run_powershell"), false, "dangerous tools are never remembered");

  const ac = new AbortController();
  const d = cm.request({ conversationId: "c", toolName: "lock_pc", title: "Lock?", detail: "", risk: "risky" }, { signal: ac.signal });
  ac.abort();
  assert.equal(await d.promise, false, "abort denies");
  assert.deepEqual(events.filter((e) => e.startsWith("res:")), ["res:true", "res:false", "res:true", "res:false"]);
  db.close();
});
