/**
 * The interrupt policy: one place decides whether a notice is given now (and where, and whether it's
 * spoken), held for later, or dropped. Deterministic and side-effect free; the engine feeds it the facts.
 */

export type NoticeSource =
  | "leave"
  | "digest"
  | "delivery"
  | "place"
  | "date"
  // ADDITIVE (proactive): sources raised through NoticeEngine.raise. Any other string works too (judged by the rules as "other").
  | "context"
  | "errand"
  | "agent"
  | "mail"
  | "watcher"
  | "money"
  | "call"
  | "study"
  | "system"
  | "commitment"
  | "deadline"
  | "goal"
  | "habit"
  | "routine"
  | (string & {});

export interface Notice {
  /** Dedupe key: the same key is never given twice (within DEDUPE_MS). */
  key: string;
  source: NoticeSource;
  title: string;
  body: string;
  /** Short spoken form (names and counts only). */
  speech: string;
  /** Time-critical (leave-time): given even while busy, visually; never batched or rate-limited. */
  urgent: boolean;
  createdAt: number;
  /** Useless after this (a leave-time notice once the event starts). */
  expiresAt?: number;
  /** ADDITIVE (proactive): the chat it opens. */
  conversationId?: string;
  /** ADDITIVE (proactive): the toast's look. Default info (warning when urgent). */
  level?: "info" | "success" | "warning" | "error";
  /** ADDITIVE (proactive): the source's own rating, 1–5 (the judgement starts from it). */
  importance?: number;
  /** ADDITIVE (proactive): how soon it matters, 1–5. */
  urgency?: number;
  /** ADDITIVE (2026-11-24): buttons on the toast (notify `actions`); core's notices.act runs one (notices/actions.ts). */
  actions?: NoticeAction[];
  /** ADDITIVE (2026-11-24): what the notice is about, for its actions: "commitment:<id>", "confirm:<id>", "agent:<threadId>". */
  ref?: string;
  /** ADDITIVE (2026-11-24): how the model answers it if the user replies to it in words (the next turn is told, for
   *  30 minutes): "reply with t3_send_message thread_id \"T\"". */
  answer?: string;
  /** ADDITIVE (2026-12-03): an urgent notice that goes to the phone too even when the user seems to be at the PC (a
   *  reminder whose call failed: the PC may think they're there while they're out with the phone). */
  phoneToo?: boolean;
}

/** A button on a notice: `id` is what notices.act gets back ("done", "drop", "do", "snooze", "approve", "deny"). */
export interface NoticeAction {
  id: string;
  label: string;
}

export interface Facts {
  now: number;
  quiet: boolean;
  /** Why the user at the PC shouldn't be interrupted ("in a game"), null when they're free. */
  busy: string | null;
  /** Used this PC (or a paired PC) in the last few minutes. */
  atPc: boolean;
  /** At THIS PC (where the voice is): speaking is only ever done here. */
  atThisPc: boolean;
  phoneOnline: boolean;
  phoneDnd: boolean;
  /** Spoken announcements are on and the voice is ready. */
  canSpeak: boolean;
}

export type Target = "pc" | "phone" | "both";
export type Decision =
  | { act: "deliver"; to: Target; speak: boolean; silent: boolean; why: string }
  | { act: "hold"; why: string }
  | { act: "drop"; why: string };

export const DEDUPE_MS = 24 * 3600_000;
/** At most this many non-urgent notices per RATE_WINDOW_MS; the rest wait and go out together. */
export const RATE_MAX = 2;
export const RATE_WINDOW_MS = 10 * 60_000;
/** A held digest item older than this is dropped (it's not news any more). */
export const HOLD_MAX_MS = 6 * 3600_000;

export interface PolicyState {
  /** key → when it was given. */
  sent: Map<string, number>;
  /** When each non-urgent notice was given (for the rate limit). */
  recent: number[];
}

export function newPolicyState(): PolicyState {
  return { sent: new Map(), recent: [] };
}

export function decide(n: Notice, f: Facts, st: PolicyState): Decision {
  if (n.expiresAt !== undefined && f.now >= n.expiresAt) return { act: "drop", why: "too late to be useful" };
  const sentAt = st.sent.get(n.key);
  if (sentAt !== undefined && f.now - sentAt < DEDUPE_MS) return { act: "drop", why: "already told you" };

  if (n.urgent) {
    // The phone too: the PC's "at the PC" can be wrong (a desktop app that doesn't report presence counts as there).
    if (n.phoneToo && f.phoneOnline) return { act: "deliver", to: f.atPc ? "both" : "phone", speak: false, silent: f.quiet || (!f.atPc && f.phoneDnd), why: f.atPc ? "it couldn't wait: shown on the PC and sent to your phone" : "you're away from the PC: sent to your phone" };
    if (f.atPc) {
      // Busy at the PC (a fullscreen game hides toasts): the phone gets it too.
      if (f.busy) return { act: "deliver", to: f.phoneOnline ? "both" : "pc", speak: false, silent: f.quiet, why: `you're ${f.busy}: shown, not spoken${f.phoneOnline ? ", and sent to your phone" : ""}` };
      if (f.quiet) return { act: "deliver", to: "pc", speak: false, silent: true, why: "quiet hours: shown silently" };
      const speak = f.canSpeak && f.atThisPc;
      return { act: "deliver", to: "pc", speak, silent: false, why: speak ? "you're at the PC" : "you're at the PC (spoken announcements are off)" };
    }
    if (f.phoneOnline) return { act: "deliver", to: "phone", speak: false, silent: f.quiet || f.phoneDnd, why: f.phoneDnd ? "you're away from the PC: sent to your phone (Do Not Disturb is on there)" : "you're away from the PC: sent to your phone" };
    return { act: "deliver", to: "both", speak: false, silent: f.quiet, why: "you're away and the phone isn't connected: shown on the PC and kept for the phone" };
  }

  // Non-urgent (from the phone's notifications): only ever shown at the PC, when the user is free there.
  if (f.quiet) return { act: "hold", why: "quiet hours" };
  if (f.busy) return { act: "hold", why: `you're ${f.busy}` };
  if (f.phoneDnd) return { act: "hold", why: "your phone is on Do Not Disturb" };
  if (!f.atPc) return { act: "hold", why: "you're away from the PC" };
  const recent = st.recent.filter((t) => f.now - t < RATE_WINDOW_MS);
  if (recent.length >= RATE_MAX) return { act: "hold", why: "several notices just now: the rest come together" };
  const speak = f.canSpeak && f.atThisPc;
  return { act: "deliver", to: "pc", speak, silent: false, why: "you're at the PC" };
}

/** Record a delivery (dedupe + rate limit). */
export function noteDelivered(n: Notice, at: number, st: PolicyState): void {
  st.sent.set(n.key, at);
  if (!n.urgent) {
    st.recent = st.recent.filter((t) => at - t < RATE_WINDOW_MS);
    st.recent.push(at);
  }
  for (const [k, t] of st.sent) if (at - t >= DEDUPE_MS) st.sent.delete(k);
}

/**
 * "in a game" etc. from what the PC reported. Gaming mode alone isn't "busy" (it often stays on for hours to
 * keep the GPU free); it only keeps Argus from speaking (the engine folds it into canSpeak).
 */
export function busyReason(busy: string | null | undefined): string | null {
  if (busy === "game") return "in a game";
  if (busy === "presentation") return "presenting";
  if (busy === "fullscreen") return "in a fullscreen app";
  return null;
}
