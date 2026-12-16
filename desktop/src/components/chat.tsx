import { memo, useCallback, useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";
import ReactMarkdown, { defaultUrlTransform, type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import {
  AppWindow,
  Ban,
  Bell,
  BookmarkCheck,
  BookOpen,
  Brain,
  Calculator,
  CalendarDays,
  Camera,
  ChartLine,
  Check,
  CircleHelp,
  Clipboard,
  CloudSun,
  Code2,
  Copy,
  Cpu,
  FileSearch,
  FileText,
  Globe,
  History,
  Image as ImageIcon,
  Keyboard,
  KeyRound,
  ListChecks,
  Lock,
  Mail,
  MapPin,
  Monitor,
  Moon,
  Music,
  Navigation,
  Newspaper,
  Paperclip,
  Pencil,
  Phone,
  Repeat2,
  RotateCcw,
  Search,
  ShieldAlert,
  Smartphone,
  Sparkles,
  SquareTerminal,
  Table2,
  Timer,
  Trash2,
  Volume2,
  Wallet,
  Workflow,
  Wrench,
  X,
  type LucideIcon,
} from "lucide-react";
import type { Attachment, ChatMessage, ConfirmRequest, QueuedMessage, ToolCallView } from "@jarvis/protocol";
import { fmtBytes, type PendingFile } from "@/lib/attachments";
import { native } from "@/lib/native";
import { replyModelLabel, type ModelChoice } from "@/lib/models";
import { rpcSafe, useJarvis } from "@/lib/store";
import { Button, Spinner, cx } from "./ui";
import { Visuals } from "./visuals/Visuals";

/** Cards whose detail is plain words, not a command or code: shown as text (the phone does the same, Chrome.kt). */
const PROSE_CONFIRMS = new Set(["computer_task", "logins"]);
import { ModelPicker } from "./ModelPicker";

export { Visuals, VisualView } from "./visuals/Visuals";

// ───────────────────────── Markdown ─────────────────────────

function CodeBlock({ children, lang }: { children: string; lang?: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <div className="md-code">
      <div className="md-code__bar">
        <span className="mono quiet">{lang ?? "text"}</span>
        <button
          className="md-code__copy"
          onClick={() => {
            void navigator.clipboard.writeText(children).then(() => {
              setCopied(true);
              setTimeout(() => setCopied(false), 1400);
            });
          }}
          aria-label={copied ? "Copied" : "Copy code"}
        >
          {copied ? <Check size={13} /> : <Copy size={13} />}
          <span>{copied ? "Copied" : "Copy"}</span>
        </button>
      </div>
      <pre className="selectable">
        <code>{children}</code>
      </pre>
    </div>
  );
}

/** Links: the usual safe schemes, plus jarvis-file: (a cited file the user can open). */
const urlTransform = (url: string) => (url.startsWith("jarvis-file:") ? url : defaultUrlTransform(url));

const mdComponents: Components = {
  a: ({ href, children }) => (
    <a
      href={href}
      onClick={(e) => {
        e.preventDefault();
        if (href && /^https?:/i.test(href)) void native.openUrl(href);
        // A file from search_my_files: core opens it in its own app (only files in the indexed folders).
        else if (href?.startsWith("jarvis-file:")) void rpcSafe("files.open", { path: decodeURIComponent(href.slice(12)) }, "Couldn't open that file");
      }}
    >
      {children}
    </a>
  ),
  pre: ({ children }) => <>{children}</>,
  code: ({ className, children }) => {
    const text = String(children ?? "");
    const lang = /language-(\w+)/.exec(className ?? "")?.[1];
    if (lang || text.includes("\n")) return <CodeBlock lang={lang}>{text.replace(/\n$/, "")}</CodeBlock>;
    return <code className="md-inline">{children}</code>;
  },
  table: ({ children }) => (
    <div className="md-table">
      <table>{children}</table>
    </div>
  ),
};

export const Markdown = memo(function Markdown({ text, streaming }: { text: string; streaming?: boolean }) {
  return (
    <div className={cx("md selectable", streaming && "is-streaming")}>
      <ReactMarkdown remarkPlugins={[remarkGfm]} components={mdComponents} urlTransform={urlTransform} skipHtml>
        {text}
      </ReactMarkdown>
    </div>
  );
});

// ───────────────────────── Tool chips ─────────────────────────

/** First match wins, so the narrower names come before the words they contain. */
const TOOL_ICONS: [RegExp, LucideIcon][] = [
  [/^phone_/, Smartphone],
  [/^t3_/, Code2],
  [/^(chrome|browser)/, Globe],
  [/^computer/, Monitor],
  [/^logins$/, KeyRound],
  [/^(call_|schedule_call)/, Phone],
  [/^email/, Mail],
  [/calendar/, CalendarDays],
  [/^money/, Wallet],
  [/stock/, ChartLine],
  [/app_guide|study/, BookOpen],
  [/open_app|window/, AppWindow],
  [/open_target|fetch_page/, Globe],
  [/web_search|search_my_files/, Search],
  [/weather/, CloudSun],
  [/news|briefing/, Newspaper],
  [/system_status/, Cpu],
  [/volume/, Volume2],
  [/media/, Music],
  [/clipboard/, Clipboard],
  [/screenshot/, Camera],
  [/file/, FileSearch],
  [/powershell/, SquareTerminal],
  [/lock/, Lock],
  [/sleep/, Moon],
  [/timer/, Timer],
  [/reminder/, Bell],
  [/remember|forget/, BookmarkCheck],
  [/recall/, Brain],
  [/type_text/, Keyboard],
  [/ask_frontier/, Sparkles],
  [/find_place|nearby_places|show_map/, MapPin],
  [/directions/, Navigation],
  [/show_chart/, ChartLine],
  [/show_table/, Table2],
  [/wikipedia|show_card/, BookOpen],
  [/show_timeline/, History],
  [/show_steps/, ListChecks],
  [/show_diagram/, Workflow],
  [/show_quiz/, CircleHelp],
  [/calculate/, Calculator],
];
export function toolIcon(name: string): LucideIcon {
  return TOOL_ICONS.find(([re]) => re.test(name))?.[1] ?? Wrench;
}

const STATUS_WORD: Record<ToolCallView["status"], string> = {
  running: "Running",
  done: "Done",
  error: "Failed",
  denied: "Declined",
  "pending-confirmation": "Waiting for your OK",
};

/**
 * One thing a reply did, as a chip: the tool's icon, its label, and how it went (a spinner while it runs, a tick
 * when done, a cross when it failed, a struck-out label when declined, a shield while it waits for approval).
 * A chip with a result opens to show it (expandable), or carries it as a tooltip.
 */
export function ToolChip({ call, expandable = false }: { call: ToolCallView; expandable?: boolean }) {
  const [open, setOpen] = useState(false);
  const Icon = toolIcon(call.name);
  const status: ReactNode =
    call.status === "running" ? (
      <Spinner size={12} />
    ) : call.status === "done" ? (
      <Check size={12} strokeWidth={2.2} />
    ) : call.status === "error" ? (
      <X size={12} strokeWidth={2.2} />
    ) : call.status === "denied" ? (
      <Ban size={12} />
    ) : (
      <ShieldAlert size={12} />
    );
  const canExpand = expandable && !!call.result;
  return (
    <span className={cx("tool-chip", `tool-chip--${call.status}`, open && canExpand && "is-open")}>
      <button
        type="button"
        className="tool-chip__main"
        onClick={canExpand ? () => setOpen((o) => !o) : undefined}
        disabled={!canExpand}
        aria-expanded={canExpand ? open : undefined}
        title={call.result && !expandable ? call.result : undefined}
      >
        <Icon size={13} strokeWidth={1.8} className="tool-chip__icon" />
        <span className="tool-chip__label">{call.label || call.name}</span>
        <span className="tool-chip__status" role="img" aria-label={STATUS_WORD[call.status]}>
          {status}
        </span>
      </button>
      {open && canExpand && <span className="tool-chip__result mono selectable">{call.result}</span>}
    </span>
  );
}

/** Pure rendering tools (show_map, show_chart…) and the briefing's widgets need no chip once their visual is on screen. */
const isRenderedVisual = (c: ToolCallView) => c.status === "done" && !!c.visual && (c.name.startsWith("show_") || c.name.startsWith("briefing_"));

/**
 * A briefing reply (its widgets arrive as `briefing_*` calls): the spoken summary leads and the widgets
 * follow it, so the words aren't pushed below a tall stack. Other replies show visuals above the text.
 */
export const widgetsFollowText = (calls?: ToolCallView[]) => !!calls?.some((c) => c.name.startsWith("briefing_"));

/**
 * Tool chips for a reply, followed by any visuals (maps, charts, cards…) the calls produced. Every reply
 * view (Conversations, Home, overlay) renders this, so visuals show up everywhere. Pass visuals={false}
 * to render the chips alone.
 */
export function ToolChips({ calls, expandable, visuals = true }: { calls?: ToolCallView[]; expandable?: boolean; visuals?: boolean }) {
  if (!calls?.length) return null;
  const chips = calls.filter((c) => !isRenderedVisual(c));
  return (
    <>
      {chips.length > 0 && (
        <div className="tool-chips" aria-label="What it did">
          {chips.map((c) => (
            <ToolChip key={c.id} call={c} expandable={expandable} />
          ))}
        </div>
      )}
      {visuals && <Visuals calls={calls} />}
    </>
  );
}

// ───────────────────────── Confirmation card ─────────────────────────

function useCountdown(expiresAt: number) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, []);
  const ms = Math.max(0, expiresAt - now);
  const s = Math.ceil(ms / 1000);
  return { ms, label: `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}` };
}

/** Mounted confirmation cards in mount order; Y/N goes to the focused card, else the oldest one. */
const liveCards: string[] = [];

export function ConfirmCard({ req, autoFocus = true, compact = false }: { req: ConfirmRequest; autoFocus?: boolean; compact?: boolean }) {
  const instance = useId();
  const sectionRef = useRef<HTMLElement>(null);
  const [busy, setBusy] = useState<"approve" | "deny" | null>(null);
  const [remember, setRemember] = useState(false);
  const approveRef = useRef<HTMLButtonElement>(null);
  const { label } = useCountdown(req.expiresAt);

  const respond = async (approved: boolean) => {
    if (busy) return;
    setBusy(approved ? "approve" : "deny");
    const ok = await rpcSafe("confirm.respond", { confirmId: req.confirmId, approved, remember: remember || undefined }, "Couldn't send your answer");
    if (!ok) setBusy(null);
  };

  useEffect(() => {
    if (autoFocus) approveRef.current?.focus({ preventScroll: true });
  }, [autoFocus]);

  useEffect(() => {
    liveCards.push(instance);
    return () => {
      const i = liveCards.indexOf(instance);
      if (i >= 0) liveCards.splice(i, 1);
    };
  }, [instance]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.repeat) return;
      const t = e.target as HTMLElement | null;
      if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.isContentEditable)) return;
      if (e.ctrlKey || e.altKey || e.metaKey) return;
      // Exactly one card answers: the one holding focus, otherwise the oldest pending one.
      const active = document.activeElement;
      const focusedCard = active instanceof HTMLElement ? active.closest(".confirm") : null;
      if (focusedCard ? focusedCard !== sectionRef.current : liveCards[0] !== instance) return;
      if (e.key === "y" || e.key === "Y") {
        e.preventDefault();
        void respond(true);
      } else if (e.key === "n" || e.key === "N") {
        e.preventDefault();
        void respond(false);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });

  return (
    <section ref={sectionRef} className={cx("confirm", compact && "confirm--compact", `confirm--${req.risk}`)} aria-label="Confirmation needed" role="alertdialog">
      <p className="confirm__kind">{req.risk === "dangerous" ? "Dangerous: needs your approval" : "Needs your approval"}</p>
      <h3 className="confirm__title">{req.title}</h3>
      {req.detail &&
        (PROSE_CONFIRMS.has(req.toolName) ? (
          <p className="confirm__detail confirm__detail--prose selectable">{req.detail}</p>
        ) : (
          <pre className="confirm__detail mono selectable">{req.detail}</pre>
        ))}
      <div className="confirm__foot">
        <Button ref={approveRef} data-autofocus size="sm" variant="primary" onClick={() => void respond(true)} loading={busy === "approve"} title="Approve (Y)">
          Approve
        </Button>
        <Button size="sm" variant="secondary" onClick={() => void respond(false)} loading={busy === "deny"} title="Decline (N)">
          Decline
        </Button>
        {/* Core only ever remembers risky actions (autonomy.ts answer()); a dangerous one asks every time. */}
        {req.risk !== "dangerous" && (
          <label className="confirm__remember">
            <input type="checkbox" checked={remember} onChange={(e) => setRemember(e.target.checked)} />
            <span>Don't ask again for this</span>
          </label>
        )}
        <span className="confirm__timer num" title="Declined on its own when the time runs out">
          {label} left
        </span>
      </div>
    </section>
  );
}

// ───────────────────────── Messages ─────────────────────────

export function sourceLabel(src?: ChatMessage["source"]) {
  switch (src) {
    case "desktop-voice":
      return "Spoken";
    case "phone-text":
      return "From phone";
    case "phone-voice":
      return "Spoken on phone";
    case "phone-share":
      return "Shared from phone";
    case "pc-text":
      return "From laptop";
    case "pc-voice":
      return "Spoken on laptop";
    default:
      return null;
  }
}

function fmtSize(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${Math.round(n / 1024)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

/** Files and images on a sent message. */
export function AttachmentList({ items, align = "end" }: { items: Attachment[]; align?: "start" | "end" }) {
  const images = items.filter((a) => a.kind === "image");
  const docs = items.filter((a) => a.kind !== "image");
  return (
    <div className={cx("attachments", align === "end" && "attachments--end")}>
      {images.length > 0 && (
        <div className="attachments__images">
          {images.map((a) =>
            a.thumb ? (
              <img key={a.id} className="attachments__img" src={a.thumb} alt={a.name} title={a.name} />
            ) : (
              <span key={a.id} className="attachment-chip">
                <ImageIcon size={14} />
                <span className="attachment-chip__name">{a.name}</span>
              </span>
            ),
          )}
        </div>
      )}
      {docs.map((a) => (
        <span key={a.id} className={cx("attachment-chip", a.chars === 0 && "is-empty")} title={a.chars === 0 ? "Argus couldn't find any text in this file" : a.name}>
          <FileText size={14} />
          <span className="attachment-chip__name">{a.name}</span>
          <span className="attachment-chip__meta num">{a.chars === 0 ? "no text found" : fmtSize(a.bytes)}</span>
        </span>
      ))}
    </div>
  );
}

/** Files attached to a message being written (Chats composer, overlay), each removable. */
export function PendingFiles({ files, onRemove, className }: { files: PendingFile[]; onRemove: (key: string) => void; className?: string }) {
  if (!files.length) return null;
  return (
    <ul className={cx("composer__files", className)} aria-label="Attached files">
      {files.map((f) => (
        <li key={f.key} className={cx("pending-file", f.preview && "pending-file--image")}>
          {f.preview ? <img src={f.preview} alt="" /> : <FileText size={15} />}
          <span className="pending-file__name" title={f.name}>
            {f.name}
          </span>
          {!f.preview && <span className="pending-file__size num">{fmtBytes(f.bytes)}</span>}
          <button type="button" className="pending-file__remove" aria-label={`Remove ${f.name}`} onClick={() => onRemove(f.key)}>
            <X size={12} strokeWidth={2.4} />
          </button>
        </li>
      ))}
    </ul>
  );
}

/** "Drop to attach" over a drop zone while files are dragged onto it. */
export function DropVeil() {
  return (
    <div className="drop-veil" aria-hidden="true">
      <Paperclip size={22} strokeWidth={1.6} />
      <span>Drop to attach</span>
    </div>
  );
}

function CopyButton({ text, label = "Copy" }: { text: string; label?: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <button
      type="button"
      className="msg__action"
      aria-label={copied ? "Copied" : label}
      title={copied ? "Copied" : label}
      onClick={() =>
        void navigator.clipboard.writeText(text).then(() => {
          setCopied(true);
          setTimeout(() => setCopied(false), 1400);
        })
      }
    >
      {copied ? <Check size={13} /> : <Copy size={13} />}
    </button>
  );
}

function EditBox({
  initial,
  onCancel,
  onSave,
  saveLabel = "Send",
  closeOnRetry = false,
}: {
  initial: string;
  onCancel: () => void;
  /** Missing while it can't be sent (a reply is streaming): the box stays open with Send disabled. */
  onSave?: (text: string) => Promise<boolean>;
  saveLabel?: string;
  /** "Try again" closes the box, unless the user has already changed the words (then it stays, Send off until the reply ends). */
  closeOnRetry?: boolean;
}) {
  const [text, setText] = useState(initial);
  const [busy, setBusy] = useState(false);
  const ref = useRef<HTMLTextAreaElement>(null);
  const changed = useRef(false);
  changed.current = text.trim() !== initial.trim();
  useEffect(() => {
    if (!closeOnRetry) return;
    const close = () => {
      if (!changed.current) onCancel();
    };
    window.addEventListener(RETRY_EVENT, close);
    return () => window.removeEventListener(RETRY_EVENT, close);
  }, [closeOnRetry, onCancel]);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.focus();
    el.setSelectionRange(el.value.length, el.value.length);
  }, []);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.style.height = "0px";
    el.style.height = `${Math.min(el.scrollHeight, 240)}px`;
  }, [text]);
  const save = async () => {
    const v = text.trim();
    if (!v || busy) return;
    if (v === initial.trim()) return onCancel();
    if (!onSave) return;
    setBusy(true);
    const ok = await onSave(v);
    setBusy(false);
    if (ok) onCancel();
  };
  return (
    <div
      className="msg__edit"
      onKeyDown={(e) => {
        // Esc anywhere in the editor (its buttons too) cancels the edit, and never reaches the chat's "Esc stops the reply".
        if (e.key === "Escape") {
          e.preventDefault();
          e.stopPropagation();
          onCancel();
        }
      }}
    >
      <textarea
        ref={ref}
        value={text}
        aria-label="Edit message"
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
            e.preventDefault();
            void save();
          }
        }}
      />
      <div className="msg__edit-actions">
        <Button size="sm" onClick={onCancel}>
          Cancel
        </Button>
        <Button
          size="sm"
          variant="primary"
          loading={busy}
          disabled={!text.trim() || !onSave}
          title={onSave ? undefined : "Wait for the reply to finish"}
          onClick={() => void save()}
        >
          {saveLabel}
        </Button>
      </div>
    </div>
  );
}

/** "Try again" was pressed: an unchanged edit left open in that chat closes, since the reply it would replace is being redone. */
const RETRY_EVENT = "jarvis:retry";
export function announceRetry() {
  window.dispatchEvent(new Event(RETRY_EVENT));
}

export interface MessageActions {
  /** Answer again (offered on the last reply). */
  onRetry?: () => void;
  /** Answer again with another model (which the chat then keeps). */
  onRetryWith?: (v: ModelChoice) => void;
  /** Change this user message and answer again. Resolves true when it went through. */
  onEdit?: (text: string) => Promise<boolean>;
}

/**
 * A message waiting for the reply in progress (core's queue): dimmed, labelled "Waiting to send", and editable or
 * removable until core sends it.
 */
export function QueuedView({ item, position, showMeta = true }: { item: QueuedMessage; position: number; showMeta?: boolean }) {
  const [editing, setEditing] = useState(false);
  const save = async (text: string) =>
    (await rpcSafe("chat.queueEdit", { conversationId: item.conversationId, id: item.id, text }, "Couldn't change that message")) !== null;
  const remove = () => void rpcSafe("chat.queueRemove", { conversationId: item.conversationId, id: item.id }, "Couldn't remove that message");
  if (item.held) return <HeldQueuedView item={item} />;
  return (
    <div className={cx("msg msg--user msg--queued", editing && "is-editing")} aria-label={`Queued message ${position}`}>
      {item.attachments?.length ? <AttachmentList items={item.attachments} /> : null}
      {editing ? (
        <EditBox initial={item.text} onCancel={() => setEditing(false)} onSave={save} saveLabel="Save" />
      ) : (
        item.text && <div className="msg__bubble selectable">{item.text}</div>
      )}
      {showMeta && !editing && (
        <div className="msg__meta">
          <span className="msg__actions">
            <button type="button" className="msg__action" aria-label="Edit queued message" title="Edit" onClick={() => setEditing(true)}>
              <Pencil size={13} />
            </button>
            <button type="button" className="msg__action" aria-label="Remove queued message" title="Remove (it won't be sent)" onClick={remove}>
              <Trash2 size={13} />
            </button>
          </span>
          <span className="msg__queued" title="Sent when Argus finishes the reply in progress">
            Waiting to send{position > 1 ? ` (${position})` : ""}
          </span>
        </div>
      )}
    </div>
  );
}

/**
 * A message that was waiting when the backup the owner restored was made (`held`). It may have been sent before,
 * so it never sends by itself: Send puts it in the sending order (chat.queueRelease), Skip drops it. No Edit and
 * no bin: Skip is the one way to remove it.
 */
function HeldQueuedView({ item }: { item: QueuedMessage }) {
  const [busy, setBusy] = useState<"send" | "skip" | null>(null);
  const act = async (which: "send" | "skip") => {
    setBusy(which);
    const params = { conversationId: item.conversationId, id: item.id };
    if (which === "send") await rpcSafe("chat.queueRelease", params, "Couldn't send that message");
    else await rpcSafe("chat.queueRemove", params, "Couldn't skip that message");
    // On success the chat.queue event re-renders or removes this row; on failure (toast shown) the buttons come back.
    setBusy(null);
  };
  return (
    <div className="msg msg--user msg--queued msg--held" aria-label="Message from a restored backup">
      {item.attachments?.length ? <AttachmentList items={item.attachments} /> : null}
      {item.text && <div className="msg__bubble selectable">{item.text}</div>}
      <div className="msg__held">
        <span className="msg__held-note">From the backup you restored. It may already have been sent.</span>
        <span className="msg__held-actions">
          <Button size="sm" variant="secondary" loading={busy === "send"} disabled={busy !== null} onClick={() => void act("send")}>
            Send
          </Button>
          <Button size="sm" variant="secondary" loading={busy === "skip"} disabled={busy !== null} onClick={() => void act("skip")}>
            Skip
          </Button>
        </span>
      </div>
    </div>
  );
}

/**
 * Every message waiting in a chat, in core's order; the sending order's numbers skip restored (held) ones.
 * `withHeld`: show those too (the Conversations page). Home's caption and the popup leave them out: they add no
 * lines there, and nothing sends them by itself, so they wait for the chat to be opened.
 */
export function QueuedList({ conversationId, showMeta = true, withHeld = false }: { conversationId: string | null | undefined; showMeta?: boolean; withHeld?: boolean }) {
  const items = useJarvis((s) => (conversationId ? s.queued[conversationId] : undefined));
  const shown = withHeld ? items : items?.filter((q) => !q.held);
  if (!shown?.length) return null;
  let position = 0;
  return (
    <>
      {shown.map((q) => (
        <QueuedView key={q.id} item={q} position={q.held ? 0 : ++position} showMeta={showMeta} />
      ))}
    </>
  );
}

export const MessageView = memo(function MessageView({
  msg,
  streaming,
  showMeta = true,
  actions,
}: {
  msg: ChatMessage;
  streaming: boolean;
  showMeta?: boolean;
  actions?: MessageActions;
}) {
  const [editing, setEditing] = useState(false);
  const stopEditing = useCallback(() => setEditing(false), []);
  const providers = useJarvis((s) => s.providers);
  const time = useMemo(
    () => new Date(msg.createdAt).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" }),
    [msg.createdAt],
  );
  if (msg.role === "user") {
    const src = sourceLabel(msg.source);
    return (
      <div className={cx("msg msg--user", editing && "is-editing", msg.unanswered && actions?.onRetry && "msg--unanswered")} data-msg-id={msg.id}>
        {msg.attachments?.length ? <AttachmentList items={msg.attachments} /> : null}
        {editing ? (
          <EditBox initial={msg.text} onCancel={stopEditing} onSave={actions?.onEdit} closeOnRetry />
        ) : (
          msg.text && <div className="msg__bubble selectable">{msg.text}</div>
        )}
        {showMeta && !editing && (
          <div className="msg__meta">
            <span className="msg__actions">
              {msg.text && <CopyButton text={msg.text} />}
              {actions?.onEdit && (
                <button type="button" className="msg__action" aria-label="Edit" title="Edit" onClick={() => setEditing(true)}>
                  <Pencil size={13} />
                </button>
              )}
              {actions?.onRetry && (
                <button type="button" className="msg__action msg__action--text" title="Argus closed before answering this" onClick={actions.onRetry}>
                  <RotateCcw size={13} />
                  Answer
                </button>
              )}
            </span>
            {src && <span>{src}</span>}
            <span className="num">{time}</span>
          </div>
        )}
      </div>
    );
  }
  if (msg.role === "system" || msg.role === "tool") return null;
  const follow = widgetsFollowText(msg.toolCalls);
  const empty = !msg.text && (follow || !msg.toolCalls?.length);
  return (
    <div className="msg msg--assistant" data-msg-id={msg.id}>
      <ToolChips calls={msg.toolCalls} expandable visuals={!follow} />
      {empty && streaming ? (
        <div className="thinking-dots" aria-label="Thinking">
          <span />
          <span />
          <span />
        </div>
      ) : msg.text ? (
        <Markdown text={msg.text} streaming={streaming} />
      ) : null}
      {follow && <Visuals calls={msg.toolCalls} />}
      {/* A turn that failed before saying anything has the same plain sentence as its text and its error. */}
      {msg.error && msg.error.trim() !== msg.text.trim() && <div className="msg__error">{msg.error}</div>}
      {showMeta && !streaming && (msg.model || msg.text || msg.error) && (
        <div className="msg__meta">
          {msg.model && (
            <span className="mono" title={msg.modelLabel && msg.modelLabel !== msg.model ? `${msg.provider ?? ""} ${msg.model}`.trim() : undefined}>
              {replyModelLabel(providers, msg)}
            </span>
          )}

          <span className="num">{time}</span>
          <span className="msg__actions">
            {msg.text && <CopyButton text={msg.text} />}
            {actions?.onRetry && (
              <button type="button" className="msg__action" aria-label="Try again" title="Try again" onClick={actions.onRetry}>
                <RotateCcw size={13} />
              </button>
            )}
            {actions?.onRetryWith && (
              <ModelPicker
                value={msg.provider && msg.model ? { provider: msg.provider, model: msg.model } : null}
                onChange={actions.onRetryWith}
                trigger={{ icon: <Repeat2 size={13} />, label: "Try again with another model", className: "msg__action" }}
                align="start"
                placement="auto"
              />
            )}
          </span>
        </div>
      )}
    </div>
  );
});
