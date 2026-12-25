import { useCallback, useEffect, useState } from "react";
import { Globe, KeyRound, Pencil, Plus, Trash2 } from "lucide-react";
import type { OwnLoginInfo, VaultAlwaysOk, VaultSignIn, VaultStatus } from "@jarvis/protocol";
import { Button, IconButton, Modal, Select, TextInput, cx } from "@/components/ui";
import { relativeTime } from "@/lib/format";
import { patchSettings, rpc, rpcSafe, toast, useJarvis } from "@/lib/store";
import { Group, Row } from "./Settings";
import { pcName, useMainPc } from "../Satellite";

// ───────────────────────── Passwords (saved logins, Proton Pass) ─────────────────────────

const STATE_WORD: Record<VaultStatus["state"], { word: string; tone: "ok" | "warn" | "bad" | "quiet" }> = {
  ready: { word: "Ready", tone: "ok" },
  "not-installed": { word: "Not installed", tone: "quiet" },
  "signed-out": { word: "Signed out", tone: "warn" },
  locked: { word: "Locked", tone: "warn" },
  keyring: { word: "Needs signing in again", tone: "bad" },
  "vault-missing": { word: "No vault", tone: "warn" },
  error: { word: "Can't reach it", tone: "bad" },
  unavailable: { word: "On the main PC", tone: "quiet" },
};

const OUTCOME: Record<VaultSignIn["outcome"], { word: string; warn?: boolean }> = {
  submitted: { word: "Signed in" },
  filled: { word: "Filled, not sent" },
  "2fa": { word: "Needed a code", warn: true },
  code: { word: "Code not taken", warn: true },
  failed: { word: "Didn't work", warn: true },
  declined: { word: "You said no" },
};

const CONSOLE_WORD: Record<NonNullable<VaultStatus["console"]>, string> = {
  install: "The installer is open in a window on this PC. Follow it there.",
  signIn: "The Proton Pass sign-in is open in a window on this PC. Finish it there; Argus never sees what you type.",
  unlock: "Proton Pass is asking for your lock code in a window on this PC.",
};

/** What the button next to it does, in place of core's longer sentence. */
const SAY: Partial<Record<VaultStatus["state"], (where: string) => string>> = {
  "not-installed": (w) => `Install opens Proton's own installer for its command line, pass-cli, in a window on ${w}.`,
  "signed-out": (w) => `Sign in opens a window on ${w} where you sign in to Proton yourself.`,
  locked: (w) => `Unlock asks for your Proton Pass lock code in a window on ${w}.`,
};

function readyLine(st: VaultStatus, vault: string): string {
  const n = st.logins ?? 0;
  const what = n ? `${n} login${n === 1 ? "" : "s"} in “${vault}”` : `“${vault}” has no logins yet; add the ones Argus may use in Proton Pass`;
  return `${what}${st.account ? `, signed in as ${st.account}` : ""}.`;
}

const LOCK_AFTER: { hours: number; label: string }[] = [
  { hours: 0, label: "Never" },
  { hours: 1, label: "After 1 hour" },
  { hours: 4, label: "After 4 hours" },
  { hours: 8, label: "After 8 hours" },
  { hours: 24, label: "After a day" },
  { hours: 168, label: "After a week" },
];

/** Add a login, or change one. A saved password is never shown: left empty, it stays as it is. */
function LoginForm({ login, name, onDone, onSaved }: { login: OwnLoginInfo | null; name: string; onDone: () => void; onSaved: (all: OwnLoginInfo[]) => void }) {
  const [url, setUrl] = useState(login?.url ?? "");
  const [username, setUsername] = useState(login?.username ?? "");
  const [password, setPassword] = useState("");
  const [code, setCode] = useState("");
  const [dropCode, setDropCode] = useState(false);
  const [removing, setRemoving] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  const send = async (go: () => Promise<OwnLoginInfo[]>) => {
    setBusy(true);
    setErr(null);
    try {
      onSaved(await go());
      onDone();
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
      setBusy(false);
    }
  };
  const save = () => {
    const totp = code.trim() || (dropCode ? "" : undefined);
    return send(() => rpc("vault.save", { ...(login ? { id: login.id } : {}), url, username, ...(password ? { password } : {}), ...(totp !== undefined ? { totp } : {}) }, 40_000));
  };
  const ready = !!url.trim() && !!username.trim() && (!!login || !!password);

  return (
    <Modal open title={login ? `Login for ${login.site}` : "Add a login"} onClose={() => !busy && onDone()}>
      <form
        className="vault-form"
        aria-label={login ? "Change this login" : "Add a login"}
        autoComplete="off"
        onSubmit={(e) => {
          e.preventDefault();
          if (ready && !busy && !removing) void save();
        }}
      >
        <label>
          Website
          <TextInput autoFocus={!login} spellCheck={false} placeholder="example.com" maxLength={500} value={url} onChange={(e) => setUrl(e.target.value)} />
        </label>
        <label>
          Username or email
          <TextInput spellCheck={false} autoComplete="off" maxLength={200} value={username} onChange={(e) => setUsername(e.target.value)} />
        </label>
        <label>
          Password
          <TextInput type="password" autoComplete="new-password" maxLength={1000} placeholder={login ? "Leave empty to keep the saved one" : ""} value={password} onChange={(e) => setPassword(e.target.value)} />
        </label>
        <label>
          One-time code key (optional)
          <TextInput type="password" autoComplete="off" spellCheck={false} maxLength={1000} placeholder={login?.hasCode && !dropCode ? "Leave empty to keep the saved one" : ""} value={code} onChange={(e) => setCode(e.target.value)} />
          <span className="vault-form__hint">The setup key a site shows when you add an authenticator app. With it, {name} can fill the 6-digit code too.</span>
        </label>
        {login?.hasCode && !code && (
          <label className="vault-form__check">
            <input type="checkbox" checked={dropCode} onChange={(e) => setDropCode(e.target.checked)} />
            Remove the saved code key
          </label>
        )}
        {err && (
          <p className="field-error" role="alert">
            {err}
          </p>
        )}
        <div className="vault-form__actions">
          {login && (
            <Button type="button" variant="danger" disabled={busy} icon={<Trash2 size={14} />} onClick={() => (removing ? void send(() => rpc("vault.remove", { id: login.id })) : setRemoving(true))}>
              {removing ? "Confirm removal" : "Remove"}
            </Button>
          )}
          <Button type="button" variant="ghost" disabled={busy} onClick={() => (removing ? setRemoving(false) : onDone())}>
            Cancel
          </Button>
          {!removing && (
            <Button type="submit" variant="primary" disabled={!ready} loading={busy}>
              Save
            </Button>
          )}
        </div>
      </form>
    </Modal>
  );
}

export function PasswordsSection() {
  const conn = useJarvis((x) => x.conn);
  const name = useJarvis((x) => x.settings?.persona.name || "Argus");
  const vault = useJarvis((x) => x.settings?.vault);
  const main = useMainPc();
  const where = pcName(main);
  const [st, setSt] = useState<VaultStatus | null>(null);
  const [loadErr, setLoadErr] = useState<string | null>(null);
  const [recent, setRecent] = useState<VaultSignIn[] | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [vaultName, setVaultName] = useState(vault?.vaultName ?? "Argus");
  const [pick, setPick] = useState("");
  const [own, setOwn] = useState<OwnLoginInfo[] | null>(null);
  const [ownErr, setOwnErr] = useState<string | null>(null);
  const [editing, setEditing] = useState<OwnLoginInfo | "new" | null>(null);

  useEffect(() => setVaultName(vault?.vaultName ?? "Argus"), [vault?.vaultName]);

  const load = useCallback((refresh = false) => {
    void rpc("vault.status", { refresh }, 40_000).then(
      (r) => (setSt(r), setLoadErr(null)),
      (e) => (setSt(null), setLoadErr(e instanceof Error ? e.message : String(e))),
    );
    void rpc("vault.own", {}).then(
      (r) => (setOwn(r), setOwnErr(null)),
      (e) => (setOwn(null), setOwnErr(e instanceof Error ? e.message : String(e))),
    );
    void rpc("vault.recent", { limit: 30 }).then(setRecent, () => setRecent([]));
  }, []);
  useEffect(() => {
    if (conn !== "connected") return;
    load(true);
    // A console window finishing, the list of sites filling in, a sign-in from a chat: look again now and then.
    const t = setInterval(() => load(false), 5000);
    return () => clearInterval(t);
  }, [conn, load]);

  // Proton Pass's state can take a while (its own command line is asked); the saved logins don't wait for it.
  if (!st && !own && !ownErr) return <p className="settings__note">{conn !== "connected" ? "Not connected." : "Loading…"}</p>;

  const local = !main && conn === "connected";
  const vn = st?.vaultName || vault?.vaultName || "Argus";
  const run = async (what: "install" | "signIn" | "unlock" | "lock" | "check") => {
    setBusy(what);
    try {
      if (what === "lock") setSt(await rpc("vault.lock", {}, 40_000));
      else if (what === "check") setSt(await rpc("vault.status", { refresh: true }, 40_000));
      else {
        await rpc(what === "install" ? "vault.install" : what === "signIn" ? "vault.signIn" : "vault.unlock", {}, 40_000);
        load(false);
      }
    } catch (e) {
      toast({ title: "Proton Pass", body: e instanceof Error ? e.message : String(e), level: "error" }, 10_000);
    } finally {
      setBusy(null);
    }
  };

  const action = (() => {
    if (!st) return null;
    if (st.console) return <Button size="sm" disabled>Window open</Button>;
    const at = main ? `On ${main}` : undefined;
    switch (st.state) {
      case "not-installed":
        return (
          <Button size="sm" variant="primary" loading={busy === "install"} disabled={!local} title={at} onClick={() => void run("install")}>
            Install
          </Button>
        );
      case "signed-out":
      case "keyring":
        return (
          <Button size="sm" variant="primary" loading={busy === "signIn"} disabled={!local} title={at} onClick={() => void run("signIn")}>
            Sign in
          </Button>
        );
      case "locked":
        return (
          <Button size="sm" variant="primary" loading={busy === "unlock"} disabled={!local} title={at} onClick={() => void run("unlock")}>
            Unlock
          </Button>
        );
      case "ready":
        return (
          <Button size="sm" loading={busy === "lock"} onClick={() => void run("lock")}>
            Lock now
          </Button>
        );
      case "unavailable":
        return null;
      default:
        return (
          <Button size="sm" loading={busy === "check"} onClick={() => void run("check")}>
            Check again
          </Button>
        );
    }
  })();

  const word = st && (STATE_WORD[st.state] ?? STATE_WORD.error);

  const alwaysOk = vault?.alwaysOk ?? [];
  // Argus's own logins and Proton Pass's, by site.
  const bySite = new Map<string, { title: string; username: string }[]>();
  for (const l of own ?? []) bySite.set(l.site, [...(bySite.get(l.site) ?? []), { title: "Saved here", username: l.username }]);
  for (const s of st?.sites ?? []) {
    const had = bySite.get(s.site) ?? [];
    bySite.set(s.site, [...had, ...s.accounts.filter((a) => !had.some((h) => h.username.toLowerCase() === a.username.toLowerCase()))]);
  }
  const sites = [...bySite].map(([site, accounts]) => ({ site, accounts })).sort((x, y) => x.site.localeCompare(y.site));
  const accountsOn = (site: string) => sites.find((s) => s.site === site)?.accounts ?? [];
  const setSites = async (next: VaultAlwaysOk[]) => {
    // Core stores it and sends the new settings to every app (settings.updated).
    await rpcSafe("vault.setSites", { sites: next }, "Couldn't change the list");
  };
  const options = sites.flatMap((s) => [
    { value: JSON.stringify({ site: s.site }), label: `${s.site}, any account`, on: alwaysOk.some((a) => a.site === s.site && !a.account) },
    ...(s.accounts.length > 1
      ? s.accounts
          .filter((a) => a.username)
          .map((a) => ({ value: JSON.stringify({ site: s.site, account: a.username }), label: `${s.site}, only ${a.username}`, on: alwaysOk.some((x) => x.site === s.site && (!x.account || x.account.toLowerCase() === a.username.toLowerCase())) }))
      : []),
  ]);
  const free = options.filter((o) => !o.on);

  const saveName = () => {
    const v = vaultName.replace(/\s+/g, " ").trim();
    if (!v || v === vault?.vaultName) return setVaultName(vault?.vaultName ?? "Argus");
    void patchSettings({ vault: { vaultName: v } }).then(() => load(true));
  };

  return (
    <>
      <Group
        title="Saved logins"
        description={`${name} signs you in to websites with these, typing them into its browser itself. The AI never sees a password or a code.`}
        more={
          <>
            Sign in to a site yourself in the built-in browser and {name} offers to save the login, or add one here. A login is filled only on an https page
            of its own site (github.com and gist.github.com, never github.com.evil.io, a lookalike, another site's frame or an http page), and only after
            you say yes, unless the site is on the always-OK list below. That holds in every autonomy mode. Passwords are kept encrypted on {where}, locked
            to your Windows account, and can't be shown again here. They aren't in backups. A program running as you could still get at them, as with the
            passwords any browser saves.
          </>
        }
      >
        {ownErr ? (
          <p className="settings__note settings__note--warn">{ownErr}</p>
        ) : own == null ? null : own.length === 0 ? (
          <p className="settings__note">Nothing saved yet.</p>
        ) : (
          <ul className="feed-list" role="list">
            {own.map((l) => (
              <li key={l.id} className="feed">
                <KeyRound size={16} className="feed__icon" />
                <div className="feed__main">
                  <div className="feed__name">{l.site}</div>
                  <div className="feed__meta">
                    <span>{l.username}</span>
                    {l.hasCode && <span>fills one-time codes</span>}
                    <span title={new Date(l.updatedAt).toLocaleString()}>saved {relativeTime(l.updatedAt).toLowerCase()}</span>
                  </div>
                </div>
                {local && <IconButton size="sm" label={`Change the login for ${l.site} (${l.username})`} icon={<Pencil size={14} />} onClick={() => setEditing(l)} />}
              </li>
            ))}
          </ul>
        )}
        <Row label="Add a login" hint={main ? `Logins are saved on ${main}. Add or change them there.` : "Type one in, with its website."}>
          <Button size="sm" icon={<Plus size={14} />} disabled={!local || !!ownErr} onClick={() => setEditing("new")}>
            Add
          </Button>
        </Row>
      </Group>
      {editing && <LoginForm key={editing === "new" ? "new" : editing.id} login={editing === "new" ? null : editing} name={name} onDone={() => setEditing(null)} onSaved={setOwn} />}

      <Group title="Always OK" description={`Sign-ins to these sites don't ask first. Every other sign-in asks you each time, even in “Never ask” mode. Only you can change this list, here.`}>
        {alwaysOk.length === 0 ? (
          <p className="settings__note">Nothing yet. Every sign-in asks first.</p>
        ) : (
          <ul className="feed-list" role="list">
            {alwaysOk.map((a) => {
              const accts = accountsOn(a.site);
              const shown = a.account ? accts.filter((x) => x.username.toLowerCase() === a.account!.toLowerCase()) : accts;
              return (
                <li key={`${a.site}|${a.account ?? ""}`} className="feed">
                  <Globe size={16} className="feed__icon" />
                  <div className="feed__main">
                    <div className="feed__name">{a.site}</div>
                    <div className="feed__meta">
                      <span>{a.account ? `only ${a.account}` : "any account"}</span>
                      {sites.length > 0 && (own?.some((l) => l.site === a.site) || st?.state === "ready") && (
                        <span className={cx(!shown.length && "feed__error")}>{shown.length ? shown.map((x) => `${x.title} (${x.username || "no username"})`).join(", ") : "No saved login for it"}</span>
                      )}
                    </div>
                  </div>
                  <IconButton size="sm" label={`Remove ${a.site}`} icon={<Trash2 size={14} />} onClick={() => void setSites(alwaysOk.filter((x) => x !== a))} />
                </li>
              );
            })}
          </ul>
        )}
        <Row label="Add a site" hint={sites.length ? "From your saved logins." : "Save a login first, then pick its site here."} htmlFor="vault-add">
          <div className="inline-field">
            <Select id="vault-add" value={pick} disabled={!free.length} onChange={(e) => setPick(e.target.value)}>
              <option value="">{free.length ? "Choose a site" : "No sites to add"}</option>
              {free.map((o) => (
                <option key={o.value} value={o.value}>
                  {o.label}
                </option>
              ))}
            </Select>
            <Button
              disabled={!pick || conn !== "connected"}
              onClick={() => {
                const next = JSON.parse(pick) as VaultAlwaysOk;
                setPick("");
                void setSites([...alwaysOk.filter((x) => !(x.site === next.site && (!next.account || x.account === next.account))), next]);
              }}
            >
              Add
            </Button>
          </div>
        </Row>
      </Group>

      <Group
        title="Proton Pass"
        description={`Optional. ${name} can also use the logins in one Proton Pass vault, for sites it has no login of its own for.`}
        more={
          <>
            Only the “{vn}” vault is read: put in it just the logins {name} may use, and your other vaults stay out of reach. {name} never stores your
            Proton password: you sign Proton Pass in yourself, in a window it opens on {where}.
          </>
        }
      >
        <Row
          label="Proton Pass"
          hint={
            !st || !word ? (
              (loadErr ?? "Checking…")
            ) : (
              <>
                <span className={cx("vault__state", `is-${word.tone}`)} title={st.version ? `pass-cli ${st.version}` : undefined}>
                  {word.word}.
                </span>{" "}
                {st.console ? CONSOLE_WORD[st.console] : (SAY[st.state]?.(where) ?? (st.state === "ready" ? readyLine(st, vn) : st.message))}
                {main && st.state !== "ready" && st.state !== "unavailable" && <> Set it up on {main}.</>}
              </>
            )
          }
        >
          {action}
        </Row>
        <Row label="Vault" hint={`The one vault ${name} reads. Make it in Proton Pass and move in the logins it may use.`} htmlFor="vault-name">
          <TextInput
            id="vault-name"
            className="vault__name"
            spellCheck={false}
            autoComplete="off"
            maxLength={60}
            value={vaultName}
            onChange={(e) => setVaultName(e.target.value)}
            onBlur={saveName}
            onKeyDown={(e) => e.key === "Enter" && (e.target as HTMLInputElement).blur()}
          />
        </Row>
        <Row label="Lock by itself" hint={`Locks Proton Pass on ${where} after this long without a sign-in.`} htmlFor="vault-lock">
          <Select id="vault-lock" value={String(vault?.autoLockHours ?? 0)} onChange={(e) => void patchSettings({ vault: { autoLockHours: Number(e.target.value) } })}>
            {LOCK_AFTER.map((o) => (
              <option key={o.hours} value={o.hours}>
                {o.label}
              </option>
            ))}
          </Select>
        </Row>
      </Group>

      <Group title="Recent sign-ins" description={`Every time ${name} filled a login, or asked and you said no.`}>
        {recent == null ? null : recent.length === 0 ? (
          <p className="settings__note">None yet.</p>
        ) : (
          <ul className="feed-list" role="list">
            {recent.map((r) => {
              const o = OUTCOME[r.outcome] ?? { word: r.outcome };
              return (
                <li key={r.id} className="feed">
                  <KeyRound size={16} className={cx("feed__icon", o.warn && "is-bad")} />
                  <div className="feed__main">
                    <div className="feed__name">
                      {r.site} <span className="vault__acct">· {r.account || r.title}</span>
                    </div>
                    <div className="feed__meta">
                      <span className={cx(o.warn && "feed__error")}>{o.word}</span>
                      <span>{r.approvedBy}</span>
                      <span title={new Date(r.at).toLocaleString()}>{relativeTime(r.at)}</span>
                    </div>
                    {r.outcome !== "submitted" && r.outcome !== "declined" && r.detail && <div className="vault__detail">{r.detail}</div>}
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </Group>
    </>
  );
}
