import { useEffect, useMemo, useState } from "react";
import { ArrowDown, ArrowUp, ChevronDown, ChevronLeft, ChevronRight, CreditCard, FileText, Flag, Mail, Pencil, Plus, Receipt, Search, Settings, Smartphone, X } from "lucide-react";
import type { MoneyBudget, MoneySummary, MoneyTx, RpcMethods } from "@jarvis/protocol";
import { Button, IconButton, Modal, TextInput, cx } from "@/components/ui";
import { onCoreEvent, rpc, rpcSafe, useJarvis } from "@/lib/store";
import { pcName, useMainPc } from "./Satellite";
import { useNav } from "./Dashboard";
import { AddBill, AddExpense, BudgetForm, ImportButton, TransactionDetails } from "./MoneyForms";
import { budgetRows, CATEGORIES, columns, dailySpending, day, fmt, fmtLimit, monthKey, monthStart, selectTransactions, shiftMonth, sources, subtotal, type Order } from "./moneyLedger";
import "@/styles/money.css";

type Overview = RpcMethods["money.overview"]["result"];
const tabs = { ledger: "Transactions", budgets: "Categories & budgets", bills: "Bills", receipts: "Receipts" };
type Tab = keyof typeof tabs;
const icons = { notification: Smartphone, sms: CreditCard, email: Mail, statement: FileText, receipt: Receipt, manual: Pencil };
const monthLabel = (month: string, year = true) => monthStart(month).toLocaleDateString([], { month: "long", year: year ? "numeric" : undefined });

// The overview has a 300-row cap. Request the longer list for a busy month, and keep the
// authoritative monthly figure even when the transaction endpoint reaches its own limit.
const limit = 2000;
async function overview(month: string) {
  const data = await rpc("money.overview", { month });
  if (data.transactions.length < 300) return data;
  const from = monthStart(month).getTime(), to = monthStart(shiftMonth(month, 1)).getTime();
  return { ...data, transactions: await rpc("money.transactions", { from, to, limit }) };
}

export function MoneyView() {
  const main = useMainPc();
  const id = useJarvis((s) => s.satellite?.mainId);
  return <MoneyPage key={id ?? main ?? "local"} main={main} />;
}

function MoneyPage({ main }: { main: string | null }) {
  const conn = useJarvis((s) => s.conn);
  const go = useNav((s) => s.go);
  const [month, setMonth] = useState(() => monthKey());
  const [data, setData] = useState<Overview | null>(null);
  const [error, setError] = useState("");
  const [revision, setRevision] = useState(0);
  const [tab, setTab] = useState<Tab>("ledger");
  const [dialog, setDialog] = useState<"expense" | "bill" | "history" | "review" | null>(null);
  const [selected, setSelected] = useState<number | null>(null);
  const [query, setQuery] = useState("");
  const refresh = () => setRevision((n) => n + 1);
  useEffect(() => onCoreEvent((e) => { if (e.ev === "money.updated") refresh(); }), []);
  useEffect(() => {
    if (conn !== "connected") return;
    let active = true;
    setError("");
    void overview(month).then(
      (d) => { if (active) setData(d); },
      (e) => { if (active) setError(e instanceof Error ? e.message : String(e)); },
    );
    return () => { active = false; };
  }, [month, conn, revision]);

  const changeTab = (t: Tab, d: number | null = null) => {
    setTab(t);
    setSelected(d);
    setQuery("");
  };
  const close = () => setDialog(null);
  const changeMonth = (next: string) => {
    close();
    changeTab("ledger");
    if (next !== month) {
      setData(null);
      setMonth(next);
    }
  };
  const empty = tab === "ledger" && data?.transactions.length === 0;
  const current = monthKey();
  const dayOfMonth = selected ?? (month === current ? new Date().getDate() : 1);
  const actions = (
    <div className="money__actions">
      <ImportButton primary={empty} onDone={refresh} />
      <Button icon={<Plus size={16} />} variant={empty ? "secondary" : "primary"} onClick={() => setDialog("expense")}>Add expense</Button>
    </div>
  );

  return (
    <div className="money">
      <header className="money__head">
        <h1 className="view-title">Money</h1>
        <div className="money__month">
          <IconButton size="sm" label="Previous month" icon={<ChevronLeft size={16} />} disabled={month <= "2000-01"} onClick={() => changeMonth(shiftMonth(month, -1))} />
          <button title="Month by month" aria-haspopup="dialog" disabled={!data} onClick={() => setDialog("history")}>
            {monthLabel(month)} <ChevronDown size={13} />
          </button>
          <IconButton size="sm" label="Next month" icon={<ChevronRight size={16} />} disabled={month >= current} onClick={() => changeMonth(shiftMonth(month, 1))} />
        </div>
        {main && <span className="money__device" title={main}>{main}</span>}
        <IconButton label={`Money settings on ${pcName(main)}`} icon={<Settings size={16} />} onClick={() => go("settings", "money")} />
        {tab === "bills" ? (
          <Button variant="primary" icon={<Plus size={16} />} onClick={() => setDialog("bill")}>Add bill</Button>
        ) : !empty && actions}
      </header>
      {error && <p className="money__warning" role="alert">{error} <Button size="sm" onClick={refresh}>Try again</Button></p>}
      {data ? (
        <>
          {!!data.transactions.length && <Spending data={data} selected={selected} choose={(d) => changeTab("ledger", d === selected ? null : d)} />}
          <nav className="money__tools" aria-label="Money views">
            {(Object.keys(tabs) as Tab[]).map((t) => t === "receipts" && !data.receipts.length && tab !== t ? null : (
              <button key={t} className="money__tab" aria-current={tab === t} onClick={() => changeTab(t)}>{tabs[t]}</button>
            ))}
            {tab === "ledger" && (
              <>
                <div className="money__spacer" />
                {selected && <button className="money__tool" onClick={() => changeTab("ledger")} title="Show all days">{day(new Date(`${month}-${String(selected).padStart(2, "0")}T12:00:00`).getTime())} <X size={13} /></button>}
                {!!data.flags.length && (
                  <button className="money__tool money__warning" onClick={() => setDialog("review")} title="Review charges across all months">
                    <Flag size={14} /> {data.flags.length} to review
                  </button>
                )}
                {!empty && <TextInput type="search" className="money__filter" icon={<Search size={14} />} value={query} placeholder="Search"
                  aria-label="Filter transactions by merchant, category, source, note, card or amount" onChange={(e) => setQuery(e.target.value)} />}
              </>
            )}
          </nav>
          {empty && (
            <div className="money__empty">
              <h2>No transactions in {monthLabel(month, false)}</h2>
              {actions}
            </div>
          )}
          {tab === "ledger" && !empty && <Ledger data={data} query={query} selected={selected} clear={() => changeTab("ledger")} refresh={refresh} />}
          {tab === "budgets" && <Budgets data={data} refresh={refresh} />}
          {tab === "bills" && <Bills data={data} />}
          {tab === "receipts" && <Receipts data={data} />}
          {dialog === "history" && <History summary={data.summary} choose={changeMonth} close={close} />}
          {dialog === "review" && (
            <Modal open title="Charges to review" onClose={close} width={540}>
              {!data.flags.length && <p>All caught up.</p>}
              {data.flags.map((f) => (
                <div className="money__review" key={f.id}>
                  <span><span className="money__dim">{new Date(f.at).toLocaleDateString()}</span><br />{f.text}</span>
                  <Button size="sm" onClick={() => void rpcSafe("money.dismissFlag", { id: f.id }, "Couldn't dismiss that flag")}>It's fine</Button>
                </div>
              ))}
            </Modal>
          )}
        </>
      ) : !error && <div className="money__empty" role="status">{conn === "connected" ? "Loading transactions…" : `Waiting for ${pcName(main)}…`}</div>}
      {dialog === "expense" && <AddExpense initialDate={`${month}-${String(dayOfMonth).padStart(2, "0")}`} onDone={close} onSaved={(date) => { changeMonth(date.slice(0, 7)); refresh(); }} />}
      {dialog === "bill" && <AddBill onDone={close} onSaved={refresh} />}
    </div>
  );
}

function History({ summary, choose, close }: { summary: MoneySummary; choose: (m: string) => void; close: () => void }) {
  const previous = summary.months.at(-2);
  const diff = summary.total - (previous?.total ?? 0);
  return (
    <Modal open title="Month by month" onClose={close}>
      {previous && previous.total > 0 && (
        <p className="money__dim">{fmt(Math.abs(diff), summary.currency)} {diff >= 0 ? "more" : "less"} than {monthLabel(previous.month, false)}</p>
      )}
      {summary.months.slice().reverse().map(({ month, total }) => (
        <button key={month} className="money__history" onClick={() => choose(month)} disabled={month < "2000-01"}>
          {monthLabel(month)} <span className="money__value">{fmt(total, summary.currency)}</span>
        </button>
      ))}
      {summary.month !== monthKey() && <Button onClick={() => choose(monthKey())}>This month</Button>}
    </Modal>
  );
}

function Spending({ data, selected, choose }: { data: Overview; selected: number | null; choose: (d: number) => void }) {
  const { summary: { month, currency, total }, transactions } = data;
  const days = useMemo(() => dailySpending(transactions, month, currency), [transactions, month, currency]);
  const max = Math.max(1, ...days.map((d) => Math.abs(d.cents)));
  const today = month === monthKey() ? new Date().getDate() : null;
  const amount = fmt(total, currency);
  const cents = amount.match(/[.,]\d{2}$/)?.[0] ?? "";
  return (
    <div className="money__chart">
      <div className="money__total" title={`Purchases and fees less refunds in ${currency}`}>
        <div className="money__figure">{amount.slice(0, amount.length - cents.length)}<span>{cents}</span></div>
        <div className="money__caption">Spent in {monthLabel(month, false)}</div>
      </div>
      {transactions.length < limit && (
        <div className={cx("money__bars", selected !== null && "is-filtered")} role="group" aria-label="Filter transactions by day">
          {days.map((d) => {
            const name = `${monthLabel(month, false)} ${d.day} · ${fmt(d.cents / 100, currency)}`;
            return (
              <button key={d.day} aria-label={name} data-label={name} disabled={!d.count} aria-pressed={d.day === selected}
                className={cx("money__bar", d.day === today && "is-today", d.cents < 0 && "is-refund")} onClick={() => choose(d.day)}>
                <i style={{ height: `${Math.abs(d.cents) / max * 72}%` }} />
                {[1, 5, 10, 15, 20, 25, days.length].includes(d.day) && <span>{d.day}</span>}
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}

function Amount({ value, currency }: { value: number; currency: string }) {
  return <span className={cx("money__value", value < 0 && "money__in")}>{value < 0 ? "+" : ""}{fmt(Math.abs(value), currency)}</span>;
}

function Ledger({ data, query, selected, clear, refresh }: {
  data: Overview; query: string; selected: number | null; clear: () => void; refresh: () => void;
}) {
  const [editing, setEditing] = useState<string | null>(null);
  const [order, setOrder] = useState<Order>({ by: "at", descending: true });
  const { transactions: all, summary } = data;
  const txs = useMemo(() => selectTransactions(all, query, selected, order), [all, query, selected, order]);
  const tx = editing ? all.find((t) => t.id === editing) : null;
  const filtered = !!query.trim() || !!selected;
  return (
    <>
      <div className="money__columns money__grid">
        {(Object.keys(columns) as (keyof typeof columns)[]).map((k) => (
          <button key={k} className={k === "account" ? "money__account" : ""} onClick={() => setOrder({
            by: k, descending: k === order.by ? !order.descending : k === "at" || k === "amount",
          })}>
            {columns[k]}
            {k === order.by && (order.descending ? <ArrowDown size={13} aria-label="descending" /> : <ArrowUp size={13} aria-label="ascending" />)}
          </button>
        ))}
      </div>
      <div className="money__list">
        {txs.map((t) => <TransactionRow key={t.id} t={t} open={() => setEditing(t.id)} />)}
        {!txs.length && <div className="money__empty">No matching transactions<Button size="sm" onClick={clear}>Clear filters</Button></div>}
      </div>
      <footer className="money__footer">
        {filtered && `${txs.length} of `}{all.length >= limit && "latest "}{all.length} transaction{all.length === 1 ? "" : "s"}
        <span className="money__spacer" />
        {filtered ? "Subtotal spent" : "Total spent"}
        <span className="money__value">{fmt(filtered ? subtotal(txs, summary.currency) : summary.total, summary.currency)}</span>
      </footer>
      {tx && <TransactionDetails tx={tx} flags={data.flags.filter((f) => f.txId === tx.id)} onDone={() => setEditing(null)} onSaved={refresh} />}
    </>
  );
}

function TransactionRow({ t, open }: { t: MoneyTx; open: () => void }) {
  const Source = icons[t.source] ?? FileText;
  const seen = sources(t);
  const meta = [t.status === "pending" && "pending", t.kind !== "purchase" && t.kind, t.tax && "tax", t.receiptId && "receipt"].filter(Boolean).join(" · ");
  return (
    <button className="money__grid money__record" onClick={open} aria-haspopup="dialog">
      <span className="money__date">{day(t.at)}</span>
      <span className="money__name" title={t.merchant}>{t.merchant || "Unknown"}{meta && <small>{meta}</small>}</span>
      <span className={cx("money__cell", !!t.flags?.length && "money__warning")} title={t.category}>
        {!!t.flags?.length && <Flag size={13} aria-label="Flagged" />}<span>{t.category || "Uncategorized"}</span>
      </span>
      <span className="money__cell money__source" title={seen.join(" · ")}><Source size={14} /><span>{seen[0]}{seen.length > 1 && ` +${seen.length - 1}`}</span></span>
      <span className="money__account">{t.account || "—"}</span>
      <Amount value={t.amount} currency={t.currency} />
    </button>
  );
}

function Budgets({ data, refresh }: { data: Overview; refresh: () => void }) {
  const { summary, budgets = [] } = data;
  const rows = budgetRows(summary.categories, budgets);
  const [edit, setEdit] = useState<{ name?: string; budget?: MoneyBudget } | null>(null);
  const free = [...new Set(["Food", ...CATEGORIES, ...rows.map((r) => r.name)])].filter((c) =>
    c !== "Income" && c !== "Transfers" && !budgets.some((b) => b.name.toLowerCase() === c.toLowerCase()));
  return (
    <>
      <div className="money__columns money__budget">
        <span>Category</span><span>Budget used</span><span>Monthly limit</span><span>Spent</span>
      </div>
      <div className="money__list">
        {!rows.length && <div className="money__empty">No spending or budgets yet.</div>}
        {rows.map(({ name, amount, budget }) => {
          const used = budget && budget.limit > 0 ? Math.max(0, budget.spent / budget.limit) : 0;
          return (
            <button className="money__record money__budget" key={name} onClick={() => setEdit({ name, budget })}
              title={budget ? `Change the ${name} budget` : `Set a budget for ${name}`}>
              <span className="money__name">{name}{budget && budget.categories.length > 1 && <small>{budget.categories.join(" + ")}</small>}</span>
              {budget ? (
                <span className={cx("money__track", used > 1 ? "is-over" : used >= 0.8 && "is-near")}>
                  <span><i style={{ width: `${Math.min(100, used * 100)}%` }} /></span>{Math.round(used * 100)}%
                </span>
              ) : <span>—</span>}
              <span>{budget ? fmtLimit(budget.limit, budget.currency) : "Set limit"}</span>
              <Amount value={amount} currency={summary.currency} />
            </button>
          );
        })}
      </div>
      <footer className="money__footer">
        {!!free.length && <button className="money__tool" onClick={() => setEdit({})}><Plus size={14} />Set a budget</button>}
        <div className="money__spacer" />Total spent <span className="money__value">{fmt(summary.total, summary.currency)}</span>
      </footer>
      {edit && <BudgetForm budget={edit.budget} choices={edit.name ? [edit.name] : free} onDone={() => setEdit(null)} onSaved={refresh} />}
    </>
  );
}

function Bills({ data: { bills, summary } }: { data: Overview }) {
  if (!bills.length) return <div className="money__empty"><h2>No bills yet</h2><p>Argus also finds bills from repeated charges.</p></div>;
  return (
    <>
      <div className="money__columns money__bill">
        <span>Bill</span><span>Frequency</span><span>Next due</span><span>Amount</span><span />
      </div>
      <div className="money__list">
        {bills.map((b) => (
          <div className="money__record money__bill" key={b.id}>
            <span className="money__name" title={b.name}>{b.name}<small>{b.origin === "detected" ? "Found from charges" : "Added by you"} · {b.category}</small></span>
            <span>{b.cadence[0]?.toUpperCase()}{b.cadence.slice(1)}</span>
            <span title={new Date(b.nextDue).toLocaleDateString()}>{day(b.nextDue)}</span>
            <span className="money__value">{fmt(b.amount, b.currency)}
              {b.previousAmount !== undefined && <small>was {fmt(b.previousAmount, b.currency)}</small>}
            </span>
            <IconButton size="sm" label={`Stop tracking ${b.name}`} icon={<X size={14} />} onClick={() => void rpcSafe("money.removeBill", { id: b.id }, "Couldn't remove that bill")} />
          </div>
        ))}
      </div>
      <footer className="money__footer">
        {bills.length} bill{bills.length === 1 ? "" : "s"}<div className="money__spacer" />Estimated monthly total <span className="money__value">{fmt(summary.billsMonthly, summary.currency)}</span>
      </footer>
    </>
  );
}

function Receipts({ data }: { data: Overview }) {
  return (
    <>
      <div className="money__columns money__receipt"><span>Date</span><span>Merchant</span><span>File</span><span>Amount</span></div>
      <div className="money__list">
        {data.receipts.map((r) => (
          <div className="money__record money__receipt" key={r.id}>
            <span className="money__date" title={new Date(r.at).toLocaleDateString()}>{day(r.at)}</span>
            <span className="money__name">{r.merchant || "Unknown"}{r.tax && <small>tax</small>}</span>
            <span className="money__path" title={r.path}>{r.path}</span>
            <span className="money__value">{r.total === null ? "—" : fmt(r.total, r.currency)}</span>
          </div>
        ))}
      </div>
      <footer className="money__footer">Recent receipts across all months</footer>
    </>
  );
}
