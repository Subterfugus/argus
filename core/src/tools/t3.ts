/**
 * T3 Code integration via the `t3` CLI (%USERPROFILE%\.t3\bin\t3.cmd, `--json`).
 * Projects are read from T3's state DB read-only (the CLI has no project listing), falling back
 * to the folders in ~/.t3/projects.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { T3Thread } from "@jarvis/protocol";
import { run } from "../util/proc.ts";
import { truncate } from "../util/misc.ts";
import { defineTool, ToolError, type ToolDef } from "./types.ts";

const T3_HOME = process.env.T3CODE_HOME || path.join(os.homedir(), ".t3");

export function findT3(): string | null {
  const p = path.join(T3_HOME, "bin", "t3.cmd");
  return fs.existsSync(p) ? p : null;
}

export interface T3Project {
  id: string;
  name: string;
  root: string;
}

interface RawThread {
  threadId: string;
  projectId: string;
  title: string;
  status: string;
  updatedAt?: string;
  pendingRequestCount?: number;
  settled?: boolean;
  model?: string;
}

function mapStatus(t: RawThread): T3Thread["status"] {
  if ((t.pendingRequestCount ?? 0) > 0) return "waiting";
  switch (t.status) {
    case "running":
    case "starting":
    case "queued":
      return "running";
    case "waiting":
    case "awaiting_input":
    case "blocked":
      return "waiting";
    case "completed":
    case "idle":
    case "interrupted":
    case "cancelled":
      return "idle";
    case "failed":
    case "error":
      return "error";
    default:
      return "unknown";
  }
}

interface T3Launch {
  exe: string;
  pre: string[];
  env: NodeJS.ProcessEnv;
}

/**
 * Resolve what t3.cmd actually runs (the T3 desktop executable in node mode + its bin.mjs), so the CLI is
 * spawned directly with an argument vector. Going through cmd.exe would let metacharacters in any argument
 * (a thread id from a model, say) run extra commands.
 */
export function resolveT3Launch(cmdFile: string): T3Launch | null {
  let text: string;
  try {
    text = fs.readFileSync(cmdFile, "utf8");
  } catch {
    return null;
  }
  const m = text.match(/^\s*"([^"]+\.exe)"\s+"([^"]+\.m?js)"\s+%\*/m);
  if (!m || !fs.existsSync(m[1])) return null;
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const s of text.matchAll(/^\s*set\s+"([A-Z0-9_]+)=([^"]*)"/gim)) env[s[1]] = s[2];
  for (const s of text.matchAll(/^\s*if not defined ([A-Z0-9_]+) set\s+"([A-Z0-9_]+)=([^"]*)"/gim)) if (!process.env[s[1]]) env[s[2]] = s[3];
  return { exe: m[1], pre: [m[2]], env };
}

/** Thread/project ids: T3 ids and absolute project paths only — nothing a shell would interpret. */
export function checkT3Id(v: string, what: string): string {
  const s = String(v ?? "").trim();
  if (!s || s.length > 300 || !/^[A-Za-z0-9 ._:\\/()-]+$/.test(s) || s.startsWith("-")) throw new ToolError(`That isn't a valid T3 ${what}.`);
  return s;
}

async function t3(args: string[], opts: { timeoutMs?: number; input?: string; signal?: AbortSignal } = {}): Promise<unknown> {
  const cmd = findT3();
  if (!cmd) throw new ToolError("T3 Code CLI not found (expected ~/.t3/bin/t3.cmd).");
  const launch = resolveT3Launch(cmd);
  if (!launch) throw new ToolError("Couldn't resolve the T3 Code CLI. Open T3 Code once to repair its launcher.");
  // No shell anywhere: argv goes straight to CreateProcess; message text goes via stdin ("-").
  const r = await run(launch.exe, [...launch.pre, ...args, "--json"], { env: launch.env, timeoutMs: opts.timeoutMs ?? 20_000, input: opts.input, signal: opts.signal });
  if (opts.signal?.aborted) throw new ToolError("Cancelled.");
  if (r.timedOut) throw new ToolError("T3 Code did not respond in time.");
  const out = r.stdout.trim();
  if (r.code !== 0 && !out.startsWith("{") && !out.startsWith("[")) {
    const msg = (r.stderr || out).split(/\r?\n/).find((l) => l.trim()) ?? `exit ${r.code}`;
    if (/ECONNREFUSED|not running|no running/i.test(msg)) throw new ToolError("T3 Code isn't running.");
    throw new ToolError(`T3 Code: ${truncate(msg.trim(), 300)}`);
  }
  try {
    return JSON.parse(out);
  } catch {
    throw new ToolError(`T3 Code returned unexpected output: ${truncate(out, 200)}`);
  }
}

export class T3Service {
  private projCache: { at: number; list: T3Project[] } | null = null;
  /** Threads seen in the last listings (id → thread), so a card can name a thread without asking T3 again. */
  private seen = new Map<string, T3Thread>();

  private remember(ts: T3Thread[]): void {
    // Listings are newest first. Evict the oldest observations when the cache fills up.
    for (const t of ts.slice().reverse()) {
      this.seen.delete(t.id);
      this.seen.set(t.id, t);
    }
    while (this.seen.size > 400) this.seen.delete(this.seen.keys().next().value!);
  }

  /** Use the existing agent watch. Opening Activity mustn't launch a T3 process for every project. */
  waiting(now = Date.now()): T3Thread[] {
    return [...this.seen.values()]
      .filter((t) => t.status === "waiting" && t.updatedAt != null && now - t.updatedAt < 48 * 3600_000)
      .sort((a, b) => b.updatedAt! - a.updatedAt!);
  }

  /** "“Fix the login bug” in Argus" for a confirmation card: from the last listing, else asked of T3 (null if unknown). */
  async describe(threadId: string, signal?: AbortSignal): Promise<string | null> {
    let t = this.seen.get(threadId);
    if (!t) t = await this.show(threadId, 1, signal).then((s) => s.thread).catch(() => undefined);
    if (!t) return null;
    return `“${t.title}”${t.projectName ? ` in ${t.projectName}` : ""}`;
  }

  available(): boolean {
    return !!findT3();
  }

  /**
   * ADDITIVE (2026-11-24, agent notices): the projects whose threads changed after `since` (an ISO time), read from
   * T3's state DB read-only (cheap: no CLI), and the newest change time. Null when the DB can't be read (the caller
   * then lists every project).
   */
  changedProjects(since: string): { projects: string[]; latest: string } | null {
    const dbFile = path.join(T3_HOME, "userdata", "statev2.sqlite");
    if (!fs.existsSync(dbFile)) return null;
    try {
      const db = new DatabaseSync(dbFile, { readOnly: true });
      try {
        const TH = "orchestration_v2_projection_threads";
        const rows = db
          .prepare(
            `SELECT t.project_id AS p, MAX(x.at) AS at FROM (
               SELECT thread_id, updated_at AS at FROM ${TH} WHERE updated_at > ?1
               UNION ALL SELECT thread_id, MAX(requested_at, COALESCE(completed_at, '')) FROM orchestration_v2_projection_runs WHERE requested_at > ?1 OR completed_at > ?1
               UNION ALL SELECT thread_id, MAX(created_at, COALESCE(resolved_at, '')) FROM orchestration_v2_projection_runtime_requests WHERE created_at > ?1 OR resolved_at > ?1
             ) x JOIN ${TH} t ON t.thread_id = x.thread_id WHERE t.deleted_at IS NULL GROUP BY t.project_id`,
          )
          .all(since) as { p: string; at: string }[];
        const latest = rows.reduce((m, r) => (String(r.at) > m ? String(r.at) : m), since);
        return { projects: rows.map((r) => String(r.p)), latest };
      } finally {
        db.close();
      }
    } catch {
      return null;
    }
  }

  projects(): T3Project[] {
    if (this.projCache && Date.now() - this.projCache.at < 60_000) return this.projCache.list;
    let list: T3Project[] = [];
    const dbFile = path.join(T3_HOME, "userdata", "statev2.sqlite");
    try {
      const db = new DatabaseSync(dbFile, { readOnly: true });
      try {
        list = (
          db
            .prepare("SELECT project_id, title, workspace_root FROM projection_projects WHERE deleted_at IS NULL AND archived_at IS NULL ORDER BY updated_at DESC")
            .all() as { project_id: string; title: string; workspace_root: string }[]
        ).map((r) => ({ id: r.project_id, name: r.title, root: r.workspace_root }));
      } finally {
        db.close();
      }
    } catch {
      const dir = path.join(T3_HOME, "projects");
      try {
        list = fs
          .readdirSync(dir, { withFileTypes: true })
          .filter((d) => d.isDirectory())
          .map((d) => ({ id: path.join(dir, d.name), name: d.name, root: path.join(dir, d.name) }));
      } catch {}
    }
    this.projCache = { at: Date.now(), list };
    return list;
  }

  findProject(query: string): T3Project | undefined {
    const q = query.trim().toLowerCase();
    const ps = this.projects();
    return (
      ps.find((p) => p.id === query) ??
      ps.find((p) => p.name.toLowerCase() === q) ??
      ps.find((p) => path.basename(p.root).toLowerCase() === q) ??
      ps.find((p) => p.name.toLowerCase().startsWith(q)) ??
      ps.find((p) => p.name.toLowerCase().includes(q) || p.root.toLowerCase().includes(q))
    );
  }

  async threads(projectId?: string, limit = 50): Promise<T3Thread[]> {
    const projects = this.projects();
    const targets = projectId ? projects.filter((p) => p.id === projectId || p.root === projectId) : projects;
    if (projectId && !targets.length) {
      const p = this.findProject(projectId);
      if (p) targets.push(p);
    }
    const all: T3Thread[] = [];
    await Promise.all(
      targets.map(async (p) => {
        try {
          const raw = (await t3(["thread", "list", "--project", checkT3Id(p.id, "project")])) as RawThread[];
          const present = new Set(raw.map(t => t.threadId));
          for (const [id, t] of this.seen) {
            if (t.projectId === p.id && !present.has(id)) this.seen.delete(id);
          }
          for (const t of raw) {
            all.push({
              id: t.threadId,
              projectId: t.projectId,
              projectName: p.name,
              title: t.title,
              status: mapStatus(t),
              updatedAt: t.updatedAt ? Date.parse(t.updatedAt) : undefined,
            });
          }
        } catch {}
      }),
    );
    all.sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
    this.remember(all);
    return all.slice(0, limit);
  }

  async show(threadId: string, messages = 2, signal?: AbortSignal): Promise<{ thread: T3Thread; messages: { role: string; text: string }[] }> {
    const n = Math.max(1, Math.min(20, Math.floor(Number(messages) || 2)));
    const j = (await t3(["thread", "show", checkT3Id(threadId, "thread id"), "--messages", String(n)], { signal })) as { thread: RawThread; messages?: { role: string; text: string }[] };
    const proj = this.projects().find((p) => p.id === j.thread.projectId);
    const msgs = j.messages ?? [];
    const last = [...msgs].reverse().find((m) => m.role === "assistant");
    const out = {
      thread: {
        id: j.thread.threadId,
        projectId: j.thread.projectId,
        projectName: proj?.name ?? "",
        title: j.thread.title,
        status: mapStatus(j.thread),
        updatedAt: j.thread.updatedAt ? Date.parse(j.thread.updatedAt) : undefined,
        lastMessage: last ? truncate(last.text, 600) : undefined,
      },
      messages: msgs,
    };
    this.remember([out.thread]);
    return out;
  }

  async start(project: string, message: string, title?: string, signal?: AbortSignal): Promise<{ threadId: string }> {
    const p = this.findProject(project);
    if (!p) throw new ToolError(`No T3 project matches "${project}". Known: ${this.projects().map((x) => x.name).join(", ")}`);
    const args = ["thread", "start", checkT3Id(p.id, "project"), "-"];
    // No shell is involved, so the title needs no escaping; keep it one line.
    if (title) args.push("--title", title.replace(/[\r\n]+/g, " ").slice(0, 100));
    const j = (await t3(args, { input: message, timeoutMs: 60_000, signal })) as { threadId?: string; id?: string; thread?: { threadId: string } };
    const id = j.threadId ?? j.id ?? j.thread?.threadId;
    if (!id) throw new ToolError("T3 Code didn't return a thread id.");
    return { threadId: id };
  }

  async send(threadId: string, message: string, signal?: AbortSignal): Promise<void> {
    const before = this.seen.get(threadId);
    await t3(["thread", "send", checkT3Id(threadId, "thread id"), "-"], { input: message, timeoutMs: 60_000, signal });
    if (before?.status === "waiting" && this.seen.get(threadId) === before) this.seen.delete(threadId);
  }
}

const ago = (ms?: number) => {
  if (!ms) return "";
  const m = Math.round((Date.now() - ms) / 60000);
  if (m < 1) return "just now";
  if (m < 60) return `${m}m ago`;
  const h = Math.round(m / 60);
  if (h < 48) return `${h}h ago`;
  return `${Math.round(h / 24)}d ago`;
};

export function t3Tools(svc: T3Service): ToolDef[] {
  return [
    defineTool({
      name: "t3_list_projects",
      description: "List the user's T3 Code projects (name, folder).",
      parameters: { type: "object", properties: {} },
      risk: "safe",
      label: () => "Checking T3 projects",
      available: () => svc.available(),
      async run() {
        const ps = svc.projects().filter((p) => p.name !== "No project");
        if (!ps.length) return "No T3 Code projects found.";
        return ps.map((p) => `${p.name} — ${p.root}`).join("\n");
      },
    }),
    defineTool({
      name: "t3_list_threads",
      description:
        "List recent T3 Code coding-agent threads and their status, optionally for one project ('what are my coding agents doing?').",
      parameters: {
        type: "object",
        properties: {
          project: { type: "string", description: "Name or id (optional)" },
          status: { type: "string", enum: ["any", "running", "waiting", "idle", "error"], description: "Default any" },
          limit: { type: "integer", description: "Default 10" },
        },
      },
      risk: "safe",
      label: () => "Checking coding threads",
      available: () => svc.available(),
      async run(a: { project?: string; status?: string; limit?: number }) {
        let pid: string | undefined;
        if (a.project) {
          const p = svc.findProject(a.project);
          if (!p) throw new ToolError(`No T3 project matches "${a.project}".`);
          pid = p.id;
        }
        let ts = await svc.threads(pid, 100);
        if (a.status && a.status !== "any") ts = ts.filter((t) => t.status === a.status);
        ts = ts.slice(0, Math.min(30, a.limit ?? 10));
        if (!ts.length) return "No matching threads.";
        return ts.map((t) => `[${t.status}] ${t.title} — ${t.projectName}, ${ago(t.updatedAt)} (id ${t.id})`).join("\n");
      },
    }),
    defineTool({
      name: "t3_thread_status",
      description: "One T3 Code thread's status and latest messages (summarize them). thread_id comes from t3_list_threads.",
      parameters: { type: "object", properties: { thread_id: { type: "string" } }, required: ["thread_id"] },
      risk: "safe",
      label: () => "Reading a coding thread",
      available: () => svc.available(),
      async run(a: { thread_id: string }, ctx) {
        const s = await svc.show(a.thread_id, 4, ctx.signal);
        const msgs = s.messages.map((m) => `${m.role}: ${truncate(m.text.replace(/\s+/g, " "), 700)}`).join("\n");
        return `"${s.thread.title}" (${s.thread.projectName}) is ${s.thread.status}, updated ${ago(s.thread.updatedAt)}.\n${msgs}`;
      },
    }),
    defineTool({
      name: "t3_start_thread",
      description:
        "Start a T3 Code coding-agent thread in a project; it works in the background, so say it started. Only when the user wants code written, changed or investigated.",
      parameters: {
        type: "object",
        properties: {
          project: { type: "string", description: "Name or id" },
          message: { type: "string", description: "Complete instruction for the agent" },
          title: { type: "string", description: "Optional" },
        },
        required: ["project", "message"],
      },
      risk: "dangerous", // the agent usually runs with bypassed permissions: as strong as run_powershell
      label: (a) => `Starting a coding thread in ${a.project}`,
      confirm: (a) => ({ title: `Start a T3 coding thread in ${a.project}?`, detail: a.message }),
      available: () => svc.available(),
      timeoutMs: 70_000,
      async run(a: { project: string; message: string; title?: string }, ctx) {
        const r = await svc.start(a.project, a.message, a.title, ctx.signal);
        return `Started thread ${r.threadId} in ${a.project}.`;
      },
    }),
    defineTool({
      name: "t3_send_message",
      description: "Send a follow-up message to a T3 Code thread (queued if it's busy).",
      parameters: {
        type: "object",
        properties: { thread_id: { type: "string" }, message: { type: "string" } },
        required: ["thread_id", "message"],
      },
      risk: "dangerous",
      label: () => "Messaging a coding thread",
      confirm: (a) => ({ title: "Send a message to the T3 thread?", detail: a.message }),
      // The card names the thread and its project (an id alone says nothing about where the message goes).
      prepare: async (a, ctx) => {
        const name = await svc.describe(a.thread_id, ctx.signal).catch(() => null);
        return name ? { title: `Send a message to ${name}?`, detail: a.message } : { title: "Send a message to the T3 thread?", detail: `Thread ${a.thread_id}

${a.message}` };
      },
      available: () => svc.available(),
      timeoutMs: 70_000,
      async run(a: { thread_id: string; message: string }, ctx) {
        await svc.send(a.thread_id, a.message, ctx.signal);
        return "Message sent.";
      },
    }),
  ];
}
