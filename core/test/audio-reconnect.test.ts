/** The desktop reconnects input and output independently. Never splice two mic timelines,
 * replay part of an interrupted reply, or let a stale socket complete a newer stream. */
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { test } from "node:test";
import type WebSocket from "ws";
import { AudioBridge, audioOutOf } from "../src/server.ts";
import type { Logger } from "../src/util/log.ts";

const quiet: Logger = { debug() {}, info() {}, warn() {}, error() {}, child: () => quiet };

class Socket extends EventEmitter {
  readyState = 1;
  bufferedAmount = 0;
  sent: unknown[] = [];
  pings = 0;
  send(data: string | Buffer) { this.sent.push(typeof data === "string" ? JSON.parse(data) : [...data]); }
  ping() { this.pings++; }
  control(data: object) { this.emit("message", Buffer.from(JSON.stringify(data)), false); }
  mic(bytes: number[]) { this.emit("message", Buffer.from(bytes), true); }
  terminate() { this.readyState = 2; } // close can arrive later
  close() { this.readyState = 3; this.emit("close"); }
  ws() { return this as unknown as WebSocket; }
}

function setup() {
  const bridge = new AudioBridge(quiet);
  const audio = audioOutOf(bridge);
  const events: string[] = [];
  bridge.onDisconnect = (dir) => events.push(`lost:${dir}`);
  bridge.onMic = (pcm) => events.push(`mic:${pcm.join(",")}`);
  bridge.onControl = (m) => events.push(`${m.t}:${m.down}`);
  audio.onPlayed((id) => events.push(`played:${id}`));
  const output = () => {
    const s = new Socket();
    bridge.acceptOut(s.ws());
    return s;
  };
  return { bridge, audio, events, output };
}

test("a new microphone invalidates held PTT before accepting audio, including a late close", () => {
  const { bridge, events } = setup();
  const a = new Socket();
  const b = new Socket();
  bridge.acceptIn(a.ws());
  a.control({ t: "ptt", down: true });
  a.mic([1, 0, 2, 0]);
  bridge.acceptIn(b.ws());
  assert.equal(a.readyState, 2);
  a.mic([3, 0]);
  a.control({ t: "ptt", down: false });
  b.mic([4, 0]);
  a.close();
  b.mic([5, 0, 1]); // incomplete PCM
  b.mic([6, 0]);
  b.close();
  assert.deepEqual(events, ["ptt:true", "mic:1,2", "lost:in", "mic:4", "mic:6", "lost:in"]);
});

test("only sockets that received begin can play PCM or acknowledge a reply", () => {
  const { audio, events, output } = setup();
  const a = output();
  const b = output();
  audio.begin("one", 24000);
  a.close(); // b is still participating
  const c = output();
  audio.write("one", Buffer.from([1, 2]));
  b.control({ t: "played", id: "one" }); // too soon
  audio.end("one");
  audio.write("one", Buffer.from([3, 4]));
  c.control({ t: "played", id: "one" });
  assert.deepEqual(events, []);
  assert.deepEqual(c.sent, []);
  assert.deepEqual(b.sent, [{ t: "begin", id: "one", sampleRate: 24000 }, [1, 2], { t: "end", id: "one" }]);
  b.close();
  assert.deepEqual(events, ["lost:out"], "the replacement cannot report played for the previous stream");
  audio.begin("two", 16000);
  audio.write("one", Buffer.from([5, 6]));
  audio.end("one");
  audio.write("two", Buffer.from([7, 8]));
  audio.end("two");
  c.control({ t: "played", id: "one" });
  c.control({ t: "played", id: "two" });
  c.control({ t: "played", id: "two" });
  assert.deepEqual(events, ["lost:out", "played:two"]);
  assert.deepEqual(c.sent, [{ t: "begin", id: "two", sampleRate: 16000 }, [7, 8], { t: "end", id: "two" }]);
  c.close();
});

test("interrupt and reconnect drop late PCM and controls without replaying an abandoned response", () => {
  const { audio, events, output } = setup();
  audio.begin("no-speakers", 24000);
  const s = output();
  audio.end("no-speakers");
  audio.begin("cut", 24000);
  audio.stop();
  audio.write("cut", Buffer.from([1, 2]));
  audio.end("cut");
  s.control({ t: "played", id: "cut" });
  assert.deepEqual(s.sent, [{ t: "begin", id: "cut", sampleRate: 24000 }, { t: "stop" }]);
  audio.begin("next", 24000);
  s.bufferedAmount = 1024 * 1024;
  audio.write("next", Buffer.from([3, 4]));
  assert.equal(s.readyState, 2);
  s.close();
  const fresh = output();
  audio.write("next", Buffer.from([5, 6]));
  audio.end("next");
  assert.deepEqual(fresh.sent, []);
  assert.deepEqual(events, ["lost:out", "lost:out"]);
  fresh.close();
});

test("a half-open socket stops on missed pong, with no timer left after reconnect", (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const { audio, events, output } = setup();
  const stalled = output();
  t.mock.timers.tick(5000);
  assert.equal(stalled.pings, 1);
  stalled.emit("pong");
  t.mock.timers.tick(5000);
  assert.equal(stalled.pings, 2);
  t.mock.timers.tick(5000);
  assert.equal(audio.connected(), false);
  stalled.close();
  const replacement = output();
  t.mock.timers.tick(5000);
  assert.equal(replacement.pings, 1);
  assert.equal(audio.connected(), true);
  assert.deepEqual(events, ["lost:out"]);
  replacement.close();
});

test("duck affects queued speech until played, never a different stream or a new socket", () => {
  const { audio, output } = setup();
  const s = output();
  audio.begin("turn", 24000);
  audio.duck!("old", true);
  audio.duck!("turn", true);
  audio.write("turn", Buffer.from([1, 2]));
  audio.end("turn");
  const later = output();
  audio.duck!("turn", false);
  later.control({ t: "played", id: "turn" });
  audio.duck!("turn", true);
  s.control({ t: "played", id: "turn" });
  audio.duck!("turn", false);
  assert.deepEqual(later.sent, []);
  assert.deepEqual(s.sent, [
    { t: "begin", id: "turn", sampleRate: 24000 },
    { t: "duck", id: "turn", on: true },
    [1, 2],
    { t: "end", id: "turn" },
    { t: "duck", id: "turn", on: false },
    { t: "duck", id: "turn", on: true },
  ]);
  audio.begin("next", 16000);
  audio.duck!("turn", true);
  audio.duck!("next", true);
  audio.stop();
  audio.duck!("next", false);
  assert.deepEqual(later.sent, [
    { t: "begin", id: "next", sampleRate: 16000 },
    { t: "duck", id: "next", on: true },
    { t: "stop" },
  ]);
  audio.begin("cut", 16000);
  s.close();
  later.close();
  const fresh = output();
  audio.duck!("cut", true);
  assert.deepEqual(fresh.sent, []);
  fresh.close();
});
