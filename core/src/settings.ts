/**
 * Settings: defaults, validation/clamping, persistence in the meta table, change notifications.
 * Default provider is Claude Code (Opus) through the user's own `claude` login. The local model
 * (core-managed llama-server, files in `localLlm`) stays one click away; `gamingMode` moves it to the CPU.
 */
import { sanitizeTaskRouting, ORB_COLORS, PERSONA_PRESET_IDS, SCENES, type ClaudeAccountRef, type SceneId, type DeepPartial, type NoticeSettings, type OrbColor, type ProactiveSettings, type Settings, type VaultAlwaysOk, type VaultSettings } from "@jarvis/protocol";
import type { Db } from "./db.ts";
import { deepMerge } from "./util/misc.ts";
import { CLAUDE_MODELS, DEFAULT_FAST_MODEL } from "./providers/catalog.ts";
import { defaultLlamaPaths, LLAMA_ALIAS } from "./providers/llamaserver.ts";
import { DEFAULT_VOICE, resolveVoice } from "./voice/google.ts";
import { checkDialable } from "./calls/numbers.ts";
import { siteOf } from "./vault/domain.ts";
import { neverHost } from "./browser/research-sites.ts";

export function defaultSettings(): Settings {
  return {
    persona: {
      name: "Argus",
      preset: "butler",
      userName: "",
      honorific: "sir",
      voice: DEFAULT_VOICE, // new installs; a stored voice from before 1.8 becomes its closest Chirp voice
      speechRate: 1.0,
    },
    provider: "claude",
    model: CLAUDE_MODELS[0].id,
    fastModel: DEFAULT_FAST_MODEL,
    autonomy: "auto",
    voice: {
      enabled: true,
      wakeWord: true,
      wakeSensitivity: 0.5,
      pushToTalkHotkey: "Ctrl+Alt+Space",
      overlayHotkey: "Alt+J",
      speakReplies: true,
      wakeVerify: true,
      echoCancel: false,
      talkOver: false,
      factCheck: false,
      followUp: true,
      earcons: true,
      alwaysOnOffMinutes: 0,
    },
    units: "metric",
    launchAtLogin: true,
    remoteAccess: true,
    phoneApproval: false,
    trustPhone: true,
    trustPcs: true,
    gamingMode: false,
    llmIdleMinutes: 10,
    localLlm: defaultLlamaPaths(),
    ollamaHelpers: true,
    appearance: { orb: "ice", scene: "void" },
    announce: { speak: false, quietHours: { enabled: false, start: "22:30", end: "07:00" } },
    briefing: { auto: false, length: "normal", interests: [] },
    claudeAccounts: [{ id: "1", label: "Claude 1" }],
    calls: { enabled: false, maxMinutes: 3, via: "gvweb", maxHoldMinutes: 60 },
    notices: { leaveTime: true, deliveries: true, digest: false, apps: [], muted: [] },
    proactive: { judge: true, perHour: 4, commitments: true, habits: true },
  };
}

/** ADDITIVE (proactive): booleans default on; perHour 0–20, default 4. */
export function sanitizeProactive(v: unknown): ProactiveSettings {
  const p = (v && typeof v === "object" ? v : {}) as Partial<ProactiveSettings>;
  const per = Number(p.perHour);
  return { judge: p.judge !== false, perHour: Number.isFinite(per) ? Math.max(0, Math.min(20, Math.round(per))) : 4, commitments: p.commitments !== false, habits: p.habits !== false };
}

/** The vault Argus reads when none is set. */
export const DEFAULT_VAULT = "Argus";

/** ADDITIVE (1.15): Proton Pass. Each always-OK site becomes its registrable domain (an entry that isn't a site is
 *  dropped), at most 100, no repeats; the vault name 1-60 characters (default "Argus"); auto-lock 0-168 hours. */
export function sanitizeVault(v: unknown): VaultSettings {
  const o = (v && typeof v === "object" ? v : {}) as Partial<VaultSettings>;
  const name = typeof o.vaultName === "string" ? o.vaultName.replace(/\s+/g, " ").trim().slice(0, 60) : "";
  const seen = new Set<string>();
  const alwaysOk: VaultAlwaysOk[] = [];
  for (const raw of Array.isArray(o.alwaysOk) ? o.alwaysOk : []) {
    const e = (raw && typeof raw === "object" ? raw : { site: raw }) as Partial<VaultAlwaysOk>;
    const site = typeof e.site === "string" ? siteOf(e.site) : null;
    if (!site) continue;
    const account = typeof e.account === "string" ? e.account.trim().slice(0, 200) : "";
    const key = `${site}|${account.toLowerCase()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    alwaysOk.push(account ? { site, account } : { site });
    if (alwaysOk.length >= 100) break;
  }
  const hours = Number(o.autoLockHours);
  return { vaultName: name || DEFAULT_VAULT, alwaysOk, autoLockHours: Number.isFinite(hours) ? Math.max(0, Math.min(168, Math.round(hours))) : 0 };
}

/** Briefing: auto off by default, length "normal", interests trimmed and de-duplicated (at most 30). */
export function sanitizeBriefing(v: unknown): NonNullable<Settings["briefing"]> {
  const b = (v && typeof v === "object" ? v : {}) as Partial<NonNullable<Settings["briefing"]>>;
  const seen = new Set<string>();
  const interests: string[] = [];
  for (const raw of Array.isArray(b.interests) ? b.interests : []) {
    const t = typeof raw === "string" ? raw.replace(/\s+/g, " ").trim().slice(0, 60) : "";
    if (!t || seen.has(t.toLowerCase())) continue;
    seen.add(t.toLowerCase());
    interests.push(t);
    if (interests.length >= 30) break;
  }
  const length = b.length === "short" || b.length === "detailed" ? b.length : "normal";
  return { auto: b.auto === true, length, interests };
}

const PKG = /^[A-Za-z][\w]*(\.[A-Za-z_][\w]*)+$/;

/** Notice settings: booleans default as in defaultSettings; apps de-duplicated by package; muted names lowercased. */
/** The notice sources Settings.notices.quiet may name (protocol QuietSource). */
export const QUIET_SOURCES = ["mail", "watcher", "money", "system", "study"] as const;

export function sanitizeNotices(v: unknown): NoticeSettings {
  const n = (v && typeof v === "object" ? v : {}) as Partial<NoticeSettings>;
  const apps: NoticeSettings["apps"] = [];
  for (const a of Array.isArray(n.apps) ? n.apps : []) {
    const pkg = typeof a?.pkg === "string" ? a.pkg.trim() : "";
    if (!PKG.test(pkg) || pkg.length > 150 || apps.some((x) => x.pkg === pkg)) continue;
    const name = typeof a.name === "string" ? a.name.replace(/\s+/g, " ").trim().slice(0, 40) : "";
    apps.push({ pkg, name: name || pkg });
    if (apps.length >= 40) break;
  }
  const muted: string[] = [];
  for (const m of Array.isArray(n.muted) ? n.muted : []) {
    const k = typeof m === "string" ? m.replace(/\s+/g, " ").trim().toLowerCase().slice(0, 40) : "";
    if (k && !muted.includes(k)) muted.push(k);
    if (muted.length >= 40) break;
  }
  // Coding-agent notices: stored only when it isn't the default, so older apps' settings look the same.
  const agents = n.agents === "waiting" || n.agents === "off" ? n.agents : undefined;
  // Kinds of notice switched off: known names only, stored only when there is one.
  const quiet = QUIET_SOURCES.filter((q) => Array.isArray(n.quiet) && (n.quiet as unknown[]).includes(q));
  return { leaveTime: n.leaveTime !== false, deliveries: n.deliveries !== false, digest: n.digest === true, apps, muted, ...(agents ? { agents } : {}), ...(quiet.length ? { quiet } : {}) };
}

export const CLAUDE_ACCOUNT_ID = /^[1-9]\d{0,2}$/;
export const MAX_CLAUDE_ACCOUNTS = 8;

/** A clean, ordered, de-duplicated account list; never empty. */
export function sanitizeClaudeAccounts(v: unknown): ClaudeAccountRef[] {
  const out: ClaudeAccountRef[] = [];
  for (const a of Array.isArray(v) ? v : []) {
    if (!a || typeof a !== "object") continue;
    const id = String((a as ClaudeAccountRef).id ?? "");
    if (!CLAUDE_ACCOUNT_ID.test(id) || out.some((x) => x.id === id)) continue;
    const label = typeof (a as ClaudeAccountRef).label === "string" ? (a as ClaudeAccountRef).label.replace(/\s+/g, " ").trim().slice(0, 30) : "";
    const ref: ClaudeAccountRef = { id, label: label || `Claude ${id}` };
    const { kind, models, effort } = a as ClaudeAccountRef;
    if (kind === "apiKey") ref.kind = "apiKey";
    if (Array.isArray(models)) {
      const ids = [...new Set(models.filter((m): m is string => typeof m === "string" && /^[\w.:-]{1,64}$/.test(m)))].slice(0, 16);
      if (ids.length) ref.models = ids;
    }
    if (effort === "low" || effort === "medium" || effort === "high") ref.effort = effort;
    out.push(ref);
    if (out.length >= MAX_CLAUDE_ACCOUNTS) break;
  }
  return out.length ? out : [{ id: "1", label: "Claude 1" }];
}

const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;
const hhmm = (v: unknown, dflt: string) => (typeof v === "string" && HHMM.test(v) ? v : dflt);

/**
 * Refuse a settings.set patch with a value that would otherwise be silently replaced by its default,
 * so a mistake shows up as an error and the settings stay unchanged. Throws a readable Error.
 */
export function checkSettingsPatch(patch: unknown): void {
  checkCallsPatch(patch);
  const preset = (patch as { persona?: { preset?: unknown } | null } | null)?.persona?.preset;
  if (preset !== undefined && !PRESETS.has(preset as string)) throw new Error(`Unknown personality "${String(preset).slice(0, 40)}".`);
  const q = (patch as { announce?: { quietHours?: Record<string, unknown> | null } } | null)?.announce?.quietHours;
  if (!q || typeof q !== "object") return;
  for (const [key, example] of [["start", "23:00"], ["end", "07:00"]] as const) {
    const v = q[key];
    if (v !== undefined && !(typeof v === "string" && HHMM.test(v))) throw new Error(`Quiet hours ${key} must be a time like ${example}.`);
  }
  if (q.until !== undefined && q.until !== null && !(typeof q.until === "number" && Number.isFinite(q.until))) throw new Error("Quiet hours until must be a time in epoch ms.");
}

/** Settings.calls.myNumber: the dialable form of the user's own number, or a readable reason it can't be one. */
export function checkMyNumber(raw: unknown): { ok: true; dial: string } | { ok: false; reason: string } {
  // The user typed their own number on the PC: an international one is as deliberate as a saved contact.
  const r = checkDialable(String(raw ?? ""), { fromContacts: true });
  return r.ok ? { ok: true, dial: r.dial } : { ok: false, reason: `Your number: ${r.reason}` };
}

function checkCallsPatch(patch: unknown): void {
  const n = (patch as { calls?: { myNumber?: unknown } | null } | null)?.calls?.myNumber;
  if (n === undefined || n === null || (typeof n === "string" && !n.trim())) return;
  const r = checkMyNumber(n);
  if (!r.ok) throw new Error(r.reason);
}

const PROVIDERS = new Set(["local", "ollama", "claude", "codex"]);

/**
 * Settings revision: 2 = the default provider moved from the local model to Claude Code; 3 = the app was renamed from
 * Jarvis to Argus (1.20).
 */
const SETTINGS_REV = 3;
const OLD_NAME = "Jarvis";

/** Model to use when a provider is chosen without one (codex/ollama resolve theirs at turn time). */
function providerDefaultModel(provider: string): string {
  if (provider === "local") return LLAMA_ALIAS;
  if (provider === "claude") return CLAUDE_MODELS[0].id;
  return "";
}
const AUTONOMY = new Set(["auto", "full", "confirm-risky", "confirm-all"]);
const PRESETS = new Set<string>(PERSONA_PRESET_IDS);

const clamp = (n: unknown, lo: number, hi: number, dflt: number) =>
  typeof n === "number" && Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : dflt;
const str = (v: unknown, dflt: string, max = 200) => (typeof v === "string" ? v.slice(0, max) : dflt);

/** Normalize an arbitrary (possibly stale or hostile) settings object into a valid Settings. */
export function sanitizeSettings(input: unknown): Settings {
  const d = defaultSettings();
  const s = deepMerge(d, input) as Settings;
  const p = s.persona;
  const out: Settings = {
    persona: {
      name: str(p.name, d.persona.name, 40).trim() || d.persona.name,
      preset: PRESETS.has(p.preset) ? p.preset : d.persona.preset,
      customPrompt: typeof p.customPrompt === "string" ? p.customPrompt.slice(0, 8000) : undefined,
      userName: str(p.userName, d.persona.userName, 60).trim(),
      honorific: str(p.honorific, d.persona.honorific, 30).trim(),
      voice: resolveVoice(str(p.voice, d.persona.voice, 40) || d.persona.voice).id,
      speechRate: clamp(p.speechRate, 0.5, 2.0, 1.0),
    },
    provider: PROVIDERS.has(s.provider) ? s.provider : d.provider,
    model: (PROVIDERS.has(s.provider) ? str(s.model, "", 120) || providerDefaultModel(s.provider) : d.model),
    fastModel: str(s.fastModel, d.fastModel, 120) || d.fastModel,
    autonomy: AUTONOMY.has(s.autonomy) ? s.autonomy : d.autonomy,
    voice: {
      enabled: s.voice.enabled !== false,
      wakeWord: s.voice.wakeWord !== false,
      wakeSensitivity: clamp(s.voice.wakeSensitivity, 0, 1, 0.5),
      pushToTalkHotkey: str(s.voice.pushToTalkHotkey, d.voice.pushToTalkHotkey, 60),
      overlayHotkey: str(s.voice.overlayHotkey, d.voice.overlayHotkey, 60),
      inputDevice: typeof s.voice.inputDevice === "string" ? s.voice.inputDevice : undefined,
      outputDevice: typeof s.voice.outputDevice === "string" ? s.voice.outputDevice : undefined,
      speakReplies: s.voice.speakReplies !== false,
      wakeVerify: s.voice.wakeVerify !== false,
      echoCancel: s.voice.echoCancel === true,
      talkOver: s.voice.talkOver === true,
      factCheck: s.voice.factCheck === true,
      followUp: s.voice.followUp !== false,
      earcons: s.voice.earcons !== false,
      alwaysOnOffMinutes: Math.round(clamp(s.voice.alwaysOnOffMinutes, 0, 24 * 60, 0)),
    },
    units: s.units === "imperial" ? "imperial" : "metric",
    launchAtLogin: s.launchAtLogin !== false,
    remoteAccess: s.remoteAccess !== false,
    phoneApproval: s.phoneApproval === true,
    trustPhone: s.trustPhone !== false,
    trustPcs: s.trustPcs !== false,
    gamingMode: s.gamingMode === true,
    llmIdleMinutes: Math.round(clamp(s.llmIdleMinutes, 0, 1440, 10)),
    localLlm: {
      serverPath: str(s.localLlm?.serverPath, d.localLlm!.serverPath, 500) || d.localLlm!.serverPath,
      modelPath: str(s.localLlm?.modelPath, d.localLlm!.modelPath, 500) || d.localLlm!.modelPath,
      fallbackModelPath: str(s.localLlm?.fallbackModelPath, d.localLlm!.fallbackModelPath, 500) || d.localLlm!.fallbackModelPath,
      ...(s.localLlm?.tier === "large" || s.localLlm?.tier === "small" ? { tier: s.localLlm.tier } : {}),
    },
    ollamaHelpers: s.ollamaHelpers !== false,
    appearance: {
      orb: (ORB_COLORS as readonly string[]).includes(s.appearance?.orb as string) ? (s.appearance!.orb as OrbColor) : "ice",
      scene: (SCENES as readonly string[]).includes(s.appearance?.scene as string) ? (s.appearance!.scene as SceneId) : "void",
    },
    announce: {
      speak: s.announce?.speak === true,
      quietHours: {
        enabled: s.announce?.quietHours?.enabled === true,
        start: hhmm(s.announce?.quietHours?.start, d.announce!.quietHours.start),
        end: hhmm(s.announce?.quietHours?.end, d.announce!.quietHours.end),
        ...quietUntil(s.announce?.quietHours?.until),
      },
    },
    briefing: sanitizeBriefing(s.briefing),
    ...sanitizeResearch(s.research),
    ...(s.browser?.app === false ? { browser: { app: false } } : {}),
    claudeAccounts: sanitizeClaudeAccounts(s.claudeAccounts),
    calls: {
      enabled: s.calls?.enabled === true,
      maxMinutes: Math.max(1, Math.min(10, Math.round(Number(s.calls?.maxMinutes) || 3))),
      via: s.calls?.via === "phone" ? "phone" : "gvweb",
      maxHoldMinutes: Math.max(5, Math.min(120, Math.round(Number(s.calls?.maxHoldMinutes) || 60))),
      ...(() => {
        const n = s.calls?.myNumber;
        const r = typeof n === "string" && n.trim() ? checkMyNumber(n) : null;
        return r?.ok ? { myNumber: r.dial } : {};
      })(),
      ...(s.calls?.reminderCalls === "all" || s.calls?.reminderCalls === "off" ? { reminderCalls: s.calls.reminderCalls } : {}),
      ...(s.calls?.answerMe === true ? { answerMe: true } : {}),
      ...(s.calls?.textMe === true ? { textMe: true } : {}),
      ...(s.calls?.onCall === "basic" || s.calls?.onCall === "look" ? { onCall: s.calls.onCall } : {}),
    },
    notices: sanitizeNotices(s.notices),
    proactive: sanitizeProactive(s.proactive),
    money: { phoneIntake: s.money?.phoneIntake === true },
    vault: sanitizeVault(s.vault),
  };
  if (s.taskRouting) out.taskRouting = sanitizeTaskRouting(s.taskRouting);
  if (s.claudeEffort === "low" || s.claudeEffort === "medium" || s.claudeEffort === "high") out.claudeEffort = s.claudeEffort;
  if (out.persona.preset !== "custom") delete out.persona.customPrompt;
  if (!out.voice.inputDevice) delete out.voice.inputDevice;
  if (!out.voice.outputDevice) delete out.voice.outputDevice;
  const loc = s.location;
  if (loc && typeof loc === "object" && Number.isFinite(loc.lat) && Number.isFinite(loc.lon)) {
    out.location = { name: str(loc.name, "", 120), lat: clamp(loc.lat, -90, 90, 0), lon: clamp(loc.lon, -180, 180, 0) };
  }
  return out;
}

/** A temporary quiet-hours override: kept while it is in the future (at most two days ahead). */
function quietUntil(v: unknown, now = Date.now()): { until?: number } {
  return typeof v === "number" && Number.isFinite(v) && v > now ? { until: Math.min(Math.round(v), now + 2 * 86400_000) } : {};
}

export class SettingsStore {
  private current: Settings;
  private listeners = new Set<(s: Settings, prev: Settings) => void>();

  constructor(private db: Db) {
    let stored: unknown = undefined;
    try {
      const raw = db.getMeta("settings");
      if (raw) stored = JSON.parse(raw);
    } catch {}
    // Installs from before rev 2 stored the old default (the local model); nobody picked it, so move
    // them to the new default. Anyone who switches back to local after this keeps it.
    const rev = Number(db.getMeta("settingsRev") ?? 0);
    if (rev < 2 && stored && typeof stored === "object" && (stored as Settings).provider === "local") {
      const d = defaultSettings();
      stored = { ...(stored as Settings), provider: d.provider, model: d.model };
    }
    // The assistant was called Jarvis until rev 3, so a stored "Jarvis" is the old default and follows the app's new
    // name (a name the user chose stays, and so does anyone who picks Jarvis again after this). The Proton Pass vault
    // keeps the name that's stored: it's a vault the user made in Proton Pass.
    if (rev < 3 && stored && typeof stored === "object" && (stored as Settings).persona?.name === OLD_NAME) {
      const s = stored as Settings;
      stored = { ...s, persona: { ...s.persona, name: defaultSettings().persona.name } };
    }
    this.current = sanitizeSettings(stored);
    this.persist();
    if (rev < SETTINGS_REV) db.setMeta("settingsRev", String(SETTINGS_REV));
  }

  get(): Settings {
    return this.current;
  }

  patch(patch: DeepPartial<Settings>): Settings {
    checkSettingsPatch(patch);
    const prev = this.current;
    // `location: null` clears location.
    const raw = deepMerge(prev, patch) as Settings;
    if ((patch as { location?: unknown }).location === null) delete raw.location;
    this.current = sanitizeSettings(raw);
    this.persist();
    for (const l of this.listeners) {
      try {
        l(this.current, prev);
      } catch {}
    }
    return this.current;
  }

  /**
   * Take every setting from `from` (a main PC's, on a paired PC) except the `keep` keys, which stay as they are here.
   * Whole keys are replaced, not merged, so something the main PC cleared (research.dir, a quiet-hours `until`, the
   * location) is cleared here too. Listeners hear about it only when something changed.
   */
  mirror(from: Settings, keep: ReadonlySet<string>): Settings {
    const prev = this.current;
    const raw: Record<string, unknown> = { ...(from as unknown as Record<string, unknown>) };
    const cur = prev as unknown as Record<string, unknown>;
    for (const k of keep) {
      if (k in cur) raw[k] = cur[k];
      else delete raw[k];
    }
    const next = sanitizeSettings(raw);
    if (JSON.stringify(next) === JSON.stringify(prev)) return prev;
    this.current = next;
    this.persist();
    for (const l of this.listeners) {
      try {
        l(this.current, prev);
      } catch {}
    }
    return this.current;
  }

  onChange(cb: (s: Settings, prev: Settings) => void): () => void {
    this.listeners.add(cb);
    return () => this.listeners.delete(cb);
  }

  private persist(): void {
    this.db.setMeta("settings", JSON.stringify(this.current));
  }
}

/** True when `now` falls inside the quiet hours (handles windows that cross midnight) or before a temporary `until`. */
export function inQuietHours(s: Settings, now = new Date()): boolean {
  const q = s.announce?.quietHours;
  if (q?.until && now.getTime() < q.until) return true;
  if (!q?.enabled) return false;
  const mins = (t: string) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3, 5));
  const cur = now.getHours() * 60 + now.getMinutes();
  const a = mins(q.start);
  const b = mins(q.end);
  return a === b ? false : a < b ? cur >= a && cur < b : cur >= a || cur < b;
}

/** Research: the report folder, whether it may use Argus's Chrome (stored only when off), and its never-open list. */
function sanitizeResearch(r: Settings["research"] | undefined): { research?: NonNullable<Settings["research"]> } {
  const out: NonNullable<Settings["research"]> = {};
  if (typeof r?.dir === "string" && r.dir.trim()) out.dir = r.dir.trim().slice(0, 260);
  if (r?.browser === false) out.browser = false;
  if (Array.isArray(r?.never)) out.never = [...new Set(r.never.map(neverHost).filter((h): h is string => !!h))].slice(0, 60);
  return Object.keys(out).length ? { research: out } : {};
}
