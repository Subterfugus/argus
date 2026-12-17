/**
 * Runs in the popup window only (it always exists, hidden or not), so it works while the dashboard
 * is closed:
 *  - "Reply ready" notification when an answer you asked for on this PC finishes while you're
 *    looking elsewhere (dashboard not in front, popup not showing), unless Argus said it out loud (you
 *    heard it already). Opening Argus within a few minutes jumps to that chat.
 *  - Tells core when you come back to the PC after a long break (morning briefing).
 *  - Reports every poll how long since your last input and whether a fullscreen game is in front, so
 *    notices Argus gives by itself go where you are and wait while you're busy (presence.state).
 */
import type { ChatMessage } from "@jarvis/protocol";
import { native } from "./native";
import { onCoreEvent, rpc, useJarvis } from "./store";

export const OPEN_KEY = "jarvis.notify.open";
const OPEN_WINDOW_MS = 5 * 60_000;
const AWAY_MS = 45 * 60_000;
const POLL_MS = 20_000;

function plain(text: string, max = 140): string {
  const t = text
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/[*_`#>|[\]]/g, "")
    .replace(/\(https?:[^)]+\)/g, "")
    .replace(/\s+/g, " ")
    .trim();
  return t.length > max ? `${t.slice(0, max - 1).trimEnd()}…` : t;
}

/** The dashboard calls this when it opens or gains focus: a chat to jump to, if a notification was recent. */
export function takePendingOpen(): string | null {
  try {
    const raw = localStorage.getItem(OPEN_KEY);
    if (!raw) return null;
    localStorage.removeItem(OPEN_KEY);
    const v = JSON.parse(raw) as { id: string; at: number; source?: string };
    return v.source === useJarvis.getState().chatSource && Date.now() - v.at < OPEN_WINDOW_MS ? v.id : null;
  } catch {
    return null;
  }
}

let started = false;
export function startAwayWatcher() {
  if (started) return;
  started = true;

  // Conversations whose latest question came from this PC (desktop text or voice), with when it was asked.
  const asked = new Map<string, number>();
  useJarvis.subscribe((s, prev) => {
    if (s.chatSource !== prev.chatSource) asked.clear();
  });
  onCoreEvent((e) => {
    if (e.ev === "voice.state" && e.data.state === "speaking") lastSpokeAt = Date.now();
    if (e.ev === "message.created" && e.data.role === "user") {
      if (e.data.source === "desktop-text" || e.data.source === "desktop-voice") asked.set(e.data.conversationId, Date.now());
      else asked.delete(e.data.conversationId);
    } else if (e.ev === "message.done" && e.data.role === "assistant") {
      void maybeNotify(e.data, asked);
    }
  });

  // Presence: first input after a long break (and once at startup, e.g. login in the morning).
  let lastIdle = 0;
  let reported = false;
  // Short foreground visits can end between normal presence checks. Only poll faster for active rules.
  let watching = false;
  let next: ReturnType<typeof setTimeout>;
  const schedule = () => {
    clearTimeout(next);
    next = setTimeout(() => void poll(), watching ? 2500 : POLL_MS);
  };
  const watch = (active: boolean) => {
    if (active === watching) return;
    watching = active;
    schedule();
  };
  onCoreEvent((e) => {
    if (e.ev === "automations.updated") watch(e.data.some((a) => !a.paused && (a.trigger.kind === "app" || a.trigger.kind === "game")));
  });
  const poll = async () => {
    try {
      const a = await native.attention();
      if (useJarvis.getState().conn === "connected") {
        void rpc("presence.state", { idleMs: a.idleMs, busy: a.busy ?? null, app: a.app ?? null })
          .then((r) => watch(r.watchForeground === true)).catch(() => {});
      } else watch(false);
      if (!reported && useJarvis.getState().conn === "connected") {
        reported = true;
        void rpc("presence.active", { idleMs: 6 * 3_600_000 }).catch(() => {});
      } else if (lastIdle >= AWAY_MS && a.idleMs < POLL_MS) {
        void rpc("presence.active", { idleMs: lastIdle }).catch(() => {});
      }
      lastIdle = a.idleMs;
    } catch {
      /* not in Tauri */
    } finally {
      schedule();
    }
  };
  next = setTimeout(() => void poll(), 8_000);
}

/** When Argus last started speaking (voice.state "speaking"). */
let lastSpokeAt = 0;
/** How long after a reply finishes its first spoken sentence may still be on its way. */
const SPEECH_GRACE_MS = 2_500;

/** The reply was (or is being) read out since the question was asked: the user heard it, no notification. */
export function spokenSince(askedAt: number, spokeAt: number, voiceState: string): boolean {
  return voiceState === "speaking" || spokeAt >= askedAt;
}

async function maybeNotify(msg: ChatMessage, asked: Map<string, number>) {
  const source = useJarvis.getState().chatSource;
  const at = asked.get(msg.conversationId);
  if (!at) return;
  asked.delete(msg.conversationId);
  if (!msg.text?.trim() && !msg.error) return;
  // Spoken replies start a moment after the text: wait for that before deciding.
  if (!msg.error) await new Promise((r) => setTimeout(r, SPEECH_GRACE_MS));
  if (!msg.error && spokenSince(at, lastSpokeAt, useJarvis.getState().voiceState)) return;
  let a: { dashboardFront: boolean; overlayVisible: boolean };
  try {
    a = await native.attention();
  } catch {
    return;
  }
  if (a.dashboardFront || a.overlayVisible || source !== useJarvis.getState().chatSource) return;
  const name = useJarvis.getState().settings?.persona.name || "Argus";
  const title = msg.error ? `${name} couldn't finish` : `${name} replied`;
  const body = msg.error ? plain(msg.error) : plain(msg.text);
  try {
    localStorage.setItem(OPEN_KEY, JSON.stringify({ id: msg.conversationId, at: Date.now(), source }));
  } catch {
    /* ignore */
  }
  void native.notify(title, body || "Your answer is ready.");
}
