import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { AppWindow, BellPlus, BellOff, BookOpen, Cpu, Eclipse, FolderOpen, Gamepad2, Globe, Keyboard, LayoutGrid, MessageSquare, MessageSquarePlus, MessageSquareText, Mic, MicOff, Ear, RotateCw, Search, Settings2, Sparkles, Square, Sun } from "lucide-react";
import { toggleAlwaysOn } from "@/lib/alwayson";
import { NAV, useNav } from "@/dashboard/Dashboard";
import { SETTINGS_SECTIONS, SETTING_ENTRIES, matchScore as score, sectionById } from "@/dashboard/settings/catalog";
import { requestNewReminder } from "@/dashboard/Activity";
import { openJarvisChrome } from "@/dashboard/settings/Chrome";
import { openJarvisBrowser } from "@/dashboard/settings/Browser";
import { gamingMode } from "@/lib/compat";
import { SCENE_LIST } from "@/scenes/scenes";
import { LOOKS, setLook, useLook } from "@/looks/look";
import { patchSettings, rpc, rpcSafe, toast, useJarvis } from "@/lib/store";
import { useGuide } from "@/lib/guide";
import { useBrowsesElsewhere } from "@/lib/appBrowser";
import { native } from "@/lib/native";
import { TurnIds } from "@/lib/turnId";
import { relativeTime } from "@/lib/format";
import { Snippet, useChatSearch } from "./ChatSearch";
import { cx, useFocusTrap } from "./ui";
import { openShortcuts } from "./Shortcuts";

/** clientTurnId for "Ask Argus" sends (asking the same thing again after a failure reuses it). */
const askTurnIds = new TurnIds();

interface Item {
  id: string;
  group: "Ask" | "Actions" | "Go to" | "Guide" | "Chats" | "Settings" | "Themes" | "In messages";
  label: string;
  hint?: string;
  /** Its keyboard shortcut, shown on the right ("Ctrl+N"). */
  keys?: string;
  /** Second line (a search snippet). */
  detail?: ReactNode;
  keywords?: string;
  icon: ReactNode;
  run: () => void;
}

export function CommandPalette() {
  const [open, setOpen] = useState(false);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.isComposing || !e.ctrlKey || e.altKey || e.shiftKey || e.key.toLowerCase() !== "k") return;
      if (document.querySelector('[role="dialog"][aria-modal="true"]:not(.palette)')) return;
      e.preventDefault();
      setOpen((v) => !v);
    };
    const onOpen = () => setOpen(true);
    window.addEventListener("keydown", onKey);
    window.addEventListener("jarvis:palette", onOpen);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("jarvis:palette", onOpen);
    };
  }, []);
  if (!open) return null;
  return createPortal(<PaletteDialog onClose={() => setOpen(false)} />, document.body);
}

function PaletteDialog({ onClose }: { onClose: () => void }) {
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLUListElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  // Tab stays in the palette and Esc closes it wherever focus is (it used to stop working after a Tab).
  useFocusTrap(panelRef, true, onClose);
  const conversations = useJarvis((s) => s.conversations);
  const settings = useJarvis((s) => s.settings);
  const conn = useJarvis((s) => s.conn);
  const alwaysOn = useJarvis((s) => s.alwaysOn);
  const noBrowser = !!useBrowsesElsewhere();
  const go = useNav((s) => s.go);
  const openChat = useNav((s) => s.openChat);
  const guide = useGuide((s) => s.guide);
  const name = settings?.persona.name || "Argus";
  const search = useChatSearch(query, { limit: 8, delay: 160 });

  const look = useLook();
  const items = useMemo(() => {
    const done = (fn: () => void) => () => {
      onClose();
      fn();
    };
    const voiceOn = settings?.voice.enabled !== false;
    const gaming = settings ? gamingMode(settings) : false;
    const quietUntil = settings?.announce?.quietHours?.until;
    const quiet = !!quietUntil && quietUntil > Date.now();
    const fail = (title: string) => (e: unknown) => toast({ title, body: e instanceof Error ? e.message : String(e), level: "error" });
    const all: Item[] = [
      { id: "new", group: "Actions", label: "New chat", keys: "Ctrl+N", keywords: "start conversation", icon: <MessageSquarePlus size={15} />, run: done(() => openChat(null)) },
      {
        id: "stop",
        group: "Actions",
        label: "Stop speaking",
        keywords: "quiet shut up cancel voice interrupt",
        icon: <Square size={14} />,
        run: done(() => {
          void rpc("voice.stop", {}).catch(() => {});
          void native.audioCancel().catch(() => {});
        }),
      },
      {
        id: "listening",
        group: "Actions",
        label: voiceOn ? "Stop listening" : "Start listening",
        hint: voiceOn ? "Wake word and push-to-talk off" : "Wake word and push-to-talk on",
        keywords: "voice microphone mic wake word listening on off mute",
        icon: voiceOn ? <MicOff size={15} /> : <Mic size={15} />,
        run: done(() => void patchSettings({ voice: { enabled: !voiceOn } })),
      },
      ...(voiceOn && conn === "connected"
        ? [
            {
              id: "always-on",
              group: "Actions" as const,
              label: alwaysOn ? "Stop always listening" : "Keep listening",
              hint: alwaysOn ? "Back to the wake word and push-to-talk" : `Everything said near this PC goes to ${name}, no wake word`,
              keywords: "always on listening continuous conversation hands free wake word open mic stay awake sleep",
              icon: <Ear size={15} />,
              run: done(() => void toggleAlwaysOn()),
            },
          ]
        : []),
      {
        id: "gaming",
        group: "Actions",
        label: gaming ? "Turn gaming mode off" : "Turn gaming mode on",
        hint: "Local model on the CPU, the graphics card free",
        keywords: "games gpu cpu performance",
        icon: <Gamepad2 size={15} />,
        run: done(() => void patchSettings({ gamingMode: !gaming })),
      },
      {
        id: "quiet",
        group: "Actions",
        label: quiet ? "End quiet time" : "Quiet for an hour",
        hint: quiet ? `Quiet until ${new Date(quietUntil!).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}` : "No speaking up, no wake word",
        keywords: "do not disturb focus silence mute notifications quiet hours",
        icon: <BellOff size={15} />,
        run: done(() => void patchSettings({ announce: { quietHours: { until: (quiet ? null : Date.now() + 3_600_000) as unknown as number } } })),
      },
      {
        id: "reminder",
        group: "Actions",
        label: "Add a reminder",
        keywords: "timer routine remind new",
        icon: <BellPlus size={15} />,
        run: done(() => {
          requestNewReminder();
          go("activity");
        }),
      },
      {
        id: "unload",
        group: "Actions",
        label: "Unload the local model",
        hint: "Frees its memory until it's needed",
        keywords: "vram gpu memory llm qwen free",
        icon: <Cpu size={15} />,
        run: done(() =>
          void rpc("llm.unload", {}, 30_000)
            .then((r) => toast(r.busy ? { title: "Argus is replying", body: "Stop the reply, then unload.", level: "warning" } : { title: "Model unloaded", body: "It loads again when it's needed.", level: "success" }))
            .catch(fail("Couldn't unload")),
        ),
      },
      {
        id: "restart",
        group: "Actions",
        label: "Restart Argus",
        keywords: "reload engine fix stuck",
        icon: <RotateCw size={15} />,
        run: done(() => void native.restartCore().catch(fail("Couldn't restart Argus"))),
      },
      { id: "logs", group: "Actions", label: "Open logs", keywords: "folder debug files", icon: <FolderOpen size={15} />, run: done(() => void native.openLogsDir().catch(fail("Couldn't open the logs"))) },
      { id: "keys", group: "Actions", label: "Keyboard shortcuts", keys: "?", keywords: "hotkeys keys help", icon: <Keyboard size={15} />, run: done(() => openShortcuts()) },
      {
        id: "brief",
        group: "Actions",
        label: "Brief me",
        hint: "Weather, schedule, reminders and headlines",
        keywords: "briefing morning summary today",
        icon: <Sun size={15} />,
        run: done(() => {
          void rpcSafe("briefing.run", {}, "Couldn't start the briefing").then((r) => r && openChat(r.conversationId));
        }),
      },
      {
        id: "agentwall",
        group: "Actions",
        label: "Agent wall",
        hint: "The coding agents at work, fullscreen",
        keywords: "agents coding t3 claude codex subagents diff",
        icon: <LayoutGrid size={15} />,
        run: done(() => void native.openAgentWall().catch(() => {})),
      },
      // Not on a PC connected to a main PC: Argus browses on the main PC.
      ...(noBrowser
        ? []
        : [
            {
              id: "browser",
              group: "Actions" as const,
              label: "Open the browser",
              hint: "The browser you and Argus share",
              keywords: "browser web tabs sign in sites internet built-in in-app",
              icon: <AppWindow size={15} />,
              run: done(() => void openJarvisBrowser()),
            },
          ]),
      {
        id: "chrome",
        group: "Actions",
        label: "Open Argus's Chrome",
        hint: "The Chrome Argus used before its own browser",
        keywords: "chrome tabs sign in sites",
        icon: <Globe size={15} />,
        run: done(() => void openJarvisChrome()),
      },
      {
        id: "guide",
        group: "Go to",
        label: "Guide",
        hint: "How everything in Argus works",
        keywords: "help manual tutorial how to instructions docs learn",
        keys: "F1",
        icon: <BookOpen size={15} />,
        run: done(() => go("guide")),
      },
      ...(guide?.chapters ?? []).map<Item>((c) => ({
        id: `guide-${c.id}`,
        group: "Guide",
        label: c.title,
        hint: c.group,
        keywords: `guide help how ${c.summary}`,
        icon: <BookOpen size={15} />,
        run: done(() => {
          useGuide.getState().open(c.id);
          go("guide");
        }),
      })),
      ...NAV.map<Item>((n, i) => {
        const Icon = n.icon;
        return { id: `go-${n.id}`, group: "Go to", label: n.label, keys: `Ctrl+${i + 1}`, icon: <Icon size={15} />, run: done(() => go(n.id)) };
      }),
      ...SETTINGS_SECTIONS.map<Item>((s) => {
        const Icon = s.icon;
        return { id: `set-${s.id}`, group: "Settings", label: s.label, keywords: `settings ${s.keywords}`, icon: <Icon size={15} />, run: done(() => go("settings", s.id)) };
      }),
      ...SETTING_ENTRIES.map<Item>((e) => ({
        id: `setting-${e.section}-${e.label}`,
        group: "Settings",
        label: e.label,
        hint: sectionById(e.section)?.label,
        keywords: `settings ${e.keywords ?? ""}`,
        icon: <Settings2 size={15} />,
        run: done(() => go("settings", e.section, e.label)),
      })),
      ...LOOKS.map<Item>((l) => ({
        id: `look-${l.id}`,
        group: "Themes",
        label: `${l.name} look`,
        hint: l.id === look ? "Current" : undefined,
        keywords: "look appearance theme eclipse classic 3d",
        icon: <Eclipse size={15} />,
        run: done(() => setLook(l.id)),
      })),
      // Eclipse has colours of its own, so a theme would change nothing there.
      ...(look === "eclipse" ? [] : SCENE_LIST).map<Item>((sc) => ({
        id: `theme-${sc.id}`,
        group: "Themes",
        label: `${sc.name} theme`,
        hint: settings?.appearance?.scene === sc.id || (!settings?.appearance?.scene && sc.id === "void") ? "Current" : undefined,
        keywords: "theme appearance colour color",
        icon: <span className="palette__swatch" style={{ background: sc.swatch.bg, boxShadow: `inset 0 0 0 1px ${sc.swatch.accent}55, 0 0 10px ${sc.swatch.glow}` }} />,
        run: done(() => void patchSettings({ appearance: { scene: sc.id, orb: sc.orb } })),
      })),
      ...conversations.slice(0, 200).map<Item>((c) => ({
        id: `chat-${c.id}`,
        group: "Chats",
        label: c.title || "Untitled chat",
        hint: c.settledAt ? "Settled" : undefined,
        icon: <MessageSquare size={15} />,
        run: done(() => openChat(c.id)),
      })),
    ];
    const q = query.trim();
    if (!q) {
      // Default view: actions, places and the five most recent chats.
      const first = new Set(["new", "brief", "agentwall", "stop", "reminder", "keys"]);
      return all.filter((i) => (i.group === "Actions" && first.has(i.id)) || i.group === "Go to" || (i.group === "Chats" && conversations.slice(0, 5).some((c) => `chat-${c.id}` === i.id)));
    }
    const ranked = all
      .map((i) => ({ i, s: Math.max(score(q, i.label), i.keywords ? score(q, i.keywords) * 0.6 : 0) }))
      .filter((x) => x.s > 0)
      .sort((a, b) => b.s - a.s)
      .slice(0, 30)
      .map((x) => x.i);
    const ask: Item = {
      id: "ask",
      group: "Ask",
      label: `Ask ${name}: ${q}`,
      icon: <Sparkles size={15} />,
      run: done(() => {
        if (conn !== "connected") return toast({ title: `${name} isn't connected yet`, level: "warning" });
        void rpc("chat.send", { text: q, source: "desktop-text", clientTurnId: askTurnIds.next(q) })
          .then((r) => {
            askTurnIds.done();
            openChat(r.conversationId);
          })
          .catch((e) => toast({ title: "Message not sent", body: e instanceof Error ? e.message : String(e), level: "error" }));
      }),
    };
    // Chats found by what was said in them (not already listed by title).
    const listed = new Set(ranked.map((i) => i.id));
    const found = search.hits
      .filter((h) => !listed.has(`chat-${h.conversation.id}`))
      .map<Item>((h) => ({
        id: `found-${h.conversation.id}`,
        group: "In messages",
        label: h.conversation.title || "Untitled chat",
        hint: relativeTime(h.conversation.updatedAt),
        detail: h.snippet ? <Snippet text={h.snippet.text} ranges={h.snippet.ranges} /> : undefined,
        icon: <MessageSquareText size={15} />,
        run: done(() => openChat(h.conversation.id, h.messageId)),
      }));
    return [...(ranked.length && score(q, ranked[0]!.label) >= 100 ? [...ranked, ask] : [ask, ...ranked]), ...found];
  }, [query, conversations, settings, conn, alwaysOn, noBrowser, name, go, openChat, onClose, search.hits, guide, look]);

  useEffect(() => setActive(0), [query]);
  useEffect(() => {
    listRef.current?.querySelector<HTMLElement>(`[data-index="${active}"]`)?.scrollIntoView({ block: "nearest" });
  }, [active]);

  const onKey = (e: React.KeyboardEvent) => {
    if (e.key === "ArrowDown") {
      e.preventDefault();
      setActive((a) => Math.min(items.length - 1, a + 1));
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setActive((a) => Math.max(0, a - 1));
    } else if (e.key === "Enter" && !e.nativeEvent.isComposing) {
      e.preventDefault();
      items[active]?.run();
    }
  };

  let lastGroup = "";
  return (
    <div className="palette-scrim" onPointerDown={(e) => e.target === e.currentTarget && onClose()}>
      <div ref={panelRef} className="palette" role="dialog" aria-modal="true" aria-label="Command palette" onKeyDown={onKey}>
        <div className="palette__search">
          <Search size={16} />
          <input
            ref={inputRef}
            data-autofocus
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={`Search, jump to a chat, or ask ${name}`}
            aria-label="Search commands"
            aria-controls="palette-list"
            aria-activedescendant={items[active] ? `palette-${items[active]!.id}` : undefined}
            spellCheck={false}
          />
        </div>
        <ul className="palette__list" id="palette-list" role="listbox" ref={listRef}>
          {items.map((it, i) => {
            const head = it.group !== lastGroup ? it.group : null;
            lastGroup = it.group;
            return (
              <li key={it.id} role="presentation">
                {head && head !== "Ask" && <div className="palette__group">{head}</div>}
                <div
                  id={`palette-${it.id}`}
                  role="option"
                  aria-selected={i === active}
                  data-index={i}
                  className={cx("palette__item", i === active && "is-active", it.group === "Ask" && "palette__item--ask", it.detail != null && "palette__item--tall")}
                  onPointerMove={() => setActive(i)}
                  onClick={it.run}
                >
                  <span className="palette__icon">{it.icon}</span>
                  {it.detail != null ? (
                    <span className="palette__text">
                      <span className="palette__label">{it.label}</span>
                      <span className="palette__detail">{it.detail}</span>
                    </span>
                  ) : (
                    <span className="palette__label">{it.label}</span>
                  )}
                  {it.hint && <span className="palette__hint">{it.hint}</span>}
                  {it.keys && <span className="palette__keys">{it.keys}</span>}
                </div>
              </li>
            );
          })}
          {!items.length && <li className="palette__empty">Nothing matches.</li>}
        </ul>
      </div>
    </div>
  );
}

