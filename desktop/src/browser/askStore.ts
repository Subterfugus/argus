/**
 * The Ask panel beside the built-in browser: one chat with Argus that knows which page is in front (chat.send
 * `fromBrowser`: core adds the page and thinks as a browser request does). Its own small state over the browser
 * window's client (state.ts), not the app's store: only this chat's messages, its approval cards, and whether the
 * panel is open (kept per PC with the chat it shows).
 *
 * A question sent while Argus is still answering waits in core's queue: it carries the tab it was asked from
 * (chat.send `browserTab`), so it stays about that page however long it waits, and it shows here as a waiting bubble
 * with that page's host (the app's store keeps the queue; state.ts hands it over).
 *
 * After a reconnect the chat is fetched again and laid over what the panel had (askSync.ts `reconcileAsk`): a reply
 * that finished while the link was down stops showing Stop. A chat is forgotten only when core says it no longer
 * exists, never because a request failed or took too long.
 *
 * Browser preview (no Tauri): ?ask=1 opens it with a made-up exchange (dev/browser-shots.mjs); ?askQueued=1 adds a
 * waiting question.
 */
import { useSyncExternalStore } from "react";
import type { ChatMessage, ConfirmRequest, EventMsg, QueuedMessage, SatelliteStatus, ToolCallView } from "@jarvis/protocol";
import { isTauri } from "@/lib/native";
import { TurnIds } from "@/lib/turnId";
import { ASK_KEEP, chatIsGone, hostOf, reconcileAsk, unconfirmed } from "./askSync";

export interface AskView {
  open: boolean;
  conversationId: string | null;
  messages: ChatMessage[];
  /** Assistant messages still being written. */
  streaming: string[];
  /** This chat's questions waiting behind the reply in progress (core's queue, from the app's store). */
  queued: QueuedMessage[];
  /** A waiting question's id → the host of the page it was asked about ("" for a blank tab). */
  about: Record<string, string>;
  confirms: ConfirmRequest[];
  sending: boolean;
  error: string | null;
  /** On a PC connected to a main PC: that PC's name. Argus browses there, so this window's panel doesn't send. */
  mainPc: string | null;
}

type Rpc = <T = unknown>(method: string, params: Record<string, unknown>, timeoutMs?: number) => Promise<T>;

const KEY = "jarvis.browser.ask";
const Q = new URLSearchParams(typeof location !== "undefined" ? location.search : "");

function saved(): { open: boolean; conversationId: string | null } {
  try {
    const v = JSON.parse(localStorage.getItem(KEY) ?? "{}") as { open?: unknown; conversationId?: unknown };
    return { open: v.open === true, conversationId: typeof v.conversationId === "string" ? v.conversationId : null };
  } catch {
    return { open: false, conversationId: null };
  }
}

function previewState(): AskView {
  const now = Date.now();
  const conv = "c_preview";
  return {
    open: Q.get("ask") === "1",
    conversationId: Q.get("askEmpty") === "1" ? null : conv,
    messages:
      Q.get("askEmpty") === "1"
        ? []
        : [
            { id: "u1", conversationId: conv, role: "user", text: "What's the cancellation policy here?", createdAt: now - 60_000, source: "desktop-text" },
            {
              id: "a1",
              conversationId: conv,
              role: "assistant",
              text: "Free cancellation up to **24 hours** before your booking. After that they charge a $20 fee per guest, and no-shows pay the full set menu.",
              createdAt: now - 55_000,
              toolCalls: [{ id: "t1", name: "chrome", label: "Reading the page", status: "done", args: {} }],
            },
            { id: "u2", conversationId: conv, role: "user", text: "Book a table for two at 7 on Friday, name Sam", createdAt: now - 20_000, source: "desktop-text" },
            {
              id: "a2",
              conversationId: conv,
              role: "assistant",
              text: Q.get("askWorking") === "1" ? "" : "I've filled in Friday at 7:00 for two under Sam. It's waiting on your OK to book.",
              createdAt: now - 18_000,
              toolCalls: [{ id: "t2", name: "browser_task", label: "Working in the browser: book a table for two at 7 on Friday", status: Q.get("askWorking") === "1" ? "running" : "pending-confirmation", args: {} }],
            },
          ],
    streaming: Q.get("askWorking") === "1" ? ["a2"] : [],
    queued: Q.get("askQueued") === "1" ? [{ id: "q1", conversationId: conv, text: "Is there a cheaper option on Saturday?", createdAt: now - 5_000, source: "desktop-text" }] : [],
    about: Q.get("askQueued") === "1" ? { q1: "opentable.com" } : {},
    confirms:
      Q.get("askConfirm") === "1"
        ? [{ confirmId: "k1", conversationId: conv, toolName: "browser", title: "Click “Book a table” on bistro-example.com?", detail: "It looks like it pays for, orders or books something.", risk: "dangerous", expiresAt: now + 110_000 }]
        : [],
    sending: false,
    error: null,
    mainPc: Q.get("askMain"),
  };
}

let state: AskView = isTauri ? { ...saved(), messages: [], streaming: [], queued: [], about: {}, confirms: [], sending: false, error: null, mainPc: null } : previewState();
const listeners = new Set<() => void>();
/** Every chat's waiting messages and cards, as the app's store has them (state.ts keeps these current). */
let allQueued: Record<string, QueuedMessage[]> = {};
let allConfirms: ConfirmRequest[] | null = null;
function set(patch: Partial<AskView>) {
  state = { ...state, ...patch };
  if (isTauri && ("conversationId" in patch || "queued" in patch)) {
    // The panel shows only its own chat's waiting questions and cards (taken again when the chat changes).
    const id = state.conversationId;
    state = { ...state, queued: id ? (allQueued[id] ?? []) : [] };
    if ("conversationId" in patch && allConfirms) state = { ...state, confirms: allConfirms.filter((c) => c.conversationId === id) };
  }
  if ("open" in patch || "conversationId" in patch) {
    try {
      localStorage.setItem(KEY, JSON.stringify({ open: state.open, conversationId: state.conversationId }));
    } catch {}
  }
  for (const l of listeners) l();
}

export function useAsk(): AskView {
  return useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    () => state,
  );
}

let rpc: Rpc | null = null;
const turnIds = new TurnIds();
/** The text of a new chat's first message, until core's message.created says which chat it started. */
let awaitingNew: string | null = null;
/** The chat whose messages are loaded (or loading) over this connection; null = fetch it again. */
let loaded: string | null = null;
/** Messages an event has come for since the last (re)connect: those are being written now, whatever came before. */
const fresh = new Set<string>();
/** Failed loads in a row on this connection (a timeout, a dropped link): tried again a few times, then given up on. */
let tries = 0;
let retry: ReturnType<typeof setTimeout> | null = null;
const RETRY_MS = [2000, 5000, 10_000];

/**
 * state.ts hands over its client once it connects (and again after a reconnect), with the cards still waiting. Events
 * may have been missed while the link was down (a reply's message.done among them), so the chat is fetched again,
 * whether the panel is open or not: a reply that finished meanwhile must not keep showing Stop when it's next opened.
 */
export function askConnected(r: Rpc, pending: ConfirmRequest[] = []): void {
  rpc = r;
  loaded = null;
  fresh.clear();
  tries = 0;
  if (retry) clearTimeout(retry);
  retry = null;
  if (!allConfirms) set({ confirms: pending.filter((c) => c.conversationId === state.conversationId) });
  if (state.conversationId) void load(state.conversationId);
  // Is this a PC connected to a main PC? (Changes arrive as satellite.status events.)
  void r<SatelliteStatus>("satellite.status", {}).then(setRole, () => {});
}

/** The app's store changed its waiting messages (chat.queue events, and the whole queue again after a reconnect). */
export function askQueued(all: Record<string, QueuedMessage[]>): void {
  if (!isTauri || all === allQueued) return; // the preview keeps its made-up state
  allQueued = all;
  set({ queued: [] });
}

/** The app's store changed its cards (confirm events, and after a reconnect the ones still waiting, from the welcome). */
export function askConfirms(all: ConfirmRequest[]): void {
  if (!isTauri || all === allConfirms) return;
  allConfirms = all;
  set({ confirms: all.filter((c) => c.conversationId === state.conversationId) });
}

const setRole = (s: SatelliteStatus) => set({ mainPc: s.mode === "satellite" ? s.mainName || "your main PC" : null });

async function load(id: string): Promise<void> {
  const r = rpc;
  if (!r || loaded === id) return;
  loaded = id;
  try {
    const res = await r<{ messages: ChatMessage[] }>("conversations.get", { id });
    if (state.conversationId !== id || rpc !== r) return;
    tries = 0;
    set(reconcileAsk(res.messages, state.messages, state.streaming, fresh, ASK_KEEP));
  } catch (e) {
    if (state.conversationId !== id || rpc !== r) return;
    loaded = null;
    if (chatIsGone(e)) {
      // Core says the chat no longer exists (deleted elsewhere): start a new one.
      set({ conversationId: null, messages: [], streaming: [] });
      return;
    }
    // Argus didn't answer in time, or the link dropped: the chat is still there, so keep it and try again a few times
    // (a reconnect tries again anyway). After the last try, only what events show is still being written keeps Stop.
    if (tries < RETRY_MS.length) {
      const wait = RETRY_MS[tries++]!;
      if (retry) clearTimeout(retry);
      retry = setTimeout(() => {
        retry = null;
        if (rpc === r && state.conversationId === id) void load(id);
      }, wait);
    } else {
      set({ streaming: unconfirmed(state.streaming, fresh) });
    }
  }
}

export function setAskOpen(open: boolean): void {
  set({ open });
  if (open && state.conversationId && loaded !== state.conversationId) void load(state.conversationId);
}

export function newAsk(): void {
  loaded = null;
  // A retry still waiting for the old chat has nothing left to do.
  tries = 0;
  if (retry) clearTimeout(retry);
  retry = null;
  set({ conversationId: null, messages: [], streaming: [], about: {}, confirms: [], error: null });
}

/**
 * Send a question from the panel. `page`: the tab in front as it is sent (its id, "b3", and address). Core keeps the
 * question tied to that tab, so one that waits behind a reply is still about that page when it runs, even after the
 * owner has moved to another tab.
 */
export async function sendAsk(text: string, page?: { id: string; url: string } | null): Promise<boolean> {
  const t = text.trim();
  if (!t || state.sending) return false;
  if (state.mainPc) {
    set({ error: `Argus browses on ${state.mainPc}. Open the browser there.` });
    return false;
  }
  if (!isTauri) {
    const id = `u${Date.now()}`;
    set({ messages: [...state.messages, { id, conversationId: state.conversationId ?? "c_preview", role: "user", text: t, createdAt: Date.now(), source: "desktop-text" }] });
    return true;
  }
  if (!rpc) {
    set({ error: "Not connected to Argus yet." });
    return false;
  }
  set({ sending: true, error: null });
  if (!state.conversationId) awaitingNew = t;
  try {
    const tab = page && /^b\d+$/.test(page.id) ? { id: page.id, url: page.url } : null;
    const r = await rpc<{ conversationId: string; userMessageId?: string; queued?: boolean }>("chat.send", {
      ...(state.conversationId ? { conversationId: state.conversationId } : {}),
      text: t,
      source: "desktop-text",
      clientTurnId: turnIds.next(`${state.conversationId ?? ""}\n${t}`),
      fromBrowser: true,
      ...(tab ? { browserTab: tab } : {}),
    });
    turnIds.done();
    if (state.conversationId !== r.conversationId) {
      loaded = r.conversationId;
      set({ conversationId: r.conversationId });
    }
    // Waiting behind a reply: the bubble says which page it's about (the owner may have moved on by the time it runs).
    if (r.queued && r.userMessageId && tab) set({ about: { ...state.about, [r.userMessageId]: hostOf(tab.url) } });
    return true;
  } catch (e) {
    set({ error: e instanceof Error ? e.message : String(e) });
    return false;
  } finally {
    awaitingNew = null;
    set({ sending: false });
  }
}

export function stopAsk(): void {
  if (state.conversationId) void rpc?.("chat.cancel", { conversationId: state.conversationId }).catch(() => {});
}

export async function answerAsk(confirmId: string, approved: boolean): Promise<void> {
  if (!isTauri) {
    set({ confirms: state.confirms.filter((c) => c.confirmId !== confirmId) });
    return;
  }
  try {
    await rpc?.("confirm.respond", { confirmId, approved });
  } catch (e) {
    set({ error: e instanceof Error ? e.message : String(e) });
  }
}

const upsert = (list: ChatMessage[], m: ChatMessage): ChatMessage[] => {
  const i = list.findIndex((x) => x.id === m.id);
  if (i < 0) return [...list, m].sort((a, b) => a.createdAt - b.createdAt);
  const next = list.slice();
  next[i] = { ...list[i], ...m };
  return next;
};
const upsertCall = (calls: ToolCallView[] | undefined, c: ToolCallView): ToolCallView[] => {
  const list = calls ?? [];
  const i = list.findIndex((x) => x.id === c.id);
  if (i < 0) return [...list, c];
  const next = list.slice();
  next[i] = c;
  return next;
};

/** Every core event reaches here; only this chat's are kept. */
export function askEvent(e: EventMsg): void {
  switch (e.ev) {
    case "message.created": {
      const m = e.data;
      if (!state.conversationId && awaitingNew !== null && m.role === "user" && m.text.trim() === awaitingNew) {
        loaded = m.conversationId;
        set({ conversationId: m.conversationId });
      }
      if (m.conversationId !== state.conversationId) return;
      fresh.add(m.id);
      set({ messages: upsert(state.messages, m), streaming: m.role === "assistant" ? [...new Set([...state.streaming, m.id])] : state.streaming });
      return;
    }
    case "message.delta": {
      const { conversationId, messageId, delta } = e.data;
      if (conversationId !== state.conversationId) return;
      fresh.add(messageId);
      const old = state.messages.find((m) => m.id === messageId);
      const next: ChatMessage = old ? { ...old, text: old.text + delta } : { id: messageId, conversationId, role: "assistant", text: delta, createdAt: Date.now() };
      set({ messages: upsert(state.messages, next), streaming: state.streaming.includes(messageId) ? state.streaming : [...state.streaming, messageId] });
      return;
    }
    case "message.done":
    case "message.updated": {
      const m = e.data;
      if (m.conversationId !== state.conversationId) return;
      set({ messages: upsert(state.messages, m), streaming: e.ev === "message.done" ? state.streaming.filter((x) => x !== m.id) : state.streaming });
      return;
    }
    case "tool.update": {
      const { conversationId, messageId, call } = e.data;
      if (conversationId !== state.conversationId) return;
      fresh.add(messageId);
      const old = state.messages.find((m) => m.id === messageId) ?? { id: messageId, conversationId, role: "assistant" as const, text: "", createdAt: Date.now() };
      set({ messages: upsert(state.messages, { ...old, toolCalls: upsertCall(old.toolCalls, call) }) });
      return;
    }
    case "messages.removed": {
      if (e.data.conversationId !== state.conversationId) return;
      const gone = new Set(e.data.messageIds);
      set({ messages: state.messages.filter((m) => !gone.has(m.id)), streaming: state.streaming.filter((x) => !gone.has(x)) });
      return;
    }
    case "confirm.request":
      if (e.data.conversationId !== state.conversationId) return;
      set({ confirms: [...state.confirms.filter((c) => c.confirmId !== e.data.confirmId), e.data] });
      return;
    case "satellite.status":
      setRole(e.data);
      return;
    case "confirm.resolved":
      if (state.confirms.some((c) => c.confirmId === e.data.confirmId)) set({ confirms: state.confirms.filter((c) => c.confirmId !== e.data.confirmId) });
      return;
    default:
      return;
  }
}
