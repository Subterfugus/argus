/**
 * What the wall knows about one agent, built up line by line from its transcript (claude.ts, codex.ts).
 * Everything kept here is already capped and masked: a few hunks, a few commands, short lines.
 */
import type { AgentWallCommand, AgentWallHunk } from "@jarvis/protocol";
import { clip, displayPath, oneLine, tailLines } from "./text.ts";

/** Hunks kept per agent (newest first). */
export const MAX_HUNKS = 8;
/** Lines kept per hunk. */
export const MAX_HUNK_LINES = 40;
/** Commands kept per agent (newest first). */
export const MAX_COMMANDS = 4;
/** Output lines kept per command. */
export const MAX_OUTPUT_LINES = 14;
/** Characters per diff or output line. */
export const LINE_WIDTH = 200;

/** What the transcript says the agent is doing: working on a turn, done with it, or unknown (nothing read yet). */
export type Phase = "working" | "idle" | "stopped" | "failed" | "unknown";

export interface AgentModel {
  customTitle?: string;
  firstPrompt?: string;
  lastPrompt?: string;
  /** The id the agent's own tool uses (Claude session id, Codex thread id), to match T3 threads. */
  nativeId?: string;
  cwd?: string;
  branch?: string;
  model?: string;
  /** "t3-code", "cli", "sdk-ts", "T3 Code" (Codex originator)… */
  entrypoint?: string;
  phase: Phase;
  /** Tool calls still waiting for their result. */
  pending: Map<string, { name: string; input: Record<string, unknown>; at: number }>;
  hunks: AgentWallHunk[];
  commands: AgentWallCommand[];
  files: Set<string>;
  added: number;
  removed: number;
  activity?: string;
  note?: string;
  startedAt?: number;
  /** Time of the latest entry (from its timestamp, else when it was read). */
  lastAt: number;
  rev: number;
}

export function newModel(): AgentModel {
  return { phase: "unknown", pending: new Map(), hunks: [], commands: [], files: new Set(), added: 0, removed: 0, lastAt: 0, rev: 0 };
}

export function entryTime(e: { timestamp?: unknown }, fallback = Date.now()): number {
  const t = typeof e.timestamp === "string" ? Date.parse(e.timestamp) : typeof e.timestamp === "number" ? e.timestamp : NaN;
  return Number.isFinite(t) ? t : fallback;
}

export function touch(m: AgentModel, at: number): void {
  m.rev++;
  if (at > m.lastAt) m.lastAt = at;
  if (!m.startedAt || at < m.startedAt) m.startedAt = at;
}

/** Keeps a long hunk readable: up to MAX_HUNK_LINES starting a little before its first change. */
function trimHunk(lines: string[]): { lines: string[]; more?: number } {
  if (lines.length <= MAX_HUNK_LINES) return { lines };
  const first = Math.max(0, lines.findIndex((l) => l[0] === "+" || l[0] === "-"));
  const start = Math.max(0, Math.min(first - 3, lines.length - MAX_HUNK_LINES));
  return { lines: lines.slice(start, start + MAX_HUNK_LINES), more: lines.length - MAX_HUNK_LINES };
}

/** Diff lines with their prefix, clipped. Anything without a known prefix counts as context. */
function cleanLines(lines: unknown[]): string[] {
  const out: string[] = [];
  for (const raw of lines) {
    if (typeof raw !== "string") continue;
    if (raw.startsWith("\\")) continue; // "\ No newline at end of file"
    const p = raw[0] === "+" || raw[0] === "-" || raw[0] === " " ? raw[0] : " ";
    const body = p === raw[0] ? raw.slice(1) : raw;
    out.push(p + clip(body, LINE_WIDTH));
  }
  return out;
}

export interface RawHunk {
  oldStart?: number;
  newStart?: number;
  lines: unknown[];
}

/** Adds an edit's hunks (newest first) and counts its lines. */
export function addHunks(m: AgentModel, id: string, file: string, hunks: RawHunk[], at: number, created = false): void {
  if (!file || !hunks.length) return;
  const shown = displayPath(file, m.cwd);
  m.files.add(shown);
  const fresh: AgentWallHunk[] = [];
  hunks.forEach((h, i) => {
    const lines = cleanLines(Array.isArray(h.lines) ? h.lines : []);
    for (const l of lines) {
      if (l[0] === "+") m.added++;
      else if (l[0] === "-") m.removed++;
    }
    if (!lines.some((l) => l[0] === "+" || l[0] === "-")) return;
    const t = trimHunk(lines);
    fresh.push({
      id: `${id}:${i}`,
      file: shown,
      oldStart: Number(h.oldStart) || 0,
      newStart: Number(h.newStart) || 0,
      lines: t.lines,
      ...(t.more ? { more: t.more } : {}),
      ...(created ? { created: true } : {}),
      at,
    });
  });
  if (!fresh.length) return;
  // Within one edit the first hunk is the top of the file: keep that order, newest edit first.
  m.hunks = [...fresh, ...m.hunks.filter((h) => !h.id.startsWith(`${id}:`))].slice(0, MAX_HUNKS);
  touch(m, at);
}

/** A whole new file as one all-added hunk. */
export function addCreated(m: AgentModel, id: string, file: string, content: string, at: number): void {
  const lines = String(content ?? "").split(/\r?\n/);
  if (lines.length > 1 && lines[lines.length - 1] === "") lines.pop();
  addHunks(m, id, file, [{ oldStart: 0, newStart: 1, lines: lines.map((l) => `+${l}`) }], at, true);
}

/** Old text → new text as one hunk (when the transcript has no structured patch). */
export function addReplace(m: AgentModel, id: string, file: string, oldText: string, newText: string, at: number): void {
  const minus = String(oldText ?? "").split(/\r?\n/).map((l) => `-${l}`);
  const plus = String(newText ?? "").split(/\r?\n/).map((l) => `+${l}`);
  addHunks(m, id, file, [{ lines: [...(oldText ? minus : []), ...plus] }], at);
}

/** Parses unified diff text (git diff, Codex file changes) into hunks per file. */
export function parseUnifiedDiff(text: string, fallbackFile = ""): { file: string; hunks: RawHunk[] }[] {
  const out: { file: string; hunks: RawHunk[] }[] = [];
  let cur: { file: string; hunks: RawHunk[] } | null = null;
  let hunk: RawHunk | null = null;
  const fileFor = () => {
    if (!cur) {
      cur = { file: fallbackFile, hunks: [] };
      out.push(cur);
    }
    return cur;
  };
  for (const line of String(text ?? "").split(/\r?\n/)) {
    if (line.startsWith("diff --git ")) {
      cur = null;
      hunk = null;
      continue;
    }
    if (line.startsWith("+++ ")) {
      const name = line.slice(4).replace(/^b\//, "").trim();
      if (name !== "/dev/null") {
        if (cur && !cur.hunks.length) cur.file = name;
        else {
          cur = { file: name, hunks: [] };
          out.push(cur);
        }
      }
      hunk = null;
      continue;
    }
    if (line.startsWith("--- ")) {
      const name = line.slice(4).replace(/^a\//, "").trim();
      cur = { file: name === "/dev/null" ? fallbackFile : name, hunks: [] };
      out.push(cur);
      hunk = null;
      continue;
    }
    const at = line.match(/^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
    if (at) {
      hunk = { oldStart: Number(at[1]), newStart: Number(at[2]), lines: [] };
      fileFor().hunks.push(hunk);
      continue;
    }
    if (hunk && (line[0] === "+" || line[0] === "-" || line[0] === " ")) hunk.lines.push(line);
  }
  return out.filter((f) => f.file && f.hunks.length);
}

/** Parses Codex's apply_patch text ("*** Begin Patch / *** Update File: …"). */
export function parseApplyPatch(text: string): { file: string; hunks: RawHunk[]; created: boolean }[] {
  const out: { file: string; hunks: RawHunk[]; created: boolean }[] = [];
  let cur: { file: string; hunks: RawHunk[]; created: boolean } | null = null;
  let hunk: RawHunk | null = null;
  for (const line of String(text ?? "").split(/\r?\n/)) {
    const head = line.match(/^\*\*\* (Update|Add|Delete) File: (.+)$/);
    if (head) {
      cur = { file: head[2]!.trim(), hunks: [], created: head[1] === "Add" };
      out.push(cur);
      hunk = { lines: [] };
      cur.hunks.push(hunk);
      continue;
    }
    if (!cur || line.startsWith("*** ")) continue;
    if (line.startsWith("@@")) {
      hunk = { lines: [] };
      cur.hunks.push(hunk);
      continue;
    }
    if (hunk && (line[0] === "+" || line[0] === "-" || line[0] === " ")) hunk.lines.push(line);
  }
  for (const f of out) f.hunks = f.hunks.filter((h) => h.lines.length);
  return out.filter((f) => f.hunks.length);
}

/** Starts (or updates) a command. */
export function startCommand(m: AgentModel, id: string, command: string, description: string | undefined, at: number): void {
  const cmd: AgentWallCommand = {
    id,
    command: clip(String(command ?? "").trim().split(/\r?\n/).slice(0, 2).join(" ⏎ "), 240),
    ...(description ? { description: oneLine(description, 120) } : {}),
    output: [],
    status: "running",
    at,
  };
  m.commands = [cmd, ...m.commands.filter((c) => c.id !== id)].slice(0, MAX_COMMANDS);
  touch(m, at);
}

/** Finishes a command with its output and outcome. */
export function finishCommand(m: AgentModel, id: string, output: string, status: AgentWallCommand["status"], exitCode: number | undefined, at: number): void {
  const c = m.commands.find((x) => x.id === id);
  if (!c) return;
  c.output = tailLines(output, MAX_OUTPUT_LINES, LINE_WIDTH);
  c.status = status;
  if (exitCode !== undefined && Number.isFinite(exitCode)) c.exitCode = exitCode;
  else delete c.exitCode;
  touch(m, at);
}

export function setNote(m: AgentModel, text: string, at: number): void {
  const n = oneLine(text, 160);
  if (n && n !== m.note) {
    m.note = n;
    touch(m, at);
  }
}

export function setActivity(m: AgentModel, text: string | undefined, at: number): void {
  const a = text ? clip(text.replace(/\s+/g, " ").trim(), 120) : undefined;
  if (a !== m.activity) {
    m.activity = a;
    touch(m, at);
  }
}
