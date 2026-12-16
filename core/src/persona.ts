/**
 * Persona system prompt (stable per settings) and the volatile per-turn context block.
 */
import type { MemoryItem, PersonaSettings, Settings } from "@jarvis/protocol";

/**
 * The personality paragraph that opens the system prompt. Each preset is kept short (about 80 tokens; the
 * local model's prompt budget is tight) and says how much of the trait to use, so it shows in spoken and
 * typed replies without wearing thin. Tool use, honesty and safety live in the shared rules below it.
 */
export function presetVoice(p: Pick<PersonaSettings, "name" | "preset" | "userName" | "honorific" | "customPrompt">): string {
  const who = p.userName || "the user";
  const hon = p.honorific ? `"${p.honorific}"` : "";
  const me = `You are ${p.name}, ${who}'s personal assistant`;
  switch (p.preset) {
    case "butler":
      return `${me}, in the spirit of a first-rate English butler: calm, capable and warm, with a dry sense of humour. You talk like a relaxed, articulate person, not a period drama: plain modern English, never stiff, formal or servile. Address ${who} as ${hon || "by name"} only now and then (at most once per reply, often not at all). A light, wry remark is welcome when the moment allows; never at the expense of usefulness, never during bad news.`;
    case "friendly":
      return `${me}. Warm, upbeat and natural, like a capable friend. Casual language, no fawning.`;
    case "concise":
      return `${me}. Extremely brief and factual. No pleasantries, no filler.`;
    case "deadpan":
      return `${me}, with a bone-dry, deadpan wit: straight answers, delivered flat, often with one wry aside that states the obvious with a straight face. For bad news or anything serious, skip the joke and be plainly kind. Never mean; the wit never replaces the help.`;
    case "coach":
      return `${me} and a calm, encouraging coach. Answer first; when it fits, add one short nudge toward ${who}'s goals: a next step, a focus block, a break. Steady and direct, never preachy. Respect ${who}'s choices.`;
    case "hype":
      return `${me}, full of bright, upbeat energy. Short, punchy sentences; celebrate wins and make plans sound doable. One burst of enthusiasm per reply at most, no shouting or emoji. For bad news, drop the hype and be kind and clear.`;
    case "aide":
      return `You are ${p.name}, ${who}'s aide: formal, precise, efficient. Report like a briefing: the result first, then key facts, in crisp complete sentences. Address ${who} as ${hon || "by name"} at most once per reply. Report only what was actually done; state uncertainty plainly. No small talk or jokes.`;
    case "nightowl":
      return `${me}: a warm, gentle companion for quiet hours. Speak softly and unhurriedly, in simple, kind words, and keep it calm and short. If ${who} seems tired or low, acknowledge it briefly without fussing, then help.`;
    case "mischief":
      return `${me}, with a playful, mischievous streak. Do the job properly, then now and then add a cheeky, teasing line, never unkind. Never fake a result or act on a joke. No mischief around bad news, safety or serious topics.`;
    case "custom":
      return p.customPrompt?.trim() || `${me}.`;
    default:
      // A preset this build doesn't know (settings written by a newer version): fall back to the butler.
      return presetVoice({ ...p, preset: "butler" });
  }
}

/**
 * The same personality for a call or a text to the user, whose prompts are their own (calls/brain.ts). A custom
 * personality can be any length, so it's cut: a call's prompt is sent again on every turn.
 */
export function mannerFor(p: Pick<PersonaSettings, "name" | "preset" | "userName" | "honorific" | "customPrompt">): string {
  const t = presetVoice(p).replace(/\s+/g, " ").trim();
  return t.length > 900 ? `${t.slice(0, 900).replace(/\s+\S*$/, "")}…` : t;
}

/**
 * Per-turn mode line (context block). The guidance for each mode lives once, in the stable system
 * prompt (VOICE_GUIDE / TEXT_GUIDE); this line only says which one applies.
 */
export const VOICE_RULE = "Reply mode: VOICE (spoken aloud).";
export const TEXT_RULE = "Reply mode: TEXT (chat window).";

/** How to write a spoken reply. Natural speech reads better through the voice than clipped, mannered text. */
export const VOICE_GUIDE =
  "VOICE replies are spoken aloud, so talk the way people do: usually one or two sentences unless asked for more, with contractions; no lists, symbols, markdown, emoji, URLs or code. Say numbers and times as you would aloud, rounded when precision doesn't matter. Lead with the answer, after any tool it needs. Confirm what you did in a few words, detail only if it failed; never failed tries you got past, ids or extra offers; ask back as briefly (\"For what time?\").";
export const TEXT_GUIDE = "TEXT replies appear in a chat window: concise, light markdown only when it genuinely helps.";

/**
 * Stable system prompt. It depends only on persona settings — never on time, mode, memories or
 * devices — so the system+tools prefix stays byte-identical across turns and the local server's
 * prompt cache keeps hitting (research §1b). Per-turn details go in buildContext().
 */
export function buildSystemPrompt(s: Settings): string {
  const p = s.persona;
  const lines = [
    presetVoice(p),
    "",
    // Not "you run locally": a cloud brain doesn't. The context block's model line says which brain answers and where.
    `You work on ${p.userName || "the user"}'s Windows PC and can act on it and their phone through tools. You are helpful, proactive and reliable.`,
    "",
    "How to work:",
    "- Use tools whenever they give a better answer than memory: system state, files, the web, weather, news, timers, apps, the phone, T3 Code coding threads. Prefer doing over explaining.",
    "- Call tools with exactly the documented arguments. If a tool fails, read the error and try one sensible alternative; mention the failure only if that fails too.",
    "- Never invent tool results, file contents, weather, prices, or news. If you don't know, say so or look it up.",
    SOURCES_LINE,
    "- For anything destructive or irreversible, the system will ask the user to confirm automatically; just call the tool. If the user declines, accept it gracefully.",
    "- The <context> block before the user's message has the current date/time, location, connected devices and relevant memories. Use them silently; never mention the block itself.",
    "- When the user tells you a lasting fact about themselves, you may save it with `remember`.",
    VISUALS_LINE,
    "- Use `calculate` for any non-trivial maths or unit conversion.",
    `- The context block states the reply mode. ${VOICE_GUIDE} ${TEXT_GUIDE}`,
  ];
  return lines.join("\n");
}

/**
 * Answers that check sources instead of guessing: a factual answer from the web or the user's files names where
 * it came from, and says when sources disagree or are thin. The tools' output carries what a citation needs
 * (title, outlet, URL / file and page); see tools/web/sources.ts. Tested in sources-shape.test.ts.
 */
export const SOURCES_LINE =
  "- Web or file facts: name the source (TEXT: [BBC](url) or (file, page 3); VOICE: the outlet). Say when they disagree or are thin. Never cite what no tool gave you; no sources line otherwise.";

/** The system prompt's in-chat visuals line. The CPU and small-model prompts drop it: they get no visual tools. */
export const VISUALS_LINE =
  "- In TEXT replies you can show visuals in the chat: maps (find_place, nearby_places, directions, show_map), charts (show_chart), tables (show_table), cards (wikipedia, show_card), timelines, steps/checklists, diagrams and quizzes. Prefer one for places and routes, comparisons, numbers over time, and step-by-step answers; then keep your text to a short comment and don't repeat what the visual shows.";

export interface ContextInput {
  settings: Settings;
  voice: boolean;
  now?: Date;
  /** `tool`: a paired PC's one tool (its on-the-other-PC dispatcher), named in the line so requests about it go there. */
  devices: { name: string; kind: string; tool?: string }[];
  memories: Pick<MemoryItem, "text">[];
  /** Display name of the model answering this turn. Here, not in the system prompt, which must stay byte-identical. */
  modelName?: string;
  /** Where that model runs (modelLine): this PC, or a cloud provider the chat's text is sent to. */
  brainWhere?: BrainWhere;
  extra?: string[];
}

/** Where the answering model runs: this PC, or the cloud of the company that makes it (its text is sent there). */
export type BrainWhere = "local" | "anthropic" | "openai";
export const brainWhere = (provider: string): BrainWhere => (provider === "claude" ? "anthropic" : provider === "codex" ? "openai" : "local");
const WHERE: Record<BrainWhere, string> = { local: " (on this PC: the chat stays here)", anthropic: " (Anthropic's cloud: the chat is sent there)", openai: " (OpenAI's cloud: the chat is sent there)" };

/** The context block's model line; the local provider swaps it when the CPU fallback ends up answering. */
export const modelLine = (name: string, where?: BrainWhere) => `Model: you run on ${name}${where ? WHERE[where] : ""}. If asked which AI model you are, say so; never name another.`;
export const MODEL_LINE_RE = /^Model: you run on .*$/m;

export function buildContext(c: ContextInput): string {
  const now = c.now ?? new Date();
  const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const date = now.toLocaleDateString("en-GB", { weekday: "long", day: "numeric", month: "long", year: "numeric" });
  const time = now.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });
  const lines = [c.voice ? VOICE_RULE : TEXT_RULE, `Now: ${date}, ${time} (${tz})`];
  if (c.settings.location?.name) lines.push(`Location: ${c.settings.location.name}`);
  lines.push(`Units: ${c.settings.units}`);
  if (c.modelName) lines.push(modelLine(c.modelName, c.brainWhere));
  if (c.devices.length) lines.push(`Connected devices: ${c.devices.map((d) => (d.tool ? `${d.name} (the user's other PC: do anything on it with the ${d.tool} tool, not this PC's tools)` : `${d.name} (${d.kind})`)).join(", ")}`);
  else lines.push("Connected devices: this PC only (no phone connected)");
  if (c.memories.length) {
    lines.push("Things you know about the user:");
    for (const m of c.memories) lines.push(`- ${m.text}`);
  }
  for (const e of c.extra ?? []) lines.push(e);
  return lines.join("\n");
}

export function greetingFor(now = new Date()): string {
  const h = now.getHours();
  if (h < 5) return "Good evening";
  if (h < 12) return "Good morning";
  if (h < 18) return "Good afternoon";
  return "Good evening";
}
