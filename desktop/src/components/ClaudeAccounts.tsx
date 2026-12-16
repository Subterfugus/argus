/**
 * Settings → Models → Claude: several Claude subscriptions, and Claude API keys. Argus uses them top to
 * bottom and moves to the next when one reaches its usage limit. Each subscription row signs in on its own
 * (its own sign-in folder); an API key row bills the key's API credits and can be kept to some models.
 */
import { useEffect, useRef, useState } from "react";
import { ArrowUp, ExternalLink, KeyRound, LogIn, Pencil, Plus, RotateCw, Trash2 } from "lucide-react";
import type { ClaudeAccountInfo, ClaudeAccountRef } from "@jarvis/protocol";
import { Button, IconButton, Select, Spinner, TextInput, cx } from "./ui";
import { native } from "@/lib/native";
import { patchSettings, rpc, rpcSafe, useJarvis } from "@/lib/store";

const KEYS_URL = "https://platform.claude.com/settings/keys";

type ModelOpt = { id: string; label: string };

const WINDOW: Record<string, string> = {
  five_hour: "5-hour",
  seven_day: "weekly",
  seven_day_opus: "weekly Opus",
  seven_day_sonnet: "weekly Sonnet",
};

function at(t: number): string {
  const d = new Date(t);
  const time = d.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
  return t - Date.now() < 20 * 3600_000 ? time : `${d.toLocaleDateString(undefined, { weekday: "long" })} ${time}`;
}

function statusLine(a: ClaudeAccountInfo): { text: string; tone: "ok" | "warn" | "quiet" } {
  if (a.kind === "apiKey") {
    if (!a.signedIn) return { text: a.detail ?? "This key isn't working", tone: "warn" };
    if (a.outOfCredits && a.limitedUntil) return { text: `Out of API credits. Argus tries it again at ${at(a.limitedUntil)}`, tone: "warn" };
    if (a.limitedUntil) return { text: `Hit the API's rate limit. Back at ${at(a.limitedUntil)}`, tone: "warn" };
    return { text: a.keyHint ? `API key ${a.keyHint}` : "API key", tone: "ok" };
  }
  if (!a.signedIn) return { text: "Not signed in", tone: "quiet" };
  if (a.limitedUntil) return { text: `Reached its usage limit. Back at ${at(a.limitedUntil)}`, tone: "warn" };
  const parts = [a.plan ?? "Signed in"];
  if (a.usage && a.usage.percent >= 50) parts.push(`${a.usage.percent}% of its ${WINDOW[a.usage.window] ?? ""} limit used`.replace("  ", " "));
  return { text: parts.join(", "), tone: "ok" };
}

export function ClaudeAccounts() {
  const refs = useJarvis((s) => s.settings?.claudeAccounts) ?? [{ id: "1", label: "Claude 1" }];
  const infos = useJarvis((s) => s.providers.find((p) => p.id === "claude")?.accounts);
  const connect = useJarvis((s) => (s.setup?.connect?.provider === "claude" ? s.setup.connect : undefined));
  const models = useJarvis((s) => s.providers.find((p) => p.id === "claude")?.models) ?? [];
  // On a PC connected to a main PC these are the main PC's accounts. A subscription signs in there (the CLI opens a
  // browser on that PC); API keys work from here.
  const main = useJarvis((s) => (s.satellite?.mode === "satellite" ? s.satellite.mainName || "your main PC" : null));
  const [adding, setAdding] = useState(false);
  const [addingKey, setAddingKey] = useState(false);

  const add = async () => {
    setAdding(true);
    const a = await rpcSafe("claudeAccounts.add", {}, "Couldn't add an account");
    // Open its sign-in straight away: the browser asks which Claude account to use.
    if (a) await rpcSafe("setup.connect", { provider: "claude", account: a.id }, "Couldn't start the sign-in");
    setAdding(false);
  };
  const save = (next: ClaudeAccountRef[]) => void patchSettings({ claudeAccounts: next });

  return (
    <div className="claude-accts">
      {refs.length > 1 && (
        <ul className="claude-accts__list">
          {refs.map((ref, i) => {
            const info = infos?.find((x) => x.id === ref.id);
            return (
              <AccountRow
                key={ref.id}
                refs={refs}
                index={i}
                info={info}
                busy={connect?.account === ref.id ? connect : undefined}
                models={models}
                onSave={save}
                main={main}
              />
            );
          })}
        </ul>
      )}
      {addingKey && <ApiKeyForm models={models} onDone={() => setAddingKey(false)} />}
      <div className="claude-accts__foot">
        <div className="claude-accts__adds">
          {!main && (
            <Button size="sm" variant="ghost" icon={<Plus size={14} />} loading={adding} onClick={() => void add()} disabled={refs.length >= 8}>
              Add another Claude account
            </Button>
          )}
          {!addingKey && (
            <Button size="sm" variant="ghost" icon={<KeyRound size={14} />} onClick={() => setAddingKey(true)} disabled={refs.length >= 8}>
              Add an API key
            </Button>
          )}
        </div>
        <p className="brain__note">
          {main ? `Add or sign in to a Claude subscription on ${main}: the sign-in opens a browser there. An API key can be added here, and uses your API credits. ` : ""}
          {refs.length > 1
            ? "Argus uses the first account that's free and takes the chat's model, and moves down the list when one reaches its limit. Use the arrow to change the order."
            : main
              ? ""
              : "Have more than one Claude subscription? Add it here, and Argus switches to it when this one reaches its usage limit. An API key uses your API credits instead."}
        </p>
      </div>
    </div>
  );
}

/** Paste a Claude API key. Core checks it with Anthropic before adding it. */
function ApiKeyForm({ models, onDone }: { models: ModelOpt[]; onDone: () => void }) {
  const [key, setKey] = useState("");
  const [scope, setScope] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const submit = async () => {
    if (!key.trim() || busy) return;
    setBusy(true);
    setErr(null);
    try {
      const label = scope ? `API · ${(models.find((m) => m.id === scope)?.label ?? scope).replace(/^Claude\s+/, "")}` : undefined;
      await rpc("claudeAccounts.addApiKey", { key, ...(label ? { label } : {}), ...(scope ? { models: [scope] } : {}) }, 30_000);
      onDone();
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <form
      className="claude-key"
      onSubmit={(e) => {
        e.preventDefault();
        void submit();
      }}
    >
      <div className="claude-key__row">
        <TextInput
          className="claude-key__input"
          icon={<KeyRound size={14} />}
          type="password"
          autoFocus
          autoComplete="off"
          spellCheck={false}
          placeholder="sk-ant-api03-…"
          aria-label="Claude API key"
          value={key}
          onChange={(e) => setKey(e.target.value)}
        />
        <Select aria-label="Use this key for" value={scope} onChange={(e) => setScope(e.target.value)}>
          <option value="">Every model, after the accounts above</option>
          {models.map((m) => (
            <option key={m.id} value={m.id}>
              Only {m.label}, before the accounts above
            </option>
          ))}
        </Select>
      </div>
      {err && <p className="claude-key__err">{err}</p>}
      <div className="claude-key__actions">
        <Button size="sm" variant="ghost" icon={<ExternalLink size={13} />} type="button" onClick={() => void native.openUrl(KEYS_URL)}>
          Get a key
        </Button>
        <span className="claude-key__spacer" />
        <Button size="sm" variant="ghost" type="button" onClick={onDone}>
          Cancel
        </Button>
        <Button size="sm" variant="primary" type="submit" loading={busy} disabled={!key.trim()}>
          Add key
        </Button>
      </div>
      <p className="brain__note">
        Replies on this key are billed to your Claude API credits. The key stays on the PC that runs Argus's brain.
      </p>
    </form>
  );
}

function AccountRow({
  refs,
  index,
  info,
  busy,
  models,
  onSave,
  main,
}: {
  refs: ClaudeAccountRef[];
  index: number;
  info: ClaudeAccountInfo | undefined;
  busy: { phase: string; detail?: string } | undefined;
  models: ModelOpt[];
  onSave: (next: ClaudeAccountRef[]) => void;
  main: string | null;
}) {
  const ref = refs[index]!;
  const isKey = ref.kind === "apiKey";
  const [changingKey, setChangingKey] = useState(false);
  const [newKey, setNewKey] = useState("");
  const [keyBusy, setKeyBusy] = useState(false);
  const [editing, setEditing] = useState(false);
  const [name, setName] = useState(ref.label);
  const [confirm, setConfirm] = useState(false);
  const [removing, setRemoving] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (editing) input.current?.select();
  }, [editing]);

  const rename = () => {
    setEditing(false);
    const label = name.replace(/\s+/g, " ").trim().slice(0, 30);
    if (!label || label === ref.label) return setName(ref.label);
    onSave(refs.map((r) => (r.id === ref.id ? { ...r, label } : r)));
  };
  const moveUp = () => {
    const next = [...refs];
    [next[index - 1], next[index]] = [next[index]!, next[index - 1]!];
    onSave(next);
  };
  const remove = async () => {
    setRemoving(true);
    await rpcSafe("claudeAccounts.remove", { id: ref.id }, "Couldn't remove that account");
    setRemoving(false);
    setConfirm(false);
  };
  const signIn = () => void rpcSafe("setup.connect", { provider: "claude", account: ref.id }, "Couldn't start the sign-in");
  const update = (change: Partial<ClaudeAccountRef>) => {
    const next = { ...ref, ...change };
    if (!next.models?.length) delete next.models;
    if (!next.effort) delete next.effort;
    onSave(refs.map((r) => (r.id === ref.id ? next : r)));
  };
  const saveKey = async () => {
    if (!newKey.trim()) return setChangingKey(false);
    setKeyBusy(true);
    const ok = await rpcSafe("claudeAccounts.setApiKey", { id: ref.id, key: newKey }, "Couldn't use that key");
    setKeyBusy(false);
    if (ok) {
      setNewKey("");
      setChangingKey(false);
    }
  };

  const st = info ? statusLine(info) : null;
  return (
    <li className={cx("claude-acct", info?.inUse && "is-current")}>
      <span className="claude-acct__order" aria-hidden="true">
        {index + 1}
      </span>
      <div className="claude-acct__main">
        {editing ? (
          <input
            ref={input}
            className="claude-acct__rename"
            value={name}
            maxLength={30}
            aria-label="Account name"
            onChange={(e) => setName(e.target.value)}
            onBlur={rename}
            onKeyDown={(e) => {
              if (e.key === "Enter") rename();
              if (e.key === "Escape") {
                setName(ref.label);
                setEditing(false);
              }
            }}
          />
        ) : (
          <span className="claude-acct__name">
            {ref.label}
            {info?.inUse && <span className="claude-acct__current">In use</span>}
          </span>
        )}
        {changingKey ? (
          <form
            className="claude-acct__key"
            onSubmit={(e) => {
              e.preventDefault();
              void saveKey();
            }}
          >
            <TextInput
              type="password"
              autoFocus
              autoComplete="off"
              spellCheck={false}
              placeholder="New key, sk-ant-api03-…"
              aria-label="New API key"
              value={newKey}
              onChange={(e) => setNewKey(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Escape") setChangingKey(false);
              }}
            />
            <Button size="sm" variant="primary" type="submit" loading={keyBusy} disabled={!newKey.trim()}>
              Save
            </Button>
            <Button size="sm" variant="ghost" type="button" onClick={() => setChangingKey(false)}>
              Cancel
            </Button>
          </form>
        ) : (
          <span className={cx("claude-acct__status", st && `is-${st.tone}`)}>
            {busy && busy.phase !== "error" ? (
              <>
                <Spinner size={12} /> {busy.phase === "installing" ? "Installing Claude Code" : "Waiting for the browser"}
              </>
            ) : busy?.phase === "error" ? (
              (busy.detail ?? "Sign-in didn't finish")
            ) : st ? (
              st.text
            ) : (
              <Spinner size={12} />
            )}
          </span>
        )}
        {isKey && !changingKey && (
          <div className="claude-acct__opts">
            <Select aria-label="Models this key answers" value={ref.models?.[0] ?? ""} onChange={(e) => update({ models: e.target.value ? [e.target.value] : undefined })}>
              <option value="">Every model</option>
              {models.map((m) => (
                <option key={m.id} value={m.id}>
                  Only {m.label}
                </option>
              ))}
            </Select>
            <Select aria-label="Effort on this key" value={ref.effort ?? ""} onChange={(e) => update({ effort: (e.target.value || undefined) as ClaudeAccountRef["effort"] })}>
              <option value="">Effort: same as above</option>
              <option value="low">Effort: low</option>
              <option value="medium">Effort: medium</option>
              <option value="high">Effort: high</option>
            </Select>
          </div>
        )}
      </div>
      <div className="claude-acct__actions">
        {confirm ? (
          <>
            <span className="claude-acct__ask">{isKey ? "Remove this key from Argus?" : "Sign out and remove?"}</span>
            <Button size="sm" variant="ghost" onClick={() => setConfirm(false)}>
              Keep
            </Button>
            <Button size="sm" variant="danger" loading={removing} onClick={() => void remove()}>
              Remove
            </Button>
          </>
        ) : (
          <>
            {isKey && !changingKey && (
              <Button size="sm" variant={info && !info.signedIn ? "primary" : "ghost"} icon={<KeyRound size={13} />} onClick={() => setChangingKey(true)}>
                Change key
              </Button>
            )}
            {!isKey && info && !info.signedIn && !main && (
              <Button size="sm" variant={busy ? "ghost" : "primary"} icon={<LogIn size={14} />} onClick={signIn}>
                {busy && busy.phase !== "error" ? "Open again" : "Sign in"}
              </Button>
            )}
            {info?.limitedUntil && (
              <Button size="sm" variant="ghost" icon={<RotateCw size={13} />} onClick={() => void rpcSafe("claudeAccounts.retry", { id: ref.id }, "Couldn't do that")}>
                Try now
              </Button>
            )}
            <IconButton size="sm" label="Use this one sooner" icon={<ArrowUp size={14} />} disabled={index === 0} onClick={moveUp} />
            <IconButton size="sm" label="Rename" icon={<Pencil size={13} />} onClick={() => setEditing(true)} />
            <IconButton size="sm" label="Remove this account" icon={<Trash2 size={13} />} onClick={() => setConfirm(true)} />
          </>
        )}
      </div>
    </li>
  );
}
