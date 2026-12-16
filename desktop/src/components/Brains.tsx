/**
 * "Brains": the cloud CLIs (Claude Code, Codex) with install + sign-in, and the local model with a
 * hardware-aware size choice. Shared by onboarding (as a radio group picking the default brain) and
 * Settings → Models.
 */
import { useEffect, useState, type ReactNode } from "react";
import {
  AlertTriangle,
  Check,
  HardDrive,
  LogIn,
  Sparkles,
  TerminalSquare,
} from "lucide-react";
import type { DownloadFile, HardwareInfo, LocalTier } from "@jarvis/protocol";
import { Button, Segmented, Spinner, cx } from "./ui";
import { formatBytes } from "@/lib/format";
import { rpc, rpcSafe, useJarvis } from "@/lib/store";

export type Cloud = "claude" | "codex";
export type TierChoice = LocalTier | "off";

/** setup.hardware, refetched when a local download finishes (sizes and "installed" change). */
export function useHardware(): HardwareInfo | null {
  const [hw, setHw] = useState<HardwareInfo | null>(null);
  const finished = useJarvis(
    (s) =>
      s.setup?.llmDownload?.files.every((f) => f.state === "ready") ?? false,
  );
  const connected = useJarvis((s) => s.conn === "connected");
  useEffect(() => {
    if (!connected) return;
    let alive = true;
    rpc("setup.hardware", {})
      .then((h) => alive && setHw(h))
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [finished, connected]);
  return hw;
}

const CLOUD: Record<
  Cloud,
  {
    name: string;
    app: string;
    model: string;
    blurb: string;
    icon: typeof Sparkles;
  }
> = {
  claude: {
    name: "Claude",
    app: "Claude Code",
    model: "Opus 5.5",
    blurb: "Uses your Claude subscription",
    icon: Sparkles,
  },
  codex: {
    name: "GPT",
    app: "Codex",
    model: "GPT-6.2 Sol",
    blurb: "Uses your ChatGPT subscription",
    icon: TerminalSquare,
  },
};

/** Status + the one action that moves a cloud brain forward (install, sign in, retry). */
export function CloudStatus({ provider }: { provider: Cloud }) {
  const setup = useJarvis((s) => s.setup);
  const accounts = useJarvis((s) => s.providers.find((p) => p.id === "claude")?.accounts);
  // A PC connected to a main PC thinks with the main PC's sign-ins: what its provider list says (relayed).
  const main = useJarvis((s) => (s.satellite?.mode === "satellite" ? s.satellite.mainName || "your main PC" : null));
  const available = useJarvis((s) => !!s.providers.find((p) => p.id === provider)?.available);
  if (main && !(provider === "claude" && accounts && accounts.length > 1))
    return available ? (
      <span className="brain__ok">
        <Check size={14} /> Signed in on {main}
      </span>
    ) : (
      <span className="quiet">Sign in on {main}</span>
    );
  if (!setup) return <Spinner size={14} />;
  const ready = provider === "claude" ? setup.claude : setup.codex;
  const installed =
    provider === "claude" ? setup.claudeInstalled : setup.codexInstalled;
  const c = setup.connect?.provider === provider ? setup.connect : undefined;
  if (provider === "claude" && accounts && accounts.length > 1 && installed !== false) {
    // Several Claude accounts: each row below has its own sign-in, so this only sums them up.
    const n = accounts.filter((a) => a.signedIn).length;
    return n ? (
      <span className="brain__ok">
        <Check size={14} /> {n === accounts.length ? "All signed in" : `${n} of ${accounts.length} signed in`}
      </span>
    ) : (
      <span className="quiet">Not signed in</span>
    );
  }
  const go = () =>
    void rpcSafe("setup.connect", { provider }, "Couldn't start the sign-in");
  if (ready)
    return (
      <span className="brain__ok">
        <Check size={14} /> Signed in
      </span>
    );
  if (c && c.phase !== "error")
    return (
      <span className="brain__busy">
        <Spinner size={13} />{" "}
        {c.phase === "installing"
          ? `Installing ${CLOUD[provider].app}`
          : "Waiting for the browser"}
        {c.phase === "signing-in" && (
          <Button
            size="sm"
            variant="ghost"
            onClick={go}
            title="Closed the sign-in window? Open it again."
          >
            Open again
          </Button>
        )}
      </span>
    );
  return (
    <span className="brain__act">
      {c?.phase === "error" && (
        <span className="brain__err" title={c.detail}>
          <AlertTriangle size={13} /> Didn't finish
        </span>
      )}
      <Button
        size="sm"
        variant={c?.phase === "error" ? "secondary" : "primary"}
        icon={<LogIn size={14} />}
        onClick={go}
      >
        {c?.phase === "error"
          ? "Try again"
          : installed === false
            ? "Install and sign in"
            : "Sign in"}
      </Button>
    </span>
  );
}

function BrainCard({
  icon: Icon,
  title,
  sub,
  aside,
  selected,
  selectable,
  onSelect,
  children,
}: {
  icon: typeof Sparkles;
  title: ReactNode;
  sub: ReactNode;
  aside: ReactNode;
  selected?: boolean;
  /** undefined = not a radio (Settings); false = a radio that can't be picked yet. */
  selectable?: boolean;
  onSelect?: () => void;
  children?: ReactNode;
}) {
  const radio = selectable !== undefined;
  const head = (
    <>
      {radio && (
        <span
          className={cx("brain__radio", selected && "is-on")}
          aria-hidden="true"
        />
      )}
      <span className="brain__icon">
        <Icon size={17} strokeWidth={1.7} />
      </span>
      <span className="brain__text">
        <strong>{title}</strong>
        <span>{sub}</span>
      </span>
    </>
  );
  return (
    <div
      className={cx(
        "brain",
        selected && "is-selected",
        radio && !selectable && "is-locked",
      )}
    >
      <div className="brain__row">
        {radio ? (
          <button
            type="button"
            role="radio"
            aria-checked={!!selected}
            aria-disabled={!selectable}
            className="brain__pick"
            onClick={() => selectable && onSelect?.()}
          >
            {head}
          </button>
        ) : (
          <div className="brain__pick">{head}</div>
        )}
        <div className="brain__aside">{aside}</div>
      </div>
      {children}
    </div>
  );
}

export function CloudBrain({
  provider,
  selected,
  onSelect,
  radio,
  children,
}: {
  provider: Cloud;
  selected?: boolean;
  onSelect?: () => void;
  radio?: boolean;
  /** Extra settings under the card (Settings: the Claude account list). */
  children?: ReactNode;
}) {
  const ready = useJarvis(
    (s) =>
      (s.satellite?.mode === "satellite"
        ? s.providers.find((p) => p.id === provider)?.available
        : provider === "claude"
          ? s.setup?.claude
          : s.setup?.codex) ?? false,
  );
  const err = useJarvis((s) =>
    s.setup?.connect?.provider === provider && s.setup.connect.phase === "error"
      ? s.setup.connect.detail
      : undefined,
  );
  const c = CLOUD[provider];
  return (
    <BrainCard
      icon={c.icon}
      title={
        <>
          {c.name} <span className="brain__model">{c.model}</span>
        </>
      }
      sub={`${c.blurb}, through ${c.app}`}
      aside={<CloudStatus provider={provider} />}
      selected={selected}
      selectable={radio ? ready : undefined}
      onSelect={onSelect}
    >
      {err && <p className="brain__note is-warn">{err}</p>}
      {children}
    </BrainCard>
  );
}

const gb = (mib: number) => `${Math.round(mib / 1024)} GB`;

export function hardwareLine(hw: HardwareInfo): string {
  const parts: string[] = [];
  if (hw.gpu)
    parts.push(
      hw.gpu.name.replace(/^NVIDIA\s+/i, "") +
        (hw.gpu.vramMiB && hw.gpu.vramMiB >= 1024
          ? ` (${gb(hw.gpu.vramMiB)})`
          : ""),
    );
  else parts.push("No graphics card found");
  parts.push(`${gb(hw.ramMiB)} RAM`);
  if (hw.freeDiskMiB != null) parts.push(`${gb(hw.freeDiskMiB)} free`);
  return parts.join(" · ");
}

/** Local model: size choice with this machine's verdict on each. */
export function LocalBrain({
  hw,
  tier,
  onTier,
  selected,
  onSelect,
  radio,
}: {
  hw: HardwareInfo | null;
  tier: TierChoice;
  onTier: (t: TierChoice) => void;
  selected?: boolean;
  onSelect?: () => void;
  radio?: boolean;
}) {
  const llm = useJarvis((s) => s.setup?.llm);
  const dl = useJarvis((s) => s.setup?.llmDownload);
  const info = hw?.tiers.find((t) => t.id === tier);
  const downloading =
    !!dl && dl.files.some((f) => f.state !== "ready" && f.state !== "error");
  const installedTier = hw?.tiers.find((t) => t.installed)?.id;
  const options = (["large", "small", "off"] as TierChoice[]).map((v) => {
    const t = hw?.tiers.find((x) => x.id === v);
    const label = v === "off" ? "None" : v === "large" ? "Large" : "Small";
    return {
      value: v,
      label: hw?.recommended === v ? `${label} ★` : label,
      hint: t?.note,
    };
  });
  const aside = !hw ? (
    <Spinner size={14} />
  ) : downloading ? (
    <span className="brain__busy">
      <Spinner size={13} /> Downloading
    </span>
  ) : tier === "off" ? (
    <span className="quiet">Not installed</span>
  ) : info?.installed ? (
    <span className="brain__ok">
      <Check size={14} /> On this PC
    </span>
  ) : (
    <span className="quiet mono num">
      {info ? formatBytes(info.downloadBytes) : ""}
    </span>
  );
  return (
    <BrainCard
      icon={HardDrive}
      title={
        <>
          This PC{" "}
          <span className="brain__model">
            {tier === "large"
              ? "Qwen3.6 35B"
              : tier === "small"
                ? "Qwen3.5 9B"
                : "Off"}
          </span>
        </>
      }
      sub="Private and works offline. Free to run."
      aside={aside}
      selected={selected}
      selectable={
        radio
          ? tier !== "off" && (info?.fits || info?.installed || false)
          : undefined
      }
      onSelect={onSelect}
    >
      <div className="brain__local">
        <Segmented
          size="sm"
          label="Local model size"
          value={tier}
          options={options}
          onChange={onTier}
        />
        {hw && (
          <p
            className={cx(
              "brain__note",
              info && !info.fits && !info.installed && "is-warn",
            )}
          >
            {tier === "off"
              ? hw.recommended
                ? `Your PC can run the ${hw.recommended} model well. You can add it later in Settings.`
                : "Recommended for this PC: the cloud brains are faster and smarter here. You can add a local model later."
              : info?.note}
          </p>
        )}
        {hw && (
          <p className="brain__hw">
            {hardwareLine(hw)}
            {installedTier && tier !== installedTier && tier !== "off"
              ? ` · ${installedTier} model already installed`
              : ""}
          </p>
        )}
        {llm === "error" && (
          <p className="brain__note is-warn">
            The local model failed to start last time. Check Settings → Models.
          </p>
        )}
      </div>
    </BrainCard>
  );
}

/** Rows for the local model download (setup.status.llmDownload). */
export function downloadRows(files: DownloadFile[] | undefined) {
  return (files ?? []).map((f) => ({
    id: `llm-${f.id}`,
    label: f.label,
    kind:
      f.state === "verifying"
        ? "Checking the download"
        : f.state === "error"
          ? (f.error ?? "Failed")
          : "Local model",
    state:
      f.state === "ready"
        ? ("ready" as const)
        : f.state === "downloading" || f.state === "verifying"
          ? ("active" as const)
          : f.state === "error"
            ? ("error" as const)
            : ("missing" as const),
    progress: f.bytes ? f.done / f.bytes : undefined,
    size: f.bytes,
  }));
}
