---
title: First-time setup
group: Start here
summary: What Argus needs, what's optional, and where each optional extra is switched on.
---

Argus needs very little to start. Everything else is an optional extra you can add when you want it, or never. Settings shows the same list as “Finish setting up”, with what's needed first and the optional extras under it; skip anything you don't want.

## What you need

- **A PC with Windows 11, 64-bit.** About 8 GB of memory is enough. Keep about 3 GB of disk free: the app and its speech recognition take about 1 GB, and the rest is room for downloads, backups and browser data.
- **An internet connection.** The brain, the voice and most lookups are online.
- **A Claude or ChatGPT subscription to sign in with.** That's Argus's brain. Sign in during setup, or later under [Settings → Models](settings:models). See [Models](guide:models).

That's all. Speech recognition and the wake word download by themselves during setup (about 500 MB) and run on the PC, so listening stays private.

## Two things Argus tells you once

- **It acts on its own.** By default, when a top model such as Claude Opus is answering, Argus does most things without asking first, including running commands and changing or deleting files. The first time you open Argus it says so, once. To have it ask more, change [Settings → Autonomy](settings:autonomy). See [When Argus asks first](guide:approvals).
- **A paired phone or PC can do what you can.** The first time you pair one, Argus says so, once. Whoever has your unlocked phone can ask Argus for anything you can ask at the PC, and whoever has your other PC can change Argus's settings. Both are switched under Settings → Autonomy (“Treat my phone like this PC” and “Let my other PCs change settings”), and a lost device is revoked under **Devices**.

## Optional extras

Each of these works on its own; none is needed for the others.

### A natural voice

Argus speaks with Google's voices, which need a key of your own. Paste it under [Settings → Voice](settings:voice/Text-to-Speech%20API%20key). Google's free allowance is a million characters a month, and Argus stops at 950,000 so you're never billed. Without a key, Argus speaks with the built-in Windows voice.

### Your phone

The Android app (Android 12 or later):

1. On the PC, open **Devices**, turn on remote access, and choose **Pair a device**.
2. Install the Argus app on the phone and tap **Pair with PC**.
3. Scan the code on the PC's screen.

For Argus to read your texts and notifications (“what did I miss?”), give the phone app notification access and pick the apps it may read. See [On your phone](guide:phone).

### Another PC

A laptop or second PC can share this one's brain, chats and memory. See [Other PCs](guide:other-pcs).

### Email and calendars

[Settings → Email & calendars](settings:mail) connects Gmail and Outlook. Both need a small one-time registration with Google or Microsoft, and the page walks you through it. See [Calendar and email](guide:calendar-mail).

School or work calendars that offer a link can be added under [Settings → Linked calendars](settings:calendar).

### Phone calls

For this you need a Google Voice account, which means a US phone number. Argus calls from that number, on a page it keeps open out of sight. Under [Settings → Calls for me](settings:calls):

1. Turn on **Let Argus make calls**.
2. **Sign in to Google Voice** in the window that opens. It goes away by itself once you're signed in.
3. Enter **Your number**: your own mobile. Argus only ever calls you on this number.

The page says what's still missing. Calls also need the free VB-CABLE audio driver, which carries Argus's voice into the call. See [Phone calls](guide:calls).

### Argus's browser

Open it from **Sections → Browser** (in the Eclipse look, **Browser** at the top; or [Settings → Browser](settings:browser)), then sign in to the sites you'd like Argus to be able to read and work in. See [Argus's browser](guide:browser).

### Saved logins

Sign in to a site once in Argus's browser, press **Save**, and Argus can sign in there for you from then on. You can also add logins, or connect Proton Pass, in [Settings → Passwords](settings:passwords). See [Saved logins](guide:passwords).

### Your files

Argus can search inside your documents once you pick the folders, in [Settings → My files](settings:files). None are picked to begin with.

### Lights

Only AiDot bulbs work. Sign in to your AiDot account in [Settings → Lights](settings:lights). See [Lights](guide:lights).

### Coding agents

If you use T3 Code, Claude Code or Codex on this PC, the **Coding** page and its notices follow them. T3 Code needs to be installed for the Coding page. See [Coding agents](guide:coding).

### A model on this PC

A local model runs on this PC, privately and offline. It runs best on a strong NVIDIA graphics card and needs a lot of disk: about 8 GB for the small one, 26 GB for the large. See [Models](guide:models).

### Smaller things

- **Where you are**, for weather and “near me”: [Settings → Location & units](settings:location).
- **News topics** you follow: [Settings → Briefing & reminders](settings:notifications).
- **Money**: whether your phone forwards card and bank alerts, in [Settings → Money & my details](settings:money).
- **Starting with Windows**: [Settings → System](settings:system/Launch%20at%20login).

## Installing

Run `Argus-Setup.exe`. It installs for your account only, with no administrator prompt. The installer isn't signed yet, so Windows may show “Windows protected your PC”: choose **More info**, then **Run anyway**.

When Windows Firewall asks about Node.js, allow it on private networks. That's the connection your phone and other PCs use. If your phone can't connect at home afterwards, Windows may have your home network marked as public. Change it to a private network in Windows, under Network & internet, in your Wi-Fi or Ethernet connection's properties.

## If you had Argus when it was called Jarvis

Everything carries over: chats, memory, settings, sign-ins and paired devices. Argus keeps using its old folders on that PC, so they still say Jarvis: for example Documents → Jarvis for reports and receipts, and Jarvis Browser for the browser's sign-ins. A new PC gets folders named Argus.
