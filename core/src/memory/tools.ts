import { defineTool, ToolError, type ToolContext, type ToolDef, type UndoSpec } from "../tools/types.ts";
import type { MemoryItem } from "@jarvis/protocol";
import type { MemoryStore } from "./store.ts";
import { describeHit, hitWhen, type DateHit, type ParsedPersonDate, type PeopleDates } from "../people/dates.ts";
import { expandPeople, mentions, personTerms, relationOf } from "../people/names.ts";
import { projectRecall } from "./projects.ts";

const KINDS = ["fact", "preference", "person", "project", "note"];
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** What the memory tools need of people's dates (people/dates.ts). */
export interface PeopleLink {
  dates: PeopleDates;
  /** A birthday/anniversary sentence → its date, read in code. */
  parse(text: string): ParsedPersonDate | null;
}

/** A question about dates in general ("whose birthdays are coming up?", "any anniversaries soon?"). */
const DATES_Q = /\b(birthdays?|bdays?|anniversar(?:y|ies)|dates)\b/i;

/** Memories and dates about the people a query names (names, nicknames, relations). */
function peopleRecall(query: string, all: MemoryItem[], dates: DateHit[]): { memories: MemoryItem[]; dates: DateHit[] } {
  // A word counts as a person when it's a relation or written as a name somewhere (here or in a memory).
  const raw = personTerms(query);
  const named = new Set(all.flatMap((m) => [...m.text.matchAll(/\b[A-Z][a-z]+\b/g)].map((x) => x[0].toLowerCase())));
  const capsInQuery = new Set([...query.matchAll(/\b[A-Z][a-z]+\b/g)].map((x) => x[0].toLowerCase()));
  const terms = raw.filter((t) => relationOf(t) || named.has(t) || capsInQuery.has(t) || dates.some((d) => d.date.person.toLowerCase() === t));
  if (!terms.length) return { memories: [], dates: [] };
  const people = expandPeople(terms, all);
  return {
    memories: all.filter((m) => mentions(m.text, people)),
    dates: dates.filter((d) => d.date.person && mentions(d.date.person, people)),
  };
}

/** Where a memory saved by a tool call came from (MemoryItem.origin), from the turn it was saved in. */
export function memoryOrigin(ctx: Pick<ToolContext, "source" | "tainted">): string {
  if (ctx.source === "system") return "from a routine";
  if (ctx.tainted) return `after Argus read ${ctx.tainted}`;
  switch (ctx.source) {
    case "desktop-voice":
    case "pc-voice":
      return "by voice";
    case "phone-voice":
    case "phone-text":
    case "phone-share":
      return "from your phone";
    case "pc-text":
      return "from your other PC";
    default:
      return "typed";
  }
}

export function memoryTools(store: MemoryStore, people?: PeopleLink): ToolDef[] {
  return [
    defineTool({
      name: "remember",
      description:
        "Save a lasting fact about the user (preferences, people, projects, routines), one short third-person sentence per call.",
      parameters: {
        type: "object",
        properties: {
          text: { type: "string", description: "e.g. 'Sam's sister is called Emma.'" },
          kind: { type: "string", enum: KINDS, description: "Default fact." },
        },
        required: ["text"],
      },
      risk: "safe",
      // Safe from the user's own words; after outside text (a web page, an email, a message) it asks first, so
      // what someone else wrote can't become a lasting memory without the user seeing it.
      check: (_a, ctx) => (ctx.tainted ? { risk: "risky" } : undefined),
      confirm: (a) => ({ title: "Remember this?", detail: a.text }),
      label: () => "Saving to memory",
      async run(a: { text: string; kind?: string }, ctx) {
        const origin = memoryOrigin(ctx);
        const pd = people?.parse(a.text);
        if (!pd || !people) {
          const r = await store.add(a.text, (a.kind ?? "fact") as "fact", "explicit", { origin });
          if (r.replaced) return { text: `Saved: "${r.item.text}" (it replaces "${r.replaced}")`, summary: `Remembered: ${r.item.text}` };
          if (!r.created) return `Already known (kept as: "${r.item.text}")`;
          return { text: `Saved: "${r.item.text}"`, summary: `Remembered: ${r.item.text}`, undo: { kind: "memory", id: r.item.id } };
        }
        // A birthday or anniversary: a yearly date on the calendar, and the sentence (an older one with another day goes).
        const d = people.dates.set(pd);
        const key = people.dates.keyOf(pd.person, pd.label);
        const stale = store.list().filter((m) => {
          const q = people.parse(m.text);
          return q && people.dates.keyOf(q.person, q.label) === key && (q.month !== pd.month || q.day !== pd.day);
        });
        for (const m of stale) store.delete(m.id);
        const r = await store.add(a.text, "person", "explicit", { origin });
        const undo: UndoSpec[] = [];
        if (d.undo) undo.push(d.undo);
        if (stale.length) undo.push({ kind: "memory_restore", items: stale });
        if (r.created) undo.push({ kind: "memory", id: r.item.id });
        const day = `${d.hit.day.d} ${MONTHS[d.hit.day.m - 1]}`;
        const cal =
          d.what === "added"
            ? `Added ${d.hit.date.title} to the calendar (every year, next: ${hitWhen(d.hit)}).`
            : d.what === "moved"
              ? `Moved ${d.hit.date.title} to ${day} on the calendar (it was there with another day).`
              : `${d.hit.date.title} was already on the calendar (${day}).`;
        return {
          text: `Saved: "${r.item.text}" ${cal}`,
          summary: d.what === "same" ? `Remembered: ${r.item.text}` : `${d.what === "added" ? "Added" : "Moved"} ${d.hit.date.title} (${day}, yearly)`,
          ...(undo.length ? { undo: undo.length === 1 ? undo[0] : { kind: "multi" as const, items: undo } } : {}),
        };
      },
    }),
    defineTool({
      name: "recall",
      description: "Search long-term memory for facts about the user.",
      parameters: {
        type: "object",
        properties: { query: { type: "string" }, limit: { type: "integer", description: "Default 5." } },
        required: ["query"],
      },
      risk: "safe",
      label: () => "Searching memory",
      async run(a: { query: string; limit?: number }) {
        const limit = Math.min(15, a.limit ?? 5);
        const hits = await store.search(a.query, limit, 0.3);
        const lines = hits.map((h) => h.text);
        let dateLines: string[] = [];
        // A project named in the question: everything about it (status, people), like people below.
        for (const m of projectRecall(a.query, store.list()).slice(0, 10)) if (!lines.includes(m.text)) lines.push(m.text);
        if (people) {
          const all = store.list();
          const dates = people.dates.list();
          const p = peopleRecall(a.query, all, dates);
          // Everything about the people named, then the closest other matches.
          for (const m of p.memories.slice(0, 10)) if (!lines.includes(m.text)) lines.push(m.text);
          let ds = p.dates;
          if (!ds.length && DATES_Q.test(a.query)) {
            const label = /anniversar/i.test(a.query) ? "anniversary" : /birthday|bday/i.test(a.query) ? "birthday" : "";
            const pool = label ? dates.filter((d) => d.date.label.endsWith(label)) : dates;
            ds = pool.filter((d) => d.daysAway <= 60);
            if (!ds.length) ds = pool.slice(0, 3);
          }
          dateLines = ds.slice(0, 8).map(describeHit);
        }
        if (!lines.length && !dateLines.length) return "Nothing relevant in memory.";
        const out = lines.slice(0, limit + 10).map((t) => `- ${t}`);
        if (dateLines.length) out.push(`Dates (Argus's calendar):`, ...dateLines.map((d) => `- ${d}`));
        return out.join("\n");
      },
    }),
    defineTool({
      name: "forget",
      description: "Delete the memory closest to the description; returns what was deleted.",
      parameters: { type: "object", properties: { query: { type: "string" } }, required: ["query"] },
      risk: "safe",
      label: () => "Forgetting",
      async run(a: { query: string }) {
        const hits = await store.search(a.query, 3, 0.45);
        if (!hits.length) throw new ToolError("No memory matches that closely enough.");
        const top = hits[0];
        // Forget all near-equal matches (e.g. duplicates phrased differently).
        const gone = hits.filter((h) => h.score >= top.score - 0.05);
        const removed = gone.map((h) => store.get(h.id)).filter((m) => m != null);
        for (const h of gone) store.delete(h.id);
        const what = gone.map((g) => `"${g.text}"`).join(", ");
        // A forgotten birthday/anniversary leaves the calendar too.
        const undo: UndoSpec[] = [{ kind: "memory_restore", items: removed }];
        let cal = "";
        for (const m of removed) {
          const q = people?.parse(m.text);
          const hit = q && people!.dates.find(q.person, q.label);
          if (!hit) continue;
          const r = people!.dates.remove(hit.date.eventId);
          undo.push(r.undo);
          cal += ` Took ${r.title} off the calendar.`;
        }
        return { text: `Forgot: ${what}${cal ? `.${cal}` : ""}`, summary: `Forgot ${what}`, undo: undo.length === 1 ? undo[0] : { kind: "multi", items: undo } };
      },
    }),
  ];
}
