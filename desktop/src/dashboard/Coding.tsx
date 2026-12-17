import { useCallback, useEffect, useMemo, useState } from "react";
import { ExternalLink, LayoutGrid, MessageSquarePlus, RefreshCw, Reply, SendHorizontal, Sparkles } from "lucide-react";
import type { T3Thread } from "@jarvis/protocol";
import { Button, Empty, IconButton, Skeleton, cx } from "@/components/ui";
import { relativeTime } from "@/lib/format";
import { native } from "@/lib/native";
import { rpc, rpcSafe, toast, useJarvis } from "@/lib/store";
import { TurnIds } from "@/lib/turnId";
import { useNav } from "./Dashboard";

/** clientTurnId for "summarise this thread" sends (a retry of the same request reuses it). */
const summaryTurnIds = new TurnIds();

const STATUS: Record<T3Thread["status"], { label: string; tone: string; rank: number }> = {
  waiting: { label: "Needs you", tone: "warm", rank: 0 },
  running: { label: "Running", tone: "accent", rank: 1 },
  error: { label: "Failed", tone: "danger", rank: 2 },
  idle: { label: "Idle", tone: "muted", rank: 3 },
  unknown: { label: "Unknown", tone: "muted", rank: 4 },
};

export function CodingView() {
  const conn = useJarvis((s) => s.conn);
  const t3Available = useJarvis((s) => s.setup?.t3);
  const [threads, setThreads] = useState<T3Thread[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const go = useNav((s) => s.go);

  const refresh = useCallback(async () => {
    setRefreshing(true);
    try {
      setThreads(await rpc("t3.threads", {}));
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setRefreshing(false);
    }
  }, []);

  useEffect(() => {
    if (conn !== "connected") return;
    void refresh();
    const t = setInterval(() => document.visibilityState === "visible" && void refresh(), 15000);
    return () => clearInterval(t);
  }, [conn, refresh]);

  const projects = useMemo(() => {
    const map = new Map<string, { name: string; threads: T3Thread[] }>();
    for (const t of threads ?? []) {
      const p = map.get(t.projectId) ?? { name: t.projectName, threads: [] };
      p.threads.push(t);
      map.set(t.projectId, p);
    }
    for (const p of map.values())
      p.threads.sort((a, b) => STATUS[a.status].rank - STATUS[b.status].rank || (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
    return [...map.entries()].sort(
      (a, b) => Math.min(...a[1].threads.map((t) => STATUS[t.status].rank)) - Math.min(...b[1].threads.map((t) => STATUS[t.status].rank)),
    );
  }, [threads]);

  const counts = useMemo(() => {
    const c = { running: 0, waiting: 0 };
    for (const t of threads ?? []) {
      if (t.status === "running") c.running++;
      if (t.status === "waiting") c.waiting++;
    }
    return c;
  }, [threads]);

  const openChat = useNav((s) => s.openChat);
  const summarise = async (t: T3Thread) => {
    const text = `Summarise what the coding agent in my T3 Code thread “${t.title}” (project ${t.projectName}, thread id ${t.id}) has done so far, what it's doing now, and whether it needs anything from me. Use t3_thread_status with that id.`;
    const res = await rpcSafe("chat.send", { text, source: "desktop-text", clientTurnId: summaryTurnIds.next(text) }, "Couldn't ask for a summary");
    if (res) {
      summaryTurnIds.done();
      openChat(res.conversationId);
    }
  };

  return (
    <div className="page page--wide">
      <header className="page__head">
        <div>
          <h1 className="view-title">Coding</h1>
          <p className="page__sub">
            {threads == null
              ? "Your T3 Code threads."
              : counts.running || counts.waiting
                ? [counts.running && `${counts.running} running`, counts.waiting && `${counts.waiting} waiting on you`].filter(Boolean).join(", ") + "."
                : "Nothing running right now."}
          </p>
        </div>
        <div className="page__actions">
          <Button icon={<LayoutGrid size={14} />} title="Every coding agent at work, fullscreen" onClick={() => void native.openAgentWall().catch((e) => toast({ title: "Couldn't open the agent wall", body: String(e), level: "error" }))}>
            Agent wall
          </Button>
          <Button icon={<ExternalLink size={14} />} onClick={() => void native.openUrl("t3code://")}>
            Open T3 Code
          </Button>
          <IconButton label="Refresh" icon={<RefreshCw size={15} className={cx(refreshing && "spin")} />} onClick={() => void refresh()} />
        </div>
      </header>

      {t3Available === false ? (
        <Empty
          title="T3 Code isn't connected"
          body="Argus couldn't find T3 Code on this PC. Install T3 Code and sign in, then refresh."
          action={<Button onClick={() => void refresh()}>Check again</Button>}
        />
      ) : error ? (
        <Empty title="Threads didn't load" body={error} action={<Button onClick={() => void refresh()}>Try again</Button>} />
      ) : threads == null ? (
        <div className="t3-project">
          <Skeleton lines={1} />
          <div className="t3-list">
            {[0, 1, 2].map((i) => (
              <div className="t3-row" key={i}>
                <Skeleton lines={2} />
              </div>
            ))}
          </div>
        </div>
      ) : threads.length === 0 ? (
        <Empty
          title="No coding threads yet"
          body="Ask Argus to start one, for example “start a T3 thread in my website project to fix the footer links”."
          action={
            <Button icon={<MessageSquarePlus size={15} />} onClick={() => go("chat")}>
              Start in chat
            </Button>
          }
        />
      ) : (
        projects.map(([pid, p]) => (
          <section key={pid} className="t3-project" aria-label={p.name}>
            <h2 className="t3-project__name">{p.name}</h2>
            <ul className="t3-list" role="list">
              {p.threads.map((t) => {
                const st = STATUS[t.status];
                return (
                  <li key={t.id} className={cx("t3-row", `is-${t.status}`)}>
                    <span className={cx("t3-status", `t3-status--${st.tone}`)}>{st.label}</span>
                    <div className="t3-row__main">
                      <div className="t3-row__title">{t.title}</div>
                      {t.lastMessage && <div className="t3-row__last selectable">{t.lastMessage}</div>}
                    </div>
                    <span className="t3-row__time num">{t.updatedAt ? relativeTime(t.updatedAt) : ""}</span>
                    <ThreadActions t={t} onSummarise={() => void summarise(t)} />
                  </li>
                );
              })}
            </ul>
          </section>
        ))
      )}
    </div>
  );
}

export function ThreadActions({ t, onSummarise, onSent }: { t: T3Thread; onSummarise?: () => void; onSent?: () => void }) {
  const [replying, setReplying] = useState(false);
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const send = async () => {
    const message = text.trim();
    if (!message || busy) return;
    setBusy(true);
    try {
      // Longer than core's own limit (T3 CLI 60 s, RPC 70 s): giving up first would report a failure for a
      // message that still gets delivered, and a retry would send it twice.
      await rpc("t3.send", { threadId: t.id, message }, 80_000);
      toast({ title: `Sent to “${t.title}”`, level: "success" }, 2500);
      setText("");
      setReplying(false);
      onSent?.();
    } catch (e) {
      toast({ title: "Couldn't send that", body: e instanceof Error ? e.message : String(e), level: "error" });
    } finally {
      setBusy(false);
    }
  };
  if (replying)
    return (
      <form
        className="t3-reply"
        onSubmit={(e) => {
          e.preventDefault();
          void send();
        }}
      >
        <input
          autoFocus
          value={text}
          placeholder={t.status === "waiting" ? "Answer the agent" : "Message the agent"}
          aria-label={`Message to ${t.title}`}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Escape") {
              e.preventDefault();
              e.stopPropagation();
              setReplying(false);
            }
          }}
        />
        <IconButton size="sm" type="submit" label="Send" icon={<SendHorizontal size={14} />} disabled={!text.trim() || busy} />
      </form>
    );
  return (
    <span className="t3-row__actions">
      <Button size="sm" variant={t.status === "waiting" ? "primary" : "secondary"} icon={<Reply size={13} />} onClick={() => setReplying(true)}>
        Reply
      </Button>
      {onSummarise && <Button size="sm" icon={<Sparkles size={13} />} onClick={onSummarise}>
        Summarise
      </Button>}
    </span>
  );
}
