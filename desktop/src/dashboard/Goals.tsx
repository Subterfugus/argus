import { useEffect, useState } from "react";
import { Check, Flag, MessageSquare, Plus, Target, X } from "lucide-react";
import type { CommitmentInfo, GoalInfo } from "@jarvis/protocol";
import { IconButton, cx } from "@/components/ui";
import { onCoreEvent, rpc, rpcSafe, useJarvis } from "@/lib/store";
import { useNav } from "./Dashboard";

const per = (p: GoalInfo["period"]) => (p === "day" ? "today" : p === "week" ? "this week" : "this month");
const amount = (n: number) => String(Math.round(n * 100) / 100);

/** Goals and habits ("run 3x a week"): this period's progress, the streak, +1 and remove. Set by voice or chat. */
export function GoalsSection() {
  const conn = useJarvis((s) => s.conn);
  const [goals, setGoals] = useState<GoalInfo[] | null>(null);

  useEffect(() => {
    if (conn !== "connected") return;
    void rpc("goals.list", {})
      .then(setGoals)
      .catch(() => setGoals([]));
    return onCoreEvent((e) => {
      if (e.ev === "goals.updated") setGoals(e.data);
    });
  }, [conn]);

  if (goals === null) return <p className="act-card__empty">{conn === "connected" ? "Loading…" : "Waiting for a connection."}</p>;
  if (!goals.length) return <p className="act-card__empty">No goals yet.</p>;
  return (
    <section className="act-card" aria-labelledby="act-goals">
      <header className="act-card__head">
        <h2 id="act-goals">Goals</h2>
      </header>
      <ul className="act-list" role="list">
        {goals.map((g) => {
          const met = g.progress >= g.target;
          const share = Math.max(0, Math.min(1, g.progress / g.target));
          return (
            <li key={g.id} className="act-row">
              <span className={cx("act-row__icon", met && "is-goal-met")}>
                <Target size={15} strokeWidth={1.8} />
              </span>
              <div className="act-row__main">
                <div className="act-row__title">{g.title}</div>
                <div className="act-row__meta">
                  <span className="num">
                    {amount(g.progress)} of {amount(g.target)}
                    {g.unit ? ` ${g.unit}` : ""} {per(g.period)}
                  </span>
                  {g.streak > 0 && <span className="num">{g.streak === 1 ? `1 ${g.period} in a row` : `${g.streak}-${g.period} streak`}</span>}
                  {g.best > g.streak && <span className="num">best {g.best}</span>}
                </div>
                <div className="goal-meter" aria-hidden>
                  <span className={cx("goal-meter__fill", met && "is-met")} style={{ width: `${share * 100}%` }} />
                </div>
              </div>
              <div className="act-row__actions">
                <IconButton
                  size="sm"
                  label={`Log 1${g.unit ? ` ${g.unit.replace(/s$/, "")}` : ""}`}
                  icon={<Plus size={14} />}
                  disabled={conn !== "connected"}
                  onClick={() => void rpcSafe("goals.log", { id: g.id, amount: 1 }, "Couldn't log that")}
                />
                <IconButton size="sm" label="Stop tracking" icon={<X size={14} />} disabled={conn !== "connected"} onClick={() => void rpcSafe("goals.remove", { id: g.id }, "Couldn't remove it")} />
              </div>
            </li>
          );
        })}
      </ul>
    </section>
  );
}

function dueText(c: CommitmentInfo, now: number): { text: string; late: boolean } | null {
  if (c.dueAt === undefined) return null;
  const d = new Date(c.dueAt);
  const today = new Date(now);
  const startOf = (x: Date) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const days = Math.round((startOf(d) - startOf(today)) / 86_400_000);
  const end = c.dueKind === "time" ? c.dueAt : startOf(d) + 86_400_000;
  const time = c.dueKind === "time" ? ` ${d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}` : "";
  const day = days === 0 ? "today" : days === 1 ? "tomorrow" : days === -1 ? "yesterday" : d.toLocaleDateString([], { weekday: "short", month: "short", day: "numeric" });
  return { text: `due ${day}${time}`, late: end < now };
}

/** Things you said you'd do (and things Argus promised): done, drop, the chat it came from. */
export function CommitmentsSection() {
  const conn = useJarvis((s) => s.conn);
  const openChat = useNav((s) => s.openChat);
  const [items, setItems] = useState<CommitmentInfo[] | null>(null);

  useEffect(() => {
    if (conn !== "connected") return;
    void rpc("commitments.list", {})
      .then(setItems)
      .catch(() => setItems([]));
    return onCoreEvent((e) => {
      if (e.ev === "commitments.updated") setItems(e.data);
    });
  }, [conn]);

  if (!items?.length) return null;
  const now = Date.now();
  return (
    <section className="act-card" aria-labelledby="act-commitments">
      <header className="act-card__head">
        <h2 id="act-commitments">You said you'd</h2>
      </header>
      <ul className="act-list" role="list">
        {items.slice(0, 12).map((c) => {
          const due = dueText(c, now);
          return (
            <li key={c.id} className="act-row">
              <span className={cx("act-row__icon", due?.late && "is-late")}>
                <Flag size={15} strokeWidth={1.8} />
              </span>
              <div className="act-row__main">
                <div className="act-row__title">{c.text}</div>
                <div className="act-row__meta">
                  {c.who === "jarvis" && <span>{useJarvis.getState().settings?.persona.name || "Argus"} promised</span>}
                  {c.person && <span>for {c.person}</span>}
                  {due && <span className={cx("num", due.late && "is-late")}>{due.late ? `was ${due.text}` : due.text}</span>}
                </div>
              </div>
              <div className="act-row__actions">
                {c.conversationId && <IconButton size="sm" label="Open the chat" icon={<MessageSquare size={13} />} onClick={() => openChat(c.conversationId!)} />}
                <IconButton size="sm" label="Done" icon={<Check size={14} />} disabled={conn !== "connected"} onClick={() => void rpcSafe("commitments.update", { id: c.id, status: "done" }, "Couldn't mark it done")} />
                <IconButton size="sm" label="Drop it" icon={<X size={14} />} disabled={conn !== "connected"} onClick={() => void rpcSafe("commitments.update", { id: c.id, status: "dropped" }, "Couldn't drop it")} />
              </div>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
