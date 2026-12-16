/**
 * The computer-use banner (computer.html): one line at the top of the monitor Argus is working on, saying what it
 * is doing, with Stop. Its own page, so none of the app's store, chat or voice code loads here; it doesn't talk to
 * core: the overlay relays core's state to it through Rust ("computer-banner") and its Stop back.
 *
 * Browser preview: computer.html?phase=acting|thinking|asking&task=…&steps=N (dev/computer-shots.mjs).
 */
import { StrictMode, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import "../styles/tokens.css";
import "./banner.css";
import type { ComputerUseState } from "@jarvis/protocol";
import { isTauri, native, onNative } from "@/lib/native";

function previewState(): ComputerUseState | null {
  const q = new URLSearchParams(location.search);
  const phase = q.get("phase");
  if (phase !== "acting" && phase !== "thinking" && phase !== "asking") return null;
  return {
    active: true,
    task: q.get("task") ?? "rename the photos in Downloads by date",
    phase,
    steps: Number(q.get("steps") ?? 7),
    stopKey: "Ctrl+Alt+End",
  };
}

const PHASE: Record<ComputerUseState["phase"], string> = {
  acting: "Working",
  thinking: "Looking",
  asking: "Waiting for your OK",
};

function Banner() {
  const [s, setS] = useState<ComputerUseState | null>(isTauri ? null : previewState());
  useEffect(() => {
    if (!isTauri) return;
    let first = true;
    const off = onNative("computer-banner", (next) => {
      first = false;
      setS(next);
    });
    void native.computerBannerState().then((now) => {
      if (first && now) setS(now);
    });
    return off;
  }, []);
  if (!s) return <div className="cb" />;
  const stop = () => void native.computerStopRequest().catch(() => {});
  return (
    <div className={`cb cb--${s.phase}`} role="status">
      <p className="cb-what">
        <span className="cb-who">Argus is using your screen</span>
        <span className="cb-task" title={s.task}>
          {s.task}
        </span>
      </p>
      <span className="cb-phase">
        {PHASE[s.phase]}
        {s.phase !== "asking" && s.steps > 0 ? <span className="cb-steps"> · step {s.steps}</span> : null}
      </span>
      <button className="cb-stop" onClick={stop} title={`Stop (${s.stopKey})`}>
        Stop
      </button>
    </div>
  );
}

if (isTauri && import.meta.env.PROD) {
  window.addEventListener("contextmenu", (e) => e.preventDefault());
  window.addEventListener("keydown", (e) => {
    if (e.key === "F5" || (e.ctrlKey && e.key.toLowerCase() === "r")) e.preventDefault();
  });
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <Banner />
  </StrictMode>,
);
