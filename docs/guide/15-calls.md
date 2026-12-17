---
title: Phone calls
group: Work for you
summary: Argus phones people for you, phones you, answers when you ring it, and replies to your texts.
---

Argus has a phone number: your Google Voice number. With it, Argus can make calls on your behalf, call you, pick up when you call, and answer texts. Setup is in [First-time setup](guide:setup); the switches are in [Settings → Calls for me](settings:calls).

Two numbers matter. **Argus's number** is the Google Voice one. **Your number** is your own mobile, entered in Settings. Argus only ever calls *you* on Your number, and only treats calls and texts *from* Your number as you.

## Calls Argus makes for you

- “Call the pharmacy and ask if my prescription is ready.”
- “Call Sam and tell him I'm running twenty minutes late.”

Give a number, or a name from your phone's contacts. Before every call Argus shows a card with the name, the number and what it's going to say. This is asked every time.

On the call:

- It says it's Argus calling for you. It never pretends to be you or to be a person.
- It sticks to the errand, then asks once whether there's anything to pass back to you.
- It can press keys in a phone menu and wait on hold, telling you when a person picks up.
- A banner on the PC shows the call, with **End call** and **Tell Argus** for passing it a note mid-call.

Afterwards you get the outcome and the full transcript in a chat. No audio is recorded.

Argus won't dial emergency numbers, premium numbers, short codes, or an international number you typed.

## Calls to you

On a call or a text to you, Argus talks with the personality you picked in [Settings → Personality](settings:persona). On a call to anyone else it stays plain and polite.

- “Call me at 7 tomorrow to wake me up.”
- “Call me at five to go over tomorrow.”
- “Call me in an hour and remind me about the oven.”

Argus sets the call straight away and says when it will ring, with no card: it can only ever call Your number. A call set without a card only brings its subject up when it rings: if it names something to do, Argus asks you on the call first and checks each step with you. A call you approved on its card does what it's for as soon as you pick up. See [When Argus asks first](guide:approvals#things-that-only-reach-you) for when it still asks.

A **wake-up call** doesn't take a sleepy “okay” for an answer: it ends when you say “I'm up”. If you don't pick up it rings again five minutes later, and if that fails too it sets an alarm on your phone.

On any call with you, you can say things like:

- “Remind me at six to ring the plumber.”
- “Add bread to the shopping list.”
- “Call me back in three hours.”
- “Call me tomorrow at nine so we can go over the move.”

Argus says times back to you so you can catch a mistake.

Reminders can call you too, when you don't answer them. See [Reminders, timers and alarms](guide:reminders).

If a call to you can't be made, or you don't pick up, or it goes to voicemail, the message still reaches you: Argus sends it to your phone (and shows it on the PC) with the reason, like “I couldn't call you: the PC's speaker was set to the call cable. Your reminder: do your AI assignment.” A wake-up call sets an alarm on your phone instead.

## Calling Argus

Turn on **Answer when I call**, then ring Argus's number from Your number. It picks up within a few seconds: “Hi, it's Argus. What can I do for you?” Ask about your calendar, reminders and lists, set new ones, or ask it to look something up. Say goodbye to hang up. A call can last up to ten minutes.

Anyone else who rings that number is left alone and goes to Google's voicemail.

This needs the main PC on, Argus running, and Google Voice signed in. Google Voice runs inside Argus, muted and out of sight; to see it, press **Open Google Voice** under [Settings → Calls for me](settings:calls), and close that window when you're done (the line stays up). Argus keeps an eye on the page: if it stops responding, Argus reloads it or opens a fresh one by itself, and a page left open for days is refreshed every few hours while nothing is ringing. If Argus still can't pick up, it tells you, and tells you again when it's working.

If you ring while Argus is already on a call, it calls you back when the line is free.

## What Argus will do on a call

Settings → Calls for me → On a call with you sets how much:

- **Reminders only.** Reminders, lists, follow-ups and calls back.
- **Look things up.** Also answers from the web, weather, your calendar and email. A lookup takes a moment; Argus keeps talking and comes back with the answer.
- **Look up and do.** Also carries out things on the PC and for you.

For doing things, it matters who placed the call.

### When you called Argus

There's no PIN. A caller's number can be faked, so a call *you* make only gets reminders and lookups. Ask for anything more and Argus says “I'll call you right back to do that”, hangs up, and rings Your number. A call it places can only reach your own phone, so that call is trusted.

### When Argus called you

- **Harmless things** are just done: “lock my PC”.
- **Things that reach other people** are said back and done on your spoken yes: “Call the restaurant and book a table for four at eight. Shall I?”
- **Dangerous things** are never done on a spoken yes. A card goes to your phone app and PC and waits ten minutes.

You can also say “do that after we hang up”. The result arrives as a notice. If you stop the task, the notice says so. Any steps that already finished still count, so check before asking again.

## Texting Argus

Turn on **Answer my texts**, then text Argus's number from Your number. It replies by text.

- “What's on tomorrow?”
- “Remind me at 6 to move the car.”
- “What time does the pharmacy close?”

A text is trusted as little as a call you made. Ask for an action and Argus rings you to do it. The exchange is kept in a chat called Texts.

Limits to know: a text sent while Argus wasn't running isn't answered later, and Argus only answers texts from Your number.

## Voices and limits

- Calls think with Claude Sonnet, for speed.
- **Longest call** in Settings sets the limit for errand calls.
- Call audio travels inside Argus's own browser window. Nothing plays through your speakers and your microphone isn't used.

## When Windows picks the call cable

Calls use a free virtual cable (VB-Audio Virtual Cable). When you unplug your speakers or microphone, Windows sometimes makes that cable your default speaker or microphone. Then sound goes nowhere and calls can't work.

Argus puts it back by itself: when the cable has become your speaker, it switches to the speaker you used last (or another real one) and tells you. It looks when it starts, every few minutes, and right before every call.

Your microphone is handled more carefully. Argus makes your real microphone the default again only when one is plugged in and no program is recording from the default microphone at that moment, so nothing starts hearing your microphone that wasn't already. Google Voice's window always uses the cable, never your microphone.

If it can't fix things (the cable isn't installed, or the cable is the only speaker), Argus tells you once, on your phone too, and [Settings → Calls for me](settings:calls) shows what's wrong until it's fixed.

If you pick the cable yourself (for a stream, say) and keep picking it, Argus switches back a few times, then stops and tells you once. It leaves the cable alone, across restarts too, until a real speaker is the default again.

Argus's own voice on the PC never listens to the cable while a real microphone is plugged in. If the cable is all there is, it tells you once that it can't hear you.
