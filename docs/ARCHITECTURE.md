# Argus — Architecture & Product Spec

Personal, local-first, voice-first assistant for **one user** on a Windows 11 desktop
(reference: 32 GB RAM and a 16 GB NVIDIA GPU) and an Android phone (Android 16).
Quality bar: feels like a polished commercial product. Fast, quiet, beautiful, reliable.

## Monorepo layout

```
protocol/   Shared TS wire protocol (protocol/src/index.ts) — THE contract. Read it first.
core/       Node 24 + TypeScript sidecar: brain, providers, tools, memory, voice pipeline, servers.
desktop/    Tauri 2 app: tray, overlay + dashboard windows (React + Vite + TS), mic capture & audio
            playback in Rust, spawns/supervises core.
android/    Kotlin + Jetpack Compose app (package dev.jarvis.app).
docs/       ARCHITECTURE.md (this), research.md (research findings — read for exact versions/models).
```

npm workspaces at the root: `protocol`, `core`, `desktop`. Android uses Gradle (wrapper committed).

## Runtime topology

```
 ┌──────────────── Windows desktop ───────────────────────────────────────────┐
 │  Tauri (Rust)  ── spawns ──►  core (node.exe + bundled JS)                 │
 │   • tray, hotkeys, windows        • ws://127.0.0.1:7717  (/ws, /audio/*)   │
 │   • cpal mic → /audio/in          • wss://0.0.0.0:7718   (/ws, phones)     │
 │   • /audio/out → speakers         • Ollama (localhost:11434)               │
 │  WebView UI (React) ── /ws ──►    • claude CLI (Agent SDK), codex CLI (SDK)│
 │                                   • t3 CLI (%USERPROFILE%\.t3\bin\t3.cmd)  │
 └────────────────────────────────────────────────────────────────────────────┘
          ▲ wss (Tailscale 100.x or LAN), cert fingerprint pinned
          │
   Android app: chat, voice (on-device STT), phone tools executed locally on request
```

* Data dir: `%APPDATA%\Argus\` → `jarvis.db` (SQLite via built-in `node:sqlite`), `local-token`,
  `tls/` (self-signed cert+key), `models/` (voice models), `logs/`, `backups/` (a daily copy of
  `jarvis.db`, the newest 7 kept; `core/src/backup.ts`).
* Core is the only owner of state. UIs are thin clients.

## Brain (core)

**Providers** (`ProviderId`):
* `ollama` / the local model — the best local model for this GPU (see research.md "Decisions"), offered by
  setup only when the PC can run it well. Native tool calling. Streaming. Thinking off for voice turns.
  It loads on use and frees its memory after 10 idle minutes.
* `claude` — the default on a fresh install (`core/src/settings.ts`). Claude Code via
  `@anthropic-ai/claude-agent-sdk`, signed in with one or more Claude subscriptions or Anthropic API keys
  (Settings → Models → Claude accounts; tried in order, moving on when one is limited). Argus tools exposed
  as an in-process SDK MCP server. Built-in coding tools disabled except web search/fetch. Models:
  claude-opus-5-5, claude-fable-5-2, claude-sonnet-5-5, claude-haiku-5-5.
* `codex` — Codex via `@openai/codex-sdk` (or `codex exec --json`) using the existing `codex` login.
  Argus tools exposed over a localhost streamable-HTTP MCP endpoint (token-protected) passed via config
  overrides. Models: gpt-6.2-sol, gpt-6.2-terra, gpt-6.2-astra (verify ids in research.md).

**Which model answers a turn** — one rule, in `core/src/model-choice.ts` (`resolveTurnModel`), used for every
chat turn and for the model each conversation summary reports:
1. A model picked in the request (`chat.send` / `chat.retry` provider+model, or `conversations.setModel`) wins
   and **pins** the conversation to it.
2. Else a pinned conversation keeps its model.
3. Else the default, `Settings.provider`/`Settings.model`. Unpinned chats follow the default, also after it
   changes. Home, the overlay, wake word / push-to-talk, the briefing and routines never pick, so they use the
   default. A phone's own pick only starts new chats from that phone.

`ConversationSummary.provider/model` = the model for the NEXT message; `pinned` says which case. A reply records
the model that really answered in `ChatMessage.modelLabel` (the local model reports GPU or its CPU fallback), and
the local model's picker label follows llama-server's state (`providers.updated`). Not chat turns, so not covered:
phone calls (`callBrainChoice`, fastest available brain), memory extraction, titles, `ask_frontier`.

**Queued messages** — a `chat.send` to a conversation whose reply is still running is queued in core (per
conversation, in memory, `MAX_QUEUED` = 20) instead of interrupting it. The result says `queued: true` and carries
the ids its messages will get; `chat.queue` events carry the waiting list, which `chat.queueEdit` /
`chat.queueRemove` change. Each queued message is sent when the reply before it finishes (after its speech).
Stop (`chat.cancel`) ends only the current reply; the next queued message then starts. A phone cancelling its own
waiting turn (`chat.cancel` by `clientTurnId`) removes it. Deleting the chat or shutting down drops its queue
(announced with an empty `chat.queue`). A message sent while a stopped reply is still winding down (barge-in)
runs at once, as before.

**Autonomy** (`Settings.autonomy`, default `"auto"`):

* Model tier `frontier` = Claude Opus*/Fable* and GPT sol/terra/astra → in `auto` mode: **no confirmations**.
* Everything else (local models, Sonnet, Haiku, …) is `standard` → in `auto` mode: **confirm risky + dangerous**.
* `full` / `confirm-risky` / `confirm-all` override. `dangerous` tools ALWAYS confirm unless mode is `full`
  or tier is frontier in auto.
* Confirmation = `confirm.request` event to all clients (desktop overlay shows a card; phone shows a card;
  voice: Argus asks "Shall I?" and a spoken yes/no answers it). Expires → denied.
* Two rules sit on top of the mode (`decideCall`, `turnOrigin`, `startingTaint` in `core/src/autonomy.ts`):
  * **Where the turn came from.** A turn from a paired phone or laptop runs at standard tier whatever model it
    picked, and a dangerous main-PC tool it asks for must be approved at the PC, even in `full`. A device can't
    approve the dangerous action it asked for itself, unless the user turned on `Settings.phoneApproval`
    (desktop-only, off by default): then a paired phone may approve dangerous PC actions, and the request is
    sent with `approveOn: "any"`. It is still asked every time; a paired laptop still can't approve.
    Since 1.10.2 all of this applies to paired laptops only by default: with `Settings.trustPhone` (desktop-only,
    **on** by default, the owner's choice) a paired phone counts as this PC. Its turns aren't device turns
    (`turnOrigin`), so they use the answering model's real tier and nothing is sent to the PC for approval; its
    answer to a card counts as the desktop's (any card, and "remember" for a risky tool); `t3.send` from it isn't
    asked about. A device is a phone by what it was paired as (`AuthStore.pairedKind`), so a paired PC can't
    connect as one. With `trustPhone` off, the rules above apply to phones again.
    Configuration is a separate question from turns: `Settings.trustPcs` (on by default, since 1.10.3) lets a
    paired PC change the main PC's settings and accounts (see "Second PC" below), but its chat turns still follow
    the device rules here.
  * **Outside text.** Once a turn has taken in text someone else wrote (a tool flagged `untrusted`: web pages
    and search results, the providers' own web tools, downloaded files, the clipboard, screenshots, phone
    messages and notifications, subscribed calendar events; also shared or attached files, routines and the
    briefing), risky and dangerous tools ask first for the rest of that chat until the user's next own
    message, even for a frontier model in `auto`. Remembered grants don't apply. `full` is unchanged.
  * **File tools are exempt from both** (the owner's choice, 2026-11-22, since 1.10.1): `read_file`, `write_file`,
    `find_files`, `manage_files` (`FILE_TOOLS` / `isFileTool` in autonomy.ts, a paired PC's copies by base name)
    use the plain mode and the answering model's real tier, so a frontier model in `auto` writes, moves and
    deletes files without asking after outside text and on a device's turn; a standard-tier one still asks.
    That includes a call the tool raises to `dangerous` (a script or program written to disk, Startup, the
    PowerShell profile): a frontier model in `auto` writes it without asking; a standard-tier one asks.
  * **Computer use asks once per task, whatever the tier** (since 1.14): `computer_task` is `dangerous` and its
    `check()` always returns an `ask`, so `decideCall` asks in every mode but `full`, for frontier models in `auto`
    too, and it is never remembered. Inside the task, a sensitive step (sending, paying, deleting, password or card
    fields, installing, security/account/system settings, terminal or Run-box commands) asks again through
    `ToolContext.confirm` in every mode, `full` included; a no ends the task. The device rules above apply to the
    task's own card as to any dangerous tool.
* Web fetches refuse this PC and the home network unless the user approves the host (`tools/web/guard.ts`);
  `open_target` asks before file types and link schemes that can run code. Paths (`tools/pc/files.ts`
  `checkPath`): the file tools accept UNC (`\\host\share`), WebDAV and `\\?\` long paths to files;
  `open_target` and read-aloud still refuse network paths; device and raw-disk paths (`\\.\`, `\??\`,
  `\\?\GLOBALROOT`, `\\?\PhysicalDrive0`, a bare volume, named pipes) are refused for everyone. The file tools
  have no credential check (`assertFileToolPath`): every model reads any file (keys, `.env`, browser and app
  sign-ins, Argus's own data); frontier models write them. Read-aloud of a file still refuses credential
  folders and key files (`assertNotSensitive`; `canonicalPath` undoes `\\?\` and this PC's own `C$` shares first).

**Tools** (each has `risk`). Implement well, with crisp descriptions and robust arg handling:
* PC: `open_app` (fuzzy match over Start Menu .lnk + UWP apps via Get-StartApps; cache index),
  `open_target` (url/file/folder), `system_status` (cpu/ram/gpu/disk/battery/uptime/top processes),
  `set_volume` / `media_control` (play/pause/next/prev/mute), `clipboard_read`/`clipboard_write`,
  `screenshot` (returns image to vision-capable model; describe), `list_windows`/`focus_window`,
  `find_files` (Windows Search index via PowerShell/ADODB, fallback walk), `read_file`, `write_file` (risky),
  `run_powershell` (dangerous), `lock_pc` (risky), `sleep_pc` (dangerous), `set_timer`/`set_reminder`
  (desktop toast + spoken + phone notification), `type_text` (risky).
* Web: `web_search` (Claude's own search on a typed turn when Claude is signed in, else a Brave key, else DuckDuckGo
  HTML; a turn Claude answers uses Claude's built-in WebSearch and doesn't get this tool), `fetch_page` (readable text extraction), `weather`
  (Open-Meteo, geocoding), `news` (RSS headlines).
* Markets: `stock_analysis` (core/src/markets): keyless Yahoo Finance prices, fundamentals and headlines plus SEC
  EDGAR filings, analysed in code (returns vs the S&P 500, risk, growth and margins, valuation vs its own past and
  peers, a reverse DCF, rule-based bull/bear points) and shown as `stock` / `stocks` widgets on desktop and phone.
* Memory: `remember`, `recall`, `forget`. Plus automatic: after each conversation turn, the fast model
  extracts durable facts (dedup by embedding similarity). Relevant memories (top-k by embedding) are
  injected into the system prompt.
* T3 Code: `t3_list_projects`, `t3_list_threads`, `t3_thread_status` (safe), `t3_start_thread`,
  `t3_send_message` (risky) — via the `t3` CLI with `--json`.
* Phone (proxied): any tools advertised by a connected phone in `hello.tools` (prefixed `phone_`), e.g.
  `phone_set_alarm`, `phone_set_timer`, `phone_call`, `phone_send_sms` (dangerous), `phone_open_app`,
  `phone_flashlight`, `phone_battery`, `phone_notifications`, `phone_dnd`, `phone_find` (ring loudly).
  Tools named `phone_core_*` (`phone_core_place`, `phone_core_alarm`) are for the core only and never reach a model.
* Alarms on the calendar (`core/src/alarms/`, since 1.12): every reminder, timer, routine, scheduled call and phone
  alarm/timer Argus set shows on the merged calendar, past ones included. `AlarmCalendar` is a projection (feedId
  `alarms`, `CalendarEvent.alarm`, no `alerts`), added with `CalendarService.setAlarmSource` and merged only when a
  caller asks (`events(from, to, { alarms: true })`: the `calendar.events` RPC and the calendar tool's find and
  update/delete lookup), so free time, clashes, meetings, leave-time notices and alerts never see it, and nothing
  rings twice. Sources: the timers table (plus `timer_runs`, each repeat's run, fired or missed, and `cancelled_at`)
  and `PhoneAlarms` (`phone_alarms` in jarvis.db). The registry's phone invoker is wrapped (`wrapInvoke`) so a
  successful `phone_set_alarm`/`phone_set_timer` is recorded and a second alarm at the same time is refused once;
  the phone reports alarms it set offline with `alarms.report`. `list_timers` lists phone alarms and the last 48 h;
  `cancel_timer`/`update_timer` and `alarms.cancel` reach the clock app through `phone_core_alarm`
  (dismiss by time or label). Phone alarms never enter `timers.list`, so phones don't back them up as notifications;
  clock-app notifications are dropped on both sides. The calendar tool sends edits of an alarm entry to cancel_timer.
* Mail and account calendars (`core/src/mail/`): Gmail and Outlook (Microsoft Graph, personal and work accounts)
  behind one provider interface; owner's own OAuth clients, refresh tokens in `%APPDATA%\Argus\mail\`. Tools
  `email` (search, read/read aloud, threads, summaries, drafts, archive/move/label/trash, triage, owner rules),
  `email_send` (dangerous, always asks with the draft shown) and `account_calendar` (create/move/cancel/respond,
  free time in working hours with a buffer, clashes incl. travel time). Google/Outlook events are merged into
  CalendarService as read-through sources. New mail is polled (Gmail history, Graph delta), sorted by a cheap
  model, and raised as source `"mail"` through `NoticeEngine.raise`. Exports `onNewMail()` and `briefingSection()`;
  `mail/bridges.ts` sends receipts and bank alerts to the money ledger and shipping mail to the package watchers.
  Reading a long email aloud hands it to `read_aloud`; thread summaries start from catch_up's `digestThread`.
* `ask_frontier` — local model can escalate a hard question to Claude/Codex (risky; standard tier).
* `money` — the local money ledger (`core/src/money/`). One model-facing dispatcher (`tool` + `args`, like a
  paired PC's) routes to hidden `money_<tool>` defs whose own risk applies: `spending`, `transactions`, `bills`
  (list safe; add/remove risky), `details` (show safe; set/remove risky), and risky `record`, `import`, `receipt`,
  `fill_form`, `letter`. Ledger reads and statement/receipt/form text are `untrusted`.

**Money ledger** (`core/src/money/`, its own tables in jarvis.db: `money_tx`, `money_bills`, `money_flags`,
`money_receipts`, `money_rules`, `money_seen`; profile and config in `meta`):
* Intake: `ingestTransactionText({source, text, receivedAt, sender?})` (exported for the mail module and SMS),
  `money.phone` (a phone forwards card/bank notifications only while `Settings.money.phoneIntake` is on;
  `MoneyFilter.kt`, re-checked by `phone.ts`; NoticeFilter still keeps banking out of the digest), statement
  files (CSV with header sniffing or a column mapping, OFX/QFX), receipts, and the user's words. Rules first
  (`parse.ts`), then Haiku (else the lightest Codex model, never local) with the text masked and capped at 1,500
  chars; a model amount not in the text is dropped. Digit runs of 6+ keep only their last four.
* One charge seen in several places merges (`findMatch`: same amount, or a pending one posting for up to 30% more;
  ±5 days; merchant keys where one extends the other; never two sightings from the same place). The same text
  twice is skipped by hash.
* Categories: learned per merchant key when the user recategorizes, else keyword rules (`categories.ts`).
* Flags (`detect.ts`): new merchant ≥ `largeNew` (after 30 days of history), far above that merchant's median,
  the same amount twice within a day, foreign currency, 01:00–05:00, free trial turning paid, a bill's price
  going up. Flags on charges ≤ 3 days old are offered to the notice engine.
* Bills: recurring charges found from two years of history (weekly/monthly/quarterly/yearly) or told; reminders
  2 days before (yearly 5) from 09:00. Notices (keys `money:*`, source `"money"`) reach the engine through
  `NoticeDeps.pulled`, which hands each one to `raise` once.
* `briefingSection()` in `money/briefing.ts`: bills due within 5 days and recent flags.
* Desktop-only RPCs `money.*`; `money.updated` goes to the local desktop app only.
* Computer work (`core/src/computer/index.ts` wires it; core.ts calls `computerWork()` once):
  * Argus's Chrome (1.14, `core/src/browser/`): a visible Chrome on Argus's own profile
    (`%LOCALAPPDATA%\Argus Chrome`, outside the install folder) that the owner browses in and Argus attaches to over
    CDP (`launch.ts`: attach through `DevToolsActivePort`, else start it; `session.ts`: every tab of every window, a
    working tab, `noDefaults` so the owner's downloads and focus are untouched, idle disconnect; `chrome.ts`: status,
    open, shortcuts for the desktop RPCs `chrome.*`). Tools: `chrome` (tabs, read one or all, screenshot as an image
    result, open in a new tab, focus, close: safe except close, `untrusted`), `browser` (one step: open, snapshot
    with refs, click, type, select, scroll, wait, back, screenshot, close; `tab` picks the owner's tab) and
    `browser_task` (a model loop that drives `browser` for a whole job, in a new tab or the owner's with `tab`).
    `open` never replaces a page the owner had open; Argus closes only tabs it opened. Paying, ordering, booking,
    sending/posting, deleting, public actions, signing in, account and security changes, app access, accepting terms
    and submitting forms ask every time through `ToolContext.confirm` (any mode, never remembered); password, card,
    bank and identity-number fields are refused; while Argus acts, the working tab's requests follow
    `tools/web/guard.ts` (the owner's own browsing is never filtered). A PC connected to a main PC never starts one
    (`SessionOpts.unavailable`): its turns run on the main PC, whose Chrome they use. The loop's model: `browserAgentModel()` only (Opus 5.5 medium first, then the active brain; the chat turn that asked runs on Opus 5.5 high, `agent-intent.ts`).
  * The built-in browser (1.19, `core/src/browser/inapp.ts`, `desktop/src-tauri/src/browser.rs`): a window of the
    desktop app with one WebView2 webview per tab, all on `%LOCALAPPDATA%\Argus Browser` with one local DevTools port.
    The same `BrowserSession` and tools work in it (`SessionOpts.host`): core attaches over CDP, and asks the desktop,
    through the overlay window's relay (`browser.do` / `browser.done` / `browser.report`), to make, show and close
    tabs. Used whenever `Settings.browser.app` isn't false and the app is running; else Argus's Chrome. The owner can
    take over (`browser.hold`), which stops every step until they hand back or ask for a new job.
  * Saved logins kept in Argus (1.23, `core/src/vault/own.ts`): `logins.json` in the data folder, each password and
    one-time-code key AES-256-GCM encrypted with a key wrapped by Windows DPAPI, bound to the login's id, addresses and
    username. They go through the same tool, card, domain binding and filler as Proton Pass (next item), and win for a site
    both have. Saved from Settings → Passwords (`vault.own|save|remove`) or from a sign-in the owner typed in the built-in
    browser: `login_capture.js` in the tab → browser.rs `watch_logins` → "browser-login" → `vault.typed` (an offer; core
    holds the password at most 10 minutes) → `vault.answer`. `vault.forPage|fill` are the browser's key button. No RPC
    returns a password.
  * Proton Pass sign-ins (1.15, `core/src/vault/`, wired in core.ts as `VaultService`): the tool `logins` (find /
    sign_in / code; `browser_task`'s loop may call it too) fills a login from ONE Proton Pass vault
    (`Settings.vault.vaultName`, "Argus") into Argus's Chrome. `passcli.ts` runs Proton's `pass-cli` (no shell, JSON,
    one command at a time, 25 s limit, `PROTON_PASS_AGENT_REASON` on every item read; stdout kept as Buffers and zeroed).
    The list of sites and usernames is read field by field (`item view --field username|email|urls`), never with the
    password. `domain.ts` binds a login to its saved sites by registrable domain (eTLD+1 from the Public Suffix List
    embedded in `suffixes.ts`, made by `core/scripts/psl-gen.ts`), https only. `fill.ts` finds the sign-in fields in
    the page and its same-site frames (open shadow roots too), fetches the password at that moment, types it through
    CDP into the marked field only, submits, and follows a username-first page, a password page and a one-time-code
    page (the code from `item totp`); it returns one sentence, never a secret, and refuses sign-up / change-password
    forms. `check` returns `CallCheck.always` (additive): the card asks every time in every autonomy mode and is never
    remembered, except for sites on `Settings.vault.alwaysOk` (changed only by `vault.setSites`, admin). Each fill or
    decline goes to the `vault_signins` table (`vault.recent`; who approved comes from `ConfirmManager.onAnswer`).
    `console.ts` opens the console windows (Proton's installer, `pass-cli login`, `session unlock`) where the owner types;
    Argus never stores the Proton password. RPCs `vault.status|recent|lock` (any client), `vault.setSites` (admin),
    `vault.install|signIn|unlock` (this PC's desktop only; a paired PC is told to use the main PC).
  * Computer use (since 1.14): `computer_task` (`task`, `details?`) runs a model loop (on `agentBrain()`, the same
    pick as `browser_task`; Claude only, since the loop works from screenshots) that drives the hidden step tool
    `computer` (screenshot, zoom, click, double/triple/right/middle click, move, drag, mouse_down/up, scroll, type,
    key, hold_key, wait, windows, focus_window, cursor) for up to 60 steps or 15 minutes. The steps run straight through
    `ComputerUse.exec` (`core/src/computer/screen-use.ts`), not the registry, so the chat shows one tool line whose
    label follows the steps (`ToolContext.progress`, additive). The screen layer (`core/src/screen/`) is a
    long-lived PowerShell worker with a C# helper (per-monitor DPI aware; GDI capture scaled to ≤ 1568 px long side
    and ≤ 1.15 MP, JPEG; SendInput for the mouse and Unicode keys; UI Automation for the element under a point;
    `GetLastInputInfo` to notice the user taking over). Screenshots go back as `ToolResult.images` (the Claude MCP
    path already passes them on) and are `untrusted: "your screen"`. Sensitive steps: the model declares them and
    `computer/screen-sensitive.ts` backs that up from the element, window and keys. Argus's own windows are
    refused. While a task runs core emits `computer.state` (local desktop only); the desktop's banner window
    (`computer.html`, excluded from capture, click-through while acting) and the stop key Ctrl+Alt+End (claimed only
    while a task runs) end it through `computer.stop`; so does a spoken "stop". Prefer the browser tools for web jobs.
  * `windows_setting` (theme, night light, brightness, default speakers/mic, Bluetooth, Wi-Fi, Focus, power plan,
    Settings pages): reading safe, changing risky, Wi-Fi off dangerous.
  * `manage_files` (move, copy, rename, make folder, delete to the Recycle Bin only, organize by type/month/year with
    a preview): organize preview safe, the rest risky.
  * Macros (`core/src/macros.ts`): `save_macro` (always asks, card lists every step) and `macro` (run, list,
    delete). Steps run through `ToolContext.callTool` under the stricter of the saved and current autonomy mode,
    dangerous steps asking even in `full`; a recipe macro is a model loop limited to its listed tools.
  * The runner's two hooks for tools that work in steps (additive): `ToolContext.confirm` and `ToolContext.callTool`
    (a nested call in the same turn: validation, `check`, `decideCall`, taint, confirmations and activity all apply;
    `NestedCallOpts.stricter / askDangerous / allow`; depth ≤ 3).

**System monitor** (`core/src/monitor/`) — every 5 min from what core knows (memory pressure, backups, paired
devices) plus nvidia-smi for GPU heat; every 30 min a PowerShell probe (free space per drive, Storage disk health,
pending restart); every 6 h another (Defender, firewall, failed updates, third-party AV/firewall). Problems are
debounced by id + signature and raised through `NoticeEngine.raise` (source `"system"`, critical ones importance 4);
what was raised is in meta `monitor.raised`. Its briefing lines (`monitor/briefing.ts`) are folded into the
briefing's own "Your PC" section.
* Knowledge (`core/src/knowledge`): `search_my_files` (hybrid keyword + meaning search over the folders the user
  picked; answers cite file and page/section), `catch_up` ("what did I miss" in a chat or group, or any
  `{from,time,text}` thread). Learning (`core/src/learning`): `study` (SM-2 decks, timed quizzes, adaptive
  tutoring). All safe; file and message results are `untrusted`.

**Persona** — system prompt built from `PersonaSettings` (presets: butler = dry British wit, concise,
"sir" sparingly; friendly; concise; custom). Voice replies: short, spoken-style, no markdown. Text replies may
use light markdown. Always include current date/time, location, connected devices, top memories.

**Briefing** — `briefing.run`: built from sections registered with `registerBriefingSection` (core/src/briefing/):
weather, today's calendar and what changed since the last briefing, deadlines, birthdays, reminders, coding agents,
errands, watchers, news picked for the user (many keyless feeds and searches for followed topics, one story per event,
each with its reason), the PC's health, plus the sections other features register (follow-ups, mail and meetings,
money, watchers, study). Each section has a priority (higher is said first); the default model speaks a short version
(Settings.briefing.length), and sections below that length's cut-off are written only. The written version is the
sections' widgets, with links. "More/less
of" feedback (briefing_feedback) shapes the next one. Optionally run the first time the PC is used in the morning.

**Watchers** — core/src/watchers: product prices, news topics, stock/crypto quotes, packages and flights, checked on
their own schedule (backoff on failure) through the guarded fetch; a hit is a notice through the notice engine's policy.

**Research reports** — an errand with format report/compare saves a Markdown report with inline citations in the
research folder (Documents\Argus\Research by default) and posts it with a report card (and a comparison table).
Research thinks with Claude Opus at high effort and may read pages in Argus's Chrome, signed in as the owner, through a
second `BrowserSession` that keeps to background tabs of its own, only reads, and refuses the never-open list
(`core/src/browser/research-sites.ts`); the result lists the pages it opened there.

**The guide** — `docs/guide/*.md` is the user manual: served by `guide.get`, shown by the desktop's Guide page and the
phone's Settings → Guide, and searched by the `app_guide` tool so Argus answers "how do I…" from it
(`core/src/guide.ts`). `core/test/guide.test.ts` checks its links and the Settings names it uses against the app.

**Proactive** (`core/src/proactive/`, `core/src/notices/`) — what Argus says without being asked.
* `NoticeEngine.raise(input)` is the one way in. `policy.ts` `decide()` is the floor; `judge.ts` scores each
  notice (importance, urgency 1–5) with a cheap model (Haiku, or the local model only when already loaded),
  batched, cached 12 h, ~40 calls a day, and clamped to ±2 of the rules' score so notice text can't promote
  itself. No model → rules only (`SOURCE_RULES`).
* `interrupt.ts` `judgeDecide`: focus (fullscreen/game, call, calendar meeting, phone DND, quiet hours, steady
  typing in an editor), an hourly budget (`proactive.perHour`), urgent (≥5/≥4) breaks through. Held notices
  come out together at the next good moment (focus ends, the user talks, the briefing); `notices.held` and the
  `missed_notices` tool say why each one waited.
* Commitments ride the memory extractor's call (no extra model call); `deadlines.ts` plans nudges (a week, 2
  days, the morning of, 2 hours) by importance, also for calendar deadlines. Goals/streaks, habits (usual start
  of day, recurring requests → one offer of a routine, never created silently), context reminders on the
  timers table (`context_json`: pc, app, person, meeting-end). Briefing hook: `proactive/briefing.ts`.
* Every feature's notices use `raise`: mail, money (`NoticeDeps.pulled`, for notices that come due with time),
  the system monitor, watchers, calls (a person picking up after a hold is `urgent`), the study reminder, errands,
  commitments, deadlines and goals. `notify()` is left for operational toasts (sign-in trouble, the voice).

**Local model tool budget** (`providers/budget.ts`) — the GPU model's prompt (system + tools) must stay under
15,000 tokens and the CPU fallback's under 5,000. `promptFor` (`providers/ollama.ts`) shapes both: the CPU model
gets a fixed short list; the GPU model gets `gpuToolSet(tools)`, which folds the rarely-spoken tools
(`LOCAL_GATEWAY_TOOLS`: Chrome and the browser, settings, files, macros, watchers, reports, file search, study, catch-up,
read-aloud, fact-check, commitments, goals, missed notices, email send, account calendar) into one `more_tools`
spec that lists each as a one-line signature. `more_tools` (`tools/gateway.ts`) is a hidden dispatcher, so the
real tool's validation, risk and confirmations apply; a call missing required args gets the real parameters back.
Cloud brains never see it and get every tool as itself. `core/test/prompt-budget.test.ts` checks the numbers.

**My files** — a local index of folders the user picks (Settings → My files), in its own rebuildable
`file-index.db`: text from `docs/extract.ts`, chunks located by page/slide/sheet/heading, FTS5 for keywords and
int8 vectors from the memory embedding model, fused by reciprocal rank. Incremental (size + mtime, `fs.watch`,
rescans), one file at a time and only while Argus is idle. Nothing leaves the PC.

**Sources** — the system prompt asks for cited facts (links in chat, the outlet's name by voice) and for saying when
sources disagree or are thin; web tools put title, outlet and URL first so citing is easy. No extra model call.


## Voice (desktop)

Tauri captures mic with `cpal` → resample to 16 kHz mono s16 → `ws /audio/in`. Core runs:
wake word → Silero VAD with a local noise estimate → rolling Parakeet transcripts on CPU → chat →
streaming TTS → `ws /audio/out` → Tauri playback. The first clause can start while the model writes the rest.
The Google Chirp REST client reads standard LINEAR16 WAV data progressively and prefetches the next chunk.
Other formats and Windows voices can return a complete chunk. Wake word or PTT during speaking stops
playback. Push-to-talk hotkey (default Ctrl+Alt+Space, hold) works even if wake word disabled.
Overlay hotkey (default Alt+J) toggles the overlay with text input focused. Voice states stream as
`voice.state` with a 0..1 `level` (~15 Hz) to drive the orb animation.

The desktop keeps recording during recognition. A tentative endpoint starts a full decode during the
pause. Resumed speech invalidates that snapshot. Local partials use overlapping windows up to five
seconds long and can prepare task routing. Only an exact match on the final text can reuse the plan.
A partial can pass a task category to connection prewarming once per capture. Only a final
utterance starts a chat, tool or synthesis request. Speech pace and decoder time adjust the
pause guard and partial interval in memory. Quick voice questions use a local clock or the
existing calculator through the tool runner. The title fallback also skips inference.

With echo cancellation and talk-over enabled, the desktop microphone remains live during
playback. A rise in residual speech can send a reversible `duck` for the active stream ID.
The native callback applies gain after the ring. The core mirrors it in the echo reference.
A local transcript check can then stop the stream and abort its turn. An interrupted spoken
chat reply can retain up to 4,096 characters of generated text for two minutes in memory.
The optional speaker filter operates locally on pitch and spectral features. It confers no
permissions. Both `voice.speaker` and `voice.diagnostics` require a local desktop client.
See [voice replay](voice-replay.md) for stage timings and the two offline benchmarks.

A PC paired to a main PC ("Connect to my main PC") that has no Google key of its own speaks with the main
PC's: its speech pipeline sends each sentence there as `voice.speak` and plays the `tts.chunk` audio that
comes back (`core/src/satellite/voice.ts`). Wake word, VAD and STT stay on the paired PC. Its Settings → Voice
shows its own Google key and, under it, the main PC's key and monthly count (`voice.google` /
`voice.setGoogleKey` with `{ on: "main" }`, relayed; without `on` they answer for the paired PC itself).
Exact models: see research.md. Models downloaded to `%APPDATA%\Argus\models` by `setup.install`.

**Echo cancellation** (`core/src/voice/aec.ts`, pure TypeScript, off by default as `voice.echoCancel` until the owner decides): the
service taps what it writes to `/audio/out` as the far-end reference, puts it on the mic's sample clock
(24→16 kHz), finds the speaker→mic delay with GCC-PHAT, and cancels with a partitioned frequency-domain
adaptive filter (MDF, 256-sample blocks, 128 ms tail) plus a double-talk detector, a residual-echo suppressor
and an echo-only gate. Every mic frame passes through it before the wake word, VAD and STT. As a fallback, a
transcript that matches what Argus said in the last 10 s (`isEchoOf`) is dropped. With both switches on,
`voice.talkOver` checks overlapping speech while thinking or speaking. Verified requests and short
controls such as “stop” flush the speakers and cancel the reply. Echo and common backchannels are ignored.

**Always-on listening** (1.14, `voice/alwayson.ts` + `VoiceService.setAlwaysOn`, a runtime state off after a
restart; RPC `voice.alwaysOn`, `alwaysOn` on `voice.state`): every VAD speech start while idle or thinking opens a
capture (reason `"always"`), endpointed like a follow-up and transcribed once. A blip or speech far quieter than the
user's own is dropped before the recogniser; the transcript then passes a no-model check (the name, question and
request shapes, an assistant topic, the topic or a conversation still going, mode commands) before it goes to
`onUtterance` like a wake-word command. Nothing starts while Argus speaks. Switched by holding the sphere, the
palette, the tray, Settings → Voice, or "keep listening" / "stop listening".

**Read-aloud** (`voice/readaloud.ts`): `read_aloud` takes text + title (or a URL or file), cleans it for
listening (menus, footers, quoted mail and signatures dropped; tables and code described in one sentence),
says how long it is, and asks first above 20,000 characters with what it uses of the month's Google
characters. Text is fed two sentences ahead of the speakers, so pause/resume/back/next work on sentences.
Voice controls are handled before the model (`VoiceAssist.handleUtterance`); "summarize the rest" hands the
unread part to the model as untrusted text.

**Live fact-check** (`voice/factcheck.ts`, opt-in `voice.factCheck`): a session listens to the room through
`VoiceService.listenAmbient` (the mic only, no wake word), transcribes, asks the small call-brain model for
check-worthy claims, verifies each with a web search and the top page, and shows the ones that don't hold up
(`factcheck.state`). Sessions end on stop, after 30 min (up to 120) or 10 min without speech; nothing is
recorded outside one, and only the last ~2 min of text is kept for "was that true?".

## Phone ↔ desktop

* Pairing: dashboard → "Pair phone" shows QR of `PairingPayload` (hosts include Tailscale IP first, then LAN
  IPs, then hostname). Phone scans → connects wss to each host until one works, verifies cert SHA-256 ==
  `fp`, sends `pair` with code → receives long-lived token → stores in EncryptedSharedPreferences/DataStore.
  Manual entry fallback (host + 6-char code) for when the camera is inconvenient.
* Phone connects with `hello` (+ its tools). Auto-reconnect with backoff; Tailscale and LAN both work.
* Phone voice: Android on-device SpeechRecognizer for STT; TTS = core's Google voice audio via `wantAudio`
  (same voice as desktop), falling back to Android TextToSpeech when offline.
* Offline (desktop unreachable): **phone actions only** — on-device rule-based intent parser handles alarms,
  timers, calls, SMS, open app, flashlight, DND, battery, etc. No open-ended chat; say so gracefully.
  Alarms and timers set (or cancelled) offline are queued (`alarms/AlarmLog.kt`) and sent with `alarms.report`
  once connected, so they reach the calendar; "cancel my 7am alarm" works offline too.

## Second PC (satellite)

* A laptop or second PC set to "Connect to my main PC" runs its own core with its own settings file, pairs with
  the main PC like a phone (`AuthStore.pairedKind` "pc") and relays most RPCs over the pinned wss link
  (`core/src/satellite/relay.ts`: `RELAYED`, plus `SLOW` for calls that may take longer than 10 s). Chats, memory,
  lists, calendar, money, mail and the brain live on the main PC; the wake word, STT, audio, hotkeys and the
  PC's own tools stay local.
* **Settings are the main PC's** except a few keys that belong to the machine (`LOCAL_KEYS`: `voice`,
  `launchAtLogin`, `remoteAccess`, `ollamaHelpers`, `localLlm`). `settings.set` splits the patch, writes the rest
  to the main PC, and returns the merged view; `mirrorSettings` copies the main PC's settings in with
  replace semantics (`SettingsStore.mirror`), so a key cleared on the main PC is cleared here too.
* **Configuration from a paired PC** (`Settings.trustPcs`, on by default, switched only from the main PC's own
  desktop app): `adminClient` / `requireAdmin` (`core/src/autonomy.ts`) let a paired PC through every check that
  used to be "desktop only" for configuration: `settings.set` (all keys except `trustPcs` and `localLlm`, whose
  program paths would let it choose what runs on the main PC), mail accounts and rules, My files, money,
  backups, calendar feeds, lights sign-in, the Brave and Google voice keys, Claude accounts and API keys, the
  Google Voice status, devices (list, revoke). The events those pages follow (`files.status`,
  `money.updated`, ...) go to trusted PCs too. With `trustPcs` off a paired PC gets the phone's allowlist and
  any other change is refused; the laptop's relay turns "Only the desktop app can do that." into
  "Change this on <main>. It doesn't let paired PCs change its settings."
* **Still main-PC only**, because they act on that PC's screen, browser or hardware: pairing new devices
  (`pairing.create`), `trustPcs` itself, `satellite.*`, `update.install`, push-to-talk and listen,
  `presence.active`, `setup.install`/`setup.hardware`/`setup.connect` (a CLI sign-in opens a browser there),
  `calls.gv.signin`, `files.open`/`research.open`, and connecting Gmail (Google's loopback sign-in returns to the
  main PC's browser; Outlook uses the device-code flow from a paired PC). The relay answers these with "... on
  <main>" (`AT_MAIN`).
* A paired PC's chat turns are unchanged by `trustPcs`: standard tier, dangerous main-PC tools approved at the
  main PC (see "Where the turn came from").
* `hello` takes a device's kind from what it was paired as, never from what it claims, so a phone's token can't
  connect as a PC and get these rights.

## Visual design — "Refined minimal"

Calm, dark, premium. Generous whitespace, elegant type, one luminous accent. NOT sci-fi HUD, NOT generic
SaaS. The signature element is **the orb**: a soft, glowing, slowly breathing sphere (shader/canvas on desktop,
Compose Canvas/AGSL on Android) that reacts to `voice.state` + level: idle = dim slow breath; listening =
brightens & ripples with mic level; thinking = slow internal swirl; speaking = pulses with output level.

Shared tokens (both platforms must match):
```
bg            #0A0B0D     surface   #111317     surface-2 #171A1F     elevated #1D2026
hairline      rgba(255,255,255,0.07)            hairline-strong rgba(255,255,255,0.12)
text          #ECEEF1     text-dim  #A1A7AF     text-faint #646A73
accent        #8FD3FF  (luminous ice blue)       accent-dim rgba(143,211,255,0.14)
warm          #F4C987  (confirmations, attention) danger #F28B82   success #8BD3A8
radius        8 / 12 / 20 / 28(sheets)            motion: 180–320ms, ease-out cubic(0.2,0.8,0.2,1)
type          Geist (UI) + Geist Mono (telemetry, code)  — bundled locally, no CDNs.
```
Desktop windows:
* **Overlay** (frameless, transparent, always-on-top, ~640×(dynamic) px, top-center, rounded 20, subtle
  acrylic/blur, hides on Esc/blur): orb + live transcript + streaming reply + tool chips + confirm cards + input.
* **Dashboard** (normal window, custom titlebar): left rail (Chat, Memory, Coding (T3), Devices, Settings),
  conversation list + chat view, memory manager, T3 threads view, devices + pairing QR, settings (persona &
  voice preview, models/providers with install progress, autonomy, hotkeys, mic/speaker, location/units,
  launch at login), first-run onboarding.
* Tray: Open dashboard, Toggle listening, Briefing, Quit. Single-instance. Launch at login (default on).

Android: same tokens, edge-to-edge, home = orb + recent conversation + mic FAB-like big button + text field;
conversation list; settings (connection/pairing, voice, permissions checklist); confirmation sheets.

## Quality gates

* `npm run typecheck` and `npm test` pass in core; desktop builds (`tauri build`) to an NSIS installer;
  Android `./gradlew assembleRelease` produces a signed APK.
* No secrets in the repo. Release keystore lives at `%USERPROFILE%\.jarvis-keys\` (outside repo).
* Idle footprint target: core < 150 MB RSS (excluding Ollama), < 2% CPU with wake word on; UI hidden ≈ 0% CPU.
