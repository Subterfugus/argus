---
title: On your phone
group: Devices
summary: The phone app: Argus away from the PC, plus what only a phone can do.
---

The phone app is a window onto the Argus on your main PC. You talk and type to the same assistant, with the same memory and the same chats. It also gives Argus things only a phone has: where you are, your texts and notifications, your contacts, and alarms in your pocket.

Pairing is in [First-time setup](guide:setup). The first time a phone is paired, the PC says once what that means: with Settings → Autonomy → Treat my phone like this PC on (it is to begin with), whoever has your unlocked phone can ask Argus for anything you can ask at the PC. Switch it off there, or open **Devices**, select the lost phone and choose **Revoke**.

## Reaching the PC

At home the phone finds the PC on your Wi-Fi. Away from home it needs a private link to it; Tailscale on both the PC and the phone does this, and the app points out when Tailscale is off. Remote access itself is switched on under Devices on the PC.

If the PC is asleep and you're on the same network, Home offers **Wake** to wake it up.

## Home

- **The sphere.** Tap to talk. Hold it for a moment to switch on always listening.
- **The box** to type in, with a paperclip for a photo, a file, or the camera.
- **Next up**: your next reminder, timer or event. A reminder that will phone you if you don't answer it says **Calls you if unanswered** under it.
- **Brief me.**
- **Parked here**, to save where the car is.

## Talking

- Tap the sphere, or use one of the quicker ways below.
- When a spoken reply ends in a question, the microphone opens again for a few seconds.
- **Always listening** works while the app is on screen. It switches off when you leave the app or lock the phone.
- With a Bluetooth headset connected, Argus listens through it. That's the phone's Settings → Voice → Headset mic.
- **Pausing mid-sentence is fine.** If what you said stops on a word like "for", "to", "and" or "the" ("Set my alarm for…"), the phone keeps listening and puts the two parts together before anything is sent. It waits like this at most twice. Tapping the sphere to stop sends it as it is, and a one-word answer to a question Argus just asked (“Text”, “Cancel”) goes at once.

## Alarms and timers

The phone sets these itself, straight away, whether or not the PC is on:

- “Set an alarm for 6:45”, “wake me up at 7”, “alarm at 6:45 tomorrow”, “set an alarm at 6:30 for work”.
- “Timer for 10 minutes”, “set a pasta timer for 12 minutes”.
- “Cancel my 7am alarm”, “turn my 7am alarm off”, “delete the alarm called gym”.

It answers in a few words (“Alarm set for 6:45 AM.”, “Timer, 10 minutes.”), out loud if you spoke. They go in the phone's clock app, and the PC hears about them at once, so they show on its calendar and Argus knows about them. If you already have an alarm at that time, it says so first; say it again to set a second one.

On a Samsung phone, the clock app doesn't let other apps switch an alarm off: “cancel my 7am alarm” opens your alarms in the clock app and Argus tells you to switch it off there. Until you do, it still rings, and it stays on the PC's calendar as set. The same goes when you ask on the PC.

Anything more than that goes to the PC as before: an alarm on another day or every weekday, an alarm said in the daytime without am or pm (“set an alarm for 6:30” at 10 am could be either, so Argus checks), “cancel my alarm” without saying which, a timer for a time of day rather than a length (“timer till 7:30”), or a second request in the same breath (“set an alarm for 7 and turn off the lights”).

## The quickest ways to ask

Each of these opens a small Argus sheet over whatever you're doing and starts listening at once (you feel a short buzz). You can talk straight away: if the PC is still connecting, what you said waits a few seconds and is sent when it's there.

- **The side key, pressed twice.** Set up once (below); Google stays your phone's assistant.
- **The side key, held**, or a swipe up from a bottom corner of the screen, if you make Argus your digital assistant (below).
- **The quick panel.** Swipe down and tap **Ask Argus**. Add the tile once from the phone's Settings → Permissions → Quick Settings tile, or with the pencil in the quick panel.
- **The app icon.** Press and hold Argus's icon for **Talk**, **Lights off**, **Lights on** and **Parked here**. Lights off and Lights on are sent to the PC straight away, with nothing to say. Drag one onto your home screen to make it a one-tap button.
- **The widget's mic**, and **Ask Argus** on the notification that keeps the PC connected.

After a quick answer ("Done, the lights are off") the sheet closes by itself a couple of seconds later. It stays open if the answer is long, shows a card, asks you something, or you've touched the sheet.

### Setting up the side key

Pick one:

- **Press twice** (Google stays your assistant): tap Side button in the phone's Settings → Permissions. That adds an **Ask Argus** entry to the app list and opens Android's settings. There, go to Advanced features → Side button, turn on Double press, choose Open app and pick **Ask Argus** (not Argus, which opens Home without listening).
- **Press and hold** (Argus becomes your assistant): the phone's Settings → Assistant → Default digital assistant opens Android's page (Apps → Choose default apps → Digital assistant app); pick Argus. Then in Android's settings, Advanced features → Side button → Press and hold, choose the digital assistant if your phone offers it.

### On the lock screen

The side key and the quick panel work without unlocking. While the phone is locked, Argus only sends:

- the lights (on, off, dimmer),
- alarms and timers,
- reminders for a time ("remind me at 5 to…"),
- "I parked here",
- the time, the date and the weather.

Anything else, or anything that mentions messages, files, money, your PC, calls, passwords and the like, asks you to unlock first and is sent as you said it once you have. That includes "call me at 4…" and a reminder that calls you if you don't answer. Approving a card also needs the unlock. The sheet never shows your earlier chats while the phone is locked. To switch this off: the phone's Settings → Assistant → Use on the lock screen.

Your PC checks this too, not only the phone. A request sent while the phone is locked can only switch the lights, set alarms, timers and timed reminders, save where you parked, and give the time and the weather. Argus doesn't use what it remembers about you, can't read your files, messages, email or calendar, can't use the web, your browser or the screen, and runs nothing that would ask you first, even with Treat my phone like this PC on. It can only see or cancel the reminders and timers set from the locked phone, not your others. If something slips past the phone's check, Argus answers "Unlock your phone for that." If your PC runs an older Argus that can't check this, the locked phone only sets its own alarms and timers, and everything else waits for the unlock.

## Without the PC

Some things work with no connection at all, and catch up when the PC is back:

- Your lists, and adding to them.
- “What's on today?” from the last calendar the phone saw.
- Setting and cancelling alarms and timers on the phone.
- “I parked here” and “where did I park?”
- Reading your recent chats, marked as a saved copy.
- This guide.

Messages you send while offline wait in the chat and go when the link returns. A message is never answered twice: if the phone has to send one again and your PC already has it, the phone tells you to check the chat rather than sending it once more, and one the PC turned down shows why, with **Send again** and **Dismiss**. Changes you made to lists and the calendar meanwhile reach the PC in the order you made them, even if the phone's clock is off.

Waiting items belong to the pairing you used when you made them. If you forget the PC and pair again, check the phone's Settings → **Outbox**. Cancel old shares and share them again with the intended PC. For list and calendar edits, use **Review changes** to see what to enter again. This also applies to older items whose destination Argus can't verify.

If the phone can't read a waiting file, it holds the whole message. Choose **Reattach** and select files with the same names in the same order, or **Cancel** the message.

## Approving things

When Argus needs your OK, the phone shows **Needs your OK** with Decline and Approve. Approving from a notification needs the phone unlocked. What a phone may approve is covered in [When Argus asks first](guide:approvals).

While Argus is using the PC's screen, or doing a job in its browser, the phone shows a notification with **Stop** (see [From your phone](guide:browser#from-your-phone)).

## What the phone gives Argus

Each needs its permission in Android, and nothing is read until you allow it. The phone's Settings → Permissions lists them, with a Grant button for each one that's off. For Location it also says whether Android gave Argus your precise or only your approximate position; “Make precise” asks for the precise one.

- **Notifications and texts.** Pick the apps under Speaking up in the phone's Settings. This powers “what did I miss?”, the phone digest, package tracking from shipping notices, and, if you turn it on, card and bank alerts for the [Money](guide:money) page.
- **Location.** For reminders at a place, weather where you are, and “near me”.
- **Contacts and calling.** So “call Sam” finds the number.
- **Texts.** “Text Sam that I'm on my way.” The phone shows the message for five seconds with Undo before it goes.
- **Alarms and timers** in the phone's own clock app.

## The widget

The home-screen widget shows what's next, a + to add a line to the list you used last, and a mic. To add it, tap Home screen widget in the phone's Settings → Permissions and confirm; or long-press your home screen, tap Widgets and pick Argus.

## The phone's Settings

Guide (this, at the top), Voice, Speaking up, Passwords (see whether the vault is open, and lock it), and the connection to your PC. Everything else is set on the PC.

## Updates

When the PC has a newer version, the phone app offers the update the next time it connects. Keep them on the same version: new features often need both.
