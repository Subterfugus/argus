/**
 * Phone notifications → notices. The phone already filters (allowed apps, nothing sensitive); core checks
 * again, classifies what's left (message, missed call, delivery) and groups it by person for a digest:
 * "Mom texted twice. 2 missed calls from Dad." Only names and counts reach a notice, never message text.
 */
import type { NoticeSettings, PhoneNoticeIn } from "@jarvis/protocol";

export type PhoneKind = "message" | "call" | "delivery";

export interface PhoneItem {
  key: string;
  pkg: string;
  app: string;
  /** Who it's from (sender, or the group chat), "" when unknown. */
  who: string;
  kind: PhoneKind;
  postedAt: number;
  /** Same notification key + same text = the same message re-posted (a count update, a re-sort). */
  sig: string;
}

/** One-time codes, sign-in and security codes, banking and payment alerts, password resets. */
const SENSITIVE_TEXT =
  /\b(otp|one[- ]?time|pass ?code|passcode|verification|verify|security code|auth(entication|orization)? code|log[- ]?in code|sign[- ]?in|2fa|two[- ]factor|mfa|pin\b|password|reset your|confirm(ation)? code|access code|code is|your code|bank|banking|balance|transaction|debit(ed)?|credit(ed)? (card|to)|card ending|payment (of|received|sent|due)|transfer(red)? (of|to|from)|withdrawal|deposit(ed)?|wire|routing|account (number|ending|alert)|ssn|social security|tax id)\b/i;
/** A bare 4-8 digit number (a code) next to the word "code"/"pin", or "G-123456"-style codes. */
const CODE_SHAPE = /\b(code|pin|otp)\b[^\n]{0,40}\b\d{4,8}\b|\b\d{4,8}\b[^\n]{0,40}\b(code|pin|otp)\b|\b[A-Z]-\d{4,8}\b/i;
/** Apps whose notifications are sensitive whatever they say. */
const SENSITIVE_PKG =
  /(authenticator|\bauth\b|\.otp|bank|banking|wallet|paypal|venmo|cashapp|squareup\.cash|zelle|chase|wellsfargo|citi|capitalone|amex|americanexpress|discover|schwab|fidelity|vanguard|robinhood|coinbase|binance|crypto|1password|bitwarden|lastpass|dashlane|keepass|okta|duosecurity|\.duo\.|yubico|authy|microsoft\.msa|google\.android\.gms)/i;

export function isSensitive(n: Pick<PhoneNoticeIn, "pkg" | "app" | "title" | "text">): boolean {
  if (SENSITIVE_PKG.test(n.pkg) || SENSITIVE_PKG.test(n.app.replace(/\s+/g, ""))) return true;
  const all = `${n.title}\n${n.text}`;
  return SENSITIVE_TEXT.test(all) || CODE_SHAPE.test(all);
}

/** Carriers, shops and food delivery: the only apps whose "delivered" notifications count without picking them. */
export const DELIVERY_APPS =
  /^(com\.amazon\.mShop\.android\.shopping|com\.amazon\.(windowshop|avod)|com\.ups\.mobile\.android|com\.fedex\.ida\.android|com\.usps\.|gov\.usps\.|com\.dhl\.|de\.dhl\.|com\.royalmail\.|uk\.co\.royalmail\.|ca\.canadapost\.|com\.canadapost\.|com\.shopify\.arrive|com\.aftership\.|com\.parcelapp|com\.ontrac|com\.lasership|com\.walmart\.android|com\.target\.ui|com\.ebay\.mobile|com\.alibaba\.aliexpresshd|com\.einnovation\.temu|com\.dd\.doordash|com\.ubercab\.eats|com\.grubhub\.android|com\.instacart\.client|com\.evri\.|com\.yodel\.|com\.dpd\.|com\.purolator\.|com\.intelcom\.|au\.com\.auspost\.)/;

const DELIVERED = /\b(has been delivered|have been delivered|was delivered|were delivered|got delivered|is delivered|delivered today|delivered to|delivered at|delivered in your|delivered!|delivered\.|delivered$|left at (your|the)|left in (your|the)|handed (to|directly)|your order is here|order has arrived|has arrived|was dropped off|been dropped off)/i;
const NOT_YET = /\b(will be delivered|to be delivered|should be delivered|expected|estimated|arriving|out for delivery|on (its|the) way|scheduled|delivered (by|between|tomorrow)|could not be delivered|couldn'?t be delivered|not delivered|delivery attempt|failed|delayed)\b/i;

export function looksDelivered(title: string, text: string): boolean {
  const all = `${title} ${text}`;
  return DELIVERED.test(all) && !NOT_YET.test(all);
}

const MESSAGING_APPS =
  /^(com\.google\.android\.apps\.messaging|com\.samsung\.android\.messaging|com\.android\.mms|com\.whatsapp|com\.whatsapp\.w4b|org\.telegram\.messenger|org\.thoughtcrime\.securesms|com\.facebook\.orca|com\.discord|com\.Slack|com\.instagram\.android|com\.snapchat\.android|com\.google\.android\.apps\.dynamite|com\.microsoft\.teams|com\.viber\.voip|jp\.naver\.line\.android|com\.tencent\.mm|com\.kakao\.talk|com\.google\.android\.apps\.googlevoice|com\.textra|xyz\.klinker\.messenger|com\.verizon\.messaging\.vzmsgs|com\.apple\.android\.imessage)/;
/** Clock apps: their ringing alarm/timer notifications belong to the phone (alarms set there ring only there). */
const CLOCK_APPS = /^(com\.google\.android\.deskclock|com\.sec\.android\.app\.clockpackage|com\.android\.deskclock|com\.oneplus\.deskclock|com\.huawei\.deskclock|com\.coloros\.alarmclock|com\.oplus\.alarmclock|com\.android\.alarmclock|com\.lge\.clock|com\.sonymobile\.alarm)$/;
const DIALER_APPS = /^(com\.google\.android\.dialer|com\.samsung\.android\.dialer|com\.android\.dialer|com\.android\.phone|com\.android\.server\.telecom|com\.samsung\.android\.incallui)/;
const MISSED = /\bmissed( video| voice)? call/i;

/** What kind of notice this notification is, or null to ignore it. Sensitive ones are always null. */
export function classifyPhone(n: PhoneNoticeIn, s: NoticeSettings): PhoneKind | null {
  if (isSensitive(n)) return null;
  // The phone's clock app ringing an alarm or timer (one Argus set, or not) is the phone's to ring: never a notice here.
  if (n.category === "alarm" || CLOCK_APPS.test(n.pkg)) return null;
  const allowed = s.apps.some((a) => a.pkg === n.pkg);
  if (s.deliveries && (DELIVERY_APPS.test(n.pkg) || allowed) && looksDelivered(n.title, n.text)) return "delivery";
  if (!s.digest || !allowed) return null;
  if (n.category === "missed_call" || MISSED.test(`${n.title} ${n.text}`)) return "call";
  if (n.category === "call" || DIALER_APPS.test(n.pkg)) return null; // incoming/ongoing calls: the phone is ringing already
  if (n.category === "msg" || MESSAGING_APPS.test(n.pkg)) return "message";
  return null;
}

/** "Mom (2 messages)", "Mom: 3 new messages", "Missed call from Mom" → "Mom". */
export function senderOf(n: PhoneNoticeIn, kind: PhoneKind): string {
  if (kind === "delivery") return "";
  const raw = (n.conversation?.trim() || n.title.trim() || "").replace(/\s+/g, " ");
  let who = raw;
  if (kind === "call") {
    const inTitle = /missed (?:video |voice )?call from (.+)/i.exec(raw);
    const inText = /missed (?:video |voice )?call from (.+)/i.exec(n.text);
    who = inTitle ? inTitle[1] : MISSED.test(raw) ? (inText ? inText[1] : n.text.split("\n")[0]) : raw;
    who = who.replace(/\s*[·•,-]?\s*\d{1,2}:\d{2}(\s?[ap]\.?m\.?)?\s*$/i, "");
  }
  who = who
    .replace(/\s*[(:]\s*\d+\s+(new\s+)?(messages?|missed calls?)\)?\s*$/i, "")
    .replace(/^missed (video |voice )?call\s*/i, "")
    .replace(/[.:]+$/, "")
    .trim();
  if (/^\+?[\d\s().-]{6,}$/.test(who)) return who.replace(/\s+/g, " ");
  return who.slice(0, 40);
}

function sigOf(n: PhoneNoticeIn): string {
  let h = 0;
  const t = `${n.key}|${n.text}`;
  for (let i = 0; i < t.length; i++) h = (Math.imul(31, h) + t.charCodeAt(i)) | 0;
  return `${n.key}#${(h >>> 0).toString(36)}`;
}

/** Validate an untrusted item from the wire; null = malformed. */
export function cleanPhoneNotice(v: unknown, now = Date.now()): PhoneNoticeIn | null {
  if (!v || typeof v !== "object") return null;
  const o = v as Record<string, unknown>;
  const str = (x: unknown, max: number) => (typeof x === "string" ? x.slice(0, max) : "");
  const key = str(o.key, 300);
  const pkg = str(o.pkg, 150);
  if (!key || !pkg) return null;
  const postedAt = typeof o.postedAt === "number" && Number.isFinite(o.postedAt) ? Math.min(o.postedAt, now) : now;
  const out: PhoneNoticeIn = { key, pkg, app: str(o.app, 60) || pkg, title: str(o.title, 200), text: str(o.text, 600), postedAt };
  if (typeof o.category === "string") out.category = o.category.slice(0, 30);
  if (typeof o.conversation === "string" && o.conversation.trim()) out.conversation = o.conversation.slice(0, 80);
  return out;
}

export function toPhoneItem(n: PhoneNoticeIn, s: NoticeSettings): PhoneItem | null {
  const kind = classifyPhone(n, s);
  if (!kind) return null;
  const who = senderOf(n, kind);
  const muted = s.muted;
  if (muted.length && (muted.includes(who.toLowerCase()) || muted.includes(n.app.toLowerCase()))) return null;
  return { key: n.key, pkg: n.pkg, app: n.app, who, kind, postedAt: n.postedAt, sig: sigOf(n) };
}

// ───────────── digest text ─────────────

const SMS_APPS = /^(com\.google\.android\.apps\.messaging|com\.samsung\.android\.messaging|com\.android\.mms|com\.textra|xyz\.klinker\.messenger|com\.verizon\.messaging\.vzmsgs|com\.google\.android\.apps\.googlevoice)$/;
const times = (n: number) => (n === 1 ? "" : n === 2 ? " twice" : ` ${n} times`);

export interface DigestGroup {
  kind: PhoneKind;
  who: string;
  app: string;
  pkg: string;
  count: number;
  last: number;
}

/** Group by kind + person + app; distinct messages counted once (a re-posted notification isn't a new message). */
export function groupItems(items: PhoneItem[]): DigestGroup[] {
  const groups = new Map<string, DigestGroup & { sigs: Set<string> }>();
  for (const it of items) {
    const id = it.kind === "delivery" ? `d|${it.pkg}|${it.key}` : `${it.kind}|${it.who.toLowerCase()}|${it.pkg}`;
    let g = groups.get(id);
    if (!g) groups.set(id, (g = { kind: it.kind, who: it.who, app: it.app, pkg: it.pkg, count: 0, last: 0, sigs: new Set() }));
    if (g.sigs.has(it.sig)) continue;
    g.sigs.add(it.sig);
    g.count++;
    g.last = Math.max(g.last, it.postedAt);
  }
  const rank = { call: 0, message: 1, delivery: 2 } as const;
  return [...groups.values()]
    .map(({ sigs: _s, ...g }) => g)
    .sort((a, b) => rank[a.kind] - rank[b.kind] || b.count - a.count || b.last - a.last);
}

/** One short sentence per group: "Mom texted twice", "2 missed calls from Dad", "Amazon: package delivered". */
export function groupLine(g: DigestGroup): string {
  const who = g.who || `someone on ${g.app}`;
  if (g.kind === "call") return g.count === 1 ? `Missed call from ${who}` : `${g.count} missed calls from ${who}`;
  if (g.kind === "delivery") return `${g.app}: package delivered`;
  if (SMS_APPS.test(g.pkg)) return `${who} texted${times(g.count)}`;
  return g.count === 1 ? `${who} messaged you on ${g.app}` : `${who} sent ${g.count} ${g.app} messages`;
}

/** The digest's body (at most 4 lines named, then "and N more") and a shorter spoken form. */
export function digestText(groups: DigestGroup[]): { body: string; speech: string } {
  const shown = groups.slice(0, 4).map(groupLine);
  const more = groups.length - shown.length;
  const body = `${shown.join(". ")}.${more > 0 ? ` And ${more} more on your phone.` : ""}`;
  const spoken = groups.slice(0, 2).map(groupLine);
  const rest = groups.length - spoken.length;
  const speech = rest > 0 ? `${spoken.join(", ")}, and ${rest} more.` : spoken.length === 2 ? `${spoken[0]}, and ${spoken[1]}.` : `${spoken[0]}.`;
  return { body, speech };
}

const quote = (s: string) => `"${s.replace(/"/g, "'")}"`;

/**
 * After a digest that named people who messaged: one line telling the model who a bare "reply …" is for and how to
 * send it (texts through phone_send_sms, chat apps through their notification's reply box). Names only, no text.
 */
export function replyNote(groups: DigestGroup[]): string | null {
  const named = groups.filter((g) => g.kind === "message" && g.who).sort((a, b) => b.last - a.last).slice(0, 3);
  if (!named.length) return null;
  const how = (g: DigestGroup) => (SMS_APPS.test(g.pkg) ? `phone_send_sms contact=${quote(g.who)}` : `phone_reply to=${quote(g.who)} app=${quote(g.app)}`);
  const first = named[0];
  const others = named.slice(1).map((g) => `${g.who} (${g.app}): ${how(g)}`);
  return (
    `Just announced a new ${first.app} message from ${first.who}. If the user now says "reply …" or "tell him/her …", send their words with ${how(first)}; ` +
    `phone_messages from=${quote(first.who)} reads it.${others.length ? ` Also announced: ${others.join("; ")}.` : ""}`
  );
}
