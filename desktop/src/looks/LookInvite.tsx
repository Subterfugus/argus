/**
 * The one invitation to the new look: a small card in the corner, shown once on each PC and never again, whatever the
 * answer. Nothing changes unless they press Try it, and the card then stays to offer the way back. The browser preview
 * shows it only when asked (`?invite=look`), like the one-time warnings.
 */
import { useEffect, useState } from "react";
import { Button } from "@/components/ui";
import { isTauri } from "@/lib/native";
import { useJarvis } from "@/lib/store";
import art from "./art/eclipse.webp";
import { getLook, invited, markInvited, setLook, useLook } from "./look";

const FORCED = !isTauri && new URLSearchParams(location.search).get("invite") === "look";
/** Long enough after opening that it doesn't land on top of whatever the owner came to do. */
const AFTER = FORCED ? 300 : 6000;

/** A PC without a real graphics card would only get the simple version, so it isn't invited. */
function canDraw(): boolean {
  const gl = document.createElement("canvas").getContext("webgl2", { failIfMajorPerformanceCaveat: true });
  gl?.getExtension("WEBGL_lose_context")?.loseContext();
  return !!gl;
}

export function LookInvite({ paused }: { paused: boolean }) {
  const connected = useJarvis((s) => s.conn === "connected");
  const busy = useJarvis((s) => s.confirms.length > 0 || s.toasts.length > 0);
  const look = useLook();
  const [step, setStep] = useState<"no" | "ask" | "trying" | "done">("no");

  useEffect(() => {
    if (!connected || paused || busy || step !== "no" || (!isTauri && !FORCED) || (!FORCED && invited())) return;
    const timer = setInterval(() => {
      // Never over a dialog (the one-time warnings come first), and only in front of someone.
      if (document.hidden || !document.hasFocus() || document.querySelector('[role="dialog"][aria-modal="true"]')) return;
      clearInterval(timer);
      if ((!FORCED && invited()) || getLook() !== "classic" || !canDraw()) return setStep("done");
      markInvited();
      setStep("ask");
    }, AFTER);
    return () => clearInterval(timer);
  }, [connected, paused, busy, step]);

  // Switched some other way while the card was up (Settings, Ctrl+K): the question is answered.
  const answered = (step === "ask" && look !== "classic") || (step === "trying" && look !== "eclipse");
  useEffect(() => {
    if (answered) setStep("done");
  }, [answered]);

  if (step === "no" || step === "done" || answered || busy || paused) return null;
  const close = () => setStep("done");
  return (
    <aside className="look-invite" aria-label="New look">
      {step === "ask" && <img src={art} alt="" width={480} height={300} />}
      <div className="look-invite__text">
        <h2>{step === "ask" ? "Argus has a new look" : "This is Eclipse"}</h2>
        <p>{step === "ask" ? "Eclipse adds a 3D landscape that reacts to your voice. You can switch back at any time." : "You can change it at any time in Settings\u00a0→\u00a0Appearance."}</p>
        <div className="look-invite__actions">
          {step === "ask" ? (
            <>
              <Button variant="primary" onClick={() => (setStep("trying"), setLook("eclipse"))}>
                Try it
              </Button>
              <Button variant="ghost" onClick={close}>
                Not now
              </Button>
            </>
          ) : (
            <>
              <Button variant="primary" onClick={close}>
                Keep it
              </Button>
              <Button variant="ghost" onClick={() => (close(), setLook("classic"))}>
                Switch back
              </Button>
            </>
          )}
        </div>
      </div>
    </aside>
  );
}
