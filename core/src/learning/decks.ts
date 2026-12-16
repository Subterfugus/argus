/**
 * Spaced-repetition study decks (SM-2), stored in jarvis.db (so they're in the daily backups). Tables are made
 * here with CREATE IF NOT EXISTS rather than as a numbered migration, so this module stays self-contained.
 *
 * SM-2 (SuperMemo 2): each card has an ease factor (EF, from 2.5, never below 1.3), a repetition count and an
 * interval. A grade of 3–5 (right) moves it to 1 day, then 6 days, then interval × EF; a grade below 3 (wrong)
 * starts it again (due in 10 minutes, so it comes back in the same session). EF moves with each grade.
 */
import type { StudyDeckInfo } from "@jarvis/protocol";
import type { Db } from "../db.ts";
import { shortId } from "../util/misc.ts";

export const DAY_MS = 86_400_000;
const RELEARN_MS = 10 * 60_000;
/** The longest interval (100 years, Anki's own cap). EF has no ceiling, so ~16 right answers in a row (timed quizzes
 *  re-ask cards ahead of time) put a card 184 million days out, past what a Date can hold. */
export const MAX_INTERVAL_DAYS = 36_500;
export const MAX_CARDS_PER_DECK = 500;
export const MAX_DECKS = 100;

export interface Card {
  id: string;
  deckId: string;
  front: string;
  back: string;
  ef: number;
  intervalDays: number;
  reps: number;
  lapses: number;
  dueAt: number;
  /** Never reviewed yet. */
  isNew: boolean;
  lastGrade: number | null;
}

export interface Sm2State {
  ef: number;
  intervalDays: number;
  reps: number;
  lapses: number;
}

/** One SM-2 step. `grade` 0–5 (0 = blank, 3 = right with effort, 5 = instant). Returns the new state and how long until it's due. */
export function sm2(s: Sm2State, grade: number): Sm2State & { dueInMs: number } {
  const q = Math.max(0, Math.min(5, Math.round(grade)));
  const ef = Math.max(1.3, s.ef + (0.1 - (5 - q) * (0.08 + (5 - q) * 0.02)));
  if (q < 3) return { ef, intervalDays: 0, reps: 0, lapses: s.lapses + 1, dueInMs: RELEARN_MS };
  const reps = s.reps + 1;
  const intervalDays = reps === 1 ? 1 : reps === 2 ? 6 : Math.min(MAX_INTERVAL_DAYS, Math.round(Math.max(1, s.intervalDays) * ef * 10) / 10);
  return { ef, intervalDays, reps, lapses: s.lapses, dueInMs: intervalDays * DAY_MS };
}

interface CardRow {
  id: string;
  deck_id: string;
  front: string;
  back: string;
  ef: number;
  interval_days: number;
  reps: number;
  lapses: number;
  due_at: number;
  reviewed_at: number | null;
  last_grade: number | null;
}

const toCard = (r: CardRow): Card => ({
  id: r.id,
  deckId: r.deck_id,
  front: r.front,
  back: r.back,
  ef: Number(r.ef),
  intervalDays: Number(r.interval_days),
  reps: Number(r.reps),
  lapses: Number(r.lapses),
  dueAt: Number(r.due_at),
  isNew: r.reviewed_at == null,
  lastGrade: r.last_grade == null ? null : Number(r.last_grade),
});

const clean = (s: unknown, max: number) => String(s ?? "").replace(/\s+/g, " ").trim().slice(0, max);
/** Loose deck name key: "Spanish verbs" = "spanish verbs deck". */
export const deckKey = (s: string) =>
  s
    .toLowerCase()
    .replace(/\b(deck|cards?|flashcards?|quiz)\b/g, "")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();

export class DeckStore {
  onChange: (decks: StudyDeckInfo[]) => void = () => {};

  constructor(
    private db: Db,
    private now: () => number = Date.now,
  ) {
    db.sql.exec(`
      CREATE TABLE IF NOT EXISTS study_decks (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        key TEXT NOT NULL UNIQUE,
        source TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        last_studied_at INTEGER
      );
      CREATE TABLE IF NOT EXISTS study_cards (
        id TEXT PRIMARY KEY,
        deck_id TEXT NOT NULL REFERENCES study_decks(id) ON DELETE CASCADE,
        front TEXT NOT NULL,
        back TEXT NOT NULL,
        ef REAL NOT NULL DEFAULT 2.5,
        interval_days REAL NOT NULL DEFAULT 0,
        reps INTEGER NOT NULL DEFAULT 0,
        lapses INTEGER NOT NULL DEFAULT 0,
        due_at INTEGER NOT NULL,
        reviewed_at INTEGER,
        last_grade INTEGER,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS study_cards_due ON study_cards(deck_id, due_at);
    `);
  }

  private emit(): void {
    try {
      this.onChange(this.decks());
    } catch {}
  }

  /** The deck a name means (exact key, then one key containing the other). */
  find(name: string): StudyDeckInfo | undefined {
    const k = deckKey(name);
    if (!k) return undefined;
    const all = this.decks();
    return all.find((d) => deckKey(d.name) === k) ?? all.find((d) => deckKey(d.name).includes(k) || k.includes(deckKey(d.name)));
  }

  get(id: string): StudyDeckInfo | undefined {
    return this.decks().find((d) => d.id === id);
  }

  decks(): StudyDeckInfo[] {
    const now = this.now();
    const rows = this.db.all<{ id: string; name: string; source: string; created_at: number; last_studied_at: number | null; cards: number; due: number; learned: number; next: number | null }>(
      `SELECT d.id, d.name, d.source, d.created_at, d.last_studied_at,
         count(c.id) AS cards,
         sum(CASE WHEN c.due_at <= ? THEN 1 ELSE 0 END) AS due,
         sum(CASE WHEN c.interval_days >= 6 THEN 1 ELSE 0 END) AS learned,
         min(c.due_at) AS next
       FROM study_decks d LEFT JOIN study_cards c ON c.deck_id = d.id
       GROUP BY d.id ORDER BY coalesce(d.last_studied_at, d.created_at) DESC`,
      now,
    );
    return rows.map((r) => ({
      id: r.id,
      name: r.name,
      source: r.source,
      cards: Number(r.cards),
      due: Number(r.due ?? 0),
      learned: Number(r.learned ?? 0),
      createdAt: Number(r.created_at),
      ...(r.last_studied_at ? { lastStudiedAt: Number(r.last_studied_at) } : {}),
      ...(r.next != null ? { nextDue: Number(r.next) } : {}),
    }));
  }

  /** Make a deck, or add to the one with that name. Cards already in it (same front) are skipped. */
  addCards(name: string, source: string, cards: { front: unknown; back: unknown }[]): { deck: StudyDeckInfo; added: number; created: boolean } {
    const deckName = clean(name, 80);
    if (!deckKey(deckName)) throw new Error("The deck needs a name.");
    const good = cards.map((c) => ({ front: clean(c?.front, 400), back: clean(c?.back, 600) })).filter((c) => c.front && c.back);
    let deck = this.find(deckName);
    const created = !deck;
    const now = this.now();
    let added = 0;
    this.db.tx(() => {
      if (!deck) {
        if (this.decks().length >= MAX_DECKS) throw new Error(`There are already ${MAX_DECKS} decks; delete one first.`);
        const id = shortId("deck_");
        this.db.run("INSERT INTO study_decks(id, name, key, source, created_at) VALUES(?, ?, ?, ?, ?)", id, deckName, deckKey(deckName), clean(source, 300) || "topic", now);
        deck = { id, name: deckName, source, cards: 0, due: 0, learned: 0, createdAt: now };
      }
      const have = new Set(this.db.all<{ front: string }>("SELECT front FROM study_cards WHERE deck_id = ?", deck.id).map((r) => r.front.toLowerCase()));
      let count = have.size;
      for (const c of good) {
        if (have.has(c.front.toLowerCase()) || count >= MAX_CARDS_PER_DECK) continue;
        have.add(c.front.toLowerCase());
        // New cards are due now, in the order given (a millisecond apart, all just before now, keeps that order).
        this.db.run("INSERT INTO study_cards(id, deck_id, front, back, due_at, created_at) VALUES(?, ?, ?, ?, ?, ?)", shortId("card_"), deck.id, c.front, c.back, now - MAX_CARDS_PER_DECK + count, now);
        added++;
        count++;
      }
    });
    this.emit();
    return { deck: this.get(deck!.id)!, added, created };
  }

  deleteDeck(id: string): boolean {
    const ok = this.db.run("DELETE FROM study_decks WHERE id = ?", id).changes > 0;
    if (ok) this.emit();
    return ok;
  }

  card(id: string): Card | undefined {
    const r = this.db.get<CardRow>("SELECT * FROM study_cards WHERE id = ?", id);
    return r ? toCard(r) : undefined;
  }

  /**
   * The next card to study: the most overdue review first, then new cards (in order), skipping `exclude`
   * (asked already this session). `ahead` = also cards not yet due (a timed session that ran out of due ones).
   */
  next(deckId: string, exclude: Set<string> = new Set(), ahead = false): Card | undefined {
    const now = this.now();
    const rows = this.db.all<CardRow>(
      `SELECT * FROM study_cards WHERE deck_id = ? ${ahead ? "" : "AND due_at <= ?"} ORDER BY (reviewed_at IS NULL), due_at LIMIT 60`,
      ...(ahead ? [deckId] : [deckId, now]),
    );
    const r = rows.find((x) => !exclude.has(x.id));
    return r ? toCard(r) : undefined;
  }

  /** Record an answer (SM-2). */
  review(cardId: string, grade: number): Card {
    const c = this.card(cardId);
    if (!c) throw new Error("That card no longer exists.");
    const s = sm2(c, grade);
    const now = this.now();
    this.db.run(
      "UPDATE study_cards SET ef = ?, interval_days = ?, reps = ?, lapses = ?, due_at = ?, reviewed_at = ?, last_grade = ? WHERE id = ?",
      s.ef,
      s.intervalDays,
      s.reps,
      s.lapses,
      now + s.dueInMs,
      now,
      Math.round(grade),
      cardId,
    );
    this.db.run("UPDATE study_decks SET last_studied_at = ? WHERE id = ?", now, c.deckId);
    this.emit();
    return this.card(cardId)!;
  }

  /** Cards due now across all decks, by deck. */
  dueSummary(): { total: number; decks: { name: string; due: number }[] } {
    const decks = this.decks()
      .filter((d) => d.due > 0)
      .map((d) => ({ name: d.name, due: d.due }));
    return { total: decks.reduce((n, d) => n + d.due, 0), decks };
  }
}
