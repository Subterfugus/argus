/**
 * Quick commands (1.18): the few things the owner says most ("lights off", "normal lights", "timer 10 minutes",
 * "remind me at 4 to call Sam", "set an alarm for 7" from the phone) answered without a model, in a few words.
 *
 * Strict on purpose: the whole utterance must be one of these shapes, with only polite filler around it ("hey Argus",
 * "please", "can you"). Anything else, or anything that leaves a word unread, returns null and goes to the model
 * unchanged. The chat runs the plan's tool (if any) through the tool runner (autonomy, the tool chip, activity),
 * then says `reply(...)` instead of a model's answer (chat.ts runTurn).
 */
import { parseDuration, parseWhen } from "./timers.ts";
import { normalizeTimeWords } from "./calendar/when.ts";
import { listKey } from "./lists.ts";
import { convert } from "./tools/data/calc.ts";
import { fmtDuration } from "./util/misc.ts";

export interface QuickPlan {
  /** What it was taken as, for the log ("lights", "timer", "date", "calculate", …). */
  kind: string;
  /** Only the local clock can answer without a tool. */
  tool: string | null;
  args: Record<string, unknown>;
  /** The spoken/written reply, from how the tool went. */
  reply(ok: boolean, result: string): string;
}

export interface QuickEnv {
  /** The persona's name ("Argus"), taken as filler at the start or end. */
  name: string;
  /** Light rooms and preset names the lights know (the lights' own words). */
  rooms: string[];
  devices?: readonly { id: string; name: string }[];
  lists?: readonly string[];
  presets: string[];
  /** Tools that exist and are safe right now (a tool missing or not safe → the model). */
  usable(tool: string): boolean;
  /** The turn comes from a phone that can set alarms: phone_set_alarm's `device` value for it, or "" when not needed. */
  phoneAlarm?: string | null;
  /** Simple questions on unlocked voice turns. */
  voiceQuestions?: boolean;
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

/** Require the spoken name to be exact. If two labels sound alike after dropping
 * an article, don't choose one based on whether recognition kept "the". */
function lampPlan(what: string, on: boolean, env: QuickEnv): QuickPlan | null {
  if (!env.devices || !env.usable("lights_set")) return null;
  const label = (s: string) => norm(s).replace(/^(?:my|the) /, "");
  const key = label(what);
  if (/\b(?:and|or|all|except|not|never|instead|then|also|off|on)\b/.test(key)) return null;
  const hits = env.devices.filter(d => label(d.name) === key);
  if (hits.length !== 1) return null;
  const { id, name } = hits[0];
  const exact = name.trim().toLowerCase();
  if (exact !== what && exact !== what.replace(/^(?:my|the) /, "")) return null;
  // lights_set trims and truncates IDs, and an empty ID would mean *all* lights.
  // IgnoredLights also accepts a name in the ID field, so reject that collision too.
  if (typeof id !== "string" || !id || id !== id.trim() || id.length > 100) return null;
  const target = id.toLowerCase();
  if (env.devices.some(d => d !== hits[0] && (d.id.trim().toLowerCase() === target || d.name.trim().toLowerCase() === target))) return null;
  return {
    kind: "lights", tool: "lights_set", args: { id, on },
    reply: (ok, r) => lightsReply(`${name.trim()} ${on ? "on" : "off"}`, ok, r),
  };
}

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
      if (env.voiceQuestions && /^(?:turn|switch) /.test(s) && /\blamp$/.test(what) && (word === "on" || word === "off"))
        return lampPlan(what, on, env);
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
    s.match(/^(?:(?:start|set|begin) (?:a |the )?)?count ?down (?:from |for )?(.+)$/) ??
    s.match(/^(?:start|set|begin) (?:a |an )?(.+?) count ?down$/);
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

// ── local voice questions ──

function clockPlan(s: string, env: QuickEnv): QuickPlan | null {
  const kind =
    /^(?:what time is it|(?:what(?:'s| is)|tell me) the (?:current |local )?time)$/.test(s) ? "time" :
    /^(?:what day(?: of the week)? is (?:it(?: today)?|today)|what(?:'s| is) the day today)$/.test(s) ? "day" :
    /^(?:(?:what(?:'s| is)|tell me) (?:today's date|the current date|the date(?: today)?)|what date is (?:it|today))$/.test(s) ? "date" : null;
  if (!kind) return null;
  const d = new Date(env.now ?? Date.now());
  const value = kind === "time" ? spokenClock(d) : d.toLocaleDateString("en-GB",
    kind === "day" ? { weekday: "long" } : { day: "numeric", month: "long", year: "numeric" });
  return { kind, tool: null, args: {}, reply: () => `It's ${value}.` };
}

// Recognisers may spell out small numbers. Read "twenty-one" as 21 before considering subtraction.
const SMALL = "zero one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen".split(" ");
const TENS = "twenty thirty forty fifty sixty seventy eighty ninety".split(" ");
const NUMBER_WORD = new RegExp(`\\b(?:${TENS.join("|")})(?:[ -](?:${SMALL.slice(1, 10).join("|")}))?\\b|\\b(?:${SMALL.join("|")})\\b`, "g");
function digits(word: string): string {
  const [first, second] = word.split(/[ -]/);
  const tens = TENS.indexOf(first);
  return String(tens < 0 ? SMALL.indexOf(first) : (tens + 2) * 10 + (second ? SMALL.indexOf(second) : 0));
}

const NUM = String.raw`-?(?:\d+(?:\.\d+)?|\.\d+)`;
const UNIT = "[a-z°²³/]+(?: [a-z°²³/]+){0,2}";
const CONVERSION = new RegExp(`^(${NUM}) ?(${UNIT}) (?:to|into|in) (${UNIT})$`);
const HOW_MANY = new RegExp(`^how many (${UNIT}) in (${NUM}) ?(${UNIT})$`);
const PERCENT = new RegExp(`^(${NUM})(?: percent| per cent| ?%) of (${NUM})$`);
const BINARY = new RegExp(`^(${NUM}) ?([+*/^-]) ?(${NUM})$`);

/** Only complete, unambiguous requests. The calculator tool produces the actual answer and tool chip. */
function mathPlan(s: string, env: QuickEnv): QuickPlan | null {
  const body = s.replace(/^(?:what(?:'s| is)|how much is|calculate|convert) /, "").replace(NUMBER_WORD, digits)
    .replace(/^(?:minus|negative) /, "-").replace(/−/g, "-");
  const conversion = body.startsWith("how many ") ? body.replace(/ are(?: there)? in /, " in ").replace(HOW_MANY, "$2 $3 to $1") : body;
  const units = conversion.match(CONVERSION);
  const percent = body.match(PERCENT);
  let expression: string;
  if (units) {
    // Unknown or incompatible units, currencies and trailing words belong to the model.
    try {
      convert(1, units[2], units[3]);
    } catch {
      return null;
    }
    expression = `${units[1]} ${units[2]} to ${units[3]}`;
  } else if (s.startsWith("convert ")) {
    return null;
  } else if (percent) {
    // The calculator's "% of" syntax needs a digit before the decimal point.
    expression = `${percent[1].replace(/(?<!\d)\./, "0.")}% of ${percent[2]}`;
  } else {
    const arithmetic = body.replace(/ plus /, "+").replace(/ minus /, "-")
      .replace(/ times | multiplied by |×|x/, "*").replace(/ divided by |÷/, "/");
    const op = arithmetic.match(BINARY);
    if (!op || (op[2] === "/" && Number(op[3]) === 0)) return null;
    // A bare date, fraction, range or phone fragment is not a calculation request.
    if (/^[-.\d]+\s*[-/]\s*[.\d]+$/.test(s)) return null;
    expression = `${op[1]} ${op[2]} ${op[3]}`;
  }
  if (!env.usable("calculate")) return null;
  return {
    kind: "calculate",
    tool: "calculate",
    args: { expression },
    reply: (ok, result) => {
      if (!ok) return problem(result);
      const answer = result.replace(/^.* = /, "");
      const unit = /^(-?[\d,.]+) (in|day|week)$/.exec(answer);
      if (!unit) return `${answer}.`;
      const plural = Math.abs(Number(unit[1].replaceAll(",", ""))) !== 1;
      const label = unit[2] === "in" ? (plural ? "inches" : "inch") : unit[2] + (plural ? "s" : "");
      return `${unit[1]} ${label}.`;
    },
  };
}

// Keep the vocabulary positive and small. A free-text slot would silently accept
// pronouns ("add that"), conditions, corrections and several items as a single item.
const GROCERIES = new Set((
  "apple apples banana bananas berries grapes lemon lemons orange oranges pear pears carrot carrots onion onions " +
  "potato potatoes tomato tomatoes spinach lettuce mushrooms bread butter milk cheese egg eggs yogurt yoghurt cream " +
  "coffee tea juice water oats cereal rice pasta flour sugar salt " +
  "pepper oil beans lentils chicken beef fish tofu nuts chocolate biscuits cookies soap tissues"
).split(" "));

/** The list tool defaults to To-do and can create a list or match by prefix.
 * Always supply an existing Shopping list. "My list" must be unambiguous. */
function addItem(text: string, env: QuickEnv): QuickPlan | null {
  if (!env.lists?.length || !env.usable("list")) return null;
  const match = /^add ([a-z]+) to (?:my|the) (?:(shopping|grocery) )?list[.!]?$/i.exec(text.trim());
  if (!match || !GROCERIES.has(match[1].toLowerCase()) || (!match[2] && env.lists.length !== 1)) return null;
  const names = env.lists.filter(name => listKey(name) === "shopping");
  if (names.length !== 1 || names[0].toLowerCase() !== "shopping") return null;
  return {
    kind: "list", tool: "list", args: { action: "add", list: names[0], items: [match[1]] },
    reply: (ok, r) => ok ? r.trim() : problem(r),
  };
}

/** The quick command `text` is, or null for the model. */
export function quickCommand(text: string, env: QuickEnv): QuickPlan | null {
  if (!text || text.length > 120 || /[\n\r]/.test(text)) return null;
  const s = strip(text, env.name);
  if (!s || s.split(" ").length > 16) return null;
  // Preserve the meaning of internal punctuation ("5! + 1", two questions) before stripping it as filler.
  if (env.voiceQuestions && !/[!?;]\s*\S|\d\s*!/.test(text)) {
    const answer = clockPlan(s, env) ?? mathPlan(s, env);
    if (answer) return answer;
  }
  // A question ("lights on?") is asked, not ordered: the model answers it.
  if (text.includes("?")) return null;
  if (env.voiceQuestions && env.lists?.length) {
    const item = addItem(text, env);
    if (item) return item;
  }
  return lightsPlan(s, env) ?? timerPlan(s, env) ?? reminderPlan(s, env, text) ?? alarmPlan(s, env);
}
