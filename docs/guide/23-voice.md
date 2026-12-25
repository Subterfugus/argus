---
title: Voice in depth
group: Under the hood
summary: Voices, the Google key and its monthly allowance, the microphone, talking over Argus, and live fact-check.
---

The basics of speaking to Argus are in [Talking and typing](guide:talking). This chapter covers the settings behind them, all in [Settings → Voice](settings:voice) unless it says otherwise. Open **Wake word options** for sensitivity and double-checking. Open **Advanced voice settings** for sounds, echo cancellation, talking over Argus, live fact-check and Google voice. **Stop by itself** appears there too, or beside **Always listening** when it’s on. Searching Settings for a control takes you straight to it.

## The speaking voice

Argus speaks with Google's Chirp voices: thirty voices, each in a British and an American accent. Use the play button beside **Speaking voice** to hear your current voice. Choose its name to try others. **Speech rate** sets how fast it talks.

### The key and the allowance

The voices need a Google key of your own, pasted under **Text-to-Speech API key**. Google gives a million characters a month free. Argus counts what it sends and stops at 950,000, so you're never charged. The page shows this month's count, and Argus warns you at 80% and 95%.

Google doesn't keep the text or the audio.

### The fallback voice

When Google can't be used (no key, the month's allowance spent, the internet down), Argus speaks with the built-in Windows voice. The page says which voice is speaking right now.

## Hearing you

- **Wake word** turns “Hey Argus” on or off.
- **Wake word sensitivity**: lower it if the TV sets Argus off; raise it if you have to repeat yourself.
- **Double-check the wake word** takes a second look before waking, which cuts false starts.

## Checking the microphone and speakers

Open [Settings → Microphone & speakers](settings:audio) to see which microphone Argus is using on this PC. If the call cable is the only input, plug in a microphone. If another mic is available, you can switch to it on this page. **Undo switch** restores your previous choice.

Click **Test mic** and speak normally for three seconds. The bars should reach about halfway. If you see **No signal**, check the mute switch and the **Input device**. Under **Speakers**, choose the output and click **Play test** to hear a short sentence.

If you pick a microphone by name, **If the mic disconnects** lets you choose what happens next. **Use system default** skips the call cable when a microphone is available. You can also pick a specific backup or choose **Wait for this mic** to pause input. With a named backup, input pauses if both mics are missing. Argus returns to your first choice when it reconnects. These choices apply only to Argus on this PC.

## Talking over Argus

Normally you interrupt with the wake word. Two switches change that:

- **Echo cancellation** removes Argus's own voice from what the microphone hears.
- **Talk over Argus** (needs echo cancellation) lets you interrupt just by speaking.

Both are off to begin with. They help most with speakers; with headphones you won't need them.

## Sounds

The short tones: one rising when Argus starts listening, one when it stops, two soft notes when it's still working on something. Switch them off under Settings → Voice → Advanced voice settings → Sounds.

## Reading aloud

“Read this to me” works for a web page, a file or a long email. While it reads: “pause”, “go on”, “skip ahead”, “faster”, “stop”.

## Live fact-check

Turn on **Live fact-check**, then say “fact-check this” while something is playing or being discussed. Argus listens, picks out checkable claims, looks them up, and shows what it finds. Say “stop fact-checking” to end it.

## Quiet hours

During quiet hours Argus doesn't speak unprompted, and always listening switches off. Set them in [Settings → Briefing & reminders](settings:notifications/Use%20quiet%20hours).

## On a second PC

A paired laptop speaks with the main PC's voice. Its Voice page shows its own key, if it has one, and the main PC's key and monthly count below it.
