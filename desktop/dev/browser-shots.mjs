#!/usr/bin/env node
/**
 * Screenshots of the built-in browser's page in the main window (?view=browser) in the browser preview: tabs, the
 * address bar, the Argus strip while it works (with its step) and after Take over, a blank tab, the Ask panel (empty,
 * a chat, a card waiting, a reply being written, a question waiting behind it; Ctrl+J), the rail's dot while Argus works, and the window at its
 * minimum size. The page area under the toolbar is a native webview in the app, so it's empty here. Prereqs (spare ports; never 7717/7718):
 *   npx vite --port 1761 --strictPort --host 127.0.0.1
 * Then: node dev/browser-shots.mjs     Env: APP (default http://127.0.0.1:1761), PORT (7899, nothing needs to
 * listen: the preview's own client just fails to connect), CHROME, OUT (dev/shots/browser)
 */
import { chromium } from "playwright-core";
import { existsSync, mkdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const OUT = process.env.OUT ?? path.join(here, "shots", "browser");
mkdirSync(OUT, { recursive: true });
const CHROME =
  process.env.CHROME ??
  [
    `${process.env.USERPROFILE}/.t3/tools/chrome-headless-shell/win64/157.0.8103.78/chrome-headless-shell.exe`,
    "C:/Program Files/Google/Chrome/Application/chrome.exe",
    "/opt/pw-browsers/chromium",
  ].find((p) => existsSync(p));
const APP = process.env.APP ?? "http://127.0.0.1:1761";
const PORT = process.env.PORT ?? "7899";
if (PORT === "7717" || PORT === "7718") throw new Error("never the live Argus's ports");
const fail = (m) => {
  throw new Error(m);
};

const browser = await chromium.launch({ executablePath: CHROME });
const errors = [];
const cases = [
  { name: "tabs", q: "" },
  { name: "working", q: "&agent=working" },
  { name: "held", q: "&agent=held" },
  { name: "blank", q: "&tab=b3" },
  // "Save this login?" after the owner signed in themselves, and the key button's choice between two logins.
  { name: "offer", q: "&offer=save&logins=1" },
  { name: "offer-update", q: "&offer=update" },
  { name: "offer-blank", q: "&offer=blank" },
  { name: "pick", q: "&logins=2" },
  { name: "ask", q: "&ask=1&agent=working&step=Clicking%20%E2%80%9CFriday%E2%80%9D", full: true },
  { name: "ask-empty", q: "&ask=1&askEmpty=1", full: true },
  { name: "ask-confirm", q: "&ask=1&askConfirm=1", full: true },
  { name: "ask-working", q: "&ask=1&askWorking=1", full: true },
  // A question waiting behind the reply in progress: a dashed bubble that says which page it's about.
  { name: "ask-queued", q: "&ask=1&askWorking=1&askQueued=1", full: true },
];
for (const size of [
  { name: "wide", width: 1280, height: 860 },
  { name: "min", width: 960, height: 640 },
]) {
  for (const c of cases) {
    const page = await browser.newPage({ viewport: { width: size.width, height: size.height }, deviceScaleFactor: 2 });
    page.on("pageerror", (e) => errors.push(String(e)));
    page.on("console", (m) => m.type() === "error" && !/WebSocket|ERR_CONNECTION_REFUSED/.test(m.text()) && errors.push(m.text()));
    const pinned = size.name === "min";
    if (pinned) await page.addInitScript(() => localStorage.setItem("jarvis.navigation.pinned", "1"));
    await page.goto(`${APP}/?view=browser&port=${PORT}${c.q}`);
    await page.waitForSelector(".bw__bar", { timeout: 20_000 });
    await page.waitForTimeout(400);
    const over = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    if (over > 1) fail(`${c.name}-${size.name}: the toolbar scrolls sideways by ${over}px`);
    if (c.name === "working" && !(await page.getByRole("button", { name: "Take over" }).isVisible())) fail("no Take over while Argus works");
    const dot = page.locator(pinned ? ".rail .rail__dot" : ".sections__dot");
    if (c.name === "working" && !(await dot.isVisible())) fail("missing browser activity indicator");
    if (c.name === "tabs" && await dot.count()) fail("unexpected browser activity indicator");
    if (pinned && !(await page.locator('.rail [aria-current="page"][aria-label^="Browser"]').isVisible())) fail(`${c.name}: Browser should be selected`);
    if (c.name === "held" && !(await page.getByRole("button", { name: "Hand back" }).isVisible())) fail("no Hand back after Take over");
    if (c.name === "blank" && !(await page.evaluate(() => document.activeElement?.tagName === "INPUT"))) fail("a blank tab should put the keyboard in the address bar");
    if (c.name === "working" && size.name === "wide") {
      await page.getByRole("button", { name: "Take over" }).click();
      if (!(await page.getByRole("button", { name: "Hand back" }).isVisible())) fail("Take over didn't switch the strip");
    }
    if (c.name === "pick") {
      await page.getByRole("button", { name: "Fill a saved login" }).click();
      if ((await page.locator(".bw__picks .bw__btn").count()) !== 2) fail("no choice between two logins");
    }
    if (c.name.startsWith("offer")) {
      const strip = page.getByRole("region", { name: "Save this login" });
      const save = strip.getByRole("button", { name: c.name === "offer-update" ? "Update" : "Save", exact: true });
      if (c.name === "offer-blank") {
        if (!(await save.isDisabled())) fail("Save is on with no username");
        await strip.getByLabel("Username or email").fill("sam@example.com");
      }
      if (await save.isDisabled()) fail(`${c.name}: Save is off`);
      const box = await strip.boundingBox();
      const last = await strip.getByRole("button").last().boundingBox();
      if (!box || !last || last.x + last.width > box.x + box.width + 1) fail(`${c.name}-${size.name}: the strip runs over`);
    }
    if (c.name.startsWith("ask")) {
      const panel = page.locator(".ask");
      // Ask is a lazy chunk. Wait for it instead of depending on the 400 ms frame delay.
      await panel.waitFor({ state: "visible", timeout: 10_000 });
      const box = await page.locator(".bw__side").boundingBox();
      const pageBox = await page.locator(".bw__main").boundingBox();
      if (!box || !pageBox || box.x + box.width > size.width + 1 || pageBox.width < 320 - 1) fail(`${c.name}-${size.name}: the panel leaves the page ${pageBox?.width}px`);
      if (c.name === "ask-confirm" && !(await page.getByRole("button", { name: "Approve" }).isVisible())) fail("no Approve on a waiting card");
      if (c.name === "ask-working" && !(await page.getByRole("button", { name: "Stop" }).isVisible())) fail("no Stop while Argus works");
      if (c.name === "ask" && !(await page.locator(".bw__step").isVisible())) fail("the strip doesn't show the step");
      if (c.name === "ask-queued") {
        const q = page.locator(".ask__msg.msg--queued");
        if (!(await q.filter({ hasText: "cheaper option on Saturday" }).isVisible())) fail("a waiting question isn't shown");
        if (!(await q.locator(".ask__on").filter({ hasText: "Waiting · about opentable.com" }).isVisible())) fail("a waiting question doesn't say which page it's about");
      }
      if (c.name === "ask-empty" && size.name === "wide") {
        // Ctrl+J closes the panel and opens it again.
        await page.locator(".bw__bar").click({ position: { x: 600, y: 60 } }).catch(() => {});
        await page.keyboard.press("Control+j");
        await page.waitForTimeout(150);
        if (await panel.isVisible()) fail("Ctrl+J didn't close the panel");
        await page.keyboard.press("Control+j");
        await page.waitForTimeout(400);
        if (!(await page.locator(".ask").isVisible())) fail("Ctrl+J didn't open the panel");
        if (!(await page.evaluate(() => document.activeElement?.tagName === "TEXTAREA"))) fail("the panel should take the keyboard when opened");
        await page.keyboard.type("What does this cost?");
        await page.keyboard.press("Enter");
        await page.waitForTimeout(150);
        if (!(await page.locator(".ask__msg--user").filter({ hasText: "What does this cost?" }).isVisible())) fail("sending from the panel showed nothing");
      }
    }
    if (c.name === "tabs" && size.name === "wide") {
      // Ctrl+T adds a tab and puts the keyboard in the address bar; Ctrl+W closes it again.
      const before = await page.locator(".bw__tabitem").count();
      await page.locator(".bw__bar").click({ position: { x: 600, y: 60 } }).catch(() => {});
      await page.keyboard.press("Control+t");
      await page.waitForTimeout(150);
      if ((await page.locator(".bw__tabitem").count()) !== before + 1) fail("Ctrl+T didn't add a tab");
    }
    await page.screenshot({ path: path.join(OUT, `${c.name}-${size.name}.png`), clip: { x: 0, y: 0, width: size.width, height: c.full ? size.height : Math.min(size.height, 240) } });
    await page.close();
  }
}
await browser.close();
if (errors.length) fail(`page errors:\n${errors.join("\n")}`);
console.log(`ok: ${OUT}`);
