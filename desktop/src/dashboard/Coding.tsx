import { useCallback, useEffect, useMemo, useState } from "react";
import { ChevronRight, ExternalLink, LayoutGrid, MessageSquarePlus, RefreshCw, Reply, SendHorizontal, Sparkles, X } from "lucide-react";
import type { T3Thread } from "@jarvis/protocol";
import { Button, Empty, IconButton, MenuButton, Select, Skeleton } from "@/components/ui";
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
  const [project, setProject] = useState("");
  const [expanded, setExpanded] = useState<string | null>(null);
  const go = useNav((s) => s.go);

  const refresh = useCallback(async () => {
    try {
      setThreads(await rpc("t3.threads", {}));
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }, []);

  useEffect(() => {
    if (conn !== "connected") return;
    void refresh();
    const t = setInterval(() => document.visibilityState === "visible" && void refresh(), 15000);
    return () => clearInterval(t);
  }, [conn, refresh]);

  const projects = useMemo(() => {
    const names = new Map((threads ?? []).map((t) => [t.projectId, t.projectName]));
    return [...names].sort((a, b) => a[1].localeCompare(b[1]));
  }, [threads]);
  const selected = projects.some(([id]) => id === project) ? project : "";
  const groups = useMemo(() => {
    const visible = (threads ?? []).filter((t) => !selected || t.projectId === selected);
    visible.sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
    return Object.entries(STATUS)
      .sort(([, a], [, b]) => a.rank - b.rank)
      .map(([key, status]) => ({ key, ...status, rows: visible.filter((t) => t.status === key) }))
      .filter((group) => group.rows.length);
  }, [threads, selected]);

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
        <h1 className="view-title">Coding</h1>
        <div className="page__actions">
          {projects.length > 1 && (
            <Select aria-label="Filter by project" className="t3-filter" value={selected} onChange={(e) => setProject(e.target.value)}>
              <option value="">All projects</option>
              {projects.map(([id, name]) => <option value={id} key={id}>{name}</option>)}
            </Select>
          )}
          <Button icon={<LayoutGrid size={14} />} title="Every coding agent at work, fullscreen" onClick={() => void native.openAgentWall().catch((e) => toast({ title: "Couldn't open the agent wall", body: String(e), level: "error" }))}>
            Agent wall
          </Button>
          <MenuButton label="More coding actions" items={[
            { id: "open", label: "Open T3 Code", icon: <ExternalLink size={14} />, onSelect: () => void native.openUrl("t3code://") },
            { id: "refresh", label: "Refresh", icon: <RefreshCw size={14} />, onSelect: () => void refresh() },
          ]} />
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
        // Keep thread keys in one list so an agent changing state during polling doesn't lose an in-progress reply.
        <div className="t3-list">
          {groups.flatMap(({ key, label, tone, rows }) => [
            <h2 key={`status-${key}`} className={`t3-project__name t3-status--${tone}`}>
              {label} <span className="section-count">{rows.length}</span>
            </h2>,
            ...rows.map((t) => {
              const open = expanded === t.id;
              return (
                <div key={t.id} className="t3-row">
                  <button className="t3-row__main" aria-expanded={open} onClick={() => setExpanded(open ? null : t.id)}>
                    <ChevronRight size={15} />
                    <span className="t3-row__title">{t.title}</span>
                    {!open && t.lastMessage && <span className="t3-row__last">{t.lastMessage}</span>}
                  </button>
                  <span className="t3-row__project" title={t.projectName}>{t.projectName}</span>
                  <span className="t3-row__time num">{t.updatedAt ? relativeTime(t.updatedAt) : ""}</span>
                  <ThreadActions t={t} compact onSent={() => void refresh()} />
                  {open && (
                    <div className="t3-row__detail">
                      <p className="selectable">{t.lastMessage || "Open T3 Code to see the full thread."}</p>
                      <Button size="sm" icon={<Sparkles size={13} />} onClick={() => void summarise(t)}>Summarise</Button>
                    </div>
                  )}
                </div>
              );
            }),
          ])}
        </div>
      )}
    </div>
  );
}

export function ThreadActions({ t, compact, onSent }: { t: T3Thread; compact?: boolean; onSent?: () => void }) {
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
        <IconButton size="sm" type="button" label="Cancel reply" icon={<X size={14} />} disabled={busy} onClick={() => setReplying(false)} />
        <IconButton size="sm" type="submit" label="Send" icon={<SendHorizontal size={14} />} disabled={!text.trim() || busy} />
      </form>
    );
  return (
    <span className="t3-row__actions">
      {compact && t.status !== "waiting" ? (
        <IconButton label={`Reply to ${t.title}`} icon={<Reply size={15} />} onClick={() => setReplying(true)} />
      ) : (
        <Button size="sm" variant={t.status === "waiting" ? "primary" : "secondary"} icon={<Reply size={13} />} onClick={() => setReplying(true)}>
          Reply
        </Button>
      )}
    </span>
  );
}
