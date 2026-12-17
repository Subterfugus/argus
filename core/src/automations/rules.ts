import type { AutomationAction, AutomationRule, AutomationTrigger } from "@jarvis/protocol";
import { ToolError } from "../tools/types.ts";

function word(value: unknown, label: string, max = 120): string {
  if (typeof value !== "string" || !value.trim() || value.trim().length > max || /[\x00-\x1f\u202a-\u202e\u2066-\u2069]/.test(value)) {
    throw new ToolError(`Give the ${label} in 1–${max} characters on one line.`);
  }
  return value.trim();
}

function count(n: unknown, max: number, label: string): number {
  if (typeof n !== "number" || !Number.isInteger(n) || n < 1 || n > max) throw new ToolError(`Use 1–${max} for ${label}.`);
  return n;
}

function cleanTrigger(t: AutomationTrigger): AutomationTrigger {
  switch (t?.kind) {
    case "download":
      return { kind: t.kind, ...(t.name != null && { name: word(t.name, "file name") }) };
    case "app":
      return { kind: t.kind, name: word(t.name, "app name") };
    case "game":
      return { kind: t.kind };
    case "place":
      if (!["home", "work"].includes(t.where) || !["arrive", "leave"].includes(t.on)) throw new ToolError("Choose arriving at or leaving home or work.");
      return { kind: t.kind, where: t.where, on: t.on };
    case "mail": {
      const from = t.from == null ? undefined : word(t.from, "sender address");
      if (from && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(from)) throw new ToolError("Use a complete sender email address.");
      return { kind: t.kind, ...(from && { from }), ...(t.subject != null && { subject: word(t.subject, "subject filter") }) };
    }
    case "agent":
      if (!["finished", "failed", "waiting"].includes(t.state)) throw new ToolError("Choose finished, failed or waiting for the agent.");
      if (t.state !== "failed" && t.count != null && t.count !== 1) throw new ToolError("Only failures can be counted.");
      return { kind: t.kind, state: t.state, ...(t.name != null && { name: word(t.name, "thread or project name") }),
        ...(t.state === "failed" && t.count != null && { count: count(t.count, 10, "consecutive failures") }) };
    default:
      throw new ToolError("Choose a download, app, game, place, coding agent or email trigger.");
  }
}

function cleanAction(a: AutomationAction, trigger: AutomationTrigger): AutomationAction {
  switch (a?.kind) {
    case "notify":
      return { kind: a.kind, ...(a.text != null && { text: word(a.text, "notification", 240) }) };
    case "gaming":
      if (typeof a.enabled !== "boolean") throw new ToolError("Choose whether to turn gaming mode on or off.");
      return { kind: a.kind, enabled: a.enabled };
    case "quiet":
      return { kind: a.kind, minutes: count(a.minutes, 1440, "minutes of quiet time") };
    case "lights":
      if (typeof a.on !== "boolean") throw new ToolError("Choose whether to turn the lights on or off.");
      return { kind: a.kind, on: a.on, room: word(a.room, "room name", 100) };
    case "save_pdfs":
      if (trigger.kind !== "mail") throw new ToolError("Saving PDF attachments requires a mail trigger.");
      return { kind: a.kind };
    default:
      throw new ToolError("Choose notify, gaming, quiet, lights or save_pdfs.");
  }
}

/** The same validation and limits for spoken requests, the Activity form and persisted rules. */
export function cleanRule(input: AutomationRule): AutomationRule {
  const label = word(input?.label, "automation name", 80);
  const trigger = cleanTrigger(input.trigger);
  if (!Array.isArray(input.actions) || !input.actions.length || input.actions.length > 5) throw new ToolError("Choose between one and five actions.");
  const rule: AutomationRule = { label, trigger, actions: input.actions.map((a) => cleanAction(a, trigger)) };
  if (input.once != null && typeof input.once !== "boolean") throw new ToolError("Choose once or every time.");
  if (input.once) rule.once = true;
  if (input.days != null) {
    if (!Array.isArray(input.days) || !input.days.length || input.days.some((n) => !Number.isInteger(n) || n < 0 || n > 6)) throw new ToolError("Choose at least one day of the week (0 = Sunday through 6 = Saturday).");
    rule.days = [...new Set(input.days)].sort((a, b) => a - b);
  }
  if (input.start != null || input.end != null) {
    const clock = (x: unknown) => typeof x === "string" && /^([01]\d|2[0-3]):[0-5]\d$/.test(x);
    if (!clock(input.start) || !clock(input.end) || input.start === input.end) throw new ToolError("Give a different start and end time, both in HH:MM.");
    rule.start = input.start;
    rule.end = input.end;
  }
  return rule;
}

/** An overnight window belongs to the day it starts. Use wall time even at DST transitions. */
export function inWindow(r: AutomationRule, when: Date): boolean {
  let day = when.getDay();
  if (r.start && r.end) {
    const time = `${String(when.getHours()).padStart(2, "0")}:${String(when.getMinutes()).padStart(2, "0")}`;
    if (r.start < r.end) {
      if (time < r.start || time >= r.end) return false;
    } else if (time < r.end) day = (day + 6) % 7;
    else if (time < r.start) return false;
  }
  return !r.days || r.days.includes(day);
}

function whenText(t: AutomationTrigger): string {
  switch (t.kind) {
    case "download": return t.name ? `A new download contains “${t.name}” in its name` : "A new download finishes";
    case "app": return `${t.name} comes to the front`;
    case "game": return "Windows detects a game";
    case "place": return `Your phone ${t.on === "arrive" ? "arrives at" : "leaves"} ${t.where}`;
    case "agent": return `A T3 thread${t.name ? ` matching “${t.name}”` : ""} ${t.state === "waiting" ? "needs you" : t.state === "finished" ? "finishes" : (t.count ?? 1) > 1 ? `fails ${t.count} times in a row` : "fails"}`;
    case "mail": return `New mail${t.from ? ` from ${t.from}` : ""}${t.subject ? ` with “${t.subject}” in the subject` : ""}`;
  }
}

export function actionText(a: AutomationAction): string {
  switch (a.kind) {
    case "notify": return a.text ? `Notify “${a.text}”` : "Notify me about the event";
    case "gaming": return `Turn gaming mode ${a.enabled ? "on" : "off"} until changed`;
    case "quiet": return `Start quiet time for ${a.minutes} min`;
    case "lights": return `Turn ${a.room} lights ${a.on ? "on" : "off"}`;
    case "save_pdfs": return "Save PDF attachments in Receipts";
  }
}

export function describeRule(r: AutomationRule): string {
  const parts = [whenText(r.trigger)];
  if (r.days) parts.push(r.days.map((d) => ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"][d]).join(", "));
  if (r.start) parts.push(`${r.start}–${r.end} (PC time)`);
  if (r.once) parts.push("once");
  return `${parts.join(" · ")} → ${r.actions.map(actionText).join(" → ")}`;
}
