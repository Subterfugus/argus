import { useCallback, useEffect, useRef, useState } from "react";
import { Mail, Trash2 } from "lucide-react";
import type { MailStatus } from "@jarvis/protocol";
import { Button, IconButton, Select, Switch, TextInput, cx } from "@/components/ui";
import { relativeTime } from "@/lib/format";
import { native } from "@/lib/native";
import { rpc, toast, useJarvis } from "@/lib/store";
import { Group, Row } from "./Settings";
import { pcName, useMainPc } from "../Satellite";

type Kind = "google" | "microsoft";
const NAME: Record<Kind, string> = { google: "Gmail", microsoft: "Outlook" };
const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));

const DAY_SETS: { label: string; days: number[] }[] = [
  { label: "Monday to Friday", days: [1, 2, 3, 4, 5] },
  { label: "Monday to Saturday", days: [1, 2, 3, 4, 5, 6] },
  { label: "Sunday to Thursday", days: [0, 1, 2, 3, 4] },
  { label: "Every day", days: [0, 1, 2, 3, 4, 5, 6] },
];

interface Waiting {
  flowId: string;
  kind: Kind;
  userCode?: string;
  verificationUri?: string;
}

/** Settings → Email & calendars: the owner's OAuth clients, connected accounts, and how mail and meetings are handled. */
export function MailSection() {
  const conn = useJarvis((x) => x.conn);
  // On a PC connected to a main PC this is the main PC's mail (relayed).
  const main = useMainPc();
  const [st, setSt] = useState<MailStatus | null>(null);
  const [loadErr, setLoadErr] = useState<string | null>(null);
  const [waiting, setWaiting] = useState<Waiting | null>(null);
  const [checking, setChecking] = useState(false);
  const timer = useRef<ReturnType<typeof setInterval> | null>(null);

  const load = useCallback(
    () =>
      void rpc("mail.status", {}).then(
        (r) => (setSt(r), setLoadErr(null)),
        (e) => setLoadErr(errText(e)),
      ),
    [],
  );
  useEffect(() => {
    if (conn !== "connected") return;
    load();
    const t = setInterval(load, 30_000);
    return () => clearInterval(t);
  }, [conn, load]);

  // While a sign-in is open, ask how it's going every second.
  useEffect(() => {
    if (!waiting) return;
    timer.current = setInterval(() => {
      void rpc("mail.connectStatus", { flowId: waiting.flowId }).then((r) => {
        if (r.state === "waiting") return;
        setWaiting(null);
        load();
        if (r.state === "done") toast({ title: `Connected ${r.email ?? NAME[waiting.kind]}`, body: "New mail and meetings show up within a few minutes.", level: "success" }, 3500);
        else toast({ title: "The sign-in didn't finish", body: r.error, level: "error" });
      }, () => {});
    }, 1000);
    return () => {
      if (timer.current) clearInterval(timer.current);
    };
  }, [waiting, load]);

  if (!st) return loadErr ? <p className="settings__note settings__note--warn">{loadErr}</p> : null;

  const connect = async (kind: Kind, device = false) => {
    try {
      const r = await rpc("mail.connect", { provider: kind, ...(device ? { device: true } : {}) }, 30_000);
      setWaiting({ flowId: r.flowId, kind, ...(r.userCode ? { userCode: r.userCode, verificationUri: r.verificationUri } : {}) });
      const open = r.url ?? r.verificationUri;
      if (open) void native.openUrl(open);
    } catch (e) {
      toast({ title: `Couldn't start the ${NAME[kind]} sign-in`, body: errText(e), level: "error" });
    }
  };
  const cancel = () => {
    if (waiting) void rpc("mail.cancelConnect", { flowId: waiting.flowId }).catch(() => {});
    setWaiting(null);
  };
  const call = async <T,>(p: Promise<T>, fail: string): Promise<T | null> => {
    try {
      return await p;
    } catch (e) {
      toast({ title: fail, body: errText(e), level: "error" });
      return null;
    }
  };
  const setConfig = (patch: Partial<MailStatus["config"]>) => void call(rpc("mail.setConfig", patch), "Couldn't save that").then((r) => r && setSt(r));
  const c = st.config;
  const daySet = DAY_SETS.find((d) => d.days.join() === c.workDays.join());

  return (
    <>
      <Group title="Accounts" description="Argus reads, sorts and drafts mail in these accounts, and keeps their calendars next to its own. Nothing is sent without your OK.">
        {st.accounts.length === 0 ? (
          <p className="settings__note">No accounts yet. Set up a Google or Microsoft client below, then connect.</p>
        ) : (
          <ul className="feed-list" role="list">
            {st.accounts.map((a) => (
              <li key={a.id} className="feed">
                <Mail size={16} className={cx("feed__icon", (a.state === "error" || a.state === "reconnect") && "is-bad")} />
                <div className="feed__main">
                  <div className="feed__name">{a.email}</div>
                  <div className="feed__meta">
                    <span>{NAME[a.provider]}</span>
                    {a.state === "reconnect" ? (
                      <span className="feed__error">Sign in again: {a.detail}</span>
                    ) : a.state === "error" ? (
                      <span className="feed__error">{a.detail}</span>
                    ) : (
                      <span>{a.lastPoll ? `checked ${relativeTime(a.lastPoll)}` : "first check soon"}</span>
                    )}
                    {a.needsYou > 0 && <span>{a.needsYou} need you</span>}
                  </div>
                </div>
                {a.state === "reconnect" && (
                  <Button size="sm" onClick={() => void connect(a.provider, !!main)} disabled={!!waiting || (!!main && a.provider === "google")} title={main && a.provider === "google" ? `Reconnect it on ${main}` : undefined}>
                    Reconnect
                  </Button>
                )}
                <IconButton size="sm" label={`Disconnect ${a.email}`} icon={<Trash2 size={14} />} onClick={() => void call(rpc("mail.disconnect", { id: a.id }), "Couldn't disconnect it").then((r) => r && setSt(r))} />
              </li>
            ))}
          </ul>
        )}
        {waiting ? (
          <Row
            label={waiting.userCode ? "Enter this code at microsoft.com/devicelogin" : `Finish signing in to ${NAME[waiting.kind]} in your browser`}
            hint={waiting.userCode ? <span className="mono mail-code">{waiting.userCode}</span> : "This page updates by itself when you're done."}
          >
            <Button variant="ghost" onClick={cancel}>
              Cancel
            </Button>
          </Row>
        ) : (
          <Row
            label="Connect an account"
            hint={
              main
                ? `Outlook signs in with a code you enter in any browser. Connect Gmail on ${main}: Google's sign-in comes back to a browser there.`
                : st.clients.microsoft
                  ? "Outlook can also sign in with a code, if the browser sign-in doesn't come back."
                  : st.clients.google
                    ? "For Outlook, add the Microsoft client below first."
                    : "Add the Google or Microsoft client below first."
            }
          >
            <div className="inline-field">
              <Button disabled={!st.clients.google || conn !== "connected" || !!main} title={main ? `Connect Gmail on ${main}` : undefined} onClick={() => void connect("google")}>
                Gmail
              </Button>
              <Button disabled={!st.clients.microsoft || conn !== "connected"} onClick={() => void connect("microsoft", !!main)}>
                Outlook
              </Button>
              {st.clients.microsoft && !main && (
                <Button variant="ghost" onClick={() => void connect("microsoft", true)}>
                  Use a code
                </Button>
              )}
            </div>
          </Row>
        )}
        {st.accounts.length > 0 && (
          <Row label="Check now" hint={`Argus looks for new mail every ${c.pollMinutes} minutes.`}>
            <Button
              size="sm"
              loading={checking}
              onClick={() => {
                setChecking(true);
                void call(rpc("mail.checkNow", {}, 60_000), "Couldn't check")
                  .then((r) => r && setSt(r))
                  .finally(() => setChecking(false));
              }}
            >
              Check
            </Button>
          </Row>
        )}
      </Group>

      <GoogleClient st={st} onSaved={setSt} where={pcName(main)} />
      <MicrosoftClient st={st} onSaved={setSt} where={pcName(main)} />

      <Group title="Mail and meetings">
        <Row label="Sort new mail" hint="A small model sorts new mail into needs you, FYI and can archive. Nothing is archived unless you made a rule for it." htmlFor="mail-triage">
          <Switch id="mail-triage" label="Sort new mail" checked={c.triage} onChange={(v) => setConfig({ triage: v })} />
        </Row>
        <Row label="Speak up about mail that needs you" htmlFor="mail-notify">
          <Switch id="mail-notify" label="Speak up about mail" checked={c.notify} disabled={!c.triage} onChange={(v) => setConfig({ notify: v })} />
        </Row>
        <Row label="Speak up about meetings" hint="Clashes, not enough time to get from one place to the next, and meetings someone else moved or cancelled." htmlFor="mail-cal">
          <Switch id="mail-cal" label="Speak up about meetings" checked={c.calendarNotices} onChange={(v) => setConfig({ calendarNotices: v })} />
        </Row>
        <Row label="Check for new mail" htmlFor="mail-poll">
          <Select id="mail-poll" value={String(c.pollMinutes)} onChange={(e) => setConfig({ pollMinutes: Number(e.target.value) })}>
            {[2, 5, 10, 15, 30].map((m) => (
              <option key={m} value={m}>
                Every {m} minutes
              </option>
            ))}
          </Select>
        </Row>
        <Row label="Working hours" hint="Free time is only offered inside these hours." htmlFor="work-start">
          <div className="inline-field">
            <TextInput id="work-start" type="time" className="time-input" value={c.workStart} onChange={(e) => e.target.value && setConfig({ workStart: e.target.value })} />
            <TextInput aria-label="Until" type="time" className="time-input" value={c.workEnd} onChange={(e) => e.target.value && setConfig({ workEnd: e.target.value })} />
          </div>
        </Row>
        <Row label="Working days" htmlFor="work-days">
          <Select id="work-days" value={daySet?.label ?? "custom"} onChange={(e) => setConfig({ workDays: DAY_SETS.find((d) => d.label === e.target.value)!.days })}>
            {!daySet && <option value="custom">Custom</option>}
            {DAY_SETS.map((d) => (
              <option key={d.label} value={d.label}>
                {d.label}
              </option>
            ))}
          </Select>
        </Row>
        <Row label="Gap around meetings" hint="Kept free before and after each meeting when finding time." htmlFor="work-buffer">
          <Select id="work-buffer" value={String(c.bufferMin)} onChange={(e) => setConfig({ bufferMin: Number(e.target.value) })}>
            {[0, 5, 10, 15, 30].map((m) => (
              <option key={m} value={m}>
                {m === 0 ? "None" : `${m} minutes`}
              </option>
            ))}
          </Select>
        </Row>
      </Group>

      <Group title="Mail rules" description="Argus only files mail away by rules you made. Ask it, for example: “always archive mail from news@example.com”.">
        {st.rules.length === 0 ? (
          <p className="settings__note">No rules.</p>
        ) : (
          <ul className="feed-list" role="list">
            {st.rules.map((r) => (
              <li key={r.id} className="feed">
                <div className="feed__main">
                  <div className="feed__name">{r.text}</div>
                </div>
                <IconButton size="sm" label="Remove rule" icon={<Trash2 size={14} />} onClick={() => void call(rpc("mail.removeRule", { id: r.id }), "Couldn't remove it").then((x) => x && setSt(x))} />
              </li>
            ))}
          </ul>
        )}
      </Group>
    </>
  );
}

function GoogleClient({ st, onSaved, where }: { st: MailStatus; onSaved: (s: MailStatus) => void; where: string }) {
  const [id, setId] = useState("");
  const [secret, setSecret] = useState("");
  const [busy, setBusy] = useState(false);
  const save = async (clientId: string | null) => {
    setBusy(true);
    try {
      onSaved(await rpc("mail.setClient", { provider: "google", clientId, ...(clientId ? { clientSecret: secret.trim() } : {}) }));
      setId("");
      setSecret("");
    } catch (e) {
      toast({ title: "Couldn't save the Google client", body: errText(e), level: "error" });
    } finally {
      setBusy(false);
    }
  };
  const g = st.clients.google;
  const steps = (
    <ol>
      <li>
        Open <b>console.cloud.google.com</b> and pick your project (Argus).
      </li>
      <li>
        <b>APIs &amp; Services → Library</b>: turn on <b>Gmail API</b> and <b>Google Calendar API</b>.
      </li>
      <li>
        <b>Google Auth Platform → Branding</b> (the OAuth consent screen): app name Argus, your address as the support and developer contact. Under <b>Audience</b> choose <b>External</b> and add your
        Gmail address as a <b>test user</b>.
      </li>
      <li>
        <b>Clients → Create client</b>, application type <b>Desktop app</b>, name it Argus. Copy the <b>Client ID</b> and <b>Client secret</b> into the boxes below. No redirect address is
        needed: desktop clients accept the one Argus opens on this PC.
      </li>
      <li>
        Connect Gmail. Google warns that the app isn't verified: choose <b>Continue</b> (it's your own app), and allow mail and calendar.
      </li>
      <li>
        While the app is in <b>Testing</b>, Google ends the sign-in after 7 days and the account asks to be reconnected. To keep it signed in, press <b>Publish app</b> under Audience; you can stay
        the only user.
      </li>
    </ol>
  );
  return (
    <Group title="Google client" description="Gmail and Google Calendar sign in through an OAuth client you make in your own Google Cloud project." more={steps} moreBlock>
      {g ? (
        <Row label="OAuth client" hint={`${g.clientIdHint} · saved on ${where}`}>
          <Button variant="ghost" loading={busy} onClick={() => void save(null)}>
            Remove
          </Button>
        </Row>
      ) : (
        <>
          <Row label="Client ID" htmlFor="g-client">
            <TextInput id="g-client" className="wide-input" spellCheck={false} autoComplete="off" placeholder="….apps.googleusercontent.com" value={id} onChange={(e) => setId(e.target.value)} />
          </Row>
          <Row label="Client secret" htmlFor="g-secret">
            <div className="inline-field">
              <TextInput id="g-secret" type="password" spellCheck={false} autoComplete="off" placeholder="GOCSPX-…" value={secret} onChange={(e) => setSecret(e.target.value)} />
              <Button variant="primary" loading={busy} disabled={!id.trim() || !secret.trim()} onClick={() => void save(id.trim())}>
                Save
              </Button>
            </div>
          </Row>
        </>
      )}
    </Group>
  );
}

function MicrosoftClient({ st, onSaved, where }: { st: MailStatus; onSaved: (s: MailStatus) => void; where: string }) {
  const [id, setId] = useState("");
  const [busy, setBusy] = useState(false);
  const save = async (clientId: string | null) => {
    setBusy(true);
    try {
      onSaved(await rpc("mail.setClient", { provider: "microsoft", clientId }));
      setId("");
    } catch (e) {
      toast({ title: "Couldn't save the Microsoft client", body: errText(e), level: "error" });
    } finally {
      setBusy(false);
    }
  };
  const m = st.clients.microsoft;
  const steps = (
    <ol>
      <li>
        Open <b>entra.microsoft.com</b> (or portal.azure.com) and go to <b>App registrations → New registration</b>. If it asks for a directory first, sign up for the free Azure account; that
        makes one.
      </li>
      <li>
        Name it Argus. Under supported account types choose <b>Accounts in any organizational directory and personal Microsoft accounts</b>.
      </li>
      <li>
        Redirect URI: platform <b>Public client/native (mobile &amp; desktop)</b>, address <span className="mono">http://localhost</span>. Register.
      </li>
      <li>
        <b>Authentication</b>: set <b>Allow public client flows</b> to Yes (for signing in with a code). Save.
      </li>
      <li>
        <b>API permissions → Add a permission → Microsoft Graph → Delegated</b>: Mail.ReadWrite, Mail.Send, Calendars.ReadWrite, offline_access and User.Read.
      </li>
      <li>
        On <b>Overview</b>, copy the <b>Application (client) ID</b> into the box below, then connect Outlook. A work or school account may need its administrator to allow the app.
      </li>
    </ol>
  );
  return (
    <Group
      title="Microsoft client"
      description="Outlook.com, Hotmail, Live and work or school accounts sign in through an app registration you make, with no secret."
      more={steps}
      moreBlock
    >
      {m ? (
        <Row label="Application (client) ID" hint={`${m.clientIdHint} · saved on ${where}`}>
          <Button variant="ghost" loading={busy} onClick={() => void save(null)}>
            Remove
          </Button>
        </Row>
      ) : (
        <Row label="Application (client) ID" htmlFor="m-client">
          <div className="inline-field">
            <TextInput id="m-client" className="wide-input" spellCheck={false} autoComplete="off" placeholder="00000000-0000-0000-0000-000000000000" value={id} onChange={(e) => setId(e.target.value)} />
            <Button variant="primary" loading={busy} disabled={!id.trim()} onClick={() => void save(id.trim())}>
              Save
            </Button>
          </div>
        </Row>
      )}
    </Group>
  );
}
