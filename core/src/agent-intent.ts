/**
 * Requests that look at or work in a browser or on the screen ("what's in my Chrome tabs", "click Save in
 * Excel", "use my computer to…") are answered by Claude Opus 5.5 at HIGH effort for that one turn, whatever model
 * the chat normally uses (Haiku on a voice turn included): the owner's choice, 2026-11-25. The agent loops those
 * turns start (browser_task, computer_task) think with Opus 5.5 at MEDIUM effort (`browserAgentModel()`).
 *
 * The conversation keeps its own model: the switch is for the turn only (chat.ts runTurn, like a held local model).
 * A miss costs only that a smaller model answers and still delegates to the Opus loop; a false hit costs some usage.
 */
import type { ProviderId } from "@jarvis/protocol";

export const AGENT_TURN = { provider: "claude" as ProviderId, model: "claude-opus-5-5", effort: "high" as const };

const BROWSER = /\b(chrome|(?:the )?page (?:i'm|i am) (?:on|reading|looking at)|fill (?:this|it) (?:in|out)|fill (?:out|in) (?:this|the|that) form|browser|web ?browser|tabs?|web ?page|this (?:page|site|website|article|tab|video|listing|product)|that (?:page|site|website|tab)|websites?|bookmarks?|log ?in ?to|sign ?in ?to|(?:log|sign) me (?:in|on)(?:to)?|proton pass)\b/i;
const SCREEN = /\b(my (?:screen|desktop|monitors?|computer|pc|laptop)|on (?:the |my )?screen|screenshot|this window|that window|the window|click|double[- ]click|right[- ]click|scroll|drag|type (?:it|this|that|in|into)|press (?:the |enter|tab|escape)|use (?:my|the) (?:computer|pc|mouse|keyboard|screen)|drive my (?:pc|computer)|on my (?:pc|computer) for me|(?:rename|move|sort|organi[sz]e) (?:these|those|the|my) files in|take (?:over|control)|computer use)\b/i;
const APPS = /\b(?:in|into|on|open|using|with) (?:notepad|excel|word|control panel|powerpoint|outlook|explorer|file explorer|settings|steam|discord|spotify|photoshop|vs ?code|visual studio|teams|slack|obs|paint)\b/i;
/** "remind me to open the browser tab" / "what's a browser" are still requests; but plain talk about tabs of a guitar
 *  song or a "screen door" is rare enough. These phrases are never screen or browser work. */
const NOT = /\b((?:guitar|bass|drum|ukulele) tabs?|tabs? (?:of|for) (?:a |the )?(?:song|guitar|bass)|screen ?time|screen door|sunscreen|screenplay|bar tab)\b/i;

export function asksForScreenOrBrowser(text: string): boolean {
  const t = text.trim();
  if (!t || t.length > 4000) return false;
  if (NOT.test(t)) return false;
  return BROWSER.test(t) || SCREEN.test(t) || APPS.test(t);
}
