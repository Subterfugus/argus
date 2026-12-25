import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import ReactMarkdown, { defaultUrlTransform, type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import { ArrowLeft, ArrowRight } from "lucide-react";
import { IconButton, cx } from "@/components/ui";
import { ReadingNav } from "./settings/Settings";
import "@/styles/reading.css";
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

  useEffect(() => {
    if (conn === "connected") void useGuide.getState().load();
  }, [conn]);

  const open = useMemo(
    () => (id: string, heading?: string) => {
      setCurrent(id);
      setQuery("");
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
    if (request) {
      open(request.chapter, request.heading);
      // Future F1 visits should restore the last chapter the reader chose.
      useGuide.setState({ request: null });
    }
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

  const prev = chapters[index - 1];
  const next = chapters[index + 1];

  return (
    <div className="settings reading guide">
      <ReadingNav
        title="Guide"
        items={chapters.map(({ id, title, group, summary }) => ({ id, label: title, group, summary }))}
        current={chapter.id}
        jump={request?.n}
        select={open}
        query={query}
        setQuery={setQuery}
        onEnter={() => hits?.[0] && open(hits[0].chapter.id, hits[0].headings[0])}
      >
        {hits?.length ? (
          <ul role="list" className="guide__hits">
            {hits.map((h) => (
              <li key={h.chapter.id}>
                <button
                  className={cx("settings__nav-item", h.chapter.id === chapter.id && "is-active")}
                  aria-current={h.chapter.id === chapter.id ? "page" : undefined}
                  onClick={() => open(h.chapter.id)}
                >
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
          <p className="guide__none" role="status">Nothing in the guide matches “{query.trim()}”. Try other words, or ask Argus.</p>
        )}
      </ReadingNav>
      <div className="settings__body" ref={body}>
        <article className="guide__chapter">
          <header className="guide__head">
            <div className="guide__position">
              <p aria-live="polite">
                <span className="sr-only">{chapter.title}, </span>
                {chapter.group} <span aria-hidden="true">/</span> {index + 1} of {chapters.length}
              </p>
              <IconButton
                label="Previous chapter"
                title={prev?.title}
                disabled={!prev}
                icon={<ArrowLeft size={16} />}
                onClick={() => prev && open(prev.id)}
              />
              <IconButton
                label="Next chapter"
                title={next?.title}
                disabled={!next}
                icon={<ArrowRight size={16} />}
                onClick={() => next && open(next.id)}
              />
            </div>
            <h2 className="guide__title">{chapter.title}</h2>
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
