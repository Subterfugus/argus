/**
 * "What did I miss?" for a conversation or group chat: a structured digest the model turns into a short
 * summary. Generic over any thread: a list of { from, time, text } (phone chats here; email threads can use
 * the same function). Plain rules, no extra model call: who wrote how much, questions aimed at the user,
 * decisions and plans, and whether the thread is waiting on the user. The model writes the prose.
 */

export interface ThreadMessage {
  from: string;
  /** Epoch ms. */
  time: number;
  text: string;
  /** Written by the user themself. */
  mine?: boolean;
}

export interface ThreadDigest {
  count: number;
  from: number;
  to: number;
  people: { name: string; count: number }[];
  /** Questions to the user (named, or in a one-to-one chat), oldest first. */
  questions: ThreadMessage[];
  /** Plans and decisions ("let's…", "we'll…", "booked", "agreed", times and dates). */
  decisions: ThreadMessage[];
  /** The last message isn't the user's and asks or mentions them. */
  needsReply: boolean;
  /** Messages worth reading in full (the ones above plus links and long ones), oldest first, capped. */
  highlights: ThreadMessage[];
}

const QUESTION = /\?\s*$|\?["')\]]?\s|^(can|could|would|will|are|is|do|does|did|have|has|should|shall|any(one|body)?|who|what|when|where|why|how)\b[^.!]*$/i;
const DECISION =
  /\b(let'?s|we('| wi)ll|we('| a)re going|decided|agreed|booked|confirmed|reserved|settled|plan is|going with|see you (at|on|tomorrow|tonight)|meet(ing)? (at|on)|moved to|cancel(l?ed)?|postponed|rescheduled|deadline|due (on|by)|is on for)\b/i;
const WHEN = /\b(\d{1,2}(:\d{2})?\s?(am|pm)|\d{1,2}:\d{2}|tonight|tomorrow|today|(mon|tues|wednes|thurs|fri|satur|sun)day|next week|this weekend)\b/i;
const LINK = /https?:\/\/\S+/i;

/** The user's name (or a nickname, or an @mention of it) appears in the text as a word. */
function named(text: string, me: string[]): boolean {
  const t = text.toLowerCase();
  return me.some((n) => n && new RegExp(`(^|[^\\p{L}])@?${n.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}([^\\p{L}]|$)`, "u").test(t));
}

/** A question meant for the user: it names them, or it's a one-to-one chat, or it says "you" to one person. */
function aimedAt(text: string, me: string[], oneToOne: boolean): boolean {
  const t = text.toLowerCase();
  if (named(t, me)) return true;
  return oneToOne || /\b(you|your|u)\b/i.test(t) && /\?/.test(t) && !/\b(you (all|guys)|anyone|anybody|everyone)\b/i.test(t);
}

/**
 * Digest a thread. `me` = the user's names (first name, nicknames); `group` = more than two people (a
 * one-to-one chat counts every question as aimed at the user).
 */
export function digestThread(msgs: ThreadMessage[], opts: { me?: string[]; group?: boolean; maxHighlights?: number } = {}): ThreadDigest {
  const list = msgs.filter((m) => m && m.text?.trim()).sort((a, b) => a.time - b.time);
  const me = (opts.me ?? []).map((s) => s.trim()).filter(Boolean);
  const others = new Map<string, number>();
  for (const m of list) if (!m.mine) others.set(m.from, (others.get(m.from) ?? 0) + 1);
  const group = opts.group ?? others.size > 1;
  const questions: ThreadMessage[] = [];
  const decisions: ThreadMessage[] = [];
  const keep = new Set<ThreadMessage>();
  for (const m of list) {
    if (m.mine) continue;
    const t = m.text.trim();
    if (QUESTION.test(t) && aimedAt(t, me, !group)) {
      questions.push(m);
      keep.add(m);
    }
    if (DECISION.test(t) || (WHEN.test(t) && /\b(at|on|by|until|from)\b/i.test(t))) {
      decisions.push(m);
      keep.add(m);
    }
    if (LINK.test(t) || t.length > 220 || me.some((n) => n && t.toLowerCase().includes(n.toLowerCase()))) keep.add(m);
  }
  const last = list[list.length - 1];
  // Answered already: the user wrote after the question.
  const lastMine = Math.max(0, ...list.filter((m) => m.mine).map((m) => m.time));
  const openQs = questions.filter((q) => q.time > lastMine);
  const needsReply = !!last && !last.mine && (openQs.length > 0 || named(last.text, me));
  const max = opts.maxHighlights ?? 25;
  let highlights = list.filter((m) => keep.has(m));
  // Room left: the latest messages give the current state of the chat.
  if (highlights.length < max) {
    const tail = list.filter((m) => !keep.has(m) && !m.mine).slice(-(max - highlights.length));
    highlights = [...highlights, ...tail].sort((a, b) => a.time - b.time);
  }
  if (highlights.length > max) highlights = highlights.slice(-max);
  return {
    count: list.length,
    from: list[0]?.time ?? 0,
    to: last?.time ?? 0,
    people: [...others.entries()].map(([name, count]) => ({ name, count })).sort((a, b) => b.count - a.count),
    questions: openQs,
    decisions,
    needsReply,
    highlights,
  };
}

const clock = (ms: number, now: number) => {
  const d = new Date(ms);
  const t = d.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });
  return now - ms < 20 * 3600_000 && new Date(now).getDate() === d.getDate() ? t : `${d.toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short" })} ${t}`;
};
const line = (m: ThreadMessage, now: number) => `- ${clock(m.time, now)} ${m.from}: ${m.text.replace(/\s+/g, " ").trim().slice(0, 400)}`;

/** The digest as text for the model, ending with how to write the summary. */
export function formatDigest(title: string, d: ThreadDigest, now = Date.now(), voice = false): string {
  if (!d.count) return `Nothing new in ${title}.`;
  const out = [
    `${title}: ${d.count} message${d.count === 1 ? "" : "s"} from ${d.people.map((p) => `${p.name} (${p.count})`).join(", ") || "nobody else"}, ${clock(d.from, now)} to ${clock(d.to, now)}.`,
  ];
  if (d.questions.length) out.push("Questions for the user (not answered yet):", ...d.questions.slice(-8).map((m) => line(m, now)));
  if (d.decisions.length) out.push("Plans and decisions:", ...d.decisions.slice(-8).map((m) => line(m, now)));
  out.push(d.needsReply ? "Waiting on the user: yes, the last message is to them." : "Waiting on the user: no.");
  out.push("Messages (oldest first):", ...d.highlights.map((m) => line(m, now)));
  out.push(
    voice
      ? "Summarise in two to four spoken sentences: the gist, who wants what from the user, anything decided, and whether they need to reply. Don't read messages out word for word."
      : "Summarise briefly: the gist in a line, then who said what that matters, questions for the user, decisions, and anything needing a reply. Don't quote everything.",
  );
  return out.join("\n");
}

/**
 * Messages from phone_messages' text ("Family (WhatsApp group) — reply: …" then "- 5 min ago, Alex: text"),
 * for phones whose app doesn't return JSON yet. Times are rebuilt from the "ago" phrases.
 */
export function parsePhoneMessages(text: string, now = Date.now()): { chat: string; app: string; group: boolean; messages: ThreadMessage[] }[] {
  const out: { chat: string; app: string; group: boolean; messages: ThreadMessage[] }[] = [];
  let cur: (typeof out)[number] | null = null;
  for (const raw of text.split(/\r?\n/)) {
    const head = raw.match(/^(.+?) \((.+?)\) — /);
    if (head) {
      const kind = head[2];
      cur = { chat: head[1], app: kind.replace(/ group$|, text$/, ""), group: / group$/.test(kind), messages: [] };
      out.push(cur);
      continue;
    }
    const m = raw.match(/^- (just now|\d+ min ago|\d+ h ago|yesterday|\d+ days ago)(?:, ([^:]+))?: (.*)$/);
    if (!m || !cur) continue;
    const ago = m[1];
    const n = Number(ago.match(/\d+/)?.[0] ?? 0);
    const ms = ago === "just now" ? 0 : ago.includes("min") ? n * 60_000 : ago.includes(" h ") ? n * 3600_000 : ago === "yesterday" ? 24 * 3600_000 : n * 86_400_000;
    cur.messages.push({ from: m[2]?.trim() || cur.chat, time: now - ms, text: m[3] });
  }
  return out;
}
