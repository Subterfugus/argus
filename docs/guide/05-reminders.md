---
title: Reminders, timers and alarms
group: Every day
summary: Reminders, timers, scheduled routines and automations that run when something happens.
---

## Setting one

Say it the way you'd say it to a person:

- “Remind me at six to call Sam.”
- “Set a timer for twelve minutes.”
- “Remind me every weekday at 8 to take my tablets.”
- “Remind me on the first of every month to pay rent.”
- “Set an alarm on my phone for 7 tomorrow.”

A plain timer, or a reminder with a time and what it's for (“remind me at 4 to call Sam”), is set at once without the model and confirmed in a few words: “Reminder set for 4 pm.”

Argus understands spoken times: “7 tonight”, “half past eight”, “a week from Friday”, “the day after Christmas”. If it can't tell which day you mean, it asks instead of guessing.

Lengths can be said or typed in most ways: “an hour and a half”, “1.5 hours”, “1h30m”, “twenty five minutes”, “a day and 2 hours”, “a quarter of an hour”, “about 10 minutes”. “A couple of minutes” is 2 and “a few minutes” is 3, on the PC and the phone alike, and the reply says the length it set. A length Argus can only read part of, like “an hour fifteen” or “a minute thirty”, is never set as the part it understood: the model works out what you meant, or Argus asks. The phone does the same.

Repeats: “every other hour” (every two hours), “Monday through Thursday”, “every weekday and Saturday”, “every evening at 7” (7 pm), “every first Monday”. Argus says so instead of setting a repeat it can't keep exactly: one with an exception or an end (“every day except Sunday”, “until March”, “for two weeks”), so cancel it when it should stop, two times in one go (“at 8 and 6”, so set one for each), an hourly repeat limited to some days or hours, a time that doesn't exist (“25:30”), or “every second Tuesday” (every other Tuesday, or the second Tuesday of the month?).

A reminder goes off on the PC as a notice with **In 10 min** and **Got it**, is spoken if you're there, and reaches your phone too. An alarm set on the phone rings only on the phone, in its own clock app.

## Reminders that aren't about a time

- **A place.** “Remind me to buy stamps when I'm at the post office.” Needs the phone, which knows where you are.
- **An app.** “When I open Excel, remind me to send the budget.”
- **A person.** “Next time I talk to Sam, remind me about the keys.”
- **After a meeting.** “After my 2 o'clock, remind me to write up the notes.”

## Seeing and changing them

- “What reminders do I have?”
- “What's my alarm set to?” Argus knows the phone alarms it set. Ones you made by hand in the clock app it can't see.
- “Cancel my 7 am alarm.”
- “Move the dentist reminder to Thursday.”
- “Pause the tablets reminder.”

If you say “today” for a time that has already gone, Argus asks whether you meant tomorrow rather than guessing.

Open **Activity → Reminders** and choose **New reminder** to add one. Select a reminder to edit it. You can snooze it for ten minutes, skip the next repeat or resume a paused reminder right in the list. Open **…** for other actions. A paused repeating reminder changed to **Once** goes off at its time, once. Every reminder, timer and alarm also sits on the **Calendar**, including past ones, so “did you remind me about that?” has an answer. Open one there to cancel it.

Changing just the hour keeps a repeating reminder on the same dates. If you change a paused timer to twenty minutes, it counts down from twenty minutes when you resume it.

## Having Argus phone you

If a reminder matters, ask for a call: “Remind me at 6 to move the car, and call me if I don't answer.” Argus sets it straight away and tells you; it only asks first in the cases listed in [When Argus asks first](guide:approvals#things-that-only-reach-you).

When it goes off, the notice says a call is coming. Unless you answer the reminder, Argus rings your mobile ten minutes later (or after however long you said, up to two hours) and tells you. Any of these counts as answering:

- **Got it** on the PC or the phone.
- Snoozing it.
- Saying or typing anything to Argus.

To make every timed reminder work this way, or none, see Settings → Calls for me → When a reminder goes unanswered: **Only when I ask**, **Always**, or **Never**. This needs phone calls set up; see [Phone calls](guide:calls).

## Routines

A routine is a request that runs by itself on a schedule:

- “Every weekday at 8, check my email and tell me what needs me.”
- “Every Sunday evening, look at next week's calendar and warn me about clashes.”

When you set one, Argus can ask up front which actions it may take without a card. If a run needs something else, the card waits twenty minutes and you get a notice that the routine needs your OK. Routines are listed with your reminders.

If a follow-up Argus promised is waiting behind a reply when the PC restarts, it can still run for up to six hours after it was queued. The answer arrives in writing.

## Automations

An automation runs when something happens. Ask in chat or by voice, or open **Activity → More → Automations → New** on your main PC. Try one of these.

- “Tell me once when the next ZIP file finishes downloading.”
- “When I open Spotify, turn on the living room lights.”
- “When a game starts, turn on gaming mode and go quiet for an hour.”
- “When I get home on weekdays between 6 and 10 pm, turn on the bedroom lights.”
- “Tell me when the same T3 coding thread fails three times in a row.”
- “Save PDF attachments from new emails with ‘invoice’ in the subject to my Receipts folder.”

Pick **When**, add up to five actions in order, and optionally choose days and hours. Times follow the main PC. A window from Friday at 10 pm to 6 am includes Saturday morning. **Only once** pauses the rule after its first attempt, even if a step failed.

**Test run** previews what a match right now would do. It checks the rule and the time window without running any steps. In chat, check the approval card before accepting. Once you save a rule, Argus runs the chosen steps automatically.

Use **Activity → More → Automations** to edit, pause, resume or delete a rule. **History** shows the last 12 runs, including skips and failures. A failed step stops the remaining steps. Earlier changes stay in effect.

### What can start an automation

- **Downloads** watches for new files in the main PC's Downloads folder. You can match part of a file name. Argus ignores common temporary files and waits for the size and modification time to settle. A file copied into the folder counts too.
- **Apps and games** use the program in front on the main PC and Windows' full-screen game detection. An app can trigger again when you switch back to it. Short visits between checks can be missed.
- **Places** use home or work and a paired phone with precise location allowed all the time. Save the address with a place reminder first. The first location check sets your starting position. Each rule can run once every three hours. Argus skips reports over ten minutes late.
- **Coding agents** use [T3 Code](guide:coding) on the main PC. Pick a thread finishing, needing you, or failing. You can filter by project or thread name and count consecutive failures in one thread.
- **Mail** checks new inbox messages when Argus polls [your accounts](guide:calendar-mail). You can specify an exact sender address, part of the subject, or both. A sender address alone doesn't prove who sent a message.

### What Argus can do

Send a notification, change gaming mode, start quiet time, turn a room's lights on or off, or save PDFs from the triggering email. Gaming mode stays as you set it until changed. Quiet time lasts for the number of minutes you choose.

PDFs go into the month's subfolder in the Receipts folder set in [Settings → Money & my details](settings:money/Receipts%20folder). Existing files are kept. Argus saves up to ten PDFs per email, up to 25 MB each and 50 MB combined. It leaves links and attached emails alone.

Keep Argus running on the main PC to listen for events. After a backup restore, review your automations in Activity and resume the ones you still want.

## Quiet hours

During quiet hours Argus doesn't speak or make a sound for reminders; they wait as notices. Set the hours, and whether reminders are spoken at all, in [Settings → Briefing & reminders](settings:notifications/Use%20quiet%20hours).

## If the PC was off

Reminders live on the main PC. One that came due while it was off or asleep is shown as missed the next time Argus starts, and leads the next briefing. For a wake-up, use a wake-up call or a phone alarm instead: both are covered in [Phone calls](guide:calls) and [On your phone](guide:phone).
