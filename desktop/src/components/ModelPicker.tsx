import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Check, ChevronDown, Cpu, HardDrive, Sparkles, TerminalSquare, Undo2 } from "lucide-react";
import type { ModelInfo, ProviderId, ProviderInfo } from "@jarvis/protocol";
import { useJarvis } from "@/lib/store";
import { formatBytes } from "@/lib/format";
import { modelLabel, type ModelChoice } from "@/lib/models";
import { Badge, cx } from "./ui";

const PROVIDER_ICONS: Record<string, typeof Cpu> = {
  local: HardDrive,
  ollama: Cpu,
  claude: Sparkles,
  codex: TerminalSquare,
};
export const providerIcon = (id: ProviderId | string) => PROVIDER_ICONS[id] ?? Cpu;

export type { ModelChoice };

/**
 * Provider + model picker. A button showing the current model; opens a listbox grouped by provider.
 * Keyboard: ↑/↓ moves, Enter selects, Esc closes, typing filters.
 *
 * With `onUseDefault`, the list starts with "Default model" (the chat follows Settings → Models) and the
 * button says when the chat is following it (`followsDefault`).
 */
export function ModelPicker({
  value,
  onChange,
  onUseDefault,
  followsDefault = false,
  defaultValue,
  align = "end",
  placement = "below",
  compact = false,
  disabled = false,
  trigger,
}: {
  value: ModelChoice | null;
  onChange: (v: ModelChoice) => void;
  onUseDefault?: () => void;
  followsDefault?: boolean;
  /** The default model (for the "Default model" row). */
  defaultValue?: ModelChoice | null;
  align?: "start" | "end";
  /** "auto": whichever side has more room in the scrolling area around it (and no taller than that room). */
  placement?: "below" | "above" | "auto";
  compact?: boolean;
  /** e.g. while core is unreachable. */
  disabled?: boolean;
  /** Show an icon button instead of the current model (the list still marks `value`). */
  trigger?: { icon: ReactNode; label: string; className?: string };
}) {
  const providers = useJarvis((s) => s.providers);
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const btnRef = useRef<HTMLButtonElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const listId = useId();

  const options = useMemo(() => {
    const q = query.trim().toLowerCase();
    const out: { provider: ProviderInfo; model: ModelInfo }[] = [];
    for (const p of providers)
      for (const m of p.models)
        if (!q || m.label.toLowerCase().includes(q) || m.id.toLowerCase().includes(q) || p.label.toLowerCase().includes(q))
          out.push({ provider: p, model: m });
    return out;
  }, [providers, query]);

  // Row 0 is "Default model" when offered (and not filtered out); model rows follow.
  const showDefault = !!onUseDefault && (!query.trim() || "default".includes(query.trim().toLowerCase()));
  const base = showDefault ? 1 : 0;
  const count = options.length + base;

  useEffect(() => {
    if (!open) return;
    const i = followsDefault && showDefault ? -1 : options.findIndex((o) => o.provider.id === value?.provider && o.model.id === value?.model);
    setActive(i < 0 ? 0 : i + base);
    const onDown = (e: MouseEvent) => {
      if (!rootRef.current?.contains(e.target as Node)) setOpen(false);
    };
    window.addEventListener("mousedown", onDown);
    return () => window.removeEventListener("mousedown", onDown);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  const [fit, setFit] = useState<{ above: boolean; maxHeight?: number }>({ above: false });
  useLayoutEffect(() => {
    const btn = btnRef.current;
    if (!open || placement !== "auto" || !btn) return;
    const r = btn.getBoundingClientRect();
    let top = 0;
    let bottom = window.innerHeight;
    for (let el = btn.parentElement; el; el = el.parentElement) {
      if (!/(auto|scroll|hidden)/.test(getComputedStyle(el).overflowY)) continue;
      const c = el.getBoundingClientRect();
      top = Math.max(top, c.top);
      bottom = Math.min(bottom, c.bottom);
      break;
    }
    const below = bottom - r.bottom - 10;
    const above = r.top - top - 10;
    const up = below < 440 && above > below;
    setFit({ above: up, maxHeight: Math.min(440, Math.max(160, up ? above : below)) });
  }, [open, placement]);
  const side = placement === "auto" ? (fit.above ? "above" : "below") : placement;

  useEffect(() => {
    listRef.current?.querySelector<HTMLElement>(`[data-index="${active}"]`)?.scrollIntoView({ block: "nearest" });
  }, [active]);

  const choose = (i: number) => {
    if (showDefault && i === 0) onUseDefault!();
    else {
      const o = options[i - base];
      if (!o || !o.provider.available) return;
      onChange({ provider: o.provider.id, model: o.model.id });
    }
    setOpen(false);
    setQuery("");
    btnRef.current?.focus();
  };

  const onKey = (e: React.KeyboardEvent) => {
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      setOpen(false);
      btnRef.current?.focus();
    } else if (e.key === "ArrowDown") {
      e.preventDefault();
      setActive((a) => Math.min(count - 1, a + 1));
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setActive((a) => Math.max(0, a - 1));
    } else if (e.key === "Enter") {
      e.preventDefault();
      choose(active);
    }
  };

  const Icon = value ? providerIcon(value.provider) : Cpu;
  let lastProvider: string | null = null;

  return (
    <div ref={rootRef} className={cx("picker", `picker--${align}`, `picker--${side}`)}>
      <button
        ref={btnRef}
        className={trigger ? cx("picker__trigger", trigger.className) : cx("picker__btn", compact && "is-compact")}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={open ? listId : undefined}
        onClick={() => setOpen((o) => !o)}
        onKeyDown={(e) => {
          if (e.key === "ArrowDown" && !open) {
            e.preventDefault();
            setOpen(true);
          }
        }}
        disabled={disabled || !providers.length}
        aria-label={trigger?.label}
        title={trigger ? trigger.label : followsDefault ? "Following the default model (Settings → Models). Choose a model for this chat." : "Choose model"}
      >
        {trigger ? (
          trigger.icon
        ) : (
          <>
            <Icon size={14} strokeWidth={1.8} />
            <span className="picker__value">{(value && modelLabel(providers, value)) || "Choose model"}</span>
            {followsDefault && onUseDefault && <span className="picker__default">Default</span>}
            <ChevronDown size={13} className="picker__chev" />
          </>
        )}
      </button>
      {open && (
        <div className="picker__pop" onKeyDown={onKey} style={placement === "auto" ? { maxHeight: fit.maxHeight } : undefined}>
          <input
            className="picker__search"
            placeholder="Search models"
            value={query}
            autoFocus
            onChange={(e) => {
              setQuery(e.target.value);
              setActive(0);
            }}
            aria-activedescendant={`${listId}-${active}`}
            aria-controls={listId}
          />
          <div ref={listRef} id={listId} role="listbox" className="picker__list" aria-label="Models">
            {showDefault && (
              <div
                id={`${listId}-0`}
                data-index={0}
                role="option"
                aria-selected={followsDefault}
                className={cx("picker__opt picker__opt--default", active === 0 && "is-active", followsDefault && "is-selected")}
                onMouseEnter={() => setActive(0)}
                onClick={() => choose(0)}
              >
                <span className="picker__opt-main">
                  <span className="picker__opt-label">
                    <Undo2 size={13} strokeWidth={1.9} /> Default model
                  </span>
                  <span className="picker__opt-id">{defaultValue ? `${modelLabel(providers, defaultValue)}, follows Settings → Models` : "Follows Settings → Models"}</span>
                </span>
                <span className="picker__opt-tags" />
                <span className="picker__check">{followsDefault && <Check size={14} />}</span>
              </div>
            )}
            {options.length === 0 && <div className="picker__empty">No models match “{query}”</div>}
            {options.map((o, j) => {
              const i = j + base;
              const header = o.provider.id !== lastProvider;
              lastProvider = o.provider.id;
              const selected = !(followsDefault && showDefault) && o.provider.id === value?.provider && o.model.id === value?.model;

              const PIcon = providerIcon(o.provider.id);
              return (
                <div key={`${o.provider.id}:${o.model.id}`}>
                  {header && (
                    <div className="picker__group">
                      <PIcon size={13} strokeWidth={1.8} />
                      <span>{o.provider.label}</span>
                      {!o.provider.available && <span className="picker__group-note">{o.provider.detail ?? "Unavailable"}</span>}
                    </div>
                  )}
                  <div
                    id={`${listId}-${i}`}
                    data-index={i}
                    role="option"
                    aria-selected={selected}
                    aria-disabled={!o.provider.available}
                    className={cx("picker__opt", i === active && "is-active", selected && "is-selected", !o.provider.available && "is-disabled")}
                    onMouseEnter={() => setActive(i)}
                    onClick={() => choose(i)}
                  >
                    <span className="picker__opt-main">
                      <span className="picker__opt-label">{o.model.label}</span>
                      <span className="picker__opt-id mono">{o.model.id}</span>
                    </span>
                    <span className="picker__opt-tags">
                      {o.model.recommended && <Badge tone="accent">Recommended</Badge>}
                      {o.model.tier === "frontier" && <Badge>Frontier</Badge>}
                      {o.model.installed === false && (
                        <Badge tone="warm">{o.model.sizeBytes ? `Not downloaded ${formatBytes(o.model.sizeBytes)}` : "Not downloaded"}</Badge>
                      )}
                    </span>
                    <span className="picker__check">{selected && <Check size={14} />}</span>
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
}
