import { useEffect, useRef, useState } from "react";
import { Check, MicOff, Play, RotateCcw } from "lucide-react";
import type { Settings } from "@jarvis/protocol";
import { Button, Kbd, Select, cx } from "@/components/ui";
import { native, type AudioDevices, type AudioStatus, type InputFallback } from "@/lib/native";
import { availableMics, builtInMic, isCallCable, micDb, micTestResult, suggestedMic } from "@/lib/microphone";
import { levels, patchSettings, rpcSafe, toast, useJarvis } from "@/lib/store";
import { refreshHotkeyStatus, useHotkeyStatus } from "@/lib/hotkeys";
import { Group, Row } from "./Settings";
import "@/styles/audio-settings.css";

// ───────────────────────── Hotkeys ─────────────────────────

const CODE_KEYS: Record<string, string> = {
  Space: "Space",
  Enter: "Enter",
  Tab: "Tab",
  Backquote: "`",
  Minus: "-",
  Equal: "=",
  BracketLeft: "[",
  BracketRight: "]",
  Backslash: "\\",
  Semicolon: ";",
  Quote: "'",
  Comma: ",",
  Period: ".",
  Slash: "/",
  ArrowUp: "Up",
  ArrowDown: "Down",
  ArrowLeft: "Left",
  ArrowRight: "Right",
  Home: "Home",
  End: "End",
  PageUp: "PageUp",
  PageDown: "PageDown",
  Insert: "Insert",
  Delete: "Delete",
  Pause: "Pause",
  ScrollLock: "ScrollLock",
};

/** Convert a keyboard event into a Tauri accelerator string, or null if incomplete. */
export function toAccelerator(e: KeyboardEvent): { accel: string | null; error?: string } {
  const mods: string[] = [];
  if (e.ctrlKey) mods.push("Ctrl");
  if (e.altKey) mods.push("Alt");
  if (e.shiftKey) mods.push("Shift");
  if (e.metaKey) mods.push("Super");
  const code = e.code;
  let key: string | null = null;
  if (/^Key[A-Z]$/.test(code)) key = code.slice(3);
  else if (/^Digit\d$/.test(code)) key = code.slice(5);
  else if (/^F\d{1,2}$/.test(code)) key = code;
  else if (/^Numpad\d$/.test(code)) key = `Num${code.slice(6)}`;
  else key = CODE_KEYS[code] ?? null;
  if (!key) return { accel: null };
  const isF = /^F\d{1,2}$/.test(key);
  if (!mods.length && !isF) return { accel: null, error: "Add Ctrl, Alt, Shift or Win so it doesn't fire while typing." };
  if (mods.length === 1 && mods[0] === "Shift" && !isF) return { accel: null, error: "Shift alone is too easy to hit while typing." };
  const accel = [...mods, key].join("+");
  if (["Alt+F4", "Ctrl+Alt+Delete", "Super+L"].includes(accel)) return { accel: null, error: `${accel} is reserved by Windows.` };
  return { accel };
}

export function HotkeyRecorder({ value, onChange, label }: { value: string; onChange: (v: string) => void; label: string }) {
  const [recording, setRecording] = useState(false);
  const [hint, setHint] = useState<string | null>(null);
  const btnRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!recording) return;
    void native.suspendHotkeys(true);
    const onKey = (e: KeyboardEvent) => {
      e.preventDefault();
      e.stopPropagation();
      if (e.key === "Escape" && !e.ctrlKey && !e.altKey && !e.shiftKey) {
        setRecording(false);
        return;
      }
      const { accel, error } = toAccelerator(e);
      if (error) setHint(error);
      if (accel) {
        setRecording(false);
        if (accel !== value) onChange(accel);
      }
    };
    const onBlur = () => setRecording(false);
    window.addEventListener("keydown", onKey, true);
    window.addEventListener("blur", onBlur);
    return () => {
      window.removeEventListener("keydown", onKey, true);
      window.removeEventListener("blur", onBlur);
      void native.suspendHotkeys(false);
      setHint(null);
    };
  }, [recording, value, onChange]);

  return (
    <div className="hotkey">
      <button
        ref={btnRef}
        className={cx("hotkey__btn", recording && "is-recording")}
        onClick={() => setRecording((r) => !r)}
        aria-label={recording ? `Recording shortcut for ${label}. Press keys or Escape to cancel.` : `${label}: ${value}. Click to change.`}
      >
        {recording ? <span className="hotkey__prompt">Press keys</span> : <Kbd combo={value} />}
      </button>
      {recording && <span className="hotkey__hint">{hint ?? "Esc to cancel"}</span>}
    </div>
  );
}

const DEFAULT_HOTKEYS = { overlayHotkey: "Alt+J", pushToTalkHotkey: "Ctrl+Alt+Space" };

export function ShortcutsSection() {
  const v = useJarvis((s) => s.settings!.voice);
  const unclaimed = useHotkeyStatus();
  useEffect(() => refreshHotkeyStatus(), []);
  const save = async (patch: Partial<Settings["voice"]>) => {
    const next = { overlay: patch.overlayHotkey ?? v.overlayHotkey, ptt: patch.pushToTalkHotkey ?? v.pushToTalkHotkey };
    if (next.overlay === next.ptt) {
      toast({ title: "Those shortcuts would clash", body: "Pick different keys for the overlay and push-to-talk.", level: "warning" });
      return;
    }
    try {
      await native.setHotkeys(next.overlay, next.ptt);
    } catch (e) {
      toast({ title: "Shortcut unavailable", body: `${String(e)}. Another app may be using it.`, level: "error" });
      refreshHotkeyStatus();
      return;
    }
    refreshHotkeyStatus();
    void patchSettings({ voice: patch });
  };
  const isDefault = v.overlayHotkey === DEFAULT_HOTKEYS.overlayHotkey && v.pushToTalkHotkey === DEFAULT_HOTKEYS.pushToTalkHotkey;
  return (
    <>
    <Group description="These work anywhere in Windows, even when Argus is in the tray.">
      <Row label="Show overlay" hint="Opens the overlay with the text box ready. Press again to hide.">
        <HotkeyRecorder label="Show overlay" value={v.overlayHotkey} onChange={(overlayHotkey) => void save({ overlayHotkey })} />
      </Row>
      <Row label="Push to talk" hint="Hold while speaking, release when you're done. Works even with the wake word off.">
        <HotkeyRecorder label="Push to talk" value={v.pushToTalkHotkey} onChange={(pushToTalkHotkey) => void save({ pushToTalkHotkey })} />
      </Row>
      <Row label="Stop Argus using your screen" hint="Ends a task where Argus moves your mouse and types. Only works while it's doing that; it can't be changed.">
        <Kbd combo="Ctrl+Alt+End" />
      </Row>
      {(unclaimed.overlay || unclaimed.ptt) && (
        <p className="settings__note settings__note--warn" role="status">
          {[unclaimed.overlay && `${unclaimed.overlay} (show overlay)`, unclaimed.ptt && `${unclaimed.ptt} (push to talk)`].filter(Boolean).join(" and ")}{" "}
          {unclaimed.overlay && unclaimed.ptt ? "don't" : "doesn't"} work right now: another app had the key when Argus tried to claim it. Pick
          another key above, or close the other app and restart Argus.
        </p>
      )}
      {!isDefault && (
        <div className="btn-row">
          <Button variant="ghost" size="sm" icon={<RotateCcw size={13} />} onClick={() => void save(DEFAULT_HOTKEYS)}>
            Restore defaults
          </Button>
        </div>
      )}
    </Group>
    <Group title="Talk button" description="When the eclipse on Home or the sphere in the popup has focus.">
      <Row label="Always listening" hint="Switches it on or off. Holding the button with the mouse, or holding Space on it, does the same.">
        <Kbd combo="Shift+Enter" />
      </Row>
    </Group>
    </>
  );
}

// ───────────────────────── Audio ─────────────────────────

export function useAudioDevices() {
  const [devices, setDevices] = useState<AudioDevices | null>(null);
  const active = useJarvis((s) => s.audio?.inputDevice);
  useEffect(() => {
    // A new backup mic can appear without changing the active stream. Poll only while this page is visible.
    let done = false;
    let timer: ReturnType<typeof setTimeout>;
    const refresh = async () => {
      if (!document.hidden) {
        try {
          const next = await native.listAudioDevices();
          if (!done) setDevices(next);
        } catch {
          if (!done) setDevices((prev) => prev ?? { inputs: [], outputs: [] });
        }
      }
      if (!done) timer = setTimeout(refresh, 4000);
    };
    void refresh();
    return () => { done = true; clearTimeout(timer); };
  }, [active]);
  return devices;
}

/** Live input level meter driven by native audio-level events (~30 Hz). */
export function MicMeter({ segments = 28, calibrated = false }: { segments?: number; calibrated?: boolean }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    void native.setLevelStream(true);
    let raf = 0;
    let smooth = 0;
    let peak = 0;
    let peakAt = 0;
    const tick = (now: number) => {
      const fresh = now - levels.nativeAt < 600;
      const voiceFresh = now - levels.voiceAt < 600;
      const target = fresh ? levels.mic : !calibrated && voiceFresh ? levels.voice : 0;
      smooth += (target - smooth) * (target > smooth ? 0.5 : 0.15);
      if (smooth > peak || now - peakAt > 900) {
        peak = smooth;
        peakAt = now;
      }
      const el = ref.current;
      if (el) {
        const on = Math.round(smooth * segments);
        const pk = Math.round(peak * segments);
        el.style.setProperty("--on", String(on));
        el.setAttribute("aria-valuenow", String(calibrated ? micDb(smooth) : smooth.toFixed(2)));
        const kids = el.children;
        for (let i = 0; i < kids.length; i++) {
          const k = kids[i] as HTMLElement;
          const value = i < on ? "1" : i === pk - 1 ? "p" : "0";
          if (k.dataset.on !== value) k.dataset.on = value;
        }
      }
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => {
      cancelAnimationFrame(raf);
      void native.setLevelStream(false);
    };
  }, [segments, calibrated]);
  return (
    <div ref={ref} className="meter" role="meter" aria-label={calibrated ? "Microphone level in dBFS" : "Microphone level"} aria-valuemin={calibrated ? -60 : 0} aria-valuemax={calibrated ? -6 : 1}>
      {Array.from({ length: segments }, (_, i) => (
        <span key={i} data-on="0" />
      ))}
    </div>
  );
}

export function DeviceSelect({ kind, devices, onChange }: { kind: "input" | "output"; devices: AudioDevices | null; onChange?: (name: string) => void }) {
  const voice = useJarvis((s) => s.settings!.voice);
  const current = kind === "input" ? voice.inputDevice : voice.outputDevice;
  const list = kind === "input" ? devices?.inputs : devices?.outputs;
  const def = list?.find((d) => d.isDefault);
  return (
    <Select
      value={current ?? ""}
      disabled={!list}
      aria-label={kind === "input" ? "Microphone" : "Speakers"}
      onChange={(e) => {
        const v = e.target.value; // "" = system default (undefined would vanish from the JSON patch)
        if (onChange) onChange(v);
        else void patchSettings({ voice: kind === "input" ? { inputDevice: v } : { outputDevice: v } });
      }}
    >
      <option value="">{def ? `System default (${def.name})` : "System default"}</option>
      {current && list && !list.some((d) => d.name === current) && <option value={current}>{current} (disconnected)</option>}
      {list?.map((d) => (
        <option key={d.name} value={d.name}>
          {d.name}
        </option>
      ))}
    </Select>
  );
}

function InputLevel({ active }: { active: boolean }) {
  const [testing, setTesting] = useState(false);
  const [result, setResult] = useState("");
  const [signal, setSignal] = useState(false);
  useEffect(() => {
    if (!active) return;
    // Consume only new readings from the native capture stream. The voice engine has a different scale.
    const samples: number[] = [];
    const start = performance.now();
    let last = start;
    let lastSound = -Infinity;
    const timer = setInterval(() => {
      const now = performance.now();
      if (levels.nativeAt > last && now - levels.nativeAt < 600) {
        last = levels.nativeAt;
        if (levels.mic > 0) lastSound = now;
        if (testing) samples.push(levels.mic);
      }
      setSignal(now - lastSound < 900);
      if (testing && now - start >= 3000) {
        setResult(micTestResult(samples));
        setTesting(false);
      }
    }, 50);
    return () => clearInterval(timer);
  }, [testing, active]);
  return (
    <div className="row audio-level">
      <div className="audio-feedback">
        <div>
          <div className="row__label">Input level</div>
          <div className="row__hint" role="status">
            {testing ? "Speak now…" : result || (signal ? "Signal detected" : "No signal")}
          </div>
        </div>
        <Button size="sm" disabled={!active} onClick={() => { setResult(""); setTesting(!testing); }}>
          {testing ? "Stop" : result ? "Test again" : "Test mic"}
        </Button>
      </div>
      <div className="audio-meter" title="Speak normally. The bars should reach about halfway.">
        <MicMeter segments={54} calibrated />
        <div aria-hidden="true">{["−60", "−51", "−42", "−33", "−24", "−15", "−6 dB"].map((label) => <span key={label}>{label}</span>)}</div>
      </div>
    </div>
  );
}

function FallbackSelect({ devices, selected, policy }: { devices: AudioDevices; selected: string; policy: InputFallback }) {
  const [saving, setSaving] = useState(false);
  const choices = availableMics(devices.inputs, selected);
  const backup = typeof policy === "object" ? policy.device : "";
  const save = async (value: string) => {
    setSaving(true);
    try {
      await native.setInputFallback(value === "auto" || value === "wait" ? value : { device: value.slice(4) });
    } catch (e) {
      toast({ title: "Couldn’t save the backup mic", body: String(e), level: "error" });
    } finally {
      setSaving(false);
    }
  };
  const hint = !selected ? "Pick a mic by name to set a backup."
    : policy === "wait" ? "Pause input until this mic returns."
    : policy === "auto" ? "Skip the call cable when a mic is available."
    : "Use only these two mics. Return to the first when it reconnects.";
  return (
    <Row label="If the mic disconnects" hint={hint}>
      <Select
        value={typeof policy === "object" ? `mic:${policy.device}` : policy}
        disabled={!selected || saving}
        aria-label="If the mic disconnects"
        onChange={(e) => void save(e.target.value)}
      >
        <option value="auto">Use system default</option>
        <option value="wait">Wait for this mic</option>
        {backup && !choices.some((d) => d.name === backup) && (
          <option value={`mic:${backup}`}>{backup} ({backup === selected ? "same mic" : "disconnected"})</option>
        )}
        {choices.map((d) => <option key={d.name} value={`mic:${d.name}`}>{d.name}</option>)}
      </Select>
    </Row>
  );
}

function MicStatus({ audio, devices, selected, choose, undo }: {
  audio: AudioStatus;
  devices: AudioDevices;
  selected: string;
  choose: (name: string) => void;
  undo?: () => void;
}) {
  const active = audio.inputDevice;
  const lost = selected && selected !== active && !devices.inputs.some((d) => d.name === selected);
  const cable = isCallCable(active);
  const alternative = suggestedMic(availableMics(devices.inputs, selected));
  const offer = (cable || !active) && alternative;
  const warning = cable || !active || lost;
  const title = lost ? `${selected} disconnected`
    : cable ? "The call cable is selected"
    : !active ? "Microphone unavailable"
    : builtInMic(active) ? "Built-in microphone connected" : "Microphone connected";
  const hint = cable ? "The call cable carries call audio and can’t pick up your voice."
    : active ? `Argus is using ${active}.`
    : lost && audio.inputFallback === "wait" ? "Input is paused until you reconnect this mic or choose another."
    : "Connect a microphone or choose another input.";
  return (
    <div className={cx("audio-note", warning && "is-warning")}>
      {warning ? <MicOff size={16} /> : <Check size={16} />}
      <div role="status">
        <div className="row__label">{title}</div>
        <div className="row__hint">
          {hint}{offer ? ` Try ${offer.name}.` : cable ? " Connect a microphone to speak to Argus." : ""}
        </div>
      </div>
      {undo ? <button className="audio-link" onClick={undo}>Undo switch</button> : offer && (
        <Button variant="primary" size="sm" onClick={() => choose(offer.name)}>
          {builtInMic(offer.name) ? "Use built-in mic" : "Use this mic"}
        </Button>
      )}
    </div>
  );
}

export function AudioSection() {
  const devices = useAudioDevices();
  const audio = useJarvis((s) => s.audio);
  const voice = useJarvis((s) => s.settings!.persona.voice);
  const selected = useJarvis((s) => s.settings!.voice.inputDevice ?? "");
  const [change, setChange] = useState<{ from: string; to: string } | null>(null);
  const choose = (name: string, undo = false) => {
    setChange(undo ? null : { from: selected, to: name });
    void patchSettings({ voice: { inputDevice: name } });
  };
  return (
    <div className="audio-settings">
      <Group title="Microphone">
        {devices && audio && (
          <MicStatus audio={audio} devices={devices} selected={selected} choose={choose}
            undo={change && change.to === selected && !isCallCable(audio.inputDevice) ? () => choose(change.from, true) : undefined}
          />
        )}
        <Row label="Input device">
          <DeviceSelect kind="input" devices={devices} onChange={choose} />
        </Row>
        <InputLevel key={audio?.inputDevice ?? ""} active={!!audio?.inputDevice} />
        {devices && audio && <FallbackSelect devices={devices} selected={selected} policy={audio.inputFallback} />}
        {audio?.error && !audio.error.startsWith("Speaker:") && <p className="field-error">{audio.error}</p>}
      </Group>
      <Group title="Speakers">
        <Row label="Output device">
          <DeviceSelect kind="output" devices={devices} />
        </Row>
        <Row label="Test speakers" hint="Play a short sentence in the current voice.">
          <Button size="sm" icon={<Play size={13} />} onClick={() => void rpcSafe("voice.preview", { voice }, "Preview unavailable")}>
            Play test
          </Button>
        </Row>
        {audio?.error?.startsWith("Speaker:") && <p className="field-error">{audio.error}</p>}
      </Group>
    </div>
  );
}
