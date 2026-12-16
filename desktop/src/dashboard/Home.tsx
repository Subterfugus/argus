import { useCallback, useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState } from "react";
import { ArrowUp, LayoutGrid, Mic, Plus, Square } from "lucide-react";
import { Orb } from "@/orb/Orb";
import { ConfirmCard, Markdown, QueuedList, ToolChips, Visuals, widgetsFollowText } from "@/components/chat";
import { useCoreDown, useCoreProblem } from "@/components/shell";
import { IconButton, Kbd, Spinner, cx } from "@/components/ui";
import { lastExchange } from "@/lib/exchange";
import { isTauri, native } from "@/lib/native";
import { levels, onCoreEvent, rpc, sendingCount, setDraftText, toast, useJarvis, watchConversation } from "@/lib/store";
import { TurnIds } from "@/lib/turnId";
import { continueTarget } from "@/lib/continue";
import { toggleAlwaysOn, useLongPress } from "@/lib/alwayson";
import { NAV, useNav } from "./Dashboard";
import { ModelLoad } from "@/components/ModelLoad";

/** The core is drawn at this size and scaled down to fit (scaling keeps the GL canvas alive). */
const CORE = 720;
/** Dial geometry is authored in a 480-unit box and drawn at CORE size. */
const DIAL = 480;
/** Home's unsent text lives with the Conversations drafts (store.drafts), so it survives a page switch. */
const HOME_DRAFT = "home";
/** The smallest the sphere gets while a reply needs the room. */
const MIN_CORE_WITH_REPLY = 120;

function holdPtt(down: boolean) {
  if (isTauri) void native.ptt(down);
  else void rpc("voice.ptt", { down }).catch(() => {});
  useJarvis.setState({ pttDown: down });
}

/**
 * Home: the first thing the dashboard shows, and deliberately nearly empty. The sphere fills the window
 * inside its instrument dial, with one quiet command line under it. Words appear only when something is
 * happening (listening, thinking, a reply); everything else is one click away behind the corner menu.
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
  const [sending, setSending] = useState(false);
  const sendPending = useRef(false);
  const turnIds = useRef(new TurnIds());
  const draftVersion = useRef(0);
  const conversationVersion = useRef(0);
  const pttHold = useRef<number | " " | "Enter" | null>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const centerRef = useRef<HTMLDivElement>(null);
  const [room, setRoom] = useState({ width: CORE, height: CORE });
  const captionRef = useRef<HTMLDivElement>(null);
  const [captionH, setCaptionH] = useState(0);

  const name = settings?.persona.name || "Argus";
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
    if (!el) return;
    const measure = () => setRoom({ width: el.clientWidth, height: el.clientHeight });
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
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
  // Under the sphere: the status line (two lines, fixed) and the command line, plus the reply when there is one.
  // Nothing else changes this, so clicking the sphere or starting to talk never moves or resizes it.
  const below = hasCaption ? Math.min(room.height - MIN_CORE_WITH_REPLY, captionH + 150) : 130;
  const coreSize = Math.round(Math.min(CORE, room.width * 0.92, Math.max(hasCaption ? MIN_CORE_WITH_REPLY : 220, room.height - below)));



  const send = async () => {
    const value = text.trim();
    // While a reply is running in this exchange, core queues the message and sends it when the reply ends.
    if (!value || sendPending.current || conn !== "connected") return;
    const draft = draftVersion.current;
    const selection = conversationVersion.current;
    sendPending.current = true;
    setSending(true);
    const updatedAt = Math.max(conv?.updatedAt ?? 0, exchange.user?.createdAt ?? 0);
    const continueId = continueTarget(conversationId, updatedAt);
    try {
      const res = await rpc("chat.send", { conversationId: continueId, text: value, source: "desktop-text", clientTurnId: turnIds.current.next(value) });
      turnIds.current.done();
      if (conversationVersion.current === selection) setConversationId(res.conversationId);
      if (draftVersion.current === draft) setText("");
    } catch (e) {
      toast({ title: "Message not sent", body: e instanceof Error ? e.message : String(e), level: "error" });
    } finally {
      sendPending.current = false;
      setSending(false);
    }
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
    const sync = () => void native.setLevelStream(!document.hidden);
    sync();
    document.addEventListener("visibilitychange", sync);
    return () => {
      document.removeEventListener("visibilitychange", sync);
      void native.setLevelStream(false);
    };
  }, []);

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
    draftVersion.current++;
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
      } else if (showExchange && !busy && !sendPending.current && !confirms.length) {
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

  useLayoutEffect(() => {
    const el = inputRef.current;
    if (!el) return;
    el.style.height = "0px";
    el.style.height = `${Math.min(el.scrollHeight, 4 * 24)}px`;
  }, [text, room.width]);

  const placeholder = down ? "Offline: can't send until Argus is back" : conn !== "connected" ? "" : "Ask anything";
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
      <HomeMenu />
      <ModelLoad className="home__model" />

      <div className="home__center" ref={centerRef}>
        <button
          type="button"
          className={cx("home__core", hold.holding && "is-holding")}
          style={{ width: coreSize, height: coreSize }}
          aria-label={orbAction?.label ?? `${name} is offline`}
          aria-description={always ? "Hold to stop always listening" : "Hold to keep listening without the wake word"}
          aria-keyshortcuts="Shift+Enter"
          disabled={!orbAction}
          {...hold.handlers}
          onClick={hold.click(() => orbAction?.run())}
        >
          <span className="home__core-inner" style={{ transform: `scale(${coreSize / CORE})` }}>
            <Dial state={orbState} />
            <Orb size={CORE} state={orbState} alwaysOn={always} warm={confirms.length > 0} className="home__orb" label={`${name}: ${always && orbState === "idle" ? "always listening" : orbState}`} />
          </span>
        </button>

        <p className={cx("home__state", down && "is-problem")} aria-live="polite">
          {voiceActive && transcript?.text ? <span className={cx("home__transcript", !transcript.final && "is-partial")}>{transcript.text}</span> : statusLine}
        </p>

        {(showExchange || confirms.length > 0) && (
          <section className="home__caption" aria-label="Latest reply">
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

        <div className={cx("home__command", down && "is-offline")}>
          <textarea
            ref={inputRef}
            rows={1}
            value={text}
            aria-label={`Message ${name}`}
            placeholder={placeholder}
            onChange={(e) => {
              draftVersion.current++;
              setText(e.target.value);
            }}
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
              icon={<Mic size={17} />}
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

// ───────────────────────── Dial ─────────────────────────

const TICKS = 120;

/** Instrument rings around the sphere. Tick brightness follows the voice level (CSS var --lvl). */
export function Dial({ state }: { state: string }) {
  const ref = useRef<HTMLDivElement>(null);
  const ticks = useMemo(() => {
    const c = DIAL / 2;
    const out: string[] = [];
    for (let i = 0; i < TICKS; i++) {
      const a = (i / TICKS) * Math.PI * 2;
      const major = i % 10 === 0;
      const r0 = major ? 199 : 203;
      const r1 = 211;
      const s = Math.sin(a);
      const co = -Math.cos(a);
      out.push(`M${(c + s * r0).toFixed(2)} ${(c + co * r0).toFixed(2)}L${(c + s * r1).toFixed(2)} ${(c + co * r1).toFixed(2)}`);
    }
    return out.join("");
  }, []);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.style.removeProperty("--lvl");
    if (state !== "speaking" && state !== "listening") return;
    const motion = matchMedia("(prefers-reduced-motion: reduce)");
    let raf = 0;
    let cur = 0;
    const loop = (now: number) => {
      const nativeFresh = now - levels.nativeAt < 600;
      const voice = now - levels.voiceAt < 600 ? levels.voice : 0;
      const target = state === "speaking"
        ? (nativeFresh ? levels.out : 0) || voice
        : nativeFresh ? levels.mic : voice;
      cur += (Math.min(1, target * 1.6) - cur) * 0.18;
      el.style.setProperty("--lvl", cur.toFixed(3));
      raf = requestAnimationFrame(loop);
    };
    const sync = () => {
      if (document.hidden || motion.matches) {
        cancelAnimationFrame(raf);
        raf = 0;
        cur = 0;
        el.style.removeProperty("--lvl");
      } else if (!raf) {
        raf = requestAnimationFrame(loop);
      }
    };
    sync();
    document.addEventListener("visibilitychange", sync);
    motion.addEventListener("change", sync);
    return () => {
      cancelAnimationFrame(raf);
      document.removeEventListener("visibilitychange", sync);
      motion.removeEventListener("change", sync);
    };
  }, [state]);

  const c = DIAL / 2;
  const box = `0 0 ${DIAL} ${DIAL}`;
  // The spinning rings are separate <svg> elements so the rotation runs on the compositor. Rotating a
  // <g> inside one SVG repaints the whole 720 px dial every frame, forever, even when Argus is idle.
  return (
    <div ref={ref} className="dial" aria-hidden="true">
      <svg className="dial__layer" viewBox={box} width={CORE} height={CORE}>
        <circle className="dial__inner" cx={c} cy={c} r={176} />
        <path className="dial__ticks" d={ticks} />
      </svg>
      <svg className="dial__layer dial__sweep" viewBox={box} width={CORE} height={CORE}>
        <circle className="dial__arc dial__arc--a" cx={c} cy={c} r={224} pathLength={360} />
        <circle className="dial__arc dial__arc--b" cx={c} cy={c} r={224} pathLength={360} />
      </svg>
      <svg className="dial__layer dial__counter" viewBox={box} width={CORE} height={CORE}>
        <circle className="dial__arc dial__arc--c" cx={c} cy={c} r={189} pathLength={360} />
      </svg>
      {/* Always-on listening: one thin closed ring that breathes slowly, and the ring drawn round (or taken away)
          while the sphere is held to switch it. Both start at twelve o'clock. */}
      <svg className="dial__layer dial__always-layer" viewBox={box} width={CORE} height={CORE}>
        <circle className="dial__always" cx={c} cy={c} r={233} pathLength={360} transform={`rotate(-90 ${c} ${c})`} />
        <circle className="dial__hold" cx={c} cy={c} r={233} pathLength={360} transform={`rotate(-90 ${c} ${c})`} />
      </svg>
    </div>
  );
}

// ───────────────────────── Menu ─────────────────────────

/** The only chrome on Home: a small corner button that opens the other sections. */
function HomeMenu() {
  const go = useNav((s) => s.go);
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => {
      if (!ref.current?.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        setOpen(false);
      }
    };
    window.addEventListener("pointerdown", onDown, true);
    window.addEventListener("keydown", onKey, true);
    return () => {
      window.removeEventListener("pointerdown", onDown, true);
      window.removeEventListener("keydown", onKey, true);
    };
  }, [open]);
  return (
    <div className="home__menu" ref={ref}>
      <button className={cx("home__menu-btn", open && "is-open")} aria-label="Sections" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
        <LayoutGrid size={16} strokeWidth={1.6} />
      </button>
      {open && (
        <ul className="home__menu-list" role="menu">
          {NAV.filter((n) => n.id !== "home").map((n, i) => {
            const Icon = n.icon;
            return (
              <li key={n.id} role="none">
                <button role="menuitem" className="home__menu-item" autoFocus={i === 0} onClick={() => go(n.id)}>
                  <Icon size={15} strokeWidth={1.7} />
                  <span>{n.label}</span>
                  <Kbd combo={`Ctrl+${i + 2}`} />
                </button>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
