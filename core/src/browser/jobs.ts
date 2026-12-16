/**
 * Browser jobs (browser_task) as the phone sees them (1.19). computer_task already tells phones it is using the PC's
 * screen (`computer.state`: an ongoing notification with Stop); a browser job told them nothing but its chat line, so
 * a job started from the phone in a pocket couldn't be followed or stopped. This keeps the job (or jobs: two chats may
 * each run one) and sends `browser.job` with the newest: its words, the step, and Stop (`browser.stop`) for any client.
 *
 * Both browsers: the built-in one and Argus's Chrome. Separate from inapp.ts's `browser.agent`, which is the desktop
 * window's strip (Take over / Hand back) and says nothing about which chat a job belongs to.
 */
import type { BrowserJobState } from "@jarvis/protocol";
import type { Logger } from "../util/log.ts";
import { shortId, truncate } from "../util/misc.ts";

export interface BrowserJob {
  readonly id: string;
  readonly task: string;
  readonly conversationId: string;
  /** Aborts with the turn, or with Stop. */
  readonly ac: AbortController;
  steps: number;
  step: string;
  stopReason?: string;
}

export class BrowserJobs {
  private jobs: BrowserJob[] = [];

  constructor(private readonly d: { log: Logger; emit?(s: BrowserJobState | null): void; browser?(): "app" | "chrome" }) {}

  /** A job starts; its signal aborts with `parent` (the turn) or `stop`. */
  begin(task: string, conversationId: string, parent: AbortSignal): BrowserJob {
    const j: BrowserJob = { id: shortId("bj_"), task: truncate(task.trim().replace(/\s+/g, " "), 140), conversationId, ac: new AbortController(), steps: 0, step: "" };
    if (parent.aborted) j.ac.abort();
    else parent.addEventListener("abort", () => j.ac.abort(), { once: true });
    this.jobs.push(j);
    this.emit();
    return j;
  }

  stepped(j: BrowserJob, steps: number, step: string): void {
    if (!this.jobs.includes(j)) return;
    j.steps = steps;
    j.step = truncate(step, 120);
    if (this.newest() === j) this.emit();
  }

  end(j: BrowserJob): void {
    const was = this.newest();
    this.jobs = this.jobs.filter((x) => x !== j);
    if (!j.ac.signal.aborted) j.ac.abort();
    if (was === j) this.emit();
  }

  /** Stop: every job running (a phone shows only one; stopping that one and leaving another going would surprise). */
  stop(reason: string): boolean {
    const live = this.jobs.filter((j) => !j.ac.signal.aborted);
    for (const j of live) {
      j.stopReason = reason;
      j.ac.abort();
    }
    if (live.length) this.d.log.info("browser job stopped", { reason, jobs: live.length });
    return live.length > 0;
  }

  stoppedText(j: BrowserJob): string {
    return `Stopped: ${j.stopReason ?? "the job was cancelled"}. Do nothing more; report where you got to.`;
  }

  state(): BrowserJobState | null {
    const j = this.newest();
    if (!j) return null;
    return {
      active: true,
      task: j.task,
      steps: j.steps,
      ...(j.step ? { step: j.step } : {}),
      conversationId: j.conversationId,
      browser: this.d.browser?.() ?? "app",
      ...(this.jobs.length > 1 ? { more: this.jobs.length - 1 } : {}),
    };
  }

  private newest(): BrowserJob | undefined {
    return this.jobs[this.jobs.length - 1];
  }

  private emit(): void {
    this.d.emit?.(this.state());
  }
}
