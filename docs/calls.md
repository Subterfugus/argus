# Calls for me

"Call Mom and ask her to pick up milk and bread." Argus places a real call from your phone, talks
with the person for that one errand, hangs up, and posts a short outcome and the transcript in the
chat and in Activity.

Off by default: PC → Settings → Calls for me.

## Default route: Google Voice on the web

Argus calls from the user's Google Voice number on a page of its own on the PC
(`core/src/calls/gvweb/`). The phone + Phone Link route below is still there under
Settings → Calls for me → Place calls with → My phone.

- **Where the page lives** (`gvweb/home.ts`). Since 1.19.2, inside the app: webviews in a window nobody sees
  (`desktop/src-tauri/src/phone.rs`), muted, on their own profile `%LOCALAPPDATA%\Argus Phone`, with a local
  debugging port. The desktop makes, closes and shows them, asked over the built-in browser's relay (`phoneOpen`,
  `phoneTab`, `phoneClose`, `phoneShow`, `phoneQuit`). The owner signs in by hand in a window started **without** the
  debugging port (`phoneSignIn`): nothing of Argus's is attached while a password is typed. Once Google lands on
  `voice.google.com/u/<n>/`, that webview closes, the line opens again with the port, core checks Google Voice really
  is there, and only then is the move kept (`home: "app"` and the account's index in `gvweb.json`) and the browser
  window closed. Until then, or when there is no desktop app, the browser window below is used.
- **Browser window** (before 1.19.2, and the fallback). Brave (else Google Chrome) on Argus's own profile,
  `%LOCALAPPDATA%\Argus\voice-browser`, started with a local debugging port and `--mute-audio`.
  Argus drives it with playwright-core over CDP. If a window on that profile is open without the
  port, Argus closes only that process gracefully and restarts it; other Brave windows and profiles
  are never touched.
- **Dialing.** `voice.google.com/u/0/calls?a=nc,%2B1…` (the account index means no account picker).
  The link doesn't dial by itself: Google Voice shows "Call (415) 555-0123?". Argus presses that
  dialog's Call button (`dialog-confirm-button`) only if the dialog shows exactly the approved number,
  and presses Cancel otherwise.
- **Call state.** The call screen's status line ("Calling…" → "Elapsed time …" → "Call ended") and its
  "Hang up call" button (`in-call-end-call`), plus the call's WebRTC connection. Hanging up (done,
  time limit, End call on the PC) clicks that button; if that fails, Argus reloads the page.
- **Audio.** The page's only microphone is VB-CABLE "CABLE Output" (pinned in the page, echo
  cancellation off). The desktop app plays Argus's voice into "CABLE Input" (uplink-only bridge).
  Argus hears the other person from the call's incoming WebRTC track inside the page; it's resampled
  to 16 kHz and handed to core. Nothing is played: the browser is muted and the listener's output is
  zero-gain. So no call audio reaches the speakers, headphones or the cable, and no Windows default
  devices change. Argus unmutes CABLE Input before a call, and refuses if "Listen to this device" is
  on for CABLE Output or the default speaker is CABLE Input.
- **Who.** A typed number works on its own. A contact name is looked up on the phone when it's
  connected; otherwise Argus asks for the number.
- **Log proof.** Each call logs `Google Voice call finished` with `micPeak` (loudest level Argus's
  voice reached in the call's WebRTC sender) and `bytesSent`.

Setup: install VB-CABLE; Settings → Calls for me → **Sign in to Google Voice**, then sign in once in the window
that opens. Settings shows what's still missing (sign-in, cable).

## How the model picks the tool

Two tools place calls, split by **who talks**:

| Tool | Who talks | Use for |
| --- | --- | --- |
| `call_and_talk` (PC, `core/src/calls/manager.ts`) | Argus | "call 415-555-0123 and say hello", "call me at … and ask…", "call Mom and ask…", "call this number and answer their questions" |
| `phone_call` (phone app) | the user | "call Mom for me", "I want to talk to Alex" |

- `call_and_talk` is always in the tool list, with the same text, whether Calls for me is on or off. While
  it's off, or Google Voice isn't set up, the tool's error says exactly what to turn on, and the model passes
  that on. So the model never answers "I don't have a tool for that".
- The PC sets `phone_call`'s description itself (`PHONE_CALL_DESCRIPTION` in `core/src/tools/runner.ts`),
  whatever the phone's app version advertises. `PhoneTools.kt` carries the same text.
- Both descriptions are short and positive. The safety rules live in code and on the approval card, not in
  the description. In 1.4.0, `call_and_talk` read as a guarded exception: "REAL", "only when explicitly…",
  "one simple errand", "only a contact or number…". `phone_call` was the generic "Place a phone call … to a
  contact name or a phone number". With ~80 tools and some chat history in view, the local model then:
  - refused: "I can't dial an arbitrary number, only a saved contact";
  - or dialled the number with `phone_call`.
- Check it against the real model with `npm --prefix core run call-eval`. The script needs a llama-server
  that's already running, and it never starts one. It sends inference requests only: no tool runs and
  nothing is dialled.

## Why it works this way

Android doesn't let an ordinary app hear or speak into a phone call. That stays true even when the
app is the default assistant.

- The assistant role only exempts the **microphone**, as VOICE_RECOGNITION or HOTWORD. During a
  call it gets the mic only with an accessibility service on top, or on an RTT call.
- Capturing call audio needs `CAPTURE_AUDIO_OUTPUT` or `CONCURRENT_AUDIO_RECORD_BYPASS`.
- Injecting audio into the call uplink needs `CALL_AUDIO_INTERCEPTION`.
- All three are signature or privileged permissions.
- Speakerphone plus the phone's mic is unreliable: echo cancellation removes most of Argus's own
  voice, and the far end sounds poor.

So the call audio goes to the PC instead. Windows can act as a Bluetooth hands-free device for the
phone (Phone Link → Calls), the same way a car does:

```
phone (dials, TelecomManager.placeCall)
  ⇄ Bluetooth HFP ⇄ Phone Link on the PC
      far end  → PC default communications speaker → WASAPI loopback (desktop app, callbridge.rs) → core /audio/call
      Argus   ← "CABLE Output" (temporarily the default mic) ← "CABLE Input" ← desktop app ← core TTS
```

Core runs the conversation in `core/src/calls/session.ts`:

- Silero VAD and Parakeet speech-to-text.
- The call brain: Claude Sonnet 5.5 at medium effort (Haiku if no Claude account takes Sonnet or Sonnet fails), else the light Codex model, else the local model if it is already
  loaded (a call never loads it), else Ollama.
- The Google voice (Chirp 3: HD), in the persona voice, streamed into the call sentence by sentence.

Turn-taking is fast: replies stream sentence by sentence, and the first short clause is spoken on
its own. If the other person talks over Argus for 0.45 s, it stops at once (barge-in). A turn ends
after about 0.75 s of silence.

No new accounts or paid services are involved. The call is a normal call from your number, and
normal call charges apply.

## Phone menus and hold

- **Menus.** A prompt like "For billing, press 2" is recognised (`core/src/calls/hold.ts`), its options are
  given to the brain, and the brain answers with a `KEYS: 2` line, which is pressed, never spoken.
  - Google Voice on the web: out of band (RFC 4733, `RTCDTMFSender.insertDTMF` on the call's WebRTC sender,
    `gvweb/inpage.ts`). If the page can't, Argus plays the tones into the call itself.
  - Phone + Phone Link: Phone Link has no keypad API Argus can reach, so the tones are always in-band,
    played over the call audio like Argus's voice. Most menus accept them; some lines filter them.
  - One or two keys are always allowed. A longer number (account, order or reference number) only when those
    exact digits are in the goal approved on the card. Argus never makes up or enters PINs, passwords or card
    numbers, and presses at most 60 keys a call.
- **Hold.** A hold message ("Your call is important to us") or silence after a menu choice puts the call on
  hold: no model turns, no silence prompts, and the call's time limit pauses. Repeated announcements are
  kept once in the transcript. Each 2 s of audio is labelled music, silence or recordings for the banner.
- **A person picks up.** A line that sounds like a person ("Hi, this is Sam, how can I help?") ends the wait:
  Argus gets your attention with a notification ("A person picked up for your call to Example Bank after
  12 minutes on hold") and greets them. Nobody within Settings → Calls → Longest wait on hold (1 hour by
  default, 15 min–2 h): it hangs up with "hold-timeout".
- Dialling still refuses `*`/`#` codes and extensions: keys are only pressed inside a call that's connected.

## Safety rules (enforced in code)

- **Off by default.** The tool refuses while it's off and doesn't place the call any other way.
- **Every call is approved on a card.** The card shows the resolved name, the number and the goal
  in plain words. It is always asked, in every autonomy mode, and is never remembered.
  - Code: `alwaysConfirm`.
  - The phone can approve it too.
- **Only someone named in this request.** The contact must appear in your message for this turn
  (`namedInRequest`).
- **Numbers Argus never dials:**
  - Emergency and crisis numbers.
  - `*` and `#` codes, pauses and extensions.
  - Short codes and N11 numbers.
  - Premium numbers: 900 and 976, among others.
  - International numbers you typed (international numbers from your contacts are fine).
  - Checked on the PC (`core/src/calls/numbers.ts`) and again on the phone
    (`CallRules` in `android/.../tools/CallBridge.kt`), plus Android's own `isEmergencyNumber`.
- **How Argus talks:**
  - It opens lightly: "Hi, it's Argus calling for Sam".
  - It never claims to be you or a human.
  - It answers honestly if asked whether it's an AI.
  - It stays on the errand: makes no commitments and shares nothing personal beyond the goal.
- **When it hangs up:**
  - When the errand is done, Argus asks once whether there's anything else to pass on to you, and
    then waits for the person's own goodbye, thanks or "that's all". A plain "okay, sure" to the errand
    doesn't end the call (`mayEnd` in `session.ts` takes `wrapsUp`, not `acknowledges`). In 68 simulated
    calls (2026-11-24) Haiku and Opus hung up on the first okay and lost what the callee still wanted to
    say (a dinner change, a flight delay); with this rule that scenario went from 1/4 to 8/8. A line that
    stays silent still ends through the "are you still there?" path.
  - When the person declines or asks to stop.
  - At the time limit: 3 minutes by default, 1–10 configurable. It wraps up 20 s before the limit.
  - On voicemail it leaves a short message only if the errand makes sense as one.
- **You can end it any time.** Use End call on the PC banner, or hang up on the phone.
- **Nothing recorded.** No call audio is kept, only the text transcript.
- **Your microphone comes back.** It is restored after every call, and at the next start if Argus
  was closed mid-call (`call-audio-restore.json`).
- **The model's notes to itself aren't spoken.** A sentence like "Don't end since asking?" or "so say I'll
  ask Sam" (Opus said one once in 68 simulated calls) is dropped (`isSelfTalk` in `brain.ts`, narrow on purpose).

## Calls to you (scheduled calls)

"Call me at 6:30 tomorrow to wake me up", "call me every weekday at 7:45 with my briefing", "call me at 3 to
remind me to leave for the dentist", "call me Sunday evening to check in on my week", "call me in 20 minutes".
Code: `core/src/calls/scheduled.ts` (the tool, firing, retries, actions), `ownerCallPrompt` /
`ownerSummaryPrompt` in `brain.ts`, `placeOwnerCall` / `ownerCallProblem` in `manager.ts`, `callContext` in
`core.ts`. Tests: `core/test/calls-scheduled.test.ts`.

- **Your number.** `Settings.calls.myNumber`, set only in the desktop's Settings → Calls for me → Your number
  (checked like any dialled number, stored in dialling form). A phone can't change it (it isn't in the phone's
  settings allowlist), nor can a paired PC when "Let my other PCs change settings" is off, and the model's
  `jarvis_settings` tool has no calls setting. Scheduled calls only ever dial this number: the model never
  supplies one.
- **Scheduling.** The `schedule_call` tool (args `purpose`, `kind` = wake | briefing | reminder | checkin |
  custom, `when` and/or `repeat`, parsed like `set_routine`). It is **risky**, but it only ever rings your number
  (`CallCheck.ownerOnly`, 1.18): in `auto` your own request is just done, on any model, and the reply says when.
  A card still comes after outside text, for a paired PC's or untrusted phone's turn, on a phone call, and in the
  stricter modes; it shows your number, the time, the repeat and the purpose. Only a purpose the owner saw on that card
  (or said on a clean call, or Argus's own fixed words) is `ScheduledCall.vetted`; an unvetted one (no card, a reminder's
  text, rewritten by `update_timer`, made through `timers.create`) is a topic on the call, never instructions: the prompt
  says so, it isn't done at pickup, the call starts as if it had read outside text (no spoken yes covers a whole DO), and
  CALL lines from it aren't vetted either (review, 2026-12-03: a page read in an earlier turn could steer the model into
  a card-less call whose purpose used the call's powers). Either way that is the
  approval: when the call comes due it dials with no card. Calls for me off, or no number: the error says exactly
  what to set. A call is a routine with `TimerInfo.call` (and `prompt` = the purpose, so older phone apps list it
  as a routine), so `list_timers`, `update_timer`, `cancel_timer`, pause, skip and repeats all come from the
  timer service; lists show it as "Call: …". Settings → Calls for me → Scheduled calls lists, pauses, re-times,
  deletes and adds them (`timers.create` with `call`, which needs the same two settings). The phone shows the next
  one on Home with a phone icon (Pause / Delete). `call_and_talk` is unchanged: "call me now" or any other number
  still goes through it and its always-asked card.
- **When it comes due** (`onTimerFired` → `ScheduledCalls.fire`):
  - Found more than 15 minutes late (Argus off, PC asleep): not placed; you're told ("I didn't make your
    wake-up call for 6:30 …"). A repeating call carries on at its next run.
  - Re-checked before dialling: Calls for me on, a usable number, not already on a call, the voice's allowance
    for the call's length (`callVoiceProblem`), the desktop's call audio, Google Voice or the phone ready. If any
    fails: tried again twice, 4 minutes apart, then you're told why.
  - Quiet hours and focus don't hold it back: you asked for this call at this time (a wake-up call is in quiet
    hours by nature).
  - Nobody answers, voicemail, or they pick up and say nothing: a wake-up call rings again after 5 minutes
    (`call.retries`, default 1), then you're told. Other kinds leave a short voicemail (briefing: one highlight
    at most) and aren't retried.
  - Length: the Longest call setting; a briefing call gets at least 5 minutes.
- **On the call** (`ownerCallPrompt`): Argus knows it's calling you, at your request, and opens with the
  purpose ("Morning, Sam, it's Argus with your wake-up call."). Wake: light, and it doesn't end until you've
  clearly said you're up. Briefing: the spoken briefing (short or normal length, gathered just before dialling)
  as speech, then follow-ups from the same notes. Reminder: says it, checks you got it, ends. Check-in: asks
  about your day or week using the calendar, reminders and open to-dos gathered before dialling. It answers only
  from those notes or what you said on the call, and says when it doesn't know. Same speaking rules as other
  calls (short turns, barge-in, honest if asked whether it's an AI). If whoever answers says they aren't you, it
  shares nothing and ends. **Whoever answers your phone hears the call, briefing included.**
- **What a call can do.** Five control lines, parsed like KEYS/HOLD and never spoken:
  - `SNOOZE: <minutes>` ("call me back in 10"): a one-off call with the same purpose, 1–60 minutes, one per
    call and three per scheduled run. Asked for more than 60 minutes ("call me back in three hours"), it's the
    same call at that time, counted as a CALL (before 1.16 it was cut to 60 minutes and rang early).
  - `CALL: <when> | <what the call is for>` (1.16; "call me tomorrow at nine about the move"): a new one-off
    call to you at its own time with its own purpose, up to 60 days ahead, two per call. The kind (wake,
    briefing, check-in, reminder, custom) is read from the purpose (`kindFromPurpose`); the number is never the
    model's: it's Your number, as for every call to you. No card: the call it's set on was already asked for.
  - `REMIND: <when> | <text>`: a normal reminder (three per call).
  - `LIST: <list> | <item>`: an item on a list (ten per call).
  - `FOLLOW: <when> | <what they said they'd do>` (1.16; the time may be left out): something you said you'd do
    ("I'll send the invoice Friday") that you agreed Argus should check in on. It becomes a follow-up
    (`ProactiveService.followUp`: a commitment with only its last nudge before it's due and one "did you…?"
    after), four per call, only while `Settings.proactive.commitments` is on (the default). It shows under
    Activity → "You said you'd" with Done and Drop it, like any other. Argus
    may offer one ("want me to check in on that Friday?") at most twice a call (`MAX_FOLLOW_OFFERS`): the
    prompt says so, and `CallSession` counts the offers it hears itself make (`offersFollowUp`) and tells the
    model to stop at the limit. A no to one (`declinesOffer`) ends the offers for the rest of the call, and it
    doesn't offer for musings. `core/scripts/owner-call-eval.ts` plays three scripted calls against the real call
    brain, text only, and checks the lines it writes and the offers it makes.
  Each result goes into the transcript the model reads every turn as `[Done: …]` or `[Not done: …]`, so it
  knows what already happened (without it Haiku wrote SNOOZE twice in one simulated call), and the same action
  written twice on one call is done once. Anything else you ask for goes into the outcome as "You asked me to: …".
- **Afterwards.** The outcome, what was done on the call, and the transcript are posted in the chat the call
  was scheduled from (a one-off) or a new chat titled "Call: <label>" (each run of a repeating one), plus an
  Activity entry and a notice (source "call").
- **Reminders that call you** (1.16; `core/src/calls/escalate.ts`). "Remind me at 5 to take the chicken out,
  and call me if I don't respond": `set_reminder` with `call_after` (minutes, 1–120, 10 unless you say; cloud
  models only, a timed reminder only). It's risky and `ownerOnly` like `schedule_call` (1.18: no card on your own
  clean request in `auto`; otherwise a card that shows your number), and refused while Calls for me is off or has no number. When the reminder goes off, the
  notice says "I'll call you in N min unless you answer this" and a call is lined up (table `reminder_calls`,
  at most five waiting). Answering takes it off: "Got it" or Snooze on the PC's toast, Got it / a tap / a swipe /
  Snooze on the phone's notification (RPC `timers.ack`), cancelling the reminder, or saying or typing anything
  to Argus. Unanswered, it's a normal call to you (`ScheduledCalls.fire`, kind "reminder": the same pre-dial
  checks, retries and "couldn't call" notice), with the outcome in the reminder's chat. The waiting list is
  checked every 20 s by the wall clock, so it survives a restart; one that's more than 15 minutes late (the PC
  slept) is skipped and said, as for any call to you.
  - Settings → Calls for me → **When a reminder goes unanswered** (`Settings.calls.reminderCalls`): "Only when I
    ask" (the default, never stored), "Always" (every timed reminder calls after 10 minutes, whoever set it and
    however; one with its own `call_after` keeps its own wait; timers and place or moment reminders never call),
    "Never" (nothing calls, and `call_after` is refused with where to switch it back). Decided when the reminder
    goes off, not when it's set, so the switch also covers reminders made before it.
  - `update_timer` `call_after` (cloud models only, like set_reminder's) makes an existing reminder one that calls
    (the same rule as setting it) or, with 0, takes the call off (not asked about).

## Calling in (1.16)

Ring Argus's Google Voice number from your own phone and Argus picks up. Settings → Calls for me → **Answer when
I call** (`Settings.calls.answerMe`), off by default; it needs Calls for me on, Your number set and calls placed
with Google Voice. Code: `core/src/calls/incoming.ts`, `GoogleVoiceWeb.watch` / `answer` (`gvweb/page.ts`),
`CallManager.answerOwnerCall`, `ScheduledCalls.answer`.

- **Watching.** While the switch is on, core keeps Argus's Google Voice page open (started if it isn't running)
  and looks at its page every two seconds for Google Voice's Answer button (`gv-test-id="in-call-pickup-call"`).
  Nothing is read while a call is up. A page that loaded before Argus connected has no audio hooks (the in-page
  script is added on navigation), so the watcher reloads it once while nothing is ringing. Never on a paired laptop.
- **Whose ring.** Argus picks up only when the ringing call's panel names exactly one phone number and it is
  Your number (`ringIsFrom`): another number, two numbers, a withheld number or a contact shown by name only are
  all left alone. Argus never declines a call: one it doesn't answer rings on to Google's voicemail, as before.
  The caller is checked again as Answer is pressed.
- **The call.** It's a call to you that starts the other way round: the same session, voice and brain, with
  "dialling" replaced by pressing Answer. Argus speaks first, half a second after it connects ("Hi Sam, it's
  Argus. What can I do for you?"). The prompt has this week's calendar, the reminders coming up and the open
  to-dos (the check-in notes), and the same actions as a call to you: REMIND, LIST, CALL (also for "ring me back
  in ten minutes"; there is no SNOOZE, since there's no call to put off), FOLLOW, and since 1.17 LOOK and DO (see
  "Looking things up and doing things on a call"). An "okay" doesn't end it; your goodbye, thanks or "that's
  all" does, or you hanging up. It runs up to 10 minutes whatever Longest call says (`incomingMinutes`), and the
  Google voice allowance is checked for that length before it picks up.
- **No PIN** (the owner's choice, 2026-11-29). A caller's number can be faked. Someone who fakes yours hears what
  those notes hold and what a lookup brings back (your email subjects included), and can set reminders, list
  items, check-ins and calls to Your number, and nothing more: anything else is done only on a call Argus places
  to Your number, which the faker never receives. The prompt tells Argus to share and set nothing if the caller
  says they aren't you.
- **When it can't see calls** (1.17). If the Google Voice page won't open, or Google Voice has signed itself
  out, for 90 seconds, one notice says so and what to do ("I can't pick up your calls"), and another when it works
  again. A signed-out page is taken back to Google Voice every five minutes to see whether it's signed in again.
- **Keeping the page alive** (2026-12-03, `gvweb/minder.ts`). Each look at the page is given up on after 30 s, so a
  page that hangs (a frozen or stuck tab) no longer stops the watching for good, and a page that reads as nothing
  (a crashed or blank tab, no Google Voice app on it) is no longer retried silently forever. After 20 s of that the
  page gets help, one step at a time, 30 s apart: reload it, connect to the browser again, close the tab and open a
  fresh one; then the last two take turns every 2 minutes. Only if it is still unusable 90 s after it went bad does
  the "I can't pick up your calls" notice come ("…has stopped responding, and reloading it didn't help"). A page
  that has worked for 6 hours since it last loaded is reloaded while nothing rings (never within 5 minutes of a
  ring), so a window left open for days starts fresh; that reload logs a heartbeat line with how many looks went
  well or badly. core.log: "a call is ringing in Google Voice" the moment a ring is seen, then "the user is
  ringing: picking up" or "a call is ringing from another number: left to ring" (digits hidden), and every call
  ends with "call over" (`reason`, `answered`, `secs`, and `problem`: what went wrong in Argus's own words, digits
  and quoted text hidden; never the call's summary, which holds names and what was said). The page is never
  reloaded, reconnected or replaced while a call is being placed or answered or is up, or a text is being read or
  sent.
- **A ring while Argus is on another call** (1.17). The watcher keeps looking at the ringing panel during a call.
  A ring that names Your number (while the call that's up isn't with you) is a "Missed your call" notice, and
  Argus rings you back 8 seconds after the other call ends ("Returning your call"), if that's within 45 minutes.
- **Afterwards.** A chat titled "You called" gets the outcome, what was done and the transcript, with an Activity
  entry (`call_in`) and a notice. If Argus couldn't pick up (already on a call, the desktop app's audio not
  running, the voice allowance nearly used up) a "Missed your call" notice says why and the call goes to
  voicemail; if the ringing stopped while Argus was getting ready, the chat says so.
- **What it costs.** The Google Voice page stays open all the time, plus one small page read every two seconds.

## Looking things up and doing things on a call (1.17)

Settings → Calls for me → **On a call with you** (`Settings.calls.onCall`): "Reminders only" (`basic`), "Look
things up" (`look`), "Look up and do" (the default; stored as nothing). Desktop only. It applies to every call
with you: the ones Argus places and the ones you make.

- **LOOK: <question>.** Argus says "One moment." and the call goes on while a lookup runs: one short turn of the
  call's quick model (Haiku, or a light Codex model; never the local one) over reading tools only
  (`calls/lookup.ts`): weather, timers, watchers, the briefing, web search and pages, Wikipedia, news, "what did
  I miss", stocks, the PC's status, held notices, places and directions, the calculator, and the reading actions
  of the calendar (find, free), lists (show) and email (search, read, thread, summarize, triage). On a call Argus
  placed it may also read memories, your files, the window list and Chrome's tabs. A tool not on the list, an
  action that changes something, a tool not rated safe, or anything that would raise a card (a page on the home
  network) is refused; a lookup never raises a card. At most 6 tool calls and 40 seconds per lookup, 8 lookups per
  call. The answer arrives as a note ("[Found out (…): …]") and Argus tells you at the next quiet moment. The quiet
  while it looks isn't treated as a dead line. From the first answer on, the call counts as holding outside text.
- **DO: <what>** and **LATER: <what>**, on a call Argus placed to Your number. A DO runs at once as a turn in the
  call's own chat (`core.ts callAct`, `TurnOptions.call`), with every tool, under the call rules: in every
  autonomy mode, "Never ask" included, whatever isn't rated safe asks, and no remembered approval skips it
  (`CallFacts.viaCall`). The owner's split (2026-11-29):
  - *Just done:* safe tools (open an app, volume, play/pause, start a research errand, the PC's status) and
    locking the PC (`CALL_JUST_DO`).
  - *Asked aloud:* a risky step ("Shall I …?"). Your yes or no on the call answers its card, with no model turn;
    unclear twice and the card goes to your phone and PC instead. The same for the two tools that reach other
    people although they always ask or are rated dangerous: a call to someone and a message to a coding agent
    (`CALL_VOICE_OK`). If Argus had said the whole request back and your last words were a plain yes, that yes
    covers these steps (`voiceYes`), unless a lookup's answer has come into the call, or the turn reads a web page
    first.
  - *Never by voice:* everything else rated dangerous (PowerShell, deleting or overwriting files, sending an
    email, Proton Pass sign-ins, using the screen, paying or sending in the browser). Argus says it has gone to
    your phone and PC; the card waits 10 minutes there, with a notice that has Approve and Deny.
  A DO that takes more than 75 seconds is "still working on it", and you hear (or get a notice of) how it went.
  LATER is for what can't happen while you talk: phoning someone else (the line is busy), or a job of minutes.
  It runs when the call has ended and its result is a notice ("From your call: …"). Six DO or LATER per call.
  If the chat's model is the local one, the turn runs on the call's cloud model instead (a call never loads it).
- **On a call you made, nothing is done.** A DO there only sets a call: Argus says "I'll call you right back to
  do that", ends the call, and 8 seconds later rings Your number ("Calling you back") with what you asked as its
  purpose. On that call it does it, as above. This is what stands in for a PIN.
- Code: `calls/brain.ts` (the lines and the prompt), `calls/session.ts` (`CallLive`: `ask`, `tell`, `saidYes`;
  notes that come back by themselves), `calls/scheduled.ts` (`look`, `doIt`, `doAfter`, the ring-backs),
  `calls/lookup.ts`, `core.ts` (`callLookup`, `lookTool`, `callAct`), `autonomy.ts`, `tools/runner.ts`
  (`preApproved.risky` / `named`). Tests: the "looking things up and doing things" part of
  `core/test/calls-scheduled.test.ts`, `core/test/call-actions.test.ts`, `core/test/calls-incoming.test.ts`.

## Texting Argus (1.17)

Settings → Calls for me → **Answer my texts** (`Settings.calls.textMe`, off by default; desktop only; needs Calls
for me on, Your number set and Google Voice as the route). Text Argus's Google Voice number from Your number and
it texts back. Either switch (this one, or Answer when I call) keeps the Google Voice page watched.

- **Seeing a text.** The watcher reads the Messages tab's label in the side navigation every two seconds
  ("Messages: 1 unread"). When the count goes up, Argus opens the conversation with Your number by its address
  (`…/messages?itemId=t.+1…`), in a tab of its own opened behind the others and closed again
  (`calls/gvweb/texts.ts`). Nobody else's conversation is opened, and the list of conversations isn't read. What
  is answered: your messages after the last one Argus sent. Nothing is read or sent while a call is up; a text
  that arrives then is answered when the call is over.
- **Only texts that arrive while Argus is watching.** When the switch goes on (or Argus starts), the conversation
  is read once and that is where answering starts from, so a message from last week is never answered late. A
  text sent while Argus wasn't running isn't answered: send it again.
- **The reply** (`ScheduledCalls.text`): the call brain (Sonnet 5.5 medium) with its own prompt (`ownerTextPrompt`)
  and the same notes as a check-in call. At most three model turns: a turn that writes a line (REMIND, LIST, CALL,
  FOLLOW, LOOK, DO) is followed by one that reads how it went and writes the text that is sent. Up to 600
  characters, 100 seconds in all. Sent from the Google Voice number by typing into the conversation's box and
  pressing Send, then waiting for the message to show as sent; Send is pressed once.
- **What a text can do** is what a call you made can do, since a sender's number can be faked like a caller's:
  tell you about your week, look things up (the unverified set; "On a call with you" applies), set reminders,
  list items, check-ins, and calls to Your number ("call me in 10"). For anything else (the PC, a message to
  someone, a call to someone else) Argus texts that it's calling you now, and 8 seconds after the reply has gone
  it rings Your number ("Calling about your text") and does it on that call, under the rules above.
  The reply itself always goes to Your number, so someone faking yours never sees it.
- **Kept in a chat** called "Texts": what you sent, what Argus sent back, what was done. No notice when it
  worked (the reply is on your phone). A reply that couldn't be made or sent is a notice with what it would have
  said. Twenty answered texts in an hour and Argus stops answering for a while and says so once (a phone that
  answers by itself mustn't start a conversation).
- **Not built:** pictures (a message with no words is skipped), group conversations, answering anyone else,
  texts on the phone route, the phone app (it has no Calls settings).
- Code: `calls/gvweb/texts.ts` (the page), `GoogleVoiceWeb.readTexts` / `sendText` and the watcher's `texts`
  handler (`gvweb/page.ts`), `calls/incoming.ts` (when to look, what counts as new), `calls/scheduled.ts` (`text`),
  `calls/brain.ts` (`ownerTextPrompt`, `textsForModel`). Tests: `core/test/call-texts.test.ts` (the reply with a
  scripted model; reading and sending against a stand-in Messages page in a real headless browser),
  `calls-incoming.test.ts` (the texts part). Real model, text only: `owner-call-eval.ts --only texts`.

## One-time setup (phone route)

1. **VB-Audio Virtual Cable** on the PC (free): vb-audio.com/Cable.
2. **Phone Link → Calls**, paired over Bluetooth with the phone.
3. **Update the Argus app on the phone.** Then, in Settings → Permissions, allow:
   - Contacts
   - Phone calls
   - Call status & hang up
   - Nearby devices
4. **Before a call**, disconnect earbuds and car audio from the phone, so the call's audio goes to
   the PC. Argus checks this before it asks you, and tells you if it isn't so.

## Tests

- `core/test/calls.test.ts` checks:
  - The number rules, the prompt and reply parsing.
  - Whole simulated calls: errand done, AI question, barge-in, voicemail, no answer, declined,
    time limit, user stop, remote hang-up, audio failure (no dial), unreachable number, silence.
- `core/test/calls-manager.test.ts` checks:
  - Every guard fires before the card.
  - The card is always asked.
  - One full call through the tool runner with a fake phone.
- `core/test/calls-hold.test.ts` checks keypad tones (generated and detected back), the key rules, menu
  parsing, hold-versus-person, music/speech/silence on synthetic audio, and simulated calls: menu → key →
  hold → a person picks up (out of band and in-band), and the hold limit.
- `core/test/calls-incoming.test.ts` checks whose ring is picked up (lookalike numbers, two numbers, a name only),
  when the window is watched, and the setting; the "calling in" tests in `calls-scheduled.test.ts` run whole
  simulated calls (Argus speaks first, a reminder and a call-back set, an "okay" not ending it, a hang-up as a
  normal end, a ring that stops first, every reason it can't pick up).
- `core/test/calls-real.test.ts` (opt-in, `JARVIS_CALL_MODELS=<models dir>`) runs the real voice
  models against a synthetic far end: the Google voice at telephone bandwidth, plus noise.
- `core/test/calls-routing.test.ts` pins what the model sees:
  - The tool list with phones connected.
  - The `call_and_talk` and `phone_call` text, including that the Android app ships the same `phone_call` text.
  - That `call_and_talk` doesn't change with the Calls setting.
- `core/scripts/call-routing-eval.ts` (`npm --prefix core run call-eval`) asks a running local model which tool
  it picks for each phrasing. It runs no tools.
- `android/.../CallRulesTest.kt` checks the phone-side number guard.
- `core/test/calls-scheduled.test.ts` checks calls to you: the tool (errors when off or without a number, the
  card, repeats), firing with a fake line (wake, briefing, reminder, check-in), every pre-dial check failing and
  the retry → notice path, no answer and voicemail, SNOOZE/CALL/REMIND/LIST/FOLLOW and their caps, the limit on
  offers to check in, `[Done: …]` notes and
  repeated actions, a late call skipped, Your number out of reach of the phone and the model, and `call_and_talk`
  unchanged. `calls-endrules.test.ts` checks the errand end rule and the self-talk guard.
- `core/test/reminder-calls.test.ts` checks reminders that call: what the reminder keeps, the card and its
  refusals, the local models' unchanged tool, the waiting call lined up, called off by each kind of answer,
  placed once, flagged late after a sleep, and kept through a restart. The call itself is a recorder there.
- Screenshots: `node desktop/dev/calls-shots.mjs` (vite and `mock-core.mjs` on spare ports, see the script).

No test dials a phone or plays sound on the PC.
