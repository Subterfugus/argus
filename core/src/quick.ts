/**
 * Quick commands (1.18): the few things the owner says most ("lights off", "normal lights", "timer 10 minutes",
 * "remind me at 4 to call Sam", "set an alarm for 7" from the phone) answered without a model, in a few words.
 *
 * Strict on purpose: the whole utterance must be one of these shapes, with only polite filler around it ("hey Argus",
 * "please", "can you"). Anything else, or anything that leaves a word unread, returns null and goes to the model
 * unchanged. The plan names an ordinary tool, which the chat runs through the tool runner (autonomy, the tool chip,
 * activity), then says `reply(...)` instead of a model's answer (chat.ts runTurn).
 */
import { parseDuration, parseWhen } from "./timers.ts";
import { normalizeTimeWords } from "./calendar/when.ts";
import { fmtDuration } from "./util/misc.ts";

export interface QuickPlan {
  /** What it was taken as, for the log ("lights", "preset", "timer", "reminder", "alarm"). */
  kind: string;
  tool: string;
  args: Record<string, unknown>;
  /** The spoken/written reply, from how the tool went. */
  reply(ok: boolean, result: string): string;
}

export interface QuickEnv {
  /** The persona's name ("Argus"), taken as filler at the start or end. */
  name: string;
  /** Light rooms and preset names the lights know (the lights' own words). */
  rooms: string[];
  presets: string[];
  /** Tools that exist and are safe right now (a tool missing or not safe → the model). */
  usable(tool: string): boolean;
  /** The turn comes from a phone that can set alarms: phone_set_alarm's `device` value for it, or "" when not needed. */
  phoneAlarm?: string | null;
  now?: number;
}

const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9%:]+/g, " ").trim();

/** Polite filler a quick command may carry ("hey argus, could you please …, thanks"). */
function strip(text: string, name: string): string {
  const who = norm(name || "argus");
  let t = ` ${text
    .toLowerCase()
    .replace(/[’‘]/g, "'")
    .replace(/\b([ap])\.\s?m\b\.?/g, "$1m")
    // A full stop before a digit is a decimal point ("1.5 hours", ".5 hours"): dropped, "1.5" read as "1 5" became 5 hours.
    .replace(/\.(?!\d)|[!?,;]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()} `;
  const lead = new RegExp(
    `^ (?:(?:hey|hi|ok|okay|yo) |${escape(who)} |argus |jarvis |please |pls |can you |could you |would you |will you |can u |go ahead and |just |quickly |and |um |uh |i want you to |i'd like you to |would you mind |kindly )`,
  );
  const tail = new RegExp(` (?:please|pls|thanks|thank you|thank you very much|cheers|${escape(who)}|argus|jarvis|for me|now|right now|real quick|quickly|if you can|if you could|ok|okay) $`);
  for (let i = 0; i < 12; i++) {
    const before = t;
    t = t.replace(lead, " ").replace(tail, " ");
    if (t === before) break;
  }
  return t.trim();
}

function escape(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// ── lights ──

const COLOURS: Record<string, { color?: string; colorTemp?: number; say: string }> = {
  red: { color: "#ff0000", say: "red" },
  orange: { color: "#ff7a00", say: "orange" },
  yellow: { color: "#ffd000", say: "yellow" },
  green: { color: "#00ff00", say: "green" },
  blue: { color: "#0000ff", say: "blue" },
  purple: { color: "#8000ff", say: "purple" },
  violet: { color: "#8000ff", say: "purple" },
  pink: { color: "#ff4fa0", say: "pink" },
  cyan: { color: "#00ffff", say: "cyan" },
  teal: { color: "#00c0a0", say: "teal" },
  magenta: { color: "#ff00ff", say: "magenta" },
  white: { colorTemp: 4000, say: "white" },
  "warm white": { colorTemp: 2700, say: "warm white" },
  warm: { colorTemp: 2700, say: "warm white" },
  "cool white": { colorTemp: 6500, say: "cool white" },
  cool: { colorTemp: 6500, say: "cool white" },
  daylight: { colorTemp: 6500, say: "daylight" },
};

/** "the lights", "all the lights", "my bedroom lights", "the light" → { room } ("" = all). null = not a light phrase. */
function lightsPhrase(s: string, rooms: string[]): { room: string } | null {
  const m = s.match(/^(?:(?:all )?(?:of )?(?:the |my )?)?(?:(.+?) )?lights?$/);
  if (!m) return null;
  const q = (m[1] ?? "").replace(/^(?:the|my|all the|all) /, "").trim();
  if (!q || q === "all" || q === "all the") return { room: "" };
  const hit = rooms.filter((r) => norm(r) === q || norm(r) === q.replace(/ room$/, ""));
  return hit.length === 1 ? { room: hit[0]! } : null;
}

const SET = "(?:turn|switch|put|set|make|change|get|shut)";

function lightsPlan(s: string, env: QuickEnv): QuickPlan | null {
  // "lights back on" = "lights on"; "the lights in the bedroom" = "the bedroom lights"; "full brightness" = 100%.
  s = s
    .replace(/ back (on|off)$/, " $1")
    .replace(/\b(?:the |my )?lights? (on|off) in (?:the |my )?([a-z]+(?: [a-z]+)?)$/, "the $2 lights $1")
    .replace(/\b(?:the |my )?lights? in (?:the |my )?([a-z]+(?: (?!on$|off$)[a-z]+)?)( on| off)?$/, "the $1 lights$2")
    .replace(/^(?:(?:turn |put |set )?(?:the )?lights? (?:on )?(?:to )?full(?: brightness)?|full brightness)$/, "lights to 100%");
  // On / off: "lights off", "turn off the lights", "turn the bedroom lights on", "lights out", "kill the lights".
  let m =
    s.match(new RegExp(`^${SET} (on|off) (.+)$`)) ??
    s.match(new RegExp(`^${SET} (.+) (on|off)$`)) ??
    s.match(/^(.+) (on|off)$/) ??
    s.match(/^(kill|shut off|shut) (.+)$/) ??
    s.match(/^(.+) (out)$/);
  if (m) {
    const [a, b] = [m[1]!, m[2]!];
    const word = /^(on|off|kill|shut off|shut|out)$/.test(a) && !/^(on|off|out)$/.test(b) ? a : b;
    const what = word === a ? b : a;
    const on = word === "on";
    if (/^(kill|shut off|shut)$/.test(word) || word === "out" || word === "on" || word === "off") {
      const p = lightsPhrase(what, env.rooms);
      if (p && env.usable("lights_set")) {
        const where = p.room ? `${p.room} lights` : "Lights";
        const said = `${cap(where)} ${on ? "on" : "off"}`;
        return { kind: "lights", tool: "lights_set", args: { ...(p.room ? { room: p.room } : {}), on }, reply: (ok, r) => lightsReply(said, ok, r) };
      }
    }
  }
  // Brightness: "lights to 40%", "dim the lights to 20 percent", "set the lights at 50", "brightness 30%".
  m =
    s.match(/^(?:(?:set |turn )?(?:the )?brightness)(?: of (.+?))? (?:to |at )?(\d{1,3}) ?(?:%|percent|per cent)?$/) ??
    s.match(new RegExp(`^(?:${SET}|dim|brighten) (.+?) (?:to|at) (\\d{1,3}) ?(?:%|percent|per cent)?(?: brightness)?$`)) ??
    s.match(/^(.+?) (?:to|at) (\d{1,3}) ?(?:%|percent|per cent)?(?: brightness)?$/) ??
    s.match(/^(.+?) (\d{1,3}) ?(?:%|percent|per cent)(?: brightness)?$/);
  if (m) {
    const n = Number(m[2]);
    const p = m[1] === undefined ? { room: "" } : lightsPhrase(m[1], env.rooms);
    if (p && Number.isInteger(n) && n >= 0 && n <= 100 && env.usable("lights_set")) {
      const where = p.room ? `${p.room} lights` : "Lights";
      const args = { ...(p.room ? { room: p.room } : {}), ...(n === 0 ? { on: false } : { on: true, brightness: n }) };
      return { kind: "brightness", tool: "lights_set", args, reply: (ok, r) => lightsReply(n === 0 ? `${cap(where)} off` : `${cap(where)} at ${n}%`, ok, r) };
    }
  }
  // A saved or built-in preset: "normal lights", "lights normal", "set the lights to relax", "movie mode", "night light".
  const preset = presetIn(s, env.presets);
  if (preset && env.usable("lights_preset")) {
    const said = /^all off$/i.test(preset) ? "Lights off." : /\blights?$/i.test(preset) ? `${cap(preset)}.` : `${cap(preset)} lights.`;
    return { kind: "preset", tool: "lights_preset", args: { preset }, reply: (ok, r) => (ok && /^Applied/.test(r) ? said : problem(r)) };
  }
  // A colour: "lights blue", "make the lights red", "turn the bedroom lights warm white", "blue lights".
  m = s.match(new RegExp(`^(?:${SET} )?(.+?) (?:to )?([a-z]+(?: white)?)$`)) ?? s.match(/^()([a-z]+(?: white)?) (lights?)$/);
  if (m) {
    const colourWord = m[2]!;
    const target = m[3] ?? m[1]!;
    const c = COLOURS[colourWord];
    const p = c ? lightsPhrase(target, env.rooms) : null;
    if (c && p && env.usable("lights_set")) {
      const where = p.room ? `${p.room} lights` : "Lights";
      return {
        kind: "colour",
        tool: "lights_set",
        args: { ...(p.room ? { room: p.room } : {}), on: true, ...(c.color ? { color: c.color } : { colorTemp: c.colorTemp }) },
        reply: (ok, r) => lightsReply(`${cap(where)} ${c.say}`, ok, r),
      };
    }
  }
  return null;
}

/** The preset named by the whole phrase, or null (two presets that read alike → null too). */
function presetIn(s: string, presets: string[]): string | null {
  const key = (x: string) => norm(x).replace(/^(?:the|my) /, "").replace(/ (?:lights?|mode|preset|scene|setting)$/, "").trim();
  const forms = [
    s.match(new RegExp(`^(?:${SET}|use|apply|go to) (?:the |my |all the )?lights? (?:to |on |back to )?(?:the |my )?(.+)$`)),
    s.match(new RegExp(`^(?:${SET}|use|apply|go to) (?:the |my )?(.+?) (?:lights?|mode|preset|scene|setting)$`)),
    s.match(/^(?:the |my )?lights? (?:to |back to )?(.+)$/),
    s.match(/^(.+) (?:lights?|mode|preset|scene)$/),
    s.match(/^(.+)$/),
  ];
  for (const f of forms) {
    const q = f ? key(f[1]!) : "";
    if (!q || /^(on|off|out)$/.test(q)) continue;
    const hits = presets.filter((p) => key(p) === q);
    // The bare phrase only counts for a name that can't be anything else ("movie mode", "night light", "normal lights").
    if (f === forms[4] && !hits.some((p) => norm(p) === s && s.includes(" "))) continue;
    if (hits.length === 1) return hits[0]!;
  }
  return null;
}

function lightsReply(said: string, ok: boolean, r: string): string {
  if (!ok) return problem(r);
  if (/^Lights aren't connected/.test(r)) return "The lights aren't connected. Sign in under Settings → Lights on the PC.";
  const missed = r.match(/^Done, but (.+) didn't answer\.$/);
  if (missed) return `${said}, but ${missed[1]} didn't answer.`;
  return `${said}.`;
}

// ── timers, reminders, alarms ──

function timerPlan(s: string, env: QuickEnv): QuickPlan | null {
  const m =
    s.match(/^(?:set |start |make )?(?:a |an |the )?timer (?:for |of )?(.+)$/) ??
    s.match(/^(?:set |start |make )?(?:a |an )?(.+?) timer$/) ??
    s.match(/^(?:count ?down|countdown) (?:from |for )?(.+)$/);
  if (!m) return null;
  const d = m[1]!.replace(/(?<=[a-z0-9])-(?=[a-z])/g, " ").trim();
  if (!/[a-z]/.test(d)) return null; // A bare time or number needs clarification.
  const secs = parseDuration(d);
  if (!secs || secs > 7 * 86400 || !env.usable("set_timer")) return null;
  return { kind: "timer", tool: "set_timer", args: { duration: d }, reply: (ok, r) => (ok ? `Timer set for ${fmtDuration(secs)}.` : problem(r)) };
}

/** Words in a reminder's text that look like a time it didn't read: the model gets those. */
const TIMEISH = /\d|\b(?:am|pm|tomorrow|tonight|today|noon|midnight|morning|evening|afternoon|o'?clock|minutes?|hours?|mins?|hrs?|(?:mon|tues|wednes|thurs|fri|satur|sun)day|week|weekend|later|every|each|daily)\b/;

/** A reminder that should phone the user when it goes unanswered (or a call to them), said inside the reminder. */
const CALLS_ME = /\b(?:call|ring|phone) (?:me|my (?:phone|cell|mobile))\b|\bif i (?:don'?t|do not|didn'?t|miss|ignore)\b|\bunless i\b|\bwake ?up call\b/;

function reminderPlan(s: string, env: QuickEnv, said: string): QuickPlan | null {
  s = s
    .replace(/^(?:set |make |add |create )?(?:a )?reminder (?:for |at )(?=\d)/, "remind me at ")
    .replace(/^(?:set |make |add |create )?(?:a )?reminder (?=(?:in|tomorrow|tonight|today|at) )/, "remind me ")
    .replace(/^(?:set |make |add |create )?(?:a )?reminder (?=to )/, "remind me ");
  if (!/^remind me /.test(s) || !env.usable("set_reminder")) return null;
  const now = env.now ?? Date.now();
  const body = s.replace(/^remind me /, "");
  const tries: { when: string; text: string }[] = [];
  // "remind me at 4 to call Sam", "remind me in 20 minutes to check the oven", "remind me tomorrow at 9 to …".
  const lead = body.match(/^((?:at|in|on|tomorrow|tonight|today|this)(?: .+?)?) (?:to|that|about) (.+)$/);
  if (lead) tries.push({ when: lead[1]!, text: lead[2]! });
  // "remind me to call Sam at 4 pm": the last " at / in / tomorrow / tonight …" whose rest is a whole time.
  const tail = body.match(/^(?:to|that|about) (.+)$/);
  if (tail) {
    const words = tail[1]!.split(" ");
    for (let i = words.length - 1; i > 0; i--) {
      if (!/^(at|in|on|tomorrow|tonight|today|this)$/.test(words[i]!)) continue;
      tries.push({ when: words.slice(i).join(" "), text: words.slice(0, i).join(" ") });
    }
  }
  for (const t of tries) {
    const text = t.text.trim();
    if (!text || TIMEISH.test(text)) continue;
    // "…and call me if I don't answer" asks for a reminder that calls (set_reminder call_after, 1.16): only the model
    // sets that. Taken here it became a plain reminder whose text said "call me", and nothing ever rang.
    if (CALLS_ME.test(text)) return null;
    const at = parseWhen(t.when, new Date(now));
    if (at === null || at <= now) continue;
    // A time said for today ("this afternoon" at 3 pm) that the parser moved to another day: the model asks.
    if (/\b(?:today|tonight|this (?:morning|afternoon|evening))\b/.test(t.when) && new Date(at).toDateString() !== new Date(now).toDateString() && !(new Date(at).getHours() === 0 && new Date(at).getMinutes() === 0)) continue;
    // A clock time with no am/pm that lands in the small hours ("at 4" said at 5 pm is 4 am tomorrow to the timer
    // parser): they almost certainly meant something else, so the model asks.
    if (!/^in /.test(t.when) && !/\b(?:am|pm|morning|midnight)\b/.test(normalizeTimeWords(t.when)) && new Date(at).getHours() < 6) continue;
    // Read once more without day words it may have skipped ("on" alone is the calendar's job).
    if (/^on [a-z]+$/.test(t.when) && !/(?:mon|tues|wednes|thurs|fri|satur|sun)day$/.test(t.when)) continue;
    return {
      kind: "reminder",
      tool: "set_reminder",
      args: { text: cap(asSaid(said, text)), when: t.when },
      reply: (ok, r) => (ok && /^Reminder set/.test(r) ? `Reminder set for ${spokenWhen(at, now)}.` : problem(r)),
    };
  }
  return null;
}

function alarmPlan(s: string, env: QuickEnv): QuickPlan | null {
  if (env.phoneAlarm === undefined || env.phoneAlarm === null || !env.usable("phone_set_alarm")) return null;
  const m =
    s.match(/^(?:set |make |put |create )?(?:an |my |the |a )?alarm (?:for |at )(.+)$/) ??
    s.match(/^wake me (?:up )?(?:at )(.+)$/) ??
    s.match(/^(?:set )?(?:an |my )?alarm (.+)$/);
  if (!m) return null;
  const when = normalizeTimeWords(m[1]!.replace(/^(?:at|for) /, "")).trim().replace(/\s+/g, " ");
  const t = when.match(/^(?:tomorrow (?:at )?)?(\d{1,2})(?::(\d{2}))? ?(am|pm|a m|p m)?(?: tomorrow)?(?: in the (?:morning|evening))?$/);
  if (!t) return null;
  const now = env.now ?? Date.now();
  const at = parseWhen(`${t[1]}${t[2] ? `:${t[2]}` : ""}${t[3] ? ` ${t[3].replace(" ", "")}` : /evening/.test(when) ? " pm" : /morning|tomorrow/.test(when) ? " am" : ""}`, new Date(now));
  if (at === null) return null;
  const d = new Date(at);
  // No am/pm and no part of the day: said in the daytime, "an alarm for 6:30" reads as 6:30 pm to the timer parser,
  // but most alarms are for the morning. The model decides (or asks); in the evening it's the morning anyway.
  if (!t[3] && !/morning|evening|tomorrow/.test(when) && d.getHours() >= 12) return null;
  // "Tomorrow" when the clock app's next ring at that time is today ("alarm for 6 pm tomorrow" said at 3 pm): the
  // alarm can't take a date, so it would ring today. The phone sends exactly these on (QuickAlarms.dayOk); the model
  // says what it can do.
  if (/tomorrow/.test(when) && new Date(now + 86_400_000).toDateString() !== d.toDateString()) return null;
  const args: Record<string, unknown> = { hour: d.getHours(), minute: d.getMinutes(), ...(env.phoneAlarm ? { device: env.phoneAlarm } : {}) };
  const clock = spokenClock(d);
  return {
    kind: "alarm",
    tool: "phone_set_alarm",
    args,
    reply: (ok, r) => (!ok ? problem(r) : /^Not set again/.test(r) ? `You already have a ${clock} alarm from me. Ask again to set a second one.` : `Alarm set for ${clock}.`),
  };
}

// ── words ──

const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

/** `piece` (lower-cased words) as the user wrote it ("call sam" → "call Sam"), or `piece` when it can't be found. */
function asSaid(said: string, piece: string): string {
  const words = piece.split(" ").filter(Boolean).map(escape);
  if (!words.length) return piece;
  const m = said.match(new RegExp(`\\b${words.join("[^A-Za-z0-9]+")}\\b`, "i"));
  return m ? m[0] : piece;
}

/** The first sentence of what went wrong, as said to the user. */
function problem(r: string): string {
  const first = (r || "That didn't work.").replace(/\s+/g, " ").trim().split(/(?<=[.!?])\s/)[0]!;
  return first.length > 160 ? `${first.slice(0, 157)}…` : first;
}

/** "4 pm", "4:30 pm", "noon", "midnight". */
function spokenClock(d: Date): string {
  const h = d.getHours();
  const m = d.getMinutes();
  if (m === 0 && h === 12) return "noon";
  if (m === 0 && h === 0) return "midnight";
  const h12 = h % 12 || 12;
  return `${h12}${m ? `:${String(m).padStart(2, "0")}` : ""} ${h < 12 ? "am" : "pm"}`;
}

/** "4 pm", "4 pm tomorrow", "9 am on Friday", "9 am on 12 December". */
export function spokenWhen(at: number, now: number): string {
  const d = new Date(at);
  const clock = spokenClock(d);
  const day = (x: Date) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const days = Math.round((day(d) - day(new Date(now))) / 86_400_000);
  if (days <= 0) return clock;
  if (days === 1) return d.getHours() === 0 && d.getMinutes() === 0 ? "midnight tonight" : `${clock} tomorrow`;
  if (days < 7) return `${clock} on ${d.toLocaleDateString("en-GB", { weekday: "long" })}`;
  return `${clock} on ${d.toLocaleDateString("en-GB", { day: "numeric", month: "long" })}`;
}

/** The quick command `text` is, or null for the model. */
export function quickCommand(text: string, env: QuickEnv): QuickPlan | null {
  // A question ("lights on?") is asked, not ordered: the model answers it.
  if (!text || text.length > 120 || text.includes("\n") || text.includes("?")) return null;
  const s = strip(text, env.name);
  if (!s || s.split(" ").length > 16) return null;
  return lightsPlan(s, env) ?? timerPlan(s, env) ?? reminderPlan(s, env, text) ?? alarmPlan(s, env);
}
