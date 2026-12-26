---
title: What's new
group: Under the hood
summary: What each version added, newest first.
---

## 1.24.0

- **Eclipse is now the main window.** Switch pages along the top. Keep **Original Eclipse** or pick one of seven colours for the ring, glow and voice waves in [Settings → Appearance](settings:appearance/Theme).
- **[Talking over Argus](guide:voice#talking-over-argus)** works while Argus is thinking or speaking. Turn on **Echo cancellation** and **Talk over Argus** in [Settings → Voice](settings:voice), then say “stop” or start your next request. Argus also listens for pauses and corrections as you speak.
- **“Carry on”** resumes the part of a spoken chat reply that was ready when you interrupted. Argus turns its volume down as you speak and adapts to your pauses. You can also [set up a speaker profile](guide:voice#speaker-profile) and [check voice timings](guide:voice#voice-diagnostics) on each PC.
- **[Quick spoken answers](guide:talking#quick-commands)** cover the local time, date, simple maths, percentages and unit conversions without asking a model.
- **Earlier spoken replies.** Argus starts reading a clear phrase while the rest of the answer is coming in. If you’re waiting more than two seconds, the PC can [let you know it’s thinking](guide:voice#sounds). Try “Turn off the desk lamp” or “Add apples to my shopping list” for two new voice shortcuts.
- **[Models by task](guide:models#models-by-task)** lets you choose a model, effort and backup for five kinds of work. Try an example or type your own in [Settings → Models](settings:models). Turn the switch on when you’re ready to use your rules.
- **Faster chats.** Long conversations open on the latest messages. Scroll up to load older ones. After reconnecting, the phone can fetch only new replies when the earlier messages are unchanged.
- **A lighter Home screen.** Argus loads other sections as you need them. Eclipse prepares the terrain in the background.

## 1.23.0

- **[Saved logins](guide:passwords), without Proton Pass.** Sign in to a site in the built-in browser and press **Save**, or add a login in [Settings → Passwords](settings:passwords). After that, “log me in to…” works with nothing else to set up, one-time codes included. Argus still asks first, and the AI never sees the password.
- **A key button in the browser.** On a site with a saved login, it fills the form for you to send.
- **Proton Pass is optional.** It works as before, for sites Argus has no login of its own for.

## 1.22.2

- **Eclipse has its mountains and dots back.** The land has its first shape again, drawn in crisp dots. Far mountains now rise slowly from behind the horizon instead of popping up, and the scene fades in when you open Argus.

## 1.22.1

- **Eclipse is sharper and smoother.** The land, light and sky are cleaner, without the swirls and hazy patches. It now moves at your screen's full speed while you use Argus, and slows down when you don't.
- **Eclipse has its own top bar.** Every page is a word along the top right, one click away, with a light under the one you're on. Search, this guide and the keyboard shortcuts are small icons beside them. If this PC has a local model, a chip icon shows it and unloads it. The pages line up around the eclipse, with bigger titles and more room. Classic hasn't changed. See [Eclipse themes](guide:welcome#eclipse-themes).

## 1.22.0

- **More room on PC.** Open **Sections** on any page to switch, or pin the navigation rail for one-click access. Hide the chat list to focus on a conversation. Settings and Guide open one group at a time, and search still covers every group.
- **Activity, Calendar and Money.** Reminders are grouped by day. Look under **More** for Errands, Watchers, Goals and Automations. The layers icon opens Linked calendars. In Money, review flagged charges for the month or open **…** to import a statement or review all months.
- **Memory, Coding and Devices.** Browse memories by type, see coding threads that need you first and expand **System resources** when you want to check this PC. In Browser, open an Ask chat in Conversations.
- **Eclipse.** Choose a voice-reactive 3D landscape in [Settings → Appearance](settings:appearance/Theme). Classic stays on by default. You can also try Eclipse from a one-time invitation in the main window. See [Eclipse themes](guide:welcome#eclipse-themes).
- **Home on PC.** The dots in the sphere move with your voice and Argus’s reply. Hold the waveform button to talk, or type in the box. Open **Sections** at the top left to see or unload a local model.

## 1.21.1

- **Signing in to Claude again.** If Claude signs Argus out during a chat, Settings → Models shows a Sign in button straight away. Before, the Claude row kept saying “Signed in” and gave you no way to sign in. The same goes for Codex: Argus now asks ChatGPT whether its sign-in still works, instead of only checking that a sign-in file exists.
- **New GPT models show up.** The Codex model list comes from Codex itself and stays current, so new models (GPT-6.3 Astra, for one) appear in the model pickers. Before, Argus kept the list from the last time it used Codex.

## 1.21.0

- **Activity.** Recent actions fill the page. Expand a row for details, Undo or Open chat. Search history or choose a source. Repeated alerts stay together. The main PC shows recent coding requests and a shortcut to fix a disconnected microphone.
- **[Calendar](guide:calendar-mail).** See the week across the window, including overlapping events and phone alarms. Switch between Day, Week and Month or show just the calendars you need.
- **[Money](guide:money).** Pick a day on the spending chart, search the register or review uncategorized charges. Budgets and bills have their own tabs.
- **[Microphone & speakers](guide:voice).** Check your input level, test the microphone and choose what Argus does if your preferred mic disconnects.

- **[Automations](guide:reminders#automations).** Ask Argus to act when a download finishes, an app comes to the front, a game starts, you arrive or leave, an agent changes state, or new mail arrives. Open **Activity → Automations** on the main PC to preview rules, see what ran and make changes.
- **Chats.** Edits use the chat's current model. You can follow up on a browser answer when another model takes over. Opening a chat after a phone message shows the earlier conversation too.
- **Sending.** If the desktop loses confirmation, you can return to the draft and retry it. The [phone's Outbox](guide:phone) lets you review items that can't go through. Pending messages and edits stay with the PC you paired with.
- **Reminders and calls.** Changing the hour keeps an every-other-week reminder on the right week. Paused timers remember edits, and a phone snooze survives a dropped connection without ringing twice. Queued follow-ups can resume after a restart. Stopped call tasks report that they stopped.
- **Mail.** Argus catches up on busy inboxes and retries messages it couldn't read. You can page through results across accounts and ask about a past day without including today's mail.
- **Settings and backups.** Failed settings changes roll back. After a [restore](guide:backups), Argus tells you if paired devices or remembered approvals came from the backup.

## 1.20.0

### Jarvis is now Argus

- **A new name.** The app, the phone app and everything they say are called Argus now.
- **Say “Hey Argus”.** The wake word changed. Once Argus is listening, a request that starts with “Jarvis” is still understood.
- **Everything carried over**: chats, memory, settings, sign-ins, reminders and paired devices. Argus keeps its old folders on this PC, so they still say Jarvis (Documents → Jarvis, for example). See [First-time setup](guide:setup#if-you-had-argus-when-it-was-called-jarvis).
- **Your phone stays paired.** After its update the app is called Argus on the home screen.
- **A pinned taskbar icon may need pinning again.** If the old one stops opening Argus, unpin it, open Argus from the Start menu, and pin that.

### Setting up

- **Clearer about what's needed.** Setup, and Finish setting up at the top of Settings, say what Argus needs (a Claude or ChatGPT sign-in) and mark everything else as optional, with Skip for now on the optional steps. See [First-time setup](guide:setup).
- **Two notes, once each.** The first time you open Argus it says that it acts on its own with a top model, files included, and where to change that. The first time you pair a phone or another PC, it says what whoever holds that device can do. Each shows once and never again. See [When Argus asks first](guide:approvals).

## 1.19.2

### Phone calls

- **No more Google Voice window beside Argus.** Argus's phone line ran in a Brave window of its own, which came back whenever you closed it. It now runs inside Argus, muted and out of sight. It needs one more sign-in: [Settings → Calls for me](settings:calls), then **Move into Argus**. Sign in to Google in the window that opens; that window and the Brave one then go away by themselves. Calls and texts keep working the old way until you do. See [Phone calls](guide:calls).

### Browser

- **Argus waits for a slow Chrome.** On a busy PC, when Argus's Chrome took longer than 25 seconds to start, Argus gave up and told you to close a window that was its own. Now it waits up to a minute, then says Chrome is still starting, and your next request carries on with the same one. See [Argus's browser](guide:browser).

### On your phone

- **Changing an event no longer adds an alert.** An event with no alert opened in the phone's editor on “15 min”, so any change to it gave it a 15-minute alert. It now opens on the alert it has. See [Calendar and email](guide:calendar-mail).
- **The home-screen widget shows only what's really next.** It could show a timer you had cancelled, or another app's scheduled notification as an alarm.

### Money

- **Paying a credit card isn't spending twice.** A card paid from your bank account was counted as spending on top of what you bought with it. It no longer is.
- **Card refunds lower your spending.** Returns and credits on a card statement were kept as income.
- **Other currencies stay apart.** Money spent in another currency was added to your total as if it were your own. Ask what you spent, and Argus names it separately.
- **More files import, and faster.** Statements saved as Unicode text used to import nothing, and accented letters now come through. A very large statement takes about a quarter of the time. See [Money](guide:money).

### When Argus restarts

- **Notices from the start are shown on the PC.** A reminder missed while Argus was off, or “Restored from a backup”, could be said before the window was ready and never seen.
- **An emptied database is noticed.** If Argus's data file was ever wiped to nothing, Argus began again as if new. It now says so and offers your newest backup. See [Backups and fixing things](guide:backups).

## 1.19.1

Fixes only: fourteen bugs found in a review of 1.19.0, what a second look at each fix turned up, and one more in the voice.

### Talking, timers and reminders

- **Quiet hours always stop always-listening.** “Quiet for an hour” left it on. Now quiet hours starting, however they start, switch it off without a sound, and it stays off when they end. See [Talking and typing](guide:talking).
- **A length is read whole or not at all.** “Timer 1h30m” used to set 30 minutes, and “remind me in twenty five minutes” five. Now “1h30m”, “an hour and a half”, “an hour and a quarter”, “1.5 hours”, “a day and 2 hours” and “about 10 minutes” are read properly, and one Argus can only half read (“an hour fifteen”) is asked about instead of being set as the part it understood. The phone does the same. See [Reminders, timers and alarms](guide:reminders).
- **Repeats mean what you said.** “Every other hour” was every other week and “Monday through Thursday” was Monday and Thursday. Those are right now, and so are “every weekday and Saturday”, “every evening at 7”, “at half past 8”, “every first Monday” and “every half hour”. A repeat Argus can't keep (one with an exception or an end date, two times, a time like 25:30) is explained instead of being set wrongly, and for “every 2nd Tuesday”, which can mean two things, Argus asks or tells you which one it took.
- **A paused repeating reminder changed to Once goes off at its time.** It used to stay paused with no way to resume it. Activity now shows Resume for anything paused.
- **A routine that promised to get back to you reports its own answer,** not whichever reply finished first in that chat, and one that was stopped or failed no longer says it's done.

- **Argus no longer gets stuck “speaking”** after a reply when the app's word that the sound had finished went missing. It carries on two seconds after the sound should have ended.

### Phone and PC in step

- **Changes made on the phone with no connection arrive in the order you made them.** Adding milk and ticking it off in the shop left it unticked on the PC, and renaming two days of a repeating event kept only the first. Now each change lands, even if the phone's clock is off, and a change made on the PC in between still wins when it really was the later one. See [On your phone](guide:phone#without-the-pc).
- **A repeating event keeps its changed days when you move it.** A day you had renamed or given another time now moves with the rest when you move the event to another day; a day you had moved to another day yourself stays where you put it. An event with an end date keeps the same number of days.
- **A message is never answered twice.** If the phone sent one again after a dropped connection and Argus had restarted in between, it ran twice. Now the PC remembers each message for two days. If Argus stopped partway through one, the phone says to check the chat, and a message the PC turned down shows why, with **Send again** and **Dismiss**.
- **Messages sent in the first seconds after Argus starts** no longer push out the ones that were waiting from before.

### Backups

- **Restoring a backup doesn't repeat what was already done.** Messages that were waiting when the backup was made come back on hold in their chat, on the PC and the phone, with **Send** and **Skip** (ones left alone go after three days). Routines, calls to you and reminders that call you that were already due aren't done again. One notice, “Restored from a backup”, says what was held and where; on the PC it has an **Open chat** button when the held messages are all in one chat. See [Backups and fixing things](guide:backups).
- **Restoring an older safety copy brings back its mail and pairing files.** Making the newer safety copy could delete them first.

### The browser's Ask panel

- **A question stays about the tab you asked it from,** even if you switch tabs while it waits. If that tab has gone to another page, Argus says so; if you closed it, Argus asks whether you mean the page you're on now. A waiting question now shows in the panel. See [Argus's browser](guide:browser).
- **Stop no longer stays up after a finished reply,** and the panel keeps its chat when the connection drops.

### Money

- **Argus asks instead of guessing which way a statement's amounts go.** When a file doesn't say whether its amounts were spent or received, nothing is imported until you answer **Spent** or **Received** for one row it shows you. A wrong answer is fixed by importing the file again with the other one. See [Money](guide:money).
- **Imports no longer lose or double charges.** Two accounts (or a bank, month after month) reusing the same transaction numbers keep every charge, charges in different currencies are kept apart (except a card used abroad: the pending charge in the other currency and the one that posts in yours are one charge), a pending charge becomes posted when a later file says so (also after a tip or a fuel pump's $1 hold), and an older file never adds it again.
- **A receipt in euros or pounds is stored in that currency.** It used to be stored as dollars.
- **Rows that can't be read are counted, not guessed.** A date like 13/13 or an amount like “N/A” used to be stored as something else. The message after an import says how many rows were left out.

## 1.19.0

### A browser inside Argus

- **Argus has its own browser now, built into the app.** It's a page of the main window: **Browser** on the rail, Ctrl+K or the tray. It has tabs and an address bar, you can browse in it yourself, and Argus reads and works in its tabs from the inside: it never moves your mouse, types on your keyboard, pulls a window to the front or changes the page you're on. It works out of sight while you're elsewhere (a blue dot beside **Browser** on the rail says so), and closing the window doesn't stop it. See [Argus's browser](guide:browser).
- **Ask about the page you're on.** **Ask Argus** at the end of the address bar (or Ctrl+J) opens a chat beside the page. “Summarize this”, “what's the catch?” or “book it for Friday” need no address: Argus knows which tab you mean, works in it while you watch, and asks for your OK right there in the panel.
- **You can watch Argus work.** The tab it's in shows a blue dot instead of its icon, a line under the address bar names the job and the step it's on, and a blue ring flashes round what it's about to click or type in. **Take over** stops it at once; **Hand back** lets it carry on.
- **Quicker and surer on real sites.** Argus fills a whole form in one go instead of a field at a time, uses keys (Escape to close a pop-up, the arrow keys for suggestions) and menus that open when you point at them, works inside the parts of a page that come from elsewhere (cookie choices, booking and payment boxes), notices what a click opened, and stops waiting as soon as a page settles.
- **What you type in password and other private boxes stays private.** Argus sees only whether such a box is filled, never what's in it: not when it reads the page, not in a picture of it (each private box is covered), and not when you press “show password”. While Argus uses your screen for an app, the browser is left out of its pictures. See [Argus's browser](guide:browser#passwords-and-other-private-things-you-type).
- **It looks like an ordinary browser:** soft greys, rounded tabs and address bar.
- **Following a browser job from your phone.** While Argus works in the browser on your PC, the phone shows a notification with the step it's on and a **Stop** button, and the same line sits at the top of the Argus app. The job's line in the chat names the step too. See [From your phone](guide:browser#from-your-phone).
- **Website requests never use your screen.** “Use my screen” is only for apps now; anything on the web goes to the browser.
- **Safer and steadier (found in a review).** Argus asks before pressing a key outside a text box (sites use them as shortcuts), never copies from a private box, and keeps card expiry dates and split code boxes private. Sign-in windows a site opens follow the browser's rules. Closing a tab asks when its page has unsaved changes. Research stays out of your tabs, and Take over also stops a Proton Pass sign-in. Back and Forward can't be blocked by a site, new tabs say “New tab”, and the address bar keeps up with web apps.
- **Sign in to sites there once.** It keeps its own sign-ins, apart from Brave or Chrome. If a site (Google's sign-in, for one) won't let you sign in inside an app, switch off **Use the built-in browser** in [Settings → Browser](settings:browser) and Argus uses Argus's Chrome as before.

## 1.18.2

### Lighter on your PC

- **Argus uses much less memory.** Speech recognition, the biggest part, is now loaded only when you might talk to Argus on the PC (“Hey Argus”, push-to-talk, a phone call, always listening) and let go 10 minutes after it was last used. Hidden windows give their memory back, and the processor and graphics meters on Devices run only while that page is open.
- **The first push-to-talk after a quiet spell** may take about a second longer to show your words while speech recognition loads. “Hey Argus” still answers straight away.
- **Argus's Google Voice window keeps one tab.** Before, a second copy of Google Voice was often left open after Argus restarted.

### Calls

- **Calls you make to Argus are heard again right after it starts.** Since 1.18.0, for a few hours after each start Argus could pick up your call and then hang up without hearing you. It now makes sure its Google Voice page is ready for a call's sound after every start.

## 1.18.1

### Small fixes on the PC

- **The calendar's month view is easier to read.** Times are shorter (“7am”, “3:30pm”), so more of each title fits. In a small window the times step aside and only the titles show; the week view and the tooltip still give the time.
- **An alarm's details say each thing once.** A phone alarm no longer repeats that it rings only on the phone, and it says “in the clock app on Sam's phone” instead of “Sam's phone's clock app”.
- **Activity doesn't say “Nothing set” while Argus is starting or offline.** It waits until it knows what's coming up.
- **Esc cancels a new reminder** on Activity, as it already did for Money's forms.
- **A message you send always scrolls into view.** If you had scrolled up in a long chat, the chat now goes back down to your message and the reply.
- **A long chat title** shows in full when you point at it.
- **The message box stays still while Argus answers.** The note “What you send now waits…” used to push it up when a reply began and drop it back at the end.
- **Attached files no longer squash the message box.** With files attached, the box for your words is full width under them again.
- **Notices on a chat sit above the message box**, so they don't cover the mic, Stop or Send while they're up.
- **The model list's search box keeps its size** when the list is long, so no model hides under it.
- **Esc cancels editing a message** even when you've tabbed to its Cancel or Send buttons.
- **Settings search says what to do when nothing matches**: try other words, or look in this guide. “Dark mode” and “theme” now find Appearance.
- **Tidier Settings rows.** Email & calendars' working hours fit in a small window, the Default model picker is as wide as the other choices, and the VB-CABLE row in Calls for me says “Installed” instead of a second “Ready”.
- **Memory and Devices are as wide as the other pages.**
- **When Argus can't start, you can read why.** The banner's advice (“Restore a backup to start again”) is no longer cut off, the popup names the problem above its buttons, and a new chat no longer promises that Argus will reconnect by itself.
- **Setup fits a small window.** In a short window the sphere is smaller, so each step's choices show without scrolling, and the phone step puts the pairing code beside its steps.
- **Activity says when it's waiting for Argus.** If Argus is slow to start or can't start, Activity says so after a few seconds instead of showing grey placeholder lines.
- **Try again closes a message you'd opened to edit but not changed.** The reply is being redone, so the untouched box is put away. If you'd already changed the words, the box stays open with your changes, and Send works again when the reply ends.

### Clearer messages

- **When Argus can't answer, it says what to do.** A usage limit, a dropped internet connection, a busy service, a chat grown too long or a signed-out account each get one plain sentence with the next step (“Until then, pick another model for this chat”, “Check this PC's internet connection”). The service's own error text is no longer shown or spoken; it stays in Argus's log. On the phone too, the sentence shows once, not again in red.
- **“Argus”, not “core”.** The banner, the tray, the chat box and Settings say “Connecting to Argus”, “Argus can't start” and **Restart Argus**. Settings → System calls the part behind the window “Argus's engine”.
- **Notices without error codes.** A routine, a daily backup, a price or package check, or the voice that fails now says what happens next (it tries again, or where to fix it) instead of quoting the error.
- **Sign-in lines in Settings → Models** say “Claude Code isn't installed yet. Sign in to install it” instead of naming programs and commands.

### On your phone

- **Typing on Home with the keyboard up** keeps your question and Argus's answer in view. Before, the answer could be hidden under the keyboard until you closed it.
- **Weather alerts on the phone's weather card**, as on the PC, with severe ones in red.
- **Next up says “Calls you if unanswered”** for a reminder that will phone you. See [Home](guide:phone#home).
- **Cancelling an alarm on a Samsung phone says what really happens**: Samsung's clock only opens its alarm list, so Argus now tells you to switch the alarm off there instead of saying it asked for it to be turned off.
- **Chats show the model's name** (“Claude Sonnet 5.5”), and a chat from a moment ago says “Just now”.
- **Easier to read at large text sizes**: the weather's days stay on one line, the Location row in the phone's Settings keeps its button on one line, and every permission there has its own icon.
- **Long pages fade at their edges** where there's more to scroll to, on Home, chats, lists, the calendar, Settings, the Guide and the Argus sheet.
- **Lists**: the add box and New list line up with the page; an empty list says you can just ask (“Add milk to my shopping list”).
- **The Argus sheet keeps the answer's words in view.** When an answer comes with a card (the weather, a stock), the sheet scrolls down to the words under it as they arrive, instead of leaving them below the card. Scroll it yourself and it stays where you put it.
- **Approval cards fit at large text sizes**: “Needs your OK · Computer task” wraps to a second line instead of being cut off.
- **Two quick taps on Back no longer leave a blank screen.** Before, the second tap could go past Home and leave an empty window that only a swipe back to the home screen got out of.
- **Home's top row at large text sizes**: with a chat open, the PC's name shortens so Settings keeps its full-size button.
- **Lists show what you just added.** An item added from the box scrolls into view, even with the keyboard up. Back while editing an item or naming a list cancels that first.
- **A chat stays at its end when the keyboard opens**, so the last answer isn't hidden under the message box.
- **A new calendar event no longer loses what you typed.** The keyboard's key after the title used to land on the All day switch, so the next space flipped it; it now closes the keyboard. A box you tap comes fully into view above the keyboard, Notes included.
- **The keyboard's key does the obvious thing**: Done renames a chat, and pairing by hand goes Next through the boxes and Done on the last.
- **The home-screen widget can be added from the phone's Settings → Permissions → Home screen widget**, and Samsung's Add dialog now shows what it looks like instead of “Couldn't add widget”.
- **Reminders and approval cards are no longer folded under “Connected to your PC”** on phones that keep each app's groups apart.
- **Out of reach, the chat list says it's a saved copy** (“Saved on this phone, 2:08 PM”), as each chat already did.
- **When Argus cancels a phone alarm from the PC** and Samsung's clock only opens its list, the alarm stays on the calendar as set and Argus says to switch it off there, instead of calling it cancelled.

## 1.18.0

### Everyday requests, done at once

- **Quick commands.** “Lights off”, “normal lights”, “lights blue”, “lights to 40 percent”, “timer 10 minutes” and “remind me at 4 to call Sam” are done straight away, without waiting for the model, and answered in a few words: “Lights off.” Typed or spoken, on the PC, the phone and a paired laptop. Anything longer, a question, or a time that could mean morning or evening still goes to the model. See [Quick commands](guide:talking#quick-commands).
- **“Lights off” works first time** when you don't name a room: every light changes. Before, Argus often had to look up your lights and try again, which took several seconds.
- **Shorter answers, especially spoken ones.** When Argus has done what you asked, it says so in one short sentence, and gives detail only when something went wrong: no explaining a first try that failed when the second worked, no “Sources: none” under a light switch. A question back is short too (“For what time?”).
- **Replies start sooner after a quiet spell.** When you open Argus on your phone, come back to the PC, or say “Hey Argus”, Argus gets Claude ready while you're still talking, so a reply's first words come about half a second sooner.

### On your phone

- **Alarms and timers are set by the phone itself**, with or without the PC: “set an alarm for 6:45 am”, “wake me up at 7”, “timer for 10 minutes”, “cancel my 7am alarm”. It answers in a few words, and the PC still puts them on its calendar. In the daytime say am or pm (“6:30 pm”); without it the request goes to the PC, which checks which you meant. See [Alarms and timers](guide:phone#alarms-and-timers).
- **It no longer cuts you off.** It waits a little longer for you to finish, and when you stop on a word like “for”, “to”, “and” or “the” it keeps listening and joins the two parts.
- **Ask from the lock screen.** The side key and the Ask Argus tile open Argus without unlocking. The lights, alarms, timers, timed reminders, “I parked here”, the time and the weather go straight through; anything else, “call me at…” included, waits until you unlock. Your PC enforces the same limits, even with Treat my phone like this PC on. To switch it off: the phone's Settings → Assistant → Use on the lock screen. See [On the lock screen](guide:phone#on-the-lock-screen).
- **Lights off and Lights on** as one-tap buttons: press and hold Argus's icon, or drag them onto your home screen.
- **Ask Argus on the side key, pressed twice**, while Google stays your assistant: tap Side button in the phone's Settings → Permissions, then pick Ask Argus under Double press. See [Setting up the side key](guide:phone#setting-up-the-side-key).
- **The Argus sheet closes by itself** a couple of seconds after a short answer.
- **A short buzz when Argus starts listening**, also the first time the sheet opens.

### Calls

- **Calls work again when Windows picks the call cable.** With your speakers or microphone unplugged, Windows could make the call cable your default speaker, and every call failed. Argus now switches back to a real speaker by itself and tells you. It puts your real microphone back too, but only when no program is recording at that moment, so nothing starts hearing your microphone that wasn't already. If it can't fix things, it tells you once, on your phone too, and Settings → Calls for me shows the problem. See [When Windows picks the call cable](guide:calls#when-windows-picks-the-call-cable).
- **Argus's voice on the PC no longer listens to the call cable** while a real microphone is plugged in, and says so once if the cable is all there is.
- **A call to you that fails still delivers its message.** If Argus can't call you, you don't pick up, or it goes to voicemail, the message goes to your phone with the reason.
- **Picking up your calls is more dependable.** If Argus's Google Voice window stops responding or goes blank, Argus reloads it, or opens a fresh one, by itself, and only tells you it can't pick up if that didn't help. A window left open for days is refreshed every few hours while nothing is ringing.

### Fewer cards

- **Things that only reach you are just done when you ask**, on any model: “call me at 4 and tell me to…”, a reminder that calls you if you don't answer, and locking the PC. Argus tells you what it set. It still asks after reading a web page or an email, for a request from a paired laptop or made on a phone call, and in the stricter modes. See [Things that only reach you](guide:approvals#things-that-only-reach-you).
- **A call set without a card doesn't act on its own.** When it rings, Argus brings up what it's about, and if that's something to do, it asks you on the call first and checks each step with you. A call you approved on its card works as before.

### Smaller fixes

- **Alarms:** Argus says the day an alarm really rings (today or tomorrow), leaves off a label that only repeats the time (“Alarm for tomorrow”), and answers “what's my alarm set to?” for alarms it set.
- **Reminders:** “today at 5” said after 5 is no longer quietly set for tomorrow: Argus asks. “At like 2:30”, “in a half hour” and “due Friday at 11:59 pm” are understood.
- **Directions from your home address** work when the map doesn't know the house number: the route starts from your street, Argus says so, and the Google Maps link uses your full address.
- An unfinished request like “call me at 4 and tell me to…” gets a question back, not a confusing “I haven't done anything new this turn”.
- A note that a coding agent finished no longer brings the agent's own words into an unrelated reply.
- An answer to your text is never sent twice when the PC is busy; research never reads one of your never-open pages (like Gmail) that a site sends it to while it's reading; a light changed just as it reconnects shows the new brightness straight away.

## 1.17.5

- **Times you say are read right in more cases.** "12 tonight" and "midnight tonight" are midnight, not noon or this morning. "The middle of the week" is never a day already past, and "mid next month" is the middle of it, not the whole month.
- **Argus picks up your call** even when Google Voice shows your number split over two lines. Before, it could leave your own call to ring through to voicemail.
- **"That’s all" ends a call** however your phone's keyboard writes the apostrophe.
- **More card and bank numbers are kept safe.** When Argus uses your screen, it asks before typing a card number that has other digits next to it (like the security code). My details also refuses IBANs written without spaces, and card numbers with an expiry or security code after them.
- **Smaller fixes:** Swiss prices like "CHF 1’299.00" are read right by price watchers; a UPS number is no longer also tracked as DHL; "eating out" counts as dining however it's typed; Study never schedules a card more than 100 years out; research's never-open list can't be got round with a dot at the end of an address.
- Under the hood: over 170 new tests that each try thousands of generated cases, and proofs of the rules that decide when Argus asks first and which addresses it refuses to fetch.

## 1.17.4

- **Calls and texts to you use your personality.** Before, they only used its name.
- On a call Argus places to you, "never mind" or "it's nothing" now ends the call cleanly. Before, it went quiet and then asked whether you were still there.

## 1.17.3

- **Your own messages in a chat on the PC are in a rounded bubble on the right again.** The lines between one exchange and the next are gone.

## 1.17.2

- **The list of chats on the PC looks as it did before**: each chat is a rounded row with its title, and under it the model and how long ago it was used. The lines between rows are gone.

## 1.17.1

- **Conversations on the PC are back in the sans font**, and so is every reply on Home and in the popup. What Argus did for a reply shows as chips again, each with a tick when it worked and a cross when it failed.
- **Settle is its own button on a chat's row again**, beside the “…” menu.

## 1.17.0

- **This guide.** On the PC (F1, or Guide at the foot of the rail) and in the phone app's Settings. Argus reads it to answer “how do I…?”.
- **Research on Claude Opus**, at high effort, with longer time limits. See [Research](guide:research).
- **Research can read in Argus's Chrome**, signed in as you, in a background tab of its own. It only reads, lists the pages it opened, and has a never-open list you can edit.
- **Claude's own web search** for requests Claude answers and for typed requests. See [Looking things up](guide:lookups).
- **On a call with you**, Argus can look things up and do things. A call you make gets a ring-back before anything is done, in place of a PIN. See [Phone calls](guide:calls).
- **Answer my texts.** Text Argus's number and it replies.
- Argus tells you when it can't pick up your calls, and calls back when you rang while it was busy.

## 1.16.0

- **Calling in.** Ring Argus's number from your mobile and it answers.
- **Reminders that call you** when you don't answer them.
- New calls and follow-ups can be set while on a call.
- A setting to quiet coding-agent notices, and switches for five other kinds of notice.
- Reminder notices on the PC have “In 10 min” and “Got it”.

## 1.15.0

- **Sign-ins with Proton Pass.**
- The phone app got always listening, a Stop notification while Argus uses the PC's screen, and pictures from tools in the chat.
- The browser works in tabs that aren't on screen.

## 1.14.0

- **Argus's Chrome**: a Chrome of its own that you sign in to.
- **Using your screen**: the mouse and keyboard in any app.
- **Always listening**: hold the sphere.

## 1.13.0

- A new look for the PC app and the phone app. Home is just the sphere and the box.

## 1.12.0

- Reminders, timers and alarms appear on the calendar, phone alarms included.
- Notices you can answer with buttons, routines that can be pre-approved, pinned chats, and a ten-minute undo for deleted chats.
- Weather alerts, opening hours, budgets.

## 1.11.0

- **Stock analysis** with charts.
- **Calls to you**: wake-up calls and scheduled calls.

## 1.10.0

- Email and calendars, the briefing with news, watchers, research reports, the money ledger, searching your files, study decks, reading aloud, live fact-check, and calls that wait on hold.
