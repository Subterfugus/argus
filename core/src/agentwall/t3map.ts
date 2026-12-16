/**
 * T3 Code's own names for the agents: its state DB (%USERPROFILE%\.t3\userdata\statev2.sqlite), opened read-only
 * for each refresh and closed again. Each T3 provider thread records the native id of the Claude Code session or
 * Codex thread behind it (payload.nativeThreadRef.nativeId); from there the T3 thread gives the title, the parent
 * thread (a delegated task), the project and whether its latest run is still going.
 *
 * T3's schema is internal and changes between versions: every query is guarded, and anything missing just leaves
 * the wall with the transcripts' own titles (an empty map).
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { oneLine } from "./text.ts";

export interface T3Info {
  threadId: string;
  title: string;
  parentThreadId?: string;
  parentTitle?: string;
  /** The top of its chain of delegations (itself when it has no parent): its family on the wall. */
  rootThreadId?: string;
  project?: string;
  /** From the thread's latest run: running/queued = working, completed = finished, failed, interrupted = stopped. */
  state?: "working" | "finished" | "failed" | "stopped";
}

export function t3StateDb(): string {
  const home = process.env.T3CODE_HOME || path.join(os.homedir(), ".t3");
  return path.join(home, "userdata", "statev2.sqlite");
}

type Row = Record<string, unknown>;
const parse = (s: unknown): Row => {
  try {
    const v = JSON.parse(String(s ?? ""));
    return v && typeof v === "object" ? (v as Row) : {};
  } catch {
    return {};
  }
};

function runState(status: string): T3Info["state"] {
  if (/^(running|queued|starting|pending|active)$/i.test(status)) return "working";
  if (/^(completed|succeeded|done|idle)$/i.test(status)) return "finished";
  if (/fail|error/i.test(status)) return "failed";
  if (/interrupt|cancel|abort|stop/i.test(status)) return "stopped";
  return undefined;
}

/** Native session/thread id → what T3 knows about it, for threads active in the last `sinceMs`. */
export function readT3Map(dbFile = t3StateDb(), sinceMs = 48 * 3600_000): Map<string, T3Info> {
  const out = new Map<string, T3Info>();
  if (!fs.existsSync(dbFile)) return out;
  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(dbFile, { readOnly: true });
    const since = new Date(Date.now() - sinceMs).toISOString();
    const tables = new Set((db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Row[]).map((r) => String(r.name)));
    const PT = "orchestration_v2_projection_provider_threads";
    const TH = "orchestration_v2_projection_threads";
    const RU = "orchestration_v2_projection_runs";
    if (!tables.has(PT) || !tables.has(TH)) return out;

    const native = new Map<string, string>(); // native id → T3 thread id
    for (const r of db.prepare(`SELECT thread_id, payload_json FROM ${PT} WHERE updated_at >= ?`).all(since) as Row[]) {
      const ref = parse(r.payload_json).nativeThreadRef;
      const id = ref && typeof ref === "object" ? String((ref as Row).nativeId ?? "") : "";
      if (id && r.thread_id) native.set(id, String(r.thread_id));
    }
    if (!native.size) return out;

    const threads = new Map<string, { title: string; parent?: string; projectId?: string }>();
    const readThreads = (ids: string[]) => {
      for (let i = 0; i < ids.length; i += 200) {
        const chunk = ids.slice(i, i + 200);
        const rows = db!.prepare(`SELECT thread_id, title, project_id, payload_json FROM ${TH} WHERE thread_id IN (${chunk.map(() => "?").join(",")})`).all(...chunk) as Row[];
        for (const r of rows) {
          const lineage = parse(r.payload_json).lineage;
          const parent = lineage && typeof lineage === "object" ? String((lineage as Row).parentThreadId ?? "") : "";
          threads.set(String(r.thread_id), { title: oneLine(String(r.title ?? ""), 100), ...(parent ? { parent } : {}), ...(r.project_id ? { projectId: String(r.project_id) } : {}) });
        }
      }
    };
    readThreads([...new Set(native.values())]);
    // Parents, and theirs, up a few levels of delegation.
    for (let level = 0; level < 4; level++) {
      const parents = [...new Set([...threads.values()].map((t) => t.parent).filter((p): p is string => !!p && !threads.has(p)))];
      if (!parents.length) break;
      readThreads(parents);
      for (const p of parents) if (!threads.has(p)) threads.set(p, { title: "" }); // gone: don't ask again
    }
    const rootOf = (id: string) => {
      let cur = id;
      for (let i = 0; i < 8; i++) {
        const p = threads.get(cur)?.parent;
        if (!p) break;
        cur = p;
      }
      return cur;
    };

    const projects = new Map<string, string>();
    if (tables.has("projection_projects")) {
      for (const r of db.prepare("SELECT project_id, title FROM projection_projects").all() as Row[]) projects.set(String(r.project_id), oneLine(String(r.title ?? ""), 60));
    }
    const runs = new Map<string, string>();
    if (tables.has(RU)) {
      // The latest run of each thread (SQLite returns the row of the MAX()).
      for (const r of db.prepare(`SELECT thread_id, status, MAX(requested_at) AS at FROM ${RU} WHERE requested_at >= ? GROUP BY thread_id`).all(since) as Row[]) {
        runs.set(String(r.thread_id), String(r.status ?? ""));
      }
    }
    for (const [nativeId, threadId] of native) {
      const t = threads.get(threadId);
      if (!t) continue;
      const parent = t.parent ? threads.get(t.parent) : undefined;
      const state = runState(runs.get(threadId) ?? "");
      out.set(nativeId, {
        threadId,
        title: t.title,
        ...(t.parent ? { parentThreadId: t.parent } : {}),
        ...(parent?.title ? { parentTitle: parent.title } : {}),
        rootThreadId: rootOf(threadId),
        ...(t.projectId && projects.get(t.projectId) ? { project: projects.get(t.projectId) } : {}),
        ...(state ? { state } : {}),
      });
    }
  } catch {
    // A locked, missing or reshaped DB: the transcripts' own titles will do.
  } finally {
    try {
      db?.close();
    } catch {}
  }
  return out;
}
