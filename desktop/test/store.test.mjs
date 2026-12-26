import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test, beforeEach, afterEach } from "node:test";
import { setImmediate as flush } from "node:timers/promises";
import { ChatEngine } from "../../core/src/chat.ts";
import { Db } from "../../core/src/db.ts";

// Resolve the desktop's two Vite conventions while exercising the real Zustand store under Node.
registerHooks({
  resolve(specifier, context, next) {
    if (specifier === "@jarvis/protocol") return next(new URL("../../protocol/src/index.ts", import.meta.url).href, context);
    if (context.parentURL?.includes("/desktop/src/") && /^\.\/\w+$/.test(specifier)) return next(specifier + ".ts", context);
    return next(specifier, context);
  },
});
globalThis.window = new EventTarget();
for (const name of ["sessionStorage", "localStorage"]) {
  const items = new Map();
  Object.defineProperty(globalThis, name, { value: {
    getItem: (k) => items.get(k) ?? null,
    setItem: (k, v) => items.set(k, v),
    removeItem: (k) => items.delete(k),
  } });
}
const { CoreClient } = await import("../src/lib/client.ts");
const {
  useJarvis, startJarvis, setDraft, setDraftText, getDraft, loadConversation, completeConversation, watchConversation,
  loadMoreConversations, patchSettings, dismissToast, NEW_CHAT_DRAFT,
} = await import("../src/lib/store.ts");
const { sendDraft } = await import("../src/lib/sendDraft.ts");
const state = useJarvis.getState;
const defaults = { persona: { name: "Argus", userName: "Owner" }, model: "jarvis" };
const satellite = (mainId) => ({ mode: "satellite", state: "connected", mainName: "PC", mainId });
const welcome = (id) => handlers.onWelcome({ settings: defaults, satellite: satellite(id) });
const emit = (ev, data) => handlers.onEvent({ t: "ev", ev, data });
const summary = (id, updatedAt = 1) => ({ id, title: id, updatedAt });
const message = (id, createdAt, role = "user") => ({ id, createdAt, role, text: id, conversationId: "chat" });
let handlers;
let rpc;
const connect = CoreClient.prototype.start;
CoreClient.prototype.start = function () { handlers = this.handlers; };
CoreClient.prototype.rpc = async (method, params) => rpc(method, params);
startJarvis();
handlers.onState("connected");
let n = 0;
beforeEach(async () => {
  rpc = () => [];
  welcome("test-" + ++n);
  await flush();
});
afterEach(() => {
  for (const t of state().toasts) dismissToast(t.id);
});

test("desktop streaming merges adjacent fragments and flushes before other events, snapshots and disconnects", async (t) => {
  const original = globalThis.WebSocket;
  let socket;
  globalThis.WebSocket = class {
    constructor() { socket = this; }
    close() {}
  };
  const seen = [];
  const client = new CoreClient("dashboard", { onState() {}, onEvent: e => seen.push(e.data.delta ?? e.ev) });
  t.after(() => { client.stop(); globalThis.WebSocket = original; });
  connect.call(client);
  await flush();
  const send = msg => socket.onmessage({ data: JSON.stringify(msg) });
  const delta = (messageId, delta) => send({ t: "ev", ev: "message.delta", data: { conversationId: "chat", messageId, delta } });
  delta("a", "first");
  delta("a", " part");
  assert.deepEqual(seen, []);
  delta("b", "other");
  assert.deepEqual(seen, ["first part"]);
  send({ t: "ev", ev: "tool.update", data: {} });
  assert.deepEqual(seen, ["first part", "other", "tool.update"]);
  delta("b", "next");
  send({ t: "rpc.result", id: "snapshot", ok: true });
  assert.equal(seen.at(-1), "next");
  delta("b", "last");
  client.stop();
  delta("b", "stale");
  assert.deepEqual(seen, ["first part", "other", "tool.update", "next", "last"]);
});

function file(key, upload = Promise.resolve({ name: "note.txt", mime: "text/plain", dataBase64: "aGVsbG8=" })) {
  return { key, name: "note.txt", upload };
}

test("an attachment send survives composer remounts, a delayed acknowledgement and a retry with one provider call", async (t) => {
  const db = new Db(":memory:");
  t.after(() => db.close());
  const stub = (o = {}) => new Proxy(o, { get: (obj, key) => key in obj ? obj[key] : () => undefined });
  const turns = [];
  const settings = { ...defaults, provider: "local", autonomy: "confirm-risky", voice: { speakReplies: false } };
  const chat = new ChatEngine(stub({
    db, log: stub(), hub: stub(), settings: { get: () => settings },
    providers: { local: stub({ id: "local", runTurn: async (input) => { turns.push(input); return { text: "ok" }; } }) },
    defaultModel: () => settings.model, voice: () => null, devices: () => [],
    memory: stub({ pinned: () => [], search: async () => [] }), extractor: stub(),
    registry: stub({ specs: () => [] }), fastComplete: async () => "Title",
  }));
  const ack = Promise.withResolvers();
  const accepted = Promise.withResolvers();
  const requests = [];
  rpc = async (method, params) => {
    assert.equal(method, "chat.send");
    requests.push(params);
    const result = await chat.submit(params, null);
    accepted.resolve(result);
    return requests.length === 1 ? ack.promise : result;
  };
  const upload = Promise.withResolvers();
  const id = chat.newConversation("local", "jarvis", "Attachment");
  setDraft(id, (d) => ({ ...d, text: "Read this", files: [file("one", upload.promise)] }));
  const unwatch = watchConversation(id);
  const first = sendDraft(id, id);
  unwatch();
  const back = watchConversation(id);
  t.after(back);
  // A different composer instance sees exactly the same lock while files are read and while waiting for core.
  assert.equal(getDraft(id).delivery.pending, true);
  await sendDraft(id, id);
  assert.equal(requests.length, 0);
  upload.resolve(await file("one").upload);
  const original = await accepted.promise;
  await sendDraft(id, id);
  assert.equal(requests.length, 1);
  ack.reject(new Error("lost acknowledgement"));
  await first;
  assert.equal(getDraft(id).delivery.pending, false);
  assert.equal(getDraft(id).files.length, 1);
  const receipt = await sendDraft(id, id);
  assert.deepEqual(receipt, original);
  assert.deepEqual(requests[1], requests[0]);
  assert.equal(getDraft(id).text, "");
  await chat.replyDone(receipt.conversationId, receipt.assistantMessageId);
  const messages = chat.get(receipt.conversationId).messages;
  assert.equal(messages.filter((m) => m.role === "user").length, 1);
  assert.equal(messages[0].attachments[0].name, "note.txt");
  assert.equal(turns.length, 1);
});

test("Home retries its original target when the view remounts without a conversation", async () => {
  const requests = [];
  rpc = (_, p) => {
    requests.push(p);
    if (requests.length === 1) throw Error("timeout");
    return { conversationId: "existing" };
  };
  setDraftText("home", "again");
  await sendDraft("home", "existing");
  await sendDraft("home");
  assert.equal(requests.length, 2);
  assert.deepEqual(requests[1], requests[0]);
});

test("changed requests and deliberate repeats use fresh IDs, and late success preserves new edits", async () => {
  const sent = [];
  const ack = Promise.withResolvers();
  rpc = (_, p) => {
    sent.push(p);
    if (sent.length < 4) throw Error("timeout");
    return ack.promise;
  };
  setDraftText(NEW_CHAT_DRAFT, "one");
  await sendDraft(NEW_CHAT_DRAFT);
  setDraftText(NEW_CHAT_DRAFT, "two");
  await sendDraft(NEW_CHAT_DRAFT);
  useJarvis.setState({ newChatModel: { provider: "local", model: "jarvis" } });
  await sendDraft(NEW_CHAT_DRAFT);
  setDraft(NEW_CHAT_DRAFT, (d) => ({ ...d, files: [file("one")] }));
  const first = sendDraft(NEW_CHAT_DRAFT);
  setDraftText(NEW_CHAT_DRAFT, "next");
  setDraft(NEW_CHAT_DRAFT, (d) => ({ ...d, files: [...d.files, file("two")] }));
  ack.resolve({ conversationId: "created" });
  await first;
  assert.equal(getDraft("created").text, "next");
  assert.deepEqual(getDraft("created").files.map((f) => f.key), ["two"]);
  assert.equal(new Set(sent.map((p) => p.clientTurnId)).size, 4);
  for (let i = 0; i < 2; i++) {
    setDraftText("chat", "repeat");
    await sendDraft("chat", "chat");
  }
  assert.notEqual(sent[4].clientTurnId, sent[5].clientTurnId);
});

test("same-name PC switch clears chats, selection, pending uploads and stale RPCs on the local socket", async () => {
  const old = Promise.withResolvers();
  const fileReady = Promise.withResolvers();
  const calls = [];
  rpc = (method, p) => {
    calls.push(method);
    if (method === "conversations.list") return old.promise;
    if (method === "conversations.get") return old.promise.then(() => ({ conversation: summary(p.id), messages: [message("old", 1)] }));
    return [];
  };
  welcome("A");
  useJarvis.setState({ conversations: [summary("chat")], conversationsMore: true, conversationsCursor: 1 });
  emit("message.created", message("old", 1, "assistant"));
  emit("chat.queue", { conversationId: "chat", items: [{ id: "pending" }] });
  setDraft("chat", (d) => ({ ...d, files: [file("A", fileReady.promise)] }));
  sessionStorage.setItem("jarvis.chat.selected", "chat");
  const stop = watchConversation("chat");
  const pending = [loadMoreConversations(), loadConversation("chat"), sendDraft("chat", "chat")];
  rpc = (method) => { calls.push(method); return []; };
  emit("satellite.status", satellite("B"));
  stop();
  fileReady.resolve(await file("A").upload);
  old.resolve([summary("old")]);
  await Promise.all(pending);
  await flush();
  assert.equal(sessionStorage.getItem("jarvis.chat.selected"), null);
  assert.equal(state().conversationsCursor, null);
  assert.equal(state().conversationsMore, false);
  assert.equal(state().liveConversationId, null);
  assert.deepEqual(state().conversations, []);
  for (const k of ["messages", "streaming", "queued", "drafts", "historyLoaded"]) assert.deepEqual(state()[k], {});
  assert.equal(calls.filter((x) => x === "conversations.get").length, 1);
  assert.ok(!calls.includes("chat.send"));
});

test("a short first page and deletion of the last chat while offline are authoritative on the same PC", async () => {
  const pc = state().satellite.mainId;
  const page = Array.from({ length: 100 }, (_, i) => summary(String(i), 200 - i));
  rpc = (method, p) => method === "conversations.list" ? p.pinnedOnly ? [] : p.before ? [summary("old")] : page : [];
  welcome(pc);
  await flush();
  assert.equal(state().conversationsMore, true);
  await loadMoreConversations();
  assert.equal(state().conversations.length, 101);
  let first = [summary("chat", 300)];
  rpc = (method, p) => {
    if (method === "conversations.get") throw Error("Conversation not found.");
    if (method === "conversations.list") return p.pinnedOnly ? [summary("old")] : first;
    return [];
  };
  welcome(pc);
  await flush();
  assert.deepEqual(state().conversations, first);
  emit("message.created", message("old", 1));
  first = [];
  welcome(pc);
  await flush();
  assert.deepEqual(state().conversations, []);
  assert.equal(state().conversationsCursor, null);
  assert.deepEqual(state().messages, {});
  assert.equal(state().liveConversationId, null);
});

test("a phone event before opening a chat does not mark it loaded, and edits and completions during fetch win by ID", async () => {
  const history = Promise.withResolvers();
  rpc = () => history.promise;
  emit("message.created", message("phone", 3));
  assert.ok(!state().historyLoaded.chat);
  const loading = loadConversation("chat");
  assert.equal(loadConversation("chat"), loading);
  emit("message.updated", { ...message("phone", 3), text: "edited" });
  emit("messages.removed", { conversationId: "chat", messageIds: ["removed"] });
  emit("message.created", message("answer", 4, "assistant"));
  emit("message.done", { ...message("answer", 4, "assistant"), text: "complete" });
  emit("message.created", message("new", 5));
  history.resolve({ conversation: summary("chat"), messages: [
    message("old", 1), message("removed", 2), message("phone", 3), message("answer", 4, "assistant"),
  ] });
  await loading;
  assert.equal(state().historyLoaded.chat, true);
  assert.deepEqual(state().messages.chat.map((m) => m.text), ["old", "edited", "complete", "new"]);
  assert.deepEqual(state().streaming, {});
});

const change = (persona) => patchSettings({ persona }, { onError() {} });
for (const order of [[0, 1], [1, 0]]) {
  test(`failed overlapping settings saves roll back to confirmed state (order ${order})`, async () => {
    const calls = [Promise.withResolvers(), Promise.withResolvers()];
    let i = 0;
    rpc = () => calls[i++].promise;
    const saves = [change({ name: "Foo" }), change({ name: "Bar" })];
    assert.equal(state().settings.persona.name, "Bar");
    for (const j of order) {
      calls[j].reject(Error("refused"));
      await saves[j];
      if (j === order[0]) assert.equal(state().settings.persona.name, j === 0 ? "Bar" : "Foo");
    }
    assert.deepEqual(state().settings, defaults);
  });
}

test("broadcasts rebase two different pending settings and a successful save supersedes older edits", async () => {
  const a = Promise.withResolvers(), b = Promise.withResolvers();
  rpc = (_, { patch }) => patch.persona.name ? a.promise : b.promise;
  const first = change({ name: "Foo" });
  const second = change({ userName: "Sam" });
  emit("settings.updated", { ...defaults, persona: { name: "Server", userName: "Pat" } });
  assert.deepEqual(state().settings.persona, { name: "Foo", userName: "Sam" });
  a.reject(Error("refused"));
  await first;
  assert.deepEqual(state().settings.persona, { name: "Server", userName: "Sam" });
  b.reject(Error("refused"));
  await second;
  assert.deepEqual(state().settings.persona, { name: "Server", userName: "Pat" });
  const slow = Promise.withResolvers();
  rpc = (_, { patch }) => patch.persona.name === "Old" ? slow.promise : { ...defaults, persona: patch.persona };
  const older = change({ name: "Old" });
  await change({ name: "Saved" });
  assert.equal(state().settings.persona.name, "Saved");
  slow.resolve({ ...defaults, persona: { name: "Old" } });
  await older;
  assert.equal(state().settings.persona.name, "Saved");
});

test("out-of-order successful saves keep independent fields and intervening server changes", async () => {
  const slow = Promise.withResolvers();
  rpc = (_, { patch }) => patch.persona.name ? slow.promise : { ...defaults, persona: { name: "Argus", userName: "Sam" } };
  const first = change({ name: " Custom " });
  await change({ userName: "Sam" });
  assert.deepEqual(state().settings.persona, { name: " Custom ", userName: "Sam" });
  emit("settings.updated", { model: "other", persona: { name: "Argus", userName: "Sam" } });
  slow.resolve({ ...defaults, persona: { name: "Custom", userName: "Owner" } });
  await first;
  assert.deepEqual(state().settings, { model: "other", persona: { name: "Custom", userName: "Sam" } });
});

test("Guide search opens a matching heading before incidental mentions in a long chapter", async () => {
  const { searchGuide } = await import("../src/lib/guide.ts");
  const chapters = [
    { title: "Changes", summary: "", markdown: "## Opening tabs\nNever do that.\n".repeat(8) },
    { title: "Research", summary: "", markdown: "## Open sites\nNever visit blocked sites.\n## The never-open list\nAdd a site." },
  ];
  const results = searchGuide({ chapters }, "never open");
  assert.equal(results[0].chapter.title, "Research");
  assert.equal(results[0].headings[0], "The never-open list");
  assert.equal(results.length, 2);
});

test("long chats show recent replies while the prefix loads and preserve intervening edits and deletions", async () => {
  const first = message("1", 1), second = message("2", 2), third = message("3", 3);
  const chat = { ...summary("chat"), messageCount: 500 };
  useJarvis.setState({ conversations: [chat] });
  const older = Promise.withResolvers();
  rpc = async (method, params) => {
    assert.equal(method, "conversations.get");
    if (!params.beforeId) return { conversation: chat, messages: [second, third], more: true };
    assert.equal(params.beforeId, second.id);
    return older.promise;
  };
  await loadConversation("chat");
  assert.deepEqual(state().messages.chat, [second, third]);
  assert.equal(state().historyLoaded.chat, second.id);
  const loaded = loadConversation("chat", false, "page");
  emit("message.updated", { ...second, text: "edited" });
  emit("messages.removed", { conversationId: "chat", messageIds: ["3"] });
  older.resolve({ conversation: chat, messages: [first] });
  await loaded;
  assert.deepEqual(state().messages.chat.map(m => m.text), ["1", "edited"]);
  assert.ok(state().historyLoaded.chat);
});

test("copy includes the entire prefix without mounting it, while jumping to a hit loads it", async () => {
  const chat = { ...summary("chat"), messageCount: 300 };
  const rows = Array.from({ length: 300 }, (_, i) => message(String(i), i));
  useJarvis.setState({ conversations: [chat] });
  rpc = async (_, params) => {
    if (!params.beforeId) {
      assert.equal(params.limit, 40);
      return { conversation: chat, messages: rows.slice(-40), more: true };
    }
    assert.equal(params.beforeId, "260");
    assert.equal(params.limit, undefined);
    return { conversation: chat, messages: rows.slice(0, -40) };
  };
  await loadConversation("chat");
  assert.deepEqual(await completeConversation("chat", "copy"), rows);
  assert.equal(state().messages.chat.length, 40);
  assert.deepEqual(await completeConversation("chat", "jump"), rows);
  assert.equal(state().messages.chat.length, 300);
  assert.equal(state().historyLoaded.chat, true);
});
