/**
 * Turns from a phone that is still locked (chat.send `locked: true`, 1.18).
 *
 * The phone's Assist sheet can show over the lock screen, and the phone lets only a few everyday asks through while
 * it's locked (android/.../assist/LockedAsk.kt). That list is only the first filter: with "Treat my phone like this
 * PC" (`trustPhone`) a phone's turn is the PC's own, so words that slipped past the phone's list would reach a model
 * that may run tools without asking. Core enforces the rule itself:
 *
 *  - The quick commands (quick.ts) run as before: their tools are all in LOCKED_TOOLS.
 *  - A model turn sees only LOCKED_TOOLS, no built-in web tools, no memories, no notes from notices, and only the
 *    chat's last few minutes (never the model's saved session). Every call is checked again in the runner
 *    (`lockedRefusal`), so a tool the model wasn't offered, a dispatcher's inner tool or a tool inside a tool is
 *    refused just the same.
 *  - Only calls whose risk (after the tool's own `check`) is "safe" run: nothing that asks first, whatever the
 *    autonomy mode, the model or `trustPhone` says.
 *  - Parking: saving the spot only, never finding it.
 *  - Reminders: a time only (no call_after, no place, no "when I open…"); list_timers and cancel_timer see only
 *    what this chat set (ToolContext.locked, timers.ts), not the owner's other reminders.
 */

/** What the model is told when a call is refused; it should say just the quoted words. */
export const LOCKED_REFUSAL = 'Not while the phone is locked. Tell the user: "Unlock your phone for that." Nothing else, and don\'t try another tool for it.';

/** The tools a locked phone's turn may use. Everything else is refused. */
export const LOCKED_TOOLS: ReadonlySet<string> = new Set([
  "lights_list",
  "lights_set",
  "lights_preset",
  "set_timer",
  "set_reminder",
  "list_timers",
  "cancel_timer",
  "phone_set_alarm",
  "phone_set_timer",
  "weather",
  // Saving where they parked only (finding the car says where it is: locked.ts lockedRefusal).
  "parking",
]);

/** Arguments that make an allowed tool do more than a locked phone may ask for. */
const REFUSED_ARGS: Readonly<Record<string, readonly string[]>> = {
  // call_after phones the owner's number; a place or a moment reads where home is / what the PC is doing.
  set_reminder: ["call_after", "where", "on", "trigger", "name"],
};

/** Ruled on before the tool's own check: the reason it's refused, or null when it may go on to that check. */
export function lockedRefusal(name: string, args: unknown): string | null {
  if (!LOCKED_TOOLS.has(name)) return LOCKED_REFUSAL;
  if (name === "parking" && (args as { action?: unknown } | null)?.action !== "save") return LOCKED_REFUSAL;
  const refused = REFUSED_ARGS[name];
  if (refused && args && typeof args === "object") {
    const a = args as Record<string, unknown>;
    for (const k of refused) {
      const v = a[k];
      if (v === undefined || v === null || v === "" || (k === "call_after" && v === 0)) continue;
      return LOCKED_REFUSAL;
    }
  }
  return null;
}

/** How far back a locked turn sees its chat (the sheet over the lock screen starts a fresh one). */
export const LOCKED_HISTORY_MS = 15 * 60_000;
/** At most this many earlier messages. */
export const LOCKED_HISTORY_MAX = 8;

/** The model's context line on a locked turn. */
export const LOCKED_NOTE =
  'The user\'s phone is locked, so this turn may only switch the lights, set timers, phone alarms and timed reminders, save where they parked, and give the time, date or weather. For anything else say only: "Unlock your phone for that."';
