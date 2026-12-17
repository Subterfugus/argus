import { useEffect, useState } from "react";
import { AlertTriangle, CheckCircle2, FolderOpen, History, Info, RotateCw, X, XCircle } from "lucide-react";
import { PREVIEW_CORE_FAILED, isTauri, native, type BackupFile } from "@/lib/native";
import { dismissToast, pauseToasts, useJarvis } from "@/lib/store";
import { Button, Modal, Spinner, cx } from "./ui";
import { SatelliteBanner } from "@/dashboard/Satellite";

export interface CoreProblem {
  tone: "info" | "warn" | "error";
  title: string;
  detail?: string;
  busy: boolean;
  canRestart: boolean;
}

/** Human description of why we're not talking to core (null when connected). */
export function useCoreProblem(): CoreProblem | null {
  const conn = useJarvis((s) => s.conn);
  const connDetail = useJarvis((s) => s.connDetail);
  const core = useJarvis((s) => s.core);
  if (conn === "connected") return null;
  if (conn === "unauthorized")
    return { tone: "error", title: "Argus didn't accept this app's access key", detail: "Restart Argus to make a new one.", busy: false, canRestart: true };
  switch (core?.state) {
    case "missing":
      return {
        tone: "error",
        title: "Part of Argus is missing",
        detail: core.message ?? "Reinstall Argus to put it back.",
        busy: false,
        canRestart: true,
      };
    case "failed":
      return {
        tone: "error",
        title: core.fatal === "db-newer" ? "This Argus is older than its data" : core.fatal === "db-damaged" ? "Argus's database is damaged" : "Argus can't start",
        detail: core.message ?? undefined,
        busy: false,
        canRestart: true,
      };
    case "crashed":
      return {
        tone: "warn",
        title: "Argus stopped unexpectedly",
        detail: core.restarts > 0 ? `Starting it again (try ${core.restarts}).` : "Starting it again.",
        busy: true,
        canRestart: true,
      };
    case "starting":
      return { tone: "info", title: "Starting Argus", detail: core.message ?? undefined, busy: true, canRestart: false };
    default:
      return { tone: "info", title: "Connecting to Argus", detail: connDetail, busy: true, canRestart: false };
  }
}

/** Show core-down UI only after this long, so a quick reconnect never flashes it. */
export const CORE_DOWN_GRACE_MS = 3000;

/** "12 s", "3 min", "1 h 5 min" */
export function fmtElapsed(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) return `${s} s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m} min`;
  const h = Math.floor(m / 60);
  return m % 60 ? `${h} h ${m % 60} min` : `${h} h`;
}

/**
 * Core has been unreachable for at least CORE_DOWN_GRACE_MS: the problem plus how long it's been.
 * Re-renders every second while down so the duration stays current. null otherwise.
 */
export function useCoreDown(): (CoreProblem & { forMs: number }) | null {
  const problem = useCoreProblem();
  const lostAt = useJarvis((s) => s.connLostAt);
  const [now, setNow] = useState(() => Date.now());
  const down = !!problem && lostAt != null;
  useEffect(() => {
    if (!down) return;
    setNow(Date.now());
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [down]);
  if (!problem || lostAt == null) return null;
  const forMs = now - lostAt;
  // Errors (crash, missing runtime, rejected key) show at once; plain "connecting" waits.
  if (problem.tone === "info" && forMs < CORE_DOWN_GRACE_MS) return null;
  return { ...problem, forMs };
}

/** "Restore newest backup" while core can't start on a damaged database; after a failed try, the next older one. */
function RestoreBackupAction({ size }: { size: "sm" | "md" }) {
  const core = useJarvis((s) => s.core);
  const [backups, setBackups] = useState<BackupFile[] | null>(null);
  const [tried, setTried] = useState<string[]>([]);
  const [confirming, setConfirming] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const damaged = core?.state === "failed" && core.fatal === "db-damaged";
  useEffect(() => {
    if (!damaged) return;
    setBusy(false);
    void native.coreBackups().then(setBackups, () => setBackups([]));
  }, [damaged, core?.message]);
  if (!damaged || !backups) return null;
  const next = backups.find((b) => !tried.includes(b.name));
  if (!next) return <span className="core-actions__note">{backups.length ? "No other backups to try." : "No backups on this PC."}</span>;
  return (
    <>
      <Button
        size={size}
        variant="ghost"
        icon={<History size={13} />}
        loading={busy}
        onClick={() => setConfirming(next.name)}
      >
        {tried.length ? "Try an older backup" : "Restore newest backup"} ({backupWhen(next.name)})
      </Button>
      <Modal
        open={confirming === next.name}
        title="Restore this backup?"
        onClose={() => setConfirming(null)}
        footer={
          <>
            <Button variant="ghost" onClick={() => setConfirming(null)} data-autofocus>Cancel</Button>
            <Button variant="danger" onClick={() => {
              setConfirming(null);
              setBusy(true);
              setError(null);
              setTried((t) => [...t, next.name]);
              native.restoreCoreBackup(next.name).catch((e) => {
                setBusy(false);
                setError(String(e));
              });
            }}>Restore</Button>
          </>
        }
      >
        <p>You'll lose chats and changes since {backupWhen(next.name)}. If Argus can't read the current device or approval list, it uses the backup's copy. Devices or permissions you removed could regain access.</p>
      </Modal>
      {error && <span className="core-actions__note">{error}</span>}
    </>
  );
}

/** "jarvis-20261124-151304-daily.db" → "Nov 24, 10:13" (local time). */
export function backupWhen(name: string): string {
  const m = /^jarvis-(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})(\d{2})-/.exec(name);
  if (!m) return name;
  const d = new Date(Date.UTC(+m[1]!, +m[2]! - 1, +m[3]!, +m[4]!, +m[5]!, +m[6]!));
  return `${d.toLocaleDateString(undefined, { month: "short", day: "numeric" })}, ${d.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" })}`;
}

/** Restart core / Open logs, where the desktop shell can do them (not in a browser or against an external core). */
export function CoreActions({ size = "sm" }: { size?: "sm" | "md" }) {
  const core = useJarvis((s) => s.core);
  const [restarting, setRestarting] = useState(false);
  useEffect(() => {
    if (!restarting) return;
    const t = setTimeout(() => setRestarting(false), 4000);
    return () => clearTimeout(t);
  }, [restarting]);
  if (!isTauri && !PREVIEW_CORE_FAILED) return null;
  const canRestart = core?.state !== "external";
  return (
    <span className="core-actions">
      <RestoreBackupAction size={size} />
      {canRestart && (
        <Button
          size={size}
          variant="ghost"
          icon={<RotateCw size={13} />}
          loading={restarting}
          onClick={() => {
            setRestarting(true);
            void native.restartCore();
          }}
        >
          {core?.state === "failed" ? "Try again" : "Restart Argus"}
        </Button>
      )}
      <Button size={size} variant="ghost" icon={<FolderOpen size={13} />} onClick={() => void native.openLogsDir()}>
        Open logs
      </Button>
    </span>
  );
}

/** Slim banner for the dashboard. Waits CORE_DOWN_GRACE_MS so a fast startup or reconnect never flashes it. */
export function CoreBanner() {
  const problem = useCoreProblem();
  const down = useCoreDown();
  // Core is fine: on a second PC, say when its main PC can't be reached.
  if (!problem) return <SatelliteBanner />;
  if (!down) return null;
  return (
    <div className={cx("core-banner", `core-banner--${down.tone}`)} role="status">
      {down.busy ? <Spinner size={14} /> : <AlertTriangle size={15} />}
      <span className="core-banner__title">{down.title}</span>
      <span className="core-banner__detail">
        <span className="num">Offline for {fmtElapsed(down.forMs)}</span>
        {down.detail && <> · {down.detail}</>}
      </span>
      <CoreActions />
    </div>
  );
}

/** Toasts stacked in the corner; `inline` puts them in the flow (the overlay's small window). */
export function Toasts({ inline = false }: { inline?: boolean }) {
  const toasts = useJarvis((s) => s.toasts);
  if (inline && !toasts.length) return null;
  return (
    <div
      className={cx("toasts", inline && "toasts--inline")}
      aria-live="polite"
      onPointerEnter={() => pauseToasts(true)}
      onPointerLeave={() => pauseToasts(false)}
      onFocus={() => pauseToasts(true)}
      onBlur={(e) => !e.currentTarget.contains(e.relatedTarget as Node | null) && pauseToasts(false)}
    >
      {toasts.map((t) => {
        const Icon = t.level === "success" ? CheckCircle2 : t.level === "error" ? XCircle : t.level === "warning" ? AlertTriangle : Info;
        return (
          <div key={t.id} className={cx("toast", `toast--${t.level}`)} role={t.level === "error" ? "alert" : "status"}>
            <Icon size={16} className="toast__icon" />
            <div className="toast__text selectable">
              <div className="toast__title">{t.title}</div>
              {t.body && <div className="toast__body">{t.body}</div>}
              {!!t.actions?.length && (
                <div className="toast__actions">
                  {t.actions.map((a) => (
                    <button
                      key={a.label}
                      className="toast__action"
                      onClick={() => {
                        dismissToast(t.id);
                        a.run();
                      }}
                    >
                      {a.label}
                    </button>
                  ))}
                </div>
              )}
            </div>
            {t.action && (
              <button
                className="toast__action"
                onClick={() => {
                  dismissToast(t.id);
                  t.action!.run();
                }}
              >
                {t.action.label}
              </button>
            )}
            <button
              className="toast__close"
              aria-label="Dismiss"
              onClick={() => {
                dismissToast(t.id);
                t.onClose?.();
              }}
            >
              <X size={14} />
            </button>
          </div>
        );
      })}
    </div>
  );
}
