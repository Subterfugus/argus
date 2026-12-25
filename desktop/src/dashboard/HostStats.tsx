import { useEffect, useRef, useState } from "react";
import type { SystemStats } from "@jarvis/protocol";
import { cx } from "@/components/ui";
import { rpc, useJarvis } from "@/lib/store";
import { ModelLoad } from "@/components/ModelLoad";

const HISTORY = 60;

function gb(mib?: number) {
  return mib == null ? null : `${(mib / 1024).toFixed(mib >= 10 * 1024 ? 0 : 1)} GB`;
}

/** Live load for this PC: processor, memory, graphics card and the local model. */
export function HostStats() {
  const stats = useJarvis((s) => s.stats);
  const conn = useJarvis((s) => s.conn);
  const hist = useRef<{ cpu: number[]; gpu: number[] }>({ cpu: [], gpu: [] });
  const [, bump] = useState(0);
  // Core reads the PC's load (nvidia-smi, typeperf) only while a window shows these meters: ask while mounted, and
  // again after a reconnect. An older core answers "unknown method" and sends stats anyway.
  useEffect(() => {
    if (conn !== "connected") return;
    let live = true;
    rpc("system.watchStats", { on: true })
      .then((r) => {
        if (live && r?.stats) useJarvis.setState({ stats: r.stats });
      })
      .catch(() => {});
    return () => {
      live = false;
      rpc("system.watchStats", { on: false }).catch(() => {});
    };
  }, [conn]);
  useEffect(() => {
    if (!stats) return;
    const h = hist.current;
    h.cpu = [...h.cpu, stats.cpu].slice(-HISTORY);
    if (stats.gpu != null) h.gpu = [...h.gpu, stats.gpu].slice(-HISTORY);
    bump((n) => n + 1);
  }, [stats]);
  if (!stats) return <p className="dim" role="status">{conn === "connected" ? "Reading system resources…" : "Waiting for Argus to connect…"}</p>;
  const s: SystemStats = stats;
  return (
    <section className="host-stats" aria-label="This PC right now">
      <Meter label="Processor" pct={s.cpu} history={hist.current.cpu} />
      <Meter label="Memory" pct={s.ram} detail={s.ramUsedMiB != null && s.ramTotalMiB != null ? `${gb(s.ramUsedMiB)} of ${gb(s.ramTotalMiB)}` : undefined} />
      {s.gpu != null && (
        <Meter
          label={s.gpuName?.replace(/^NVIDIA GeForce /, "") ?? "Graphics"}
          pct={s.gpu}
          history={hist.current.gpu}
          detail={s.gpuTempC != null ? `${Math.round(s.gpuTempC)} °C` : undefined}
        />
      )}
      {s.vram != null && (
        <Meter label="Video memory" pct={s.vram} detail={s.vramUsedMiB != null && s.vramTotalMiB != null ? `${gb(s.vramUsedMiB)} of ${gb(s.vramTotalMiB)}` : undefined} />
      )}
      <ModelLoad />
    </section>
  );
}

function Meter({ label, pct, detail, history }: { label: string; pct: number; detail?: string; history?: number[] }) {
  const v = Math.max(0, Math.min(100, pct));
  const hot = v >= 85;
  const path =
    history && history.length > 2
      ? history.map((y, i) => `${i === 0 ? "M" : "L"}${((i / (history.length - 1)) * 100).toFixed(2)} ${(28 - (Math.min(100, y) / 100) * 26).toFixed(2)}`).join("")
      : null;
  return (
    <div className={cx("hmeter", hot && "is-hot")}>
      <div className="hmeter__top">
        <span className="hmeter__label">{label}</span>
        <span className="hmeter__value num">{Math.round(v)}%</span>
      </div>
      {path ? (
        <svg className="hmeter__spark" viewBox="0 0 100 28" preserveAspectRatio="none" aria-hidden="true">
          <path d={`${path}L100 28L0 28Z`} className="hmeter__area" />
          <path d={path} className="hmeter__line" />
        </svg>
      ) : (
        <div className="hmeter__bar" aria-hidden="true">
          <span style={{ width: `${v}%` }} />
        </div>
      )}
      {detail && <div className="hmeter__detail num">{detail}</div>}
    </div>
  );
}
