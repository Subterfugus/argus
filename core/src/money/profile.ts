/**
 * "My details" for forms and letters: free-form fields (name, address, date of birth, employer…). Card numbers,
 * bank account numbers, passwords and the like are refused, by the field's name and by what the value looks like.
 */

const MAX_FIELDS = 60;

/** Field names that mean a secret or a payment number. */
const BANNED_KEY =
  /\b(card|credit|debit|cvv|cvc|cv2|security code|expiry|exp(iration)? date|account (number|no)|acct|iban|swift|bic|routing|sort code|aba|bank account|password|passcode|passphrase|pin|ssn|social security|national insurance|tax id|tin|itin|sin|login|secret|token|api key|otp)\b/i;

function luhn(d: string): boolean {
  let sum = 0;
  let alt = false;
  for (let i = d.length - 1; i >= 0; i--) {
    let n = d.charCodeAt(i) - 48;
    if (alt) {
      n *= 2;
      if (n > 9) n -= 9;
    }
    sum += n;
    alt = !alt;
  }
  return sum % 10 === 0;
}

/** IBAN lengths by country (the SWIFT registry). */
const IBAN_LENGTH: Record<string, number> = {
  AD: 24, AE: 23, AL: 28, AT: 20, AZ: 28, BA: 20, BE: 16, BG: 22, BH: 22, BR: 29, BY: 28, CH: 21, CR: 22, CY: 28, CZ: 24, DE: 22, DK: 18, DO: 28,
  EE: 20, EG: 29, ES: 24, FI: 18, FO: 18, FR: 27, GB: 22, GE: 22, GI: 23, GL: 18, GR: 27, GT: 28, HR: 21, HU: 28, IE: 22, IL: 23, IQ: 23, IS: 26,
  IT: 27, JO: 30, KW: 30, KZ: 20, LB: 28, LC: 32, LI: 21, LT: 20, LU: 20, LV: 21, MC: 27, MD: 24, ME: 22, MK: 19, MR: 27, MT: 31, MU: 30, NL: 18,
  NO: 15, PK: 24, PL: 28, PS: 29, PT: 25, QA: 29, RO: 24, RS: 22, SA: 24, SC: 31, SE: 24, SI: 19, SK: 24, SM: 27, ST: 25, SV: 28, TL: 23, TN: 24,
  TR: 26, UA: 29, VA: 22, VG: 24, XK: 20,
};

/** A whole IBAN (its country's length, mod 97 = 1) starting at `at`, written compact or with single spaces. */
function ibanAt(s: string, at: number): boolean {
  const len = IBAN_LENGTH[s.slice(at, at + 2)];
  if (!len) return false;
  let chars = "";
  let i = at;
  for (; i < s.length && chars.length < len; i++) {
    if (/[A-Z0-9]/.test(s[i]!)) chars += s[i];
    else if (!(s[i] === " " && chars.length >= 4 && /[A-Z0-9]/.test(s[i + 1] ?? ""))) break;
  }
  if (chars.length !== len || /[A-Z0-9]/.test(s[i] ?? "")) return false;
  let r = 0;
  for (const c of chars.slice(4) + chars.slice(0, 4)) {
    const v = /\d/.test(c) ? c : String(c.charCodeAt(0) - 55);
    for (const x of v) r = (r * 10 + Number(x)) % 97;
  }
  return r === 1;
}

/** Why a value can't be stored, or null. */
export function refusedValue(value: string): string | null {
  for (const m of value.matchAll(/\d(?:[ -]?\d){12,18}/g)) {
    const d = m[0].replace(/\D/g, "");
    if (d.length >= 13 && d.length <= 19 && luhn(d)) return "it looks like a card number";
  }
  // Whole groups of a digit run too: "4111 1111 1111 1111 123" (a CVV or an expiry after it) read as one 19-digit
  // number above and slipped through.
  for (const m of value.matchAll(/\d+(?:[ -]\d+)*/g)) {
    const groups = m[0].split(/[ -]/);
    for (let i = 0; i < groups.length; i++) {
      let d = "";
      for (let j = i; j < groups.length && d.length + groups[j]!.length <= 19; j++) {
        d += groups[j];
        if (d.length >= 13 && luhn(d)) return "it looks like a card number";
      }
    }
  }
  const up = value.toUpperCase().replace(/\s+/g, " ");
  if (/\b[A-Z]{2}\d{2}(?:\s?[A-Z0-9]{4}){3,7}\b/.test(up)) return "it looks like a bank account number (IBAN)";
  // Compact IBANs ("GB82WEST12345698765432") and lengths that aren't whole groups of four (Norway's 15).
  for (const m of up.matchAll(/(?<![A-Z0-9])[A-Z]{2}\d{2}/g)) if (ibanAt(up, m.index!)) return "it looks like a bank account number (IBAN)";
  if (/\b\d{3}-\d{2}-\d{4}\b/.test(value)) return "it looks like a Social Security number";
  return null;
}

/** Why a field can't be stored ("Card number: it's a payment number"), or null. */
export function refusedField(key: string, value: string): string | null {
  if (BANNED_KEY.test(key)) return `${key}: Argus doesn't keep card or bank account numbers, passwords, PINs or ID numbers`;
  const v = refusedValue(value);
  return v ? `${key}: ${v}, and Argus doesn't keep those` : null;
}

/** Clean and check a whole profile; throws with every refused field named. */
export function checkProfile(fields: { key: string; value: string }[]): { key: string; value: string }[] {
  const out: { key: string; value: string }[] = [];
  const bad: string[] = [];
  const seen = new Set<string>();
  for (const f of Array.isArray(fields) ? fields : []) {
    const key = String(f?.key ?? "").replace(/\s+/g, " ").trim().slice(0, 60);
    const value = String(f?.value ?? "").replace(/\r\n/g, "\n").trim().slice(0, 500);
    if (!key || !value) continue;
    const why = refusedField(key, value);
    if (why) {
      bad.push(why);
      continue;
    }
    if (seen.has(key.toLowerCase())) continue;
    seen.add(key.toLowerCase());
    out.push({ key, value });
  }
  if (bad.length) throw new Error(`Not saved. ${bad.join("; ")}.`);
  return out.slice(0, MAX_FIELDS);
}

const words = (s: string) =>
  s
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((w) => w && !["the", "your", "applicant", "of", "txt", "field", "text", "fill", "1", "2"].includes(w));

const SYNONYMS: [RegExp, string][] = [
  [/^(full name|name|applicant name|your name|print name|printed name)$/, "name"],
  [/^(first name|given name|forename)$/, "first name"],
  [/^(last name|surname|family name)$/, "last name"],
  [/^(address|street address|home address|mailing address|address line 1|street)$/, "address"],
  [/^(phone|telephone|phone number|tel|mobile|cell)$/, "phone"],
  [/^(email|e mail|email address)$/, "email"],
  [/^(dob|date of birth|birth date|birthday)$/, "date of birth"],
  [/^(zip|zip code|postcode|postal code)$/, "postcode"],
  [/^(town|city)$/, "city"],
];
const canon = (s: string) => {
  const w = words(s).join(" ");
  for (const [re, c] of SYNONYMS) if (re.test(w)) return c;
  return w;
};

/** The profile value for a form field name ("applicant_full_name" → Name), or undefined. */
export function profileValueFor(field: string, profile: { key: string; value: string }[]): string | undefined {
  const c = canon(field);
  if (!c) return undefined;
  const exact = profile.find((p) => canon(p.key) === c);
  if (exact) return exact.value;
  const byName = new Map(profile.map((p) => [canon(p.key), p.value]));
  // Derived: first/last name from a full name.
  const full = byName.get("name");
  if (full && (c === "first name" || c === "last name")) {
    const parts = full.split(/\s+/);
    return c === "first name" ? parts[0] : parts.length > 1 ? parts[parts.length - 1] : undefined;
  }
  const fw = new Set(c.split(" "));
  const partial = profile.find((p) => {
    const pw = canon(p.key).split(" ");
    return pw.length > 0 && pw.every((w) => fw.has(w)) && pw.join(" ").length >= 4;
  });
  return partial?.value;
}
