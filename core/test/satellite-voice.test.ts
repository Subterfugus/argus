/**
 * A paired laptop's voice turns against a main PC it can't reach: a spoken yes/no that doesn't go through ends the
 * turn (it used to sit in "thinking"), a confirmation answered elsewhere stops the wait for a spoken one, and the
 * apology is said with the Windows voice when the main PC's voice is out of reach.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Satellite, type SatelliteDeps } from "../src/satellite/relay.ts";
import { Db } from "../src/db.ts";
import { Hub } from "../src/server.ts";
import { AuthStore } from "../src/auth.ts";
import { SettingsStore } from "../src/settings.ts";
import type { VoiceService } from "../src/voice/types.ts";
import type { Logger } from "../src/util/log.ts";

const quiet: Logger = { debug() {}, info() {}, warn() {}, error() {}, child: () => quiet };

/** A voice that can only speak here with the Windows voice (borrowing a main PC it can't reach). */
function fakeVoice() {
  const log: string[] = [];
  const v = {
    canSpeak: () => false,
    canSpeakHere: () => true,
    borrowing: () => true,
    speak: async (text: string) => void log.push(`speak:${text}`),
    endTurn: (o?: { followUp?: boolean }) => void log.push(`end:${o?.followUp ?? "-"}`),
    setThinking: () => void log.push("thinking"),
  };
  return { v: v as unknown as VoiceService, log };
}

function satellite(voice: VoiceService, over: Partial<SatelliteDeps> = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jv-satv-"));
  const db = new Db(":memory:");
  const settings = new SettingsStore(db);
  const hub = new Hub(quiet, new AuthStore(db, "l".repeat(64)), () => ({ coreVersion: "t", desktopName: "Laptop", settings: settings.get(), voiceState: "idle" }));
  const sat = new Satellite({
    dataDir: dir,
    log: quiet,
    db,
    hub,
    settings,
    registry: null as never,
    runner: null as never,
    voice: () => voice,
    deviceName: () => "Laptop",
    appVersion: "t",
    appRoot: null,
    ownFingerprint: () => null,
    onActiveChanged: () => {},
    showOverlay: () => {},
    toast: () => {},
    speakConfirm: async () => {},
    ...over,
  });
  return { sat, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

test("laptop voice: a spoken yes that can't reach the main PC is apologised for and ends the turn", async () => {
  const { v, log } = fakeVoice();
  const { sat, cleanup } = satellite(v);
  try {
    await sat.respondConfirm("cf_1", true);
    assert.equal(log.length, 2, log.join(" | "));
    assert.equal(log[0], "speak:Sorry, that didn't go through.");
    assert.equal(log[1], "end:false", "the turn ends instead of sitting in thinking");
  } finally {
    cleanup();
  }
});

test("laptop voice: with the main PC out of reach, the apology for a request is said with this PC's own voice", async () => {
  const { v, log } = fakeVoice();
  const { sat, cleanup } = satellite(v);
  try {
    await sat.voiceUtterance("what's the weather");
    assert.ok(log.some((l) => /^speak:Sorry, I can't reach/.test(l)), log.join(" | "));
    assert.equal(log.at(-1), "end:-");
  } finally {
    cleanup();
  }
});

test("laptop voice: a confirmation answered elsewhere stops the wait for a spoken yes/no", () => {
  const { v } = fakeVoice();
  const resolved: string[] = [];
  const { sat, cleanup } = satellite(v, { confirmResolved: (id) => void resolved.push(id) });
  try {
    (sat as unknown as { onRemoteEvent(e: { ev: string; data: unknown }): void }).onRemoteEvent({ ev: "confirm.resolved", data: { confirmId: "cf_9", approved: true } });
    assert.deepEqual(resolved, ["cf_9"]);
  } finally {
    cleanup();
  }
});

test("a laptop revises only its own recent read-only question", async () => {
  const { v } = fakeVoice();
  v.canSpeakHere = () => false;
  const { sat, cleanup } = satellite(v);
  const mock = sat as unknown as { call: unknown };
  mock.call = async () => ({ conversationId: "c1", assistantMessageId: "m1" });
  try {
    await sat.voiceUtterance("What's on my calendar today?");
    assert.equal(sat.reviseVoiceQuestion("Tomorrow?"), "What's on my calendar Tomorrow?");
    sat.stop();
    assert.equal(sat.reviseVoiceQuestion("Tomorrow?"), "Tomorrow?");
  } finally {
    cleanup();
  }
});
