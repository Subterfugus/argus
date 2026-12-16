/**
 * A list at a place: "remind me what's on my shopping list whenever I'm at Safeway" is an ordinary place reminder
 * (places.ts, watched by the phone's own geofence, once per visit with `every`) whose text names a list. This keeps
 * such a reminder's text current with the list ("Near Safeway: 6 things on Shopping: milk, eggs, bread +3"), so
 * the phone shows what's on it when it goes off, and pauses a repeating one while the list has nothing open (and
 * resumes it when something is added), so an empty list never pings. No phone change: the phone already shows a
 * place reminder's text and skips paused ones.
 *
 * Links live in db meta "placeLists" (timer id → list id, the words it was set with, and whether this paused it).
 */
import type { UserList } from "@jarvis/protocol";
import { listKey } from "./lists.ts";
import type { TimerChanges, TimerRow } from "./timers.ts";

export interface ListPlacesDeps {
  timers: { pending(): TimerRow[]; update(id: string, c: TimerChanges): TimerRow };
  lists: { all(): UserList[] };
  store: { load(): string | null | undefined; save(json: string): void };
  log?: { info(msg: string, data?: Record<string, unknown>): void };
}

interface Link {
  list: string;
  /** The reminder's own words when it was linked. */
  base: string;
  /** Paused here because the list was empty (only those are resumed here). */
  autoPaused?: boolean;
}

const LIST_PHRASE = [
  /\b([a-z][a-z' -]{1,30}?)\s+lists?\b/g, // "shopping list", "check the Costco list"
  /\bwhat'?s\s+on\s+(?:my\s+|the\s+|our\s+)?([a-z][a-z'-]{1,20}(?:\s+[a-z][a-z'-]{1,20})?)\b/g, // "what's on my groceries"
];
// Not "the <name>" alone: "pick up the kids" must not become a list called Kids.

/** The list a reminder's words name ("check the shopping list" → Shopping), or null. Only lists that exist. */
export function listNamed(label: string, lists: UserList[]): UserList | null {
  const t = label.toLowerCase().replace(/[’]/g, "'").trim();
  const byKey = new Map(lists.map((l) => [listKey(l.name), l] as const));
  const whole = byKey.get(listKey(t));
  if (whole && t.split(/\s+/).length <= 3) return whole;
  for (const re of LIST_PHRASE) {
    for (const m of t.matchAll(re)) {
      const phrase = m[1]!.replace(/^(?:my|the|our|a)\s+/, "").trim();
      // Longest first: "costco shopping" before "shopping".
      const words = phrase.split(/\s+/);
      for (let k = 0; k < words.length; k++) {
        const hit = byKey.get(listKey(words.slice(k).join(" ")));
        if (hit) return hit;
      }
    }
  }
  return null;
}

/** The reminder's text for a list at a place: "Near Safeway: 6 things on Shopping: milk, eggs, bread +3". */
export function listAtPlaceText(placeName: string, list: UserList): string {
  const open = list.items.filter((i) => !i.done);
  const where = placeName.split(",")[0]!.trim() || placeName;
  if (!open.length) return `Near ${where}: nothing on ${list.name}`;
  const shown = open.slice(0, 3).map((i) => i.text);
  const more = open.length - shown.length;
  const head = `Near ${where}: ${open.length === 1 ? "1 thing" : `${open.length} things`} on ${list.name}`;
  return `${head}: ${shown.join(", ")}${more > 0 ? ` +${more}` : ""}`.slice(0, 200);
}

export class ListPlaces {
  private busy = false;
  constructor(private d: ListPlacesDeps) {}

  private load(): Record<string, Link> {
    try {
      const j = JSON.parse(this.d.store.load() ?? "{}") as Record<string, Link>;
      return j && typeof j === "object" ? j : {};
    } catch {
      return {};
    }
  }

  /** Link new list reminders, refresh the text of linked ones, pause/resume repeating ones. Idempotent. */
  sync(): void {
    if (this.busy) return; // its own updates call back through timers.onChange
    this.busy = true;
    try {
      const links = this.load();
      const lists = this.d.lists.all();
      const byId = new Map(lists.map((l) => [l.id, l] as const));
      const pending = this.d.timers.pending().filter((t) => t.kind === "reminder" && t.place);
      const seen = new Set<string>();
      let dirty = false;
      for (const t of pending) {
        seen.add(t.id);
        let link = links[t.id];
        if (!link) {
          const l = listNamed(t.label, lists);
          if (!l) continue;
          link = links[t.id] = { list: l.id, base: t.label };
          dirty = true;
          this.d.log?.info("list linked to a place reminder", { id: t.id, list: l.name });
        }
        const list = byId.get(link.list);
        if (!list) {
          // The list was removed: the reminder gets its own words back and is left alone.
          delete links[t.id];
          dirty = true;
          if (t.label !== link.base) this.safeUpdate(t.id, { label: link.base, ...(link.autoPaused ? { paused: false } : {}) });
          continue;
        }
        const label = listAtPlaceText(t.place!.name, list);
        const empty = !list.items.some((i) => !i.done);
        const change: TimerChanges = {};
        if (t.label !== label) change.label = label;
        if (t.place!.every) {
          if (empty && !t.paused) {
            change.paused = true;
            link.autoPaused = true;
            dirty = true;
          } else if (!empty && t.paused && link.autoPaused) {
            change.paused = false;
            delete link.autoPaused;
            dirty = true;
          } else if (!t.paused && link.autoPaused) {
            delete link.autoPaused; // resumed by the user
            dirty = true;
          }
        }
        if (Object.keys(change).length) this.safeUpdate(t.id, change);
      }
      for (const id of Object.keys(links))
        if (!seen.has(id)) {
          delete links[id];
          dirty = true;
        }
      if (dirty) this.d.store.save(JSON.stringify(links));
    } finally {
      this.busy = false;
    }
  }

  private safeUpdate(id: string, c: TimerChanges): void {
    try {
      this.d.timers.update(id, c);
    } catch (e) {
      this.d.log?.info("list place reminder not updated", { id, err: String((e as Error)?.message ?? e) });
    }
  }
}
