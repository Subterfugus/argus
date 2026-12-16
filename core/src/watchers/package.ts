/**
 * Package watcher: a tracking number, with a notice when its status changes (out for delivery, delivered, a
 * problem).
 *
 * The carrier comes from the number's format. Status is best effort with no keys: the carrier's tracking page is
 * fetched and read for status words. In practice the big carriers don't serve that to a plain fetch (on
 * 2026-11-22 UPS and USPS answered "Access Denied", FedEx and DHL didn't answer in 15 s), so the status usually
 * stays "unknown" and the user is pointed at the link. That is normal, not a failure: no backoff, no notice, and
 * the page is tried less often after a few refusals. The reliable path is the user's own shipping emails and
 * phone notifications, handed to ingestShippingText.
 */
import { ToolError } from "../tools/types.ts";
import { truncate } from "../util/misc.ts";
import type { CheckOutcome, WatcherKindImpl } from "./types.ts";
import { clean, HOUR } from "./util.ts";

export type Carrier = "UPS" | "USPS" | "FedEx" | "DHL" | "Amazon" | "Royal Mail" | "Postal service" | "Unknown carrier";
export type ParcelStatus = "unknown" | "label_created" | "in_transit" | "out_for_delivery" | "delivered" | "exception";

export interface PackageSpec {
  number: string;
  carrier: Carrier;
}

export interface PackageState {
  status: ParcelStatus;
  statusAt?: number;
  deliveredAt?: number;
  /** Tracking pages in a row that couldn't be read. */
  blocked?: number;
  /** Where the status last came from ("the carrier's page", "a notification"). */
  from?: string;
}

export const STATUS_TEXT: Record<ParcelStatus, string> = {
  unknown: "status unknown",
  label_created: "label created",
  in_transit: "in transit",
  out_for_delivery: "out for delivery",
  delivered: "delivered",
  exception: "a delivery problem",
};

const RANK: Record<ParcelStatus, number> = { unknown: 0, label_created: 1, in_transit: 2, exception: 3, out_for_delivery: 4, delivered: 5 };

export const normalizeNumber = (raw: string): string => raw.toUpperCase().replace(/[\s-]+/g, "");

// ───────────────────────────── check digits ─────────────────────────────

const digits = (s: string) => [...s].map(Number);

/** GS1 mod 10 (USPS IMpb, FedEx Ground / SmartPost): weights 3,1,3,… from the digit before the check digit. */
export function gs1Check(n: string): boolean {
  const d = digits(n);
  const check = d.pop()!;
  let sum = 0;
  for (let i = d.length - 1, w = 3; i >= 0; i--, w = w === 3 ? 1 : 3) sum += d[i]! * w;
  return (10 - (sum % 10)) % 10 === check;
}

/** FedEx Express (12 digits): weights 1,3,7 from the digit before the check digit, mod 11 (10 → 0). */
export function fedex12Check(n: string): boolean {
  const d = digits(n);
  const check = d.pop()!;
  const w = [1, 3, 7];
  let sum = 0;
  for (let i = d.length - 1, k = 0; i >= 0; i--, k++) sum += d[i]! * w[k % 3]!;
  return (sum % 11) % 10 === check;
}

/** UPS 1Z: the 15 characters after "1Z" (letters as (code − 63) mod 10), odd positions ×1, even ×2, mod 10. */
export function upsCheck(n: string): boolean {
  const body = n.slice(2, 17);
  const check = Number(n[17]);
  let sum = 0;
  [...body].forEach((c, i) => {
    const v = /\d/.test(c) ? Number(c) : (c.charCodeAt(0) - 63) % 10;
    sum += i % 2 === 0 ? v : v * 2;
  });
  return (10 - (sum % 10)) % 10 === check;
}

/** UPU S10 (XX123456789US, Royal Mail …GB): weights 8,6,4,2,3,5,9,7; 11 − sum mod 11 (10 → 0, 11 → 5). */
export function s10Check(n: string): boolean {
  const d = digits(n.slice(2, 10));
  const w = [8, 6, 4, 2, 3, 5, 9, 7];
  const sum = d.reduce((s, x, i) => s + x * w[i]!, 0);
  const c = 11 - (sum % 11);
  return (c === 10 ? 0 : c === 11 ? 5 : c) === Number(n[10]);
}

/** DHL Express (10 digits): the first nine as a number, mod 7. */
export const dhlCheck = (n: string): boolean => Number(n.slice(0, 9)) % 7 === Number(n[9]);

/**
 * Whether a number's check digit fits the carrier its format points to (undefined: the format has none, like
 * Amazon's TBA). Order numbers, invoice numbers and phone numbers of the same length almost never pass.
 */
export function checkDigitOk(n: string): boolean | undefined {
  if (/^1Z[0-9A-Z]{16}$/.test(n)) return upsCheck(n);
  if (/^[A-Z]{2}\d{9}[A-Z]{2}$/.test(n)) return s10Check(n);
  if (/^96\d{20}$/.test(n)) return gs1Check(n.slice(7)); // FedEx Ground 96: the last 15 digits carry the check
  // USPS's older 20-digit numbers are checked with an implied "91" in front, FedEx SmartPost's (the 20 digits
  // formatCarrier calls FedEx) with SmartPost's application id "92".
  if (/^\d{20}$/.test(n)) return gs1Check(n) || gs1Check(`91${n}`) || gs1Check(`92${n}`);
  if (/^\d{22}$/.test(n)) return gs1Check(n);
  if (/^\d{15}$/.test(n)) return gs1Check(n);
  if (/^\d{12}$/.test(n)) return fedex12Check(n);
  if (/^\d{10}$/.test(n)) return dhlCheck(n);
  return undefined;
}

/** The carrier a number's format points to; `sure` false when the format is shared or unusual, or the check digit
 *  doesn't fit (a typo, or an order number rather than a tracking number). */
export function detectCarrier(raw: string): { carrier: Carrier; sure: boolean; note?: string } {
  const n = normalizeNumber(raw);
  const d = formatCarrier(n);
  if (d.carrier === "Unknown carrier" || checkDigitOk(n) !== false) return d;
  return { carrier: d.carrier, sure: false, note: `Its check digit doesn't fit a ${d.carrier} number: check it for a typo (an order number isn't a tracking number).` };
}

function formatCarrier(n: string): { carrier: Carrier; sure: boolean; note?: string } {
  if (/^1Z[0-9A-Z]{16}$/.test(n)) return { carrier: "UPS", sure: true };
  if (/^TBA\d{9,15}$/.test(n)) return { carrier: "Amazon", sure: true };
  if (/^[A-Z]{2}\d{9}GB$/.test(n)) return { carrier: "Royal Mail", sure: true };
  if (/^[A-Z]{2}\d{9}US$/.test(n)) return { carrier: "USPS", sure: true };
  if (/^(92|93|94|95)\d{18,20}$/.test(n)) return { carrier: "USPS", sure: true };
  if (/^96\d{20}$/.test(n)) return { carrier: "FedEx", sure: true };
  if (/^\d{22}$/.test(n)) return { carrier: "USPS", sure: false, note: "22 digits is usually USPS." };
  if (/^\d{12}$|^\d{15}$/.test(n)) return { carrier: "FedEx", sure: true };
  if (/^\d{20}$/.test(n)) return { carrier: "FedEx", sure: false, note: "20 digits not starting 92–95 is usually FedEx (SmartPost); it could be USPS." };
  if (/^\d{10}$/.test(n)) return { carrier: "DHL", sure: false, note: "10 digits is usually DHL Express." };
  if (/^[A-Z]{2}\d{9}[A-Z]{2}$/.test(n)) return { carrier: "Postal service", sure: false, note: `An international postal number (from ${n.slice(-2)}).` };
  if (/^JJD\d{16,20}$|^JVGL\d{16,20}$/.test(n)) return { carrier: "DHL", sure: false, note: "Looks like a DHL Parcel number." };
  return { carrier: "Unknown carrier", sure: false, note: "The format doesn't match a carrier I know." };
}

export function trackingUrl(carrier: Carrier, number: string): string {
  const n = encodeURIComponent(number);
  switch (carrier) {
    case "UPS":
      return `https://www.ups.com/track?tracknum=${n}`;
    case "USPS":
      return `https://tools.usps.com/go/TrackConfirmAction?tLabels=${n}`;
    case "FedEx":
      return `https://www.fedex.com/fedextrack/?trknbr=${n}`;
    case "DHL":
      return `https://www.dhl.com/us-en/home/tracking/tracking-express.html?submit=1&tracking-id=${n}`;
    case "Amazon":
      return `https://track.amazon.com/tracking/${n}`;
    case "Royal Mail":
      return `https://www.royalmail.com/track-your-item#/tracking-results/${n}`;
    default:
      return `https://parcelsapp.com/en/tracking/${n}`;
  }
}

/** The most advanced status the text states (a page's history lists the old ones too). */
export function statusFromText(raw: string): ParcelStatus {
  const t = raw.toLowerCase().replace(/\s+/g, " ");
  const has = (re: RegExp) => re.test(t);
  // "will be delivered", "expected to be delivered", "not delivered" are not deliveries.
  const delivered = [...t.matchAll(/\b(?:was |has been |been |is |package |parcel |item |order )?delivered\b/g)].some((m) => {
    const before = t.slice(Math.max(0, m.index! - 24), m.index!);
    return !/\b(will|to|not|be|expected|estimated|scheduled|being|once|when|until|if)\s*(be\s*)?$/.test(before);
  });
  if (delivered) return "delivered";
  if (has(/out for delivery|on (?:the|its) way to you today|arriving today/)) return "out_for_delivery";
  if (has(/delivery exception|\bexception\b|delivery attempt(?:ed)?|attempted delivery|unable to deliver|returned to sender|return to sender|held at|delayed|\bdelay\b|address issue|action required/))
    return "exception";
  if (has(/in transit|on (?:the|its) way|has shipped|\bshipped\b|departed|arrived at|picked up|accepted at|processed (?:at|through)|in possession/)) return "in_transit";
  if (has(/label created|shipping label|pre-shipment|shipment information received|awaiting (?:item|pickup)|order processed/)) return "label_created";
  return "unknown";
}

/** Notice text for a status change. */
export function statusEvent(label: string, carrier: Carrier, number: string, status: ParcelStatus, url: string) {
  const who = /package|parcel|order|delivery/i.test(label) ? label : `${label} package`;
  const body: Record<ParcelStatus, string> = {
    unknown: "",
    label_created: `The ${who} has a shipping label (${carrier} ${number}).`,
    in_transit: `The ${who} is in transit with ${carrier}.`,
    out_for_delivery: `The ${who} is out for delivery today.`,
    delivered: `The ${who} was delivered.`,
    exception: `There's a delivery problem with the ${who} (${carrier} ${number}). Check the tracking page.`,
  };
  const speech: Record<ParcelStatus, string> = {
    unknown: "",
    label_created: `The ${truncate(who, 50)} has a shipping label.`,
    in_transit: `The ${truncate(who, 50)} is on its way.`,
    out_for_delivery: `The ${truncate(who, 50)} is out for delivery today.`,
    delivered: `The ${truncate(who, 50)} was delivered.`,
    exception: `There's a problem with the ${truncate(who, 50)} delivery.`,
  };
  return {
    event: `status:${status}`,
    title: `${truncate(label, 60)}: ${STATUS_TEXT[status]}`,
    body: body[status],
    speech: speech[status],
    urgent: status === "exception",
    url,
  };
}

/** Moves the status on, never back (an older email arriving late says less than what's known). */
export const advances = (from: ParcelStatus, to: ParcelStatus): boolean => to !== "unknown" && to !== from && (RANK[to] > RANK[from] || from === "exception" || to === "exception");

const DONE_AFTER_MS = 3 * 86400_000;

export const packageKind: WatcherKindImpl<PackageSpec, PackageState> = {
  kind: "package",
  defaultIntervalMs: 3 * HOUR,
  create(target, opts) {
    const number = normalizeNumber(target);
    if (!/^[A-Z0-9]{8,40}$/.test(number)) throw new ToolError("That doesn't look like a tracking number (letters and digits, 8 to 40 of them).");
    const d = detectCarrier(number);
    const note = `${d.sure ? "Carrier" : "Best guess at the carrier"}: ${d.carrier}.${d.note ? ` ${d.note}` : ""} Tracking pages often need a browser, so the status may stay unknown: the link always works.`;
    return {
      spec: { number, carrier: d.carrier },
      state: { status: "unknown" },
      label: opts.label?.trim() || `${d.carrier === "Unknown carrier" ? "" : `${d.carrier} `}package …${number.slice(-4)}`.trim(),
      intervalMs: opts.intervalMs ?? packageKind.defaultIntervalMs,
      target: number,
      note,
    };
  },
  url: (s) => trackingUrl(s.carrier, s.number),
  briefStatus(label, _spec, st) {
    if (st.status === "out_for_delivery") return `The ${label} is out for delivery.`;
    if (st.status === "exception") return `The ${label} has a delivery problem.`;
    return undefined;
  },
  async check(ctx, spec, state): Promise<CheckOutcome<PackageState>> {
    if (state.status === "delivered" && state.deliveredAt && ctx.now - state.deliveredAt >= DONE_AFTER_MS) {
      return { state, value: STATUS_TEXT.delivered, events: [], done: true };
    }
    const url = trackingUrl(spec.carrier, spec.number);
    const unread = (why: string): CheckOutcome<PackageState> => {
      const blocked = (state.blocked ?? 0) + 1;
      return {
        state: { ...state, blocked },
        value: STATUS_TEXT[state.status],
        events: [],
        soft: true,
        note: `${why} Open the link to see it: ${url}`,
        ...(blocked >= 3 ? { nextInMs: 12 * HOUR } : {}),
      };
    };
    let r;
    try {
      r = await ctx.fetch(url, { signal: ctx.signal });
    } catch {
      return unread(`${spec.carrier}'s tracking site didn't answer.`);
    }
    const text = r.text.replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>/gi, " ").replace(/<[^>]+>/g, " ");
    // Only a page about this parcel counts (a JavaScript shell or a block page mentions "delivery" too).
    const tail = spec.number.slice(-8);
    if (r.status >= 400 || /access denied|just a moment|captcha|enable javascript/i.test(text.slice(0, 5000)) || !text.toUpperCase().includes(tail)) {
      return unread(`${spec.carrier}'s tracking page needs a browser, so I can't read the status myself.`);
    }
    const found = statusFromText(text);
    const st: PackageState = { ...state, blocked: 0 };
    const events = [];
    if (advances(state.status, found)) {
      st.status = found;
      st.statusAt = ctx.now;
      st.from = "the carrier's page";
      if (found === "delivered") st.deliveredAt = ctx.now;
      if (found !== "label_created") events.push(statusEvent(ctx.label, spec.carrier, spec.number, found, url));
    }
    return { state: st, value: STATUS_TEXT[st.status], events, ...(st.status === "delivered" ? { nextInMs: 24 * HOUR } : {}) };
  },
};

// ───────────────────────────── shipping text ─────────────────────────────

// "order" alone isn't shipping talk: an order confirmation's order number made a FedEx watcher (12 or 15 digits).
const CONTEXT = /\b(track(?:ing)?|package|parcel|shipment|shipped|shipping|deliver(?:y|ed)?|out for delivery|ups|usps|fedex|dhl|amazon|royal mail)\b/i;

/** Tracking numbers in an email or notification, with the carrier each one points to. Only numbers whose check
 *  digit fits their carrier (order, invoice and account numbers of the same length don't). */
export function findTrackingNumbers(text: string): { number: string; carrier: Carrier }[] {
  if (!CONTEXT.test(text)) return [];
  const out: { number: string; carrier: Carrier }[] = [];
  const add = (raw: string) => {
    const n = normalizeNumber(raw);
    if (out.some((x) => x.number === n)) return;
    const d = detectCarrier(n);
    if (d.carrier === "Unknown carrier") return;
    if (checkDigitOk(n) === false) return;
    // A number labelled as an order / invoice / account / confirmation number isn't a tracking number.
    if (new RegExp(`\\b(order|invoice|account|confirmation|reference|ref|receipt|customer)\\s*(?:no\\.?|number|#|id)?\\s*:?\\s*#?\\s*${raw.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`, "i").test(text)) return;
    // Bare digit runs need the carrier named too (10 digits is also a phone number).
    if (/^\d+$/.test(n)) {
      if (d.carrier === "DHL" && !/\bdhl\b/i.test(text)) return;
      if (d.carrier === "FedEx" && !/\bfedex\b|\btracking\b/i.test(text)) return;
      if (d.carrier === "USPS" && !/\busps\b|\bpostal\b|\btracking\b|\bpackage\b/i.test(text)) return;
    }
    out.push({ number: n, carrier: d.carrier });
  };
  for (const m of text.matchAll(/\b1Z[0-9A-Z]{16}\b/gi)) add(m[0]);
  for (const m of text.matchAll(/\bTBA\d{9,15}\b/gi)) add(m[0]);
  for (const m of text.matchAll(/\b[A-Z]{2}\d{9}[A-Z]{2}\b/g)) add(m[0]);
  // Digits, maybe grouped by single spaces ("9400 1118 9922 …"), never by dashes (phone numbers), and never the
  // digits inside a longer code (the last ten of a UPS 1Z number made a DHL watcher).
  for (const m of text.matchAll(/(?<![\dA-Za-z-])\d(?:\d| (?=\d)){9,27}(?![\dA-Za-z-])/g)) {
    const n = m[0].replace(/ /g, "");
    if ([10, 12, 15, 20, 21, 22].includes(n.length)) add(n);
  }
  return out;
}

/** "Your Example Kettle order has shipped" → "Example Kettle". */
export function labelFromText(text: string): string | undefined {
  const m = /\byour\s+(?!(?:ups|usps|fedex|dhl|amazon|royal mail|package|parcel|order|shipment|delivery|tracking)\b)([A-Za-z0-9][^.\n,!?:;"]{2,40}?)\s+(?:order|package|parcel|shipment|delivery)\b/i.exec(text);
  const l = m ? clean(m[1], 40) : "";
  return l && !/^(recent|new|latest|next|amazon|online)$/i.test(l) ? l : undefined;
}
