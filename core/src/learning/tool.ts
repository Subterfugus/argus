/**
 * The `study` tool: tutor and quiz by voice or chat, on spaced-repetition decks (decks.ts).
 *
 * The model does the talking (explain, ask, judge the answer); the tool keeps the cards, the schedule and the
 * session: which card is next, how long is left ("quiz me for 10 minutes on X"), and how the user is doing,
 * so the model can adapt (explain again after misses, go harder after a run of right answers).
 */
import type { StudyDeckInfo } from "@jarvis/protocol";
import { defineTool, ToolError, type ToolDef } from "../tools/types.ts";
import { truncate } from "../util/misc.ts";
import { DAY_MS, type Card, type DeckStore } from "./decks.ts";

interface Session {
  deckId: string;
  startedAt: number;
  endsAt?: number;
  asked: Set<string>;
  right: number;
  wrong: number;
  /** +n = n right in a row, -n = n wrong in a row. */
  streak: number;
  /** The card waiting for an answer. */
  pending?: string;
  /** Missed cards to ask again once `after` cards have been asked. */
  retry: { id: string; after: number }[];
}

const MAX_SESSIONS = 50;

const when = (ms: number, now: number) => {
  const d = Math.round((ms - now) / DAY_MS);
  if (ms <= now) return "now";
  if (ms - now < 3600_000) return "in a few minutes";
  if (d <= 0) return "later today";
  if (d === 1) return "tomorrow";
  return `in ${d} days`;
};

export function describeDecks(decks: StudyDeckInfo[], now = Date.now()): string {
  if (!decks.length) return "No study decks yet.";
  return decks
    .map((d) => `- ${d.name}: ${d.cards} cards, ${d.due} due${d.nextDue && !d.due ? ` (next ${when(d.nextDue, now)})` : ""}, ${d.learned} learned (${d.source})`)
    .join("\n");
}

const GRADES =
  "grade 0–5: 5 = right at once, 4 = right, 3 = right with effort or mostly right, 2 = wrong but close, 1 = wrong, 0 = no idea";

export class StudySessions {
  private sessions = new Map<string, Session>();

  constructor(
    private store: DeckStore,
    private now: () => number = Date.now,
  ) {}

  get(conversationId: string): Session | undefined {
    return this.sessions.get(conversationId);
  }

  start(conversationId: string, deckId: string, minutes?: number): Session {
    const now = this.now();
    const s: Session = { deckId, startedAt: now, asked: new Set(), right: 0, wrong: 0, streak: 0, retry: [], ...(minutes ? { endsAt: now + minutes * 60_000 } : {}) };
    this.sessions.delete(conversationId);
    this.sessions.set(conversationId, s);
    while (this.sessions.size > MAX_SESSIONS) this.sessions.delete(this.sessions.keys().next().value!);
    return s;
  }

  /** The chats with a session on this deck (a deleted deck ends them). */
  conversationsOn(deckId: string): string[] {
    return [...this.sessions].filter(([, s]) => s.deckId === deckId).map(([id]) => id);
  }

  end(conversationId: string): void {
    this.sessions.delete(conversationId);
  }

  /** The next card text for the model (or the session summary when time is up / nothing is left). */
  nextText(conversationId: string, voice: boolean): string {
    const s = this.sessions.get(conversationId);
    if (!s) throw new ToolError("No study session in this chat. Start one with action \"start\".");
    const deck = this.store.get(s.deckId);
    if (!deck) {
      this.end(conversationId);
      throw new ToolError("That deck was deleted.");
    }
    const now = this.now();
    const timeUp = s.endsAt !== undefined && now >= s.endsAt;
    // A timed session keeps going with cards not due yet once the due ones run out.
    let card: Card | undefined;
    if (!timeUp) {
      const r = s.retry.findIndex((x) => s.right + s.wrong >= x.after);
      if (r >= 0) card = this.store.card(s.retry.splice(r, 1)[0].id);
      card ??= this.store.next(s.deckId, s.asked) ?? (s.endsAt ? this.store.next(s.deckId, s.asked, true) : undefined);
      // Nothing else left: the missed ones once more.
      if (!card && s.retry.length) card = this.store.card(s.retry.shift()!.id);
    }
    if (!card) return this.summary(conversationId, deck, timeUp ? "Time's up." : "No more cards due in this deck.");
    s.asked.add(card.id);
    s.pending = card.id;
    const left = s.endsAt ? `, ${Math.max(1, Math.round((s.endsAt - now) / 60_000))} min left` : "";
    const lines = [
      `Card ${s.right + s.wrong + 1} of "${deck.name}" (${deck.due} due${left}). card_id=${card.id}`,
      `Ask: ${card.front}`,
      `Answer (don't say it until they've tried): ${card.back}`,
    ];
    lines.push(...this.coaching(s, card, voice));
    return lines.join("\n");
  }

  private coaching(s: Session, card: Card, voice: boolean): string[] {
    const out: string[] = [];
    if (s.right + s.wrong === 0 && card.isNew) out.push("New material: first explain the idea behind this card in two or three plain sentences, then ask.");
    else if (s.streak <= -2) out.push("They've missed two in a row: before asking, explain the idea behind the last ones again, more simply, with an example.");
    else if (s.streak >= 4) out.push("They're doing well: you may add a harder follow-up of your own after this card.");
    else if (card.lapses >= 3) out.push("They often miss this one: give a small hint if they hesitate.");
    out.push(`When they answer, call study action "answer" with this card_id and a ${GRADES}. Tell them briefly if they're right; if not, give the answer and why in a sentence. Then the result has the next card.`);
    if (voice) out.push("Voice: ask it naturally, no card numbers or ids.");
    return out;
  }

  /** Record the answer, and return what happened plus the next card. */
  answer(conversationId: string, cardId: string | undefined, grade: number, voice: boolean): string {
    const s = this.sessions.get(conversationId);
    const id = cardId || s?.pending;
    if (!id) throw new ToolError("Which card? Give card_id from the question.");
    const before = this.store.card(id);
    if (!before) throw new ToolError("That card no longer exists.");
    const c = this.store.review(id, grade);
    const right = grade >= 3;
    const next = when(c.dueAt, this.now());
    let head = `${right ? "Right" : "Not right"} (grade ${Math.round(grade)}). This card comes back ${next === "now" ? "in a few minutes" : next}.`;
    if (!s) return head;
    s.pending = undefined;
    if (right) {
      s.right++;
      s.streak = s.streak > 0 ? s.streak + 1 : 1;
    } else {
      s.wrong++;
      s.streak = s.streak < 0 ? s.streak - 1 : -1;
      // A missed card comes back in this session after a few others.
      if (!s.retry.some((x) => x.id === id)) s.retry.push({ id, after: s.right + s.wrong + 3 });
    }
    head += ` Session: ${s.right} right, ${s.wrong} wrong.`;
    return `${head}\n${this.nextText(conversationId, voice)}`;
  }

  summary(conversationId: string, deck: StudyDeckInfo, why: string): string {
    const s = this.sessions.get(conversationId);
    this.end(conversationId);
    const now = this.now();
    const fresh = this.store.get(deck.id) ?? deck;
    const total = (s?.right ?? 0) + (s?.wrong ?? 0);
    const mins = s ? Math.max(1, Math.round((now - s.startedAt) / 60_000)) : 0;
    const nextDue = fresh.due ? `${fresh.due} still due now` : fresh.nextDue ? `next review ${when(fresh.nextDue, now)}` : "nothing scheduled";
    return `${why} Session over: ${total} answered in ${mins} min, ${s?.right ?? 0} right. "${fresh.name}": ${fresh.learned} of ${fresh.cards} learned, ${nextDue}. Sum it up in a sentence or two (what went well, what to look at again).`;
  }
}

type StudyArgs = {
  action: "start" | "answer" | "add" | "decks" | "stop" | "delete";
  deck?: string;
  minutes?: number;
  cards?: { front: string; back: string }[];
  source?: string;
  card_id?: string;
  grade?: number;
};

export function studyTool(store: DeckStore, sessions: StudySessions): ToolDef {
  return defineTool<StudyArgs>({
    name: "study",
    description:
      "Tutor and quiz with spaced-repetition decks (kept on this PC). start: begin or resume a deck (minutes for a timed quiz; pass cards to make the deck). answer: grade the user's answer and get the next card. add: add cards. decks: list them. stop: end the session. delete: delete a deck (only when asked).",
    parameters: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["start", "answer", "add", "decks", "stop", "delete"] },
        deck: { type: "string", description: "Deck name, e.g. \"Spanish verbs\"." },
        minutes: { type: "integer", description: "start: quiz length (\"quiz me for 10 minutes\")." },
        cards: {
          type: "array",
          description: "8–20 cards: front = one question, back = its short answer. From a topic, a file the user named, or this chat.",
          items: { type: "object", properties: { front: { type: "string" }, back: { type: "string" } }, required: ["front", "back"] },
        },
        source: { type: "string", description: "Where the cards came from: \"topic\", \"file: <path>\" or \"chat\"." },
        card_id: { type: "string" },
        grade: { type: "integer", description: "answer: 0–5 (≥3 = right)." },
      },
      required: ["action"],
    },
    risk: "safe",
    // Deleting loses the cards and their schedule: asked like any other risky step.
    check: (a) => (a.action === "delete" ? { risk: "risky" } : undefined),
    confirm: (a) => ({ title: `Delete the study deck "${truncate(String(a.deck ?? ""), 40)}"?`, detail: "Its cards and review progress go with it." }),
    label: (a) =>
      a.action === "delete" ? `Deleting the deck ${truncate(String(a.deck ?? ""), 30)}` : a.action === "answer" ? "Marking the answer" : a.action === "decks" ? "Checking study decks" : a.action === "stop" ? "Ending the study session" : `Studying ${truncate(String(a.deck ?? ""), 30)}`,
    async run(a, ctx) {
      const conv = ctx.conversationId;
      switch (a.action) {
        case "decks":
          return { text: describeDecks(store.decks()), noActivity: true };
        case "stop": {
          const s = sessions.get(conv);
          if (!s) return { text: "No study session was running.", noActivity: true };
          const d = store.get(s.deckId);
          return { text: d ? sessions.summary(conv, d, "Stopped.") : "Stopped.", noActivity: true };
        }
        case "add": {
          if (!a.deck) throw new ToolError("Which deck?");
          if (!a.cards?.length) throw new ToolError("No cards given.");
          const r = store.addCards(a.deck, a.source ?? "topic", a.cards);
          return { text: `${r.created ? "Made" : "Added to"} "${r.deck.name}": ${r.added} new card${r.added === 1 ? "" : "s"}, ${r.deck.cards} in all.`, summary: `${r.created ? "Made study deck" : "Added cards to"} ${r.deck.name}` };
        }
        case "delete": {
          if (!a.deck) throw new ToolError("Which deck?");
          const d = store.find(a.deck);
          if (!d) {
            const all = store.decks();
            throw new ToolError(`No deck called "${a.deck}".${all.length ? ` Decks: ${all.map((x) => x.name).join(", ")}.` : " There are no decks."}`);
          }
          for (const id of sessions.conversationsOn(d.id)) sessions.end(id);
          store.deleteDeck(d.id);
          return { text: `Deleted the deck "${d.name}" (${d.cards} card${d.cards === 1 ? "" : "s"}).`, summary: `Deleted study deck ${d.name}` };
        }
        case "answer": {
          if (a.grade === undefined || !Number.isFinite(a.grade)) throw new ToolError(`Give a ${GRADES}.`);
          return { text: sessions.answer(conv, a.card_id, a.grade, ctx.voice), noActivity: true };
        }
        case "start": {
          let deck = a.deck ? store.find(a.deck) : undefined;
          let made = "";
          if (a.cards?.length) {
            if (!a.deck) throw new ToolError("Name the deck.");
            const r = store.addCards(a.deck, a.source ?? "topic", a.cards);
            deck = r.deck;
            made = r.created ? `Made the deck "${r.deck.name}" with ${r.added} cards. ` : r.added ? `Added ${r.added} cards to "${r.deck.name}". ` : "";
          }
          if (!deck) {
            const all = store.decks();
            if (!a.deck && all.length) {
              // "Let's study": the deck with the most due cards.
              deck = [...all].sort((x, y) => y.due - x.due)[0];
            } else {
              throw new ToolError(
                `No deck${a.deck ? ` called "${a.deck}"` : ""} yet. Call study start again with deck and 8–20 cards (front = a question, back = a short answer), made from what you know, the user's files (search_my_files / read_file) or this chat.${all.length ? ` Existing decks: ${all.map((d) => d.name).join(", ")}.` : ""}`,
              );
            }
          }
          const minutes = a.minutes ? Math.max(1, Math.min(120, Math.round(a.minutes))) : undefined;
          sessions.start(conv, deck.id, minutes);
          return { text: made + sessions.nextText(conv, ctx.voice), ...(made ? { summary: `Made study deck ${deck.name}` } : { noActivity: true }) };
        }
        default:
          throw new ToolError("Unknown action.");
      }
    },
  });
}
