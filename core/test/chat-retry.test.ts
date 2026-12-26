import { test } from "node:test";
import assert from "node:assert/strict";
import { strToU8, zipSync } from "fflate";
import { ChatEngine, BUSY_ERROR, prepareFiles, modelTurnText, type ChatDeps } from "../src/chat.ts";
import { Db } from "../src/db.ts";
import type { TurnInput } from "../src/providers/types.ts";
import { planTranscript, VoiceLatency } from "../src/voice/realtime.ts";
import type { VoiceService } from "../src/voice/types.ts";
import { historyTranscript } from "../src/providers/types.ts";

function stub<T = never>(o: object): T {
  return new Proxy(o, { get: (t, k) => (k in t ? (t as Record<PropertyKey, unknown>)[k] : () => undefined) }) as T;
}

/** A provider that answers "reply N" and records what it was given; `hold` keeps a turn open. */
function engine(voice: VoiceService | null = null) {
  const db = new Db(":memory:");
  const inputs: TurnInput[] = [];
  const events: { ev: string; data: any }[] = [];
  const closed: string[] = [];
  let n = 0;
  let hold: Promise<void> | null = null;
  const provider = stub({
    id: "claude",
    closeSession: (id: string) => closed.push(id),
    runTurn: async (i: TurnInput, h: { onDelta(d: string): void }) => {
      inputs.push(i);
      if (hold) await hold;
      const text = `reply ${++n}`;
      h.onDelta(text);
      return { text, session: { claudeSessionId: `s${n}` } };
    },
  });
  const d = stub<ChatDeps>({
    db,
    log: stub({}),
    hub: stub({ emit: (ev: string, data: unknown) => events.push({ ev, data }) }),
    settings: stub({ get: () => ({ provider: "claude", autonomy: "confirm-risky", voice: { speakReplies: false }, persona: { name: "Argus", preset: "butler", userName: "", honorific: "" } }) as never }),
    providers: { claude: provider } as never,
    defaultModel: () => "claude-opus-5-5",
    voice: () => voice,
    devices: () => [],
    memory: stub({ pinned: () => [], search: async () => [] }),
    extractor: stub({}),
    registry: stub({ specs: () => [] }),
    fastComplete: async () => "Title",
  });
  return {
    chat: new ChatEngine(d),
    db,
    inputs,
    events,
    closed,
    hold(p: Promise<void> | null) {
      hold = p;
    },
  };
}

const b64 = (s: string | Uint8Array) => Buffer.from(s).toString("base64");
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 16, 74, 70, 73, 70]);

test("attachments: validation limits", async () => {
  await assert.rejects(prepareFiles(new Array(6).fill({ name: "a.txt", mime: "text/plain", dataBase64: b64("x") })), /up to 5 files/);
  await assert.rejects(prepareFiles([{ name: "big.bin", mime: "", dataBase64: "A".repeat(28_000_000) }]), /larger than 20 MB/);
  await assert.rejects(prepareFiles([{ name: "empty.txt", mime: "text/plain", dataBase64: "" }]), /empty/);
  await assert.rejects(prepareFiles("nope"), /list/);
  const [img, doc, bad] = await prepareFiles([
    { name: "shot.jpg", mime: "image/jpeg", dataBase64: b64(JPEG), thumb: "data:image/jpeg;base64,AAAA" },
    { name: "notes.docx", mime: "", dataBase64: b64(zipSync({ "word/document.xml": strToU8("<w:p><w:t>Exam on Friday</w:t></w:p>") })) },
    { name: "weird.png", mime: "image/png", dataBase64: b64("not really a png"), thumb: "javascript:alert(1)" },
  ]);
  assert.equal(img.kind, "image");
  assert.ok(img.data);
  assert.equal(img.thumb, "data:image/jpeg;base64,AAAA");
  assert.equal(doc.kind, "document");
  assert.equal(doc.text, "Exam on Friday");
  assert.equal(bad.data, undefined, "only real JPEG/PNG goes to the model");
  assert.equal(bad.thumb, undefined, "thumbs must be data:image URLs");
  const t = modelTurnText("", [img, doc, bad]);
  assert.match(t, /sent 3 files without a message/);
  assert.match(t, /Attached file: notes\.docx \(Word document\) =====\nExam on Friday/);
  assert.match(t, /not viewable: weird\.png/);
});

test("chat.send with files: empty text is fine, images and document text reach the model, attachments are stored and shown", async () => {
  const e = engine();
  const r = await e.chat.submit(
    {
      text: "",
      files: [
        { name: "shot.jpg", mime: "image/jpeg", dataBase64: b64(JPEG), thumb: "data:image/jpeg;base64,AAAA" },
        { name: "plan.md", mime: "text/markdown", dataBase64: b64("# Plan\nship 1.3") },
      ],
    },
    null,
  );
  await e.chat.turnDone(r.conversationId);
  const created = e.events.find((x) => x.ev === "message.created" && x.data.role === "user")!.data;
  assert.equal(created.text, "");
  assert.deepEqual(
    created.attachments.map((a: { name: string; kind: string; chars?: number; thumb?: string }) => [a.name, a.kind, a.chars, a.thumb]),
    [
      ["shot.jpg", "image", undefined, "data:image/jpeg;base64,AAAA"],
      ["plan.md", "text", 15, undefined],
    ],
  );
  assert.equal(e.inputs[0].user.images?.length, 1);
  assert.match(e.inputs[0].user.text, /Attached file: plan\.md =====\n# Plan\nship 1\.3/);
  const got = e.chat.get(r.conversationId).messages;
  assert.equal(got[0].attachments?.length, 2);
  assert.equal(got[0].attachments?.[1].chars, 15);
  assert.equal((got[0].attachments?.[0] as { data?: unknown }).data, undefined, "bytes never go back to clients");

  // A follow-up turn still sees the document through history.
  e.chat.send({ conversationId: r.conversationId, text: "what's the plan?" }, null);
  await e.chat.turnDone(r.conversationId);
  const hist = e.inputs[1].history;
  assert.match(hist[0].attachments ?? "", /ship 1\.3/);
  assert.match(historyTranscript(hist), /ship 1\.3/, "a fresh Claude/Codex session is seeded with it");
  e.db.close();
});

test("chat.retry drops the replies after the last user message, resets the native session and answers again", async () => {
  const e = engine();
  const r = e.chat.send({ text: "first" }, null);
  await e.chat.turnDone(r.conversationId);
  e.chat.send({ conversationId: r.conversationId, text: "second", files: undefined }, null);
  await e.chat.turnDone(r.conversationId);
  const before = e.chat.get(r.conversationId).messages;
  assert.deepEqual(before.map((m) => m.text), ["first", "reply 1", "second", "reply 2"]);
  e.events.length = 0;
  const rr = e.chat.retry({ conversationId: r.conversationId }, null);
  assert.equal(rr.userMessageId, before[2].id);
  await e.chat.turnDone(r.conversationId);
  assert.deepEqual(e.events.find((x) => x.ev === "messages.removed")!.data, { conversationId: r.conversationId, messageIds: [before[3].id] });
  assert.deepEqual(e.chat.get(r.conversationId).messages.map((m) => m.text), ["first", "reply 1", "second", "reply 3"]);
  const last = e.inputs[e.inputs.length - 1];
  assert.equal(last.user.text, "second");
  assert.equal(last.session, undefined, "fresh session, seeded from history");
  assert.deepEqual(last.history.map((h) => h.text), ["first", "reply 1"]);
  assert.ok(e.closed.includes(r.conversationId));
  e.db.close();
});

test("chat.edit updates the message, removes everything after it and keeps its attachments", async () => {
  const e = engine();
  const r = await e.chat.submit({ text: "summarise this", files: [{ name: "a.txt", mime: "text/plain", dataBase64: b64("alpha beta") }] }, null);
  await e.chat.turnDone(r.conversationId);
  e.chat.send({ conversationId: r.conversationId, text: "shorter" }, null);
  await e.chat.turnDone(r.conversationId);
  const msgs = e.chat.get(r.conversationId).messages;
  e.events.length = 0;
  e.chat.edit({ conversationId: r.conversationId, messageId: msgs[0].id, text: "translate this" }, null);
  await e.chat.turnDone(r.conversationId);
  const removed = e.events.find((x) => x.ev === "messages.removed")!.data.messageIds;
  assert.deepEqual(removed, msgs.slice(1).map((m) => m.id));
  const upd = e.events.find((x) => x.ev === "message.updated")!.data;
  assert.equal(upd.text, "translate this");
  assert.equal(upd.attachments[0].name, "a.txt");
  const now = e.chat.get(r.conversationId).messages;
  assert.deepEqual(now.map((m) => m.text), ["translate this", "reply 3"]);
  assert.match(e.inputs[e.inputs.length - 1].user.text, /^translate this[\s\S]*alpha beta/);
  assert.deepEqual(e.inputs[e.inputs.length - 1].history, []);
  assert.throws(() => e.chat.edit({ conversationId: r.conversationId, messageId: now[1].id, text: "x" }, null), /Only your own messages/);
  assert.throws(() => e.chat.edit({ conversationId: r.conversationId, messageId: "m_nope", text: "x" }, null), /not found/);
  e.db.close();
});

test("retry and edit refuse while a turn is streaming", async () => {
  const e = engine();
  let release!: () => void;
  e.hold(new Promise<void>((res) => (release = res)));
  const r = e.chat.send({ text: "slow one" }, null);
  assert.throws(() => e.chat.retry({ conversationId: r.conversationId }, null), new RegExp(BUSY_ERROR.slice(0, 20)));
  assert.throws(() => e.chat.edit({ conversationId: r.conversationId, messageId: r.userMessageId, text: "x" }, null), /still answering/);
  release();
  e.hold(null);
  await e.chat.turnDone(r.conversationId);
  assert.throws(() => e.chat.retry({ conversationId: "cv_missing" }, null), /not found/);
  e.db.close();
});

test("newest page and earlier messages exactly reconstruct the chat including timestamp ties and files", async t => {
  const e = engine();
  t.after(() => e.db.close());
  const { conversationId } = await e.chat.submit({ text: "first", files: [{ name: "first.md", mime: "text/markdown", dataBase64: b64("hello") }] }, null);
  await e.chat.turnDone(conversationId);
  await e.chat.submit({ conversationId, text: "second", files: [{ name: "second.jpg", mime: "image/jpeg", dataBase64: b64(JPEG) }] }, null);
  await e.chat.turnDone(conversationId);
  e.db.run("UPDATE messages SET created_at = 100 WHERE conversation_id = ?", conversationId);
  const recent = e.chat.get(conversationId, 2);
  assert.equal(recent.more, true);
  assert.equal(recent.messages[0].attachments?.[0].name, "second.jpg");
  const earlier = e.chat.get(conversationId, undefined, recent.messages[0].id);
  assert.equal(earlier.messages[0].attachments?.[0].name, "first.md");
  assert.deepEqual([...earlier.messages, ...recent.messages], e.chat.get(conversationId).messages);
});

test("a phone cursor sends only appended messages and expires on edits, retries and restarts", async t => {
  const e = engine();
  t.after(() => e.db.close());
  const { conversationId } = e.chat.send({ text: "one" }, null);
  await e.chat.turnDone(conversationId);
  const get = (token = "") => e.chat.get(conversationId, undefined, undefined, token);
  const full = get();
  assert.equal(full.appended, false);
  assert.ok(full.syncToken);
  assert.deepEqual(get(full.syncToken).messages, []);
  e.chat.send({ conversationId, text: "two" }, null);
  await e.chat.turnDone(conversationId);
  const delta = get(full.syncToken);
  assert.equal(delta.appended, true);
  assert.deepEqual([...full.messages, ...delta.messages], e.chat.get(conversationId).messages);
  e.chat.retry({ conversationId }, null);
  await e.chat.turnDone(conversationId);
  const reset = get(delta.syncToken);
  assert.equal(reset.appended, false);
  assert.equal(reset.messages.length, 4);
  e.chat.edit({ conversationId, messageId: full.messages[0].id, text: "edited" }, null);
  await e.chat.turnDone(conversationId);
  const edited = get(reset.syncToken);
  assert.equal(edited.appended, false);
  assert.equal(edited.messages[0].text, "edited");
  assert.equal(get("unknown").appended, false);
});

function gate() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

test("voice planning and telemetry do not change the model input or start a second request", async () => {
  const text = "What time is it?";
  const bare = engine(), live = engine();
  const stages: string[] = [];
  for (const e of [bare, live]) {
    const opts = e === bare ? {} : {
      latency: new VoiceLatency(1, event => stages.push(event.stage)),
      voicePlan: planTranscript(text),
    };
    const r = e.chat.send({ text, source: "desktop-voice" }, null, opts);
    await e.chat.turnDone(r.conversationId);
    assert.equal(e.inputs.length, 1);
    e.db.close();
  }
  const prompt = ({ user, tools, history, system, context }: TurnInput) => ({ user, tools, history, system, context });
  assert.deepEqual(prompt(live.inputs[0]), prompt(bare.inputs[0]));
  assert.deepEqual(stages, ["capture", "dispatch", "recall", "recalled", "model", "delta", "modelDone"]);
});

test("aborted voice replies drop provider text and sessions that arrive after cancellation", async () => {
  const e = engine();
  const hold = gate();
  e.hold(hold.promise);
  const { conversationId } = e.chat.send({ text: "tell me a story", source: "desktop-voice" }, null);
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(e.inputs.length, 1);
  e.chat.cancel(conversationId);
  assert.ok(e.inputs[0].signal.aborted);
  hold.resolve();
  const message = await e.chat.turnDone(conversationId);
  assert.equal(message?.text, "(stopped)");
  assert.ok(!e.events.some(x => x.ev === "message.delta"));
  assert.equal(e.db.get<{ session_json: string | null }>("SELECT session_json FROM conversations WHERE id = ?", conversationId)?.session_json, null);
  e.db.close();
});

test("cancelling by request id or disconnecting stops draining phone speech without re-running the text", async () => {
  for (const disconnect of [false, true]) {
    const done = gate();
    let stops = 0;
    const e = engine(stub<VoiceService>({
      canSpeak: () => true,
      createSpeech: () => ({
        id: "spoken", push() {}, commit() {}, end: () => done.promise,
        cancel() { stops++; done.resolve(); },
      }),
    }));
    const params = { text: "What's next?", source: "phone-voice" as const, wantAudio: true, clientTurnId: "turn_sample01" };
    const r = e.chat.send(params, stub({ id: "a" }));
    const settled = e.chat.turnDone(r.conversationId);
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(e.chat.isBusy(r.conversationId), false, "the text has already finished");
    e.chat.clientAudioGone("b");
    assert.equal(stops, 0);
    if (disconnect) e.chat.clientAudioGone("a");
    else e.chat.cancelClientTurn(params.clientTurnId);
    assert.equal(stops, 1);
    await settled;
    assert.deepEqual(e.chat.send(params, null), r);
    assert.equal(e.inputs.length, 1);
    e.db.close();
  }
});
