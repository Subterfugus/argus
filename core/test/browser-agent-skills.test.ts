/**
 * The browser agent's 1.19 skills, in a real headless browser on a throwaway profile against pages served on a random
 * local port (never 7717/7718): several steps in one call (batch), keys, hover, embedded frames (same-site and another
 * site's), what's new since the last look (*), screenshots with refs drawn on them, and waits that end once the page
 * is still. Skipped when no Chromium-based browser is installed.
 */
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { BrowserSession, parseKey } from "../src/browser/session.ts";
import { findAgentBrowser } from "../src/browser/launch.ts";
import { normRef } from "../src/browser/snapshot.ts";
import { createLogger } from "../src/util/log.ts";
import { tempDir } from "./tmp-dirs.ts";

const FORM = `<!doctype html><html><head><title>Bistro</title></head><body>
<h1>Bistro</h1>
<form id="book" action="/booked" method="get">
  <label for="name">Your name</label><input id="name" name="name">
  <label for="size">Party size</label><select id="size" name="size"><option>1</option><option>2</option><option>4</option></select>
  <button type="submit">Book a table</button>
</form>
<button id="more" onclick="const b=document.createElement('button');b.textContent='Window seat';document.body.appendChild(b)">More options</button>
<div id="dlg" role="dialog"><p>Join our newsletter</p><button>Maybe later</button></div>
<script>addEventListener("keydown", (e) => { if (e.key === "Escape") document.getElementById("dlg")?.remove(); });</script>
<nav><a id="menu" href="/shop">Shop</a><div id="sub" style="display:none"><a href="/shoes">Shoes</a></div></nav>
<script>const m=document.getElementById("menu");m.addEventListener("mouseenter",()=>{document.getElementById("sub").style.display="block"});</script>
<div contenteditable="true" aria-label="Message"></div>
</body></html>`;

const FRAMED = (other: string) => `<!doctype html><title>Framed</title><h1>Shop</h1>
<iframe title="Cookie choices" src="/consent" width="400" height="120"></iframe>
<iframe title="Booking widget" src="${other}/widget" width="400" height="160"></iframe>
<iframe src="/consent" width="1" height="1"></iframe>`;

const CONSENT = `<!doctype html><title>Consent</title><p>We use cookies.</p><button onclick="document.body.innerHTML='<p>Saved: necessary only</p>'">Necessary only</button>`;
const WIDGET = `<!doctype html><title>Widget</title><label for="d">Date</label><input id="d"><button onclick="this.textContent='Checked ' + document.getElementById('d').value">Check</button>`;

// What the owner typed (pre-filled here): none of it may reach the model, in text or a picture.
const SECRETS = ["hunter2-Secret!", "4111 1111 1111 1111", "078-05-1120", "493817", "ghp_tokenABC123"];
const PRIVATE = (other: string) => `<!doctype html><title>Checkout</title><h1>Checkout</h1>
<form action="/paid" method="post">
  <label for="who">Your name</label><input id="who" name="who" value="Sam Example">
  <label for="pw">Password</label><input id="pw" type="password" autocomplete="current-password" value="hunter2-Secret!">
  <label for="card">Card number</label><input id="card" name="cardnumber" inputmode="numeric" value="4111 1111 1111 1111" style="font-size:22px;width:320px">
  <label for="ssn">Social Security number</label><input id="ssn" value="078-05-1120">
  <label for="otp">Code from your app</label><input id="otp" autocomplete="one-time-code" value="493817">
  <label for="key">API key</label><textarea id="key">ghp_tokenABC123</textarea>
</form>
<button id="show" onclick="document.getElementById('pw').type='text'">Show password</button>
<iframe title="Pay" src="${other}/cardframe" width="420" height="80"></iframe>`;
// A card form in a modal dialog: the top layer draws above any box laid over the page.
const DIALOG = `<!doctype html><title>Pay</title><dialog id="d"><label for="cc">Card number</label><input id="cc" autocomplete="cc-number" value="4111 1111 1111 1111" style="font-size:22px;width:320px;color:#000"></dialog>
<script>document.getElementById("d").showModal()</script>`;
const CARD_FRAME = `<!doctype html><title>Card</title><input autocomplete="cc-number" aria-label="Card" value="4111 1111 1111 1111" style="font-size:22px;width:320px">`;

const browserExe = findAgentBrowser();

describe("browser agent skills (real browser)", { skip: browserExe ? false : "no Chromium-based browser installed" }, () => {
  let server: http.Server;
  let base = "";
  let other = "";
  let session: BrowserSession;
  let profile = "";
  const refFor = (text: string, re: RegExp): string => {
    for (const line of text.split("\n")) if (re.test(line)) return /\[((?:f\d+)?e\d+)\]/.exec(line)![1]!;
    throw new Error(`no line matching ${re} in:\n${text}`);
  };

  before(async () => {
    server = http.createServer((req, res) => {
      const u = new URL(req.url ?? "/", "http://x");
      res.setHeader("content-type", "text/html; charset=utf-8");
      if (u.pathname === "/booked") res.end(`<!doctype html><title>Booked</title><h1>Booked for ${u.searchParams.get("name")} (${u.searchParams.get("size")})</h1>`);
      else if (u.pathname === "/framed") res.end(FRAMED(other));
      else if (u.pathname === "/consent") res.end(CONSENT);
      else if (u.pathname === "/widget") res.end(WIDGET);
      else if (u.pathname === "/busy") res.end(`<!doctype html><title>Busy</title><p id="t">0</p><script>let n=0;setInterval(()=>{fetch("/ping").catch(()=>{})},150);</script>`);
      else if (u.pathname === "/ping") res.end("ok");
      else if (u.pathname === "/private") res.end(PRIVATE(other));
      else if (u.pathname === "/cardframe") res.end(CARD_FRAME);
      else if (u.pathname === "/dialog") res.end(DIALOG);
      else res.end(FORM);
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const port = (server.address() as AddressInfo).port;
    assert.ok(port !== 7717 && port !== 7718);
    base = `http://127.0.0.1:${port}`;
    // The same server under another name: a frame from another site (a separate renderer under site isolation).
    other = `http://localhost:${port}`;
    profile = tempDir("jarvis-agent-skills-");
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

  it("fills a form in one batch, stops at a step that asks and is declined, and runs on when approved", async () => {
    const text = await session.open(`${base}/`);
    const name = refFor(text, /input "Your name"/);
    const size = refFor(text, /select "Party size"/);
    const book = refFor(text, /button "Book a table"/);
    const asked: string[] = [];
    let out = await session.batch(
      [
        { action: "type", ref: name, text: "Sam" },
        { action: "select", ref: size, option: "4" },
        { action: "click", ref: book },
        { action: "press", key: "Escape" },
      ],
      async (title) => (asked.push(title), false),
    );
    assert.match(out, /^1\. Typed into e\d+\./m);
    assert.match(out, /^2\. Chose "4"/m);
    assert.match(out, /Step 3 \(click e\d+\) didn't happen: The user declined/);
    assert.match(out, /Step 4 wasn't done\./);
    assert.equal(asked.length, 1);
    assert.match(out, /value="Sam"/);
    assert.match(out, /options: 1 \| 2 \| \*4/);

    out = await session.batch([{ action: "click", ref: refFor(out, /button "Book a table"/) }, { action: "press", key: "Escape" }], async () => true);
    assert.match(out, /Booked for Sam \(4\)/);
    assert.match(out, /The page changed after step 1, so step 2 wasn't done/);
  });

  it("refuses a step a batch can't hold, and an empty or over-long batch", async () => {
    await session.open(`${base}/`);
    const out = await session.batch([{ action: "open" }], async () => true);
    assert.match(out, /Step 1 \("open"\) can't be in a batch.*Nothing was done/);
    await assert.rejects(session.batch([], async () => true), /batch needs steps/);
    await assert.rejects(session.batch(Array.from({ length: 13 }, () => ({ action: "scroll" })), async () => true), /At most 12/);
  });

  it("marks what a step brought in with *, and nothing on a page's first look", async () => {
    const first = await session.open(`${base}/`);
    assert.doesNotMatch(first, /\*\[e\d+\]/);
    const out = await session.click(refFor(first, /button "More options"/), async () => true);
    assert.match(out, /\*\[e\d+\] button "Window seat"/);
    assert.doesNotMatch(out, /\*\[e\d+\] button "Book a table"/);
    // Looking again: nothing is new any more.
    assert.doesNotMatch(await session.render(), /\*\[e\d+\]/);
  });

  it("presses keys: Escape closes a dialog; Enter in a message box asks first; Control+a is a key", async () => {
    let out = await session.open(`${base}/`);
    assert.match(out, /Join our newsletter/);
    out = await session.press("Escape", async () => true);
    assert.match(out, /Pressed Escape\./);
    assert.doesNotMatch(out, /Join our newsletter/);
    const box = refFor(out, /editable "Message"/);
    const asked: string[] = [];
    await assert.rejects(session.press("Enter", async (t) => (asked.push(t), false), box), /declined/);
    assert.match(asked[0] ?? "", /Press Enter on "Message"/);
    await assert.rejects(session.press("Ctrl+Alt+Del", async () => true), /isn't a key/);
  });

  it("hovers to open a menu", async () => {
    let out = await session.open(`${base}/`);
    assert.doesNotMatch(out, /link "Shoes"/);
    out = await session.hover(refFor(out, /link "Shop"/));
    assert.match(out, /\*\[e\d+\] link "Shoes"/);
  });

  it("reads embedded frames (same site and another site), acts in them by their refs, and skips tiny ones", async () => {
    const out = await session.open(`${base}/framed`);
    assert.match(out, /\[frame f1\] Cookie choices/);
    assert.match(out, /\[frame f2\] Booking widget/);
    assert.match(out, /--- in frame f1 \(127\.0\.0\.1\) ---\nWe use cookies\.\n\[f1e1\] button "Necessary only"/);
    assert.match(out, /--- in frame f2 \(localhost\) ---/);
    assert.doesNotMatch(out, /\[frame f3\]/);
    const date = refFor(out, /^\[f2e\d+\] input "Date"/);
    const check = refFor(out, /^\[f2e\d+\] button "Check"/);
    const after = await session.batch(
      [
        { action: "type", ref: date, text: "Friday" },
        { action: "click", ref: check },
        { action: "click", ref: "f1e1" },
      ],
      async () => true,
    );
    assert.match(after, /button "Checked Friday"/);
    assert.match(after, /Saved: necessary only/);
  });

  it("draws refs on a screenshot and takes them away again", async () => {
    await session.open(`${base}/`);
    const shot = await session.screenshot(undefined, { marks: true });
    assert.ok(Buffer.from(shot, "base64").length > 2000);
    const page = await session.current();
    assert.equal(await page.evaluate(`document.querySelectorAll("[data-jr-marks]").length`), 0);
  });

  it("never shows what's typed in private fields: not in the snapshot, the card text, or a screenshot", async () => {
    const text = await session.open(`${base}/private`);
    for (const s of SECRETS) assert.ok(!text.includes(s), `snapshot shows ${s}:\n${text}`);
    assert.match(text, /value="Sam Example"/, "an ordinary field still shows what's in it");
    assert.match(text, /input "Password" \(type=password, password, filled, hidden from you\)/);
    assert.match(text, /input "Card number" \(type=text, private, filled, hidden from you\)/);
    assert.match(text, /input "Social Security number" .*private/);
    assert.match(text, /textarea "API key" \(private, filled, hidden from you\)/);
    assert.match(text, /in frame f1[\s\S]*input "Card" \(type=text, private, filled/);
    // Typing into one is refused, and the refusal doesn't quote what's in it.
    await assert.rejects(session.type(refFor(text, /input "Card number"/), "1", {}, async () => true), (e: Error) => !/4111/.test(e.message));
    // "Show password" turns it into a plain text box: still hidden.
    await session.click(refFor(text, /button "Show password"/), async () => true);
    const shown = await session.snapshot();
    const page = await session.current();
    assert.equal(await page.evaluate(`document.getElementById("pw").type`), "text");
    for (const s of SECRETS) assert.ok(!shown.text.includes(s), `after Show, the snapshot shows ${s}`);
    assert.match(shown.text, /input "Password" \(type=text, private, filled, hidden from you\)/);

    // A picture: each private field is covered (in the other site's frame too), and the cover doesn't change with
    // what's typed, so nothing of it is in the picture.
    const clip = async (sel: string, frame = page.mainFrame()) => {
      const el = await frame.$(sel);
      const box = (await el!.boundingBox())!;
      return page.screenshot({ type: "png", clip: { x: box.x - 2, y: box.y - 2, width: box.width + 4, height: box.height + 4 } });
    };
    const { MASK_ON_JS, MASK_OFF_JS } = await import("../src/browser/session.ts");
    const cardFrame = page.frames().find((f) => f.url().endsWith("/cardframe"))!;
    const covered = async () => {
      await page.evaluate(`(${MASK_ON_JS})()`);
      await cardFrame.evaluate(`(${MASK_ON_JS})()`);
      const shots = [await clip("#card"), await clip("#pw"), await clip("input", cardFrame)];
      await page.evaluate(MASK_OFF_JS);
      await cardFrame.evaluate(MASK_OFF_JS);
      return shots;
    };
    // The largest difference of any pixel channel between two pictures of the same size (decoded by the page itself).
    // Another site's frame is drawn by another process, so its covered pictures can differ by a level or two.
    const maxDiff = (a: Buffer, b: Buffer) =>
      page.evaluate(
        `(async ([a, b]) => {
          const load = (s) => new Promise((ok) => { const i = new Image(); i.onload = () => ok(i); i.src = "data:image/png;base64," + s; });
          const [x, y] = await Promise.all([load(a), load(b)]);
          const px = (i) => { const c = document.createElement("canvas"); c.width = i.width; c.height = i.height; const g = c.getContext("2d"); g.drawImage(i, 0, 0); return g.getImageData(0, 0, i.width, i.height).data; };
          const p = px(x), q = px(y);
          let m = 0;
          for (let k = 0; k < p.length; k++) m = Math.max(m, Math.abs(p[k] - q[k]));
          return m;
        })(${JSON.stringify([a.toString("base64"), b.toString("base64")])})`,
      ) as Promise<number>;
    const before = await covered();
    const bare1 = await clip("#card");
    await page.evaluate(`document.getElementById("card").value = "5500 0000 0000 0004"; document.getElementById("pw").value = "another-one"`);
    await cardFrame.evaluate(`document.querySelector("input").value = "5500 0000 0000 0004"`);
    const bare2 = await clip("#card");
    assert.ok((await maxDiff(bare1, bare2)) > 100, "without the cover the picture changes with the number");
    const afterShots = await covered();
    for (let i = 0; i < before.length; i++) {
      const d = await maxDiff(before[i]!, afterShots[i]!);
      assert.ok(d <= 8, `covered field ${i} still shows what's typed (a difference of ${d})`);
    }

    const shot = await session.screenshot(undefined, { marks: true });
    assert.ok(Buffer.from(shot, "base64").length > 2000);
    assert.equal(await page.evaluate(`document.querySelectorAll("[data-jr-mask]").length`), 0, "the covers come off after the picture");
    assert.equal(await cardFrame.evaluate(`document.querySelectorAll("[data-jr-mask]").length`), 0);
  });

  it("covers a private field in a modal dialog too (the top layer), and puts the field back as it was", async () => {
    await session.open(`${base}/dialog`);
    const page = await session.current();
    const { MASK_ON_JS, MASK_OFF_JS } = await import("../src/browser/session.ts");
    const clip = async () => {
      const box = (await (await page.$("#cc"))!.boundingBox())!;
      return page.screenshot({ type: "png", clip: { x: box.x + 4, y: box.y + 4, width: box.width - 8, height: box.height - 8 } });
    };
    const masked = async () => {
      await page.evaluate(`(${MASK_ON_JS})()`);
      const shot = await clip();
      await page.evaluate(MASK_OFF_JS);
      return shot;
    };
    const style = () => page.evaluate(`document.getElementById("cc").style.cssText`);
    const was = await style();
    const a = await masked();
    await page.evaluate(`document.getElementById("cc").value = "5500 0000 0000 0004"`);
    const b = await masked();
    assert.ok(a.equals(b), "the masked picture of a dialog's card field changes with the number");
    assert.ok(!(await clip()).equals(b), "without the cover the number shows");
    assert.equal(await style(), was);
    // The agent's own screenshot takes a picture and leaves the field as it was.
    assert.ok((await session.screenshot()).length > 100);
    assert.equal(await style(), was);
  });

  it("covers a whole embedded frame from its parent when its own fields can't be covered", async () => {
    await session.open(`${base}/private`);
    const page = await session.current();
    const { MASK_FRAME_FN, MASK_OFF_JS } = await import("../src/browser/session.ts");
    const frame = page.frames().find((f) => f.url().endsWith("/cardframe"))!;
    const el = (await frame.frameElement())!;
    assert.equal(await el.evaluate(MASK_FRAME_FN), true);
    const box = (await el.boundingBox())!;
    const over = await page.evaluate(`(() => { const r = document.querySelector("[data-jr-mask]").getBoundingClientRect(); return [r.left, r.top, r.width, r.height].map(Math.round); })()`);
    assert.deepEqual(over, [box.x, box.y, box.width, box.height].map(Math.round));
    await page.evaluate(MASK_OFF_JS);
    assert.equal(await page.evaluate(`document.querySelectorAll("[data-jr-mask]").length`), 0);
  });

  it("a wait on a busy page ends once the page is still, and a step doesn't wait for the network to go quiet", async () => {
    await session.open(`${base}/busy`);
    let t = Date.now();
    const out = await session.wait({ seconds: 6 });
    assert.match(out, /until the page was still/);
    assert.ok(Date.now() - t < 3000, `waited ${Date.now() - t} ms`);
    t = Date.now();
    await session.scroll("down");
    assert.ok(Date.now() - t < 2000, `scroll took ${Date.now() - t} ms`);
  });
});

describe("keys and refs", () => {
  it("parses the keys press takes", () => {
    assert.deepEqual(
      ["Enter", "esc", "Shift+Tab", "ctrl+a", "Control+Shift+ArrowDown", "Down", "space", "F5", "7"].map((k) => parseKey(k)?.combo),
      ["Enter", "Escape", "Shift+Tab", "Control+a", "Control+Shift+ArrowDown", "ArrowDown", "Space", "F5", "7"],
    );
    for (const bad of ["", "Ctrl", "Hyper+a", "PrintScreen", "a+b", "Ctrl+Alt+Shift+Meta+x"]) assert.equal(parseKey(bad), null, bad);
    assert.equal(parseKey("shift+a")?.key, "A");
  });

  it("takes frame refs and the new-element mark", () => {
    assert.equal(normRef("f2e7"), "f2e7");
    assert.equal(normRef("*[e12]"), "e12");
    assert.equal(normRef("[F1E3]"), "f1e3");
    assert.equal(normRef("f2"), null);
  });
});
