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
- **Thinking effort** can be low, medium or high. Higher gives the model more time. Voice uses low by default. Task rules can set their own effort for both typed and spoken requests.
- **Fast model**: for small jobs behind the scenes.

In any chat, “Try again with another model” asks a different one the same thing.

## Models by task

Open [Settings → Models](settings:models) on the PC. **Preview and edit rules** lets you try requests before switching the feature on. The preview runs locally. It never opens a site or sends your example to an AI.

Choose a primary model, effort and optional backup for each task. These are the starting rules.

- **Email** uses GPT-6.1 Terra at low effort.
- **Homework** uses GPT-6.1 Terra at high effort.
- **Everyday browsing** and **General chat** use GPT-6.1 Terra at medium effort.
- **Complex browsing** uses GPT-6.3 Astra at high effort.

The choices come from your signed-in Claude and Codex accounts. For a task retry, choose another allowed model from those accounts. If a starting model is missing, choose one you have. **Ask me** stops before starting work when the primary model is unavailable. With a backup, Argus uses it instead. A failure after work starts is reported so you can decide whether to retry.

Try “Summarize this page” and “Compare fares across three airline sites”. The second uses complex browsing. “Compare the quotes in my Gmail inbox” uses Email. Email and Homework exclude Astra, including one-time requests, retries and backups. **Follow up** tries an example that refers to the previous request. **New task** clears the example context.

Turn **Models by task** on to use the rules in chats, including requests made on a connected phone and scheduled routine prompts. Argus uses the words in the request and can recognize follow-ups like “Open the second one”. Attachment names and the Ask panel's page can help identify email or homework. If a request is ambiguous, mention the task explicitly. Start a request with “Use Terra” or “Use Sonnet” to choose a model once. The reply shows which model and effort were used.

Web actions use the model chosen for that request. A manually selected chat model still handles general conversation. Instant commands, locked-phone requests, phone calls, dedicated research jobs and screen control keep their existing behavior. Turn the switch off to return to the usual defaults without losing your rules.

## What Argus chooses for you

Argus uses these defaults when no task rule applies.

- **Browser and screen requests** (“what's in my tabs”, “click Save in Excel”): Claude Opus at high effort for that turn. The step-by-step work that follows runs on Opus at medium effort.
- **Research**: Claude Opus at high effort.
- **Phone calls**: Claude Sonnet, which answers fast enough for a conversation.
- **Small sorting jobs** (triaging mail, judging whether a notice can wait, fact-checking, web search for other models): Claude Haiku.

Without a Claude sign-in these defaults fall back to whatever is available, and a few (using your screen, for one) won't run.

## The local model and games

- **Gaming mode** moves the local model off the graphics card so a game can have it.
- **Unload when idle** frees the memory when Argus hasn't been used for a while.
- A phone call never loads the local model.

## Which model answers decides how much it asks

In Automatic mode the most capable models act without asking and the others ask first. See [When Argus asks first](guide:approvals).
