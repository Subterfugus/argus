/**
 * Claude sessions: Haiku's context rule (compaction well under 100k, a hard stop, capped tool results) and the
 * effort setting for typed turns.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { claudeEffort, contextTokens, HAIKU_COMPACT_WINDOW, HAIKU_CONTEXT_STOP, HAIKU_TOOL_RESULT_CHARS, sessionEnv, sessionKey } from "../src/providers/claude.ts";
import { sanitizeSettings } from "../src/settings.ts";

test("Haiku sessions compact before any request can pass 100k; other models keep the CLI's own window", () => {
  const base = { PATH: "x", CLAUDE_CONFIG_DIR: "d", CLAUDE_CODE_AUTO_COMPACT_WINDOW: "400000", CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: "99" };
  const h = sessionEnv(base, "claude-haiku-5-5");
  assert.equal(h.CLAUDE_CODE_AUTO_COMPACT_WINDOW, String(HAIKU_COMPACT_WINDOW), "an inherited window never applies to Haiku");
  assert.equal(h.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE, undefined);
  assert.equal(h.CLAUDE_CONFIG_DIR, "d");
  assert.equal(sessionEnv(base, "claude-opus-5-5"), base);
  // The CLI compacts at window - 20k reply reserve - 13k summary buffer (CLI 2.1.326).
  const compactsAt = HAIKU_COMPACT_WINDOW - 20_000 - 13_000;
  assert.equal(compactsAt, 87_000);
  // One capped tool result (≤ ~3.3 chars/token, conservatively) plus a message still lands under 100k.
  assert.ok(compactsAt + Math.ceil(HAIKU_TOOL_RESULT_CHARS / 3.3) + 2_000 < 100_000);
  assert.ok(HAIKU_CONTEXT_STOP < 100_000 && HAIKU_CONTEXT_STOP > compactsAt);
  assert.equal(contextTokens({ input_tokens: 3, cache_creation_input_tokens: 1_000, cache_read_input_tokens: 90_000 }), 91_003);
  assert.equal(contextTokens(undefined), 0);
});

test("effort: typed turns use the setting, voice stays low; a change keeps the session (switched in place)", () => {
  const prev = process.env.JARVIS_CLAUDE_EFFORT;
  delete process.env.JARVIS_CLAUDE_EFFORT;
  try {
    assert.equal(claudeEffort({ voice: false }), "medium");
    assert.equal(claudeEffort({ voice: true }), "low");
    assert.equal(claudeEffort({ voice: false, effort: "high" }), "high");
    const t = { model: "claude-haiku-5-5", system: "S", tools: [{ name: "weather", description: "", parameters: { type: "object" as const, properties: {} }, risk: "safe" as const }], voice: false };
    assert.equal(sessionKey(t), sessionKey({ ...t, effort: "high" } as typeof t));
    assert.notEqual(sessionKey(t), sessionKey({ ...t, system: "S2" }));
  } finally {
    if (prev !== undefined) process.env.JARVIS_CLAUDE_EFFORT = prev;
  }
  assert.equal(sanitizeSettings({ claudeEffort: "high" }).claudeEffort, "high");
  assert.equal(sanitizeSettings({ claudeEffort: "max" }).claudeEffort, undefined);
});
