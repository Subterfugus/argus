/**
 * People: their dates on Argus's calendar (dates.ts), who a question is about (names.ts), the notices
 * (notices.ts), and the people.* RPCs for the desktop Memory page. Changes from a UI are logged in Activity
 * with undo, like the tools'.
 */
import type { ActivityLog } from "../activity.ts";
import type { PeopleHook } from "../calendar/tool.ts";
import type { JarvisCalendar } from "../calendar/store.ts";
import type { Hub } from "../server.ts";
import type { ToolResult } from "../tools/types.ts";
import type { Ymd } from "../calendar/zone.ts";
import { dateTitle, hitWhen, parsePersonDate, PeopleDates, titleParts } from "./dates.ts";
import type { PeopleLink } from "../memory/tools.ts";

export class People implements PeopleLink, PeopleHook {
  readonly dates: PeopleDates;

  constructor(
    private cal: JarvisCalendar,
    private userName: () => string | undefined,
    private clock: () => number = Date.now,
  ) {
    this.dates = new PeopleDates(cal, userName, clock);
  }

  parse(text: string) {
    return parsePersonDate(text, this.clock(), this.cal.zone(), this.userName());
  }

  /** calendar add of "Alex's birthday" on a day: add it as Alex's yearly date, or move the one there. */
  addDate(title: string, day: Ymd): ToolResult | null {
    const parts = titleParts(title);
    if (!parts) return null;
    const person = parts.person.replace(/^(my|the user's)\s+/i, "");
    const r = this.dates.set({ person: person ? person.charAt(0).toUpperCase() + person.slice(1) : "", label: parts.label, month: day.m, day: day.d });
    const t = r.hit.date.title;
    if (r.what === "same") return { text: `${t} is already on Argus's calendar: ${hitWhen(r.hit)}, every year.`, noActivity: true };
    return {
      text: `${r.what === "added" ? "Added" : "Moved"} "${t}" ${r.what === "added" ? "to" : "on"} Argus's calendar: all day, every year; next ${hitWhen(r.hit)}.`,
      summary: `${r.what === "added" ? "Added" : "Moved"} ${t} (yearly)`,
      ...(r.undo ? { undo: r.undo } : {}),
    };
  }

  rpc(h: Hub, activity: ActivityLog): void {
    h.rpc("people.dates", () => this.dates.list().map((x) => x.date));
    h.rpc("people.setDate", (p) => {
      const month = Number(p?.month);
      const day = Number(p?.day);
      const year = p?.year === null ? null : p?.year === undefined ? undefined : Number(p.year);
      if (year !== null && year !== undefined && !(year >= 1900 && year <= 2200)) throw new Error("That year doesn't look right.");
      if (p?.eventId) {
        const r = this.dates.edit(String(p.eventId), { month, day, year, ...(typeof p.person === "string" ? { person: p.person } : {}), ...(typeof p.label === "string" ? { label: p.label } : {}) });
        const activityId = activity.record({ tool: "calendar", label: `Changed ${r.hit.date.title}`, risk: "safe", status: "done", undo: r.undo }).id;
        return { date: r.hit.date, activityId };
      }
      const person = String(p?.person ?? "").trim();
      const label = String(p?.label ?? "birthday").trim() || "birthday";
      if (!(month >= 1 && month <= 12 && day >= 1 && day <= 31)) throw new Error("That isn't a real date.");
      const r = this.dates.set({ person, label, month, day, ...(typeof year === "number" ? { year } : {}) });
      const activityId = r.undo ? activity.record({ tool: "calendar", label: `${r.what === "added" ? "Added" : "Changed"} ${dateTitle(r.hit.date.person, r.hit.date.label)}`, risk: "safe", status: "done", undo: r.undo }).id : undefined;
      return { date: r.hit.date, ...(activityId ? { activityId } : {}) };
    });
    h.rpc("people.deleteDate", (p) => {
      const r = this.dates.remove(String(p?.eventId ?? ""));
      const activityId = activity.record({ tool: "calendar", label: `Deleted ${r.title}`, risk: "safe", status: "done", undo: r.undo }).id;
      return { ok: true as const, activityId };
    });
  }
}
