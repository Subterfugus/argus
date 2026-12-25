import { useEffect, useRef, useState } from "react";
import { ChevronDown } from "lucide-react";
import type { LlmLoadStatus } from "@jarvis/protocol";
import { cx } from "@/components/ui";
import { onCoreEvent, rpc, toast, useJarvis } from "@/lib/store";

const gb = (mib: number) => `${(mib / 1024).toFixed(mib >= 10 * 1024 ? 0 : 1)} GB`;
const clock = (t: number) => new Date(t).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });

/** "Qwen3.6 35B-A3B (CPU, gaming mode)" → "Qwen3.6 35B-A3B": where it runs is said separately. */
const shortName = (m?: string) => (m ?? "Local model").replace(/\s*\(.*\)$/, "");

/** The one-line summary: what's loaded and what it holds, or why nothing is. */
export function loadLine(s: LlmLoadStatus): { text: string; detail: string; loaded: boolean } {
  const l = s.llama;
  const helpers = s.ollama.reduce((n, m) => n + m.vramMiB + m.ramMiB, 0);
  const helperText = s.ollama.length ? `Helper models: ${gb(helpers)}` : "";
  if (s.hold) return { text: s.hold.until ? `Kept unloaded until ${clock(s.hold.until)}` : "Kept unloaded", detail: "Nothing loads it until then.", loaded: !!s.ollama.length };
  if (l.external) return { text: "Model server not started by Argus", detail: helperText, loaded: !!s.ollama.length };
  if (l.state === "ready" || l.state === "starting") {
    const where = l.onCpu ? "CPU" : "GPU";
    const size = l.onCpu ? l.ramMiB : l.vramMiB;
    const verb = l.state === "starting" ? "Loading" : "Loaded";
    const mem = [l.vramMiB ? `~${gb(l.vramMiB)} video memory` : "", l.ramMiB ? `~${gb(l.ramMiB)} RAM` : "", helperText].filter(Boolean).join(" · ");
    return { text: `${verb}: ${shortName(l.model)} on ${where}${size ? ` · ${gb(size)}` : ""}`, detail: mem, loaded: true };
  }
  if (l.state === "error" && !s.ollama.length) return { text: "Local model stopped with an error", detail: "", loaded: false };
  if (s.ollama.length) return { text: `Loaded: helper models · ${gb(helpers)}`, detail: s.ollama.map((m) => m.id).join(", "), loaded: true };
  return { text: "Not loaded — loads when you talk to Argus", detail: "", loaded: false };
}

/** What's in memory now, kept up to date; null while Argus isn't connected. */
export function useLlmStatus() {
  const conn = useJarvis((s) => s.conn);
  const [st, setSt] = useState<LlmLoadStatus | null>(null);
  useEffect(() => {
    if (conn !== "connected") return;
    let live = true;
    const load = () => void rpc("llm.status", {}).then((s) => live && setSt(s), () => live && setSt(null));
    load();
    // Ollama loads its helper models by itself (titles, memory search): refresh now and then.
    const t = setInterval(load, 30_000);
    const off = onCoreEvent((e) => {
      if (e.ev === "llm.status") setSt(e.data);
    });
    return () => {
      live = false;
      clearInterval(t);
      off();
    };
  }, [conn]);
  return [conn === "connected" ? st : null, setSt] as const;
}

/** Whether this PC has a local model to say anything about. */
export const hasLocalModel = (s: LlmLoadStatus | null): s is LlmLoadStatus => !!s && !(s.llama.state === "missing" && !s.ollama.length && !s.hold);

/**
 * What of the local models is in memory, with one-click Unload (llm.unload) and "keep unloaded" (a hold that
 * isn't saved). Unload never changes a setting; the next message loads it again.
 */
export function ModelLoad({ className }: { className?: string }) {
  const [st, setSt] = useLlmStatus();
  const [working, setWorking] = useState(false);
  const [askStop, setAskStop] = useState<number | null>(null); // the hold the busy unload asked for
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => !ref.current?.contains(e.target as Node) && setOpen(false);
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && setOpen(false);
    window.addEventListener("pointerdown", onDown, true);
    window.addEventListener("keydown", onKey, true);
    return () => {
      window.removeEventListener("pointerdown", onDown, true);
      window.removeEventListener("keydown", onKey, true);
    };
  }, [open]);

  if (!hasLocalModel(st)) return null;

  const unload = async (holdMinutes = 0, force = false) => {
    setOpen(false);
    setWorking(true);
    try {
      const r = await rpc("llm.unload", { holdMinutes, force }, 30_000);
      setSt(r.status);
      setAskStop(r.busy ? holdMinutes : null);
    } catch (e) {
      toast({ title: "Couldn't unload", body: e instanceof Error ? e.message : String(e), level: "error" });
    } finally {
      setWorking(false);
    }
  };
  const resume = async () => {
    setWorking(true);
    try {
      setSt(await rpc("llm.resume", {}));
    } catch (e) {
      toast({ title: "Couldn't resume", body: e instanceof Error ? e.message : String(e), level: "error" });
    } finally {
      setWorking(false);
    }
  };

  const line = loadLine(st);
  const canUnload = line.loaded && !(st.llama.external && !st.ollama.length);

  return (
    <div className={cx("model-load", line.loaded && "is-loaded", className)} ref={ref} title={line.detail || undefined}>
      {askStop !== null ? (
        <>
          <span className="model-load__text">Argus is replying.</span>
          <button className="model-load__btn is-strong" disabled={working} onClick={() => void unload(askStop, true)}>
            Stop and unload
          </button>
          <button className="model-load__btn" onClick={() => setAskStop(null)}>
            Cancel
          </button>
        </>
      ) : (
        <>
          <span className="model-load__text">{line.text}</span>
          {st.hold ? (
            <button className="model-load__btn is-strong" disabled={working} onClick={() => void resume()}>
              Resume
            </button>
          ) : (
            <>
              {canUnload && (
                <button className="model-load__btn is-strong" disabled={working} onClick={() => void unload()}>
                  Unload
                </button>
              )}
              <button className="model-load__btn model-load__more" aria-label="Keep unloaded" aria-expanded={open} disabled={working} onClick={() => setOpen((v) => !v)}>
                {canUnload ? null : "Keep unloaded"}
                <ChevronDown size={13} strokeWidth={1.8} />
              </button>
            </>
          )}
        </>
      )}
      {open && (
        <ul className="model-load__menu" role="menu">
          <li role="none">
            <button role="menuitem" autoFocus onClick={() => void unload(60)}>
              Keep unloaded for 1 hour
            </button>
          </li>
          <li role="none">
            <button role="menuitem" onClick={() => void unload(-1)}>
              Keep unloaded until I resume
            </button>
          </li>
        </ul>
      )}
    </div>
  );
}
