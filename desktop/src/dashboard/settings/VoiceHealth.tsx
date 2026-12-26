import { useEffect, useRef, useState } from "react";
import type { VoiceDiagnostics } from "@jarvis/protocol";
import { Button, Modal } from "@/components/ui";
import { rpc } from "@/lib/store";
import { Row } from "./Settings";

export function VoiceHealth({ connected, enabled }: { connected: boolean; enabled: boolean }) {
  const [data, setData] = useState<VoiceDiagnostics | null>(null);
  const [view, setView] = useState<"profile" | "timing" | null>(null);
  const [error, setError] = useState("");
  const [recording, setRecording] = useState(false);
  const [seconds, setSeconds] = useState(6);
  const enrolling = useRef(false);
  const serial = useRef(0);

  async function read(reset = false) {
    const id = ++serial.current;
    try {
      const result = await rpc("voice.diagnostics", { reset });
      if (id === serial.current) {
        setData(result);
        setError("");
      }
    } catch (e) {
      if (id === serial.current) setError(String(e));
    }
  }

  useEffect(() => {
    if (!connected) {
      setData(null);
      setRecording(false);
      setView(null);
      return;
    }
    void read();
    const timer = view === "timing" ? setInterval(() => void read(), 3000) : undefined;
    return () => {
      clearInterval(timer);
      serial.current++;
      if (enrolling.current) {
        enrolling.current = false;
        void rpc("voice.speaker", { action: "cancel" }).catch(() => {});
      }
    };
  }, [connected, view]);

  useEffect(() => {
    if (!recording) return;
    setSeconds(6);
    const timer = setInterval(() => setSeconds(s => Math.max(0, s - 1)), 1000);
    return () => clearInterval(timer);
  }, [recording]);

  async function profile(action: "enroll" | "forget") {
    if (enrolling.current) return;
    const id = ++serial.current;
    setError("");
    enrolling.current = action === "enroll";
    setRecording(enrolling.current);
    try {
      await rpc("voice.speaker", { action }, 12_000);
      if (id === serial.current) setView(null);
    } catch (e) {
      if (id === serial.current) setError(String(e));
    } finally {
      if (id === serial.current) {
        enrolling.current = false;
        setRecording(false);
      }
    }
  }

  const close = () => { setRecording(false); setView(null); setError(""); };
  return <>
    <Row label="Speaker profile" hint={data?.enrolled
      ? "This PC filters clear voice mismatches. Push-to-talk always works."
      : "Help Argus ignore other voices in the room. Optional and local to this PC."}>
      <Button disabled={!connected} onClick={() => setView("profile")}>{data?.enrolled ? "Manage" : "Set up"}</Button>
    </Row>
    <Row label="Voice diagnostics" hint="See response times, interruptions and recognition problems on this PC.">
      <Button disabled={!connected} onClick={() => setView("timing")}>View timings</Button>
    </Row>
    <Modal open={view === "profile"} title="Speaker profile" width={510} onClose={close}>
      <div className="voice-health">
        <p>Read the sentence below in a quiet room. Argus listens for six seconds and saves only a summary of your voice on this PC. Learning again replaces the current profile.</p>
        <blockquote>“The morning air feels cool, and birds are singing in the trees.”</blockquote>
        <p className="group__desc">Similar voices and recordings can get through. This filter cannot verify identity. While it’s on, hands-free transcripts appear only when complete.</p>
        {!enabled && <p>Turn on Voice before starting.</p>}
        {error && <p role="alert">{error}</p>}
        {recording && <p role="status">Listening… {seconds} s</p>}
        <div className="voice-health__actions">
          <Button onClick={close}>{recording ? "Cancel" : "Close"}</Button>
          {data?.enrolled && !recording && <Button onClick={() => void profile("forget")}>Forget my voice</Button>}
          {!recording && <Button disabled={!connected || !enabled || !data} onClick={() => void profile("enroll")}>Start listening</Button>}
        </div>
      </div>
    </Modal>
    <Modal open={view === "timing"} title="Voice diagnostics" width={620} onClose={close}>
      <div className="voice-health">
        {error && <p role="alert">{error}</p>}
        {data && <>
          <p>Since startup or reset</p>
          <dl>{[
            ["Final transcripts", data.turns], ["Interruptions", data.interruptions], ["Volume dips", data.ducks],
            ["Recognition errors", data.errors], ["Empty transcripts", data.empty], ["Voice mismatches", data.filtered],
            ["Disconnects", data.disconnected], ["Partial interval", data.partialMs + " ms"], ["Pause adjustment", data.pauseMs + " ms"],
          ].map(([label, n]) => <div key={label}><dt>{label}</dt><dd>{n}</dd></div>)}</dl>
          {data.intervals.length ? <table>
            <caption>Recent timings in milliseconds</caption>
            <thead><tr><th>Stage</th><th>Count</th><th>Median</th><th>95th %</th></tr></thead>
            <tbody>{data.intervals.map(i => <tr key={i.label}><th>{i.label}</th><td>{i.n}</td><td>{i.median}</td><td>{i.p95}</td></tr>)}</tbody>
          </table> : <p>Try a voice request to see timings here.</p>}
          <p className="group__desc">Based on the last 100 captures. Audio timing ends when Argus sends the first playback packet. These statistics contain no words or recordings.</p>
        </>}
        <div className="voice-health__actions">
          <Button disabled={!connected} onClick={() => void read(true)}>Reset statistics</Button>
          <Button onClick={close}>Close</Button>
        </div>
      </div>
    </Modal>
  </>;
}
