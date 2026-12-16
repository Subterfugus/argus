import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import ReactMarkdown, { defaultUrlTransform, type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import { Search, X } from "lucide-react";
import type { GuideChapter } from "@jarvis/protocol";
import { cx } from "@/components/ui";
import { native } from "@/lib/native";
import { useJarvis } from "@/lib/store";
import { searchGuide, slug, useGuide } from "@/lib/guide";
import { SETTINGS_SECTIONS } from "./settings/catalog";
import { useNav } from "./Dashboard";

/**
 * The guide: every chapter of docs/guide, as core serves it. The list on the left (with a search that looks inside the
 * chapters), one chapter on the right in the reading serif. Links inside a chapter open another chapter (`guide:`) or
 * the Settings page they name (`settings:`).
 */

const text = (node: ReactNode): string => (typeof node === "string" || typeof node === "number" ? String(node) : Array.isArray(node) ? node.map(text).join("") : node && typeof node === "object" && "props" in node ? text((node as { props: { children?: ReactNode } }).props.children) : "");

const urlTransform = (url: string) => (/^(guide|settings):/.test(url) ? url : defaultUrlTransform(url));

function useComponents(openChapter: (id: string, heading?: string) => void): Components {
  const go = useNav((s) => s.go);
  return useMemo<Components>(
    () => ({
      a: ({ href, children }) => {
        const h = href ?? "";
        // A Settings link that names a page this build doesn't have reads as plain words, not a dead link.
        if (h.startsWith("settings:") && !SETTINGS_SECTIONS.some((s) => s.id === h.slice(9).split("/")[0])) return <>{children}</>;
        return (
          <a
            href={h}
            className={h.startsWith("settings:") ? "guide__to-settings" : undefined}
            onClick={(e) => {
              e.preventDefault();
              if (h.startsWith("guide:")) {
                const [id, heading] = h.slice(6).split("#");
                if (id) openChapter(id, heading);
              } else if (h.startsWith("settings:")) {
                const [section, setting] = h.slice(9).split("/");
                go("settings", section, setting ? decodeURIComponent(setting) : undefined);
              } else if (/^https?:/i.test(h)) void native.openUrl(h);
            }}
          >
            {children}
          </a>
        );
      },
      h2: ({ children }) => <h2 id={slug(text(children))}>{children}</h2>,
      h3: ({ children }) => <h3 id={slug(text(children))}>{children}</h3>,
      code: ({ children }) => <code className="md-inline">{children}</code>,
      pre: ({ children }) => <>{children}</>,
    }),
    [go, openChapter],
  );
}

export function GuideView() {
  const conn = useJarvis((s) => s.conn);
  const guide = useGuide((s) => s.guide);
  const error = useGuide((s) => s.error);
  const request = useGuide((s) => s.request);
  const [current, setCurrent] = useState<string | null>(() => {
    try {
      return sessionStorage.getItem("jarvis.guide.chapter");
    } catch {
      return null;
    }
  });
  const [query, setQuery] = useState("");
  const [toHeading, setToHeading] = useState<{ id: string; n: number } | null>(null);
  const body = useRef<HTMLDivElement>(null);
  const search = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (conn === "connected") void useGuide.getState().load();
  }, [conn]);

  const open = useMemo(
    () => (id: string, heading?: string) => {
      setCurrent(id);
      setToHeading(heading ? { id: slug(heading), n: Date.now() } : null);
      if (!heading) body.current?.scrollTo({ top: 0 });
      try {
        sessionStorage.setItem("jarvis.guide.chapter", id);
      } catch {
        /* ignore */
      }
    },
    [],
  );
  // The palette or a link elsewhere asked for a chapter.
  useEffect(() => {
    if (request) open(request.chapter, request.heading);
  }, [request, open]);

  const chapters = guide?.chapters ?? [];
  const chapter = chapters.find((c) => c.id === current) ?? chapters[0];
  const index = chapter ? chapters.indexOf(chapter) : -1;
  const hits = useMemo(() => (guide && query.trim() ? searchGuide(guide, query) : null), [guide, query]);
  const components = useComponents(open);

  // After the chapter is on the page: to the heading asked for.
  useEffect(() => {
    if (!toHeading) return;
    const el = body.current?.querySelector(`#${CSS.escape(toHeading.id)}`);
    if (el) el.scrollIntoView({ block: "start" });
  }, [toHeading, chapter?.id]);

  // Ctrl+F or "/" goes to the search box, as on Settings.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const typing = e.target instanceof HTMLElement && (e.target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(e.target.tagName));
      if ((e.ctrlKey && !e.altKey && !e.shiftKey && e.key.toLowerCase() === "f") || (e.key === "/" && !typing && !e.ctrlKey && !e.altKey)) {
        e.preventDefault();
        search.current?.focus();
        search.current?.select();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  if (!guide || !chapter) {
    return (
      <div className="page">
        <header className="page__head">
          <div>
            <h1 className="view-title">Guide</h1>
            <p className="page__sub">{conn !== "connected" ? "The guide loads when Argus is running." : error ? `Couldn't load the guide: ${error}` : "Loading…"}</p>
          </div>
        </header>
      </div>
    );
  }

  const groups: { name: string; items: GuideChapter[] }[] = [];
  for (const c of chapters) {
    const last = groups[groups.length - 1];
    if (last && last.name === c.group) last.items.push(c);
    else groups.push({ name: c.group, items: [c] });
  }
  const prev = chapters[index - 1];
  const next = chapters[index + 1];

  return (
    <div className="settings guide">
      <nav className="settings__nav" aria-label="Guide chapters">
        <h1 className="view-title">Guide</h1>
        <label className="settings__search">
          <Search size={14} strokeWidth={1.8} />
          <input
            ref={search}
            type="search"
            placeholder="Search the guide"
            aria-label="Search the guide"
            value={query}
            spellCheck={false}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Escape") setQuery("");
              else if (e.key === "Enter" && hits?.[0]) open(hits[0].chapter.id, hits[0].headings[0]);
            }}
          />
          {query && (
            <button className="settings__search-clear" aria-label="Clear the search" onClick={() => setQuery("")}>
              <X size={13} />
            </button>
          )}
        </label>
        {hits ? (
          hits.length ? (
            <ul role="list" className="guide__hits">
              {hits.map((h) => (
                <li key={h.chapter.id}>
                  <button className={cx("settings__nav-item", h.chapter.id === chapter.id && "is-active")} onClick={() => open(h.chapter.id)}>
                    <span>{h.chapter.title}</span>
                  </button>
                  {h.headings.map((x) => (
                    <button key={x} className="guide__hit" onClick={() => open(h.chapter.id, x)}>
                      {x}
                    </button>
                  ))}
                </li>
              ))}
            </ul>
          ) : (
            <p className="guide__none">Nothing in the guide matches “{query.trim()}”. Try other words, or ask Argus.</p>
          )
        ) : (
          groups.map((g) => (
            <div key={g.name}>
              <div className="settings__group">{g.name}</div>
              <ul role="list">
                {g.items.map((c) => (
                  <li key={c.id}>
                    <button className={cx("settings__nav-item", c.id === chapter.id && "is-active")} aria-current={c.id === chapter.id ? "page" : undefined} title={c.summary} onClick={() => open(c.id)}>
                      <span>{c.title}</span>
                    </button>
                  </li>
                ))}
              </ul>
            </div>
          ))
        )}
      </nav>
      <div className="settings__body" ref={body} key={chapter.id}>
        <article className="guide__chapter">
          <header className="guide__head">
            <p className="guide__group">{chapter.group}</p>
            <h2 className="guide__title">{chapter.title}</h2>
            {chapter.summary && <p className="guide__summary">{chapter.summary}</p>}
          </header>
          <div className="md guide__text selectable">
            <ReactMarkdown remarkPlugins={[remarkGfm]} components={components} urlTransform={urlTransform} skipHtml>
              {chapter.markdown}
            </ReactMarkdown>
          </div>
          <footer className="guide__turn">
            {prev ? (
              <button onClick={() => open(prev.id)}>
                <span>Previous</span>
                {prev.title}
              </button>
            ) : (
              <span />
            )}
            {next && (
              <button className="guide__turn-next" onClick={() => open(next.id)}>
                <span>Next</span>
                {next.title}
              </button>
            )}
          </footer>
        </article>
      </div>
    </div>
  );
}
