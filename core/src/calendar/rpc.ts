/**
 * calendar.* RPCs for Argus's own calendar (desktop Calendar page, phone Calendar screen). Changes made from a UI
 * are logged in Activity with undo, like the tool's.
 */
import type { CalendarEvent, RpcMethods } from "@jarvis/protocol";
import type { ActivityLog } from "../activity.ts";
import type { Hub } from "../server.ts";
import type { UndoSpec } from "../tools/types.ts";
import type { CalendarAlerts } from "./alerts.ts";
import { exportIcs } from "./export.ts";
import type { CalendarService } from "./feeds.ts";
import { freeSlots } from "./plan.ts";
import { changesFromInput, defFromInput, JarvisCalendar, type Scope } from "./store.ts";
import { OwnWrites, pcTime, rawAt } from "../sync-order.ts";

const SCOPES = new Set<Scope>(["one", "following", "all"]);
const scopeOf = (s: unknown): Scope | undefined => (SCOPES.has(s as Scope) ? (s as Scope) : undefined);
const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
const hm = (s: unknown, d: { hh: number; mm: number }) => {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(s ?? ""));
  return m && +m[1] <= 24 && +m[2] < 60 ? { hh: +m[1] % 24, mm: +m[2] } : d;
};

export function calendarRpc(h: Hub, svc: CalendarService, alerts: CalendarAlerts, activity: ActivityLog): void {
  const log = (label: string, undo: UndoSpec): string | undefined => {
    if (!undo || (undo.kind === "calendar_restore" && !undo.rows.length && !undo.created.length)) return undefined;
    return activity.record({ tool: "calendar", label, risk: "safe", status: "done", undo }).id;
  };
  const conflicts = (eventId: string, occurrence?: number): Promise<CalendarEvent[]> => svc.conflictsFor(eventId, occurrence).catch(() => []);
  // A phone replays offline edits in order, each with when it was made (`at`, `sentAt` for its clock): see
  // sync-order.ts for why the same device's own last write to a series never makes its next edit stale.
  const own = new OwnWrites();
  const key = (eventId: string) => `ev:${eventId}`;

  h.rpc("calendar.create", async (p, client) => {
    const inp = p?.event ?? {};
    const def = defFromInput(inp, svc.zone());
    if (inp.alerts === undefined) def.alerts = def.allDay ? [] : [15];
    const r = svc.jarvis.create(def, { key: typeof p?.key === "string" ? p.key : undefined, at: pcTime(p?.at, p?.sentAt) });
    const event = JarvisCalendar.view(r.instance);
    if (!r.existing) own.note(client?.device?.id, key(r.instance.eventId), svc.jarvis.changedAt(r.instance.eventId), rawAt(p?.at));
    const activityId = r.existing ? undefined : log(`Added ${event.title}`, r.undo);
    return { event, conflicts: await conflicts(event.eventId!), ...(activityId ? { activityId } : {}) };
  });

  h.rpc("calendar.update", async (p, client) => {
    const scope = scopeOf(p?.scope);
    // An occurrence named before the phone's own earlier edit moved or split the series: where it went.
    const at = pcTime(p?.at, p?.sentAt);
    const raw = rawAt(p?.at);
    const { eventId: id, occurrence: occ } = svc.jarvis.resolve(String(p?.eventId ?? ""), num(p?.occurrence), at, client?.device?.id);
    const cur = svc.jarvis.instance(id, occ);
    if (!cur) throw new Error("That occurrence isn't on the calendar any more.");
    const ch = changesFromInput(p?.changes ?? {}, cur.def);
    const device = client?.device?.id;
    const master = cur.eventId;
    const before = svc.jarvis.changedAt(master);
    const r = svc.jarvis.update(id, occ, scope, ch, own.order(device, key(master), before, at, raw));
    if (!r.kept) {
      own.note(device, key(master), svc.jarvis.changedAt(master), raw);
      // "This and following" made a new series: the phone's next edits of it are its own too.
      if (r.instance && r.instance.eventId !== master) own.note(device, key(r.instance.eventId), svc.jarvis.changedAt(r.instance.eventId), raw);
    }
    const event = r.instance ? JarvisCalendar.view(r.instance) : undefined;
    if (r.kept) return { ...(event ? { event } : {}), conflicts: [], kept: true as const };
    const activityId = log(`Changed ${event?.title ?? cur.def.title}${scope === "one" ? " (one occurrence)" : scope === "following" ? " (and following)" : ""}`, r.undo);
    return { ...(event ? { event } : {}), conflicts: event ? await conflicts(event.eventId!, scope === "one" ? event.occurrence : undefined) : [], ...(activityId ? { activityId } : {}) };
  });

  h.rpc("calendar.delete", (p, client) => {
    const scope = scopeOf(p?.scope);
    const at = pcTime(p?.at, p?.sentAt);
    const raw = rawAt(p?.at);
    const { eventId: id, occurrence: occ } = svc.jarvis.resolve(String(p?.eventId ?? ""), num(p?.occurrence), at, client?.device?.id);
    const device = client?.device?.id;
    const master = svc.jarvis.master(id).id;
    const before = svc.jarvis.changedAt(master);
    const r = svc.jarvis.remove(id, occ, scope, own.order(device, key(master), before, at, raw));
    if (r.kept) return { ok: true as const, kept: true as const };
    own.note(device, key(master), svc.jarvis.changedAt(master), raw);
    const activityId = log(`Deleted ${r.title}${r.what === "one" ? " (one occurrence)" : r.what === "following" ? " (and following)" : ""}`, r.undo);
    return { ok: true as const, ...(activityId ? { activityId } : {}) };
  });

  h.rpc("calendar.alerts", () => alerts.pending());

  h.rpc("calendar.free", async (p): Promise<RpcMethods["calendar.free"]["result"]> => {
    const from = num(p?.from);
    const to = num(p?.to);
    if (from === undefined || to === undefined || to <= from) throw new Error("Give from and to (epoch ms), to after from.");
    const end = Math.min(to, from + 62 * 86400_000);
    const ev = await svc.events(from - 86400_000, end + 86400_000);
    return freeSlots(ev, from, end, svc.zone(), { minutes: num(p?.minutes) ?? 30, dayStart: hm(p?.dayStart, { hh: 9, mm: 0 }), dayEnd: hm(p?.dayEnd, { hh: 18, mm: 0 }), notBefore: Date.now() });
  });

  h.rpc("calendar.export", () => {
    const now = new Date();
    const stamp = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
    return { filename: `Argus calendar ${stamp}.ics`, ics: exportIcs(svc.jarvis.allRows()) };
  });
}
