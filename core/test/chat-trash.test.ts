import { test } from "node:test";
import assert from "node:assert/strict";
import { ChatEngine, TRASH_MS, type ChatDeps } from "../src/chat.ts";
import { Db } from "../src/db.ts";
import { setupChecklist, type ChecklistFacts } from "../src/setup-checklist.ts";

function stub<T = never>(o: object): T {
  return new Proxy(o, { get: (t, k) => (k in t ? (t as Record<PropertyKey, unknown>)[k] : () => undefined) }) as T;
}

function engine(db = new Db(":memory:")) {
  const events: { ev: string; data: unknown }[] = [];
  const provider = stub({
    id: "claude",
    runTurn: async (_i: unknown, h: { onDelta(d: string): void }) => {
      h.onDelta("ok");
      return { text: "ok" };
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
  return { chat: new ChatEngine(d), db, events };
}

function seed(db: Db, id: string, at: number) {
  db.run("INSERT INTO conversations(id, title, provider, model, created_at, updated_at) VALUES(?, ?, 'claude', 'm', ?, ?)", id, `Chat ${id}`, at, at);
  db.run("INSERT INTO messages(id, conversation_id, role, text, created_at) VALUES(?, ?, 'user', 'hello', ?)", `${id}_m`, id, at);
}

test("chat trash: a deleted chat leaves every list at once, comes back with restore, and is purged later", () => {
  const e = engine();
  seed(e.db, "a", 1000);
  seed(e.db, "b", 2000);
  e.chat.delete("a");
  assert.deepEqual(e.chat.list().map((c) => c.id), ["b"]);
  assert.equal(e.chat.summary("a"), undefined);
  assert.throws(() => e.chat.get("a"), /not found/);
  assert.throws(() => e.chat.send({ conversationId: "a", text: "hi" }, null), /not found/);
  // Still on disk, waiting for an undo.
  assert.equal(e.db.get<{ n: number }>("SELECT count(*) AS n FROM messages WHERE conversation_id = 'a'")!.n, 1);

  const back = e.chat.restore("a");
  assert.equal(back.id, "a");
  assert.equal(e.events.at(-1)?.ev, "conversation.updated");
  assert.deepEqual(e.chat.list().map((c) => c.id), ["b", "a"]);
  assert.equal(e.chat.get("a").messages.length, 1);
  assert.throws(() => e.chat.restore("a"), /can't be brought back/, "not in the trash");

  e.chat.delete("a");
  assert.equal(e.chat.purgeTrash(Date.now()), 0, "too soon to purge");
  assert.equal(e.chat.purgeTrash(Date.now() + TRASH_MS + 1), 1);
  assert.throws(() => e.chat.restore("a"), /can't be brought back/);
  assert.equal(e.db.get<{ n: number }>("SELECT count(*) AS n FROM messages WHERE conversation_id = 'a'")!.n, 0);
  assert.equal(e.db.get<{ n: number }>("SELECT count(*) AS n FROM conversations WHERE id = 'a'")!.n, 0);
  e.db.close();
});

test("chat trash: a chat left in the trash when core stopped is purged at the next start", () => {
  const db = new Db(":memory:");
  const e1 = engine(db);
  seed(db, "a", 1000);
  e1.chat.delete("a");
  engine(db);
  assert.equal(db.get<{ n: number }>("SELECT count(*) AS n FROM conversations WHERE id = 'a'")!.n, 0);
  db.close();
});

test("pinned chats: pin stamps pinnedAt, pinnedOnly lists them whatever their age, unpin clears it", () => {
  const e = engine();
  for (let i = 0; i < 5; i++) seed(e.db, `c${i}`, 1000 + i);
  const p = e.chat.pin("c0", true);
  assert.equal(typeof p.pinnedAt, "number");
  assert.equal(e.events.at(-1)?.ev, "conversation.updated");
  assert.deepEqual(e.chat.list(2).map((c) => c.id), ["c4", "c3"], "paging is unchanged");
  assert.deepEqual(e.chat.list(2, undefined, true).map((c) => c.id), ["c0"]);
  assert.equal(e.chat.list(10).find((c) => c.id === "c1")?.pinnedAt, undefined);
  e.chat.pin("c0", false);
  assert.deepEqual(e.chat.list(2, undefined, true), []);
  assert.throws(() => e.chat.pin("nope", true), /not found/);
  e.chat.pin("c1", true);
  e.chat.delete("c1");
  assert.deepEqual(e.chat.list(2, undefined, true), [], "a deleted pinned chat isn't listed");
  e.db.close();
});

test("setup checklist: each optional setup is done or not from its own fact", () => {
  const none: ChecklistFacts = { claude: false, phonePaired: false, googleVoiceKey: false, mailAccounts: 0, fileFolders: 0, newsTopics: 0, moneyPhoneIntake: false, browserProfileUsed: false, phoneNoticeApps: 0 };
  const items = setupChecklist(none);
  assert.deepEqual(
    items.map((i) => i.id),
    ["claude", "voice", "phone", "phoneNotices", "mail", "files", "news", "money", "browser"],
  );
  assert.ok(items.every((i) => !i.done && i.label && i.detail && i.section));
  // All optional: the desktop groups them under "Optional extras", so no detail says so itself (it did for some).
  assert.ok(items.every((i) => !/optional/i.test(i.detail)), "no item calls itself optional");
  const all = setupChecklist({ claude: true, phonePaired: true, googleVoiceKey: true, mailAccounts: 1, fileFolders: 2, newsTopics: 3, moneyPhoneIntake: true, browserProfileUsed: true, phoneNoticeApps: 1 });
  assert.ok(all.every((i) => i.done));
  assert.equal(setupChecklist({ ...none, mailAccounts: 1 }).find((i) => i.id === "mail")?.done, true);
});
