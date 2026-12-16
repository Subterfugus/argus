import { test } from "node:test";
import assert from "node:assert/strict";
import { FactCheck, factCheckTool, parseJson, sameClaim, type FactCheckDeps } from "../src/voice/factcheck.ts";
import type { FactCheckState } from "@jarvis/protocol";
import type { Logger } from "../src/util/log.ts";

const log: Logger = { debug() {}, info() {}, warn() {}, error() {}, child: () => log };
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

function setup(over: Partial<FactCheckDeps> = {}) {
  let heard: ((t: string, s: number) => void) | null = null;
  let listening = false;
  const asked: string[] = [];
  const states: FactCheckState[] = [];
  const fc = new FactCheck({
    log,
    allowed: () => true,
    listen: (cb) => {
      heard = cb;
      listening = true;
      return () => {
        listening = false;
        heard = null;
      };
    },
    ask: async (system, user) => {
      asked.push(user);
      if (/pick out checkable/.test(system)) {
        if (/Eiffel/.test(user)) return JSON.stringify({ claims: [{ claim: "The Eiffel Tower is 500 metres tall.", query: "Eiffel Tower height" }, { claim: "Water boils at 100 degrees Celsius at sea level.", query: "boiling point of water sea level" }] });
        return '{"claims":[]}';
      }
      if (/Eiffel/.test(user)) return 'Sure: {"verdict":"false","note":"It is about 330 metres tall.","sources":[2]}';
      return '{"verdict":"true","note":"Correct.","sources":[1]}';
    },
    search: async (q) => [
      { title: `${q} — Encyclopedia`, url: "https://example.com/a", snippet: "..." },
      { title: `${q} — Facts`, url: "https://example.com/b", snippet: "..." },
    ],
    emit: (s) => states.push(s),
    ...over,
  });
  return { fc, say: (t: string, s = 4) => heard?.(t, s), listening: () => listening, asked, states };
}

test("fact-check: off in Settings → won't start, and says where to turn it on", () => {
  const { fc, listening } = setup({ allowed: () => false });
  assert.throws(() => fc.start(), /Settings → Voice → Fact-check/);
  assert.equal(listening(), false);
});

test("fact-check: hears, finds claims, flags the false one with its sources, stops and forgets", async () => {
  const { fc, say, listening, states } = setup();
  const st = fc.start({ minutes: 5 });
  assert.equal(st.active, true);
  assert.equal(listening(), true);
  assert.ok(st.endsAt! - st.startedAt! === 5 * 60_000);
  say("So I read that the Eiffel Tower is five hundred metres tall, which is wild when you think about it.");
  say("And of course water boils at a hundred degrees at sea level, everyone knows that, it's basic science, right?");
  say("Anyway, what are we having for dinner tonight, I was thinking pasta or maybe something lighter with a salad.");
  fc.checkNow();
  await wait(50);
  const s = fc.state();
  assert.equal(s.checked, 2);
  assert.equal(s.claims.length, 1);
  assert.equal(s.claims[0]!.verdict, "false");
  assert.equal(s.claims[0]!.note, "It is about 330 metres tall.");
  assert.deepEqual(s.claims[0]!.sources, [{ title: "Eiffel Tower height — Facts", url: "https://example.com/b" }]);
  assert.ok(states.some((x) => x.claims.length === 1));
  assert.match(fc.recent().map((h) => h.text).join(" "), /Eiffel/);
  // The same claim again isn't checked twice.
  say("Like I said, the Eiffel tower is 500 metres tall.");
  fc.checkNow();
  await wait(50);
  assert.equal(fc.state().checked, 2);
  const end = fc.stop();
  assert.equal(end.active, false);
  assert.equal(listening(), false);
  assert.equal(end.claims.length, 1, "flagged claims stay on screen");
  assert.deepEqual(fc.recent(), [], "the transcript is gone with the session");
  assert.equal(fc.dismiss().claims.length, 0);
});

test("fact-check: the tool's recent answer is outside text, and needs a session", async () => {
  const { fc, say } = setup();
  const tool = factCheckTool(fc);
  await assert.rejects(Promise.resolve(tool.run({ action: "recent" }, {} as never)), /No fact-check session/);
  assert.match(String(await tool.run({ action: "start" }, {} as never)), /Fact-check is listening until/);
  say("The moon is made of cheese, said the man on the video.");
  const r = (await tool.run({ action: "recent" }, {} as never)) as { text: string; untrusted?: string };
  assert.equal(r.untrusted, "speech heard in the room");
  assert.match(r.text, /moon is made of cheese/);
  assert.match(String(await tool.run({ action: "stop" }, {} as never)), /Fact-check stopped/);
});

test("fact-check: JSON from chatty replies, and claim matching", () => {
  assert.deepEqual(parseJson('Here you go: {"a":1} done'), { a: 1 });
  assert.equal(parseJson("no json"), null);
  assert.equal(sameClaim("The Eiffel Tower is 500 metres tall.", "the eiffel tower is 500 metres tall"), true);
  assert.equal(sameClaim("The Eiffel Tower is 500 metres tall.", "Water boils at 100 degrees."), false);
});
