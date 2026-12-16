/**
 * Speaking up about people's dates: once a few days before ("Alex's birthday is Friday.") and once on the day
 * ("It's Alex's birthday today. Want me to text Alex?"). Each is given once per date (keys kept in the database);
 * the notice policy decides when (held during quiet hours, games, away from the PC). The text offer is only an
 * offer: sending goes through phone_send_sms and its confirmation card.
 */
import type { Notice } from "../notices/policy.ts";
import { addDays, fmtYmd, toEpoch, wallOf } from "../calendar/zone.ts";
import { ordinal, weekdayName, type DateHit, type PeopleDates } from "./dates.ts";

/** The heads-up comes this many days ahead (at most). */
export const SOON_DAYS = 3;
const SOON_FROM_HOUR = 9;
const TODAY_FROM_HOUR = 8;
const KEEP_MS = 400 * 86400_000;

/** "Alex's birthday" / "your birthday" / "your anniversary". */
export function datePhrase(h: DateHit): string {
  return h.date.person ? h.date.title : `your ${h.date.label}`;
}

const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

/** One person, so a text makes sense ("Alex and Jo" or "the Smiths" don't get the offer). */
const textable = (person: string) => !!person && !/\band\b|&|,/i.test(person) && !/^the\s/i.test(person);

export function soonText(h: DateHit): { title: string; body: string } {
  const when = h.daysAway === 1 ? "tomorrow" : weekdayName(h.day);
  return { title: "Coming up", body: `${cap(datePhrase(h))} is ${when}.` };
}

export function todayText(h: DateHit, canText: boolean): { title: string; body: string } {
  const age = h.date.year && h.day.y > h.date.year && h.date.label === "birthday" ? h.day.y - h.date.year : 0;
  const what = age && h.date.person ? `${h.date.person}${/s$/i.test(h.date.person) ? "'" : "'s"} ${ordinal(age)} birthday` : datePhrase(h);
  const offer = canText && textable(h.date.person) ? ` Want me to text ${h.date.person}?` : "";
  return { title: "Today", body: `It's ${what} today.${offer}` };
}

export class DateNotices {
  private told: Map<string, number>;

  constructor(
    private people: PeopleDates,
    private zone: () => string,
    private store: { load(): string | null | undefined; save(json: string): void },
  ) {
    this.told = new Map();
    try {
      const raw = store.load();
      if (raw) for (const [k, t] of Object.entries(JSON.parse(raw) as Record<string, number>)) if (typeof t === "number") this.told.set(k, t);
    } catch {}
  }

  /** Notices due now that haven't been given. */
  due(now: number, canText: boolean): Notice[] {
    const zone = this.zone();
    const hour = wallOf(now, zone).hh;
    const out: Notice[] = [];
    for (const h of this.people.upcoming(SOON_DAYS)) {
      const ymd = fmtYmd(h.day);
      const dayStart = toEpoch(h.day, zone);
      if (h.daysAway === 0) {
        const key = `date:${h.date.eventId}:${ymd}:today`;
        if (hour < TODAY_FROM_HOUR || this.told.has(key)) continue;
        const t = todayText(h, canText);
        out.push({ key, source: "date", ...t, speech: t.body, urgent: false, createdAt: now, expiresAt: toEpoch(addDays(h.day, 1), zone) });
      } else {
        const key = `date:${h.date.eventId}:${ymd}:soon`;
        if (hour < SOON_FROM_HOUR || this.told.has(key)) continue;
        const t = soonText(h);
        out.push({ key, source: "date", ...t, speech: t.body, urgent: false, createdAt: now, expiresAt: dayStart });
      }
    }
    return out;
  }

  markTold(key: string, at: number): void {
    this.told.set(key, at);
    for (const [k, t] of this.told) if (at - t > KEEP_MS) this.told.delete(k);
    try {
      this.store.save(JSON.stringify(Object.fromEntries(this.told)));
    } catch {}
  }
}
