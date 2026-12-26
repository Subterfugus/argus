/**
 * Quick-capture lists: named lists (shopping, to-do, packing, anything) of tickable items, for voice and text.
 *
 * Names match loosely (listKey): case, "my"/"the"/"list" and a plural s don't matter, and a few safe aliases
 * fold together ("groceries" → Shopping, "todos"/"tasks" → To-do). Items are matched by partial text for
 * check/remove ("tick off the milk" finds "Milk (2 pints)"). One model-facing tool, `list`, does everything.
 *
 * Every change calls onChange with all lists (the lists.updated event). Removing items or a whole list is
 * undoable through the activity log (UndoSpec list_restore); a tool `add` is undone with list_unadd.
 */
import type { ChecklistVisual, RpcMethods, UserList, UserListItem } from "@jarvis/protocol";
import type { Db } from "./db.ts";
import type { Hub } from "./server.ts";
import { OwnWrites, pcTime, rawAt } from "./sync-order.ts";
import { defineTool, ToolError, type StoredListItem, type ToolDef, type UndoSpec } from "./tools/types.ts";
import { shortId } from "./util/misc.ts";

export const MAX_ITEMS = 300;
const MAX_LISTS = 100;
const ITEM_CHARS = 200;
const NAME_CHARS = 60;
const VISUAL_ITEMS = 60;
export const DEFAULT_LIST = "to-do";

/** An item as stored (with its position), as kept in undo specs. */
export type StoredItem = StoredListItem;

interface ListRow {
  id: string;
  name: string;
  key: string;
  created_at: number;
  updated_at: number;
}
interface ItemRow {
  id: string;
  list_id: string;
  text: string;
  done: number;
  created_at: number;
  done_at: number | null;
  ord: number;
  /** v8; null on items last changed before it. */
  updated_at: number | null;
}

// ───────────────────────────── names and matching ─────────────────────────────

const FILLER = new Set(["my", "the", "a", "our", "list", "lists"]);
/** key → [aliases]: folded together only where they can't mean anything else. */
const ALIASES: Record<string, string[]> = {
  todo: ["todo", "todos", "todolist", "task", "tasks"],
  shopping: ["shopping", "shop", "grocery", "groceries", "shoppinglist"],
};
const ALIAS_OF = new Map(Object.entries(ALIASES).flatMap(([k, vs]) => vs.map((v) => [v, k] as const)));
const DISPLAY: Record<string, string> = { todo: "To-do", shopping: "Shopping" };

const words = (s: string) =>
  s
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/['’]s\b/g, "")
    .split(/[^a-z0-9]+/)
    .filter(Boolean);

/** The matching key of a list name: "My Shopping List" → "shopping", "Groceries" → "shopping", "to do" → "todo". */
export function listKey(name: string): string {
  const w = words(name).filter((x) => !FILLER.has(x));
  let k = w.join("");
  if (!k) return "";
  if (ALIAS_OF.has(k)) return ALIAS_OF.get(k)!;
  if (k.length > 3 && k.endsWith("s") && !k.endsWith("ss")) k = k.slice(0, -1);
  return ALIAS_OF.get(k) ?? k;
}

/** How a new list is called: "packing list" → "Packing", "todo" → "To-do". */
export function displayName(name: string, key = listKey(name)): string {
  if (DISPLAY[key]) return DISPLAY[key];
  const t = name
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^(?:my|the|our)\s+/i, "")
    .replace(/\s+lists?$/i, "")
    .trim()
    .slice(0, NAME_CHARS);
  return t ? t.charAt(0).toUpperCase() + t.slice(1) : DISPLAY.todo;
}

const ARTICLES = new Set(["the", "a", "an", "some", "my"]);
const sing = (w: string) => (w.length > 3 && w.endsWith("s") && !w.endsWith("ss") ? w.slice(0, -1) : w);
/** Item matching key: lower case, no articles, singular words ("the Eggs" → "egg"). */
export function itemKey(text: string): string {
  return words(text)
    .filter((w) => !ARTICLES.has(w))
    .map(sing)
    .join(" ");
}

/** Clean one item's text; "" when nothing is left. */
export function cleanItem(s: unknown): string {
  const t = String(s ?? "")
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^[-*•]\s*/, "")
    .replace(/[.;]+$/, "")
    .trim();
  return t.length > ITEM_CHARS ? t.slice(0, ITEM_CHARS - 1).trimEnd() + "…" : t;
}

/**
 * Items from the model or a UI: one entry per item, but a single "milk, eggs and bread" is split too
 * (only on commas, so "mac and cheese" stays one item).
 */
export function splitItems(items: unknown): string[] {
  const arr = Array.isArray(items) ? items : items == null ? [] : [items];
  const out: string[] = [];
  for (const raw of arr) {
    const s = String(raw ?? "");
    if (/[,;\n]/.test(s)) {
      const parts = s.split(/[,;\n]+/);
      const last = parts.pop() ?? "";
      out.push(...parts, ...last.split(/^\s*and\s+|\s+and\s+(?=[^,]*$)/i));
    } else out.push(s);
  }
  return out.map(cleanItem).filter(Boolean);
}

/**
 * Items matching `query`: the same key first; else items containing it or contained in it, as whole words.
 * `prefer` narrows to open/done items when that leaves any.
 */
export function matchItems<T extends { text: string; done: boolean }>(items: T[], query: string, prefer?: "open" | "done"): T[] {
  const q = itemKey(query);
  if (!q) return [];
  const narrow = (xs: T[]) => {
    if (!prefer) return xs;
    const p = xs.filter((x) => (prefer === "open" ? !x.done : x.done));
    return p.length ? p : xs;
  };
  const exact = items.filter((i) => itemKey(i.text) === q);
  if (exact.length) return narrow(exact);
  const has = (hay: string, needle: string) => ` ${hay} `.includes(` ${needle} `);
  return narrow(items.filter((i) => {
    const k = itemKey(i.text);
    return k && (has(k, q) || has(q, k));
  }));
}

// ───────────────────────────── store ─────────────────────────────

/** When an item last changed (older rows: when it was made or ticked, whichever is later). */
const changedAt = (r: ItemRow): number => (r.updated_at != null ? Number(r.updated_at) : Math.max(Number(r.created_at), Number(r.done_at ?? 0)));
const toItem = (r: ItemRow): UserListItem => {
  const it: UserListItem = { id: r.id, text: r.text, done: !!r.done, createdAt: Number(r.created_at), updatedAt: changedAt(r) };
  if (r.done_at != null) it.doneAt = Number(r.done_at);
  return it;
};
/** A list id as shortId("ls_") makes them: a ref like this names that list only, never a new one. */
const LIST_ID = /^ls_[a-z0-9]{10,}$/;
const toStored = (r: ItemRow): StoredItem => ({ ...toItem(r), ord: Number(r.ord) });

export interface AddResult {
  list: UserList;
  added: UserListItem[];
  /** Ticked items that were added again (unticked instead of duplicated). */
  reopened: UserListItem[];
  /** Already on the list, open. */
  skipped: string[];
  /** Already open and asked for again: the item's time moved up to this add's (it was written, so an older change loses). */
  refreshed: UserListItem[];
  created: boolean;
}

/**
 * `order` (phone sync, lists.add): the time an add of an existing item counts as, given when the item last changed;
 * raised to that time when the same device's own last write left the item as it is (sync-order.ts OwnWrites).
 */
type AddOrder = (itemId: string, changed: number, at: number) => number;

export class ListStore {
  onChange: (lists: UserList[]) => void = () => {};

  constructor(private db: Db) {}

  all(): UserList[] {
    const lists = this.db.all<ListRow>("SELECT * FROM lists ORDER BY updated_at DESC, rowid DESC");
    const items = this.db.all<ItemRow>("SELECT * FROM list_items ORDER BY ord, created_at");
    const by = new Map<string, UserListItem[]>();
    for (const r of items) {
      const a = by.get(r.list_id) ?? [];
      a.push(toItem(r));
      by.set(r.list_id, a);
    }
    return lists.map((l) => this.view(l, by.get(l.id) ?? []));
  }

  private view(l: ListRow, items?: UserListItem[]): UserList {
    return {
      id: l.id,
      name: l.name,
      createdAt: Number(l.created_at),
      updatedAt: Number(l.updated_at),
      items: items ?? this.rows(l.id).map(toItem),
    };
  }

  private rows(listId: string): ItemRow[] {
    return this.db.all<ItemRow>("SELECT * FROM list_items WHERE list_id = ? ORDER BY ord, created_at", listId);
  }

  /** A list by id or (loose) name, or undefined. */
  find(ref: string): ListRow | undefined {
    const r = String(ref ?? "").trim();
    if (!r) return undefined;
    const byId = this.db.get<ListRow>("SELECT * FROM lists WHERE id = ?", r);
    if (byId) return byId;
    const key = listKey(r);
    if (!key) return undefined;
    const hit = this.db.get<ListRow>("SELECT * FROM lists WHERE key = ?", key);
    if (hit) return hit;
    // "christmas" for "Christmas gifts": only when exactly one list starts with it.
    const near = this.db.all<ListRow>("SELECT * FROM lists").filter((l) => key.length >= 3 && l.key.startsWith(key));
    return near.length === 1 ? near[0] : undefined;
  }

  get(ref: string): UserList {
    const l = this.find(ref);
    if (!l) throw new Error(this.missing(ref));
    return this.view(l);
  }

  /** Readable "no such list" error naming the lists there are. */
  missing(ref: string): string {
    const names = this.db.all<{ name: string }>("SELECT name FROM lists ORDER BY updated_at DESC LIMIT 12").map((r) => r.name);
    return `There's no "${String(ref).trim() || DEFAULT_LIST}" list.${names.length ? ` Lists: ${names.join(", ")}.` : " There are no lists yet."}`;
  }

  private ensure(ref: string, now: number): { row: ListRow; created: boolean } {
    const found = this.find(ref);
    if (found) return { row: found, created: false };
    // A phone syncing an offline add to a list deleted since: it stays deleted (no "Ls_…" list).
    if (LIST_ID.test(String(ref ?? "").trim())) throw new Error("That list was deleted.");
    const name = displayName(String(ref ?? "").trim() || DEFAULT_LIST);
    const key = listKey(name) || listKey(DEFAULT_LIST);
    if (Number(this.db.get<{ n: number }>("SELECT count(*) AS n FROM lists")?.n ?? 0) >= MAX_LISTS) throw new Error(`That's ${MAX_LISTS} lists already; remove one first.`);
    const row: ListRow = { id: shortId("ls_"), name, key, created_at: now, updated_at: now };
    this.db.run("INSERT INTO lists(id, name, key, created_at, updated_at) VALUES(?, ?, ?, ?, ?)", row.id, row.name, row.key, now, now);
    return { row, created: true };
  }

  private touch(listId: string, now = Date.now()): void {
    this.db.run("UPDATE lists SET updated_at = ? WHERE id = ?", now, listId);
  }

  private changed(): void {
    try {
      this.onChange(this.all());
    } catch {}
  }

  /** Add items to a list (created if missing). Open duplicates are skipped; ticked ones are unticked. */
  add(ref: string, texts: string[], now = Date.now(), at?: number, order?: AddOrder): AddResult {
    // Last-write-wins compares edit times. Receipt time can be hours after the phone's next queued tick.
    const edited = at !== undefined && Number.isFinite(at) && at > 0 ? Math.min(at, now) : now;
    const r = this.db.tx(() => {
      const { row, created } = this.ensure(ref, now);
      const rows = this.rows(row.id);
      let ord = rows.reduce((m, x) => Math.max(m, Number(x.ord)), 0);
      const added: UserListItem[] = [];
      const reopened: UserListItem[] = [];
      const skipped: string[] = [];
      const refreshed: UserListItem[] = [];
      const cur = rows.map((x) => ({ ...toItem(x), key: itemKey(x.text) }));
      for (const text of texts.map(cleanItem).filter(Boolean)) {
        const key = itemKey(text) || text.toLowerCase();
        const same = cur.filter((c) => (c.key || c.text.toLowerCase()) === key);
        const open = same.find((c) => !c.done);
        if (open) {
          skipped.push(text);
          // Asking for it again is a write too: a removal or tick made before this add, arriving later from a phone's
          // queue, must lose to it ("add milk" said at the PC after the phone, offline, had removed it).
          if (edited > (open.updatedAt ?? open.createdAt)) {
            this.db.run("UPDATE list_items SET updated_at = ? WHERE id = ?", edited, open.id);
            open.updatedAt = edited;
            refreshed.push({ id: open.id, text: open.text, done: false, createdAt: open.createdAt, updatedAt: edited });
          }
          continue;
        }
        if (same.length) {
          const c = same[0];
          const changed = c.updatedAt ?? c.createdAt;
          const t = order ? order(c.id, changed, edited) : edited;
          if (changed > t) {
            skipped.push(text);
            continue;
          }
          this.db.run("UPDATE list_items SET done = 0, done_at = NULL, updated_at = ? WHERE id = ?", t, c.id);
          c.done = false;
          c.updatedAt = t;
          delete c.doneAt;
          reopened.push({ id: c.id, text: c.text, done: false, createdAt: c.createdAt, updatedAt: t });
          continue;
        }
        if (cur.length >= MAX_ITEMS) throw new Error(`"${row.name}" has ${MAX_ITEMS} items already; clear some first.`);
        const it: UserListItem = { id: shortId("li_"), text, done: false, createdAt: edited, updatedAt: edited };
        this.db.run("INSERT INTO list_items(id, list_id, text, done, created_at, ord, updated_at) VALUES(?, ?, ?, 0, ?, ?, ?)", it.id, row.id, text, edited, ++ord, edited);
        cur.push({ ...it, key });
        added.push(it);
      }
      this.touch(row.id, now);
      return { list: this.view(row), added, reopened, skipped, refreshed, created };
    });
    this.changed();
    return r;
  }

  /**
   * Change one item: text, done, or position (0-based index among the list's items). `c.at` = when the change
   * was made (a phone syncing an offline edit): an item changed after that keeps its newer state (last write
   * wins per item), and the list comes back as it is.
   */
  updateItem(ref: string, itemId: string, c: { text?: string; done?: boolean; index?: number; at?: number }, now = Date.now()): UserList {
    const l = this.find(ref);
    if (!l) throw new Error(this.missing(ref));
    let stale = false;
    const out = this.db.tx(() => {
      const rows = this.rows(l.id);
      const r = rows.find((x) => x.id === itemId);
      if (!r) throw new Error("That item is no longer on the list.");
      if (c.at !== undefined && Number.isFinite(c.at) && changedAt(r) > c.at) {
        stale = true;
        return this.view(l);
      }
      const edited = c.at !== undefined && Number.isFinite(c.at) ? Math.min(now, c.at) : now;
      if (c.text !== undefined) {
        const t = cleanItem(c.text);
        if (!t) throw new Error("An item needs some text.");
        if (t !== r.text) this.db.run("UPDATE list_items SET text = ?, updated_at = ? WHERE id = ?", t, edited, r.id);
      }
      if (c.done !== undefined && c.done !== !!r.done) this.db.run("UPDATE list_items SET done = ?, done_at = ?, updated_at = ? WHERE id = ?", c.done ? 1 : 0, c.done ? edited : null, edited, r.id);
      // A tick of a ticked item (or the same text) is still a write: an older change arriving later must lose to it.
      // A move alone (index) isn't: dragging an item must never make a phone's queued tick of it stale.
      if ((c.text !== undefined || c.done !== undefined) && edited > changedAt(r)) this.db.run("UPDATE list_items SET updated_at = ? WHERE id = ?", edited, r.id);
      if (c.index !== undefined && Number.isFinite(c.index)) {
        const rest = rows.filter((x) => x.id !== r.id);
        const at = Math.max(0, Math.min(rest.length, Math.round(c.index)));
        rest.splice(at, 0, r);
        rest.forEach((x, i) => this.db.run("UPDATE list_items SET ord = ? WHERE id = ?", i + 1, x.id));
      }
      this.touch(l.id, now);
      return this.view(l);
    });
    if (!stale) this.changed();
    return out;
  }

  /** When an item last changed, or undefined when it's gone. */
  itemChangedAt(itemId: string): number | undefined {
    const r = this.db.get<ItemRow>("SELECT * FROM list_items WHERE id = ?", itemId);
    return r ? changedAt(r) : undefined;
  }

  /** Tick or untick items by id. */
  setDone(listId: string, ids: string[], done: boolean, now = Date.now()): UserList {
    const l = this.find(listId);
    if (!l) throw new Error(this.missing(listId));
    const out = this.db.tx(() => {
      for (const id of ids) {
        this.db.run("UPDATE list_items SET done = ?, done_at = ?, updated_at = ? WHERE id = ? AND list_id = ? AND done <> ?", done ? 1 : 0, done ? now : null, now, id, l.id, done ? 1 : 0);
        // Already that way: still a write (a phone's older queued untick must lose to "tick the milk" said now).
        this.db.run("UPDATE list_items SET updated_at = ? WHERE id = ? AND list_id = ? AND COALESCE(updated_at, 0) < ?", now, id, l.id, now);
      }
      this.touch(l.id, now);
      return this.view(l);
    });
    this.changed();
    return out;
  }

  rename(ref: string, name: string): UserList {
    const l = this.find(ref);
    if (!l) throw new Error(this.missing(ref));
    const n = name.replace(/\s+/g, " ").trim().slice(0, NAME_CHARS);
    const key = listKey(n);
    if (!key) throw new Error("A list needs a name.");
    const other = this.db.get<ListRow>("SELECT * FROM lists WHERE key = ? AND id <> ?", key, l.id);
    if (other) throw new Error(`There's already a list called "${other.name}".`);
    this.db.run("UPDATE lists SET name = ?, key = ?, updated_at = ? WHERE id = ?", n, key, Date.now(), l.id);
    this.changed();
    return this.view({ ...l, name: n, key });
  }

  /** Remove items by id; returns what to restore them from. */
  removeItems(listId: string, ids: string[]): { list: UserList; spec: Extract<UndoSpec, { kind: "list_restore" }> | null } {
    const l = this.find(listId);
    if (!l) throw new Error(this.missing(listId));
    const want = new Set(ids);
    const gone = this.rows(l.id).filter((r) => want.has(r.id));
    this.db.tx(() => {
      for (const r of gone) this.db.run("DELETE FROM list_items WHERE id = ?", r.id);
      this.touch(l.id);
    });
    this.changed();
    return { list: this.view(l), spec: gone.length ? this.spec(l, gone) : null };
  }

  /** One item (a UI, a phone's queue). `at` = when the removal was made: an item changed after that is kept. */
  removeItem(ref: string, itemId: string, at?: number): { kept: true } | { kept?: undefined; list: UserList; text: string; spec: Extract<UndoSpec, { kind: "list_restore" }> | null } {
    const l = this.get(ref);
    const it = l.items.find((i) => i.id === itemId);
    if (!it) throw new Error("That item is no longer on the list.");
    if (at !== undefined && Number.isFinite(at) && (it.updatedAt ?? it.createdAt) > at) return { kept: true };
    const r = this.removeItems(l.id, [itemId]);
    return { list: r.list, text: it.text, spec: r.spec };
  }

  /** Delete a whole list; returns what to restore it from. */
  removeList(ref: string): { name: string; spec: Extract<UndoSpec, { kind: "list_restore" }> } {
    const l = this.find(ref);
    if (!l) throw new Error(this.missing(ref));
    const spec = this.spec(l, this.rows(l.id), true);
    this.db.run("DELETE FROM lists WHERE id = ?", l.id);
    this.changed();
    return { name: l.name, spec };
  }

  /** Remove the ticked items. */
  clearDone(ref: string): { list: UserList; removed: number; spec: Extract<UndoSpec, { kind: "list_restore" }> | null } {
    const l = this.find(ref);
    if (!l) throw new Error(this.missing(ref));
    const done = this.rows(l.id).filter((r) => r.done);
    const out = this.removeItems(l.id, done.map((r) => r.id));
    return { list: out.list, removed: done.length, spec: out.spec };
  }

  private spec(l: ListRow, rows: ItemRow[], whole = false): Extract<UndoSpec, { kind: "list_restore" }> {
    return { kind: "list_restore", list: { id: l.id, name: l.name, createdAt: Number(l.created_at) }, items: rows.map(toStored), ...(whole ? { whole: true } : {}) };
  }

  /** Undo a removal: bring the list back if it's gone (merging into a same-named list made since), then the items. Returns how many came back. */
  restore(spec: Extract<UndoSpec, { kind: "list_restore" }>): number {
    const now = Date.now();
    const n = this.db.tx(() => {
      let l = this.db.get<ListRow>("SELECT * FROM lists WHERE id = ?", spec.list.id) ?? this.db.get<ListRow>("SELECT * FROM lists WHERE key = ?", listKey(spec.list.name));
      let back = 0;
      if (!l) {
        l = { id: spec.list.id, name: spec.list.name, key: listKey(spec.list.name) || listKey(DEFAULT_LIST), created_at: spec.list.createdAt, updated_at: now };
        this.db.run("INSERT INTO lists(id, name, key, created_at, updated_at) VALUES(?, ?, ?, ?, ?)", l.id, l.name, l.key, l.created_at, now);
        if (spec.whole) back++;
      }
      for (const it of spec.items) {
        if (this.db.get("SELECT 1 FROM list_items WHERE id = ?", it.id)) continue;
        this.db.run(
          "INSERT INTO list_items(id, list_id, text, done, created_at, done_at, ord, updated_at) VALUES(?, ?, ?, ?, ?, ?, ?, ?)",
          it.id,
          l.id,
          it.text,
          it.done ? 1 : 0,
          it.createdAt,
          it.doneAt ?? null,
          it.ord,
          now,
        );
        back++;
      }
      // Restored items go back where they were: renumber by position.
      this.rows(l.id).forEach((x, i) => this.db.run("UPDATE list_items SET ord = ? WHERE id = ?", i + 1, x.id));
      this.touch(l.id, now);
      return back;
    });
    this.changed();
    return n;
  }

  /** Undo a tool `add`: remove those items (and the list, if the add made it and nothing else is on it). */
  unadd(spec: Extract<UndoSpec, { kind: "list_unadd" }>): number {
    const n = this.db.tx(() => {
      let gone = 0;
      for (const id of spec.ids) gone += this.db.run("DELETE FROM list_items WHERE id = ? AND list_id = ?", id, spec.listId).changes;
      if (spec.createdList && !this.db.get("SELECT 1 FROM list_items WHERE list_id = ?", spec.listId)) gone += this.db.run("DELETE FROM lists WHERE id = ?", spec.listId).changes;
      else this.touch(spec.listId);
      return gone;
    });
    this.changed();
    return n;
  }

  /** Open items on the to-do list (briefing). */
  openTodo(): UserListItem[] {
    const l = this.find(DEFAULT_LIST);
    return l ? this.rows(l.id).filter((r) => !r.done).map(toItem) : [];
  }
}

// ───────────────────────────── RPCs ─────────────────────────────

/**
 * lists.list / get / add / update / remove. A phone replays offline edits in order, each with when it was made (`at`)
 * and its clock as it sent it (`sentAt`): see sync-order.ts for how `at` is put on this PC's clock and why the same
 * device's own last write never makes its next edit stale. `removeFromList` = Core's (Activity with undo).
 */
export function listRpc(h: Pick<Hub, "rpc">, lists: ListStore, removeFromList: (ref: string, itemId?: string, at?: number) => RpcMethods["lists.remove"]["result"]): void {
  const own = new OwnWrites();
  const key = (id: string) => `li:${id}`;
  h.rpc("lists.list", () => lists.all());
  h.rpc("lists.get", (p) => lists.get(String(p?.list ?? "")));
  h.rpc("lists.add", (p, client) => {
    const device = client?.device?.id;
    const raw = rawAt(p?.at);
    const r = lists.add(String(p?.list ?? ""), splitItems(p?.items), Date.now(), pcTime(p?.at, p?.sentAt), (id, changed, at) => own.order(device, key(id), changed, at, raw) ?? at);
    for (const it of [...r.added, ...r.reopened, ...r.refreshed]) own.note(device, key(it.id), it.updatedAt, raw);
    return r.list;
  });
  h.rpc("lists.update", (p, client) => {
    const ref = String(p?.list ?? "");
    if (!p?.itemId) {
      if (typeof p?.name !== "string") throw new Error("Give an itemId, or a name to rename the list.");
      return lists.rename(ref, p.name);
    }
    const itemId = String(p.itemId);
    const device = client?.device?.id;
    const before = lists.itemChangedAt(itemId);
    const raw = rawAt(p.at);
    const at = own.order(device, key(itemId), before, pcTime(p.at, p.sentAt), raw);
    const out = lists.updateItem(ref, itemId, {
      ...(typeof p.text === "string" ? { text: p.text } : {}),
      ...(typeof p.done === "boolean" ? { done: p.done } : {}),
      ...(p.index !== undefined && p.index !== null ? { index: Number(p.index) } : {}),
      ...(at !== undefined ? { at } : {}),
    });
    // Kept out as older (the store's own test): nothing of this device's was written.
    if (!(at !== undefined && before !== undefined && before > at)) own.note(device, key(itemId), lists.itemChangedAt(itemId), raw);
    return out;
  });
  h.rpc("lists.remove", (p, client) => {
    const itemId = p?.itemId ? String(p.itemId) : undefined;
    const device = client?.device?.id;
    const at = itemId ? own.order(device, key(itemId), lists.itemChangedAt(itemId), pcTime(p?.at, p?.sentAt), rawAt(p?.at)) : undefined;
    const r = removeFromList(String(p?.list ?? ""), itemId, at);
    if (itemId && !r.kept) own.note(device, key(itemId), undefined);
    return r;
  });
}

// ───────────────────────────── visual and text ─────────────────────────────

export function listVisual(l: UserList): ChecklistVisual {
  const items = l.items.slice(0, VISUAL_ITEMS).map((i) => ({ id: i.id, text: i.text, ...(i.done ? { done: true } : {}) }));
  const v: ChecklistVisual = { kind: "checklist", style: "checklist", title: l.name, listId: l.id, items };
  if (l.items.length > VISUAL_ITEMS) v.caption = `+${l.items.length - VISUAL_ITEMS} more`;
  if (!items.length) v.caption = "Empty";
  return v;
}

export function countText(l: UserList): string {
  const open = l.items.filter((i) => !i.done).length;
  const done = l.items.length - open;
  return `${open} open${done ? `, ${done} done` : ""}`;
}

const quoteJoin = (xs: string[]) => xs.map((x) => `"${x}"`).join(", ");

// ───────────────────────────── the model's tool ─────────────────────────────

type Action = "add" | "show" | "check" | "uncheck" | "remove" | "clear_done" | "delete";
const ACTIONS: Action[] = ["add", "show", "check", "uncheck", "remove", "clear_done", "delete"];

/** Pick the items each query means, or explain which query matched nothing / too much. */
function pick(l: UserList, queries: string[], prefer?: "open" | "done"): { ids: string[]; texts: string[]; problems: string[] } {
  const ids: string[] = [];
  const texts: string[] = [];
  const problems: string[] = [];
  for (const q of queries) {
    const m = matchItems(l.items.filter((i) => !ids.includes(i.id)), q, prefer);
    if (!m.length) problems.push(`nothing like "${q}"`);
    else if (m.length > 1 && new Set(m.map((x) => itemKey(x.text))).size > 1) problems.push(`"${q}" could be ${quoteJoin(m.slice(0, 4).map((x) => x.text))}`);
    else {
      ids.push(m[0].id);
      texts.push(m[0].text);
    }
  }
  return { ids, texts, problems };
}

export function listTool(store: ListStore): ToolDef {
  return defineTool<{ action: Action; list?: string; items?: string[]; item?: string }>({
    name: "list",
    description:
      "The user's lists (shopping, to-do, packing, any name). add makes the list if new; remove takes items off; delete drops the list; check/uncheck tick items; items match by partial text.",
    parameters: {
      type: "object",
      properties: {
        action: { type: "string", enum: ACTIONS },
        list: { type: "string", description: "Default to-do." },
        items: { type: "array", items: { type: "string" }, description: "One per item." },
        // Models often send one item as `item`; without it in the schema the validator would drop it.
        item: { type: "string" },
      },
      required: ["action"],
    },
    risk: "safe",
    label: (a) => {
      const ref = a.list?.trim() || DEFAULT_LIST;
      const n = LIST_ID.test(ref) ? store.find(ref)?.name ?? "the list" : ref;
      const its = [...splitItems(a.items), ...splitItems(a.item)];
      const what = its.length ? its.slice(0, 3).join(", ") + (its.length > 3 ? "…" : "") : "";
      switch (a.action) {
        case "add":
          return what ? `Adding ${what} to ${n}` : `Making a ${n} list`;
        case "check":
          return `Ticking off ${what || "items"}`;
        case "uncheck":
          return `Unticking ${what || "items"}`;
        case "remove":
          return `Removing ${what || "items"}`;
        case "delete":
          return `Deleting the ${n} list`;
        case "clear_done":
          return `Clearing done items from ${n}`;
        default:
          return `Checking the ${n} list`;
      }
    },
    async run(a, ctx) {
      // "add eggs to my shopping list" with no list argument (Haiku 5.5 did this): the list the user named.
      if (!a.list?.trim() && ctx.userText) {
        const named = /\b(?:my|the|our|a)\s+([a-z][a-z'-]*(?:\s[a-z][a-z'-]*)?)\s+list\b/i.exec(ctx.userText)?.[1];
        if (named && !/^(?:to-?do|todo)$/i.test(named)) a = { ...a, list: named };
      }
      const ref = a.list?.trim() || DEFAULT_LIST;
      // `item` (one, as models often send it) counts as items too.
      const items = [...splitItems(a.items), ...splitItems(a.item)];
      const action = ACTIONS.includes(a.action) ? a.action : "show";
      const fail = (m: string) => {
        throw new ToolError(m);
      };
      const need = (): UserList => {
        const l = store.find(ref);
        if (!l) fail(store.missing(ref));
        return store.get(l!.id);
      };

      if (action === "show") {
        if (!a.list?.trim() && !store.find(DEFAULT_LIST)) {
          const all = store.all();
          if (!all.length) return { text: "There are no lists yet.", noActivity: true };
          if (all.length > 1) return { text: `Lists: ${all.map((l) => `${l.name} (${countText(l)})`).join("; ")}. Ask which one to show.`, noActivity: true };
        }
        const l = !a.list?.trim() && !store.find(DEFAULT_LIST) ? store.all()[0] : need();
        const open = l.items.filter((i) => !i.done);
        const done = l.items.filter((i) => i.done);
        const others = store.all().filter((x) => x.id !== l.id).slice(0, 6);
        const lines = [
          `${l.name} (${countText(l)})${open.length ? ":" : "."}`,
          ...open.slice(0, 40).map((i) => `- ${i.text}`),
          ...(open.length > 40 ? [`- …and ${open.length - 40} more`] : []),
          ...(done.length ? [`Done: ${done.slice(0, 15).map((i) => i.text).join(", ")}${done.length > 15 ? "…" : ""}`] : []),
          ...(others.length && !a.list?.trim() ? [`Other lists: ${others.map((x) => x.name).join(", ")}.`] : []),
          ctx.voice ? "Read the open items out briefly." : "Shown to the user as a checklist; don't repeat it, add at most a short sentence.",
        ];
        return { text: lines.join("\n"), visual: listVisual(l), noActivity: true };
      }

      if (action === "add") {
        const r = store.add(ref, items);
        const l = r.list;
        const bits: string[] = [];
        if (r.added.length) bits.push(`Added ${r.added.map((i) => i.text).join(", ")}`);
        if (r.reopened.length) bits.push(`put back ${r.reopened.map((i) => i.text).join(", ")} (was ticked)`);
        if (r.skipped.length) bits.push(`already on it: ${r.skipped.join(", ")}`);
        const head = r.created ? `Made the ${l.name} list.` : "";
        const text = `${head}${bits.length ? ` ${bits.join("; ")}.` : ""} ${l.name} now has ${countText(l)}.`.trim();
        const undo: UndoSpec | undefined = r.added.length || r.created ? { kind: "list_unadd", listId: l.id, ids: r.added.map((i) => i.id), ...(r.created ? { createdList: true } : {}) } : undefined;
        const summary = r.added.length ? `Added ${r.added.map((i) => i.text).join(", ")} to ${l.name}` : r.created ? `Made the ${l.name} list` : `Updated ${l.name}`;
        return { text, visual: listVisual(l), summary, ...(undo ? { undo } : {}) };
      }

      const l = need();
      if (action === "clear_done") {
        const r = store.clearDone(l.id);
        if (!r.removed) return { text: `Nothing ticked on ${l.name}.`, noActivity: true };
        return { text: `Cleared ${r.removed} done item${r.removed === 1 ? "" : "s"} from ${l.name}; ${countText(r.list)}.`, summary: `Cleared ${r.removed} done from ${l.name}`, ...(r.spec ? { undo: r.spec } : {}) };
      }
      // Deleting a whole list takes its own action: a remove that lost its items (an unknown key, [""]) must not.
      if (action === "delete") {
        const r = store.removeList(l.id);
        return { text: `Deleted the ${r.name} list (${l.items.length} item${l.items.length === 1 ? "" : "s"}).`, summary: `Deleted the ${r.name} list`, undo: r.spec };
      }
      if (!items.length) fail(action === "remove" ? `Say which items to remove from ${l.name} (items), or use delete for the whole list.` : "Say which items.");
      const p = pick(l, items, action === "check" ? "open" : action === "uncheck" ? "done" : undefined);
      if (!p.ids.length) fail(`On ${l.name}: ${p.problems.join("; ")}. Items: ${l.items.map((i) => i.text).join(", ") || "none"}.`);
      const note = p.problems.length ? ` Not changed: ${p.problems.join("; ")}.` : "";
      if (action === "remove") {
        const r = store.removeItems(l.id, p.ids);
        return { text: `Removed ${p.texts.join(", ")} from ${l.name}; ${countText(r.list)}.${note}`, summary: `Removed ${p.texts.join(", ")} from ${l.name}`, ...(r.spec ? { undo: r.spec } : {}) };
      }
      const done = action === "check";
      const after = store.setDone(l.id, p.ids, done);
      return {
        text: `${done ? "Ticked off" : "Unticked"} ${p.texts.join(", ")} on ${l.name}; ${countText(after)}.${note}`,
        summary: `${done ? "Ticked off" : "Unticked"} ${p.texts.join(", ")} on ${l.name}`,
      };
    },
  }) as ToolDef;
}
