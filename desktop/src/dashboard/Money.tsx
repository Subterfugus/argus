import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { CalendarClock, ChevronLeft, ChevronRight, FileUp, Flag, Pencil, Plus, Receipt, Search, Trash2, X } from "lucide-react";
import type { MoneyBill, MoneyBudget, MoneyFlag, MoneyReceipt, MoneySummary, MoneyTx } from "@jarvis/protocol";
import { Button, IconButton, Select, TextInput, cx } from "@/components/ui";
import { onCoreEvent, rpc, rpcSafe, toast, useJarvis } from "@/lib/store";
import { pcName, useMainPc } from "./Satellite";
import { useNav } from "./Dashboard";
import "@/styles/money.css";

type Overview = { summary: MoneySummary; transactions: MoneyTx[]; bills: MoneyBill[]; flags: MoneyFlag[]; receipts: MoneyReceipt[]; budgets?: MoneyBudget[] };

const CATEGORIES = ["Groceries", "Dining", "Transport", "Fuel", "Shopping", "Rent & housing", "Utilities", "Subscriptions", "Entertainment", "Health", "Travel", "Insurance", "Education", "Gifts & donations", "Fees", "Income", "Transfers", "Other"];

const fmt = (n: number, cur = "USD") => {
  try {
    return new Intl.NumberFormat(undefined, { style: "currency", currency: cur }).format(n);
  } catch {
    return `${cur} ${n.toFixed(2)}`;
  }
};
/** A limit in whole units when it has no cents ("$300"). */
const fmtLimit = (n: number, cur = "USD") => {
  if (!Number.isInteger(n)) return fmt(n, cur);
  try {
    return new Intl.NumberFormat(undefined, { style: "currency", currency: cur, maximumFractionDigits: 0 }).format(n);
  } catch {
    return `${cur} ${n}`;
  }
};
const day = (t: number) => new Date(t).toLocaleDateString([], { month: "short", day: "numeric" });
const monthLabel = (m: string) => new Date(`${m}-15T12:00:00`).toLocaleDateString([], { month: "long", year: "numeric" });
const shift = (m: string, n: number) => {
  const [y = 2026, mo = 1] = m.split("-").map(Number);
  const d = new Date(y, mo - 1 + n, 1);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
};
const thisMonth = () => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
};
const PER: Record<MoneyBill["cadence"], string> = { weekly: "a week", monthly: "a month", quarterly: "a quarter", yearly: "a year" };

/** Money: the local ledger, spending by category, bills and subscriptions, unusual charges, receipts. */
export function MoneyView() {
  const conn = useJarvis((s) => s.conn);
  const [month, setMonth] = useState(thisMonth);
  const [data, setData] = useState<Overview | null>(null);
  const [loadErr, setLoadErr] = useState<string | null>(null);
  // On a PC connected to a main PC: the main PC's ledger (relayed).
  const main = useMainPc();
  const load = useCallback(() => {
    void rpc("money.overview", { month })
      .then((d) => (setData(d), setLoadErr(null)))
      .catch((e) => (setData(null), setLoadErr(e instanceof Error ? e.message : String(e))));
  }, [month]);
  useEffect(() => {
    if (conn !== "connected") return;
    load();
    return onCoreEvent((e) => {
      if (e.ev === "money.updated") load();
    });
  }, [conn, load]);

  const cur = data?.summary.currency ?? "USD";
  const [adding, setAdding] = useState<"tx" | "bill" | null>(null);
  return (
    <div className="page page--wide money">
      <header className="page__head">
        <div>
          <h1 className="view-title">Money</h1>
          <p className="page__sub">What you spend, from card alerts, statements and receipts. It stays on {pcName(main)}.</p>
          {loadErr && !data && <p className="settings__note settings__note--warn">{loadErr}</p>}
        </div>
        <div className="page__actions">
          <Button variant="primary" icon={<Plus size={15} />} aria-expanded={adding === "tx"} onClick={() => setAdding((a) => (a === "tx" ? null : "tx"))}>
            Add expense
          </Button>
          <Button icon={<CalendarClock size={15} />} aria-expanded={adding === "bill"} onClick={() => setAdding((a) => (a === "bill" ? null : "bill"))}>
            Add bill
          </Button>
          <ImportButton onDone={load} />
        </div>
      </header>

      {adding === "tx" && <AddExpense onDone={() => setAdding(null)} onSaved={load} />}
      {adding === "bill" && <AddBill onDone={() => setAdding(null)} onSaved={load} />}

      <div className="money__month">
        <IconButton size="sm" label="Previous month" icon={<ChevronLeft size={15} />} onClick={() => setMonth((m) => shift(m, -1))} />
        <h2>{monthLabel(month)}</h2>
        <IconButton size="sm" label="Next month" icon={<ChevronRight size={15} />} disabled={month >= thisMonth()} onClick={() => setMonth((m) => shift(m, 1))} />
        {data && (
          <p className="money__totals">
            <span className="num">{fmt(data.summary.total, cur)}</span> spent
            {data.summary.billsMonthly > 0 && (
              <>
                {" · "}bills and subscriptions about <span className="num">{fmt(data.summary.billsMonthly, cur)}</span> a month
              </>
            )}
          </p>
        )}
      </div>

      {data && data.flags.length > 0 && <Flags flags={data.flags} />}

      <div className="money__grid">
        <div className="money__col">
          <Categories summary={data?.summary ?? null} />
          {data && <Budgets budgets={data.budgets ?? []} current={month === thisMonth()} monthName={monthLabel(month)} />}
          <Months summary={data?.summary ?? null} />
          <Bills bills={data?.bills ?? []} />
          <Receipts receipts={data?.receipts ?? []} />
        </div>
        <Ledger txs={data?.transactions ?? null} currency={cur} />
      </div>
    </div>
  );
}

function Flags({ flags }: { flags: MoneyFlag[] }) {
  return (
    <section className="money__flags" aria-labelledby="money-flags">
      <h2 id="money-flags">Worth a look</h2>
      <ul role="list">
        {flags.slice(0, 8).map((f) => (
          <li key={f.id}>
            <Flag size={14} strokeWidth={1.8} aria-hidden="true" />
            <span className="money__flag-text">{f.text}</span>
            <span className="money__dim num">{day(f.at)}</span>
            <Button size="sm" onClick={() => void rpcSafe("money.dismissFlag", { id: f.id }, "Couldn't update that")}>
              It's fine
            </Button>
          </li>
        ))}
      </ul>
    </section>
  );
}

function Categories({ summary }: { summary: MoneySummary | null }) {
  const cats = summary?.categories ?? [];
  const max = Math.max(1, ...cats.map((c) => c.amount));
  return (
    <section className="act-card" aria-labelledby="money-cats">
      <header className="act-card__head">
        <h2 id="money-cats">By category</h2>
      </header>
      {!cats.length ? (
        <p className="act-card__empty">Nothing spent this month yet.</p>
      ) : (
        <ul className="money__bars" role="list">
          {cats.map((c) => (
            <li key={c.name}>
              <span className="money__bar-name">{c.name}</span>
              <span className="money__bar" aria-hidden="true">
                <span style={{ width: `${Math.max(0, (c.amount / max) * 100)}%` }} />
              </span>
              <span className="num">{fmt(c.amount, summary!.currency)}</span>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

/** Budget choices: the spending categories, plus "Food" (Groceries + Dining, as Argus's spending questions count it). */
const BUDGET_CHOICES = ["Food", ...CATEGORIES.filter((c) => c !== "Income" && c !== "Transfers")];

/** Monthly budgets: spent against each in the month shown; add, change the limit, or remove. */
function Budgets({ budgets, current, monthName }: { budgets: MoneyBudget[]; current: boolean; monthName: string }) {
  const free = BUDGET_CHOICES.filter((c) => !budgets.some((b) => b.name.toLowerCase() === c.toLowerCase()));
  const [cat, setCat] = useState("");
  const [amount, setAmount] = useState("");
  const [editing, setEditing] = useState<string | null>(null);
  const [draft, setDraft] = useState("");
  const pick = cat && free.includes(cat) ? cat : (free[0] ?? "");
  const save = async (category: string, value: string) => {
    const limit = Number(value.replace(/[^0-9.]/g, ""));
    if (!category || !Number.isFinite(limit) || limit <= 0) {
      toast({ title: "Give the budget an amount", level: "error" }, 2500);
      return false;
    }
    return (await rpcSafe("money.setBudget", { category, limit }, "Couldn't save that budget")) !== null;
  };
  return (
    <section className="act-card" aria-labelledby="money-budgets">
      <header className="act-card__head">
        <h2 id="money-budgets">Budgets</h2>
        {budgets.length > 0 && <span className="money__dim">{current ? "this month" : monthName}</span>}
      </header>
      {!budgets.length && <p className="act-card__empty">No budgets. Add one below, or tell Argus: “dining $300 a month”. It tells you at 80% and 100%.</p>}
      {budgets.length > 0 && (
        <ul className="money__budgets" role="list">
          {budgets.map((b) => {
            const pct = b.limit > 0 ? Math.max(0, b.spent) / b.limit : 0;
            const tone = pct > 1 ? "is-over" : pct >= 0.8 ? "is-near" : "";
            return (
              <li key={b.name} className={tone}>
                <span className="money__bar-name" title={b.categories.length > 1 ? b.categories.join(" + ") : undefined}>
                  {b.name}
                </span>
                <span className="money__bar" aria-hidden="true">
                  <span style={{ width: `${Math.min(100, pct * 100)}%` }} />
                </span>
                {editing === b.name ? (
                  <form
                    className="money__budget-edit"
                    onSubmit={(e) => {
                      e.preventDefault();
                      void save(b.name, draft).then((ok) => ok && setEditing(null));
                    }}
                  >
                    <TextInput
                      aria-label={`Monthly budget for ${b.name}`}
                      inputMode="decimal"
                      value={draft}
                      autoFocus
                      onChange={(e) => setDraft(e.target.value)}
                      onKeyDown={(e) => e.key === "Escape" && setEditing(null)}
                    />
                    <Button size="sm" type="submit">
                      Save
                    </Button>
                  </form>
                ) : (
                  <span className="num money__budget-amt">
                    {fmt(Math.max(0, b.spent), b.currency)} <span className="money__dim">of {fmtLimit(b.limit, b.currency)}</span>
                    <span className="sr-only">{` (${Math.round(pct * 100)}%${pct > 1 ? ", over" : ""})`}</span>
                  </span>
                )}
                <span className="money__budget-actions">
                  {editing !== b.name && (
                    <IconButton
                      size="sm"
                      label={`Change the ${b.name} budget`}
                      icon={<Pencil size={13} />}
                      onClick={() => {
                        setEditing(b.name);
                        setDraft(String(b.limit));
                      }}
                    />
                  )}
                  <IconButton size="sm" label={`Remove the ${b.name} budget`} icon={<X size={14} />} onClick={() => void rpcSafe("money.removeBudget", { name: b.name }, "Couldn't remove that")} />
                </span>
              </li>
            );
          })}
        </ul>
      )}
      {free.length > 0 && (
        <form
          className="money__budget-add"
          onSubmit={(e) => {
            e.preventDefault();
            void save(pick, amount).then((ok) => ok && (setAmount(""), setCat("")));
          }}
        >
          <Select aria-label="Category" value={pick} onChange={(e) => setCat(e.target.value)}>
            {free.map((c) => (
              <option key={c} value={c}>
                {c === "Food" ? "Food (groceries + dining)" : c}
              </option>
            ))}
          </Select>
          <TextInput aria-label="Monthly amount" placeholder="Per month" inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} />
          <Button size="sm" type="submit" disabled={!amount.trim()}>
            Add budget
          </Button>
        </form>
      )}
    </section>
  );
}

function Months({ summary }: { summary: MoneySummary | null }) {
  const months = summary?.months ?? [];
  if (!months.some((m) => m.total > 0)) return null;
  const last = months[months.length - 1];
  const prev = months[months.length - 2];
  const diff = last && prev ? last.total - prev.total : 0;
  return (
    <section className="act-card" aria-labelledby="money-months">
      <header className="act-card__head">
        <h2 id="money-months">Month by month</h2>
        {prev && prev.total > 0 && (
          <span className="money__dim">
            {fmt(Math.abs(diff), summary!.currency)} {diff >= 0 ? "more" : "less"} than {new Date(`${prev.month}-15T12:00:00`).toLocaleDateString([], { month: "long" })}
          </span>
        )}
      </header>
      <table className="money__table">
        <tbody>
          {months.map((m) => (
            <tr key={m.month}>
              <td>{new Date(`${m.month}-15T12:00:00`).toLocaleDateString([], { month: "short", year: "numeric" })}</td>
              <td className="num">{fmt(m.total, summary!.currency)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </section>
  );
}

function Bills({ bills }: { bills: MoneyBill[] }) {
  return (
    <section className="act-card" aria-labelledby="money-bills">
      <header className="act-card__head">
        <h2 id="money-bills">Bills and subscriptions</h2>
      </header>
      {!bills.length ? (
        <p className="act-card__empty">None yet. They're found from repeated charges, or tell Argus: “my rent is $1,200 on the 1st”.</p>
      ) : (
        <ul className="act-list" role="list">
          {bills.map((b) => (
            <li key={b.id} className="act-row">
              <div className="act-row__main">
                <div className="act-row__title">{b.name}</div>
                <div className="act-row__meta">
                  <span className="num">
                    {fmt(b.amount, b.currency)} {PER[b.cadence]}
                  </span>
                  {b.previousAmount !== undefined && <span>was {fmt(b.previousAmount, b.currency)}</span>}
                  <span>next {day(b.nextDue)}</span>
                  <span>{b.origin === "detected" ? "found from charges" : "added by you"}</span>
                </div>
              </div>
              <div className="act-row__actions">
                <IconButton size="sm" label={`Stop tracking ${b.name}`} icon={<X size={14} />} onClick={() => void rpcSafe("money.removeBill", { id: b.id }, "Couldn't remove that")} />
              </div>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

function Receipts({ receipts }: { receipts: MoneyReceipt[] }) {
  if (!receipts.length) return null;
  return (
    <section className="act-card" aria-labelledby="money-receipts">
      <header className="act-card__head">
        <h2 id="money-receipts">Receipts</h2>
      </header>
      <ul className="act-list" role="list">
        {receipts.slice(0, 8).map((r) => (
          <li key={r.id} className="act-row">
            <div className="act-row__main">
              <div className="act-row__title">{r.merchant}</div>
              <div className="act-row__meta">
                <span>{day(r.at)}</span>
                {r.total !== null && <span className="num">{fmt(r.total, r.currency)}</span>}
                {r.tax && <span>tax</span>}
                <span className="act-row__prompt" title={r.path}>
                  {r.path}
                </span>
              </div>
            </div>
          </li>
        ))}
      </ul>
    </section>
  );
}

function Ledger({ txs: all, currency }: { txs: MoneyTx[] | null; currency: string }) {
  const [busy, setBusy] = useState<string | null>(null);
  const [filter, setFilter] = useState("");
  // Merchant, category, kind, note, card or amount ("12.5" finds $12.50).
  const txs = useMemo(() => {
    const q = filter.trim().toLowerCase();
    if (!all || !q) return all;
    return all.filter((t) => [t.merchant, t.category, t.kind, t.note ?? "", t.account ?? "", t.amount.toFixed(2), t.tax ? "tax" : "", t.status].join(" ").toLowerCase().includes(q));
  }, [all, filter]);
  const update = async (id: string, p: { category?: string; tax?: boolean; delete?: boolean }) => {
    setBusy(id);
    await rpcSafe("money.updateTx", { id, ...p }, "Couldn't update that");
    setBusy(null);
  };
  return (
    <section className="act-card money__ledger" aria-labelledby="money-ledger">
      <header className="act-card__head">
        <h2 id="money-ledger">Transactions</h2>
        {txs && <span className="money__dim num">{filter.trim() && all ? `${txs.length} of ${all.length}` : txs.length}</span>}
        {all && all.length > 0 && (
          <div className="search-field money__filter">
            <Search size={14} />
            <input
              placeholder="Filter"
              value={filter}
              onChange={(e) => setFilter(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Escape" && filter) {
                  e.stopPropagation();
                  setFilter("");
                }
              }}
              aria-label="Filter transactions by merchant, category, note or amount"
            />
            {filter && (
              <button aria-label="Clear the filter" onClick={() => setFilter("")}>
                <X size={13} />
              </button>
            )}
          </div>
        )}
      </header>
      {txs && !txs.length && filter.trim() && <p className="act-card__empty">Nothing this month matches “{filter.trim()}”.</p>}
      {txs && !txs.length && !filter.trim() && (
        <p className="act-card__empty">
          Nothing this month. Import a statement (CSV, OFX or QFX), turn on card alerts from the phone in Settings → Money, or tell Argus what you spent.
        </p>
      )}
      {txs && txs.length > 0 && (
        <table className="money__table money__tx">
          <thead>
            <tr>
              <th scope="col">Date</th>
              <th scope="col">Merchant</th>
              <th scope="col">Category</th>
              <th scope="col" className="num">
                Amount
              </th>
              <th scope="col">
                <span className="sr-only">Actions</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {txs.map((t) => (
              <tr key={t.id} className={cx(busy === t.id && "is-busy", !!t.flags?.length && "is-flagged")}>
                <td className="num money__dim">{day(t.at)}</td>
                <td>
                  <span className="money__merchant">{t.merchant || "Unknown"}</span>
                  <span className="money__sub">
                    {[t.status === "pending" && "pending", t.kind !== "purchase" && t.kind, t.account && `card ${t.account}`, t.tax && "tax", t.receiptId && "receipt", t.flags?.length && "flagged"].filter(Boolean).join(" · ")}
                  </span>
                </td>
                <td>
                  <Select aria-label={`Category for ${t.merchant || "this charge"}`} value={t.category} onChange={(e) => void update(t.id, { category: e.target.value })}>
                    {[...new Set([t.category, ...CATEGORIES])].map((c) => (
                      <option key={c} value={c}>
                        {c}
                      </option>
                    ))}
                  </Select>
                </td>
                <td className={cx("num", t.amount < 0 && "money__in")}>{t.amount < 0 ? `+${fmt(-t.amount, t.currency || currency)}` : fmt(t.amount, t.currency || currency)}</td>
                <td className="money__actions">
                  <IconButton size="sm" label={t.tax ? "Remove the tax tag" : "Tag for taxes"} icon={<Receipt size={13} />} active={!!t.tax} onClick={() => void update(t.id, { tax: !t.tax })} />
                  <IconButton size="sm" label="Delete" icon={<Trash2 size={13} />} onClick={() => void update(t.id, { delete: true })} />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </section>
  );
}

const today = () => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
};
const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const MONTH_NAMES = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

/** A line of fields under the page head; Esc closes it. */
function AddForm({ label, onSubmit, onDone, saving, children }: { label: string; onSubmit: () => void; onDone: () => void; saving: boolean; children: React.ReactNode }) {
  return (
    <form
      className="money__add"
      aria-label={label}
      onSubmit={(e) => {
        e.preventDefault();
        onSubmit();
      }}
      onKeyDown={(e) => {
        if (e.key === "Escape") {
          e.stopPropagation();
          onDone();
        }
      }}
    >
      {children}
      <Button type="submit" size="sm" variant="primary" loading={saving}>
        Add
      </Button>
      <Button type="button" size="sm" onClick={onDone}>
        Cancel
      </Button>
    </form>
  );
}

/** Spending (or money back) by hand: amount, where, category, day. */
function AddExpense({ onDone, onSaved }: { onDone: () => void; onSaved: () => void }) {
  const [amount, setAmount] = useState("");
  const [merchant, setMerchant] = useState("");
  const [category, setCategory] = useState("");
  const [date, setDate] = useState(today);
  const [refund, setRefund] = useState(false);
  const [saving, setSaving] = useState(false);
  const submit = async () => {
    const n = Number(amount.replace(/[^0-9.]/g, ""));
    if (!(n > 0)) return toast({ title: "Enter an amount", level: "warning" }, 3000);
    if (!merchant.trim()) return toast({ title: "Say where the money went", level: "warning" }, 3000);
    const [y, m, d] = date.split("-").map(Number);
    const at = y && m && d ? new Date(y, m - 1, d, 12).getTime() : undefined;
    setSaving(true);
    const tx = await rpcSafe(
      "money.addTx",
      { amount: n, merchant: merchant.trim(), ...(category ? { category } : {}), ...(at && date !== today() ? { at } : {}), ...(refund ? { kind: "refund" as const } : {}) },
      "Couldn't add that",
    );
    setSaving(false);
    if (!tx) return;
    toast({ title: `Added ${fmt(tx.amount, tx.currency)} at ${tx.merchant}`, body: tx.category, level: "success" }, 3000);
    onSaved();
    setAmount("");
    setMerchant("");
  };
  return (
    <AddForm label="Add an expense" onSubmit={() => void submit()} onDone={onDone} saving={saving}>
      <input className="money__add-amount num" inputMode="decimal" placeholder="Amount" value={amount} onChange={(e) => setAmount(e.target.value)} aria-label="Amount" autoFocus />
      <input className="money__add-name" placeholder="Where, e.g. Tesco" value={merchant} onChange={(e) => setMerchant(e.target.value)} aria-label="Where the money went" maxLength={120} />
      <Select value={category} onChange={(e) => setCategory(e.target.value)} aria-label="Category">
        <option value="">Category: guess</option>
        {CATEGORIES.map((c) => (
          <option key={c} value={c}>
            {c}
          </option>
        ))}
      </Select>
      <input type="date" value={date} max={today()} onChange={(e) => setDate(e.target.value || today())} aria-label="Day" />
      <label className="money__add-check">
        <input type="checkbox" checked={refund} onChange={(e) => setRefund(e.target.checked)} />
        Money back
      </label>
    </AddForm>
  );
}

/** A bill or subscription Argus should expect and remind about. */
function AddBill({ onDone, onSaved }: { onDone: () => void; onSaved: () => void }) {
  const now = new Date();
  const [name, setName] = useState("");
  const [amount, setAmount] = useState("");
  const [cadence, setCadence] = useState<MoneyBill["cadence"]>("monthly");
  const [dayOf, setDayOf] = useState(String(now.getDate()));
  const [weekday, setWeekday] = useState(now.getDay());
  const [month, setMonth] = useState(now.getMonth() + 1);
  const [category, setCategory] = useState("");
  const [saving, setSaving] = useState(false);
  const submit = async () => {
    const n = Number(amount.replace(/[^0-9.]/g, ""));
    if (!name.trim()) return toast({ title: "Name the bill", level: "warning" }, 3000);
    if (!(n > 0)) return toast({ title: "Enter an amount", level: "warning" }, 3000);
    const d = Math.max(1, Math.min(31, Math.round(Number(dayOf) || 1)));
    setSaving(true);
    const b = await rpcSafe(
      "money.addBill",
      { name: name.trim(), amount: n, cadence, day: cadence === "weekly" ? weekday : d, ...(cadence === "yearly" ? { month } : {}), ...(category ? { category } : {}) },
      "Couldn't add that bill",
    );
    setSaving(false);
    if (!b) return;
    toast({ title: `Tracking ${b.name}`, body: `${fmt(b.amount, b.currency)} ${PER[b.cadence]}, next due ${day(b.nextDue)}`, level: "success" }, 3500);
    onSaved();
    onDone();
  };
  return (
    <AddForm label="Add a bill" onSubmit={() => void submit()} onDone={onDone} saving={saving}>
      <input className="money__add-name" placeholder="Bill, e.g. Rent" value={name} onChange={(e) => setName(e.target.value)} aria-label="Bill name" maxLength={60} autoFocus />
      <input className="money__add-amount num" inputMode="decimal" placeholder="Amount" value={amount} onChange={(e) => setAmount(e.target.value)} aria-label="Amount" />
      <Select value={cadence} onChange={(e) => setCadence(e.target.value as MoneyBill["cadence"])} aria-label="How often">
        <option value="weekly">Weekly</option>
        <option value="monthly">Monthly</option>
        <option value="quarterly">Quarterly</option>
        <option value="yearly">Yearly</option>
      </Select>
      {cadence === "weekly" ? (
        <Select value={String(weekday)} onChange={(e) => setWeekday(Number(e.target.value))} aria-label="Due on">
          {WEEKDAYS.map((w, i) => (
            <option key={w} value={i}>
              on {w}
            </option>
          ))}
        </Select>
      ) : (
        <>
          <label className="money__add-check">
            day
            <input className="money__add-day num" type="number" min={1} max={31} value={dayOf} onChange={(e) => setDayOf(e.target.value)} aria-label="Day of the month it's due" />
          </label>
          {cadence === "yearly" && (
            <Select value={String(month)} onChange={(e) => setMonth(Number(e.target.value))} aria-label="Month it's due">
              {MONTH_NAMES.map((m, i) => (
                <option key={m} value={i + 1}>
                  {m}
                </option>
              ))}
            </Select>
          )}
        </>
      )}
      <Select value={category} onChange={(e) => setCategory(e.target.value)} aria-label="Category">
        <option value="">Category: guess</option>
        {CATEGORIES.map((c) => (
          <option key={c} value={c}>
            {c}
          </option>
        ))}
      </Select>
    </AddForm>
  );
}

type ColumnMap = { date: string; description: string; amount: string };

/** Import a statement file; ask which column is which, or which way the money went, when the file doesn't say. */
/** A statement's text in whatever way the bank saved it: UTF-16 by its byte-order mark, UTF-8, else Windows' own. */
async function fileText(f: File): Promise<string> {
  const bytes = new Uint8Array(await f.arrayBuffer());
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return new TextDecoder("utf-16le").decode(bytes);
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return new TextDecoder("utf-16be").decode(bytes);
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return new TextDecoder("windows-1252").decode(bytes);
  }
}

function ImportButton({ onDone }: { onDone: () => void }) {
  const input = useRef<HTMLInputElement>(null);
  const [pending, setPending] = useState<{ name: string; text: string; columns: string[] } | null>(null);
  const [map, setMap] = useState<ColumnMap>({ date: "", description: "", amount: "" });
  const [sign, setSign] = useState<{ name: string; text: string; mapping?: ColumnMap; row: { description: string; amount: number; at: number } } | null>(null);
  // A big file takes a moment: a second click meanwhile would import it twice (harmless, but two toasts).
  const [busy, setBusy] = useState(false);
  const go = useNav((s) => s.go);

  const run = async (name: string, text: string, mapping?: ColumnMap, positive?: "out" | "in") => {
    setBusy(true);
    try {
      const r = await rpc("money.import", { name, text, ...(mapping ? { mapping } : {}), ...(positive ? { positive } : {}) }, 60_000);
      if (r.needsSign) {
        setPending(null);
        setSign({ name, text, mapping, row: r.needsSign });
        return;
      }
      setSign(null);
      if (r.needsMapping) {
        setPending({ name, text, columns: r.needsMapping });
        setMap({ date: r.needsMapping[0] ?? "", description: r.needsMapping[1] ?? "", amount: r.needsMapping[2] ?? "" });
        return;
      }
      setPending(null);
      const unread = r.errors ? ` ${r.errors} ${r.errors === 1 ? "row" : "rows"} couldn't be read.` : "";
      toast({ title: `Imported ${name}`, body: `${r.added} new, ${r.merged} matched, ${r.skipped} already there.${unread}`, level: "success" }, unread ? 6000 : 3500);
      onDone();
    } catch (e) {
      toast({ title: "Couldn't import that file", body: e instanceof Error ? e.message : String(e), level: "error" });
    } finally {
      setBusy(false);
    }
  };

  // The answer is about the row shown; what it says about a positive amount depends on that row's sign.
  const answer = (spent: boolean) => {
    if (sign) void run(sign.name, sign.text, sign.mapping, spent === sign.row.amount > 0 ? "out" : "in");
  };

  return (
    <>
      <Button icon={<FileUp size={14} />} disabled={busy} onClick={() => input.current?.click()}>
        Import statement
      </Button>
      <Button title="Money & my details in Settings" onClick={() => go("settings", "money")}>
        Settings
      </Button>
      <input
        ref={input}
        type="file"
        accept=".csv,.ofx,.qfx,.txt"
        hidden
        onChange={(e) => {
          const f = e.target.files?.[0];
          e.target.value = "";
          if (!f) return;
          setPending(null);
          setSign(null);
          void fileText(f).then((t) => run(f.name, t));
        }}
      />
      {sign && (
        <div className="money__mapping" role="dialog" aria-label="Which way the money went">
          <p>{sign.name} doesn't say which amounts are money in and which are money out. Nothing is imported until you answer.</p>
          <p className="money__sign-row">
            <span>{sign.row.description}</span>
            <span>
              {sign.row.amount.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })} on{" "}
              {new Date(sign.row.at).toLocaleDateString([], { month: "short", day: "numeric", year: "numeric" })}
            </span>
          </p>
          <p>Was this money you spent, or money you received?</p>
          <div className="money__mapping-actions">
            <Button size="sm" disabled={busy} onClick={() => setSign(null)}>
              Cancel
            </Button>
            <Button size="sm" disabled={busy} onClick={() => answer(false)}>
              Received
            </Button>
            <Button size="sm" disabled={busy} onClick={() => answer(true)}>
              Spent
            </Button>
          </div>
        </div>
      )}
      {pending && (
        <div className="money__mapping" role="dialog" aria-label="Which columns are which">
          <p>Which columns are which in {pending.name}?</p>
          {(["date", "description", "amount"] as const).map((k) => (
            <label key={k}>
              <span>{k === "date" ? "Date" : k === "description" ? "Description" : "Amount"}</span>
              <Select value={map[k]} onChange={(e) => setMap((m) => ({ ...m, [k]: e.target.value }))}>
                {pending.columns.map((c) => (
                  <option key={c} value={c}>
                    {c}
                  </option>
                ))}
              </Select>
            </label>
          ))}
          <div className="money__mapping-actions">
            <Button size="sm" onClick={() => setPending(null)}>
              Cancel
            </Button>
            <Button size="sm" variant="primary" disabled={busy} onClick={() => void run(pending.name, pending.text, map)}>
              Import
            </Button>
          </div>
        </div>
      )}
    </>
  );
}
