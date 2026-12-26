import { create } from "zustand";
import { matchTask } from "@jarvis/protocol";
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
  /** Kept with the draft across composer remounts. A missing acknowledgement permits a retry with this same id. */
  delivery?: { key: string; id: string; pending: boolean; conversationId?: string };
}
export const NEW_CHAT_DRAFT = "new";
const EMPTY_DRAFT: Draft = { text: "", rev: 0, files: [] };

/** Scope persisted draft text to the same pairing as the chat cache. Files stay in memory. */
const SOURCE_KEY = "jarvis.chat.source";
function chatSource(satellite?: SatelliteStatus): string {
  if (satellite?.mode !== "satellite") return "main";
  return "satellite:" + (satellite.mainId ?? satellite.mainName ?? satellite.host ?? "unknown");
}
function lastSource() {
  try {
    return localStorage.getItem(SOURCE_KEY) || "main";
  } catch {
    return "main";
  }
}
const initialSource = lastSource();
const draftsKey = (source: string) => source === "main" ? "jarvis.drafts" : "jarvis.drafts." + source;
function loadDrafts(source: string): Record<string, Draft> {
  try {
    const raw = JSON.parse(localStorage.getItem(draftsKey(source)) ?? "{}") as Record<string, unknown>;
    const out: Record<string, Draft> = {};
    for (const [k, v] of Object.entries(raw)) if (typeof v === "string" && v) out[k] = { text: v, rev: 0, files: [] };
    return out;
  } catch {
    return {};
  }
}
function saveDrafts({ drafts, chatSource }: JarvisState) {
  const out: Record<string, string> = {};
  for (const [k, d] of Object.entries(drafts).slice(-50)) if (d.text.trim()) out[k] = d.text.slice(0, 20_000);
  try {
    if (Object.keys(out).length) localStorage.setItem(draftsKey(chatSource), JSON.stringify(out));
    else localStorage.removeItem(draftsKey(chatSource));
  } catch {
    /* storage full or blocked: drafts live for this window only */
  }
}

export function getDraft(key: string): Draft {
  return get().drafts[key] ?? EMPTY_DRAFT;
}
// Only the category leaves the composer. Warming is best-effort on same-PC connections.
let lastWarm = "", lastWarmAt = -Infinity;
export function warmChat(id?: string | null, text = "") {
  const state = get();
  if (state.conn !== "connected" || state.satellite?.mode === "satellite") return;
  const task = state.settings?.taskRouting?.enabled ? matchTask(text.slice(0, 1000)).kind : undefined;
  const key = [state.chatSource, id, task].join("/");
  const now = performance.now();
  if (now - lastWarmAt < (key === lastWarm ? 45_000 : 1_000)) return;
  lastWarmAt = now;
  lastWarm = key;
  void rpc("chat.prewarm", { conversationId: id ?? undefined, task }).catch(() => {});
}

let draftRev = 0;
export function setDraftText(key: string, text: string) {
  if (text && (!getDraft(key).text || /\s$/.test(text))) warmChat(key === NEW_CHAT_DRAFT || key === "home" ? undefined : key, text);
  setDraft(key, (d) => ({ ...d, text, rev: ++draftRev }));
}
export function setDraft(key: string, fn: (d: Draft) => Draft) {
  set((s) => {
    const next = fn(s.drafts[key] ?? EMPTY_DRAFT);
    const { [key]: _, ...rest } = s.drafts;
    return { drafts: !next.text && !next.files.length && !next.delivery?.pending ? rest : { ...rest, [key]: next } };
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

  /** The PC that owns all chat state, including the open thread and drafts. */
  chatSource: string;
  conversations: ConversationSummary[];
  conversationsLoaded: boolean;
  /** Paging: updatedAt of the oldest chat conversations.list has returned (the next page is older). */
  conversationsCursor: number | null;
  /** More (older) chats exist beyond the loaded pages. */
  conversationsMore: boolean;
  messages: Record<string, ChatMessage[]>;
  /** Absent until fetched. true means complete, a message id is the cursor for the next older page. */
  historyLoaded: Record<string, true | string>;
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
  chatSource: initialSource,
  conversations: [],
  conversationsLoaded: false,
  conversationsCursor: null,
  conversationsMore: false,
  messages: {},
  historyLoaded: {},
  streaming: {},
  liveConversationId: null,
  queued: {},
  newChatModel: null,
  drafts: currentWindowKind() === "dashboard" ? loadDrafts(initialSource) : {},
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
  const i = arr.at(-1)?.id === msg.id ? arr.length - 1 : arr.findIndex((m) => m.id === msg.id);
  if (i >= 0) arr[i] = { ...arr[i], ...msg };
  else {
    const prev = arr.at(-1);
    arr.push(msg);
    if (prev && prev.createdAt > msg.createdAt) arr.sort((a, b) => a.createdAt - b.createdAt);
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
        const existing = list.at(-1)?.id === messageId ? list.at(-1) : list.find((m) => m.id === messageId);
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
      const loading = loadingConversations.get(conversationId);
      if (loading) for (const id of gone) loading.removed.add(id);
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
      refreshChanges?.set(e.data.id, e.data);
      set((s) => ({ conversations: upsertConversation(s.conversations, e.data) }));
      break;
    case "conversation.deleted":
      refreshChanges?.set(e.data.id, null);
      set((s) => ({ conversations: s.conversations.filter((c) => c.id !== e.data.id), ...forgetChats(s, [e.data.id]) }));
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
      confirmSettings(e.data);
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
      const changed = switchChatSource(e.data);
      set({ satellite: e.data });
      // Link (re)connected or the role changed: chats, memory, providers and pending confirmations now
      // come from somewhere else, so reload them.
      if (changed || prev?.mode !== e.data.mode || (e.data.state === "connected" && prev?.state !== "connected")) {
        resyncConversations();
        void refreshAfterConnect();
        const generation = chatGeneration;
        void rpc("confirm.list", {})
          .then((confirms) => generation === chatGeneration && set({ confirms }))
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
  switchChatSource(w.satellite);
  confirmedSettings = w.settings;
  set({
    coreVersion: w.coreVersion,
    desktopName: w.desktopName,
    settings: withPending(w.settings),
    voiceState: w.voiceState,
    alwaysOn: w.alwaysOn === true,
    // Authoritative after (re)connect: drops cards whose confirm resolved/expired while we were away.
    confirms: w.pendingConfirms ?? [],
    satellite: w.satellite ?? null,
  });
  resyncConversations();
  void refreshAfterConnect();
}

/** Conversations some view is showing (Chats' open thread, Home's and the overlay's exchange), refcounted. */
const watched = new Map<string, number>();
/** Mark a conversation as on screen; after a reconnect it's fetched again. Returns the unwatch function. */
export function watchConversation(id: string): () => void {
  const source = get().chatSource;
  watched.set(id, (watched.get(id) ?? 0) + 1);
  return () => {
    if (source !== get().chatSource) return;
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
    const historyLoaded = { ...st.historyLoaded };
    for (const cid of drop) {
      delete messages[cid];
      delete historyLoaded[cid];
    }
    return { messages, historyLoaded };
  });
}

/** A re-pair can switch PCs without closing the local socket. Never carry a selection, draft or
 * outstanding request across that boundary, even if the two main PCs have the same display name. */
function switchChatSource(satellite?: SatelliteStatus): boolean {
  const source = chatSource(satellite);
  const prev = get();
  if (source === prev.chatSource) return false;
  const dashboard = currentWindowKind() === "dashboard";
  if (dashboard) {
    saveDrafts(prev);
    for (const d of Object.values(prev.drafts)) for (const f of d.files) if (f.preview) URL.revokeObjectURL(f.preview);
    try {
      sessionStorage.removeItem("jarvis.chat.selected");
      localStorage.setItem(SOURCE_KEY, source);
    } catch {
      /* storage blocked */
    }
  }
  watched.clear();
  lastTouch.clear();
  pendingPatches.length = 0;
  set({
    chatSource: source, conversations: [], conversationsLoaded: false, conversationsCursor: null, conversationsMore: false,
    messages: {}, historyLoaded: {}, streaming: {}, liveConversationId: null, queued: {}, confirms: [],
    drafts: dashboard ? loadDrafts(source) : {}, newChatModel: null,
    settings: confirmedSettings,
  });
  return true;
}

/** Evict deleted chats, including requests whose late results would otherwise add them back. */
function forgetChats(s: JarvisState, ids: string[]): Partial<JarvisState> {
  if (!ids.length) return {};
  const messages = { ...s.messages };
  const historyLoaded = { ...s.historyLoaded };
  const streaming = { ...s.streaming };
  const queued = { ...s.queued };
  for (const id of ids) {
    loadingConversations.delete(id);
    dropped.delete(id);
    lastTouch.delete(id);
    for (const m of messages[id] ?? []) delete streaming[m.id];
    delete messages[id];
    delete historyLoaded[id];
    delete queued[id];
  }
  return {
    messages, historyLoaded, streaming, queued,
    liveConversationId: s.liveConversationId && ids.includes(s.liveConversationId) ? null : s.liveConversationId,
  };
}

let chatGeneration = 0;
let refreshChanges: Map<string, ConversationSummary | null> | null = null;

/**
 * After a (re)connect nothing streams from before: the core may have restarted, or its events were missed
 * while the socket was down. Clear the streaming marks and fetch the conversations on screen (and any that
 * was streaming) again, so they show what the core really has. Other cached threads are dropped and load
 * when they're opened.
 */
function resyncConversations() {
  chatGeneration++;
  loadingConversations.clear();
  loadingMore = null;
  const s = get();
  const refetch = new Set(watched.keys());
  if (s.liveConversationId) refetch.add(s.liveConversationId);
  for (const [cid, list] of Object.entries(s.messages)) if (list.some((m) => s.streaming[m.id])) refetch.add(cid);
  const kept: Record<string, ChatMessage[]> = {};
  for (const [cid, list] of Object.entries(s.messages)) if (refetch.has(cid)) kept[cid] = list;
  // Everything else is gone from the cache as it was before: loaded again when it's opened.
  dropped.clear();
  for (const cid of lastTouch.keys()) if (!refetch.has(cid)) lastTouch.delete(cid);
  set({ streaming: {}, messages: kept, historyLoaded: {} });
  for (const cid of refetch) void loadConversation(cid, true).catch(() => {});
}

async function refreshAfterConnect() {
  const generation = chatGeneration;
  const before = get();
  const cached = new Set([...before.conversations.map((c) => c.id), ...Object.keys(before.messages), ...loadingConversations.keys()]);
  refreshChanges = new Map();
  // Account checks can launch a CLI. Display chat, reminders and setup independently,
  // and never overwrite a newer event from the core with a late response.
  void rpc("setup.status", {}).then(setup => {
    if (generation === chatGeneration && get().setup === before.setup) set({ setup });
  }).catch(() => {});
  void rpc("providers.list", {}).then(providers => {
    if (generation === chatGeneration && get().providers === before.providers) set({ providers });
  }).catch(() => {});
  const dashboard = currentWindowKind() === "dashboard";
  const results = await Promise.allSettled([
    rpc("conversations.list", { limit: CONV_PAGE }),
    dashboard ? rpc("devices.list", {}) : before.devices,
    dashboard ? rpc("timers.list", {}) : before.timers,
    rpc("chat.queue", {}),
    dashboard ? rpc("lists.list", {}) : before.lists,
    dashboard ? rpc("call.current", {}) : before.call,
    dashboard ? rpc("factcheck.status", {}) : before.factCheck,
    dashboard ? rpc("readaloud.status", {}) : before.readAloud,
    // Pinned chats of any age (they're listed at the top even when older than the first page).
    dashboard ? rpc("conversations.list", { pinnedOnly: true }) : [],
  ]);
  if (generation !== chatGeneration) return;
  const [convs, devices, timers, queue, lists, call, factCheck, readAloud, pins] = results;
  const changes = refreshChanges;
  refreshChanges = null;
  const page = convs.status === "fulfilled" ? firstPage(get(), convs.value) : {};
  const complete = convs.status === "fulfilled" && convs.value.length < CONV_PAGE;
  let conversations = page.conversations ?? get().conversations;
  if (!complete && pins.status === "fulfilled") conversations = pins.value.reduce(upsertConversation, conversations);
  // A list snapshot can be older than an update or deletion received while the other RPCs finished.
  for (const [id, c] of changes) conversations = c ? upsertConversation(conversations, c) : conversations.filter((row) => row.id !== id);
  const queued: Record<string, QueuedMessage[]> = {};
  if (queue.status === "fulfilled") for (const q of queue.value) (queued[q.conversationId] ??= []).push(q);
  const listed = new Set(conversations.map((c) => c.id));
  const deleted = complete ? [...cached].filter((id) => !listed.has(id)) : [];
  set({
    ...page,
    conversations,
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
    ...forgetChats({ ...get(), queued }, deleted),
  });
}

function isUnknownMethod(e: unknown): boolean {
  return /unknown method/i.test(e instanceof Error ? e.message : String(e));
}

const CONV_PAGE = 100;

/** Only a full page can have older chats. A short (including empty) page is the complete list. */
function firstPage(s: JarvisState, page: ConversationSummary[]): Partial<JarvisState> {
  if (page.length < CONV_PAGE) return { conversations: page, conversationsCursor: page.at(-1)?.updatedAt ?? null, conversationsMore: false };
  const oldest = page[page.length - 1]!.updatedAt;
  const ids = new Set(page.map((c) => c.id));
  const older = s.conversations.filter((c) => !ids.has(c.id) && c.updatedAt < oldest);
  const keptCursor = older.length && s.conversationsCursor != null ? s.conversationsCursor : null;
  return {
    conversations: [...page, ...older],
    conversationsCursor: keptCursor ?? oldest,
    conversationsMore: keptCursor != null ? s.conversationsMore : true,
  };
}

let loadingMore: Promise<void> | null = null;
/** Load the next page of older chats (conversations.list with `before`). */
export function loadMoreConversations(): Promise<void> {
  const s = get();
  if (loadingMore || !s.conversationsMore || s.conversationsCursor == null) return loadingMore ?? Promise.resolve();
  const generation = chatGeneration;
  loadingMore = rpc("conversations.list", { limit: CONV_PAGE, before: s.conversationsCursor })
    .then((page) => {
      if (generation !== chatGeneration || !get().conversationsMore) return;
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
      if (generation === chatGeneration) loadingMore = null;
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

type HistoryLoad = { promise: Promise<RpcMethods["conversations.get"]["result"]>; removed: Set<string> };
const loadingConversations = new Map<string, HistoryLoad>();
/** Fetch a conversation's messages into the cache (one request at a time per conversation). */
export function loadConversation(id: string, resync = false, older?: "page" | "all") {
  const inFlight = loadingConversations.get(id);
  if (inFlight) return inFlight.promise;
  const before = new Set(get().messages[id]);
  const cached = get().historyLoaded[id];
  const beforeId = !resync && older && typeof cached === "string" ? cached : undefined;
  const replace = !beforeId && (resync || !!cached);
  const summary = get().conversations.find((c) => c.id === id);
  const removed = new Set<string>();
  const limit = beforeId ? (older === "all" ? undefined : 80) : older !== "all" && !replace && (summary?.messageCount ?? 0) > 80 ? 40 : undefined;
  const p = rpc("conversations.get", { id, ...(limit ? { limit } : {}), ...(beforeId ? { beforeId } : {}) })
    .then((res) => {
      if (loadingConversations.get(id)?.promise !== p) return res;
      lastTouch.set(id, ++touchSeq);
      dropped.delete(id);
      set((s) => {
        // Event reducers replace message objects. Keep those added or changed during this request,
        // including completed replies. A reconnect must discard stale pre-disconnect messages.
        const merged = new Map(res.messages.filter((m) => !removed.has(m.id)).map((m) => [m.id, m]));
        for (const m of s.messages[id] ?? []) {
          const stored = merged.get(m.id);
          if (s.streaming[m.id]) {
            if (!stored || m.text.length >= stored.text.length) merged.set(m.id, m);
          } else if (!before.has(m) || (!replace && !stored)) merged.set(m.id, m);
        }
        const messages = [...merged.values()].sort((a, b) => a.createdAt - b.createdAt);
        return {
          messages: { ...s.messages, [id]: messages },
          historyLoaded: { ...s.historyLoaded, [id]: res.more && res.messages.length ? res.messages[0]!.id : true },
          conversations: s.conversations.find((c) => c.id === id) === summary ? upsertConversation(s.conversations, res.conversation) : s.conversations,
        };
      });
      return res;
    })
    .finally(() => {
      if (loadingConversations.get(id)?.promise !== p) return;
      loadingConversations.delete(id);
      scheduleTrim();
    });
  loadingConversations.set(id, { promise: p, removed });
  return p;
}

/** A search hit or whole-chat copy needs earlier messages even without scrolling.
 * A page already in flight is allowed to finish before fetching its remaining prefix. */
export async function completeConversation(id: string, action: "jump" | "copy") {
  const source = get().chatSource;
  const pending = loadingConversations.get(id);
  if (pending) await pending.promise;
  if (get().chatSource !== source) throw new Error("The connected PC changed.");
  const cursor = get().historyLoaded[id];
  if (action === "copy" && typeof cursor === "string") {
    // Copy a snapshot without mounting thousands of offscreen rows or moving
    // the reader. A concurrent edit that removes the boundary invalidates it.
    const tail = get().messages[id] ?? [];
    const { messages } = await rpc("conversations.get", { id, beforeId: cursor });
    if (get().chatSource !== source || !get().messages[id]?.some(m => m.id === cursor) || messages.some(m => m.id === cursor))
      throw new Error("The conversation changed. Try again.");
    return messages.concat(tail);
  }
  if (cursor !== true) await loadConversation(id, false, "all");
  if (get().chatSource !== source || get().historyLoaded[id] !== true) throw new Error("The conversation changed. Try again.");
  return get().messages[id] ?? [];
}

/** settings.set calls not answered yet, oldest first. */
const pendingPatches: { patch: DeepPartial<Settings> }[] = [];
/** A welcome, a broadcast or a successful settings.set. Never includes an optimistic value. */
let confirmedSettings: Settings | null = null;

function confirmSettings(settings: Settings) {
  confirmedSettings = settings;
  set({ settings: withPending(settings) });
}

/** Settings from core with the patches still in flight laid over them, so a control doesn't snap back. */
function withPending(base: Settings): Settings {
  return pendingPatches.reduce((acc, p) => deepMerge(acc, p.patch), base);
}

export async function patchSettings(patch: DeepPartial<Settings>, opts?: { onError?: (message: string) => void }) {
  confirmedSettings ??= get().settings;
  const base = confirmedSettings;
  const edit = { patch };
  pendingPatches.push(edit);
  if (confirmedSettings) set({ settings: withPending(confirmedSettings) });
  const settle = (next?: Settings) => {
    const i = pendingPatches.indexOf(edit);
    if (i < 0) return; // The active main PC changed.
    pendingPatches.splice(i, 1);
    if (next) {
      // If another save or broadcast intervened, its unrelated values are newer than this response's
      // snapshot. Accept just this edit's fields, including any normalization done by core.
      confirmedSettings = !confirmedSettings || confirmedSettings === base
        ? next
        : deepMerge(confirmedSettings, savedFields(edit.patch, next));
      // Older edits to the same controls can no longer supersede the successful save.
      for (const p of pendingPatches.slice(0, i)) p.patch = withoutSaved(p.patch, patch);
    }
    if (confirmedSettings) set({ settings: withPending(confirmedSettings) });
  };
  try {
    const next = await rpc("settings.set", { patch });
    settle(next);
    return next;
  } catch (e) {
    settle();
    const message = e instanceof Error ? e.message : String(e);
    if (opts?.onError) opts.onError(message);
    else toast({ title: "Couldn't save that setting", body: message, level: "error" });
    return null;
  }
}

const isPlainObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

function withoutSaved(patch: Record<string, unknown>, saved: Record<string, unknown>) {
  const rest = { ...patch };
  for (const [k, v] of Object.entries(saved)) {
    const old = rest[k];
    if (isPlainObject(old) && isPlainObject(v)) {
      const nested = withoutSaved(old, v);
      if (Object.keys(nested).length) {
        rest[k] = nested;
        continue;
      }
    }
    delete rest[k];
  }
  return rest;
}

function savedFields(patch: Record<string, unknown>, next: object): Record<string, unknown> {
  const values: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(patch)) {
    const saved = (next as Record<string, unknown>)[k];
    values[k] = isPlainObject(v) && isPlainObject(saved) ? savedFields(v, saved) : saved;
  }
  return values;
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
      t = setTimeout(() => saveDrafts(get()), 400);
    });
    window.addEventListener("pagehide", () => saveDrafts(get()));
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

