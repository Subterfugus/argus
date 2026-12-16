import {
  forwardRef,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type RefObject,
  type ButtonHTMLAttributes,
  type InputHTMLAttributes,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
  type SelectHTMLAttributes,
  type TextareaHTMLAttributes,
} from "react";
import { createPortal } from "react-dom";
import { ChevronDown, MoreHorizontal, X } from "lucide-react";

export function cx(...parts: (string | false | null | undefined)[]) {
  return parts.filter(Boolean).join(" ");
}

// ───────────────────────── Button ─────────────────────────

type ButtonVariant = "primary" | "secondary" | "ghost" | "danger" | "warm";
interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: ButtonVariant;
  size?: "sm" | "md" | "lg";
  icon?: ReactNode;
  trailing?: ReactNode;
  loading?: boolean;
}
export const Button = forwardRef<HTMLButtonElement, ButtonProps>(function Button(
  { variant = "secondary", size = "md", icon, trailing, loading, children, className, disabled, ...rest },
  ref,
) {
  return (
    <button
      ref={ref}
      className={cx("btn", `btn--${variant}`, `btn--${size}`, loading && "is-loading", className)}
      disabled={disabled || loading}
      {...rest}
    >
      {loading ? <Spinner size={14} /> : icon}
      {children != null && <span className="btn__label">{children}</span>}
      {trailing}
    </button>
  );
});

interface IconButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  label: string;
  icon: ReactNode;
  size?: "sm" | "md";
  active?: boolean;
}
export const IconButton = forwardRef<HTMLButtonElement, IconButtonProps>(function IconButton(
  { label, icon, size = "md", active, className, ...rest },
  ref,
) {
  return (
    <button
      ref={ref}
      aria-label={label}
      title={label}
      className={cx("icon-btn", `icon-btn--${size}`, active && "is-active", className)}
      {...rest}
    >
      {icon}
    </button>
  );
});

export function Spinner({ size = 16 }: { size?: number }) {
  return (
    <svg className="spinner" width={size} height={size} viewBox="0 0 16 16" aria-hidden="true">
      <circle cx="8" cy="8" r="6" fill="none" stroke="currentColor" strokeOpacity="0.2" strokeWidth="1.6" />
      <path d="M8 2a6 6 0 0 1 6 6" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
    </svg>
  );
}

// ───────────────────────── Form controls ─────────────────────────

export function Switch({
  checked,
  onChange,
  label,
  disabled,
  id,
}: {
  checked: boolean;
  onChange: (v: boolean) => void;
  label: string;
  disabled?: boolean;
  id?: string;
}) {
  return (
    <button
      id={id}
      role="switch"
      aria-checked={checked}
      aria-label={label}
      disabled={disabled}
      className={cx("switch", checked && "is-on")}
      onClick={() => onChange(!checked)}
    >
      <span className="switch__thumb" />
    </button>
  );
}

export function Segmented<T extends string>({
  value,
  options,
  onChange,
  label,
  size = "md",
}: {
  value: T;
  options: { value: T; label: ReactNode; hint?: string }[];
  onChange: (v: T) => void;
  label: string;
  size?: "sm" | "md";
}) {
  const ref = useRef<HTMLDivElement>(null);
  const onKey = (e: React.KeyboardEvent) => {
    if (e.key !== "ArrowRight" && e.key !== "ArrowLeft") return;
    e.preventDefault();
    const i = options.findIndex((o) => o.value === value);
    const next = options[(i + (e.key === "ArrowRight" ? 1 : options.length - 1)) % options.length];
    if (next) {
      onChange(next.value);
      requestAnimationFrame(() =>
        ref.current?.querySelector<HTMLButtonElement>(`[data-value="${CSS.escape(next.value)}"]`)?.focus(),
      );
    }
  };
  return (
    <div ref={ref} role="radiogroup" aria-label={label} className={cx("segmented", `segmented--${size}`)} onKeyDown={onKey}>
      {options.map((o) => (
        <button
          key={o.value}
          role="radio"
          data-value={o.value}
          aria-checked={o.value === value}
          tabIndex={o.value === value ? 0 : -1}
          title={o.hint}
          className={cx("segmented__opt", o.value === value && "is-selected")}
          onClick={() => onChange(o.value)}
        >
          {o.label}
        </button>
      ))}
    </div>
  );
}

export const TextInput = forwardRef<HTMLInputElement, InputHTMLAttributes<HTMLInputElement> & { icon?: ReactNode }>(
  function TextInput({ className, icon, ...rest }, ref) {
    return (
      <div className={cx("text-input", icon != null && "has-icon", className)}>
        {icon && <span className="text-input__icon">{icon}</span>}
        <input ref={ref} {...rest} />
      </div>
    );
  },
);

export const TextArea = forwardRef<HTMLTextAreaElement, TextareaHTMLAttributes<HTMLTextAreaElement>>(function TextArea(
  { className, ...rest },
  ref,
) {
  return <textarea ref={ref} className={cx("text-area", className)} {...rest} />;
});

export function Select({ className, children, ...rest }: SelectHTMLAttributes<HTMLSelectElement>) {
  return (
    <div className={cx("select", className)}>
      <select {...rest}>{children}</select>
      <svg className="select__chev" width="12" height="12" viewBox="0 0 12 12" aria-hidden="true">
        <path d="M3 4.5 6 7.5 9 4.5" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
    </div>
  );
}

/**
 * A range input that shows its value while dragging and calls onChange once, when it's let go (pointer up,
 * key up or blur), so a drag isn't one settings.set per step.
 */
export function Slider({
  value,
  min,
  max,
  step,
  onChange,
  label,
  format,
}: {
  value: number;
  min: number;
  max: number;
  step: number;
  onChange: (v: number) => void;
  label: string;
  format?: (v: number) => string;
}) {
  const [draft, setDraft] = useState<number | null>(null);
  const draftRef = useRef<number | null>(null);
  const shown = draft ?? value;
  const commit = () => {
    const v = draftRef.current;
    draftRef.current = null;
    setDraft(null);
    if (v != null && v !== value) onChange(v);
  };
  const pct = ((shown - min) / (max - min)) * 100;
  return (
    <div className="slider">
      <input
        type="range"
        aria-label={label}
        min={min}
        max={max}
        step={step}
        value={shown}
        style={{ ["--pct" as string]: `${pct}%` }}
        onChange={(e) => {
          draftRef.current = Number(e.target.value);
          setDraft(draftRef.current);
        }}
        onPointerUp={commit}
        onKeyUp={commit}
        onBlur={commit}
      />
      {format && <span className="slider__value mono num">{format(shown)}</span>}
    </div>
  );
}

export function Progress({ value, tone = "accent" }: { value: number | null; tone?: "accent" | "success" }) {
  return (
    <div
      className={cx("progress", value == null && "is-indeterminate", `progress--${tone}`)}
      role="progressbar"
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={value == null ? undefined : Math.round(value * 100)}
    >
      <div className="progress__bar" style={{ width: value == null ? undefined : `${Math.max(2, value * 100)}%` }} />
    </div>
  );
}

// ───────────────────────── Keycaps ─────────────────────────

const KEY_LABEL: Record<string, string> = {
  CommandOrControl: "Ctrl",
  CmdOrCtrl: "Ctrl",
  Control: "Ctrl",
  Super: "Win",
  Meta: "Win",
  Option: "Alt",
  Return: "Enter",
  Escape: "Esc",
  ArrowUp: "↑",
  ArrowDown: "↓",
  ArrowLeft: "←",
  ArrowRight: "→",
};

export function Kbd({ combo, className }: { combo: string; className?: string }) {
  const keys = combo.split("+").filter(Boolean);
  return (
    <span className={cx("kbd-combo", className)}>
      {keys.map((k, i) => (
        <kbd key={i} className="kbd">
          {KEY_LABEL[k] ?? k}
        </kbd>
      ))}
    </span>
  );
}

export function Skeleton({ lines = 3, className }: { lines?: number; className?: string }) {
  return (
    <div className={cx("skeleton", className)} aria-hidden="true">
      {Array.from({ length: lines }, (_, i) => (
        <div key={i} className="skeleton__line" style={{ width: `${[88, 64, 76, 52, 70][i % 5]}%` }} />
      ))}
    </div>
  );
}

export function Empty({
  art,
  title,
  body,
  action,
  className,
}: {
  art?: ReactNode;
  title: string;
  body?: ReactNode;
  action?: ReactNode;
  className?: string;
}) {
  return (
    <div className={cx("empty", className)}>
      {art && <div className="empty__art">{art}</div>}
      <h3 className="empty__title">{title}</h3>
      {body && <p className="empty__body">{body}</p>}
      {action && <div className="empty__action">{action}</div>}
    </div>
  );
}

export function Badge({ tone = "neutral", children }: { tone?: "neutral" | "accent" | "warm" | "success" | "danger"; children: ReactNode }) {
  return <span className={cx("badge", `badge--${tone}`)}>{children}</span>;
}

// ───────────────────────── Modal ─────────────────────────

/**
 * While `active`: focus the panel's [data-autofocus] (or first) control, keep Tab inside it, close on Esc
 * wherever focus is, and give focus back to what had it when it closes.
 */
export function useFocusTrap(panelRef: RefObject<HTMLElement | null>, active: boolean, onClose: () => void) {
  // A new onClose each render must not re-run the effect (that would move focus back and forth).
  const close = useRef(onClose);
  close.current = onClose;
  useEffect(() => {
    if (!active) return;
    const prev = document.activeElement as HTMLElement | null;
    const panel = panelRef.current;
    const first = panel?.querySelector<HTMLElement>("[data-autofocus]") ?? panel?.querySelector<HTMLElement>("button, input, [tabindex]");
    first?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        close.current();
      }
      if (e.key === "Tab" && panel) {
        const items = [...panel.querySelectorAll<HTMLElement>("button:not(:disabled), input, select, textarea, [tabindex='0']")];
        if (!items.length) return;
        const firstEl = items[0]!;
        const lastEl = items[items.length - 1]!;
        if (!panel.contains(document.activeElement)) {
          e.preventDefault();
          firstEl.focus();
        } else if (e.shiftKey && document.activeElement === firstEl) {
          e.preventDefault();
          lastEl.focus();
        } else if (!e.shiftKey && document.activeElement === lastEl) {
          e.preventDefault();
          firstEl.focus();
        }
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => {
      window.removeEventListener("keydown", onKey, true);
      // Unless something else took focus meanwhile (a view the palette opened focuses its own input).
      const now = document.activeElement;
      if (!now || now === document.body || panel?.contains(now)) prev?.focus?.();
    };
  }, [active, panelRef]);
}

export function Modal({
  open,
  onClose,
  title,
  children,
  footer,
  width = 440,
}: {
  open: boolean;
  onClose: () => void;
  title: string;
  children: ReactNode;
  footer?: ReactNode;
  width?: number;
}) {
  const panelRef = useRef<HTMLDivElement>(null);
  const titleId = useId();
  useFocusTrap(panelRef, open, onClose);
  if (!open) return null;
  return createPortal(
    <div className="modal-scrim" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div ref={panelRef} className="modal" role="dialog" aria-modal="true" aria-labelledby={titleId} style={{ width }}>
        <header className="modal__head">
          <h2 id={titleId}>{title}</h2>
          <IconButton label="Close" icon={<X size={16} />} size="sm" onClick={onClose} />
        </header>
        <div className="modal__body">{children}</div>
        {footer && <footer className="modal__foot">{footer}</footer>}
      </div>
    </div>,
    document.body,
  );
}

// ───────────────────────── Folded text ─────────────────────────

/**
 * Long help text, folded. `children` (one sentence that carries the essence, and any risk) always shows; `more` is
 * the rest, shown after a small "More" button (aria-expanded; "Less" once open). Inline text continues the sentence;
 * `block` puts it on its own lines (a list of steps). Settings opens the folds in a row its search jumps to.
 */
export function MoreText({ children, more, block }: { children: ReactNode; more: ReactNode; block?: boolean }) {
  const [open, setOpen] = useState(false);
  const id = useId();
  const toggle = (
    <button type="button" className="more-text__toggle" aria-expanded={open} aria-controls={id} onClick={() => setOpen((v) => !v)}>
      {open ? "Less" : "More"}
      <ChevronDown size={12} strokeWidth={2} aria-hidden="true" />
    </button>
  );
  if (block)
    return (
      <>
        {children}
        {" "}
        {toggle}
        <div id={id} className="more-text__block" hidden={!open}>
          {more}
        </div>
      </>
    );
  return (
    <>
      {children}
      <span id={id} hidden={!open}>
        {" "}
        {more}
      </span>
      {/* A no-break space: the button never sits alone on a line, it takes the last word with it. */}
      {" "}
      {toggle}
    </>
  );
}

// ───────────────────────── Menu ─────────────────────────

export interface MenuItem {
  id: string;
  label: string;
  icon?: ReactNode;
  danger?: boolean;
  onSelect: () => void;
}

/**
 * A "…" button with a small menu of actions, floating above everything (so a scrolling list can't clip it).
 * Enter, Space or ArrowDown opens it on the first item (ArrowUp on the last); arrows, Home and End move; Esc or Tab
 * closes it and gives focus back to the button; a click elsewhere, a scroll or a resize closes it.
 */
export function MenuButton({ label, items, icon, className, onOpenChange }: { label: string; items: MenuItem[]; icon?: ReactNode; className?: string; onOpenChange?: (open: boolean) => void }) {
  const [open, setOpen] = useState(false);
  const [place, setPlace] = useState<{ right: number; top?: number; bottom?: number } | null>(null);
  const btnRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const start = useRef(0);
  const menuId = useId();
  const changed = useRef(onOpenChange);
  changed.current = onOpenChange;

  const setBoth = (v: boolean) => {
    setOpen(v);
    changed.current?.(v);
  };
  const close = (refocus: boolean) => {
    setBoth(false);
    if (refocus) btnRef.current?.focus();
  };
  const show = (at: number) => {
    const r = btnRef.current?.getBoundingClientRect();
    if (!r) return;
    start.current = at;
    setPlace({ right: Math.max(8, window.innerWidth - r.right), top: r.bottom + 4 });
    setBoth(true);
  };

  // Below the button, or above it when the window has no room underneath; then focus the first (or last) item.
  useLayoutEffect(() => {
    if (!open) return;
    const menu = menuRef.current;
    const r = btnRef.current?.getBoundingClientRect();
    if (!menu || !r) return;
    if (r.bottom + 4 + menu.offsetHeight > window.innerHeight - 8) setPlace({ right: Math.max(8, window.innerWidth - r.right), bottom: window.innerHeight - r.top + 4 });
    const all = menu.querySelectorAll<HTMLElement>('[role="menuitem"]');
    all[start.current < 0 ? all.length - 1 : 0]?.focus();
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const outside = (e: Event) => {
      const t = e.target as Node | null;
      if (t && (menuRef.current?.contains(t) || btnRef.current?.contains(t))) return;
      setBoth(false);
    };
    const away = () => setBoth(false);
    document.addEventListener("pointerdown", outside, true);
    window.addEventListener("scroll", away, true);
    window.addEventListener("resize", away);
    window.addEventListener("blur", away);
    return () => {
      document.removeEventListener("pointerdown", outside, true);
      window.removeEventListener("scroll", away, true);
      window.removeEventListener("resize", away);
      window.removeEventListener("blur", away);
    };
  }, [open]);

  const onMenuKey = (e: ReactKeyboardEvent) => {
    // A portal's key events still bubble through the React tree: keep them from the list the button sits in.
    e.stopPropagation();
    const all = [...(menuRef.current?.querySelectorAll<HTMLElement>('[role="menuitem"]') ?? [])];
    const i = all.indexOf(document.activeElement as HTMLElement);
    const go = (n: number) => {
      e.preventDefault();
      all[(n + all.length) % all.length]?.focus();
    };
    if (e.key === "ArrowDown") go(i + 1);
    else if (e.key === "ArrowUp") go(i - 1);
    else if (e.key === "Home") go(0);
    else if (e.key === "End") go(all.length - 1);
    else if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      close(true);
    } else if (e.key === "Tab") close(true);
  };

  const pick = (item: MenuItem) => {
    setBoth(false);
    item.onSelect();
    // Back to the button, unless the action put focus somewhere (a rename box) or removed the row.
    requestAnimationFrame(() => {
      const a = document.activeElement;
      if (btnRef.current?.isConnected && (!a || a === document.body)) btnRef.current.focus();
    });
  };

  return (
    <>
      <IconButton
        ref={btnRef}
        size="sm"
        label={label}
        icon={icon ?? <MoreHorizontal size={15} />}
        className={cx("menu-btn", className)}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        onClick={() => (open ? close(false) : show(0))}
        onKeyDown={(e) => {
          if (!open && (e.key === "ArrowDown" || e.key === "ArrowUp")) {
            e.preventDefault();
            e.stopPropagation();
            show(e.key === "ArrowUp" ? -1 : 0);
          }
        }}
      />
      {open &&
        place &&
        createPortal(
          <div ref={menuRef} id={menuId} role="menu" aria-label={label} className="menu" style={place} onKeyDown={onMenuKey}>
            {items.map((it) => (
              <button key={it.id} type="button" role="menuitem" tabIndex={-1} className={cx("menu__item", it.danger && "is-danger")} onClick={() => pick(it)}>
                {it.icon && <span className="menu__icon">{it.icon}</span>}
                <span>{it.label}</span>
              </button>
            ))}
          </div>,
          document.body,
        )}
    </>
  );
}
