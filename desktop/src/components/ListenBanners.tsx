import { useEffect, useState } from "react";
import { BookOpen, Mic, Pause, Play, Square, X } from "lucide-react";
import type { FactClaim } from "@jarvis/protocol";
import { Button, cx } from "@/components/ui";
import { native } from "@/lib/native";
import { rpcSafe, useJarvis } from "@/lib/store";

function clock(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

const VERDICT: Record<FactClaim["verdict"], string> = {
  false: "False",
  misleading: "Misleading",
  disputed: "Disputed",
  unverified: "Couldn't check",
};

/**
 * A fact-check session: says plainly that the mic is on and for how long, with Stop; then the claims that
 * didn't hold up, each with its sources. Kept after the session until dismissed.
 */
export function FactCheckBanner() {
  const fc = useJarvis((s) => s.factCheck);
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    if (!fc?.active) return;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [fc?.active]);
  if (!fc || (!fc.active && !fc.claims.length && !fc.error)) return null;
  return (
    <div className={cx("call-banner", "fc-banner", !fc.active && "call-banner--ended")} role="status" aria-live="polite">
      <div className="call-banner__head">
        <Mic size={15} className={cx("call-banner__icon", fc.active && "fc-banner__mic--on")} />
        <span className="call-banner__title">{fc.active ? "Fact-check is listening" : "Fact-check ended"}</span>
        <span className="call-banner__meta">
          {fc.active
            ? `${fc.topic ? `${fc.topic} · ` : ""}${fc.endsAt ? `stops in ${clock(fc.endsAt - now)}` : ""} · ${fc.checked} claim${fc.checked === 1 ? "" : "s"} checked${fc.checking ? `, ${fc.checking} checking` : ""}`
            : fc.error ?? `${fc.checked} claim${fc.checked === 1 ? "" : "s"} checked`}
        </span>
        {fc.active ? (
          <Button size="sm" variant="danger" icon={<Square size={12} />} onClick={() => void rpcSafe("factcheck.stop", {}, "Couldn't stop the fact-check")}>
            Stop listening
          </Button>
        ) : (
          <Button size="sm" variant="ghost" icon={<X size={13} />} onClick={() => void rpcSafe("factcheck.dismiss", {}, "Couldn't clear the fact-check")}>
            Dismiss
          </Button>
        )}
      </div>
      {fc.claims.length > 0 && (
        <ul className="fc-banner__claims">
          {fc.claims.slice(0, 6).map((c) => (
            <li key={c.id} className="fc-banner__claim">
              <span className={cx("fc-banner__verdict", c.verdict !== "unverified" && "fc-banner__verdict--bad")}>{VERDICT[c.verdict]}</span>
              <div>
                <div className="fc-banner__text">{c.claim}</div>
                {c.note && <div className="fc-banner__note">{c.note}</div>}
                {c.sources.length > 0 && (
                  <div className="fc-banner__sources">
                    {c.sources.slice(0, 3).map((s) => (
                      <a
                        key={s.url}
                        href={s.url}
                        onClick={(e) => {
                          e.preventDefault();
                          void native.openUrl(s.url);
                        }}
                      >
                        {s.title || new URL(s.url).hostname}
                      </a>
                    ))}
                  </div>
                )}
              </div>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/** Something being read aloud: its title, where it is, and pause / resume / stop. */
export function ReadAloudBanner() {
  const r = useJarvis((s) => s.readAloud);
  if (!r?.active) return null;
  const paused = r.state === "paused";
  return (
    <div className="call-banner" role="status" aria-live="polite">
      <div className="call-banner__head">
        <BookOpen size={15} className="call-banner__icon" />
        <span className="call-banner__title">
          {paused ? "Paused" : "Reading aloud"} · {r.title}
        </span>
        <span className="call-banner__meta">
          {r.paragraph && r.paragraphs ? `part ${r.paragraph} of ${r.paragraphs}` : ""}
          {r.speed && r.speed !== 1 ? ` · ${r.speed.toFixed(2)}×` : ""}
        </span>
        <Button
          size="sm"
          variant="ghost"
          icon={paused ? <Play size={13} /> : <Pause size={13} />}
          onClick={() => void rpcSafe("readaloud.control", { action: paused ? "resume" : "pause" }, "Couldn't do that")}
        >
          {paused ? "Resume" : "Pause"}
        </Button>
        <Button size="sm" variant="ghost" icon={<Square size={12} />} onClick={() => void rpcSafe("readaloud.control", { action: "stop" }, "Couldn't stop reading")}>
          Stop
        </Button>
      </div>
    </div>
  );
}
