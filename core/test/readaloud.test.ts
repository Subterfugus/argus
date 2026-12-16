import { test } from "node:test";
import assert from "node:assert/strict";
import { cleanForReading, lengthPhrase, parseReadCommand, readableFromHtml, ReadAloud, readAloudTools, sentencesOf, type ReadStream } from "../src/voice/readaloud.ts";
import type { GoogleVoiceStatus } from "@jarvis/protocol";
import type { Logger } from "../src/util/log.ts";

const log: Logger = { debug() {}, info() {}, warn() {}, error() {}, child: () => log };

test("read aloud: articles lose menus, footers and link noise; tables and code are described", () => {
  const html = `<html><head><title>Rivers of Europe</title></head><body>
    <nav><a href="/">Home</a> <a href="/news">News</a></nav>
    <article>
      <h1>Rivers of Europe</h1>
      <p>The Danube flows through ten countries [1], more than any other river in the world. See <a href="https://example.com/danube">the map</a>.</p>
      <p>Share this article</p>
      <table><tr><th>River</th><th>Length</th><th>Countries</th></tr><tr><td>Danube</td><td>2850 km</td><td>10</td></tr><tr><td>Rhine</td><td>1230 km</td><td>6</td></tr></table>
      <pre>for r in rivers:\n    print(r)\n</pre>
      <p>The Rhine starts in the Swiss Alps and reaches the North Sea at Rotterdam. Read more at https://example.com/rhine</p>
    </article>
    <footer>© 2026 Example News. All rights reserved. Privacy policy</footer>
  </body></html>`;
  const r = readableFromHtml(html);
  assert.equal(r.title, "Rivers of Europe");
  const all = r.paragraphs.join("\n");
  assert.match(all, /The Danube flows through ten countries, more than any other river in the world\. See the map\./);
  assert.match(all, /There's a table here with 3 rows, with columns River, Length and Countries\. I'll skip over it\./);
  assert.match(all, /There's a block of code here, 2 lines long/);
  assert.doesNotMatch(all, /Share this article|All rights reserved|Home|https?:|\[1\]/);
  assert.match(all, /reaches the North Sea at Rotterdam\./);
});

test("read aloud: markdown and plain documents", () => {
  const md = "# Trip plan\n\nWe leave on **Friday** at 9.\n\n- Pack the tent\n- Buy snacks\n\n| Day | Place |\n|---|---|\n| Fri | Lake |\n| Sat | Hills |\n\n```js\nconsole.log(1)\nconsole.log(2)\n```\n\nSee [the route](https://example.com/route) for details.";
  const p = cleanForReading(md, "document");
  assert.deepEqual(p, [
    "Trip plan.",
    "We leave on Friday at 9.",
    "Pack the tent. Buy snacks.",
    "There's a table here with 2 rows, with columns Day and Place. I'll skip over it.",
    "There's a block of code here, 2 lines long. I'll skip over it.",
    "See the route for details.",
  ]);
});

test("read aloud: emails drop the quoted reply, the signature and the footer", () => {
  const mail = [
    "Hi Sam,",
    "",
    "The meeting moved to Thursday at 3 pm. Bring the budget sheet.",
    "",
    "Thanks,",
    "Alex",
    "-- ",
    "Alex Example | Example Corp | 555-2010",
    "",
    "On Tue, Nov 17, 2026 at 9:02 AM Sam <sam@example.com> wrote:",
    "> Is the meeting still on Wednesday?",
  ].join("\n");
  const p = cleanForReading(mail, "email").join(" ");
  assert.match(p, /moved to Thursday at 3 pm/);
  assert.doesNotMatch(p, /Example Corp|still on Wednesday|wrote/);
  const footer = cleanForReading("Your order shipped today.\n\nUnsubscribe from these emails\nView this email in your browser", "email");
  assert.deepEqual(footer, ["Your order shipped today."]);
});

test("read aloud: spoken controls", () => {
  assert.equal(parseReadCommand("pause"), "pause");
  assert.equal(parseReadCommand("hold on"), "pause");
  assert.equal(parseReadCommand("keep going"), "resume");
  assert.equal(parseReadCommand("stop reading"), "stop");
  assert.equal(parseReadCommand("skip this paragraph"), "next");
  assert.equal(parseReadCommand("go back"), "back");
  assert.equal(parseReadCommand("a bit faster"), "faster");
  assert.equal(parseReadCommand("slow down"), "slower");
  assert.equal(parseReadCommand("what's the weather"), null);
  assert.equal(lengthPhrase(500), "under a minute");
  assert.equal(lengthPhrase(9000), "about 10 minutes");
  assert.equal(lengthPhrase(9000 * 9), "about 1 hour 30 minutes");
  assert.deepEqual(sentencesOf("First one here. Second one there! Third?"), ["First one here.", "Second one there!", "Third?"]);
});

/** A stand-in speech stream: "plays" each chunk 100 ms after the one before, in fake time. */
class FakeStream implements ReadStream {
  id = "tts_fake";
  chunks: string[] = [];
  timeline: { startMs: number; text: string }[] = [];
  pos = 0;
  active = true;
  ended = false;
  feed?: [number, number][];
  push() {}
  commit() {}
  pushChunks(c: string[]) {
    for (const x of c) {
      this.timeline.push({ startMs: this.chunks.length * 100, text: x });
      this.chunks.push(x);
    }
  }
  end() {
    this.ended = true;
    return Promise.resolve();
  }
  cancel() {
    this.active = false;
  }
  positionMs() {
    return this.pos;
  }
  isActive() {
    return this.active;
  }
}

function reader(google: GoogleVoiceStatus | null = null) {
  const streams: FakeStream[] = [];
  let ended = 0;
  const r = new ReadAloud({
    log,
    speech: () => {
      const s = new FakeStream();
      streams.push(s);
      return s;
    },
    defaultSpeed: () => 1,
    google: () => google,
    endTurn: () => void ended++,
  });
  return { r, streams, ended: () => ended };
}

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

test("read aloud: feeds a little ahead, pauses where the speakers are, resumes there, skips and goes back", async () => {
  const { r, streams, ended } = reader();
  const paras = ["One a. One b. One c.", "Two a. Two b.", "Three a."];
  assert.equal(r.start("Doc", paras, { announce: false }), true);
  const s1 = streams[0]!;
  assert.equal(s1.chunks.length, 2, "only two sentences written at first");
  s1.pos = 150; // hearing "One b."
  await wait(400);
  assert.ok(s1.chunks.length <= 5);
  assert.equal(r.status().paragraph, 1);
  // "Argus, pause" — the wake word interrupts, then the command.
  r.interrupted();
  assert.equal(r.status().state, "paused");
  assert.equal(s1.active, false);
  assert.equal(r.handleUtterance("keep going"), true);
  assert.equal(ended(), 1);
  const s2 = streams[1]!;
  assert.equal(s2.chunks[0], "One b.", "resumes at the sentence that was cut");
  r.interrupted();
  assert.equal(r.handleUtterance("skip this paragraph"), true);
  assert.equal(streams[2]!.chunks[0], "Two a.");
  r.interrupted();
  assert.equal(r.handleUtterance("go back"), true);
  assert.equal(streams[3]!.chunks[0], "One a.");
  assert.equal(r.handleUtterance("faster"), true);
  assert.equal(r.status().speed, 1.15);
  assert.equal(r.handleUtterance("what time is it"), false, "other requests go to the model");
  assert.match(r.rest(), /^One a\. One b\. One c\.\n\nTwo a\. Two b\.\n\nThree a\.$/);
  assert.equal(r.handleUtterance("stop"), true);
  assert.equal(r.status().active, false);
  assert.equal(r.handleUtterance("pause"), false, "nothing being read: not ours");
});

test("read aloud: reads to the end, then it's over", async () => {
  const { r, streams } = reader();
  r.start("Short", ["Just one sentence."], { announce: false });
  const s = streams[0]!;
  await wait(200);
  assert.equal(s.ended, true);
  s.active = false;
  await wait(200);
  assert.equal(r.status().active, false);
});

test("read aloud: long text asks first and says what it uses of the month's Google characters", async () => {
  const google: GoogleVoiceStatus = { configured: true, month: "2026-11", chars: 400_000, cap: 950_000, speaking: "google" };
  const { r, streams } = reader(google);
  const [tool] = readAloudTools({ reader: r, canSpeak: () => true, fetchHtml: async () => ({ html: "", url: "" }), readFile: async () => ({ name: "", text: "" }) });
  const long = Array.from({ length: 300 }, (_, i) => `Paragraph ${i} says something about rivers and lakes and the weather in the hills today.`).join("\n\n");
  const ctx = { signal: new AbortController().signal } as never;
  const first = String(await tool!.run({ text: long, title: "Report" }, ctx));
  assert.match(first, /^Not started: "Report" is 2\d,\d{3} characters, about 2\d minutes to read\. It uses 2\d,\d{3} of the 550,000 free Google voice characters left this month \(\d+% of the month's allowance; no charge\)\./);
  assert.equal(streams.length, 0);
  const ok = String(await tool!.run({ text: long, title: "Report", confirmed: true }, ctx));
  assert.match(ok, /^Reading "Report" aloud now: 300 paragraphs/);
  assert.match(streams[0]!.chunks[0]!, /^Report\. This is about 2\d minutes\.$/);
  r.control("stop");
  // More than is left this month: the rest is read with the Windows voice.
  const low = reader({ ...google, chars: 940_000 });
  const [tool2] = readAloudTools({ reader: low.r, canSpeak: () => true, fetchHtml: async () => ({ html: "", url: "" }), readFile: async () => ({ name: "", text: "" }) });
  assert.match(String(await tool2!.run({ text: long, title: "Report" }, ctx)), /more than the 10,000 free Google voice characters left this month/);
});

test("read aloud: read_aloud_control rest is marked as outside text", async () => {
  const { r } = reader();
  const tools = readAloudTools({ reader: r, canSpeak: () => true, fetchHtml: async () => ({ html: "", url: "" }), readFile: async () => ({ name: "", text: "" }) });
  r.start("Doc", ["Alpha one. Alpha two.", "Beta."], { announce: false });
  const out = (await tools[1]!.run({ action: "rest" }, {} as never)) as { text: string; untrusted?: string };
  assert.equal(out.untrusted, "text being read aloud");
  assert.match(out.text, /Alpha one\. Alpha two\.\n\nBeta\./);
  assert.equal(r.status().state, "paused");
  r.control("stop");
});
