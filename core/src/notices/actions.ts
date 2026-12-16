/**
 * Notices you can answer (2026-11-24). A notice may carry buttons (Notice.actions: Done, Drop, Do it, Snooze,
 * Approve, Deny) and a `ref` saying what it is about; the desktop toast shows the buttons and notices.act runs one
 * here. A notice may also carry an `answer` hint: for 30 minutes after it was given, the next turn is told about it
 * (turnNote), so "tell it yes" or "I've done it" answers it through the normal tools.
 *
 * Phones ignore `actions` for now (additive); their notices still open the chat.
 */
import type { CommitmentInfo } from "@jarvis/protocol";
import { truncate } from "../util/misc.ts";
import type { Notice, NoticeAction } from "./policy.ts";

/** Snooze brings the notice back as a reminder this much later. */
export const SNOOZE_MS = 60 * 60_000;

export function commitmentActions(c: CommitmentInfo): NoticeAction[] {
  return c.who === "jarvis"
    ? [
        { id: "do", label: "Do it" },
        { id: "drop", label: "Drop" },
      ]
    : [
        { id: "done", label: "Done" },
        { id: "snooze", label: "In an hour" },
        { id: "drop", label: "Drop" },
      ];
}

export function commitmentAnswer(c: CommitmentInfo): string {
  return c.who === "jarvis"
    ? `if they say go ahead, do it now; if not needed, commitments action "drop" target "${c.id}"`
    : `if they say it's done or to drop it, commitments action "done" or "drop" target "${c.id}"`;
}

export const CONFIRM_ACTIONS: NoticeAction[] = [
  { id: "approve", label: "Approve" },
  { id: "deny", label: "Deny" },
];

export interface ActDeps {
  commitment(id: string): CommitmentInfo | undefined;
  setCommitment(id: string, status: "done" | "dropped"): void;
  /** Ask the commitment's chat (or a new one) to do it now; returns the chat id. */
  doNow(c: CommitmentInfo): string;
  /** Answer a confirmation card as this client would (confirm.respond's rules). False when it already ended. */
  respond(confirmId: string, approved: boolean): boolean;
  /** A one-off reminder `ms` from now. */
  remindLater(label: string, ms: number, conversationId?: string): void;
}

export type ActResult = { ok: boolean; text: string; conversationId?: string };

/** Run one button of a notice. Never throws for a stale notice: it says what happened instead. */
export function actOnNotice(n: Notice, actionId: string, d: ActDeps): ActResult {
  if (!n.actions?.some((a) => a.id === actionId)) return { ok: false, text: "That notice has no such button." };
  const [kind, ...rest] = (n.ref ?? "").split(":");
  const id = rest.join(":");
  if (actionId === "snooze") {
    const label = kind === "commitment" ? cap(d.commitment(id)?.text ?? n.title) : n.title && n.title !== n.body ? `${n.title}: ${n.body}` : n.body;
    d.remindLater(truncate(label, 120), SNOOZE_MS, n.conversationId);
    return { ok: true, text: "I'll remind you in an hour." };
  }
  if (kind === "commitment") {
    const c = d.commitment(id);
    if (!c || c.status !== "open") return { ok: false, text: "That one isn't open any more." };
    if (actionId === "done" || actionId === "drop") {
      d.setCommitment(c.id, actionId === "done" ? "done" : "dropped");
      return { ok: true, text: `${actionId === "done" ? "Done" : "Dropped"}: ${truncate(c.text, 80)}.` };
    }
    if (actionId === "do") {
      const conversationId = d.doNow(c);
      d.setCommitment(c.id, "done");
      return { ok: true, text: "On it.", conversationId };
    }
  }
  if (kind === "confirm" && (actionId === "approve" || actionId === "deny")) {
    if (!d.respond(id, actionId === "approve")) return { ok: false, text: "That request has already ended." };
    return { ok: true, text: actionId === "approve" ? "Approved." : "Denied." };
  }
  return { ok: false, text: "That button doesn't do anything here." };
}

const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

/** The context line for the next turn: notices given lately that the user may be answering. Null when none. */
export function answerNote(given: { at: number; notice: Notice }[]): string | null {
  if (!given.length) return null;
  const items = given.map(({ at, notice: n }) => {
    // An agent's own words can quote a web page or a file it read, and this note isn't marked as outside text: the
    // turn gets only which agent and that it's waiting or done (`speech`); the toast still shows what it said.
    const text = n.source === "agent" ? n.speech : n.title && n.title !== n.body ? `${n.title}: ${n.body}` : n.body;
    return `[${new Date(at).toTimeString().slice(0, 5)}] ${truncate(text.replace(/\s+/g, " "), 160)}${n.answer ? ` (${n.answer})` : ""}`;
  });
  return `Notices you gave in the last half hour. Only if the user's message answers one, act on it; otherwise ignore them: ${items.join(" | ")}`;
}
