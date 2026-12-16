/**
 * "Second PC" (satellite) UI: connect this PC to a main PC with a text pairing code, show the link
 * state, and the copyable code on the main PC's pairing panel.
 */
import { useEffect, useState } from "react";
import { AlertTriangle, ArrowDownToLine, Check, Copy, Laptop, Link2, RotateCw, Unlink } from "lucide-react";
import type { SatelliteStatus } from "@jarvis/protocol";
import { Button, Spinner, TextArea, cx } from "@/components/ui";
import { relativeTime } from "@/lib/format";
import { rpc, rpcSafe, toast, useJarvis } from "@/lib/store";
import "@/styles/satellite.css";

export function useSatellite(): SatelliteStatus | null {
  return useJarvis((s) => s.satellite);
}

export const isSatellite = (s: SatelliteStatus | null | undefined) => s?.mode === "satellite";

const mainOf = (s: SatelliteStatus | null | undefined) => s?.mainName || "your main PC";

/**
 * On a PC connected to a main PC: the main PC's name. Its settings and setup (mail, files, money, backups, keys…)
 * are shown and changed there through this PC (the main PC allows it while its trustPcs is on). Else null.
 */
export function useMainPc(): string | null {
  const s = useSatellite();
  return isSatellite(s) ? mainOf(s) : null;
}

/** "this PC", or the main PC's name on a connected PC. */
export const pcName = (main: string | null) => main ?? "this PC";

/** Paste a code from the main PC and pair. */
export function ConnectMainPc({ onConnected, autoFocus }: { onConnected?: (s: SatelliteStatus) => void; autoFocus?: boolean }) {
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const conn = useJarvis((s) => s.conn);
  const connect = async () => {
    setBusy(true);
    setError(null);
    try {
      const st = await rpc("satellite.pair", { code: code.trim() }, 45_000);
      useJarvis.setState({ satellite: st });
      setCode("");
      onConnected?.(st);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="sat-connect">
      <ol className="sat-connect__steps">
        <li>
          On your main PC, open Argus → <strong>Devices</strong> → <strong>Pair a device</strong>.
        </li>
        <li>
          Copy the <strong>PC pairing code</strong> under the QR code and paste it here.
        </li>
      </ol>
      <TextArea
        className="sat-connect__input mono"
        value={code}
        onChange={(e) => setCode(e.target.value)}
        placeholder="jarvis1:…"
        rows={3}
        spellCheck={false}
        autoFocus={autoFocus}
        aria-label="PC pairing code"
        onKeyDown={(e) => {
          if (e.key === "Enter" && !e.shiftKey && code.trim()) {
            e.preventDefault();
            void connect();
          }
        }}
      />
      {error && (
        <p className="sat-connect__error" role="alert">
          {error}
        </p>
      )}
      <div className="sat-connect__actions">
        <span className="sat-connect__note">Both PCs need to be on the same network or tailnet. The code works once and expires after 10 minutes.</span>
        <Button variant="primary" icon={<Link2 size={15} />} loading={busy} disabled={!code.trim() || conn !== "connected"} onClick={() => void connect()}>
          Connect
        </Button>
      </div>
    </div>
  );
}

function stateText(s: SatelliteStatus): { title: string; tone: "ok" | "busy" | "warn" | "error" } {
  const main = mainOf(s);
  switch (s.state) {
    case "connected":
      return { title: `Connected to ${main}`, tone: "ok" };
    case "revoked":
      return { title: `${main} removed this PC`, tone: "error" };
    case "unreachable":
      return { title: `Can't reach ${main}`, tone: "warn" };
    default:
      return { title: `Connecting to ${main}…`, tone: "busy" };
  }
}

/** Link state + actions, for Devices and Settings → System. */
export function SatelliteCard() {
  const s = useSatellite();
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [repair, setRepair] = useState(false);
  if (!s || s.mode !== "satellite") return null;
  const t = stateText(s);
  const leave = async () => {
    setBusy(true);
    const st = await rpcSafe("satellite.leave", {}, "Couldn't disconnect");
    setBusy(false);
    setConfirm(false);
    if (st) {
      useJarvis.setState({ satellite: st });
      toast({ title: "This is your main PC again", body: `You can also remove it from ${mainOf(s)}'s Devices list.`, level: "info" }, 7000);
    }
  };
  return (
    <div className="sat-card">
      <div className="device device--host sat-card__row">
        <span className={cx("device__icon", s.state === "connected" && "is-online")}>
          <Laptop size={18} strokeWidth={1.6} />
        </span>
        <div className="device__main">
          <div className="device__name">{t.title}</div>
          <div className="device__meta">
            {s.state === "connected" ? (
              <>
                <span>Chats, memory and the brain live on {mainOf(s)}. Voice, hotkeys and audio stay on this PC.</span>
                {s.host && <span className="mono">{s.host}</span>}
              </>
            ) : (
              <>
                {s.detail && <span>{s.detail}</span>}
                {s.connectedAt && <span>Last connected {relativeTime(s.connectedAt)}</span>}
              </>
            )}
          </div>
        </div>
        {s.state !== "connected" && s.state !== "revoked" && (
          <Button size="sm" variant="ghost" icon={<RotateCw size={13} />} onClick={() => void rpcSafe("satellite.retry", {}, "Couldn't retry")}>
            Retry now
          </Button>
        )}
        {s.state === "revoked" && (
          <Button size="sm" variant="primary" onClick={() => setRepair((v) => !v)}>
            Pair again
          </Button>
        )}
        {confirm ? (
          <div className="device__confirm">
            <span>Use this as a main PC?</span>
            <Button size="sm" variant="ghost" onClick={() => setConfirm(false)}>
              Keep
            </Button>
            <Button size="sm" variant="danger" loading={busy} onClick={() => void leave()}>
              Disconnect
            </Button>
          </div>
        ) : (
          <Button size="sm" variant="ghost" icon={<Unlink size={13} />} onClick={() => setConfirm(true)}>
            Disconnect
          </Button>
        )}
      </div>
      {repair && s.state === "revoked" && <ConnectMainPc autoFocus onConnected={() => setRepair(false)} />}
      <UpdateRow s={s} />
    </div>
  );
}

/** A newer Argus is on the main PC: install it from there (Argus closes and restarts by itself). */
function UpdateRow({ s }: { s: SatelliteStatus }) {
  const [starting, setStarting] = useState(false);
  const u = s.update;
  if (!u) return null;
  const main = mainOf(s);
  const install = async () => {
    setStarting(true);
    await rpcSafe("update.install", {}, "Couldn't update");
    setStarting(false);
  };
  const working = u.state === "downloading" || u.state === "installing";
  return (
    <div className={cx("sat-update", u.state === "error" && "is-error")} role="status">
      <span className="sat-update__icon" aria-hidden="true">
        {working ? <Spinner size={14} /> : <ArrowDownToLine size={15} strokeWidth={1.8} />}
      </span>
      <div className="sat-update__main">
        <div className="sat-update__title">Argus {u.version} is ready on {main}</div>
        <div className="sat-update__meta">
          {u.state === "downloading"
            ? `Downloading… ${Math.round((u.progress ?? 0) * 100)}%`
            : u.state === "installing"
              ? "Installing. Argus will close and open again in a moment."
              : u.state === "error"
                ? (u.detail ?? "The update didn't finish. Try again.")
                : "Argus closes for a moment while it updates, then opens again."}
        </div>
      </div>
      {!working && (
        <Button size="sm" variant="primary" loading={starting} disabled={s.state !== "connected"} onClick={() => void install()}>
          {u.state === "error" ? "Try again" : "Update now"}
        </Button>
      )}
    </div>
  );
}

/** Banner (dashboard) while a satellite can't use its main PC. */
export function SatelliteBanner() {
  const s = useSatellite();
  const conn = useJarvis((x) => x.conn);
  const down = conn === "connected" && s?.mode === "satellite" && s.state !== "connected";
  const [visible, setVisible] = useState(false);
  useEffect(() => {
    if (!down) {
      setVisible(false);
      return;
    }
    const tm = setTimeout(() => setVisible(true), s?.state === "connecting" ? 2500 : 0);
    return () => clearTimeout(tm);
  }, [down, s?.state]);
  if (!down || !visible || !s) return null;
  const t = stateText(s);
  return (
    <div className={cx("core-banner", t.tone === "error" ? "core-banner--error" : t.tone === "warn" && "core-banner--warn")} role="status">
      {t.tone === "busy" ? <Spinner size={14} /> : <AlertTriangle size={15} />}
      <span className="core-banner__title">{t.title}</span>
      <span className="core-banner__detail">
        {s.state === "revoked" ? "Pair this PC again from Devices." : (s.detail ?? "Chats need your main PC. Check it's on and Argus is running.")}
      </span>
      {s.state !== "revoked" && (
        <Button size="sm" variant="ghost" icon={<RotateCw size={13} />} onClick={() => void rpcSafe("satellite.retry", {}, "Couldn't retry")}>
          Retry now
        </Button>
      )}
    </div>
  );
}

/** The copyable text form of the pairing payload, for pairing another PC (main PC's pair panel). */
export function PcPairCode({ text }: { text: string }) {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {
      toast({ title: "Couldn't copy", body: "Select the code and copy it by hand.", level: "error" });
    }
  };
  return (
    <div className="sat-code">
      <div className="sat-code__head">
        <span className="pair__k">PC pairing code</span>
        <Button size="sm" variant="ghost" icon={copied ? <Check size={13} /> : <Copy size={13} />} onClick={() => void copy()}>
          {copied ? "Copied" : "Copy"}
        </Button>
      </div>
      <code className="sat-code__text mono selectable">{text}</code>
      <p className="sat-code__note">
        For a laptop or second PC: install Argus there, choose <strong>Connect to my main PC</strong> in setup (or Settings → System), and paste this code. It
        then uses this PC's brain, chats and memory, and Argus here can use its apps.
      </p>
    </div>
  );
}

/** Settings → System: this PC's role. */
export function RoleGroupBody() {
  const s = useSatellite();
  const [open, setOpen] = useState(false);
  if (isSatellite(s)) return <SatelliteCard />;
  return (
    <div className="sat-role">
      <p className="sat-role__text">
        This is your main PC: it runs the brain and keeps your chats and memory. On a laptop or second PC, connect it to your main PC instead.
      </p>
      {open ? (
        <ConnectMainPc autoFocus onConnected={() => setOpen(false)} />
      ) : (
        <div className="btn-row">
          <Button icon={<Link2 size={14} />} onClick={() => setOpen(true)}>
            Connect to my main PC…
          </Button>
        </div>
      )}
    </div>
  );
}
