import { test } from "node:test";
import assert from "node:assert/strict";
import { AGENT_TURN, asksForScreenOrBrowser } from "../src/agent-intent.ts";
import { ChatEngine, type ChatDeps } from "../src/chat.ts";
import { Db } from "../src/db.ts";
import type { TurnInput, TurnOutput } from "../src/providers/types.ts";

test("browser and screen requests are recognised", () => {
  for (const t of [
    "what am I looking at in Chrome?",
    "summarize this page",
    "compare the prices in my open tabs",
    "close the YouTube tab",
    "click Save in the dialog",
    "take a screenshot and tell me what's wrong",
    "use my computer to rename those files in Explorer",
    "open notepad and write a shopping list",
    "log in to my bank and check the balance",
    "what's on my screen",
    "summarize the page I'm on",
    "fill out this form for me",
    "drive my PC and tidy the desktop",
    "rename those files in Explorer by date",
    "change the mouse speed in Control Panel",
    "open my Argus's Chrome",
    "log me in to GitHub",
    "sign me into Amazon with my work account",
    "log into Netflix",
    "use Proton Pass for the Safeway site",
  ])
    assert.ok(asksForScreenOrBrowser(t), t);
  for (const t of ["what's the weather tomorrow", "set a timer for 5 minutes", "remind me to call mum", "send me the guitar tabs for Wonderwall", "how much screen time did I have", "turn on the fan", ""])
    assert.ok(!asksForScreenOrBrowser(t), t);
});

function stub<T = never>(o: object): T {
  return new Proxy(o, { get: (t, k) => (k in t ? (t as Record<PropertyKey, unknown>)[k] : () => undefined) }) as T;
}

function chatWith(agentTurn: ChatDeps["agentTurn"]) {
  const db = new Db(":memory:");
  const settings = { provider: "claude", model: "claude-haiku-5-5", autonomy: "confirm-risky", claudeEffort: "medium", voice: { speakReplies: false }, persona: { name: "Argus", preset: "butler", userName: "", honorific: "" } };
  const ran: string[] = [];
  const closed: string[] = [];
  const provider = (id: string) =>
    stub({
      id,
      modelName: (m: string) => `${id}/${m}`,
      closeSession: (cid: string) => closed.push(`${id}:${cid}`),
      runTurn: async (input: TurnInput, h: { onDelta(d: string): void }): Promise<TurnOutput> => {
        ran.push(`${input.model}@${input.effort ?? "-"}`);
        h.onDelta("ok");
        return { text: "ok" };
      },
    });
  const done: any[] = [];
  const d = stub<ChatDeps>({
    db,
    log: stub({}),
    hub: stub({ emit: (ev: string, data: unknown) => ev === "message.done" && done.push(data) }),
    settings: stub({ get: () => settings as never }),
    providers: { claude: provider("claude"), codex: provider("codex"), local: provider("local") } as never,
    defaultModel: () => "claude-haiku-5-5",
    voice: () => null,
    devices: () => [],
    memory: stub({ pinned: () => [], search: async () => [] }),
    extractor: stub({}),
    registry: stub({ specs: () => [] }),
    fastComplete: async () => "Title",
    agentTurn,
  });
  return { db, ran, closed, done, chat: new ChatEngine(d) };
}

async function until(cond: () => boolean) {
  for (let i = 0; i < 200 && !cond(); i++) await new Promise((r) => setTimeout(r, 5));
  assert.ok(cond());
}

test("a browser request thinks with Opus 5.5 high for that turn; the chat keeps its model", async () => {
  const e = chatWith(async (text) => (asksForScreenOrBrowser(text) ? AGENT_TURN : null));
  const r = e.chat.send({ text: "summarize this page in Chrome" }, null);
  await until(() => e.done.length === 1);
  assert.deepEqual(e.ran, ["claude-opus-5-5@high"]);
  const row = e.db.get<{ provider: string; model: string }>("SELECT provider, model FROM conversations WHERE id = ?", r.conversationId)!;
  assert.deepEqual([row.provider, row.model], ["claude", "claude-haiku-5-5"]);
  assert.ok(e.closed.includes(`claude:${r.conversationId}`), "the Opus session is closed after the turn");

  e.chat.send({ conversationId: r.conversationId, text: "thanks, and what's the weather?" }, null);
  await until(() => e.done.length === 2);
  assert.deepEqual(e.ran, ["claude-opus-5-5@high", "claude-haiku-5-5@medium"], "the next ordinary turn is back on the chat's model");
});
