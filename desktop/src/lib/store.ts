import { create } from "zustand";
import type {
  FactCheckState,
  ReadAloudState,
  CallInfo,
  ChatMessage,
  ConfirmRequest,
  ConversationSummary,
  DeepPartial,
  EventMsg,
  PairedDevice,
  SatelliteStatus,
  ProviderInfo,
  QueuedMessage,
  RpcMethods,
  Settings,
  SetupStatus,
  SystemStats,
  TimerInfo,
  ToolCallView,
  UserList,
  VoiceState,
  WelcomeMsg,
} from "@jarvis/protocol";
import { CoreClient, type ConnState } from "./client";
import type { ModelChoice } from "./models";
import type { PendingFile } from "./attachments";
import { PREVIEW_CORE_FAILED, currentWindowKind, native, onNative, type AudioStatus, type CoreStatus } from "./native";

/**
 * High-frequency values (levels) live outside React state: the orb reads them every frame
 * without causing re-renders.
 */
export const levels = { voice: 0, mic: 0, out: 0, voiceAt: 0, nativeAt: 0 };

export interface Draft {
  text: string;
  /** Changes on every text change (setDraftText), so a send can tell whether the text changed while it was in flight. */
  rev: number;
  files: PendingFile[];
}
export const NEW_CHAT_DRAFT = "new";
const EMPTY_DRAFT: Draft = { text: "", rev: 0, files: [] };

/** Unsent text (not files) is kept in localStorage too, so closing the dashboard window doesn't lose it. */
const DRAFTS_KEY = "jarvis.drafts";
function loadDrafts(): Record<string, Draft> {
  try {
    const raw = JSON.parse(localStorage.getItem(DRAFTS_KEY) ?? "{}") as Record<string, unknown>;
    const out: Record<string, Draft> = {};
    for (const [k, v] of Object.entries(raw)) if (typeof v === "string" && v) out[k] = { text: v, rev: 0, files: [] };
    return out;
  } catch {
    return {};
  }
}
function saveDrafts(drafts: Record<string, Draft>) {
  const out: Record<string, string> = {};
  for (const [k, d] of Object.entries(drafts).slice(-50)) if (d.text.trim()) out[k] = d.text.slice(0, 20_000);
  try {
    if (Object.keys(out).length) localStorage.setItem(DRAFTS_KEY, JSON.stringify(out));
    else localStorage.removeItem(DRAFTS_KEY);
  } catch {
    /* storage full or blocked: drafts live for this window only */
  }
}

export function getDraft(key: string): Draft {
  return get().drafts[key] ?? EMPTY_DRAFT;
}
let draftRev = 0;
export function setDraftText(key: string, text: string) {
  setDraft(key, (d) => ({ ...d, text, rev: ++draftRev }));
}
export function setDraft(key: string, fn: (d: Draft) => Draft) {
  set((s) => {
    const next = fn(s.drafts[key] ?? EMPTY_DRAFT);
    const { [key]: _, ...rest } = s.drafts;
    return { drafts: !next.text && !next.files.length ? rest : { ...rest, [key]: next } };
  });
}

export interface Toast {
  id: string;
  title: string;
  body?: string;
  level: "info" | "success" | "warning" | "error";
  /** One button, e.g. Undo. The toast closes when it's pressed. */
  action?: { label: string; run: () => void };
  /** A notice's buttons (notify `actions`: Done, Drop, Do it…), shown after `action`. Each closes the toast. */
  actions?: { label: string; run: () => void }[];
  /** The user closed it themselves (its ✕), not the clock: a reminder's toast tells core it was seen. */
  onClose?: () => void;
}

interface JarvisState {
  conn: ConnState;
  connDetail?: string;
  /** When the connection to core was last lost (or the app started without one); null while connected. */
  connLostAt: number | null;
  core: CoreStatus | null;
  audio: AudioStatus | null;
  coreVersion?: string;
  desktopName?: string;

  settings: Settings | null;
  voiceState: VoiceState;
  transcript: { text: string; final: boolean } | null;
  pttDown: boolean;
  /** Always-on listening (1.14): this PC's voice hears every utterance without the wake word. */
  alwaysOn: boolean;

  conversations: ConversationSummary[];
  conversationsLoaded: boolean;
  /** Paging: updatedAt of the oldest chat conversations.list has returned (the next page is older). */
  conversationsCursor: number | null;
  /** More (older) chats exist beyond the loaded pages. */
  conversationsMore: boolean;
  messages: Record<string, ChatMessage[]>;
  /** messageIds currently streaming */
  streaming: Record<string, true>;
  /** Most recent conversation with activity from any desktop source (overlay follows it). */
  liveConversationId: string | null;
  /** Per conversation: messages waiting for the reply in progress (core's queue, chat.queue). */
  queued: Record<string, QueuedMessage[]>;
  /** A model picked for the next NEW chat in Chats (sent with its first message; null = the default). */
  newChatModel: ModelChoice | null;
  /** Unsent text and files in Chats, per conversation ("new" = a new chat). Kept across page and chat switches. */
  drafts: Record<string, Draft>;

  confirms: ConfirmRequest[];
  providers: ProviderInfo[];
  setup: SetupStatus | null;
  devices: PairedDevice[];
  stats: SystemStats | null;
  toasts: Toast[];
  /** This PC's role: main PC, or connected to one (satellite). null until core says. */
  satellite: SatelliteStatus | null;
  /** Pending timers, reminders and routines (soonest first). */
  timers: TimerInfo[];
  /** Quick-capture lists, most recently changed first (null until loaded; [] on an older core). */
  lists: UserList[] | null;
  /** Bumped when Argus's calendar or a linked one changes (views refetch calendar.events). */
  calendarRev: number;
  /** A phone call Argus is on (kept briefly after it ends). */
  call: CallInfo | null;
  /** A live fact-check session, or its flagged claims after it (null = none, or an older core). */
  factCheck: FactCheckState | null;
  /** Something being read aloud. */
  readAloud: ReadAloudState | null;
}

export const useJarvis = create<JarvisState>(() => ({
  conn: "connecting",
  connLostAt: Date.now(),
  core: null,
  audio: null,
  settings: null,
  voiceState: "off",
  transcript: null,
  pttDown: false,
  alwaysOn: false,
  conversations: [],
  conversationsLoaded: false,
  conversationsCursor: null,
  conversationsMore: false,
  messages: {},
  streaming: {},
  liveConversationId: null,
  queued: {},
  newChatModel: null,
  drafts: currentWindowKind() === "dashboard" ? loadDrafts() : {},
  confirms: [],
  providers: [],
  setup: null,
  devices: [],
  stats: null,
  toasts: [],
  satellite: null,
  timers: [],
  lists: null,
  calendarRev: 0,
  call: null,
  factCheck: null,
  readAloud: null,
}));

const set = useJarvis.setState;
const get = useJarvis.getState;

// ───────────────────────── helpers ─────────────────────────

function upsertMessage(list: ChatMessage[] | undefined, msg: ChatMessage): ChatMessage[] {
  const arr = list ? [...list] : [];
  const i = arr.findIndex((m) => m.id === msg.id);
  if (i >= 0) arr[i] = { ...arr[i], ...msg };
  else {
    arr.push(msg);
    arr.sort((a, b) => a.createdAt - b.createdAt);
  }
  return arr;
}

function upsertConversation(list: ConversationSummary[], c: ConversationSummary) {
  const arr = list.filter((x) => x.id !== c.id);
  arr.push(c);
  arr.sort((a, b) => b.updatedAt - a.updatedAt);
  return arr;
}

function upsertToolCall(calls: ToolCallView[] | undefined, call: ToolCallView) {
  const arr = calls ? [...calls] : [];
  const i = arr.findIndex((c) => c.id === call.id);
  if (i >= 0) arr[i] = call;
  else arr.push(call);
  return arr;
}

/** Each toast's countdown: paused while the pointer is over the toasts (or one has focus), so they can be read and copied. */
const toastClocks = new Map<string, { left: number; since: number; handle: ReturnType<typeof setTimeout> | null }>();
let toastsPaused = false;

/** Errors stay 10 s (or until dismissed); everything else ~4 s unless a ttl is given. */
export function toast(t: Omit<Toast, "id">, ttl = t.level === "error" ? 10_000 : 4200): string {
  const id = Math.random().toString(36).slice(2);
  set((s) => {
    for (const old of s.toasts.slice(0, -3)) forgetToastClock(old.id);
    return { toasts: [...s.toasts.slice(-3), { ...t, id }] };
  });
  const clock = { left: ttl, since: Date.now(), handle: null as ReturnType<typeof setTimeout> | null };
  toastClocks.set(id, clock);
  if (!toastsPaused) clock.handle = setTimeout(() => dismissToast(id), ttl);
  return id;
}
function forgetToastClock(id: string) {
  const c = toastClocks.get(id);
  if (c?.handle) clearTimeout(c.handle);
  toastClocks.delete(id);
}
export function dismissToast(id: string) {
  forgetToastClock(id);
  set((s) => ({ toasts: s.toasts.filter((t) => t.id !== id) }));
  // The last one went (its close button): no pointer is over a toast any more.
  if (!get().toasts.length) toastsPaused = false;
}
/** Hold every toast's countdown (pointer over them) or let them run again, each with at least 1.5 s left. */
export function pauseToasts(paused: boolean) {
  if (paused === toastsPaused) return;
  toastsPaused = paused;
  const now = Date.now();
  for (const [id, c] of toastClocks) {
    if (paused) {
      if (c.handle) clearTimeout(c.handle);
      c.handle = null;
      c.left = Math.max(0, c.left - (now - c.since));
    } else {
      c.since = now;
      c.left = Math.max(1500, c.left);
      c.handle = setTimeout(() => dismissToast(id), c.left);
    }
  }
}

// ───────────────────────── event reducer ─────────────────────────

const eventListeners = new Set<(e: EventMsg) => void>();
export function onCoreEvent(fn: (e: EventMsg) => void) {
  eventListeners.add(fn);
  return () => void eventListeners.delete(fn);
}

function handleEvent(e: EventMsg) {
  const touchedChat = chatOf(e);
  if (touchedChat) touchChat(touchedChat);
  switch (e.ev) {
    case "message.created": {
      const m = e.data;
      set((s) => ({
        messages: { ...s.messages, [m.conversationId]: upsertMessage(s.messages[m.conversationId], m) },
        streaming: m.role === "assistant" ? { ...s.streaming, [m.id]: true } : s.streaming,
        liveConversationId: m.conversationId,
        transcript: m.role === "user" && m.source === "desktop-voice" ? null : s.transcript,
      }));
      break;
    }
    case "message.delta": {
      const { conversationId, messageId, delta } = e.data;
      set((s) => {
        const list = s.messages[conversationId] ?? [];
        const existing = list.find((m) => m.id === messageId);
        const next: ChatMessage = existing
          ? { ...existing, text: existing.text + delta }
          : { id: messageId, conversationId, role: "assistant", text: delta, createdAt: Date.now() };
        return {
          messages: { ...s.messages, [conversationId]: upsertMessage(list, next) },
          streaming: s.streaming[messageId] ? s.streaming : { ...s.streaming, [messageId]: true },
        };
      });
      break;
    }
    case "message.done": {
      const m = e.data;
      set((s) => {
        const { [m.id]: _, ...rest } = s.streaming;
        return {
          messages: { ...s.messages, [m.conversationId]: upsertMessage(s.messages[m.conversationId], m) },
          streaming: rest,
        };
      });
      scheduleTrim();
      break;
    }
    case "tool.update": {
      const { conversationId, messageId, call } = e.data;
      set((s) => {
        const list = s.messages[conversationId] ?? [];
        const existing = list.find((m) => m.id === messageId);
        const base: ChatMessage = existing ?? {
          id: messageId,
          conversationId,
          role: "assistant",
          text: "",
          createdAt: Date.now(),
        };
        return {
          messages: {
            ...s.messages,
            [conversationId]: upsertMessage(list, { ...base, toolCalls: upsertToolCall(base.toolCalls, call) }),
          },
        };
      });
      break;
    }
    case "confirm.request":
      set((s) => ({ confirms: [...s.confirms.filter((c) => c.confirmId !== e.data.confirmId), e.data] }));
      break;
    case "confirm.resolved":
      set((s) => ({ confirms: s.confirms.filter((c) => c.confirmId !== e.data.confirmId) }));
      break;
    case "messages.removed": {
      const { conversationId, messageIds } = e.data;
      const gone = new Set(messageIds);
      set((s) => {
        const streaming = { ...s.streaming };
        for (const id of messageIds) delete streaming[id];
        return { messages: { ...s.messages, [conversationId]: (s.messages[conversationId] ?? []).filter((m) => !gone.has(m.id)) }, streaming };
      });
      break;
    }
    case "message.updated": {
      const m = e.data;
      set((s) => ({ messages: { ...s.messages, [m.conversationId]: upsertMessage(s.messages[m.conversationId], m) } }));
      break;
    }
    case "call.state": {
      const c = e.data;
      set({ call: c });
      if (c.state === "ended")
        setTimeout(() => {
          if (useJarvis.getState().call?.callId === c.callId && useJarvis.getState().call?.state === "ended") set({ call: null });
        }, 15_000);
      break;
    }
    case "factcheck.state":
      set({ factCheck: e.data });
      break;
    case "readaloud.state":
      set({ readAloud: e.data });
      break;
    case "timers.updated":
      set({ timers: [...e.data].sort((a, b) => a.dueAt - b.dueAt) });
      break;
    case "lists.updated":
      set({ lists: e.data });
      break;
    case "calendar.updated":
      set((s) => ({ calendarRev: s.calendarRev + 1 }));
      break;
    case "chat.queue": {
      const { conversationId, items } = e.data;
      set((s) => {
        const { [conversationId]: _, ...rest } = s.queued;
        return { queued: items.length ? { ...rest, [conversationId]: items } : rest };
      });
      break;
    }
    case "conversation.updated":
      set((s) => ({ conversations: upsertConversation(s.conversations, e.data) }));
      break;
    case "conversation.deleted":
      set((s) => ({ conversations: s.conversations.filter((c) => c.id !== e.data.id) }));
      break;
    case "voice.state": {
      const { state, level } = e.data;
      levels.voice = level ?? 0;
      levels.voiceAt = performance.now();
      if (state !== get().voiceState) {
        set({ voiceState: state, transcript: state === "listening" ? null : get().transcript });
      }
      const alwaysOn = e.data.alwaysOn === true;
      if (alwaysOn !== get().alwaysOn) set({ alwaysOn });
      break;
    }
    case "voice.transcript":
      set({ transcript: e.data });
      break;
    case "settings.updated":
      set({ settings: withPending(e.data) });
      break;
    case "providers.updated":
      set({ providers: e.data });
      break;
    case "setup.status": {
      const prev = get().setup;
      set({ setup: e.data });
      // A sign-in finished or the local model changed state: the provider list (and model picker) follows.
      if (prev && (prev.claude !== e.data.claude || prev.codex !== e.data.codex || (prev.llm === "missing") !== (e.data.llm === "missing"))) {
        void rpc("providers.list", {})
          .then((providers) => set({ providers }))
          .catch(() => {});
      }
      break;
    }
    case "satellite.status": {
      const prev = get().satellite;
      set({ satellite: e.data });
      // Link (re)connected or the role changed: chats, memory, providers and pending confirmations now
      // come from somewhere else, so reload them.
      if (prev?.mode !== e.data.mode || (e.data.state === "connected" && prev?.state !== "connected")) {
        resyncConversations();
        void refreshAfterConnect();
        void rpc("confirm.list", {})
          .then((confirms) => set({ confirms }))
          .catch(() => {});
        if (e.data.mode === "satellite" && e.data.state === "connected" && prev?.mode === "satellite" && currentWindowKind() === "dashboard")
          toast({ title: `Connected to ${e.data.mainName ?? "your main PC"}`, level: "success" });
      }
      break;
    }
    case "devices.updated":
      set({ devices: e.data });
      break;
    case "stats":
      // Only the dashboard's Devices page shows them; the popup would re-run every selector every 2 s for nothing.
      if (currentWindowKind() !== "overlay") set({ stats: e.data });
      break;
    case "notify":
      if (currentWindowKind() === "dashboard") {
        const id = e.data.id;
        const actions = (e.data.actions ?? []).map((a) => ({
          label: a.label,
          run: () =>
            void rpc("notices.act", { id, action: a.id })
              .then((r) => toast({ title: r.text, level: r.ok ? "success" : "info" }))
              .catch((err) => toast({ title: "That didn't work", body: err instanceof Error ? err.message : String(err), level: "error" })),
        }));
        // A timer or reminder that went off: Snooze, or say it's been seen (which also calls off a reminder's call).
        const timerId = e.data.timerId;
        // Older cores have no timers.ack: nothing is lost, the toast just closes.
        const seen = timerId ? () => void rpc("timers.ack", { id: timerId }).catch(() => {}) : undefined;
        if (timerId && seen && !actions.length) {
          actions.push(
            {
              label: "In 10 min",
              run: () =>
                void rpc("timers.snooze", { id: timerId, minutes: 10 })
                  .then(() => toast({ title: "Snoozed for 10 minutes", level: "info" }))
                  .catch((err) => toast({ title: "Couldn't snooze that", body: err instanceof Error ? err.message : String(err), level: "error" })),
            },
            { label: "Got it", run: seen },
          );
        }
        // A warning or error about one chat ("Restored from a backup", "A waiting message wasn't sent"): open it, as a
        // tap on the phone's notification does. The main window's page handles the request (Dashboard.tsx
        // usePageRequests). Ordinary notices (a routine's result) stay as they were: no button, gone in 4 s.
        const chat = e.data.conversationId;
        if (chat && !actions.length && (e.data.level === "warning" || e.data.level === "error")) actions.push({ label: "Open chat", run: () => void window.dispatchEvent(new CustomEvent("jarvis:go", { detail: { chat } })) });
        // A notice you can answer stays long enough to answer it (one that will turn into a call, a little longer).
        toast({ title: e.data.title, body: e.data.body, level: e.data.level, ...(actions.length ? { actions } : {}), ...(seen ? { onClose: seen } : {}) }, e.data.callInMin ? 60_000 : actions.length ? 20_000 : 4200);
      }
      break;
    default:
      break;
  }
  for (const fn of eventListeners) fn(e);
}

// ───────────────────────── client wiring ─────────────────────────

let client: CoreClient | null = null;

function onWelcome(w: WelcomeMsg) {
  set({
    coreVersion: w.coreVersion,
    desktopName: w.desktopName,
    settings: w.settings,
    voiceState: w.voiceState,
    alwaysOn: w.alwaysOn === true,
    // Authoritative after (re)connect: drops cards whose confirm resolved/expired while we were away.
    confirms: w.pendingConfirms ?? [],
    ...(w.satellite ? { satellite: w.satellite } : {}),
  });
  resyncConversations();
  void refreshAfterConnect();
}

/** Conversations some view is showing (Chats' open thread, Home's and the overlay's exchange), refcounted. */
const watched = new Map<string, number>();
/** Mark a conversation as on screen; after a reconnect it's fetched again. Returns the unwatch function. */
export function watchConversation(id: string): () => void {
  watched.set(id, (watched.get(id) ?? 0) + 1);
  return () => {
    const n = (watched.get(id) ?? 1) - 1;
    if (n > 0) watched.set(id, n);
    else {
      watched.delete(id);
      scheduleTrim();
    }
  };
}

// ── The message cache is bounded ──
// Every window gets every chat's events (a phone's chats and routines too), and each chat opened stays cached, so
// over days the popup and the dashboard would hold every chat touched since they started. Kept: what's on screen
// (watched), the live chat, anything streaming, waiting in the queue or asking for approval, and the few chats
// touched last (so going back and forth between chats doesn't reload them). The rest is dropped and loads again
// when it's opened. A dropped chat that gets a new message is fetched whole again, so it never shows only the
// newest messages.

/** Chats kept besides the pinned ones above, most recently touched first. */
const KEEP_RECENT = currentWindowKind() === "overlay" ? 2 : 8;
/** Recency of each cached chat (a counter, bumped by its events and loads). */
const lastTouch = new Map<string, number>();
let touchSeq = 0;
/** Chats dropped from the cache: their next event fetches them whole. */
const dropped = new Set<string>();
let trimTimer: ReturnType<typeof setTimeout> | null = null;

function chatOf(e: EventMsg): string | null {
  switch (e.ev) {
    case "message.created":
    case "message.done":
    case "message.updated":
    case "message.delta":
    case "tool.update":
    case "messages.removed":
      return e.data.conversationId;
    default:
      return null;
  }
}

function touchChat(id: string) {
  lastTouch.set(id, ++touchSeq);
  if (dropped.delete(id)) void loadConversation(id).catch(() => {});
}

function scheduleTrim() {
  if (trimTimer) return;
  trimTimer = setTimeout(() => {
    trimTimer = null;
    trimMessages();
  }, 2000);
}

function trimMessages() {
  const s = get();
  const keep = new Set(watched.keys());
  if (s.liveConversationId) keep.add(s.liveConversationId);
  for (const cid of Object.keys(s.queued)) keep.add(cid);
  for (const c of s.confirms) keep.add(c.conversationId);
  for (const [cid, list] of Object.entries(s.messages)) if (list.some((m) => s.streaming[m.id])) keep.add(cid);
  const others = Object.keys(s.messages)
    .filter((cid) => !keep.has(cid) && !loadingConversations.has(cid))
    .sort((a, b) => (lastTouch.get(b) ?? 0) - (lastTouch.get(a) ?? 0));
  const drop = others.slice(KEEP_RECENT);
  if (!drop.length) return;
  for (const cid of drop) {
    lastTouch.delete(cid);
    dropped.add(cid);
  }
  set((st) => {
    const messages = { ...st.messages };
    for (const cid of drop) delete messages[cid];
    return { messages };
  });
}

/**
 * After a (re)connect nothing streams from before: the core may have restarted, or its events were missed
 * while the socket was down. Clear the streaming marks and fetch the conversations on screen (and any that
 * was streaming) again, so they show what the core really has. Other cached threads are dropped and load
 * when they're opened.
 */
function resyncConversations() {
  const s = get();
  const refetch = new Set(watched.keys());
  if (s.liveConversationId) refetch.add(s.liveConversationId);
  for (const [cid, list] of Object.entries(s.messages)) if (list.some((m) => s.streaming[m.id])) refetch.add(cid);
  const kept: Record<string, ChatMessage[]> = {};
  for (const [cid, list] of Object.entries(s.messages)) if (refetch.has(cid)) kept[cid] = list;
  // Everything else is gone from the cache as it was before: loaded again when it's opened.
  dropped.clear();
  for (const cid of lastTouch.keys()) if (!refetch.has(cid)) lastTouch.delete(cid);
  set({ streaming: {}, messages: kept });
  for (const cid of refetch) void loadConversation(cid).catch(() => {});
}

async function refreshAfterConnect() {
  const results = await Promise.allSettled([
    rpc("setup.status", {}),
    rpc("providers.list", {}),
    rpc("conversations.list", { limit: CONV_PAGE }),
    rpc("devices.list", {}),
    rpc("timers.list", {}),
    rpc("chat.queue", {}),
    rpc("lists.list", {}),
    rpc("call.current", {}),
    rpc("factcheck.status", {}),
    rpc("readaloud.status", {}),
    // Pinned chats of any age (they're listed at the top even when older than the first page).
    rpc("conversations.list", { pinnedOnly: true }),
  ]);
  const [setup, providers, convs, devices, timers, queue, lists, call, factCheck, readAloud, pins] = results;
  const queued: Record<string, QueuedMessage[]> = {};
  if (queue.status === "fulfilled") for (const q of queue.value) (queued[q.conversationId] ??= []).push(q);
  set({
    setup: setup.status === "fulfilled" ? setup.value : get().setup,
    providers: providers.status === "fulfilled" ? providers.value : get().providers,
    ...(convs.status === "fulfilled" ? firstPage(get(), convs.value) : {}),
    conversationsLoaded: true,
    devices: devices.status === "fulfilled" ? devices.value : get().devices,
    timers: timers.status === "fulfilled" ? [...timers.value].sort((a, b) => a.dueAt - b.dueAt) : get().timers,
    // An older core has no queue (chat.queue fails): nothing waits there.
    queued: queue.status === "fulfilled" ? queued : {},
    // An older core has no lists ("unknown method"): show none. Any other failure keeps what's shown.
    lists: lists.status === "fulfilled" ? lists.value : isUnknownMethod(lists.reason) ? [] : get().lists,
    // The call in progress, or none (a call that ended while we were away is gone).
    ...(call.status === "fulfilled" ? { call: call.value } : {}),
    factCheck: factCheck.status === "fulfilled" ? factCheck.value : null,
    readAloud: readAloud.status === "fulfilled" ? readAloud.value : null,
  });
  if (pins.status === "fulfilled" && pins.value.length) set((s) => ({ conversations: pins.value.reduce(upsertConversation, s.conversations) }));
}

function isUnknownMethod(e: unknown): boolean {
  return /unknown method/i.test(e instanceof Error ? e.message : String(e));
}

const CONV_PAGE = 100;

/** The newest page after a (re)connect. Older pages already loaded stay, so an open old chat isn't dropped. */
function firstPage(s: JarvisState, page: ConversationSummary[]): Partial<JarvisState> {
  const oldest = page.length ? page[page.length - 1]!.updatedAt : Infinity;
  const ids = new Set(page.map((c) => c.id));
  const older = s.conversations.filter((c) => !ids.has(c.id) && c.updatedAt < oldest);
  const keptCursor = older.length && s.conversationsCursor != null ? s.conversationsCursor : null;
  return {
    conversations: [...page, ...older],
    conversationsCursor: keptCursor ?? (page.length ? oldest : null),
    conversationsMore: keptCursor != null ? s.conversationsMore : page.length >= CONV_PAGE,
  };
}

let loadingMore: Promise<void> | null = null;
/** Load the next page of older chats (conversations.list with `before`). */
export function loadMoreConversations(): Promise<void> {
  const s = get();
  if (loadingMore || !s.conversationsMore || s.conversationsCursor == null) return loadingMore ?? Promise.resolve();
  loadingMore = rpc("conversations.list", { limit: CONV_PAGE, before: s.conversationsCursor })
    .then((page) => {
      set((st) => {
        let list = st.conversations;
        for (const c of page) if (!list.some((x) => x.id === c.id)) list = [...list, c];
        list = [...list].sort((a, b) => b.updatedAt - a.updatedAt);
        return {
          conversations: list,
          conversationsCursor: page.length ? page[page.length - 1]!.updatedAt : st.conversationsCursor,
          conversationsMore: page.length >= CONV_PAGE,
        };
      });
    })
    .catch(() => {})
    .finally(() => {
      loadingMore = null;
    });
  return loadingMore;
}

export function rpc<M extends keyof RpcMethods>(
  method: M,
  params: RpcMethods[M]["params"],
  timeoutMs?: number,
): Promise<RpcMethods[M]["result"]> {
  if (!client) return Promise.reject(new Error("Client not started"));
  return client.rpc(method, params, timeoutMs);
}

/** How many of a chat's waiting messages will send by themselves: not those restored from a backup (`held`), which
 *  wait for the owner's Send. */
export function sendingCount(items: QueuedMessage[] | undefined): number {
  let n = 0;
  for (const q of items ?? []) if (!q.held) n++;
  return n;
}

/** rpc() that reports failures as a toast and resolves to null instead of throwing. */
export async function rpcSafe<M extends keyof RpcMethods>(
  method: M,
  params: RpcMethods[M]["params"],
  failTitle = "That didn't go through",
): Promise<RpcMethods[M]["result"] | null> {
  try {
    return await rpc(method, params);
  } catch (e) {
    toast({ title: failTitle, body: e instanceof Error ? e.message : String(e), level: "error" });
    return null;
  }
}

const loadingConversations = new Map<string, Promise<RpcMethods["conversations.get"]["result"]>>();
/** Fetch a conversation's messages into the cache (one request at a time per conversation). */
export function loadConversation(id: string) {
  const inFlight = loadingConversations.get(id);
  if (inFlight) return inFlight;
  const p = rpc("conversations.get", { id })
    .then((res) => {
      lastTouch.set(id, ++touchSeq);
      dropped.delete(id);
      set((s) => ({
        messages: { ...s.messages, [id]: withStreaming(res.messages, s.messages[id], s.streaming) },
        conversations: upsertConversation(s.conversations, res.conversation),
      }));
      return res;
    })
    .finally(() => {
      loadingConversations.delete(id);
      scheduleTrim();
    });
  loadingConversations.set(id, p);
  return p;
}

/**
 * A loaded chat with the replies still streaming here laid over it: deltas that arrived while the request was out
 * are already in the local copy but may not be in the core's answer.
 */
function withStreaming(loaded: ChatMessage[], local: ChatMessage[] | undefined, streaming: Record<string, boolean>): ChatMessage[] {
  let out = loaded;
  for (const m of local ?? []) {
    if (!streaming[m.id]) continue;
    const there = out.find((x) => x.id === m.id);
    if (!there || m.text.length > there.text.length) out = upsertMessage(out, there ? { ...there, text: m.text, toolCalls: there.toolCalls?.length ? there.toolCalls : m.toolCalls } : m);
  }
  return out;
}

/** settings.set calls not answered yet, oldest first. */
const pendingPatches: { seq: number; patch: DeepPartial<Settings> }[] = [];
let patchSeq = 0;
/** The newest patch whose reply has been applied (an older reply arriving later is ignored). */
let appliedSeq = 0;
/** Per setting (dotted path): the newest patch that wrote it. */
const writtenBy = new Map<string, number>();

/** Settings from core with the patches still in flight laid over them, so a control doesn't snap back. */
function withPending(base: Settings): Settings {
  return pendingPatches.reduce((acc, p) => deepMerge(acc, p.patch), base);
}

export async function patchSettings(patch: DeepPartial<Settings>, opts?: { onError?: (message: string) => void }) {
  const seq = ++patchSeq;
  const paths = leafPaths(patch);
  for (const path of paths) writtenBy.set(path, seq);
  // optimistic merge so controls feel instant
  const before = get().settings;
  if (before) set({ settings: deepMerge(before, patch) });
  pendingPatches.push({ seq, patch });
  const settle = () => {
    const i = pendingPatches.findIndex((p) => p.seq === seq);
    if (i >= 0) pendingPatches.splice(i, 1);
  };
  try {
    const next = await rpc("settings.set", { patch });
    settle();
    if (seq > appliedSeq) {
      appliedSeq = seq;
      set({ settings: withPending(next) });
    }
    return next;
  } catch (e) {
    settle();
    // Undo only this patch's own settings, and only those no newer patch has changed since.
    const cur = get().settings;
    if (cur && before) {
      let restored = cur;
      for (const path of paths) if (writtenBy.get(path) === seq) restored = setPath(restored, path, getPath(before, path));
      set({ settings: restored });
    }
    const message = e instanceof Error ? e.message : String(e);
    if (opts?.onError) opts.onError(message);
    else toast({ title: "Couldn't save that setting", body: message, level: "error" });
    return null;
  } finally {
    for (const path of paths) if (writtenBy.get(path) === seq) writtenBy.delete(path);
  }
}

const isPlainObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

/** Dotted paths of the values a patch sets (arrays count as one value). */
function leafPaths(patch: unknown, prefix = ""): string[] {
  if (!isPlainObject(patch)) return [prefix];
  const out: string[] = [];
  for (const [k, v] of Object.entries(patch)) out.push(...(isPlainObject(v) ? leafPaths(v, `${prefix}${k}.`) : [`${prefix}${k}`]));
  return out;
}

function getPath(obj: unknown, path: string): unknown {
  let cur = obj;
  for (const k of path.split(".")) cur = isPlainObject(cur) ? cur[k] : undefined;
  return cur;
}

function setPath<T>(obj: T, path: string, value: unknown): T {
  const [k, ...rest] = path.split(".");
  const base: Record<string, unknown> = isPlainObject(obj) ? obj : {};
  return { ...base, [k!]: rest.length ? setPath(base[k!], rest.join("."), value) : value } as T;
}

function deepMerge<T>(base: T, patch: DeepPartial<T>): T {
  if (typeof base !== "object" || base === null) return patch as T;
  const out = { ...base } as Record<string, unknown>;
  for (const [k, v] of Object.entries(patch as Record<string, unknown>)) {
    const b = (base as Record<string, unknown>)[k];
    out[k] = v && typeof v === "object" && !Array.isArray(v) && b && typeof b === "object" ? deepMerge(b, v) : v;
  }
  return out as T;
}

let started = false;
export function startJarvis() {
  if (started) return;
  started = true;
  const kind = currentWindowKind();
  if (kind === "dashboard") {
    let t: ReturnType<typeof setTimeout> | null = null;
    useJarvis.subscribe((st, prev) => {
      if (st.drafts === prev.drafts) return;
      if (t) clearTimeout(t);
      t = setTimeout(() => saveDrafts(useJarvis.getState().drafts), 400);
    });
    window.addEventListener("pagehide", () => saveDrafts(useJarvis.getState().drafts));
  }
  client = new CoreClient(kind, {
    onState: (conn, connDetail) => set((s) => ({ conn, connDetail, connLostAt: conn === "connected" ? null : (s.connLostAt ?? Date.now()) })),
    onWelcome,
    onEvent: handleEvent,
  });

  const applyCore = (core: CoreStatus) => {
    const prev = get().core;
    set({ core });
    if ((core.state === "ready" || core.state === "external") && core.port) {
      if (prev?.state !== core.state || prev?.port !== core.port) client?.kick(core.port);
      else client?.start(core.port);
    }
  };
  void native.coreStatus().then(applyCore, () => client?.start());
  onNative("core-status", applyCore);
  onNative("audio-status", (audio) => set({ audio }));
  void native.audioStatus().then((audio) => audio && set({ audio }), () => {});
  onNative("ptt", ({ down }) => set({ pttDown: down }));
  onNative("audio-level", (l) => {
    levels.mic = l.mic;
    levels.out = l.out;
    levels.nativeAt = performance.now();
  });
  // The preview of a core that can't start has nothing to connect to.
  if (!PREVIEW_CORE_FAILED) client.start();
}

