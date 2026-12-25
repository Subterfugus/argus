---
title: Argus's browser
group: Work for you
summary: A browser inside the app that you and Argus both use, with your sign-ins, where Argus reads and works without touching your mouse.
---

Argus has a browser built into the app. It's a normal browser with tabs and an address bar, on a page of the main window, like Conversations or Calendar. You can browse in it yourself, and Argus can read and work in any of its tabs. It works from inside the page, so it never moves your mouse, types on your keyboard, pulls a window to the front or changes the page you're on. You can keep using your PC, or another page of Argus, while it works.

It has its own sign-ins, kept apart from Brave, Chrome or Edge. Those are left alone, and Argus can't see them.

## Opening it

- **Sections → Browser** at the top left. If you pinned the navigation rail, Browser is just below Conversations. In the Eclipse look, click **Browser** along the top.
- Ctrl+K, then “Open the browser”.
- The tray icon's menu: **Open the browser** (it opens the main window on that page).
- [Settings → Browser](settings:browser) has **Open**.

Argus doesn't need the page open to work. When you ask for something on the web, it works in its tabs out of sight: nothing pops up, and the page you're on stays where it is. While it works, a small dot appears on **Sections**, on the pinned **Browser** icon, or by the word **Browser** in the Eclipse look. Open the page whenever you like to watch. Closing or minimising the main window doesn't stop a job or close the tabs; they're there when you come back.

## Using it yourself

- Type an address or a search in the bar at the top. Searches go to Brave Search.
- Ctrl+T opens a tab, Ctrl+W closes one, Ctrl+Tab moves between them, Ctrl+L goes to the address bar. These keys work while the Browser page is showing.
- Argus's own keys still work while a web page has the keyboard: Ctrl+K, Ctrl+1 to Ctrl+9, Ctrl+, for Settings and F1 for this guide. Esc belongs to the page.
- Alt+Left and Alt+Right go back and forward; F5 reloads. A website can't block Back, Forward, Reload or Stop.
- Closing a tab asks first when its page may have unsaved changes (**Close** or **Cancel**), as other browsers do.
- A link that opens in a new tab (or one you Ctrl+click) opens as a new tab here.
- A “Sign in with Google” window, and other sign-in windows a site opens, are small windows of their own over Argus. They follow the browser's rules and are hidden from Argus's pictures while it uses your screen.
- Ctrl+J opens and closes the Ask panel (below).

## The Ask panel

**Ask Argus**, at the right end of the address bar (or Ctrl+J), opens a chat beside the page. Whatever you type there is about the tab in front, so you don't need to say which page:

- “Summarize this.”
- “What's the catch?”
- “Book it for Friday at 7, two people, name Sam.”
- “Fill this in with my details.”

Choose **Open in Conversations** in the panel to read the chat in the main window. Return to Browser to ask about the tab in front of you.

The page's title and address are the website's own words, so Argus treats them as outside text and asks before anything risky. Quick commands such as “lights off” work in the panel too, and a message still waiting when Argus restarts is sent once it's back.

A question you send while Argus is still answering waits under the reply, marked “Waiting” with the site it's about. It stays about the tab you asked it from, even if you've switched tabs by the time Argus gets to it. If that tab has gone to another page since, Argus tells you the page changed. If you've closed it, Argus says so and asks whether you mean the page you're on now.

The reply comes back in the panel, and anything Argus does happens in that tab while you watch. When it needs your OK (paying, booking, sending), the question shows in the panel with **Approve** and **Decline**. Links in a reply open as new tabs here. The panel keeps its chat until you press the new-chat button at its top; the chat is also in Conversations with your other chats.

## Signing in

Sign in to sites there yourself, once, as you would in any browser. From then on Argus reads those sites as you. When you sign in, a line under the address bar offers to save the login, so Argus can sign in there again when the site forgets you. If a site has a saved login, the key button at the end of the address bar fills it in for you. See [Saved logins](guide:passwords). Some sites, Google's sign-in among them, may refuse to sign in inside an app. If one does, see “Argus's Chrome instead” below.

## Asking about what's open

- “What's in my tabs?”
- “Summarize this page.”
- “What does the page I'm on say about delivery times?”
- “Close the tabs about hotels.”

## Having it do something

- “Find the cheapest direct flight to Lisbon in May.”
- “Fill in this form with my details.”
- “Go to the council site and find the bin collection day for my street.”

Argus works in one tab at a time: a tab it opens, or the one you're on if you point it there (“on this page…”, or anything typed in the Ask panel). It never navigates one of your tabs away without being asked, and closes only tabs it opened. A tab Argus is working in shows a blue dot where its icon would be.

Requests about the browser are answered by Claude Opus for that turn, whatever model the chat normally uses.

Website requests always go to this browser, never to [using your screen](guide:screen).

## Watching, and taking over

While Argus works in a tab, a line under the address bar says so, names the job and the step it's on (“Clicking “Friday””), and a blue ring flashes round each thing it's about to click or type in. **Take over** stops it at once and leaves the browser to you; the line then says you have it. That includes a sign-in under way: it stops before the next box, and while Argus types a saved login the line says “Signing in to …”. **Hand back** lets Argus carry on, and so does asking it for something new once it has stopped. Argus can't take the browser back by itself: a job it starts while you have it is refused.

## From your phone

Ask from the phone the way you would at the PC: “find the cheapest direct flight to Lisbon in May”, “log me in to the council site and find my bin day”. Argus does it in the browser on your PC (the Argus app needs to be running there; nothing comes up on the PC's screen), and the reply comes back to the phone.

- **Following along:** while the job runs, the phone shows a notification, “Argus is working in your PC's browser”, with the step it's on and a **Stop** button; tapping it opens the chat. The same line sits at the top of the Argus app. In the chat, the job's line says which step it's on too (“Working in the browser: … · step 4, Clicking “Friday””). If Stop can't reach the PC, the phone says so: stop it at the PC instead (**Take over** in the built-in browser, or stop the reply in the chat). There's no live view of the page on the phone; ask for “a screenshot of the browser” to get a picture of it.
- **Your OK:** when a step needs it (paying, sending, signing in), the card comes to the phone and you can Approve there, as long as **Treat my phone like this PC** is on (see [When Argus asks first](guide:approvals)).
- **Stopping:** press **Stop** on the notification or on the line at the top of the app, or stop the reply. Argus stops after the step under way and tells you where it got to. Saying “stop” to Argus on the PC does the same. **Take over** and **Hand back** are only on the Browser page on the PC.
- **Locked phone:** browser requests wait until you unlock.

## Passwords and other private things you type

What you type into a private box stays between you and the page. The AI can't see it, when it reads the page or when it takes a picture of it. It only learns whether the box is filled or empty. The one thing the app itself notices is a sign-in, so it can offer to save it: the password waits on this PC for your answer, and is dropped if you say no or don't answer within 10 minutes.

- **Private boxes** are passwords, one-time and recovery codes, PINs, card numbers and security codes, bank, tax and ID numbers, and keys and tokens. Argus knows them by what the page says the box is for.
- **Card expiry dates and code boxes** (a card number or code split into several small boxes) count as private too.
- **Copying:** Argus never copies or cuts from a private box.
- **Showing a password** (the eye button many sites have) doesn't uncover it to Argus. A box found to be private stays private.
- **In a picture of the page**, each private box is covered by a grey box that says “private”. That includes payment boxes that come from another site, as card forms often do, and boxes in a pop-up over the page. If a box can't be covered, Argus takes no picture.
- **While Argus uses your screen** for an app, the main window (while it shows the browser) and the sign-in windows are left out of its screen pictures altogether. It comes back as soon as that job ends.

So you can sign in, pay or fill in a form yourself in this browser while Argus is working in it, or right after.

## What it asks about, and what it won't do

It asks every time, in every mode, before:

- Paying, ordering, booking, or moving money.
- Sending, posting, replying, or forwarding.
- Deleting, cancelling, or unsubscribing.
- Signing in, and any change to an account or its security.
- Accepting terms, or submitting a form that isn't a search.

It also asks before pressing a key on a page outside a text box, because many sites use single keys as shortcuts (in web mail, # deletes). Tab, the arrow keys, Escape and the like don't ask.

It refuses outright to type into password, card-number, bank-account and ID-number boxes. For signing in, it uses your saved logins: [Saved logins](guide:passwords). A saved login is filled only while its tab is showing on screen, so that your own typing can't land in the password box by accident.

Text on a web page is treated as outside text; see [When Argus asks first](guide:approvals).

## Background research

Research jobs can read in this browser too, in hidden tabs of their own, with tighter rules. Those tabs never show in your tab strip or open the Browser page, and **Take over** doesn't stop them. See [Research](guide:research).

## Argus's Chrome instead

Before 1.19 Argus worked in a Chrome window of its own, and that's still there. Switch off **Use the built-in browser** in [Settings → Browser](settings:browser), and Argus uses Argus's Chrome again: open it from [Settings → Argus's Chrome](settings:chrome), where **Add shortcuts** puts it on the desktop and Start menu. Always open that Chrome one of these ways; a window on its profile started any other way is invisible to Argus, and it will ask you to close it and reopen it properly.

The built-in browser only runs while the Argus app is running (it can be in the tray, with no window open). On a PC connected to your main PC there's no browser of its own: Argus browses on the main PC, so open the browser there, and what you ask from the other PC is done in it. That PC's rail, Ctrl+K and tray don't offer the browser.

## One thing to know

Argus reaches its browser through a local debugging door that any program running on this PC as you could also use, and the browser holds your sign-ins. That's why it's kept apart from your everyday browser. Sign in there only to what you want Argus to reach.
