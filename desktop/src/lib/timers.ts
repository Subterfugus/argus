import type { TimerInfo } from "@jarvis/protocol";
import { rpc, rpcSafe, toast } from "./store";

const undoAction = (activityId?: string) =>
  activityId ? { action: { label: "Undo", run: () => void rpcSafe("activity.undo", { id: activityId }, "Couldn't undo that") } } : {};

function clock(ms: number) {
  const d = new Date(ms);
  const t = d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  if (d.toDateString() === new Date().toDateString()) return t;
  if (d.toDateString() === new Date(Date.now() + 86_400_000).toDateString()) return `tomorrow ${t}`;
  return `${d.toLocaleDateString([], { weekday: "short" })} ${t}`;
}

/** Cancel (a repeating item: stop it), with Undo in the toast. Throws when core refuses. */
export async function cancelTimer(t: TimerInfo): Promise<void> {
  const r = await rpc("timers.cancel", { id: t.id });
  toast({ title: t.repeat ? `Stopped “${t.label}”` : `Cancelled “${t.label}”`, level: "info", ...undoAction(r.activityId) }, 8000);
}

/** Skip the next run of a repeating item; a one-off is cancelled (with Undo). */
export async function skipTimer(t: TimerInfo): Promise<void> {
  const r = await rpc("timers.skip", { id: t.id });
  if (r.timer) toast({ title: `Skipped “${t.label}”`, body: `Next: ${clock(r.timer.dueAt)}`, level: "info" });
  else toast({ title: `Cancelled “${t.label}”`, level: "info", ...undoAction(r.activityId) }, 8000);
}

/** "when you arrive at Home", "every time you leave Work" (core words it the same way). */
export function placeText(p: NonNullable<TimerInfo["place"]>): string {
  return `${p.every ? "every time" : "when"} you ${p.on === "leave" ? "leave" : "arrive at"} ${p.name}`;
}

/** "when you're next at the PC", "when you open Spotify", "when you next talk to Sam", "after Standup". */
export function contextText(c: NonNullable<TimerInfo["context"]>): string {
  if (c.on === "pc") return "when you're next at the PC";
  if (c.on === "app") return `when you open ${c.name ?? "the app"}`;
  if (c.on === "person") return `when you next talk to ${c.name ?? "them"}`;
  return c.name ? `after ${c.name}` : "after this meeting";
}

/** A reminder that waits for a place or a moment, not a time (dueAt 0): no snooze or edit. */
export const untimed = (t: TimerInfo) => !!(t.place || t.context);

/** When it goes off, in words, for an untimed reminder. */
export const momentText = (t: TimerInfo) => (t.place ? placeText(t.place) : t.context ? contextText(t.context) : "");

/** "Call: Wake up" for a call Argus makes to you (TimerInfo.call), else the label. */
export const timerTitle = (t: TimerInfo) => (t.call ? `Call: ${t.label}` : t.label);

/** A stored number ("+14155552100") as people write it ("(415) 555-2100"); other countries stay as stored. */
export function prettyNumber(n?: string): string {
  if (!n) return "";
  const m = /^\+1(\d{3})(\d{3})(\d{4})$/.exec(n);
  return m ? `(${m[1]}) ${m[2]}-${m[3]}` : n;
}

/** "in 12 min", "at 3:00 PM", "tomorrow at 8:00 AM", "Monday at 9:00 AM", "Mon, Dec 1 at 9:00 AM". */
export function untilText(dueAt: number, now: number): string {
  const ms = dueAt - now;
  if (ms <= 30_000) return "now";
  const mins = Math.round(ms / 60_000);
  if (mins < 60) return `in ${mins} min`;
  const d = new Date(dueAt);
  const today = new Date(now);
  const tomorrow = new Date(now + 86_400_000);
  const clock = d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  if (d.toDateString() === today.toDateString()) return mins < 180 ? `in ${Math.floor(mins / 60)} h ${mins % 60 ? `${mins % 60} min` : ""}`.trim() : `at ${clock}`;
  if (d.toDateString() === tomorrow.toDateString()) return `tomorrow at ${clock}`;
  // Within the next six days the weekday is enough; further out it needs the date ("Mon, Dec 1").
  const startOfToday = new Date(today.getFullYear(), today.getMonth(), today.getDate()).getTime();
  const days = Math.round((new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime() - startOfToday) / 86_400_000);
  if (days <= 6) return `${d.toLocaleDateString([], { weekday: "long" })} at ${clock}`;
  return `${d.toLocaleDateString([], { weekday: "short", month: "short", day: "numeric", ...(d.getFullYear() !== today.getFullYear() ? { year: "numeric" } : {}) })} at ${clock}`;
}
