/**
 * Answer my texts (docs/calls.md → "Texting Argus"): the reply to a text the user sent to Argus's Google Voice
 * number (ScheduledCalls.text, a scripted model), and reading and sending on the page (calls/gvweb/texts.ts) against
 * a stand-in for Google Voice's Messages page in a headless browser on a throwaway profile. No Google Voice, no
 * real text, and every number is a fictional 555-2xxx one. Who is answered and when: calls-incoming.test.ts.
 */
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { after, before, describe, it, test } from "node:test";
import type { Browser, BrowserContext } from "playwright-core";
import { agentLaunchArgs, findAgentBrowser } from "../src/browser/launch.ts";
import { callSystemPrompt, ownerCallPrompt, ownerTextPrompt, textsForModel } from "../src/calls/brain.ts";
import { mannerFor } from "../src/persona.ts";
import { numbersIn, plainNumber } from "../src/calls/gvweb/page.ts";
import { readThread, sendText, type TextLine, type TextPage } from "../src/calls/gvweb/texts.ts";
import { MAX_TEXTS_PER_HOUR, RING_BACK_MS, ScheduledCalls, TEXT_TURNS, type ScheduledCallDeps } from "../src/calls/scheduled.ts";
import { Db } from "../src/db.ts";
import { ListStore } from "../src/lists.ts";
import { defaultSettings } from "../src/settings.ts";
import { TimerService } from "../src/timers.ts";
import { createLogger } from "../src/util/log.ts";
import { tempDir } from "./tmp-dirs.ts";

const MY = "+14155552100";
const log = createLogger("call-texts-test");
const them = (text: string): TextLine => ({ mine: false, text });
const me = (text: string): TextLine => ({ mine: true, text });

/** A ScheduledCalls that can only text: the model is a script of replies, sending is recorded. */
function rig(o: { replies: string[]; level?: "basic" | "look" | "all"; sendFails?: string; active?: () => boolean; found?: string } = { replies: [] }) {
  const db = new Db(":memory:");
  const now = { v: new Date(2026, 10, 30, 10, 0).getTime() };
  const timers = new TimerService(db, log, () => {}, () => now.v);
  const settings = defaultSettings();
  settings.calls = { enabled: true, maxMinutes: 3, via: "gvweb", myNumber: MY, textMe: true };
  settings.persona.userName = "Casey";
  const x = {
    prompts: [] as string[],
    systems: [] as string[],
    sent: [] as string[],
    posts: [] as string[],
    notices: [] as { title: string; body: string }[],
    looked: [] as { ask: string; verified: boolean }[],
    acted: [] as string[],
    laters: [] as { ms: number; fn: () => void }[],
    records: [] as string[],
  };
  const replies = o.replies.slice();
  const deps: ScheduledCallDeps = {
    log,
    settings: () => settings,
    timers,
    lists: new ListStore(db),
    calls: { ownerCallProblem: async () => null, placeOwnerCall: async () => assert.fail("a text never dials by itself"), active: () => o.active?.() ?? false },
    context: async () => "Calendar (today): 15:00 Dentist",
    conversation: (p) => p ?? "texts-chat",
    post: (_c, text) => void x.posts.push(text),
    record: (e) => void x.records.push(`${e.tool}:${e.status}:${e.label}`),
    notify: (title, body) => void x.notices.push({ title, body }),
    clock: () => now.v,
    after: (ms, fn) => void x.laters.push({ ms, fn }),
    followUps: { on: () => true, add: (text) => ({ note: `Noted: ${text}.`, ok: true }) },
    assistant: {
      level: () => o.level ?? "all",
      look: async (ask, lo) => {
        x.looked.push({ ask, verified: lo.verified });
        return o.found ?? "Rain from four, 12 degrees.";
      },
      act: async (ask) => {
        x.acted.push(ask);
        return "done";
      },
    },
    texting: {
      brain: async (system, prompt) => {
        x.systems.push(system);
        x.prompts.push(prompt);
        const r = replies.shift();
        if (r === undefined) throw new Error("the model didn't answer.");
        return r;
      },
      send: async (text) => {
        if (o.sendFails) throw new Error(o.sendFails);
        x.sent.push(text);
      },
    },
  };
  return { sc: new ScheduledCalls(deps), timers, settings, now, x, done: () => (timers.dispose(), db.close()) };
}

test("the personality from Settings is in a text's and an owner call's prompt, and not in a call to someone else", () => {
  const manner = mannerFor({ name: "Argus", preset: "butler", userName: "Sam", honorific: "sir" });
  assert.match(manner, /first-rate English butler/);
  const text = ownerTextPrompt({ assistantName: "Argus", userName: "Sam", now: "now", manner });
  assert.ok(text.includes(`- Your personality, which shows in your texts as it does in the app (the other rules here still come first): ${manner}`));
  assert.doesNotMatch(ownerTextPrompt({ assistantName: "Argus", userName: "Sam", now: "now" }), /Your personality/);
  const brief = { assistantName: "Argus", userName: "Sam", calleeName: "Sam", goal: "check in", maxSeconds: 60, manner };
  const call = ownerCallPrompt({ ...brief, owner: { kind: "checkin", purpose: "check in", now: "Tuesday", hour: 18, snoozesLeft: 3 } });
  assert.ok(call.includes(`what you say on this call as it does in the app (the other rules here still come first): ${manner}`));
  assert.doesNotMatch(callSystemPrompt({ ...brief, calleeName: "the dentist", goal: "book a check-up" }), /butler|Your personality/);
  // A long personality of the user's own is cut, since a call's prompt goes out again on every turn.
  const long = mannerFor({ name: "Argus", preset: "custom", userName: "Sam", honorific: "", customPrompt: "Speak plainly. ".repeat(200) });
  assert.ok(long.length <= 901 && long.endsWith("…"), String(long.length));
});

test("the text prompt: what a text may do follows the setting; the conversation as the model sees it", () => {
  const all = ownerTextPrompt({ assistantName: "Argus", userName: "Casey", now: "Monday 30 November, 10:00", context: "Calendar (today): 15:00 Dentist", canCall: true, canFollow: true, canLook: true, canDo: true });
  assert.match(all, /Casey has texted your phone number from their own phone, and you text back\. It's Monday 30 November, 10:00\./);
  for (const line of ["- CALL: ", "- REMIND: ", "- LIST: ", "- FOLLOW: ", "- LOOK: ", "- DO: "]) assert.ok(all.includes(line), line);
  assert.match(all, /You can't do these from a text, because a sender's number can be faked: you phone them straight away/);
  assert.match(all, /Calendar \(today\): 15:00 Dentist/);
  assert.doesNotMatch(all, /SNOOZE|LATER:|END:/, "nothing that only makes sense on a call");
  const basic = ownerTextPrompt({ assistantName: "Argus", userName: "", now: "now" });
  assert.doesNotMatch(basic, /- (CALL|FOLLOW|LOOK|DO): /);
  assert.match(basic, /Those are the only things you can do from a text/);
  assert.match(basic, /the user has texted/);

  const seen = textsForModel([them("a"), me("b"), them("what's the\nweather?")]);
  assert.equal(seen, "The texts so far, oldest first:\nThem: a\nYou: b\nThem: what's the weather?\n\nWhat do you text back?");
  assert.match(textsForModel([them("x")], ["Found out (weather): rain."]), /\[Found out \(weather\): rain\.\]\n\nWhat do you text back, now that you know that\?$/);
  assert.equal(textsForModel(Array.from({ length: 14 }, (_, i) => them(`m${i}`))).split("\n").filter((l) => l.startsWith("Them:")).length, 10, "the last ten");
});

test("a text answered from the notes: one model turn, the reply sent, both kept in the Texts chat; nothing else happens", async () => {
  const r = rig({ replies: ["You've got the dentist at 3 today."] });
  await r.sc.text([them("hi"), me("Hi!"), them("what's on today?")]);
  assert.deepEqual(r.x.sent, ["You've got the dentist at 3 today."]);
  assert.equal(r.x.prompts.length, 1);
  assert.match(r.x.prompts[0]!, /Them: hi\nYou: Hi!\nThem: what's on today\?/);
  assert.match(r.x.systems[0]!, /Calendar \(today\): 15:00 Dentist/);
  assert.equal(r.x.posts[0], "**You texted**\n\n> what's on today?\n\n**I texted back**\n\n> You've got the dentist at 3 today.");
  assert.deepEqual(r.x.records, ["text_in:done:You texted, and I texted back"]);
  assert.equal(r.x.notices.length, 0, "the reply is on their phone: no notice on top");
  assert.equal(r.timers.pending().length, 0);
  // Nothing of theirs unanswered (the last message is Argus's): nothing is sent.
  await r.sc.text([them("hi"), me("Hi!")]);
  assert.equal(r.x.sent.length, 1);
  r.done();
});

test("a reminder and a list item by text: done, then the model is asked again and its second text is the one sent", async () => {
  const r = rig({ replies: ["On it.\nREMIND: 5pm | pick up the dry cleaning\nLIST: shopping | milk", "Reminder set for 5 pm, and milk is on your shopping list.\nREMIND: 5pm | pick up the dry cleaning"] });
  await r.sc.text([them("remind me at 5 to pick up the dry cleaning and add milk to shopping")]);
  assert.deepEqual(r.x.sent, ["Reminder set for 5 pm, and milk is on your shopping list."]);
  assert.equal(r.x.prompts.length, 2, "the repeated line in the second reply isn't done again, so there's no third turn");
  assert.match(r.x.prompts[1]!, /\[Done: Reminder set for .*: pick up the dry cleaning\.\]\n\[Done: Added "milk" to .*\]\n\nWhat do you text back, now that you know that\?$/);
  const pending = r.timers.pending();
  assert.deepEqual(pending.map((t) => [t.kind, t.label]), [["reminder", "pick up the dry cleaning"]]);
  assert.match(r.x.posts[0]!, /\*\*Done\*\*\n\n- Reminder set for .*: pick up the dry cleaning\.\n- Added "milk" to /);
  r.done();
});

test("a lookup by text: read-only and as an unverified sender; switched off, the model is told so", async () => {
  const r = rig({ replies: ["LOOK: what's the weather this afternoon?", "Rain from four, about 12 degrees. Take a coat to the dentist."] });
  await r.sc.text([them("what's the weather doing later?")]);
  assert.deepEqual(r.x.looked, [{ ask: "what's the weather this afternoon?", verified: false }], "a sender's number is no more certain than a caller's");
  assert.match(r.x.prompts[1]!, /\[Found out \(what's the weather this afternoon\?\): Rain from four, 12 degrees\.\]/);
  assert.deepEqual(r.x.sent, ["Rain from four, about 12 degrees. Take a coat to the dentist."]);
  assert.doesNotMatch(r.x.posts[0]!, /\*\*Done\*\*/, "a lookup isn't something done");
  r.done();

  const off = rig({ replies: ["LOOK: weather?", "I can't check that by text; ask me in the app."], level: "basic" });
  await off.sc.text([them("weather?")]);
  assert.equal(off.x.looked.length, 0);
  assert.match(off.x.prompts[1]!, /\[Not done: Looking things up on a call is switched off/);
  assert.doesNotMatch(off.x.systems[0]!, /- (LOOK|DO): /);
  assert.deepEqual(off.x.sent, ["I can't check that by text; ask me in the app."]);
  off.done();
});

test("something to do, asked by text: nothing is done from the text; Argus says it's calling and the call to Your number is set once the reply has gone", async () => {
  const r = rig({ replies: ['Calling you now to do that.\nDO: text Sam "running ten minutes late"', "Calling you now to send that to Sam."] });
  await r.sc.text([them("text Sam that I'm running ten minutes late")]);
  assert.equal(r.x.acted.length, 0, "a text does nothing stronger than a call they made");
  assert.match(r.x.prompts[1]!, /\[Done: You'll phone them now to do this, so it's certain it's them: text Sam "running ten minutes late"\. Text that you're calling them now to do it\.\]/);
  assert.deepEqual(r.x.sent, ["Calling you now to send that to Sam."]);
  const call = r.timers.pending();
  assert.equal(call.length, 1);
  assert.deepEqual([call[0]!.label, call[0]!.dueAt, call[0]!.call?.kind], ["Calling about your text", r.now.v + RING_BACK_MS, "custom"]);
  assert.equal(call[0]!.call?.purpose, `I texted you a moment ago and asked for this; you're calling so you know it's me: text Sam "running ten minutes late"`);
  assert.match(r.x.posts[0]!, /\*\*Done\*\*\n\n- To do on a call to you: text Sam "running ten minutes late"/);
  r.done();

  // "Call me": a call to them at the time asked for, under the text's own name.
  const c = rig({ replies: ["CALL: in 1 minute | call you as you asked", "Calling you in a minute."] });
  await c.sc.text([them("call me")]);
  assert.deepEqual(c.timers.pending().map((t) => [t.kind, t.call?.purpose, t.dueAt]), [["routine", "call you as you asked", c.now.v + 60_000]]);
  assert.deepEqual(c.x.sent, ["Calling you in a minute."]);
  c.done();
});

test("a reply that can't be made or sent is a notice with what it would have said; what was done still stands", async () => {
  const r = rig({ replies: ["Reminder set.\nREMIND: 5pm | call the vet", "Your reminder for 5 pm is set."], sendFails: "Google Voice didn't show the message as sent." });
  await r.sc.text([them("remind me at 5 to call the vet")]);
  assert.equal(r.x.sent.length, 0);
  assert.deepEqual(r.x.notices.map((n) => n.title), ["I couldn't answer your text"]);
  assert.equal(r.x.notices[0]!.body, "I couldn't send my reply: Google Voice didn't show the message as sent. It was: Your reminder for 5 pm is set.");
  assert.match(r.x.posts[0]!, /\*\*What I'd have texted back \(it couldn't be sent\)\*\*\n\n> Your reminder for 5 pm is set\./);
  assert.equal(r.timers.pending().length, 1, "the reminder was set all the same");
  assert.deepEqual(r.x.records, ["text_in:error:You texted (not answered)"]);
  r.done();

  // The model never answers: told, nothing sent.
  const quiet = rig({ replies: [] });
  await quiet.sc.text([them("hello?")]);
  assert.equal(quiet.x.sent.length, 0);
  assert.equal(quiet.x.notices[0]!.body, "I couldn't work out a reply: the model didn't answer.");
  assert.match(quiet.x.posts[0]!, /\*\*I couldn't answer:\*\* the model didn't answer\./);
  quiet.done();

  // Done, but the words never came: the reply says what was done.
  const half = rig({ replies: ["REMIND: 5pm | call the vet"] });
  await half.sc.text([them("remind me at 5 to call the vet")]);
  assert.match(half.x.sent[0]!, /^Done: Reminder set for .*: call the vet\.$/);
  half.done();
});

test("a reply waits for a call to end; no more model turns than allowed; a flood of texts stops being answered, told once", async () => {
  let active = true;
  const r = rig({ replies: ["Hello."], active: () => active });
  const going = r.sc.text([them("hi")]);
  await new Promise((res) => setTimeout(res, 10));
  assert.equal(r.x.sent.length, 0, "the window is the call's while one is up");
  active = false;
  for (const l of r.x.laters.splice(0)) l.fn();
  await going;
  assert.deepEqual(r.x.sent, ["Hello."]);
  r.done();

  // A model that keeps writing new lines is stopped after TEXT_TURNS turns; the last words it gave are sent.
  const loop = rig({ replies: ["LIST: shopping | a", "Adding.\nLIST: shopping | b", "Still adding.\nLIST: shopping | c", "never asked"] });
  await loop.sc.text([them("add a, b and c to shopping")]);
  assert.equal(loop.x.prompts.length, TEXT_TURNS);
  assert.deepEqual(loop.x.sent, ["Still adding."]);
  loop.done();

  const flood = rig({ replies: Array.from({ length: MAX_TEXTS_PER_HOUR + 5 }, () => "Ok.") });
  for (let i = 0; i < MAX_TEXTS_PER_HOUR + 3; i++) await flood.sc.text([them(`auto-reply ${i}`)]);
  assert.equal(flood.x.sent.length, MAX_TEXTS_PER_HOUR);
  assert.deepEqual(flood.x.notices.map((n) => n.title), ["I've stopped answering texts for a while"]);
  flood.now.v += 61 * 60_000;
  await flood.sc.text([them("it's really me")]);
  assert.equal(flood.x.sent.length, MAX_TEXTS_PER_HOUR + 1, "an hour on, answered again");
  flood.done();
});

// ───────────── the page (a stand-in for Google Voice's Messages page, real browser) ─────────────

const OTHER = "+14155552199";
/** The Messages page as seen on 2026-11-29, as far as texts.ts reads it: the pane for ?itemId=t.<number>. */
const PAGE = `<!doctype html><html><head><meta charset="utf-8"><title>Voice - Messages</title></head><body>
<a gv-test-id="sidenav-messages" role="tab" aria-label="Messages">Messages</a>
<div id="root"></div>
<script>
(async () => {
  const id = new URL(location.href).searchParams.get("itemId") || "";
  if (!id.startsWith("t.")) return;
  const number = id.slice(2);
  const state = await (await fetch("/thread?n=" + encodeURIComponent(number))).json();
  const d = document.createElement("gv-thread-details");
  const h = document.createElement("gv-thread-details-header");
  const ten = state.shown.replace(/\\D/g, "").slice(-10);
  h.innerText = "Call " + ten.split("").join(" ") + " \\u202a(" + ten.slice(0, 3) + ") " + ten.slice(3, 6) + "-" + ten.slice(6) + "\\u202c More options";
  d.append(h);
  const list = document.createElement("gv-message-list");
  d.append(list);
  const add = (m) => {
    const item = document.createElement("gv-message-item");
    item.innerHTML = '<div class="full-container ' + m.way + '"><gv-annotation class="content"></gv-annotation></div>';
    item.querySelector("gv-annotation").innerText = m.text;
    list.append(item);
  };
  const entry = document.createElement("gv-message-entry");
  entry.innerHTML = '<textarea class="message-input" aria-label="Text message"></textarea><button aria-label="Send message" disabled>Send</button>';
  d.append(entry);
  const box = entry.querySelector("textarea"), send = entry.querySelector("button");
  box.addEventListener("input", () => (send.disabled = !box.value.trim()));
  send.addEventListener("click", async () => {
    const text = box.value;
    await fetch("/send?n=" + encodeURIComponent(number), { method: "POST", body: text });
    box.value = "";
    send.disabled = true;
    if (!state.swallow) add({ way: "outgoing", text });
  });
  document.getElementById("root").append(d);
  // The messages arrive a moment after the pane, as on the real page.
  setTimeout(() => state.items.forEach(add), 300);
})();
</script></body></html>`;

describe("texts on the page (real browser, a stand-in Messages page)", { skip: findAgentBrowser() ? false : "no Chromium-based browser installed" }, () => {
  let server: http.Server;
  let chrome: ChildProcess | null = null;
  let browser: Browser;
  let ctx: BrowserContext;
  let profile = "";
  let p: TextPage;
  const threads: Record<string, { shown?: string; swallow?: boolean; slowSend?: number; items: { way: string; text: string }[] }> = {};
  const sent: { to: string; text: string }[] = [];
  /** Called when a send reaches the server, before it's answered (slowSend holds the answer back). */
  let onSend: ((to: string) => void) | null = null;

  before(async () => {
    server = http.createServer((req, res) => {
      const u = new URL(req.url ?? "/", "http://x");
      const n = u.searchParams.get("n") ?? "";
      if (u.pathname === "/thread") {
        const t = threads[n] ?? { items: [] };
        res.setHeader("content-type", "application/json");
        return void res.end(JSON.stringify({ shown: t.shown ?? n, swallow: !!t.swallow, items: t.items }));
      }
      if (u.pathname === "/send") {
        let raw = "";
        req.on("data", (c) => (raw += c));
        return void req.on("end", () => {
          sent.push({ to: n, text: raw });
          onSend?.(n);
          setTimeout(() => res.end("ok"), threads[n]?.slowSend ?? 0);
        });
      }
      res.setHeader("content-type", "text/html; charset=utf-8");
      res.end(PAGE);
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const port = (server.address() as AddressInfo).port;
    assert.ok(port !== 7717 && port !== 7718);
    p = { origin: `http://127.0.0.1:${port}`, account: 0, numbersIn, plain: plainNumber };
    profile = tempDir("jarvis-texts-browser-");
    chrome = spawn(findAgentBrowser()!.exe, [...agentLaunchArgs(profile, true), "about:blank"], { stdio: "ignore", windowsHide: true });
    let debugPort = 0;
    for (let i = 0; i < 100 && !debugPort; i++) {
      await new Promise((r) => setTimeout(r, 200));
      try {
        debugPort = Number(fs.readFileSync(path.join(profile, "DevToolsActivePort"), "utf8").split(/\r?\n/)[0]);
      } catch {}
    }
    assert.ok(debugPort > 0, "the test browser started");
    const { chromium } = await import("playwright-core");
    browser = await chromium.connectOverCDP(`http://127.0.0.1:${debugPort}`, { timeout: 20_000 });
    ctx = browser.contexts()[0]!;
  });

  after(async () => {
    await browser?.close().catch(() => {});
    chrome?.kill();
    server?.close();
    await new Promise((r) => setTimeout(r, 600));
    try {
      fs.rmSync(profile, { recursive: true, force: true });
    } catch {}
  });

  it("reads the user's conversation by its address, in a tab of its own that is closed again", async () => {
    threads[MY] = { items: [{ way: "incoming", text: "hi" }, { way: "outgoing", text: "Hi!" }, { way: "incoming", text: "what's on today?" }] };
    const tabs = ctx.pages().length;
    assert.deepEqual(await readThread(ctx, p, MY), [them("hi"), me("Hi!"), them("what's on today?")]);
    assert.equal(ctx.pages().length, tabs, "the tab it used is gone");
    // No messages yet: an empty conversation, not an error.
    assert.deepEqual(await readThread(ctx, p, "+14155552111"), []);
  });

  it("another tab opening at the same moment isn't taken for its own (read, or closed)", async () => {
    // Seen under load: the browser's own blank tab attached late and was taken for the conversation's tab, read for
    // 20 s ("the conversation didn't open") and then closed.
    threads[MY] = { items: [{ way: "incoming", text: "hi" }] };
    const cdp = await ctx.browser()!.newBrowserCDPSession();
    try {
      for (let i = 0; i < 3; i++) {
        const [lines, other] = await Promise.all([
          readThread(ctx, p, MY),
          cdp.send("Target.createTarget", { url: "about:blank", background: true }) as Promise<{ targetId: string }>,
        ]);
        assert.deepEqual(lines, [them("hi")]);
        const { targetInfos } = (await cdp.send("Target.getTargets")) as { targetInfos: { targetId: string }[] };
        assert.ok(targetInfos.some((t) => t.targetId === other.targetId), "the other tab is still open");
        await cdp.send("Target.closeTarget", { targetId: other.targetId });
      }
    } finally {
      await cdp.detach().catch(() => {});
    }
  });

  it("refuses a pane that names another number, and a message whose sender can't be told", async () => {
    threads[OTHER] = { shown: "+14155552177", items: [{ way: "incoming", text: "not yours" }] };
    await assert.rejects(readThread(ctx, p, OTHER), /wasn't yours/);
    await assert.rejects(sendText(ctx, p, OTHER, "hello"), /wasn't yours, so nothing was sent/);
    threads["+14155552122"] = { items: [{ way: "incoming", text: "a" }, { way: "", text: "b" }] };
    await assert.rejects(readThread(ctx, p, "+14155552122"), /couldn't tell the sender/);
    assert.equal(sent.length, 0);
  });

  it("sends one text and sees it go; an empty one is refused; one the page never shows as sent is an error, not sent twice", async () => {
    threads[MY] = { items: [{ way: "incoming", text: "what's on today?" }] };
    const tabs = ctx.pages().length;
    await sendText(ctx, p, MY, "  You've got the dentist at 3.  ");
    assert.deepEqual(sent, [{ to: MY, text: "You've got the dentist at 3." }]);
    assert.equal(ctx.pages().length, tabs);
    await assert.rejects(sendText(ctx, p, MY, "   "), /nothing to send/);
    threads["+14155552133"] = { swallow: true, items: [{ way: "incoming", text: "hello" }] };
    await assert.rejects(sendText(ctx, p, "+14155552133", "hi there", { sentWaitMs: 2000 }), /didn't show the message as sent/);
    assert.equal(sent.filter((s) => s.to === "+14155552133").length, 1, "pressed once");
  });

  it("a second click that lands while the first is still sending doesn't send it again", async () => {
    // Seen under load: the browser's click on Send timed out but landed, the in-page press went too, and the page
    // (still sending the first: box full, button enabled) sent the text twice. Here a second click lands on purpose.
    const N = "+14155552144";
    threads[N] = { slowSend: 1500, items: [{ way: "incoming", text: "you there?" }] };
    let late: Promise<unknown> | null = null;
    onSend = (to) => {
      if (to !== N || late) return;
      const tab = ctx.pages().find((pg) => pg.url().includes(encodeURIComponent(N)));
      late = tab ? tab.evaluate(`document.querySelector('button[aria-label="Send message"]').click()`).catch(() => {}) : Promise.resolve();
    };
    try {
      await sendText(ctx, p, N, "Yes, here.");
    } finally {
      onSend = null;
    }
    assert.ok(late, "the second click was made");
    await late;
    await new Promise((r) => setTimeout(r, 300));
    assert.deepEqual(sent.filter((s) => s.to === N), [{ to: N, text: "Yes, here." }], "sent once");
  });
});
