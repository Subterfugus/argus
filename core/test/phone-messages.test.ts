/**
 * Reading and replying to messages by voice: phone_messages / phone_reply are phone tools (android/.../MessageInbox.kt).
 * The PC's part: a chat-app reply is a send, so it's always confirmed on a card naming who, which app and the exact
 * text; both tools stay off the CPU fallback's list; "I've replied" with no call is caught.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { ToolSpec } from "@jarvis/protocol";
import { decide } from "../src/autonomy.ts";
import { CPU_TOOL_NAMES } from "../src/providers/budget.ts";
import { claimedAction } from "../src/providers/claim-guard.ts";
import { ToolRegistry, type PhoneToolSource } from "../src/tools/runner.ts";
import { PHONE_TOOL_SPECS } from "./fixtures/phone-tools.ts";

const phone = (id: string, name: string, tools: ToolSpec[], at: number): PhoneToolSource => ({ deviceId: id, deviceName: name, tools, connectedAt: at });

test("phone_reply: dangerous even if a phone advertises it as safe, and its card names who, which app and the exact text", () => {
  const safe = PHONE_TOOL_SPECS.map((t) => (t.name === "phone_reply" ? { ...t, risk: "safe" as const } : t));
  for (const srcs of [[phone("p1", "S21 FE", safe, 1)], [phone("p0", "S24+", PHONE_TOOL_SPECS, 1), phone("p1", "S21 FE", safe, 2)]]) {
    const reg = new ToolRegistry(() => srcs, async () => ({ ok: true, result: "" }));
    const t = reg.get("phone_reply")!;
    assert.equal(t.risk, "dangerous");
    assert.equal(decide("auto", "standard", t.risk), "confirm");
    assert.equal(decide("confirm-risky", "standard", t.risk, true), "confirm");
    const card = t.confirm!({ to: "Alex", app: "WhatsApp", message: "I'm 10 minutes out" } as never);
    assert.equal(card.title, "Reply to Alex on WhatsApp (S21 FE)?");
    assert.match(card.detail, /To: Alex/);
    assert.match(card.detail, /App: WhatsApp/);
    assert.match(card.detail, /Message: I'm 10 minutes out/);
    assert.equal(reg.get("phone_messages")!.risk, "safe");
  }
});

test("phone_messages / phone_reply: main model only, and short", () => {
  assert.ok(!CPU_TOOL_NAMES.has("phone_messages") && !CPU_TOOL_NAMES.has("phone_reply"));
  for (const name of ["phone_messages", "phone_reply"]) {
    const s = PHONE_TOOL_SPECS.find((t) => t.name === name)!;
    assert.ok(JSON.stringify(s).length < 600, `${name} spec is ${JSON.stringify(s).length} chars`);
  }
});

test("claim guard: \"I've replied\" with no call is caught", () => {
  assert.equal(claimedAction("I've replied to Alex on WhatsApp.", "reply sounds good", ["phone_reply"]), "phone_reply");
  assert.equal(claimedAction("Replied to Alex: sounds good.", "reply: sounds good", ["phone_reply"]), "phone_reply");
  assert.equal(claimedAction("Alex replied an hour ago: running late.", "what did Alex say", ["phone_reply"]), null);
  // Seen from the CPU model on "Reply: sounds good" right after reading Mom's text.
  assert.equal(claimedAction("Got it, I'll tell Mom you're coming for dinner.", "Reply: sounds good", ["phone_send_sms"]), "phone_send_sms");
  assert.equal(claimedAction("I'll tell you when it's ready.", "set a timer for the eggs", ["set_timer"]), null);
});
