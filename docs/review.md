# Argus code review

Reviewed `main` at commit `1e88581a7528f851abd2b83cfeb2f426a848a74d` on 2026-11-18, beginning with the architecture specification and wire contract. This report contains 33 findings: 1 critical, 7 high, and 25 medium. Severity reflects both the required access and the concrete impact on this personal Windows/Android installation.

Review was read-only except for this requested report. No application, build, phone operation, or T3 thread operation was run. Small, isolated Node probes exercised URL parsing, harmless `cmd.exe` argument parsing, the in-memory tool runner/confirmation policy, and history construction. The requested `npx tsc --noEmit -p core/tsconfig.json` could not typecheck: the checkout has no available TypeScript compiler, and npx resolved to the unrelated deprecated `tsc@2.0.4` package. No repository dependencies were installed to remedy this.

Some important protections are present: the desktop listener explicitly binds to `127.0.0.1`; remote authentication rejects the desktop token; pairing codes are random, expiring, and consumed once; device tokens are stored as hashes; MCP bindings use random per-turn bearer tokens and timing-safe comparison; and Android's QR pairing checks the leaf certificate's DER SHA-256 fingerprint. PowerShell string interpolation in app launching and indexed file search uses single-quoted escaping. The findings below concern remaining failures, rather than the absence of those protections. File paths are intentionally unrestricted in the file tools; R05 concerns access to credentials under the `safe` classification, not escape from a documented filesystem sandbox. Local-token and TLS-key creation request mode `0600`, but this source review does not establish the Windows DACL of an existing installation.

## Fix status (v1.0.1)

All 33 findings were addressed in commits after the review (v1.0.1). Summary of the remedies:

| ID | Fix |
| --- | --- |
| R01 | Phone `settings.set` goes through an allowlist (persona, provider/model, units, location, gaming mode, speak replies); executable paths are desktop-only. |
| R02 | T3 CLI is launched directly (no `cmd.exe`); ids/projects are validated against a strict character set and may not start with `-`. |
| R03 | Dangerous PC tools carry `approveOn: "desktop"`; phones can deny but not approve them, and only the desktop can remember grants. |
| R04 | All handlers parse request targets with a non-throwing helper and answer 400 / drop the socket. |
| R05 | File tools refuse UNC paths, Argus's data dir and keystore, credential stores, browser profiles, and key/secret files (after `realpath`). |
| R06 | Manual pairing probes the PC's certificate and requires the user to confirm its fingerprint (shown as "Check" on the PC) before the code is sent; pairing then runs pinned. |
| R07 | The tool runner refuses to start a tool once the turn is aborted (at entry, after confirmation, before execution). |
| R08 | The core job allows explicit breakaway; apps/documents/URLs Argus opens are launched with `CREATE_BREAKAWAY_FROM_JOB` and outlive Argus. |
| R09 | Under confirm-all, Claude gets no built-in tools and Codex web search is disabled; Codex's shell and browser tools are always off, so it acts only through Argus tools (which Codex auto-approves, since Argus enforces its own policy). |
| R10–R13 | Remote auth is refused while remote access is off (and `closeRemote()` drops sockets); malformed frames close unauthenticated sockets; pairing throttling is per source with a global cap, and wrong guesses never invalidate codes; re-pairing disconnects the device's old sessions. |
| R14 | Spoken answers with uncertainty or negation are never approval; long utterances count only if they start with yes/no. |
| R15 | Y/N shortcuts go to exactly one card: the focused one, otherwise the oldest. |
| R16–R18 | A single-slot scheduler serializes foreground turns and preempts background extraction; llama-server lifecycle calls are serialized with generation checks. |
| R19 | Gaming-mode context raised to 10240 and the latest exchange is always kept. |
| R20–R22 | Busy Claude sessions are closed and resumed; fresh native sessions are seeded with a bounded transcript; deleting a conversation mid-turn cleans up the active turn. |
| R23 | `welcome.pendingConfirms` (and `confirm.list`) let desktop and Android replace their cards after reconnect. |
| R24 | Desktop client: one in-flight `open()`, connection generations, stale socket callbacks ignored. |
| R25 | "System default" sends `""`; settings patches treat `null` as delete. |
| R26–R28 | Phone requests carry a `clientTurnId`: `chat.send` is idempotent per id, offline fallback happens only when the request never left the phone, a lost ack reconnects and resends the same id, cancel works before the ack, and TTS chunks are tagged so only the active request's audio plays. |
| R29 | The extraction watermark is committed only after success; failures retry with backoff. |
| R30–R33 | `write_file` create uses `wx`; CLI timeouts kill the whole process tree; shutdown closes audio and unauthenticated sockets; frontier consultation closes the session it opened. |

## R01 — critical — A paired phone can select and launch an arbitrary desktop executable

**Location:** [core/src/core.ts:573](../core/src/core.ts:573), [core/src/core.ts:526](../core/src/core.ts:526), [core/src/providers/llamaserver.ts:172](../core/src/providers/llamaserver.ts:172).

**Failure scenario:** The phone settings restriction removes only `remoteAccess` and `autonomy`; it accepts `localLlm.serverPath`, model paths, and `gamingMode`. Changing these triggers `llama.restart()`, which checks file existence and spawns the supplied executable under the desktop user's identity. A holder of a paired-device token can select a malicious executable already on disk or on an accessible attacker-controlled Windows share while retaining a valid model path. This bypasses `ToolRunner` and every confirmation mode, including `confirm-all`.

**Suggested fix:** Use an explicit allowlist of phone-editable preferences. Make executable/model paths and process-control settings desktop-only, validate the executable independently, and route consequential configuration changes through a trusted authorization boundary.

## R02 — high — The safe T3 status tool allows Windows command injection

**Location:** [core/src/tools/t3.ts:63](../core/src/tools/t3.ts:63), [core/src/tools/t3.ts:159](../core/src/tools/t3.ts:159), [core/src/tools/t3.ts:249](../core/src/tools/t3.ts:249).

**Failure scenario:** `thread_id` is an unrestricted string passed to `cmd.exe /d /s /c`. A Node argument array does not protect shell metacharacters once `cmd.exe` parses the command. For example, a value shaped like `x&ver&rem` executes an additional command and comments out the remaining arguments. A harmless standalone probe of the same argument-passing pattern confirmed the second command runs. Because `t3_thread_status` is `safe`, a standard model following injected web instructions can reach command execution without a dangerous-tool confirmation. `send()` has the same argument vulnerability after its lower-risk confirmation.

**Suggested fix:** Invoke the CLI's actual executable/JS entry point directly without `cmd.exe`. Also validate thread/project IDs against their actual grammar. Keep free text on stdin.

## R03 — high — A paired token can approve its own dangerous desktop actions

**Location:** [core/src/core.ts:568](../core/src/core.ts:568), [core/src/core.ts:125](../core/src/core.ts:125).

**Failure scenario:** Confirmation requests, including their IDs, are broadcast to every authenticated client. `confirm.respond` accepts approval and remembered grants from any client without checking its identity or relationship to the request. A compromised paired phone/token can send a request that makes the model call `run_powershell`, observe the resulting confirmation, and approve it programmatically. It can also approve another client's pending actions or persist grants for risky tools. The confirmation therefore supplies no independent protection against a hostile paired client.

**Suggested fix:** Separate chat/tool-request capability from approval capability. For PC-dangerous actions, require a trusted desktop approval, or a separately enrolled approval credential and explicit policy. Bind confirmations to their authorized approvers and scope remembered grants.

## R04 — high — An unauthenticated malformed HTTP target shuts down core

**Location:** [core/src/server.ts:431](../core/src/server.ts:431), [core/src/main.ts:97](../core/src/main.ts:97).

**Failure scenario:** Both listeners parse `req.url` using `new URL()` outside a catch. A valid HTTP request with an invalid URL target such as `GET //[ HTTP/1.1` reaches URL parsing before authentication; `new URL("//[", "https://x")` throws `Invalid URL`, as verified in isolation. The global uncaught-exception handler treats this error as fatal and starts shutdown. Any host that can reach port 7718 can repeatedly take down the assistant and force supervisor restarts.

**Suggested fix:** Parse request targets defensively in every HTTP/upgrade callback. Return HTTP 400 or destroy the offending socket on parse failure, without invoking process-level exception handling.

## R05 — high — Safe file reads expose the assistant's own credentials

**Location:** [core/src/tools/pc/files.ts:290](../core/src/tools/pc/files.ts:290), [core/src/tools/pc/files.ts:29](../core/src/tools/pc/files.ts:29).

**Failure scenario:** `read_file` is always `safe`, expands environment variables and absolute paths, and reads arbitrary text files under the core user's permissions. `%APPDATA%\Argus\local-token`, `tls\key.pem`, and cloud CLI authentication JSON files are accepted text formats. A standard-model turn can read them without confirmation; injected page instructions can then request a safe web fetch containing the captured secret. With a cloud provider, returning the file as tool output already transmits it to that provider. File permissions do not help because core itself is the reader.

**Suggested fix:** Resolve canonical paths and apply a credential-path policy before reading. Deny access to Argus authentication material and require explicit, narrowly scoped approval for other credential stores. Treat UNC/network paths separately as well.

## R06 — high — Manual pairing allows a permanent TLS man-in-the-middle

**Location:** [android/app/src/main/java/dev/jarvis/app/net/PinnedTls.kt:29](../android/app/src/main/java/dev/jarvis/app/net/PinnedTls.kt:29), [android/app/src/main/java/dev/jarvis/app/net/CoreClient.kt:355](../android/app/src/main/java/dev/jarvis/app/net/CoreClient.kt:355).

**Failure scenario:** Manual pairing normally supplies no fingerprint, so the trust manager accepts any certificate before transmitting the pairing code. An active LAN attacker can terminate the phone's TLS, relay that code to the real PC, obtain/forward the paired token, and make the phone store the attacker's certificate fingerprint. Successful code exchange does not authenticate the TLS peer. Subsequent pinning then preserves the attacker as the trusted endpoint. QR pairing with the genuine fingerprint avoids this failure.

**Suggested fix:** Require an independently obtained fingerprint for manual pairing, or use an authenticated pairing protocol that binds the code to the TLS certificate, with a user-verified comparison before releasing a long-lived token.

## R07 — high — Cancelled turns can start new tools with a non-aborted signal

**Location:** [core/src/tools/runner.ts:125](../core/src/tools/runner.ts:125), [core/src/autonomy.ts:91](../core/src/autonomy.ts:91), [core/src/providers/ollama.ts:92](../core/src/providers/ollama.ts:92).

**Failure scenario:** The runner never checks `turn.signal.aborted` before starting a tool. It creates a new controller and only listens for future abort events. If cancellation happens while an earlier tool in a returned batch is awaiting I/O, the next tool still executes and receives a fresh, non-aborted signal. A required confirmation created after cancellation also remains pending because `ConfirmManager.request()` only subscribes to future aborts. An isolated probe confirmed both behaviors: a pre-cancelled turn ran a tool with `ctx.signal.aborted === false`, and its confirmation remained pending.

**Suggested fix:** Reject already-aborted work at entry, before/after confirmation, and before each batch tool. Initialize cancellation through `AbortSignal.any()` or explicitly propagate existing abort state. Confirmations must immediately deny an already-aborted request.

## R08 — high — The core job object also kills user-launched applications

**Location:** [desktop/src-tauri/src/core_proc.rs:703](../desktop/src-tauri/src/core_proc.rs:703), [desktop/src-tauri/src/core_proc.rs:529](../desktop/src-tauri/src/core_proc.rs:529), [core/src/tools/pc/desktop.ts:541](../core/src/tools/pc/desktop.ts:541).

**Failure scenario:** Core is assigned to a Windows job with `KILL_ON_JOB_CLOSE`; its descendants inherit the job, and shutdown/restart explicitly terminates that whole job. Applications launched directly as descendants of a tool's PowerShell process therefore share the infrastructure lifetime. For example, launching a new editor process through an approved PowerShell action can leave that editor in the job, so quitting or restarting Argus terminates it and risks unsaved work. A detached process flag by itself does not remove Windows job membership.

**Suggested fix:** Keep managed infrastructure in the kill-on-close job, but launch persistent user applications through a deliberate broker/breakaway path outside that job. Do not broadly exempt infrastructure children from cleanup.

## R09 — medium — Provider built-in tools bypass `confirm-all`

**Location:** [core/src/providers/claude.ts:194](../core/src/providers/claude.ts:194), [core/src/providers/codex.ts:86](../core/src/providers/codex.ts:86).

**Failure scenario:** Claude enables and unconditionally allows native `WebSearch`/`WebFetch`; Codex enables live web search and its built-in read-only shell with approval policy `never`. These paths do not call the Argus runner. Consequently `confirm-all` does not actually confirm all tool activity, and denying an Argus read/search tool does not prevent equivalent provider-native reads/searches. Codex's read-only sandbox limits writes but still leaves this authorization and visibility mismatch for reads.

**Suggested fix:** Disable equivalent built-ins and expose only Argus tools, or route their permission hooks through the same confirmation policy and event model. Make any unavoidable exception explicit in settings.

## R10 — medium — Disabling remote access leaves a route for pending sockets to authenticate

**Location:** [core/src/core.ts:242](../core/src/core.ts:242), [core/src/server.ts:115](../core/src/server.ts:115).

**Failure scenario:** `stopRemote()` closes only sockets already present in `hub.clients` and calls the HTTPS server's `close()`. An upgraded WebSocket waiting for its first authentication frame is outside that map and survives closing the HTTP listener. A previously paired client can open such a socket, wait for remote access to be switched off, and send `hello` within the handshake window. Nothing rechecks `remoteAccess`, so it obtains an authenticated connection while the setting is off. R11 can extend the pending window indefinitely.

**Suggested fix:** Track and terminate all remote sockets, including pending handshakes, when disabling access. Also reject remote authentication/dispatch while remote access is disabled.

## R11 — medium — A JSON `null` frame bypasses the unauthenticated connection timeout

**Location:** [core/src/server.ts:118](../core/src/server.ts:118).

**Failure scenario:** An unauthenticated peer can send the valid JSON frame `null`. The handler clears `helloTimer`, then throws while reading `msg.t`. Because the listener is async, this becomes a logged unhandled rejection rather than a socket close. The peer is not in `hub.clients`, so authenticated-client heartbeats never remove it. Repeating this retains arbitrary unauthenticated upgraded connections and combines with R10 to preserve an entry point after remote access is disabled.

**Suggested fix:** Validate that every frame is a non-null object with a supported discriminator before clearing the handshake timer. Catch the complete frame handler and close malformed clients; keep pending connections under explicit time and count limits.

## R12 — medium — Anyone on the network can repeatedly invalidate all pairing codes

**Location:** [core/src/auth.ts:88](../core/src/auth.ts:88).

**Failure scenario:** Every incorrect code increments the failure counter of every outstanding valid code. Eight unauthenticated wrong guesses both invalidate all current codes and lock pairing globally for a minute. An attacker does not need to guess a code or know whether one exists; continuing these requests prevents the owner from pairing, including with a freshly generated QR. The global brute-force protection thus gives one remote peer control over every legitimate pairing attempt.

**Suggested fix:** Rate-limit attempts by source and globally without consuming unrelated valid codes. Preserve an owner-controlled recovery/reset path, and bound connection/request rates as well as guesses.

## R13 — medium — Re-pairing rotates the token but leaves old authenticated sessions authorized

**Location:** [core/src/auth.ts:107](../core/src/auth.ts:107), [core/src/server.ts:154](../core/src/server.ts:154).

**Failure scenario:** Re-pairing an existing device ID replaces its token hash, but successful pairing only broadcasts device updates. Existing sockets authenticated with the old token remain in the hub, and RPC dispatch never checks the new token/session generation. A client connected using a stolen token before the re-pair can retain access indefinitely by answering pings, despite the old token failing any new login.

**Suggested fix:** Invalidate all existing sessions for that device when issuing a replacement token, or bind sessions to a revocable token generation checked during dispatch.

## R14 — medium — An uncertain spoken answer is interpreted as approval

**Location:** [core/src/autonomy.ts:38](../core/src/autonomy.ts:38).

**Failure scenario:** The parser searches for affirmative words anywhere in the utterance. `I am not sure` returns `true` because it contains `sure` and the negative expression does not recognize `not sure`. The same parser directly resolves dangerous-tool confirmations. The isolated policy probe verified this exact response, so ordinary uncertainty can authorize an action the user has not approved.

**Suggested fix:** Recognize bounded affirmative answers, explicitly handle negation/uncertainty, and return `null` for mixed or conversational utterances. Ask again rather than infer approval from an embedded word.

## R15 — medium — One confirmation shortcut approves every visible pending card

**Location:** [desktop/src/components/chat.tsx:212](../desktop/src/components/chat.tsx:212), [desktop/src/overlay/Overlay.tsx:318](../desktop/src/overlay/Overlay.tsx:318).

**Failure scenario:** Each `ConfirmCard` registers its own window-level Y/N listener. Multiple conversations or provider parallel tool calls can produce multiple cards in the same window. Pressing Y to approve one card triggers every listener, approving unrelated requests too; `preventDefault()` does not stop the other listeners. N similarly denies all cards. The focused card does not determine the shortcut's target.

**Suggested fix:** Handle confirmation shortcuts once at the container level and dispatch to the explicitly focused/selected confirmation only. Make batch approval a separate, deliberate action if supported.

## R16 — medium — Prefix locking does not protect the single model slot during generation

**Location:** [core/src/providers/ollama.ts:200](../core/src/providers/ollama.ts:200), [core/src/providers/ollama.ts:261](../core/src/providers/ollama.ts:261).

**Failure scenario:** `prefixLock` serializes restore/save operations, but releases before `runLocalLoop()` starts and does not cover generation or later tool iterations. A second conversation or persona warm-up can therefore restore/prefill/save slot 0 while another turn uses the sole slot. The requests either contend with an occupied slot or replace the cache between that turn's iterations. Restore failures are swallowed and invalidate `prefixKey`, prompting further expensive snapshot rebuilds. This defeats the intended stable-prefix latency benefit under ordinary concurrent desktop/phone activity.

**Suggested fix:** Give slot 0 a single scheduler/ownership lease covering prefix preparation and model requests, with an explicit strategy for yielding during tool waits. Tie cached snapshots to server generation and model configuration.

## R17 — medium — An extraction already in progress is not preempted by a live turn

**Location:** [core/src/memory/extract.ts:53](../core/src/memory/extract.ts:53), [core/src/core.ts:384](../core/src/core.ts:384).

**Failure scenario:** Extraction checks `isBusy()` only when the debounce timer fires, before joining its promise queue. Queued extractions do not check again when they actually start. Once extraction begins on the main model, a new user/voice turn neither cancels nor deprioritizes it. Both share the single llama-server slot, so a background extraction or its prefix preparation can occupy that slot while the user waits; inference alone has a 90-second timeout. A batch of queued conversation extractions can also start after the assistant has become busy again.

**Suggested fix:** Recheck idleness when dequeuing and run extraction through a low-priority, cancellable model scheduler. Abort or defer background work immediately when foreground work arrives.

## R18 — medium — Concurrent model restarts can spawn an untracked server

**Location:** [core/src/providers/llamaserver.ts:140](../core/src/providers/llamaserver.ts:140), [core/src/providers/llamaserver.ts:278](../core/src/providers/llamaserver.ts:278).

**Failure scenario:** `restart()` is not serialized. Rapid gaming-mode/config changes can run two `stop()`/`start()` sequences concurrently. `start()` increments a generation, then awaits orphan reaping and the external-health probe without checking that its generation is still current before spawning. Both starts can pass the probe and spawn; the later child overwrites `this.child`. The earlier process is no longer stopped by normal cleanup, and old exit handlers can also remove the shared PID file/close the current shared log descriptor before checking generation.

**Suggested fix:** Serialize lifecycle transitions, check generation after every await and before spawning, and keep PID/log resources local to each child generation. Cleanup of an obsolete child must not mutate a newer child's bookkeeping.

## R19 — medium — Gaming mode silently removes all previous conversation history

**Location:** [core/src/providers/llamaserver.ts:44](../core/src/providers/llamaserver.ts:44), [core/src/providers/ollama.ts:125](../core/src/providers/ollama.ts:125).

**Failure scenario:** Gaming mode has a 4,096-token context. The history budget subtracts the full tool schema, system prompt, and 1,100-token reserve before retaining any turns. Even excluding T3 and phone tools, the static tool JSON is 14,299 characters, so the built-in estimator makes the budget negative. An isolated call with a two-message history and a short new question produced only `[system, user]`. Thus gaming mode loses even immediately preceding facts on every turn. Sending the full oversized fixed prefix also leaves no reliable room for replies.

**Suggested fix:** Reduce/select the tool catalog and prompt for the fallback model, or increase its context after validating resource use. Enforce a real input budget and preserve a useful recent-history window.

## R20 — medium — Superseding a Claude turn can reject the replacement message

**Location:** [core/src/chat.ts:255](../core/src/chat.ts:255), [core/src/providers/claude.ts:271](../core/src/providers/claude.ts:271).

**Failure scenario:** Chat cancels the old turn and immediately starts the new one, but Claude cancellation merely sends `q.interrupt()` asynchronously. `s.turn` remains occupied until the previous query produces a result or ends. If the replacement reaches Claude before that happens, it throws `A Claude turn is already running in this conversation`. This is particularly reachable while the old turn is inside a slow tool or interruption. The user's newer message gets an error instead of superseding the old request as promised.

**Suggested fix:** Queue replacements behind acknowledged interruption/completion, or close and replace the old session safely. Associate session turn state with a generation so late old results cannot affect the replacement.

## R21 — medium — Switching to a native cloud provider discards the conversation context

**Location:** [core/src/chat.ts:250](../core/src/chat.ts:250), [core/src/providers/claude.ts:284](../core/src/providers/claude.ts:284), [core/src/providers/codex.ts:110](../core/src/providers/codex.ts:110).

**Failure scenario:** Switching provider/model clears `session_json`, then supplies stored `input.history` to the new provider. Neither Claude nor Codex includes that history when creating a fresh native session: each sends only current context plus the latest user message. A conversation that explained a project locally and then switches to Claude/Codex with “solve the problem above” loses the problem statement despite the UI still showing it. Switching back into those providers after another provider has added messages has the same problem.

**Suggested fix:** Seed fresh native sessions with bounded stored history, including relevant tool results. Define how history is reconciled when switching providers or invalidating a native session.

## R22 — medium — Deleting an active conversation leaks its active-turn state

**Location:** [core/src/chat.ts:161](../core/src/chat.ts:161), [core/src/chat.ts:403](../core/src/chat.ts:403).

**Failure scenario:** `delete()` aborts a turn and immediately removes its database rows. The async turn later unconditionally inserts its final assistant message. Foreign keys are enabled, so this insert fails because the conversation no longer exists. The failure occurs before removing the turn from `active` and before speech/voice cleanup. The outer catch only logs `turn crashed`. A deleted conversation can consequently leave `isAnyBusy()` true indefinitely, suppressing automatic extraction and retaining stale voice-turn state.

**Suggested fix:** Put active-map and speech cleanup in `finally`, and skip persistence/events for deleted or obsolete turns. Coordinate deletion with turn completion or mark the conversation as deleted before awaiting cancellation.

## R23 — medium — Reconnecting clients cannot recover pending confirmations

**Location:** [core/src/server.ts:188](../core/src/server.ts:188), [desktop/src/lib/store.ts:247](../desktop/src/lib/store.ts:247), [android/app/src/main/java/dev/jarvis/app/assistant/ChatStore.kt:70](../android/app/src/main/java/dev/jarvis/app/assistant/ChatStore.kt:70).

**Failure scenario:** Confirmation requests are transient events. Welcome contains no pending requests, and the protocol has no confirmation-list/snapshot RPC. Android clears its cards on disconnect; neither client fetches pending requests after reconnect. If a phone disconnects during a request, or a new client opens after it was emitted, the core can remain waiting for two minutes while that client has no way to approve/deny it. Desktop state also keeps stale cards if resolution occurred while disconnected.

**Suggested fix:** Include pending confirmations in an authenticated reconnect snapshot or expose a list RPC. Replace local confirmation state from that snapshot and expire it against the core's timestamps.

## R24 — medium — Desktop connection startup can create multiple sockets and stale close handlers

**Location:** [desktop/src/lib/client.ts:70](../desktop/src/lib/client.ts:70), [desktop/src/lib/client.ts:104](../desktop/src/lib/client.ts:104), [desktop/src/lib/store.ts:340](../desktop/src/lib/store.ts:340).

**Failure scenario:** `open()` awaits the local token before assigning `this.ws`, with no opening-promise/generation guard. `startJarvis()` calls `client.start()` while the asynchronous native core-status result can also call `kick()`/`start()`. Both see `this.ws === null` and create sockets after their token reads finish. Only the last is retained, but both keep handlers. A stale socket close unconditionally rejects all pending RPCs, changes connection state, and schedules another connection even when the current socket is healthy.

**Suggested fix:** Deduplicate the whole asynchronous open operation, use a connection generation, and ignore all callbacks from stale sockets. Reject pending RPCs only for their owning connection.

## R25 — medium — Selecting the system-default audio device does not clear the saved selection

**Location:** [desktop/src/dashboard/settings/Input.tsx:215](../desktop/src/dashboard/settings/Input.tsx:215), [core/src/util/misc.ts:24](../core/src/util/misc.ts:24).

**Failure scenario:** Selecting the empty/default option sends `{ inputDevice: undefined }` or `{ outputDevice: undefined }`. JSON serialization removes that property, and core's deep merge also ignores `undefined`. The previous device name therefore remains in settings and is reapplied to native audio. After choosing a specific microphone/speaker, the user cannot reliably return to following the Windows default through this control.

**Suggested fix:** Define an explicit wire representation for clearing optional settings, such as `null` or an empty string normalized to deletion, and use it consistently in the UI, protocol, and settings merge.

## R26 — medium — An ambiguous network failure can execute a request both online and offline

**Location:** [android/app/src/main/java/dev/jarvis/app/assistant/Assistant.kt:266](../android/app/src/main/java/dev/jarvis/app/assistant/Assistant.kt:266), [android/app/src/main/java/dev/jarvis/app/net/CoreClient.kt:307](../android/app/src/main/java/dev/jarvis/app/net/CoreClient.kt:307).

**Failure scenario:** All pending RPCs fail with `NotConnectedException` when the socket drops. `submitOnline()` interprets that as permission to resubmit the same text to the offline assistant. If core accepted `chat.send` but the response was lost, it continues its turn while Android also executes the request locally. For example, an ordinary timer request can create both a PC timer and a phone timer. The caller cannot distinguish “never sent” from “accepted, acknowledgement lost.”

**Suggested fix:** Give submissions stable idempotency IDs and reconcile acceptance after reconnect. Fall back automatically only when transmission is known not to have occurred; otherwise expose the uncertain state without replaying side effects.

## R27 — medium — Cancelling before the phone receives the chat acknowledgement leaves the core turn running

**Location:** [android/app/src/main/java/dev/jarvis/app/assistant/Assistant.kt:194](../android/app/src/main/java/dev/jarvis/app/assistant/Assistant.kt:194), [android/app/src/main/java/dev/jarvis/app/assistant/Assistant.kt:269](../android/app/src/main/java/dev/jarvis/app/assistant/Assistant.kt:269).

**Failure scenario:** A new phone `Turn` has no conversation ID until the `chat.send` RPC response arrives. If the user taps cancel during that interval, `cancelTurn()` clears local state and returns without sending cancellation. The still-running submission coroutine later receives IDs, sets the current conversation, and never checks whether that turn was cancelled. Core can continue generating and acting after the phone has returned to idle.

**Suggested fix:** Track cancellation on the submission itself. If acknowledgement arrives for a cancelled turn, immediately cancel its server turn and ignore its UI completion. A client-generated turn ID would also allow cancellation before acknowledgement.

## R28 — medium — Old phone audio can resume during a new request

**Location:** [android/app/src/main/java/dev/jarvis/app/assistant/Assistant.kt:185](../android/app/src/main/java/dev/jarvis/app/assistant/Assistant.kt:185), [android/app/src/main/java/dev/jarvis/app/assistant/Assistant.kt:308](../android/app/src/main/java/dev/jarvis/app/assistant/Assistant.kt:308).

**Failure scenario:** Audio acceptance is controlled by a time window, not by the active request's stream ID. `stopSpeaking()` closes that window but does not record the current stream as barred. If the user immediately submits another voice request, the window reopens; a delayed chunk from the interrupted stream that did not arrive during the closed interval is accepted, marks the new turn as having audio, and is queued for playback. Old and new stream chunks can then reset the player's stream sequencing and mix/truncate replies.

**Suggested fix:** Associate TTS streams with a request/assistant-message ID on the wire, accept only streams belonging to the active request, and explicitly invalidate the old stream when interrupted.

## R29 — medium — A failed memory extraction permanently advances past the unprocessed messages

**Location:** [core/src/memory/extract.ts:68](../core/src/memory/extract.ts:68).

**Failure scenario:** The extraction watermark is persisted before the model call, JSON parsing, or memory insertion succeeds. If the model is unavailable, times out, returns malformed JSON, or storage fails, the method returns with that watermark already advanced. Later extractions query only messages newer than it, so the user's durable facts in the failed batch are never retried. A temporary failure becomes permanent silent memory loss.

**Suggested fix:** Commit the watermark after successful processing, with deliberate handling for valid empty results and prefiltered batches. Retry failed batches with bounded backoff and make extraction/memory writes transactionally consistent where possible.

## R30 — medium — `write_file` create mode can overwrite a concurrently created file

**Location:** [core/src/tools/pc/files.ts:408](../core/src/tools/pc/files.ts:408).

**Failure scenario:** Create mode does `stat()` followed by ordinary `writeFile()` with its default truncating flag. Two conversations/tools creating the same path, or another application creating it after the stat, can both pass the absence check. The later write silently truncates the first file even though create mode explicitly promises to fail when a file exists. This can lose user data without an overwrite-specific approval.

**Suggested fix:** Open create-mode files atomically with `wx`/exclusive-create and handle `EEXIST`. Keep overwrite and append semantics distinct and consider atomic replacement for overwrites.

## R31 — medium — CLI timeouts kill the wrapper but leave its process tree alive

**Location:** [core/src/util/proc.ts:52](../core/src/util/proc.ts:52), [core/src/tools/t3.ts:68](../core/src/tools/t3.ts:68), [core/src/providers/codex.ts:124](../core/src/providers/codex.ts:124).

**Failure scenario:** The generic process helper responds to timeout/abort with `child.kill()` and resolves only on `close`. On Windows, killing the immediate `cmd.exe` used for T3 does not kill the CLI it launched; descendants can continue working and keep inherited stdout/stderr open, delaying `close` indefinitely. Codex likewise kills only its immediate JS launcher. T3 methods also fail to pass their tool cancellation signal into the helper. A timed-out/cancelled UI action can consequently leave processes and work running after the user believes it stopped.

**Suggested fix:** Own each managed CLI process tree with an appropriate job/process-tree abstraction, propagate cancellation through service methods, and settle wrapper promises within a bounded cleanup deadline. Cancellation cannot undo a T3 task already accepted remotely, so distinguish that state explicitly.

## R32 — medium — Graceful shutdown does not close microphone and unauthenticated WebSockets

**Location:** [core/src/server.ts:283](../core/src/server.ts:283), [core/src/server.ts:321](../core/src/server.ts:321), [core/src/core.ts:295](../core/src/core.ts:295).

**Failure scenario:** `AudioBridge.closeAll()` only closes output sockets; microphone sockets are never retained for shutdown. Hub shutdown similarly knows only authenticated clients, and the WebSocketServer instances are not explicitly closed/terminated. Calling core's graceful shutdown while the desktop microphone or an unauthenticated upgraded connection remains open leaves upgraded sockets outside cleanup. HTTP server closure does not terminate those connections, so shutdown can wait until the entry point's eight-second hard exit instead of completing cleanly.

**Suggested fix:** Retain all upgraded sockets and WebSocketServer instances. Stop admission, close every audio/auth/pending socket, terminate noncooperative peers after a short deadline, then await HTTP closure and background task cleanup.

## R33 — medium — Frontier consultation closes a random session instead of the session it opened

**Location:** [core/src/core.ts:404](../core/src/core.ts:404), [core/src/core.ts:416](../core/src/core.ts:416).

**Failure scenario:** `askFrontier()` creates a unique `frontier_...` conversation ID for its provider call, then calls `closeSession(shortId())` with a different newly generated ID. For Claude, the consultation's long-lived CLI session therefore remains alive until the ten-minute idle timeout. Repeated consultations accumulate separate unnecessary Claude processes and their session memory. Errors skip even the ineffective close call.

**Suggested fix:** Store the consultation ID and close that exact ID in `finally`, for both success and failure. Use a one-shot provider mode for consultations if session reuse is unnecessary.

## Overall assessment

Argus has a coherent shared protocol, useful separation of providers/tools, and several correctly implemented authentication primitives, but its current remote and execution boundaries need attention before it can meet the intended reliability and security bar. The immediate priorities are the phone-editable executable path, T3 shell injection, confirmation authority, unauthenticated URL parsing, and cancellation enforcement; these enable code execution or loss of control despite the intended policy. After those fixes, a single-slot model scheduler, serialized process lifecycle, reconnect state snapshots, and request-bound Android turn/audio handling would address the most visible day-to-day failures. The report's isolated probes confirmed several key defects, but full typechecking, builds, and live desktop/Android validation remain unperformed under this review's constraints.
