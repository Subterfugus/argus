import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { Check, Plus, Trash2, X } from "lucide-react";
import type { UserList, UserListItem } from "@jarvis/protocol";
import { Button, IconButton, cx } from "@/components/ui";
import { rpc, rpcSafe, toast, useJarvis } from "@/lib/store";

const undoAction = (activityId?: string) =>
  activityId ? { action: { label: "Undo", run: () => void rpcSafe("activity.undo", { id: activityId }, "Couldn't undo that") } } : {};

const SEL_KEY = "jarvis.lists.selected";
const readSel = () => {
  try {
    return localStorage.getItem(SEL_KEY);
  } catch {
    return null;
  }
};
const saveSel = (id: string) => {
  try {
    localStorage.setItem(SEL_KEY, id);
  } catch {}
};

/** Lists on the Activity page: switch lists, add, tick, edit in place, Alt+↑/↓ to reorder, clear done with undo. */
export function ListsSection() {
  const lists = useJarvis((s) => s.lists);
  const conn = useJarvis((s) => s.conn);
  const [sel, setSel] = useState<string | null>(readSel);
  const [naming, setNaming] = useState(false);
  // Tabs in the order the lists were made, so they don't jump around as items change.
  const tabs = useMemo(() => [...(lists ?? [])].sort((a, b) => a.createdAt - b.createdAt), [lists]);
  const cur = tabs.find((l) => l.id === sel) ?? tabs.find((l) => l.name === "To-do") ?? tabs[0];
  if (lists === null) return <p className="act-card__empty">{conn === "connected" ? "Loading lists…" : "Your lists will appear when connected."}</p>;

  const pick = (id: string) => {
    setSel(id);
    saveSel(id);
  };

  return (
    <section className="act-card lists" aria-labelledby="act-lists">
      <header className="act-card__head">
        <h2 id="act-lists">Lists</h2>
        <Button size="sm" variant="secondary" icon={<Plus size={14} />} disabled={conn !== "connected"} onClick={() => setNaming((v) => !v)}>
          New list
        </Button>
      </header>
      {naming && (
        <NewListForm
          onDone={(l) => {
            setNaming(false);
            if (l) pick(l.id);
          }}
        />
      )}
      {!tabs.length && !naming ? (
        <p className="act-card__empty">No lists yet. Say “add milk and eggs to the shopping list” or “make a packing list”.</p>
      ) : (
        cur && (
          <>
            {tabs.length > 1 && (
              <div className="lists__tabs" role="tablist" aria-label="Lists">
                {tabs.map((l) => {
                  const open = l.items.filter((i) => !i.done).length;
                  return (
                    <button key={l.id} role="tab" type="button" aria-selected={l.id === cur.id} className={cx("lists__tab", l.id === cur.id && "is-on")} onClick={() => pick(l.id)}>
                      <span>{l.name}</span>
                      {open > 0 && <span className="lists__count num">{open}</span>}
                    </button>
                  );
                })}
              </div>
            )}
            <ListBody key={cur.id} list={cur} single={tabs.length === 1} />
          </>
        )
      )}
    </section>
  );
}

function NewListForm({ onDone }: { onDone: (l?: UserList) => void }) {
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const save = async () => {
    const n = name.trim();
    if (!n) return;
    setBusy(true);
    const l = await rpcSafe("lists.add", { list: n, items: [] }, "Couldn't make that list");
    setBusy(false);
    if (l) onDone(l);
  };
  return (
    <form
      className="lists__new"
      onSubmit={(e) => {
        e.preventDefault();
        void save();
      }}
    >
      <input
        className="act-form__input"
        autoFocus
        placeholder="List name, e.g. Packing"
        value={name}
        onChange={(e) => setName(e.target.value)}
        onKeyDown={(e) => e.key === "Escape" && onDone()}
        aria-label="List name"
      />
      <Button size="sm" variant="primary" type="submit" loading={busy} disabled={!name.trim()}>
        Make
      </Button>
    </form>
  );
}

function ListBody({ list, single }: { list: UserList; single: boolean }) {
  const [text, setText] = useState("");
  const [focusId, setFocusId] = useState<string | null>(null);
  const rowRefs = useRef(new Map<string, HTMLLIElement>());
  // Open items first, each group in list order.
  const open = list.items.filter((i) => !i.done);
  const done = list.items.filter((i) => i.done);
  const shown = [...open, ...done];

  useEffect(() => {
    if (focusId) rowRefs.current.get(focusId)?.focus();
  }, [focusId, list]);

  const add = async () => {
    const t = text.trim();
    if (!t) return;
    setText("");
    const r = await rpcSafe("lists.add", { list: list.id, items: [t] }, "Couldn't add that");
    if (!r) setText(t);
  };
  const update = (itemId: string, c: { text?: string; done?: boolean; index?: number }) => rpcSafe("lists.update", { list: list.id, itemId, ...c }, "Couldn't change that");
  const remove = async (it: UserListItem) => {
    try {
      const r = await rpc("lists.remove", { list: list.id, itemId: it.id });
      toast({ title: `Removed “${it.text}”`, level: "info", ...undoAction(r.activityId) }, 8000);
    } catch (e) {
      toast({ title: "Couldn't remove that", body: e instanceof Error ? e.message : String(e), level: "error" });
    }
  };
  const clearDone = async () => {
    try {
      const r = await rpc("lists.clearDone", { list: list.id });
      if (r.removed) toast({ title: `Cleared ${r.removed} done`, level: "info", ...undoAction(r.activityId) }, 8000);
    } catch (e) {
      toast({ title: "Couldn't clear those", body: e instanceof Error ? e.message : String(e), level: "error" });
    }
  };
  const removeList = async () => {
    try {
      const r = await rpc("lists.remove", { list: list.id });
      toast({ title: `Deleted ${list.name}`, level: "info", ...undoAction(r.activityId) }, 8000);
    } catch (e) {
      toast({ title: "Couldn't delete the list", body: e instanceof Error ? e.message : String(e), level: "error" });
    }
  };
  /** Alt+↑/↓: swap with the neighbour in the same group (open or done). */
  const move = (it: UserListItem, dir: -1 | 1) => {
    const group = it.done ? done : open;
    const at = group.findIndex((x) => x.id === it.id);
    const other = group[at + dir];
    if (!other) return;
    setFocusId(it.id);
    void update(it.id, { index: list.items.findIndex((x) => x.id === other.id) });
  };

  return (
    <div className="lists__body" role="tabpanel" aria-label={list.name}>
      <form
        className="lists__add"
        onSubmit={(e) => {
          e.preventDefault();
          void add();
        }}
      >
        <Plus size={14} className="lists__add-icon" aria-hidden />
        <input className="lists__add-input" placeholder={`Add to ${list.name}`} value={text} onChange={(e) => setText(e.target.value)} aria-label={`Add to ${list.name}`} maxLength={200} />
      </form>
      {shown.length > 0 && (
        <ul className="lists__items" role="list">
          {shown.map((it) => (
            <ItemRow
              key={it.id}
              it={it}
              rowRef={(el) => (el ? rowRefs.current.set(it.id, el) : rowRefs.current.delete(it.id))}
              onToggle={() => void update(it.id, { done: !it.done })}
              onEdit={(t) => void update(it.id, { text: t })}
              onRemove={() => void remove(it)}
              onMove={(d) => move(it, d)}
            />
          ))}
        </ul>
      )}
      <footer className="lists__foot">
        <span className="num">
          {open.length} open{done.length ? ` · ${done.length} done` : ""}
        </span>
        <span className="lists__foot-actions">
          {done.length > 0 && (
            <Button size="sm" variant="secondary" onClick={() => void clearDone()}>
              Clear done
            </Button>
          )}
          <IconButton size="sm" label={`Delete ${list.name}${single ? "" : " list"}`} icon={<Trash2 size={13} />} onClick={() => void removeList()} />
        </span>
      </footer>
    </div>
  );
}

function ItemRow({
  it,
  rowRef,
  onToggle,
  onEdit,
  onRemove,
  onMove,
}: {
  it: UserListItem;
  rowRef: (el: HTMLLIElement | null) => void;
  onToggle: () => void;
  onEdit: (text: string) => void;
  onRemove: () => void;
  onMove: (dir: -1 | 1) => void;
}) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(it.text);
  const commit = () => {
    const t = draft.trim();
    setEditing(false);
    if (t && t !== it.text) onEdit(t);
    else setDraft(it.text);
  };
  const onKey = (e: KeyboardEvent<HTMLLIElement>) => {
    if (editing || e.target !== e.currentTarget) return;
    if (e.altKey && (e.key === "ArrowUp" || e.key === "ArrowDown")) {
      e.preventDefault();
      onMove(e.key === "ArrowUp" ? -1 : 1);
    } else if (e.key === " " || e.key === "Enter") {
      e.preventDefault();
      if (e.key === " ") onToggle();
      else {
        setDraft(it.text);
        setEditing(true);
      }
    } else if (e.key === "Delete") {
      e.preventDefault();
      onRemove();
    }
  };
  return (
    <li ref={rowRef} className={cx("lists__item", it.done && "is-done")} tabIndex={0} onKeyDown={onKey} aria-label={`${it.text}${it.done ? ", done" : ""}`}>
      <button type="button" className="lists__box" role="checkbox" aria-checked={it.done} aria-label={it.done ? `Untick ${it.text}` : `Tick ${it.text}`} tabIndex={-1} onClick={onToggle}>
        {it.done && <Check size={12} strokeWidth={2.6} />}
      </button>
      {editing ? (
        <input
          className="lists__edit"
          autoFocus
          value={draft}
          maxLength={200}
          onChange={(e) => setDraft(e.target.value)}
          onBlur={commit}
          onKeyDown={(e) => {
            if (e.key === "Enter") commit();
            if (e.key === "Escape") {
              setDraft(it.text);
              setEditing(false);
            }
          }}
          aria-label="Edit item"
        />
      ) : (
        <span
          className="lists__text"
          onDoubleClick={() => {
            setDraft(it.text);
            setEditing(true);
          }}
          title="Double-click to edit"
        >
          {it.text}
        </span>
      )}
      <IconButton size="sm" className="lists__remove" label={`Remove ${it.text}`} icon={<X size={13} />} tabIndex={-1} onClick={onRemove} />
    </li>
  );
}
