/**
 * Chat search (conversations.search) over the FTS5 indexes built in db.ts (v6): msg_fts holds what was said,
 * conv_fts the titles. Both are contentless, so snippets are cut here from the stored message text.
 */
import type { Db } from "./db.ts";

const WORD = /[\p{L}\p{N}]+/gu;
const MAX_TERMS = 8;
const DAY = 86_400_000;

/** Lowercased, accent-free form (matches the index's `unicode61 remove_diacritics 2`). */
export function fold(s: string): string {
  return s.normalize("NFD").replace(/\p{M}+/gu, "").toLowerCase();
}

/** The words of a query, folded, de-duplicated, at most MAX_TERMS. */
export function queryTerms(query: string): string[] {
  const out: string[] = [];
  for (const m of query.matchAll(WORD)) {
    const t = fold(m[0]);
    if (t && !out.includes(t)) out.push(t);
    if (out.length >= MAX_TERMS) break;
  }
  return out;
}

/** FTS5 MATCH expression: every word must appear, each as a prefix ("rem" finds "reminder"). */
export function ftsQuery(terms: string[]): string | null {
  return terms.length ? terms.map((t) => `"${t.replace(/"/g, "")}"*`).join(" ") : null;
}

/** Light markdown cleanup so snippets read as plain text. */
function plain(text: string): string {
  return text
    .replace(/```[^\n]*\n?/g, " ")
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\*\*|__|`+/g, "")
    .replace(/^\s{0,3}(#{1,6}|>|[-*+]|\d+\.)\s+/gm, "")
    .replace(/\s+/g, " ")
    .trim();
}

/** Word ranges in `text` that start with one of the folded terms. */
function matchRanges(text: string, terms: string[]): [number, number][] {
  const out: [number, number][] = [];
  for (const m of text.matchAll(WORD)) {
    const w = fold(m[0]);
    if (terms.some((t) => w.startsWith(t))) out.push([m.index, m.index + m[0].length]);
  }
  return out;
}

/**
 * About `width` characters of `text` around the first match, cut at word boundaries, with "…" where it was
 * cut, and the matched words as offsets into the result.
 */
export function makeSnippet(text: string, terms: string[], width = 160): { text: string; ranges: [number, number][] } {
  const t = plain(text);
  const all = matchRanges(t, terms);
  const first = all[0]?.[0] ?? 0;
  let start = 0;
  let end = t.length;
  if (t.length > width) {
    // Some context before the match, more after.
    start = Math.max(0, Math.min(first - Math.floor(width * 0.3), t.length - width));
    end = Math.min(t.length, start + width);
    if (start > 0) {
      const sp = t.indexOf(" ", start);
      if (sp >= 0 && sp < first) start = sp + 1;
    }
    if (end < t.length) {
      const sp = t.lastIndexOf(" ", end);
      if (sp > Math.max(start, first)) end = sp;
    }
  }
  const pre = start > 0 ? "…" : "";
  const body = t.slice(start, end);
  const ranges = all
    .filter(([a, b]) => a >= start && b <= end)
    .map(([a, b]): [number, number] => [a - start + pre.length, b - start + pre.length]);
  return { text: pre + body + (end < t.length ? "…" : ""), ranges };
}

export interface SearchRow {
  conversationId: string;
  messageId?: string;
  role?: "user" | "assistant";
  snippet?: { text: string; ranges: [number, number][] };
  titleMatch: boolean;
  matches: number;
  score: number;
}

/**
 * Chats whose messages or title contain every word of `query`, best first. Relevance is the best message's
 * BM25 (plus a title bonus and a little for more matching messages), scaled down gently with age so a recent
 * chat beats an equally good old one but a much better old one still wins.
 */
export function searchConversations(db: Db, query: string, opts: { limit?: unknown; offset?: unknown; now?: number } = {}): SearchRow[] {
  const terms = queryTerms(query);
  const match = ftsQuery(terms);
  if (!match) return [];
  const num = (v: unknown, d: number) => (typeof v === "number" && Number.isFinite(v) ? Math.floor(v) : d);
  const limit = Math.max(1, Math.min(100, num(opts.limit, 20)));
  const offset = Math.max(0, num(opts.offset, 0));
  const now = opts.now ?? Date.now();

  type Hit = { cid: string; u: number; mid?: string; role?: "user" | "assistant"; mr?: number; n: number; tr?: number };
  const hits = new Map<string, Hit>();
  // min(rank) makes SQLite take mid/role from the best-ranked message of each chat.
  for (const r of db.all<{ cid: string; u: number; mid: string; role: "user" | "assistant"; r: number; n: number }>(
    `SELECT m.conversation_id AS cid, c.updated_at AS u, m.id AS mid, m.role AS role, min(f.rank) AS r, count(*) AS n
     FROM msg_fts f JOIN messages m ON m.rowid = f.rowid JOIN conversations c ON c.id = m.conversation_id
     WHERE msg_fts MATCH ? GROUP BY m.conversation_id`,
    match,
  )) {
    hits.set(r.cid, { cid: r.cid, u: Number(r.u), mid: r.mid, role: r.role, mr: Number(r.r), n: Number(r.n) });
  }
  for (const r of db.all<{ cid: string; u: number; r: number }>(
    `SELECT c.id AS cid, c.updated_at AS u, f.rank AS r FROM conv_fts f JOIN conversations c ON c.rowid = f.rowid WHERE conv_fts MATCH ?`,
    match,
  )) {
    const h = hits.get(r.cid);
    if (h) h.tr = Number(r.r);
    else hits.set(r.cid, { cid: r.cid, u: Number(r.u), n: 0, tr: Number(r.r) });
  }

  const ranked = [...hits.values()]
    .map((h) => {
      // bm25 ranks are negative: lower is better.
      const rel = (h.mr !== undefined ? -h.mr : 0) + (h.tr !== undefined ? 1 - h.tr : 0) + 0.3 * Math.log1p(h.n);
      const ageDays = Math.max(0, now - h.u) / DAY;
      return { h, score: rel / Math.sqrt(1 + ageDays / 30) };
    })
    .sort((a, b) => b.score - a.score || b.h.u - a.h.u)
    .slice(offset, offset + limit);

  const textOf = db.sql.prepare("SELECT text FROM messages WHERE id = ?");
  return ranked.map(({ h, score }) => {
    const row: SearchRow = { conversationId: h.cid, titleMatch: h.tr !== undefined, matches: h.n, score };
    if (h.mid) {
      const t = (textOf.get(h.mid) as { text: string } | undefined)?.text;
      row.messageId = h.mid;
      row.role = h.role;
      if (t) row.snippet = makeSnippet(t, terms);
    }
    return row;
  });
}
