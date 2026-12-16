/**
 * The ledger's tools. Reading is safe (but merchant names and statement text are outside text: `untrusted`);
 * anything that changes the ledger, the profile or writes a file is risky.
 *
 * The model sees one tool, `money` (a dispatcher, like a paired PC's): its short text keeps the local model's
 * prompt within budget. Each call routes to a hidden `money_<tool>` def whose own risk, `untrusted`, confirmation
 * and activity apply unchanged.
 */
import fs from "node:fs";
import path from "node:path";
import type { Db } from "../db.ts";
import type { MoneyBill, MoneyTx, MoneyTxKind } from "@jarvis/protocol";
import { defineTool, ToolError, type ToolContext, type ToolDef, type ToolResult } from "../tools/types.ts";
import { chartVisual } from "../tools/data/visuals.ts";
import { extractPdf } from "../docs/extract.ts";
import { categoriesFor, CATEGORIES } from "./categories.ts";
import { fmtMoney, type Cadence } from "./detect.ts";
import { findDate, parseManual } from "./parse.ts";
import { monthOf, type MoneyService } from "./service.ts";
import { draftLetter, fillForm, listFields } from "./forms.ts";
import { budgetLine, budgetPct, wholeMoney } from "./budgets.ts";

const DAY = 86400_000;
const LEDGER = "your bank alerts, statements and receipts";
const MAX_FILE = 20 * 1024 * 1024;

const money = (n: number, cur = "USD") => fmtMoney(Math.round(n * 100), cur);
const day = (t: number) => new Date(t).toLocaleDateString("en-US", { month: "short", day: "numeric" });

/** "this month", "last month", "October", "2026-10", "this year", "last 30 days", "this week" → [from, to, label]. */
export function parsePeriod(p: string | undefined, now: number): [number, number, string] {
  const s = (p ?? "").toLowerCase().trim();
  const d = new Date(now);
  const mStart = (y: number, m: number) => new Date(y, m, 1).getTime();
  if (!s || /^(this|current) month$|^month$/.test(s)) return [mStart(d.getFullYear(), d.getMonth()), now + 1, "this month"];
  if (/^(last|previous) month$/.test(s)) return [mStart(d.getFullYear(), d.getMonth() - 1), mStart(d.getFullYear(), d.getMonth()), "last month"];
  if (/^(this|current) year$|^year$|^ytd$|^year to date$/.test(s)) return [new Date(d.getFullYear(), 0, 1).getTime(), now + 1, "this year"];
  if (/^last year$/.test(s)) return [new Date(d.getFullYear() - 1, 0, 1).getTime(), new Date(d.getFullYear(), 0, 1).getTime(), "last year"];
  if (/^(this )?week$/.test(s)) {
    const start = new Date(d.getFullYear(), d.getMonth(), d.getDate() - ((d.getDay() + 6) % 7)).getTime();
    return [start, now + 1, "this week"];
  }
  if (/^last week$/.test(s)) {
    const start = new Date(d.getFullYear(), d.getMonth(), d.getDate() - ((d.getDay() + 6) % 7) - 7).getTime();
    return [start, start + 7 * DAY, "last week"];
  }
  if (/^today$/.test(s)) return [new Date(d.toDateString()).getTime(), now + 1, "today"];
  const n = /^(?:last|past) (\d{1,3}) days?$/.exec(s);
  if (n) return [now - Number(n[1]) * DAY, now + 1, `the last ${n[1]} days`];
  const ym = /^(20\d{2})-(\d{2})$/.exec(s);
  if (ym) return [mStart(Number(ym[1]), Number(ym[2]) - 1), mStart(Number(ym[1]), Number(ym[2])), s];
  const names = ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"];
  const mi = names.findIndex((x) => s.startsWith(x.slice(0, 3)));
  if (mi >= 0) {
    const yr = /20\d{2}/.exec(s)?.[0];
    const y = yr ? Number(yr) : mi > d.getMonth() ? d.getFullYear() - 1 : d.getFullYear();
    return [mStart(y, mi), mStart(y, mi + 1), `${names[mi][0].toUpperCase()}${names[mi].slice(1)}${yr ? ` ${yr}` : ""}`];
  }
  throw new ToolError(`I don't know the period "${p}". Say this month, last month, a month's name, this year, or last N days.`);
}

function txLine(t: MoneyTx): string {
  const bits = [`${day(t.at)}`, money(t.amount, t.currency), t.merchant || "(no merchant)", t.category];
  if (t.status === "pending") bits.push("pending");
  if (t.kind !== "purchase") bits.push(t.kind);
  if (t.account) bits.push(`card ${t.account}`);
  if (t.tax) bits.push("tax");
  if (t.receiptId) bits.push("receipt");
  if (t.flags?.length) bits.push(`flagged: ${t.flags.join(", ")}`);
  return `- [${t.id}] ${bits.join(" · ")}`;
}

function billLine(b: MoneyBill): string {
  const per = { weekly: "a week", monthly: "a month", quarterly: "a quarter", yearly: "a year" }[b.cadence];
  const change = b.previousAmount ? ` (was ${money(b.previousAmount, b.currency)})` : "";
  return `- [${b.id}] ${b.name}: ${money(b.amount, b.currency)} ${per}${change}, next ${day(b.nextDue)} · ${b.category} · ${b.origin === "detected" ? "found from charges" : "added by you"}`;
}

interface Att {
  name: string;
  mime: string;
  kind: string;
  text: string | null;
  data: Uint8Array | null;
}

/** A file attached in this chat (by name, else the latest one). */
function attachment(db: Db, conversationId: string, name?: string): Att {
  const rows = db.all<Att>("SELECT name, mime, kind, text, data FROM attachments WHERE conversation_id = ? ORDER BY rowid DESC LIMIT 30", conversationId);
  if (!rows.length) throw new ToolError("No file is attached in this chat. Attach it, or give its path.");
  const want = name?.toLowerCase().trim();
  const hit = want ? (rows.find((r) => r.name.toLowerCase() === want) ?? rows.find((r) => r.name.toLowerCase().includes(want))) : rows[0];
  if (!hit) throw new ToolError(`No attachment called "${name}". Attached: ${rows.map((r) => r.name).join(", ")}.`);
  return hit;
}

/** A file on this PC (no network paths, at most 20 MB). */
function localFile(p: string): { name: string; data: Buffer } {
  const f = p.trim().replace(/^"|"$/g, "");
  if (f.startsWith("\\\\") || f.startsWith("//")) throw new ToolError("Network paths aren't allowed.");
  if (!path.isAbsolute(f)) throw new ToolError("Give the file's full path.");
  let st: fs.Stats;
  try {
    st = fs.statSync(f);
  } catch {
    throw new ToolError(`There's no file at ${f}.`);
  }
  if (!st.isFile()) throw new ToolError(`${f} isn't a file.`);
  if (st.size > MAX_FILE) throw new ToolError("That file is larger than 20 MB.");
  return { name: path.basename(f), data: fs.readFileSync(f) };
}

const CADENCES: Cadence[] = ["weekly", "monthly", "quarterly", "yearly"];

export function moneyTools(m: MoneyService, db: Db): ToolDef[] {
  const spending = defineTool<{ period?: string; category?: string; merchant?: string; compare?: boolean; chart?: boolean }>({
    name: "money_spending",
    description:
      "How much the user spent, from Argus's local ledger (card alerts, statements, receipts, what they told you): a total for a period, by category or for a merchant, " +
      'and month-over-month changes (compare). "How much did I spend on food this month" → category "food". chart=true shows a chart in the chat. Spending excludes card payments, transfers and income; refunds subtract.',
    parameters: {
      type: "object",
      properties: {
        period: { type: "string", description: 'e.g. "this month" (default), "last month", "October", "2026-10", "this year", "last 30 days".' },
        category: { type: "string", description: `Optional: ${CATEGORIES.join(", ")}; "food" = Groceries + Dining, "bills" = housing, utilities, insurance, subscriptions.` },
        merchant: { type: "string" },
        compare: { type: "boolean", description: "Month over month: the last 6 months for this category/merchant (or all spending)." },
        chart: { type: "boolean" },
      },
    },
    risk: "safe",
    untrusted: LEDGER,
    label: () => "Looking at your spending",
    async run(a) {
      const now = m.now();
      const cats = a.category ? categoriesFor(a.category) : undefined;
      const what = [a.category ? `on ${a.category}` : "", a.merchant ? `at ${a.merchant}` : ""].filter(Boolean).join(" ");
      if (a.compare) {
        const months: { m: string; total: number }[] = [];
        const cur = monthOf(now);
        for (let i = 5; i >= 0; i--) {
          const d = new Date(now);
          const mm = monthOf(new Date(d.getFullYear(), d.getMonth() - i, 1).getTime());
          const [f, t] = m.monthRange(mm);
          months.push({ m: mm, total: m.spending(f, Math.min(t, mm === cur ? now + 1 : t), cats, a.merchant).total });
        }
        const cfg = m.config();
        const label = (x: string) => new Date(`${x}-15T12:00:00`).toLocaleDateString("en-US", { month: "short" });
        const last = months[months.length - 1];
        const prev = months[months.length - 2];
        const diff = last.total - prev.total;
        const lines = months.map((x) => `${label(x.m)}: ${money(x.total, cfg.currency)}`);
        const text = `Spending ${what || "overall"} by month (this month so far): ${lines.join(", ")}. Change from last month: ${diff >= 0 ? "+" : "-"}${money(Math.abs(diff), cfg.currency)}${prev.total ? ` (${diff >= 0 ? "+" : ""}${Math.round((diff / prev.total) * 100)}%)` : ""}.`;
        const out: ToolResult = { text };
        if (a.chart !== false) out.visual = chartVisual({ type: "bar", title: `Spending ${what || "by month"}`.trim(), labels: months.map((x) => label(x.m)), series: [{ name: "Spent", values: months.map((x) => Math.round(x.total * 100) / 100) }], unit: cfg.currency === "USD" ? "$" : cfg.currency });
        return out;
      }
      const [from, to, label] = parsePeriod(a.period, now);
      const s = m.spending(from, to, cats, a.merchant);
      if (!s.count) return `No spending ${what} ${label} in the ledger${m.transactions({ limit: 1 }).length ? "" : " (it's empty: import a statement or turn on card alerts from the phone)"}.`;
      const top = (a.merchant ? s.byCategory : a.category ? s.byMerchant : s.byCategory).slice(0, 8);
      const others = s.others.map((x) => money(x.amount, x.currency)).join(", ");
      const text = top.length
        ? `Spent ${money(s.total, s.currency)} ${what} ${label} (${s.count} transaction${s.count === 1 ? "" : "s"}${others ? ", other currencies included" : ""}). ${a.category && !a.merchant ? "By merchant" : "By category"}: ${top.map((x) => `${x.name} ${money(x.amount, s.currency)}`).join(", ")}.${others ? ` Also spent in other currencies, not in that total: ${others}.` : ""}`
        : `Spent ${others || money(s.total, s.currency)} ${what} ${label} (${s.count} transaction${s.count === 1 ? "" : "s"})${others ? `, nothing in ${s.currency}` : ""}.`;
      const out: ToolResult = { text };
      if (a.chart && top.length) out.visual = chartVisual({ type: "bar", title: `Spending ${label}`, labels: top.map((x) => x.name), series: [{ name: "Spent", values: top.map((x) => x.amount) }], unit: s.currency === "USD" ? "$" : s.currency });
      return out;
    },
  });

  const transactions = defineTool<{ query?: string; category?: string; period?: string; flagged?: boolean; tax?: boolean; limit?: number }>({
    name: "money_transactions",
    description: "List transactions in the local ledger (newest first) with their ids: search by merchant, category or period; flagged=true for unusual charges; tax=true for tax-tagged ones.",
    parameters: {
      type: "object",
      properties: {
        query: { type: "string", description: "Merchant or note text." },
        category: { type: "string" },
        period: { type: "string", description: 'e.g. "this month", "last 30 days" (default: all).' },
        flagged: { type: "boolean" },
        tax: { type: "boolean" },
        limit: { type: "integer", description: "Default 15, at most 50." },
      },
    },
    risk: "safe",
    untrusted: LEDGER,
    label: () => "Looking at your transactions",
    async run(a) {
      const range = a.period ? parsePeriod(a.period, m.now()) : null;
      const list = m.transactions({ query: a.query, categories: a.category ? categoriesFor(a.category) : undefined, from: range?.[0], to: range?.[1], flagged: a.flagged, tax: a.tax, limit: Math.min(50, a.limit ?? 15) });
      if (!list.length) return "No matching transactions in the ledger.";
      const flags = a.flagged ? m.flags().filter((f) => list.some((t) => t.id === f.txId)) : [];
      return `${list.map(txLine).join("\n")}${flags.length ? `\nWhy flagged:\n${flags.map((f) => `- ${f.text}`).join("\n")}` : ""}`;
    },
  });

  const bills = defineTool<{ action?: "list" | "add" | "remove"; name?: string; amount?: number; cadence?: string; day?: number; month?: number; category?: string }>({
    name: "money_bills",
    description:
      'Bills and subscriptions: list them (found from repeated charges, or added) with next due dates and the monthly total; add one the user tells you ("my rent is $1,200 on the 1st": name Rent, amount 1200, cadence monthly, day 1; ' +
      '"my annual Example Cloud is $99 on March 3": cadence yearly, month 3, day 3); or remove one. Argus reminds before each is due.',
    parameters: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["list", "add", "remove"], description: "Default list." },
        name: { type: "string" },
        amount: { type: "number" },
        cadence: { type: "string", enum: CADENCES },
        day: { type: "integer", description: "Day of the month it's due (weekly: 0 = Sunday … 6 = Saturday)." },
        month: { type: "integer", description: "Yearly bills: the month, 1-12." },
        category: { type: "string" },
      },
    },
    risk: "safe",
    untrusted: LEDGER,
    check: (a) => (a.action === "add" || a.action === "remove" ? { risk: "risky" } : undefined),
    label: (a) => (a.action === "add" ? `Adding ${a.name ?? "a bill"}` : a.action === "remove" ? `Removing ${a.name ?? "a bill"}` : "Checking your bills"),
    confirm: (a) => ({
      title: a.action === "remove" ? `Stop tracking ${a.name}?` : `Track ${a.name}?`,
      detail: a.action === "remove" ? "Argus stops reminding you about it." : `${money(Number(a.amount ?? 0))} ${a.cadence ?? "monthly"}${a.day ? `, on day ${a.day}` : ""}. Argus reminds you before it's due.`,
    }),
    async run(a) {
      if (a.action === "add") {
        if (!a.name || !a.amount) throw new ToolError("A bill needs a name and an amount.");
        const cad = CADENCES.includes(a.cadence as Cadence) ? (a.cadence as Cadence) : "monthly";
        const b = m.addBill({ name: a.name, amount: a.amount, cadence: cad, day: a.day, month: a.month, category: a.category });
        return { text: `Tracking ${b.name}: ${money(b.amount, b.currency)} ${b.cadence}, next due ${day(b.nextDue)}. I'll remind you ${b.remindDays} day${b.remindDays === 1 ? "" : "s"} before.`, summary: `Added the bill ${b.name}` };
      }
      if (a.action === "remove") {
        if (!a.name) throw new ToolError("Which bill?");
        const b = m.removeBill(a.name);
        if (!b) throw new ToolError(`No bill called "${a.name}". Use money_bills to list them.`);
        return { text: `Stopped tracking ${b.name}.`, summary: `Removed the bill ${b.name}` };
      }
      const list = m.bills();
      if (!list.length) return "No bills or subscriptions yet. They're found from repeated charges once there's some history, or tell me one (\"my rent is $1,200 on the 1st\").";
      const cur = list[0].currency;
      return { text: `${list.map(billLine).join("\n")}\nAbout ${money(m.monthlyBillsTotal(), cur)} a month in all.`, noActivity: true };
    },
  });

  const budgets = defineTool<{ action?: "list" | "set" | "remove"; category?: string; amount?: number }>({
    name: "money_budgets",
    description:
      "Monthly spending budgets per category, with this month's spending against each. set: \"dining $300 a month\" → category Dining, amount 300 (setting one again changes it); " +
      '"food" covers Groceries + Dining, as in the spending questions. remove: stop one. list (default). Argus tells the user once when one reaches 80% and once at 100% each month.',
    parameters: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["list", "set", "remove"], description: "Default list." },
        category: { type: "string", description: `e.g. Dining, Groceries, food, Fuel; or the user's own category.` },
        amount: { type: "number", description: "set: the monthly limit." },
      },
    },
    risk: "safe",
    check: (a) => (a.action === "set" || a.action === "remove" ? { risk: "risky" } : undefined),
    label: (a) => (a.action === "set" ? `Setting a ${a.category ?? ""} budget`.replace(/\s+/g, " ") : a.action === "remove" ? `Removing the ${a.category ?? ""} budget`.replace(/\s+/g, " ") : "Checking your budgets"),
    confirm: (a) => (a.action === "remove" ? { title: `Stop the ${a.category} budget?`, detail: "Argus stops counting spending against it." } : { title: `Budget ${money(Number(a.amount ?? 0))} a month for ${a.category}?`, detail: "Argus tells you at 80% and 100%." }),
    async run(a) {
      const cur = m.config().currency;
      if (a.action === "set") {
        if (!a.category) throw new ToolError("Which category is the budget for?");
        if (!a.amount || !Number.isFinite(a.amount) || a.amount <= 0) throw new ToolError("How much a month?");
        let b;
        try {
          b = m.setBudget(a.category, a.amount);
        } catch (e) {
          throw new ToolError((e as Error).message);
        }
        const covers = b.categories.length > 1 || b.categories[0] !== b.name ? ` (${b.categories.join(" + ")})` : "";
        const left = b.limit - b.spent;
        return {
          text: `Budget set: ${b.name}${covers}, ${money(b.limit, cur)} a month. Spent so far this month: ${money(Math.max(0, b.spent), cur)} (${Math.round(budgetPct(b) * 100)}%), ${left >= 0 ? `${money(left, cur)} left` : `${money(-left, cur)} over`}.`,
          summary: `Set a ${b.name} budget of ${wholeMoney(b.limit, cur)} a month`,
        };
      }
      if (a.action === "remove") {
        if (!a.category) throw new ToolError("Which budget?");
        const b = m.removeBudget(a.category);
        if (!b) throw new ToolError(`No budget for "${a.category}". Budgets: ${m.budgets().map((x) => x.name).join(", ") || "none"}.`);
        return { text: `Stopped the ${b.name} budget.`, summary: `Removed the ${b.name} budget` };
      }
      const list = m.budgets();
      if (!list.length) return { text: 'No budgets yet. Set one by category ("dining $300 a month").', noActivity: true };
      return {
        text: list
          .map((b) => {
            const left = b.limit - b.spent;
            return `- ${budgetLine(b)} ${left >= 0 ? `${wholeMoney(left, b.currency)} left` : `${wholeMoney(-left, b.currency)} over`}.${b.categories.length > 1 ? ` Counts ${b.categories.join(" + ")}.` : ""}`;
          })
          .join("\n"),
        noActivity: true,
      };
    },
  });

  const record = defineTool<{ action?: "add" | "recategorize" | "tax" | "untax" | "delete" | "dismiss_flag"; text?: string; amount?: number; merchant?: string; category?: string; date?: string; kind?: string; id?: string; note?: string }>({
    name: "money_record",
    description:
      'Change the local ledger. add: a purchase the user tells you about ("I spent $12 on lunch": amount 12, merchant "Lunch" or the shop, category Dining; refunds kind "refund"). ' +
      "recategorize: set a transaction's category by id (learned for that merchant, its other charges move too). tax / untax: tag for taxes. delete: remove one. dismiss_flag: the user says an unusual charge is fine (id of the transaction).",
    parameters: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["add", "recategorize", "tax", "untax", "delete", "dismiss_flag"], description: "Default add." },
        text: { type: "string", description: "add: the user's words, if no amount is given." },
        amount: { type: "number" },
        merchant: { type: "string" },
        category: { type: "string", description: "e.g. Dining, Groceries, Fuel" },
        date: { type: "string", description: 'YYYY-MM-DD or "yesterday" (default now).' },
        kind: { type: "string", enum: ["purchase", "refund", "income"], description: "purchase = spent (default)" },
        id: { type: "string", description: "Transaction id (tx_…) from money_transactions." },
        note: { type: "string" },
      },
    },
    risk: "risky",
    label: (a) => (a.action && a.action !== "add" ? "Updating your ledger" : "Adding to your ledger"),
    confirm: (a) => {
      if (!a.action || a.action === "add") return { title: `Add ${a.amount !== undefined ? money(a.amount) : "a purchase"}${a.merchant ? ` at ${a.merchant}` : ""} to your ledger?`, detail: [a.category, a.date, a.note].filter(Boolean).join(" · ") || (a.text ?? "") };
      return { title: { recategorize: `Move it to ${a.category}?`, tax: "Tag it for taxes?", untax: "Remove the tax tag?", delete: "Delete this transaction?", dismiss_flag: "Mark this charge as fine?" }[a.action], detail: a.id ?? "" };
    },
    async run(a, ctx) {
      const action = a.action ?? "add";
      if (action === "add") {
        const now = m.now();
        const parsed = a.amount === undefined && a.text ? parseManual(a.text, now, m.config().currency) : null;
        const amount = a.amount ?? parsed?.amount;
        if (amount === undefined || !Number.isFinite(amount) || amount === 0) throw new ToolError("How much was it?");
        const at = a.date ? (/^yesterday$/i.test(a.date.trim()) ? now - DAY : (findDate(a.date, now) ?? now)) : (parsed?.at ?? now);
        const kind: MoneyTxKind = a.kind === "refund" || a.kind === "income" ? a.kind : parsed?.kind ?? "purchase";
        const t = m.addManual({ amount: Math.abs(amount), merchant: a.merchant ?? parsed?.merchant ?? "", category: a.category, at, kind, note: a.note, hint: [a.text, ctx.userText].filter(Boolean).join(" ") });
        return { text: `Added: ${money(Math.abs(t.amount), t.currency)} ${t.kind === "purchase" ? "" : `(${t.kind}) `}${t.merchant ? `at ${t.merchant} ` : ""}in ${t.category}, ${day(t.at)}. [${t.id}]`, summary: `Added ${money(Math.abs(t.amount), t.currency)}${t.merchant ? ` at ${t.merchant}` : ""} to the ledger` };
      }
      if (!a.id) throw new ToolError("Which transaction? Give its id from money_transactions.");
      if (!m.tx(a.id)) throw new ToolError("That transaction isn't in the ledger.");
      if (action === "dismiss_flag") {
        m.dismissFlag(a.id);
        return "Marked as fine.";
      }
      if (action === "recategorize") {
        if (!a.category) throw new ToolError("Which category?");
        const r = m.updateTx(a.id, { category: a.category });
        return `Moved to ${a.category}${r.moved ? `, with ${r.moved} other charge${r.moved === 1 ? "" : "s"} from the same merchant` : ""}. New charges there will go to ${a.category} too.`;
      }
      if (action === "tax" || action === "untax") {
        m.updateTx(a.id, { tax: action === "tax" });
        return action === "tax" ? "Tagged for taxes." : "Tax tag removed.";
      }
      m.updateTx(a.id, { delete: true });
      return "Deleted.";
    },
  });

  const importTool = defineTool<{ path?: string; attachment?: string; mapping?: { date?: string; amount?: string; debit?: string; credit?: string; description?: string }; positive?: string }>({
    name: "money_import",
    description:
      "Import a bank or card statement (CSV, OFX or QFX) into the local ledger, from a file path on this PC or a file attached in this chat. Rows already seen in card alerts merge; re-importing the same file adds nothing. " +
      "If the CSV's columns aren't recognized it lists them: call again with mapping (column names for date, description, and amount or debit/credit). " +
      "If it asks which way the money went, ask the user and call again with positive (never guess it).",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string" },
        attachment: { type: "string", description: "Name of a file attached in this chat." },
        mapping: { type: "object", properties: { date: { type: "string" }, description: { type: "string" }, amount: { type: "string" }, debit: { type: "string" }, credit: { type: "string" } } },
        positive: { type: "string", enum: ["out", "in"], description: "What a positive amount means in this file, as the user said: out = money they spent, in = money they received." },
      },
    },
    risk: "risky",
    untrusted: "a statement file",
    timeoutMs: 60_000,
    label: () => "Importing a statement",
    async run(a, ctx: ToolContext) {
      let name: string;
      let text: string;
      if (a.path) {
        const f = localFile(a.path);
        name = f.name;
        text = f.data.toString("utf8");
      } else {
        const at = attachment(db, ctx.conversationId, a.attachment);
        name = at.name;
        text = at.text ?? (at.data ? Buffer.from(at.data).toString("utf8") : "");
      }
      if (!text.trim()) throw new ToolError(`${name} has no readable text.`);
      const map = a.mapping?.date && a.mapping?.description ? { date: a.mapping.date, description: a.mapping.description, amount: a.mapping.amount, debit: a.mapping.debit, credit: a.mapping.credit } : undefined;
      const r = m.importStatement(name, text, map, a.positive === "out" || a.positive === "in" ? a.positive : undefined);
      if (r.needsMapping) return `I couldn't tell which columns are which in ${name}. Its columns: ${r.needsMapping.join(", ")}. Ask the user which are the date, the description, and the amount (or debit and credit), then call again with mapping.`;
      if (r.needsSign) {
        const q = r.needsSign;
        const spent = q.amount > 0 ? "out" : "in";
        const got = q.amount > 0 ? "in" : "out";
        return `Nothing imported yet: ${name} doesn't say whether its positive amounts are money spent or money received. Ask the user about one row: "${q.description}", ${q.amount.toFixed(2)}, on ${new Date(q.at).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" })}: did they spend it or receive it? Then call again${map ? " with the same mapping and" : " with"} positive "${spent}" if they spent it, "${got}" if they received it. Don't decide it yourself.`;
      }
      const bills = m.bills().filter((b) => b.origin === "detected").length;
      return { text: `Imported ${name}: ${r.added} new, ${r.merged} matched ones already seen, ${r.skipped} already imported${r.errors ? `, ${r.errors} rows unreadable` : ""}.${r.flagged ? ` ${r.flagged} flagged as unusual.` : ""}${bills ? ` ${bills} recurring charges found as bills.` : ""}`, summary: `Imported ${r.added} transactions from ${name}` };
    },
  });

  const receipt = defineTool<{ attachment?: string; path?: string; merchant?: string; date?: string; total?: number; tax?: boolean; category?: string }>({
    name: "money_receipt",
    description:
      "Save a receipt (an image or PDF attached in this chat or shared from the phone, or a file path) into the receipts folder (a folder per month), named by date, merchant and total, and link it to the matching charge in the ledger (or add one). " +
      "For an image, read the merchant, date and total yourself and pass them. tax=true tags it for taxes.",
    parameters: {
      type: "object",
      properties: {
        attachment: { type: "string", description: "Attached file name (default: the latest)." },
        path: { type: "string" },
        merchant: { type: "string" },
        date: { type: "string", description: "YYYY-MM-DD" },
        total: { type: "number" },
        tax: { type: "boolean" },
        category: { type: "string" },
      },
    },
    risk: "risky",
    untrusted: "a receipt",
    timeoutMs: 60_000,
    label: () => "Saving a receipt",
    async run(a, ctx) {
      let name: string;
      let data: Buffer;
      let text: string | undefined;
      if (a.path) {
        const f = localFile(a.path);
        name = f.name;
        data = f.data;
        if (/\.pdf$/i.test(name)) text = (await extractPdf(data).catch(() => ({ text: "" }))).text;
        else if (/\.(txt|eml|html?)$/i.test(name)) text = data.toString("utf8");
      } else {
        const at = attachment(db, ctx.conversationId, a.attachment);
        if (at.data) {
          name = at.name;
          data = Buffer.from(at.data);
        } else if (at.text) {
          // Documents attached in chat keep only their text: the receipt is saved as that text.
          name = at.name.replace(/\.[a-z0-9]+$/i, "") + ".txt";
          data = Buffer.from(at.text, "utf8");
          text = at.text;
        } else throw new ToolError(`${at.name} has nothing I can save.`);
      }
      // A picture or a scan without a text layer: Windows' OCR reads it when the model didn't give merchant and total.
      let merchant = a.merchant;
      if ((!a.merchant || a.total === undefined) && (text ?? "").replace(/\[Page \d+\]|\s/g, "").length < 20) {
        const o = await m.receiptOcr(name, data);
        if (o) {
          text = o.text;
          merchant ??= o.merchant;
        }
      }
      const at = a.date ? (findDate(a.date, m.now()) ?? undefined) : undefined;
      const r = m.saveReceipt({ data, name, text, merchant, at, total: a.total, tax: a.tax, category: a.category });
      const link = r.linked === "matched" ? " Linked to the matching charge." : r.linked === "added" ? " Added it to the ledger." : " No total, so it isn't in the ledger.";
      return { text: `Saved as ${r.receipt.path}.${link}${r.receipt.tax ? " Tagged for taxes." : ""}`, summary: `Saved a receipt from ${r.receipt.merchant}` };
    },
  });

  const details = defineTool<{ action?: "show" | "set" | "remove"; fields?: { key: string; value: string }[]; keys?: string[] }>({
    name: "money_details",
    description:
      'The user\'s "my details" profile, kept on this PC for filling forms and letters: name, address, phone, email, date of birth, employer and any other field they choose. ' +
      "show (default), set fields, or remove keys. Card numbers, bank account numbers, passwords, PINs and ID numbers are refused: never ask for them.",
    parameters: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["show", "set", "remove"] },
        fields: { type: "array", description: 'set: e.g. [{"key": "Name", "value": "Sam Example"}, {"key": "Address", "value": "1 Example Street"}]', items: { type: "object", properties: { key: { type: "string" }, value: { type: "string" } }, required: ["key", "value"] } },
        keys: { type: "array", items: { type: "string" } },
      },
    },
    risk: "safe",
    check: (a) => (a.action === "set" || a.action === "remove" ? { risk: "risky" } : undefined),
    label: (a) => (a.action === "set" || a.action === "remove" ? "Updating your details" : "Reading your details"),
    async run(a) {
      if (a.action === "set" || a.action === "remove") {
        const set = a.action === "set" ? Object.fromEntries((a.fields ?? []).map((f) => [String(f.key), String(f.value)])) : {};
        try {
          const p = m.updateProfile(set, a.action === "remove" ? (a.keys ?? (a.fields ?? []).map((f) => f.key)) : []);
          return { text: `Saved. Your details now have: ${p.fields.map((f) => f.key).join(", ") || "nothing"}.`, summary: "Updated your details" };
        } catch (e) {
          throw new ToolError((e as Error).message);
        }
      }
      const p = m.profile();
      if (!p.fields.length) return { text: "No details saved yet. They're in Settings → My details, or tell me (name, address…).", noActivity: true };
      return { text: p.fields.map((f) => `${f.key}: ${f.value}`).join("\n"), noActivity: true };
    },
  });

  const form = defineTool<{ path: string; values?: { field: string; value: string }[]; list_only?: boolean }>({
    name: "money_fill_form",
    description:
      "Fill a PDF form's fields from the user's details (details) and any values you give, saving a NEW draft copy (in the drafts folder) for the user to check. Never submits anything. " +
      "list_only=true lists the form's fields first. Values for fields the profile doesn't cover go in values (by field name).",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "The PDF's full path on this PC." },
        values: { type: "array", description: "Values for fields the profile doesn't cover.", items: { type: "object", properties: { field: { type: "string" }, value: { type: "string" } }, required: ["field", "value"] } },
        list_only: { type: "boolean" },
      },
      required: ["path"],
    },
    risk: "risky",
    untrusted: "a PDF form",
    timeoutMs: 60_000,
    label: () => "Filling a form",
    async run(a) {
      const f = localFile(a.path);
      if (!/\.pdf$/i.test(f.name)) throw new ToolError("That isn't a PDF.");
      if (a.list_only) {
        const fields = await listFields(f.data);
        if (!fields.length) return "That PDF has no fillable fields. I can draft a letter instead.";
        return fields.map((x) => `- ${x.name} (${x.type}${x.options ? `: ${x.options.join(" / ")}` : ""})${x.value ? ` = ${x.value}` : ""}`).join("\n");
      }
      const r = await fillForm(f.data, { values: Object.fromEntries((a.values ?? []).map((v) => [v.field, v.value])), profile: m.profile().fields, outDir: m.config().draftsDir, baseName: f.name.replace(/\.pdf$/i, "") });
      return {
        text: `Draft saved: ${r.path}. Filled ${r.filled.length} field${r.filled.length === 1 ? "" : "s"}${r.filled.length ? ` (${r.filled.map((x) => x.name).slice(0, 15).join(", ")})` : ""}.${r.empty.length ? ` Left empty: ${r.empty.slice(0, 20).join(", ")}.` : ""} Nothing was submitted; the user should check it.`,
        summary: `Filled a draft of ${f.name}`,
      };
    },
  });

  const letter = defineTool<{ title: string; to?: string; subject?: string; body: string }>({
    name: "money_letter",
    description:
      "Write a routine admin letter or application as a draft (a .txt to edit and a .pdf to print, in the drafts folder), with the user's name and address from their details at the top. " +
      "You write the body (and sign-off if wanted). Never sent or submitted.",
    parameters: {
      type: "object",
      properties: {
        title: { type: "string", description: 'File name, e.g. "Letter to Example Water".' },
        to: { type: "string", description: "Recipient name and address, one line each." },
        subject: { type: "string" },
        body: { type: "string" },
      },
      required: ["title", "body"],
    },
    risk: "risky",
    label: () => "Drafting a letter",
    async run(a) {
      if (!a.body?.trim()) throw new ToolError("The letter needs a body.");
      const r = await draftLetter({ profile: m.profile().fields, to: a.to, subject: a.subject, body: a.body, date: new Date(m.now()), outDir: m.config().draftsDir, title: a.title });
      return { text: `Draft saved: ${r.txtPath} (and ${path.basename(r.pdfPath)} to print). Nothing was sent.`, summary: `Drafted ${a.title}` };
    },
  });

  const inner = [spending, transactions, bills, budgets, record, importTool, receipt, details, form, letter] as ToolDef[];
  for (const t of inner) t.hidden = true;
  return [moneyDispatch(inner.map((t) => t.name.replace(/^money_/, ""))), ...inner];
}

export const MONEY_DESCRIPTION =
  "The user's money ledger and admin paperwork. tool + args: " +
  "spending {period, category, merchant, compare, chart} (\"food this month\": category food); transactions {query, category, period, flagged}; " +
  "bills {action list|add|remove, name, amount, cadence, day, month} (\"rent $1200 on the 1st\"); budgets {action list|set|remove, category, amount} (\"dining $300\"); " +
  "record {action add|recategorize|tax|delete|dismiss_flag, amount, merchant, category, date, kind, id} (\"I spent $12 on lunch\"); " +
  "import {path|attachment} (statement); receipt {attachment|path, merchant, date, total, tax}; " +
  "details {action show|set|remove, fields [{key, value}]} (never card numbers); fill_form {path, values [{field, value}], list_only}; letter {title, to, subject, body}.";

/** The one model-facing tool: `tool` picks the hidden money_<tool>, `args` (or the other keys) are its arguments. */
function moneyDispatch(names: string[]): ToolDef {
  const norm = (s: string) => s.toLowerCase().trim().replace(/[\s-]+/g, "_").replace(/^money_/, "");
  return {
    name: "money",
    description: MONEY_DESCRIPTION,
    parameters: { type: "object", properties: { tool: { type: "string", enum: names }, args: { type: "object" } }, required: ["tool"] },
    risk: "safe",
    label: () => "Looking at your money",
    route(raw) {
      let a: unknown = raw;
      if (typeof a === "string") {
        try {
          a = JSON.parse(a);
        } catch {}
      }
      if (!a || typeof a !== "object" || Array.isArray(a)) throw new ToolError(`Say which money tool (${names.join(", ")}) and its args.`);
      const { tool, args, ...rest } = a as Record<string, unknown>;
      const t = norm(String(tool ?? ""));
      const alias: Record<string, string> = { save_receipt: "receipt", my_details: "details", fill_pdf_form: "fill_form", draft_letter: "letter", add: "record", subscriptions: "bills", budget: "budgets" };
      const base = names.includes(t) ? t : alias[t];
      if (!base) throw new ToolError(`No money tool "${String(tool ?? "")}". Tools: ${names.join(", ")}.`);
      let inner: unknown = args;
      if (typeof inner === "string") {
        try {
          inner = JSON.parse(inner);
        } catch {}
      }
      if (inner === undefined || inner === null || inner === "") inner = rest;
      return { name: `money_${base}`, args: inner };
    },
    async run() {
      throw new ToolError("Say which money tool to use.");
    },
  };
}
