/** The `money.import` request from the desktop: its fields checked, and the result it shows. */
import type { RpcMethods } from "@jarvis/protocol";
import type { MoneyService } from "./service.ts";

const str = (v: unknown) => (typeof v === "string" ? v : "");

export function importRequest(m: MoneyService, p: unknown): RpcMethods["money.import"]["result"] {
  const q = (p && typeof p === "object" ? p : {}) as Record<string, unknown>;
  const text = str(q.text);
  if (!text.trim() || text.length > 20_000_000) throw new Error("That file is empty or too large.");
  const mp = (q.mapping && typeof q.mapping === "object" ? q.mapping : {}) as Record<string, unknown>;
  const mapping =
    str(mp.date) && str(mp.description)
      ? { date: str(mp.date), description: str(mp.description), amount: str(mp.amount) || undefined, debit: str(mp.debit) || undefined, credit: str(mp.credit) || undefined }
      : undefined;
  const r = m.importStatement(str(q.name) || "statement.csv", text, mapping, q.positive === "out" || q.positive === "in" ? q.positive : undefined);
  return { added: r.added, merged: r.merged, skipped: r.skipped, ...(r.errors ? { errors: r.errors } : {}), ...(r.needsMapping ? { needsMapping: r.needsMapping } : {}), ...(r.needsSign ? { needsSign: r.needsSign } : {}) };
}
