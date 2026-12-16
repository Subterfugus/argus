/**
 * How replies are worded, from the review of the owner's real chats (2026-12-03): mostly short phone requests, often
 * spoken. Replies narrated a failed first try they'd recovered from ("The first attempt failed because…"), added
 * "Sources: none (device tool only)." to a light switch, read out bookkeeping ("It rings only on the phone, so keep it
 * nearby") and offered things nobody asked for. These are prompt rules; the prompt budget test keeps them short.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { buildSystemPrompt, SOURCES_LINE, VOICE_GUIDE } from "../src/persona.ts";
import { defaultSettings } from "../src/settings.ts";

test("reply style: a recovered failure isn't mentioned, no empty sources line, spoken replies stay short", () => {
  const sys = buildSystemPrompt(defaultSettings());
  assert.match(sys, /try one sensible alternative; mention the failure only if that fails too/);
  assert.match(SOURCES_LINE, /no sources line otherwise/);
  assert.match(VOICE_GUIDE, /one or two sentences/);
  assert.match(VOICE_GUIDE, /never failed tries you got past, ids or extra offers/);
  assert.match(VOICE_GUIDE, /ask back as briefly \("For what time\?"\)/);
  assert.ok(sys.includes(VOICE_GUIDE));
});
