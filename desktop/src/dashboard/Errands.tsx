import { useEffect, useState } from "react";
import { CircleAlert, CircleCheck, CircleSlash, Clock, LoaderCircle, MessageSquare, X } from "lucide-react";
import type { Errand } from "@jarvis/protocol";
import { IconButton, cx } from "@/components/ui";
import { relativeTime } from "@/lib/format";
import { onCoreEvent, rpc, rpcSafe, useJarvis } from "@/lib/store";
import { useNav } from "./Dashboard";

const STATUS: Record<Errand["status"], { label: string; Icon: typeof Clock }> = {
  queued: { label: "Queued", Icon: Clock },
  running: { label: "Working", Icon: LoaderCircle },
  done: { label: "Ready", Icon: CircleCheck },
  failed: { label: "Didn't finish", Icon: CircleAlert },
  cancelled: { label: "Cancelled", Icon: CircleSlash },
};

const dueText = (ms: number) => {
  const d = new Date(ms);
  const today = new Date();
  const tomorrow = new Date(today.getFullYear(), today.getMonth(), today.getDate() + 1);
  const t = d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  if (d.toDateString() === today.toDateString()) return `today ${t}`;
  if (d.toDateString() === tomorrow.toDateString()) return `tomorrow ${t}`;
  return `${d.toLocaleDateString([], { weekday: "short", month: "short", day: "numeric" })} ${t}`;
};

/** Background errands ("have it ready by morning"): status, the write-up's chat, cancel. */
export function ErrandsSection() {
  const conn = useJarvis((s) => s.conn);
  const openChat = useNav((s) => s.openChat);
  const [items, setItems] = useState<Errand[] | null>(null);

  useEffect(() => {
    if (conn !== "connected") return;
    void rpc("errands.list", {})
      .then(setItems)
      .catch(() => setItems([]));
    return onCoreEvent((e) => {
      if (e.ev === "errands.updated") setItems(e.data);
    });
  }, [conn]);

  // Only the open ones and the last two weeks of finished ones.
  const shown = (items ?? []).filter((e) => e.status === "queued" || e.status === "running" || Date.now() - (e.finishedAt ?? e.createdAt) < 14 * 86_400_000).slice(0, 8);
  if (items === null) return <p className="act-card__empty">{conn === "connected" ? "Loading…" : "Waiting for a connection."}</p>;
  if (!shown.length) return <p className="act-card__empty">No recent errands.</p>;

  return (
    <section className="act-card" aria-labelledby="act-errands">
      <header className="act-card__head">
        <h2 id="act-errands">Errands</h2>
      </header>
      <ul className="act-list" role="list">
        {shown.map((e) => {
          const { label, Icon } = STATUS[e.status];
          const open = e.status === "queued" || e.status === "running";
          return (
            <li key={e.id} className={cx("act-row", !open && e.status !== "done" && "is-paused")}>
              <span className={cx("act-row__icon", `is-errand-${e.status}`)}>
                <Icon size={15} strokeWidth={1.8} className={e.status === "running" ? "spin" : undefined} />
              </span>
              <div className="act-row__main">
                <div className="act-row__title">{e.task}</div>
                <div className="act-row__meta">
                  <span>{label}</span>
                  {open ? <span className="num">wanted {dueText(e.dueAt)}</span> : <span className="num">{relativeTime(e.finishedAt ?? e.createdAt)}</span>}
                  {e.note && <span className="act-row__prompt">{e.note}</span>}
                </div>
              </div>
              <div className="act-row__actions">
                {e.conversationId && <IconButton size="sm" label="Open the write-up" icon={<MessageSquare size={13} />} onClick={() => openChat(e.conversationId!)} />}
                {open && (
                  <IconButton
                    size="sm"
                    label="Cancel"
                    icon={<X size={14} />}
                    disabled={conn !== "connected"}
                    onClick={() => void rpcSafe("errands.cancel", { id: e.id }, "Couldn't cancel that")}
                  />
                )}
              </div>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
