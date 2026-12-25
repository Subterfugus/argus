import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { ChevronRight, Pencil, Plus, Search, Trash2, X } from "lucide-react";
import type { MemoryItem, PersonDate, ProjectView } from "@jarvis/protocol";
import { Button, Empty, IconButton, Select, Skeleton, cx } from "@/components/ui";
import { relativeTime } from "@/lib/format";
import { rpc, rpcSafe, toast, useJarvis } from "@/lib/store";

type Kind = MemoryItem["kind"];
const KINDS: { value: Kind; label: string }[] = [
  { value: "fact", label: "Fact" },
  { value: "preference", label: "Preference" },
  { value: "person", label: "Person" },
  { value: "project", label: "Project" },
  { value: "note", label: "Note" },
];
const FILTERS: { value: Kind | "all"; label: string }[] = [
  { value: "all", label: "All types" },
  { value: "project", label: "Projects" },
  { value: "person", label: "People" },
  { value: "preference", label: "Preferences" },
  { value: "fact", label: "Facts" },
  { value: "note", label: "Notes" },
];

export function MemoryView() {
  const conn = useJarvis((s) => s.conn);
  const name = useJarvis((s) => s.settings?.persona.name || "Argus");
  const [items, setItems] = useState<MemoryItem[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<Kind | "all">("all");
  const [draft, setDraft] = useState("");
  const [kind, setKind] = useState<Kind>("fact");
  const [showAdd, setShowAdd] = useState(false);
  const [adding, setAdding] = useState(false);

  // Server-side search (semantic when core supports it), debounced.
  useEffect(() => {
    if (conn !== "connected") return;
    let active = true;
    const t = setTimeout(
      () => {
        rpc("memory.list", query.trim() ? { query: query.trim() } : {})
          .then((r) => {
            if (!active) return;
            setItems(r);
            setError(null);
          })
          .catch((e) => { if (active) setError(e instanceof Error ? e.message : String(e)); });
      },
      query ? 220 : 0,
    );
    return () => { active = false; clearTimeout(t); };
  }, [query, conn]);

  // Projects (grouped by core from project memories), refetched whenever the memories change.
  const [projects, setProjects] = useState<ProjectView[] | null>(null);
  useEffect(() => {
    if (conn === "connected") void rpc("memory.projects", {}).then(setProjects, () => setProjects([]));
  }, [conn, items]);
  const named = useMemo(() => (projects ?? []).filter((p) => p.name !== "Other projects"), [projects]);
  const showProjects = !query.trim() && (filter === "all" || filter === "project") && named.length > 0;
  // A project's own notes are listed under it (open the project), not a second time below.
  const grouped = useMemo(() => new Set(showProjects ? named.flatMap((p) => p.memoryIds) : []), [named, showProjects]);
  const shown = useMemo(
    () => (items ?? []).filter((m) => (filter === "all" || m.kind === filter) && !(m.kind === "project" && grouped.has(m.id))),
    [items, filter, grouped],
  );

  // Keep search results in the core's relevance order. Group only while browsing.
  const groups = query.trim()
    ? [{ label: "Search results", entries: shown }]
    : FILTERS.slice(1).map(({ value, label }) => ({
        label: value === "project" && showProjects ? "Other project notes" : label,
        entries: shown.filter((m) => m.kind === value),
      }));

  const add = async () => {
    if (adding || conn !== "connected") return;
    const text = draft.trim();
    if (!text) return;
    setAdding(true);
    const item = await rpcSafe("memory.add", { text, kind }, "Couldn't save that memory");
    setAdding(false);
    if (item) {
      setItems((list) => [item, ...(list ?? []).filter((m) => m.id !== item.id)]);
      setQuery("");
      setFilter("all");
      setDraft("");
      toast({ title: "Remembered", level: "success" }, 2200);
      setShowAdd(false);
    }
  };

  const remove = async (m: MemoryItem) => {
    const ok = await rpcSafe("memory.delete", { id: m.id }, "Couldn't forget that");
    if (!ok) return;
    const at = items?.findIndex((x) => x.id === m.id) ?? -1;
    setItems((list) => list?.filter((x) => x.id !== m.id) ?? null);
    toast(
      {
        title: "Forgotten",
        body: m.text,
        level: "info",
        action: {
          label: "Undo",
          run: () =>
            void rpcSafe("memory.restore", { item: m }, "Couldn't bring that back").then((back) => {
              if (!back) return;
              // Put it back where it was.
              setItems((list) => {
                const rest = (list ?? []).filter((x) => x.id !== back.id);
                rest.splice(at < 0 ? 0 : Math.min(at, rest.length), 0, back);
                return rest;
              });
            }),
        },
      },
      7000,
    );
  };

  const save = async (m: MemoryItem, patch: { text?: string; kind?: Kind }) => {
    const item = await rpcSafe("memory.update", { id: m.id, ...patch }, "Couldn't save that change");
    if (item) setItems((list) => list?.map((x) => (x.id === item.id ? item : x)) ?? null);
    return !!item;
  };

  return (
    <div className="page memory">
      <header className="page__head">
        <h1 className="view-title">Memory</h1>
        <Button variant={showAdd ? "secondary" : "primary"} icon={showAdd ? undefined : <Plus size={15} />}
          aria-expanded={showAdd} disabled={adding || (!showAdd && conn !== "connected")} onClick={() => setShowAdd(!showAdd)}>
          {showAdd ? "Cancel" : "Remember"}
        </Button>
      </header>

      {showAdd && (
        <form
          className="mem-add"
          onKeyDown={(e) => {
            if (e.key === "Escape" && !adding) {
              e.preventDefault();
              setShowAdd(false);
            }
          }}
          onSubmit={(e) => {
            e.preventDefault();
            void add();
          }}
        >
          <input
            autoFocus
            className="mem-add__input"
            placeholder="Add something to remember, e.g. “I take my coffee black”"
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            aria-label="New memory"
            disabled={conn !== "connected"}
          />
          <Select value={kind} onChange={(e) => setKind(e.target.value as Kind)} aria-label="Kind" className="mem-add__kind">
            {KINDS.map((k) => (
              <option key={k.value} value={k.value}>
                {k.label}
              </option>
            ))}
          </Select>
          <Button type="submit" variant="primary" disabled={!draft.trim() || conn !== "connected"} loading={adding}>
            Save
          </Button>
        </form>
      )}

      <div className="mem-tools">
        <div className="search-field">
          <Search size={14} />
          <input placeholder="Search memories" value={query} onChange={(e) => setQuery(e.target.value)} aria-label="Search memories" />
          {query && (
            <button aria-label="Clear search" onClick={() => setQuery("")}>
              <X size={13} />
            </button>
          )}
        </div>
        <Select aria-label="Filter by kind" value={filter} onChange={(e) => setFilter(e.target.value as Kind | "all")}>
          {FILTERS.map(({ value, label }) => <option key={value} value={value}>{label}</option>)}
        </Select>
      </div>

      {showProjects && (
        <Projects
          projects={named}
          items={items ?? []}
          disabled={conn !== "connected"}
          onDelete={(m) => void remove(m)}
          onSave={save}
          onAdded={(m) => setItems((list) => [m, ...(list ?? []).filter((x) => x.id !== m.id)])}
        />
      )}
      {!query.trim() && (filter === "all" || filter === "person") && <PeopleDates disabled={conn !== "connected"} />}

      {error ? (
        <Empty title="Memories didn't load" body={error} />
      ) : items == null ? (
        <div className="mem-list">
          {[0, 1, 2, 3].map((i) => (
            <div key={i} className="mem-row">
              <Skeleton lines={2} />
            </div>
          ))}
        </div>
      ) : shown.length === 0 && showProjects ? null : shown.length === 0 ? (
        <Empty
          title={query || filter !== "all" ? "Nothing matches" : "Nothing remembered yet"}
          body={
            query || filter !== "all"
              ? "Try a different search or filter."
              : `Say “remember that…” to ${name}, or add something above. Facts it picks up from conversations appear here too.`
          }
        />
      ) : (
        groups.map(({ label, entries }) => entries.length > 0 && (
          <section className="mem-dates" key={label} aria-label={label}>
            <h2 className="mem-dates__head">{label} <span className="section-count">{entries.length}</span></h2>
            <ul className="mem-list" role="list">
              {entries.map((m) => (
                <MemoryRow key={m.id} m={m} onDelete={() => void remove(m)} onSave={(patch) => save(m, patch)}
                  showKind={!!query.trim()} disabled={conn !== "connected"} />
              ))}
            </ul>
          </section>
        ))
      )}
    </div>
  );
}

function MemoryRow({
  m,
  showKind,
  onDelete,
  onSave,
  disabled,
}: {
  m: MemoryItem;
  showKind?: boolean;
  onDelete: () => void;
  onSave: (patch: { text?: string; kind?: Kind }) => Promise<boolean>;
  disabled: boolean;
}) {
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState(m.text);
  const [kind, setKind] = useState<Kind>(m.kind);
  const [saving, setSaving] = useState(false);
  const inputRef = useRef<HTMLTextAreaElement>(null);

  const start = () => {
    if (disabled) return;
    setText(m.text);
    setKind(m.kind);
    setEditing(true);
  };
  const cancel = () => setEditing(false);
  const commit = async () => {
    if (saving) return;
    const t = text.trim();
    const patch: { text?: string; kind?: Kind } = {};
    if (t && t !== m.text) patch.text = t;
    if (kind !== m.kind) patch.kind = kind;
    if (!t || !Object.keys(patch).length) return setEditing(false);
    setSaving(true);
    const ok = await onSave(patch);
    setSaving(false);
    if (ok) setEditing(false);
  };

  useEffect(() => {
    const el = inputRef.current;
    if (!editing || !el) return;
    el.focus();
    el.setSelectionRange(el.value.length, el.value.length);
  }, [editing]);
  useLayoutEffect(() => {
    const el = inputRef.current;
    if (!el) return;
    el.style.height = "0px";
    el.style.height = `${el.scrollHeight}px`;
  }, [text, editing]);

  if (editing)
    return (
      <li
        className="mem-row is-editing"
        onBlur={(e) => {
          // Save when focus leaves the row; moving between the text and the kind picker doesn't count.
          if (!e.currentTarget.contains(e.relatedTarget as Node | null)) void commit();
        }}
      >
        <textarea
          ref={inputRef}
          className="mem-row__edit"
          rows={1}
          value={text}
          maxLength={500}
          aria-label="Edit memory"
          disabled={saving}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault();
              void commit();
            } else if (e.key === "Escape") {
              e.preventDefault();
              e.stopPropagation();
              cancel();
            }
          }}
        />
        <div className="mem-row__meta">
          <Select
            value={kind}
            onChange={(e) => setKind(e.target.value as Kind)}
            onKeyDown={(e) => {
              if (e.key === "Escape") {
                e.stopPropagation();
                cancel();
              }
            }}
            aria-label="Kind"
            className="mem-row__kind"
          >
            {KINDS.map((k) => (
              <option key={k.value} value={k.value}>
                {k.label}
              </option>
            ))}
          </Select>
          <span className="mem-row__hint">
            <Button type="button" size="sm" variant="primary" title="Save (Enter)" loading={saving} onClick={() => void commit()}>
              Save
            </Button>
            <Button type="button" size="sm" title="Cancel (Esc)" disabled={saving} onClick={cancel}>
              Cancel
            </Button>
          </span>
        </div>
      </li>
    );

  return (
    <li className="mem-row">
      <div
        className={cx("mem-row__text selectable", !disabled && "is-editable")}
        role="button"
        tabIndex={disabled ? -1 : 0}
        title={disabled ? undefined : "Click to edit"}
        onClick={() => {
          // Don't steal a text selection.
          if (!window.getSelection()?.toString()) start();
        }}
        onKeyDown={(e) => {
          if (e.key === "Enter" || e.key === " " || e.key === "F2") {
            e.preventDefault();
            start();
          }
        }}
      >
        {m.text}
      </div>
      <div className="mem-row__meta">
        {showKind && <span className={cx("kind-tag", `kind-tag--${m.kind}`)}>{KINDS.find((k) => k.value === m.kind)?.label}</span>}
        <span title={m.origin ? `Saved ${m.origin}` : undefined}>
          {m.source === "explicit" ? "You asked" : "Learned"}
          {m.origin && /^after /.test(m.origin) ? `, ${m.origin}` : ""}
        </span>
        {m.replaced && (
          <span className="mem-row__was" title={`Replaced: ${m.replaced}`}>
            was: {m.replaced.length > 60 ? `${m.replaced.slice(0, 59)}…` : m.replaced}
          </span>
        )}
        <span className="num">{relativeTime(m.createdAt)}</span>
      </div>
      <div className="mem-row__actions">
        <IconButton size="sm" label="Edit" icon={<Pencil size={14} />} disabled={disabled} onClick={start} />
        <IconButton size="sm" label="Forget this" icon={<Trash2 size={14} />} disabled={disabled} onClick={onDelete} />
      </div>
    </li>
  );
}

// ───────────────────────── People's dates ─────────────────────────

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const DAY_MS = 86_400_000;

function untilDate(next: number): string {
  const days = Math.round((next - new Date().setHours(0, 0, 0, 0)) / DAY_MS);
  return days <= 0 ? "today" : days === 1 ? "tomorrow" : `in ${days} days`;
}

/** Undo toast for a people.* change (through Activity, like the tools' changes). */
function undoToast(title: string, body: string, activityId: string | undefined, after: () => void) {
  toast(
    {
      title,
      body,
      level: "info",
      ...(activityId ? { action: { label: "Undo", run: () => void rpcSafe("activity.undo", { id: activityId }, "Couldn't undo that").then(after) } } : {}),
    },
    7000,
  );
}

const STATUS: Record<ProjectView["status"], string> = { active: "Active", paused: "Paused", blocked: "Blocked", done: "Done" };

/** What setting a status writes: a project note the status rules in core/src/memory/projects.ts read back. */
const STATUS_NOTE: Record<ProjectView["status"], string> = { active: "in progress", paused: "on hold", blocked: "blocked", done: "finished" };
const statusLine = (name: string, status: ProjectView["status"]) => `“${name}” project: ${STATUS_NOTE[status]}`;
const isStatusLine = (name: string, text: string) => text.startsWith(`“${name}” project: `);

/**
 * Projects (grouped from project memories by core): status and the people involved. A row opens to its notes
 * (editable and forgettable like any memory) and a status picker.
 */
function Projects({
  projects,
  items,
  disabled,
  onDelete,
  onSave,
  onAdded,
}: {
  projects: ProjectView[];
  items: MemoryItem[];
  disabled: boolean;
  onDelete: (m: MemoryItem) => void;
  onSave: (m: MemoryItem, patch: { text?: string; kind?: Kind }) => Promise<boolean>;
  onAdded: (m: MemoryItem) => void;
}) {
  const [open, setOpen] = useState<string | null>(null);
  const byId = useMemo(() => new Map(items.map((m) => [m.id, m])), [items]);

  const setStatus = async (p: ProjectView, status: ProjectView["status"]) => {
    if (status === p.status) return;
    const text = statusLine(p.name, status);
    // Reuse the status line this picker wrote last time, so changing it twice doesn't leave two notes.
    const own = p.memoryIds.map((id) => byId.get(id)).find((m) => m && m.kind === "project" && isStatusLine(p.name, m.text));
    if (own) {
      await onSave(own, { text });
      return;
    }
    const added = await rpcSafe("memory.add", { text, kind: "project" }, "Couldn't change the status");
    if (!added) return;
    // Core folds a near-duplicate into the note it already has; then that note becomes the status line.
    if (added.text !== text) {
      const fixed = await rpcSafe("memory.update", { id: added.id, text }, "Couldn't change the status");
      if (fixed) onAdded(fixed);
    } else onAdded(added);
  };

  return (
    <section className="mem-dates" aria-labelledby="mem-projects-h">
      <h2 id="mem-projects-h" className="mem-dates__head">
        Projects <span className="section-count">{projects.length}</span>
      </h2>
      <ul className="mem-list" role="list">
        {projects.map((p) => {
          const isOpen = open === p.name;
          const notes = p.memoryIds.map((id) => byId.get(id)).filter((m): m is MemoryItem => !!m);
          return (
            <li key={p.name} className={cx("proj", isOpen && "is-open")}>
              <button type="button" className="proj__head" aria-expanded={isOpen} onClick={() => setOpen(isOpen ? null : p.name)}>
                <ChevronRight size={14} className="proj__chev" aria-hidden />
                <span className="proj__name">
                  {p.name}
                  {p.people.length > 0 && <span className="mem-row__sub"> with {p.people.join(", ")}</span>}
                </span>
                <span className="proj__meta">
                  <span className={cx("proj__status-word", `is-${p.status}`)}>{STATUS[p.status]}</span>
                  <span className="num">
                    {p.notes.length} note{p.notes.length === 1 ? "" : "s"}
                  </span>
                  <span className="num">{relativeTime(p.updatedAt)}</span>
                </span>
              </button>
              {isOpen && (
                <div className="proj__body">
                  <div className="proj__controls">
                    <label className="proj__status">
                      <span>Status</span>
                      <Select value={p.status} disabled={disabled} onChange={(e) => void setStatus(p, e.target.value as ProjectView["status"])} aria-label={`Status of ${p.name}`}>
                        {(Object.keys(STATUS) as ProjectView["status"][]).map((s) => (
                          <option key={s} value={s}>
                            {STATUS[s]}
                          </option>
                        ))}
                      </Select>
                    </label>
                    {p.people.length > 0 && <span className="proj__people">With {p.people.join(", ")}</span>}
                  </div>
                  <ul className="mem-list proj__notes" role="list">
                    {notes.length > 0
                      ? notes.map((m) => <MemoryRow key={m.id} m={m} onDelete={() => onDelete(m)} onSave={(patch) => onSave(m, patch)} disabled={disabled} />)
                      : p.notes.map((n, i) => (
                          <li key={i} className="mem-row">
                            <div className="mem-row__text selectable">{n}</div>
                          </li>
                        ))}
                  </ul>
                </div>
              )}
            </li>
          );
        })}
      </ul>
    </section>
  );
}

/** Birthdays and anniversaries (yearly events on Argus's calendar), soonest first. */
function PeopleDates({ disabled }: { disabled: boolean }) {
  const conn = useJarvis((s) => s.conn);
  const rev = useJarvis((s) => s.calendarRev);
  const [dates, setDates] = useState<PersonDate[] | null>(null);
  const [editing, setEditing] = useState<string | null>(null);
  const load = () => void rpc("people.dates", {}).then(setDates).catch(() => setDates([]));

  useEffect(() => {
    if (conn === "connected") load();
  }, [conn, rev]);

  if (!dates?.length) return null;

  const remove = async (d: PersonDate) => {
    const r = await rpcSafe("people.deleteDate", { eventId: d.eventId }, "Couldn't delete that date");
    if (!r) return;
    setDates((list) => list?.filter((x) => x.eventId !== d.eventId) ?? null);
    undoToast("Date deleted", d.title, r.activityId, load);
  };

  return (
    <section className="mem-dates" aria-labelledby="mem-dates-h">
      <h2 id="mem-dates-h" className="mem-dates__head">
        Dates <span className="section-count">{dates.length}</span>
      </h2>
      <ul className="mem-list" role="list">
        {dates.map((d) =>
          editing === d.eventId ? (
            <DateEdit key={d.eventId} d={d} onDone={() => setEditing(null)} onSaved={load} />
          ) : (
            <li key={d.eventId} className="mem-row">
              <div className="mem-row__text">{d.title}</div>
              <div className="mem-row__meta">
                <span className="kind-tag kind-tag--person">
                  {d.day} {MONTHS[d.month - 1]}
                  {d.year ? `, ${d.year}` : ""}
                </span>
                <span className="num">{untilDate(d.next)}</span>
              </div>
              <div className="mem-row__actions">
                <IconButton size="sm" label="Change the date" icon={<Pencil size={14} />} disabled={disabled} onClick={() => setEditing(d.eventId)} />
                <IconButton size="sm" label="Delete this date" icon={<Trash2 size={14} />} disabled={disabled} onClick={() => void remove(d)} />
              </div>
            </li>
          ),
        )}
      </ul>
    </section>
  );
}

function DateEdit({ d, onDone, onSaved }: { d: PersonDate; onDone: () => void; onSaved: () => void }) {
  const [month, setMonth] = useState(d.month);
  const [day, setDay] = useState(String(d.day));
  const [year, setYear] = useState(d.year ? String(d.year) : "");
  const [saving, setSaving] = useState(false);
  const save = async () => {
    const dd = Number(day);
    const yy = year.trim() ? Number(year) : null;
    if (dd === d.day && month === d.month && (yy ?? undefined) === d.year) return onDone();
    setSaving(true);
    const r = await rpcSafe("people.setDate", { eventId: d.eventId, month, day: dd, year: yy }, "Couldn't change that date");
    setSaving(false);
    if (!r) return;
    onSaved();
    onDone();
    undoToast("Date changed", `${r.date.title}: ${r.date.day} ${MONTHS[r.date.month - 1]}`, r.activityId, onSaved);
  };
  return (
    <li className="mem-row is-editing">
      <form
        className="mem-date-edit"
        onSubmit={(e) => {
          e.preventDefault();
          void save();
        }}
        onKeyDown={(e) => {
          if (e.key === "Escape") {
            e.stopPropagation();
            onDone();
          }
        }}
      >
        <span className="mem-date-edit__title">{d.title}</span>
        <input className="mem-date-edit__day" type="number" min={1} max={31} value={day} onChange={(e) => setDay(e.target.value)} aria-label="Day" autoFocus />
        <Select value={String(month)} onChange={(e) => setMonth(Number(e.target.value))} aria-label="Month">
          {MONTHS.map((m, i) => (
            <option key={m} value={i + 1}>
              {m}
            </option>
          ))}
        </Select>
        <input className="mem-date-edit__year" type="number" min={1900} max={2200} placeholder="Year" value={year} onChange={(e) => setYear(e.target.value)} aria-label="Year (optional)" />
        <Button type="submit" size="sm" variant="primary" loading={saving}>
          Save
        </Button>
        <Button type="button" size="sm" onClick={onDone}>
          Cancel
        </Button>
      </form>
    </li>
  );
}
