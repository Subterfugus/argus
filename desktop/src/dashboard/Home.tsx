import { useCallback, useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState } from "react";
import { ArrowUp, Plus, Square } from "lucide-react";
import { Orb } from "@/orb/Orb";
import { ConfirmCard, Markdown, QueuedList, ToolChips, Visuals, widgetsFollowText } from "@/components/chat";
import { useCoreDown, useCoreProblem } from "@/components/shell";
import { IconButton, Spinner, cx } from "@/components/ui";
import { lastExchange } from "@/lib/exchange";
import { isTauri, native } from "@/lib/native";
import { onCoreEvent, rpc, sendingCount, setDraftText, toast, useJarvis, watchConversation } from "@/lib/store";
import { sendDraft } from "@/lib/sendDraft";
import { continueTarget } from "@/lib/continue";
import { toggleAlwaysOn, useLongPress } from "@/lib/alwayson";
import { useNav } from "./Dashboard";
import { useLook } from "@/looks/look";

/** Fixed drawing size so the GL canvas stays alive when the window or reply resizes. */
const CORE = 720;
/** Home's unsent text lives with the Conversations drafts (store.drafts), so it survives a page switch. */
const HOME_DRAFT = "home";
/** The smallest the sphere gets while a reply needs the room. */
const MIN_CORE_WITH_REPLY = 120;
/** A reply short enough for Eclipse to set large, like a title: one plain paragraph. */
const isBrief = (text: string) => text.length <= 190 && !/[\n`#*|[\]]/.test(text);

function holdPtt(down: boolean) {
  if (isTauri) void native.ptt(down);
  else void rpc("voice.ptt", { down }).catch(() => {});
  useJarvis.setState({ pttDown: down });
}

/**
 * Home opens on Current and the prompt. The status slot stays empty until there is
 * something to say, so starting to listen never moves the button under the pointer.
 */
export function HomeView() {
  const conn = useJarvis((s) => s.conn);
  const voiceState = useJarvis((s) => s.voiceState);
  const transcript = useJarvis((s) => s.transcript);
  const pttDown = useJarvis((s) => s.pttDown);
  const alwaysOn = useJarvis((s) => s.alwaysOn);
  const settings = useJarvis((s) => s.settings);
  const [conversationId, setConversationId] = useState<string | null>(null);
  const messages = useJarvis((s) => (conversationId ? s.messages[conversationId] : undefined));
  const streaming = useJarvis((s) => s.streaming);
  const confirms = useJarvis((s) => s.confirms);
  const conversations = useJarvis((s) => s.conversations);
  const problem = useCoreProblem();
  const down = useCoreDown();
  const go = useNav((s) => s.go);

  const text = useJarvis((s) => s.drafts[HOME_DRAFT]?.text ?? "");
  const setText = (v: string) => setDraftText(HOME_DRAFT, v);
  const sending = useJarvis((s) => !!s.drafts[HOME_DRAFT]?.delivery?.pending);
  const conversationVersion = useRef(0);
  const pttHold = useRef<number | " " | "Enter" | null>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const centerRef = useRef<HTMLDivElement>(null);
  const [room, setRoom] = useState({ width: CORE, height: CORE, available: CORE });
  const commandRef = useRef<HTMLDivElement>(null);
  const statusRef = useRef<HTMLParagraphElement>(null);
  const captionRef = useRef<HTMLDivElement>(null);
  const [captionH, setCaptionH] = useState(0);

  const name = settings?.persona.name || "Argus";
  const eclipse = useLook() === "eclipse";
  const conv = conversationId ? conversations.find((c) => c.id === conversationId) : undefined;
  const exchange = useMemo(() => lastExchange(messages), [messages]);
  const isStreaming = exchange.replies.some((m) => streaming[m.id]);
  const queuedCount = useJarvis((s) => (conversationId ? sendingCount(s.queued[conversationId]) : 0));

  const showExchange = !!exchange.user || exchange.replies.length > 0;
  const voiceActive = voiceState === "listening" || voiceState === "transcribing" || pttDown;
  const busy = isStreaming || voiceState === "thinking" || voiceState === "speaking";
  const canHoldPtt = !busy && !text.trim() && conn === "connected" && settings?.voice.enabled !== false;
  const orbState = conn !== "connected" ? "disconnected" : pttDown && voiceState === "idle" ? "listening" : voiceState;

  // A voice exchange started elsewhere (wake word, overlay) shows here too.
  useEffect(
    () =>
      onCoreEvent((e) => {
        if (e.ev !== "message.created" || e.data.role !== "user" || e.data.source !== "desktop-voice") return;
        conversationVersion.current++;
        setConversationId(e.data.conversationId);
      }),
    [],
  );
  // The exchange on screen is fetched again after a reconnect (store.resyncConversations).
  useEffect(() => (conversationId ? watchConversation(conversationId) : undefined), [conversationId]);

  // Fit the core to the space the center column has left (the caption takes room when present).
  useLayoutEffect(() => {
    const el = centerRef.current;
    const command = commandRef.current;
    const status = statusRef.current;
    if (!el || !command || !status) return;
    const measure = () => {
      setRoom({
        width: el.clientWidth,
        height: window.innerHeight,
        available: el.clientHeight - command.offsetHeight - status.offsetHeight,
      });
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    ro.observe(command);
    ro.observe(status);
    return () => ro.disconnect();
  }, []);
  const hasCaption = showExchange || confirms.length > 0;
  // The reply's natural height (its content, unclipped), so the sphere makes room for it instead of squeezing it.
  useLayoutEffect(() => {
    const el = captionRef.current;
    if (!el) return setCaptionH(0);
    const measure = () => setCaptionH(el.scrollHeight);
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [hasCaption]);
  // The dot field fills 72% of its canvas. Leave room for the dots that drift
  // outside the sphere, without expanding the clickable area over the reply.
  const below = hasCaption ? captionH + 22 : 0;
  // In Eclipse the button is the disc of the scene behind the page: smaller, higher up, with air for its light.
  const coreTop = !eclipse ? 0 : hasCaption ? 26 : Math.max(26, Math.round(room.height * 0.19 - 64));
  const coreSize = Math.round(
    eclipse
      ? Math.min(room.width * 0.22, room.height * 0.306, Math.max(MIN_CORE_WITH_REPLY, room.available - below - coreTop))
      : Math.min(room.width * 0.79, room.height * 0.624, Math.max(MIN_CORE_WITH_REPLY, room.available - below)),
  );
  const only = exchange.replies.length === 1 ? exchange.replies[0]! : undefined;
  const brief = eclipse && !confirms.length && !!only && isBrief(only.text) && !only.toolCalls?.some((c) => c.visual);

  const send = async () => {
    // While a reply is running in this exchange, core queues the message and sends it when the reply ends.
    if (!text.trim() || sending || conn !== "connected") return;
    const selection = conversationVersion.current;
    const updatedAt = Math.max(conv?.updatedAt ?? 0, exchange.user?.createdAt ?? 0);
    const res = await sendDraft(HOME_DRAFT, continueTarget(conversationId, updatedAt));
    if (res && conversationVersion.current === selection) setConversationId(res.conversationId);
  };

  const stop = () => {
    if (isStreaming && conversationId) void rpc("chat.cancel", { conversationId }).catch(() => {});
    void rpc("voice.stop", {}).catch(() => {});
    void native.audioCancel();
  };

  const releasePtt = useCallback(() => {
    if (pttHold.current === null) return;
    pttHold.current = null;
    holdPtt(false);
  }, []);
  const endPtt = (owner: NonNullable<typeof pttHold.current>) => {
    if (pttHold.current === owner) releasePtt();
  };
  useEffect(() => {
    const onBlur = () => releasePtt();
    const onVisibility = () => {
      if (document.hidden) releasePtt();
    };
    window.addEventListener("blur", onBlur);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      window.removeEventListener("blur", onBlur);
      document.removeEventListener("visibilitychange", onVisibility);
      releasePtt();
    };
  }, [releasePtt]);
  useEffect(() => {
    if (!canHoldPtt) releasePtt();
  }, [canHoldPtt, releasePtt]);

  useEffect(() => {
    if (eclipse) return; // its own scene asks for the levels, on every page
    const sync = () => void native.setLevelStream(!document.hidden);
    sync();
    document.addEventListener("visibilitychange", sync);
    return () => {
      document.removeEventListener("visibilitychange", sync);
      void native.setLevelStream(false);
    };
  }, [eclipse]);

  /** The sphere is the main control: talk, stop talking, or interrupt. */
  const orbAction = !(conn === "connected")
    ? null
    : busy
      ? { label: `Stop ${name}`, run: stop }
      : voiceActive
        ? { label: "Stop listening", run: () => void rpc("voice.stop", {}).catch(() => {}) }
        : settings?.voice.enabled === false
          ? { label: `Type to ${name}`, run: () => inputRef.current?.focus() }
          : {
              label: `Talk to ${name}`,
              run: () =>
                void rpc("voice.listen", {}).catch((e) =>
                  toast({ title: "Couldn't start listening", body: e instanceof Error ? e.message : String(e), level: "error" }),
                ),
            };

  /** Holding the sphere switches always-on listening (a ring draws round while it's held); a click stays a click. */
  const hold = useLongPress(() => void toggleAlwaysOn(), conn === "connected" && settings?.voice.enabled !== false);

  const openConversation = (id: string) => {
    try {
      sessionStorage.setItem("jarvis.chat.selected", id);
    } catch {
      /* ignore */
    }
    go("chat");
  };

  const clearDraft = () => {
    setText("");
  };
  const clear = () => {
    conversationVersion.current++;
    setConversationId(null);
    clearDraft();
    inputRef.current?.focus();
  };

  const onKey = useEffectEvent((e: KeyboardEvent) => {
    if (e.defaultPrevented || e.isComposing || e.repeat) return;
    if (e.key === "Escape") {
      if (text) {
        e.preventDefault();
        clearDraft();
      } else if (showExchange && !busy && !sending && !confirms.length) {
        e.preventDefault();
        clear();
      }
    } else if (e.ctrlKey && !e.shiftKey && !e.altKey && e.key.toLowerCase() === "n") {
      e.preventDefault();
      clear();
    }
  });
  useEffect(() => {
    const handler = (e: KeyboardEvent) => onKey(e);
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, []);

  useEffect(() => {
    if (conn === "connected" && document.activeElement === document.body) inputRef.current?.focus();
  }, [conn]);

  const placeholder = down ? "Offline: can't send until Argus is back" : conn !== "connected" ? "" : `Ask ${name}…`;
  // Problems show only once they've lasted a moment (useCoreDown), so a quick reconnect doesn't flash.
  const statusLine = problem
    ? down
      ? down.title
      : ""
    : orbState === "listening"
      ? "Listening"
      : orbState === "transcribing"
        ? "Transcribing"
        : orbState === "thinking"
          ? "Thinking"
          : orbState === "speaking"
            ? "Speaking"
            : orbState === "disconnected"
              ? `Connecting to ${name}`
              : orbState === "idle" && alwaysOn
                ? "Always listening"
                : "";
  const always = alwaysOn && conn === "connected" && orbState !== "off";

  return (
    <div className={cx("home", `is-${orbState}`, always && "is-always", confirms.length > 0 && "is-warm")}>
      <div className="home__center" ref={centerRef}>
        <button
          type="button"
          className={cx("home__core", hold.holding && "is-holding")}
          style={{ width: coreSize, height: coreSize, ...(eclipse ? { marginTop: coreTop } : {}) }}
          aria-label={orbAction?.label ?? `${name} is offline`}
          aria-description={always ? "Hold to stop always listening" : "Hold to keep listening without the wake word"}
          aria-keyshortcuts="Shift+Enter"
          disabled={!orbAction}
          {...hold.handlers}
          onClick={hold.click(() => orbAction?.run())}
        >
          {!eclipse && (
            <span className="home__core-inner" style={{ transform: `scale(${(coreSize * 1.3) / CORE})` }}>
              <Orb current size={CORE} state={orbState} alwaysOn={always} warm={confirms.length > 0} className="home__orb" label={`${name}: ${always && orbState === "idle" ? "always listening" : orbState}`} />
            </span>
          )}
          {(always || hold.holding) && (
            <svg className="home__ring" viewBox="0 0 100 100" aria-hidden="true">
              <circle cx="50" cy="50" r="49.5" pathLength="360" transform="rotate(-90 50 50)" />
            </svg>
          )}
        </button>

        <p ref={statusRef} className={cx("home__state", down && "is-problem")} aria-live="polite">
          {voiceActive && transcript?.text ? <span className={cx("home__transcript", !transcript.final && "is-partial")}>{transcript.text}</span> : statusLine}
        </p>

        {(showExchange || confirms.length > 0) && (
          <section className={cx("home__caption", brief && "is-brief")} aria-label="Latest reply">
            <div ref={captionRef}>
            {showExchange && (
              <>
                {exchange.user && <p className="home__you selectable">{exchange.user.text}</p>}
                {exchange.replies.map((m) => (
                  <div key={m.id} className="home__reply">
                    <ToolChips calls={m.toolCalls} visuals={!widgetsFollowText(m.toolCalls)} />
                    {m.text ? (
                      <Markdown text={m.text} streaming={!!streaming[m.id]} />
                    ) : streaming[m.id] && (widgetsFollowText(m.toolCalls) || !m.toolCalls?.length) ? (
                      <div className="thinking-dots" aria-label="Thinking">
                        <span />
                        <span />
                        <span />
                      </div>
                    ) : null}
                    {widgetsFollowText(m.toolCalls) && <Visuals calls={m.toolCalls} />}
                    {m.error && m.error.trim() !== m.text.trim() && <div className="msg__error">{m.error}</div>}
                  </div>
                ))}
                <QueuedList conversationId={conversationId} />
              </>
            )}
            {confirms.map((c) => (
              <ConfirmCard key={c.confirmId} req={c} compact />
            ))}
            {showExchange && conversationId && (
              <div className="home__caption-actions">
                <button className="home__link" onClick={() => openConversation(conversationId)}>
                  Open in Conversations
                </button>
                <button className="home__link" onClick={clear}>
                  <Plus size={13} /> New
                </button>
              </div>
            )}
            </div>
          </section>
        )}

        <div ref={commandRef} className={cx("home__command", down && "is-offline")}>
          <textarea
            ref={inputRef}
            rows={1}
            value={text}
            aria-label={`Message ${name}`}
            placeholder={placeholder}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault();
                if (!e.repeat) void send();
              }
            }}
          />
          {busy && <IconButton label="Stop" title={queuedCount ? "Stop this reply. Queued messages still send." : "Stop"} icon={<Square size={14} fill="currentColor" />} onClick={stop} className="home__btn" />}
          {text.trim() ? (
            <IconButton
              label={conn !== "connected" ? "Can't send until Argus is connected" : isStreaming ? "Queue message (sent when this reply finishes)" : "Send"}
              icon={sending ? <Spinner size={15} /> : <ArrowUp size={17} strokeWidth={2} />}
              disabled={sending || conn !== "connected"}
              onClick={() => void send()}
              className="home__btn home__btn--send"
            />
          ) : busy ? null : (
            <IconButton
              label="Hold to talk"
              icon={<span className="home__wave" aria-hidden="true"><i /><i /><i /><i /><i /></span>}
              active={pttDown}
              className="home__btn"
              disabled={!canHoldPtt}
              aria-pressed={pttDown}
              onPointerDown={(e) => {
                if (e.button !== 0 || !e.isPrimary || pttDown || pttHold.current !== null) return;
                e.currentTarget.setPointerCapture(e.pointerId);
                pttHold.current = e.pointerId;
                holdPtt(true);
              }}
              onPointerUp={(e) => endPtt(e.pointerId)}
              onPointerCancel={(e) => endPtt(e.pointerId)}
              onLostPointerCapture={(e) => endPtt(e.pointerId)}
              onKeyDown={(e) => {
                if (e.key !== " " && e.key !== "Enter") return;
                e.preventDefault();
                if (e.repeat || pttDown || pttHold.current !== null) return;
                pttHold.current = e.key;
                holdPtt(true);
              }}
              onKeyUp={(e) => {
                if (e.key === " " || e.key === "Enter") endPtt(e.key);
              }}
              onBlur={() => typeof pttHold.current === "string" && releasePtt()}
            />
          )}
        </div>

      </div>
    </div>
  );
}
