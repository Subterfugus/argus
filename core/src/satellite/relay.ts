/**
 * Satellite mode ("Connect to my main PC"), laptop side.
 *
 * The local core keeps running — desktop UI, overlay, hotkeys, audio sockets, wake word, STT and TTS
 * all stay local — but the brain lives on the main PC. This class:
 *   • pairs with the main PC from a pasted text code and keeps a pinned wss link to it (link.ts),
 *   • relays the local UI's chat / conversation / memory / confirmation / provider RPCs there, and (1.10.3) the
 *     main PC's settings and setup: mail, my files, money, backups, calendar feeds, lights, keys, Claude accounts,
 *     devices (the main PC allows them while its Settings.trustPcs is on),
 *   • forwards the main PC's chat events back to the local UI (validated, allowlisted),
 *   • mirrors every main PC setting except this PC's own (LOCAL_KEYS) into local settings, and sends changes there,
 *   • advertises this PC's own tools and runs them when the main PC's brain calls them,
 *   • turns local voice utterances into "pc-voice" messages and speaks the replies here: with this PC's
 *     own Google voice when it has a key, else with the main PC's (voice.ts).
 * Strictly local: audio devices, hotkeys, wake word and voice settings, launch at login, downloads, setup/status of
 * this PC, satellite pairing. What needs the main PC's own screen or browser (AT_MAIN) is refused with where to do it.
 */
import { randomUUID } from "node:crypto";
import type { ChatMessage, ConfirmRequest, DeepPartial, DeviceInfo, EventMsg, SatelliteStatus, Settings, ToolSpec, WelcomeMsg } from "@jarvis/protocol";
import type { Db } from "../db.ts";
import type { Hub, Client, EvName } from "../server.ts";
import type { SettingsStore } from "../settings.ts";
import type { ToolRegistry, ToolRunner, TurnToolState } from "../tools/runner.ts";
import { correctionBase, reviseQuestion } from "../voice/corrections.ts";
import type { BorrowedVoice, VoiceService } from "../voice/types.ts";
import type { Logger } from "../util/log.ts";
import { errMsg, stripMarkdown } from "../util/misc.ts";
import { DESKTOP_ONLY } from "../autonomy.ts";
import { SpeechSession, spokenQuestion } from "../chat.ts";
import { decodePairingText } from "./code.ts";
import { pairWithMain, SatelliteLink, type LinkState } from "./link.ts";
import { clearSatellite, loadSatellite, saveSatellite, type SatelliteConfig } from "./store.ts";
import { SATELLITE_TOOL_NAMES } from "./tools.ts";
import { SatelliteUpdater } from "./update.ts";
import { MainVoice } from "./voice.ts";

/** RPCs answered by the main PC as-is. */
const RELAYED = new Set([
  "presence.state",
  "chat.cancel",
  // 1.5: the main PC holds each chat's queue and model.
  "chat.queue",
  "chat.queueEdit",
  "chat.queueRemove",
  // A message restored from a backup waits for Send there (QueuedMessage.held).
  "chat.queueRelease",
  "conversations.setModel",
  "conversations.list",
  "conversations.search",
  "conversations.get",
  "conversations.delete",
  "conversations.rename",
  "conversations.settle",
  // 1.12: the undo trash and pinned chats live on the main PC too.
  "conversations.restore",
  "conversations.pin",
  "confirm.list",
  "providers.list",
  "memory.list",
  "memory.add",
  "memory.delete",
  "memory.update",
  "memory.restore",
  "t3.threads",
  // 1.3: the main PC owns timers, the activity log, calendars, lights and T3 threads.
  "timers.list",
  "timers.cancel",
  "timers.snooze",
  "timers.ack",
  "timers.create",
  "activity.list",
  "activity.undo",
  // 1.7
  "lists.list",
  "lists.get",
  "lists.add",
  "lists.update",
  "lists.remove",
  "lists.clearDone",
  "calendar.events",
  // 1.8: Argus's own calendar lives on the main PC.
  "calendar.create",
  "calendar.update",
  "calendar.delete",
  "calendar.alerts",
  // 1.12: phone alarms on the calendar are the main PC's record.
  "alarms.cancel",
  "calendar.free",
  "calendar.export",
  // 1.9: people's dates and errands live on the main PC.
  "people.dates",
  "people.setDate",
  "people.deleteDate",
  "errands.list",
  "errands.cancel",
  "lights.status",
  "lights.set",
  "lights.refresh",
  "lights.presets",
  "lights.applyPreset",
  "lights.savePreset",
  "lights.deletePreset",
  "lights.ignore",
  "t3.send",
  // 1.10.3: the main PC's settings and setup (it allows them while its Settings.trustPcs is on), and the rest of
  // what lives there: reminders, commitments and goals, study decks, watchers, the briefing's topics, projects.
  "timers.skip",
  "timers.update",
  "commitments.list",
  "commitments.update",
  "goals.list",
  "goals.log",
  "goals.remove",
  "notices.held",
  "notices.act",
  "grants.list",
  "grants.revoke",
  "notices.dismiss",
  "setup.checklist",
  "memory.projects",
  "study.decks",
  "study.deleteDeck",
  "watchers.list",
  "watchers.pause",
  "watchers.remove",
  "briefing.prefs",
  "briefing.forgetFeedback",
  "devices.list",
  "devices.revoke",
  "mail.status",
  "mail.setClient",
  "mail.connectStatus",
  "mail.cancelConnect",
  "mail.disconnect",
  "mail.setConfig",
  "mail.removeRule",
  "files.status",
  "files.setConfig",
  "files.rescan",
  "money.overview",
  "money.transactions",
  "money.updateTx",
  "money.dismissFlag",
  "money.addBill",
  "money.addTx",
  "money.removeBill",
  "money.setBudget",
  "money.removeBudget",
  "money.profile",
  "money.setProfile",
  "money.config",
  "money.setConfig",
  "backups.list",
  "calendar.feeds",
  "calendar.removeFeed",
  "lights.signOut",
  "search.status",
  "claudeAccounts.add",
  "claudeAccounts.remove",
  "claudeAccounts.retry",
  "calls.gv.status",
  // 1.14: Argus's Chrome is the main PC's (its status is shown here; it opens only on that PC's screen).
  "chrome.status",
  // 1.15: Proton Pass sign-ins happen in the main PC's Chrome from its vault; the list and log are shown here.
  "vault.status",
  "vault.recent",
  "vault.own",
  "vault.lock",
  "vault.setSites",
]);

/** Relayed RPCs that take longer than the link's default minute (the desktop waits a little longer than these). */
const SLOW: Record<string, number> = {
  "mail.checkNow": 55_000,
  "backups.create": 115_000,
  "backups.restore": 115_000,
  "money.import": 115_000,
  "calendar.addFeed": 28_000,
  "lights.signIn": 43_000,
  "search.setBraveKey": 28_000,
  "claudeAccounts.addApiKey": 28_000,
  "claudeAccounts.setApiKey": 28_000,
};

/** What needs the main PC's own screen or browser: refused here with where to do it. */
const AT_MAIN: Record<string, (main: string) => string> = {
  "pairing.create": (m) => `This PC is connected to ${m}. Pair phones and other PCs from ${m}.`,
  "setup.connect": (m) => `Sign in on ${m}: the sign-in opens a browser there. A Claude API key can be added from here.`,
  "calls.gv.signin": (m) => `Sign in to Google Voice on ${m}: a window opens there.`,
  "files.open": (m) => `That file is on ${m}. Open it there.`,
  "research.open": (m) => `That report is saved on ${m}. Open it there.`,
  "backups.setMirror": (m) => `Pick the second backup folder on ${m}: it's a folder on that PC.`,
  "chrome.open": (m) => `Argus's Chrome is on ${m}. Open it there; Argus works in it from here too.`,
  "chrome.shortcuts": (m) => `Argus's Chrome is on ${m}. Make its shortcuts there.`,
  "browser.openProfile": (m) => `Argus's Chrome is on ${m}. Sign in to sites there.`,
  "vault.save": (m) => `Saved logins are kept on ${m}. Add or change them there, in Settings → Passwords.`,
  "vault.remove": (m) => `Saved logins are kept on ${m}. Remove it there, in Settings → Passwords.`,
  "vault.install": (m) => `Proton Pass is set up on ${m}: install it there, in Settings → Passwords.`,
  "vault.signIn": (m) => `Sign in to Proton Pass on ${m}: the sign-in window opens there.`,
  "vault.unlock": (m) => `Unlock Proton Pass on ${m}: it asks for your lock code in a window there.`,
};

/**
 * Settings that belong to this PC: its microphone, speakers, hotkeys, wake word and voice (`voice`), launch at login,
 * its own remote listener, its downloads (`ollamaHelpers`) and local model paths. Every other key is the main PC's:
 * mirrored from it, and changes go there (the main PC decides, Settings.trustPcs).
 */
export const LOCAL_KEYS: ReadonlySet<string> = new Set<keyof Settings>(["voice", "launchAtLogin", "remoteAccess", "ollamaHelpers", "localLlm"]);
/** Main PC settings shown here that only the main PC's own app can change. */
const READ_ONLY: ReadonlySet<string> = new Set<keyof Settings>(["trustPcs"]);

/** Main PC events whose data is an array, with a check for each item. */
const ARRAY_EVENTS: Partial<Record<EvName, (x: Record<string, unknown>) => boolean>> = {
  "timers.updated": (t) => isStr(t.id, 100) && typeof t.dueAt === "number",
  "lists.updated": (l) => isStr(l.id, 100) && Array.isArray(l.items),
  "lights.presets": (p) => isStr(p.id, 100) && isStr(p.name, 100),
  "errands.updated": (e) => isStr(e.id, 100),
  // 1.10.3
  "devices.updated": (d) => isStr(d.id, 100) && typeof d.name === "string" && (d.kind === "pc" || d.kind === "android" || d.kind === "desktop"),
  "providers.updated": (p) => isStr(p.id, 40) && typeof p.label === "string" && Array.isArray(p.models),
  "study.decks": (d) => isStr(d.id, 100) && typeof d.name === "string",
  "watchers.updated": (w) => isStr(w.id, 100) && typeof w.label === "string",
  "commitments.updated": (c) => isStr(c.id, 100) && typeof c.text === "string",
  "goals.updated": (g) => isStr(g.id, 100) && typeof g.title === "string",
};

/** Main PC events shown in the local UI. */
const FORWARDED = new Set<EvName>([
  "message.created",
  "message.delta",
  "message.done",
  "tool.update",
  "confirm.request",
  "confirm.resolved",
  "conversation.updated",
  "notify",
  // 1.3
  "messages.removed",
  "message.updated",
  "timers.updated",
  "activity.added",
  "lights.updated",
  "conversation.deleted",
  // 1.5
  "chat.queue",
  // 1.8
  "calendar.updated",
  // 1.10.3
  "files.status",
  "money.updated",
]);


const isStr = (v: unknown, max = 200): v is string => typeof v === "string" && v.length > 0 && v.length <= max;
const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

export interface SatelliteDeps {
  dataDir: string;
  log: Logger;
  db: Db;
  hub: Hub;
  settings: SettingsStore;
  registry: ToolRegistry;
  runner: ToolRunner;
  voice(): VoiceService | null;
  /** This PC's display name. */
  deviceName(): string;
  appVersion: string;
  /** Installed app folder (null when running from source) and the desktop app's pid: for self-updates. */
  appRoot: string | null;
  appPid?: number;
  /** This PC's own TLS fingerprint (refuse to pair with ourselves). */
  ownFingerprint(): string | null;
  /** Satellite mode switched on/off: core closes or reopens its own remote listener. */
  onActiveChanged(active: boolean): void;
  showOverlay(reason: "wake" | "ptt" | "notify" | "reply"): void;
  toast(title: string, body: string): void;
  /** A chat turn, voice or call is running on this PC (an automatic update waits). */
  busy?: () => boolean;
  /** The core's own clean shutdown, run before the update script closes the app (the process stays up until then). */
  prepareForUpdate?: () => Promise<void>;
  speakConfirm(conversationId: string, confirmId: string, question: string): Promise<void>;
  /** A main-PC confirmation was answered (a click there, the phone, or timed out): stop waiting for a spoken yes/no. */
  confirmResolved?(confirmId: string): void;
}

interface VoiceTurn {
  status?: AbortController;
  conversationId?: string;
  messageId?: string;
  speech: SpeechSession | null;
  text: string;
  /** Deltas that arrived before chat.send's result told us our message id. */
  early: Map<string, string>;
}

export class Satellite {
  private cfg: SatelliteConfig | null = null;
  private token = "";
  private link: SatelliteLink | null = null;
  private linkState: LinkState = "connecting";
  private detail: string | undefined;
  private host: string | undefined;
  private connectedAt: number | undefined;
  private remoteConfirms = new Map<string, ConfirmRequest>();
  /** Conversations recently started from this PC (their confirmations pop the local overlay). */
  private ours = new Map<string, number>();
  private vt: VoiceTurn | null = null;
  /** The turn before `vt`, still being answered when the user said more (it is spoken first, then vt's reply). */
  private vtBehind: VoiceTurn | null = null;
  private voiceConv: { id: string; at: number; question?: string } | null = null;
  private pairing = false;
  private updater: SatelliteUpdater;
  private updateTimer: NodeJS.Timeout | null = null;
  private autoTimer: NodeJS.Timeout | null = null;
  /** The local desktop app's last presence.state (relayed to the main PC too): how long since input here. */
  private presence: { idleMs: number; at: number } | null = null;
  private mainVoice: MainVoice;

  constructor(private d: SatelliteDeps) {
    this.mainVoice = new MainVoice({ paired: () => !!this.cfg, mainName: () => this.mainName(), call: (m, p, t) => this.call(m, p, t) });
    this.updater = new SatelliteUpdater({
      log: d.log.child("update"),
      appVersion: d.appVersion,
      appRoot: d.appRoot,
      appPid: d.appPid,
      mainName: () => this.mainName(),
      call: (m, p, t) => this.call(m, p, t),
      target: () => (this.cfg && this.host && this.linkState === "connected" ? { host: this.host, port: this.cfg.port, fp: this.cfg.fp } : null),
      onChange: () => this.emitStatus(),
      announce: (v) => {
        if (this.d.db.getMeta("updateAnnounced") === v) return;
        this.d.db.setMeta("updateAnnounced", v);
        this.d.toast(`Argus ${v} is ready`, `It installs the next time this PC is idle, or update now from ${this.mainName()} on the Devices page.`);
      },
      notify: (title, body) => this.d.toast(title, body),
      meta: { get: (k) => this.d.db.getMeta(k), set: (k, v) => this.d.db.setMeta(k, v) },
      idleMs: () => this.idleMs(),
      busy: () => !!this.vt || (this.d.busy?.() ?? false),
      ...(d.prepareForUpdate ? { shutdown: d.prepareForUpdate } : {}),
    });
  }

  /** "update.install" (this PC's own app): download the main PC's installer and install it. */
  async installUpdate(): Promise<SatelliteStatus> {
    if (!this.cfg) throw new Error("This PC isn't connected to a main PC.");
    await this.updater.install();
    return this.status();
  }

  active(): boolean {
    return !!this.cfg;
  }

  mainName(): string {
    return this.cfg?.mainName || "your main PC";
  }

  /** The main PC's voice, for the local voice pipeline to speak with while this PC has no Google key. */
  borrowedVoice(): BorrowedVoice {
    return this.mainVoice;
  }

  /** Throws (with what to tell the user) unless the main PC can be reached right now. */
  requireLink(): void {
    if (!this.link?.connected()) throw new Error(this.unreachableText());
  }

  /** Load a saved link (if any) and start relaying. */
  start(): void {
    const saved = loadSatellite(this.d.dataDir);
    if (!saved) return;
    this.cfg = saved.config;
    this.token = saved.token;
    this.updater.checkLastInstall(); // how the last update went (logged; a failure is told once linked)
    this.activate();
  }

  /** Since the last input on this PC, from the desktop app's presence reports (null when they stopped coming). */
  private idleMs(): number | null {
    const p = this.presence;
    if (!p) return null;
    const since = Date.now() - p.at;
    return since > 2 * 60_000 ? null : p.idleMs + since;
  }

  stop(): void {
    if (this.updateTimer) clearInterval(this.updateTimer);
    this.updateTimer = null;
    if (this.autoTimer) clearInterval(this.autoTimer);
    this.autoTimer = null;
    this.link?.stop();
    this.link = null;
    this.voiceConv = null;
    this.mainVoice.linkDown(this.unreachableText());
    this.endVoiceTurn();
  }

  status(): SatelliteStatus {
    const c = this.cfg;
    if (!c) return { mode: "main" };
    return {
      mode: "satellite",
      state: this.linkState,
      mainName: c.mainName,
      mainId: `${c.fp}:${c.pairedAt}`,
      ...(this.host ? { host: this.host } : {}),
      ...(this.detail ? { detail: this.detail } : {}),
      ...(this.connectedAt ? { connectedAt: this.connectedAt } : {}),
      deviceName: c.deviceName,
      ...(this.updater.status() ? { update: this.updater.status() } : {}),
    };
  }

  pendingConfirms(): ConfirmRequest[] {
    const now = Date.now();
    return [...this.remoteConfirms.values()].filter((c) => c.expiresAt > now);
  }

  private emitStatus(): void {
    this.d.hub.emit("satellite.status", this.status(), (c) => c.auth === "local");
  }

  private deviceId(): string {
    let id = this.d.db.getMeta("satelliteDeviceId");
    if (!id) {
      id = `pc-${randomUUID()}`;
      this.d.db.setMeta("satelliteDeviceId", id);
    }
    return id;
  }

  private device(): DeviceInfo {
    return { id: this.cfg?.deviceId ?? this.deviceId(), name: this.cfg?.deviceName || this.d.deviceName(), kind: "pc", appVersion: this.d.appVersion };
  }

  /** This PC's tools, offered to the main PC under a per-device prefix. */
  advertisedTools(): ToolSpec[] {
    return this.d.registry.specs((t) => SATELLITE_TOOL_NAMES.has(t.name));
  }

  // ───────────── pairing / mode ─────────────

  async pair(text: string): Promise<SatelliteStatus> {
    const p = decodePairingText(text);
    if (p.fp === this.d.ownFingerprint()) throw new Error("That's this PC's own pairing code. Copy the code from your main PC's Devices page.");
    if (this.pairing) throw new Error("Already pairing. One moment.");
    this.pairing = true;
    try {
      const device: DeviceInfo = { id: this.deviceId(), name: this.d.deviceName(), kind: "pc", appVersion: this.d.appVersion };
      const r = await pairWithMain(p, p.code, device, this.d.log);
      const config: SatelliteConfig = { v: 1, mainName: r.desktopName || p.name, hosts: p.hosts, port: p.port, fp: p.fp, deviceId: device.id, deviceName: device.name, pairedAt: Date.now(), lastHost: r.host };
      this.link?.stop();
      this.link = null;
      saveSatellite(this.d.dataDir, config, r.token);
      this.cfg = config;
      this.token = r.token;
      this.d.log.info("paired with main PC", { main: config.mainName, host: r.host });
      // A satellite needs no local brain: no Ollama helpers to download.
      if (this.d.settings.get().ollamaHelpers !== false) this.d.settings.patch({ ollamaHelpers: false });
      this.activate();
      await this.waitConnected(8000);
      return this.status();
    } finally {
      this.pairing = false;
    }
  }

  /** Back to "This is my main PC". */
  leave(): SatelliteStatus {
    if (!this.cfg) return this.status();
    this.d.log.info("leaving satellite mode", { main: this.cfg.mainName });
    this.stop();
    clearSatellite(this.d.dataDir);
    this.cfg = null;
    this.token = "";
    this.d.hub.relay = null;
    for (const id of this.remoteConfirms.keys()) this.d.hub.emit("confirm.resolved", { confirmId: id, approved: false }, (c) => c.auth === "local");
    this.remoteConfirms.clear();
    this.d.onActiveChanged(false);
    this.emitStatus();
    return this.status();
  }

  retry(): SatelliteStatus {
    if (this.cfg && this.linkState === "revoked") return this.status(); // needs a new pairing code
    this.link?.retry();
    return this.status();
  }

  private waitConnected(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const t0 = Date.now();
      const tick = () => {
        if (!this.cfg || this.linkState === "connected" || this.linkState === "revoked" || Date.now() - t0 > ms) return resolve();
        setTimeout(tick, 100);
      };
      tick();
    });
  }

  private activate(): void {
    const cfg = this.cfg!;
    this.d.hub.relay = (method, params, client) => this.handleRpc(method, params, client);
    this.d.onActiveChanged(true);
    this.linkState = "connecting";
    this.detail = undefined;
    this.link = new SatelliteLink({
      log: this.d.log.child("link"),
      target: () => ({ hosts: cfg.hosts, port: cfg.port, fp: cfg.fp, lastHost: this.cfg?.lastHost }),
      token: () => this.token,
      device: () => this.device(),
      tools: () => this.advertisedTools(),
      onState: (state, info) => this.onLinkState(state, info),
      onEvent: (e) => this.onRemoteEvent(e),
      onInvoke: (name, args, signal) => this.runTool(name, args, signal),
    });
    this.link.start();
    // Every minute: is it a good moment to install a waiting update by itself?
    if (!this.autoTimer) {
      this.autoTimer = setInterval(() => {
        if (this.linkState === "connected") void this.updater.tick();
      }, 60_000);
      this.autoTimer.unref?.();
    }
    this.emitStatus();
  }

  private onLinkState(state: LinkState, info: { host?: string; detail?: string; welcome?: Omit<WelcomeMsg, "t"> }): void {
    const was = this.linkState;
    this.linkState = state;
    this.detail = info.detail;
    if (info.host) this.host = info.host;
    if (state === "connected" && info.welcome && this.cfg) {
      const w = info.welcome;
      this.connectedAt = Date.now();
      this.detail = undefined;
      const name = typeof w.desktopName === "string" ? w.desktopName.trim().slice(0, 80) : "";
      if ((name && name !== this.cfg.mainName) || this.cfg.lastHost !== info.host) {
        this.cfg = { ...this.cfg, ...(name ? { mainName: name } : {}), ...(info.host ? { lastHost: info.host } : {}) };
        try {
          saveSatellite(this.d.dataDir, this.cfg);
        } catch {}
      }
      if (isObj(w.settings)) this.mirrorSettings(w.settings as unknown as Settings);
      this.remoteConfirms.clear();
      for (const c of Array.isArray(w.pendingConfirms) ? w.pendingConfirms : []) if (validConfirm(c)) this.remoteConfirms.set(c.confirmId, c);
      this.d.log.info("connected to main PC", { main: this.cfg.mainName, host: info.host });
      // Is there a newer Argus on the main PC? Now, then every 6 hours while linked.
      setTimeout(() => void this.updater.check(), 3000).unref?.();
      if (!this.updateTimer) {
        this.updateTimer = setInterval(() => {
          if (this.linkState === "connected") void this.updater.check();
        }, 6 * 3600_000);
        this.updateTimer.unref?.();
      }
    }
    if (state !== "connected" && was === "connected") {
      this.d.log.info("main PC link down", { detail: info.detail });
      this.mainVoice.linkDown(this.unreachableText());
      this.endVoiceTurn();
    }
    if (state === "revoked") this.d.log.warn("main PC revoked this PC", { detail: info.detail });
    this.emitStatus();
  }

  // ───────────── RPC relay ─────────────

  private call<T>(method: string, params: unknown, timeoutMs?: number): Promise<T> {
    const link = this.link;
    if (!link || !link.connected()) return Promise.reject(new Error(this.unreachableText()));
    return (link.rpc(method as never, (isObj(params) ? params : {}) as never, timeoutMs ?? SLOW[method]) as Promise<T>).catch((e) => {
      const m = errMsg(e);
      // The main PC refuses its settings to paired PCs (Settings.trustPcs off, or a version from before it).
      throw new Error(m === "not connected" ? this.unreachableText() : m === DESKTOP_ONLY ? this.refusedText() : m);
    });
  }

  private refusedText(): string {
    return `Change this on ${this.mainName()}. It doesn't let paired PCs change its settings.`;
  }

  private unreachableText(): string {
    if (this.linkState === "revoked") return `${this.mainName()} removed this PC. Pair it again from Devices.`;
    return `Can't reach ${this.mainName()} right now.`;
  }

  /** Hub hook: a promise for RPCs answered by the main PC, undefined for local ones. */
  handleRpc(method: string, params: any, _client: Client): Promise<unknown> | undefined {
    if (!this.cfg) return undefined;
    const p: Record<string, unknown> = isObj(params) ? params : {};
    switch (method) {
      case "chat.send": {
        const src = p.source === "desktop-voice" || p.source === "pc-voice" ? "pc-voice" : "pc-text";
        const { wantAudio: _w, ...rest } = p;
        // Attachments can be large: give the upload and the text extraction time.
        const big = Array.isArray(p.files) && p.files.length > 0;
        return this.call<{ conversationId: string }>("chat.send", { ...rest, source: src }, big ? 180_000 : undefined).then((r) => {
          if (isObj(r) && isStr(r.conversationId)) this.noteOurs(r.conversationId);
          return r;
        });
      }
      case "chat.retry":
      case "chat.edit": {
        // Replies are spoken here by the local voice pipeline, not streamed from the main PC.
        const { wantAudio: _w, ...rest } = p;
        return this.call<{ conversationId: string }>(method, rest).then((r) => {
          if (isObj(r) && isStr(r.conversationId)) this.noteOurs(r.conversationId);
          return r;
        });
      }
      case "t3.send":
        // The main PC may take up to 70 s (T3 CLI); giving up sooner reports a failure for a message that
        // still gets delivered. The desktop waits 80 s.
        return this.call("t3.send", p, 75_000);
      case "presence.state": {
        // Kept here too: an automatic update waits for this PC to be idle.
        const idle = Number(p.idleMs);
        if (Number.isFinite(idle) && idle >= 0) this.presence = { idleMs: idle, at: Date.now() };
        return this.call(method, p);
      }
      case "presence.active":
        // The morning briefing belongs to the main PC (it runs when the user is at that PC).
        return Promise.resolve({});
      case "briefing.run":
        return this.call<{ conversationId: string }>("briefing.run", {}, 120_000).then((r) => {
          if (isObj(r) && isStr(r.conversationId)) this.noteOurs(r.conversationId);
          return r;
        });
      case "confirm.respond":
        return this.call("confirm.respond", p).catch((e) => {
          throw new Error(/approve this one on your PC/i.test(errMsg(e)) ? `For safety, approve this one on ${this.mainName()}.` : errMsg(e));
        });
      case "settings.set":
        return this.setSettings(p.patch);
      case "voice.google":
      case "voice.setGoogleKey": {
        // This PC's own Google key stays here; `on: "main"` is the main PC's key and usage.
        if (p.on !== "main") return undefined;
        const { on: _on, ...rest } = p;
        return this.call(method, rest);
      }
      case "mail.connect":
        // Google's sign-in comes back to a one-shot listener on the main PC's 127.0.0.1, which a browser here can't
        // reach; Outlook's device code is entered on any browser.
        if (p.provider === "google") return Promise.reject(new Error(`Connect Gmail on ${this.mainName()}: Google's sign-in comes back to a browser on that PC.`));
        return this.call("mail.connect", { ...p, device: true }, 28_000);
      default:
        if (AT_MAIN[method]) return Promise.reject(new Error(AT_MAIN[method](this.mainName())));
        return RELAYED.has(method) || SLOW[method] ? this.call(method, p) : undefined;
    }
  }

  private noteOurs(conversationId: string): void {
    const now = Date.now();
    this.ours.set(conversationId, now);
    for (const [k, t] of this.ours) if (now - t > 30 * 60_000) this.ours.delete(k);
  }

  /** Split a settings patch: this PC's own (LOCAL_KEYS) stay here, the rest go to the main PC. */
  private async setSettings(patch: unknown): Promise<Settings> {
    const p = isObj(patch) ? patch : {};
    const remote: Record<string, unknown> = {};
    const local: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(p)) {
      if (READ_ONLY.has(k)) throw new Error(`Only ${this.mainName()} can change that, in its own Settings.`);
      if (LOCAL_KEYS.has(k)) local[k] = v;
      else remote[k] = v;
    }
    if (Object.keys(remote).length) {
      const s = await this.call<Settings>("settings.set", { patch: remote });
      if (isObj(s)) this.mirrorSettings(s);
    }
    if (Object.keys(local).length) return this.d.settings.patch(local as DeepPartial<Settings>);
    return this.d.settings.get();
  }

  /** Every main PC setting except this PC's own, replaced whole (a key the main PC cleared is cleared here too). */
  private mirrorSettings(remote: Settings): void {
    this.d.settings.mirror(remote, LOCAL_KEYS); // sanitized by the store
  }

  // ───────────── events from the main PC ─────────────

  private onRemoteEvent(e: EventMsg): void {
    const ev = e.ev as EvName;
    const data = e.data as unknown;
    if (ev === "settings.updated") {
      if (isObj(data)) this.mirrorSettings(data as unknown as Settings);
      return;
    }
    if (ev === "tts.chunk") {
      this.mainVoice.onChunk(data);
      return;
    }
    const item = ARRAY_EVENTS[ev];
    if (item) {
      if (Array.isArray(data) && data.length <= 5000 && data.every((x) => isObj(x) && item(x))) this.d.hub.emit(ev, data as never, (c) => c.auth === "local");
      return;
    }
    if (!FORWARDED.has(ev) || !isObj(data)) return;
    let out: unknown = data;
    switch (ev) {
      case "message.created":
      case "message.updated":
      case "message.done": {
        const m = data as unknown as ChatMessage;
        if (!isStr(m.id) || !isStr(m.conversationId) || typeof m.text !== "string") return;
        // The local UI knows desktop-* sources (transcript, overlay follow): show this PC's own messages as such.
        out = m.source === "pc-voice" ? { ...m, source: "desktop-voice" } : m.source === "pc-text" ? { ...m, source: "desktop-text" } : m;
        if (ev === "message.done") this.voiceDone(m);
        break;
      }
      case "message.delta": {
        const x = data as { conversationId?: unknown; messageId?: unknown; delta?: unknown };
        if (!isStr(x.conversationId) || !isStr(x.messageId) || typeof x.delta !== "string") return;
        this.voiceDelta(x.messageId, x.delta);
        break;
      }
      case "tool.update":
        if (!isStr(data.conversationId) || !isStr(data.messageId) || !isObj(data.call)) return;
        break;
      case "conversation.updated":
        if (!isStr(data.id)) return;
        break;
      case "conversation.deleted":
        if (!isStr(data.id)) return;
        break;
      case "messages.removed":
        if (!isStr(data.conversationId) || !Array.isArray(data.messageIds) || !data.messageIds.every((x) => isStr(x, 100))) return;
        break;
      case "activity.added":
        if (!isStr(data.id, 100) || typeof data.tool !== "string" || typeof data.label !== "string") return;
        break;
      case "lights.updated":
        if (typeof data.signedIn !== "boolean" || !Array.isArray(data.devices)) return;
        break;
      case "calendar.updated":
        if (!Array.isArray(data.alerts)) return;
        break;
      case "files.status":
        if (typeof data.state !== "string" || !Array.isArray(data.folders) || !Array.isArray(data.exclude)) return;
        break;
      case "money.updated":
        if (typeof data.at !== "number") return;
        break;
      case "confirm.request": {
        if (!validConfirm(data)) return;
        this.remoteConfirms.set(data.confirmId, data);
        if (this.ours.has(data.conversationId)) this.d.showOverlay("notify");
        if (this.vt?.conversationId === data.conversationId) void this.voiceConfirm(data);
        break;
      }
      case "confirm.resolved":
        if (!isStr(data.confirmId)) return;
        this.remoteConfirms.delete(data.confirmId);
        this.d.confirmResolved?.(data.confirmId);
        break;
      case "notify": {
        if (!isStr(data.title, 300) || typeof data.body !== "string") return;
        this.d.toast(String(data.title), String(data.body).slice(0, 500));
        break;
      }
    }
    this.d.hub.emit(ev, out as never, (c) => c.auth === "local");
  }

  // ───────────── tools the main PC runs here ─────────────

  private async runTool(name: string, args: Record<string, unknown>, signal: AbortSignal): Promise<{ ok: boolean; result: string }> {
    if (!SATELLITE_TOOL_NAMES.has(name) || !this.d.registry.get(name)) return { ok: false, result: `"${name}" isn't available on ${this.device().name}.` };
    this.d.log.info("tool call from main PC", { tool: name });
    // Autonomy and confirmation were already applied on the main PC (it knows the model's tier and
    // showed the card here and there); this runs the tool with the same validation, timeout and errors.
    const turn: TurnToolState = {
      conversationId: "satellite",
      messageId: "satellite",
      tier: "frontier",
      voice: false,
      signal,
      calls: [],
      emit: () => {},
      confirm: async () => true,
    };
    const r = await this.d.runner.exec(turn, name, args);
    return { ok: r.ok, result: r.result.text };
  }

  // ───────────── voice: local STT, the main PC's brain, speech played here ─────────────

  /** A complete local utterance (wake word / push-to-talk): ask the main PC, speak the reply here. */
  reviseVoiceQuestion(text: string): string {
    const previous = this.voiceConv;
    return previous && Date.now() - previous.at < 90_000 ? reviseQuestion(previous.question, text) : text;
  }

  async voiceUtterance(text: string): Promise<void> {
    const v = this.d.voice();
    const prev = this.vt;
    prev?.status?.abort();
    if (prev?.messageId) {
      // Said while the last request was still being answered: the main PC queues this one behind it, and both
      // replies are spoken here in turn (the wake word no longer stops a turn that's thinking).
      this.vt = null;
      this.vtBehind?.speech?.cancel();
      this.vtBehind = prev;
    } else this.endVoiceTurn();
    const s = this.d.settings.get();
    // canSpeakHere: with the main PC out of reach its voice can't speak, but the Windows one can.
    const vt: VoiceTurn = { speech: s.voice.speakReplies && v?.canSpeakHere() ? new SpeechSession(v, { target: "desktop", resumable: true }) : null, text: "", early: new Map() };
    this.vt = vt;
    if (vt.speech) vt.status = new AbortController();
    v?.setThinking(vt.status?.signal);
    const recent = this.voiceConv && Date.now() - this.voiceConv.at < 5 * 60_000 ? this.voiceConv.id : undefined;
    try {
      const r = await this.call<{ conversationId: string; assistantMessageId: string }>("chat.send", { conversationId: recent, text, source: "pc-voice" });
      if (this.vt !== vt) return;
      vt.conversationId = r.conversationId;
      vt.messageId = r.assistantMessageId;
      this.voiceConv = { id: r.conversationId, at: Date.now(), question: correctionBase(text) };
      this.noteOurs(r.conversationId);
      const early = vt.early.get(r.assistantMessageId);
      vt.early.clear();
      if (early) this.voiceDelta(r.assistantMessageId, early);
    } catch (e) {
      if (this.vt !== vt) return;
      this.vt = null;
      vt.status?.abort();
      // The conversation may be gone on the main PC: start fresh next time.
      if (/not found/i.test(errMsg(e))) this.voiceConv = null;
      this.d.log.warn("satellite voice turn failed", { err: errMsg(e) });
      const line = /can't reach|removed this PC/i.test(errMsg(e)) ? `Sorry, I can't reach ${this.mainName()} right now.` : "Sorry, I couldn't start on that.";
      // Borrowing the main PC's voice while it can't be reached, the Windows voice says it.
      if (v?.canSpeakHere()) await v.speak(line, { target: "desktop" }).catch(() => {});
      v?.endTurn();
    }
  }

  private voiceDelta(messageId: string, delta: string): void {
    const b = this.vtBehind;
    if (b && b.messageId === messageId) {
      b.text += delta;
      b.speech?.push(delta);
      return;
    }
    const vt = this.vt;
    if (!vt) return;
    if (!vt.messageId) {
      if (vt.early.size < 8 || vt.early.has(messageId)) vt.early.set(messageId, (vt.early.get(messageId) ?? "") + delta);
      return;
    }
    if (vt.messageId !== messageId) return;
    vt.text += delta;
    vt.speech?.push(delta);
  }

  private voiceDone(m: ChatMessage): void {
    const b = this.vtBehind;
    if (b && b.messageId === m.id) {
      // The earlier reply: speak it out; the newer turn hands the mic back when it's done.
      this.vtBehind = null;
      if (!b.text.trim() && m.text.trim() && m.text !== "(stopped)") b.speech?.push(m.text);
      void b.speech?.flush().catch(() => {});
      return;
    }
    const vt = this.vt;
    if (!vt || vt.messageId !== m.id) return;
    this.vt = null;
    const v = this.d.voice();
    // Speak anything the deltas didn't carry (e.g. a fallback error line).
    if (!vt.text.trim() && m.text.trim() && m.text !== "(stopped)") vt.speech?.push(m.text);
    if (m.error || m.text === "(stopped)") vt.status?.abort();
    const followUp = !m.error && /\?\s*$/.test(stripMarkdown(m.text));
    // As on the main PC: after a spoken answer the mic stays open a few seconds (this PC's Settings.voice.followUp).
    const open = !followUp && !m.error && !!vt.speech && m.text !== "(stopped)" && this.d.settings.get().voice.followUp !== false;
    void (vt.speech?.flush() ?? Promise.resolve()).catch(() => {}).then(() => v?.endTurn(vt.speech?.cancelled() ? {} : { followUp, open }));
  }

  private async voiceConfirm(c: ConfirmRequest): Promise<void> {
    const vt = this.vt;
    if (!vt) return;
    vt.status?.abort();
    await vt.speech?.flush().catch(() => {});
    if (vt !== this.vt || vt.speech?.cancelled()) return;
    const s = this.d.settings.get();
    await this.d.speakConfirm(c.conversationId, c.confirmId, spokenQuestion(c.title, s.persona.honorific));
  }

  /** Spoken yes/no for a main-PC confirmation. */
  async respondConfirm(confirmId: string, approved: boolean): Promise<void> {
    try {
      await this.call("confirm.respond", { confirmId, approved });
    } catch (e) {
      this.d.log.warn("spoken confirmation failed", { err: errMsg(e) });
      const v = this.d.voice();
      const line = /approve this one/i.test(errMsg(e)) ? `For safety, please approve that on ${this.mainName()}.` : "Sorry, that didn't go through.";
      // The voice was left thinking for the main PC's answer, which won't come now: say why and stop waiting
      // (the turn itself stays, so an approval made on the main PC still gets its reply spoken).
      if (v?.canSpeakHere()) await v.speak(line, { target: "desktop" }).catch(() => {});
      v?.endTurn({ followUp: false });
    }
  }

  /** Barge-in: stop the main PC's turn for our voice request. */
  bargeIn(): boolean {
    const b = this.vtBehind;
    this.vtBehind = null;
    b?.speech?.cancel();
    const vt = this.vt;
    if (!vt && !b) return false;
    vt?.status?.abort();
    vt?.speech?.cancel();
    this.vt = null;
    // The earlier turn first (cancelling it starts the queued one on the main PC), then the newer one.
    void (async () => {
      for (const t of [b, vt]) if (t?.conversationId) await this.call("chat.cancel", { conversationId: t.conversationId }).catch(() => {});
    })();
    return true;
  }

  /** Esc / voice.stop: stop speaking here (the main PC may still finish the text). */
  stopSpeech(): void {
    this.vt?.status?.abort();
    this.vtBehind?.speech?.cancel();
    this.vt?.speech?.cancel();
  }

  private endVoiceTurn(): void {
    const b = this.vtBehind;
    this.vtBehind = null;
    b?.speech?.cancel();
    const vt = this.vt;
    if (!vt) return;
    this.vt = null;
    vt.status?.abort();
    vt.speech?.cancel();
    this.d.voice()?.endTurn({ followUp: false });
  }
}

function validConfirm(c: unknown): c is ConfirmRequest {
  if (!isObj(c)) return false;
  return isStr(c.confirmId, 100) && isStr(c.conversationId, 100) && isStr(c.toolName, 100) && typeof c.title === "string" && typeof c.detail === "string" && typeof c.expiresAt === "number" && (c.risk === "safe" || c.risk === "risky" || c.risk === "dangerous");
}
