import { useCallback, useEffect, useState } from "react";
import { Globe, KeyRound, Trash2 } from "lucide-react";
import type { VaultAlwaysOk, VaultSignIn, VaultStatus } from "@jarvis/protocol";
import { Button, IconButton, Select, TextInput, cx } from "@/components/ui";
import { relativeTime } from "@/lib/format";
import { patchSettings, rpc, rpcSafe, toast, useJarvis } from "@/lib/store";
import { Group, Row } from "./Settings";
import { pcName, useMainPc } from "../Satellite";

// ───────────────────────── Passwords (Proton Pass) ─────────────────────────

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

  useEffect(() => setVaultName(vault?.vaultName ?? "Argus"), [vault?.vaultName]);

  const load = useCallback((refresh = false) => {
    void rpc("vault.status", { refresh }, 40_000).then(
      (r) => (setSt(r), setLoadErr(null)),
      (e) => (setSt(null), setLoadErr(e instanceof Error ? e.message : String(e))),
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

  if (!st) return <p className={cx("settings__note", loadErr && "settings__note--warn")}>{conn !== "connected" ? "Not connected." : (loadErr ?? "Loading…")}</p>;

  const local = !main && conn === "connected";
  const vn = st.vaultName || "Argus";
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

  const word = STATE_WORD[st.state] ?? STATE_WORD.error;

  const alwaysOk = vault?.alwaysOk ?? [];
  const sites = st.sites ?? [];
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
        description={`${name} signs you in to websites with logins from your Proton Pass “${vn}” vault, typing them into its Chrome itself. The AI never sees a password or a code.`}
        more={
          <>
            Only the “{vn}” vault is read: put in it just the logins {name} may use, and your other vaults stay out of reach. A login is filled only on an
            https page of its own saved site (github.com and gist.github.com, never github.com.evil.io, a lookalike, another site's frame or an http page),
            and only after you say yes, unless the site is on the always-OK list below. That holds in every autonomy mode. {name} never stores your Proton
            password: you sign Proton Pass in yourself, in a window it opens on {where}. Each sign-in is listed under Recent sign-ins.
          </>
        }
      >
        <Row
          label="Proton Pass"
          hint={
            <>
              <span className={cx("vault__state", `is-${word.tone}`)} title={st.version ? `pass-cli ${st.version}` : undefined}>
                {word.word}.
              </span>{" "}
              {st.console ? CONSOLE_WORD[st.console] : (SAY[st.state]?.(where) ?? (st.state === "ready" ? readyLine(st, vn) : st.message))}
              {main && st.state !== "ready" && st.state !== "unavailable" && <> Set it up on {main}.</>}
            </>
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
                      {st.state === "ready" && sites.length > 0 && (
                        <span className={cx(!shown.length && "feed__error")}>{shown.length ? shown.map((x) => `${x.title} (${x.username || "no username"})`).join(", ") : `No login for it in “${vn}”`}</span>
                      )}
                    </div>
                  </div>
                  <IconButton size="sm" label={`Remove ${a.site}`} icon={<Trash2 size={14} />} onClick={() => void setSites(alwaysOk.filter((x) => x !== a))} />
                </li>
              );
            })}
          </ul>
        )}
        <Row label="Add a site" hint={st.state === "ready" ? (sites.length ? "From the logins in your vault." : "Listing the vault's sites…") : "Sign in to Proton Pass to pick from your vault's sites."} htmlFor="vault-add">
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
