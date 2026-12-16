/**
 * Security review of the browser agent's keys and private fields (2026-12-14), in a real headless browser on a
 * throwaway profile against pages served on a random local port (never 7717/7718):
 *  • Space and Enter wherever focus is (another site's payment frame too) ask as a click there would;
 *  • any other key outside a text box may be a site's own shortcut (Gmail: # deletes) and asks;
 *  • copying a private field (or a selection holding one) is refused;
 *  • private-field shapes beyond a field's own words: card-expiry dropdowns, digit-per-box widgets, a nameless CVV,
 *    fields in an open shadow root; and ordinary fields that must stay readable.
 * Plus the key rules as a table (keyVerdict), which need no browser.
 */
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { BrowserSession, MASK_OFF_JS, MASK_ON_JS } from "../src/browser/session.ts";
import { findAgentBrowser } from "../src/browser/launch.ts";
import { keyVerdict, type KeyFacts } from "../src/browser/sensitive.ts";
import type { ElementFacts } from "../src/browser/snapshot.ts";
import { createLogger } from "../src/util/log.ts";
import { tempDir } from "./tmp-dirs.ts";

// A mail list: document-level shortcuts, as Gmail's (# deletes the open message, e archives, Shift+I marks read).
const MAIL = `<!doctype html><title>Inbox</title><h1>Inbox</h1>
<input id="q" type="search" aria-label="Search mail">
<button id="refresh">Refresh</button>
<div id="row" tabindex="0">Lunch on Friday?</div>
<script>
window.__keys = [];
document.addEventListener("keydown", (e) => {
  if (e.target.closest && e.target.closest("input,textarea,[contenteditable]")) return;
  window.__keys.push(e.key);
  if (e.key === "#") document.getElementById("row")?.remove();
});
</script>`;

// A payment frame from another site and a chat frame from this one, each with a button.
const SHOP = (other: string) => `<!doctype html><title>Checkout</title><h1>Checkout</h1>
<iframe id="payf" title="Payment" src="${other}/payframe" width="420" height="120"></iframe>
<iframe id="chatf" title="Chat" src="/chatframe" width="420" height="120"></iframe>`;
const PAYFRAME = `<!doctype html><title>Pay</title><button id="pay" onclick="window.__paid=(window.__paid||0)+1">Pay $20.00</button>
<button id="info" onclick="window.__info=(window.__info||0)+1">Show details</button>
<input id="cc" autocomplete="cc-number" aria-label="Card" value="4111 1111 1111 1111">`;
const CHATFRAME = `<!doctype html><title>Chat</title><button id="send" onclick="window.__sent=(window.__sent||0)+1">Send message</button>`;

// Private shapes, and ordinary fields that look a little like them.
const SECRET_VALUES = ["4929", "7701", "3355", "8642", "918", "shadow-pass-77", "zebra-key-9931"];
const SHAPES = `<!doctype html><title>Shapes</title><h1>Pay</h1>
<form id="pay" action="/paid">
  <div id="cardno" aria-label="Card number"><input id="c1" maxlength="4" value="4929"><input id="c2" maxlength="4" value="7701"><input id="c3" maxlength="4" value="3355"><input id="c4" maxlength="4" value="8642"></div>
  <div><input id="num" autocomplete="cc-number"><input id="cvv" inputmode="numeric" maxlength="4" value="918"></div>
  <label for="em">Expiry</label>
  <select id="em" name="exp_month"><option>01</option><option>02</option><option selected>08</option></select>
  <select id="ey" name="expYear" aria-label="Expiry year"><option>2027</option><option selected>2029</option></select>
  <div><input id="noc" autocomplete="cc-name" aria-label="Name on card"><select id="mm" aria-label="MM"><option>01</option><option selected>11</option></select></div>
</form>
<p>Enter the code we sent</p>
<div id="otp"><input id="o1" maxlength="1" inputmode="numeric" value="5"><input id="o2" maxlength="1" inputmode="numeric" value="2"><input id="o3" maxlength="1" inputmode="numeric" value="6"><input id="o4" maxlength="1" inputmode="numeric" value="4"></div>
<div id="dob" aria-label="Date of birth"><input id="d1" maxlength="2" value="04"><input id="d2" maxlength="2" value="12"><input id="d3" maxlength="4" value="1990"></div>
<p>Phone number</p>
<div id="phone"><input id="p1" maxlength="3" aria-label="Area code" value="415"><input id="p2" maxlength="3" value="555"><input id="p3" maxlength="4" value="2100"></div>
<div id="cart"><input id="qty" name="qty" inputmode="numeric" maxlength="3" value="12"><input id="zip" name="zip" inputmode="numeric" maxlength="5" value="37604"></div>
<label for="yr">Year</label><select id="yr"><option>2019</option><option selected>2021</option></select>
<label for="size">Party size</label><select id="size"><option>2</option><option selected>4</option></select>
<div id="rc" contenteditable="true" aria-label="Recovery code">zebra-key-9931</div>
<p>Visible words</p>
<x-login id="host"></x-login>
<script>
const r = document.getElementById("host").attachShadow({ mode: "open" });
r.innerHTML = '<label for="sp">Password</label><input id="sp" value="shadow-pass-77"><label for="su">User</label><input id="su" value="sam">';
</script>`;

// A sign-in widget whose fields live in a closed shadow root: the page's own code can't see them (the test keeps a
// handle to change the value).
const CLOSED = `<!doctype html><title>Closed</title><h1>Sign in</h1><x-signin id="host"></x-signin>
<script>
const r = document.getElementById("host").attachShadow({ mode: "closed" });
r.innerHTML = '<label for="p">Password</label><input id="p" type="password" style="font-size:22px;width:320px;color:#000" value="closed-root-secret"><input id="u" value="sam" style="width:200px">';
window.__closedPw = r.getElementById("p");
window.__closedPw.type = "text";
</script>`;

const browserExe = findAgentBrowser();

describe("browser keys and private fields (real browser)", { skip: browserExe ? false : "no Chromium-based browser installed" }, () => {
  let server: http.Server;
  let base = "";
  let other = "";
  let session: BrowserSession;
  let profile = "";
  const refFor = (text: string, re: RegExp): string => {
    for (const line of text.split("\n")) if (re.test(line)) return /\[((?:f\d+)?e\d+)\]/.exec(line)![1]!;
    throw new Error(`no line matching ${re} in:\n${text}`);
  };
  const asker = (answer: boolean) => {
    const asked: { title: string; body: string }[] = [];
    return { asked, ask: async (title: string, body: string) => (asked.push({ title, body }), answer) };
  };

  before(async () => {
    server = http.createServer((req, res) => {
      const u = new URL(req.url ?? "/", "http://x");
      res.setHeader("content-type", "text/html; charset=utf-8");
      if (u.pathname === "/shop") res.end(SHOP(other));
      else if (u.pathname === "/payframe") res.end(PAYFRAME);
      else if (u.pathname === "/chatframe") res.end(CHATFRAME);
      else if (u.pathname === "/shapes") res.end(SHAPES);
      else if (u.pathname === "/closed") res.end(CLOSED);
      else res.end(MAIL);
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const port = (server.address() as AddressInfo).port;
    assert.ok(port !== 7717 && port !== 7718);
    base = `http://127.0.0.1:${port}`;
    other = `http://localhost:${port}`;
    profile = tempDir("jarvis-agent-keys-");
    session = new BrowserSession({ log: createLogger("test"), headless: true, profileDir: profile });
    session.allowPrivate.add("127.0.0.1");
    session.allowPrivate.add("localhost");
  });

  after(async () => {
    await session?.quit();
    server?.close();
    await new Promise((r) => setTimeout(r, 300));
    try {
      fs.rmSync(profile, { recursive: true, force: true });
    } catch {}
  });

  it("asks before a key outside a text box (a site's own shortcut), and the key isn't sent when declined", async () => {
    const text = await session.open(`${base}/mail`);
    const page = await session.current();
    const no = asker(false);
    await assert.rejects(session.press("#", no.ask), /declined/);
    assert.match(no.asked[0]!.title, /^Press # on 127\.0\.0\.1\?/);
    assert.match(no.asked[0]!.body, /outside a text box may run one of the site's own keyboard shortcuts/);
    await assert.rejects(session.press("Shift+i", no.ask), /declined/);
    await assert.rejects(session.press("e", no.ask), /declined/);
    await assert.rejects(session.press("Enter", no.ask), /declined/);
    await assert.rejects(session.press("Delete", no.ask), /declined/);
    assert.deepEqual(await page.evaluate("window.__keys"), [], "no declined key reached the page");
    assert.equal(await page.evaluate(`!!document.getElementById("row")`), true);
    // On a focused button or row it's the same: the key bubbles to the page's shortcuts.
    await page.focus("#refresh");
    await assert.rejects(session.press("#", no.ask), /declined/);
    await page.focus("#row");
    await assert.rejects(session.press("Space", no.ask), /declined/);
    assert.equal(no.asked.length, 7);
    // Moving about, select all and copy don't ask.
    for (const key of ["Tab", "Shift+Tab", "ArrowDown", "PageDown", "End", "Escape", "Control+a", "Control+c"]) await session.press(key, no.ask);
    assert.equal(no.asked.length, 7, "navigation keys asked");
    // In a text box a key is text.
    await session.press("#", no.ask, refFor(text, /searchbox "Search mail"|input "Search mail"/));
    assert.equal(no.asked.length, 7);
    assert.equal(await page.evaluate(`document.getElementById("q").value`), "#");
    // Approved, it goes through.
    await page.evaluate("document.activeElement.blur(); window.__keys = []");
    await session.press("#", async () => true);
    assert.deepEqual(await page.evaluate("window.__keys"), ["#"]);
  });

  it("asks before Space or Enter on a button inside another site's frame (and this site's), as a click would", async () => {
    await session.open(`${base}/shop`);
    const page = await session.current();
    const pay = page.frames().find((f) => f.url().endsWith("/payframe"))!;
    const chat = page.frames().find((f) => f.url().endsWith("/chatframe"))!;
    const no = asker(false);
    await pay.focus("#pay");
    await assert.rejects(session.press("Space", no.ask), /declined/);
    assert.match(no.asked[0]!.title, /Press Space on "Pay \$20\.00"/);
    assert.match(no.asked[0]!.body, /pays for, orders or books/);
    await assert.rejects(session.press("Enter", no.ask), /declined/);
    assert.equal(await pay.evaluate("window.__paid || 0"), 0, "the payment button wasn't pressed");
    await chat.focus("#send");
    await assert.rejects(session.press("Space", no.ask), /declined/);
    assert.match(no.asked[2]!.body, /sends or posts/);
    assert.equal(await chat.evaluate("window.__sent || 0"), 0);
    // A harmless button in the frame: no question, and the key lands there.
    await pay.focus("#info");
    await session.press("Space", no.ask);
    assert.equal(no.asked.length, 3);
    assert.equal(await pay.evaluate("window.__info || 0"), 1);
    // Approved, the payment button is pressed in its frame.
    await pay.focus("#pay");
    await session.press("Enter", async () => true);
    assert.equal(await pay.evaluate("window.__paid || 0"), 1);
    // A character into the frame's card field is refused as typing is.
    await pay.focus("#cc");
    await assert.rejects(session.press("4", async () => true), /card field/);
  });

  it("never copies a private field: focused, by ref, in another site's frame, or in the selection", async () => {
    let text = await session.open(`${base}/shapes`);
    const page = await session.current();
    const yes = async () => true;
    await assert.rejects(session.press("Control+c", yes, refFor(text, /private, filled/)), /never copy/);
    await page.focus("#cvv");
    await assert.rejects(session.press("Control+c", yes), /never copy/);
    await assert.rejects(session.press("Meta+x", yes), /never copy/);
    await assert.rejects(session.press("Shift+Delete", yes), /never copy/);
    // Inside an open shadow root.
    await page.focus("#sp");
    await assert.rejects(session.press("Control+c", yes), /never copy/);
    // Select all on the page takes in the private recovery code: copying that is refused too.
    await page.focus("#size");
    await page.evaluate("document.activeElement.blur()");
    await session.press("Control+a", yes);
    await assert.rejects(session.press("Control+c", yes), /never copy/);
    // An ordinary field copies.
    text = await session.snapshot().then((s) => s.text);
    await page.evaluate("getSelection().removeAllRanges()");
    await session.press("Control+c", yes, refFor(text, /input "qty"/));
    // Another site's frame.
    await session.open(`${base}/shop`);
    const pay = (await session.current()).frames().find((f) => f.url().endsWith("/payframe"))!;
    await pay.focus("#cc");
    await assert.rejects(session.press("Control+c", yes), /never copy/);
  });

  it("keeps card-expiry dropdowns, digit-per-box codes and card numbers, a nameless CVV and shadow-root fields private", async () => {
    const text = await session.open(`${base}/shapes`);
    for (const v of SECRET_VALUES) assert.ok(!text.includes(v), `snapshot shows ${v}:\n${text}`);
    for (const v of ["5", "2", "6", "4"]) assert.ok(!text.includes(`value="${v}"`), `snapshot shows the code digit ${v}`);
    assert.doesNotMatch(text, /\*08|\*2029|\*11\b/, "an expiry choice shows");
    assert.match(text, /select "Expiry" \(options: 01 \| 02 \| 08, private, chosen, hidden from you\)/);
    // Ordinary fields still read as they are.
    for (const v of ['value="04"', 'value="1990"', 'value="415"', 'value="2100"', 'value="12"', 'value="37604"', "*2021", "*4", 'value="sam"'])
      assert.ok(text.includes(v), `${v} is hidden but shouldn't be:\n${text}`);
    const page = await session.current();
    const marked = (await page.evaluate(`[...document.querySelectorAll("[data-jr-secret]")].map((e) => e.id).sort().join(" ")`)) as string;
    assert.equal(marked, "c1 c2 c3 c4 cvv em ey mm noc num o1 o2 o3 o4 rc");
    // The shadow root's password box is marked there.
    assert.equal(await page.evaluate(`document.getElementById("host").shadowRoot.getElementById("sp").hasAttribute("data-jr-secret")`), true);
    assert.equal(await page.evaluate(`document.getElementById("host").shadowRoot.getElementById("su").hasAttribute("data-jr-secret")`), false);
    // Every one of them is covered in a picture (the shadow root's too), and nothing else is.
    await page.evaluate(`(${MASK_ON_JS})()`);
    const covered = (await page.evaluate(`window.__jrMasked.map(([e]) => e.id).sort().join(" ")`)) as string;
    await page.evaluate(MASK_OFF_JS);
    assert.equal(covered, "c1 c2 c3 c4 cvv em ey mm noc num o1 o2 o3 o4 rc sp");
    // Acting on them: a card's expiry isn't chosen, a card box isn't typed into, a code box asks.
    const no = asker(false);
    await assert.rejects(session.select(refFor(text, /select "Expiry"/), "02", no.ask), /card/);
    await assert.rejects(session.press("ArrowDown", no.ask, refFor(text, /select "Expiry"/)), /card/);
    await page.focus("#c1");
    await assert.rejects(session.press("1", no.ask), /card field/);
    await page.focus("#o1");
    await assert.rejects(session.press("1", no.ask), /declined/);
    assert.match(no.asked.at(-1)!.body, /verification code/);
  });

  it("covers a private field inside a closed shadow root in a screenshot (through DevTools), and takes the cover off after", async () => {
    const text = await session.open(`${base}/closed`);
    assert.ok(!text.includes("closed-root-secret"), "the snapshot can't read a closed root at all");
    const page = await session.current();
    const box = (await page.evaluate(`(() => { const r = window.__closedPw.getBoundingClientRect(); return [r.x, r.y, r.width, r.height]; })()`)) as number[];
    const clip = () => page.screenshot({ type: "png", clip: { x: box[0]! + 3, y: box[1]! + 3, width: box[2]! - 6, height: box[3]! - 6 } });
    // The page's own mask can't see it: only the DevTools pass covers it.
    await page.evaluate(`(${MASK_ON_JS})()`);
    const ownOnly = await page.evaluate("window.__jrMasked.length");
    await page.evaluate(MASK_OFF_JS);
    assert.equal(ownOnly, 0);
    const masked = async () => {
      await page.evaluate(`(${MASK_ON_JS})()`);
      assert.equal(await (session as unknown as { maskClosed(p: unknown): Promise<string> }).maskClosed(page), "ok");
      const covered = (await page.evaluate("window.__jrMasked.map(([e]) => e.id).join(' ')")) as string;
      const shot = await clip();
      await page.evaluate(MASK_OFF_JS);
      return { covered, shot };
    };
    const a = await masked();
    assert.equal(a.covered, "p", "only the private field is covered");
    const bare1 = await clip();
    await page.evaluate(`window.__closedPw.value = "another-secret-entirely"`);
    const b = await masked();
    assert.ok(a.shot.equals(b.shot), "the covered picture changes with what's typed");
    assert.ok(!bare1.equals(await clip()), "without the cover the text shows");
    assert.equal(await page.evaluate(`document.querySelectorAll("[data-jr-mask]").length`), 0);
    assert.equal(await page.evaluate(`window.__closedPw.getAttribute("style")`), "font-size:22px;width:320px;color:#000");
    // The agent's own screenshot runs it too.
    assert.ok((await session.screenshot()).length > 100);
  });

  it("a wait for text doesn't say whether it's what's typed in a private field", async () => {
    await session.open(`${base}/shapes`);
    assert.match(await session.wait({ text: "zebra-key-9931", seconds: 0.5 }, true), /didn't appear/);
    assert.match(await session.wait({ text: "Visible words", seconds: 2 }, true), /is on the page/);
  });
});

describe("key rules (keyVerdict)", () => {
  const key = (combo: string, extra: Partial<KeyFacts> = {}): KeyFacts => {
    const parts = combo.split("+");
    const last = parts.pop()!;
    return { combo, key: last === "Space" ? " " : last, ctrl: parts.includes("Control"), shift: parts.includes("Shift"), alt: parts.includes("Alt"), meta: parts.includes("Meta"), ...extra };
  };
  const el = (f: Partial<ElementFacts>): ElementFacts => ({
    tag: "div", type: "", role: "", name: "", label: "", context: "", href: "", password: false, cardField: false, inForm: false, submits: false,
    searchForm: false, formHasPassword: false, formPasswordFilled: false, formHasCard: false, formAction: "", ...f,
  });
  const at = (facts: ElementFacts | null, more: { opaque?: boolean; selSecret?: boolean } = {}) => ({ facts, opaque: false, selSecret: false, host: "mail.google.com", ...more });
  const reason = (v: ReturnType<typeof keyVerdict>) => ("refuse" in v ? `refuse: ${v.refuse}` : v.reason);

  it("asks before keys outside a text box, except moving about", () => {
    for (const k of ["#", "e", "r", "Shift+I", "Enter", "Space", "Delete", "Backspace", "F5", "Control+Enter", "Alt+d"])
      assert.match(String(reason(keyVerdict(key(k), at(null)))), /“.+” on mail\.google\.com outside a text box/, k);
    for (const k of ["Tab", "Shift+Tab", "ArrowDown", "Alt+ArrowLeft", "PageUp", "Home", "End", "Escape", "Control+a", "Meta+c"])
      assert.equal(reason(keyVerdict(key(k), at(null))), null, k);
  });

  it("keys in a text box are text; Enter there is a submit", () => {
    const box = el({ tag: "input", type: "text", editable: true, name: "Message" });
    for (const k of ["#", "e", "Shift+I", "Backspace", "Space", "Control+b"]) assert.equal(reason(keyVerdict(key(k), at(box))), null, k);
    assert.match(String(reason(keyVerdict(key("Enter"), at(box)))), /may send a message/);
  });

  it("Space and Enter on a button are a click there", () => {
    const pay = el({ tag: "button", name: "Pay now" });
    assert.match(String(reason(keyVerdict(key("Space"), at(pay)))), /pays/);
    assert.match(String(reason(keyVerdict(key("Enter"), at(pay)))), /pays/);
    assert.equal(reason(keyVerdict(key("Enter"), at(el({ tag: "button", name: "Show details" })))), null);
    assert.match(String(reason(keyVerdict(key("#"), at(el({ tag: "button", name: "Show details" }))))), /outside a text box/);
  });

  it("where it can't look, keys ask and copies are refused", () => {
    assert.match(String(reason(keyVerdict(key("Space"), at(null, { opaque: true })))), /can't look into/);
    assert.equal(reason(keyVerdict(key("Tab"), at(null, { opaque: true }))), null);
    assert.match(String(reason(keyVerdict(key("Control+c"), at(null, { opaque: true })))), /^refuse/);
  });

  it("never copies or cuts a private field", () => {
    const pw = el({ tag: "input", type: "password", password: true, secret: true, editable: true });
    for (const k of ["Control+c", "Meta+c", "Control+x", "Meta+x", "Shift+Delete"]) assert.match(String(reason(keyVerdict(key(k), at(pw)))), /^refuse: .*never copy/, k);
    assert.match(String(reason(keyVerdict(key("Control+c"), at(null, { selSecret: true })))), /never copy/);
    assert.equal(reason(keyVerdict(key("Control+v"), at(pw))), null, "pasting into one is fine");
    assert.equal(reason(keyVerdict(key("Control+c"), at(el({ tag: "input", editable: true })))), null);
  });

  it("dropdowns: a choice by keys is a choice; a card's expiry is refused", () => {
    const exp = el({ tag: "select", editable: true, secret: true, cardField: true });
    assert.match(String(reason(keyVerdict(key("ArrowDown"), at(exp)))), /^refuse: .*card/);
    const plan = el({ tag: "select", editable: true, pageUrl: "https://example.com/account/billing" });
    assert.match(String(reason(keyVerdict(key("ArrowDown"), at(plan)))), /setting on your account/);
    assert.equal(reason(keyVerdict(key("ArrowDown"), at(el({ tag: "select", editable: true, pageUrl: "https://example.com/book" })))), null);
  });
});
