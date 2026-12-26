/**
 * Argus wire protocol — the single source of truth shared by:
 *   - core/     (Node sidecar; the server)
 *   - desktop/  (Tauri + React UI; client over ws://127.0.0.1:7717/ws)
 *   - android/  (Kotlin client over wss://<host>:7718/ws; mirrors these types by hand
 *                in android/app/src/main/java/dev/jarvis/app/net/Protocol.kt)
 *
 * Transport: WebSocket, UTF-8 JSON text frames. One JSON object per frame.
 * Every frame has a `t` (type) discriminator. Binary frames are used ONLY on the
 * dedicated audio sockets (see AUDIO SOCKETS below), never on /ws.
 *
 * Change rules: additive changes only; bump PROTOCOL_VERSION on breaking change.
 */

export * from "./task-routing.ts";

export const PROTOCOL_VERSION = 1;

export const PORTS = {
  /** Plain WS + HTTP, bound to 127.0.0.1 only. Desktop UI + Tauri audio. */
  local: 7717,
  /** TLS (self-signed, fingerprint pinned via pairing QR), bound to 0.0.0.0. Phones. */
  remote: 7718,
} as const;

// ───────────────────────────── Primitives ─────────────────────────────

/** ADDITIVE (satellite): "pc" = another Windows PC paired to this one (a laptop running Argus in
 *  "Connect to my main PC" mode). It relays its UI to this PC and advertises its own PC tools. */
export type DeviceKind = "desktop" | "android" | "pc";
export type Role = "user" | "assistant" | "system" | "tool";
export type Risk = "safe" | "risky" | "dangerous";

/** Provider ids. Model ids are free-form strings from ProviderInfo.models.
 *  ADDITIVE (core, 2026-11-18): "local" = core-managed llama.cpp `llama-server` (OpenAI-compatible,
 *  127.0.0.1:18080). It is the default provider; "ollama" remains for any other installed Ollama models. */
export type ProviderId = "local" | "ollama" | "claude" | "codex";

/** How much Argus may do without asking. "auto" = decided by model tier (see AutonomyTier). */
export type AutonomyMode = "auto" | "full" | "confirm-risky" | "confirm-all";
/** Resolved per-model tier. frontier → full autonomy when mode is "auto". */
export type AutonomyTier = "frontier" | "standard";

/** In-memory diagnostics for this desktop only. No words, identifiers, samples or speaker features. */
export interface VoiceDiagnostics {
  enrolled: boolean;
  turns: number;
  interruptions: number;
  ducks: number;
  errors: number;
  empty: number;
  disconnected: number;
  filtered: number;
  partialMs: number;
  pauseMs: number;
  intervals: { label: string; n: number; median: number; p95: number }[];
}

export type VoiceState =
  | "off"        // voice disabled / no mic
  | "idle"       // listening for wake word only
  | "listening"  // capturing an utterance (after wake word / push-to-talk)
  | "transcribing"
  | "thinking"   // LLM working
  | "speaking";  // TTS playing

export interface DeviceInfo {
  id: string;            // stable per install (uuid)
  name: string;          // "Casey's S24", "Home-PC"
  kind: DeviceKind;
  appVersion: string;
}

/** JSON-schema-ish tool definition (subset: type/properties/required/enum/description/items). */
export interface ToolSpec {
  name: string;          // snake_case, unique. Phone tools are prefixed "phone_".
  description: string;
  parameters: JsonSchema;
  risk: Risk;
}
export interface JsonSchema {
  type: "object" | "string" | "number" | "integer" | "boolean" | "array";
  description?: string;
  properties?: Record<string, JsonSchema>;
  required?: string[];
  enum?: (string | number)[];
  items?: JsonSchema;
}

// ───────────────────────────── Domain objects ─────────────────────────────

export interface ConversationSummary {
  id: string;
  title: string;
  updatedAt: number;     // epoch ms
  provider: ProviderId;
  model: string;
  messageCount: number;
  /** ADDITIVE: when the chat started (epoch ms). */
  createdAt?: number;
  /** ADDITIVE: when the user settled (filed away) the chat; null/absent = open. Sending a message reopens it. */
  settledAt?: number | null;
  /** ADDITIVE (1.5): true when someone picked this chat's model, so it keeps it. false = the chat follows the
   *  default model (Settings.provider/model). Either way provider/model above are the model that will answer
   *  the NEXT message (cores before 1.5: the model of the last reply). Absent = an older core. */
  pinned?: boolean;
  /** ADDITIVE (1.12): when the user pinned the chat to the top of their list (conversations.pin); null/absent = not
   *  pinned. Not the model pin above. */
  pinnedAt?: number | null;
}

/** ADDITIVE (1.14): Argus's Chrome, the owner's browser on Argus's own profile (chrome.status). */
export interface ChromeStatus {
  /** The browser it runs as ("Google Chrome"), or null when none is installed. */
  browser: string | null;
  /** Its profile folder (%LOCALAPPDATA%\Argus Chrome). */
  profileDir: string;
  /** A browser has the profile open. */
  running: boolean;
  /** Argus can see it (it runs with the debugging port). Running but not visible = opened without Argus's shortcut. */
  visible: boolean;
  tabs: number;
  shortcuts: { startMenu: boolean; desktop: boolean };
  /** Still in the pre-1.14 folder inside the install folder (it moves at a start when the browser is closed). */
  oldLocation: boolean;
  /** ADDITIVE (1.17): research in this browser. `never`: the sites it may not open or read, as in force now;
   *  `builtIn`: that's Argus's own list (the owner hasn't set one). The switch itself is Settings.research.browser. */
  research?: { never: string[]; builtIn: boolean };
}

/** ADDITIVE (1.15): Proton Pass as Argus sees it (vault.status). Never holds a secret. */
export interface VaultStatus {
  state: "not-installed" | "signed-out" | "locked" | "keyring" | "vault-missing" | "ready" | "error" | "unavailable";
  /** One plain sentence for the Settings page. */
  message: string;
  vaultName: string;
  /** pass-cli's version, when installed. */
  version?: string;
  /** The Proton account pass-cli is signed in to. */
  account?: string;
  /** The session has pass-cli's own lock (a lock code the owner set in a console). */
  sessionLock?: boolean;
  /** Logins in the vault (ready). */
  logins?: number;
  /** The vault's sites and their accounts (titles and usernames only), once Argus has listed them. */
  sites?: VaultSiteLogins[];
  /** A console window Argus opened for the owner is still open. */
  console?: "install" | "signIn" | "unlock" | null;
  checkedAt: number;
}

/** ADDITIVE (1.15): one site in the vault and the accounts saved for it. */
export interface VaultSiteLogins {
  site: string;
  accounts: { title: string; username: string }[];
}

/** ADDITIVE (1.23): a login saved in Argus itself (vault.own). Never holds a secret. */
export interface OwnLoginInfo {
  id: string;
  /** Its registrable domain ("github.com"). */
  site: string;
  /** The page it was saved on, or the address the owner typed. */
  url: string;
  username: string;
  /** It has a one-time code key saved. */
  hasCode: boolean;
  updatedAt: number;
}

/** ADDITIVE (1.23): a sign-in the owner just typed in the built-in browser, which Argus could save (vault.typed). */
export interface LoginOffer {
  id: string;
  site: string;
  /** Empty when the page didn't say; the owner fills it in. */
  username: string;
  /** This account is saved already, with another password. */
  changed: boolean;
}

/** ADDITIVE (1.15): one sign-in Argus filled, or tried to (vault.recent). */
export interface VaultSignIn {
  id: string;
  at: number;
  site: string;
  /** The account's username or email (shown to the owner, never a secret). */
  account: string;
  /** The login's title in Proton Pass. */
  title: string;
  outcome: "submitted" | "filled" | "2fa" | "code" | "failed" | "declined";
  /** "On this PC", "On <phone>", "Always OK" ... */
  approvedBy: string;
  /** What happened, one sentence (no secrets). */
  detail: string;
  conversationId?: string;
}

/**
 * ADDITIVE (1.17): one chapter of the in-app guide (the files in docs/guide). `markdown` is plain Markdown: headings,
 * paragraphs, lists, bold and italics, block quotes and links. Two link kinds are the app's own: `guide:<id>` opens
 * another chapter and `settings:<section>` opens that Settings section in the desktop app (a phone shows its words).
 */
export interface GuideChapter {
  /** Stable id ("talking", "calls"), used by `guide:` links. */
  id: string;
  title: string;
  /** The heading it's listed under ("Start here", "Every day"…), in the order chapters arrive. */
  group: string;
  /** One line under the title in the list. */
  summary: string;
  markdown: string;
}

/** ADDITIVE (1.17): the whole guide. `rev` changes when any chapter does. */
export interface Guide {
  rev: string;
  chapters: GuideChapter[];
}

/** ADDITIVE (1.12): one optional piece of setup (setup.checklist) and whether it's done. */
export interface SetupChecklistItem {
  id: "claude" | "phone" | "voice" | "mail" | "files" | "news" | "money" | "browser" | "phoneNotices";
  /** "Connect an email account". */
  label: string;
  /** What it unlocks, one sentence. */
  detail: string;
  done: boolean;
  /** Where to do it: the desktop's Settings section id (or a page: "devices"). */
  section: string;
}

/** ADDITIVE (1.7): one result of conversations.search. */
export interface ConversationSearchHit {
  conversation: ConversationSummary;
  /** The best-matching message (absent when only the title matched). Open the chat and scroll to it. */
  messageId?: string;
  role?: "user" | "assistant";
  /** Plain text around the match (whitespace collapsed, light markdown removed, may start/end with "…"),
   *  with the matched words as [start, end) offsets into `text`. */
  snippet?: { text: string; ranges: [number, number][] };
  /** True when the title matched too. */
  titleMatch?: boolean;
  /** How many messages in the chat matched. */
  matches?: number;
}

export interface ToolCallView {
  id: string;
  name: string;
  /** Short human summary, e.g. "Opening Spotify" — generated by core. */
  label: string;
  args: unknown;
  status: "pending-confirmation" | "running" | "done" | "error" | "denied";
  result?: string;       // truncated, human-readable
  device?: string;       // device id that executed it (phone tools)
  /** ADDITIVE (visuals): an in-chat visual this call produced (map, chart, card…). Clients render it
   *  with the assistant message; persisted with the message's tool calls. Unknown kinds must be ignored. */
  visual?: Visual;
}

// ───────────────────────────── Visuals (ADDITIVE) ─────────────────────────────
//
// Typed widgets a tool can attach to an assistant reply (ToolCallView.visual). Produced by core's
// show_* rendering tools and by data tools (directions, nearby_places, wikipedia, weather…).
// Clients render what they know and ignore any other `kind`. All text is plain (no markdown/HTML).

export type Visual =
  | MapVisual
  | ChartVisual
  | TableVisual
  | CardVisual
  | TimelineVisual
  | ChecklistVisual
  | DiagramVisual
  | QuizVisual
  | WeatherVisual
  | StockVisual
  | StocksVisual
  | ImageVisual;

interface VisualBase {
  /** Optional heading shown above the widget. */
  title?: string;
  /** Optional one-line note below it (source, units, "as of…"). */
  caption?: string;
}

export interface LatLon { lat: number; lon: number; }

export interface MapMarker extends LatLon {
  label?: string;
  /** Second line in the popup / list (address, rating, distance…). */
  detail?: string;
  /** Styling hint. "you" = the user's location; origin/destination for routes. */
  role?: "place" | "origin" | "destination" | "you";
}

export interface MapRoute {
  /** [lat, lon] pairs, already simplified by core (≤ 500 points). */
  points: [number, number][];
  distanceM?: number;
  durationS?: number;
  mode?: "driving" | "walking" | "cycling";
  /** A few human-readable turn instructions. */
  steps?: string[];
}

export interface MapVisual extends VisualBase {
  kind: "map";
  center?: LatLon;
  zoom?: number;            // 1..19; ignored when fitting
  markers?: MapMarker[];
  route?: MapRoute;
  /** Fit the view to markers + route (default true when there is more than one point). */
  fit?: boolean;
}

export interface ChartSeries {
  name: string;
  values: (number | null)[];   // aligned with ChartVisual.labels
}
export interface ChartVisual extends VisualBase {
  kind: "chart";
  type: "bar" | "line" | "area";
  labels: string[];            // x-axis categories
  series: ChartSeries[];       // 1..4
  unit?: string;               // e.g. "°C", "$", "%"
  /** Start the value axis at zero (default true for bars). */
  zero?: boolean;
}

export interface TableVisual extends VisualBase {
  kind: "table";
  columns: string[];
  rows: string[][];
  /** Per-column alignment; numbers usually "right". */
  align?: ("left" | "right" | "center")[];
}

export interface CardVisual extends VisualBase {
  kind: "card";
  title: string;
  subtitle?: string;
  body?: string;
  image?: { url: string; alt?: string };
  facts?: { label: string; value: string }[];
  /** `detail` is ADDITIVE: a quiet second line under the link (sources, age, why it's there). */
  links?: { label: string; url: string; detail?: string }[];
}

export interface TimelineVisual extends VisualBase {
  kind: "timeline";
  items: { date: string; title: string; detail?: string }[];
}

export interface ChecklistVisual extends VisualBase {
  kind: "checklist";
  /** "steps" = numbered procedure; "checklist" = tickable items (ticks are local to the viewer). */
  style: "steps" | "checklist";
  /** ADDITIVE (1.7): `id` = the UserListItem this row shows (when listId is set). */
  items: { text: string; detail?: string; done?: boolean; id?: string }[];
  /** ADDITIVE (1.7): a saved list (UserList.id). Clients that know lists show its live state and tick with
   *  lists.update; others tick locally as before. */
  listId?: string;
}

export interface DiagramVisual extends VisualBase {
  kind: "diagram";
  direction?: "LR" | "TB";
  nodes: { id: string; label: string }[];
  edges: { from: string; to: string; label?: string }[];
}

/**
 * ADDITIVE (1.4.1): a weather widget (current conditions, today, the next hours and days). `code` is
 * a WMO weather code (Open-Meteo). Temperatures are in `unit`.
 */
export interface WeatherVisual extends VisualBase {
  kind: "weather";
  place: string;
  unit: "°C" | "°F";
  now: { temp: number; feels?: number; code: number; isDay?: boolean; condition: string; humidity?: number; wind?: string };
  today?: { high: number; low: number; precipChance?: number; sunrise?: string; sunset?: string; rain?: string };
  /** Next hours from now: time label ("3pm"), temperature, rain chance (%). */
  hours?: { time: string; temp: number; code: number; isDay?: boolean; precip?: number }[];
  /** The next few days after today. */
  days?: { day: string; high: number; low: number; code: number; precipChance?: number }[];
  /** ADDITIVE: weather alerts in force there (US National Weather Service), most severe first. */
  alerts?: { event: string; until?: string; severe?: boolean }[];
}

/**
 * ADDITIVE (stock analysis): one price history, as offsets from `start`. A point's time is
 * `start + t[i] * step` (unix seconds; `step` 60 for intraday, 86400 for daily and weekly bars, so a daily
 * point's time may be off by the hour a DST change moves the open). `c` = closing prices; `b` = the
 * benchmark's closes (S&P 500 through SPY) at the same points, for an overlay rescaled to start where `c` starts.
 */
export interface StockSeries {
  /** "1D" (5-minute bars), "5D" (30-minute), "1Y" (daily: 1M, 6M and YTD are cut from it), "5Y" (weekly). */
  range: "1D" | "5D" | "1Y" | "5Y";
  start: number;
  step: number;
  t: number[];
  c: number[];
  b?: number[];
  /** 1D only: the previous session's close, the base of the day's change. */
  prevClose?: number;
}

/** ADDITIVE (stock analysis): a fact with an optional meaning for its colour ("up" green, "down" red). */
export interface StockStat {
  label: string;
  value: string;
  tone?: "up" | "down";
  /** A quiet second line ("S&P 500 +12.1%", "of the 52-week range"). */
  detail?: string;
}

/**
 * ADDITIVE (stock analysis): the stock_analysis tool's widget for one stock, ETF or fund. A snapshot: every
 * number is embedded (kept under ~30 KB) and persisted with the message. Money values are in `currency`.
 */
export interface StockVisual extends VisualBase {
  kind: "stock";
  symbol: string;
  name: string;
  exchange?: string;
  currency: string;
  /** "equity" has fundamentals; the others show price data only. */
  type: "equity" | "etf" | "fund" | "index" | "crypto" | "other";
  sector?: string;
  industry?: string;
  price: number;
  change?: number;
  changePct?: number;
  marketState?: "pre" | "open" | "post" | "closed";
  /** Epoch ms of the last price. */
  asOf: number;
  /** "S&P 500" when the series carry `b`. */
  benchmark?: string;
  series: StockSeries[];
  /** The key-stats grid, already formatted. */
  stats: StockStat[];
  /** Total price change over 1M, 6M, YTD, 1Y, 5Y (percent), and the benchmark's over the same span. */
  returns?: { label: string; pct: number; bench?: number }[];
  /** Revenue, net income and free cash flow by fiscal year (the last entry may be "TTM"). */
  financials?: {
    years: { label: string; revenue?: number; netIncome?: number; fcf?: number }[];
    /** e.g. "Fiscal years end in January." */
    note?: string;
  };
  /** Multiples now, against the stock's own past (low, median, high) and its peers. */
  valuation?: {
    peers: string[];
    rows: { label: string; now?: number; low?: number; median?: number; high?: number; peers?: (number | null)[]; unit?: "x" | "%"; better?: "low" | "high" }[];
    /** "FY2022–FY2026 and the last 5 quarters". */
    history?: string;
  };
  /** Reverse DCF: the yearly free-cash-flow growth for 10 years that today's price implies. */
  impliedGrowth?: { pct: number; note: string };
  bull: string[];
  bear: string[];
  headlines?: { title: string; outlet?: string; time?: number; url: string }[];
  earnings?: { date: number; estimate?: boolean };
  filings?: { form: string; date: string; url: string; what?: string }[];
  /** Parts that couldn't be fetched ("fundamentals", "headlines"…). */
  missing?: string[];
}

/** ADDITIVE (stock analysis): stock_analysis's widget for 2-4 symbols side by side. */
export interface StocksVisual extends VisualBase {
  kind: "stocks";
  asOf: number;
  items: { symbol: string; name: string; currency: string; price: number; change?: number; changePct?: number; marketState?: StockVisual["marketState"] }[];
  /** "1Y" daily and "5Y" weekly closes, one line per item aligned to `t` (null before an item's first trade). */
  series: { range: "1Y" | "5Y"; start: number; step: number; t: number[]; lines: (number | null)[][]; b?: number[] }[];
  benchmark?: string;
  /** One row per metric; `values` per item, already formatted; `best` = index of the best value, if the row has one. */
  metrics: { label: string; values: (string | null)[]; best?: number; section?: string }[];
  missing?: string[];
}

/**
 * ADDITIVE (1.15): a picture a tool took (ToolResult.images: a screenshot of a tab in Argus's Chrome or of the
 * browser agent's page), shown with the reply. Set by the runner for a tool result with one JPEG/PNG and no visual of
 * its own; stored with the chat like every visual (so at most 400,000 base64 characters). The phone shows it from
 * 1.15 (tap for full screen); the desktop and older phones skip the unknown kind.
 */
export interface ImageVisual extends VisualBase {
  kind: "image";
  /** The picture itself, base64 without a data: prefix. */
  base64: string;
  mime: "image/jpeg" | "image/png";
  /** What it shows, for screen readers (the tool's first line: "Screenshot of t2 · Example Domain …"). */
  alt?: string;
}

export interface QuizVisual extends VisualBase {
  kind: "quiz";
  question: string;
  options: string[];
  /** Index into options of the correct answer. */
  answer: number;
  explanation?: string;
}

export interface ChatMessage {
  id: string;
  conversationId: string;
  role: Role;
  text: string;
  createdAt: number;
  /** assistant messages only */
  provider?: ProviderId;
  model?: string;
  toolCalls?: ToolCallView[];
  /** where the user message came from */
  source?: "desktop-text" | "desktop-voice" | "phone-text" | "phone-voice" | "system" | "pc-text" | "pc-voice" | "phone-share"; // pc-* ADDITIVE: from a paired PC (satellite); phone-share ADDITIVE: Android share sheet
  error?: string;
  /** ADDITIVE (1.3): files/images the user attached to this message (metadata only; the bytes are not
   *  sent back). Images carry a small JPEG thumbnail so clients can show them in the bubble. */
  attachments?: Attachment[];
  /** ADDITIVE (1.5, assistant messages): the human name of the model that really answered, e.g. "Qwen3.6 35B-A3B"
   *  or the local model's CPU fallback "Qwen3.5 9B (CPU, graphics card busy)". Show it instead of `model`. */
  modelLabel?: string;
  /** ADDITIVE (user messages): the chat's last message, never answered because Argus stopped or crashed
   *  mid-reply (not because Stop was pressed). Offer "Answer this" (chat.retry answers it). */
  unanswered?: boolean;
}

/**
 * ADDITIVE (1.5): a message the user sent while Argus was still answering in that chat. Core keeps it and
 * sends it, in order, when the current reply finishes (or is stopped). Until then it can be edited or removed
 * (chat.queueEdit / chat.queueRemove). When it is sent, `id` becomes the user message's id (message.created).
 */
export interface QueuedMessage {
  id: string;
  /** ADDITIVE (1.19.1): waiting in the backup that was restored, so it may already have been done. Held, not sent:
   *  chat.queueRelease sends it, chat.queueRemove drops it; other messages in the chat don't wait behind it. */
  held?: boolean;
  conversationId: string;
  text: string;
  createdAt: number;
  source?: ChatMessage["source"];
  attachments?: Attachment[];
}

/** ADDITIVE (1.3): one attachment on a user message. */
export interface Attachment {
  id: string;
  name: string;              // file name ("lecture7.pdf", "screenshot.png")
  mime: string;
  bytes: number;
  kind: "image" | "document" | "text";
  /** Images only: data:image/jpeg;base64,… thumbnail, at most ~320 px on the long side. */
  thumb?: string;
  /** Documents/text: how many characters of text core extracted (0 = nothing readable). */
  chars?: number;
}

/** ADDITIVE (1.3): a file sent with chat.send. Images go to vision-capable models; PDFs, Word,
 *  PowerPoint, Excel/CSV and plain-text files are converted to text by core and added to the turn. */
export interface AttachmentUpload {
  name: string;
  mime: string;
  /** File contents, base64 (no data: prefix). Max 20 MB decoded per file, 5 files per message.
   *  Clients downscale images to at most 1568 px on the long side (JPEG) before sending. */
  dataBase64: string;
  /** Images: client-made data:image/jpeg;base64 thumbnail (≤ 320 px). Stored as Attachment.thumb. */
  thumb?: string;
}

// ───────────────────────────── Timers, routines, activity (ADDITIVE 1.3) ─────────────────────────────

/** When a timer/reminder/routine repeats. Times are local wall-clock "HH:MM" (24 h). */
export interface Repeat {
  /** "daily" = every day; "weekdays" = Mon–Fri; "weekly" = on `days`; "interval" = every `everyMinutes`.
   *  ADDITIVE (1.9): "monthly" = on `monthDay` or the `nth` of `days[0]`; "yearly" = on `month` `monthDay`.
   *  Clients that don't know a freq should show the item as repeating without guessing its next run. */
  freq: "daily" | "weekdays" | "weekly" | "interval" | "monthly" | "yearly";
  /** weekly: 0 = Sunday … 6 = Saturday. monthly with `nth`: the one weekday. */
  days?: number[];
  /** daily/weekdays/weekly/monthly/yearly: "08:00". */
  time?: string;
  /** interval only: minutes between runs (15..1440). */
  everyMinutes?: number;
  /** ADDITIVE (1.9) daily/weekly/monthly: every N days/weeks/months (absent = 1), counted from the previous run. */
  interval?: number;
  /** ADDITIVE (1.9) monthly/yearly: day of the month, 1..31 (a shorter month: its last day), -1 = the last day. */
  monthDay?: number;
  /** ADDITIVE (1.9) monthly: the nth `days[0]` of the month, 1..4 or -1 = the last ("last Friday of the month"). */
  nth?: number;
  /** ADDITIVE (1.9) yearly: the month, 1..12. */
  month?: number;
}

export interface TimerInfo {
  id: string;
  /** timer = countdown; reminder = says `label` at a time; routine = Argus runs `prompt` as a turn at that time. */
  kind: "timer" | "reminder" | "routine";
  label: string;
  dueAt: number;             // next fire time, epoch ms
  createdAt: number;
  repeat?: Repeat;
  /** routine only: what Argus is asked to do ("Give me my briefing"). */
  prompt?: string;
  conversationId?: string;
  /** ADDITIVE (1.6): a paused routine or repeating reminder (listed, but doesn't fire until resumed).
   *  ADDITIVE (1.9): countdown timers can be paused too; `remainingMs` is then the time they had left. */
  paused?: boolean;
  /** ADDITIVE (1.9): a paused countdown timer's time left (ms); resuming starts it from there. */
  remainingMs?: number;
  /** ADDITIVE (1.9): a place reminder (kind "reminder", dueAt 0): goes off when the phone arrives at or leaves
   *  the place. The phone named by place.deviceId watches it by itself (no network) and reports timers.placeFired. */
  place?: PlaceTrigger;
  /** ADDITIVE (proactive): a context reminder (kind "reminder", dueAt 0): goes off at a moment rather than a time or
   *  a place ("when I next sit at the PC", "when I open Spotify", "when I next talk to Sam", "after this meeting").
   *  Core watches for it; phones only list it. */
  context?: ContextTrigger;
  /** ADDITIVE (scheduled calls): a routine that is a phone call from Argus to the user's own number
   *  (Settings.calls.myNumber). `prompt` is set to the purpose too, so older apps list it as a routine. */
  call?: ScheduledCall;
  /** ADDITIVE (1.16): a timed reminder that turns into a phone call to the user's own number when nobody answers it
   *  (Done, Snooze, dismissing it, or talking to Argus) within this many minutes of going off (1..120). */
  callAfterMin?: number;
}

/** ADDITIVE (scheduled calls): what a scheduled call to the user is for. */
export interface ScheduledCall {
  /** In the user's words: "wake me up", "remind me to leave for the dentist". */
  purpose: string;
  kind: ScheduledCallKind;
  /** Wake-up calls: how many more times to ring when nobody answers (default 1, 0..3). */
  retries?: number;
  /** A call-back the user asked for on a call ("call me back in 10"): how many deep (max 3). */
  snoozed?: number;
  /**
   * ADDITIVE (1.18): the purpose is the user's own, as they saw or said it: approved on schedule_call's card, said on
   * a call (or texted) with nothing from outside in it, or Argus's own fixed words. Without it (set with no card, a
   * reminder's text, older rows) the purpose is only a topic on the call: never acted on by itself, and a spoken yes
   * covers one step at a time (the model that wrote it may have been steered by a page or an email read earlier).
   */
  vetted?: boolean;
}

export type ScheduledCallKind = "wake" | "briefing" | "reminder" | "checkin" | "custom";

/** ADDITIVE (proactive): the moment a context reminder goes off. */
export interface ContextTrigger {
  /** pc = next back at the PC; app = an app comes to the front; person = a message or call with them, or asking Argus
   *  to contact them; meeting-end = when that meeting ends. */
  on: "pc" | "app" | "person" | "meeting-end";
  /** The app ("Spotify"), the person ("Sam") or the meeting's title. */
  name?: string;
  /** meeting-end: the meeting's end (epoch ms). */
  until?: number;
  /** pc: the user has been away since it was set, so the next return fires it. */
  armed?: boolean;
}

/** ADDITIVE (1.9): where and when a place reminder goes off. */
export interface PlaceTrigger {
  /** "Home", "Costco, Ikea Way". */
  name: string;
  lat: number;
  lon: number;
  radiusM: number;
  on: "arrive" | "leave";
  /** Every time (at most once every few hours), not just the next time. */
  every?: boolean;
  /** The phone that watches it (DeviceInfo.id). */
  deviceId: string;
  /** Last time it went off (repeating ones). */
  firedAt?: number;
}

/** ADDITIVE (1.9): where the car was left ("where did I park?"). Saved on the phone and synced; the newest `at` wins. */
export interface ParkingSpot {
  lat: number;
  lon: number;
  accuracyM?: number;
  /** When it was saved (or cleared), epoch ms. */
  at: number;
  /** "Level 3, row F". */
  note?: string;
  /** Street address, when the phone could look it up. */
  address?: string;
  /** The car was picked up: the spot is gone (kept only so an older save can't bring it back). */
  cleared?: boolean;
}

/** One thing Argus did (a tool call that changed something or reached outside). */
export interface ActivityItem {
  id: string;
  at: number;                // epoch ms
  conversationId?: string;
  tool: string;              // "write_file", "run_powershell", "phone_send_sms", …
  label: string;             // human summary, e.g. "Wrote C:\\notes\\todo.md"
  risk: Risk;
  status: "done" | "error" | "denied" | "undone";
  /** Device that executed it (phone tools); absent = this PC. */
  device?: string;
  /** Short result or error text. */
  detail?: string;
  /** true when activity.undo can reverse it (e.g. restore the previous version of a written file). */
  undoable?: boolean;
}

export interface CalendarFeed {
  id: string;
  name: string;              // "School", "Google Calendar"
  /** Host only, for display ("canvas.instructure.com"); the full secret URL never leaves core. */
  host: string;
  ok: boolean;
  lastError?: string;
  lastFetchedAt?: number;
  eventCount?: number;
}

// ───────────────────────────── Lists (ADDITIVE 1.7) ─────────────────────────────

/** A named quick-capture list (shopping, to-do, packing…). Items are in display order. */
export interface UserList {
  id: string;
  name: string;
  createdAt: number;
  updatedAt: number;
  items: UserListItem[];
}
export interface UserListItem {
  id: string;
  text: string;
  done: boolean;
  createdAt: number;
  doneAt?: number;
  /** ADDITIVE (1.7): when the item last changed (text or ticked), epoch ms. Phones syncing offline edits use it
   *  for last-write-wins. */
  updatedAt?: number;
}

export interface CalendarEvent {
  id: string;
  feedId: string;
  title: string;
  start: number;             // epoch ms
  end?: number;
  allDay?: boolean;
  location?: string;
  /** Canvas-style assignments/deadlines are flagged so UIs can say "due". */
  due?: boolean;
  /** ADDITIVE (1.8): "jarvis" = Argus's own calendar (feedId "jarvis"; editable with calendar.update/delete);
   *  "feed" = a linked calendar, read-only. Absent = feed (older cores). */
  source?: "jarvis" | "feed";
  /** ADDITIVE (1.8): the calendar's display name ("Argus", "School (Canvas)"). */
  calendarName?: string;
  /** ADDITIVE (1.8) Argus events: the stored event's id (a whole series for a repeating event). */
  eventId?: string;
  /** ADDITIVE (1.8) repeating Argus events: this occurrence's original start (epoch ms), which names "this one"
   *  in calendar.update / calendar.delete. Stays the same after the occurrence is moved. */
  occurrence?: number;
  /** ADDITIVE (1.8) Argus events: how the series repeats (on every occurrence of it). */
  repeat?: CalendarRepeat;
  notes?: string;
  /** ADDITIVE (1.8) Argus events: alerts, minutes before the start (0 = at the start). */
  alerts?: number[];
  /** ADDITIVE (1.8) Argus events: the IANA time zone its wall-clock times belong to. */
  tz?: string;
  /** ADDITIVE (1.8): last change (Argus events), epoch ms. Phones syncing offline edits send it back as `at`. */
  updatedAt?: number;
  /** ADDITIVE (alarms on the calendar): something Argus set to go off (a reminder, timer, routine or call on this
   *  PC, or an alarm or timer in a phone's clock app), past or still to come. feedId "alarms", source "feed",
   *  calendarName "Alarms & reminders", `end` = `start`. Read-only as an event, and it never has an alert of its
   *  own: the item rings through its own path only (timers, or the phone's clock app). Older apps show it as a
   *  linked calendar's event titled like "Phone alarm: Gym". */
  alarm?: CalendarAlarmInfo;
}

/** ADDITIVE (alarms on the calendar): what a calendar entry Argus set is. */
export interface CalendarAlarmInfo {
  /** reminder / timer / routine / call: this PC's (TimerService; `id` = the timer id for timers.cancel, timers.update);
   *  phone-alarm / phone-timer: a phone's clock app (`id` = the record's id for alarms.cancel). */
  kind: "reminder" | "timer" | "routine" | "call" | "phone-alarm" | "phone-timer";
  id: string;
  /** What it's for ("Gym"); "" when it has no name. */
  label: string;
  /** pending = still to go off; fired = went off (a phone's: its time passed); missed = the PC was off or asleep
   *  for hours; cancelled; paused (a repeating item's runs while it's paused). */
  state: "pending" | "fired" | "missed" | "cancelled" | "paused";
  /** Phone ones: the phone's name. */
  device?: string;
  /** How it repeats, in words ("every weekday at 07:00"). */
  repeat?: string;
  /** Went off at a place or a moment rather than at a time ("when you arrive at Home"): `start` is when it did. */
  trigger?: string;
}

/** ADDITIVE (alarms on the calendar): an alarm or timer a phone set (or cancelled) in its clock app by itself, while
 *  the PC was out of reach (the offline assistant). Sent with alarms.report when the PC is back. */
export interface PhoneAlarmReport {
  /** Unique per action on that phone: the same key again is ignored (a retry after a lost answer). */
  key: string;
  action: "set" | "cancel";
  kind: "alarm" | "timer";
  /** alarm: the clock time, 24-hour. A cancel without them is "the next alarm" (ALARM_SEARCH_MODE_NEXT). */
  hour?: number;
  minute?: number;
  /** alarm: weekdays it repeats on, 0 = Sunday … 6 = Saturday (absent = once). */
  days?: number[];
  /** timer: length in seconds. */
  seconds?: number;
  label?: string;
  /** When it was done on the phone (epoch ms). */
  at: number;
}

/** ADDITIVE (1.8): how an Argus calendar event repeats. */
export interface CalendarRepeat {
  freq: "daily" | "weekly" | "monthly" | "yearly";
  /** Every N days/weeks/months/years (default 1; 2 = "every other"). */
  interval?: number;
  /** weekly: 0 = Sunday … 6 = Saturday (default: the start's weekday). */
  days?: number[];
  /** monthly: on the nth of the start's weekday (1..4, -1 = last) instead of the same date ("first Monday"). */
  nth?: number;
  /** Last day it can happen, "YYYY-MM-DD" (inclusive), in the event's time zone. */
  until?: string;
  /** Number of occurrences (instead of until). */
  count?: number;
}

/** ADDITIVE (1.8): an Argus event as created or changed from a UI. Times are epoch ms; all-day events use the
 *  local midnight of their first day (`end` = the midnight after the last day). */
export interface CalendarEventInput {
  title?: string;
  start?: number;
  end?: number;
  allDay?: boolean;
  /** IANA zone (default: the PC's). */
  tz?: string;
  location?: string;
  notes?: string;
  alerts?: number[];
  /** null = stop repeating. */
  repeat?: CalendarRepeat | null;
}

/** ADDITIVE (1.8): an upcoming alert of an Argus event (phones keep a backup alarm for each, like reminders). */
export interface CalendarAlert {
  /** "<id>~<dueAt>", the notify.runKeys entry core's own notice carries (and timers.delivered takes). */
  key: string;
  id: string;
  dueAt: number;
  title: string;
  body: string;
  eventId: string;
  eventStart: number;
}

/** ADDITIVE (1.8): a free stretch of time (calendar.free). */
export interface FreeSlot {
  start: number;
  end: number;
}

// ───────────────────────────── Lights (ADDITIVE 1.3) ─────────────────────────────

export interface LightDevice {
  id: string;
  name: string;              // "Bedroom lamp"
  room?: string;
  online: boolean;
  on?: boolean;
  brightness?: number;       // 0..100
  /** Kelvin, when the bulb supports white temperature. */
  colorTemp?: number;
  colorTempRange?: [number, number];
  /** "#rrggbb", when the bulb supports colour. */
  color?: string;
  supportsColor?: boolean;
  /** ADDITIVE (1.4): the user told Argus to ignore this light (shown in Settings only; never counted or controlled). */
  ignored?: boolean;
  /** ADDITIVE (1.12): while offline, when the bulb stopped answering (epoch ms). Kept across core restarts. */
  unreachableSince?: number;
}

export interface LightsStatus {
  provider: "aidot";
  signedIn: boolean;
  /** Signed-in account email, masked ("ca***@example.com"). */
  account?: string;
  devices: LightDevice[];
  error?: string;
}

/** ADDITIVE (1.4): one light's state inside a saved preset. */
export interface LightPresetLight {
  id: string;
  name: string;
  on: boolean;
  brightness?: number;
  colorTemp?: number;
  color?: string;
}

/** ADDITIVE (1.4): a lighting preset. Built-ins set every light to one `look`; saved ones restore `lights`. */
export interface LightPreset {
  id: string;
  name: string;
  builtIn?: boolean;
  look?: { on: boolean; brightness?: number; colorTemp?: number; color?: string };
  lights?: LightPresetLight[];
  /** The room it was saved from, if only one room's lights were saved. */
  room?: string;
}

export interface MemoryItem {
  id: string;
  text: string;          // "Casey prefers metric units"
  kind: "fact" | "preference" | "person" | "project" | "note";
  createdAt: number;
  lastUsedAt?: number;
  source: "explicit" | "auto";  // explicit = user said "remember…"
  /** ADDITIVE (2026-11-24): where it came from ("by voice", "from your phone", "after reading a web page"). */
  origin?: string;
  /** ADDITIVE (2026-11-24): the text this memory replaced most recently (kept as history, never shown to the model). */
  replaced?: string;
}

/** ADDITIVE (1.9): a person's yearly date (birthday, anniversary…): a yearly all-day event on Argus's calendar. */
export interface PersonDate {
  eventId: string;
  /** "Alex", "Mom"; empty = the user's own (their birthday, their anniversary). */
  person: string;
  /** "birthday", "anniversary", "work anniversary"… */
  label: string;
  /** The calendar event's title ("Alex's birthday"). */
  title: string;
  month: number;
  day: number;
  /** Birth or wedding year, when known. */
  year?: number;
  /** Next occurrence (start of that day, epoch ms; today counts). */
  next: number;
}

/** ADDITIVE (1.9): a background job ("have it ready by morning"): read-only research, reported later. */
export interface Errand {
  id: string;
  /** The request in the user's words. */
  task: string;
  status: "queued" | "running" | "done" | "failed" | "cancelled";
  createdAt: number;
  /** When the user wants the answer (the next morning by default). */
  dueAt: number;
  startedAt?: number;
  finishedAt?: number;
  /** One line: the answer's headline, or why it failed / what it waits for. */
  note?: string;
  /** The chat holding the write-up. */
  conversationId?: string;
  /** The model that did it ("Claude Sonnet 5.5"). */
  model?: string;
}

// ───────────── ADDITIVE (money): the local ledger (core/src/money). Desktop-only RPCs. ─────────────

export type MoneyTxKind = "purchase" | "refund" | "payment" | "income" | "transfer" | "fee";
export type MoneyTxSource = "sms" | "notification" | "email" | "statement" | "manual" | "receipt";

/** One transaction. `amount` > 0 is money out (spending), < 0 money in (refunds, income). */
export interface MoneyTx {
  id: string;
  /** When it happened (epoch ms; statement rows: noon on that day). */
  at: number;
  amount: number;
  currency: string;
  merchant: string;
  category: string;
  kind: MoneyTxKind;
  status: "pending" | "posted";
  /** Where it was seen first; `seenIn` lists every place (a card SMS and its statement row). */
  source: MoneyTxSource;
  seenIn: MoneyTxSource[];
  /** "…1234" (never more than the last four digits). */
  account?: string;
  foreign?: boolean;
  note?: string;
  receiptId?: string;
  tax?: boolean;
  /** Open flags on it. */
  flags?: MoneyFlagKind[];
}

export type MoneyFlagKind = "new_merchant_large" | "above_usual" | "duplicate" | "foreign" | "odd_hour" | "trial_converted" | "price_increase";
export interface MoneyFlag {
  id: string;
  txId: string;
  kind: MoneyFlagKind;
  /** "$412.00 at Example Electronics, a merchant you haven't paid before." */
  text: string;
  at: number;
  dismissed: boolean;
}

export interface MoneyBill {
  id: string;
  name: string;
  amount: number;
  currency: string;
  cadence: "weekly" | "monthly" | "quarterly" | "yearly";
  /** Next due date (epoch ms, local midnight). */
  nextDue: number;
  /** Found from repeated charges, or told ("my rent is $1,200 on the 1st"). */
  origin: "detected" | "manual";
  category: string;
  /** Reminded this many days before (default 2, yearly 5). */
  remindDays: number;
  /** The amount before the last price change. */
  previousAmount?: number;
  lastPaidAt?: number;
}

export interface MoneyReceipt {
  id: string;
  path: string;
  merchant: string;
  at: number;
  total: number | null;
  currency: string;
  txId?: string;
  tax: boolean;
}

/** ADDITIVE (money): a monthly spending limit ("dining $300"). `categories` are what it counts: "food" is Food
 *  (Groceries + Dining), like the spending questions. */
export interface MoneyBudget {
  name: string;
  categories: string[];
  limit: number;
  currency: string;
  /** Spent in `month` so far (refunds subtract). */
  spent: number;
  /** "2026-11" */
  month: string;
}

/** Spending per category (and month totals) for the Money screen. */
export interface MoneySummary {
  currency: string;
  /** "2026-11" */
  month: string;
  total: number;
  categories: { name: string; amount: number }[];
  /** Last 6 months, oldest first. */
  months: { month: string; total: number }[];
  billsMonthly: number;
}

/** "My details" for forms and letters. Fields are free-form ("Name", "Address", "Date of birth"…). Never card or
 *  account numbers or passwords (refused). */
export interface MoneyProfile {
  fields: { key: string; value: string }[];
}

export interface MoneyConfig {
  /** Where receipts are saved (default Documents\Argus\Receipts); a YYYY-MM folder per month under it. */
  receiptsDir: string;
  /** Where filled forms and letters go (default Documents\Argus\Drafts). */
  draftsDir: string;
  /** Home currency (default USD); other currencies are flagged foreign. */
  currency: string;
  /** Read card and bank alerts from the phone's notifications (the phone app forwards only those). Default off. */
  phoneIntake: boolean;
  /** A first charge at a new merchant from this much is flagged. Default 200. */
  largeNew: number;
}

export interface ProviderInfo {
  id: ProviderId;
  label: string;         // "Local (Ollama)", "Claude Code", "Codex"
  available: boolean;
  detail?: string;       // why unavailable, or "logged in as …"
  /** ADDITIVE: the signed-in account's plan, e.g. "Claude Max", "ChatGPT Pro"; absent when unknown or local. */
  plan?: string;
  models: ModelInfo[];
  /** ADDITIVE (1.3.1, claude only): every Claude subscription Argus can use, in the order it tries them. */
  accounts?: ClaudeAccountInfo[];
}

/** ADDITIVE (1.3.1): one Claude sign-in Argus can use (Settings.claudeAccounts). `id` names its own sign-in folder. */
export interface ClaudeAccountRef {
  id: string;     // "1", "2", … ("1" is the original folder, accounts/claude)
  label: string;  // "Claude 1", or whatever the user renamed it to
  /** ADDITIVE (1.7): "apiKey" = a Claude API key (billed to API credits) instead of a subscription sign-in.
   *  Set by claudeAccounts.addApiKey; settings.set can't change it. Absent = "subscription". */
  kind?: "subscription" | "apiKey";
  /** ADDITIVE (1.7): the Claude models this account answers (ids from the model list). Absent = every model.
   *  A turn on another model skips this account. */
  models?: string[];
  /** ADDITIVE (1.7): thinking effort for typed turns on this account, over Settings.claudeEffort. Voice stays low. */
  effort?: "low" | "medium" | "high";
}
/** ADDITIVE (1.3.1): a Claude account's live state, for Settings → Models. */
export interface ClaudeAccountInfo extends ClaudeAccountRef {
  signedIn: boolean;
  plan?: string;           // "Claude Max"
  detail?: string;         // why it isn't usable
  /** Epoch ms: it hit its usage limit and Argus skips it until then. */
  limitedUntil?: number;
  /** Latest usage reported by Claude, e.g. { window: "five_hour", percent: 82 }. */
  usage?: { window: string; percent: number; resetsAt?: number };
  /** The account the last Claude reply used. */
  inUse?: boolean;
  /** ADDITIVE (1.7, API key accounts): its API credits ran out; Argus skips it until limitedUntil. */
  outOfCredits?: boolean;
  /** ADDITIVE (1.7, API key accounts): the key's first and last characters, e.g. "sk-ant-api03-…x7Qa". */
  keyHint?: string;
}
export interface ModelInfo {
  id: string;            // "qwen3:14b", "claude-opus-5-5", "gpt-6.2-sol"
  label: string;
  tier: AutonomyTier;
  installed?: boolean;   // ollama only
  sizeBytes?: number;    // ollama only
  /** recommended default for this hardware */
  recommended?: boolean;
}

/** Personality presets. ADDITIVE (1.5): deadpan … mischief. Older clients may receive an id they don't know:
 *  treat it as an opaque string (show it unselected / by id), never fail on it. */
export const PERSONA_PRESET_IDS = ["butler", "friendly", "concise", "deadpan", "coach", "hype", "aide", "nightowl", "mischief", "custom"] as const;
export type PersonaPreset = (typeof PERSONA_PRESET_IDS)[number];

/** ADDITIVE (1.5): what the personality picker shows, and the voice that suits each preset. */
export interface PersonaPresetInfo {
  id: PersonaPreset;
  name: string;
  /** One line: what it's like. */
  blurb: string;
  /** A short reply in that voice (also the TTS preview line). */
  sample: string;
  /** Suggested TTS voice and speech rate (none for "custom"). */
  voice?: string;
  speechRate?: number;
}

export const PERSONA_PRESETS: readonly PersonaPresetInfo[] = [
  { id: "butler", name: "Butler", blurb: "Dry British wit. Concise, unflappable, the occasional “sir”.", sample: "Spotify is open, sir. Shall I resume the album you abandoned on Tuesday?", voice: "am_charon", speechRate: 1 },
  { id: "friendly", name: "Friendly", blurb: "Warm and upbeat, like a helpful friend who knows things.", sample: "Done! Spotify's open. Want me to pick up where you left off?", voice: "am_achird", speechRate: 1 },
  { id: "concise", name: "Concise", blurb: "Just the answer. No small talk, no flourish.", sample: "Spotify opened.", voice: "am_schedar", speechRate: 1 },
  { id: "deadpan", name: "Deadpan", blurb: "Straight answers with a bone-dry aside.", sample: "Spotify's open. I've chosen not to comment on Tuesday's playlist.", voice: "am_algenib", speechRate: 0.95 },
  { id: "coach", name: "Coach", blurb: "Calm and steady. Nudges you toward what you said mattered.", sample: "Spotify's open. Forty minutes of focus, then a break? I'll keep time.", voice: "af_kore", speechRate: 0.95 },
  { id: "hype", name: "Hype", blurb: "Bright energy. Celebrates wins, makes plans feel doable.", sample: "Spotify's up and ready. Let's make this session count!", voice: "af_laomedeia", speechRate: 1.1 },
  { id: "aide", name: "Aide", blurb: "Formal and precise. Reports like a briefing.", sample: "Spotify is open, sir. Playback ready on your word.", voice: "bf_erinome", speechRate: 1.05 },
  { id: "nightowl", name: "Night owl", blurb: "Soft and unhurried. Good company late at night.", sample: "Spotify's open. Something quiet, maybe? It's getting late.", voice: "af_achernar", speechRate: 0.9 },
  { id: "mischief", name: "Mischief", blurb: "Playful and cheeky, but the job always gets done.", sample: "Spotify's open. I nearly queued a polka. I behaved.", voice: "am_puck", speechRate: 1.05 },
  { id: "custom", name: "Custom", blurb: "Write the personality yourself.", sample: "Your instructions, your voice." },
];

export interface PersonaSettings {
  name: string;              // "Argus"
  preset: PersonaPreset;
  customPrompt?: string;     // used when preset === "custom"
  userName: string;          // how to address the user ("Casey")
  honorific: string;         // "sir" | "" ...
  voice: string;             // TTS voice id, e.g. "bm_charon" (Chirp 3: HD Charon, British English)
  speechRate: number;        // 0.5..2.0
}

export interface Settings {
  /** Optional owner-configured per-task choices, stored on the main PC. */
  taskRouting?: import("./task-routing.ts").TaskRouting;
  persona: PersonaSettings;
  provider: ProviderId;      // default provider for new conversations
  model: string;             // default model
  /** Fast model for routing/quick answers/memory extraction (ollama). */
  fastModel: string;
  autonomy: AutonomyMode;
  voice: {
    enabled: boolean;
    wakeWord: boolean;       // always-on wake word
    wakeSensitivity: number; // 0..1
    pushToTalkHotkey: string;   // Tauri accelerator, e.g. "Ctrl+Alt+Space"
    overlayHotkey: string;      // e.g. "Alt+J"
    inputDevice?: string;
    outputDevice?: string;
    speakReplies: boolean;
    /** ADDITIVE (1.3): after the wake word fires, confirm the assistant's name with speech recognition
     *  on the last ~2 s of audio before listening (fewer false wakes). Default true. The wake phrase is
     *  "hey <persona.name>" (plus the bare name), built from Settings.persona.name. */
    wakeVerify?: boolean;
    /** ADDITIVE (voice agent): remove Argus's own voice from the mic (echo cancellation, core/src/voice/aec.ts). Default false
     *  (off until the owner decides they want it; the cheaper transcript check for its own voice runs either way). */
    echoCancel?: boolean;
    /** ADDITIVE (voice agent): talking over Argus while it speaks interrupts it without the wake word. Needs
     *  echoCancel. Default false. */
    talkOver?: boolean;
    /** ADDITIVE (voice agent): "fact-check this conversation" may listen to the room (a session the user starts and
     *  stops; nothing is heard outside one). Default false. */
    factCheck?: boolean;
    /** ADDITIVE (1.12): after a spoken reply the mic stays open ~5 s for a follow-up without the wake word.
     *  Default true. */
    followUp?: boolean;
    /** ADDITIVE (1.12): soft sounds on the wake word, at the end of listening, and when a task takes a while.
     *  Default true. */
    earcons?: boolean;
    /** ADDITIVE (1.14): always-on listening (a runtime state, `voice.alwaysOn`) switches itself off after this many
     *  minutes without anything said to Argus. 0 = never (default). */
    alwaysOnOffMinutes?: number;
  };
  location?: { name: string; lat: number; lon: number };  // for weather
  units: "metric" | "imperial";
  launchAtLogin: boolean;
  remoteAccess: boolean;     // enable :7718 for phones
  /** ADDITIVE (1.9.1): a paired phone may approve dangerous actions on this PC (PowerShell, sleep, a message
   *  to a coding thread, writing a runnable file). Default false: only this PC can. Desktop-only setting. */
  phoneApproval?: boolean;
  /** ADDITIVE (1.10.2): a paired phone counts as this PC. Its turns use the answering model's real tier and are
   *  never sent to the PC for approval, it can approve any card and remember grants, and its messages to coding
   *  threads go straight through. Default true (the owner's choice). Desktop-only setting; paired PCs are unchanged. */
  trustPhone?: boolean;
  /** ADDITIVE (1.10.3): a paired PC (a laptop connected with "Connect to my main PC") may view and change this PC's
   *  settings and setup as the desktop app does: every setting including autonomy, mail accounts, keys, backups,
   *  money, my files, calendar feeds, lights, devices. Default true (the owner's choice). Only this PC's own desktop
   *  app can switch it. How a paired PC's chat turns are trusted doesn't change with it. */
  trustPcs?: boolean;
  /** ADDITIVE (core): "Gaming mode" — run the local LLM on CPU (small fallback model) to free the GPU. */
  gamingMode?: boolean;
  /** ADDITIVE (core): unload the local model after this many idle minutes (0 = keep it loaded). It loads
   *  on demand: first message, wake word or push-to-talk. Default 10. */
  llmIdleMinutes?: number;
  /** ADDITIVE (core): paths for the core-managed llama-server ("local" provider). Defaults under %USERPROFILE%\.jarvis-llm. */
  localLlm?: {
    serverPath: string;        // llama-server.exe
    modelPath: string;         // main GGUF (GPU + CPU expert offload)
    fallbackModelPath: string; // CPU-only GGUF used in gaming mode
    /** Which download this is: "large" = 35B MoE (GPU + RAM), "small" = 9B dense. Picks the launch profile. */
    tier?: LocalTier;
  };
  /** ADDITIVE (core): use Ollama for chat titles and semantic memory search (small models, ~2.2 GB). When
   *  off, titles come from the first message and memory search is keyword-based. Default true. */
  ollamaHelpers?: boolean;
  /** ADDITIVE (1.6): how hard Claude (and, from 1.7, Codex) thinks on typed turns (voice turns stay "low" for speed). Absent = "medium". */
  claudeEffort?: "low" | "medium" | "high";
  /** ADDITIVE (core): look of the sphere on every device. */
  /** scene is ADDITIVE: the app background (palette + ambient animation); absent = "void". */
  appearance?: { orb: OrbColor; scene?: SceneId };
  /** ADDITIVE (1.3): how timers, reminders and routines get your attention. Default: notify silently
   *  (toast + phone notification), speak = false, quiet hours off (22:30–07:00 when turned on). During
   *  quiet hours nothing is spoken, the wake word is off and the popup doesn't open. */
  /** `until` is ADDITIVE: epoch ms; quiet until then whatever `enabled` says ("quiet hours until 7"). */
  announce?: { speak: boolean; quietHours: { enabled: boolean; start: string; end: string; until?: number } };
  /** ADDITIVE (1.3): run the briefing by itself the first time the PC is used each morning (05:00–12:00). Default false. */
  /** `length`, `interests` ADDITIVE (1.10): how much the briefing says (default "normal"; the spoken version is
   *  always much shorter than the written one), and the topics the user follows for its news. */
  briefing?: { auto: boolean; length?: BriefingLength; interests?: string[] };
  /** ADDITIVE (1.10): where research reports are saved as Markdown. Absent = Documents\Argus\Research.
   *  ADDITIVE (1.17): `browser`: a research job may read pages in Argus's Chrome, signed in as the owner, in a
   *  background tab of its own (absent = yes; stored only as false). `never`: sites it may not open or read there
   *  (hosts; a site covers its subdomains). Absent = the built-in list (webmail and account pages); [] = none.
   *  Only the desktop app, or a paired PC under trustPcs, changes either. */
  research?: { dir?: string; browser?: boolean; never?: string[] };
  /** ADDITIVE (1.19): which browser Argus works in. `app` absent or true = the built-in browser (a window of the
   *  desktop app); false = Argus's Chrome, as before 1.19. Stored only as false. Desktop (or trustPcs) only. */
  browser?: { app?: boolean };
  /** ADDITIVE (1.3.1): the Claude subscriptions Argus may use, in order. Argus uses the first one that's
   *  signed in and under its usage limit, and moves to the next when one hits its limit. Default [Claude 1]. */
  claudeAccounts?: ClaudeAccountRef[];
  /** ADDITIVE (1.4): "Calls for me": Argus places a real call from the paired phone and holds a short
   *  conversation to get one errand done. The phone dials; its call audio reaches this PC over Bluetooth
   *  (Phone Link), and VB-Audio Virtual Cable carries Argus's voice into the call. Off by default.
   *  Every call is approved one by one. maxMinutes caps a call's length (default 3, 1–10). */
  /** ADDITIVE: `via` = how calls are placed: "gvweb" (default) Google Voice on the web in Argus's own browser
   *  window on the PC; "phone" through the phone and Phone Link. */
  /** maxHoldMinutes is ADDITIVE: how long a call may wait on hold for a person (default 60, 5–120). */
  /** myNumber is ADDITIVE (scheduled calls): the user's own phone number, the only number a scheduled call to the
   *  user ever dials ("+14155552100"). Changed only from the PC's own Settings (or a trusted paired PC). */
  /** reminderCalls is ADDITIVE (1.16): when a reminder that went unanswered becomes a call to the user. "asked" (also
   *  when absent; never stored) = only one they asked it for ("…and call me if I don't respond"); "all" = every timed
   *  reminder, after 10 minutes; "off" = never, and asking for one is refused. */
  /** answerMe is ADDITIVE (1.16): pick up when the user rings Argus's Google Voice number from myNumber (any other
   *  caller is left to ring). Off unless true; needs enabled, myNumber and the Google Voice route. */
  /** textMe is ADDITIVE (1.17): answer a text the user sends to Argus's Google Voice number from myNumber, by text
   *  (nobody else's texts are read). Off unless true; needs enabled, myNumber and the Google Voice route. */
  /** onCall is ADDITIVE (1.17): what a call with the user may do beyond reminders, lists, check-ins and calls to
   *  them. Absent = everything: look things up with reading tools, and do things through the rest of Argus (after
   *  ringing the user back when they were the one who rang; risky steps need a spoken yes, dangerous ones the card
   *  on the PC or phone). "look" = look things up only; "basic" = neither; "all" (what absent means) is accepted and never stored. Only the
   *  desktop app can change it. */
  calls?: { enabled: boolean; maxMinutes: number; via?: "gvweb" | "phone"; maxHoldMinutes?: number; myNumber?: string; reminderCalls?: ReminderCalls; answerMe?: boolean; textMe?: boolean; onCall?: "basic" | "look" | "all" };
  /** ADDITIVE: Argus speaking up first (core/src/notices). Absent = the defaults below. */
  notices?: NoticeSettings;
  /** ADDITIVE (proactive): judgement, interruptions, commitments and habits (core/src/proactive). Absent = defaults. */
  proactive?: ProactiveSettings;
  /** ADDITIVE (money): the phone forwards card and bank alerts to the ledger (core/src/money). Default off.
   *  Only this switch is in Settings (the phone needs it); the ledger itself never leaves the PC. */
  money?: { phoneIntake: boolean };
  /** ADDITIVE (1.15): Proton Pass sign-ins (core/src/vault). Absent = defaults: the vault "Argus", nothing always OK,
   *  no auto-lock. Phones see it; only the desktop app (and a paired PC under trustPcs) changes it, never the model. */
  vault?: VaultSettings;
}

/** ADDITIVE (1.15): Proton Pass settings (Settings.vault). */
export interface VaultSettings {
  /** The one Proton Pass vault Argus reads (default "Argus"). Argus never lists or reads any other vault. */
  vaultName: string;
  /** Sites where a sign-in from the vault fills without asking (the owner's list; the model can't add to it). */
  alwaysOk: VaultAlwaysOk[];
  /** Sign Proton Pass out (or lock it, when it has a lock code) after this many hours without an Argus sign-in.
   *  0 = never (default). */
  autoLockHours: number;
}

/** ADDITIVE (1.15): one site on the always-OK list. */
export interface VaultAlwaysOk {
  /** Registrable domain ("github.com"). */
  site: string;
  /** Only this account (its username or email in Proton Pass); absent = any account on that site. */
  account?: string;
}

/** ADDITIVE (proactive). */
export interface ProactiveSettings {
  /** Score notices with a small model (Haiku, or the local model when it's already loaded). Default true. */
  judge: boolean;
  /** Non-urgent interruptions per hour at most (0–20). Default 4. */
  perHour: number;
  /** Notice commitments said in passing ("I'll send Sam the doc tomorrow") and follow up. Default true. */
  commitments: boolean;
  /** Learn habits (when the day starts, repeated requests) and offer, once, to make one a routine. Default true. */
  habits: boolean;
}

/** ADDITIVE (proactive): something the user (or Argus) said they'd do. */
export interface CommitmentInfo {
  id: string;
  /** What, as an action: "send Sam the doc". */
  text: string;
  /** Who promised: the user, or Argus ("I'll check back tomorrow"). */
  who: "user" | "jarvis";
  /** The person it's for, if any. */
  person?: string;
  /** When it's due (epoch ms); `dueKind` "day" = some time that day. */
  dueAt?: number;
  dueKind?: "time" | "day";
  /** 1–5. */
  importance: number;
  status: "open" | "done" | "dropped" | "expired";
  createdAt: number;
  doneAt?: number;
  conversationId?: string;
  /** "auto" = picked out of a chat; "tool" = asked for. */
  origin: "auto" | "tool";
}

/** ADDITIVE (proactive): a goal or habit the user tracks ("run 3x a week", "read 20 pages a day"). */
export interface GoalInfo {
  id: string;
  title: string;
  /** How much per period counts as done (3 runs, 20 pages). */
  target: number;
  /** "runs", "pages", "" for plain times. */
  unit: string;
  period: "day" | "week" | "month";
  /** Optional end date (epoch ms). */
  dueAt?: number;
  createdAt: number;
  /** Done so far this period. */
  progress: number;
  /** Periods in a row with the target met (this one counts once it's met). */
  streak: number;
  best: number;
  /** The last 8 periods, oldest first (this one last). */
  history: { label: string; amount: number }[];
  lastLoggedAt?: number;
}

/** ADDITIVE (proactive): a notice Argus is holding, or held and the user may have missed. */
export interface HeldNoticeInfo {
  key: string;
  source: string;
  title: string;
  body: string;
  /** Why it waited ("you're in a meeting (Standup)", "it can wait: kept for your briefing"). */
  why: string;
  at: number;
  importance: number;
}

/** ADDITIVE (1.10). */
export type BriefingLength = "short" | "normal" | "detailed";

/** ADDITIVE (1.10): what shapes the briefing's news. */
export interface BriefingPrefs {
  /** The topics the user follows (Settings.briefing.interests). */
  interests: string[];
  /** Topics Argus can tell from memory that aren't followed yet, for the user to add (never added by itself). */
  suggested: string[];
  /** What the user said about the briefing ("less sport", "more about AI"), newest first. */
  more: string[];
  less: string[];
}

/** Event automations run on the main PC. Event data is only used for matching, never as instructions. */
export type AutomationTrigger =
  | { kind: "download"; name?: string }
  | { kind: "app"; name: string }
  | { kind: "game" }
  | { kind: "place"; where: "home" | "work"; on: "arrive" | "leave" }
  | { kind: "agent"; state: "finished" | "failed" | "waiting"; name?: string; count?: number }
  | { kind: "mail"; from?: string; subject?: string };

export type AutomationAction =
  | { kind: "notify"; text?: string }
  | { kind: "gaming"; enabled: boolean }
  | { kind: "quiet"; minutes: number }
  | { kind: "lights"; room: string; on: boolean }
  | { kind: "save_pdfs" };

export interface AutomationRule {
  label: string;
  trigger: AutomationTrigger;
  actions: AutomationAction[];
  /** Local time on the main PC. Sunday = 0. A time window can cross midnight. */
  days?: number[];
  start?: string;
  end?: string;
  once?: boolean;
}

export interface AutomationRun {
  at: number;
  status: "done" | "failed" | "skipped" | "running";
  detail: string;
}

export interface AutomationInfo extends AutomationRule {
  id: string;
  paused: boolean;
  summary: string;
  /** Most recent first. */
  history: AutomationRun[];
}

/** ADDITIVE (1.10): something Argus checks over time (core/src/watchers). */
export interface WatcherInfo {
  id: string;
  kind: "price" | "news" | "quote" | "package" | "flight";
  label: string;
  status: "active" | "paused" | "done" | "failing";
  /** The URL, topic, symbol, tracking or flight number. */
  target: string;
  lastValue?: string;
  lastChecked?: number;
  nextAt?: number;
  fails?: number;
  note?: string;
  /** Where to look (the product page, the carrier's tracking page, a news search). */
  url?: string;
  /** ADDITIVE (1.12): the last time it found something, and what it said. */
  lastHit?: { at: number; title: string };
}

/** ADDITIVE: what Argus may tell you without being asked. Every notice it gives or holds is in Activity. */
export interface NoticeSettings {
  /** "Leave in 10 min for Dentist (3:00 pm), 22 min drive" for timed calendar events with a place. Default true. */
  leaveTime: boolean;
  /** "Your package was delivered" from delivery apps' notifications on the phone. Default true. */
  deliveries: boolean;
  /** Messages and missed calls from the phone's notifications, grouped by person ("Mom texted twice") and
   *  held while you're busy, from the apps in `apps` only. Default false. */
  digest: boolean;
  /** Phone apps the digest may read (Android package + label). Picked on the phone. */
  apps: NoticeApp[];
  /** People or apps the user asked Argus to stop telling them about (lowercase names). */
  muted: string[];
  /** ADDITIVE (1.16): notices about coding agents (T3 Code threads). "all" = one that needs the user, finishes or
   *  fails; "waiting" = only one that needs the user; "off" = none. Absent = "all". */
  agents?: AgentNotices;
  /** ADDITIVE (1.16): kinds of notice the user switched off (Speaking up → Also tell me about). Nothing of that kind
   *  is given or held; the briefing and each kind's own page still have it. Absent = none off. */
  quiet?: QuietSource[];
}
export type AgentNotices = "all" | "waiting" | "off";
export type ReminderCalls = "asked" | "all" | "off";
/** A NoticeEngine.raise source the user can switch off: new mail and meeting changes, watcher hits, bills and
 *  unusual charges, this PC's health checks, the evening study reminder. */
export type QuietSource = "mail" | "watcher" | "money" | "system" | "study";
export interface NoticeApp { pkg: string; name: string }

/** ADDITIVE: why the user at the PC shouldn't be interrupted (Windows' own "busy" signal). */
export type PcBusy = "game" | "fullscreen" | "presentation";

/** ADDITIVE: one notification the phone saw, already filtered on the phone (allowed apps, nothing sensitive). */
export interface PhoneNoticeIn {
  /** Android's notification key (an update to the same notification keeps its key). */
  key: string;
  pkg: string;
  /** App label ("Messages", "WhatsApp"). */
  app: string;
  /** Usually the sender. */
  title: string;
  text: string;
  postedAt: number;
  /** Android Notification.category ("msg", "call", "missed_call"…), when the app set one. */
  category?: string;
  /** Group chat name, when the app gives one. */
  conversation?: string;
}

/** ADDITIVE (1.4): one line of a call conversation. */
export interface CallLine {
  who: "jarvis" | "them" | "note";
  text: string;
  at: number;              // epoch ms
}

/** ADDITIVE (1.4): a call Argus is placing or just finished ("call.state"). */
export interface CallInfo {
  callId: string;
  conversationId: string;
  name: string;            // who is being called ("Mom")
  number: string;          // the number dialled
  goal: string;            // what Argus is asking, in plain words
  state: "preparing" | "dialing" | "connected" | "voicemail" | "ending" | "ended";
  startedAt: number;
  /** Set once the other side picked up. */
  answeredAt?: number;
  endedAt?: number;
  /** Live transcript (also kept in the conversation after the call). */
  lines: CallLine[];
  /** After the call: one or two sentences on what happened. */
  outcome?: string;
  /** Why it ended: "done", "declined", "voicemail", "no-answer", "hung-up", "time-limit", "stopped", "error",
   *  "hold-timeout" (ADDITIVE: nobody picked up within Settings.calls.maxHoldMinutes). */
  endReason?: string;
  maxSeconds: number;
  /** ADDITIVE (voice agent): waiting on hold for a person since then (no model turns; the time limit is paused). */
  onHoldSince?: number;
  /** ADDITIVE (voice agent): what the line sounds like while on hold. */
  holdSound?: "silence" | "music" | "speech";
  /** ADDITIVE (1.16): the user rang Argus and it picked up (nothing was dialled; "dialing" = picking up). */
  incoming?: boolean;
}

/** Sphere colour schemes; the UI maps each to an accent and a body tint (default "ice"). */
export const ORB_COLORS = ["ice", "aurora", "violet", "rose", "ember", "crimson", "silver"] as const;
export type OrbColor = (typeof ORB_COLORS)[number];
/** ADDITIVE (1.8): the Google Cloud Text-to-Speech voice on this PC (Settings → Voice). */
/** ADDITIVE (mail): one connected Gmail or Outlook account (Settings → Email & calendars). */
export interface MailAccountInfo {
  id: string;
  provider: "google" | "microsoft";
  email: string;
  /** ok = working; new = connected, first check pending; error = the last check failed; reconnect = sign in again. */
  state: "ok" | "error" | "reconnect" | "new";
  detail?: string;
  lastPoll?: number;
  needsYou: number;
}

/** ADDITIVE (mail): the owner's OAuth clients, accounts and mail settings. Never carries a secret or token. */
export interface MailStatus {
  clients: { google: { clientIdHint: string; hasSecret: boolean } | null; microsoft: { clientIdHint: string } | null };
  accounts: MailAccountInfo[];
  config: {
    pollMinutes: number;
    triage: boolean;
    notify: boolean;
    calendarNotices: boolean;
    /** "HH:MM". */
    workStart: string;
    workEnd: string;
    /** 0 = Sunday … 6 = Saturday. */
    workDays: number[];
    bufferMin: number;
  };
  rules: { id: string; text: string }[];
}

export interface GoogleVoiceStatus {
  /** An API key is saved on this PC. */
  configured: boolean;
  /** Its first and last characters, e.g. "AIzaSyB…x7Qa". */
  keyHint?: string;
  /** Billing month (Pacific time, as Google counts it), e.g. "2026-11". */
  month: string;
  /** Characters sent to Google this month, and where Argus stops speaking (below the 1M free). */
  chars: number;
  cap: number;
  /** Why it isn't speaking: the key was refused, the API is off, or the month's allowance is used. */
  error?: string;
  /** ADDITIVE (after 1.8.1): the voice this PC's speakers use right now. "windows" is the offline fallback. */
  speaking?: "google" | "main-pc" | "windows" | "none";
  /** ADDITIVE (after 1.8.1): with speaking "windows", the installed Windows voice ("Zira") and why it's in use. */
  windowsVoice?: string;
  fallbackReason?: string;
}

export interface SearchStatus {
  engine: "brave" | "duckduckgo";
  braveKey: boolean;
  /** ADDITIVE (1.17): Claude is signed in, so searches use Claude's own web search first (a Claude turn always does;
   *  a typed request on another model asks it through a quick Haiku request). `engine` is what's used otherwise:
   *  spoken requests, the briefing and fact-check, which can't wait the ~10 s it takes. */
  claude?: boolean;
}

/** ADDITIVE: one backup of jarvis.db in <data dir>\backups. kind: why it was made. */
export interface BackupInfo {
  name: string;
  at: number;
  bytes: number;
  kind: "daily" | "manual" | "before-update" | "before-restore";
}

/** ADDITIVE: what the last restore attempted at a start did (Settings → Backups). */
export interface BackupRestoreResult {
  result: "restored" | "failed" | "none";
  name?: string;
  at: number;
  error?: string;
  /** The live paired devices and tool grants were carried into the restored copy. */
  carried?: boolean;
  /** Per list, true means copied from the live database. False means the backup's list was used. */
  carriedLists?: { devices: boolean; grants: boolean };
  files?: string[];
}

/** ADDITIVE: the optional second backup folder (another drive, OneDrive). */
export interface BackupMirror {
  dir: string | null;
  lastAt: number | null;
  lastError: string | null;
}

export const SCENES = ["void", "sakura", "aurora", "frost", "embers", "deepspace"] as const;
export type SceneId = (typeof SCENES)[number];

/** Words said so often in ordinary talk that they make a poor wake word. */
const EVERYDAY_WORDS = new Set([
  "computer", "assistant", "friend", "buddy", "honey", "baby", "boss", "hello", "okay", "music", "phone", "house", "home",
  "light", "lights", "today", "tonight", "tomorrow", "morning", "evening", "monday", "tuesday", "wednesday", "thursday",
  "friday", "saturday", "sunday", "never", "maybe", "really", "please", "thanks", "sorry", "people", "something", "nothing",
  "everything", "really", "listen", "google", "alexa", "siri", "cortana", "echo", "summer", "winter", "money", "water",
]);

/** Latin letters that don't split into a plain letter plus an accent (é → e does on its own). */
const LATIN_EXTRA: Record<string, string> = {
  "ß": "ss", "æ": "ae", "œ": "oe", "ø": "o", "ł": "l", "đ": "d", "ð": "d", "þ": "th", "ı": "i", "ħ": "h", "ŧ": "t", "ŋ": "ng", "ŀ": "l", "ĸ": "k",
};

/**
 * ADDITIVE (1.3): a name in plain English letters for the wake word: accents dropped (é → e) and
 * common special Latin letters spelled out (ß → ss, ø → o), lowercase. Other characters (other
 * scripts, digits, punctuation) are dropped except spaces and - _ . ' between words. Shared by core
 * and the settings UI.
 */
export function wakeLatin(name: string): string {
  return name
    .toLowerCase()
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .replace(/[ßæœøłđðþıħŧŋŀĸ]/g, (c) => LATIN_EXTRA[c] ?? "")
    .replace(/[^a-z\s\-_.']/g, "");
}

/**
 * ADDITIVE (1.3): the name the wake word actually listens for: the assistant's name, or "Argus" when
 * the name has no English letters to listen for (e.g. written only in another script).
 */
export function wakeWordName(name: string): string {
  const n = name.trim();
  return n && /[a-z]/.test(wakeLatin(n)) ? n : "Argus";
}

/**
 * ADDITIVE (1.3): a gentle warning when the assistant's name will be hard to catch as a wake word
 * (one syllable, under 4 letters, or an everyday word), or can't be used at all, else null. Shared by
 * the desktop settings UI.
 */
export function wakeNameHint(name: string): string | null {
  const words = wakeLatin(name).split(/[\s\-_.]+/).map((w) => w.replace(/[^a-z]/g, "")).filter(Boolean);
  if (!words.length)
    return /\p{L}/u.test(name)
      ? "The wake word stays “Hey Argus” because it can only listen for names written in English letters."
      : "The wake word stays “Hey Argus” until the name has letters in it.";
  const joined = words.join("");
  if (joined.length < 4) return "Short names are easy to miss. A name with two or more syllables works best.";
  const syllables = words.reduce((n, w) => {
    let k = (w.match(/[aeiouy]+/g) ?? []).length;
    if (k > 1 && /[^aeiouy]e$/.test(w) && !/le$/.test(w)) k--; // silent final e ("Blake")
    return n + Math.max(1, k);
  }, 0);
  if (syllables < 2) return "One-syllable names are harder to catch. A name with two or more syllables works best.";
  if (words.some((w) => EVERYDAY_WORDS.has(w))) return "This is an everyday word, so it may wake by accident when it comes up in conversation.";
  return null;
}

/** Local model size: "large" needs a 12 GB+ NVIDIA card and 32 GB RAM; "small" runs on most PCs. */
export type LocalTier = "large" | "small";

/** setup.hardware: what this PC has and which local model it can run. */
export interface HardwareInfo {
  gpu: { name: string; vendor: "nvidia" | "amd" | "intel" | "other"; vramMiB: number | null } | null;
  ramMiB: number;
  cpu: string;
  threads: number;
  /** Free space on the drive that holds the local models. */
  freeDiskMiB: number | null;
  /** Best local model for this PC, or null when a cloud brain is the better choice. */
  recommended: LocalTier | null;
  tiers: {
    id: LocalTier;
    label: string;
    /** Bytes still to download (0 when already installed). */
    downloadBytes: number;
    installed: boolean;
    /** Runs on this PC (enough RAM and disk). */
    fits: boolean;
    /** One line: what it's like on THIS machine, or why it doesn't fit. */
    note: string;
  }[];
}

/** One file of the local model download. */
export interface DownloadFile {
  id: string;
  label: string;
  bytes: number;
  done: number;
  state: "waiting" | "downloading" | "verifying" | "ready" | "error";
  error?: string;
}

export interface PairedDevice extends DeviceInfo {
  pairedAt: number;
  lastSeenAt?: number;
  online: boolean;
  /** ADDITIVE (1.12): a newer version this PC can hand the device (its installer or APK), when there is one. */
  updateWaiting?: string;
}

export interface PairingInfo {
  /** Encoded into the QR code as JSON (PairingPayload). */
  payload: PairingPayload;
  expiresAt: number;
  /** ADDITIVE (satellite): the payload as copyable text for pairing another PC:
   *  PAIRING_TEXT_PREFIX + base64url(JSON.stringify(payload)). */
  text?: string;
}
/** Prefix of PairingInfo.text ("jarvis1:<base64url JSON PairingPayload>"). */
export const PAIRING_TEXT_PREFIX = "jarvis1:";

/** ADDITIVE (satellite): this PC's role. "main" = it runs the brain (default); "satellite" = it is
 *  connected to a main PC as a paired device and relays chat, memory and confirmations to it. */
export interface SatelliteStatus {
  mode: "main" | "satellite";
  /** satellite only: link state. "revoked" = the main PC rejected our token (removed in its Devices list). */
  state?: "connecting" | "connected" | "unreachable" | "revoked";
  /** Main PC's display name. */
  mainName?: string;
  /** Stable identifier for this pairing, even if the main PC is renamed or changes address. */
  mainId?: string;
  /** Host we are (or were last) connected through. */
  host?: string;
  /** Human-readable reason for the current state. */
  detail?: string;
  /** Epoch ms of the last successful connection. */
  connectedAt?: number;
  /** Name this PC is known by on the main PC. */
  deviceName?: string;
  /** ADDITIVE (1.3.3): a newer Argus the main PC can install here ("update.install"). */
  update?: SatelliteUpdate;
}
/** ADDITIVE (1.3.3): the laptop side of an update offered by the main PC. */
export interface SatelliteUpdate {
  version: string;
  state: "available" | "downloading" | "installing" | "error";
  /** 0-1 while downloading. */
  progress?: number;
  /** Why it failed (state "error"). */
  detail?: string;
}
/**
 * ADDITIVE (1.3.3): an app update the main PC can hand to a paired device ("update.check").
 * The main PC carries its own Windows installer and the matching Android APK, so paired devices update
 * from it without GitHub. Offered only when the file's version is newer than the device's appVersion.
 */
export interface DeviceUpdate {
  platform: "windows" | "android";
  version: string;
  /** Android only: the APK's versionCode. */
  versionCode?: number;
  /** Bytes. */
  size: number;
  /** Lowercase hex SHA-256 of the file: check it before installing. */
  sha256: string;
  /** One-time HTTPS GET path on the same remote host, port and pinned certificate as /ws, e.g.
   *  "/update/3f9c…". Valid for 30 minutes; the body is the raw file (application/octet-stream). */
  path: string;
  /** The main PC's name, for "Update from <name>". */
  from: string;
}
export interface PairingPayload {
  v: 1;
  name: string;              // desktop display name
  hosts: string[];           // ["100.64.0.20", "192.168.1.20", "home-pc"] — try in order
  port: number;              // 7718
  fp: string;                // SHA-256 cert fingerprint, hex lowercase, no colons
  code: string;              // one-time pairing code (exchanged for a long-lived token)
}

export interface SystemStats {
  cpu: number;               // 0..100
  ram: number;               // 0..100
  gpu?: number;              // 0..100
  vram?: number;             // 0..100
  netDown?: number;          // bytes/s
  netUp?: number;
  batteryPct?: number;
  /** ADDITIVE (1.3): used/total memory in MiB, GPU name and temperature (°C) when known. */
  ramUsedMiB?: number;
  ramTotalMiB?: number;
  vramUsedMiB?: number;
  vramTotalMiB?: number;
  gpuName?: string;
  gpuTempC?: number;
  /** ADDITIVE (1.3): the local model's state and which file is loaded (local provider only). */
  llm?: { state: "missing" | "idle" | "starting" | "ready" | "error"; model?: string; onCpu?: boolean };
}

/** ADDITIVE (1.8): what of Argus's local models is in memory right now (llm.status / llm.unload). */
export interface LlmLoadStatus {
  /** Argus's own llama-server. */
  llama: {
    state: "missing" | "idle" | "starting" | "ready" | "error";
    /** "Qwen3.6 35B-A3B" while loaded or loading. */
    model?: string;
    onCpu?: boolean;
    /** A server on the port that Argus didn't start: shown, never unloaded. */
    external?: boolean;
    /** Approximate memory held while loaded (MiB). */
    vramMiB?: number;
    ramMiB?: number;
  };
  /** Argus's helper models loaded in Ollama (fast model, embeddings), with what each holds. */
  ollama: { id: string; vramMiB: number; ramMiB: number }[];
  /** A reply or background job is using the model (llm.unload then needs force). */
  busy: boolean;
  /** "Keep unloaded": nothing reloads it until then (epoch ms; null = until llm.resume). Not saved. */
  hold?: { until: number | null };
}

export interface T3Thread {
  id: string;
  projectId: string;
  projectName: string;
  title: string;
  status: "running" | "idle" | "waiting" | "error" | "unknown";
  updatedAt?: number;
  lastMessage?: string;
}

/**
 * ADDITIVE (1.9) Agent wall: the coding agents working on this PC right now (T3 Code threads, Claude Code
 * sessions and their subagents, Codex), read from their own session transcripts. Local desktop app only:
 * never sent to a phone or a paired PC.
 */
export type AgentWallSource = "claude" | "subagent" | "codex";
export type AgentWallState = "working" | "finished" | "failed" | "stopped";
/** One hunk of an agent's own edit. lines keep their diff prefix: " " context, "+" added, "-" removed. */
export interface AgentWallHunk {
  id: string;
  /** Path relative to the agent's checkout when inside it, with forward slashes. */
  file: string;
  oldStart: number;
  newStart: number;
  lines: string[];
  /** Lines left out of a long hunk. */
  more?: number;
  /** The edit created the file. */
  created?: boolean;
  at: number;
}
export interface AgentWallCommand {
  id: string;
  command: string;
  description?: string;
  /** The tail of its output (secrets masked, long lines cut). */
  output: string[];
  status: "running" | "ok" | "failed" | "background";
  exitCode?: number;
  at: number;
}
export interface AgentWallAgent {
  id: string;
  source: AgentWallSource;
  title: string;
  /** A subagent's or delegated thread's parent. */
  parentId?: string;
  parentTitle?: string;
  project?: string;
  branch?: string;
  model?: string;
  /** The sign-in folder it runs under when it isn't the default one ("claude_second"). */
  account?: string;
  /** ADDITIVE (1.9.4) The sign-in's name to show, as T3 Code names it ("Claude 2"); only when this PC has more
   *  than one sign-in for that tool. Subagents carry their parent's. */
  signIn?: string;
  /** ADDITIVE (1.9.4) Its family: a session and its subagents, a T3 thread and the threads it delegated to share
   *  one (an opaque id). */
  family?: string;
  state: AgentWallState;
  startedAt?: number;
  updatedAt: number;
  /** What it is doing now ("Reading core.ts"). */
  activity?: string;
  /** Its latest words, one short line. */
  note?: string;
  /** Its latest edits, newest first. */
  hunks: AgentWallHunk[];
  /** Its latest commands, newest first. */
  commands: AgentWallCommand[];
  /** Edits seen in its transcript since the wall started reading it. */
  edits: { files: number; added: number; removed: number };
  /** Uncommitted changes in its whole checkout (git diff --shortstat HEAD), shared with other agents there. */
  checkout?: { files: number; added: number; removed: number };
  /** Bumped on every change. */
  rev: number;
}
/**
 * ADDITIVE (1.14, computer use): what a `computer_task` is doing on this PC's screen, for the desktop's banner.
 * Sent with `computer.state` to the local desktop app and (since 1.15) paired phones; `active: false` once the task ends.
 */
export interface ComputerUseState {
  active: boolean;
  /** The task in the user's words ("rename the photos in Downloads"). */
  task: string;
  /** "acting": input is being sent right now (the banner lets clicks through); "thinking": the model is deciding;
   *  "asking": a card waits for the user (a sensitive step, or the user moved the mouse). */
  phase: "acting" | "thinking" | "asking";
  /** Steps taken so far. */
  steps: number;
  /** The monitor it works on, physical pixels (virtual-screen coordinates). */
  monitor?: { x: number; y: number; width: number; height: number };
  conversationId?: string;
  /** The global key that stops it (Tauri accelerator form, "Ctrl+Alt+End"). */
  stopKey: string;
}

/**
 * ADDITIVE (1.19): the built-in browser, a window of the desktop app whose tabs are WebView2 webviews (Edge's engine)
 * on their own profile (%LOCALAPPDATA%\Argus Browser) with a debugging port on 127.0.0.1. The owner browses in it and
 * Argus drives its tabs over the DevTools protocol, never with the mouse or keyboard. Tab ids ("b3") are the desktop's.
 */
export interface AppBrowserTab {
  id: string;
  url: string;
  title: string;
  loading: boolean;
  /** ADDITIVE: a research tab (opened with newTab `quiet`): never shown, not in the tab strip, and never the owner's
   *  tab. */
  quiet?: boolean;
}
/** What the desktop reports with `browser.report` after every change (the overlay window relays it). */
export interface AppBrowserState {
  /** The tab shown is on screen: the app's Browser page is open (since the browser became a page of the main window;
   *  before, the browser window existed). */
  open: boolean;
  tabs: AppBrowserTab[];
  /** The tab shown on the Browser page (the one in front, whether or not the page is open). */
  active: string | null;
  /** Its DevTools port (127.0.0.1), once the first tab made the browser process start. */
  port: number | null;
}
/** Core asks the desktop to do one thing to the browser (`browser.do`, answered with `browser.done`). */
export type AppBrowserOp =
  /** At least one tab, without showing anything (Argus never takes the screen or switches the owner's page). */
  | { op: "ensure" }
  /** A new tab; `background`: behind the tab shown. Result: the tab's id. ADDITIVE `quiet`: research's own tab, never
   *  shown or made active, hidden from the tab strip and reported with `quiet: true`. */
  | { op: "newTab"; url?: string; background?: boolean; quiet?: boolean }
  | { op: "focus"; tab: string }
  | { op: "close"; tab: string }
  /** ADDITIVE (1.19.2): Argus's phone line, Google Voice in webviews of the app's own that nobody sees (phone.rs).
   *  Never in AppBrowserState. `phoneOpen`: the calls page, made if there is none; result: its id. */
  | { op: "phoneOpen"; url: string }
  /** One more page there (a text being read or sent); result: its id. */
  | { op: "phoneTab"; url: string }
  | { op: "phoneClose"; tab: string }
  | { op: "phoneShow" }
  | { op: "phoneHide" }
  /** Close every page (and so its processes). */
  | { op: "phoneQuit" }
  /** Show a window where the owner signs in to Google by hand (no debugging port). */
  | { op: "phoneSignIn"; url: string }
  /** Result: JSON `{signin: "open"|"done"|null, account: number|null}`. */
  | { op: "phoneState" };
/** Who is working in the built-in browser (`browser.agent`), for the strip over that tab with Take over. */
export interface AppBrowserAgent {
  active: boolean;
  /** The tab Argus works in (a desktop tab id), when known. */
  tab: string | null;
  /** The job in the user's words, or what the step does. */
  task: string;
  /** The owner pressed Take over: Argus stops and waits until they hand it back (or ask again). */
  heldByUser: boolean;
  /** ADDITIVE (1.19): the step under way or just done, in a few words ("Clicking “Book a table”"). */
  step?: string;
}

/**
 * ADDITIVE (1.19): a browser job (browser_task) under way, in either browser. Sent as `browser.job` to the desktop app
 * and paired phones (who also saw `computer.state`), null when none runs. Phones show it as an ongoing notification
 * with Stop (`browser.stop`, any client).
 */
export interface BrowserJobState {
  active: boolean;
  /** The job in the model's words ("Book a table for two at 7"). */
  task: string;
  /** Browser steps taken so far. */
  steps: number;
  /** The step under way or just done, in a few words ("Clicking “Book a table”"). */
  step?: string;
  conversationId?: string;
  /** Which browser: the built-in one ("app") or Argus's Chrome. */
  browser: "app" | "chrome";
  /** Other jobs running at the same time (Stop ends them too). */
  more?: number;
}

/** agents = new or changed agents (whole), gone = ids to drop, order = the tiles to show (at most 9).
 *  full = this replaces everything the client had. */
export interface AgentWallUpdate {
  agents: AgentWallAgent[];
  gone: string[];
  order: string[];
  /** Working agents not shown for lack of room. */
  more: number;
  full?: boolean;
  at: number;
}

export interface SetupStatus {
  ollama: "missing" | "not-running" | "ready";
  models: { id: string; state: "missing" | "pulling" | "ready"; progress?: number }[];
  /** borrowed: ADDITIVE (1.7.1), not installed here and not needed, the main PC's is used. */
  voiceModels: { id: string; label: string; state: "missing" | "downloading" | "ready"; progress?: number; borrowed?: boolean }[];
  claude: boolean;           // claude CLI logged in
  codex: boolean;            // codex CLI logged in
  t3: boolean;               // t3 CLI found
  onboarded: boolean;
  /** ADDITIVE (core): state of the core-managed llama-server ("local" provider). */
  llm?: "missing" | "idle" | "starting" | "ready" | "error"; // idle = installed, not loaded (loads on demand)
  /** ADDITIVE (core): human-readable detail for `llm` (e.g. why it failed, or "gaming mode (CPU)"). */
  llmDetail?: string;
  /** ADDITIVE (core): local model download in progress or finished this session. */
  llmDownload?: { tier: LocalTier; files: DownloadFile[]; error?: string };
  /** ADDITIVE (core): CLI presence (installed but maybe not signed in). */
  claudeInstalled?: boolean;
  codexInstalled?: boolean;
  /** ADDITIVE (core): a setup.connect in progress (installing the CLI or waiting for the browser sign-in). */
  connect?: { provider: "claude" | "codex"; phase: "installing" | "signing-in" | "error"; detail?: string; /** ADDITIVE (1.3.1): which Claude account */ account?: string };
  /** ADDITIVE (core): Settings.ollamaHelpers, so the UI knows whether Ollama models count as missing. */
  helpers?: boolean;
}

// ───────────────────────────── Client → Core ─────────────────────────────

/** First frame on every /ws connection. Core replies `welcome` or closes 4401. */
export interface HelloMsg {
  t: "hello";
  protocol: number;
  device: DeviceInfo;
  /** Local desktop UI: contents of %APPDATA%/Argus/local-token. Phones: token from pairing. */
  token: string;
  /** Tools this client can execute on behalf of the brain (phones). */
  tools?: ToolSpec[];
}

/** Phone-only, sent instead of hello on first contact; core replies `paired` then closes. */
export interface PairMsg {
  t: "pair";
  protocol: number;
  device: DeviceInfo;
  code: string;
}

/** Generic request/response. See RpcMethods for method/params/result types. */
export interface RpcMsg<M extends keyof RpcMethods = keyof RpcMethods> {
  t: "rpc";
  id: string;
  method: M;
  params: RpcMethods[M]["params"];
}

/** Reply from a client that executed a tool on core's request (tool.invoke). */
export interface ToolResultMsg {
  t: "tool.result";
  callId: string;
  ok: boolean;
  result: string;          // human/LLM-readable result or error text
}

export type ClientMsg = HelloMsg | PairMsg | RpcMsg | ToolResultMsg;

/**
 * "Desktop only" below means the desktop app on this PC, and (since 1.10.3, while Settings.trustPcs is on) a paired
 * PC, for configuration: settings, keys, accounts, backups, money, my files, calendar feeds, devices. What needs this
 * PC's own screen, mic or browser (voice.ptt, files.open, research.open, calls.gv.signin, setup.connect…) stays with
 * the desktop app here.
 */
export interface RpcMethods {
  /** Send a user message. Result returns immediately; progress arrives as events. */
  "chat.prewarm": { params: { conversationId?: string; task?: import("./task-routing.ts").TaskKind }; result: { ok: true } };
  "chat.send": {
    params: {
      conversationId?: string;   // omit → new conversation
      text: string;
      source?: ChatMessage["source"];
      provider?: ProviderId;     // override for this conversation
      model?: string;
      /** Ask core to stream TTS audio for the reply to THIS client (tts.chunk events). */
      wantAudio?: boolean;
      /** Optional base64 PNG/JPEG images (e.g. screenshot). Same limits as files: at most 5, 20 MB each;
       *  anything else is refused with a readable error. */
      images?: string[];
      /** Client-generated id for this request. Makes chat.send idempotent (a resend after a lost
       *  acknowledgement returns the original turn), lets chat.cancel target the turn before the ack,
       *  and tags its tts.chunk events. */
      clientTurnId?: string;
      /** ADDITIVE (1.3): files to attach (see AttachmentUpload). Text may be empty when files are attached. */
      files?: AttachmentUpload[];
      /**
       * ADDITIVE (1.18): sent from a phone that is still locked (the Assist sheet over the lock screen). Core then
       * runs only the quick commands (lights, timer, reminder, phone alarm) or a model turn limited to LOCKED_TOOLS
       * (core/src/locked.ts), with no memories, no earlier chat beyond the last minutes and nothing that asks first.
       * A core that knows it says `lockedTurns: true` in its welcome; an older core ignores the flag.
       */
      locked?: boolean;
      /**
       * ADDITIVE (1.19): typed in the Ask panel beside Argus's built-in browser (this PC's app only; ignored from
       * anywhere else). The turn is told which page is in front ("this page" means it) and thinks as a browser
       * request does (Opus at high effort when Claude is signed in).
       */
      fromBrowser?: boolean;
      /**
       * ADDITIVE (1.19.1): with `fromBrowser`, the tab the question was asked about when it was sent: the desktop's
       * tab id ("b3") and the address it showed then (this PC's app only; ignored from anywhere else). A question that
       * waits behind another reply stays about that tab: when it runs, Argus is told that tab's page (and that it
       * moved on, or was closed, since), not whichever tab is in front by then.
       */
      browserTab?: { id: string; url: string };
    };
    /** ADDITIVE (1.5) queued: true = Argus is still answering in that chat, so the message waits in its queue
     *  (chat.queue event) and is sent when that reply finishes. userMessageId/assistantMessageId are the ids its
     *  messages will get then. (Before 1.5 a second message stopped the reply in progress instead.) */
    result: { conversationId: string; userMessageId: string; assistantMessageId: string; queued?: boolean };
  };
  /** ADDITIVE (1.5): messages waiting to be sent (all chats, or one). */
  "chat.queue": { params: { conversationId?: string }; result: QueuedMessage[] };
  /** ADDITIVE (1.5): change a waiting message's text (its attachments stay). */
  "chat.queueEdit": { params: { conversationId: string; id: string; text: string }; result: QueuedMessage };
  /** ADDITIVE (1.5): take a message out of the queue; it is never sent. */
  "chat.queueRemove": { params: { conversationId: string; id: string }; result: { ok: true } };
  /** ADDITIVE (1.19.1): send a message held after a restore (QueuedMessage.held): it loses `held`, goes to the end of
   *  its chat's queue and is sent when its turn comes (chat.queue event). Any client may ask; a paired device that
   *  isn't trusted (not an admin PC, not a phone under Settings.trustPhone) only for a message that came from a
   *  device. Errors: "That message was already sent or removed.", "That message isn't on hold.", "That message was
   *  sent from your PC. Send it from there." A held message nobody releases or removes is dropped 3 days after the
   *  restore. */
  "chat.queueRelease": { params: { conversationId: string; id: string }; result: { ok: true } };
  /** ADDITIVE (1.5): pin a chat to a model (it keeps it), or with provider null let it follow the default model
   *  again. Emits conversation.updated. */
  "conversations.setModel": { params: { id: string; provider: ProviderId | null; model?: string | null }; result: ConversationSummary };
  /** ADDITIVE (1.3): answer the conversation's last user message again. Removes the assistant replies
   *  after it (messages.removed event) and streams a new reply like chat.send. */
  "chat.retry": {
    params: { conversationId: string; provider?: ProviderId; model?: string; wantAudio?: boolean };
    result: { conversationId: string; userMessageId: string; assistantMessageId: string };
  };
  /** ADDITIVE (1.3): change a user message's text and answer it again. Everything after that message is
   *  removed (messages.removed), the message is updated (message.updated) and a new reply streams. */
  "chat.edit": {
    params: { conversationId: string; messageId: string; text: string; wantAudio?: boolean };
    result: { conversationId: string; userMessageId: string; assistantMessageId: string };
  };
  "chat.cancel": { params: { conversationId?: string; clientTurnId?: string }; result: { ok: true } };
  /** ADDITIVE (1.12, phones): what this client shows. While a phone has said so, core sends it message.delta only for
   *  `conversationId`, and none while `background` (message.created/done and tool updates still go). On a change to
   *  a chat with a reply streaming, core sends message.updated with the text so far. Also the phone's keep-alive. */
  "client.view": { params: { conversationId?: string | null; background?: boolean }; result: { ok: true } };
  /** pinnedOnly ADDITIVE (1.12): every pinned chat (any age), newest pin first; limit/before are ignored. */
  "conversations.list": { params: { limit?: number; before?: number; pinnedOnly?: boolean }; result: ConversationSummary[] };
  /** ADDITIVE (1.7): full-text search over what was said in chats and their titles (every word must match;
   *  the last may be a prefix). Best first: relevance, then recency. Older cores reply "unknown method". */
  "conversations.search": { params: { query: string; limit?: number; offset?: number }; result: ConversationSearchHit[] };
  /** Optional newest page, in display order. Fetch its prefix with beforeId = first message id. */
  "conversations.get": {
    /** syncToken "" requests a full snapshot with a cursor. Reuse it only with that exact snapshot. */
    params: { id: string; limit?: number; beforeId?: string; syncToken?: string };
    /** Only appended=true permits adding to a previous snapshot. Otherwise replace it. */
    result: { conversation: ConversationSummary; messages: ChatMessage[]; more?: boolean; syncToken?: string; appended?: boolean };
  };
  /** Since 1.12 the chat goes to a short-lived trash (gone from every list at once, purged after 10 minutes or at the
   *  next start) so conversations.restore can undo it. */
  "conversations.delete": { params: { id: string }; result: { ok: true } };
  /** ADDITIVE (1.12): bring back a chat deleted in the last 10 minutes. Emits conversation.updated. */
  "conversations.restore": { params: { id: string }; result: ConversationSummary };
  /** ADDITIVE (1.12): pin a chat to the top of the list, or unpin it. Emits conversation.updated. */
  "conversations.pin": { params: { id: string; pinned: boolean }; result: ConversationSummary };
  "conversations.rename": { params: { id: string; title: string }; result: { ok: true } };
  /** Settle (file away) or reopen a chat. Emits conversation.updated. */
  "conversations.settle": { params: { id: string; settled: boolean }; result: { ok: true } };

  "confirm.respond": { params: { confirmId: string; approved: boolean; remember?: boolean }; result: { ok: true } };
  /** Confirmations still waiting for an answer (for clients that reconnect). */
  "confirm.list": { params: {}; result: ConfirmRequest[] };
  /** ADDITIVE (2026-11-24): the remembered "don't ask again"s (risky tools), newest first. Desktop (or a trusted PC). */
  "grants.list": { params: {}; result: { name: string; label: string; grantedAt: number }[] };
  /** ADDITIVE (2026-11-24): forget one: Argus asks about that tool again. */
  "grants.revoke": { params: { name: string }; result: { ok: boolean } };

  "settings.get": { params: {}; result: Settings };
  "settings.set": { params: { patch: DeepPartial<Settings> }; result: Settings };

  "providers.list": { params: {}; result: ProviderInfo[] };

  "memory.list": { params: { query?: string }; result: MemoryItem[] };
  "memory.add": { params: { text: string; kind?: MemoryItem["kind"] }; result: MemoryItem };
  "memory.delete": { params: { id: string }; result: { ok: true } };
  /** ADDITIVE: edit a memory's text and/or kind (re-embedded; becomes explicit). */
  "memory.update": { params: { id: string; text?: string; kind?: MemoryItem["kind"] }; result: MemoryItem };
  /** ADDITIVE: put a deleted memory back as it was (same id and dates); used by undo. */
  "memory.restore": { params: { item: MemoryItem }; result: MemoryItem };
  /** ADDITIVE (1.9): people's dates, soonest first. `activityId` undoes a change (activity.undo). */
  "people.dates": { params: {}; result: PersonDate[] };
  "people.setDate": { params: { eventId?: string; person?: string; label?: string; month: number; day: number; year?: number | null }; result: { date: PersonDate; activityId?: string } };
  "people.deleteDate": { params: { eventId: string }; result: { ok: true; activityId?: string } };
  /** ADDITIVE (1.9): background errands, newest first (the last 30 days). */
  "errands.list": { params: {}; result: Errand[] };
  /** ADDITIVE (proactive): commitments, open ones first (`all`: the last 30 days' closed ones too). */
  "commitments.list": { params: { all?: boolean }; result: CommitmentInfo[] };
  /** ADDITIVE (proactive): mark one done or dropped (or open again). */
  "commitments.update": { params: { id: string; status: "open" | "done" | "dropped" }; result: CommitmentInfo };
  /** ADDITIVE (proactive): goals and habits with this period's progress and streaks. */
  "goals.list": { params: {}; result: GoalInfo[] };
  /** ADDITIVE (proactive): log progress (default 1; negative takes some back). */
  "goals.log": { params: { id: string; amount?: number }; result: GoalInfo };
  "goals.remove": { params: { id: string }; result: { ok: true } };
  /** ADDITIVE (proactive): what Argus is holding or held (why), oldest first. Doesn't mark anything told. */
  "notices.held": { params: {}; result: HeldNoticeInfo[] };
  /** ADDITIVE (2026-11-24): press a notify event's button (its `actions`). `conversationId`: the chat it started. */
  "notices.act": { params: { id: string; action: string }; result: { ok: boolean; text: string; conversationId?: string } };
  /** ADDITIVE (1.12): the user saw these held notices (the desktop's Home list): marked told, no longer waiting. Returns what's left. */
  "notices.dismiss": { params: { keys: string[] }; result: HeldNoticeInfo[] };
  "errands.cancel": { params: { id: string }; result: Errand };
  /** ADDITIVE (money): the local ledger. Desktop app only. */
  "money.overview": { params: { month?: string }; result: { summary: MoneySummary; transactions: MoneyTx[]; bills: MoneyBill[]; flags: MoneyFlag[]; receipts: MoneyReceipt[]; budgets?: MoneyBudget[] } };
  "money.transactions": { params: { query?: string; category?: string; from?: number; to?: number; limit?: number }; result: MoneyTx[] };
  /** Change a transaction's category (learned for that merchant), tag it for tax, or delete it. */
  "money.updateTx": { params: { id: string; category?: string; tax?: boolean; delete?: boolean }; result: { ok: true } };
  "money.dismissFlag": { params: { id: string }; result: { ok: true } };
  "money.addBill": { params: { name: string; amount: number; cadence?: MoneyBill["cadence"]; day?: number; month?: number; category?: string }; result: MoneyBill };
  "money.removeBill": { params: { id: string }; result: { ok: true } };
  /** Set or change a monthly budget (`category` is the user's word: "dining", "food"); removeBudget by its name. */
  "money.setBudget": { params: { category: string; limit: number }; result: MoneyBudget };
  "money.removeBudget": { params: { name: string }; result: { ok: true } };
  /** ADDITIVE (1.12): add a spending (or income) entry by hand. at defaults to now. */
  "money.addTx": { params: { amount: number; merchant: string; category?: string; at?: number; kind?: MoneyTxKind; note?: string }; result: MoneyTx };
  /** Import a CSV/OFX/QFX statement's text. Unknown CSV columns: `mapping` names them. */
  /** A CSV that doesn't say which way its amounts go imports nothing and returns `needsSign`, one row to ask the user
   *  about (`amount` with the file's own sign). ADDITIVE: the answer goes back as `positive`, what a positive amount
   *  means in the file: "out" = money spent, "in" = money received. A file that says which way its rows go (OFX, debit
   *  and credit columns, a type column, "CR"/"DR", a card's "payment, thank you") never asks, and `positive` doesn't
   *  turn it round. `errors`: rows that couldn't be read (no date, description or amount). */
  "money.import": {
    params: { name: string; text: string; mapping?: { date: string; amount?: string; debit?: string; credit?: string; description: string }; positive?: "out" | "in" };
    result: { added: number; merged: number; skipped: number; errors?: number; needsMapping?: string[]; needsSign?: { description: string; amount: number; at: number } };
  };
  "money.profile": { params: {}; result: MoneyProfile };
  "money.setProfile": { params: { profile: MoneyProfile }; result: MoneyProfile };
  "money.config": { params: {}; result: MoneyConfig };
  "money.setConfig": { params: { patch: Partial<MoneyConfig> }; result: MoneyConfig };
  /** A paired phone forwarding card/bank alerts (only when MoneyConfig.phoneIntake is on). */
  "money.phone": { params: { items: { key: string; pkg: string; app: string; title: string; text: string; postedAt: number }[] }; result: { ok: true; accepted: number } };

  "devices.list": { params: {}; result: PairedDevice[] };
  "devices.revoke": { params: { id: string }; result: { ok: true } };
  "pairing.create": { params: {}; result: PairingInfo };

  "voice.ptt": { params: { down: boolean }; result: { ok: true } };   // desktop push-to-talk
  "voice.diagnostics": { params: { reset?: boolean }; result: VoiceDiagnostics };
  "voice.speaker": { params: { action: "enroll" | "forget" | "cancel" }; result: { enrolled: boolean } };
  "voice.stop": { params: {}; result: { ok: true } };                  // stop speaking / cancel listening
  /** ADDITIVE: start listening as if the wake word was heard; ends when the user stops talking. */
  "voice.listen": { params: {}; result: { ok: true } };
  /**
   * ADDITIVE (1.14): always-on listening on this PC (a runtime state, off after a restart): every utterance is
   * heard without the wake word. `on` omitted: just report. This PC's own desktop app only (a paired laptop's app
   * switches the laptop's own voice; phones can't). Fails with why when it can't start (no speech recognition).
   */
  "voice.alwaysOn": { params: { on?: boolean }; result: { alwaysOn: boolean } };
  /** Web search engine: Brave Search when the user saved an API key, else DuckDuckGo. Desktop only. */
  "search.status": { params: {}; result: SearchStatus };
  /** Save (checked against the API first) or remove (null/empty) the Brave Search API key. Desktop only. */
  "search.setBraveKey": { params: { key: string | null }; result: SearchStatus };
  /** ADDITIVE: backups of the database (chats, memories, lists, calendar…), newest first. Desktop only. */
  "backups.list": { params: {}; result: { backups: BackupInfo[]; lastError?: string | null; lastRestore?: BackupRestoreResult | null; mirror?: BackupMirror } };
  /** ADDITIVE: the second folder every new backup is copied to (null clears it). This PC's desktop app only. */
  "backups.setMirror": { params: { dir: string | null }; result: BackupMirror };
  /** ADDITIVE: back the database up now. Desktop only. */
  "backups.create": { params: {}; result: BackupInfo };
  /** ADDITIVE: restore a backup (checked first; the current database is backed up too). Core restarts to
   *  finish (restarting: true), or the restore happens the next time it starts. Desktop only. */
  "backups.restore": { params: { name: string }; result: { restarting: boolean } };
  /** ADDITIVE (mail): Gmail / Outlook accounts, clients and mail settings. Desktop only. */
  "mail.status": { params: {}; result: MailStatus };
  /** ADDITIVE (mail): save (or remove, clientId null) the owner's OAuth client. Google needs the secret too. Desktop only. */
  "mail.setClient": { params: { provider: "google" | "microsoft"; clientId: string | null; clientSecret?: string }; result: MailStatus };
  /** ADDITIVE (mail): start a sign-in. Browser: open `url`. device (Microsoft only): show `userCode`, to enter at
   *  `verificationUri`. Then poll mail.connectStatus. Desktop only. */
  "mail.connect": { params: { provider: "google" | "microsoft"; device?: boolean; loginHint?: string }; result: { flowId: string; url?: string; userCode?: string; verificationUri?: string } };
  "mail.connectStatus": { params: { flowId: string }; result: { state: "waiting" | "done" | "failed"; error?: string; email?: string } };
  "mail.cancelConnect": { params: { flowId: string }; result: { ok: true } };
  "mail.disconnect": { params: { id: string }; result: MailStatus };
  "mail.setConfig": { params: Partial<MailStatus["config"]>; result: MailStatus };
  "mail.removeRule": { params: { id: string }; result: MailStatus };
  /** ADDITIVE (mail): check every account now. */
  "mail.checkNow": { params: {}; result: MailStatus };
  /** ADDITIVE (1.8): the Google voice's key and this month's usage. Desktop only. */
  /** `on: "main"` ADDITIVE (1.10.3): on a PC paired to a main PC, the main PC's key and usage instead of this PC's own. */
  "voice.google": { params: { on?: "main" }; result: GoogleVoiceStatus };
  /** ADDITIVE (1.8): save (checked with Google first) or remove (null/empty) the Google Text-to-Speech API key. Desktop only. */
  "voice.setGoogleKey": { params: { key: string | null; on?: "main" }; result: GoogleVoiceStatus };
  "voice.voices": { params: {}; result: { id: string; label: string; accent: "british" | "american" | "other"; gender: "male" | "female" }[] };
  /** speed: ADDITIVE (1.5), 0.5–2; default the persona's speech rate. */
  "voice.preview": { params: { voice: string; text?: string; speed?: number }; result: { ok: true } };
  /** ADDITIVE (1.5): a preset's personality text with the current names filled in (to start a custom one from). */
  "persona.prompt": { params: { preset: string }; result: { text: string } };
  /** Synthesize arbitrary text to this client as tts.chunk events (a phone uses this, and a paired PC with
   *  no voice of its own). speed: ADDITIVE (1.7.1), 0.5–2; default the persona's speech rate.
   *  chunkMs: ADDITIVE (1.7.2), 100–1000, about how much audio goes in each tts.chunk; default 600. */
  "voice.speak": { params: { text: string; voice?: string; speed?: number; chunkMs?: number }; result: { streamId: string } };
  /** ADDITIVE (1.7.2): stop a voice.speak stream this client started. No more of its chunks are sent. */
  "voice.cancel": { params: { streamId: string }; result: { ok: true } };

  "setup.status": { params: {}; result: SetupStatus };
  /** ADDITIVE (1.12): the optional setups (mail, files, news, phone…) and which are done, for "Finish setting up". */
  "setup.checklist": { params: {}; result: SetupChecklistItem[] };
  /** ADDITIVE (1.17): the in-app guide. Any client. With the `rev` the client already holds, an unchanged guide comes
   *  back without its chapters. */
  "guide.get": { params: { rev?: string }; result: Guide | { rev: string; unchanged: true } };
  /** ADDITIVE (1.12): open Argus's own browser-agent profile on screen, to sign in to sites there. Local desktop only. */
  "browser.openProfile": { params: {}; result: { ok: true } };
  /** ADDITIVE (1.14): Argus's Chrome (the owner's browser that Argus can see). Desktop or a paired PC with trustPcs. */
  "chrome.status": { params: {}; result: ChromeStatus };
  /** ADDITIVE (1.14): show Argus's Chrome on this PC's screen (started if needed; `url` opens in a new tab). Local desktop only. */
  "chrome.open": { params: { url?: string }; result: { started: boolean } };
  /** ADDITIVE (1.14): make Start menu and desktop shortcuts that open Chrome as Argus's Chrome. Local desktop only. */
  "chrome.shortcuts": { params: {}; result: ChromeStatus };
  /** ADDITIVE (1.15): Proton Pass's state (refresh: ask pass-cli now). Any client (a phone sees it read-only). */
  "vault.status": { params: { refresh?: boolean }; result: VaultStatus };
  /** ADDITIVE (1.15): run Proton's pass-cli installer in a console window on this PC. Local desktop only. */
  "vault.install": { params: {}; result: { ok: true } };
  /** ADDITIVE (1.15): open a console on this PC where the owner signs pass-cli in (`pass-cli login`). Local desktop only. */
  "vault.signIn": { params: {}; result: { ok: true } };
  /** ADDITIVE (1.15): open a console on this PC to unlock pass-cli's session lock. Local desktop only. */
  "vault.unlock": { params: {}; result: { ok: true } };
  /** ADDITIVE (1.15): lock Proton Pass now (its session lock, else sign it out on this PC). Any client. */
  "vault.lock": { params: {}; result: VaultStatus };
  /** ADDITIVE (1.15): replace the always-OK sites. Desktop or a paired PC with trustPcs. */
  "vault.setSites": { params: { sites: VaultAlwaysOk[] }; result: VaultAlwaysOk[] };
  /** ADDITIVE (1.15): the latest sign-ins Argus filled (newest first). Any client. */
  "vault.recent": { params: { limit?: number }; result: VaultSignIn[] };
  /** ADDITIVE (1.23): the logins saved in Argus itself, without passwords. Desktop or a paired PC with trustPcs. */
  "vault.own": { params: {}; result: OwnLoginInfo[] };
  /** ADDITIVE (1.23): add a login, or change `id` (a password or `totp` left out stays; `totp: ""` removes it). Local desktop only. */
  "vault.save": { params: { id?: string; url: string; username: string; password?: string; totp?: string }; result: OwnLoginInfo[] };
  /** ADDITIVE (1.23): forget a saved login. Local desktop only. */
  "vault.remove": { params: { id: string }; result: OwnLoginInfo[] };
  /** ADDITIVE (1.23): the owner sent a sign-in form in the built-in browser; the offer to save it, or null. Local desktop only. */
  "vault.typed": { params: { url: string; username?: string; password?: string }; result: LoginOffer | null };
  /** ADDITIVE (1.23): the owner's answer to that offer (`username` when the page had none). Local desktop only. */
  "vault.answer": { params: { id: string; answer: "save" | "no" | "never"; username?: string }; result: { ok: true } };
  /** ADDITIVE (1.23): saved logins that fit this page. Local desktop only. */
  "vault.forPage": { params: { url: string }; result: { id: string; username: string }[] };
  /** ADDITIVE (1.23): fill a saved login into the owner's tab ("b3") without sending the form. Local desktop only. */
  "vault.fill": { params: { tab: string; id: string }; result: { filled: boolean; text: string } };
  /** Start downloading any missing models (Ollama pulls + voice models). Progress via setup.status events. */
  "setup.install": {
    params: {
      /** Also download this local model (and its runtime). Sets Settings.localLlm to it. */
      llm?: LocalTier;
      /** Turn Ollama helpers on/off before installing (saved to Settings.ollamaHelpers). */
      helpers?: boolean;
    };
    result: { ok: true };
  };
  /** Install Claude Code / Codex if missing (winget) and open its sign-in. Progress via setup.status.connect. */
  "setup.connect": { params: { provider: "claude" | "codex"; /** ADDITIVE (1.3.1): Claude account id (default: the first) */ account?: string }; result: { ok: true } };
  /** ADDITIVE (1.3.1): add a Claude account slot (sign in to it with setup.connect { provider: "claude", account }). */
  "claudeAccounts.add": { params: { label?: string }; result: ClaudeAccountRef };
  /** ADDITIVE (1.3.1): sign a Claude account out of Argus and remove it (the last one can't be removed). */
  "claudeAccounts.remove": { params: { id: string }; result: { ok: true } };
  /** ADDITIVE (1.7): add a Claude API key as an account (checked with Anthropic first; a refused key isn't added).
   *  The key stays on this PC and is never sent to a client. */
  "claudeAccounts.addApiKey": { params: { key: string; label?: string; models?: string[] }; result: ClaudeAccountRef };
  /** ADDITIVE (1.7): replace the key of an API key account (checked first). */
  "claudeAccounts.setApiKey": { params: { id: string; key: string }; result: { ok: true } };
  /** ADDITIVE (1.3.1): forget that an account hit its usage limit, so Argus tries it again now. */
  "claudeAccounts.retry": { params: { id: string }; result: { ok: true } };
  /** This PC's GPU/RAM/disk and the local model it can run. */
  "setup.hardware": { params: {}; result: HardwareInfo };
  "setup.complete": { params: {}; result: { ok: true } };

  "t3.threads": { params: { projectId?: string }; result: T3Thread[] };
  /** ADDITIVE (1.9): start (on) or stop watching the agent wall; on returns everything (full). Local desktop only. */
  "agentwall.watch": { params: { on: boolean }; result: AgentWallUpdate | null };
  /** ADDITIVE (1.14): stop the computer_task using the screen (the banner's Stop, the stop key, a phone). Any client. */
  "computer.stop": { params: { reason?: string }; result: { stopped: boolean } };
  /** ADDITIVE (1.14): the computer_task running now, if any (the banner after a reload). The local desktop, and since
   *  1.15 paired phones (on connecting, to show a task already running); others get "Only the desktop app…". */
  "computer.state": { params: {}; result: ComputerUseState | null };
  /** ADDITIVE (1.19): the desktop's built-in browser changed (tabs, the tab shown, its port). `relay`: this client
   *  carries out `browser.do` (the overlay window, one per desktop app). Local desktop only. */
  "browser.report": { params: { state: AppBrowserState; relay?: boolean }; result: { ok: true } };
  /** ADDITIVE (1.19): the answer to one `browser.do`. Local desktop only. */
  "browser.done": { params: { reqId: string; result?: string | null; error?: string }; result: { ok: true } };
  /** ADDITIVE (1.19): the owner pressed Take over (held: true) or Hand back (false) on the built-in browser. Local
   *  desktop only. While held, Argus's browser steps stop and say the owner has it. */
  "browser.hold": { params: { held: boolean }; result: AppBrowserAgent };
  /** ADDITIVE (1.19): who is working in the built-in browser now (the strip after a reload). Local desktop only. */
  "browser.agent": { params: {}; result: AppBrowserAgent };
  /** ADDITIVE (1.19): the browser job under way (a phone asks on connecting). Local desktop and paired phones. */
  "browser.job": { params: {}; result: BrowserJobState | null };
  /** ADDITIVE (1.19): stop the browser job(s) under way (any client); `stopped` false when none ran. */
  "browser.stop": { params: { reason?: string }; result: { stopped: boolean } };

  "system.stats": { params: {}; result: SystemStats };
  /**
   * ADDITIVE (1.18.2): this client shows live stats (the Devices page's "This PC" meters) while `on` is true. The
   * `stats` event (every 2 s) and the nvidia-smi / typeperf feeders behind it run only while some local client
   * watches; send `on: true` when the meters appear and again after reconnecting, `on: false` when they go away
   * (a client that disconnects stops watching). The reply carries the latest sample to show at once. Older cores
   * reply "unknown method" and send `stats` to every desktop client.
   */
  "system.watchStats": { params: { on: boolean }; result: { ok: true; stats: SystemStats } };
  /** ADDITIVE (1.8): what of Argus's local models is loaded. Older cores reply "unknown method". */
  "llm.status": { params: {}; result: LlmLoadStatus };
  /** ADDITIVE (1.8): unload Argus's llama-server and its Ollama helper models now (settings unchanged; the next
   *  use loads them again). While a reply runs it does nothing and returns busy: true, unless force (stops the
   *  reply and any queued messages first). holdMinutes > 0 keeps them unloaded that long, -1 until llm.resume;
   *  while held, local-model chats use a signed-in cloud model or reply that the local model is paused. */
  "llm.unload": { params: { force?: boolean; holdMinutes?: number }; result: { ok: boolean; busy?: boolean; status: LlmLoadStatus } };
  /** ADDITIVE (1.8): end a "keep unloaded" hold (it loads again on next use). */
  "llm.resume": { params: {}; result: LlmLoadStatus };
  /** Morning/any-time briefing; streams as a normal assistant message in a new conversation. */
  "briefing.run": { params: { wantAudio?: boolean }; result: { conversationId: string } };
  /** ADDITIVE (1.10): interests, suggestions from memory, and the "more/less of" feedback. */
  "briefing.prefs": { params: {}; result: BriefingPrefs };
  /** ADDITIVE (1.10): forget "more/less of" feedback (one topic, or all of it). */
  "briefing.forgetFeedback": { params: { topic?: string }; result: BriefingPrefs };
  /** ADDITIVE (1.10): open a saved research report (only files in the research folder). */
  "research.open": { params: { path: string }; result: { ok: true } };
  /** ADDITIVE (1.10): watchers (price, news, quotes, packages, flights). */
  "watchers.list": { params: {}; result: WatcherInfo[] };
  "automations.list": { params: {}; result: AutomationInfo[] };
  "automations.save": { params: { id?: string; rule: AutomationRule }; result: AutomationInfo[] };
  "automations.pause": { params: { id: string; paused: boolean }; result: AutomationInfo[] };
  "automations.remove": { params: { id: string }; result: AutomationInfo[] };
  /** Simulate the trigger at the current time, without changing anything. */
  "automations.test": { params: { rule: AutomationRule }; result: string };
  /** Only this phone's automation fences. Separate from actual reminders. */
  "automations.places": { params: {}; result: TimerInfo[] };
  "watchers.pause": { params: { id: string; paused: boolean }; result: WatcherInfo[] };
  "watchers.remove": { params: { id: string }; result: WatcherInfo[] };

  /** ADDITIVE (satellite, desktop app only): this PC's role and link state. */
  "satellite.status": { params: {}; result: SatelliteStatus };
  /** ADDITIVE (1.3.3): paired devices ask the main PC for a newer app. null = up to date / nothing to offer. */
  "update.check": { params: { platform: "windows" | "android" }; result: { update: DeviceUpdate | null } };
  /** ADDITIVE (1.3.3), satellite PC, local only: download the main PC's installer and install it (Argus restarts). */
  "update.install": { params: {}; result: SatelliteStatus };
  /** Pair this PC with a main PC using the text code from its Devices → Pair a device, then relay to it. */
  "satellite.pair": { params: { code: string }; result: SatelliteStatus };
  /** Back to "This is my main PC": forget the main PC's token and stop relaying. */
  "satellite.leave": { params: {}; result: SatelliteStatus };
  /** Reconnect to the main PC now (skip the backoff wait). */
  "satellite.retry": { params: {}; result: SatelliteStatus };

  // ── ADDITIVE (1.3) ──
  /** Pending timers, reminders and routines, soonest first. */
  "timers.list": { params: {}; result: TimerInfo[] };
  /** ADDITIVE (1.6): result.activityId = the Activity entry that undoes it (activity.undo). */
  "timers.cancel": { params: { id: string }; result: { ok: true; activityId?: string } };
  /** Push a timer/reminder back by `minutes` (1..1440). Repeating items snooze only this occurrence. */
  "timers.snooze": {
    /** ADDITIVE (1.7) `at`: go off then instead of `minutes` from now (a phone syncing a snooze made while the PC
     *  was out of reach); `key`: de-duplication, the same key again returns what the first call made. */
    params: { id: string; minutes: number; at?: number; key?: string };
    result: TimerInfo;
  };
  /** Create a reminder or routine from a UI (the model uses the set_reminder / set_routine tools). */
  "timers.create": {
    /** ADDITIVE (1.7) `key`: de-duplication (a phone handing over a reminder made while the PC was out of reach);
     *  the same key again returns the item the first call made, whatever its state now. */
    /** ADDITIVE (scheduled calls) `call`: a routine that phones the user (kind "routine"; needs Calls for me on and
     *  Settings.calls.myNumber set). */
    params: { kind: "reminder" | "routine"; label: string; at?: number; repeat?: Repeat; prompt?: string; key?: string; call?: ScheduledCall };
    result: TimerInfo;
  };
  // ── ADDITIVE (1.6) ──
  /** Skip the next run of a repeating item (it moves to the run after); a one-off is cancelled.
   *  `activityId` = the Activity entry that undoes a cancel (activity.undo). */
  "timers.skip": { params: { id: string }; result: { ok: true; timer?: TimerInfo; activityId?: string } };
  /** Change a pending item. Omitted fields stay; `repeat: null` makes it a one-off; `paused` pauses/resumes
   *  a routine or repeating reminder. */
  "timers.update": {
    params: { id: string; label?: string; at?: number; repeat?: Repeat | null; prompt?: string; paused?: boolean };
    result: TimerInfo;
  };
  // ── ADDITIVE (1.7) ──
  /** A phone showed these runs ("<id>~<dueAt>", see notify.runKeys) from its own backup alarm because it couldn't
   *  reach the PC. Core uses up a run that's still pending (no notice of its own) and ignores the rest.
   *  `used` = the keys it used up. Phones send this when they reconnect; older cores answer "unknown method". */
  "timers.delivered": { params: { keys: string[] }; result: { ok: true; used: string[] } };
  /** ADDITIVE (1.16): the user saw a reminder that went off (Done, a tap or a swipe on its notification or toast).
   *  `id` is the notification's timerId. Only matters for a reminder with `callAfterMin`: the call that would follow
   *  isn't made (`cancelled`). Older cores answer "unknown method". */
  "timers.ack": { params: { id: string }; result: { ok: true; cancelled: boolean } };
  // ── ADDITIVE (1.9) ──
  /** A phone's geofence for a place reminder went off at `at` (the phone already showed it). Core marks a one-off
   *  done (a repeating one records firedAt) and tells the PC. `used` = false when it was already known or is gone. */
  "timers.placeFired": { params: { id: string; at: number }; result: { ok: true; used: boolean } };
  /** The saved parking spot (null = none or picked up). */
  "parking.get": { params: {}; result: ParkingSpot | null };
  /** A phone saved or cleared the spot; one older than core's is ignored. Returns core's spot (null = none). */
  "parking.set": { params: { spot: ParkingSpot }; result: ParkingSpot | null };

  // ── ADDITIVE (1.7): lists. `list` = a list id or name (names match loosely: "groceries" → Shopping). ──
  /** Every list with its items, most recently changed first. */
  "lists.list": { params: {}; result: UserList[] };
  "lists.get": { params: { list: string }; result: UserList };
  /** Add items (a missing list is created; with no items, just create it). Items already open are skipped.
   *  A `list` that is a deleted list's id is an error: it never makes a new list.
   *  ADDITIVE (1.19.1) `at`: when the add was made (a phone syncing offline edits). The new item is stamped with
   *  it, not with the time it arrived, so the same phone's next queued edit of it isn't taken for an older one; a
   *  ticked item the PC changed after `at` isn't reopened. `sentAt`: see lists.update. */
  "lists.add": { params: { list: string; items?: string[]; at?: number; sentAt?: number }; result: UserList };
  /** Change one item (text, done, or move it to `index`), or with no itemId rename the list.
   *  ADDITIVE (1.7) `at`: when the change was made (a phone syncing offline edits); an item changed after that
   *  keeps its newer state and the list comes back unchanged.
   *  ADDITIVE (1.19.1) `sentAt`: the sender's clock when it sent this request; the PC moves `at` onto its own clock
   *  by the difference (a phone whose clock is off by more than a few seconds). The same device's own earlier
   *  write never makes its next one stale. */
  "lists.update": { params: { list: string; itemId?: string; text?: string; done?: boolean; index?: number; name?: string; at?: number; sentAt?: number }; result: UserList };
  /** Remove one item, or with no itemId the whole list. `activityId` undoes it (activity.undo).
   *  ADDITIVE (1.7) `at` (one item): when the removal was made; an item changed after that is kept (`kept`).
   *  ADDITIVE (1.19.1) `sentAt`: see lists.update. */
  "lists.remove": { params: { list: string; itemId?: string; at?: number; sentAt?: number }; result: { ok: true; activityId?: string; kept?: true } };
  /** Remove the ticked items. `activityId` undoes it (activity.undo); absent when nothing was done. */
  "lists.clearDone": { params: { list: string }; result: { list: UserList; removed: number; activityId?: string } };

  /** Recent things Argus did, newest first. */
  "activity.list": { params: { limit?: number; before?: number; beforeId?: string }; result: ActivityItem[] };
  /** Main PC only. Recent requests from the agent watch, then a fresh status check on expansion. */
  "activity.waiting": { params: {}; result: T3Thread[] };
  "activity.request": { params: { threadId: string }; result: T3Thread | null };
  /** Reverse an undoable activity item (e.g. restore a file's previous contents). */
  "activity.undo": { params: { id: string }; result: ActivityItem };

  /** Calendar feeds (private iCal/ICS links: Canvas, Google Calendar "secret address", Outlook). Desktop only. */
  "calendar.feeds": { params: {}; result: CalendarFeed[] };
  /** Add a feed; core fetches it once to check it before saving. The URL is stored only on this PC. */
  "calendar.addFeed": { params: { url: string; name?: string }; result: CalendarFeed };
  "calendar.removeFeed": { params: { id: string }; result: { ok: true } };
  /** Events from all feeds between `from` and `to` (epoch ms; default now → +7 days).
   *  ADDITIVE (1.8): Argus's own events are included (source "jarvis"). */
  "calendar.events": { params: { from?: number; to?: number }; result: CalendarEvent[] };
  // ── ADDITIVE (1.8): Argus's own calendar. `conflicts` = other events the new times overlap. ──
  /** `key`: de-duplication (a phone handing over an event made offline); the same key again returns the first result.
   *  ADDITIVE (1.19.1) `at`: when it was made on the phone; the event is stamped with it, so the phone's next queued
   *  edit of it isn't taken for an older one. `sentAt`: see calendar.update. */
  "calendar.create": { params: { event: CalendarEventInput; key?: string; at?: number; sentAt?: number }; result: { event: CalendarEvent; conflicts: CalendarEvent[]; activityId?: string } };
  /** Change an event. A repeating one needs `scope`: "one" (the occurrence named by `occurrence`), "following"
   *  (that one and later) or "all". `at`: when the change was made (a phone syncing offline edits); an event changed
   *  on the PC after that keeps its newer state (`kept`).
   *  ADDITIVE (1.19.1) `sentAt`: the sender's clock when it sent this request; the PC moves `at` onto its own clock
   *  by the difference. The same device's own earlier write never makes its next one stale, and an `occurrence` named
   *  before a series was moved or split ("this and following") is found where the change put it. */
  "calendar.update": {
    params: { eventId: string; occurrence?: number; scope?: "one" | "following" | "all"; changes: CalendarEventInput; at?: number; sentAt?: number };
    result: { event?: CalendarEvent; conflicts: CalendarEvent[]; activityId?: string; kept?: true };
  };
  /** ADDITIVE (1.19.1) `sentAt`: see calendar.update. */
  "calendar.delete": { params: { eventId: string; occurrence?: number; scope?: "one" | "following" | "all"; at?: number; sentAt?: number }; result: { ok: true; activityId?: string; kept?: true } };
  /** Upcoming alerts (about the next 8 days), soonest first. */
  "calendar.alerts": { params: {}; result: CalendarAlert[] };
  /** Free stretches of at least `minutes` between `from` and `to`, within dayStart–dayEnd ("09:00"–"18:00") each day. */
  "calendar.free": { params: { from: number; to: number; minutes?: number; dayStart?: string; dayEnd?: string }; result: FreeSlot[] };
  /** Argus's calendar as an iCalendar file (for importing elsewhere). */
  "calendar.export": { params: {}; result: { filename: string; ics: string } };
  // ── ADDITIVE (alarms on the calendar) ──
  /** A phone reports alarms and timers it set or cancelled in its clock app while the PC was out of reach. Core
   *  records each once (by key), so they show on the calendar and Argus knows them. `used` = the keys it took
   *  (already-known keys too, so the phone can forget them). Older cores answer "unknown method". */
  "alarms.report": { params: { items: PhoneAlarmReport[] }; result: { ok: true; used: string[] } };
  /** Cancel a phone alarm or timer Argus knows (CalendarAlarmInfo.id): core asks that phone's clock app and marks it
   *  cancelled. Fails plainly when the phone isn't connected or its app can't. */
  "alarms.cancel": { params: { id: string }; result: { ok: true; text: string } };

  /** Smart lights (AiDot). Status + device list. */
  "lights.status": { params: {}; result: LightsStatus };
  /** Sign in with the AiDot app account. The password is used once to get a session and is not stored. Desktop only. */
  "lights.signIn": { params: { email: string; password: string; country: string }; result: LightsStatus };
  "lights.signOut": { params: {}; result: LightsStatus };
  /** Re-fetch the device list from the AiDot account and rediscover bulbs on the network. */
  "lights.refresh": { params: {}; result: LightsStatus };
  /** Set one light (or all lights in a room when `room` is given). Omitted fields stay as they are. */
  "lights.set": {
    params: { id?: string; room?: string; on?: boolean; brightness?: number; colorTemp?: number; color?: string };
    result: LightsStatus;
  };

  /** ADDITIVE (1.4): lighting presets (built-in looks plus the user's saved ones). */
  "lights.presets": { params: {}; result: LightPreset[] };
  /** ADDITIVE (1.4): apply a preset (by id or name) to every light, or to one room. */
  "lights.applyPreset": { params: { id: string; room?: string }; result: LightsStatus };
  /** ADDITIVE (1.4): save how the lights are now (all, or one room) as a preset; the same name replaces it. */
  "lights.savePreset": { params: { name: string; room?: string }; result: LightPreset[] };
  "lights.deletePreset": { params: { id: string }; result: LightPreset[] };
  /** ADDITIVE (1.4): ignore a light (or stop ignoring it). Ignored lights are left out of everything Argus does. */
  "lights.ignore": { params: { id: string; ignored: boolean }; result: LightsStatus };

  /** Send a message to a T3 Code thread directly (queued as its next turn if it's busy). */
  "t3.send": { params: { threadId: string; message: string }; result: { ok: true } };

  /** Desktop app: the user just came back to the PC (first input after a long idle). Core may run the
   *  morning briefing (Settings.briefing.auto). Result says whether it ran. */
  "presence.active": { params: { idleMs: number }; result: { briefing?: string } };
  /** ADDITIVE: the desktop app (or a satellite PC) reports every ~20 s how long since the last input and
   *  whether a fullscreen game/app or presentation is in front. Decides where and whether a notice goes. */
  /** ADDITIVE (proactive) `app`: the process name of the app in front ("Code.exe"): typing in an editor holds what can
   *  wait, and "when I open Spotify" reminders go off. Never a window title. */
  "presence.state": { params: { idleMs: number; busy?: PcBusy | null; app?: string | null }; result: { ok: true; watchForeground?: boolean } };
  /** ADDITIVE: the phone pushes new notifications (`items`), ones the user dismissed there (`removed` keys) and
   *  whether Do Not Disturb is on. Core drops anything sensitive-looking again and ignores apps not allowed. */
  "notices.phone": { params: { items?: PhoneNoticeIn[]; removed?: string[]; dnd?: boolean }; result: { ok: true; accepted: number } };

  /** ADDITIVE (1.4): the call Argus is on right now (or null). */
  "call.current": { params: {}; result: CallInfo | null };
  /** ADDITIVE (1.4): hang up Argus's call now (from the PC or the phone). */
  "call.end": { params: { callId?: string }; result: { ok: boolean } };
  /** ADDITIVE: a note for Argus while it's on a call ("also ask about Sunday"); it brings it up at the next good moment. */
  "call.note": { params: { text: string; callId?: string }; result: { ok: boolean } };
  /** ADDITIVE: Google Voice on the web (Settings → Calls for me): browser, sign-in and VB-CABLE status. */
  "calls.gv.status": { params: {}; result: GvSetupStatus };
  /** ADDITIVE: open Argus's Google Voice browser window (for the one-time sign-in) and check it. */
  "calls.gv.signin": { params: {}; result: GvSetupStatus };

  // ── ADDITIVE (knowledge): answers from the user's own files (core/src/knowledge). Desktop only. ──
  /** The file index: folders, counts, what it's doing. */
  "files.status": { params: {}; result: FileIndexStatus };
  /** Replace the indexed folders and/or the exclude list. Files no longer covered leave the index. */
  "files.setConfig": { params: { folders?: string[]; exclude?: string[]; includeCode?: boolean }; result: FileIndexStatus };
  /** Scan every folder again now (changes are normally picked up by themselves). */
  "files.rescan": { params: {}; result: FileIndexStatus };
  /** Open an indexed file in its own app (search results link here). Only files inside an indexed folder. */
  "files.open": { params: { path: string }; result: { ok: true } };

  // ── ADDITIVE (learning): spaced-repetition study decks (core/src/learning). ──
  "study.decks": { params: {}; result: StudyDeckInfo[] };
  "study.deleteDeck": { params: { id: string }; result: { ok: true } };
  /** ADDITIVE (memory): projects in memory, grouped by name, with status and the people involved. */
  "memory.projects": { params: {}; result: ProjectView[] };

  /** ADDITIVE (voice agent): read-aloud on this PC's speakers: where it is, and the voice controls. */
  "readaloud.status": { params: {}; result: ReadAloudState };
  "readaloud.control": { params: { action: "pause" | "resume" | "stop" | "next" | "back" | "faster" | "slower" }; result: ReadAloudState };
  /** ADDITIVE (voice agent): live fact-check (Settings.voice.factCheck must be on to start one). */
  "factcheck.status": { params: {}; result: FactCheckState };
  "factcheck.start": { params: { topic?: string; minutes?: number }; result: FactCheckState };
  "factcheck.stop": { params: {}; result: FactCheckState };
  /** Clear the flagged claims left on screen after a session. */
  "factcheck.dismiss": { params: {}; result: FactCheckState };
}

/** ADDITIVE (knowledge): one indexed folder. */
export interface FileIndexFolder {
  path: string;
  exists: boolean;
  files: number;
}

/** ADDITIVE (knowledge): the local index of the user's own files (Settings → My files). */
export interface FileIndexStatus {
  /** "off": no folders picked. "scanning": looking for changes. "indexing": reading files. "waiting": paused
   *  while the user is busy with Argus (indexing runs when idle). "idle": up to date. */
  state: "off" | "scanning" | "indexing" | "waiting" | "idle";
  folders: FileIndexFolder[];
  exclude: string[];
  /** Folders that exist on this PC and make good first picks (Documents, Desktop). */
  suggested: string[];
  files: number;
  chunks: number;
  /** Chunks with a meaning vector; the rest are found by keyword only until the embedding model is available. */
  embedded: number;
  /** Files waiting to be read. */
  queued: number;
  /** Files that couldn't be read (damaged, password-protected, no text). */
  failed: number;
  /** Search falls back to keywords only (the local embedding model is off or unavailable). */
  keywordOnly: boolean;
  lastScanAt?: number;
  /** The file being read now. */
  current?: string;
  /** Size of the index on disk, bytes. */
  bytes: number;
  error?: string;
  /** Code projects (folders with a .git) are read too; online-only OneDrive files left alone; pictures and scans read by OCR. */
  includeCode?: boolean; onlineOnly?: number; ocr?: boolean;
}

/** ADDITIVE (learning): a study deck. */
export interface StudyDeckInfo {
  id: string;
  name: string;
  /** Where its cards came from: "topic", "file: C:\…\notes.md", "chat". */
  source: string;
  cards: number;
  due: number;
  /** Cards answered right at least 3 times in a row (interval ≥ 6 days). */
  learned: number;
  createdAt: number;
  lastStudiedAt?: number;
  /** Soonest next review (epoch ms). */
  nextDue?: number;
}

/** ADDITIVE (memory): a project the user is working on, built from project memories. */
export interface ProjectView {
  name: string;
  status: "active" | "paused" | "blocked" | "done";
  /** People named in its memories who are also people Argus knows about. */
  people: string[];
  memoryIds: string[];
  /** The memories' text, newest first. */
  notes: string[];
  updatedAt: number;
}


/** ADDITIVE (voice agent): read-aloud in progress on this PC's speakers. */
export interface ReadAloudState {
  active: boolean;
  title?: string;
  state?: "reading" | "paused";
  /** 1-based. */
  paragraph?: number;
  paragraphs?: number;
  speed?: number;
}

/** ADDITIVE (voice agent): a claim heard during a fact-check session that doesn't hold up (or couldn't be checked). */
export interface FactClaim {
  id: string;
  /** The claim, in plain words. */
  claim: string;
  /** What the sources say: "false", "misleading" (true in part), "disputed" (sources disagree), "unverified" (nothing found). */
  verdict: "false" | "misleading" | "disputed" | "unverified";
  /** One or two sentences on what the sources say. */
  note: string;
  sources: { title: string; url: string }[];
  heardAt: number;
}

/** ADDITIVE (voice agent): a live fact-check session (the mic is on while `active`). */
export interface FactCheckState {
  active: boolean;
  startedAt?: number;
  /** It stops by itself then (or after 10 minutes without speech). */
  endsAt?: number;
  topic?: string;
  /** Seconds of speech heard so far, claims checked, and checks running. */
  heardSeconds: number;
  checked: number;
  checking: number;
  /** Flagged claims, newest first (kept on screen after the session until dismissed). */
  claims: FactClaim[];
  /** Why it stopped or can't run. */
  error?: string;
}

/** ADDITIVE: what Google Voice calling on the PC still needs. */
export interface GvSetupStatus {
  /** What Google Voice runs in ("Argus" = inside the app since 1.19.2; else "Brave", "Google Chrome"…), null = none. */
  browser: string | null;
  /** ADDITIVE (1.19.2): it runs inside the app, out of sight, not in a browser window. */
  inApp?: boolean;
  /** ADDITIVE: it runs in a browser window and can move into the app, with one sign-in there (calls.gv.signin). */
  canMoveIn?: boolean;
  /** ADDITIVE: the app's sign-in window is open; calls.gv.status again until this is gone. */
  signingIn?: boolean;
  /** ADDITIVE: why the last sign-in inside the app didn't take. */
  signInProblem?: string;
  /** Argus's Google Voice page is open. */
  running: boolean;
  /** Signed in to Google Voice in that window; null = not checked yet. */
  signedIn: boolean | null;
  account?: string;
  checkedAt?: number;
  cable: "ok" | "missing" | "muted" | "listen-on" | "speaker-is-cable";
  /** The first thing still to do, in plain words; absent when ready. */
  problem?: string;
}

/** Optional nested objects (announce, briefing…) are partial too, so a patch can name one key inside them. */
export type DeepPartial<T> = { [K in keyof T]?: NonNullable<T[K]> extends object ? DeepPartial<NonNullable<T[K]>> | Extract<T[K], null> : T[K] };

// ───────────────────────────── Core → Client ─────────────────────────────

export interface WelcomeMsg {
  t: "welcome";
  protocol: number;
  coreVersion: string;
  desktopName: string;
  settings: Settings;
  voiceState: VoiceState;
  /** ADDITIVE (1.14): always-on listening is on (see the `voice.alwaysOn` RPC). */
  alwaysOn?: boolean;
  /** Confirmations still waiting for an answer (replace any locally cached cards with these). */
  pendingConfirms?: ConfirmRequest[];
  /** ADDITIVE (satellite): this PC's role, sent to the local desktop UI only. */
  satellite?: SatelliteStatus;
  /** ADDITIVE (1.12, paired devices only): this PC's addresses now (Tailscale, LAN, hostname), so a phone paired
   *  before an address changed can still reach it. The phone keeps the certificate pin; addresses only add routes. */
  hosts?: string[];
  /** ADDITIVE (1.12, paired devices only): Wake-on-LAN details of this PC's LAN adapters ("Wake <PC>" on the phone). */
  wake?: WakeTarget[];
  /** ADDITIVE (1.18): this core enforces chat.send `locked` (a turn from a locked phone). Absent = an older core. */
  lockedTurns?: boolean;
}
/** One LAN adapter a magic packet can wake. */
export interface WakeTarget { mac: string; address: string; broadcast: string; }
export interface PairedMsg { t: "paired"; token: string; desktopName: string; }

export interface RpcResultMsg {
  t: "rpc.result";
  id: string;
  ok: boolean;
  result?: unknown;
  error?: string;
}

/** Core asks a client to execute one of the tools it advertised in hello.tools. */
export interface ToolInvokeMsg { t: "tool.invoke"; callId: string; name: string; args: Record<string, unknown>; }

/** Broadcast events. All clients receive all events unless noted. */
export type EventMsg =
  | { t: "ev"; ev: "message.created"; data: ChatMessage }                         // user or assistant msg created
  | { t: "ev"; ev: "message.delta"; data: { conversationId: string; messageId: string; delta: string } }
  | { t: "ev"; ev: "message.done"; data: ChatMessage }                            // final text + toolCalls
  | { t: "ev"; ev: "tool.update"; data: { conversationId: string; messageId: string; call: ToolCallView } }
  | { t: "ev"; ev: "confirm.request"; data: ConfirmRequest }
  | { t: "ev"; ev: "confirm.resolved"; data: { confirmId: string; approved: boolean } }
  | { t: "ev"; ev: "conversation.updated"; data: ConversationSummary }
  /** ADDITIVE (1.3): a conversation was deleted (from any device). */
  | { t: "ev"; ev: "conversation.deleted"; data: { id: string } }
  /** `alwaysOn` (ADDITIVE, 1.14): always-on listening is on for this PC's voice (absent from older cores = off). */
  | { t: "ev"; ev: "voice.state"; data: { state: VoiceState; level?: number; alwaysOn?: boolean } }
  | { t: "ev"; ev: "voice.transcript"; data: { text: string; final: boolean } }
  | { t: "ev"; ev: "settings.updated"; data: Settings }
  | { t: "ev"; ev: "setup.status"; data: SetupStatus }
  /** ADDITIVE (1.3.1): the provider list changed (a Claude account hit its limit, was switched to, added or removed). */
  | { t: "ev"; ev: "providers.updated"; data: ProviderInfo[] }
  | { t: "ev"; ev: "devices.updated"; data: PairedDevice[] }
  | { t: "ev"; ev: "stats"; data: SystemStats }                                   // every 2s, desktop only
  /** ADDITIVE (1.8): the local models were loaded, unloaded, held or resumed. */
  | { t: "ev"; ev: "llm.status"; data: LlmLoadStatus }
  | { t: "ev"; ev: "notify"; data: {
      id: string; title: string; body: string; level: "info" | "success" | "warning" | "error";
      /** ADDITIVE (1.3): a timer or reminder that fired (clients may offer Snooze; timers.snooze brings a
       *  one-off back for 12 h after it went off). Routine results carry only conversationId.
       *  1.6: for a repeating reminder it is "<id>~<dueAt>" (that run): Snooze makes a one-off copy and
       *  leaves the series alone. Treat it as opaque. */
      timerId?: string;
      /** ADDITIVE (1.3): conversation to open when the notification is tapped. */
      conversationId?: string;
      /** ADDITIVE (1.3): true during quiet hours: show it without sound or vibration. */
      silent?: boolean;
      /** ADDITIVE (1.7): the runs this notice is about, "<id>~<dueAt>" (one-offs too). Phones keep a backup alarm
       *  per run: they cancel it when this arrives, and drop this notice if their backup already showed the run. */
      runKeys?: string[];
      /** ADDITIVE: a notice Argus gave without being asked ("leave" | "digest" | "delivery"). */
      notice?: string;
      /** ADDITIVE (2026-11-24): buttons ("Done", "Drop", "Do it", "In an hour", "Approve", "Deny"). A press sends
       *  notices.act { id: this notify's id, action: the button's id }; clients that don't show them lose nothing. */
      actions?: { id: string; label: string }[];
      /** ADDITIVE (1.16): this reminder (`timerId`) turns into a phone call to the user in this many minutes unless
       *  it's answered: Snooze, or timers.ack (Done, a tap, a swipe). The body says so too. */
      callInMin?: number;
    } }
  /** Desktop overlay should show itself (wake word fired, reminder due, …). */
  | { t: "ev"; ev: "overlay.show"; data: { reason: "wake" | "ptt" | "notify" | "reply" } }
  /** Only to the client that asked (wantAudio / voice.speak). WAV (PCM16 mono) per sentence, base64. */
  | { t: "ev"; ev: "tts.chunk"; data: { streamId: string; seq: number; final: boolean; sampleRate: number; wavBase64: string; clientTurnId?: string } }
  /** ADDITIVE (satellite): role/link state changed. Local desktop UI only. */
  | { t: "ev"; ev: "satellite.status"; data: SatelliteStatus }
  /** ADDITIVE (1.3): messages deleted from a conversation (chat.retry / chat.edit). */
  | { t: "ev"; ev: "messages.removed"; data: { conversationId: string; messageIds: string[] } }
  /** ADDITIVE (1.3): a message's text changed (chat.edit). */
  | { t: "ev"; ev: "message.updated"; data: ChatMessage }
  /** ADDITIVE (1.3): the full pending timer list after any change (create, fire, cancel, snooze). */
  | { t: "ev"; ev: "timers.updated"; data: TimerInfo[] }
  /** ADDITIVE (1.7): every list after any change (same shape as lists.list). */
  | { t: "ev"; ev: "lists.updated"; data: UserList[] }
  /** ADDITIVE (1.8): Argus's calendar or a linked one changed (refetch calendar.events); `alerts` = calendar.alerts. */
  | { t: "ev"; ev: "calendar.updated"; data: { alerts: CalendarAlert[] } }
  /** ADDITIVE (1.9): the parking spot was saved or cleared (same as parking.get). */
  | { t: "ev"; ev: "parking.updated"; data: ParkingSpot | null }
  /** ADDITIVE (1.9): the errand list after any change (same shape as errands.list). */
  | { t: "ev"; ev: "errands.updated"; data: Errand[] }
  /** ADDITIVE (proactive): the open commitments after any change. */
  | { t: "ev"; ev: "commitments.updated"; data: CommitmentInfo[] }
  /** ADDITIVE (proactive): every goal after any change (same shape as goals.list). */
  | { t: "ev"; ev: "goals.updated"; data: GoalInfo[] }
  /** ADDITIVE (1.10): the watcher list after any change (same shape as watchers.list). */
  | { t: "ev"; ev: "watchers.updated"; data: WatcherInfo[] }
  | { t: "ev"; ev: "automations.updated"; data: AutomationInfo[] }
  | { t: "ev"; ev: "automations.places"; data: TimerInfo[] }
  /** ADDITIVE (money): the ledger changed (refetch money.overview). Desktop app only. */
  | { t: "ev"; ev: "money.updated"; data: { at: number } }
  /** ADDITIVE (1.3): something Argus did was recorded or changed (undo). */
  | { t: "ev"; ev: "activity.added"; data: ActivityItem }
  /** ADDITIVE (1.3): light state changed. */
  | { t: "ev"; ev: "lights.updated"; data: LightsStatus }
  /** ADDITIVE (1.4): the preset list changed (saved or deleted). */
  | { t: "ev"; ev: "lights.presets"; data: LightPreset[] }
  /** ADDITIVE (1.4): an Argus call started, changed state, got a new line, or ended. */
  | { t: "ev"; ev: "call.state"; data: CallInfo }
  /** ADDITIVE (1.5): a chat's queue of waiting messages changed (the full list; empty = nothing waiting). */
  | { t: "ev"; ev: "chat.queue"; data: { conversationId: string; items: QueuedMessage[] } }
  /** ADDITIVE (1.9): agent wall changes, only to the local desktop clients watching it (agentwall.watch). */
  | { t: "ev"; ev: "agentwall.update"; data: AgentWallUpdate }
  /** ADDITIVE (1.9): open or close the agent wall window (asked by voice or chat). Local desktop clients only. */
  | { t: "ev"; ev: "agentwall.window"; data: { open: boolean } }
  /** ADDITIVE (1.14): a computer_task started, changed phase, or ended (active: false). The local desktop app, and
   *  since 1.15 paired phones (`seesComputerUse`: an ongoing notification with Stop). */
  | { t: "ev"; ev: "computer.state"; data: ComputerUseState }
  /** ADDITIVE (1.19): one thing for the desktop to do to its built-in browser; only the relaying client (the overlay)
   *  carries it out and answers with browser.done. Local desktop clients only. */
  | { t: "ev"; ev: "browser.do"; data: { reqId: string } & AppBrowserOp }
  /** ADDITIVE (1.19): Argus started or stopped working in the built-in browser, or the owner took it over. Local
   *  desktop clients only. */
  | { t: "ev"; ev: "browser.agent"; data: AppBrowserAgent }
  /** ADDITIVE (1.19): a browser job started, took a step or ended (null). Local desktop and paired phones. */
  | { t: "ev"; ev: "browser.job"; data: BrowserJobState | null }
  /** ADDITIVE (knowledge): the file index's status changed (desktop only, at most about once a second). */
  | { t: "ev"; ev: "files.status"; data: FileIndexStatus }
  /** ADDITIVE (learning): study decks changed (a deck made, cards reviewed, a deck deleted). */
  | { t: "ev"; ev: "study.decks"; data: StudyDeckInfo[] }
  /** ADDITIVE (voice agent): read-aloud started, moved to another paragraph, paused or ended. */
  | { t: "ev"; ev: "readaloud.state"; data: ReadAloudState }
  /** ADDITIVE (voice agent): a fact-check session started, flagged a claim, or stopped. */
  | { t: "ev"; ev: "factcheck.state"; data: FactCheckState };

export interface ConfirmRequest {
  confirmId: string;
  conversationId: string;
  toolName: string;
  title: string;         // "Run PowerShell command?"
  detail: string;        // the command / message body / etc.
  risk: Risk;
  expiresAt: number;     // auto-deny after this (default 2 min)
  /** "desktop" = only the PC app (or a spoken answer at the PC) may APPROVE; phones may still deny. */
  approveOn?: "any" | "desktop";
  /** ADDITIVE (satellite): a paired device that may ALSO approve a "desktop"-scoped request — the PC whose
   *  own tool this is (e.g. the laptop for laptop_run_powershell). */
  approveDevice?: string;
}

export type CoreMsg = WelcomeMsg | PairedMsg | RpcResultMsg | ToolInvokeMsg | EventMsg;

// ───────────────────────────── AUDIO SOCKETS (desktop only, 127.0.0.1:7717) ─────────────────────────────
//
// ws://127.0.0.1:7717/audio/in?token=…   Tauri → core. Binary frames: raw PCM s16le mono 16000 Hz,
//                                         ~20–40 ms per frame. Text frames: {"t":"mic","device":"…"} info.
// ws://127.0.0.1:7717/audio/out?token=…  core → Tauri. Text frame {"t":"begin","id","sampleRate"} then binary
//                                         PCM s16le mono frames, then {"t":"end","id"}. Tauri plays them
//                                         gaplessly. Text frame {"t":"stop"} = flush & stop immediately (barge-in).
//                                         {"t":"duck","id","on":true|false} temporarily lowers queued playback until restored or played.
//                                         Tauri → core text {"t":"played","id"} when playback of id finished.
//                                         core → Tauri text {"t":"overlay","reason":"wake"|"ptt"|"notify"|"reply"}
//                                         = show the overlay window (works even when webviews are hidden).
//                                         core → Tauri text {"t":"toast","title","body"} = native Windows notification.
// /audio/in extra text frames (Tauri → core): {"t":"ptt","down":true|false} push-to-talk hotkey state;
//                                         {"t":"mic","device":"…"} info; {"t":"cancel"} (Esc in overlay).
// ADDITIVE (1.4) ws://127.0.0.1:7717/audio/call?token=…  call audio bridge (Argus calls). Idle until core sends
//                                         {"t":"start","callId","loopback":"<render device name>","uplink":"<render device name>"}:
//                                         Tauri captures `loopback` (what Phone Link plays: the other person) and sends
//                                         binary PCM s16le mono 16000 Hz; core sends {"t":"begin","sampleRate"} then
//                                         binary PCM for `uplink` (VB-CABLE "CABLE Input", which Phone Link uses as its
//                                         mic). {"t":"flush"} = drop queued speech now (barge-in). {"t":"stop"} = close.
//                                         ADDITIVE: "loopback" may be left out (Google Voice in the browser): uplink only,
//                                         Tauri sends no far-end frames.
//                                         Tauri → core: {"t":"started"} | {"t":"error","message"} | {"t":"drained"}
//                                         (uplink queue played out) | {"t":"stopped"}.
//
// CORE PROCESS CONTRACT: `node core.mjs [--data-dir <dir>] [--parent-pid <pid>] [--dev]`
//   • default data dir %APPDATA%\Argus; exits when --parent-pid dies.
//   • prints exactly one line `JARVIS_CORE_READY <localPort>` on stdout once listening.
//   • packaged layout (produced by `npm --prefix core run bundle`):
//       desktop/src-tauri/resources/core/{node.exe, core.mjs, node_modules/<native deps>, assets/…}
//
// HTTP (127.0.0.1:7717): GET /health → {"ok":true,"version"}.
// Local token: %APPDATA%\Argus\local-token (created by core at first start; Tauri reads it).
