import type { VoiceState } from "@jarvis/protocol";
import { useEffect } from "react";
import { levels } from "@/lib/store";
import { Orb } from "./Orb";

/** Dev-only: every orb state side by side (/?window=orbs). */
const STATES: (VoiceState | "disconnected")[] = ["idle", "listening", "transcribing", "thinking", "speaking", "off", "disconnected"];

export default function OrbGallery() {
  // Simulated speech-like levels so listening/speaking states animate.
  useEffect(() => {
    const t = setInterval(() => {
      const s = performance.now() / 1000;
      const v = Math.max(0, 0.45 + 0.35 * Math.sin(s * 9) * Math.sin(s * 2.3) + (Math.random() - 0.5) * 0.2);
      levels.mic = v;
      levels.out = v;
      levels.nativeAt = performance.now();
    }, 33);
    return () => clearInterval(t);
  }, []);
  return (
    <div style={{ display: "flex", flexWrap: "wrap", gap: 24, padding: 32, background: "var(--bg)", height: "100%", overflow: "auto" }}>
      {STATES.map((s) => (
        <figure key={s} style={{ margin: 0, display: "grid", justifyItems: "center", gap: 8, color: "var(--text-dim)" }}>
          <Orb size={220} state={s} />
          <figcaption>{s}</figcaption>
        </figure>
      ))}
      <figure style={{ margin: 0, display: "grid", justifyItems: "center", gap: 8, color: "var(--text-dim)" }}>
        <Orb size={220} state="idle" warm />
        <figcaption>confirm (warm)</figcaption>
      </figure>
      <figure style={{ margin: 0, display: "grid", justifyItems: "center", gap: 8, color: "var(--text-dim)" }}>
        <Orb size={56} state="speaking" />
        <Orb size={44} state="idle" />
        <figcaption>small</figcaption>
      </figure>
    </div>
  );
}
