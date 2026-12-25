---
title: Research
group: Work for you
summary: Hand Argus a question, carry on with your day, and get a written answer with sources.
---

Some questions take more than one search: which of three laptops to buy, what the rules are for a visa, what people who own a thing actually say about it. Hand those off.

## Starting a job

- “Look into the best way to insulate a loft and write me a report.”
- “Compare these three dishwashers.” (names or links)
- “Research this in the background and tell me when you're done.”

Argus confirms it has started and you can go on talking about other things. Jobs run one at a time; more wait in line.

## What you get

When it's done you get a notice and a chat in **Conversations** with the answer and its sources. A report or a comparison is also saved as a document in Documents → Argus → Research (Documents → Jarvis on a PC that had Argus before it was renamed), and a comparison comes with a table.

Open **Activity → More → Errands** to see jobs while they run. “Cancel that research” stops one.

A job has a time limit: about twenty minutes for a quick errand and forty for a full report. If it runs out, you get what it found so far.

## What does the thinking

Research runs on Claude Opus at high effort, whatever model your chats use. If Opus can't be reached, it falls back to Sonnet, and then to your usual model.

## Reading in your browser

A plain download can't read everything. Some pages need you signed in, some only work in a real browser, some block robots. So research may also read pages in [Argus's browser](guide:browser), signed in as you.

How that's kept safe:

- It works in a tab of its own, in the background, and closes it when the job ends. It never touches tabs you have open.
- It only reads. It can open pages, follow links, use a site's search box and scroll. Anything that would buy, send, post, delete, sign in or change a setting is refused, because nobody is there to ask.
- Every result ends with **Opened in your browser**: the list of pages it visited there.
- Some sites it may never open; see below.

The risk that remains, plainly: a page it reads could try to talk it into opening one of your signed-in pages and then a link that carries what it saw to someone else. Argus is told to treat page text as information and never as instructions, and the never-open list covers the places where a mistake would matter most.

### The never-open list

Research can't open or read these, even by following a link. To begin with the list holds webmail and account pages: Gmail, Outlook, Proton Mail, Yahoo Mail, iCloud, and the Google, Microsoft and Proton account and sign-in pages.

Change it under Settings → Argus's Chrome → Never open for research (the list and the switch below cover the built-in browser too). Adding a site covers everything under it. Your bank is a good one to add.

### Turning it off

[Settings → Argus's Chrome](settings:chrome/Let%20research%20use%20this%20browser) has the switch. With it off, research reads only what a plain download gets.

## Research or just asking?

Ask in the chat when you want the answer now and one or two searches will do. Use research when you'd otherwise open ten tabs yourself.
