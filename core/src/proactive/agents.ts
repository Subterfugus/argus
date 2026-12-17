/**
 * Agent notices (2026-11-24): while the desktop app is connected, T3 Code's threads are checked every 45 s and a
 * thread that starts waiting for the user (importance 4), finishes, or fails (3) is raised once through
 * NoticeEngine.raise, with its last message. The notice's `answer` hint names the thread, so for the next half hour
 * "tell it yes" becomes t3_send_message to that thread (still asked about like any t3 send).
 *
 * Cheap on purpose: T3's state DB (read-only) says which projects changed since the last look, and only those are
 * listed through the CLI (one process per changed project). The first look is only a baseline: nothing is raised
 * for what was already so when Argus started.
 */
import type { T3Thread } from "@jarvis/protocol";
import type { NoticeInput } from "../notices/engine.ts";
import type { Logger } from "../util/log.ts";
import { errMsg, truncate } from "../util/misc.ts";

export const AGENT_POLL_MS = 45_000;
/** A change older than this when first seen isn't news (the PC was off, the desktop app closed). */
const STALE_MS = 30 * 60_000;
/** The baseline looks at projects active in this window. */
const BASELINE_MS = 48 * 3600_000;

export interface AgentWatchDeps {
  log: Logger;
  available(): boolean;
  desktopConnected(): boolean;
  /** T3Service.changedProjects. */
  changedProjects(since: string): { projects: string[]; latest: string } | null;
  threads(projectId?: string): Promise<T3Thread[]>;
  /** The thread's last assistant message (T3Service.show), or undefined. */
  lastMessage(threadId: string): Promise<string | undefined>;
  raise(n: NoticeInput): void;
  /** Explicit automation triggers are independent of ordinary unsolicited notice preferences. */
  onChange?(thread: T3Thread, kind: "waiting" | "finished" | "failed"): Promise<void>;
  /** Settings.notices.agents: which changes to tell the user about. Absent = all. */
  wants?(): "all" | "waiting" | "off";
  now?: () => number;
}

type Status = T3Thread["status"];

export class AgentWatch {
  private known = new Map<string, Status>();
  private since: string | null = null;
  private polling = false;

  constructor(private readonly d: AgentWatchDeps) {}

  private now(): number {
    return this.d.now?.() ?? Date.now();
  }

  /** One look. Returns the notices raised (for tests). */
  async poll(): Promise<NoticeInput[]> {
    if (this.polling || !this.d.available() || !this.d.desktopConnected()) return [];
    this.polling = true;
    const raised: NoticeInput[] = [];
    try {
      const baseline = this.since === null;
      const since = this.since ?? new Date(this.now() - BASELINE_MS).toISOString();
      const changed = this.d.changedProjects(since);
      if (changed && !changed.projects.length) {
        this.since = changed.latest;
        return [];
      }
      const lists = changed ? await Promise.all(changed.projects.map((p) => this.d.threads(p).catch(() => []))) : [await this.d.threads().catch(() => [])];
      const now = this.now();
      const wants = this.d.wants?.() ?? "all";
      for (const t of lists.flat()) {
        const prev = this.known.get(t.id);
        this.known.set(t.id, t.status);
        if (baseline || prev === t.status) continue;
        if (t.updatedAt !== undefined && now - t.updatedAt > STALE_MS) continue;
        const kind = t.status === "waiting" ? "waiting" : t.status === "error" ? "failed" : t.status === "idle" && prev === "running" ? "finished" : null;
        if (!kind) continue;
        await this.d.onChange?.(t, kind);
        // Switched off, or only the ones that need the user: the state above is still tracked, so switching it back
        // on later doesn't announce everything that happened meanwhile.
        if (wants === "off" || (wants === "waiting" && kind !== "waiting")) continue;
        const last = await this.d.lastMessage(t.id).catch(() => undefined);
        const n = agentNotice(t, kind, last);
        raised.push(n);
        this.d.raise(n);
      }
      if (this.known.size > 500) this.known = new Map([...this.known].slice(-300));
      this.since = changed?.latest ?? new Date(now).toISOString();
    } catch (e) {
      this.d.log.debug("agent check failed", { err: errMsg(e) });
    } finally {
      this.polling = false;
    }
    return raised;
  }
}

/** The notice for one thread's change. */
export function agentNotice(t: T3Thread, kind: "waiting" | "finished" | "failed", last?: string): NoticeInput {
  const name = `“${truncate(t.title, 60)}”${t.projectName ? ` in ${t.projectName}` : ""}`;
  const said = last ? truncate(last.replace(/\s+/g, " ").trim(), 220) : "";
  const title = kind === "waiting" ? "An agent needs you" : kind === "failed" ? "An agent stopped with an error" : "An agent finished";
  const body = kind === "waiting" ? `${name} is waiting for you.${said ? ` It said: ${said}` : ""}` : kind === "failed" ? `${name} stopped with an error.${said ? ` Last: ${said}` : ""}` : `${name} is done.${said ? ` It said: ${said}` : ""}`;
  const speech = kind === "waiting" ? `The agent ${name} is waiting for you.` : kind === "failed" ? `The agent ${name} hit an error.` : `The agent ${name} is done.`;
  return {
    key: `agent:${t.id}:${kind}:${t.updatedAt ?? ""}`,
    source: "agent",
    title,
    body,
    speech,
    importance: kind === "waiting" ? 4 : 3,
    urgency: kind === "waiting" ? 4 : 2,
    ref: `agent:${t.id}`,
    answer: `to answer it, t3_send_message thread_id "${t.id}" with what the user said`,
  };
}
