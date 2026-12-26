/**
 * Default policy when there is no matching task rule. Requests that look at or work in a browser or on the screen ("what's in my Chrome tabs", "click Save in
 * Excel", "use my computer to…") are answered by Claude Opus 5.5 at HIGH effort for that one turn, whatever model
 * the chat normally uses (Haiku on a voice turn included): the owner's choice, 2026-11-25. The agent loops those
 * turns start (browser_task, computer_task) think with Opus 5.5 at MEDIUM effort (`browserAgentModel()`).
 *
 * The conversation keeps its own model: the switch is for the turn only (chat.ts runTurn, like a held local model).
 * A miss costs only that a smaller model answers and still delegates to the Opus loop; a false hit costs some usage.
 */
import type { ProviderId } from "@jarvis/protocol";

export const AGENT_TURN = { provider: "claude" as ProviderId, model: "claude-opus-5-5", effort: "high" as const };

export { asksForScreenOrBrowser } from "@jarvis/protocol";
