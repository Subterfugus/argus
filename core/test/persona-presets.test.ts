/**
 * Personality presets: every preset has a short, named prompt, the settings accept exactly the known ids,
 * and the picker's suggested voices are real, offered voices.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { PERSONA_PRESET_IDS, PERSONA_PRESETS, type PersonaPreset } from "@jarvis/protocol";
import { buildSystemPrompt, presetVoice } from "../src/persona.ts";
import { estimateTokens } from "../src/providers/budget.ts";
import { checkSettingsPatch, defaultSettings, sanitizeSettings } from "../src/settings.ts";
import { ALL_VOICES, voiceRoster } from "../src/voice/google.ts";

const BUILT_IN = PERSONA_PRESET_IDS.filter((id) => id !== "custom");
const NEW = ["deadpan", "coach", "hype", "aide", "nightowl", "mischief"] as const;
const persona = (preset: PersonaPreset) => ({ ...defaultSettings().persona, name: "Nova", userName: "Casey", preset });

test("every built-in preset: a non-empty prompt that names the assistant and the user", () => {
  for (const id of BUILT_IN) {
    const text = presetVoice(persona(id));
    assert.ok(text.length > 40, id);
    assert.match(text, /\bNova\b/, `${id} names the assistant`);
    assert.match(text, /\bCasey\b/, `${id} names the user`);
    assert.doesNotMatch(text, /undefined|\$\{/, id);
  }
  // Without a user name it still reads naturally.
  assert.match(presetVoice({ ...persona("coach"), userName: "" }), /the user's goals/);
});

test("the new presets stay short (about 80 tokens) so the local model's prompt budget holds", () => {
  for (const id of NEW) {
    const text = presetVoice(persona(id));
    // estimateTokens is conservative (3.3 chars/token); the real Qwen count runs ~15% lower.
    assert.ok(estimateTokens(text) <= 90, `${id}: ≈${estimateTokens(text)} tokens (${text.length} chars)`);
  }
  // None is longer than the default (butler), which is what the prompt-budget test measures.
  const butler = presetVoice(persona("butler")).length;
  for (const id of BUILT_IN) assert.ok(presetVoice(persona(id)).length <= butler, id);
});

test("the aide uses the honorific, or the name when there is none", () => {
  assert.match(presetVoice({ ...persona("aide"), honorific: "ma'am" }), /as "ma'am"/);
  assert.match(presetVoice({ ...persona("aide"), honorific: "" }), /as by name|by name/);
});

test("the shared rules follow every preset unchanged (tools and safety aren't part of the personality)", () => {
  const rules = (id: PersonaPreset) => {
    const s = defaultSettings();
    s.persona = persona(id);
    return buildSystemPrompt(s).split("\n").slice(1).join("\n");
  };
  for (const id of PERSONA_PRESET_IDS) assert.equal(rules(id), rules("butler"), id);
});

test("custom uses the user's text, or a plain line when it's empty; an unknown preset reads as the butler", () => {
  assert.equal(presetVoice({ ...persona("custom"), customPrompt: "  Talk like a ship's computer.  " }), "Talk like a ship's computer.");
  assert.equal(presetVoice({ ...persona("custom"), customPrompt: "" }), "You are Nova, Casey's personal assistant.");
  assert.equal(presetVoice({ ...persona("butler"), preset: "pirate" as PersonaPreset }), presetVoice(persona("butler")));
});

test("settings: the new presets are accepted, garbage is refused (patch) or replaced (stored)", () => {
  for (const id of PERSONA_PRESET_IDS) {
    assert.doesNotThrow(() => checkSettingsPatch({ persona: { preset: id } }), id);
    assert.equal(sanitizeSettings({ persona: { preset: id } }).persona.preset, id);
  }
  for (const bad of ["pirate", "", "Butler", 3, null]) {
    assert.throws(() => checkSettingsPatch({ persona: { preset: bad } }), /Unknown personality/, String(bad));
    assert.equal(sanitizeSettings({ persona: { preset: bad } }).persona.preset, "butler");
  }
  assert.doesNotThrow(() => checkSettingsPatch({ persona: { name: "Nova" } }));
  // The custom text survives only on the custom preset.
  assert.equal(sanitizeSettings({ persona: { preset: "coach", customPrompt: "x" } }).persona.customPrompt, undefined);
});

test("picker data: one entry per id, a name, a line and a sample; suggested voices are real and offered", () => {
  assert.deepEqual(PERSONA_PRESETS.map((p) => p.id), [...PERSONA_PRESET_IDS]);
  const offered = new Set(voiceRoster().map((v) => v.id));
  for (const p of PERSONA_PRESETS) {
    assert.ok(p.name && p.blurb && p.sample, p.id);
    assert.ok(p.blurb.length <= 70, `${p.id} blurb is one short line`);
    if (p.id === "custom") continue;
    assert.ok(p.voice && ALL_VOICES.includes(p.voice) && offered.has(p.voice), `${p.id}: ${p.voice} is in Settings → Voice`);
    assert.ok(p.speechRate! >= 0.8 && p.speechRate! <= 1.2, p.id);
  }
  // The default voice belongs to the default preset, so a fresh install switching presets gets the suggestions.
  assert.equal(PERSONA_PRESETS[0].voice, defaultSettings().persona.voice);
});
