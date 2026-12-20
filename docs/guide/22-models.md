---
title: Models
group: Under the hood
summary: Which AI model does what, and how to change it.
---

Argus doesn't have one brain. It uses different models for different jobs, picking a quick one where speed matters and a strong one where the work is hard. Everything here is in [Settings → Models](settings:models).

## The models

- **Claude**, from Anthropic. Opus is the strongest, Sonnet the middle, Haiku the quickest. Needs a sign-in: your Claude subscription, an API key, or both. You can add more than one account, and limit an API key to certain models.
- **Codex**, from OpenAI, if you sign in to it. Its list of models is whatever Codex offers your ChatGPT account, so a newly released GPT model shows up within a few minutes. If it doesn't, update Codex on the PC.

If Claude or ChatGPT ends Argus's sign-in (they do after a while, or when you sign out elsewhere), the row in Settings → Models says “Sign in” again. Press it and finish in the browser.
- **The local model**, which runs on this PC's graphics card. Private and free, but slower and less capable, and it takes memory that games also want.

## What you choose

- **Default model**: what your chats use.
- **Thinking effort**: low, medium or high, for typed requests. Higher is slower and more careful. Spoken requests always use low, to keep conversation quick.
- **Fast model**: for small jobs behind the scenes.

In any chat, “Try again with another model” asks a different one the same thing.

## What Argus chooses for you

Some jobs always get the model that suits them, whatever your default is:

- **Browser and screen requests** (“what's in my tabs”, “click Save in Excel”): Claude Opus at high effort for that turn. The step-by-step work that follows runs on Opus at medium effort.
- **Research**: Claude Opus at high effort.
- **Phone calls**: Claude Sonnet, which answers fast enough for a conversation.
- **Small sorting jobs** (triaging mail, judging whether a notice can wait, fact-checking, web search for other models): Claude Haiku.

Without a Claude sign-in these fall back to whatever is available, and a few (using your screen, for one) won't run.

## The local model and games

- **Gaming mode** moves the local model off the graphics card so a game can have it.
- **Unload when idle** frees the memory when Argus hasn't been used for a while.
- A phone call never loads the local model.

## Which model answers decides how much it asks

In Automatic mode the most capable models act without asking and the others ask first. See [When Argus asks first](guide:approvals).
