import { useEffect, useState, type FormEvent } from "react";
import { PhoneCall, PhoneOff } from "lucide-react";
import type { CallInfo } from "@jarvis/protocol";
import { Button, cx } from "@/components/ui";
import { rpcSafe, useJarvis } from "@/lib/store";

const STATE_LABEL: Record<CallInfo["state"], string> = {
  preparing: "Getting ready",
  dialing: "Calling",
  connected: "On the call",
  voicemail: "Voicemail",
  ending: "Hanging up",
  ended: "Call ended",
};

const HOLD_SOUND: Record<NonNullable<CallInfo["holdSound"]>, string> = { music: "hold music", silence: "silence", speech: "recordings" };

function clock(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

/** A note for Argus during the call ("also ask about Sunday"): it brings it up at the next natural moment. */
function TellJarvis({ callId, name }: { callId: string; name: string }) {
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [sent, setSent] = useState<string | null>(null);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const t = text.trim();
    if (!t || busy) return;
    setBusy(true);
    const r = await rpcSafe("call.note", { text: t, callId }, "Couldn't pass that on");
    setBusy(false);
    if (r?.ok) {
      setText("");
      setSent(t);
    } else if (r) setSent(null);
  };
  return (
    <form className="call-banner__tell" onSubmit={(e) => void submit(e)}>
      <input
        className="call-banner__tell-input"
        value={text}
        maxLength={300}
        onChange={(e) => setText(e.target.value)}
        placeholder={`Tell ${name} something for this call`}
        aria-label={`Tell ${name} something for this call`}
        disabled={busy}
      />
      {sent && !text && <span className="call-banner__tell-sent">Passed on: {sent}</span>}
    </form>
  );
}

/** A call Argus is on: who, how long, the last few lines, a note for Argus, and End call. */
export function CallBanner() {
  const call = useJarvis((s) => s.call);
  const name = useJarvis((s) => s.settings?.persona.name || "Argus");
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    if (!call || call.state === "ended") return;
    const t = setInterval(() => setNow(Date.now()), 500);
    return () => clearInterval(t);
  }, [call?.callId, call?.state]);
  if (!call) return null;
  const live = call.state !== "ended";
  const since = call.answeredAt ?? call.startedAt;
  const lines = call.lines.filter((l) => l.who !== "note").slice(-3);
  return (
    <div className={cx("call-banner", !live && "call-banner--ended")} role="status" aria-live="polite">
      <div className="call-banner__head">
        <PhoneCall size={15} className="call-banner__icon" />
        <span className="call-banner__title">
          {call.incoming && (call.state === "preparing" || call.state === "dialing") ? "Picking up" : STATE_LABEL[call.state]} · {call.name}
        </span>
        <span className="call-banner__meta">
          {call.number}
          {live && call.onHoldSince
            ? ` · on hold ${clock(now - call.onHoldSince)}${call.holdSound ? ` · ${HOLD_SOUND[call.holdSound]}` : ""}`
            : live && call.answeredAt
              ? ` · ${clock(now - since)} of ${clock(call.maxSeconds * 1000)}`
              : ""}
        </span>
        {live && call.state !== "ending" && (
          <Button size="sm" variant="danger" icon={<PhoneOff size={13} />} onClick={() => void rpcSafe("call.end", { callId: call.callId }, "Couldn't end the call")}>
            End call
          </Button>
        )}
      </div>
      <div className="call-banner__goal">{call.goal}</div>
      {lines.length > 0 && (
        <ul className="call-banner__lines">
          {lines.map((l, i) => (
            <li key={`${l.at}-${i}`} className={cx("call-banner__line", l.who === "jarvis" && "call-banner__line--me")}>
              <span className="call-banner__who">{l.who === "jarvis" ? name : call.name}</span> {l.text}
            </li>
          ))}
        </ul>
      )}
      {live && call.state !== "ending" && <TellJarvis key={call.callId} callId={call.callId} name={name} />}
      {!live && call.outcome && <div className="call-banner__outcome">{call.outcome}</div>}
    </div>
  );
}
