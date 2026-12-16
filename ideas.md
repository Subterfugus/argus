# Ideas

Ideas saved to come back to. Items marked **Done in 1.3** shipped in Argus 1.3.0; the rest are still open.

## Still open

- **Email.** Summarise unread mail (Google or Outlook sign-in). Calendars shipped in 1.3 as private ICS links instead of a sign-in.
- **Triggers** ("tell me when this download finishes"). Repeating reminders and routines shipped in 1.3.
- **Lights: real-world check.** AiDot control shipped in 1.3 but was only tested against fake bulbs. Check rooms, colour and reconnects on the real lights, and whether the AiDot account returns room names.
- **Wake word in a real room.** The name-based wake word and double-check were measured with synthetic voices only.
- **Better local voices.** Option (c) below: a different local speech engine for the non-Michael voices.
- **Calibrate the wake word to your voice** in Settings.
- **Turn quiet hours on by voice.** There's no tool for changing settings from a chat yet.
- **Phones update themselves.** **Done in 1.4**: the main PC offers its bundled APK to paired phones (and its installer to paired PCs, which now install it by themselves when idle); the phone app shows "Update available".

### From the 1.9 audit (found, not built)

- **Pinned chats** that stay at the top of Conversations.
- **Phone home-screen widget:** the next reminder or event, a mic button, one-tap add to a list.
- **"Sending to Alex Smith… Undo"** for a few seconds before any text Argus sends from the phone.
- **Echo cancellation** in the desktop's microphone path, so follow-up listening and spoken barge-in work on speakers.
- **Listen in and take over a call** Argus is making.
- **Core status and a remove button for a queued message on the phone** when it was removed on the desktop (today the phone's turn clears after a 3-minute timeout).
- **Remember in-flight message ids across a core restart,** so a phone's resend after the PC restarts isn't answered twice.
- **Move a monthly reminder to another day** by voice ("move rent to the 3rd" only moves its time).
- **Security, for the owner to decide:** sign the installer (and check the signature in the laptop updater); keep stored keys with Windows DPAPI instead of plain files; make manual phone pairing type part of the PC's fingerprint; stop a paired device from setting the custom persona prompt, memories, or `llm.unload`; rewrite git history to remove a phone number and cloud account ids that were pushed before 1.9.

## Features

- **Done in 1.3.** **Stop the phone ringing by voice.** The ringing notification has a Stop button (`FinderStopReceiver`), but Argus has no tool for it. Saying "stop ringing" made Argus try `phone_shell`, which failed. Add a tool that stops it.
- **Done in 1.3** (repeats; triggers still open). **Recurring reminders and routines.** One-time timers and reminders already exist (`set_timer` and `set_reminder` in `core/src/timers.ts`). Still missing: repeating ones ("every weekday at 8, give me the weather and my day") and triggers ("tell me when this download finishes").
- **Calendar done in 1.3** (ICS links; email still open). **Calendar and email.** Sign in to Google or Outlook once. Argus can then read your schedule, add events and summarise unread mail. Feed this into the briefing that already exists (`core/src/briefing.ts`) rather than building a new one.
- **"What am I looking at?"** Link the existing `screenshot` tool to a question about the screen: explain an error, summarise a page, read a chart.
- **Done in 1.3.** **Phone app parity.** The phone app has only the sphere colour, not the themes, and it lacks Settle and the Settled group.

## User experience

- **Done in 1.3.** **Retry and edit.** Add "try again" on an answer, and fix a typo then resend a message.
- **Done in 1.3.** **Copy a whole answer.** Today only code blocks have Copy.
- **Done in 1.3.** **Drop or paste files and screenshots into the composer.** Drag a file in or press Ctrl+V on a screenshot, then ask "what's this error?" or "summarise this PDF". Right now the composer takes text only.
- **Done in 1.3.** **Command palette (Ctrl+K).** One box to jump to any chat, switch theme or sphere colour, open a setting, or start a new chat.
- **Done in 1.3.** **Starter prompts on Home.** One-tap prompts under the input that change with the time of day, such as "Brief me" in the morning and "What's left today?" in the evening.
- **Done in 1.3.** **A notification when Argus finishes while you're away.** Show a Windows notification when an answer or an approval is ready while the window is hidden; clicking it opens the chat.

- **Done in 1.3.** **Bring the briefing out of the tray menu.** "Morning briefing" exists (`core/src/briefing.ts`), but you can only start it from the tray menu. It never runs on its own, Home has no button for it, and the phone can't start it. Run it the first time you sit down at the PC each morning, and add a one-tap way to start it on Home and on the phone.
- **Done in 1.3.** **Show upcoming timers and reminders.** Argus stores them, but no screen lists them, so you have to ask. Add a small "next up" line under the sphere (for example "Call the dentist · in 40 min") with snooze and cancel, on the PC and the phone.
- **Done in 1.3** (Devices page). **A panel for the PC's stats.** `system.stats` collects them, but only the briefing reads them. Show which model is loaded, video memory in use, and CPU and GPU load.
- **Done in 1.3.** **An activity log.** Keep one timeline of everything Argus did across all chats: commands run, files written, texts sent. Offer undo where possible, such as restoring a file it changed. This makes it easier to trust it on Automatic.
- **Done in 1.3.** **Announcements are not spoken by default.** Today a reminder that comes due is spoken out loud on the PC. The default should be a silent notification, with speaking as a choice in Settings. Add quiet hours on top: overnight or during class, the wake word is off and phone notifications are silent.
- **Done in 1.3** (phone Home shows "Continue"). **Moving between devices.** After you ask the PC something and walk away, the phone opens that same conversation, so you don't have to find it.

## Voice

- **Done in 1.8:** the engine is now Google Cloud Text-to-Speech, Chirp 3: HD voices (`core/src/voice/google.ts`), which frees the GPU; it replaced Breeze TTS 2 (1.7). **Done after 1.6:** the engine was Breeze TTS 2, with each voice designed from a description; the notes below are about the Kokoro voices it replaced. Earlier, in 1.3: whole-sentence speech, natural persona wording, weak voices hidden. **Most speaking voices sound bad: flat, odd rhythm, unnatural delivery. Keep Michael (`am_michael`) exactly as it is.**
  - *What they are:* the stock voices that ship with Kokoro v1.0, the open-source local speech model, running through sherpa-onnx (`core/src/voice/engines.ts`, `VOICE_TABLE`). They are not custom-made. Their quality varies a lot, and Kokoro's own voice list grades most of them well below its best few. Michael is one of the better male voices. The default, George (`bm_george`), is not.
  - *Likely causes in our own pipeline, to check:*
    - Pronunciation comes from dictionary lookup only: the Kokoro lexicons, our extra word list, and a hand-written rule-based fallback for unknown words (`g2p.ts`). The espeak data that normally covers unknown words isn't kept (the `keep` list in `models.ts`).
    - How Argus is told to talk. The user noticed this one. The butler preset ("impeccably competent English butler with a dry, understated British wit") and the voice rule ("one to three short sentences of natural speech… Say numbers the way a person would") are both in `core/src/persona.ts`. The voice rule appears twice per turn, once in the system prompt and again in the context block. Clipped, mannered sentences can sound stiff even with a good voice. Test: have the same voice read (1) a plain, natural paragraph and (2) a typical Argus voice reply. If (1) sounds fine, the problem is the writing, not the voice, so loosen the voice rule and tone down the butler wording.
    - Speech is synthesized one chunk at a time, with the first chunk sometimes cut at a comma (`SentenceChunker` in `text.ts`; `maxNumSentences: 1`). Each chunk is said on its own, so the rise and fall across a sentence and the pauses between chunks can sound wrong.
  - *Fix options:*
    - (a) Make Michael the default and drop or hide the weak voices, keeping only ones that sound as good as Michael.
    - (b) Speak whole sentences, or two at a time after the first, so the intonation carries across.
    - (c) Try a better local speech engine for the other voices and compare them by ear side by side. Check what's current and its licence first.
  - Never change Michael's sound.
- **Done in 1.3** (wake word built from the name, speech double-check, quiet hours). **"Hey Argus" detection is unreliable.** The user thinks this should be an easy fix.
  - *Today:* a generic keyword spotter (sherpa-onnx `kws-zipformer-gigaspeech-3.3M`) listens for the sounds "HEY JA R VI S" (`KW_HEY_JARVIS` in `core/src/voice/frontend.ts`). It isn't trained on the phrase; only its threshold and boost follow the sensitivity slider.
  - *Bug:* the wake word is hard-coded. Renaming the assistant in Settings (persona name) doesn't change what it listens for.
  - *Rule: do NOT use a model trained on "hey argus" specifically* (for example openWakeWord's `hey_jarvis`). The user must be able to rename the assistant, so detection has to work for any name.
  - *Fixes that work for any name:*
    - Build the keyword from the persona name. The spotter accepts any phrase once it's turned into its sound pieces; `bpe.model` is already kept in the model folder for this. Rebuild the keyword file whenever the name changes. Show a warning for names that are hard to detect (very short or very common words).
    - Add a second check: after the spotter fires, run the speech recognizer that's already loaded (Parakeet) on the last ~2 seconds of audio and accept only if the name is actually in it. This catches false triggers and lets the spotter be more sensitive, so it misses less.
    - Optional: a better keyword-spotting model that still accepts any phrase, if one is available. Check what's current.
    - Optional: in Settings, the user says the wake phrase a few times to tune thresholds to their voice and microphone.

## Look and feel

- **Done in 1.3.** **The pages behind Home don't match it.** The Home page (sphere, dial, quiet command line) is great. Conversations, Memory, Coding, Devices and Settings look like an ordinary app by comparison and don't carry the theme. Bring Home's look into them: the theme's void backdrop and glow, thin dial-style lines and accents, the same restraint. The pages should feel like part of the same instrument, not a separate settings app. Review each page with screenshots in every theme before changing anything, and keep Void as the reference.

## Coding tab

- **Done in 1.3** (Reply and Summarise). **"Ask Argus" on a thread doesn't really do anything.** It sends "What's the status of my T3 thread …?" with only the thread's title and project name, not its id, then opens Conversations. Argus has to look the thread up again and repeats what the row already shows. It should do something useful instead: summarise what the agent did, reply to a waiting thread from here, or open the thread in T3 Code.

## Phone

- **Done in 1.3** (needs a real-phone check). **Argus can do much more on the phone without being the default assistant.** Google stays the default assistant so Google Home keeps controlling the lights.
  - *What actually breaks:* Android won't let an app open other apps from the background. Every phone tool that opens something (calls, texts, timers, alarms, opening apps and links, navigation) goes through `Launcher.start` (`android/.../tools/Launcher.kt`). When it can't open the app directly, it falls back to a "Tap to continue" notification. The only exemptions it uses are the default-assistant role and "Display over other apps".
  - *As seen on a phone (2026-11-18):* Android 17, with Google as the default assistant. "Display over other apps" is not granted (appops `default`, with a recent rejection). So every phone action ends in a notification.
  - *Fix part 1:* make "Display over other apps" the main route. It's already in the phone's permissions list ("Open apps from background"), but it isn't set up during pairing.
  - *Fix part 2 (likely needed):* apps targeting Android 15 or later (Argus targets 36) are only exempt through that permission while one of their overlay windows is visible. Before launching, `Launcher.start` should briefly add a tiny invisible overlay window, start the activity, then remove the window. This needs testing on the S24+.
  - *Fix part 3:* other ways to summon Argus without the assistant role. The Quick Settings tile already exists. Add a Samsung side-button double-press that opens Argus's listen screen (`dev.jarvis.app.action.LISTEN`) and a lock-screen shortcut, and explain them on the phone's Settings screen.
- **Done in 1.3** (AiDot; untested on real bulbs). **Argus controls the lights itself.** Argus would then not need Google for lights at all, and it would work from the PC by voice too. Options, best first:
  - The lights' own local network control, run from the always-on PC core: Hue bridge, LIFX, Govee, TP-Link Kasa or Tapo, WiZ. This is fast, works without the internet, and needs no Google.
  - Google Home APIs on the phone: these control anything already linked to Google Home, whatever the brand, with the user's permission. Check the current availability and sign-up first.
  - Home Assistant, if it's ever set up.
  - **Brand: AiDot** (formerly Linkind, made by Leedarson). AiDot has no published local API, but it has been reverse-engineered:
    - Home Assistant has an official AiDot integration (https://www.home-assistant.io/integrations/aidot). It signs in to the AiDot cloud once with the app's email and password plus the country, and gets the device list there. Control then runs over a persistent local TCP connection to each bulb, with live state updates. Features: on/off, brightness, colour temperature and RGBW where the bulb supports them. Officially listed models: A19 and BR30.
    - The protocol lives in the `python-aidot` library. There is also a community integration (BrightlyTechnologies/hass-AiDot) that finds bulbs with UDP broadcast.
    - Plan for Argus: port the `python-aidot` protocol to the Node core. That means signing in to the cloud once from Settings, with the password kept on this PC only (like the Brave key, never in settings), caching devices and keys, then using local TCP for control. Tools: `lights_list`, `lights_set` (on/off, brightness, colour, temperature; by room or name), and maybe scenes.
    - Check the library's licence and the exact protocol (encryption, keys from the cloud) before porting.
    - Fallback: the Google Home APIs, since the bulbs are already in Google Home.

- **Done in 1.3.** **Share to Argus from the phone.** Add the Android app to the share menu for text, links, screenshots and PDFs. From the share menu you could say "summarise this", "remind me about this tonight" or "save it for later", so you can capture things from anywhere in two taps.
