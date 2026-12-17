import { useEffect, useState } from "react";
import { CircleAlert, ExternalLink, Newspaper, Package, Pause, Plane, Play, Tag, TrendingUp, X } from "lucide-react";
import type { WatcherInfo } from "@jarvis/protocol";
import { IconButton, cx } from "@/components/ui";
import { relativeTime } from "@/lib/format";
import { native } from "@/lib/native";
import { onCoreEvent, rpc, toast, useJarvis } from "@/lib/store";

const KIND: Record<WatcherInfo["kind"], { label: string; Icon: typeof Tag }> = {
  price: { label: "Price", Icon: Tag },
  news: { label: "News", Icon: Newspaper },
  quote: { label: "Quote", Icon: TrendingUp },
  package: { label: "Package", Icon: Package },
  flight: { label: "Flight", Icon: Plane },
};

/** In the future: "in 3 h"; in the past: relativeTime. */
function nextText(ms: number): string {
  const mins = Math.round((ms - Date.now()) / 60_000);
  if (mins <= 1) return "any moment";
  if (mins < 60) return `in ${mins} min`;
  const h = Math.round(mins / 60);
  return h < 48 ? `in ${h} h` : `in ${Math.round(h / 24)} days`;
}

/** What Argus is watching ("tell me if this drops under $200"): last check, last value, failing, pause/resume/remove. */
export function WatchersSection() {
  const conn = useJarvis((s) => s.conn);
  const [items, setItems] = useState<WatcherInfo[] | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  useEffect(() => {
    if (conn !== "connected") return;
    void rpc("watchers.list", {})
      .then(setItems)
      .catch(() => setItems([]));
    return onCoreEvent((e) => {
      if (e.ev === "watchers.updated") setItems(e.data);
    });
  }, [conn]);

  const act = async (id: string, fn: () => Promise<WatcherInfo[]>, fail: string) => {
    setBusy(id);
    try {
      setItems(await fn());
    } catch (e) {
      toast({ title: fail, body: e instanceof Error ? e.message : String(e), level: "error" });
    } finally {
      setBusy(null);
    }
  };

  // Finished ones (a delivered package, a landed flight) stay a day, then only the asking shows them.
  const shown = (items ?? []).filter((w) => w.status !== "done" || Date.now() - (w.lastChecked ?? 0) < 86_400_000);
  if (items === null) return <p className="act-card__empty">{conn === "connected" ? "Loading…" : "Waiting for a connection."}</p>;
  if (!shown.length) return <p className="act-card__empty">Nothing being watched.</p>;

  return (
    <section className="act-card" aria-labelledby="act-watching">
      <header className="act-card__head">
        <h2 id="act-watching">Watching</h2>
      </header>
      <ul className="act-list" role="list">
        {shown.map((w) => {
          const { label, Icon } = KIND[w.kind] ?? KIND.price;
          const paused = w.status === "paused";
          const failing = w.status === "failing";
          return (
            <li key={w.id} className={cx("act-row", (paused || w.status === "done") && "is-paused", busy === w.id && "is-busy")}>
              <span className={cx("act-row__icon", failing && "is-failing")}>{failing ? <CircleAlert size={15} strokeWidth={1.8} /> : <Icon size={15} strokeWidth={1.8} />}</span>
              <div className="act-row__main">
                <div className="act-row__title">{w.label}</div>
                <div className="act-row__meta">
                  <span>{failing ? `Can't check${w.fails ? ` (${w.fails} tries)` : ""}` : paused ? "Paused" : w.status === "done" ? "Done" : label}</span>
                  {w.lastValue && <span className="num">{w.lastValue}</span>}
                  {w.lastChecked ? <span className="num">checked {relativeTime(w.lastChecked)}</span> : <span>not checked yet</span>}
                  {w.status === "active" && w.nextAt && <span className="num">next {nextText(w.nextAt)}</span>}
                </div>
                {w.lastHit && (
                  <div className="watch-row__meta act-row__prompt">
                    Last found {relativeTime(w.lastHit.at)}: {w.lastHit.title}
                  </div>
                )}
                {(w.note || (w.target && w.target !== w.label)) && <div className="watch-row__target act-row__prompt">{w.note ?? w.target}</div>}
              </div>
              <div className="act-row__actions">
                {w.url && /^https?:\/\//i.test(w.url) && (
                  <IconButton size="sm" label="Open the page" icon={<ExternalLink size={13} />} onClick={() => void native.openUrl(w.url!).catch(() => {})} />
                )}
                {w.status !== "done" && (
                  <IconButton
                    size="sm"
                    label={paused ? "Resume" : "Pause"}
                    icon={paused ? <Play size={13} /> : <Pause size={13} />}
                    disabled={conn !== "connected" || busy === w.id}
                    onClick={() => void act(w.id, () => rpc("watchers.pause", { id: w.id, paused: !paused }), paused ? "Couldn't resume" : "Couldn't pause")}
                  />
                )}
                <IconButton
                  size="sm"
                  label="Stop watching"
                  icon={<X size={14} />}
                  disabled={conn !== "connected" || busy === w.id}
                  onClick={() => void act(w.id, () => rpc("watchers.remove", { id: w.id }), "Couldn't remove it")}
                />
              </div>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
