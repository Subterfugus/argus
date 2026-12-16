import { useEffect, useRef, useState, type ReactNode } from "react";
import { ArrowLeft } from "lucide-react";
import { Orb } from "@/orb/Orb";
import { Button, Kbd, Select, TextInput, cx } from "@/components/ui";
import { greeting } from "@/lib/format";
import { patchSettings, rpc, rpcSafe, useJarvis } from "@/lib/store";
import { PresetPicker, VoicePicker, presetPatch, useVoiceHome } from "@/dashboard/settings/sections";
import { InstallPanel, missingCount } from "@/dashboard/settings/Models";
import {
  DeviceSelect,
  MicMeter,
  useAudioDevices,
} from "@/dashboard/settings/Input";
import { PairPanel } from "@/dashboard/Devices";
import { ConnectMainPc, isSatellite, useSatellite } from "@/dashboard/Satellite";
import { Laptop, Monitor } from "lucide-react";
import { Slider } from "@/components/ui";
import { useCoreProblem } from "@/components/shell";
import {
  CloudBrain,
  LocalBrain,
  useHardware,
  type Cloud,
  type TierChoice,
} from "@/components/Brains";
import { wakeWordName, type HardwareInfo, type ProviderId, type SetupStatus } from "@jarvis/protocol";

/** A window this short (the dashboard's minimum is 640) gets a smaller orb, so each step fits under it. */
const SHORT_WINDOW = "(max-height: 760px)";

function useShortWindow(): boolean {
  const [short, setShort] = useState(() => matchMedia(SHORT_WINDOW).matches);
  useEffect(() => {
    const mq = matchMedia(SHORT_WINDOW);
    const on = () => setShort(mq.matches);
    mq.addEventListener("change", on);
    return () => mq.removeEventListener("change", on);
  }, []);
  return short;
}

const STEPS = [
  "welcome",
  "role",
  "persona",
  "brain",
  "voice",
  "models",
  "mic",
  "phone",
  "done",
] as const;

/** What the brain step decided: the default brain and the local model size. */
interface Plan {
  brain: ProviderId | null;
  tier: TierChoice | null; // null until the hardware check answers
  touched: boolean; // the user picked a brain themselves: stop auto-picking
}

const BRAIN_MODEL: Record<string, string> = {
  claude: "claude-opus-5-5",
  codex: "gpt-6.2-sol",
  local: "jarvis",
};

function brainReady(
  p: ProviderId | null,
  setup: SetupStatus | null,
  tier: TierChoice | null,
  hw: HardwareInfo | null,
): boolean {
  if (p === "claude") return !!setup?.claude;
  if (p === "codex") return !!setup?.codex;
  if (p === "local") {
    const t = hw?.tiers.find((x) => x.id === tier);
    return !!t && (t.fits || t.installed);
  }
  return false;
}
type Step = (typeof STEPS)[number];

function initialStep(): Step {
  const q = new URLSearchParams(location.search).get("step");
  return (STEPS as readonly string[]).includes(q ?? "")
    ? (q as Step)
    : "welcome";
}

export function Onboarding() {
  const [step, setStep] = useState<Step>(initialStep);
  const [dir, setDir] = useState<1 | -1>(1);
  const settings = useJarvis((s) => s.settings);
  const problem = useCoreProblem();
  // "Connect to my main PC": the brain, persona and phone live on the main PC, so those steps are skipped.
  const satellite = useSatellite();
  const [role, setRole] = useState<"main" | "satellite" | null>(() => (isSatellite(useJarvis.getState().satellite) ? "satellite" : null));
  const sat = role === "satellite";
  const skip = (s: Step) => sat && SATELLITE_SKIPS.has(s);
  const roleValid = role === "main" || (sat && satellite?.mode === "satellite" && satellite.state === "connected");
  const stepFrom = (from: number, d: 1 | -1): Step => {
    let k = from + d;
    while (k > 0 && k < STEPS.length - 1 && skip(STEPS[k]!)) k += d;
    return STEPS[Math.max(0, Math.min(STEPS.length - 1, k))]!;
  };
  const shown = STEPS.slice(1, -1).filter((s) => !skip(s));
  const i = STEPS.indexOf(step);
  const go = (to: Step) => {
    setDir(STEPS.indexOf(to) > i ? 1 : -1);
    setStep(to);
  };
  const next = () => go(stepFrom(i, 1));
  const setup = useJarvis((s) => s.setup);
  const hw = useHardware();
  // Optional steps something was done on: their button says Continue, the others "Skip for now".
  const [touched, setTouched] = useState<ReadonlySet<Step>>(() => new Set());
  const touch = (s: Step) => setTouched((t) => (t.has(s) ? t : new Set([...t, s])));
  const [plan, setPlan] = useState<Plan>({
    brain: null,
    tier: null,
    touched: false,
  });

  // First answer from the hardware check: preselect what's installed, or the large model when this PC runs
  // it well. The small one is only marked as recommended: nothing that big downloads unless it's chosen.
  useEffect(() => {
    if (!hw || plan.tier !== null) return;
    const installed = hw.tiers.find((t) => t.installed)?.id;
    setPlan((p) => ({ ...p, tier: installed ?? (hw.recommended === "large" ? "large" : "off") }));
  }, [hw, plan.tier]);
  // Default brain: the best one that's ready (Claude, then GPT, then this PC) until the user picks.
  useEffect(() => {
    if (plan.touched || plan.tier === null) return;
    const best =
      (["claude", "codex", "local"] as ProviderId[]).find((p) =>
        brainReady(p, setup, plan.tier, hw),
      ) ?? null;
    if (best !== plan.brain) setPlan((p) => ({ ...p, brain: best }));
  }, [setup, hw, plan]);
  const planValid = brainReady(plan.brain, setup, plan.tier, hw);

  /** Leaving the brain step: save the default brain and start the downloads it needs. */
  const applyPlan = () => {
    if (plan.brain)
      void patchSettings({
        provider: plan.brain,
        model: BRAIN_MODEL[plan.brain] ?? "",
      });
    const llm =
      plan.tier === "large" || plan.tier === "small" ? plan.tier : undefined;
    // Ollama helpers (titles, semantic memory search) come with a local model, or stay if already installed.
    const ollamaReady =
      !!setup &&
      setup.models.length > 0 &&
      setup.models.every((m) => m.state === "ready");
    void rpcSafe(
      "setup.install",
      { llm, helpers: !!llm || ollamaReady },
      "Couldn't start the download",
    );
  };

  // Enter advances (unless typing or a control has focus); the last step finishes setup.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Enter" || e.repeat) return;
      const t = e.target as HTMLElement | null;
      if (
        t &&
        t !== document.body &&
        t.closest("input, textarea, select, button, [role=radio]")
      )
        return;
      e.preventDefault();
      if (step === "done")
        document
          .querySelector<HTMLButtonElement>("[data-enter-action]")
          ?.click();
      else if (step === "brain") {
        if (planValid) {
          applyPlan();
          next();
        }
      } else if (step === "role") {
        if (roleValid) next();
      } else next();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });
  const back = () => go(stepFrom(i, -1));

  const short = useShortWindow();
  const orbState =
    step === "mic"
      ? undefined
      : step === "models" || step === "brain"
        ? "thinking"
        : step === "voice"
          ? "speaking"
          : step === "done"
            ? "listening"
            : "idle";

  const big = step === "welcome" || step === "done";
  return (
    <div className="onb">
      <div className="onb__stage">
        <div className={cx("onb__orb", `onb__orb--${step}`)}>
          <Orb
            size={big ? (short ? 200 : 300) : short ? 96 : 168}
            state={problem && step !== "welcome" ? "disconnected" : orbState}
            micDriven={step === "mic"}
          />
        </div>
        <div
          className={cx("onb__card", dir === 1 ? "enter-fwd" : "enter-back")}
          key={step}
        >
          {step === "welcome" && (
            <Welcome onNext={next} problem={problem?.title} />
          )}
          {step === "role" && <RoleStep role={role} onRole={setRole} />}
          {step === "persona" && settings && <PersonaStep onTouched={() => touch("persona")} />}
          {step === "brain" && (
            <BrainStep
              hw={hw}
              plan={plan}
              onBrain={(brain) =>
                setPlan((p) => ({ ...p, brain, touched: true }))
              }
              onTier={(tier) =>
                setPlan((p) =>
                  tier === "off" && p.brain === "local"
                    ? { ...p, tier, brain: null, touched: false }
                    : { ...p, tier },
                )
              }
            />
          )}
          {step === "voice" && settings && <VoiceStep onTouched={() => touch("voice")} />}
          {step === "models" && (
            <ModelsStep
              local={plan.tier === "large" || plan.tier === "small"}
            />
          )}
          {step === "mic" && settings && <MicStep />}
          {step === "phone" && <PhoneStep />}
          {step === "done" && <Done />}
        </div>
      </div>
      {step !== "welcome" && step !== "done" && (
        <footer className="onb__foot">
          <Button variant="ghost" icon={<ArrowLeft size={15} />} onClick={back}>
            Back
          </Button>
          <ol
            className="onb__progress"
            aria-label={`Step ${shown.indexOf(step) + 1} of ${shown.length}`}
          >
            {shown.map((s, k) => (
              <li
                key={s}
                className={cx(
                  k < shown.indexOf(step) && "is-done",
                  s === step && "is-current",
                )}
                aria-current={s === step ? "step" : undefined}
              />
            ))}
          </ol>
          {step === "role" ? (
            <Button
              variant="primary"
              disabled={!roleValid}
              title={roleValid ? undefined : sat ? "Connect to your main PC first" : "Choose one"}
              onClick={next}
            >
              Continue
            </Button>
          ) : step === "brain" ? (
            <Button
              variant="primary"
              disabled={!planValid}
              title={
                planValid
                  ? undefined
                  : "Sign in to Claude or GPT, or pick a local model"
              }
              onClick={() => {
                applyPlan();
                next();
              }}
            >
              Continue
            </Button>
          ) : (
            <NextButton step={step} onNext={next} touched={touched.has(step) || (step === "persona" && !!settings?.persona.userName)} />
          )}
        </footer>
      )}
    </div>
  );
}

/** Steps a second PC skips: its brain, persona, voice choice and phone pairing belong to the main PC. */
const SATELLITE_SKIPS = new Set<Step>(["persona", "brain", "voice", "phone"]);

function RoleStep({ role, onRole }: { role: "main" | "satellite" | null; onRole: (r: "main" | "satellite") => void }) {
  const satellite = useSatellite();
  const connected = isSatellite(satellite) && satellite?.state === "connected";
  const pick = async (r: "main" | "satellite") => {
    // Switching back to "main" on a PC that is connected to another one: drop that link.
    if (r === "main" && isSatellite(useJarvis.getState().satellite)) {
      const st = await rpcSafe("satellite.leave", {}, "Couldn't disconnect from the main PC");
      if (!st) return;
      useJarvis.setState({ satellite: st });
    }
    onRole(r);
  };
  return (
    <>
      <Head title="Is this your main PC?" body="Argus thinks on one main PC. A laptop or second PC can connect to it and share its brain, chats and memory." />
      <div className="sat-choice" role="radiogroup" aria-label="This PC's role">
        <button type="button" role="radio" aria-checked={role === "main"} className={cx("sat-choice__opt", role === "main" && "is-selected")} onClick={() => void pick("main")}>
          <Monitor size={20} strokeWidth={1.6} />
          <span className="sat-choice__title">This is my main PC</span>
          <span className="sat-choice__body">Argus runs its brain here. Phones and other PCs connect to this one.</span>
        </button>
        <button type="button" role="radio" aria-checked={role === "satellite"} className={cx("sat-choice__opt", role === "satellite" && "is-selected")} onClick={() => void pick("satellite")}>
          <Laptop size={20} strokeWidth={1.6} />
          <span className="sat-choice__title">Connect to my main PC</span>
          <span className="sat-choice__body">For a laptop or second PC. No sign-ins or local model needed here.</span>
        </button>
      </div>
      {role === "satellite" &&
        (connected ? (
          <p className="onb__hint">Connected to {satellite?.mainName}. Continue to set up voice on this PC.</p>
        ) : (
          <ConnectMainPc autoFocus />
        ))}
    </>
  );
}

/** The optional steps: marked "Optional", with "Skip for now" until something is done on them. */
const OPTIONAL = new Set<Step>(["persona", "voice", "phone"]);

function NextButton({ step, onNext, touched }: { step: Step; onNext: () => void; touched: boolean }) {
  const setup = useJarvis((s) => s.setup);
  const devices = useJarvis((s) => s.devices);
  if (step === "models") {
    const llmBusy = setup?.llmDownload?.files.some(
      (f) => f.state !== "ready" && f.state !== "error",
    );
    const missing = missingCount(setup) || llmBusy;
    return (
      <Button variant="primary" onClick={onNext}>
        {missing ? "Continue while it downloads" : "Continue"}
      </Button>
    );
  }
  const done = step === "phone" ? devices.length > 0 : touched;
  if (OPTIONAL.has(step))
    return (
      <Button variant={done ? "primary" : "ghost"} onClick={onNext}>
        {done ? "Continue" : "Skip for now"}
      </Button>
    );
  return (
    <Button variant="primary" onClick={onNext}>
      Continue
    </Button>
  );
}

/** A step's title and words. `optional`: a plain "Optional" line above the title (the owner: "mark optional extras
 *  clearly"); the step's button then reads "Skip for now" until something is done there. */
function Head({ title, body, optional }: { title: ReactNode; body?: ReactNode; optional?: boolean }) {
  return (
    <header className="onb__head">
      {optional && <span className="onb__optional">Optional</span>}
      <h1>{title}</h1>
      {body && <p>{body}</p>}
    </header>
  );
}

function Welcome({
  onNext,
  problem,
}: {
  onNext: () => void;
  problem?: string;
}) {
  return (
    <div className="onb__welcome">
      <h1 className="onb__display">{greeting()}.</h1>
      <p className="onb__lede">
        I'm Argus. I live on this PC and answer when you call, thinking with
        Claude, GPT or a model on your own graphics card. Setup takes a few
        minutes.
      </p>
      <p className="onb__needs">
        All you need is a Claude or ChatGPT subscription to sign in with. Everything else is optional and can wait.
      </p>
      <Button variant="primary" size="lg" onClick={onNext}>
        Set up Argus
      </Button>
      {problem && (
        <p className="onb__problem">
          {problem}. Setup will continue once it's running.
        </p>
      )}
    </div>
  );
}

function PersonaStep({ onTouched }: { onTouched: () => void }) {
  const p = useJarvis((s) => s.settings!.persona);
  const [name, setName] = useState(p.userName);
  const save = () => {
    if (name.trim()) onTouched();
    if (name.trim() !== p.userName) void patchSettings({ persona: { userName: name.trim() } });
  };
  return (
    <>
      <Head
        optional
        title="How should I address you?"
        body="You can change any of this later in Settings → Personality."
      />
      <div className="onb__fields">
        <label className="onb__field">
          <span>Your name</span>
          <TextInput
            value={name}
            placeholder="First name"
            onChange={(e) => {
              setName(e.target.value);
              if (e.target.value.trim()) onTouched();
            }}
            onBlur={save}
            autoFocus
          />
        </label>
        <label className="onb__field onb__field--narrow">
          <span>Honorific</span>
          <Select
            value={p.honorific}
            onChange={(e) => {
              onTouched();
              void patchSettings({ persona: { honorific: e.target.value } });
            }}
          >
            <option value="sir">Sir</option>
            <option value="ma'am">Ma'am</option>
            <option value="">None</option>
          </Select>
        </label>
      </div>
      <PresetPicker
        persona={p}
        onChange={(preset) => {
          onTouched();
          void patchSettings(presetPatch(p, preset));
        }}
      />
    </>
  );
}

function VoiceStep({ onTouched }: { onTouched: () => void }) {
  const p = useJarvis((s) => s.settings!.persona);
  const voiceHome = useVoiceHome();
  return (
    <>
      <Head
        optional
        title="Choose a voice"
        body={`${voiceHome} They need a Google key (free for a million characters a month), added later in Settings → Voice. Until then Argus speaks with the built-in Windows voice.`}
      />
      <VoicePicker
        value={p.voice}
        onChange={(voice) => {
          onTouched();
          void patchSettings({ persona: { voice } });
        }}
        compact
      />
      <div className="onb__rate">
        <span>Speech rate</span>
        <Slider
          label="Speech rate"
          min={0.5}
          max={2}
          step={0.05}
          value={p.speechRate}
          onChange={(speechRate) => {
            onTouched();
            void patchSettings({ persona: { speechRate } });
          }}
          format={(x) => `${x.toFixed(2)}×`}
        />
      </div>
    </>
  );
}

function ModelsStep({ local }: { local: boolean }) {
  const setup = useJarvis((s) => s.setup);
  const started = useRef(false);
  useEffect(() => {
    if (started.current || !setup || missingCount(setup) === 0) return;
    started.current = true;
    void rpcSafe("setup.install", {}, "Couldn't start the download");
  }, [setup]);
  return (
    <>
      <Head
        title={local ? "Downloading the brain" : "Downloading the voice"}
        body={
          local
            ? "The local model, plus speech recognition and the wake word. They download once and run on this PC. The model is large, so this can take a while; you can finish setup and use Argus meanwhile."
            : "Speech recognition and the wake word, about 500 MB. They download once and run on this PC, so listening stays private."
        }
      />
      <InstallPanel autoStart />
    </>
  );
}

function BrainStep({
  hw,
  plan,
  onBrain,
  onTier,
}: {
  hw: HardwareInfo | null;
  plan: Plan;
  onBrain: (p: ProviderId) => void;
  onTier: (t: TierChoice) => void;
}) {
  return (
    <>
      <Head
        title="Choose a brain"
        body="Argus needs Claude or GPT: sign in with a subscription you already have. A model on this PC is optional. Pick the default; you can switch any time."
      />
      <div className="brains" role="radiogroup" aria-label="Default brain">
        {(["claude", "codex"] as Cloud[]).map((p) => (
          <CloudBrain
            key={p}
            provider={p}
            radio
            selected={plan.brain === p}
            onSelect={() => onBrain(p)}
          />
        ))}
        <LocalBrain
          hw={hw}
          tier={plan.tier ?? "off"}
          onTier={onTier}
          radio
          selected={plan.brain === "local"}
          onSelect={() => onBrain("local")}
        />
      </div>
      {plan.tier !== null && !plan.brain && (
        <p className="onb__hint">Sign in to Claude or GPT, or choose a local model, to continue.</p>
      )}
    </>
  );
}

function MicStep() {
  const devices = useAudioDevices();
  const v = useJarvis((s) => s.settings!.voice);
  const name = wakeWordName(useJarvis((s) => s.settings!.persona.name || "Argus"));
  return (
    <>
      <Head
        title="Let's check your microphone"
        body="Say a few words. The orb above should brighten as you speak."
      />
      <div className="onb__mic">
        <DeviceSelect kind="input" devices={devices} />
        <MicMeter segments={32} />
      </div>
      <ul className="onb__ways">
        <li>
          <span>Say</span>
          <strong>“Hey {name}”</strong>
        </li>
        <li>
          <span>Or hold</span>
          <Kbd combo={v.pushToTalkHotkey} />
        </li>
      </ul>
    </>
  );
}

function PhoneStep() {
  return (
    <>
      <Head
        optional
        title="Bring Argus to your phone"
        body="Pair the Argus app on Android to chat, talk, and let Argus handle alarms and texts. You can do this later from Devices."
      />
      <PairPanel />
    </>
  );
}

function Done() {
  const v = useJarvis((s) => s.settings?.voice);
  const name = useJarvis((s) => s.settings?.persona.name || "Argus");
  const [busy, setBusy] = useState(false);
  const finish = async () => {
    setBusy(true);
    try {
      await rpc("setup.complete", {});
      useJarvis.setState((s) => ({
        setup: s.setup ? { ...s.setup, onboarded: true } : s.setup,
      }));
      if (new URLSearchParams(location.search).get("onboarding") === "1")
        location.search = "";
    } catch {
      setBusy(false);
    }
  };
  return (
    <div className="onb__welcome">
      <h1 className="onb__display">You're all set.</h1>
      <p className="onb__lede">
        {name} is in your tray. Call on it whenever you like.
      </p>
      {v && (
        <ul className="onb__summary">
          <li>
            <Kbd combo={v.overlayHotkey} />
            <span>Ask anything, from any app</span>
          </li>
          <li>
            <Kbd combo={v.pushToTalkHotkey} />
            <span>Hold to talk</span>
          </li>
          {v.wakeWord && (
            <li>
              <span className="onb__say">“Hey {wakeWordName(name)}”</span>
              <span>Hands-free</span>
            </li>
          )}
        </ul>
      )}
      <Button
        variant="primary"
        size="lg"
        loading={busy}
        onClick={() => void finish()}
        data-enter-action
      >
        Start using Argus
      </Button>
    </div>
  );
}
