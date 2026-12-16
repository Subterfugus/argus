/**
 * The agent wall: the coding agents working on this PC as split panes, edge to edge like the editor and terminal
 * they work in. Each pane is its agent's latest edits as a diff over its latest command and the tail of the output.
 * Calm by design: no looping animations (a wall stays up for hours), panes only re-render when their agent changed,
 * and every pane draws a capped number of lines.
 */
import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import type { AgentWallAgent, AgentWallCommand, AgentWallHunk } from "@jarvis/protocol";
import { highlightLine, langFor, type HlState } from "./highlight";
import { native } from "@/lib/native";
import { closeWall, useWall } from "./state";

/** Lines a tile draws at most (it clips what doesn't fit); an expanded tile draws everything it has. */
const TILE_LINES = 90;
const LEAVE_MS = 300;

const STATE_LABEL: Record<AgentWallAgent["state"], string> = { working: "Working", finished: "Finished", failed: "Failed", stopped: "Stopped" };
/** Hues for families of two or more panes (wall.css --fam-1…). */
const FAMILY_HUES = 6;

function ago(ms: number, now: number): string {
  const m = Math.max(0, Math.round((now - ms) / 60_000));
  if (m < 1) return "just now";
  if (m < 60) return `${m} min`;
  const h = Math.floor(m / 60);
  return `${h} h ${m % 60 ? `${m % 60} min` : ""}`.trim();
}

/** "claude-opus-5-5" → "Opus 5.5", "gpt-6.2-sol" → "GPT 6.2 Sol". */
function modelLabel(id?: string): string | undefined {
  if (!id) return undefined;
  const c = id.match(/^claude-([a-z]+)-(\d+)-(\d+)/);
  if (c) return `${c[1]![0]!.toUpperCase()}${c[1]!.slice(1)} ${c[2]}.${c[3]}`;
  const g = id.match(/^gpt-([\d.]+)-?([a-z]*)/);
  if (g) return `GPT ${g[1]}${g[2] ? ` ${g[2][0]!.toUpperCase()}${g[2].slice(1)}` : ""}`;
  return id;
}

/** Columns and per-row tile counts for n tiles in a w×h area, aiming for tiles a little wider than tall. */
export function layout(n: number, w: number, h: number): number[] {
  if (n <= 0) return [];
  let best: { rows: number[]; score: number } | null = null;
  for (let cols = 1; cols <= Math.min(n, 4); cols++) {
    const rowCount = Math.ceil(n / cols);
    if (rowCount > 3) continue;
    // Even rows, the bigger ones first (7 → 3, 2, 2).
    const rows = Array.from({ length: rowCount }, (_, i) => Math.floor(n / rowCount) + (i < n % rowCount ? 1 : 0));
    const tw = w / Math.max(...rows);
    const th = h / rowCount;
    const score = Math.abs(Math.log(tw / th / 1.35)) + (tw < 520 ? 2 : 0);
    if (!best || score < best.score) best = { rows, score };
  }
  return best?.rows ?? [n];
}

function useViewport() {
  const [size, setSize] = useState(() => ({ w: window.innerWidth, h: window.innerHeight }));
  useEffect(() => {
    let raf = 0;
    const on = () => {
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(() => setSize({ w: window.innerWidth, h: window.innerHeight }));
    };
    window.addEventListener("resize", on);
    return () => {
      window.removeEventListener("resize", on);
      cancelAnimationFrame(raf);
    };
  }, []);
  return size;
}

/** The clock for "12 min" labels: one timer for the whole wall, every 30 s, stopped while hidden. */
function useMinuteClock(): number {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    let t: ReturnType<typeof setInterval> | null = null;
    const start = () => {
      if (t || document.hidden) return;
      setNow(Date.now());
      t = setInterval(() => setNow(Date.now()), 30_000);
    };
    const stop = () => {
      if (t) clearInterval(t);
      t = null;
    };
    const vis = () => (document.hidden ? stop() : start());
    start();
    document.addEventListener("visibilitychange", vis);
    return () => {
      stop();
      document.removeEventListener("visibilitychange", vis);
    };
  }, []);
  return now;
}

/** `head`: the file's name and counts, on the first of a run of edits to the same file; the rest go without. */
function HunkView({ hunk, head }: { hunk: AgentWallHunk; head?: { added: number; removed: number; created: boolean } }) {
  const rows = useMemo(() => {
    const lang = langFor(hunk.file);
    const st: HlState = {};
    // Line numbers only when the edit said where it was (a structured patch, a diff header).
    const known = hunk.oldStart > 0 || hunk.newStart > 0;
    let oldNo = hunk.oldStart;
    let newNo = hunk.newStart;
    return hunk.lines.map((l, i) => {
      const kind = l[0] === "+" ? "add" : l[0] === "-" ? "del" : "ctx";
      let no: number;
      if (kind === "del") no = oldNo++;
      else {
        no = newNo++;
        if (kind === "ctx") oldNo++;
      }
      return { key: i, kind, no: known ? no : null, segs: highlightLine(l.slice(1), lang, st) };
    });
  }, [hunk]);
  const cutAt = Math.max(hunk.file.lastIndexOf("/"), hunk.file.lastIndexOf("\\")) + 1;
  return (
    <section className={`aw-hunk${head ? "" : " aw-hunk--more"}`}>
      {head && (
        <div className="aw-hunk__file" title={hunk.file}>
          {/* The folder gives way first (it is cut from the left), the file name never. */}
          <span className="aw-hunk__dir">
            <bdi>{hunk.file.slice(0, cutAt)}</bdi>
          </span>
          <span className="aw-hunk__name">{hunk.file.slice(cutAt)}</span>
          {head.created && <span className="aw-hunk__new">new file</span>}
          <Counts added={head.added} removed={head.removed} />
        </div>
      )}
      <div className="aw-code">
        {rows.map((r) => (
          <div key={r.key} className={`aw-line aw-line--${r.kind}`}>
            <span className="aw-line__no">{r.no ?? ""}</span>
            <span className="aw-line__mark">{r.kind === "add" ? "+" : r.kind === "del" ? "−" : ""}</span>
            <span className="aw-line__text">
              {r.segs.map(([t, s], i) => (t === "plain" ? s : <span key={i} className={`hl-${t}`}>{s}</span>))}
            </span>
          </div>
        ))}
        {hunk.more ? <div className="aw-line aw-line--more">{hunk.more} more lines</div> : null}
      </div>
    </section>
  );
}

function Counts({ added, removed }: { added: number; removed: number }) {
  if (!added && !removed) return null;
  return (
    <span className="aw-counts">
      {added > 0 && <span className="aw-plus">+{added}</span>}
      {removed > 0 && <span className="aw-minus">−{removed}</span>}
    </span>
  );
}

/** Hunks newest first, up to `budget` lines in all. */
function Diff({ hunks, budget }: { hunks: AgentWallHunk[]; budget: number }) {
  const shown: AgentWallHunk[] = [];
  let used = 0;
  for (const h of hunks) {
    if (used >= budget) break;
    shown.push(used + h.lines.length > budget ? { ...h, lines: h.lines.slice(0, Math.max(4, budget - used)), more: (h.more ?? 0) + h.lines.length - Math.max(4, budget - used) } : h);
    used += h.lines.length + 2;
  }
  // Edits to the same file that follow each other share one file line, with the counts of all of them.
  const count = (h: AgentWallHunk, mark: string) => h.lines.filter((l) => l[0] === mark).length;
  const heads = shown.map((h, i) => {
    if (i > 0 && shown[i - 1]!.file === h.file) return undefined;
    let end = i;
    while (end + 1 < shown.length && shown[end + 1]!.file === h.file) end++;
    const run = shown.slice(i, end + 1);
    return { added: run.reduce((n, x) => n + count(x, "+"), 0), removed: run.reduce((n, x) => n + count(x, "-"), 0), created: run.some((x) => x.created) };
  });
  return (
    <>
      {shown.map((h, i) => (
        <HunkView key={h.id} hunk={h} head={heads[i]} />
      ))}
    </>
  );
}

function commandStatus(cmd: AgentWallCommand): string {
  if (cmd.status === "running") return "Running";
  if (cmd.status === "background") return "In background";
  if (cmd.status === "ok") return "Passed";
  return cmd.exitCode !== undefined ? `Failed, exit ${cmd.exitCode}` : "Failed";
}

function CommandView({ cmd, lines }: { cmd: AgentWallCommand; lines: number }) {
  const out = cmd.output.slice(-lines);
  return (
    <div className={`aw-cmd aw-cmd--${cmd.status}`}>
      <div className="aw-cmd__head">
        <span className="aw-cmd__text">{cmd.description ?? cmd.command}</span>
        <span className="aw-cmd__status">{commandStatus(cmd)}</span>
      </div>
      {cmd.description && (
        <div className="aw-cmd__line">
          <span className="aw-prompt">$</span>
          {cmd.command}
        </div>
      )}
      {out.length > 0 && (
        <pre className="aw-cmd__out">
          {out.map((l, i) => (
            <div key={i}>{l || " "}</div>
          ))}
        </pre>
      )}
    </div>
  );
}

function fileCount(n: number): string {
  return `${n} ${n === 1 ? "file" : "files"}`;
}

/** The sign-in slot: T3 Code's name for it ("Claude 2") when this PC has more than one, else the tool. */
function signInLabel(agent: AgentWallAgent): string {
  const tool = agent.source === "codex" ? "Codex" : "Claude Code";
  if (!agent.signIn) return tool;
  return new RegExp(agent.source === "codex" ? "codex" : "claude", "i").test(agent.signIn) ? agent.signIn : `${tool} (${agent.signIn})`;
}

function shortTitle(t: string, max = 48): string {
  return t.length > max ? `${t.slice(0, max - 1).trimEnd()}…` : t;
}

/** A pane's place on the wall (1–9), and the hue of its family when the family has two or more panes up. */
interface PaneMark {
  num?: number;
  hue?: number;
  /** The parent's pane number when the parent is on the wall. */
  parentNum?: number;
}

/** Who it works for: "subagent of 3" when the parent is on the wall, else the parent's title, shortened. */
function Relation({ agent, parentNum, hue }: { agent: AgentWallAgent; parentNum?: number; hue?: number }) {
  const sub = agent.source === "subagent";
  if (!sub && !agent.parentTitle && !parentNum) return null;
  const words = sub ? "subagent of" : "delegated by";
  return (
    <span className="aw-id aw-id--rel" title={agent.parentTitle}>
      {parentNum ? (
        <>
          {words} <span className={`aw-ref${hue ? ` aw-fam-${hue}` : ""}`}>{parentNum}</span>
        </>
      ) : agent.parentTitle ? (
        `${words} ${shortTitle(agent.parentTitle)}`
      ) : (
        "subagent"
      )}
    </span>
  );
}

const Tile = memo(function Tile({ agent, now, expanded, onOpen, num, hue, parentNum }: { agent: AgentWallAgent; now: number; expanded?: boolean; onOpen?: (id: string) => void } & PaneMark) {
  const edits = agent.hunks.length > 0;
  const cmd = agent.commands[0];
  // With no edits to show, the pane is the agent's terminal: more of the output and of what ran before it.
  // Oldest first, so the strip reads downwards like a terminal and ends on the latest command.
  const older = agent.commands.slice(1, expanded ? 6 : edits ? 2 : 5).reverse();
  const doing = agent.state === "working" && agent.activity ? agent.activity : agent.note;
  return (
    <article
      className={`aw-tile aw-tile--${agent.state}${expanded ? " aw-tile--expanded" : ""}${edits ? "" : " aw-tile--noedits"}${hue ? ` aw-tile--fam aw-fam-${hue}` : ""}`}
      onClick={onOpen ? () => onOpen(agent.id) : undefined}
      role={onOpen ? "button" : undefined}
      tabIndex={onOpen ? 0 : undefined}
      onKeyDown={onOpen ? (e) => (e.key === "Enter" || e.key === " ") && onOpen(agent.id) : undefined}
      aria-label={onOpen ? `${num ? `${num}, ` : ""}${agent.title}: show only this agent` : undefined}
    >
      <header className="aw-tile__head">
        <div className="aw-tile__top">
          {num ? <span className="aw-num">{num}</span> : null}
          <h2 className="aw-tile__title">{agent.title}</h2>
          <span className="aw-state">
            {STATE_LABEL[agent.state]}
            {agent.startedAt && agent.state === "working" && <span className="aw-ago">{ago(agent.startedAt, now)}</span>}
          </span>
        </div>
        {/* The same slots in the same order on every pane: sign-in · model · project and branch · parent. */}
        <div className="aw-tile__meta">
          <span className="aw-ids">
            <span className="aw-id aw-id--who">{signInLabel(agent)}</span>
            {agent.model && <span className="aw-id aw-id--model">{modelLabel(agent.model)}</span>}
            {(agent.project || agent.branch) && (
              <span className="aw-id aw-where">
                {agent.project && <span className="aw-where__project">{agent.project}</span>}
                {agent.branch && <span className="aw-where__branch">{agent.branch}</span>}
              </span>
            )}
            <Relation agent={agent} parentNum={parentNum} hue={hue} />
          </span>
          {agent.edits.files > 0 && (
            <span className="aw-stat">
              {fileCount(agent.edits.files)} <Counts added={agent.edits.added} removed={agent.edits.removed} />
            </span>
          )}
          {expanded && agent.checkout && agent.checkout.files > 0 && (
            <span className="aw-stat">
              Uncommitted in the checkout: {fileCount(agent.checkout.files)} <Counts added={agent.checkout.added} removed={agent.checkout.removed} />
            </span>
          )}
        </div>
        {doing && <div className="aw-tile__now">{doing}</div>}
      </header>
      {edits && (
        <div className="aw-tile__body">
          <Diff hunks={agent.hunks} budget={expanded ? 10_000 : TILE_LINES} />
        </div>
      )}
      {(cmd || !edits) && (
        <footer className="aw-term">
          {older.map((c) => (
            <div key={c.id} className={`aw-older aw-older--${c.status}`}>
              <span className="aw-older__text">{c.description ?? c.command}</span>
              {c.status === "failed" && <span className="aw-older__code">{c.exitCode !== undefined ? `Failed, exit ${c.exitCode}` : "Failed"}</span>}
            </div>
          ))}
          {cmd ? <CommandView cmd={cmd} lines={expanded ? 16 : edits ? 4 : 40} /> : <div className="aw-term__none">No edits or commands yet</div>}
        </footer>
      )}
    </article>
  );
});

interface Slot {
  id: string;
  agent: AgentWallAgent;
  leaving: boolean;
}

/** Keeps a tile that left the wall on screen for LEAVE_MS so it can fade out. */
function useSlots(order: string[], agents: Map<string, AgentWallAgent>): Slot[] {
  const [leaving, setLeaving] = useState<Map<string, AgentWallAgent>>(new Map());
  const last = useRef<Map<string, AgentWallAgent>>(new Map());
  const timers = useRef(new Set<ReturnType<typeof setTimeout>>());
  useEffect(() => {
    const all = timers.current;
    return () => all.forEach(clearTimeout);
  }, []);
  useLayoutEffect(() => {
    const gone = [...last.current.entries()].filter(([id]) => !order.includes(id));
    const next = new Map<string, AgentWallAgent>();
    for (const id of order) {
      const a = agents.get(id);
      if (a) next.set(id, a);
    }
    last.current = next;
    if (!gone.length) return;
    setLeaving((m) => new Map([...m, ...gone]));
    // Not cleared by the next update: the fade must finish even when updates keep coming.
    const t = setTimeout(() => {
      timers.current.delete(t);
      setLeaving((m) => new Map([...m].filter(([id]) => !gone.some(([g]) => g === id))));
    }, LEAVE_MS);
    timers.current.add(t);
  }, [order, agents]);
  const slots: Slot[] = order.map((id) => agents.get(id)).filter((a): a is AgentWallAgent => !!a).map((a) => ({ id: a.id, agent: a, leaving: false }));
  for (const [id, a] of leaving) if (!order.includes(id)) slots.push({ id, agent: a, leaving: true });
  return slots;
}

/** How many screens the wall could be on; checked again when the window gets focus (a screen plugged in). */
function useMonitorCount(): number {
  const [n, setN] = useState(1);
  useEffect(() => {
    const read = () => void native.agentWallMonitors().then(setN, () => {});
    read();
    window.addEventListener("focus", read);
    return () => window.removeEventListener("focus", read);
  }, []);
  return n;
}

/**
 * Dragging the top bar to another screen moves the wall there. The window is fullscreen, so it can't follow the
 * pointer: while the button is held the pointer is captured, and once it leaves this screen (outside the page on
 * any side) the wall jumps to the screen it is now over.
 */
function useBarDrag(enabled: boolean) {
  const busy = useRef(false);
  if (!enabled) return {};
  return {
    onPointerDown: (e: ReactPointerEvent<HTMLElement>) => {
      if (e.button !== 0 || (e.target as HTMLElement).closest("button")) return;
      e.currentTarget.setPointerCapture(e.pointerId);
    },
    onPointerMove: (e: ReactPointerEvent<HTMLElement>) => {
      if (busy.current || !e.currentTarget.hasPointerCapture(e.pointerId)) return;
      const outside = e.clientX < 0 || e.clientY < 0 || e.clientX >= window.innerWidth || e.clientY >= window.innerHeight;
      if (!outside) return;
      busy.current = true;
      // Held a little past the move, so the window settling on the new screen can't start another one.
      void native.moveAgentWall(true).finally(() => setTimeout(() => (busy.current = false), 400));
    },
    onPointerUp: (e: ReactPointerEvent<HTMLElement>) => {
      if (e.currentTarget.hasPointerCapture(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId);
    },
  };
}

/**
 * Pane numbers (display order, 1–9) and family hues. A family gets a hue when two or more of its panes are up and
 * keeps it while any of them is; a lone agent stays neutral. The lowest free hue is taken, so the first families
 * get the most distinct ones.
 */
function usePaneMarks(slots: Slot[]): Map<string, PaneMark> {
  const hues = useRef(new Map<string, number>());
  const live = slots.filter((s) => !s.leaving);
  const count = new Map<string, number>();
  for (const s of live) if (s.agent.family) count.set(s.agent.family, (count.get(s.agent.family) ?? 0) + 1);
  for (const f of [...hues.current.keys()]) if (!count.has(f)) hues.current.delete(f);
  for (const [f, n] of count) {
    if (n < 2 || hues.current.has(f)) continue;
    const used = new Set(hues.current.values());
    let h = 1;
    while (used.has(h) && h <= FAMILY_HUES) h++;
    hues.current.set(f, h > FAMILY_HUES ? 1 + (hues.current.size % FAMILY_HUES) : h);
  }
  const nums = new Map(live.map((s, i) => [s.id, i + 1]));
  const out = new Map<string, PaneMark>();
  for (const s of slots) {
    const f = s.agent.family;
    const hue = f && (count.get(f) ?? 0) >= 2 ? hues.current.get(f) : undefined;
    const parentNum = s.agent.parentId ? nums.get(s.agent.parentId) : undefined;
    out.set(s.id, { ...(nums.has(s.id) ? { num: nums.get(s.id) } : {}), ...(hue ? { hue } : {}), ...(parentNum ? { parentNum } : {}) });
  }
  return out;
}

export default function Wall() {
  const wall = useWall();
  const now = useMinuteClock();
  const { w, h } = useViewport();
  const [expanded, setExpanded] = useState<string | null>(null);
  const slots = useSlots(wall.order, wall.agents);
  const working = [...wall.agents.values()].filter((a) => a.state === "working").length + wall.more;
  // The top bar is 3.1rem tall (wall.css).
  const rows = layout(slots.length, w, h - 3.1 * parseFloat(getComputedStyle(document.documentElement).fontSize));
  const expandedAgent = expanded ? wall.agents.get(expanded) : undefined;
  const marks = usePaneMarks(slots);
  const numbered = useRef<string[]>([]);
  numbered.current = slots.filter((s) => !s.leaving).map((s) => s.id);

  const monitors = useMonitorCount();
  const drag = useBarDrag(monitors > 1);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key.toLowerCase() === "m" && !e.ctrlKey && !e.altKey && !e.metaKey && monitors > 1) {
        e.preventDefault();
        void native.moveAgentWall(false);
        return;
      }
      // 1–9 open that pane alone (or switch to it from another one).
      if (/^[1-9]$/.test(e.key) && !e.ctrlKey && !e.altKey && !e.metaKey) {
        const id = numbered.current[Number(e.key) - 1];
        if (id) {
          e.preventDefault();
          setExpanded(id);
        }
        return;
      }
      if (e.key !== "Escape") return;
      e.preventDefault();
      if (expanded) setExpanded(null);
      else closeWall();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [expanded, monitors]);
  useEffect(() => {
    if (expanded && !wall.agents.has(expanded)) setExpanded(null);
  }, [expanded, wall.agents]);

  let k = 0;
  const grid = rows.map((count, r) => {
    const row = slots.slice(k, k + count);
    k += count;
    return (
      <div key={r} className="aw-row">
        {row.map((s) => (
          <div key={s.id} className={`aw-slot${s.leaving ? " aw-slot--leaving" : ""}`}>
            <Tile agent={s.agent} now={now} onOpen={s.leaving ? undefined : setExpanded} {...marks.get(s.id)} />
          </div>
        ))}
      </div>
    );
  });

  return (
    <div className="aw">
      <header className={`aw-bar${monitors > 1 ? " aw-bar--movable" : ""}`} {...drag}>
        <div className="aw-bar__title">
          {expandedAgent ? (
            <button className="aw-back" onClick={() => setExpanded(null)} title="Back to all agents (Esc)">
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
                <path d="M15 5l-7 7 7 7" />
              </svg>
              All agents
            </button>
          ) : (
            <span className="aw-bar__name">Agents</span>
          )}
          {wall.ready && (slots.length > 0 || expandedAgent) && <span className="aw-bar__count">{working ? `${working} working` : "None working"}</span>}
          {wall.ready && wall.more > 0 && <span className="aw-bar__count">{wall.more} more not shown</span>}
          {wall.conn !== "connected" && <span className="aw-bar__conn">{wall.conn === "unauthorized" ? "Argus refused the connection" : "Connecting to Argus…"}</span>}
          {wall.error && <span className="aw-bar__conn">{wall.error}</span>}
        </div>
        <div className="aw-bar__actions">
          {monitors > 1 && (
            <button
              className="aw-icon"
              onClick={() => void native.moveAgentWall(false)}
              aria-label={monitors > 2 ? "Move the agent wall to the next screen" : "Move the agent wall to the other screen"}
              title={`${monitors > 2 ? "Move to the next screen" : "Move to the other screen"} (M), or drag this bar there`}
            >
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
                <rect x="2.5" y="5" width="12" height="9" rx="1.5" />
                <path d="M6.5 18h4M8.5 14v4" />
                <path d="M17.5 9.5h4M19.5 7.5l2 2-2 2" />
              </svg>
            </button>
          )}
          <button className="aw-icon" onClick={closeWall} aria-label="Close the agent wall" title="Close (Esc)">
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" aria-hidden>
              <path d="M6 6l12 12M18 6L6 18" />
            </svg>
          </button>
        </div>
      </header>
      {expandedAgent ? (
        <main className="aw-zoom">
          <Tile agent={expandedAgent} now={now} expanded {...marks.get(expandedAgent.id)} />
        </main>
      ) : slots.length ? (
        <main className="aw-grid">{grid}</main>
      ) : wall.ready ? (
        <main className="aw-empty">
          <h1>No agents are working</h1>
          <p>They show up here as soon as they start: T3 Code threads, Claude Code and its subagents, and Codex.</p>
          <p className="aw-empty__hint">Esc closes the wall</p>
        </main>
      ) : (
        <main className="aw-empty">
          <p className="aw-empty__hint">{wall.conn === "connected" ? "Looking for agents…" : "Connecting to Argus…"}</p>
        </main>
      )}
    </div>
  );
}
