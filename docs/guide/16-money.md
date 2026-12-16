---
title: Money
group: Work for you
summary: A private record of spending, bills, budgets and receipts that never leaves your PC.
---

Argus keeps a ledger of what you spend. It lives only on your PC. Argus doesn't connect to your bank; it learns about transactions from the sources you give it.

## Getting transactions in

- **Tell it.** “I spent 14 dollars on lunch.” “Add an expense: 60 for petrol.”
- **Card and bank alerts from your phone.** Turn on [Settings → Money & my details](settings:money/Card%20and%20bank%20alerts%20from%20my%20phone) and the phone app forwards those notifications. It's off until you turn it on.
- **Email.** Receipts and bank alerts from a connected email account are read automatically.
- **A statement.** “Import this statement” with the path to a CSV or OFX file from your bank, or **Import statement** on the Money page.
- **A receipt.** Attach or point to a photo or PDF; it's filed under Documents → Argus → Receipts (Documents → Jarvis on a PC that had Argus before it was renamed), or the folder set in [Settings → Money & my details](settings:money/Receipts%20folder).
- **Add expense** on the Money page.

## Importing statements

You can import the same file again, or files whose dates overlap. Charges Argus already has aren't added twice, and a pending charge becomes posted when a later file says so, also when the amount changed (a tip, or a fuel pump's $1 check). Accounts stay apart when the files name them. OFX files usually do; many CSV files don't. Amounts in different currencies are kept apart, except a card used abroad: a pending alert in the other currency and the charge that posts in yours for about the same at the same shop are one charge, in your currency.

Some CSV files have one amount column and nothing that says whether a plain 25.00 was spent or received. Argus then shows you one row from the file and asks "Was this money you spent, or money you received?" (**Spent** or **Received** on the Money page; in a chat it asks you the same). Nothing is imported until you answer, and it asks again each time you import such a file. A file that does say (OFX, separate money in and money out columns, a debit or credit column, "CR" after an amount or a + before it) never asks.

If you answer wrong, import the same file again and give the other answer: those charges are turned round, not doubled. A charge that another file, an alert or you yourself gave the direction of stays the way that said.

## Asking

- “How much have I spent on food this month?”
- “What did I spend at the hardware shop last year?”
- “What subscriptions am I paying for?”
- “What's due this week?”

## The Money page

The month at a glance, then: **Worth a look** (charges that seem unusual), **By category**, **Budgets**, **Month by month**, **Bills and subscriptions**, **Receipts**, and **Transactions** with a filter.

## Bills

“I pay 45 for internet on the 12th of every month.” Argus reminds you when a bill is due and includes it in the briefing.

## Budgets

“Set a food budget of 400 a month.” Argus tells you once when you reach 80% and once at the limit. “Food” covers groceries and eating out together; a category of your own (“Pets”) works too.

## Forms and letters

Argus can fill in a PDF form from your saved details: “fill in this form” with the file's path. The filled copy goes to Documents → Argus → Drafts (Documents → Jarvis on a PC that had Argus before it was renamed) for you to check.

Your details (name, address and the like) are kept in [Settings → Money & my details](settings:money). It refuses to store card numbers, bank account numbers, ID numbers, passwords and PINs.
