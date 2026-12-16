/**
 * The agent wall service. Idle (no timers, no file handles, nothing in memory) until a local desktop client
 * watches it; while watched it ticks every TICK_MS:
 *   - on open, and then from recursive folder watchers (a full listing every RESCAN_MS, or every DISCOVER_MS when
 *     the watchers can't start): start tracking transcripts changed lately;
 *   - every tick: stat the tracked files and read only the bytes appended since last time;
 *   - every T3_MS: read T3 Code's thread titles and run states (read-only, closed again);
 *   - every GIT_MS: `git diff --shortstat HEAD` once per shown checkout, one at a time;
 * and sends the watchers what changed, at most once per tick.
 */
import { createHash } from "node:crypto";
import { watch as watchFolder, type FSWatcher } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import type { AgentWallAgent, AgentWallSource, AgentWallState, AgentWallUpdate } from "@jarvis/protocol";
import type { Logger } from "../util/log.ts";
import { run } from "../util/proc.ts";
import { feedClaude, parseLine } from "./claude.ts";
import { feedCodex, parseCodexLine } from "./codex.ts";
import { classify, defaultRoots, discover, type Found, type Roots } from "./discover.ts";
import { newModel, type AgentModel } from "./model.ts";
import { JsonlTail } from "./tail.ts";
import { readT3Map, type T3Info } from "./t3map.ts";
import { oneLine } from "./text.ts";

/** Tiles on the wall; the rest are counted as "+N more". */
export const MAX_TILES = 9;
export const TICK_MS = 750;
/** Folder listing interval when the folder watchers are unavailable… */
const DISCOVER_MS = 5_000;
/** …and the safety-net listing when they are up. */
const RESCAN_MS = 60_000;
const T3_MS = 8_000;
const GIT_MS = 15_000;
const GIT_IDLE_MS = 120_000;
/** Transcripts changed this recently are read (a quiet one may still be running a long build). */
const TRACK_WINDOW_MS = 30 * 60_000;
/** A working agent whose transcript has been quiet this long has stopped (crashed, closed)… */
const STALE_MS = 10 * 60_000;
/** …unless it is waiting on a command or a subagent, which can take a while. */
const STALE_BUSY_MS = 30 * 60_000;
/** A T3 thread T3 still calls running, quiet this long, is shown as stopped. */
const STALE_T3_MS = 60 * 60_000;
/** How long a finished agent's tile stays up saying so. */
export const LINGER_MS = 20_000;
/** Most transcripts tracked at once. */
const MAX_TRACKED = 60;

export interface CheckoutStat {
  files: number;
  added: number;
  removed: number;
}

export interface WallDeps {
  log: Logger;
  /** Send an update to every watcher that is still connected. */
  send(watchers: string[], update: AgentWallUpdate): void;
  /** Whether a watcher is still a connected local desktop client. */
  alive(id: string): boolean;
  roots?: () => Roots;
  t3?: () => Map<string, T3Info>;
  git?: (cwd: string) => Promise<CheckoutStat | null>;
  now?: () => number;
  tickMs?: number;
  /** false = never start folder watchers (tests): rely on listings. */
  folderWatch?: boolean;
}

interface Tracked {
  id: string;
  file: string;
  source: AgentWallSource;
  account?: string;
  signIn?: string;
  parentFile?: string;
  metaFile?: string;
  meta?: { description?: string; finished?: boolean; agentType?: string };
  metaMtime?: number;
  tail: JsonlTail;
  model: AgentModel;
  state: AgentWallState;
  shown: boolean;
  /** When a shown agent stopped working. */
  doneAt?: number;
  /** The model.rev at which it last stopped being shown (so it isn't shown again until it works again). */
  retiredRev?: number;
  missing?: boolean;
}

const idFor = (file: string) => createHash("sha1").update(path.resolve(file).toLowerCase()).digest("hex").slice(0, 12);
const familyKey = (key: string) => createHash("sha1").update(key).digest("hex").slice(0, 10);

/**
 * Where a new tile goes in the sticky order: right after the last tile of its own family when one is up (so a
 * parent and its subagents sit together), else at the end. Tiles already up keep their order.
 */
export function placeTile(order: string[], id: string, family: string | undefined, familyOf: (id: string) => string | undefined): string[] {
  const next = order.filter((x) => x !== id);
  let at = -1;
  if (family) for (let i = next.length - 1; i >= 0 && at < 0; i--) if (familyOf(next[i]!) === family) at = i + 1;
  if (at < 0) next.push(id);
  else next.splice(at, 0, id);
  return next;
}

/** The project a checkout belongs to: T3 worktree and project folders by their project name, else the folder name. */
export function projectOf(cwd: string | undefined): string | undefined {
  if (!cwd) return undefined;
  const p = cwd.replace(/\\/g, "/");
  const t3 = p.match(/\/\.t3\/(?:worktrees|projects)\/([^/]+)/i);
  if (t3) return t3[1];
  if (/\/\.t3\/scratch\//i.test(p)) return "Scratch";
  return path.basename(p.replace(/\/+$/, "")) || undefined;
}

/** Runs git with nothing a checkout's own config could start (fsmonitor, external diff) and without taking locks. */
export async function gitShortstat(cwd: string): Promise<CheckoutStat | null> {
  try {
    await fs.access(cwd);
  } catch {
    return null;
  }
  const r = await run("git", ["-c", "core.fsmonitor=false", "-c", "core.untrackedCache=false", "-C", cwd, "diff", "--shortstat", "--no-ext-diff", "--no-textconv", "HEAD", "--"], {
    timeoutMs: 4000,
    env: { ...process.env, GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0" },
    maxBuffer: 4096,
  });
  if (r.code !== 0) return null;
  return parseShortstat(r.stdout);
}

export function parseShortstat(s: string): CheckoutStat {
  const n = (re: RegExp) => Number(s.match(re)?.[1] ?? 0);
  return { files: n(/(\d+) files? changed/), added: n(/(\d+) insertions?\(\+\)/), removed: n(/(\d+) deletions?\(-\)/) };
}

export class AgentWall {
  private watchers = new Set<string>();
  private tracked = new Map<string, Tracked>();
  private timer: NodeJS.Timeout | null = null;
  private ticking: Promise<void> | null = null;
  private lastDiscover = 0;
  private lastT3 = 0;
  private lastGit = 0;
  private gitBusy = false;
  private t3 = new Map<string, T3Info>();
  /** git shortstat per checkout, with the edit count of its agents when it was taken. */
  private checkouts = new Map<string, { stat: CheckoutStat | null; at: number; edits: string }>();
  /** Tiles in display order (sticky: a tile keeps its place while it is up). */
  private order: string[] = [];
  /** What each client last got per agent (a signature), so only changes are sent. */
  private sent = new Map<string, string>();
  private more = 0;
  private failures = 0;
  private readonly now: () => number;
  private readonly tickMs: number;

  constructor(private readonly d: WallDeps) {
    this.now = d.now ?? Date.now;
    this.tickMs = d.tickMs ?? TICK_MS;
  }

  get watching(): number {
    return this.watchers.size;
  }

  get trackedCount(): number {
    return this.tracked.size;
  }

  /** A client starts or stops watching. Starting returns everything (and starts the service if it was idle). */
  async watch(clientId: string, on: boolean): Promise<AgentWallUpdate | null> {
    if (!on) {
      this.watchers.delete(clientId);
      if (!this.watchers.size) this.stop();
      return null;
    }
    const first = !this.watchers.size;
    this.watchers.add(clientId);
    if (first) {
      this.lastDiscover = 0;
      this.lastT3 = 0;
      this.lastGit = 0;
    }
    await this.tickNow(false);
    if (!this.timer && this.watchers.size) this.schedule();
    return this.full();
  }

  /** Stops everything and forgets what it read. */
  stop(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.closeFolderWatch();
    this.watchers.clear();
    this.tracked.clear();
    this.order = [];
    this.sent.clear();
    this.t3.clear();
    this.checkouts.clear();
    this.more = 0;
  }

  private schedule(): void {
    if (this.timer || !this.watchers.size) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.tickNow(true).finally(() => this.schedule());
    }, this.tickMs);
    this.timer.unref?.();
  }

  /** One tick (tests call this directly). With `emit`, sends what changed to the watchers. */
  async tickNow(emit = true): Promise<void> {
    if (this.ticking) return this.ticking;
    this.ticking = this.tick(emit)
      .then(() => {
        this.failures = 0;
      })
      .catch((e) => {
        // Never let the wall take anything else down; back off quietly after repeated failures.
        if (++this.failures <= 3) this.d.log.warn("agent wall tick failed", { err: (e as Error)?.message ?? String(e) });
      })
      .finally(() => {
        this.ticking = null;
      });
    return this.ticking;
  }

  private async tick(emit: boolean): Promise<void> {
    for (const id of [...this.watchers]) if (!this.d.alive(id)) this.watchers.delete(id);
    if (!this.watchers.size) {
      this.stop();
      return;
    }
    const now = this.now();
    if (!this.roots) {
      this.roots = (this.d.roots ?? defaultRoots)();
      if (this.d.folderWatch !== false) this.openFolderWatch(this.roots);
    }
    // With the folder watchers up, new transcripts arrive through them and a full listing is only a safety net.
    if (now - this.lastDiscover >= (this.folderWatches.length ? RESCAN_MS : DISCOVER_MS)) {
      this.lastDiscover = now;
      await this.discover(now);
    } else if (this.changed.size) {
      const files = [...this.changed];
      this.changed.clear();
      const found: Found[] = [];
      for (const file of files) {
        if (this.tracked.has(idFor(file))) continue;
        const f = await classify(file, this.roots).catch(() => null);
        if (f) found.push(f);
      }
      this.track(found);
    }
    if (now - this.lastT3 >= T3_MS) {
      this.lastT3 = now;
      try {
        this.t3 = (this.d.t3 ?? readT3Map)();
      } catch {
        this.t3 = new Map();
      }
    }
    await Promise.all([...this.tracked.values()].map((t) => this.read(t)));
    this.resolve(now);
    if (now - this.lastGit >= GIT_MS && !this.gitBusy) {
      this.lastGit = now;
      void this.refreshGit(now);
    }
    if (emit) this.emitChanges();
  }

  private roots: Roots | null = null;
  private folderWatches: FSWatcher[] = [];
  /** Transcript paths the folder watchers reported since the last tick. */
  private changed = new Set<string>();

  /** Recursive folder watchers on the transcript roots (one OS handle each; ReadDirectoryChangesW on Windows). */
  private openFolderWatch(roots: Roots): void {
    for (const dir of [...roots.claude.map((r) => r.projects), ...roots.codex.map((r) => r.sessions)]) {
      try {
        const w = watchFolder(dir, { recursive: true, persistent: false }, (_ev, name) => {
          if (name && String(name).endsWith(".jsonl") && this.changed.size < 500) this.changed.add(path.join(dir, String(name)));
        });
        w.on("error", () => {
          // Fall back to listing the folders every DISCOVER_MS.
          w.close();
          this.folderWatches = this.folderWatches.filter((x) => x !== w);
        });
        this.folderWatches.push(w);
      } catch {}
    }
  }

  private closeFolderWatch(): void {
    for (const w of this.folderWatches) {
      try {
        w.close();
      } catch {}
    }
    this.folderWatches = [];
    this.changed.clear();
    this.roots = null;
  }

  private async discover(now: number): Promise<void> {
    try {
      this.track(await discover(this.roots ?? (this.d.roots ?? defaultRoots)(), now - TRACK_WINDOW_MS, now));
    } catch {}
  }

  private track(found: Found[]): void {
    found.sort((a, b) => b.mtimeMs - a.mtimeMs);
    const since = this.now() - TRACK_WINDOW_MS;
    for (const f of found) {
      const id = idFor(f.file);
      if (this.tracked.has(id) || f.mtimeMs < since) continue;
      if (this.tracked.size >= MAX_TRACKED) break;
      this.tracked.set(id, {
        id,
        file: f.file,
        source: f.source,
        ...(f.account ? { account: f.account } : {}),
        ...(f.signIn ? { signIn: f.signIn } : {}),
        ...(f.parentFile ? { parentFile: f.parentFile } : {}),
        ...(f.metaFile ? { metaFile: f.metaFile } : {}),
        tail: new JsonlTail(f.file),
        model: newModel(),
        state: "finished",
        shown: false,
      });
    }
  }

  private async read(t: Tracked): Promise<void> {
    let lines: string[];
    try {
      lines = await t.tail.read();
      t.missing = false;
    } catch {
      t.missing = true;
      return;
    }
    const now = this.now();
    for (const line of lines) {
      try {
        if (t.source === "codex") {
          const e = parseCodexLine(line);
          if (e) feedCodex(t.model, e, now);
        } else {
          const e = parseLine(line);
          if (e) feedClaude(t.model, e, now);
        }
      } catch {
        // One odd line never stops the rest.
      }
    }
    if (t.metaFile) {
      try {
        const st = await fs.stat(t.metaFile);
        if (st.mtimeMs !== t.metaMtime) {
          t.metaMtime = st.mtimeMs;
          const m = JSON.parse(await fs.readFile(t.metaFile, "utf8"));
          t.meta = { description: typeof m?.description === "string" ? m.description : undefined, finished: m?.finished === true, agentType: typeof m?.agentType === "string" ? m.agentType : undefined };
          t.model.rev++;
        }
      } catch {}
    }
  }

  private t3For(t: Tracked): T3Info | undefined {
    // A Claude Code transcript is named after its session id; a Codex rollout carries its thread id inside.
    const native = t.source === "claude" ? path.basename(t.file, ".jsonl") : t.model.nativeId;
    return native ? this.t3.get(native) : undefined;
  }

  private stateOf(t: Tracked, now: number): AgentWallState {
    if (t.missing) return "stopped";
    const quiet = now - Math.max(t.tail.mtimeMs, t.model.lastAt);
    if (t.source === "subagent" && t.meta?.finished) return t.model.phase === "failed" ? "failed" : "finished";
    const t3 = t.source === "subagent" ? undefined : this.t3For(t);
    if (t3?.state) {
      if (t3.state === "working") return quiet > STALE_T3_MS ? "stopped" : "working";
      return t3.state;
    }
    switch (t.model.phase) {
      case "working":
        return quiet <= (t.model.pending.size ? STALE_BUSY_MS : STALE_MS) ? "working" : "stopped";
      case "failed":
        return "failed";
      case "stopped":
        return "stopped";
      default:
        return "finished";
    }
  }

  /** Works out each agent's state and which tiles are up. */
  private resolve(now: number): void {
    for (const t of this.tracked.values()) {
      const prev = t.state;
      t.state = this.stateOf(t, now);
      if (t.state === "working") {
        if (!t.shown && (t.retiredRev === undefined || t.model.rev > t.retiredRev)) {
          t.shown = true;
          t.retiredRev = undefined;
        }
        t.doneAt = undefined;
      } else if (t.shown) {
        if (prev === "working" || t.doneAt === undefined) t.doneAt = now;
        if (now - t.doneAt >= LINGER_MS) {
          t.shown = false;
          t.retiredRev = t.model.rev;
        }
      }
      if (!t.shown && t.state !== "working") {
        const quiet = now - Math.max(t.tail.mtimeMs, t.model.lastAt);
        if (quiet > TRACK_WINDOW_MS || t.missing) this.tracked.delete(t.id);
      }
    }
    const visible = [...this.tracked.values()].filter((t) => t.shown);
    const ids = new Set(visible.map((t) => t.id));
    let order = this.order.filter((id) => ids.has(id));
    const fresh = visible.filter((t) => !order.includes(t.id)).sort((a, b) => (a.model.startedAt ?? 0) - (b.model.startedAt ?? 0));
    const families = new Map<string, string | undefined>();
    const familyOf = (id: string) => {
      if (!families.has(id)) {
        const t = this.tracked.get(id);
        families.set(id, t ? this.familyOf(t) : undefined);
      }
      return families.get(id);
    };
    for (const t of fresh) if (order.length < MAX_TILES) order = placeTile(order, t.id, familyOf(t.id), familyOf);
    // A finished tile may give its place to a working agent that has none: one of its own family's first.
    const waiting = fresh.filter((t) => !order.includes(t.id) && t.state === "working");
    for (const w of waiting) {
      const done = (id: string) => this.tracked.get(id)?.state !== "working";
      let i = order.findIndex((id) => done(id) && familyOf(id) === familyOf(w.id));
      if (i < 0) i = order.findIndex(done);
      if (i < 0) break;
      const hasFamily = order.some((id, j) => j !== i && familyOf(id) === familyOf(w.id));
      if (hasFamily) order = placeTile(order.filter((_, j) => j !== i), w.id, familyOf(w.id), familyOf);
      else order[i] = w.id;
    }
    this.order = order;
    this.more = visible.filter((t) => !order.includes(t.id) && t.state === "working").length;
  }

  private async refreshGit(now: number): Promise<void> {
    this.gitBusy = true;
    try {
      // Edits and commands seen per checkout: git runs again only after its agents did something (or every
      // GIT_IDLE_MS), so a wall left open on quiet agents spawns nothing.
      const work = new Map<string, string>();
      for (const id of this.order) {
        const m = this.tracked.get(id)?.model;
        if (m?.cwd) work.set(m.cwd, `${work.get(m.cwd) ?? ""}|${m.added},${m.removed},${m.commands.map((c) => c.id + c.status).join(",")}`);
      }
      for (const [cwd, edits] of work) {
        if (!this.watchers.size) break;
        const prev = this.checkouts.get(cwd);
        if (prev && prev.stat === null && now - prev.at < 60_000) continue; // not a git checkout: ask again later
        if (prev && prev.edits === edits && now - prev.at < GIT_IDLE_MS) continue;
        let stat: CheckoutStat | null = null;
        try {
          stat = await (this.d.git ?? gitShortstat)(cwd);
        } catch {}
        this.checkouts.set(cwd, { stat, at: now, edits });
      }
    } finally {
      this.gitBusy = false;
    }
  }

  /**
   * Its family: a subagent belongs to its parent session, a T3 thread to the top of its chain of delegations (and a
   * subagent of a T3 thread's session to that same chain). Anything else is a family of one.
   */
  private familyOf(t: Tracked): string {
    const native = t.source === "subagent" && t.parentFile ? path.basename(t.parentFile, ".jsonl") : undefined;
    const t3 = native ? this.t3.get(native) : t.source === "subagent" ? undefined : this.t3For(t);
    if (t3) return familyKey(`t3:${t3.rootThreadId ?? t3.parentThreadId ?? t3.threadId}`);
    return familyKey(`s:${t.parentFile ? idFor(t.parentFile) : t.id}`);
  }

  private view(t: Tracked): AgentWallAgent {
    const m = t.model;
    const t3 = t.source === "subagent" ? undefined : this.t3For(t);
    let parentId: string | undefined;
    let parentTitle: string | undefined;
    if (t.parentFile) {
      const pid = idFor(t.parentFile);
      const p = this.tracked.get(pid);
      parentId = pid;
      parentTitle = p ? this.titleOf(p) : this.t3.get(path.basename(t.parentFile, ".jsonl"))?.title;
    } else if (t3?.parentThreadId) {
      for (const o of this.tracked.values()) {
        if (o !== t && this.t3For(o)?.threadId === t3.parentThreadId) parentId = o.id;
      }
      parentTitle = t3.parentTitle;
    }
    const co = m.cwd ? this.checkouts.get(m.cwd)?.stat : undefined;
    return {
      id: t.id,
      source: t.source,
      title: this.titleOf(t),
      ...(parentId ? { parentId } : {}),
      ...(parentTitle ? { parentTitle } : {}),
      ...((t3?.project ?? projectOf(m.cwd)) ? { project: t3?.project ?? projectOf(m.cwd) } : {}),
      ...(m.branch ? { branch: m.branch } : {}),
      ...(m.model ? { model: m.model } : {}),
      ...(t.account ? { account: t.account } : {}),
      ...(t.signIn ? { signIn: t.signIn } : {}),
      family: this.familyOf(t),
      state: t.state,
      ...(m.startedAt ? { startedAt: m.startedAt } : {}),
      updatedAt: Math.max(m.lastAt, t.tail.mtimeMs),
      ...(m.activity && t.state === "working" ? { activity: m.activity } : {}),
      ...(m.note ? { note: m.note } : {}),
      hunks: m.hunks,
      commands: m.commands,
      edits: { files: m.files.size, added: m.added, removed: m.removed },
      ...(co ? { checkout: co } : {}),
      rev: m.rev,
    };
  }

  private titleOf(t: Tracked): string {
    const m = t.model;
    const t3 = t.source === "subagent" ? undefined : this.t3For(t);
    const title = t3?.title || (t.meta?.description ? oneLine(t.meta.description, 100) : "") || m.customTitle || m.firstPrompt || m.lastPrompt || projectOf(m.cwd) || "Agent";
    return title.length > 100 ? `${title.slice(0, 99)}…` : title;
  }

  private signature(a: AgentWallAgent): string {
    return `${a.rev}|${a.state}|${a.title}|${a.parentTitle ?? ""}|${a.parentId ?? ""}|${a.family ?? ""}|${a.signIn ?? ""}|${a.checkout ? `${a.checkout.files},${a.checkout.added},${a.checkout.removed}` : ""}|${a.activity ?? ""}`;
  }

  /** Everything, for a client that just started watching. */
  full(): AgentWallUpdate {
    const agents = this.order.map((id) => this.tracked.get(id)).filter((t): t is Tracked => !!t).map((t) => this.view(t));
    for (const a of agents) this.sent.set(a.id, this.signature(a));
    this.lastOrderKey = `${this.order.join(",")}|${this.more}`;
    return { agents, gone: [], order: [...this.order], more: this.more, full: true, at: this.now() };
  }

  private lastOrderKey = "";
  private emitChanges(): void {
    const agents: AgentWallAgent[] = [];
    for (const id of this.order) {
      const t = this.tracked.get(id);
      if (!t) continue;
      const v = this.view(t);
      const sig = this.signature(v);
      if (this.sent.get(id) !== sig) {
        this.sent.set(id, sig);
        agents.push(v);
      }
    }
    const gone: string[] = [];
    for (const id of [...this.sent.keys()]) {
      if (!this.order.includes(id)) {
        this.sent.delete(id);
        gone.push(id);
      }
    }
    const orderKey = `${this.order.join(",")}|${this.more}`;
    if (!agents.length && !gone.length && orderKey === this.lastOrderKey) return;
    this.lastOrderKey = orderKey;
    this.d.send([...this.watchers], { agents, gone, order: [...this.order], more: this.more, at: this.now() });
  }
}
