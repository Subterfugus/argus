import { useCallback, useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState } from "react";
import { ArrowUp, LayoutDashboard, Mic, Plus, Square } from "lucide-react";
import { Orb } from "@/orb/Orb";
import { ConfirmCard, DropVeil, Markdown, PendingFiles, QueuedList, ToolChips, Visuals, widgetsFollowText } from "@/components/chat";
import { effectiveChoice, modelLabel } from "@/lib/models";
import { CoreActions, Toasts, fmtElapsed, useCoreDown, useCoreProblem } from "@/components/shell";
import { IconButton, Spinner, cx } from "@/components/ui";
import { isTauri, native, onNative } from "@/lib/native";
import { onCoreEvent, patchSettings, rpc, sendingCount, toast, useJarvis, watchConversation } from "@/lib/store";
import { openBrowserWindow } from "@/lib/appBrowser";
import { pasteFiles, useAttachments, useFileDrop } from "@/lib/attachments";
import { useHistory } from "./history";
import { gamingMode } from "@/lib/compat";
import { lastExchange } from "@/lib/exchange";
import { useOrbCssVars } from "@/orb/palettes";
import { useSceneAttr } from "@/scenes/scenes";
import { wakeWordName } from "@jarvis/protocol";
import { TurnIds } from "@/lib/turnId";
import { continueTarget } from "@/lib/continue";
import { setAlwaysOn, toggleAlwaysOn, useLongPress } from "@/lib/alwayson";

const AUTO_HIDE_MS = 9000;
const PANEL_MARGIN = 24;
/** clientTurnId for the popup's sends (a retry of the same message reuses it). */
const turnIds = new TurnIds();

export function Overlay() {
  useOrbCssVars();
  useSceneAttr();
  const [visible, setVisible] = useState(!isTauri);
  const conn = useJarvis((s) => s.conn);
  const voiceState = useJarvis((s) => s.voiceState);
  const transcript = useJarvis((s) => s.transcript);
  const liveId = useJarvis((s) => s.liveConversationId);
  // Continue reducing events while hidden, but only format markdown for the
  // popup when it is shown. The first visible render reads the current store.
  const messages = useJarvis((s) => (visible && liveId ? s.messages[liveId] : undefined));
  const streaming = useJarvis((s) => s.streaming);
  const confirms = useJarvis((s) => s.confirms);
  const settings = useJarvis((s) => s.settings);
  const conversations = useJarvis((s) => s.conversations);
  const pttDown = useJarvis((s) => s.pttDown);
  const alwaysOn = useJarvis((s) => s.alwaysOn);
  const problem = useCoreProblem();
  const down = useCoreDown();
  // Holding the popup's sphere switches always-on listening, as on Home.
  const hold = useLongPress(() => void toggleAlwaysOn(), conn === "connected" && settings?.voice.enabled !== false);

  const [text, setText] = useState("");
  const [sending, setSending] = useState(false);
  const [fresh, setFresh] = useState(false); // user asked for a new conversation
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const history = useHistory();
  const lastActivity = useRef(Date.now());
  const visibilityVersion = useRef(0);
  const focusFrame = useRef(0);
  const lastEscape = useRef<{ source: "native" | "dom"; at: number }>(null);
  /** Bumped whenever the text changes, so a send only clears what it sent (not text typed meanwhile). */
  const draftVersion = useRef(0);
  const edit = (t: string) => {
    draftVersion.current++;
    setText(t);
  };
  // Images and files, pasted or dropped, as in the dashboard's composer.
  const files = useAttachments();
  const dragging = useFileDrop(
    () => panelRef.current,
    (dropped) => {
      files.add(dropped);
      inputRef.current?.focus();
    },
  );
  const hasDraft = !!text.trim() || files.files.length > 0;

  const conv = liveId ? conversations.find((c) => c.id === liveId) : undefined;
  // The model that answers the next message: this chat's (pinned or the default), or the default for a new one.
  const modelName = useJarvis((s) => modelLabel(s.providers, effectiveChoice(fresh ? undefined : conv, s.settings)));
  const queuedCount = useJarvis((s) => (liveId ? sendingCount(s.queued[liveId]) : 0));
  const exchange = useMemo(() => lastExchange(messages), [messages]);
  const isStreaming = exchange.replies.some((m) => streaming[m.id]);
  const voiceActive = voiceState === "listening" || voiceState === "transcribing" || pttDown;
  const showExchange = !fresh && (exchange.user || exchange.replies.length > 0);
  const hasContent = showExchange || confirms.length > 0;

  // ── visibility ──
  const hide = useCallback(() => {
    visibilityVersion.current++;
    cancelAnimationFrame(focusFrame.current);
    setVisible(false);
    void native.hideOverlay();
  }, []);

  const focusOverlay = useCallback(() => {
    cancelAnimationFrame(focusFrame.current);
    focusFrame.current = requestAnimationFrame(() => {
      if (document.hidden) return;
      const active = document.activeElement;
      const approval = panelRef.current?.querySelector<HTMLButtonElement>(".confirm [data-autofocus]");
      if (active instanceof HTMLElement && active.closest(".confirm")) active.focus();
      else (approval ?? inputRef.current)?.focus();
    });
  }, []);

  useEffect(
    () =>
      onNative("overlay-shown", ({ focus }) => {
        visibilityVersion.current++;
        setVisible(true);
        lastActivity.current = Date.now();
        if (focus) focusOverlay();
      }),
    [focusOverlay],
  );
  useEffect(() => {
    if (!isTauri) return;
    let un: (() => void) | undefined;
    let disposed = false;
    void import("@tauri-apps/api/window").then(({ getCurrentWindow }) => {
      if (disposed) return;
      const w = getCurrentWindow();
      void w.onFocusChanged(({ payload: focused }) => {
        const version = ++visibilityVersion.current;
        cancelAnimationFrame(focusFrame.current);
        void w.isVisible().then((shown) => {
          if (disposed || version !== visibilityVersion.current) return;
          setVisible(shown);
          if (shown && focused) focusOverlay();
        });
      }).then((u) => {
        if (disposed) u();
        else un = u;
      });
    });
    return () => {
      disposed = true;
      un?.();
      cancelAnimationFrame(focusFrame.current);
    };
  }, [focusOverlay]);
  useEffect(() => {
    const onVis = () => {
      if (!document.hidden || !isTauri) return;
      visibilityVersion.current++;
      cancelAnimationFrame(focusFrame.current);
      setVisible(false);
    };
    document.addEventListener("visibilitychange", onVis);
    return () => document.removeEventListener("visibilitychange", onVis);
  }, []);

  // Core-initiated show (wake word, reminders) via the event stream as well as the audio socket.
  useEffect(
    () =>
      onCoreEvent((e) => {
        if (e.ev !== "overlay.show") return;
        visibilityVersion.current++;
        setVisible(true);
        lastActivity.current = Date.now();
        void native.showOverlay(false);
      }),
    [],
  );
  useEffect(() => {
    const unsub = useJarvis.subscribe((s, prev) => {
      if (s.voiceState !== prev.voiceState && s.voiceState === "listening") {
        setFresh(false);
        lastActivity.current = Date.now();
      }
    });
    return unsub;
  }, []);

  // The exchange on screen is fetched again after a reconnect (store.resyncConversations).
  useEffect(() => (liveId ? watchConversation(liveId) : undefined), [liveId]);

  // Level stream only while visible.
  useEffect(() => {
    void native.setLevelStream(visible);
  }, [visible]);

  // Auto-hide when shown passively (voice) and the exchange is over.
  useEffect(() => {
    if (!visible || !isTauri) return;
    const busy = voiceState !== "idle" && voiceState !== "off";
    if (busy || confirms.length || text || files.files.length || isStreaming || document.hasFocus()) return;
    const t = setTimeout(() => {
      if (!document.hasFocus() && Date.now() - lastActivity.current > AUTO_HIDE_MS - 100) hide();
    }, AUTO_HIDE_MS);
    return () => clearTimeout(t);
  }, [visible, voiceState, confirms.length, text, files.files.length, isStreaming, hide]);

  // ── auto-size the native window to the panel ──
  useLayoutEffect(() => {
    const el = panelRef.current;
    if (!visible || !el) return;
    let last = 0;
    const ro = new ResizeObserver(() => {
      const h = Math.ceil(el.getBoundingClientRect().height) + PANEL_MARGIN * 2;
      if (h !== last) {
        last = h;
        void native.resizeOverlay(h);
      }
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [visible]);

  // ── keyboard ──
  const escape = useEffectEvent((source: "native" | "dom") => {
    // Native Esc is only claimed while the window is on screen, even if React hasn't caught up yet.
    if (!visible && source === "dom") return;
    const at = performance.now();
    const last = lastEscape.current;
    // A focus change can hand Escape from one listener to the other during the same press.
    if (last && last.source !== source && at - last.at < 75) return;
    lastEscape.current = { source, at };
    if (text) {
      edit("");
      return;
    }
    if (files.files.length) {
      files.clear();
      return;
    }
    if (voiceState !== "idle" && voiceState !== "off") void native.audioCancel();
    hide();
  });
  const onKey = useEffectEvent((e: KeyboardEvent) => {
    if (!visible || e.defaultPrevented || e.repeat || e.isComposing) return;
    if (e.key === "Escape" && !e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey) {
      e.preventDefault();
      escape("dom");
    } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "n") {
      e.preventDefault();
      newChat();
    } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "d") {
      e.preventDefault();
      void native.openDashboard();
      hide();
    }
  });
  useEffect(() => {
    const handler = (e: KeyboardEvent) => onKey(e);
    const unlisten = onNative("overlay-escape", () => escape("native"));
    window.addEventListener("keydown", handler);
    return () => {
      unlisten();
      window.removeEventListener("keydown", handler);
    };
  }, []);

  const newChat = () => {
    setFresh(true);
    useJarvis.setState({ liveConversationId: null });
    inputRef.current?.focus();
  };

  const send = async () => {
    const value = text.trim();
    if ((!value && !files.files.length) || sending) return;
    if (value) history.push(value);
    const draft = draftVersion.current;
    const sentFiles = files.files.map((f) => f.key);
    setSending(true);
    setFresh(false);
    lastActivity.current = Date.now();
    // liveId is whichever conversation last had a message anywhere (dashboard thread, briefing, routine, phone).
    // It used to be continued however old it was (both branches of the old test returned it), so the popup kept
    // appending to one long thread and every local turn re-read its whole history.
    const continueId = fresh ? undefined : continueTarget(liveId, Math.max(conv?.updatedAt ?? 0, exchange.user?.createdAt ?? 0, ...exchange.replies.map((m) => m.createdAt)));
    try {
      const uploads = sentFiles.length ? await files.collect() : undefined;
      const res = await rpc(
        "chat.send",
        {
          conversationId: continueId,
          text: value,
          source: "desktop-text",
          clientTurnId: turnIds.next(sentFiles.length ? JSON.stringify([value, sentFiles]) : value),
          ...(uploads ? { files: uploads } : {}),
        },
        uploads ? 120_000 : undefined,
      );
      turnIds.done();
      useJarvis.setState({ liveConversationId: res.conversationId });
      files.clear(sentFiles);
      if (draftVersion.current === draft) setText("");
    } catch (e) {
      toast({ title: "Message not sent", body: e instanceof Error ? e.message : String(e), level: "error" });
    } finally {
      setSending(false);
    }
  };

  const stop = () => {
    if (liveId) void rpc("chat.cancel", { conversationId: liveId }).catch(() => {});
    void rpc("voice.stop", {}).catch(() => {});
    void native.audioCancel();
  };

  const onInputKey = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      void send();
    } else if (e.key === "ArrowUp" && (text === "" || history.browsing) && !text.includes("\n")) {
      const prev = history.prev(text);
      if (prev != null) {
        e.preventDefault();
        edit(prev);
      }
    } else if (e.key === "ArrowDown" && history.browsing) {
      e.preventDefault();
      edit(history.next() ?? "");
    }
  };

  // Grow the textarea with its content (max 5 lines).
  useLayoutEffect(() => {
    const el = inputRef.current;
    if (!el) return;
    el.style.height = "0px";
    el.style.height = `${Math.min(el.scrollHeight, 5 * 24)}px`;
  }, [text]);

  const holdPtt = (down: boolean) => {
    if (isTauri) void native.ptt(down);
    else void rpc("voice.ptt", { down }).catch(() => {});
    useJarvis.setState({ pttDown: down });
  };
  /** The talk button is held here (not the hotkey); let go if the pointer is lost or the connection drops. */
  const holding = useRef(false);
  const press = (down: boolean) => {
    if (holding.current === down) return;
    holding.current = down;
    holdPtt(down);
  };
  useEffect(() => {
    if (conn !== "connected" && holding.current) press(false);
  }, [conn]); // eslint-disable-line react-hooks/exhaustive-deps

  const orbState = conn !== "connected" ? "disconnected" : pttDown && voiceState === "idle" ? "listening" : voiceState;
  // Problems show only once they've lasted a moment (useCoreDown), so a quick reconnect doesn't flash.
  const statusText = problem
    ? down
      ? `${down.title} · ${fmtElapsed(down.forMs)}`
      : "Connecting"
    : orbState === "listening"
      ? "Listening"
      : orbState === "transcribing"
        ? "Transcribing"
        : orbState === "thinking"
          ? "Thinking"
          : orbState === "speaking"
            ? "Speaking"
            : settings?.voice.enabled === false
              ? "Voice is off"
              : alwaysOn
                ? "Always listening"
              : settings?.voice.wakeWord
                ? `Say “Hey ${wakeWordName(settings.persona.name || "Argus")}”`
                : "Ready";
  const busy = isStreaming || voiceState === "thinking" || voiceState === "speaking";
  const placeholder = voiceActive ? "" : down ? "Offline: can't send until Argus is back" : `Ask ${settings?.persona.name || "Argus"} anything`;

  return (
    <div className="overlay-root">
      <div ref={panelRef} className={cx("overlay", hasContent && "has-content", voiceActive && "is-voice")}>
        <div className="overlay__row">
          <button
            type="button"
            className={cx("overlay__orb", hold.holding && "is-holding", alwaysOn && "is-always")}
            disabled={conn !== "connected"}
            aria-label={busy ? "Stop" : voiceActive ? "Stop listening" : settings?.voice.enabled === false ? "Type a message" : "Talk"}
            aria-description={alwaysOn ? "Hold to stop always listening" : "Hold to keep listening without the wake word"}
            aria-keyshortcuts="Shift+Enter"
            {...hold.handlers}
            onClick={hold.click(() => {
              if (busy) stop();
              else if (voiceActive) void rpc("voice.stop", {}).catch(() => {});
              else if (settings?.voice.enabled === false) inputRef.current?.focus();
              else void rpc("voice.listen", {}).catch(() => {});
            })}
          >
            <Orb size={88} paused={!visible} state={orbState} alwaysOn={alwaysOn} warm={confirms.length > 0} />
            <svg className="overlay__ring" viewBox="0 0 56 56" aria-hidden="true">
              <circle className="overlay__ring-always" cx={28} cy={28} r={27} pathLength={360} transform="rotate(-90 28 28)" />
              <circle className="overlay__ring-hold" cx={28} cy={28} r={27} pathLength={360} transform="rotate(-90 28 28)" />
            </svg>
          </button>
          <div className="overlay__input">
            {voiceActive && !text ? (
              <div className="overlay__transcript" aria-live="polite">
                {transcript?.text ? (
                  <span className={cx(!transcript.final && "is-partial")}>{transcript.text}</span>
                ) : (
                  <span className="overlay__listening">{orbState === "transcribing" ? "Transcribing" : "Listening"}</span>
                )}
              </div>
            ) : null}
            <textarea
              ref={inputRef}
              rows={1}
              value={text}
              placeholder={placeholder}
              aria-label="Message Argus"
              className={cx(voiceActive && !text && "is-hidden")}
              onChange={(e) => {
                edit(e.target.value);
                history.reset();
              }}
              onPaste={(e) => pasteFiles(e, files.add)}
              onKeyDown={onInputKey}
              disabled={conn !== "connected"}
              autoFocus
            />
          </div>
          <div className="overlay__actions">
            {busy && <IconButton label="Stop" title={queuedCount ? "Stop this reply. Queued messages still send." : "Stop"} icon={<Square size={14} fill="currentColor" />} onClick={stop} className="overlay__stop" />}
            {hasDraft ? (
              <IconButton
                label={isStreaming ? "Queue message (sent when this reply finishes)" : "Send"}
                icon={sending ? <Spinner size={15} /> : <ArrowUp size={17} strokeWidth={2} />}
                disabled={conn !== "connected"}
                onClick={() => void send()}
                className="overlay__send"
              />
            ) : busy ? null : (
              <IconButton
                label="Hold to talk"
                icon={<Mic size={17} />}
                active={pttDown}
                disabled={conn !== "connected" || settings?.voice.enabled === false}
                onPointerDown={(e) => {
                  e.currentTarget.setPointerCapture(e.pointerId);
                  press(true);
                }}
                onPointerUp={() => press(false)}
                onPointerCancel={() => press(false)}
                onLostPointerCapture={() => press(false)}
              />
            )}
          </div>
        </div>
        <PendingFiles files={files.files} onRemove={files.remove} className="overlay__files" />
        {dragging && <DropVeil />}

        {hasContent && (
          <div className="overlay__body">
            {showExchange && (
              <div className="overlay__exchange">
                {exchange.user && <p className="overlay__you selectable">{exchange.user.text}</p>}
                {exchange.replies.map((m) => (
                  <div key={m.id} className="overlay__reply">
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
                <QueuedList conversationId={liveId} showMeta />
              </div>
            )}
            {confirms.map((c) => (
              <ConfirmCard key={c.confirmId} req={c} compact autoFocus={visible} />
            ))}
          </div>
        )}

        {/* A failed send, approval or setting: the dashboard's corner toasts don't fit this small window. */}
        <Toasts inline />

        <footer className="overlay__foot">
          <span className={cx("overlay__state", `is-${orbState}`, down && "is-problem")} title={down?.detail ?? undefined}>
            <span className="overlay__state-dot" />
            <span className="overlay__state-text">{statusText}</span>
            {!problem && modelName && <span className="overlay__model mono">{modelName}</span>}

          </span>
          <span className="overlay__hints">
            {down && <CoreActions />}
            {showExchange && (
              <button className="overlay__hint-btn" onClick={newChat} title="New chat (Ctrl+N)">
                <Plus size={13} /> New chat
              </button>
            )}
            {!down && (
              <button
                className="overlay__hint-btn"
                onClick={() => {
                  void native.openDashboard();
                  hide();
                }}
              >
                <LayoutDashboard size={13} /> Dashboard
              </button>
            )}
            <button className="overlay__hint-btn" onClick={hide} title="Close (Esc)">
              Close
            </button>
          </span>
        </footer>
      </div>
    </div>
  );
}

/** Desktop-wide side effects that must run even when the dashboard is closed (overlay is always alive). */
export function useOverlaySideEffects() {
  const settings = useJarvis((s) => s.settings);
  const setup = useJarvis((s) => s.setup);
  const opened = useRef(false);

  useEffect(() => {
    if (!settings) return;
    void native.setTrayListening(settings.voice.enabled);
  }, [settings?.voice.enabled]);

  const gaming = gamingMode(settings);
  useEffect(() => {
    if (settings) void native.setTrayGaming(gaming);
  }, [gaming, !!settings]); // eslint-disable-line react-hooks/exhaustive-deps

  // Always-on listening: the tray's tick and tooltip follow it (off while core is away).
  const alwaysOn = useJarvis((s) => s.alwaysOn && s.conn === "connected");
  useEffect(() => {
    void native.setTrayAlwaysOn(alwaysOn);
  }, [alwaysOn]);

  useEffect(() => {
    if (!settings) return;
    native.setHotkeys(settings.voice.overlayHotkey, settings.voice.pushToTalkHotkey).catch((e) =>
      native.notify("Shortcut unavailable", `${String(e)}. Choose another in Settings.`),
    );
  }, [settings?.voice.overlayHotkey, settings?.voice.pushToTalkHotkey]);

  useEffect(() => {
    if (!settings) return;
    void native.setAudioDevices(settings.voice.inputDevice ?? null, settings.voice.outputDevice ?? null).catch(() => {});
  }, [settings?.voice.inputDevice, settings?.voice.outputDevice]);

  useEffect(() => {
    if (setup && !setup.onboarded && !opened.current) {
      opened.current = true;
      void native.openDashboard();
    }
  }, [setup?.onboarded]);

  useEffect(
    () =>
      onNative("tray-action", (a) => {
        // The popup is usually hidden when the tray is used, so a failure is a system notification.
        if (a.action === "listening")
          void patchSettings({ voice: { enabled: a.enabled } }, { onError: (m) => void native.notify(a.enabled ? "Couldn't turn listening on" : "Couldn't turn listening off", m) });
        else if (a.action === "alwaysOn")
          // The menu ticked itself; put it back if core couldn't switch.
          void setAlwaysOn(a.enabled, (title, body) => void native.notify(title, body)).then((on) => void native.setTrayAlwaysOn(on));
        else if (a.action === "gaming")
          void patchSettings({ gamingMode: a.enabled }, { onError: (m) => void native.notify(a.enabled ? "Couldn't turn gaming mode on" : "Couldn't turn gaming mode off", m) });
        else if (a.action === "unload") {
          rpc("llm.unload", {}, 30_000)
            .then((r) => (r.busy ? native.notify("Argus is replying", "Stop and unload from Home.") : native.notify("Model unloaded", "It loads again when you talk to Argus.")))
            .catch((e) => void native.notify("Couldn't unload", String(e instanceof Error ? e.message : e)));
        } else if (a.action === "briefing") {
          rpc("briefing.run", {})
            .then((r) => useJarvis.setState({ liveConversationId: r.conversationId }))
            .catch((e) => void native.notify("Briefing unavailable", String(e instanceof Error ? e.message : e)));
        } else if (a.action === "chrome") {
          openBrowserWindow().catch((e) => void native.notify("Couldn't open the browser", String(e instanceof Error ? e.message : e)));
        }
      }),
    [],
  );
}
