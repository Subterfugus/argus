/**
 * `jarvis_settings`: the user changes a few safe settings by voice or chat ("quiet hours until 7",
 * "stop announcing timers", "switch to the deadpan personality", "talk a bit faster").
 *
 * Only for what the user asks in this turn: a routine or the briefing (message source "system") is
 * refused. Every change goes through SettingsStore.patch (the same validation as settings.set) and is
 * logged with an undo (UndoSpec "settings") that puts the previous values back.
 */
import { PERSONA_PRESETS, type DeepPartial, type PersonaPreset, type Settings } from "@jarvis/protocol";
import type { SettingsStore } from "../settings.ts";
import { defineTool, ToolError, type ToolDef, type UndoSpec } from "./types.ts";

const SETTINGS = ["quiet_hours", "announcements", "wake_word", "personality", "speech_rate", "units", "notices"] as const;
type Setting = (typeof SETTINGS)[number];

/** A clock time the user said: "7", "7am", "7:30 pm", "19:00", "07:00". `ambiguous` = could be am or pm. */
export function parseClock(s: string): { h: number; m: number; ambiguous: boolean } | null {
  const t = s.trim().toLowerCase().replace(/\./g, "");
  const mt = /^(\d{1,2})(?:[:h](\d{2}))?\s*(am|pm|a|p)?$/.exec(t);
  if (mt) {
    let h = Number(mt[1]);
    const m = Number(mt[2] ?? 0);
    if (h > 23 || m > 59) return null;
    const ap = mt[3]?.[0];
    if (ap) {
      if (h < 1 || h > 12) return null;
      h = (h % 12) + (ap === "p" ? 12 : 0);
      return { h, m, ambiguous: false };
    }
    return { h, m, ambiguous: h >= 1 && h <= 12 && !mt[1].startsWith("0") };
  }
  if (t === "noon" || t === "midday") return { h: 12, m: 0, ambiguous: false };
  if (t === "midnight") return { h: 0, m: 0, ambiguous: false };
  return null;
}

const pad = (n: number) => String(n).padStart(2, "0");
const hhmm = (h: number, m: number) => `${pad(h)}:${pad(m)}`;

/** The next moment after `now` the clock shows this time (either half of the day when it's ambiguous). */
export function nextClock(c: { h: number; m: number; ambiguous: boolean }, now: Date): Date {
  const at = (h: number) => {
    const d = new Date(now);
    d.setHours(h, c.m, 0, 0);
    if (d.getTime() <= now.getTime()) d.setDate(d.getDate() + 1);
    return d;
  };
  const a = at(c.h % 24);
  if (!c.ambiguous) return a;
  const b = at((c.h % 12) + (c.h === 12 ? 0 : 12));
  return a.getTime() < b.getTime() ? a : b;
}

const ON = /^(on|true|yes|enable|enabled|start|1)$/;
const OFF = /^(off|false|no|disable|disabled|stop|none|0)$/;

const norm = (s: string) => s.toLowerCase().replace(/[^a-z]/g, "");
export function findPreset(v: string): PersonaPreset | undefined {
  const k = norm(v);
  return PERSONA_PRESETS.find((p) => norm(p.id) === k || norm(p.name) === k)?.id;
}

/** Picking a preset brings its suggested voice along unless the user chose their own (as the desktop picker does). */
function presetPatch(p: Settings["persona"], id: PersonaPreset): DeepPartial<Settings> {
  const info = (x: string) => PERSONA_PRESETS.find((i) => i.id === x);
  const cur = info(p.preset);
  const next = info(id);
  const suggested = !!cur?.voice && cur.voice === p.voice && Math.abs((cur.speechRate ?? 1) - p.speechRate) < 0.01;
  if (next?.voice && suggested) return { persona: { preset: id, voice: next.voice, speechRate: next.speechRate ?? 1 } };
  return { persona: { preset: id } };
}

const fmtTime = (d: Date) => hhmm(d.getHours(), d.getMinutes());
/**
 * "07:00 (7 am tomorrow)": a bare "until 7" can land on either half of the day, and with only "19:00" in the
 * result the 35B told the user "until 7:00 AM" (2026-11-20). Spelling out am/pm and the day keeps the reply true.
 */
function fmtUntil(d: Date, now: Date): string {
  const h = d.getHours() % 12 || 12;
  const m = d.getMinutes() ? `:${pad(d.getMinutes())}` : "";
  const day = d.toDateString() === now.toDateString() ? "today" : "tomorrow";
  return `${fmtTime(d)} (${h}${m} ${d.getHours() < 12 ? "am" : "pm"} ${day})`;
}
const onOff = (b: boolean) => (b ? "on" : "off");

interface Plan {
  patch: DeepPartial<Settings>;
  /** Past-tense, a few words: the reply and the activity log's label. */
  said: string;
}

/** Turn a request into a settings patch. Throws ToolError with a short hint when the value doesn't fit. */
export function planChange(setting: Setting, raw: string, s: Settings, now = new Date()): Plan {
  const v = String(raw ?? "")
    .trim()
    .toLowerCase()
    .replace(/^(turn|switch|set)\s+(it\s+)?/, "");
  const bad = (hint: string): never => {
    throw new ToolError(hint);
  };
  const bool = (what: string): boolean => (ON.test(v) ? true : OFF.test(v) ? false : bad(`${what}: say on or off.`));
  switch (setting) {
    case "announcements": {
      const on = bool("announcements");
      return { patch: { announce: { speak: on } }, said: `Spoken announcements ${onOff(on)}` };
    }
    case "wake_word": {
      const on = bool("wake_word");
      return { patch: { voice: { wakeWord: on } }, said: `Wake word ${onOff(on)}` };
    }
    case "units": {
      const u = /^(metric|si|celsius|km)/.test(v) ? "metric" : /^(imperial|us|fahrenheit|miles?)/.test(v) ? "imperial" : bad("units: metric or imperial.");
      return { patch: { units: u }, said: `Units ${u}` };
    }
    case "speech_rate": {
      const cur = s.persona.speechRate;
      let r = /faster|quicker|speed up/.test(v) ? cur + 0.1 : /slower|slow down/.test(v) ? cur - 0.1 : /normal|default|reset/.test(v) ? 1 : Number(v.replace(/\s*x$/, ""));
      if (!Number.isFinite(r)) bad("speech_rate: a number from 0.5 to 2 (1 = normal).");
      r = Math.round(Math.min(2, Math.max(0.5, r)) * 100) / 100;
      return { patch: { persona: { speechRate: r } }, said: `Speech rate ${r}` };
    }
    case "personality": {
      const id = findPreset(v);
      if (!id) bad(`Unknown personality. Presets: ${PERSONA_PRESETS.filter((p) => p.id !== "custom").map((p) => p.id).join(", ")}.`);
      if (id === "custom") bad("A custom personality is written in Settings, not by voice.");
      const name = PERSONA_PRESETS.find((p) => p.id === id)!.name;
      return { patch: presetPatch(s.persona, id!), said: `Personality: ${name}` };
    }
    case "notices":
      return noticesPlan(v, s);
    case "quiet_hours": {
      if (OFF.test(v)) return { patch: { announce: { quietHours: { enabled: false, until: null as unknown as number } } }, said: "Quiet hours off" };
      if (ON.test(v)) {
        const q = s.announce?.quietHours ?? { start: "22:30", end: "07:00" };
        return { patch: { announce: { quietHours: { enabled: true } } }, said: `Quiet hours on, ${q.start} to ${q.end}` };
      }
      // A window "22:30-07:00" / "from 11 to 7"; "until 7" (or "to 7") is the temporary override below.
      const win = /^(until|till|til|to)\b/.test(v) ? null : /^(?:from\s+)?(.+?)\s*(?:-|–|\bto\b|\buntil\b|\btill\b)\s*(.+)$/.exec(v);
      if (win) {
        const a = parseClock(win[1]);
        const b = parseClock(win[2]);
        if (!a || !b) bad("quiet_hours: a window like 22:30-07:00.");
        // A bare "10 to 7": quiet hours start in the evening and end in the morning.
        const sh = a!.ambiguous && a!.h < 12 ? a!.h + 12 : a!.h;
        const eh = b!.ambiguous && b!.h === 12 ? 0 : b!.h;
        const start = hhmm(sh, a!.m);
        const end = hhmm(eh, b!.m);
        if (start === end) bad("quiet_hours: the start and end can't be the same.");
        return { patch: { announce: { quietHours: { enabled: true, start, end } } }, said: `Quiet hours ${start} to ${end}` };
      }
      // "until 7 tomorrow", "until 7 in the morning": the next 7:00 either way.
      const t = v
        .replace(/^(until|till|til|to)\s+/, "")
        .replace(/\s+(tomorrow|today|tonight)$/, "")
        .replace(/\s+in the morning$/, " am")
        .replace(/\s+(in the (afternoon|evening)|at night)$/, " pm");
      const c = parseClock(t);
      if (!c) bad("quiet_hours: on, off, until 07:00, or a window like 22:30-07:00.");
      const until = nextClock(c!, now);
      return { patch: { announce: { quietHours: { until: until.getTime() } } }, said: `Quiet until ${fmtUntil(until, now)}` };
    }
  }
  return bad("Unknown setting.");
}

/**
 * "stop telling me about deliveries" → value "deliveries off"; "stop telling me about Mom" → "Mom off".
 * A source (leave times, deliveries, the phone digest) is switched; anything else is a person or app muted.
 */
export function noticesPlan(v: string, s: Settings): Plan {
  const n = s.notices ?? { leaveTime: true, deliveries: true, digest: false, apps: [], muted: [] };
  const offWord = /\b(off|stop|disable|mute|no|none|never)\b/;
  const onWord = /\b(on|start|enable|unmute|resume|yes)\b/;
  const on = onWord.test(v) && !offWord.test(v) ? true : offWord.test(v) ? false : null;
  const name = v
    .replace(/\b(off|on|stop|start|disable|enable|mute|unmute|resume|no|yes|none|never|telling me about|tell me about|about|notices?|alerts?|notifications? from)\b/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (on === null) throw new ToolError("notices: say what and on or off, e.g. \"deliveries off\" or \"Mom off\".");
  if (/^(leave|leaving|leave times?|traffic|commute|drive|driving|when to leave|appointments?)( times?)?$/.test(name))
    return { patch: { notices: { leaveTime: on } }, said: `Leave-time alerts ${onOff(on)}` };
  if (/^(deliver(y|ies)|packages?|parcels?)$/.test(name)) return { patch: { notices: { deliveries: on } }, said: `Delivery alerts ${onOff(on)}` };
  if (/^(digest|phone|texts?|messages?|missed calls?|calls?|phone notifications?|everything|all)$/.test(name) || !name) {
    if (on && !n.apps.length) throw new ToolError("The phone digest needs apps picked first: Argus app on the phone → Settings → Speaking up.");
    return { patch: { notices: { digest: on } }, said: `Phone digest ${onOff(on)}` };
  }
  const who = name.slice(0, 40);
  const muted = on ? n.muted.filter((m) => m !== who) : n.muted.includes(who) ? n.muted : [...n.muted, who];
  return { patch: { notices: { muted } }, said: on ? `Telling you about ${who} again` : `No more notices about ${who}` };
}

// ───────────── undo ─────────────

type Flat = Record<string, unknown>;
function flatten(o: unknown, pre = "", out: Flat = {}): Flat {
  for (const [k, v] of Object.entries((o ?? {}) as object)) {
    const key = pre ? `${pre}.${k}` : k;
    if (v && typeof v === "object" && !Array.isArray(v)) flatten(v, key, out);
    else out[key] = v;
  }
  return out;
}
const at = (o: unknown, key: string) => key.split(".").reduce<unknown>((x, k) => (x && typeof x === "object" ? (x as Flat)[k] : undefined), o);
function unflatten(f: Flat): Flat {
  const out: Flat = {};
  for (const [key, v] of Object.entries(f)) {
    const parts = key.split(".");
    let o = out;
    for (const p of parts.slice(0, -1)) o = (o[p] ??= {}) as Flat;
    o[parts.at(-1)!] = v;
  }
  return out;
}

/** The changed keys' values before and after (null = absent), for UndoSpec "settings". */
export function settingsDiff(prev: Settings, next: Settings, patch: DeepPartial<Settings>): { before: Flat; after: Flat } | null {
  const before: Flat = {};
  const after: Flat = {};
  for (const key of Object.keys(flatten(patch))) {
    const a = at(prev, key) ?? null;
    const b = at(next, key) ?? null;
    if (JSON.stringify(a) !== JSON.stringify(b)) {
      before[key] = a;
      after[key] = b;
    }
  }
  return Object.keys(after).length ? { before, after } : null;
}

/** activity.undo for a jarvis_settings call: refuses when a changed key has been changed again since. */
export function undoSettings(store: SettingsStore, spec: Extract<UndoSpec, { kind: "settings" }>): string {
  const cur = store.get();
  for (const [key, v] of Object.entries(spec.after)) {
    if (JSON.stringify(at(cur, key) ?? null) !== JSON.stringify(v)) throw new Error("That setting has been changed again since.");
  }
  store.patch(unflatten(spec.before) as DeepPartial<Settings>);
  return "Put the previous setting back.";
}

// ───────────── the tool ─────────────

export function settingsTool(store: SettingsStore): ToolDef {
  return defineTool<{ setting: Setting; value: string }>({
    name: "jarvis_settings",
    description:
      "Change your own settings when the user asks: quiet hours, spoken announcements, wake word, personality, speech rate, units, notices. value: on/off; quiet_hours also until 7:00 or 22:30-07:00; personality: preset name; speech_rate 0.5-2 or faster/slower; notices: \"deliveries off\", \"Mom off\".",
    parameters: {
      type: "object",
      properties: {
        setting: { type: "string", enum: [...SETTINGS] },
        value: { type: "string" },
      },
      required: ["setting", "value"],
    },
    risk: "safe",
    label: (a) => `Changing ${String(a.setting ?? "a setting").replace(/_/g, " ")}`,
    async run(a, ctx) {
      // Only the user changes settings: never a routine, the briefing, or a call with no user message.
      if (ctx.source === "system" || ctx.userText === undefined) throw new ToolError("Settings only change when the user asks directly; tell them how instead.");
      if (!SETTINGS.includes(a.setting)) throw new ToolError(`setting: one of ${SETTINGS.join(", ")}.`);
      const prev = store.get();
      const plan = planChange(a.setting, a.value, prev);
      let next: Settings;
      try {
        next = store.patch(plan.patch);
      } catch (e) {
        throw new ToolError(e instanceof Error ? e.message : String(e));
      }
      const diff = settingsDiff(prev, next, plan.patch);
      if (!diff) return { text: `No change: ${plan.said.charAt(0).toLowerCase()}${plan.said.slice(1)} already.`, noActivity: true };
      return { text: `${plan.said}. Confirm in a few words.`, summary: plan.said, undo: { kind: "settings", ...diff } };
    },
  });
}
