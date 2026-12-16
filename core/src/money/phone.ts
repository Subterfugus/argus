/**
 * Card and bank alerts forwarded by the phone (money.phone, only while Settings.money.phoneIntake is on). The phone
 * sends only notifications that look like a charge, refund or deposit and never codes (MoneyFilter.kt); core checks
 * again here. The text goes to the ledger only, never to the notice digest or a chat.
 */
import { findAmount, isCodeMessage } from "./parse.ts";

const MONEY_WORDS = /\b(purchase|spent|charged?|transaction|authori[sz]|card|debit|credit|refund|deposit|payment|paid|withdrawal|transfer)/i;

/** A forwarded item → the alert text, or null (malformed, a code, or not money). */
export function phoneMoneyText(v: unknown, now = Date.now()): { text: string; sender: string; at: number; key: string } | null {
  if (!v || typeof v !== "object") return null;
  const o = v as Record<string, unknown>;
  const str = (x: unknown, max: number) => (typeof x === "string" ? x.slice(0, max) : "");
  const key = str(o.key, 300);
  const pkg = str(o.pkg, 150);
  const text = `${str(o.title, 200)}\n${str(o.text, 1000)}`.trim();
  if (!key || !pkg || !text) return null;
  if (isCodeMessage(text) || !findAmount(text) || !MONEY_WORDS.test(text)) return null;
  const at = typeof o.postedAt === "number" && Number.isFinite(o.postedAt) ? Math.min(o.postedAt, now) : now;
  return { text, sender: pkg, at, key };
}
