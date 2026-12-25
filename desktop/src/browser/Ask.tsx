import { useEffect, useLayoutEffect, useRef, useState, type FormEvent, type KeyboardEvent, type MouseEvent } from "react";
import { ArrowUpRight, ArrowUp, Square, SquarePen, X } from "lucide-react";
import "@fontsource-variable/geist";
import "../styles/chat.css";
import { Markdown, ToolChips } from "@/components/chat";
import { GO_EVENT } from "@/lib/appBrowser";
import { isTauri, native } from "@/lib/native";
import { answerAsk, newAsk, sendAsk, setAskOpen, stopAsk, useAsk } from "./askStore";

/**
 * The Ask panel: a chat with Argus at the window's right, beside the page (Rust gives the page the rest of the
 * width). Whatever is typed here is about the tab in front, so "summarize this", "what's the catch?" and "book it for
 * Friday" need no address. Loaded only when first opened (it brings the chat's rendering with it).
 */
export default function Ask({ name, page, focusKey }: { name: string; page: { id: string; title: string; url: string } | null; focusKey: number }) {
  const a = useAsk();
  const [text, setText] = useState("");
  const input = useRef<HTMLTextAreaElement>(null);
  const thread = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  const busy = a.sending || a.streaming.length > 0 || a.messages.some((m) => m.role === "assistant" && m.toolCalls?.some((c) => c.status === "running"));

  useEffect(() => {
    input.current?.focus();
  }, [focusKey]);

  // Follow the reply as it's written, unless the owner scrolled up to read.
  useLayoutEffect(() => {
    const el = thread.current;
    if (el && stick.current) el.scrollTop = el.scrollHeight;
  }, [a.messages, a.confirms]);

  useLayoutEffect(() => {
    const el = input.current;
    if (!el) return;
    el.style.height = "0px";
    el.style.height = `${Math.min(el.scrollHeight, 6 * 21)}px`;
  }, [text]);

  const send = async (e?: FormEvent) => {
    e?.preventDefault();
    const t = text.trim();
    if (!t) return;
    stick.current = true;
    // The question is tied to the tab in front as it's sent: if it has to wait, it's still about this page.
    if (await sendAsk(t, page)) setText("");
  };
  const onKey = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      void send();
    } else if (e.key === "Escape" && !text) {
      setAskOpen(false);
    }
  };
  // A link in a reply opens as a new tab here, beside the chat, not in another browser.
  const onClick = (e: MouseEvent) => {
    const link = (e.target as HTMLElement).closest("a[href]") as HTMLAnchorElement | null;
    if (!link || !/^https?:/i.test(link.href)) return;
    e.preventDefault();
    if (isTauri) void native.browserNewTab(link.href).catch(() => {});
  };

  // On a PC connected to a main PC the browser that Argus works in is that PC's, not this window: say so, send nothing.
  if (a.mainPc)
    return (
      <aside className="ask" aria-label={`Ask ${name}`}>
        <header className="ask__head">
          <span className="ask__title">Ask {name}</span>
          <button className="bw__icon" aria-label="Close" title="Close (Ctrl+J)" onClick={() => setAskOpen(false)}>
            <X size={16} strokeWidth={1.6} />
          </button>
        </header>
        <div className="ask__thread">
          <div className="ask__empty">
            <p>
              {name} browses on {a.mainPc}. Open the browser there.
            </p>
          </div>
        </div>
      </aside>
    );

  const where = page && !/^about:blank/.test(page.url) ? page.title.trim() || hostOf(page.url) : null;
  const empty = !a.messages.length;
  const suggestions = ["Summarize this page", "What should I watch out for here?", "Find the cheapest option on this page"];

  return (
    <aside className="ask" aria-label={`Ask ${name}`}>
      <header className="ask__head">
        <span className="ask__title">Ask {name}</span>
        <button className="bw__icon" aria-label="New chat" title="New chat" onClick={() => (newAsk(), input.current?.focus())} disabled={empty && !a.conversationId}>
          <SquarePen size={15} strokeWidth={1.6} />
        </button>
        <button className="bw__icon" aria-label="Close" title="Close (Ctrl+J)" onClick={() => setAskOpen(false)}>
          <X size={16} strokeWidth={1.6} />
        </button>
      </header>
      <div
        className="ask__thread"
        ref={thread}
        onClick={onClick}
        onScroll={(e) => {
          const el = e.currentTarget;
          stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
        }}
      >
        {empty ? (
          <div className="ask__empty">
            <p>{where ? `Ask about this tab or give ${name} a task. Choose Take over to stop it.` : "Open a page to ask about it."}</p>
            <ul>
              {suggestions.map((s) => (
                <li key={s}>
                  <button className="ask__suggest" onClick={() => void sendAsk(s, page)} disabled={!where}>
                    {s}
                  </button>
                </li>
              ))}
            </ul>
          </div>
        ) : (
          a.messages.map((m) =>
            m.role === "user" ? (
              <div key={m.id} className="ask__msg ask__msg--user">
                <div className="msg__bubble">{m.text}</div>
              </div>
            ) : m.role === "assistant" ? (
              <div key={m.id} className="ask__msg">
                <ToolChips calls={m.toolCalls} visuals={false} />
                {m.text ? <Markdown text={m.text} streaming={a.streaming.includes(m.id)} /> : a.streaming.includes(m.id) && !m.toolCalls?.length ? <span className="ask__thinking">Thinking…</span> : null}
                {m.error && m.error !== m.text ? <p className="ask__error">{m.error}</p> : null}
              </div>
            ) : null,
          )
        )}
        {a.conversationId && !empty && (
          <button
            className="ask__open-chat"
            onClick={() => window.dispatchEvent(new CustomEvent(GO_EVENT, { detail: { chat: a.conversationId } }))}
          >
            Open in Conversations <ArrowUpRight size={14} />
          </button>
        )}
        {/* Waiting behind the reply in progress: the main chat's dashed bubble, and the page it's about. */}
        {a.queued.map((q) => (
          <div key={q.id} className="ask__msg ask__msg--user msg--queued">
            <div className="msg__bubble">{q.text}</div>
            <p className="ask__on">
              {q.held ? "Restored from a backup: send it from Conversations" : "Waiting"}
              {a.about[q.id] ? ` · about ${a.about[q.id]}` : ""}
            </p>
          </div>
        ))}
        {a.confirms.map((c) => (
          <section key={c.confirmId} className="ask__confirm" aria-label="Needs your OK">
            <p className="ask__confirmtitle">{c.title}</p>
            {c.detail ? <p className="ask__confirmdetail">{c.detail.split("\n\n")[0]}</p> : null}
            <div className="ask__confirmbtns">
              <button className="bw__btn" onClick={() => void answerAsk(c.confirmId, false)}>
                Decline
              </button>
              <button className="bw__btn bw__btn--primary" onClick={() => void answerAsk(c.confirmId, true)}>
                Approve
              </button>
            </div>
          </section>
        ))}
      </div>
      {a.error ? <p className="ask__error ask__error--foot">{a.error}</p> : null}
      <form className="ask__composer" onSubmit={send}>
        <p className="ask__on" title={page?.url}>
          {where ? (
            <>
              About <span className="ask__page">{where}</span>
            </>
          ) : (
            "No page open"
          )}
        </p>
        <div className="ask__box">
          <textarea
            ref={input}
            rows={1}
            value={text}
            placeholder={where ? "Ask about this page, or give a job" : `Ask ${name}`}
            aria-label={`Ask ${name}`}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={onKey}
          />
          {busy && !text.trim() ? (
            <button type="button" className="ask__send" aria-label="Stop" title="Stop" onClick={stopAsk}>
              <Square size={12} strokeWidth={2} fill="currentColor" />
            </button>
          ) : (
            <button type="submit" className="ask__send" aria-label="Send" disabled={!text.trim() || a.sending}>
              <ArrowUp size={16} strokeWidth={2} />
            </button>
          )}
        </div>
      </form>
    </aside>
  );
}

function hostOf(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return url;
  }
}
