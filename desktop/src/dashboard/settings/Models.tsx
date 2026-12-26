import { useState } from "react";
import {
  AlertTriangle,
  Check,
  Download,
  ExternalLink,
} from "lucide-react";
import type { LocalTier, SetupStatus } from "@jarvis/protocol";
import {
  CloudBrain,
  LocalBrain,
  downloadRows,
  useHardware,
  type TierChoice,
} from "@/components/Brains";
import { ClaudeAccounts } from "@/components/ClaudeAccounts";
import { ModelPicker, providerIcon } from "@/components/ModelPicker";
import {
  Badge,
  Button,
  Progress,
  Select,
  Spinner,
  Switch,
  cx,
} from "@/components/ui";
import { gamingMode, llmState, type LlmState } from "@/lib/compat";
import { formatBytes } from "@/lib/format";
import { native } from "@/lib/native";
import { patchSettings, rpcSafe, useJarvis } from "@/lib/store";
import { TaskModels } from "./TaskModels";
import { Group, Row } from "./Settings";
import { useMainPc } from "../Satellite";

export function ModelsSection() {
  const s = useJarvis((x) => x.settings!);
  const providers = useJarvis((x) => x.providers);
  const ollama = providers.find((p) => p.id === "ollama");
  const fastOptions = ollama?.models ?? [];
  const gaming = gamingMode(s);
  // On a PC connected to a main PC: the brain, its accounts and its local model are the main PC's.
  const main = useMainPc();

  return (
    <>
      <Group>
        <Row
          label="Default model"
          hint="Used for new chats and voice. You can switch per chat."
        >
          <ModelPicker
            value={{ provider: s.provider, model: s.model }}
            onChange={(v) =>
              void patchSettings({ provider: v.provider, model: v.model })
            }
          />
        </Row>
        <Row
          label="Thinking effort"
          hint="How long Claude and Codex think before a typed reply." more="Higher answers better but slower, and uses more of your plan. Voice replies use low unless a task rule sets the effort."
          htmlFor="claude-effort"
        >
          <Select
            id="claude-effort"
            value={s.claudeEffort ?? "medium"}
            onChange={(e) =>
              void patchSettings({
                claudeEffort: e.target.value as "low" | "medium" | "high",
              })
            }
          >
            <option value="low">Low</option>
            <option value="medium">Medium</option>
            <option value="high">High</option>
          </Select>
        </Row>
        {(main || s.ollamaHelpers !== false) && (
          <Row
            label="Fast model"
            hint="A small local model for chat titles and picking up memories (Ollama helpers)."
            htmlFor="fast"
          >
            <Select
              id="fast"
              value={s.fastModel}
              onChange={(e) =>
                void patchSettings({ fastModel: e.target.value })
              }
            >
              {!fastOptions.some((m) => m.id === s.fastModel) && (
                <option value={s.fastModel}>{s.fastModel}</option>
              )}
              {fastOptions.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.label}
                </option>
              ))}
            </Select>
          </Row>
        )}
      </Group>

      <TaskModels />

      <Group title="Performance" description={main ? `For the local model on ${main}.` : undefined}>
        <Row
          label="Gaming mode"
          hint="Moves the local model to the CPU so games get the whole graphics card." more="Replies get slower while it is on. Also in the tray menu."
        >
          <Switch
            checked={gaming}
            onChange={(gamingMode) => void patchSettings({ gamingMode })}
            label="Gaming mode"
          />
        </Row>
        <Row
          label="Unload when idle"
          hint="The local model loads when you talk to Argus and frees its memory after this long unused." more="The first reply after it unloads takes a little longer."
          htmlFor="llm-idle"
        >
          <Select
            id="llm-idle"
            value={String(s.llmIdleMinutes ?? 10)}
            onChange={(e) =>
              void patchSettings({ llmIdleMinutes: Number(e.target.value) })
            }
          >
            {IDLE_CHOICES.map(([v, label]) => (
              <option key={v} value={v}>
                {label}
              </option>
            ))}
          </Select>
        </Row>
      </Group>

      <Group
        title="Accounts"
        description={
          main
            ? `Claude and GPT sign in on ${main}, through Claude Code and Codex there; the sign-in opens a browser on that PC. Claude API keys can be added from here.`
            : "Claude and GPT use the subscription you already have, through Claude Code and Codex. Claude can also use an API key."
        }
      >
        <div className="brains">
          <CloudBrain provider="claude">
            <ClaudeAccounts />
          </CloudBrain>
          <CloudBrain provider="codex" />
        </div>
      </Group>

      {!main && (
        <Group
          title="Local model"
          description="Runs on this PC: private, free, and works offline."
        >
          <LocalModelSettings />
        </Group>
      )}

      <Group
        title="Downloads"
        description="Models run on this PC. They download once and stay on disk."
      >
        <Row
          label="Ollama helpers"
          hint="Small models for chat titles and smarter memory search (about 2.2 GB)." more="Without them, titles come from your first message and memory search matches words."
        >
          <Switch
            checked={s.ollamaHelpers !== false}
            onChange={(on) =>
              void rpcSafe(
                "setup.install",
                { helpers: on },
                "Couldn't change that",
              )
            }
            label="Ollama helpers"
          />
        </Row>
        <InstallPanel />
      </Group>

      <Group title="Providers">
        <div className="providers">
          {providers.map((p) => {
            const Icon = providerIcon(p.id);
            return (
              <section
                key={p.id}
                className={cx("provider", !p.available && "is-unavailable")}
              >
                <header className="provider__head">
                  <span className="provider__icon">
                    <Icon size={16} strokeWidth={1.7} />
                  </span>
                  <div className="provider__title">
                    <h4>{p.label}</h4>
                    <p
                      className={cx(
                        "provider__detail",
                        p.available ? "is-ok" : "is-off",
                      )}
                    >
                      {p.detail ?? (p.available ? "Ready" : "Unavailable")}
                    </p>
                  </div>
                </header>
                <ul className="provider__models" role="list">
                  {p.models.map((m) => {
                    const isDefault = s.provider === p.id && s.model === m.id;
                    return (
                      <li key={m.id} className="model-row">
                        <span className="model-row__name">
                          {m.label}
                          <span className="mono quiet">{m.id}</span>
                        </span>
                        <span className="model-row__tags">
                          {m.recommended && (
                            <Badge tone="accent">Recommended</Badge>
                          )}
                          {m.tier === "frontier" && <Badge>Frontier</Badge>}
                          {isDefault && <Badge tone="success">Default</Badge>}
                        </span>
                        <span className="model-row__size mono num quiet">
                          {m.sizeBytes ? formatBytes(m.sizeBytes) : ""}
                        </span>
                        <span className="model-row__state">
                          {m.installed !== undefined ? (
                            m.installed ? (
                              <span className="installed">
                                <Check size={13} /> On disk
                              </span>
                            ) : (
                              <span className="quiet">Not downloaded</span>
                            )
                          ) : null}
                        </span>
                      </li>
                    );
                  })}
                </ul>
              </section>
            );
          })}
        </div>
      </Group>
    </>
  );
}

/** Downloads the Download button would start (the local model has its own section). */
export function missingCount(setup: SetupStatus | null) {
  if (!setup) return 0;
  return (
    setup.models.filter((m) => m.state !== "ready").length +
    setup.voiceModels.filter((v) => v.state !== "ready" && !v.borrowed).length
  );
}

/** Local model: pick a size, download it, or see what's installed. */
function LocalModelSettings() {
  const hw = useHardware();
  const settings = useJarvis((x) => x.settings!);
  const llm = useJarvis((x) => x.setup?.llm);
  const dl = useJarvis((x) => x.setup?.llmDownload);
  const current: TierChoice =
    llm === "missing" || !llm ? "off" : (settings.localLlm?.tier ?? "large");
  const [tier, setTier] = useState<TierChoice | null>(null);
  const shown = tier ?? current;
  const info = hw?.tiers.find((t) => t.id === shown);
  const downloading =
    !!dl &&
    dl.files.some(
      (f) =>
        f.state === "downloading" ||
        f.state === "verifying" ||
        f.state === "waiting",
    );
  const change = shown !== current && shown !== "off";
  return (
    <div className="brains">
      <LocalBrain hw={hw} tier={shown} onTier={setTier} />
      {change && info && !downloading && (
        <div className="install__foot">
          <Button
            variant="primary"
            icon={info.installed ? <Check size={15} /> : <Download size={15} />}
            disabled={!info.fits && !info.installed}
            onClick={() =>
              void rpcSafe(
                "setup.install",
                { llm: shown as LocalTier },
                "Couldn't start the download",
              )
            }
          >
            {info.installed
              ? `Use the ${shown} model`
              : `Download ${formatBytes(info.downloadBytes)}`}
          </Button>
          {!info.installed && (
            <span className="quiet">
              You can keep using Argus while it downloads.
            </span>
          )}
        </div>
      )}
      {dl?.error && !downloading && (
        <p className="brain__note is-warn">{dl.error}</p>
      )}
    </div>
  );
}

/** Download progress for Ollama models and voice models (setup.status). */
export function InstallPanel({ autoStart = false }: { autoStart?: boolean }) {
  const setup = useJarvis((s) => s.setup);
  const providers = useJarvis((s) => s.providers);
  const settings = useJarvis((s) => s.settings);
  const mainName = useJarvis((s) => s.satellite?.mainName);
  if (!setup)
    return (
      <div className="install">
        <Spinner />
      </div>
    );
  const ollamaModels = providers.find((p) => p.id === "ollama")?.models ?? [];
  const llm = llmState(setup);
  const localModel = providers.find((p) => p.id === "local")?.models[0];
  const busy =
    setup.models.some((m) => m.state === "pulling") ||
    setup.voiceModels.some((v) => v.state === "downloading");
  const missing = missingCount(setup);
  void autoStart;

  const rows: {
    id: string;
    label: string;
    kind: string;
    state: "missing" | "active" | "ready" | "error";
    progress?: number;
    size?: number;
    /** Shown in place of the state: where this comes from when it isn't installed here. */
    from?: string;
  }[] = [
    ...downloadRows(setup.llmDownload?.files),
    ...setup.models.map((m) => {
      const info = ollamaModels.find((x) => x.id === m.id);
      return {
        id: m.id,
        label: info?.label ?? m.id,
        kind: "Language model",
        state: m.state === "pulling" ? ("active" as const) : m.state,
        progress: m.progress,
        size: info?.sizeBytes,
      };
    }),
    ...setup.voiceModels.map((v) => ({
      id: v.id,
      label: v.label,
      kind: "Voice",
      state: v.state === "downloading" ? ("active" as const) : v.borrowed ? ("ready" as const) : v.state,
      progress: v.progress,
      // A PC paired to a main PC speaks with that PC's voice.
      from: v.borrowed ? `From ${mainName || "your main PC"}` : undefined,
    })),
  ];

  return (
    <div className="install">
      {llm && llm !== "missing" && (
        <LlmRow
          state={llm}
          label={localModel?.label ?? "Local language model"}
          gaming={gamingMode(settings)}
          detail={setup.llmDetail}
        />
      )}
      {setup.ollama !== "ready" && setup.models.length > 0 && (
        <div className="install__ollama">
          <div>
            <strong>
              {setup.ollama === "missing"
                ? "Ollama isn't installed"
                : "Ollama isn't running"}
            </strong>
            <p className="dim">
              {setup.ollama === "missing"
                ? "Argus uses Ollama to run language models on your graphics card. Install it, then come back here."
                : "Start Ollama from the Start menu. Argus will notice within a few seconds."}
            </p>
          </div>
          {setup.ollama === "missing" && (
            <Button
              size="sm"
              icon={<ExternalLink size={13} />}
              onClick={() =>
                void native.openUrl("https://ollama.com/download/windows")
              }
            >
              Get Ollama
            </Button>
          )}
        </div>
      )}
      <ul className="install__list" role="list">
        {rows.map((r) => (
          <li key={r.id} className={cx("install__row", `is-${r.state}`)}>
            <span className="install__name">
              {r.label}
              <span className="install__kind">{r.kind}</span>
            </span>
            <span className="install__meter">
              {r.state === "ready" ? (
                <span className="installed">
                  <Check size={13} /> {r.from ?? "Ready"}
                </span>
              ) : r.state === "active" ? (
                <>
                  <Progress value={r.progress ?? null} />
                  <span className="mono num install__pct">
                    {r.progress != null
                      ? `${Math.round(r.progress * 100)}%`
                      : ""}
                  </span>
                </>
              ) : r.state === "error" ? (
                <span className="install__err">
                  <AlertTriangle size={13} /> Failed
                </span>
              ) : (
                <span className="quiet">
                  {r.size
                    ? `${formatBytes(r.size)} to download`
                    : "Not downloaded"}
                </span>
              )}
            </span>
          </li>
        ))}
      </ul>
      {missing > 0 && (
        <div className="install__foot">
          <Button
            variant={busy ? "secondary" : "primary"}
            icon={busy ? <Spinner size={14} /> : <Download size={15} />}
            disabled={busy}
            onClick={() =>
              void rpcSafe("setup.install", {}, "Couldn't start the download")
            }
          >
            {busy
              ? "Downloading"
              : `Download ${missing === 1 ? "1 model" : `${missing} models`}`}
          </Button>
          {busy && (
            <span className="quiet">
              You can keep using Argus while this finishes.
            </span>
          )}
        </div>
      )}
    </div>
  );
}

const IDLE_CHOICES: [string, string][] = [
  ["2", "After 2 minutes"],
  ["5", "After 5 minutes"],
  ["10", "After 10 minutes"],
  ["30", "After 30 minutes"],
  ["60", "After 1 hour"],
  ["0", "Never (keep it loaded)"],
];

const LLM_TEXT: Record<LlmState, string> = {
  missing: "Not downloaded yet",
  idle: "Loads on demand",
  starting: "Loading",
  ready: "Running",
  error: "Failed to start",
};

/** State of the local language model server (llama-server), from setup.status.llm. */
function LlmRow({
  state,
  label,
  gaming,
  detail,
}: {
  state: LlmState;
  label: string;
  gaming: boolean;
  detail?: string;
}) {
  return (
    <div className={cx("llm-row", `is-${state}`)}>
      <span className="llm-row__dot" aria-hidden="true" />
      <span className="install__name">
        {label}
        <span className="install__kind">
          {detail ??
            (gaming
              ? "Local language model, gaming mode (CPU)"
              : "Local language model")}
        </span>
      </span>
      <span className="llm-row__state">
        {state === "starting" ? (
          <Spinner size={13} />
        ) : state === "error" ? (
          <AlertTriangle size={13} />
        ) : state === "ready" ? (
          <Check size={13} />
        ) : null}
        {LLM_TEXT[state]}
      </span>
    </div>
  );
}
