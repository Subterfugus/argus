/**
 * The brain and everyday behaviour (overnight 2026-11-24): habit kinds, commitment duplicates, what the extractor
 * keeps, where the brain runs, the coding-thread card, ask_frontier's card.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { notAMemory } from "../src/memory/extract.ts";
import { acceptExtracted } from "../src/proactive/commitments.ts";
import { askKind } from "../src/proactive/habits.ts";
import { brainWhere, buildContext, buildSystemPrompt, modelLine } from "../src/persona.ts";
import { t3Tools, type T3Service } from "../src/tools/t3.ts";
import { frontierTool } from "../src/tools/frontier.ts";
import { defaultSettings } from "../src/settings.ts";
const DEFAULT_SETTINGS = defaultSettings();
import type { ToolContext } from "../src/tools/types.ts";

const ctx = (over: Partial<ToolContext> = {}): ToolContext => ({
  conversationId: "c1",
  callId: "t1",
  signal: new AbortController().signal,
  log: { debug() {}, info() {}, warn() {}, error() {}, child() { return this; } } as never,
  dataDir: ".",
  settings: () => DEFAULT_SETTINGS,
  voice: false,
  services: {},
  ...over,
});

test("habits: the tools that exist now (commitments, goals) and the new read-only kinds count; changes don't", () => {
  assert.equal(askKind(["commitments"], "what did I say I'd do this week?"), "commitments");
  assert.equal(askKind(["commitments"], "add: send Sam the doc"), null, "adding one isn't a habit");
  assert.equal(askKind(["commitments"], "I did send the doc, mark it done"), null);
  assert.equal(askKind(["goals"], "how am I doing on my goals?"), "goals");
  assert.equal(askKind(["goals"], "log a run"), null);
  assert.equal(askKind(["briefing"], "brief me"), "briefing");
  assert.equal(askKind(["stock_analysis"], "how's nvidia doing"), "stock_analysis");
  assert.equal(askKind(["email"], "any new email?"), "email");
  assert.equal(askKind(["email"], "reply to Sam saying yes"), null);
  // The dead names are gone.
  assert.equal(askKind(["list_commitments"], "what are my commitments?"), null);
});

test("commitments: an Argus promise a reminder or routine already covers isn't noted twice", () => {
  const base = { text: "check the delivery status", who: "jarvis", confidence: 0.9, due: null };
  const now = Date.now();
  assert.equal(acceptExtracted(base, { now, open: [], reminders: ["Check the delivery status"] }), null);
  assert.ok(acceptExtracted(base, { now, open: [], reminders: ["Water the plants"] }));
  // The user's own, as before.
  assert.equal(acceptExtracted({ ...base, who: "user", text: "water the plants" }, { now, open: [], reminders: ["Water the plants"] }), null);
});

test("extractor: only sentences about the assistant (or one-off requests) are dropped, not preferences that mention it", () => {
  // Dropped: the assistant is the subject, the persona's own name too.
  assert.ok(notAMemory("Argus set a timer for ten minutes."));
  assert.ok(notAMemory("The assistant can read Sam's email."));
  assert.ok(notAMemory("Friday's voice is British.", "Friday"));
  assert.ok(notAMemory("Sam asked Argus to set a timer."));
  assert.ok(notAMemory("Sam asked for the weather in Leeds."));
  assert.ok(notAMemory("Sam set a timer for the pasta."));
  // Kept: facts and preferences about the user that merely mention these words.
  assert.ok(!notAMemory("Sam doesn't want Argus to call him sir."));
  assert.ok(!notAMemory("Sam likes the weather read out each morning."));
  assert.ok(!notAMemory("Sam uses a pomodoro timer when studying."));
  assert.ok(!notAMemory("Sam works as a tool maker in Sheffield."));
  assert.ok(!notAMemory("Sam's sister Friday lives in Leeds.", ""), "a name isn't the assistant unless it's the persona's");
});

test("persona: no 'you run locally' for every brain; the model line says where this one runs", () => {
  const sys = buildSystemPrompt(DEFAULT_SETTINGS);
  assert.ok(!/run locally/.test(sys));
  assert.equal(brainWhere("claude"), "anthropic");
  assert.equal(brainWhere("codex"), "openai");
  assert.equal(brainWhere("local"), "local");
  assert.equal(brainWhere("ollama"), "local");
  const cloud = buildContext({ settings: DEFAULT_SETTINGS, voice: false, devices: [], memories: [], modelName: "Claude Haiku 5.5", brainWhere: "anthropic" });
  assert.match(cloud, /Model: you run on Claude Haiku 5\.5 \(Anthropic's cloud: the chat is sent there\)\./);
  assert.match(modelLine("Qwen3.6 35B-A3B", "local"), /on this PC/);
  assert.ok(modelLine("Qwen3.6 35B-A3B", "local").length < 130, "still one short line");
});

test("t3_send_message: the card names the thread and its project", async () => {
  const svc = { available: () => true, describe: async (id: string) => (id === "th1" ? "“Fix the login bug” in Argus" : null) } as unknown as T3Service;
  const tool = t3Tools(svc).find((t) => t.name === "t3_send_message")!;
  const card = await tool.prepare!({ thread_id: "th1", message: "yes, go ahead" }, ctx());
  assert.equal(card.title, "Send a message to “Fix the login bug” in Argus?");
  assert.equal(card.detail, "yes, go ahead");
  const unknown = await tool.prepare!({ thread_id: "th9", message: "hi" }, ctx());
  assert.match(unknown.detail, /Thread th9/);
});

test("ask_frontier: the card names the model it would ask", async () => {
  const tool = frontierTool({ ask: async () => "", available: () => true, target: async () => "Claude Opus 5.5" });
  const card = await tool.prepare!({ question: "Prove it" }, ctx());
  assert.equal(card.title, "Ask Claude Opus 5.5?");
  assert.match(card.detail, /Prove it/);
});
