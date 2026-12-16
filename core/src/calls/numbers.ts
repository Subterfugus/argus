/**
 * Which numbers Argus may dial for a call it holds itself, and whether the user really named who to call.
 *
 * Conservative on purpose. A call Argus talks on is only ever to a normal personal or business line:
 *   • never emergency or crisis numbers (911, 112, 999, 988 …), N11 service codes, short codes, USSD/MMI
 *     codes (*#06#), numbers with pauses or extensions, or premium-rate lines (1-900, 976 exchanges, and
 *     well-known international premium ranges);
 *   • North American numbers (10 digits, or 11 starting with 1) are accepted as typed; any other country needs
 *     the full +country form, and only when it came from the user's contacts.
 */

export type NumberCheck =
  | { ok: true; /** Digits to dial, "+" kept for international numbers. */ dial: string; /** Pretty form for cards and speech. */ display: string; international: boolean }
  | { ok: false; reason: string };

/** Emergency and crisis numbers around the world (checked on the bare digits, before length rules). */
const EMERGENCY = new Set([
  "911", "112", "999", "000", "110", "119", "118", "113", "100", "101", "102", "103", "108", "120", "122", "190", "192", "193", "197", "199",
  "15", "17", "18", "061", "062", "080", "081", "995", "997", "998", "988", "933", "106", "111", "116117", "116000", "116111", "116123",
]);

/** International premium / special-rate prefixes (after the country code), by country code. Not exhaustive:
 *  international numbers are also limited to saved contacts. */
const INTL_PREMIUM: Record<string, string[]> = {
  "44": ["9", "87", "84", "70", "118"], // UK
  "49": ["900", "137", "138", "118"], // Germany
  "33": ["89", "81", "82", "36", "118"], // France
  "61": ["19"], // Australia
  "34": ["803", "806", "807", "905", "118"], // Spain
  "39": ["899", "892", "895", "12"], // Italy
  "31": ["900", "906", "909", "18"], // Netherlands
  "353": ["15"], // Ireland
  "64": ["900"], // New Zealand
};

/** NANP area codes that are not ordinary lines (premium, test, carrier-specific). */
const NANP_BLOCKED_NPA = new Set(["900", "976", "950", "958", "959", "555", "700", "500", "533", "544", "566", "577", "588", "521", "522", "523", "524", "525", "526", "527", "528", "529", "456"]);

export function checkDialable(raw: string, opts: { fromContacts: boolean } = { fromContacts: false }): NumberCheck {
  const s = String(raw ?? "").trim();
  if (!s) return { ok: false, reason: "There's no number to call." };
  if (/[*#]/.test(s)) return { ok: false, reason: "That looks like a phone code (it has * or #), not a phone number. I won't dial codes." };
  if (/[,;wWpP]|ext|x\s*\d/i.test(s.replace(/^\+/, ""))) return { ok: false, reason: "That number has a pause or an extension. I can only call plain numbers." };
  if (/[^\d+\s().\- ]/.test(s)) return { ok: false, reason: "That doesn't look like a phone number." };
  const plus = s.startsWith("+") || s.startsWith("00");
  let digits = s.replace(/\D/g, "");
  if (s.startsWith("00")) digits = digits.slice(2);
  if (EMERGENCY.has(digits) || EMERGENCY.has(digits.replace(/^1/, ""))) return { ok: false, reason: "That's an emergency or crisis number. Argus never calls those itself — please dial it yourself." };
  if (digits.length < 7) return { ok: false, reason: "That's a short code or service number. Argus only calls full phone numbers." };

  // North America: +1 NPA NXX XXXX, 1 NPA NXX XXXX or NPA NXX XXXX.
  const nanp = plus ? (digits.length === 11 && digits.startsWith("1") ? digits.slice(1) : null) : digits.length === 10 ? digits : digits.length === 11 && digits.startsWith("1") ? digits.slice(1) : null;
  if (nanp) {
    const npa = nanp.slice(0, 3);
    const nxx = nanp.slice(3, 6);
    if (!/^[2-9]/.test(npa) || !/^[2-9]/.test(nxx)) return { ok: false, reason: "That isn't a valid North American number." };
    if (/^[2-9]11$/.test(npa) || /^[2-9]11$/.test(nxx)) return { ok: false, reason: "That's a service code (like 411 or 911). Argus won't call it." };
    if (NANP_BLOCKED_NPA.has(npa)) return { ok: false, reason: `Numbers starting ${npa} are premium-rate or special numbers. Argus won't call them.` };
    if (nxx === "976") return { ok: false, reason: "976 numbers can be premium-rate. Argus won't call them." };
    if (nxx === "555" && /^01\d\d$/.test(nanp.slice(6))) return { ok: false, reason: "That's a fictional 555 number." };
    return { ok: true, dial: `+1${nanp}`, display: `(${npa}) ${nxx}-${nanp.slice(6)}`, international: false };
  }
  if (!plus) return { ok: false, reason: "I can't tell which country that number is in. Use the full number with its + country code." };
  if (digits.length < 8 || digits.length > 15) return { ok: false, reason: "That international number has the wrong length." };
  if (!opts.fromContacts) return { ok: false, reason: "For safety, Argus only calls international numbers that are saved in your contacts." };
  for (const [cc, prefixes] of Object.entries(INTL_PREMIUM)) {
    if (!digits.startsWith(cc)) continue;
    const rest = digits.slice(cc.length).replace(/^0/, "");
    if (prefixes.some((p) => rest.startsWith(p))) return { ok: false, reason: "That looks like a premium-rate or special-rate number. Argus won't call it." };
  }
  return { ok: true, dial: `+${digits}`, display: `+${digits}`, international: true };
}

/** Family words that mean the same person ("mom" ≈ "mother" ≈ "mum"). */
const RELATIONS: string[][] = [
  ["mom", "mother", "mum", "mommy", "mama", "ma", "momma"],
  ["dad", "father", "daddy", "papa", "pop", "pops"],
  ["grandma", "grandmother", "granny", "nana", "gran", "grammy"],
  ["grandpa", "grandfather", "granddad", "grandad", "gramps", "pop-pop"],
  ["wife", "spouse", "hubby", "husband", "partner"],
  ["sister", "sis"],
  ["brother", "bro"],
  ["son"],
  ["daughter"],
];

const norm = (t: string) => t.toLowerCase().normalize("NFKD").replace(/[̀-ͯ]/g, "").replace(/[^a-z0-9+ ]+/g, " ").replace(/\s+/g, " ").trim();

/**
 * Did the user's own message name this person or number? The model may only call who the user asked for —
 * not someone it inferred from memory or an earlier chat. Numbers match on their last 7+ digits; names match
 * when every word of the name (or a family-word synonym) appears in the request.
 */
export function namedInRequest(request: string, who: string): boolean {
  const req = norm(request);
  const w = norm(who);
  if (!req || !w) return false;
  const whoDigits = who.replace(/\D/g, "");
  if (whoDigits.length >= 7) {
    const reqDigits = request.replace(/[^\d]/g, "");
    return reqDigits.includes(whoDigits.slice(-7)) || reqDigits.includes(whoDigits);
  }
  const words = new Set(req.split(" "));
  const reqText = ` ${req} `;
  const parts = w.split(" ").filter((p) => p && !["my", "the", "a", "an", "to"].includes(p));
  if (!parts.length) return false;
  return parts.every((p) => {
    if (words.has(p) || words.has(`${p}s`) || reqText.includes(` ${p}'s `)) return true;
    const group = RELATIONS.find((g) => g.includes(p));
    return !!group && group.some((g) => words.has(g) || words.has(`${g}s`));
  });
}
