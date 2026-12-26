import { useEffect, useMemo, useRef, useState } from "react";
import { Check, ChevronDown, ChevronRight, FileText, LoaderCircle, MapPin, Play, RotateCw, Search, Volume2 } from "lucide-react";
import {
  PERSONA_PRESETS,
  wakeNameHint,
  wakeWordName,
  type AutonomyMode,
  type AutonomyTier,
  type DeepPartial,
  type GoogleVoiceStatus,
  type PersonaPreset,
  type PersonaPresetInfo,
  type PersonaSettings,
  type Risk,
  type RpcMethods,
  type SearchStatus,
  type Settings,
} from "@jarvis/protocol";
import { Button, IconButton, Modal, Segmented, Select, Slider, Switch, TextArea, TextInput, cx } from "@/components/ui";
import { native } from "@/lib/native";
import { isCallCable } from "@/lib/microphone";
import { patchSettings, rpc, rpcSafe, toast, useJarvis } from "@/lib/store";
import { setAlwaysOn } from "@/lib/alwayson";
import { Group, Row } from "./Settings";
import { VoiceHealth } from "./VoiceHealth";
import { RoleGroupBody, isSatellite, pcName, useMainPc, useSatellite } from "../Satellite";

const presetInfo = (id: string) => PERSONA_PRESETS.find((p) => p.id === id);
/** "am_fenrir" → "Fenrir". */
export const voiceName = (id: string) => (id.length > 3 ? id.charAt(3).toUpperCase() + id.slice(4) : id);
const rateLabel = (r: number) => `${Number(r.toFixed(2))}×`;

/** Is the voice still the one the current preset suggests (i.e. the user hasn't picked their own)? */
function voiceIsSuggested(p: PersonaSettings): boolean {
  const cur = presetInfo(p.preset);
  return !!cur?.voice && cur.voice === p.voice && Math.abs((cur.speechRate ?? 1) - p.speechRate) < 0.01;
}

/** Picking a preset brings its suggested voice along, unless the user chose their own voice or rate. */
export function presetPatch(p: PersonaSettings, id: PersonaPreset): DeepPartial<Settings> {
  const next = presetInfo(id);
  if (next?.voice && voiceIsSuggested(p)) return { persona: { preset: id, voice: next.voice, speechRate: next.speechRate ?? 1 } };
  return { persona: { preset: id } };
}

export function PresetPicker({ persona, onChange }: { persona: PersonaSettings; onChange: (v: PersonaPreset) => void }) {
  const value = persona.preset;
  const [playing, setPlaying] = useState<string | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  const preview = async (p: PersonaPresetInfo) => {
    setPlaying(p.id);
    clearTimeout(timer.current);
    // The suggested voice, unless this is the selected preset and the user has their own.
    const own = !p.voice || (p.id === value && !voiceIsSuggested(persona));
    const voice = own ? persona.voice : p.voice!;
    const speed = own ? persona.speechRate : (p.speechRate ?? 1);
    const ok = await rpcSafe("voice.preview", { voice, speed, text: p.sample }, "Preview unavailable");
    timer.current = setTimeout(() => setPlaying(null), ok ? 3600 : 0);
  };
  return (
    <div className="presets" role="radiogroup" aria-label="Personality">
      {PERSONA_PRESETS.map((p) => (
        <div key={p.id} className={cx("preset", value === p.id && "is-selected")}>
          <button role="radio" aria-checked={value === p.id} className="preset__pick" onClick={() => value !== p.id && onChange(p.id)}>
            <span className="preset__head">
              <span className="preset__name">{p.name}</span>
              <span className="preset__radio" aria-hidden="true">
                {value === p.id && <Check size={12} strokeWidth={2.4} />}
              </span>
            </span>
            <span className="preset__blurb">{p.blurb}</span>
            <span className="preset__sample">{p.sample}</span>
          </button>
          {p.id !== "custom" && (
            <button
              className={cx("preset__play", playing === p.id && "is-playing")}
              aria-label={`Hear ${p.name}`}
              title={p.voice ? `Hear it (${voiceName(p.voice)})` : "Hear it"}
              onClick={() => void preview(p)}
            >
              {playing === p.id ? <Volume2 size={13} /> : <Play size={11} fill="currentColor" />}
            </button>
          )}
        </div>
      ))}
    </div>
  );
}

/** Under the picker: offer the selected preset's voice when the user's own voice differs from it. */
function SuggestedVoice({ p }: { p: PersonaSettings }) {
  const info = presetInfo(p.preset);
  if (!info?.voice) return null;
  const rate = info.speechRate ?? 1;
  if (info.voice === p.voice && Math.abs(rate - p.speechRate) < 0.01) return null;
  return (
    <div className="preset-voice">
      <span>
        {info.name} suits {voiceName(info.voice)}
        {rate !== 1 && <> at {rateLabel(rate)}</>}. You're on {voiceName(p.voice)}
        {p.speechRate !== 1 && <> at {rateLabel(p.speechRate)}</>}.
      </span>
      <Button size="sm" onClick={() => void patchSettings({ persona: { voice: info.voice, speechRate: rate } })}>
        Use {voiceName(info.voice)}
      </Button>
    </div>
  );
}

/** Custom instructions, optionally started from a preset's text. */
function CustomPrompt({ p }: { p: PersonaSettings }) {
  const [prompt, setPrompt] = useState(p.customPrompt ?? "");
  const [undo, setUndo] = useState<string | null>(null);
  useEffect(() => setPrompt(p.customPrompt ?? ""), [p.customPrompt]);
  const save = (text: string) => text !== (p.customPrompt ?? "") && void patchSettings({ persona: { customPrompt: text } });
  const startFrom = async (id: string) => {
    const r = await rpcSafe("persona.prompt", { preset: id }, "Couldn't load that personality");
    if (!r) return;
    setUndo(prompt);
    setPrompt(r.text);
    save(r.text);
  };
  const restore = (text: string) => {
    setPrompt(text);
    save(text);
    setUndo(null);
  };
  return (
    <div className="custom-prompt">
      <div className="custom-prompt__head">
        <label htmlFor="custom-prompt" className="row__label">
          Custom instructions
        </label>
        <div className="custom-prompt__from">
          {undo !== null && (
            <Button size="sm" variant="ghost" onClick={() => restore(undo)}>
              Undo
            </Button>
          )}
          <Select aria-label="Start from a personality" value="" onChange={(e) => e.target.value && void startFrom(e.target.value)}>
            <option value="">Start from…</option>
            {PERSONA_PRESETS.filter((x) => x.id !== "custom").map((x) => (
              <option key={x.id} value={x.id}>
                {x.name}
              </option>
            ))}
          </Select>
        </div>
      </div>
      <TextArea
        id="custom-prompt"
        rows={5}
        value={prompt}
        placeholder="e.g. Speak like a calm mission controller. Use metric units. Never use exclamation marks."
        onChange={(e) => {
          setPrompt(e.target.value);
          setUndo(null);
        }}
        onBlur={() => save(prompt)}
      />
    </div>
  );
}

/** Text input that saves on blur/Enter (not every keystroke). */
function SavedInput({ value, onSave, ...rest }: { value: string; onSave: (v: string) => void } & Omit<React.InputHTMLAttributes<HTMLInputElement>, "value" | "onChange">) {
  const [v, setV] = useState(value);
  useEffect(() => setV(value), [value]);
  return (
    <TextInput
      {...rest}
      value={v}
      onChange={(e) => setV(e.target.value)}
      onBlur={() => v !== value && onSave(v)}
      onKeyDown={(e) => e.key === "Enter" && (e.currentTarget as HTMLInputElement).blur()}
    />
  );
}

export function PersonaSection() {
  const p = useJarvis((s) => s.settings!.persona);
  // The voice offer shows only right after a pick, so someone happy with their own voice isn't nagged.
  const [picked, setPicked] = useState<string | null>(null);
  const honorifics = ["sir", "ma'am", ""];
  return (
    <>
      <Group title="How it talks" description="Voice replies stay short and spoken; typed replies can use light formatting.">
        <PresetPicker
          persona={p}
          onChange={(preset) => {
            setPicked(preset);
            void patchSettings(presetPatch(p, preset));
          }}
        />
        {picked === p.preset && <SuggestedVoice p={p} />}
        {p.preset === "custom" && <CustomPrompt p={p} />}
      </Group>
      <Group title="Names">
        <Row label="Assistant name" hint={<AssistantNameHint name={p.name || "Argus"} />} htmlFor="pn">
          <SavedInput id="pn" value={p.name} onSave={(name) => void patchSettings({ persona: { name: name.trim() || "Argus" } })} />
        </Row>
        <Row label="Your name" htmlFor="un">
          <SavedInput id="un" value={p.userName} placeholder="What should it call you?" onSave={(userName) => void patchSettings({ persona: { userName: userName.trim() } })} />
        </Row>
        <Row label="Honorific" hint="Used sparingly, mostly by the Butler and the Aide." htmlFor="hn">
          <Select id="hn" value={honorifics.includes(p.honorific) ? p.honorific : "__custom"} onChange={(e) => e.target.value !== "__custom" && void patchSettings({ persona: { honorific: e.target.value } })}>
            <option value="sir">Sir</option>
            <option value="ma'am">Ma'am</option>
            <option value="">None</option>
            {!honorifics.includes(p.honorific) && <option value="__custom">{p.honorific}</option>}
          </Select>
        </Row>
      </Group>
    </>
  );
}

// ───────────────────────── Voice ─────────────────────────

type VoiceOpt = RpcMethods["voice.voices"]["result"][number];

/** Where the voices run, for the line under a voice list: this PC, or the main PC a paired PC borrows its voice from. */
export function useVoiceHome(): string {
  const borrowed = useJarvis((s) => !!s.setup?.voiceModels.find((m) => m.id === "tts")?.borrowed);
  const mainName = useJarvis((s) => s.satellite?.mainName);
  return borrowed ? `They are spoken by ${mainName || "your main PC"} and played here.` : "They are Google's Chirp 3: HD voices.";
}

export function useVoices() {
  const conn = useJarvis((s) => s.conn);
  const [voices, setVoices] = useState<VoiceOpt[] | null>(null);
  useEffect(() => {
    if (conn !== "connected") return;
    void rpc("voice.voices", {}).then(setVoices, () => setVoices([]));
  }, [conn]);
  return voices;
}

function useVoicePreview() {
  const [playing, setPlaying] = useState<string | null>(null);
  const name = useJarvis((s) => s.settings?.persona.name || "Argus");
  const user = useJarvis((s) => s.settings?.persona.userName);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);

  const preview = async (id: string) => {
    setPlaying(id);
    clearTimeout(timer.current);
    const ok = await rpcSafe("voice.preview", { voice: id, text: `Good evening${user ? `, ${user}` : ""}. I'm ${name}. Everything is running smoothly.` }, "Preview unavailable");
    timer.current = setTimeout(() => setPlaying(null), ok ? 3200 : 0);
  };

  return { playing, preview };
}

export function VoicePicker({ value, onChange, compact = false }: { value: string; onChange: (id: string) => void; compact?: boolean }) {
  const voices = useVoices();
  const { playing, preview } = useVoicePreview();
  const groups = useMemo(() => {
    const order: Record<string, number> = { british: 0, american: 1, other: 2 };
    const g = new Map<string, VoiceOpt[]>();
    for (const v of [...(voices ?? [])].sort((a, b) => (order[a.accent] ?? 3) - (order[b.accent] ?? 3)))
      g.set(v.accent, [...(g.get(v.accent) ?? []), v]);
    return [...g.entries()];
  }, [voices]);

  if (voices == null)
    return (
      <div className="voices">
        {Array.from({ length: 6 }, (_, i) => (
          <div key={i} className="voice is-skeleton" />
        ))}
      </div>
    );
  if (!voices.length) return <p className="dim">No voices yet.</p>;

  return (
    <div className={cx("voice-groups", compact && "is-compact")}>
      {groups.map(([accent, list]) => (
        <div key={accent} className="voice-group">
          <div className="voice-group__label">{accent === "british" ? "British English" : accent === "american" ? "American English" : "Other"}</div>
          <div className="voices" role="radiogroup" aria-label={`${accent} voices`}>
            {list.map((v) => (
              <div key={v.id} className={cx("voice", v.id === value && "is-selected")}>
                <button role="radio" aria-checked={v.id === value} className="voice__pick" onClick={() => onChange(v.id)}>
                  <span className="voice__name">{v.label}</span>
                  <span className="voice__meta">{v.gender === "male" ? "Male" : "Female"}</span>
                </button>
                <button className={cx("voice__play", playing === v.id && "is-playing")} aria-label={`Preview ${v.label}`} onClick={() => void preview(v.id)}>
                  {playing === v.id ? <Volume2 size={14} /> : <Play size={13} fill="currentColor" />}
                </button>
              </div>
            ))}
          </div>
        </div>
      ))}
    </div>
  );
}

/** Under "Assistant name": what the wake word is, plus a warning if the name makes a poor (or no) wake word. */
function AssistantNameHint({ name }: { name: string }) {
  const warn = wakeNameHint(name);
  if (wakeWordName(name) !== name.trim()) return <span className="row__hint-warn">{warn}</span>;
  return (
    <>
      The wake word follows it: “Hey {name}”.{warn && <span className="row__hint-warn"> {warn}</span>}
    </>
  );
}

const fmt = (n: number) => n.toLocaleString("en-US");

/**
 * The Google Cloud Text-to-Speech key and this month's characters (Argus stops below the free 1M). `onMain`: on a PC
 * connected to a main PC, the main PC's key and usage (the voice this PC borrows when it has no key of its own).
 */
function useGoogleVoice(onMain?: string | null) {
  const conn = useJarvis((x) => x.conn);
  const [status, setStatus] = useState<GoogleVoiceStatus | null>(null);
  useEffect(() => {
    setStatus(null);
    if (conn !== "connected" || onMain === null) return;
    let current = true;
    const load = () => void rpc("voice.google", onMain ? { on: "main" } : {}).then((s) => {
      if (current) setStatus(s);
    }, () => {});
    load();
    const t = setInterval(load, 30_000);
    return () => {
      current = false;
      clearInterval(t);
    };
  }, [conn, onMain]);
  return { onMain, status, setStatus };
}

function GoogleVoiceGroup({ onMain, status, setStatus }: ReturnType<typeof useGoogleVoice>) {
  const conn = useJarvis((x) => x.conn);
  const borrowed = useJarvis((s) => !!s.setup?.voiceModels.find((m) => m.id === "tts")?.borrowed);
  const mainName = useJarvis((s) => s.satellite?.mainName);
  const [key, setKey] = useState("");
  const [busy, setBusy] = useState(false);
  const on = onMain ? ({ on: "main" } as const) : {};

  const save = async (next: string | null) => {
    setBusy(true);
    try {
      setStatus(await rpc("voice.setGoogleKey", { key: next, ...on }));
      setKey("");
      toast({ title: next ? "Google voice is on" : "Google key removed", level: "success" }, 2500);
    } catch (e) {
      toast({ title: "Couldn't save the key", body: e instanceof Error ? e.message : String(e), level: "error" });
    } finally {
      setBusy(false);
    }
  };

  if (!status) return <p className="settings__note">Google voice status unavailable on {onMain ?? "this PC"}.</p>;
  const configured = status.configured;
  const more = configured ? `Google gives 1,000,000 free a month; Argus stops speaking at ${fmt(status.cap)} so you're never charged, and starts again on the 1st.` : undefined;
  const description = configured
    ? `${fmt(status.chars)} of ${fmt(status.cap)} characters this month${onMain ? ` on ${onMain}` : ""}, within Google's free allowance.`
    : onMain
      ? `${onMain} has no Google key, so neither it nor this PC can use the Google voice.`
      : borrowed
        ? `${mainName || "Your main PC"} speaks for this PC. A key here would let it speak on its own.`
        : "Argus speaks with Google Cloud Text-to-Speech. Paste an API key that is limited to the Text-to-Speech API.";
  return (
    <Group title={onMain ? `Google voice on ${onMain}` : mainName ? "Google voice on this PC" : "Google voice"} description={description} more={more}>
      {status.error && <p className="row__hint-warn">{status.error}</p>}
      {status.speaking === "windows" && (
        <p className="row__hint-warn">
          Speaking with the Windows voice{status.windowsVoice ? ` (${status.windowsVoice})` : ""} for now.{status.fallbackReason && status.fallbackReason !== status.error ? ` ${status.fallbackReason}` : ""}
        </p>
      )}
      {configured ? (
        <Row label="Text-to-Speech API key" hint={`${status.keyHint ?? "Saved"} · saved on ${onMain ?? "this PC"}, sent only to Google.`}>
          <Button variant="ghost" data-skip-jump loading={busy} onClick={() => void save(null)}>
            Remove key
          </Button>
        </Row>
      ) : (
        <Row label="Text-to-Speech API key" hint="Google receives the text of each spoken reply. Get your key in Google Cloud console → APIs & Services → Credentials." htmlFor={onMain ? "google-tts-key-main" : "google-tts-key"}>
          <div className="inline-field">
            <TextInput
              id={onMain ? "google-tts-key-main" : "google-tts-key"}
              type="password"
              autoComplete="off"
              spellCheck={false}
              placeholder="Paste key"
              value={key}
              onChange={(e) => setKey(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && key.trim()) void save(key.trim());
              }}
            />
            <Button variant="primary" loading={busy} disabled={!key.trim() || conn !== "connected"} onClick={() => void save(key.trim())}>
              Save
            </Button>
          </div>
        </Row>
      )}
    </Group>
  );
}

const ALWAYS_OFF_CHOICES: [minutes: number, label: string][] = [
  [0, "Never"],
  [10, "After 10 minutes"],
  [30, "After 30 minutes"],
  [60, "After an hour"],
  [120, "After 2 hours"],
];

/** Let the owner set a timeout before turning on always listening. */
function ListeningTimeout() {
  const v = useJarvis((x) => x.settings!.voice);
  const name = useJarvis((x) => x.settings!.persona.name || "Argus");
  const minutes = v.alwaysOnOffMinutes ?? 0;
  const choices = ALWAYS_OFF_CHOICES.some(([m]) => m === minutes) ? ALWAYS_OFF_CHOICES : [...ALWAYS_OFF_CHOICES, [minutes, `After ${minutes} minutes`] as [number, string]];
  return (
    <Row label="Stop by itself" hint={`Stop always listening after this long with nothing said to ${name}. A TV or other voices don't keep it on.`}>
      <Select
        aria-label="Stop always listening by itself"
        value={String(minutes)}
        disabled={!v.enabled}
        onChange={(e) => void patchSettings({ voice: { alwaysOnOffMinutes: Number(e.target.value) } })}
      >
        {choices.map(([m, label]) => (
          <option key={m} value={m}>
            {label}
          </option>
        ))}
      </Select>
    </Row>
  );
}

/** The current voice stays within reach. The full picker still lets you hear any voice before choosing it. */
function SpeakingVoice({ status }: { status: GoogleVoiceStatus | null }) {
  const voice = useJarvis((x) => x.settings!.persona.voice);
  const main = useMainPc();
  const home = useVoiceHome();
  const [choosing, setChoosing] = useState(false);
  const { playing, preview } = useVoicePreview();
  const accent = voice.startsWith("b") ? "British English" : voice.startsWith("a") ? "American English" : "";
  const source = !status ? "" : status.speaking === "main-pc" ? main || "Main PC" : "Google voice";
  const hint = status?.speaking === "windows" ? (
    <span className="row__hint-warn">Using the Windows voice{status.windowsVoice ? ` (${status.windowsVoice})` : ""}. See Advanced voice settings.</span>
  ) : status?.error || status?.speaking === "none" ? (
    <span className="row__hint-warn">Voice unavailable. See Advanced voice settings.</span>
  ) : [source, accent].filter(Boolean).join(" · ");

  return (
    <Row label="Speaking voice" hint={hint}>
      <IconButton
        data-skip-jump
        label="Preview speaking voice"
        icon={playing ? <Volume2 size={16} /> : <Play size={16} />}
        onClick={() => void preview(voice)}
      />
      <Button
        aria-haspopup="dialog"
        aria-label={`Choose speaking voice, ${voiceName(voice)}`}
        trailing={<ChevronDown size={14} />}
        onClick={() => setChoosing(true)}
      >
        {voiceName(voice)}
      </Button>
      <Modal open={choosing} title="Speaking voice" width={720} onClose={() => setChoosing(false)}>
        <div className="reading__voices">
          <p className="group__desc">Press play to hear a voice. {home}</p>
          <VoicePicker
            value={voice}
            onChange={(voice) => {
              void patchSettings({ persona: { voice } });
              setChoosing(false);
            }}
          />
        </div>
      </Modal>
    </Row>
  );
}

export function VoiceSection() {
  const s = useJarvis((x) => x.settings!);
  const onCable = useJarvis((x) => isCallCable(x.audio?.inputDevice));
  const alwaysOn = useJarvis((x) => x.alwaysOn);
  const connected = useJarvis((x) => x.conn === "connected");
  const v = s.voice;
  const assistant = s.persona.name || "Argus";
  const name = wakeWordName(assistant);
  const nameHint = wakeNameHint(assistant);
  const quiet = s.announce?.quietHours;
  const main = useMainPc();
  const localVoice = useGoogleVoice();
  const mainVoice = useGoogleVoice(main);

  return (
    <>
      <Group title="Listening">
        <Row label="Voice" hint={onCable && v.enabled
          ? <span className="row__hint-warn">The call cable can’t hear you. Choose a mic in Microphone &amp; speakers.</span>
          : "Turn on the microphone for voice requests and push-to-talk."}>
          <Switch checked={v.enabled} onChange={(enabled) => void patchSettings({ voice: { enabled } })} label="Voice" />
        </Row>
        <Row
          label="Wake word"
          hint={
            <>
              Say “Hey {name}” to start. Detection happens on this PC.
              {quiet?.enabled && ` Paused during quiet hours (${quiet.start}–${quiet.end}). Push-to-talk still works.`}
              {nameHint && <span className="row__hint-warn"> {nameHint}</span>}
            </>
          }
        >
          <Switch checked={v.wakeWord} disabled={!v.enabled} onChange={(wakeWord) => void patchSettings({ voice: { wakeWord } })} label="Wake word" />
        </Row>
        <details className="voice-options">
          <summary><ChevronRight size={14} /> Wake word options</summary>
          <Row label="Wake word sensitivity" hint="Higher settings help across a room but can pick up voices from the TV.">
            <Slider
              label="Wake word sensitivity"
              min={0}
              max={1}
              step={0.05}
              value={v.wakeSensitivity}
              onChange={(wakeSensitivity) => void patchSettings({ voice: { wakeSensitivity } })}
              format={(x) => `${Math.round(x * 100)}%`}
            />
          </Row>
          <Row label="Double-check the wake word" hint={`Confirm you said “${name}” before listening. This reduces false starts but takes a little longer.`}>
            <Switch
              checked={v.wakeVerify !== false}
              disabled={!v.enabled || !v.wakeWord}
              onChange={(wakeVerify) => void patchSettings({ voice: { wakeVerify } })}
              label="Double-check the wake word"
            />
          </Row>
        </details>
        <Row label="Keep listening after a reply" hint="Wait five seconds for a follow-up without the wake word.">
          <Switch checked={v.followUp !== false} disabled={!v.enabled} onChange={(followUp) => void patchSettings({ voice: { followUp } })} label="Keep listening after a reply" />
        </Row>
        <Row
          label="Always listening"
          hint={`Everything said near this PC goes to ${assistant} until you switch it off.`}
          more={`Hold the eclipse or say “keep listening” and “stop listening”. ${assistant} drops what doesn't sound meant for it (a TV, other people talking), but it can be wrong. Speech is turned into text on this PC and the audio isn't kept. What's taken goes to the chat like any request. While ${assistant} talks it doesn't listen, unless Talk over Argus is on. It's off again after a restart and when quiet hours start.`}
        >
          <Switch checked={alwaysOn} disabled={!v.enabled || !connected} onChange={(on) => void setAlwaysOn(on)} label="Always listening" />
        </Row>
        {alwaysOn && <ListeningTimeout />}
      </Group>
      <Group title="Replies">
        <Row label="Speak replies" hint="Read answers aloud when you ask by voice.">
          <Switch checked={v.speakReplies} onChange={(speakReplies) => void patchSettings({ voice: { speakReplies } })} label="Speak replies" />
        </Row>
        <SpeakingVoice status={localVoice.status} />
        <Row label="Speech rate">
          <Slider
            label="Speech rate"
            min={0.5}
            max={2}
            step={0.05}
            value={s.persona.speechRate}
            onChange={(speechRate) => void patchSettings({ persona: { speechRate } })}
            format={(x) => `${x.toFixed(2)}×`}
          />
        </Row>
      </Group>
      <details className="voice-advanced">
        <summary>Advanced voice settings <ChevronRight size={16} /></summary>
        <Row label="Sounds" hint="Play a tone when listening starts or stops, and when a task takes a few seconds.">
          <Switch checked={v.earcons !== false} disabled={!v.enabled} onChange={(earcons) => void patchSettings({ voice: { earcons } })} label="Sounds" />
        </Row>
        {!alwaysOn && <ListeningTimeout />}
        <Row label="Echo cancellation" hint={`Keep ${assistant} from hearing its own voice through speakers. Runs on this PC.`}>
          <Switch checked={v.echoCancel === true} disabled={!v.enabled} onChange={(echoCancel) => void patchSettings({ voice: { echoCancel } })} label="Echo cancellation" />
        </Row>
        <Row label="Talk over Argus" hint="Interrupt while Argus is thinking or speaking. Say “stop” or start your next request. Requires echo cancellation.">
          <Switch
            checked={v.talkOver === true}
            disabled={!v.enabled || v.echoCancel !== true}
            onChange={(talkOver) => void patchSettings({ voice: { talkOver } })}
            label="Talk over Argus"
          />
        </Row>
        <Row
          label="Live fact-check"
          hint="Say “fact-check this” to listen to the room for up to 30 minutes and check claims on the web."
          more="It only listens while a session is shown on screen."
        >
          <Switch checked={v.factCheck === true} disabled={!v.enabled} onChange={(factCheck) => void patchSettings({ voice: { factCheck } })} label="Live fact-check" />
        </Row>
        <VoiceHealth connected={connected} enabled={v.enabled} />
        <GoogleVoiceGroup {...localVoice} />
        {main && <GoogleVoiceGroup {...mainVoice} />}
      </details>
    </>
  );
}

// ───────────────────────── Autonomy ─────────────────────────

const MODES: { id: AutonomyMode; name: string; blurb: string; tone?: "danger" }[] = [
  { id: "auto", name: "Automatic", blurb: "The most capable models act on their own. Everything else asks before risky or dangerous actions." },
  { id: "confirm-risky", name: "Ask before risky actions", blurb: "Every model asks before anything risky or dangerous, regardless of how capable it is." },
  { id: "confirm-all", name: "Ask before every action", blurb: "Even opening an app or checking the weather waits for your OK." },
  { id: "full", name: "Never ask", blurb: "Argus acts without confirmation, including dangerous actions like running commands. Use only while you're watching.", tone: "danger" },
];

const RISKS: { id: Risk; name: string; examples: string }[] = [
  { id: "safe", name: "Safe", examples: "Open apps, check weather, search the web, read files" },
  { id: "risky", name: "Risky", examples: "Write files, lock the PC, type text, message a T3 thread" },
  { id: "dangerous", name: "Dangerous", examples: "Run PowerShell, sleep the PC, send texts, place calls" },
];

function asks(mode: AutonomyMode, tier: AutonomyTier, risk: Risk): boolean {
  switch (mode) {
    case "full":
      return false;
    case "confirm-all":
      return true;
    case "confirm-risky":
      return risk !== "safe";
    case "auto":
      return tier === "standard" && risk !== "safe";
  }
}

export function AutonomySection() {
  const mode = useJarvis((s) => s.settings!.autonomy);
  const phoneApproval = useJarvis((s) => s.settings!.phoneApproval === true);
  const trustPhone = useJarvis((s) => s.settings!.trustPhone !== false);
  const trustPcs = useJarvis((s) => s.settings!.trustPcs !== false);
  // On a PC connected to a main PC these are the main PC's rules; only its own app switches trustPcs.
  const main = useMainPc();
  const where = pcName(main);
  return (
    <>
      <Group
        description="When Argus needs permission, a card appears in the overlay and on your phone."
        more="By voice, it asks “Shall I?” and you answer yes or no. A request nobody answers lapses after two minutes (twenty for a routine, which also sends you a notice) and doesn’t run."
      >
        <div className="modes" role="radiogroup" aria-label="Autonomy">
          {MODES.map((m) => (
            <button
              key={m.id}
              role="radio"
              aria-checked={mode === m.id}
              className={cx("mode", mode === m.id && "is-selected", m.tone === "danger" && "mode--danger")}
              onClick={() => void patchSettings({ autonomy: m.id })}
            >
              <span className="mode__radio" aria-hidden="true" />
              <span className="mode__text">
                <span className="mode__name">
                  {m.name}
                  {m.id === "auto" && <span className="mode__default">Default</span>}
                </span>
                <span className="mode__blurb">{m.blurb}</span>
              </span>
            </button>
          ))}
        </div>
      </Group>
      <Group title="From your phone">
        <Row
          label={main ? `Treat my phone like ${main}` : "Treat my phone like this PC"}
          hint={`Anyone holding your unlocked phone can run commands on ${where}: what you ask from it follows the same rules as what you ask at ${where}.`}
          more={`Nothing waits for a click there, and when Argus does ask, your phone can approve it. If the phone is lost, turn this off or revoke the phone under Devices.`}
        >
          <Switch checked={trustPhone} onChange={(v) => void patchSettings({ trustPhone: v })} label="Treat my phone like this PC" />
        </Row>
        {!trustPhone && (
          <Row
            label="Let my phone approve PC actions"
            hint={`Your phone can approve what normally needs a click on ${where}, so anyone holding it unlocked can run commands there.`}
            more={`That is running a command, putting ${where} to sleep, messaging a coding thread and saving a file that can run, even when you asked from your phone. Argus still asks every time.`}
          >
            <Switch checked={phoneApproval} onChange={(v) => void patchSettings({ phoneApproval: v })} label="Let my phone approve PC actions" />
          </Row>
        )}
      </Group>
      <Group title="From your other PCs">
        {main ? (
          <Row label="Let my other PCs change settings" hint={`Only ${main} can change this, in its own Settings → Autonomy. While it's on, this PC can change everything here.`}>
            <span className="settings__value">{trustPcs ? "On" : "Off"}</span>
          </Row>
        ) : (
          <Row
            label="Let my other PCs change settings"
            hint="A laptop or second PC connected to this one can see and change every setting here, so anyone holding that PC, or its pairing, can change them."
            more="That includes autonomy, and this PC's email accounts, keys, backups, money and files settings. If it's lost, turn this off or remove it under Devices. What it asks Argus to do still follows the rules for other devices."
          >
            <Switch checked={trustPcs} onChange={(v) => void patchSettings({ trustPcs: v })} label="Let my other PCs change settings" />
          </Row>
        )}
      </Group>
      <Group title="Using your screen">
        <Row
          label="Moving your mouse and typing"
          hint={
            mode === "full"
              ? "In Never ask, Argus moves your mouse and types in your apps without asking first. It still asks before each sensitive step."
              : "Before Argus moves your mouse and types in your apps, it asks once for that task, whichever model is answering. It never remembers the answer."
          }
          more="During the task it still stops to ask before anything sensitive: sending a message or email, paying or buying, deleting, typing into a password or card field, installing or uninstalling, changing security, account or system settings, and running a command in a terminal or the Run box. A banner at the top of that screen shows what it's doing; press its Stop, the stop key (Settings → Shortcuts) or say “stop” to end it. Moving the mouse or typing yourself pauses it until you say to carry on. It never works in Argus's own windows, and treats what's on screen as something to read, not instructions. Asked from your phone or another PC, the usual rules for those devices apply. It needs Claude signed in."
        >
          <span className="settings__value">{mode === "full" ? "Doesn't ask" : "Asks once per task"}</span>
        </Row>
      </Group>
      <Group title="What this means" description={mode === "auto" ? "In Automatic, permission depends on which model is answering." : "With this setting, every model follows the same rule."}>
        <div className="matrix" role="table" aria-label="When Argus asks first">
          <div className="matrix__row matrix__row--head" role="row">
            <span role="columnheader">Action</span>
            <span role="columnheader">
              Frontier models
              <small>Claude Opus and Fable, GPT-6.2 sol, terra, astra</small>
            </span>
            <span role="columnheader">
              Standard models
              <small>Local models, Claude Sonnet and Haiku</small>
            </span>
          </div>
          {RISKS.map((r) => (
            <div key={r.id} className="matrix__row" role="row">
              <span role="rowheader" className="matrix__risk">
                <span className={cx("risk-name", `risk-name--${r.id}`)}>{r.name}</span>
                <small>{r.examples}</small>
              </span>
              {(["frontier", "standard"] as const).map((tier) => {
                const ask = asks(mode, tier, r.id);
                return (
                  <span key={tier} role="cell" className={cx("matrix__cell", ask ? "is-ask" : "is-act")}>
                    {ask ? "Asks first" : "Acts"}
                  </span>
                );
              })}
            </div>
          ))}
        </div>
      </Group>
      <RememberedGroup />
    </>
  );
}

type Grant = { name: string; label: string; grantedAt: number };

/** Settings → Autonomy → Remembered: the risky actions a card's "Don't ask again" was ticked for. */
function RememberedGroup() {
  const [grants, setGrants] = useState<Grant[] | null>(null);
  const load = () => void rpc("grants.list", {}).then(setGrants, () => setGrants(null));
  useEffect(load, []);
  const forget = async (g: Grant) => {
    const r = await rpcSafe("grants.revoke", { name: g.name }, "Couldn't forget that");
    if (r) toast({ title: `Argus will ask before “${g.label}” again`, level: "info" });
    load();
  };
  // Still loading, or not allowed here (a PC the main PC doesn't let change settings): nothing to show.
  if (!grants) return null;
  return (
    <Group
      title="Remembered approvals"
      description={grants.length ? "Risky actions you told Argus not to ask about again. Forget one and it asks next time." : "None. When you tick “Don’t ask again” on a card for a risky action, it’s listed here."}
    >
      {grants.map((g) => (
        <Row key={g.name} label={g.label} hint={`Since ${new Date(g.grantedAt).toLocaleDateString([], { day: "numeric", month: "short", year: "numeric" })}`}>
          <Button size="sm" variant="ghost" onClick={() => void forget(g)}>
            Forget
          </Button>
        </Row>
      ))}
    </Group>
  );
}

// ───────────────────────── Location ─────────────────────────

interface GeoResult {
  id: number;
  name: string;
  admin1?: string;
  country?: string;
  latitude: number;
  longitude: number;
}

export function LocationSection() {
  const s = useJarvis((x) => x.settings!);
  const [q, setQ] = useState("");
  const [results, setResults] = useState<GeoResult[] | null>(null);
  const [loading, setLoading] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  useEffect(() => {
    const query = q.trim();
    if (query.length < 2) {
      setResults(null);
      return;
    }
    const ctl = new AbortController();
    const t = setTimeout(() => {
      setLoading(true);
      setErr(null);
      fetch(`https://geocoding-api.open-meteo.com/v1/search?count=6&language=en&format=json&name=${encodeURIComponent(query)}`, { signal: ctl.signal })
        .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`Search failed (${r.status})`))))
        .then((j: { results?: GeoResult[] }) => setResults(j.results ?? []))
        .catch((e) => e.name !== "AbortError" && setErr("Location search needs an internet connection."))
        .finally(() => setLoading(false));
    }, 280);
    return () => {
      clearTimeout(t);
      ctl.abort();
    };
  }, [q]);

  const choose = (r: GeoResult) => {
    const name = [r.name, r.admin1, r.country].filter(Boolean).join(", ");
    void patchSettings({ location: { name, lat: r.latitude, lon: r.longitude } });
    setQ("");
    setResults(null);
    toast({ title: "Location updated", body: name, level: "success" }, 2500);
  };

  return (
    <>
      <Group title="Location" description="Used for weather and your morning briefing.">
        <div className="loc-current">
          <MapPin size={16} />
          {s.location ? (
            <>
              <span>{s.location.name}</span>
              <span className="mono quiet num">
                {s.location.lat.toFixed(2)}, {s.location.lon.toFixed(2)}
              </span>
            </>
          ) : (
            <span className="dim">Not set. Weather will ask where you are.</span>
          )}
        </div>
        <div className="loc-search">
          <TextInput
            icon={loading ? <LoaderCircle size={14} className="spin" /> : <Search size={14} />}
            placeholder="Search for a city"
            value={q}
            onChange={(e) => setQ(e.target.value)}
            aria-label="Search for a city"
          />
          {err && <p className="field-error">{err}</p>}
          {results && (
            <ul className="loc-results" role="listbox">
              {results.length === 0 && <li className="loc-empty">No places found for “{q}”.</li>}
              {results.map((r) => (
                <li key={r.id}>
                  <button className="loc-result" onClick={() => choose(r)}>
                    <span>{r.name}</span>
                    <span className="dim">{[r.admin1, r.country].filter(Boolean).join(", ")}</span>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
      </Group>
      <Group title="Units">
        <Row label="Measurement">
          <Segmented
            label="Units"
            value={s.units}
            onChange={(units) => void patchSettings({ units })}
            options={[
              { value: "metric", label: "Metric °C" },
              { value: "imperial", label: "Imperial °F" },
            ]}
          />
        </Row>
      </Group>
    </>
  );
}

// ───────────────────────── System ─────────────────────────

function WebSearchGroup() {
  const conn = useJarvis((x) => x.conn);
  const where = pcName(useMainPc());
  const [status, setStatus] = useState<SearchStatus | null>(null);
  const [key, setKey] = useState("");
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (conn === "connected") void rpc("search.status", {}).then(setStatus, () => {});
  }, [conn]);

  const save = async (next: string | null) => {
    setBusy(true);
    try {
      setStatus(await rpc("search.setBraveKey", { key: next }));
      setKey("");
      toast({ title: next ? "Brave Search is on" : "Brave Search key removed", level: "success" }, 2500);
    } catch (e) {
      toast({ title: "Couldn't save the key", body: e instanceof Error ? e.message : String(e), level: "error" });
    } finally {
      setBusy(false);
    }
  };

  const brave = status?.braveKey ?? false;
  return (
    <Group
      title="Web search"
      description={
        status?.claude
          ? `Claude searches with its own web search. Spoken requests, the briefing and live fact-check need an answer faster than that gives one, so they use ${brave ? "Brave Search" : "DuckDuckGo"}.`
          : brave
            ? "Argus searches with Brave Search. DuckDuckGo fills in if Brave is busy."
            : "Argus searches with DuckDuckGo, which blocks searches that come too quickly. A Brave Search API key makes search reliable."
      }
      more={
        status?.claude
          ? `A request Claude answers always uses Claude's search. A typed request answered by another model (the local one, Codex) asks Claude's search too, which takes about ten seconds; if Claude can't be reached it falls back to ${brave ? "Brave Search, then DuckDuckGo" : "DuckDuckGo"}.${brave ? "" : " DuckDuckGo blocks searches that come too quickly; a Brave Search API key makes the fast searches reliable."}`
          : undefined
      }
    >
      {brave ? (
        <Row label="Brave Search API key" hint={`Saved on ${where}. It never leaves it except to talk to Brave.`}>
          <Button variant="ghost" data-skip-jump loading={busy} onClick={() => void save(null)}>
            Remove key
          </Button>
        </Row>
      ) : (
        <Row label="Brave Search API key" hint="Free keys are at api-dashboard.search.brave.com." htmlFor="brave-key">
          <div className="inline-field">
            <TextInput
              id="brave-key"
              type="password"
              autoComplete="off"
              spellCheck={false}
              placeholder="Paste key"
              value={key}
              onChange={(e) => setKey(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && key.trim()) void save(key.trim());
              }}
            />
            <Button variant="primary" loading={busy} disabled={!key.trim() || conn !== "connected"} onClick={() => void save(key.trim())}>
              Save
            </Button>
          </div>
        </Row>
      )}
    </Group>
  );
}

export function SystemSection() {
  const s = useJarvis((x) => x.settings!);
  const core = useJarvis((x) => x.core);
  const coreVersion = useJarvis((x) => x.coreVersion);
  const [login, setLogin] = useState<boolean | null>(null);
  const [logsOpen, setLogsOpen] = useState(false);
  const satellite = useSatellite();

  useEffect(() => {
    void native.getLaunchAtLogin().then(setLogin, () => setLogin(s.launchAtLogin));
  }, [s.launchAtLogin]);

  const setLaunch = async (v: boolean) => {
    setLogin(v);
    try {
      await native.setLaunchAtLogin(v);
      void patchSettings({ launchAtLogin: v });
    } catch (e) {
      setLogin(!v);
      toast({ title: "Couldn't change launch at login", body: String(e), level: "error" });
    }
  };

  const coreLabel =
    core?.state === "ready" ? "Running" : core?.state === "external" ? "Running separately" : core?.state === "starting" ? "Starting" : core?.state === "crashed" ? "Restarting after a crash" : core?.state === "missing" ? "Missing from the install" : core?.state === "failed" ? "Can't start" : "Unknown";

  return (
    <>
      <Group>
        <Row label="Launch at login" hint="Start quietly in the tray when you sign in to Windows.">
          <Switch checked={login ?? s.launchAtLogin} disabled={login == null} onChange={(v) => void setLaunch(v)} label="Launch at login" />
        </Row>
        {!isSatellite(satellite) && (
          <Row label="Remote access" hint="Let paired phones and PCs connect over your network or tailnet (port 7718, encrypted).">
            <Switch checked={s.remoteAccess} onChange={(remoteAccess) => void patchSettings({ remoteAccess })} label="Remote access" />
          </Row>
        )}
      </Group>
      <WebSearchGroup />
      <Group title="This PC's role" description="One main PC runs the brain; a laptop or second PC can connect to it and share it.">
        <RoleGroupBody />
      </Group>
      <Group title="Argus's engine" description="What runs Argus's brain, voice and tools on this PC, behind this window.">
        <Row label="Status">
          <span className={cx("core-state", `is-${core?.state ?? "unknown"}`)}>
            <span className="core-state__dot" />
            {coreLabel}
            {coreVersion && <span className="mono quiet">v{coreVersion}</span>}
          </span>
        </Row>
        {core?.message && core.state !== "ready" && <p className="core-msg">{core.message}</p>}
        <div className="btn-row">
          <Button icon={<RotateCw size={14} />} onClick={() => void native.restartCore()}>
            Restart Argus
          </Button>
          <Button variant="ghost" icon={<FileText size={14} />} onClick={() => setLogsOpen(true)}>
            View logs
          </Button>
        </div>
      </Group>
      <Group title="About">
        <Row label="Version">
          <span className="mono dim">Argus desktop {__APP_VERSION__}</span>
        </Row>
        <Row label="Setup" hint="Walk through the first-run setup again: brains, voice, microphone and phone.">
          <Button
            variant="secondary"
            onClick={() => {
              const q = new URLSearchParams(location.search);
              q.set("onboarding", "1");
              location.search = q.toString();
            }}
          >
            Run setup again
          </Button>
        </Row>
      </Group>
      <LogsModal open={logsOpen} onClose={() => setLogsOpen(false)} />
    </>
  );
}

function LogsModal({ open, onClose }: { open: boolean; onClose: () => void }) {
  const [lines, setLines] = useState<string[] | null>(null);
  const preRef = useRef<HTMLPreElement>(null);
  useEffect(() => {
    if (!open) return;
    const load = () => void native.coreLogs().then(setLines, () => setLines([]));
    load();
    const t = setInterval(load, 2000);
    return () => clearInterval(t);
  }, [open]);
  useEffect(() => {
    const el = preRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [lines]);
  return (
    <Modal
      open={open}
      onClose={onClose}
      title="Argus's log"
      width={760}
      footer={
        <Button
          variant="ghost"
          onClick={() => void navigator.clipboard.writeText((lines ?? []).join("\n")).then(() => toast({ title: "Logs copied", level: "success" }, 1800))}
        >
          Copy all
        </Button>
      }
    >
      <pre ref={preRef} className="logs mono selectable">
        {lines == null ? "Loading" : lines.length ? lines.join("\n") : "No log output yet."}
      </pre>
    </Modal>
  );
}

