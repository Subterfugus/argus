/**
 * calls/audioguard.ts: Windows' defaults kept off the call cable, with a fake Windows (no real device is touched).
 * The real case (2026-12-03): CABLE Input + a monitor's HDMI audio as the only outputs, CABLE Output the only mic.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { AudioGuard, isCableName, pickReal, type AudioGuardDeps } from "../src/calls/audioguard.ts";
import type { Endpoint, EndpointState } from "../src/calls/winaudio.ts";
import { createLogger } from "../src/util/log.ts";

const log = createLogger("audio-guard-test");
const CIN: Endpoint = { id: "r-cable", name: "CABLE Input (VB-Audio Virtual Cable)", flow: "render" };
const COUT: Endpoint = { id: "c-cable", name: "CABLE Output (VB-Audio Virtual Cable)", flow: "capture" };
const MON: Endpoint = { id: "r-mon", name: "C27G4 (NVIDIA High Definition Audio)", flow: "render" };
const SPK: Endpoint = { id: "r-spk", name: "Speakers (Yeti Stereo Microphone)", flow: "render" };
const YETI: Endpoint = { id: "c-yeti", name: "Microphone (Yeti Stereo Microphone)", flow: "capture" };

function fakeWindows(eps: Endpoint[], render: string, capture: string, o: { recorders?: string[] | "throw" | ((id: string) => Promise<string[]>); inCall?: boolean; restore?: boolean; calls?: boolean; saved?: string; clock?: () => number } = {}) {
  const st: EndpointState = { endpoints: eps, render: { console: render, multimedia: render, comms: render }, capture: { console: capture, multimedia: capture, comms: capture } };
  const sets: { id: string; roles: number[] }[] = [];
  const raised: { key: string; title: string; body: string; urgent?: boolean }[] = [];
  const store = { v: o.saved ?? null as string | null };
  const deps: AudioGuardDeps = {
    log,
    get: async () => structuredClone(st),
    set: async (id, roles) => {
      sets.push({ id, roles });
      const flow = eps.find((e) => e.id === id)!.flow;
      const def = flow === "render" ? st.render : st.capture;
      for (const r of roles) def[(["console", "multimedia", "comms"] as const)[r]!] = id;
    },
    recorders: async (id) => {
      if (o.recorders === "throw") throw new Error("no");
      if (typeof o.recorders === "function") return o.recorders(id);
      return o.recorders ?? [];
    },
    // As winaudio.ts setDefaultIfQuiet: who records is asked again in the same step as the switch.
    setIfQuiet: async (id, roles, watch) => {
      for (const w of watch) if ((await deps.recorders(w)).some((p) => !/^(argus|jarvis)/i.test(p))) return false;
      await deps.set(id, roles);
      return true;
    },
    load: () => store.v,
    save: (j) => void (store.v = j),
    raise: (n) => raised.push(n),
    inCall: () => !!o.inCall,
    restorePending: () => !!o.restore,
    callsWanted: () => o.calls ?? true,
    ...(o.clock ? { clock: o.clock } : {}),
  };
  return { st, sets, raised, store, guard: new AudioGuard(deps), deps };
}

test("a check with a time limit stops waiting for a slow Windows (Settings → Calls for me); the check goes on", async () => {
  const w = fakeWindows([CIN, MON, COUT], "r-cable", "c-cable");
  let release!: () => void;
  const slow = new Promise<void>((r) => (release = r));
  const get = w.deps.get;
  w.deps.get = async () => (await slow, get());
  const t0 = Date.now();
  await w.guard.checkWithin("settings", 50);
  assert.ok(Date.now() - t0 < 2_000);
  assert.deepEqual(w.sets, [], "not done yet");
  release();
  await w.guard.check("tick"); // joins the check still running
  assert.deepEqual(w.sets, [{ id: "r-mon", roles: [0, 1, 2] }]);
});

test("names: VB-CABLE and its variants are cables; real devices aren't", () => {
  for (const n of [CIN.name, COUT.name, "CABLE-A Input (VB-Audio Cable A)", "Hi-Fi Cable Input (VB-Audio Hi-Fi Cable)"]) assert.ok(isCableName(n), n);
  for (const n of [MON.name, SPK.name, YETI.name, "Headphones (SteelSeries Sonar - Gaming)", "Cable Modem Speaker"]) assert.ok(!isCableName(n), n);
  assert.equal(pickReal([CIN, MON, SPK], "render")?.id, "r-spk", "speakers before a monitor");
  assert.equal(pickReal([CIN, MON], "render")?.id, "r-mon", "the monitor when it's all there is");
  assert.equal(pickReal([CIN, MON, SPK], "render", "r-mon")?.id, "r-mon", "the remembered one first");
  assert.equal(pickReal([CIN], "render"), null);
});

test("the owner's case: speaker set back to the monitor (all three roles), told once; no real mic, so the mic is left", async () => {
  const w = fakeWindows([CIN, MON, COUT], "r-cable", "c-cable");
  await w.guard.check("start");
  assert.deepEqual(w.sets, [{ id: "r-mon", roles: [0, 1, 2] }]);
  assert.equal(w.raised.length, 1);
  assert.match(w.raised[0]!.body, /switched it back to C27G4/);
  assert.equal(w.guard.problem(), null);
  await w.guard.check("tick");
  assert.equal(w.sets.length, 1, "nothing more to do");
  assert.equal(w.raised.length, 1);
});

test("the last real defaults are remembered and come back first", async () => {
  const w = fakeWindows([CIN, MON, SPK, COUT, YETI], "r-mon", "c-yeti");
  await w.guard.check("start");
  assert.deepEqual(w.sets, []);
  w.st.render = { console: "r-cable", multimedia: "r-cable", comms: "r-cable" };
  w.st.capture = { console: "c-cable", multimedia: "c-cable", comms: "c-cable" };
  await w.guard.check("tick");
  assert.deepEqual(w.sets, [
    { id: "r-mon", roles: [0, 1, 2] },
    { id: "c-yeti", roles: [0, 1, 2] },
  ]);
  assert.equal(w.raised.length, 2);
  // Kept across a restart (meta).
  const again = fakeWindows([CIN, MON, SPK, COUT, YETI], "r-cable", "c-yeti", { saved: w.store.v! });
  await again.guard.check("start");
  assert.deepEqual(again.sets, [{ id: "r-mon", roles: [0, 1, 2] }]);
});

test("only the roles the cable holds are changed", async () => {
  const w = fakeWindows([CIN, SPK, COUT], "r-spk", "c-cable");
  w.st.render.comms = "r-cable";
  await w.guard.check("start");
  assert.deepEqual(w.sets, [{ id: "r-spk", roles: [2] }]);
});

test("the mic is never switched while another program records from the default mic (it would get the real mic)", async () => {
  const w = fakeWindows([CIN, SPK, COUT, YETI], "r-spk", "c-cable", { recorders: ["discord", "Argus"] });
  await w.guard.check("start");
  assert.deepEqual(w.sets, []);
  assert.equal(w.raised.length, 0);
  const unknown = fakeWindows([CIN, SPK, COUT, YETI], "r-spk", "c-cable", { recorders: "throw" });
  await unknown.guard.check("start");
  assert.deepEqual(unknown.sets, [], "can't tell who records: left alone");
  const own = fakeWindows([CIN, SPK, COUT, YETI], "r-spk", "c-cable", { recorders: ["Argus"] });
  await own.guard.check("start");
  assert.deepEqual(own.sets, [{ id: "c-yeti", roles: [0, 1, 2] }], "Argus's own voice doesn't count");
});

test("a program that starts recording between the look and the switch doesn't get the real mic (checked in the same step)", async () => {
  let looks = 0;
  // Nobody records at the look; a recorder has started by the time the switch would happen.
  const w = fakeWindows([CIN, SPK, COUT, YETI], "r-spk", "c-cable", { recorders: async () => (looks++ ? ["obs64"] : []) });
  await w.guard.check("start");
  assert.deepEqual(w.sets, []);
  assert.equal(w.raised.length, 0, "no 'microphone is the default again' notice");
  assert.ok(looks >= 2, "asked again at the switch");
  // Quiet both times: switched as before.
  const q = fakeWindows([CIN, SPK, COUT, YETI], "r-spk", "c-cable", { recorders: async () => [] });
  await q.guard.check("start");
  assert.deepEqual(q.sets, [{ id: "c-yeti", roles: [0, 1, 2] }]);
});

test("nothing is touched during a call, or while a Phone Link call's mic is waiting to be put back", async () => {
  const call = fakeWindows([CIN, SPK, COUT, YETI], "r-cable", "c-cable", { inCall: true });
  await call.guard.check("tick");
  assert.deepEqual(call.sets, []);
  const pending = fakeWindows([CIN, SPK, COUT, YETI], "r-spk", "c-cable", { restore: true });
  await pending.guard.check("start");
  assert.deepEqual(pending.sets, []);
});

test("problems: no real speaker / no cable are told once (urgent), shown for Settings, told again only after clearing", async () => {
  const w = fakeWindows([CIN, COUT], "r-cable", "c-cable");
  await w.guard.check("start");
  await w.guard.check("tick");
  assert.equal(w.raised.length, 1);
  assert.equal(w.raised[0]!.urgent, true);
  assert.match(w.guard.problem()!, /only speaker Windows has is the call cable/);
  // Speakers plugged in: switched, problem gone.
  w.st.endpoints.push(SPK);
  await w.guard.check("tick");
  assert.equal(w.guard.problem(), null);
  assert.deepEqual(w.sets, [{ id: "r-spk", roles: [0, 1, 2] }]);
  const none = fakeWindows([MON, YETI], "r-mon", "c-yeti");
  await none.guard.check("start");
  assert.match(none.guard.problem()!, /isn't installed/);
  assert.equal(none.raised.length, 1);
  const off = fakeWindows([MON, YETI], "r-mon", "c-yeti", { calls: false });
  await off.guard.check("start");
  assert.equal(off.raised.length, 0, "Calls for me off: shown, not told");
  assert.match(off.guard.problem()!, /isn't installed/);
});

test("a tug of war is given up: after 4 switches it stops, says so once, and stays stopped past the hour and a restart", async () => {
  let now = 1_000_000;
  const w = fakeWindows([CIN, SPK, COUT], "r-cable", "c-cable", { clock: () => now });
  const owner = () => (w.st.render = { console: "r-cable", multimedia: "r-cable", comms: "r-cable" });
  for (let i = 0; i < 6; i++) {
    owner();
    await w.guard.check("tick");
    now += 3 * 60_000;
  }
  assert.equal(w.sets.length, 4);
  assert.match(w.guard.problem()!, /keeps setting the call cable/);
  assert.equal(w.raised.filter((n) => n.urgent).length, 1);
  // Two hours on (the old one-hour window has passed): still not fighting, still told only once.
  now += 2 * 3600_000;
  await w.guard.check("tick");
  assert.equal(w.sets.length, 4, "not switched again after the hour");
  assert.equal(w.raised.length, 5, "4 switch notices + 1 problem, nothing more");
  // A restart doesn't start the fight again.
  const again = fakeWindows([CIN, SPK, COUT], "r-cable", "c-cable", { saved: w.store.v!, clock: () => now });
  await again.guard.check("start");
  assert.deepEqual(again.sets, []);
  // The owner picks the speakers themselves: watched again, and the next time Windows picks the cable it's fixed.
  w.st.render = { console: "r-spk", multimedia: "r-spk", comms: "r-spk" };
  await w.guard.check("tick");
  assert.equal(w.guard.problem(), null);
  owner();
  await w.guard.check("tick");
  assert.equal(w.sets.length, 5);
});

test("a call starting while the guard is asking Windows who records: nothing is set", async () => {
  let call = false;
  const w = fakeWindows([CIN, SPK, COUT, YETI], "r-spk", "c-cable", {
    recorders: async () => {
      call = true; // the call began (and routed the mic to the cable) meanwhile
      return [];
    },
  });
  w.deps.inCall = () => call;
  await new AudioGuard(w.deps).check("tick");
  assert.deepEqual(w.sets, []);
  // Same with a Phone Link restore file appearing meanwhile.
  let pending = false;
  const r = fakeWindows([CIN, SPK, COUT, YETI], "r-spk", "c-cable", {
    recorders: async () => {
      pending = true;
      return [];
    },
  });
  r.deps.restorePending = () => pending;
  await new AudioGuard(r.deps).check("tick");
  assert.deepEqual(r.sets, []);
});

test("settled() waits for a switch under way (the call routes its own mic only after it)", async () => {
  const w = fakeWindows([CIN, SPK, COUT], "r-cable", "c-cable");
  let release!: () => void;
  const set = w.deps.set;
  w.deps.set = async (id, roles) => {
    await new Promise<void>((r) => (release = r));
    await set(id, roles);
  };
  const g = new AudioGuard(w.deps);
  const run = g.check("tick");
  await new Promise((r) => setImmediate(r));
  let done = false;
  const settled = g.settled().then(() => (done = true));
  await new Promise((r) => setImmediate(r));
  assert.equal(done, false, "still setting");
  release();
  await settled;
  await run;
  assert.deepEqual(w.sets, [{ id: "r-spk", roles: [0, 1, 2] }]);
  await g.settled(); // nothing under way: at once
});

test("the mic: who records is asked of the cable on every role it holds (comms included), not the console default", async () => {
  const asked: string[] = [];
  const COUT_B: Endpoint = { id: "c-cable-b", name: "CABLE-B Output (VB-Audio Cable B)", flow: "capture" };
  const w = fakeWindows([CIN, SPK, COUT, COUT_B, YETI], "r-spk", "c-yeti", {
    recorders: async (id) => (asked.push(id), id === "c-cable-b" ? ["discord"] : []),
  });
  w.st.capture.comms = "c-cable-b"; // Discord records from the communications default, which is the cable
  await w.guard.check("tick");
  assert.deepEqual(asked, ["c-cable-b"]);
  assert.deepEqual(w.sets, [], "Discord would have got the real mic");
});

test("names Windows couldn't read: never picked, and the cable isn't called missing; an empty answer is ignored", async () => {
  const odd: Endpoint = { id: "r-odd", name: "r-odd", flow: "render" };
  assert.equal(pickReal([CIN, odd], "render"), null);
  const w = fakeWindows([odd, MON, { id: "c-odd", name: "c-odd", flow: "capture" }], "r-mon", "c-odd");
  await w.guard.check("start");
  assert.equal(w.guard.problem(), null, "the unreadable one may be the cable");
  assert.equal(w.raised.length, 0);
  const empty = fakeWindows([], "r-x", "c-x");
  await empty.guard.check("start");
  assert.equal(empty.guard.problem(), null);
  assert.equal(empty.raised.length, 0, "an audio service restarting isn't 'the cable isn't installed'");
});

test("loopback and virtual devices aren't a real mic or speaker, unless the owner had made one their default", async () => {
  const MIX: Endpoint = { id: "c-mix", name: "Stereo Mix (Realtek(R) Audio)", flow: "capture" };
  const STEAM: Endpoint = { id: "r-steam", name: "Speakers (Steam Streaming Speakers)", flow: "render" };
  assert.equal(pickReal([COUT, MIX], "capture"), null, "Stereo Mix records the speakers: not a mic");
  assert.equal(pickReal([CIN, STEAM, MON], "render")?.id, "r-mon");
  assert.equal(pickReal([CIN, STEAM], "render"), null);
  assert.equal(pickReal([CIN, STEAM], "render", "r-steam")?.id, "r-steam", "the owner's own choice");
  const w = fakeWindows([CIN, SPK, COUT, MIX], "r-spk", "c-cable");
  await w.guard.check("start");
  assert.deepEqual(w.sets, []);
});

test("a problem that clears and comes back is told again only after six hours", async () => {
  let now = 5_000_000;
  const w = fakeWindows([CIN, COUT], "r-cable", "c-cable", { clock: () => now });
  await w.guard.check("start");
  assert.equal(w.raised.length, 1);
  for (let i = 0; i < 3; i++) {
    // A flaky hub: the speakers come and go.
    w.st.endpoints.push(SPK);
    await w.guard.check("tick");
    w.st.endpoints.pop();
    w.st.render = { console: "r-cable", multimedia: "r-cable", comms: "r-cable" };
    now += 60_000;
    await w.guard.check("tick");
  }
  assert.equal(w.raised.filter((n) => n.urgent).length, 1, "the problem told once");
  now += 7 * 3600_000;
  w.st.endpoints.push(SPK);
  await w.guard.check("tick");
  w.st.endpoints.pop();
  w.st.render = { console: "r-cable", multimedia: "r-cable", comms: "r-cable" };
  await w.guard.check("tick");
  assert.equal(w.raised.filter((n) => n.urgent).length, 2, "back after a long while: told again");
});

test("never throws (a notice that fails), and nothing runs after stop()", async () => {
  const w = fakeWindows([CIN, SPK, COUT], "r-cable", "c-cable");
  w.deps.raise = () => {
    throw new Error("db closed");
  };
  await new AudioGuard(w.deps).check("tick");
  const s = fakeWindows([CIN, SPK, COUT], "r-cable", "c-cable");
  s.guard.stop();
  await s.guard.check("tick");
  assert.deepEqual(s.sets, []);
});
