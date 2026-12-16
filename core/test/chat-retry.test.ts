import { test } from "node:test";
import assert from "node:assert/strict";
import { strToU8, zipSync } from "fflate";
import { ChatEngine, BUSY_ERROR, prepareFiles, modelTurnText, type ChatDeps } from "../src/chat.ts";
import { Db } from "../src/db.ts";
import type { TurnInput } from "../src/providers/types.ts";
import { historyTranscript } from "../src/providers/types.ts";

function stub<T = never>(o: object): T {
  return new Proxy(o, { get: (t, k) => (k in t ? (t as Record<PropertyKey, unknown>)[k] : () => undefined) }) as T;
}

/** A provider that answers "reply N" and records what it was given; `hold` keeps a turn open. */
function engine() {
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
    voice: () => null,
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
