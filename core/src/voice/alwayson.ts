/**
 * Always-on listening (1.14): while it's on, every utterance the VAD hears goes to speech recognition and, if it
 * looks meant for Argus, to the chat as if the wake word had been said. Switched on by holding the sphere, the
 * palette, the tray or by voice ("keep listening"); a runtime state of the voice service, off after a restart.
 *
 * This file holds the pure parts, so they can be tested without audio: the voice commands that switch the mode,
 * the "is this for Argus?" check, and the loudness check against a TV across the room.
 */
import { wantsResume } from "./corrections.ts";
import { isClosingWord, isRepeatRequest } from "./text.ts";

/** Lower-case words with letters, punctuation stripped (apostrophes kept). */
export function plainWords(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[’‘]/g, "'")
    .replace(/[^\p{L}\p{N}'\s-]+/gu, " ")
    .split(/[\s-]+/)
    .map((w) => w.replace(/^'+|'+$/g, ""))
    .filter((w) => /\p{L}/u.test(w));
}

/** Words a mode command may be wrapped in ("okay Argus, keep listening please"). */
const MODE_FILLER = new Set(["hey", "ok", "okay", "please", "now", "just", "sir", "thanks", "thank", "you", "can", "could", "would", "will", "so", "alright", "right"]);

const MODE_ON = [
  /^(?:keep|stay|start|carry on|go on) listening(?: to me)?(?: all the time| for a while| from now on)?$/,
  /^stay (?:on|awake|listening)$/,
  /^(?:always|continuous|constant) (?:listening|listen)(?: mode)?(?: on)?$/,
  /^listen (?:all the time|continuously|constantly|from now on)$/,
  /^(?:turn|switch|put) (?:on )?always on(?: listening| mode)?(?: on)?$/,
  /^(?:turn|switch) on (?:always|continuous) listening$/,
  /^(?:turn|switch) (?:always|continuous) listening on$/,
  /^(?:start|enter) (?:always on|continuous listening|always listening)(?: mode)?$/,
  /^always on(?: mode| listening)?(?: on)?$/,
  /^don't stop listening$/,
];
const MODE_OFF = [
  /^stop listening(?: to me)?(?: all the time| now| for now| for a while)?$/,
  /^(?:go|go back|you can go) to sleep$/,
  /^(?:sleep|sleep mode)$/,
  /^(?:turn|switch) off always on(?: listening| mode)?$/,
  /^(?:turn|switch) (?:always on|always listening|continuous listening)(?: mode)? off$/,
  /^(?:turn|switch) off (?:always|continuous) listening$/,
  /^(?:stop|end|exit|leave) (?:always on|always listening|continuous listening)(?: mode)?$/,
  /^you can stop listening$/,
  /^that's enough listening$/,
];

/**
 * "Keep listening" / "stay on" turns always-on listening on; "stop listening" / "go to sleep" turns it off. The
 * whole utterance has to be the command (give or take "please" and the name), so "stop listening to music" or
 * "keep listening for the doorbell" go to the model as usual.
 */
export function alwaysOnCommand(text: string, name = "Argus"): "on" | "off" | null {
  const nm = new Set(plainWords(name));
  nm.add("argus");
  nm.add("jarvis"); // its name before 1.20, still said out of habit
  const ws = plainWords(text.replace(/always-on/gi, "always on")).filter((w) => !nm.has(w));
  let a = 0;
  let b = ws.length;
  while (a < b && MODE_FILLER.has(ws[a]!)) a++;
  while (b > a && MODE_FILLER.has(ws[b - 1]!)) b--;
  const t = ws.slice(a, b).join(" ").replace(/\bthats\b/g, "that's").replace(/\bdont\b/g, "don't");
  if (!t) return null;
  if (MODE_ON.some((re) => re.test(t))) return "on";
  if (MODE_OFF.some((re) => re.test(t))) return "off";
  return null;
}

/** Sounds the recogniser writes down for breaths, coughs and murmurs, and words that mean nothing alone. */
const FILLER_WORDS = new Set(["um", "uh", "er", "erm", "uhm", "hmm", "hm", "mm", "mmm", "mhm", "huh", "ah", "oh", "ooh", "eh", "yeah", "yep", "yes", "no", "ok", "okay", "so", "well", "like", "the", "a", "and", "i", "you"]);

/** Lone words that only mean something when there's something to control (a reply under way, a reading, a question). */
const CONTROL_ONLY = /^(?:stop|cancel|never ?mind|pause|resume|continue|next|skip|back|go back|faster|slower|louder|quieter|yes|yeah|yep|yes please|no|nope|no thanks|sure|okay|ok|wait|hold on|enough|quiet|shush|stop it|stop that)$/;

/** What stops a reply under way (core ends the turn on these without asking the model). */
const STOP_WORDS = /^(?:stop|cancel|never ?mind|stop it|stop that)$/;

/** First words of a question ("what's", "can you", "is it"). */
const QUESTION_START = new Set([
  "what", "what's", "whats", "when", "when's", "where", "where's", "who", "who's", "whom", "whose", "why", "how", "how's", "which",
  "can", "could", "would", "will", "won't", "is", "isn't", "are", "aren't", "am", "do", "does", "doesn't", "did", "didn't", "should",
  "shall", "may", "might", "have", "has", "hasn't", "haven't", "any", "anything",
]);

/** First words of a request ("turn off…", "remind me…", "let's…"). */
const REQUEST_START = new Set([
  "turn", "switch", "set", "start", "stop", "pause", "resume", "play", "open", "close", "show", "tell", "give", "find", "search",
  "look", "check", "remind", "call", "text", "message", "email", "send", "reply", "add", "put", "make", "create", "write", "read",
  "book", "schedule", "cancel", "move", "delete", "remove", "clear", "save", "note", "remember", "forget", "list", "summarize",
  "summarise", "explain", "define", "translate", "convert", "calculate", "compare", "describe", "help", "get", "go", "take", "skip",
  "repeat", "say", "spell", "dim", "brighten", "lower", "raise", "increase", "decrease", "mute", "unmute", "wake", "run", "launch",
  "install", "update", "fix", "draft", "plan", "order", "buy", "track", "watch", "analyze", "analyse", "brief", "let's", "lets",
  "let", "keep", "try", "use", "change", "rename", "pick", "choose", "recommend", "suggest", "share", "copy", "print", "record",
  "navigate", "ask", "answer", "finish", "don't", "please",
]);

/** Words a request may start with before its verb ("okay so turn…", "and also remind me…"). */
const LEAD_IN = new Set(["okay", "ok", "alright", "right", "so", "and", "also", "then", "actually", "oh", "now", "quick", "quickly", "um", "uh", "hey", "well", "but"]);

/** A request said as a statement about the speaker ("I need…", "I'd like…", "I wonder…"), or a follow-on ("what about…"). */
const WANT =
  /^(?:i|we) (?:need|want|wanna|would like|wonder|was wondering|have to|forgot|can't remember|don't know|don't remember)\b|^(?:i'd|we'd) (?:like|love)\b|^(?:i'm|we're) (?:looking for|trying to|wondering|thinking about|going to need)\b|^(?:remind|show|tell|give|help|let) me\b|^(?:how|what) about\b/;

/** Things people ask an assistant about: a short utterance naming one is likely meant for Argus. */
const ASSISTANT_WORDS = new Set([
  "weather", "forecast", "temperature", "timer", "alarm", "alarms", "reminder", "reminders", "calendar", "schedule", "meeting",
  "meetings", "appointment", "email", "emails", "inbox", "news", "headlines", "briefing", "music", "song", "playlist", "volume",
  "stock", "stocks", "shopping", "groceries", "notes", "translate", "spell", "o'clock", "pc", "computer", "screen", "browser",
  "download", "battery", "phone", "texts", "traffic", "directions", "nearby",
]);

/** Words too common to show that two utterances share a topic. */
const STOP = new Set([
  "that", "this", "with", "from", "have", "what", "when", "where", "which", "there", "their", "they", "them", "then", "than", "about",
  "would", "could", "should", "your", "yours", "just", "like", "will", "been", "were", "it's", "that's", "there's", "here", "some",
  "into", "onto", "over", "also", "very", "really", "much", "more", "most", "only", "well", "know", "think", "going", "want", "need",
  "make", "made", "does", "doing", "done", "said", "says", "sure", "okay", "yeah", "right", "thing", "things", "something", "anything",
  "good", "great", "time", "today", "people", "because", "these", "those", "first", "after", "before", "still", "even", "back",
]);

export interface AlwaysOnContext {
  /** The assistant's name was heard in the utterance. */
  named: boolean;
  /** Something is waiting on a short answer or a control word: a reading ("next"), a spoken yes/no question. */
  allowLone: boolean;
  /** Generated speech remains after a recent interruption. */
  resumable?: boolean;
  /** A reply is under way (thinking or speaking): "stop", "cancel", "never mind" are taken. */
  replying?: boolean;
  /** Argus answered, or the user spoke to it, a few seconds ago: a conversation is going on. */
  recent: boolean;
  /** What was said to and by Argus in the last few minutes, for "continuing the topic". */
  topic: string[];
}

export interface AlwaysOnVerdict {
  take: boolean;
  /** Short reason, for the debug log. */
  why: string;
}

/**
 * Always-on listening: is this utterance, heard without the wake word, meant for Argus? No model is asked: it is
 * a few cheap shape checks, and it leans towards taking (a request wrongly dropped is worse than a reply to the TV).
 * Taken: the name; the mode commands; "say that again"; anything while a conversation is still going (a few
 * seconds after Argus spoke or was spoken to); a question; a request ("turn off…", "remind me…", "I need…"); a
 * short line naming something an assistant is asked about ("timer for ten minutes"); words shared with the last
 * exchange. Dropped: recogniser noise and fillers, a closing "thanks", a lone word with nothing waiting on one,
 * and other statements ("and that was the last time I saw him").
 */
export function alwaysOnVerdict(text: string, ctx: AlwaysOnContext): AlwaysOnVerdict {
  const words = plainWords(text);
  if (!words.length) return { take: false, why: "empty" };
  const joined = words.join(" ");
  if (ctx.resumable && wantsResume(text)) return { take: true, why: "resume" };
  if (ctx.allowLone && CONTROL_ONLY.test(joined)) return { take: true, why: "control" };
  if (ctx.replying && STOP_WORDS.test(joined)) return { take: true, why: "stop" };
  if (words.every((w) => FILLER_WORDS.has(w))) return { take: false, why: "filler" };
  // The recogniser's noise: the same word over and over ("the the the the").
  if (words.length >= 4 && new Set(words).size / words.length < 0.34) return { take: false, why: "garbled" };
  if (ctx.named) return { take: true, why: "name" };
  if (alwaysOnCommand(text)) return { take: true, why: "mode" };
  if (isRepeatRequest(text)) return { take: true, why: "repeat" };
  if (CONTROL_ONLY.test(joined)) return { take: false, why: "control word, nothing to control" };
  if (isClosingWord(text)) return { take: false, why: "closing" };
  if (words.length < 2) return { take: false, why: "one word" };
  if (ctx.recent) return { take: true, why: "conversation" };
  let i = 0;
  while (i < words.length - 1 && LEAD_IN.has(words[i]!)) i++;
  const first = words[i]!;
  const rest = words.slice(i).join(" ");
  if (/\?["'”’)]*\s*$/.test(text.trim()) || QUESTION_START.has(first)) return { take: true, why: "question" };
  if (REQUEST_START.has(first) || WANT.test(rest)) return { take: true, why: "request" };
  if (words.length <= 8 && words.some((w) => ASSISTANT_WORDS.has(w))) return { take: true, why: "assistant topic" };
  const topic = new Set(ctx.topic.flatMap((t) => plainWords(t)).filter((w) => w.length >= 4 && !STOP.has(w)));
  if (topic.size && words.some((w) => w.length >= 4 && !STOP.has(w) && topic.has(w))) return { take: true, why: "same topic" };
  return { take: false, why: "statement" };
}

// ───────────────────────────── loudness ─────────────────────────────

/** Always dropped below this (dBFS of the loud part of an utterance): too faint to be someone at the mic. Kept low,
 *  since a mic with little gain puts even a near voice around -45 dBFS. */
export const QUIET_FLOOR_DB = -62;
/**
 * Speech this much quieter than the user's usual level (once it's known) is taken to be a TV or a voice across the
 * room. Wide on purpose: the user may talk from across the room too (about 18 dB down from half a metre at 4 m).
 */
export const QUIET_MARGIN_DB = 22;
/** How many of the user's own utterances (wake word, push-to-talk, taken ones) set "the usual level". */
export const LEVEL_HISTORY = 20;
const LEVELS_NEEDED = 5;

/** The loud part of an utterance: the 90th percentile of 30 ms frame levels, in dBFS (16 kHz float samples). */
export function speechLevelDb(samples: Float32Array, rate = 16000): number {
  const frame = Math.max(1, Math.round(rate * 0.03));
  const levels: number[] = [];
  for (let i = 0; i + frame <= samples.length; i += frame) {
    let s = 0;
    for (let k = i; k < i + frame; k++) s += samples[k]! * samples[k]!;
    levels.push(10 * Math.log10(s / frame + 1e-12));
  }
  if (!levels.length) return -120;
  levels.sort((a, b) => a - b);
  return levels[Math.min(levels.length - 1, Math.floor(levels.length * 0.9))]!;
}

/** Too quiet to be someone talking to Argus: under the floor, or far under the user's usual level. */
export function tooQuiet(levelDb: number, usual: number[]): boolean {
  if (levelDb < QUIET_FLOOR_DB) return true;
  if (usual.length < LEVELS_NEEDED) return false;
  const sorted = [...usual].sort((a, b) => a - b);
  const median = sorted[Math.floor(sorted.length / 2)]!;
  return levelDb < median - QUIET_MARGIN_DB;
}
