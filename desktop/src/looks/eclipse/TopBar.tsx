/**
 * Eclipse's bar: the pages as a line of words along the top right, a light under the one that's open, then a few small
 * icons. The bar itself takes no clicks, so the space around the words still drags the window (the title bar's strip).
 */
import { useEffect, useRef, useState } from "react";
import { BookOpen, Cpu, Keyboard, Search } from "lucide-react";
import { useBrowser } from "@/browser/state";
import { cx } from "@/components/ui";
import { ModelLoad, hasLocalModel, loadLine, useLlmStatus } from "@/components/ModelLoad";
import { openShortcuts } from "@/components/Shortcuts";
import { NAV, preloadView, type ViewId } from "@/dashboard/Dashboard";
import { openJarvisBrowser } from "@/lib/openers";
import { useBrowsesElsewhere } from "@/lib/appBrowser";
import { useJarvis } from "@/lib/store";
import { describe } from "@/orb/Orb";

export function TopBar({ view, go }: { view: ViewId; go: (v: ViewId) => void }) {
  const name = useJarvis((s) => s.settings?.persona.name || "Argus");
  const state = useJarvis((s) => (s.conn === "connected" ? s.voiceState : "disconnected"));
  const noBrowser = !!useBrowsesElsewhere();
  const working = useBrowser().agent.active && !noBrowser;
  const pages: { id: ViewId; label: string; title: string }[] = NAV.map((n, i) => ({ id: n.id, label: n.label, title: `${n.label} (Ctrl+${i + 1})` }));
  if (!noBrowser) pages.splice(2, 0, { id: "browser", label: "Browser", title: working ? `Browser · ${name} is working` : "Browser" });
  const here = (id: ViewId) => (view === id ? "page" : undefined);
  return (
    <div className="topbar">
      {/* Home says this under the disc. */}
      {view !== "home" && state !== "idle" && <p className={cx("topbar__state", state === "disconnected" && "is-off")}>{describe(state)}</p>}
      <nav className="topbar__pages" aria-label="Sections">
        {pages.map(({ id, label, title }) => {
          const busy = id === "browser" && working;
          return (
            <button key={id} onPointerEnter={() => preloadView(id)} onFocus={() => preloadView(id)} aria-current={here(id)} aria-label={busy ? title : undefined} title={title} onClick={() => (id === "browser" ? void openJarvisBrowser() : go(id))}>
              {label}
              {busy && <i className="topbar__dot" />}
            </button>
          );
        })}
      </nav>
      <div className="topbar__tools">
        <button aria-label="Search and commands" title="Search and commands (Ctrl+K)" onClick={() => window.dispatchEvent(new Event("jarvis:palette"))}>
          <Search size={16} strokeWidth={1.8} />
        </button>
        <LocalModel />
        <button aria-label="Guide" aria-current={here("guide")} title="Guide (F1)" onClick={() => go("guide")}>
          <BookOpen size={16} strokeWidth={1.8} />
        </button>
        <button aria-label="Keyboard shortcuts" title="Keyboard shortcuts (?)" onClick={openShortcuts}>
          <Keyboard size={16} strokeWidth={1.8} />
        </button>
      </div>
      <i className="topbar__mark" />
    </div>
  );
}

/** Show the local model in memory and let the user unload it. */
function LocalModel() {
  const [status] = useLlmStatus();
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!open) return;
    const away = (e: Event) => !ref.current?.contains(e.target as Node) && setOpen(false);
    const blur = () => setOpen(false);
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      // Escape should not clear a Home draft or cancel the current chat.
      e.preventDefault();
      e.stopPropagation();
      setOpen(false);
      button.current?.focus();
    };
    window.addEventListener("blur", blur); // a click in the Browser's page
    window.addEventListener("pointerdown", away, true);
    window.addEventListener("focusin", away, true);
    window.addEventListener("keydown", onKey, true);
    return () => {
      window.removeEventListener("blur", blur);
      window.removeEventListener("pointerdown", away, true);
      window.removeEventListener("focusin", away, true);
      window.removeEventListener("keydown", onKey, true);
    };
  }, [open]);
  if (!hasLocalModel(status)) return null;
  const line = loadLine(status);
  return (
    <div className="topbar__model" ref={ref}>
      <button ref={button} aria-label="Local model" aria-expanded={open} title={`Local model · ${line.text}`} onClick={() => setOpen(!open)}>
        <Cpu size={16} strokeWidth={1.8} />
        {line.loaded && <i className="topbar__dot" />}
      </button>
      {open && <ModelLoad className="topbar__model-card" />}
    </div>
  );
}
