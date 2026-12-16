/**
 * When to interrupt: focus states and the interruption budget, on top of the fixed policy (notices/policy.ts).
 *
 * The policy's decision is the floor: an urgent notice it delivers is still delivered (a focus state only stops it
 * being spoken), and nothing it drops comes back. The judgement's score then:
 *  - holds a non-urgent notice while the user is focused (a call, a meeting, typing fast in an editor) or when this
 *    hour's interruption budget is used up;
 *  - keeps a low one (importance 1) for later (the briefing, "anything I missed?") instead of interrupting;
 *  - lets a very important and urgent one (importance 5, urgency ≥ 4) break through a hold, shown but not spoken;
 *  - sends one that matters (importance ≥ 3) to the phone while the user is away, unless it came from the phone.
 * Pure functions; the engine feeds them the facts.
 */
import type { Decision, Facts, Notice } from "../notices/policy.ts";
import type { Score } from "./judge.ts";

export interface FocusInputs {
  /** Argus is on a phone call for the user. */
  inCall?: boolean;
  /** A meeting on the calendar now (its title). */
  meeting?: string | null;
  /** Typing fast in an editor (the editor's name). */
  typing?: string | null;
}

/** Why the user shouldn't be interrupted by something that can wait (beyond the policy's own reasons), or null. */
export function focusReason(f: FocusInputs): string | null {
  if (f.inCall) return "on a call";
  if (f.meeting) return `in a meeting (${f.meeting})`;
  if (f.typing) return `typing in ${f.typing}`;
  return null;
}

/** Editors, by their process name (lowercase, no .exe) → what to call them. */
const EDITORS: Record<string, string> = {
  code: "VS Code",
  "code - insiders": "VS Code",
  cursor: "Cursor",
  windsurf: "Windsurf",
  zed: "Zed",
  devenv: "Visual Studio",
  idea64: "IntelliJ",
  pycharm64: "PyCharm",
  webstorm64: "WebStorm",
  rider64: "Rider",
  clion64: "CLion",
  goland64: "GoLand",
  studio64: "Android Studio",
  sublime_text: "Sublime Text",
  "notepad++": "Notepad++",
  notepad: "Notepad",
  winword: "Word",
  obsidian: "Obsidian",
  notion: "Notion",
  gvim: "Vim",
  "nvim-qt": "Neovim",
  t3: "T3 Code",
  "t3 code": "T3 Code",
};

/** "Code.exe" → "VS Code"; null for anything that isn't an editor. */
export function editorName(app: string | null | undefined): string | null {
  if (!app) return null;
  const k = app.toLowerCase().replace(/\.exe$/, "").trim();
  return EDITORS[k] ?? null;
}

/** Last input under this long ago on two reports in a row (~20 s apart) = typing steadily. */
export const TYPING_IDLE_MS = 3000;

/** Sources whose notices came from the phone: never sent back to it. */
const FROM_PHONE = new Set(["digest", "delivery", "place"]);

export interface Budget {
  /** Non-urgent interruptions allowed per hour. */
  perHour: number;
  /** When the recent non-urgent ones were given. */
  given: number[];
}

export function budgetLeft(b: Budget, now: number): number {
  return Math.max(0, b.perHour - b.given.filter((t) => now - t < 3600_000).length);
}

export type JudgedDecision = Decision & { later?: boolean };

/** Importance 5 and urgency 4+: may break through a hold (visually). */
export const breaksThrough = (s: Score) => s.importance >= 5 && s.urgency >= 4;

export function judgeDecide(n: Notice, s: Score, f: Facts, focus: string | null, budget: Budget, base: Decision): JudgedDecision {
  if (base.act === "drop") return base;
  if (n.urgent) {
    // The floor: still given; a call or a meeting only keeps it from being spoken.
    if (base.act === "deliver" && base.speak && focus) return { ...base, speak: false, why: `${base.why}; not spoken: you're ${focus}` };
    return base;
  }
  const strong = breaksThrough(s);
  if (s.importance <= 1 && !strong) return { act: "hold", why: "it can wait: kept for your briefing", later: true };
  const left = budgetLeft(budget, f.now) > 0;
  const mayPhone = !FROM_PHONE.has(n.source);
  if (base.act === "hold") {
    if (strong && !f.quiet) {
      if (f.atPc) return { act: "deliver", to: f.busy && f.phoneOnline && mayPhone ? "both" : "pc", speak: false, silent: false, why: `important enough to interrupt: ${s.why}` };
      if (f.phoneOnline && mayPhone) return { act: "deliver", to: "phone", speak: false, silent: f.phoneDnd, why: `important enough to send to your phone: ${s.why}` };
    }
    // Away, and it matters: the phone gets it (not phone items, not under DND or quiet hours).
    if (!f.atPc && f.phoneOnline && !f.phoneDnd && !f.quiet && mayPhone && s.importance >= 3 && left)
      return { act: "deliver", to: "phone", speak: false, silent: false, why: "you're away from the PC: sent to your phone" };
    return base;
  }
  // The policy would give it now: a focus state or the budget may still hold it.
  if (focus && !strong) return { act: "hold", why: `you're ${focus}` };
  if (!left && !strong) return { act: "hold", why: "enough interruptions this hour: the rest come together" };
  if (base.speak && (s.importance <= 2 || focus)) return { ...base, speak: false, why: `${base.why} (shown, not spoken)` };
  return base;
}
