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

Both are off to begin with. To try it, turn on both switches under **Advanced voice settings**. While Argus is thinking or speaking, say “stop” or start a new request like “actually, show me tomorrow instead”. Argus lowers its volume as you start speaking, then checks what it heard on this PC before stopping. A quick “uh huh” usually lets it carry on at normal volume.

Argus adjusts to your pace and pauses as you talk. It gives you a little longer if a sentence sounds unfinished or you’re setting something like an alarm. The words on screen can change as you speak. Only the final wording goes to chat.

As you start speaking, Argus can get the model connection ready. A word like “inbox” can help it choose which connection to start. You can still correct yourself. Once the reply starts coming back, Argus can read the first clear phrase while it writes the rest.

To correct a date, try “What’s the weather today?” and then “Actually, make that tomorrow.” A short follow-up within 90 seconds can update a simple weather or calendar question even if you interrupted the answer. Stopping a spoken reply can’t undo an action that’s already happened.

To hear the rest after an interruption, say “carry on” or “continue” within two minutes. Argus keeps up to 4,096 characters of the interrupted chat reply in memory. It estimates where you stopped and can only read what it had already written. This doesn’t ask the model to write more. Your usual speaking voice may still use its speech allowance.

If your microphone disconnects mid-request, repeat the request once it's back. If the speakers disconnect during a reply, check the chat for the rest.

## Speaker profile

On your PC, open **Advanced voice settings** and choose **Speaker profile → Set up**. Select **Start listening** and read the sentence aloud for six seconds in a quiet room. **Manage → Forget my voice** removes the profile. Set it up separately on each PC.

This optional filter helps Argus ignore other people during hands-free use. Only a summary of your pitch and voice quality is saved on this PC. Setup audio is discarded. While the filter is on, hands-free words appear on screen only after the check. If Argus misses you, try push-to-talk, which bypasses the filter.

Similar voices, recordings and uncertain matches can still get through. Anyone can use push-to-talk. Keep your usual approval settings for sensitive actions.

## Voice diagnostics

Open **Advanced voice settings → Voice diagnostics → View timings** on the PC. The counts start when Argus starts or when you choose **Reset statistics**. The table shows the last 100 attempts. The median is the middle time. The 95th percentile tells you how long 95 out of 100 attempts took or less.

If Argus is slow, check **Final decode** for recognition, **First model text** for the answer and **First speech packet** for the speaking voice. **Endpoint to audio sent** starts when Argus detects a pause and stops when it sends audio to the speakers. The device may take a little longer to play it. The statistics contain no recordings or words.

## Sounds

Argus plays a rising tone when it starts listening and another tone when it stops. If a spoken chat reply takes more than two seconds, you’ll hear “I’m thinking about this one for a moment.” The message plays once and stops as soon as the answer starts. It stays out of the chat and uses the built-in Windows voice, so it doesn’t count against your Google voice allowance.

This works on the PC and a paired laptop with spoken replies and a working Windows voice. Quiet hours silence the message. If the local voice isn’t available, you may still hear two soft notes during a slow task. Turn off **Settings → Voice → Advanced voice settings → Sounds** to silence both the message and the tones.

## Reading aloud

“Read this to me” works for a web page, a file or a long email. While it reads: “pause”, “go on”, “skip ahead”, “faster”, “stop”.

## Live fact-check

Turn on **Live fact-check**, then say “fact-check this” while something is playing or being discussed. Argus listens, picks out checkable claims, looks them up, and shows what it finds. Say “stop fact-checking” to end it.

## Quiet hours

During quiet hours Argus doesn't speak unprompted, and always listening switches off. Set them in [Settings → Briefing & reminders](settings:notifications/Use%20quiet%20hours).

## On a second PC

A paired laptop speaks with the main PC's voice. Its Voice page shows its own key, if it has one, and the main PC's key and monthly count below it.
