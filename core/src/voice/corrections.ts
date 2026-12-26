/** A short, explicit correction can stand on its own even when the previous model call was
 * aborted before it acquired a session. Only expand well-defined read-only questions. Never
 * reconstruct an action, a recipient, a reminder, or a tool argument from a previous turn. */
const day = "(?:today|tomorrow|yesterday|(?:this |next )?(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday|weekend|week))";
const dates = new RegExp("\\b" + day + "\\b", "gi");
const changedDay = new RegExp("^(?:(?:actually|no|sorry|wait)[, ]+)?(?:please )?(?:show me|switch to|what about|how about|for) (?:the )?" + day + "(?: instead)?[.!?]?$", "i");

/** A complete, short date change after a verified interruption. Any extra
 * instruction or object keeps the normal end-of-turn checks. */
export function dateChange(text: string): boolean {
  return changedDay.test(text);
}
const correction = new RegExp("^(?:(?:actually|no|sorry|wait)[, ]+)?(?:(?:make that|make it|i meant?|what about|how about|show me|for) )?(" + day + ")(?: instead)?[.!?]?$", "i");
const inquiry = /^(?:what(?:[’']s| is| was| will be) (?:the )?(?:weather|forecast|temperature|on my calendar|on my schedule)|(?:show me |tell me )?(?:the (?:weather|forecast|temperature)|my (?:calendar|schedule|meetings))|(?:will it|is it going to) (?:rain|snow))\b/i;

export function correctionBase(prior: string | undefined): string | undefined {
  if (!prior || prior.length > 140 || !inquiry.test(prior) || !/^[\p{L}’' ,?-]+[.!?]?$/u.test(prior)) return;
  // Decline multi-part requests, quoted instructions and ambiguous date ranges.
  if (prior.match(dates)?.length !== 1) return;
  const stem = prior.replace(dates, "").replace(inquiry, "").trim().replace(/\s+([?.!])$/, "$1");
  if (!/^(?:for|on|like(?: on| for)?)?[?.!]?$/i.test(stem)) return;
  return prior;
}

export function reviseQuestion(prior: string | undefined, text: string): string {
  const match = correction.exec(text);
  return match ? correctionBase(prior)?.replace(dates, match[1]) ?? text : text;
}

export function wantsResume(text: string): boolean {
  return /^(?:please )?(?:carry on|continue(?: the (?:answer|reply))?|go on|keep going|resume(?: the (?:answer|reply))?|pick up where you left off)(?:,? please)?[.!?]?$/i.test(text);
}
