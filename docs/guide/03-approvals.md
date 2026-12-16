---
title: When Argus asks first
group: Start here
summary: What Argus does on its own, what it asks about, and how to change that.
---

Argus can run commands, change files, send messages and click around in your browser. How readily it asks first is your choice. Out of the box it asks little: with a top model answering it does most things on its own, and the first time you open Argus it says so, once.

## The card

When Argus wants your OK, the chat shows a short question saying exactly what it's about to do, with **Approve** and **Decline**. On the PC you can also press Y or N. On the phone it appears as “Needs your OK”.

For some actions the card offers “Don't ask again”. Tick it and that kind of action runs without asking from then on. The list of what you've ticked is under Settings → Autonomy → Remembered approvals, where you can take any of them back.

## The four modes

Pick one in [Settings → Autonomy](settings:autonomy):

- **Automatic** (the default). The most capable models act on their own. Other models ask before anything risky or dangerous.
- **Ask before risky actions.** Every model asks before anything risky or dangerous.
- **Ask before every action.** Even checking the weather waits for you.
- **Never ask.** Nothing waits, including running commands. Only for when you're watching.

“Most capable” means the top models, such as Claude Opus. Haiku, Sonnet and the local model always ask before risky actions in Automatic, with one exception, below.

## Things that only reach you

Some actions can only ever reach you, so in Automatic Argus just does them when you ask, on any model, and tells you what it did:

- Scheduling a call to you: “Call me at 4 and tell me to hand in the assignment.” It only ever rings Your number from [Settings → Calls for me](settings:calls).
- A reminder that calls you if you don't answer it, or turning that on for a reminder you already have.
- Locking the PC.

They still ask when the request came after outside text (below), from a paired laptop, or on a phone call, and in “Ask before risky actions” or “Ask before every action”.

## What always asks

Some things ask every time, in every mode, and can't be remembered:

- Sending an email.
- Placing a phone call to someone.
- Signing in to a website with a saved login, unless you've put the site on the Always OK list. See [Sign-ins with Proton Pass](guide:passwords).
- In Argus's browser: paying, ordering, sending or posting, deleting, and changing anything about an account.
- While Argus is using your screen: anything sensitive, like a Send button, an installer, or a password box.

## After reading something from outside

Web pages, emails, messages from your phone and downloaded files can contain text written to trick an assistant. Once a chat has taken in outside text, Argus asks before risky and dangerous actions until your next message, even on the best model in Automatic.

File actions are the exception, described next.

## Files

You chose to leave the file tools open. Every model may read any file on the PC. In Automatic, the most capable models also write, move and delete files without asking, even after reading a web page and even when the request came from your phone. Other models ask before changing files.

This is the widest door Argus has. If you'd rather it asked, use “Ask before risky actions”.

## Your phone and other PCs

- **Treat my phone like this PC** (on). A request from your paired phone follows the same rules as one typed at the PC, and the phone can approve cards. Whoever holds your unlocked phone can therefore run things on the PC. If the phone is lost, switch this off or remove the phone under Devices.
- **Let my phone approve PC actions.** Matters only when the first switch is off: it lets the phone approve dangerous PC actions.
- **Let my other PCs change settings** (on). A paired laptop can see and change the main PC's settings and accounts. If the laptop is lost, switch this off or remove it under Devices.

All three are in [Settings → Autonomy](settings:autonomy) and can only be switched at the main PC.

## When nobody can be asked

Some work runs with no one there to answer a card: background research, a routine that fires at 3 am, a phone call you made to Argus. In those cases anything that would need your OK is refused or waits for you:

- Research only reads. See [Research](guide:research).
- A routine's card waits twenty minutes and tells you it needs your OK.
- On a phone call, some things are done on a spoken yes and the rest wait for a card. See [Phone calls](guide:calls).
