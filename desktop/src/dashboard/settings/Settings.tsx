import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";
import { ArrowRight, Check, ChevronRight, ListChecks, Search, X } from "lucide-react";
import { Button, MoreText, Skeleton, cx } from "@/components/ui";
import { useJarvis } from "@/lib/store";
import { neededItems, refreshChecklist, remaining, skipItem, useChecklist, useNeeded, type ChecklistRow } from "@/lib/setupChecklist";
import { useNav } from "../Dashboard";
import { AutonomySection, LocationSection, PersonaSection, SystemSection, VoiceSection } from "./sections";
import { ModelsSection } from "./Models";
import { AppearanceSection } from "./Appearance";
import { AudioSection, ShortcutsSection } from "./Input";
import { BackupsSection, CalendarSettingsSection, LightsSection, NoticesSection, NotificationsSection } from "./More";
import { CallsSection } from "./Calls";
import { openJarvisChrome, openJarvisBrowser } from "@/lib/openers";
import { ChromeSection } from "./Chrome";
import { BrowserSection } from "./Browser";
import { PasswordsSection } from "./Passwords";
import { MailSection } from "./Mail";
import { MoneySection } from "./Money";
import { MyFilesSection, StudySection } from "./Files";
import { useMainPc } from "../Satellite";
import { SETTINGS_SECTIONS, searchSettings, type SettingsSectionMeta } from "./catalog";
import "@/styles/reading.css";

/** Each section's page. Names, groups and search words live in catalog.ts (shared with Ctrl+K). */
const PAGES: Record<string, () => ReactNode> = {
  persona: () => <PersonaSection />,
  appearance: () => <AppearanceSection />,
  voice: () => <VoiceSection />,
  notifications: () => <NotificationsSection />,
  notices: () => <NoticesSection />,
  calendar: () => <CalendarSettingsSection />,
  mail: () => <MailSection />,
  browser: () => <BrowserSection />,
  chrome: () => <ChromeSection />,
  passwords: () => <PasswordsSection />,
  files: () => <MyFilesSection />,
  study: () => <StudySection />,
  lights: () => <LightsSection />,
  calls: () => <CallsSection />,
  money: () => <MoneySection />,
  models: () => <ModelsSection />,
  autonomy: () => <AutonomySection />,
  shortcuts: () => <ShortcutsSection />,
  audio: () => <AudioSection />,
  location: () => <LocationSection />,
  system: () => <SystemSection />,
  backups: () => <BackupsSection />,
};

/** The "Finish setting up" checklist (not one of the catalog's sections: it goes away once everything is done). */
const SETUP: SettingsSectionMeta = { id: "setup", label: "Finish setting up", group: "You", icon: ListChecks, keywords: "" };
const SECTIONS = SETTINGS_SECTIONS.filter((s) => PAGES[s.id]);

export function SettingsView() {
  const settings = useJarvis((s) => s.settings);
  const initial = useNav((s) => s.settingsSection);
  const request = useNav((s) => s.settingsRequest);
  const go = useNav((s) => s.go);
  const checklist = useChecklist();
  const needed = useNeeded().filter((i) => !i.done);
  const todo = [...needed, ...remaining(checklist).filter((i) => !(needed.length && i.id === "claude"))];
  const showSetup = todo.length > 0;
  const [section, setSection] = useState(() => {
    if (initial && (PAGES[initial] || initial === "setup")) return initial;
    try {
      const saved = sessionStorage.getItem("jarvis.settings.section");
      if (saved) return saved;
    } catch {
      /* ignore */
    }
    // Opened fresh: the checklist first while there's something left on it.
    const j = useJarvis.getState();
    const c = useChecklist.getState();
    const need = neededItems(c.items, j.setup, j.settings?.provider, j.satellite?.mode === "satellite").some((i) => !i.done);
    return need || remaining(c).length ? "setup" : "persona";
  });
  const [query, setQuery] = useState("");
  const bodyRef = useRef<HTMLDivElement>(null);
  const ready = !!settings;

  useEffect(() => refreshChecklist(), []);
  // A request can be repeated, including for a control on the page that's already open.
  useEffect(() => {
    if (!request || request.section !== initial) return;
    if (PAGES[request.section] || request.section === "setup") setSection(request.section);
    setQuery("");
    bodyRef.current?.scrollTo({ top: 0 });
  }, [request, initial]);
  useEffect(() => {
    try {
      sessionStorage.setItem("jarvis.settings.section", section);
    } catch {
      /* ignore */
    }
  }, [section]);
  // Search, palette and Guide links can all address an individual control, even inside a closed disclosure.
  useEffect(() => {
    if (!ready || !request?.setting || request.section !== initial || request.section !== section) return;
    const want = request.setting.toLowerCase();
    let tries = 0;
    let timer: ReturnType<typeof setTimeout>;
    let found: HTMLElement | null = null;
    const look = () => {
      const labels = bodyRef.current?.querySelectorAll<HTMLElement>(".row__label, .group__title, details > summary") ?? [];
      const label = [...labels].find((el) => el.textContent?.trim().toLowerCase().startsWith(want));
      const row = label?.closest<HTMLElement>(".row, .group, summary");
      if (row) {
        found = row;
        for (let fold = row.closest("details"); fold; fold = fold.parentElement?.closest("details") ?? null) fold.open = true;
        const head = row.classList.contains("group") ? row.querySelector(".group__head") : row;
        head?.querySelectorAll<HTMLButtonElement>('.more-text__toggle[aria-expanded="false"]').forEach((b) => b.click());
        row.scrollIntoView({ block: "center" });
        row.classList.add("is-found");
        timer = setTimeout(() => row.classList.remove("is-found"), 1800);
        // Avoid selecting a secondary action, such as removing a saved key.
        const control = row.matches("summary") ? row : row.querySelector<HTMLElement>(":is(input, select, button, textarea):not(.more-text__toggle, [data-skip-jump], :disabled)");
        if (!control) row.tabIndex = -1;
        (control ?? row).focus({ preventScroll: true });
      } else if (++tries < 12) timer = setTimeout(look, 150);
    };
    timer = setTimeout(look, 60);
    return () => {
      clearTimeout(timer);
      found?.classList.remove("is-found");
    };
  }, [ready, request, initial, section]);

  const current = section === "setup" && (showSetup || checklist.items) ? SETUP : (SECTIONS.find((s) => s.id === section) ?? SECTIONS[0]!);
  const main = useMainPc();
  const locked = !!main && settings?.trustPcs === false;
  const hits = useMemo(() => {
    const matches = searchSettings(query);
    const q = query.trim().toLowerCase();
    if (showSetup && q && (SETUP.label.toLowerCase().includes(q) || q === "setup" || q === "set up")) {
      matches.unshift({ section: SETUP, score: 0 });
    }
    return matches;
  }, [query, showSetup]);
  const open = (id: string, setting?: string) => {
    if (id === "devices") return go("devices");
    go("settings", id, setting);
  };

  return (
    <div className="settings reading">
      <ReadingNav
        title="Settings"
        items={SECTIONS}
        current={current.id}
        jump={request?.n}
        select={open}
        query={query}
        setQuery={setQuery}
        onEnter={() => hits[0] && open(hits[0].section.id, hits[0].setting)}
        before={showSetup && (
          <button
            className={cx("settings__nav-item reading__setup", current.id === "setup" && "is-active")}
            aria-current={current.id === "setup" ? "page" : undefined}
            onClick={() => open("setup")}
          >
            <ListChecks size={16} />
            <span>{SETUP.label}</span>
            <span className="settings__count num">{todo.length}</span>
          </button>
        )}
      >
        <ul role="list" className="settings__results">
          {hits.map((h) => (
            <li key={`${h.section.id}:${h.setting ?? ""}`}>
              <button className="settings__nav-item settings__nav-item--hit" onClick={() => open(h.section.id, h.setting)}>
                <span className="settings__hit">
                  <span>{h.setting ?? h.section.label}</span>
                  <span className="settings__hit-where">{h.setting ? h.section.label : h.section.group}</span>
                </span>
              </button>
            </li>
          ))}
          {!hits.length && <li className="settings__none" role="status">No setting matches “{query.trim()}”. Try other words, or look in the Guide.</li>}
        </ul>
      </ReadingNav>
      <div className="settings__body" key={current.id} ref={bodyRef}>
        <div className="settings__inner">
          {current.id === "audio" || current.id === "voice" ? (
            <div className="settings__title audio-title">
              <h2>{current.label}</h2>
              <button className="audio-link" onClick={() => open(current.id === "audio" ? "voice" : "audio")}>
                {current.id === "audio" ? "Voice settings" : "Microphone & speakers"} <ArrowRight size={14} />
              </button>
            </div>
          ) : <h2 className="settings__title">{current.label}</h2>}
          {main && !current.here && current.id !== "setup" && (
            <p className={cx("settings__where", locked && "is-locked")}>
              {locked
                ? `${main} doesn't let this PC change its settings. Change them there, or turn on “Let my other PCs change settings” in its Settings → Autonomy.`
                : current.id === "voice" || current.id === "system"
                  ? `Some of these are this PC's own; the rest are ${main}'s and change there.`
                  : `Kept on ${main}. Changes made here apply there.`}
            </p>
          )}
          {current.id === "setup" ? (
            <SetupChecklist onOpen={open} />
          ) : settings ? (
            PAGES[current.id]!()
          ) : (
            <div className="settings__loading">
              <Skeleton lines={2} />
              <Skeleton lines={3} />
              <Skeleton lines={2} />
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

type ReadingItem = {
  id: string;
  group: string;
  label: string;
  icon?: SettingsSectionMeta["icon"];
  summary?: string;
};

/** Settings and Guide use the same searchable index. Keep the search box still as the list scrolls. */
export function ReadingNav({ title, items, current, jump, select, query, setQuery, onEnter, before, children }: {
  title: "Settings" | "Guide";
  items: ReadingItem[];
  current: string;
  jump?: number;
  select: (id: string) => void;
  query: string;
  setQuery: (q: string) => void;
  onEnter: () => void;
  before?: ReactNode;
  children: ReactNode;
}) {
  const id = useId();
  const search = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const placeholder = title === "Guide" ? "Search the guide" : "Search settings";
  const searching = !!query.trim();
  const groups = [...new Set(items.map((s) => s.group))];
  const active = items.find((s) => s.id === current)?.group;
  const [expanded, expand] = useState(active);
  useEffect(() => {
    expand(active);
    list.current?.scrollTo({ top: 0 });
  }, [active, current, jump, searching]);
  useEffect(() => {
    if (!searching && expanded === active) list.current?.querySelector('[aria-current="page"]')?.scrollIntoView({ block: "nearest" });
  }, [active, current, jump, searching, expanded]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing || e.altKey || e.metaKey || document.querySelector('[role="dialog"][aria-modal="true"]')) return;
      const typing = (e.target as HTMLElement)?.closest?.("input, textarea, select, [contenteditable]");
      if ((e.ctrlKey && !e.shiftKey && e.key.toLowerCase() === "f") || (!e.ctrlKey && e.key === "/" && !typing)) {
        e.preventDefault();
        search.current?.focus();
        search.current?.select();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);
  const clear = () => {
    setQuery("");
    search.current?.focus();
  };
  return (
    <nav
      className="settings__nav"
      aria-label={title === "Guide" ? "Guide chapters" : "Settings sections"}
      onKeyDown={(e) => {
        if (e.nativeEvent.isComposing) return;
        if (e.key === "Escape" && query) {
          e.preventDefault();
          e.stopPropagation();
          clear();
        } else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
          e.preventDefault();
          const buttons = [...(list.current?.querySelectorAll("button") ?? [])].filter((button) => !button.closest("[hidden]"));
          const n = buttons.indexOf(e.target as HTMLButtonElement) + (e.key === "ArrowDown" ? 1 : -1);
          if (n < 0) search.current?.focus();
          else buttons[n]?.focus();
        }
      }}
    >
      <h1 className="view-title">{title}</h1>
      <div className="settings__search">
        <Search size={15} strokeWidth={1.8} />
        <input
          ref={search}
          type="search"
          placeholder={placeholder}
          aria-label={placeholder}
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          spellCheck={false}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.nativeEvent.isComposing && searching) {
              e.preventDefault();
              onEnter();
            }
          }}
        />
        {query && (
          <button className="settings__search-clear" aria-label="Clear search" onClick={clear}>
            <X size={14} />
          </button>
        )}
      </div>
      <div className="reading__list" ref={list}>
        {searching ? children : (
          <>
            {before}
            {groups.map((group, i) => (
              <section className="reading__group" key={group}>
                <button
                  className="reading__toggle"
                  aria-expanded={expanded === group}
                  aria-controls={`${id}-${i}`}
                  onClick={() => expand(expanded === group ? undefined : group)}
                >
                  {group}
                  <ChevronRight size={16} aria-hidden="true" />
                </button>
                <ul role="list" id={`${id}-${i}`} hidden={expanded !== group}>
                  {items.filter((item) => item.group === group).map(({ id, label, icon: Icon, summary }) => (
                    <li key={id}>
                      <button
                        className={cx("settings__nav-item", current === id && "is-active")}
                        aria-current={current === id ? "page" : undefined}
                        title={summary}
                        onClick={() => select(id)}
                      >
                        {Icon && <Icon size={16} strokeWidth={1.7} />}
                        <span>{label}</span>
                      </button>
                    </li>
                  ))}
                </ul>
              </section>
            ))}
          </>
        )}
      </div>
    </nav>
  );
}

/**
 * "Finish setting up": what's needed first (a brain), then the optional extras, each with a link to where it's done
 * and Skip for the ones not wanted. Needed rows can't be skipped.
 */
function SetupChecklist({ onOpen }: { onOpen: (section: string, setting?: string) => void }) {
  const { items, skipped } = useChecklist();
  const needed = useNeeded();
  const [opening, setOpening] = useState(false);
  if (!items) return <Skeleton lines={4} />;
  const needTodo = needed.filter((i) => !i.done);
  // While no brain is signed in, "Sign in to Claude" is already said by the needed row.
  const todo = items.filter((i) => !i.done && !skipped.includes(i.id) && !(needTodo.length && i.id === "claude"));
  const rest: ChecklistRow[] = [...needed.filter((i) => i.done), ...items.filter((i) => i.done || skipped.includes(i.id))];
  const where = (section: string) => (section === "devices" ? "Devices" : SETTINGS_SECTIONS.find((s) => s.id === section)?.label ?? section);
  const row = (i: ChecklistRow) => (
    <Row
      key={i.id}
      label={i.label}
      hint={
        <>
          {i.detail} <span className="quiet">In {where(i.section)}.</span>
        </>
      }
    >
      <div className="setup-item__actions">
        {!i.needed && (
          <Button size="sm" variant="ghost" onClick={() => skipItem(i.id)}>
            Skip
          </Button>
        )}
        {i.id === "browser" ? (
          <Button
            size="sm"
            loading={opening}
            onClick={() => {
              setOpening(true);
              void (i.section === "browser" ? openJarvisBrowser() : openJarvisChrome()).finally(() => setOpening(false));
            }}
          >
            {i.section === "browser" ? "Open the browser" : "Open Chrome"}
          </Button>
        ) : (
          <Button size="sm" variant={i.needed ? "primary" : "secondary"} onClick={() => onOpen(i.section, i.id === "voice" ? "Text-to-Speech API key" : undefined)}>
            Set up
          </Button>
        )}
      </div>
    </Row>
  );
  return (
    <>
      {needTodo.length > 0 && (
        <Group title="Needed" description="Argus can't answer until this is done.">
          {needTodo.map(row)}
        </Group>
      )}
      <Group
        title="Optional extras"
        description={todo.length ? "Argus works without these. Each takes a minute or two; skip the ones you don't want." : "Everything here is set up or skipped."}
      >
        {todo.map(row)}
      </Group>
      {rest.length > 0 && (
        <Group title="Done or skipped">
          {rest.map((i) => (
            <Row key={i.id} label={<span className={cx("setup-item__done", i.done && "is-done")}>{i.done ? <Check size={14} /> : null}{i.label}</span>}>
              {!i.done && (
                <Button size="sm" variant="ghost" onClick={() => skipItem(i.id, false)}>
                  Put back
                </Button>
              )}
            </Row>
          ))}
        </Group>
      )}
    </>
  );
}

/**
 * A section of a Settings page. `description` is its intro: one sentence that carries the essence (and any risk);
 * anything longer goes in `more`, folded behind a "More" button (`moreBlock` for a list of steps).
 */
export function Group({ title, description, more, moreBlock, children }: { title?: string; description?: ReactNode; more?: ReactNode; moreBlock?: boolean; children: ReactNode }) {
  return (
    <section className="group">
      {(title || description) && (
        <header className="group__head">
          {title && <h3 className="group__title">{title}</h3>}
          {description && (
            <div className="group__desc">
              {more ? (
                <MoreText more={more} block={moreBlock}>
                  {description}
                </MoreText>
              ) : (
                description
              )}
            </div>
          )}
        </header>
      )}
      <div className="group__body">{children}</div>
    </section>
  );
}

/** One setting: label and a one-sentence `hint` left, the control right. Longer help goes in `more`, folded. */
export function Row({ label, hint, more, children, htmlFor }: { label: ReactNode; hint?: ReactNode; more?: ReactNode; children: ReactNode; htmlFor?: string }) {
  return (
    <div className="row">
      <div className="row__text">
        <label className="row__label" htmlFor={htmlFor}>
          {label}
        </label>
        {hint && <div className="row__hint">{more ? <MoreText more={more}>{hint}</MoreText> : hint}</div>}
      </div>
      <div className="row__control">{children}</div>
    </div>
  );
}
