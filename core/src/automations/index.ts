import { createHash } from "node:crypto";
import type { AutomationAction, AutomationInfo, AutomationRule, AutomationRun, PcBusy, PlaceTrigger, T3Thread, TimerInfo } from "@jarvis/protocol";
import type { Db } from "../db.ts";
import type { NewMail } from "../mail/index.ts";
import { appMatches } from "../proactive/context.ts";
import { ToolError } from "../tools/types.ts";
import type { Logger } from "../util/log.ts";
import { errMsg, shortId, truncate } from "../util/misc.ts";
import { actionText, cleanRule, describeRule, inWindow } from "./rules.ts";
import { DownloadWatch } from "./downloads.ts";

const META = "automations.v1";
const MAX_RULES = 40;
const HISTORY = 12;
const MAX_LAG = 10 * 60_000;

interface Stored {
  id: string;
  rule: AutomationRule;
  paused: boolean;
  armed: number;
  fence?: { id: string; place: PlaceTrigger };
  history: AutomationRun[];
  recent: string[];
  failures: { id: string; count: number }[];
}

export interface AutomationDeps {
  db: Db;
  log: Logger;
  now?: () => number;
  active(): boolean;
  downloads(): string;
  resolve(where: "home" | "work", signal: AbortSignal): Promise<Pick<PlaceTrigger, "deviceId" | "name" | "lat" | "lon" | "radiusM">>;
  notify(title: string, text: string, error?: boolean): void;
  gaming(enabled: boolean): void;
  quiet(minutes: number): void;
  lights(room: string, on: boolean): Promise<void>;
  savePdfs(mail: NewMail): Promise<number>;
  changed(places: boolean): void;
}

function includes(text: string, filter?: string): boolean {
  return !filter || text.toLowerCase().includes(filter.toLowerCase());
}

function cleanDetail(s: string): string {
  return truncate(s.replace(/[\x00-\x1f\u202a-\u202e\u2066-\u2069]/g, " "), 180);
}

/** A rule owns its counters and action history. No event is ever passed to a model or interpreted as code. */
export class Automations {
  restoredCount = 0;
  private items: Stored[] = [];
  private previous?: { app: string | null; game: boolean };
  private watcher?: DownloadWatch;
  private started = false;
  private closed = false;
  private readonly now: () => number;

  constructor(private readonly d: AutomationDeps) {
    this.now = d.now ?? Date.now;
    const raw = d.db.getMeta(META);
    if (!raw) return;
    // Bad optional state must neither enable a partial rule nor keep the rest of Argus from starting.
    let rows: Stored[];
    try {
      rows = JSON.parse(raw);
      if (!Array.isArray(rows) || rows.length > MAX_RULES) throw new Error("Invalid rule list");
    } catch {
      d.log.warn("couldn't read saved automations, leaving them disabled");
      return;
    }
    let recovered = false;
    for (const row of rows) {
      try {
        if (typeof row?.id !== "string" || typeof row.paused !== "boolean" || !Number.isFinite(row.armed) ||
            !Array.isArray(row.history) || row.history.some((h) => !h?.status) || !Array.isArray(row.failures) ||
            row.failures.some((f) => !f?.id) || !Array.isArray(row.recent)) throw new Error("Invalid rule state");
        row.rule = cleanRule(row.rule);
        if ((row.rule.trigger.kind === "place") !== !!row.fence || (row.fence && (!row.fence.id?.startsWith("au_") || !row.fence.place?.deviceId))) {
          throw new Error("Invalid place");
        }
      } catch {
        d.log.warn("skipped an unreadable automation");
        continue;
      }
      // An interrupted action may have taken effect. Never replay it on startup.
      for (const run of row.history) {
        if (run.status !== "running") continue;
        run.status = "failed";
        run.detail = "Interrupted by a restart. Check which steps finished before trying again.";
        recovered = true;
      }
      if (d.db.restore === "restored" && !row.paused) {
        this.restoredCount++;
        row.paused = true;
        row.history.unshift({ at: this.now(), status: "skipped", detail: "Paused after restoring a backup. Review and resume to enable." });
        row.history.length = Math.min(HISTORY, row.history.length);
        recovered = true;
      }
      this.items.push(row);
    }
    if (recovered) d.db.setMeta(META, JSON.stringify(this.items));
  }

  start(): void {
    this.started = true;
    this.watchDownloads();
  }

  dispose(): void {
    this.closed = true;
    this.watcher?.stop();
  }

  private watchDownloads(): void {
    if (!this.started || this.closed) return;
    if (!this.items.some((s) => !s.paused && s.rule.trigger.kind === "download")) {
      this.watcher?.stop();
      return;
    }
    this.watcher ??= new DownloadWatch(this.d.downloads(), (name) => {
      void this.download(name).catch((e) => this.d.log.warn("download automation failed", { err: errMsg(e) }));
    }, this.d.log);
    this.watcher.start();
  }

  private commit(places = false): void {
    this.d.db.setMeta(META, JSON.stringify(this.items));
    this.watchDownloads();
    this.d.changed(places);
  }

  list(): AutomationInfo[] {
    return this.items.map(({ id, rule, paused, history }) => ({ ...rule, id, paused, history, summary: describeRule(rule) }));
  }

  private get(id: string): Stored {
    const s = this.items.find((i) => i.id === id);
    if (!s) throw new ToolError("That automation is gone. Check Activity for the current list.");
    return s;
  }

  async save(input: AutomationRule, id?: string, signal = AbortSignal.timeout(35_000)): Promise<AutomationInfo> {
    const rule = cleanRule(input);
    const old = id === undefined ? undefined : this.get(id);
    const t = rule.trigger;
    let fence: Stored["fence"];
    if (t.kind === "place") {
      const { deviceId, name, lat, lon, radiusM } = await this.d.resolve(t.where, signal);
      fence = { id: shortId("au_"), place: { deviceId, name, lat, lon, radiusM, on: t.on, every: true } };
    }
    signal.throwIfAborted();
    if (this.closed || !this.d.active()) throw new ToolError("Set up automations on the main PC.");
    if (old && !this.items.includes(old)) throw new ToolError("That automation changed. Open it again.");
    if (!old && this.items.length >= MAX_RULES) throw new ToolError(`Remove an automation first. The limit is ${MAX_RULES}.`);
    const item: Stored = {
      id: old?.id ?? shortId("auto_"), rule, fence, paused: old?.paused ?? false, armed: this.now(),
      history: old?.history ?? [], recent: old?.recent ?? [], failures: [],
    };
    if (old) this.items[this.items.indexOf(old)] = item;
    else this.items.unshift(item);
    this.commit(!!old?.fence || !!fence);
    return this.list().find((v) => v.id === item.id)!;
  }

  pause(id: string, paused: boolean): void {
    const s = this.get(id);
    if (typeof paused !== "boolean") throw new ToolError("Choose pause or resume.");
    if (s.paused === paused) return;
    // Replacing the record also cancels remaining steps. Retire old fences so delayed offline reports cannot act.
    const next = { ...s, paused, armed: this.now(), failures: [] };
    if (s.fence) next.fence = { id: shortId("au_"), place: { ...s.fence.place, firedAt: undefined } };
    this.items[this.items.indexOf(s)] = next;
    this.commit(!!s.fence);
  }

  remove(id: string): void {
    const s = this.get(id);
    this.items.splice(this.items.indexOf(s), 1);
    this.commit(!!s.fence);
  }

  preview(input: AutomationRule): string {
    const r = cleanRule(input);
    const outcome = inWindow(r, new Date(this.now())) ? "A matching event now would run these steps." : "A matching event now would be skipped because of the day or time.";
    return `${outcome} ${describeRule(r)}. This only checks the rule and time window. No devices or accounts were contacted.`;
  }

  places(deviceId: string): TimerInfo[] {
    if (this.closed || !this.d.active()) return [];
    return this.items.flatMap(({ paused, armed, fence }) => !paused && fence && fence.place.deviceId === deviceId
      ? [{ id: fence.id, label: "Automation", kind: "reminder" as const, dueAt: 0, createdAt: armed, place: fence.place }] : []);
  }

  async placeFired(id: string, at: number, deviceId: string): Promise<boolean> {
    const s = this.items.find((v) => !v.paused && v.fence?.id === id);
    if (!s?.fence || s.fence.place.deviceId !== deviceId || !Number.isFinite(at) || this.closed || !this.d.active()) return false;
    const now = this.now();
    const place = s.fence.place;
    if (at < s.armed || at > now + 60_000 || (place.firedAt != null && at - place.firedAt < 3 * 3600_000)) return false;
    place.firedAt = Math.min(now, at);
    const detail = place.on === "arrive" ? `Arrived at ${place.name}` : `Left ${place.name}`;
    await this.run(s, detail, undefined, at, now - at > MAX_LAG ? "The phone reported this more than ten minutes late." : undefined);
    return true;
  }

  watchForeground(): boolean {
    return !this.closed && this.d.active() && this.items.some((s) => !s.paused && (s.rule.trigger.kind === "app" || s.rule.trigger.kind === "game"));
  }

  async presence(app: string | null, busy: PcBusy | null): Promise<void> {
    const prev = this.previous;
    const game = busy === "game";
    // A protected window can briefly hide the name. It isn't evidence that the watched app lost focus.
    this.previous = { app: app ?? prev?.app ?? null, game };
    if (!prev) return; // Baseline on launch. The game or app may already have been open for hours.
    for (const s of [...this.items]) {
      const t = s.rule.trigger;
      if (t.kind === "game" && game && !prev.game) await this.run(s, "Windows detected a game.");
      if (t.kind === "app" && appMatches(t.name, app, true) && !appMatches(t.name, prev.app, true)) await this.run(s, `${app} came to the front.`);
    }
  }

  async download(name: string): Promise<void> {
    for (const s of [...this.items]) {
      const t = s.rule.trigger;
      if (t.kind === "download" && includes(name, t.name)) await this.run(s, `Download ready: ${cleanDetail(name)}`);
    }
  }

  async mail(mail: NewMail): Promise<void> {
    if (this.closed || !this.d.active()) return;
    for (const s of [...this.items]) {
      const t = s.rule.trigger;
      if (t.kind !== "mail" || s.paused || mail.date < s.armed || (t.from && mail.from.email.toLowerCase() !== t.from.toLowerCase()) || !includes(mail.subject, t.subject)) continue;
      if (this.duplicate(s, ["mail", mail.account, mail.id])) continue;
      await this.run(s, `New mail from ${cleanDetail(mail.from.email)}: ${cleanDetail(mail.subject)}`, mail, mail.date);
    }
  }

  async agent(thread: T3Thread, state: "failed" | "waiting" | "finished"): Promise<void> {
    if (this.closed || !this.d.active()) return;
    for (const s of [...this.items]) {
      const t = s.rule.trigger;
      if (s.paused || t.kind !== "agent" || !includes(`${thread.projectName} ${thread.title}`, t.name)) continue;
      if (thread.updatedAt != null && thread.updatedAt < s.armed) continue;
      if (state === "finished" && t.state === "failed" && s.failures.some((f) => f.id === thread.id)) {
        s.failures = s.failures.filter((f) => f.id !== thread.id);
        this.commit();
      }
      if (t.state !== state) continue;
      if (thread.updatedAt != null && this.duplicate(s, ["agent", thread.id, state, thread.updatedAt])) continue;
      if (state === "failed" && (t.count ?? 1) > 1) {
        const n = (s.failures.find((f) => f.id === thread.id)?.count ?? 0) + 1;
        s.failures = s.failures.filter((f) => f.id !== thread.id);
        if (n < t.count!) {
          s.failures = [{ id: thread.id, count: n }, ...s.failures].slice(0, 100);
          this.commit();
          continue;
        }
      }
      const outcome = state === "waiting" ? "needs you" : state === "failed" && (t.count ?? 1) > 1 ? `failed ${t.count} times in a row` : state;
      await this.run(s, `${cleanDetail(thread.title)} ${outcome}.`, undefined, thread.updatedAt);
    }
  }

  private duplicate(s: Stored, key: unknown[]): boolean {
    const hash = createHash("sha256").update(JSON.stringify(key)).digest("base64url").slice(0, 22);
    if (s.recent.includes(hash)) return true;
    s.recent = [hash, ...s.recent].slice(0, 100);
    return false;
  }

  private async run(s: Stored, event: string, mail?: NewMail, at = this.now(), skip?: string): Promise<void> {
    if (this.closed || !this.d.active() || s.paused || !this.items.includes(s)) return;
    if (!inWindow(s.rule, new Date(at))) skip ??= "Outside the selected days or hours.";
    const run: AutomationRun = { at: this.now(), status: skip ? "skipped" : "running", detail: skip ? `${event} ${skip}` : event };
    s.history = [run, ...s.history].slice(0, HISTORY);
    if (!skip && s.rule.once) s.paused = true;
    // Persist the claim before starting any action. A second delivery or a restart cannot repeat this event.
    this.commit(!!s.fence);
    if (skip) return;
    const steps: string[] = [];
    try {
      for (const action of s.rule.actions) {
        if (this.closed || !this.items.includes(s) || !this.d.active()) throw new Error("Rule changed or stopped. Remaining steps cancelled.");
        steps.push(await this.perform(s.rule.label, action, event, mail));
      }
      run.status = "done";
      run.detail = `${event} ${steps.join(" · ")}`;
    } catch (e) {
      run.status = "failed";
      run.detail = `${event} Step ${steps.length + 1} failed. ${cleanDetail(errMsg(e))}`;
      if (!this.closed) this.d.notify(s.rule.label, run.detail, true);
    } finally {
      if (!this.closed) this.commit();
    }
  }

  private async perform(label: string, action: AutomationAction, event: string, mail?: NewMail): Promise<string> {
    switch (action.kind) {
      case "notify": this.d.notify(label, action.text || event); return "Notification sent";
      case "gaming": this.d.gaming(action.enabled); break;
      case "quiet": this.d.quiet(action.minutes); break;
      case "lights": await this.d.lights(action.room, action.on); break;
      case "save_pdfs": {
        if (!mail) throw new Error("No message to save from.");
        const n = await this.d.savePdfs(mail);
        return n ? `Saved ${n} PDF${n === 1 ? "" : "s"}` : "No new PDFs to save";
      }
    }
    return actionText(action);
  }
}
