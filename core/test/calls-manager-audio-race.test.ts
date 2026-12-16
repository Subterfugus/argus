import assert from "node:assert/strict";
import { test } from "node:test";
import { defaultSettings } from "../src/settings.ts";
import { createLogger } from "../src/util/log.ts";
import type { CallBridgeSocket } from "../src/calls/bridge.ts";
import type { GvBackend } from "../src/calls/gvweb/backend.ts";
import { CallManager } from "../src/calls/manager.ts";

// Prebuild review 2026-12-03: answering or placing a call to the owner now waits for the audio guard (beforeCall,
// up to 5 s) after the "already on a call?" check. A call that starts meanwhile must stop this one, not be replaced
// by it (two sessions on one line, `current` overwritten).
function rig(onBeforeCall: (m: CallManager) => void) {
  const settings = defaultSettings();
  settings.calls = { enabled: true, maxMinutes: 3, via: "gvweb", myNumber: "4155552100" };
  let started = 0;
  const gv = { ready: async () => null } as unknown as GvBackend;
  const manager: CallManager = new CallManager({
    log: createLogger("test"),
    dataDir: ".",
    settings: () => settings,
    phones: () => [],
    invoke: async () => ({ ok: false, result: "no phone" }),
    voice: () => null,
    voiceFor: () => {
      throw new Error("not reached");
    },
    audioFor: () => {
      started++;
      throw new Error("no audio in this test");
    },
    bridge: { connected: () => false } as unknown as CallBridgeSocket,
    gv,
    brain: async () => "Hi.",
    emit: () => {},
    post: () => {},
    record: () => {},
    notify: () => {},
    pcName: () => "DESKTOP-JARVIS",
    beforeCall: async () => onBeforeCall(manager),
  } as unknown as ConstructorParameters<typeof CallManager>[0]);
  return { manager, started: () => started };
}

const busy = (m: CallManager) => {
  (m as unknown as { current: unknown }).current = { info: { name: "Sam", callId: "call_x" }, session: { info: { name: "Sam" } } };
};

test("a call that starts while the audio guard runs stops a call being answered", async () => {
  const r = rig(busy);
  await assert.rejects(r.manager.answerOwnerCall({ kind: "custom", purpose: "", conversationId: "c1" } as never), /already on a call/);
  assert.equal(r.started(), 0);
});

test("a call that starts while the audio guard runs stops a call to the owner being placed", async () => {
  const r = rig(busy);
  await assert.rejects(r.manager.placeOwnerCall({ kind: "custom", purpose: "x", conversationId: "c1" } as never), /already on a call/);
  assert.equal(r.started(), 0);
});
