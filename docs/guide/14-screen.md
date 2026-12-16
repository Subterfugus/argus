---
title: Your PC and your screen
group: Work for you
summary: Apps, files, Windows settings, and letting Argus use the mouse and keyboard.
---

## Everyday PC things

- “Open Spotify.” “Open my downloads folder.”
- “Turn the volume down.” “Switch to my headphones.”
- “Turn on night light.” “Turn on do not disturb.”
- “Lock my PC.”
- “How's my PC doing?” gives disk space, memory, updates waiting and anything that looks wrong.

Argus watches the PC's health quietly and speaks up about real problems: a disk nearly full, a restart that's been waiting, a drive reporting faults.

## Files

- “Find the PDF I downloaded yesterday.”
- “Move the photos from my desktop into Pictures.”
- “Rename these to the date they were taken.”
- “Make a text file on my desktop with this list.”

Things sent to the Recycle Bin can be restored from there. For what Argus may do to files without asking, see [When Argus asks first](guide:approvals).

To search inside documents (“which contract mentions the notice period?”), see [Your files and studying](guide:files).

## Commands

Argus can run PowerShell when a job calls for it: “what's using port 3000?”, “clear my temp folder”. In most modes it shows the command and asks first.

## Macros

A macro is a set of steps saved under a name.

- “Save that as 'movie night'.”
- “Run movie night.”

## Using your screen

For anything with no better route, Argus can look at the screen and use the mouse and keyboard itself, in any app.

- “In Excel, make column B bold and add a total at the bottom.”
- “Change my display to 125% scaling.”

How it goes:

1. Argus asks once for the whole task, in every mode except Never ask. This approval is never remembered.
2. A banner across the top of the screen says **Argus is using your screen**, with **Stop**.
3. It works step by step, taking a look after each one. The chat shows what it's doing.
4. Before a sensitive step it asks again, in every mode: a Send or Pay button, an installer, deleting something, a password box, a change in Windows security settings.

To stop it at any moment: press **Ctrl+Alt+End**, click Stop, or say “stop”. If you start using the mouse or keyboard yourself, Argus notices and asks whether to carry on.

Good to know:

- It needs Claude signed in, and thinks with Claude Opus for this.
- It can't answer Windows' own security prompts (“Do you want to allow this app…”). It stops and asks you to.
- Websites are never done this way: they go to [Argus's browser](guide:browser), which is quicker and doesn't need your mouse.
- Started from the phone, the phone shows a notification with Stop for as long as it runs.

The explanation and the stop key are under Settings → Autonomy → Using your screen and [Settings → Shortcuts](settings:shortcuts).
