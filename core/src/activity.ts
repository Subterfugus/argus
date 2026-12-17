/**
 * Activity log: one timeline of the things Argus did across all chats — tool calls that changed
 * something or reached outside this PC — with undo where it can be reversed safely.
 *
 * The ToolRunner reports every finished call (runner.ts `onActivity`); `classify` decides from the
 * table below whether it is recorded. Undo data (ToolResult.undo) is kept in the row and never sent
 * to clients; file backups live in <dataDir>/undo/<id>. Retention: 90 days or 5000 rows.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import type { ActivityItem, MemoryItem, Risk } from "@jarvis/protocol";
import type { Db } from "./db.ts";
import type { Logger } from "./util/log.ts";
import { errMsg, shortId, truncate } from "./util/misc.ts";
import type { UndoSpec } from "./tools/types.ts";
import type { ActivityReport } from "./tools/runner.ts";

// ───────────────────────────── what gets recorded ─────────────────────────────

/**
 * "act" = changes something or reaches outside: recorded (done / error / denied).
 * "read" = pure read or display: never recorded (except when the user denied it).
 * Tools not listed fall back to their risk: risky/dangerous are recorded, safe ones are not.
 */
export const ACTIVITY_TABLE: Record<string, "act" | "read"> = {
  // PC: changes
  write_file: "act",
  run_powershell: "act",
  type_text: "act",
  clipboard_write: "act",
  open_app: "act",
  open_target: "act",
  focus_window: "act",
  set_volume: "act",
  media_control: "act",
  lock_pc: "act",
  sleep_pc: "act",
  // Phone: actions
  phone_call: "act",
  phone_send_sms: "act",
  phone_reply: "act",
  phone_open_app: "act",
  phone_open_url: "act",
  phone_navigate: "act",
  phone_set_alarm: "act",
  phone_set_timer: "act",
  phone_dnd: "act",
  phone_flashlight: "act",
  phone_find: "act",
  phone_media_control: "act",
  phone_shell: "act",
  // Coding agents
  t3_start_thread: "act",
  t3_send_message: "act",
  // Timers, memory, lights
  set_timer: "act",
  set_reminder: "act",
  set_routine: "act",
  automation: "act",
  cancel_timer: "act",
  update_timer: "act",
  parking: "act", // its find action opts out (ToolResult.noActivity)
  remember: "act",
  errand: "act",
  forget: "act",
  lights_set: "act",
  list: "act", // its show action opts out (ToolResult.noActivity)
  jarvis_settings: "act",

  // Reads (never recorded)
  weather: "read",
  web_search: "read",
  fetch_page: "read",
  wikipedia: "read",
  calculate: "read",
  find_files: "read",
  read_file: "read",
  list_windows: "read",
  system_status: "read",
  screenshot: "read",
  clipboard_read: "read",
  news: "read",
  find_place: "read",
  nearby_places: "read",
  directions: "read",
  recall: "read",
  list_timers: "read",
  calendar: "act", // its find/free actions opt out (ToolResult.noActivity)
  lights_list: "read",
  lights_preset: "act",
  lights_save_preset: "act",
  t3_list_projects: "read",
  t3_list_threads: "read",
  t3_thread_status: "read",
  phone_battery: "read",
  phone_location: "read",
  phone_notifications: "read",
  phone_messages: "read",
  ask_frontier: "read",
  // Logged by the call manager when the call ends (with its outcome), not when it starts.
  call_and_talk: "read",
  // money (core/src/money): list actions opt out with noActivity.
  money_bills: "act",
  money_details: "act",
};

/** Record this call? `baseName` = a paired PC's tool under its plain name ("laptop_write_file" → "write_file"). */
export function classify(name: string, risk: Risk, status: "done" | "error" | "denied", baseName?: string): boolean {
  if (status === "denied") return true; // every confirmation the user turned down
  if (name.startsWith("show_")) return false;
  const k = ACTIVITY_TABLE[name] ?? (baseName ? ACTIVITY_TABLE[baseName] : undefined);
  if (k) return k === "act";
  return risk !== "safe";
}

/** What the log keeps from a finished call, or null when it isn't recorded. */
export function entryFromReport(r: ActivityReport): ActivityEntry | null {
  // Calls a main PC proxies to this PC (satellite) are logged on the main PC.
  if (r.conversationId === "satellite") return null;
  if (!classify(r.name, r.tool.risk, r.status, r.tool.baseName)) return null;
  if (r.status === "done" && r.result?.noActivity) return null;
  const e: ActivityEntry = {
    conversationId: r.conversationId,
    tool: r.name,
    label: (r.status === "done" && r.result?.summary) || r.label,
    risk: r.tool.risk,
    status: r.status,
    detail: r.status === "denied" ? "You declined it." : r.detail,
  };
  if (r.tool.deviceName) e.device = r.tool.deviceName;
  if (r.status === "done" && r.result?.undo) e.undo = r.result.undo;
  return e;
}

// ───────────────────────────── log ─────────────────────────────

export const RETAIN_DAYS = 90;
export const RETAIN_ROWS = 5000;
const FILE_BACKUP_MAX = 5 * 1024 * 1024;

interface ActivityRow {
  id: string;
  at: number;
  conversation_id: string | null;
  tool: string;
  label: string;
  risk: string;
  status: string;
  device: string | null;
  detail: string | null;
  undo_json: string | null;
}

export interface ActivityEntry {
  conversationId?: string;
  tool: string;
  label: string;
  risk: Risk;
  status: "done" | "error" | "denied";
  device?: string;
  detail?: string;
  undo?: UndoSpec;
  /** Keep up to 4000 characters and the line breaks (a call's outcome and transcript). */
  longDetail?: boolean;
}

export interface UndoDeps {
  cancelTimer(id: string): boolean;
  /** Bring back a cancelled timer; throws a readable Error when it can't. */
  restoreTimer(id: string): void;
  forgetMemory(id: string): boolean;
  restoreMemories(items: MemoryItem[]): number;
  setClipboard(text: string): Promise<void>;
  /** Put removed list items (or a removed list) back; returns how many came back. */
  restoreList?(spec: Extract<UndoSpec, { kind: "list_restore" }>): number;
  /** Take items a list add put on back out; returns how many went. */
  unaddList?(spec: Extract<UndoSpec, { kind: "list_unadd" }>): number;
  /** Put a calendar event back as it was before a change; returns rows changed. */
  restoreCalendar?(spec: Extract<UndoSpec, { kind: "calendar_restore" }>): number;
  /** Cancel a queued or running errand; false when it already finished. */
  cancelErrand?(id: string): boolean;
  /** Put settings a jarvis_settings call changed back; throws a readable Error when it can't. */
  restoreSettings?(spec: Extract<UndoSpec, { kind: "settings" }>): string;
}

function toItem(r: ActivityRow): ActivityItem {
  const it: ActivityItem = { id: r.id, at: Number(r.at), tool: r.tool, label: r.label, risk: r.risk as Risk, status: r.status as ActivityItem["status"] };
  if (r.conversation_id) it.conversationId = r.conversation_id;
  if (r.device) it.device = r.device;
  if (r.detail) it.detail = r.detail;
  if (r.undo_json && r.status === "done") it.undoable = true;
  return it;
}

export class ActivityLog {
  /** activity.added: a new item, or an item that changed (undone). */
  onAdded: (item: ActivityItem) => void = () => {};
  private inserts = 0;

  constructor(
    private db: Db,
    private dataDir: string,
    private log: Logger,
    private deps: UndoDeps,
  ) {}

  undoDir(): string {
    return path.join(this.dataDir, "undo");
  }

  record(e: ActivityEntry): ActivityItem {
    const id = shortId("ac_");
    const at = Date.now();
    this.db.run(
      "INSERT INTO activity(id, at, conversation_id, tool, label, risk, status, device, detail, undo_json) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      id,
      at,
      e.conversationId ?? null,
      e.tool,
      truncate(e.label || e.tool, 200),
      e.risk,
      e.status,
      e.device ?? null,
      e.detail ? (e.longDetail ? truncate(e.detail.replace(/[^\S\n]+/g, " ").trim(), 4000) : truncate(e.detail.replace(/\s+/g, " ").trim(), 300)) : null,
      e.undo && e.status === "done" ? JSON.stringify(e.undo) : null,
    );
    const item = this.get(id)!;
    if (++this.inserts % 50 === 1) this.prune();
    this.onAdded(item);
    return item;
  }

  get(id: string): ActivityItem | undefined {
    const r = this.db.get<ActivityRow>("SELECT * FROM activity WHERE id = ?", id);
    return r ? toItem(r) : undefined;
  }

  /** The optional id makes the cursor unambiguous when a batch shares a millisecond. */
  list(limit = 50, before?: number, beforeId?: string): ActivityItem[] {
    const n = Math.max(1, Math.min(500, Math.round(Number(limit) || 50)));
    if (beforeId && before !== undefined) {
      return this.db.all<ActivityRow>(
        "SELECT * FROM activity WHERE (at, rowid) < (?, coalesce((SELECT rowid FROM activity WHERE id = ? AND at = ?), 0)) ORDER BY at DESC, rowid DESC LIMIT ?",
        before, beforeId, before, n,
      ).map(toItem);
    }
    return this.db.all<ActivityRow>("SELECT * FROM activity WHERE at < ? ORDER BY at DESC, rowid DESC LIMIT ?", Number(before) || Number.MAX_SAFE_INTEGER, n).map(toItem);
  }

  /** Reverse an undoable item. Throws a readable Error when it can't. */
  async undo(id: string): Promise<ActivityItem> {
    const r = this.db.get<ActivityRow>("SELECT * FROM activity WHERE id = ?", id);
    if (!r) throw new Error("That activity item no longer exists.");
    if (r.status === "undone") throw new Error("That was already undone.");
    if (r.status !== "done" || !r.undo_json) throw new Error("That can't be undone.");
    let spec: UndoSpec;
    try {
      spec = JSON.parse(r.undo_json);
    } catch {
      throw new Error("That can't be undone.");
    }
    const detail = await this.apply(spec);
    this.db.run("UPDATE activity SET status = 'undone', detail = ?, undo_json = NULL WHERE id = ?", truncate(detail, 300), id);
    if (spec.kind === "file" && spec.backup) await fsp.rm(path.join(this.undoDir(), spec.backup), { force: true }).catch(() => {});
    this.log.info("activity undone", { tool: r.tool });
    const item = this.get(id)!;
    this.onAdded(item);
    return item;
  }

  /** Reverse one undo spec; returns what was done. Throws when nothing could be. */
  private async apply(spec: UndoSpec): Promise<string> {
    let detail: string;
    switch (spec.kind) {
      case "multi": {
        // Last change first; the call is undone if any part of it was.
        const done: string[] = [];
        let why = "";
        for (const s of [...(spec.items ?? [])].reverse()) {
          try {
            done.push(await this.apply(s));
          } catch (e) {
            why = errMsg(e);
          }
        }
        if (!done.length) throw new Error(why || "That can't be undone.");
        detail = done.join(" ");
        break;
      }
      case "errand":
        if (!this.deps.cancelErrand?.(spec.id)) throw new Error("That errand already finished.");
        detail = "Cancelled the errand.";
        break;
      case "file":
        detail = await this.undoFile(spec);
        break;
      case "clipboard":
        await this.deps.setClipboard(spec.text);
        detail = spec.text ? "Put the previous clipboard text back." : "Cleared the clipboard.";
        break;
      case "timer":
        if (!this.deps.cancelTimer(spec.id)) throw new Error("It already went off or was cancelled.");
        detail = "Cancelled.";
        break;
      case "timerRestore": {
        let back = 0;
        let why = "";
        for (const tid of spec.ids) {
          try {
            this.deps.restoreTimer(tid);
            back++;
          } catch (e) {
            why = errMsg(e);
          }
        }
        if (!back) throw new Error(why || "It can't be brought back.");
        detail = back === spec.ids.length ? "Brought it back." : `Brought back ${back} of ${spec.ids.length}.`;
        break;
      }
      case "memory":
        if (!this.deps.forgetMemory(spec.id)) throw new Error("That memory was already removed.");
        detail = "Forgot it.";
        break;
      case "memory_restore": {
        const n = this.deps.restoreMemories(spec.items ?? []);
        if (!n) throw new Error("Those memories are already back.");
        detail = n === 1 ? "Remembered it again." : `Remembered ${n} again.`;
        break;
      }
      case "list_restore": {
        const n = this.deps.restoreList?.(spec) ?? 0;
        if (!n) throw new Error("Those are already back.");
        detail = spec.whole ? `Brought the ${spec.list.name} list back.` : n === 1 ? "Put it back." : `Put ${n} back.`;
        break;
      }
      case "list_unadd": {
        if (!this.deps.unaddList?.(spec)) throw new Error("Those items are already gone.");
        detail = "Took them off again.";
        break;
      }
      case "calendar_restore": {
        const n = this.deps.restoreCalendar?.(spec) ?? 0;
        if (!n) throw new Error("The calendar is already back the way it was.");
        detail = spec.created?.length && !spec.rows?.length ? "Took it off the calendar." : "Put the calendar back the way it was.";
        break;
      }
      case "settings":
        if (!this.deps.restoreSettings) throw new Error("That can't be undone.");
        detail = this.deps.restoreSettings(spec);
        break;
      default:
        throw new Error("That can't be undone.");
    }
    return detail;
  }

  private async undoFile(spec: Extract<UndoSpec, { kind: "file" }>): Promise<string> {
    let cur: Buffer;
    try {
      cur = await fsp.readFile(spec.path);
    } catch {
      throw new Error(`${spec.path} is gone, so there's nothing to undo.`);
    }
    if (sha256(cur) !== spec.hash) throw new Error(`${path.basename(spec.path)} has changed since Argus wrote it, so undo would lose those changes.`);
    if (!spec.existed) {
      await fsp.rm(spec.path, { force: true });
      return `Deleted ${spec.path} (it was new).`;
    }
    if (!spec.backup) throw new Error("No backup of the previous version was kept (the file was over 5 MB).");
    const src = path.join(this.undoDir(), spec.backup);
    let prev: Buffer;
    try {
      prev = await fsp.readFile(src);
    } catch {
      throw new Error("The backup of the previous version is gone.");
    }
    await fsp.writeFile(spec.path, prev);
    return `Restored the previous version of ${spec.path}.`;
  }

  /** Drop rows past retention and backups nothing points at any more. */
  prune(now = Date.now()): void {
    try {
      this.db.run("DELETE FROM activity WHERE at < ?", now - RETAIN_DAYS * 86400_000);
      this.db.run(`DELETE FROM activity WHERE id IN (SELECT id FROM activity ORDER BY at DESC, rowid DESC LIMIT -1 OFFSET ${RETAIN_ROWS})`);
      const dir = this.undoDir();
      if (!fs.existsSync(dir)) return;
      const live = new Set<string>();
      for (const r of this.db.all<{ undo_json: string }>("SELECT undo_json FROM activity WHERE undo_json IS NOT NULL")) {
        try {
          const u = JSON.parse(r.undo_json) as UndoSpec;
          if (u.kind === "file" && u.backup) live.add(u.backup);
        } catch {}
      }
      for (const f of fs.readdirSync(dir)) {
        if (live.has(f)) continue;
        const p = path.join(dir, f);
        // A backup is written just before its row; leave fresh ones alone.
        if (now - fs.statSync(p).mtimeMs > 3600_000) fs.rmSync(p, { force: true });
      }
    } catch (e) {
      this.log.warn("activity prune failed", { err: errMsg(e) });
    }
  }
}

// ───────────────────────────── file backups (write_file) ─────────────────────────────

export const sha256 = (b: Buffer | string) => crypto.createHash("sha256").update(b).digest("hex");

/**
 * Before write_file changes `file`: copy its current contents (≤ 5 MB) into <dataDir>/undo/<id>.
 * Returns what the undo spec needs (call `fileUndoSpec` after the write to add the new hash).
 */
export async function backupBeforeWrite(dataDir: string, file: string): Promise<{ existed: boolean; backup?: string }> {
  let st: fs.Stats;
  try {
    st = await fsp.stat(file);
  } catch {
    return { existed: false };
  }
  if (!st.isFile() || st.size > FILE_BACKUP_MAX || !dataDir) return { existed: true };
  const id = shortId("u_");
  const dir = path.join(dataDir, "undo");
  try {
    await fsp.mkdir(dir, { recursive: true });
    await fsp.copyFile(file, path.join(dir, id));
    return { existed: true, backup: id };
  } catch {
    return { existed: true };
  }
}

/** Undo spec for a finished write, or undefined when it can't be undone (existing file without backup). */
export async function fileUndoSpec(file: string, before: { existed: boolean; backup?: string }): Promise<UndoSpec | undefined> {
  if (before.existed && !before.backup) return undefined;
  try {
    const hash = sha256(await fsp.readFile(file));
    return { kind: "file", path: file, existed: before.existed, ...(before.backup ? { backup: before.backup } : {}), hash };
  } catch {
    return undefined;
  }
}
