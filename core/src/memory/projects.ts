/**
 * Projects as a kind of memory people-style: what the user is working on, its status and the people involved.
 * Built from "project" memories by plain rules (no model): the project's name, the latest status word, and the
 * names in it that are people Argus knows (person memories, relations). `recall` uses projectRecall to bring
 * everything about a project named in a question, the way people are recalled.
 */
import type { MemoryItem, ProjectView } from "@jarvis/protocol";
import { mentions, relationLinks, relationOf } from "../people/names.ts";

const STATUS: [ProjectView["status"], RegExp][] = [
  ["done", /\b(finished|completed?|done|shipped|launched|released|wrapped up|handed in|submitted)\b/i],
  ["blocked", /\b(blocked|stuck|waiting (on|for))\b/i],
  ["paused", /\b(paused|on hold|shelved|put aside|parked)\b/i],
  ["active", /\b(working on|started|starting|building|writing|planning|in progress|active|resumed|picking up)\b/i],
];

const NOT_A_NAME = new Set("the a an this that my his her their our new old big side main final first user user's sam".split(" "));

/** The project a memory is about ("Sam is building the Argus app" → "Argus app"; "Project Atlas is paused" → "Atlas"). */
export function projectName(text: string): string | null {
  const t = text.replace(/[’]/g, "'").trim();
  const pats: RegExp[] = [
    /["“]([^"”]{2,40})["”]/,
    /\b[Pp]roject (?:called |named )?([A-Z][\w.-]*(?: [A-Z][\w.-]*){0,2})/,
    /\b(?:the |a |an |their |his |her |my )?([A-Z][\w.-]*(?: [A-Z0-9][\w.-]*){0,2}) (?:project|app|website|site|book|thesis|paper|startup|game|course|class|renovation)\b/,
    /\b(?:working on|building|writing|making|developing|planning|leading|running) (?:the |a |an |their |his |her |my )?([A-Z][\w.-]*(?: [A-Za-z0-9][\w.-]*){0,3}?)(?=[,.;!?]| with\b| for\b| at\b| and\b| due\b| by\b|$)/,
    /\b(?:the |my )?([a-z]+(?: [a-z]+)?) project\b/i,
  ];
  for (const re of pats) {
    const m = t.match(re);
    const name = m?.[1]?.trim().replace(/[.,;:]+$/, "").replace(/^(the|a|an|my|our)\s+/i, "");
    if (name && !NOT_A_NAME.has(name.toLowerCase()) && name.length >= 2) return name;
  }
  return null;
}

export function projectStatus(text: string): ProjectView["status"] | null {
  for (const [s, re] of STATUS) if (re.test(text)) return s;
  return null;
}

const key = (s: string) => s.toLowerCase().replace(/\b(the|project|app)\b/g, "").replace(/[^a-z0-9]+/g, " ").trim();

/** People Argus knows: names written in person memories, plus the names linked to relations. */
function knownPeople(all: MemoryItem[], userName?: string): Set<string> {
  const out = new Set<string>();
  for (const m of all) {
    if (m.kind !== "person") continue;
    for (const [rel, name] of relationLinks(m.text)) {
      out.add(name.split(" ")[0]);
      if (!relationOf(rel)) out.add(rel);
    }
    for (const w of m.text.match(/\b[A-Z][a-z]+\b/g) ?? []) if (!NOT_A_NAME.has(w.toLowerCase())) out.add(w.toLowerCase());
  }
  if (userName) out.delete(userName.toLowerCase());
  return out;
}

/** Project memories grouped by project, newest first, each with its latest status and the people in it. */
export function projectsOf(all: MemoryItem[], userName?: string): ProjectView[] {
  const people = knownPeople(all, userName);
  const groups = new Map<string, { name: string; items: MemoryItem[] }>();
  for (const m of all) {
    if (m.kind !== "project") continue;
    const name = projectName(m.text) ?? "Other projects";
    const k = key(name) || name.toLowerCase();
    const g = groups.get(k) ?? { name, items: [] };
    g.items.push(m);
    // The longest spelling is usually the full name ("Argus app" over "Argus").
    if (name.length > g.name.length && name !== "Other projects") g.name = name;
    groups.set(k, g);
  }
  // Other memories that name a project (a person memory "Alex works with Sam on Atlas") join it.
  for (const m of all) {
    if (m.kind === "project") continue;
    for (const [k, g] of groups) {
      if (k && k !== "other projects" && new RegExp(`\\b${k.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`, "i").test(m.text)) g.items.push(m);
    }
  }
  const out: ProjectView[] = [];
  for (const g of groups.values()) {
    const items = [...g.items].sort((a, b) => b.createdAt - a.createdAt);
    let status: ProjectView["status"] = "active";
    for (const m of items) {
      const s = projectStatus(m.text);
      if (s) {
        status = s;
        break;
      }
    }
    const who = new Set<string>();
    for (const m of items) {
      for (const w of m.text.match(/\b[A-Z][a-z]+\b/g) ?? []) {
        const lw = w.toLowerCase();
        if (people.has(lw) && !key(g.name).split(" ").includes(lw)) who.add(w);
      }
    }
    out.push({ name: g.name, status, people: [...who], memoryIds: items.map((m) => m.id), notes: items.map((m) => m.text), updatedAt: Math.max(...items.map((m) => m.lastUsedAt ?? m.createdAt)) });
  }
  return out.sort((a, b) => b.updatedAt - a.updatedAt);
}

/** Everything about the projects a question names ("how's the Atlas project going?"), for recall. */
export function projectRecall(query: string, all: MemoryItem[]): MemoryItem[] {
  const projects = projectsOf(all);
  if (!projects.length) return [];
  const q = ` ${query.toLowerCase().replace(/[^a-z0-9]+/g, " ")} `;
  const hit = projects.filter((p) => {
    const k = key(p.name);
    return k && k !== "other projects" && q.includes(` ${k} `);
  });
  // "What am I working on?" / "my projects": every active project's newest note.
  if (!hit.length && /\b(projects?|working on|work on)\b/i.test(query)) {
    return projects
      .filter((p) => p.status !== "done")
      .slice(0, 6)
      .map((p) => all.find((m) => m.id === p.memoryIds[0]))
      .filter((m): m is MemoryItem => !!m);
  }
  const ids = new Set(hit.flatMap((p) => p.memoryIds));
  // And anything about the people of those projects that mentions the project too.
  const terms = new Set(hit.flatMap((p) => p.people.map((x) => x.toLowerCase())));
  return all.filter((m) => ids.has(m.id) || (terms.size > 0 && mentions(m.text, terms) && hit.some((p) => m.text.toLowerCase().includes(key(p.name)))));
}

