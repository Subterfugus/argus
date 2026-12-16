import { useEffect, useState } from "react";
import { Plus, X } from "lucide-react";
import type { MoneyConfig, MoneyProfile } from "@jarvis/protocol";
import { Button, IconButton, Switch, TextInput } from "@/components/ui";
import { rpc, toast, useJarvis } from "@/lib/store";
import { Group, Row } from "./Settings";
import "@/styles/money.css";
import { pcName, useMainPc } from "../Satellite";

/** Settings → Money & my details: card alerts from the phone, folders, and the profile used for forms and letters. */
export function MoneySection() {
  const conn = useJarvis((s) => s.conn);
  const name = useJarvis((s) => s.settings?.persona.name) || "Argus";
  // On a PC connected to a main PC: the main PC's ledger and details (relayed).
  const where = pcName(useMainPc());
  const [cfg, setCfg] = useState<MoneyConfig | null>(null);
  const [fields, setFields] = useState<MoneyProfile["fields"] | null>(null);
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (conn !== "connected") return;
    void rpc("money.config", {}).then(setCfg, () => setCfg(null));
    void rpc("money.profile", {}).then((p) => setFields(p.fields), () => setFields([]));
  }, [conn]);

  const patch = async (p: Partial<MoneyConfig>) => {
    try {
      setCfg(await rpc("money.setConfig", { patch: p }));
    } catch (e) {
      toast({ title: "Couldn't save that", body: e instanceof Error ? e.message : String(e), level: "error" });
    }
  };

  const save = async () => {
    if (!fields) return;
    setSaving(true);
    try {
      const p = await rpc("money.setProfile", { profile: { fields: fields.filter((f) => f.key.trim() && f.value.trim()) } });
      setFields(p.fields);
      setDirty(false);
      toast({ title: "Your details are saved", level: "success" }, 2000);
    } catch (e) {
      toast({ title: "Not saved", body: e instanceof Error ? e.message : String(e), level: "error" }, 7000);
    } finally {
      setSaving(false);
    }
  };
  const edit = (i: number, k: "key" | "value", v: string) => {
    setFields((fs) => (fs ?? []).map((f, j) => (j === i ? { ...f, [k]: v } : f)));
    setDirty(true);
  };

  return (
    <>
      <Group
        title="Money"
        description={`${name} keeps a ledger of what you spend on ${where} only: from card alerts, statements you import, receipts and what you tell it.`}
        more={`It isn't sent to your phone unless you ask there.`}
      >
        <Row
          label="Card and bank alerts from my phone"
          hint="The phone sends only notifications that look like a charge, refund or deposit, never sign-in codes. Off by default."
          htmlFor="money-phone"
        >
          <Switch id="money-phone" label="Card and bank alerts from my phone" checked={!!cfg?.phoneIntake} disabled={!cfg} onChange={(v) => void patch({ phoneIntake: v })} />
        </Row>
        <Row label="Receipts folder" hint="A folder per month inside it." htmlFor="money-receipts">
          <FolderInput id="money-receipts" value={cfg?.receiptsDir ?? ""} onSave={(v) => void patch({ receiptsDir: v })} />
        </Row>
        <Row label="Drafts folder" hint="Filled forms and letters go here for you to check. Nothing is ever submitted." htmlFor="money-drafts">
          <FolderInput id="money-drafts" value={cfg?.draftsDir ?? ""} onSave={(v) => void patch({ draftsDir: v })} />
        </Row>
        <Row label="Flag a first charge from" hint="A new merchant charging at least this much is flagged." htmlFor="money-large">
          <FolderInput id="money-large" value={cfg ? String(cfg.largeNew) : ""} onSave={(v) => Number(v) > 0 && void patch({ largeNew: Number(v) })} inputMode="numeric" />
        </Row>
        <Row label="Currency" hint="Charges in any other currency are flagged as foreign." htmlFor="money-cur">
          <FolderInput id="money-cur" value={cfg?.currency ?? ""} onSave={(v) => void patch({ currency: v.toUpperCase() })} maxLength={3} />
        </Row>
      </Group>
      <Group
        title="My details"
        description="Used to fill forms and letters: name, address, phone, email, date of birth, employer, anything you add."
        more="Card numbers, bank account numbers, passwords, PINs and ID numbers are refused."
      >
        {fields?.map((f, i) => (
          <div className="money-field" key={i}>
            <TextInput aria-label="Field" placeholder="Field" value={f.key} onChange={(e) => edit(i, "key", e.target.value)} />
            <TextInput aria-label={`${f.key || "Field"} value`} placeholder="Value" value={f.value} onChange={(e) => edit(i, "value", e.target.value)} />
            <IconButton
              size="sm"
              label={`Remove ${f.key || "this field"}`}
              icon={<X size={14} />}
              onClick={() => {
                setFields((fs) => (fs ?? []).filter((_, j) => j !== i));
                setDirty(true);
              }}
            />
          </div>
        ))}
        <div className="money-field__actions">
          <Button
            size="sm"
            variant="ghost"
            icon={<Plus size={14} />}
            disabled={!fields}
            onClick={() => setFields((fs) => [...(fs ?? []), { key: (fs ?? []).length ? "" : "Name", value: "" }])}
          >
            Add a field
          </Button>
          <Button size="sm" disabled={!dirty} loading={saving} onClick={() => void save()}>
            Save
          </Button>
        </div>
      </Group>
    </>
  );
}

function FolderInput({ value, onSave, ...rest }: { value: string; onSave: (v: string) => void } & Omit<React.InputHTMLAttributes<HTMLInputElement>, "value" | "onChange">) {
  const [v, setV] = useState(value);
  useEffect(() => setV(value), [value]);
  return (
    <TextInput
      {...rest}
      value={v}
      onChange={(e) => setV(e.target.value)}
      onBlur={() => v.trim() && v.trim() !== value && onSave(v.trim())}
      onKeyDown={(e) => {
        if (e.key === "Enter") (e.target as HTMLInputElement).blur();
      }}
    />
  );
}
