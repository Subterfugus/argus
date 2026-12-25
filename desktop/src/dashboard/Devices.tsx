import { useCallback, useEffect, useState } from "react";
import QRCode from "qrcode";
import { ArrowRight, ChevronRight, Laptop, Monitor, QrCode, RefreshCw, Smartphone } from "lucide-react";
import type { PairedDevice, PairingInfo } from "@jarvis/protocol";
import { Button, Empty, Modal, Spinner, Switch, cx } from "@/components/ui";
import { relativeTime } from "@/lib/format";
import { patchSettings, rpc, rpcSafe, useJarvis } from "@/lib/store";
import { PcPairCode, SatelliteCard, isSatellite, useSatellite } from "./Satellite";
import { useNav } from "./Dashboard";
import { HostStats } from "./HostStats";

export function DevicesView() {
  const devices = useJarvis((s) => s.devices);
  const desktopName = useJarvis((s) => s.desktopName);
  const remote = useJarvis((s) => s.settings?.remoteAccess ?? false);
  const coreVersion = useJarvis((s) => s.coreVersion);
  const conn = useJarvis((s) => s.conn);
  const [resources, setResources] = useState(false);
  const [pairOpen, setPairOpen] = useState(false);
  const satellite = useSatellite();

  useEffect(() => {
    if (conn !== "connected") return;
    void rpc("devices.list", {})
      .then((d) => useJarvis.setState({ devices: d }))
      .catch(() => {});
  }, [conn]);

  if (isSatellite(satellite)) {
    const main = satellite?.mainName || "your main PC";
    // The main PC's paired phones and PCs (relayed): revoke works from here, pairing is done on the main PC.
    const paired = [...devices].sort((a, b) => Number(b.online) - Number(a.online) || (b.lastSeenAt ?? 0) - (a.lastSeenAt ?? 0));
    return (
      <div className="page devices">
        <header className="page__head">
          <div>
            <h1 className="view-title">Devices</h1>
            <p className="page__sub">This PC uses {main}'s Argus. Pair phones and other PCs on {main}.</p>
          </div>
        </header>
        <SatelliteCard />
        {paired.length > 0 && (
          <>
            <h2 className="device-list__title">Paired with {main}</h2>
            <ul className="device-list" role="list">
              {paired.map((d) => (
                <DeviceRow key={d.id} d={d} self={d.kind === "pc" && d.name === satellite?.deviceName} />
              ))}
            </ul>
          </>
        )}
      </div>
    );
  }

  const phones = [...devices].sort((a, b) => Number(b.online) - Number(a.online) || (b.lastSeenAt ?? 0) - (a.lastSeenAt ?? 0));

  return (
    <div className="page devices">
      <header className="page__head">
        <h1 className="view-title">Devices</h1>
        <div className="page__actions">
          <Button variant="primary" icon={<QrCode size={15} />} onClick={() => setPairOpen(true)} disabled={conn !== "connected"}>
            Pair a device
          </Button>
        </div>
      </header>

      <h2 className="device-list__title">This PC</h2>
      <div className="device device--host">
        <span className="device__icon">
          <Monitor size={18} strokeWidth={1.6} />
        </span>
        <div className="device__main">
          <div className="device__name">{desktopName ?? "This PC"}</div>
          <div className="device__meta">
            {coreVersion && <span>Argus {coreVersion}</span>}
          </div>
        </div>
        <label className="device__remote">
          <span>Remote access</span>
          <Switch checked={remote} onChange={(v) => void patchSettings({ remoteAccess: v })} label="Remote access for phones" disabled={conn !== "connected"} />
        </label>
      </div>
      <div className="device-resources">
        <button type="button" aria-expanded={resources} onClick={() => setResources(!resources)}>
          System resources
          <span>Processor, memory and graphics</span>
          <ChevronRight size={15} />
        </button>
        {resources && <HostStats />}
      </div>

      <h2 className="device-list__title">Paired phones and PCs</h2>
      {phones.length === 0 ? (
        <Empty
          className="empty--left"
          title="Nothing paired yet"
          body="Pair a phone or laptop to use Argus from anywhere on your network or tailnet."
        />
      ) : (
        <ul className="device-list" role="list">
          {phones.map((d) => (
            <DeviceRow key={d.id} d={d} />
          ))}
        </ul>
      )}

      <div>
        <button className="device-permissions" onClick={() => useNav.getState().go("settings", "autonomy")}>
          Manage device permissions <ArrowRight size={14} />
        </button>
      </div>

      <Modal open={pairOpen} onClose={() => setPairOpen(false)} title="Pair a device" width={480}>
        <PairPanel />
      </Modal>
    </div>
  );
}

function DeviceRow({ d, self = false }: { d: PairedDevice; self?: boolean }) {
  const [expanded, setExpanded] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const revoke = async () => {
    setBusy(true);
    const ok = await rpcSafe("devices.revoke", { id: d.id }, d.kind === "pc" ? "Couldn't revoke that PC" : "Couldn't revoke that phone");
    setBusy(false);
    if (ok) useJarvis.setState((s) => ({ devices: s.devices.filter((x) => x.id !== d.id) }));
  };
  return (
    <li className="device-list__item">
      <button className="device" aria-expanded={expanded} onClick={() => {
        setConfirm(false);
        setExpanded(!expanded);
      }}>
        <span className={cx("device__icon", d.online && "is-online")}>
          {d.kind === "pc" ? <Laptop size={18} strokeWidth={1.6} /> : <Smartphone size={18} strokeWidth={1.6} />}
        </span>
        <span className="device__main">
          <span className="device__name">{d.name}{self && " (this PC)"}</span>
          <span className="device__meta">
            <span>{d.kind === "pc" ? "PC" : "Phone"} · Paired {new Date(d.pairedAt).toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" })}</span>
            {d.updateWaiting && (
              <span title={d.kind === "pc" ? "That PC installs the update when it's idle or from its Devices page." : "The phone app offers the update when it next connects."}>
                Update waiting ({d.updateWaiting})
              </span>
            )}
          </span>
        </span>
        <span className={cx("presence", d.online && "is-online")}>{d.online ? "Online" : d.lastSeenAt ? `Seen ${relativeTime(d.lastSeenAt)}` : "Offline"}</span>
        <ChevronRight size={15} />
      </button>
      {expanded && (
        <div className="device__details">
          <span>Argus {d.appVersion}</span>
          {confirm ? (
            <div className="device__confirm">
              <span>{self ? "Revoke access? This PC disconnects." : "Revoke access?"}</span>
              <Button size="sm" variant="ghost" onClick={() => setConfirm(false)}>
                Keep
              </Button>
              <Button size="sm" variant="danger" loading={busy} onClick={() => void revoke()}>
                Revoke
              </Button>
            </div>
          ) : (
            <Button size="sm" variant="ghost" onClick={() => setConfirm(true)}>
              Revoke
            </Button>
          )}
        </div>
      )}
    </li>
  );
}

/** QR + manual code for pairing. Rendered locally; nothing leaves this machine. */
export function PairPanel({ onPaired }: { onPaired?: (d: PairedDevice) => void }) {
  const remote = useJarvis((s) => s.settings?.remoteAccess ?? false);
  const devices = useJarvis((s) => s.devices);
  const [info, setInfo] = useState<PairingInfo | null>(null);
  const [svg, setSvg] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [now, setNow] = useState(Date.now());
  const [baseline] = useState(() => new Set(devices.map((d) => d.id)));
  const [paired, setPaired] = useState<PairedDevice | null>(null);

  const create = useCallback(async () => {
    setError(null);
    setSvg(null);
    try {
      const i = await rpc("pairing.create", {});
      setInfo(i);
      const s = await QRCode.toString(JSON.stringify(i.payload), {
        type: "svg",
        errorCorrectionLevel: "M",
        margin: 0,
        color: { dark: "#0A0B0DFF", light: "#00000000" },
      });
      setSvg(s);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }, []);

  useEffect(() => {
    if (remote) void create();
  }, [remote, create]);

  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, []);

  // A device that wasn't there before means the pairing succeeded.
  useEffect(() => {
    const fresh = devices.find((d) => !baseline.has(d.id));
    if (fresh && !paired) {
      setPaired(fresh);
      onPaired?.(fresh);
    }
  }, [devices, baseline, paired, onPaired]);

  if (!remote) {
    return (
      <div className="pair pair--off">
        <p>Phones connect over an encrypted link on port 7718. Turn on remote access to show a pairing code.</p>
        <Button variant="primary" onClick={() => void patchSettings({ remoteAccess: true })}>
          Turn on remote access
        </Button>
      </div>
    );
  }
  if (paired) {
    return (
      <div className="pair pair--done">
        <span className="pair__check">
          <Smartphone size={22} strokeWidth={1.6} />
        </span>
        <h3>{paired.name} is paired</h3>
        <p className="dim">It can reach Argus whenever this PC is on.</p>
      </div>
    );
  }
  const expired = info ? now > info.expiresAt : false;
  const left = info ? Math.max(0, Math.ceil((info.expiresAt - now) / 1000)) : 0;
  return (
    <div className="pair">
      <div className={cx("pair__qr", expired && "is-expired")}>
        {svg ? <div className="pair__qr-svg" dangerouslySetInnerHTML={{ __html: svg }} /> : error ? null : <Spinner size={22} />}
        {expired && (
          <button className="pair__expired" onClick={() => void create()}>
            <RefreshCw size={16} /> New code
          </button>
        )}
      </div>
      {error ? (
        <p className="pair__error">{error}</p>
      ) : (
        <ol className="pair__steps">
          <li>Phone: open Argus and tap Pair with PC.</li>
          <li>Scan this code. Or enter the host and code by hand:</li>
        </ol>
      )}
      {info && (
        <div className="pair__manual">
          <div>
            <span className="pair__k">Host</span>
            <span className="mono selectable">{info.payload.hosts[0] ?? "unknown"}</span>
          </div>
          <div>
            <span className="pair__k">Code</span>
            <span className="mono pair__code selectable">{info.payload.code}</span>
          </div>
          <div title="When pairing by hand, the phone shows this too. Only continue if they match.">
            <span className="pair__k">Check</span>
            <span className="mono selectable">{prettyFp(info.payload.fp)}</span>
          </div>
          <div>
            <span className="pair__k">Expires</span>
            <span className="mono num">{expired ? "expired" : `${Math.floor(left / 60)}:${String(left % 60).padStart(2, "0")}`}</span>
          </div>
        </div>
      )}
      {info?.text && !expired && <PcPairCode text={info.text} />}
    </div>
  );
}

/** First 16 hex chars of the cert fingerprint in groups of 4: the same form the phone shows. */
function prettyFp(fp: string): string {
  return (fp.replace(/[^0-9a-f]/gi, "").toLowerCase().match(/.{1,4}/g) ?? []).slice(0, 4).join(" ");
}
