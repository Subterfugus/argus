/**
 * Context reminders: "when I next sit at the PC", "when I open Spotify", "when I next talk to Sam", "after this
 * meeting". They are ordinary reminders (TimerInfo.context, kept by TimerService); this file reads the moment out of
 * what the user said and tells whether a moment has come. "When I get home" / "when I leave work" stay place
 * reminders (the phone's geofence). Pure functions.
 */
import type { ContextTrigger } from "@jarvis/protocol";

export type ContextSpec = Pick<ContextTrigger, "on" | "name">;

const tidy = (s: string) =>
  s
    .trim()
    .replace(/^(?:the|my)\s+/i, "")
    .replace(/[.!?,;:]+$/, "")
    .replace(/\s+(?:next|again|later|today|tomorrow)$/i, "")
    .trim();

/**
 * The moment in a `when` the user said, or null. Accepts the forms people use:
 * "when I next sit at the PC", "next time I'm at my desk", "when I open Spotify", "next time I talk to Sam",
 * "when I message Mom", "when Sam texts me", "after this meeting".
 */
export function contextFromText(text: string): ContextSpec | null {
  const t = text.trim().toLowerCase().replace(/[’]/g, "'").replace(/\s+/g, " ");
  const lead = String.raw`^(?:remind me\s+)?(?:when(?:ever)?|(?:the )?next time|once|as soon as)\s+`;
  if (/^after (?:this|the|my|our|the current) (?:meeting|call|standup|class|lecture)\b/.test(t)) return { on: "meeting-end" };
  if (new RegExp(`${lead}i(?:'m| am)?\\s*(?:next\\s+)?(?:sit (?:down )?at|get (?:back )?to|come back to|am back at|'m back at|back at|am at|'m at|at|log (?:in|on) to|use|turn on|start)\\s+(?:the |my )?(?:pc|computer|desk|desktop|laptop)\\b`).test(t))
    return { on: "pc" };
  const app = new RegExp(`${lead}i\\s+(?:next\\s+)?(?:open|start|launch|fire up|load|run|go into|go on)\\s+(.+)$`).exec(t);
  if (app) {
    const name = tidy(app[1]);
    if (name && !/^(?:the |my )?(?:pc|computer|door|fridge|mail|email|inbox)$/.test(name)) return { on: "app", name: original(text, name) };
  }
  const talk = new RegExp(`${lead}i\\s+(?:next\\s+)?(?:talk|speak|chat)\\s+(?:to|with)\\s+(.+)$`).exec(t) ?? new RegExp(`${lead}i\\s+(?:next\\s+)?(?:message|text|call|ring|phone|email|see|hear from|reply to)\\s+(.+)$`).exec(t);
  if (talk) {
    const name = tidy(talk[1]);
    if (name) return { on: "person", name: original(text, name) };
  }
  const they = new RegExp(`${lead}(.+?)\\s+(?:next\\s+)?(?:texts|messages|calls|rings|emails|writes to)\\s+me\\b`).exec(t);
  if (they) {
    const name = tidy(they[1]);
    if (name && name.split(" ").length <= 3) return { on: "person", name: original(text, name) };
  }
  return null;
}

/** The words as the user cased them ("spotify" found in "When I open Spotify" → "Spotify"). */
function original(text: string, lower: string): string {
  const i = text.toLowerCase().replace(/[’]/g, "'").replace(/\s+/g, " ").lastIndexOf(lower);
  const flat = text.replace(/\s+/g, " ");
  const got = i >= 0 ? flat.slice(i, i + lower.length) : lower;
  return got.charAt(0).toUpperCase() + got.slice(1);
}

/** What people call an app → its process name. */
const APP_ALIASES: Record<string, string[]> = {
  "vs code": ["code"],
  vscode: ["code"],
  "visual studio code": ["code"],
  word: ["winword"],
  "microsoft word": ["winword"],
  excel: ["excel"],
  powerpoint: ["powerpnt"],
  outlook: ["outlook", "olk"],
  teams: ["ms-teams", "teams"],
  edge: ["msedge"],
  chrome: ["chrome"],
  "google chrome": ["chrome"],
  firefox: ["firefox"],
  brave: ["brave"],
  steam: ["steam", "steamwebhelper"],
  discord: ["discord"],
  spotify: ["spotify"],
  slack: ["slack"],
  "file explorer": ["explorer"],
  explorer: ["explorer"],
  terminal: ["windowsterminal", "wt"],
  "t3 code": ["t3 code", "t3"],
};

const norm = (s: string) => s.toLowerCase().replace(/\.exe$/, "").replace(/[^a-z0-9+ ]+/g, " ").replace(/\s+/g, " ").trim();

/** Is the app in front (a process name like "Spotify.exe") the one the reminder names? */
export function appMatches(name: string, front: string | null | undefined, exact = false): boolean {
  if (!front) return false;
  const want = norm(name);
  const got = norm(front);
  if (!want || !got) return false;
  if ((APP_ALIASES[want] ?? []).includes(got)) return true;
  const a = want.replace(/ /g, "");
  const b = got.replace(/ /g, "");
  return a === b || (!exact && ((a.length >= 4 && b.startsWith(a)) || (b.length >= 4 && a.startsWith(b))));
}

/** Is this sender ("Sam Jones", "Mom") the person the reminder names ("Sam", "mom")? */
export function personMatches(name: string, who: string | null | undefined): boolean {
  if (!who) return false;
  const want = norm(name);
  const got = norm(who);
  if (!want || !got) return false;
  if (want === got) return true;
  const words = got.split(" ");
  const first = want.split(" ")[0];
  // "Sam" matches "Sam Jones"; "Sam Jones" matches "Sam".
  return words.includes(want) || (want.includes(" ") && words[0] === first) || got.startsWith(`${want} `);
}

/** The user is about to contact this person through Argus ("text Sam I'm late", "call Mom"). */
export function contactsPerson(userText: string, name: string): boolean {
  const t = norm(userText);
  const n = norm(name);
  if (!n || !t) return false;
  const verbs = /\b(text|message|msg|call|ring|phone|email|e mail|write to|reply to|tell|ask|send)\b/;
  if (!verbs.test(t)) return false;
  return new RegExp(`(^| )${n.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}( |$)`).test(t);
}
