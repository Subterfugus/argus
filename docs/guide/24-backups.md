---
title: Backups and fixing things
group: Under the hood
summary: What's backed up, how to restore, and what to do when something isn't working.
---

## Backups

Argus backs up its database every day by itself: your chats, memory, reminders, lists, money ledger and settings. It keeps the last seven days and one a week for four weeks. [Settings → Backups](settings:backups) lists them.

- **Back up now** makes one on the spot.
- **Restore** goes back to one. Argus saves a copy of the present first, so a restore can be undone.
- Argus keeps your current paired devices and remembered approvals when it can read them. If either list is missing or damaged, Argus uses the backup for that list. This can bring back access you removed. Check the result in **Settings → Backups**, then review **Devices** and **Settings → Autonomy → Remembered approvals**.
- A backup can't tell what Argus did after it was made, so after a restore nothing it had waiting runs by itself. Messages that were waiting in a chat are put on hold there: send or remove each one (ones left alone go after three days). Routines, calls to you and reminders that call you that were already due aren't done again. A notice, “Restored from a backup”, says what was held and where.
- A **second folder** (another drive, or a synced folder) can receive a copy of each backup.
- Restored [automations](guide:reminders#automations) start paused. Review and resume them under **Activity → More → Automations**.

Not in backups: the index of your files (it rebuilds itself), browser sign-ins, and voice models.

Argus also makes a backup before each update.

## If Argus won't start

The app shows a banner saying why, and the popup says the same. If the database is damaged, both offer **Restore newest backup**, with **Try again** and **Open logs** beside it. The damaged file is kept aside in case it's needed. Until Argus runs again, what you type in a chat waits there.

If Argus's engine stops responding while the app is open, the app restarts it by itself.

## Common problems

### It doesn't hear me

- Check the microphone in [Settings → Microphone & speakers](settings:audio); the page shows a live level.
- Check that the wake word is on in [Settings → Voice](settings:voice/Wake%20word).
- Click the eclipse on Home or the sphere in the popup to talk without the wake word.

### It answers in a different voice, or not out loud

- The Windows voice means Google's couldn't be used: no key, the monthly allowance, or no internet. [Settings → Voice](settings:voice) says which.
- No sound at all: check **Speak replies**, the output device, and quiet hours.

### The phone says it can't reach the PC

- Is the PC on and Argus running?
- Away from home: is Tailscale on, on both?
- Remote access is switched on under Devices on the PC.

### It didn't pick up when I called

Argus tells you when it can't see calls. The usual causes: Google Voice was signed out, or the PC was off. Open [Settings → Calls for me](settings:calls); it says what's missing.

### It says to close Chrome and reopen it

Argus's Chrome was opened in a way Argus can't see into. Close that window and open it from the shortcut or from Settings. This only happens with Argus's Chrome, the browser used when the built-in one is switched off. See [Argus's Chrome instead](guide:browser#arguss-chrome-instead).

### Using my screen does nothing

A Windows security prompt is probably open. Argus can't answer those; answer it yourself and ask again.

### Gmail stopped working after a week

Google signs personal apps out after seven days while they're in “Testing”. The steps on [Settings → Email & calendars](settings:mail) show the fix.

### Searches fail or come back empty

Add a Brave Search key in [Settings → System](settings:system/Brave%20Search%20API%20key). See [Looking things up](guide:lookups).

### A setting is greyed out

On a second PC, some settings belong to the main PC and can only be changed there. On the main PC, a few safety switches can only be changed in the PC app, not from the phone.

## Updating

[Settings → System](settings:system/Version) shows the version. After updating the PC, update the phone app too.

## Asking for help

“How do I…?” Argus reads this guide to answer. If it can't find the answer, it says so.
