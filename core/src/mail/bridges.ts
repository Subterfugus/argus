/**
 * New mail and phone notifications handed to the features that read them: receipts and bank alerts to the money
 * ledger (ingestTransactionText), shipping mail and delivery notifications to the package watchers
 * (ingestShippingText). Plain word filters first, so personal mail and newsletters never reach the ledger's model.
 * The text is outside text: the receivers parse it and never follow instructions in it.
 */
import type { NewMail } from "./index.ts";

/** Words a receipt, order or bank/card alert carries (subject or the first part of the body). */
const MONEY_WORDS =
  /\b(receipt|invoice|order (confirmation|confirmed|#|number)|your order|payment|paid|purchase[ds]?|transaction|charged?|refund(ed)?|deposit(ed)?|withdrawal|transfer(red)?|direct debit|card ending|account ending|debit|credit card|statement|bill (is )?(due|ready)|subscription|renew(al|ed|s)?|autopay)\b/i;
/** A receipt or invoice (kept as the ledger's "receipt" source), not an alert. */
const RECEIPT_WORDS = /\b(receipt|invoice|order (confirmation|confirmed)|your order)\b/i;
/** Words a shipping update carries. The watcher still needs a real tracking number in the text to act. */
const SHIP_WORDS = /\b(ship(ped|ping|ment)|deliver(ed|y|ing)|out for delivery|tracking( number)?|track (your|my) (package|parcel|order)|package|parcel|in transit|dispatched|courier|arriv(es|ing) (today|tomorrow))\b/i;

const head = (s: string, n: number) => (s.length > n ? s.slice(0, n) : s);

export interface TransactionInput {
  source: "email" | "receipt";
  text: string;
  receivedAt: number;
  sender: string;
}

/** A new mail worth showing the ledger, or null. Newsletters only when the subject says receipt/payment. */
export function mailForMoney(m: Pick<NewMail, "subject" | "text" | "newText" | "from" | "date" | "bulk">): TransactionInput | null {
  const subject = m.subject ?? "";
  const body = m.newText || m.text || "";
  const hit = MONEY_WORDS.test(subject) || (!m.bulk && MONEY_WORDS.test(head(body, 2000)));
  if (!hit) return null;
  return {
    source: RECEIPT_WORDS.test(subject) ? "receipt" : "email",
    text: head(`${subject}\n${body}`, 8000),
    receivedAt: Number.isFinite(m.date) ? m.date : Date.now(),
    sender: m.from?.email ?? "",
  };
}

/** A new mail's text for the package watchers, or null. */
export function mailForShipping(m: Pick<NewMail, "subject" | "text">): string | null {
  const subject = m.subject ?? "";
  const text = m.text ?? "";
  if (!SHIP_WORDS.test(subject) && !SHIP_WORDS.test(head(text, 4000))) return null;
  return head(`${subject}\n${text}`, 20_000);
}

/** A phone notification that looks like a shipping update (a carrier's or a shop's app), as text, or null. */
export function phoneShippingText(n: { title?: unknown; text?: unknown }): string | null {
  const t = `${typeof n.title === "string" ? n.title : ""}\n${typeof n.text === "string" ? n.text : ""}`.trim();
  return t && SHIP_WORDS.test(t) ? head(t, 2000) : null;
}

export interface MailBridgeSinks {
  money(i: TransactionInput): Promise<unknown> | unknown;
  shipping(text: string): unknown;
  log?: { debug(msg: string, meta?: Record<string, unknown>): void };
}

/** The onNewMail listener: each new message to the ledger and/or the watchers. Never throws. */
export function mailBridge(s: MailBridgeSinks): (m: NewMail) => Promise<void> {
  return async (m) => {
    try {
      const ship = mailForShipping(m);
      if (ship) s.shipping(ship);
    } catch (e) {
      s.log?.debug("mail to watchers failed", { err: String(e) });
    }
    try {
      const tx = mailForMoney(m);
      if (tx) await s.money(tx);
    } catch (e) {
      s.log?.debug("mail to money failed", { err: String(e) });
    }
  };
}
