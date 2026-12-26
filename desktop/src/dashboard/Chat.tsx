import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { ArrowUp, BadgeCheck, Check, CheckCheck, ChevronRight, ClipboardCopy, Clock, Cpu, MessageSquare, PanelLeft, Paperclip, Pencil, Pin, PinOff, Plus, RotateCcw, Search, Sparkles, Square, Trash2 } from "lucide-react";
import { createPortal } from "react-dom";
import type { ChatMessage, ConversationSearchHit, ConversationSummary } from "@jarvis/protocol";
import { ConfirmCard, announceRetry, DropVeil, MessageView, PendingFiles, QueuedList, type MessageActions } from "@/components/chat";
import { pasteFiles, useAttachments, useFileDrop } from "@/lib/attachments";
import { ModelPicker, type ModelChoice } from "@/components/ModelPicker";
import { effectiveChoice, modelLabel } from "@/lib/models";
import { Button, Empty, IconButton, MenuButton, Skeleton, Spinner, cx, type MenuItem } from "@/components/ui";
import { dayBucket, greeting, relativeTime } from "@/lib/format";
import { isTauri, native } from "@/lib/native";
import { NEW_CHAT_DRAFT, completeConversation, loadConversation, loadMoreConversations, rpc, rpcSafe, sendingCount, setDraftText, toast, useJarvis, warmChat, watchConversation } from "@/lib/store";
import { Snippet, useChatSearch } from "@/components/ChatSearch";
import { sendDraft } from "@/lib/sendDraft";
import { useNav } from "./Dashboard";
import { useCoreDown } from "@/components/shell";

const SUGGESTIONS = [
  "What's on my plate today?",
  "How are my T3 coding threads doing?",
  "How's the PC holding up?",
  "Will I need a jacket this weekend?",
];

export function ChatView() {
  const conversations = useJarvis((s) => s.conversations);
  const loaded = useJarvis((s) => s.conversationsLoaded);
  const [selected, setSelected] = useState<string | null>(() => {
    try {
      return sessionStorage.getItem("jarvis.chat.selected");
    } catch {
      return null;
    }
  });
  const [filter, setFilter] = useState("");
  const [listOpen, setListOpen] = useState(() => {
    try {
      return localStorage.getItem("jarvis.chat.listHidden") !== "1";
    } catch {
      return true;
    }
  });
  const searchRef = useRef<HTMLInputElement>(null);
  const toggleList = () => {
    setListOpen(!listOpen);
    if (!listOpen) requestAnimationFrame(() => searchRef.current?.focus());
    try {
      localStorage.setItem("jarvis.chat.listHidden", listOpen ? "1" : "0");
    } catch {
      /* Keep the choice for this visit even when storage is unavailable. */
    }
  };
  /** A message to scroll to and flash once its chat is open (from a search result). */
  const [focus, setFocus] = useState<{ messageId: string; n: number } | null>(null);
  const composerRef = useRef<HTMLTextAreaElement>(null);

  const chatRequest = useNav((s) => s.chatRequest);
  useEffect(() => {
    if (!chatRequest) return;
    setSelected(chatRequest.id);
    setFocus(chatRequest.messageId ? { messageId: chatRequest.messageId, n: chatRequest.n } : null);
  }, [chatRequest]);
  const select = useCallback((id: string | null) => {
    setFocus(null);
    setSelected(id);
  }, []);
  const newChat = useCallback(() => {
    select(null);
    requestAnimationFrame(() => composerRef.current?.focus());
  }, [select]);
  const openHit = useCallback((h: ConversationSearchHit) => {
    setSelected(h.conversation.id);
    setFocus(h.messageId ? { messageId: h.messageId, n: Date.now() } : null);
  }, []);

  useEffect(() => {
    useNav.setState({ chatSelected: selected });
    try {
      if (selected) sessionStorage.setItem("jarvis.chat.selected", selected);
      else sessionStorage.removeItem("jarvis.chat.selected");
    } catch {
      /* ignore */
    }
  }, [selected]);

  // If the selected conversation disappears (deleted elsewhere), fall back to a new chat. Only once it
  // has been listed: a conversation created by this view's first message is selected right away, before
  // the core's conversation.updated event adds it to the list.
  const listed = useRef(new Set<string>());
  const checkedRestore = useRef(false);
  useEffect(() => {
    if (!loaded || !selected) return;
    const present = conversations.some((c) => c.id === selected);
    if (present) listed.current.add(selected);
    const restoredStale = !checkedRestore.current && !present && !listed.current.has(selected) && !fresh.current.has(selected);
    checkedRestore.current = true;
    if (restoredStale || (!present && listed.current.has(selected))) setSelected(null);
  }, [loaded, conversations, selected]);
  /** Conversations this view just created (not listed yet). */
  const fresh = useRef(new Set<string>());

  useEffect(() => () => useNav.setState({ chatSelected: null }), []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.ctrlKey && !e.shiftKey && e.key.toLowerCase() === "n") {
        e.preventDefault();
        newChat();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [newChat]);

  const [pinned, open, settled] = useMemo(() => {
    const q = filter.trim().toLowerCase();
    const list = q ? conversations.filter((c) => c.title.toLowerCase().includes(q)) : conversations;
    // Pinned chats stay at the top (newest pin first), settled or not.
    const pins = list.filter((c) => c.pinnedAt).sort((a, b) => (b.pinnedAt ?? 0) - (a.pinnedAt ?? 0));
    const rest = list.filter((c) => !c.pinnedAt);
    return [pins, rest.filter((c) => !c.settledAt), rest.filter((c) => !!c.settledAt)];
  }, [conversations, filter]);
  // Chats found by what was said in them (titles already listed above aren't repeated).
  const search = useChatSearch(filter);
  const found = useMemo(() => {
    const shown = new Set([...pinned, ...open, ...settled].map((c) => c.id));
    return search.hits.filter((h) => !shown.has(h.conversation.id));
  }, [search.hits, pinned, open, settled]);

  return (
    <div className={cx("chat", !listOpen && "chat--focused")}>
      {/* Keep search results and the list's scroll position when focusing on a thread. */}
      <aside id="chat-list" className="chat__list" aria-label="Conversations" hidden={!listOpen}>
        <div className="chat__list-head">
          <h1 className="view-title chat__title">Chats</h1>
          <Button size="sm" variant="ghost" icon={<Plus size={15} />} onClick={newChat} title="New chat (Ctrl+N)">
            New
          </Button>
        </div>
        <div className="chat__search">
          <Search size={14} className="chat__search-icon" />
          <input
            ref={searchRef}
            placeholder="Search chats"
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Escape" && filter) {
                e.stopPropagation();
                setFilter("");
              }
            }}
            aria-label="Search chats"
          />
          {search.pending && (
            <span className="chat__search-spin">
              <Spinner size={12} />
            </span>
          )}
        </div>
        <ConversationList
          pinned={pinned}
          items={open}
          settled={settled}
          found={found}
          searching={search.pending}
          loaded={loaded}
          selected={selected}
          onSelect={select}
          onOpenHit={openHit}
          filtering={!!filter.trim()}
        />
      </aside>
      <Thread
        key={selected ?? "new"}
        id={selected}
        focus={focus}
        listOpen={listOpen}
        onToggleList={toggleList}
        onNewChat={newChat}
        onCreated={(id) => {
          fresh.current.add(id);
          // A delayed acknowledgement mustn't take the user away from another chat.
          setSelected((current) => current ?? id);
        }}
        composerRef={composerRef}
      />
    </div>
  );
}

function readSettledOpen(): boolean {
  try {
    return localStorage.getItem("jarvis.chat.settledOpen") === "1";
  } catch {
    return false;
  }
}

function ConversationList({
  pinned,
  items,
  settled,
  found,
  searching,
  loaded,
  selected,
  onSelect,
  onOpenHit,
  filtering,
}: {
  pinned: ConversationSummary[];
  items: ConversationSummary[];
  settled: ConversationSummary[];
  found: ConversationSearchHit[];
  searching: boolean;
  loaded: boolean;
  selected: string | null;
  onSelect: (id: string) => void;
  onOpenHit: (h: ConversationSearchHit) => void;
  filtering: boolean;
}) {
  const listRef = useRef<HTMLUListElement>(null);
  const hasMore = useJarvis((s) => s.conversationsMore);
  const more = hasMore && !filtering;
  const [showSettled, setShowSettled] = useState(readSettledOpen);
  const hover = useHoverCard();
  const toggleSettled = () =>
    setShowSettled((v) => {
      try {
        localStorage.setItem("jarvis.chat.settledOpen", v ? "0" : "1");
      } catch {
        /* ignore */
      }
      return !v;
    });
  if (!loaded) {
    return (
      <div className="chat__skeleton">
        <Skeleton lines={2} />
        <Skeleton lines={2} />
        <Skeleton lines={2} />
      </div>
    );
  }
  if (!pinned.length && !items.length && !settled.length && !found.length && !(filtering && searching)) {
    return (
      <p className="chat__list-empty">
        {filtering ? "No chats match that search." : "Your conversations with Argus, spoken or typed, collect here."}
      </p>
    );
  }
  const settledOpen = showSettled || (filtering && !items.length);
  let lastBucket = "";
  const onKey = (e: React.KeyboardEvent) => {
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
    e.preventDefault();
    const btns = [...(listRef.current?.querySelectorAll<HTMLButtonElement>(".conv__main") ?? [])];
    const i = btns.indexOf(document.activeElement as HTMLButtonElement);
    const next = btns[Math.max(0, Math.min(btns.length - 1, i + (e.key === "ArrowDown" ? 1 : -1)))];
    next?.focus();
    next?.click();
  };
  return (
    <>
      <ul className="chat__items" role="list" ref={listRef} onKeyDown={onKey} onScroll={hover.hide}>
        {pinned.length > 0 && (
          <li>
            <div className="chat__bucket"><Pin size={13} aria-hidden="true" /> Pinned</div>
            <ul role="list">
              {pinned.map((c) => (
                <li key={c.id}>
                  <ConversationItem c={c} active={c.id === selected} onSelect={() => onSelect(c.id)} hover={hover} />
                </li>
              ))}
            </ul>
          </li>
        )}
        {!items.length && !pinned.length && !filtering && <li className="chat__list-empty">Every chat is settled.</li>}
        {items.map((c) => {
          const bucket = dayBucket(c.updatedAt);
          const header = bucket !== lastBucket;
          lastBucket = bucket;
          return (
            <li key={c.id}>
              {header && <div className="chat__bucket">{bucket}</div>}
              <ConversationItem c={c} active={c.id === selected} onSelect={() => onSelect(c.id)} hover={hover} />
            </li>
          );
        })}
        {more && <MoreSentinel root={listRef} />}
        {settled.length > 0 && (
          <li className="chat__settled">
            <button className={cx("chat__settled-head", settledOpen && "is-open")} aria-expanded={settledOpen} onClick={toggleSettled}>
              <ChevronRight size={13} className="chat__settled-chev" />
              <span>Settled</span>
              <span className="num chat__settled-count">{settled.length}</span>
            </button>
            {settledOpen && (
              <ul role="list" className="chat__settled-list">
                {settled.map((c) => (
                  <li key={c.id}>
                    <ConversationItem c={c} active={c.id === selected} onSelect={() => onSelect(c.id)} hover={hover} />
                  </li>
                ))}
              </ul>
            )}
          </li>
        )}
        {filtering && found.length > 0 && (
          <li className={cx("chat__found", searching && "is-stale")}>
            <div className="chat__bucket">In messages</div>
            <ul role="list">
              {found.map((h) => (
                <li key={h.conversation.id}>
                  <SearchHitItem hit={h} active={h.conversation.id === selected} onOpen={() => onOpenHit(h)} />
                </li>
              ))}
            </ul>
          </li>
        )}
      </ul>
      {hover.card}
    </>
  );
}

/** Loads the next page of older chats when it scrolls into view. */
function MoreSentinel({ root }: { root: React.RefObject<HTMLUListElement | null> }) {
  const ref = useRef<HTMLLIElement>(null);
  const [busy, setBusy] = useState(false);
  const count = useJarvis((s) => s.conversations.length);
  const more = useCallback(() => {
    setBusy(true);
    void loadMoreConversations().finally(() => setBusy(false));
  }, []);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const io = new IntersectionObserver((entries) => entries.some((e) => e.isIntersecting) && more(), { root: root.current, rootMargin: "240px 0px" });
    io.observe(el);
    return () => io.disconnect();
    // Re-observe after each page, so a sentinel that is still in view asks for the next one.
  }, [root, count, more]);
  return (
    <li ref={ref} className="chat__more">
      {busy ? (
        <span className="chat__more-busy">
          <Spinner size={12} /> Loading older chats
        </span>
      ) : (
        <button type="button" className="chat__more-btn" onClick={more}>
          Older chats
        </button>
      )}
    </li>
  );
}

function SearchHitItem({ hit, active, onOpen }: { hit: ConversationSearchHit; active: boolean; onOpen: () => void }) {
  const c = hit.conversation;
  const n = hit.matches ?? 0;
  return (
    <div className={cx("conv conv--hit", active && "is-active", !!c.settledAt && "is-settled")}>
      <button className="conv__main" onClick={onOpen} aria-current={active ? "true" : undefined}>
        <span className="conv__title">{c.title || "Untitled chat"}</span>
        {hit.snippet && <Snippet className="conv__snippet" text={hit.snippet.text} ranges={hit.snippet.ranges} />}
        <span className="conv__meta">
          <span>{n > 1 ? `${n} messages` : n === 1 ? "1 message" : "Title"}</span>
          <span className="num">{relativeTime(c.updatedAt)}</span>
        </span>
      </button>
    </div>
  );
}

// ───────────────────────── hover card ─────────────────────────

type HoverApi = { show: (c: ConversationSummary, el: HTMLElement) => void; hide: () => void; card: React.ReactNode };

/** Details card beside a chat row after a short hover. */
function useHoverCard(): HoverApi {
  const [state, setState] = useState<{ id: string; rect: DOMRect } | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const shown = useRef(false);
  shown.current = !!state;
  const conversations = useJarvis((s) => s.conversations);
  useEffect(
    () => () => {
      if (timer.current) clearTimeout(timer.current);
    },
    [],
  );
  const hide = () => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
    setState(null);
  };
  const show = (c: ConversationSummary, el: HTMLElement) => {
    if (timer.current) clearTimeout(timer.current);
    // Moving between rows while a card is up swaps it at once; a fresh hover waits a beat.
    timer.current = setTimeout(() => setState({ id: c.id, rect: el.getBoundingClientRect() }), shown.current ? 60 : 550);
  };
  const c = state ? conversations.find((x) => x.id === state.id) : undefined;
  const card = state && c ? createPortal(<ChatCard c={c} rect={state.rect} />, document.body) : null;
  return { show, hide, card };
}

function ChatCard({ c, rect }: { c: ConversationSummary; rect: DOMRect }) {
  const providers = useJarvis((s) => s.providers);
  const settings = useJarvis((s) => s.settings);
  const eff = effectiveChoice(c, settings) ?? { provider: c.provider, model: c.model };
  const p = providers.find((x) => x.id === eff.provider);
  const model = `${modelLabel(providers, eff)}${c.pinned === false ? " (default)" : ""}`;
  const plan = eff.provider === "local" ? "Runs on this PC" : p?.plan;
  const ref = useRef<HTMLDivElement>(null);
  const [top, setTop] = useState(rect.top);
  useLayoutEffect(() => {
    const h = ref.current?.offsetHeight ?? 0;
    setTop(Math.max(8, Math.min(rect.top - 4, window.innerHeight - h - 8)));
  }, [rect]);
  const when = (ts: number) => new Date(ts).toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
  return (
    <div ref={ref} className="chat-card" role="tooltip" style={{ left: rect.right + 8, top }}>
      <p className="chat-card__title">{c.title || "Untitled chat"}</p>
      <ul className="chat-card__rows">
        <li>
          <Cpu size={13} />
          <span>{p?.label ?? eff.provider}</span>
        </li>
        {plan && (
          <li>
            <BadgeCheck size={13} />
            <span>{plan}</span>
          </li>
        )}
        <li>
          <Sparkles size={13} />
          <span>{model}</span>
        </li>
        <li>
          <MessageSquare size={13} />
          <span className="num">
            {c.messageCount} {c.messageCount === 1 ? "message" : "messages"}
          </span>
        </li>
        <li>
          <Clock size={13} />
          <span className="num">{c.createdAt ? `Started ${when(c.createdAt)}` : `Updated ${relativeTime(c.updatedAt)}`}</span>
        </li>
        {c.settledAt ? (
          <li>
            <CheckCheck size={13} />
            <span className="num">Settled {relativeTime(c.settledAt)}</span>
          </li>
        ) : null}
      </ul>
    </div>
  );
}

function ConversationItem({ c, active, onSelect, hover }: { c: ConversationSummary; active: boolean; onSelect: () => void; hover: HoverApi }) {
  const [editing, setEditing] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [title, setTitle] = useState(c.title);
  const label = useJarvis((s) => modelLabel(s.providers, effectiveChoice(c, s.settings)));

  const commit = async () => {
    setEditing(false);
    const next = title.trim();
    if (!next || next === c.title) return setTitle(c.title);
    const ok = await rpcSafe("conversations.rename", { id: c.id, title: next }, "Couldn't rename chat");
    if (ok) useJarvis.setState((s) => ({ conversations: s.conversations.map((x) => (x.id === c.id ? { ...x, title: next } : x)) }));
  };
  const settle = async (settled: boolean) => {
    hover.hide();
    const prev = c.settledAt ?? null;
    const patch = (v: number | null) =>
      useJarvis.setState((s) => ({ conversations: s.conversations.map((x) => (x.id === c.id ? { ...x, settledAt: v } : x)) }));
    patch(settled ? Date.now() : null);
    const ok = await rpcSafe("conversations.settle", { id: c.id, settled }, settled ? "Couldn't settle chat" : "Couldn't reopen chat");
    if (!ok) patch(prev);
  };
  // Deleting goes at once; core keeps the chat in its trash for 10 minutes, so the toast's Undo brings it back.
  const remove = async () => {
    hover.hide();
    const ok = await rpcSafe("conversations.delete", { id: c.id }, "Couldn't delete chat");
    if (!ok) return;
    useJarvis.setState((s) => ({ conversations: s.conversations.filter((x) => x.id !== c.id) }));
    toast(
      {
        title: `Deleted “${c.title || "Untitled chat"}”`,
        level: "info",
        action: {
          label: "Undo",
          run: () =>
            void rpcSafe("conversations.restore", { id: c.id }, "Couldn't bring that chat back").then(
              (back) => back && useJarvis.setState((s) => ({ conversations: [...s.conversations.filter((x) => x.id !== back.id), back].sort((a, b) => b.updatedAt - a.updatedAt) })),
            ),
        },
      },
      8000,
    );
  };
  const pin = async (on: boolean) => {
    hover.hide();
    const prev = c.pinnedAt ?? null;
    const patch = (v: number | null) =>
      useJarvis.setState((s) => ({ conversations: s.conversations.map((x) => (x.id === c.id ? { ...x, pinnedAt: v } : x)) }));
    patch(on ? Date.now() : null);
    const res = await rpcSafe("conversations.pin", { id: c.id, pinned: on }, on ? "Couldn't pin chat" : "Couldn't unpin chat");
    if (!res) patch(prev);
  };

  if (editing) {
    return (
      <div className="conv is-editing">
        <input
          className="conv__edit"
          value={title}
          autoFocus
          onFocus={(e) => e.currentTarget.select()}
          onChange={(e) => setTitle(e.target.value)}
          onBlur={() => void commit()}
          onKeyDown={(e) => {
            if (e.key === "Enter") void commit();
            if (e.key === "Escape") {
              e.stopPropagation();
              setTitle(c.title);
              setEditing(false);
            }
          }}
          aria-label="Chat title"
        />
      </div>
    );
  }
  const items: MenuItem[] = [
    c.pinnedAt
      ? { id: "pin", label: "Unpin", icon: <PinOff size={14} />, onSelect: () => void pin(false) }
      : { id: "pin", label: "Pin to the top", icon: <Pin size={14} />, onSelect: () => void pin(true) },
    {
      id: "rename",
      label: "Rename",
      icon: <Pencil size={14} />,
      onSelect: () => {
        hover.hide();
        setEditing(true);
      },
    },
    { id: "delete", label: "Delete", icon: <Trash2 size={14} />, danger: true, onSelect: () => void remove() },
  ];
  return (
    <div
      className={cx("conv", active && "is-active", !!c.settledAt && "is-settled", menuOpen && "is-menu-open")}
      onMouseEnter={(e) => !menuOpen && hover.show(c, e.currentTarget)}
      onMouseLeave={hover.hide}
    >
      <button className="conv__main" onClick={onSelect} aria-current={active ? "true" : undefined}>
        <span className="conv__title">{c.title || "Untitled chat"}</span>
        <span className="conv__meta">
          <span className="mono">{label || c.model}</span>
          <span className="num">{relativeTime(c.updatedAt)}</span>
        </span>
      </button>
      <span className="conv__actions">
        {/* Settle is its own button on the row (the owner, 2026-11-29): not inside the "…" menu. */}
        {c.settledAt ? (
          <IconButton size="sm" label="Reopen" icon={<RotateCcw size={13} />} onClick={() => void settle(false)} />
        ) : (
          <IconButton size="sm" label="Settle (move to Settled)" icon={<Check size={14} strokeWidth={2.2} />} onClick={() => void settle(true)} />
        )}
        <MenuButton
          label={`Actions for “${c.title || "Untitled chat"}”`}
          className="conv__menu-btn"
          items={items}
          onOpenChange={(open) => {
            setMenuOpen(open);
            if (open) hover.hide();
          }}
        />
      </span>
    </div>
  );
}

/** Pin a chat to a model (null = follow the default again). Shown at once; core confirms with conversation.updated. */
async function setChatModel(id: string, v: ModelChoice | null) {
  const before = useJarvis.getState().conversations.find((c) => c.id === id);
  const patch = (c: Partial<ConversationSummary>) =>
    useJarvis.setState((s) => ({ conversations: s.conversations.map((x) => (x.id === id ? { ...x, ...c } : x)) }));
  if (v) patch({ provider: v.provider, model: v.model, pinned: true });
  else patch({ pinned: false });
  const res = await rpcSafe("conversations.setModel", { id, provider: v?.provider ?? null, model: v?.model ?? null }, "Couldn't change this chat's model");
  if (res) patch(res);
  else if (before) patch(before);
}

// Keep every message mounted for selection, find and scroll anchoring. A delta
// changes only the block containing the streaming reply.
const BLOCK = 40;
const MessageBlock = memo(function MessageBlock({ rows, streaming, actionsFor }: {
  rows: ChatMessage[];
  streaming: Record<string, true>;
  actionsFor: (m: ChatMessage) => MessageActions | undefined;
}) {
  return rows.map(m => <MessageView key={m.id} msg={m} streaming={!!streaming[m.id]} actions={actionsFor(m)} />);
}, (a, b) => a.streaming === b.streaming && a.actionsFor === b.actionsFor &&
  a.rows.length === b.rows.length && a.rows.every((m, i) => m === b.rows[i]));

function Thread({
  id,
  focus,
  listOpen,
  onToggleList,
  onNewChat,
  onCreated,
  composerRef,
}: {
  id: string | null;
  focus: { messageId: string; n: number } | null;
  listOpen: boolean;
  onToggleList: () => void;
  onNewChat: () => void;
  onCreated: (id: string) => void;
  composerRef: React.RefObject<HTMLTextAreaElement | null>;
}) {
  const conv = useJarvis((s) => (id ? s.conversations.find((c) => c.id === id) : undefined));
  const messages = useJarvis((s) => (id ? s.messages[id] : undefined));
  const streaming = useJarvis((s) => s.streaming);
  const allConfirms = useJarvis((s) => s.confirms);
  const confirms = useMemo(() => allConfirms.filter((c) => c.conversationId === id), [allConfirms, id]);
  const settings = useJarvis((s) => s.settings);
  const newChatModel = useJarvis((s) => s.newChatModel);
  const conn = useJarvis((s) => s.conn);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  const previousScroll = useRef(0);
  const queuedCount = useJarvis((s) => (id ? (s.queued[id]?.length ?? 0) : 0));

  // On screen: fetched again after a reconnect (store.resyncConversations).
  useEffect(() => (id ? watchConversation(id) : undefined), [id]);
  useEffect(() => { if (conn === "connected") warmChat(id); }, [id, conn]);

  const reload = useCallback(() => {
    if (!id) return;
    setLoading(true);
    setLoadError(null);
    loadConversation(id)
      .catch((e) => setLoadError(e instanceof Error ? e.message : String(e)))
      .finally(() => setLoading(false));
  }, [id]);
  const loaded = useJarvis(s => id ? s.historyLoaded[id] : undefined);
  const hasCache = !!loaded;
  const [paging, setPaging] = useState(false);
  const earlier = useCallback(() => {
    if (!id || paging || typeof loaded !== "string") return;
    setPaging(true);
    void loadConversation(id, false, "page")
      .catch(() => toast({ title: "Couldn't load earlier messages", level: "error" }))
      .finally(() => setPaging(false));
  }, [id, loaded, paging]);
  useEffect(() => {
    if (!id || hasCache || conn !== "connected") return;
    reload();
  }, [id, conn, hasCache, reload]);

  // The model that will answer the next message here (core's rule): a new chat uses what was picked for it,
  // else the default; an existing chat its pinned model, else the default (live, from settings).
  const defaultChoice: ModelChoice | null = settings ? { provider: settings.provider, model: settings.model } : null;
  const choice: ModelChoice | null = id ? effectiveChoice(conv, settings) : (newChatModel ?? defaultChoice);
  const followsDefault = id ? conv?.pinned === false || !conv : !newChatModel;
  const pick = (v: ModelChoice | null) => {
    if (!id) useJarvis.setState({ newChatModel: v });
    else void setChatModel(id, v);
  };

  // Keep pinned to the bottom while streaming unless the user scrolled up.
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (el && stick.current) el.scrollTop = el.scrollHeight;
  }, [messages, confirms.length, queuedCount, listOpen]);

  // Chromium can anchor the "Load earlier" button (or nothing at scrollTop 0)
  // instead of the first message. Preserve that message's position across a
  // prepend, including any movement while the request was in flight.
  const firstRow = useRef<{ chat: string; message: string; offset: number } | null>(null);
  useLayoutEffect(() => {
    const el = scrollRef.current;
    const prior = firstRow.current;
    firstRow.current = null;
    if (!el || !id || !loaded) return;
    if (prior?.chat === id && prior.message !== loaded) {
      const row = el.querySelector<HTMLElement>(`[data-msg-id="${CSS.escape(prior.message)}"]`);
      if (row) {
        const top = stick.current ? el.scrollHeight : previousScroll.current + row.offsetTop - prior.offset;
        el.scrollTo({ top, behavior: "instant" });
        previousScroll.current = el.scrollTop;
      }
    }
    if (typeof loaded === "string") {
      const first = el.querySelector<HTMLElement>("[data-msg-id]");
      if (first?.dataset.msgId) firstRow.current = { chat: id, message: first.dataset.msgId, offset: first.offsetTop };
    }
  }, [id, loaded]);

  // Opened from a search result: bring the matching message into view and flash it.
  useEffect(() => {
    if (!focus || !hasCache) return;
    const el = scrollRef.current?.querySelector<HTMLElement>(`[data-msg-id="${CSS.escape(focus.messageId)}"]`);
    if (!el) {
      if (id && typeof loaded === "string") void completeConversation(id, "jump").catch(() => toast({ title: "Couldn't find this message", level: "error" }));
      return;
    }
    stick.current = false;
    el.scrollIntoView({ block: "center" });
    el.classList.remove("is-found");
    void el.offsetWidth;
    el.classList.add("is-found");
    const t = setTimeout(() => el.classList.remove("is-found"), 2600);
    return () => {
      clearTimeout(t);
      el.classList.remove("is-found");
    };
  }, [focus, hasCache, loaded === true, id]);

  const isStreaming = messages?.some((m) => streaming[m.id]) ?? false;
  const visible = messages?.filter((m) => m.role === "user" || m.role === "assistant") ?? [];
  const lastReply = visible.at(-1)?.role === "assistant" ? visible.at(-1)?.id : undefined;
  const pending = confirms.length > 0;

  const retry = useCallback(() => {
    if (!id) return;
    stick.current = true;
    announceRetry();
    void rpcSafe("chat.retry", { conversationId: id }, "Couldn't answer again");
  }, [id]);
  // Another model answers the same turn. Like picking a model in the header, this pins the chat to it (core's rule).
  const retryWith = useCallback(
    async (v: ModelChoice) => {
      if (!id) return;
      stick.current = true;
      announceRetry();
      const before = useJarvis.getState().conversations.find((c) => c.id === id);
      const patch = (c: Partial<ConversationSummary>) =>
        useJarvis.setState((s) => ({ conversations: s.conversations.map((x) => (x.id === id ? { ...x, ...c } : x)) }));
      patch({ provider: v.provider, model: v.model, pinned: true });
      const res = await rpcSafe("chat.retry", { conversationId: id, provider: v.provider, model: v.model }, "Couldn't answer again");
      if (!res && before) patch(before);
    },
    [id],
  );
  const edit = useCallback(
    async (messageId: string, text: string) => {
      if (!id) return false;
      stick.current = true;
      return (await rpcSafe("chat.edit", { conversationId: id, messageId, text }, "Couldn't resend that")) !== null;
    },
    [id],
  );
  const actionsFor = useCallback((m: ChatMessage): MessageActions | undefined => {
    if (isStreaming || pending || conn !== "connected") return undefined;
    if (m.role === "assistant") return m.id === lastReply ? { onRetry: retry, onRetryWith: retryWith } : undefined;
    // A message a shutdown or crash left without a reply can be answered now (core marks it).
    return { onEdit: (text) => edit(m.id, text), ...(m.unanswered ? { onRetry: retry } : {}) };
  }, [isStreaming, pending, conn, lastReply, retry, retryWith, edit]);

  return (
    <section className="thread" aria-label={conv?.title ?? "New chat"}>
      <header className="thread__head">
        <IconButton
          icon={<PanelLeft size={18} />}
          label={listOpen ? "Hide chats" : "Show chats"}
          aria-expanded={listOpen}
          aria-controls="chat-list"
          onClick={onToggleList}
        />
        <h2 className="thread__title" title={conv?.title || undefined}>{conv?.title ?? "New chat"}</h2>
        <ModelPicker value={choice} onChange={pick} onUseDefault={() => pick(null)} followsDefault={followsDefault} defaultValue={defaultChoice} disabled={conn !== "connected"} />
        {id && visible.length > 0 && <CopyChatButton id={id} title={conv?.title} />}
        {!listOpen && id && <IconButton icon={<Plus size={17} />} label="New chat" title="New chat (Ctrl+N)" onClick={onNewChat} />}
      </header>
      <div
        ref={scrollRef}
        className="thread__scroll"
        onScroll={(e) => {
          const el = e.currentTarget;
          stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
          const up = el.scrollTop < previousScroll.current;
          previousScroll.current = el.scrollTop;
          if (up && !stick.current && el.scrollTop < 420 && conn === "connected") earlier();
        }}
      >
        <div className="thread__inner">
          {typeof loaded === "string" && <div>
            <Button size="sm" variant="ghost" loading={paging} onClick={earlier} disabled={conn !== "connected"}>Load earlier messages</Button>
          </div>}
          {!id ? (
            <NewChatHero
              onPick={(t) => {
                const el = composerRef.current;
                if (!el) return;
                const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
                setter?.call(el, t);
                el.dispatchEvent(new Event("input", { bubbles: true }));
                el.focus();
              }}
            />
          ) : loading && !messages ? (
            <div className="thread__skeleton">
              <Skeleton lines={1} className="skeleton--right" />
              <Skeleton lines={4} />
              <Skeleton lines={1} className="skeleton--right" />
              <Skeleton lines={3} />
            </div>
          ) : loadError ? (
            <Empty title="This chat didn't load" body={loadError} action={<Button onClick={reload}>Try again</Button>} />
          ) : (
            Array.from({ length: Math.ceil(visible.length / BLOCK) }, (_, i) => (
              <MessageBlock key={visible[i * BLOCK]!.id} rows={visible.slice(i * BLOCK, (i + 1) * BLOCK)} streaming={streaming} actionsFor={actionsFor} />
            ))
          )}
          {confirms.map((c) => (
            <ConfirmCard key={c.confirmId} req={c} autoFocus={false} />
          ))}
          {id && <QueuedList conversationId={id} withHeld />}
        </div>
      </div>
      <Composer ref={composerRef} conversationId={id} streaming={isStreaming} onCreated={onCreated} onSend={() => (stick.current = true)} />

    </section>
  );
}

/** The conversation as Markdown: a heading per message, its text, and the names of attached files. */
function chatMarkdown(title: string | undefined, messages: ChatMessage[], name: string): string {
  const parts = [`# ${title || "Untitled chat"}`];
  for (const m of messages) {
    const body: string[] = [];
    if (m.text.trim()) body.push(m.text.trim());
    if (m.attachments?.length) body.push(`Attached: ${m.attachments.map((a) => a.name).join(", ")}`);
    if (m.error) body.push(`_${m.error}_`);
    if (!body.length) continue;
    parts.push(`## ${m.role === "user" ? "You" : name}`, ...body);
  }
  return `${parts.join("\n\n")}\n`;
}

function CopyChatButton({ id, title }: { id: string; title?: string }) {
  const name = useJarvis((s) => s.settings?.persona.name || "Argus");
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const t = setTimeout(() => setCopied(false), 1400);
    return () => clearTimeout(t);
  }, [copied]);
  return (
    <IconButton
      size="sm"
      className="thread__copy"
      label={copied ? "Copied" : "Copy chat as Markdown"}
      icon={copied ? <Check size={14} /> : <ClipboardCopy size={14} />}
      onClick={() =>
        void completeConversation(id, "copy").then(messages => navigator.clipboard.writeText(chatMarkdown(title, messages, name))).then(
          () => setCopied(true),
          (e) => toast({ title: "Couldn't copy the chat", body: e instanceof Error ? e.message : String(e), level: "error" }),
        )
      }
    />
  );
}

function NewChatHero({ onPick }: { onPick: (t: string) => void }) {
  const settings = useJarvis((s) => s.settings);
  const down = useCoreDown();
  const who = settings?.persona.userName;
  if (down)
    return (
      <div className="hero is-offline">
        {/* A core that can't start (or was refused) doesn't come back by itself: say what the banner says. */}
        <h2 className="hero__title">{down.busy ? "Argus is offline" : down.title}</h2>
        <p className="hero__sub">
          {down.busy
            ? "Nothing will send until it's back. It reconnects on its own, and what you type here waits."
            : "Nothing will send until it's running again. What you type here waits."}
        </p>
      </div>
    );
  return (
    <div className="hero">
      <h2 className="hero__title">
        {greeting()}
        {who ? `, ${who}` : ""}.
      </h2>
      <ul className="hero__suggestions" role="list" aria-label="Suggested questions">
        {SUGGESTIONS.map((s) => (
          <li key={s}>
            <button className="suggestion" onClick={() => onPick(s)}>
              {s}
            </button>
          </li>
        ))}
      </ul>
    </div>
  );
}

const Composer = ({
  ref,
  conversationId,
  streaming,
  onCreated,
  onSend,
}: {
  ref: React.RefObject<HTMLTextAreaElement | null>;
  conversationId: string | null;
  streaming: boolean;
  onCreated: (id: string) => void;
  /** A message is on its way: the thread follows it to the bottom, even if it was scrolled up to read. */
  onSend: () => void;
}) => {
  // The draft lives in the store, per conversation, so it survives switching chats or pages.
  const draftKey = conversationId ?? NEW_CHAT_DRAFT;
  const text = useJarvis((s) => s.drafts[draftKey]?.text ?? "");
  const setText = (t: string) => setDraftText(draftKey, t);
  const sending = useJarvis((s) => !!s.drafts[draftKey]?.delivery?.pending);
  const conn = useJarvis((s) => s.conn);
  const down = useCoreDown();
  const pttDown = useJarvis((s) => s.pttDown);
  const voiceEnabled = useJarvis((s) => s.settings?.voice.enabled ?? false);
  const name = useJarvis((s) => s.settings?.persona.name || "Argus");
  const files = useAttachments(draftKey);
  const queuedHere = useJarvis((s) => (conversationId ? sendingCount(s.queued[conversationId]) > 0 : false));
  const pickRef = useRef<HTMLInputElement>(null);

  // Drop files anywhere on the chat column.
  const dragging = useFileDrop(
    () => ref.current?.closest(".thread"),
    (dropped) => {
      files.add(dropped);
      ref.current?.focus();
    },
  );

  // Esc stops the reply in progress, like the square button, when nothing is typed (Esc in other text boxes and
  // open dialogs keep their own meaning).
  const empty = !text.trim() && !files.files.length;
  useEffect(() => {
    if (!streaming || !conversationId || !empty) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented || e.isComposing || e.ctrlKey || e.altKey || e.shiftKey) return;
      const t = e.target as HTMLElement | null;
      if (t && t !== ref.current && t.closest?.("input, textarea, select, [contenteditable]")) return;
      if (document.querySelector('[role="dialog"][aria-modal="true"]')) return;
      e.preventDefault();
      void rpcSafe("chat.cancel", { conversationId }, "Couldn't stop the reply");
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [streaming, conversationId, empty, ref]);

  const send = async () => {
    // While a reply streams, core queues the message and sends it when that reply finishes.
    if (empty || sending || conn !== "connected") return;
    onSend();
    const res = await sendDraft(draftKey, conversationId ?? undefined);
    if (res && !conversationId) onCreated(res.conversationId);
  };
  const ptt = (down: boolean) => {
    if (isTauri) void native.ptt(down);
    else void rpc("voice.ptt", { down }).catch(() => {});
    useJarvis.setState({ pttDown: down });
  };
  // Who holds the talk button (a pointer, or Space/Enter). Released on cancel, lost capture, blur, unmount
  // and when the connection drops, so it can't stay held.
  const pttHold = useRef<number | " " | "Enter" | null>(null);
  const releasePtt = useCallback(() => {
    if (pttHold.current === null) return;
    pttHold.current = null;
    ptt(false);
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  const endPtt = (owner: NonNullable<typeof pttHold.current>) => {
    if (pttHold.current === owner) releasePtt();
  };
  useEffect(() => {
    const onVisibility = () => document.hidden && releasePtt();
    window.addEventListener("blur", releasePtt);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      window.removeEventListener("blur", releasePtt);
      document.removeEventListener("visibilitychange", onVisibility);
      releasePtt();
    };
  }, [releasePtt]);
  const canHoldPtt = voiceEnabled && conn === "connected";
  useEffect(() => {
    if (!canHoldPtt) releasePtt();
  }, [canHoldPtt, releasePtt]);

  return (
    <div className="composer-wrap">
      {dragging && <DropVeil />}
      <div className={cx("composer", conn !== "connected" && "is-offline")}>
        <PendingFiles files={files.files} onRemove={files.remove} />
        <input
          ref={pickRef}
          type="file"
          multiple
          hidden
          onChange={(e) => {
            files.add(e.currentTarget.files);
            e.currentTarget.value = "";
            ref.current?.focus();
          }}
        />
        <IconButton label="Attach files" className="composer__attach" icon={<Paperclip size={19} />} onClick={() => pickRef.current?.click()} />
        <textarea
          ref={ref}
          rows={1}
          value={text}
          onPaste={(e) => pasteFiles(e, files.add)}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault();
              void send();
            }
          }}
          placeholder={conn === "connected" ? `Ask ${name}…` : down ? "Offline: type now, send when Argus is back" : `Waiting for ${name}`}
          aria-label="Message"
          autoFocus
        />
        <div className="composer__actions">
          {voiceEnabled && (
            <IconButton
              label="Hold to talk"
              className="composer__talk"
              icon={<span className="home__wave" aria-hidden="true"><i /><i /><i /><i /><i /></span>}
              active={pttDown}
              disabled={!canHoldPtt}
              aria-pressed={pttDown}
              onPointerDown={(e) => {
                if (e.button !== 0 || !e.isPrimary || pttHold.current !== null) return;
                e.currentTarget.setPointerCapture(e.pointerId);
                pttHold.current = e.pointerId;
                ptt(true);
              }}
              onPointerUp={(e) => endPtt(e.pointerId)}
              onPointerCancel={(e) => endPtt(e.pointerId)}
              onLostPointerCapture={(e) => endPtt(e.pointerId)}
              onKeyDown={(e) => {
                if (e.key !== " " && e.key !== "Enter") return;
                e.preventDefault();
                if (e.repeat || pttHold.current !== null) return;
                pttHold.current = e.key;
                ptt(true);
              }}
              onKeyUp={(e) => {
                if (e.key === " " || e.key === "Enter") endPtt(e.key);
              }}
              onBlur={() => typeof pttHold.current === "string" && releasePtt()}
            />
          )}
          {streaming && conversationId && (
            <IconButton
              label={queuedHere ? "Stop reply (queued messages still send)" : "Stop reply"}
              title={queuedHere ? "Stop this reply. Queued messages still send." : "Stop reply"}
              className="composer__stop"
              icon={<Square size={13} fill="currentColor" />}
              onClick={() => void rpcSafe("chat.cancel", { conversationId }, "Couldn't stop the reply")}
            />
          )}
          {(!empty || sending || (!voiceEnabled && !streaming)) && (
            <IconButton
              label={streaming && conversationId ? "Queue message (sent when this reply finishes)" : "Send"}
              className="composer__send"
              icon={sending ? <Spinner size={15} /> : <ArrowUp size={17} strokeWidth={2} />}
              disabled={empty || sending || conn !== "connected"}
              onClick={() => void send()}
            />
          )}
        </div>
      </div>
      {streaming && conversationId && <p className="composer__hint">What you send now waits until {name} finishes this reply.</p>}
    </div>
  );
};
