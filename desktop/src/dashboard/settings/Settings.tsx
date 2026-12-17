import { Fragment, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { ArrowRight, Check, ListChecks, Search, X } from "lucide-react";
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
import { ChromeSection, openJarvisChrome } from "./Chrome";
import { BrowserSection, openJarvisBrowser } from "./Browser";
import { PasswordsSection } from "./Passwords";
import { MailSection } from "./Mail";
import { MoneySection } from "./Money";
import { MyFilesSection, StudySection } from "./Files";
import { useMainPc } from "../Satellite";
import { SETTINGS_SECTIONS, searchSettings, type SettingsSectionMeta } from "./catalog";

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
  const [found, setFound] = useState<string | null>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);

  useEffect(() => refreshChecklist(), []);
  // Jumping to a section (command palette, links, search) while Settings is already open, even the same one again.
  useEffect(() => {
    if (!request) return;
    if (PAGES[request.section] || request.section === "setup") setSection(request.section);
    setFound(request.setting ?? null);
    bodyRef.current?.scrollTo({ top: 0 });
  }, [request?.n]);
  useEffect(() => {
    try {
      sessionStorage.setItem("jarvis.settings.section", section);
    } catch {
      /* ignore */
    }
  }, [section]);
  // A setting asked for by name: scroll its row into view and mark it for a moment.
  useEffect(() => {
    if (!found || !settings) return;
    let tries = 0;
    let t: ReturnType<typeof setTimeout>;
    const look = () => {
      const want = found.toLowerCase();
      const label = [...(bodyRef.current?.querySelectorAll<HTMLElement>(".row__label, .group__title") ?? [])].find((el) => el.textContent?.trim().toLowerCase().startsWith(want));
      const row = label?.closest<HTMLElement>(".row, .group");
      if (row) {
        // Its folded help opens too: someone looking for this setting by name may want the whole of it.
        const head = row.classList.contains("group") ? row.querySelector(".group__head") : row;
        head?.querySelectorAll<HTMLButtonElement>('.more-text__toggle[aria-expanded="false"]').forEach((b) => b.click());
        row.scrollIntoView({ block: "center" });
        row.classList.add("is-found");
        t = setTimeout(() => row.classList.remove("is-found"), 1800);
        row.querySelector<HTMLElement>(":is(input, select, button, textarea):not(.more-text__toggle)")?.focus({ preventScroll: true });
        setFound(null);
      } else if (++tries < 12) t = setTimeout(look, 150);
      else setFound(null);
    };
    t = setTimeout(look, 60);
    return () => clearTimeout(t);
  }, [found, section, settings]);
  // Ctrl+F (or /) in Settings goes to its search box.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const typing = (e.target as HTMLElement)?.closest?.("input, textarea, select, [contenteditable]");
      if ((e.ctrlKey && !e.shiftKey && !e.altKey && e.key.toLowerCase() === "f") || (e.key === "/" && !typing)) {
        e.preventDefault();
        searchRef.current?.focus();
        searchRef.current?.select();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const current = section === "setup" && (showSetup || checklist.items) ? SETUP : (SECTIONS.find((s) => s.id === section) ?? SECTIONS[0]!);
  const main = useMainPc();
  const locked = !!main && settings?.trustPcs === false;
  const hits = useMemo(() => searchSettings(query), [query]);
  const open = (id: string, setting?: string) => {
    if (id === "devices") return go("devices");
    go("settings", id, setting);
  };

  let lastGroup = "";
  return (
    <div className="settings">
      <nav className="settings__nav" aria-label="Settings sections">
        <h1 className="view-title">Settings</h1>
        <div className="settings__search">
          <Search size={14} />
          <input
            ref={searchRef}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Escape" && query) {
                e.preventDefault();
                e.stopPropagation();
                setQuery("");
              } else if (e.key === "Enter" && hits[0]) {
                e.preventDefault();
                open(hits[0].section.id, hits[0].setting);
                setQuery("");
              } else if (e.key === "ArrowDown") {
                e.preventDefault();
                document.querySelector<HTMLElement>(".settings__nav .settings__nav-item")?.focus();
              }
            }}
            placeholder="Search settings"
            aria-label="Search settings"
            spellCheck={false}
          />
          {query && (
            <button className="settings__search-clear" aria-label="Clear search" onClick={() => setQuery("")}>
              <X size={13} />
            </button>
          )}
        </div>
        {query.trim() ? (
          <ul role="list" className="settings__results">
            {hits.map((h) => {
              const Icon = h.section.icon;
              return (
                <li key={`${h.section.id}:${h.setting ?? ""}`}>
                  <button
                    className="settings__nav-item settings__nav-item--hit"
                    onClick={() => {
                      open(h.section.id, h.setting);
                      setQuery("");
                    }}
                  >
                    <Icon size={15} strokeWidth={1.7} />
                    <span className="settings__hit">
                      <span>{h.setting ?? h.section.label}</span>
                      {h.setting && <span className="settings__hit-where">{h.section.label}</span>}
                    </span>
                  </button>
                </li>
              );
            })}
            {!hits.length && <li className="settings__none">No setting matches “{query.trim()}”. Try other words, or look in the Guide.</li>}
          </ul>
        ) : (
          <ul role="list">
            {showSetup && (
              <li>
                <NavItem s={SETUP} active={current.id === "setup"} onClick={() => setSection("setup")} count={todo.length} />
              </li>
            )}
            {SECTIONS.map((s) => {
              const head = s.group !== lastGroup ? s.group : null;
              lastGroup = s.group;
              return (
                <Fragment key={s.id}>
                  {head && (
                    <li className="settings__group" aria-hidden="true">
                      {head}
                    </li>
                  )}
                  <li>
                    <NavItem s={s} active={s.id === current.id} onClick={() => setSection(s.id)} />
                  </li>
                </Fragment>
              );
            })}
          </ul>
        )}
      </nav>
      <div className="settings__body" key={current.id} ref={bodyRef}>
        <div className="settings__inner">
          {current.id === "audio" || current.id === "voice" ? (
            <div className="settings__title audio-title">
              <h2>{current.label}</h2>
              <button className="audio-link" onClick={() => setSection(current.id === "audio" ? "voice" : "audio")}>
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

function NavItem({ s, active, onClick, count }: { s: SettingsSectionMeta; active: boolean; onClick: () => void; count?: number }) {
  const Icon = s.icon;
  return (
    <button className={cx("settings__nav-item", active && "is-active")} aria-current={active ? "page" : undefined} onClick={onClick}>
      <Icon size={15} strokeWidth={1.7} />
      <span>{s.label}</span>
      {count != null && <span className="settings__count num">{count}</span>}
    </button>
  );
}

/**
 * "Finish setting up": what's needed first (a brain), then the optional extras, each with a link to where it's done
 * and Skip for the ones not wanted. Needed rows can't be skipped.
 */
function SetupChecklist({ onOpen }: { onOpen: (section: string) => void }) {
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
          <Button size="sm" variant={i.needed ? "primary" : "secondary"} onClick={() => onOpen(i.section)}>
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
