import { useRef, useState } from "react";
import { FileUp, Trash2 } from "lucide-react";
import type { MoneyBill, MoneyBudget, MoneyFlag, MoneyTx } from "@jarvis/protocol";
import { Button, Modal, Select, TextInput } from "@/components/ui";
import { rpc, rpcSafe, toast } from "@/lib/store";
import { CATEGORIES, day, fmt, monthKey, sources } from "./moneyLedger";

const PER: Record<MoneyBill["cadence"], string> = { weekly: "a week", monthly: "a month", quarterly: "a quarter", yearly: "a year" };
const today = () => `${monthKey()}-${String(new Date().getDate()).padStart(2, "0")}`;
const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const MONTH_NAMES = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

type FormProps = {
  label: string;
  onSubmit: () => void;
  onDone: () => void;
  saving: boolean;
  children: React.ReactNode;
  onRemove?: () => void;
  saveText?: string;
  disabled?: boolean;
};

function MoneyForm({ label, onSubmit, onDone, saving, children, onRemove, saveText = "Add", disabled }: FormProps) {
  const [confirm, setConfirm] = useState(false);
  return (
    <Modal open title={label} onClose={() => !saving && onDone()}>
      <form className="money-form" aria-label={label} onSubmit={(e) => {
        e.preventDefault();
        if (!saving && !disabled && !confirm) onSubmit();
      }}>
        {children}
        <div className="money-form__actions">
          {onRemove && (
            <Button type="button" variant="danger" disabled={saving} icon={<Trash2 size={14} />}
              onClick={() => confirm ? onRemove() : setConfirm(true)}>{confirm ? "Confirm removal" : "Remove"}</Button>
          )}
          <Button type="button" variant="ghost" disabled={saving} onClick={() => confirm ? setConfirm(false) : onDone()}>Cancel</Button>
          {!confirm && <Button type="submit" variant="primary" disabled={disabled} loading={saving}>{saveText}</Button>}
        </div>
      </form>
    </Modal>
  );
}

function Category({ value, onChange, guess = false }: { value: string; onChange: (v: string) => void; guess?: boolean }) {
  return (
    <label className="money-form__wide">Category
      <Select value={value} onChange={(e) => onChange(e.target.value)} aria-label="Category">
        {guess && <option value="">Choose automatically</option>}
        {[...new Set([value, ...CATEGORIES])].filter(Boolean).map((c) => <option key={c} value={c}>{c}</option>)}
      </Select>
    </label>
  );
}

type EditProps = { onDone: () => void; onSaved: () => void };

export function TransactionDetails({ tx, flags, onDone, onSaved }: EditProps & { tx: MoneyTx; flags: MoneyFlag[] }) {
  const [category, setCategory] = useState(tx.category);
  const [tax, setTax] = useState(!!tx.tax);
  const [saving, setSaving] = useState(false);
  const update = async (remove: boolean) => {
    setSaving(true);
    // Even saving the same category teaches a merchant rule. Only send it on an actual edit.
    const change = remove ? { delete: true } : { ...(category !== tx.category ? { category } : {}), ...(tax !== !!tx.tax ? { tax } : {}) };
    const result = await rpcSafe("money.updateTx", { id: tx.id, ...change }, "Couldn't update that transaction");
    setSaving(false);
    if (result) {
      onSaved();
      onDone();
    }
  };
  return (
    <MoneyForm label="Transaction details" onSubmit={() => void update(false)} onRemove={() => void update(true)}
      disabled={category === tx.category && tax === !!tx.tax} onDone={onDone} saving={saving} saveText="Save changes">
      <div className="money-form__wide">
        <div className="money-form__pair">
          <strong>{tx.merchant || "Unknown"}</strong>
          <span className="money__value">{tx.amount < 0 ? "+" : ""}{fmt(Math.abs(tx.amount), tx.currency)}</span>
        </div>
        <p className="money__dim">{[new Date(tx.at).toLocaleDateString(), tx.kind, tx.status, tx.account, tx.foreign && "foreign", tx.receiptId && "receipt attached"].filter(Boolean).join(" · ")}</p>
        <p className="money__dim">{sources(tx).join(" · ")}</p>
        {tx.note && <p>{tx.note}</p>}
      </div>
      {flags.map((f) => (
        <div key={f.id} className="money-form__wide money-form__pair">
          <span className="money__warning">{f.text}</span>
          <Button type="button" size="sm" onClick={() => void rpcSafe("money.dismissFlag", { id: f.id }, "Couldn't dismiss that flag")}>It's fine</Button>
        </div>
      ))}
      <Category value={category} onChange={setCategory} />
      {category !== tx.category && ["purchase", "refund", "fee"].includes(tx.kind) && (
        <p className="money-form__wide money__dim">This also categorizes other purchases from this merchant.</p>
      )}
      <label className="money-form__wide money-form__check">
        <input type="checkbox" checked={tax} onChange={(e) => setTax(e.target.checked)} /> Tag for taxes
      </label>
    </MoneyForm>
  );
}

export function BudgetForm({ budget, choices, onSaved, onDone }: EditProps & { budget?: MoneyBudget; choices: string[] }) {
  const [category, setCategory] = useState(budget?.name ?? choices[0] ?? "");
  const [amount, setAmount] = useState(budget ? String(budget.limit) : "");
  const [saving, setSaving] = useState(false);
  const update = async (remove: boolean) => {
    const limit = Number(amount.replace(/[^0-9.]/g, ""));
    if (!remove && (!category || !Number.isFinite(limit) || limit <= 0)) return toast({ title: "Give the budget an amount", level: "error" }, 2500);
    setSaving(true);
    const result = remove
      ? await rpcSafe("money.removeBudget", { name: category }, "Couldn't remove that budget")
      : await rpcSafe("money.setBudget", { category, limit }, "Couldn't save that budget");
    setSaving(false);
    if (result) {
      onSaved();
      onDone();
    }
  };
  return (
    <MoneyForm label="Monthly budget" onSubmit={() => void update(false)} onRemove={budget ? () => void update(true) : undefined}
      onDone={onDone} saving={saving} disabled={!amount.trim()} saveText="Save budget">
      <label className="money-form__wide">Category
        <Select value={category} disabled={!!budget} onChange={(e) => setCategory(e.target.value)}>
          {(budget ? [budget.name] : choices).map((c) => <option key={c} value={c}>{c === "Food" ? "Food (groceries + dining)" : c}</option>)}
        </Select>
      </label>
      <label className="money-form__wide">Monthly limit
        <TextInput data-autofocus inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} />
      </label>
      <p className="money-form__wide money__dim">Argus lets you know at 80% and 100% of the limit.</p>
    </MoneyForm>
  );
}

export function AddExpense({ initialDate, onDone, onSaved }: { initialDate: string; onDone: () => void; onSaved: (date: string) => void }) {
  const [amount, setAmount] = useState("");
  const [merchant, setMerchant] = useState("");
  const [category, setCategory] = useState("");
  const [date, setDate] = useState(initialDate);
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
    onSaved(date);
    onDone();
  };
  return (
    <MoneyForm label="Add expense" onSubmit={() => void submit()} onDone={onDone} saving={saving}>
      <label className="money-form__wide">Merchant
        <TextInput value={merchant} onChange={(e) => setMerchant(e.target.value)} aria-label="Where the money went" maxLength={120} data-autofocus />
      </label>
      <label>Amount
        <input className="money__add-amount" inputMode="decimal" placeholder="0.00" value={amount} onChange={(e) => setAmount(e.target.value)} />
      </label>
      <label>Date
        <input type="date" value={date} min="2000-01-01" max={today()} onChange={(e) => setDate(e.target.value || today())} />
      </label>
      <Category value={category} onChange={setCategory} guess />
      <label className="money-form__wide">Type
        <Select value={refund ? "refund" : "purchase"} onChange={(e) => setRefund(e.target.value === "refund")}>
          <option value="purchase">Expense</option>
          <option value="refund">Refund</option>
        </Select>
      </label>
    </MoneyForm>
  );
}

export function AddBill({ onDone, onSaved }: EditProps) {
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
    <MoneyForm label="Add bill" onSubmit={() => void submit()} onDone={onDone} saving={saving}>
      <label className="money-form__wide">Bill name
        <TextInput value={name} onChange={(e) => setName(e.target.value)} maxLength={60} data-autofocus />
      </label>
      <label>Amount
        <input className="money__add-amount" inputMode="decimal" placeholder="0.00" value={amount} onChange={(e) => setAmount(e.target.value)} />
      </label>
      <label>Frequency
        <Select value={cadence} onChange={(e) => setCadence(e.target.value as MoneyBill["cadence"])}>
          <option value="weekly">Weekly</option>
          <option value="monthly">Monthly</option>
          <option value="quarterly">Quarterly</option>
          <option value="yearly">Yearly</option>
        </Select>
      </label>
      {cadence === "weekly" ? (
        <label className="money-form__wide">Due on
          <Select value={String(weekday)} onChange={(e) => setWeekday(Number(e.target.value))}>
            {WEEKDAYS.map((w, i) => <option key={w} value={i}>{w}</option>)}
          </Select>
        </label>
      ) : (
        <>
          <label className={cadence === "yearly" ? "" : "money-form__wide"}>Day of the month
            <input type="number" min={1} max={31} value={dayOf} onChange={(e) => setDayOf(e.target.value)} />
          </label>
          {cadence === "yearly" && (
            <label>Month
              <Select value={String(month)} onChange={(e) => setMonth(Number(e.target.value))}>
                {MONTH_NAMES.map((m, i) => <option key={m} value={i + 1}>{m}</option>)}
              </Select>
            </label>
          )}
        </>
      )}
      <Category value={category} onChange={setCategory} guess />
    </MoneyForm>
  );
}

type ColumnMap = { date: string; description: string; amount: string };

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

export function ImportButton({ onDone, primary, trigger }: {
  onDone: () => void;
  primary?: boolean;
  trigger?: (pick: () => void, busy: boolean) => React.ReactNode;
}) {
  const input = useRef<HTMLInputElement>(null);
  const [pending, setPending] = useState<{ name: string; text: string; columns: string[] } | null>(null);
  const [map, setMap] = useState<ColumnMap>({ date: "", description: "", amount: "" });
  const [sign, setSign] = useState<{ name: string; text: string; mapping?: ColumnMap; row: { description: string; amount: number; at: number } } | null>(null);
  // A big file takes a moment: a second click meanwhile would import it twice (harmless, but two toasts).
  const [busy, setBusy] = useState(false);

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
      {trigger ? trigger(() => { if (!busy) input.current?.click(); }, busy) : (
        <Button variant={primary ? "primary" : "secondary"} icon={<FileUp size={15} />} loading={busy} title="Import a CSV, OFX or QFX statement" onClick={() => input.current?.click()}>
          Import statement
        </Button>
      )}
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
          setBusy(true);
          void fileText(f).then((t) => run(f.name, t), () => {
            setBusy(false);
            toast({ title: "Could not read that file", level: "error" });
          });
        }}
      />
      {sign && (
        <Modal open title="Money in or out?" onClose={() => !busy && setSign(null)}>
          <div className="money__mapping">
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
        </Modal>
      )}
      {pending && (
        <Modal open title="Match statement columns" onClose={() => !busy && setPending(null)}>
          <div className="money__mapping">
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
              <Button size="sm" disabled={busy} onClick={() => setPending(null)}>
                Cancel
              </Button>
              <Button size="sm" variant="primary" disabled={busy} onClick={() => void run(pending.name, pending.text, map)}>
                Import
              </Button>
            </div>
          </div>
        </Modal>
      )}
    </>
  );
}
