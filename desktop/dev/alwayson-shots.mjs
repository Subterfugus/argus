#!/usr/bin/env node
/**
 * Always-on listening (1.14) against the mock core: Home idle and with it on, the ring drawing while the sphere is
 * held, listening in always-on, the popup, Settings → Voice, the palette and the "?" list. It also checks that a long
 * press switches it (both ways) and a short click doesn't (the click talks instead), that Shift+Enter on the focused
 * sphere switches it, that the sphere doesn't move or resize, and that no page scrolls sideways.
 * Prereqs (spare ports; never 7717/7718):
 *   npx vite --port 1721 --strictPort --host 127.0.0.1
 *   node dev/mock-core.mjs --port 7971
 * Then: node dev/alwayson-shots.mjs     Env: APP (default http://127.0.0.1:1721), PORT (7971), CHROME, OUT (dev/shots/alwayson)
 */
import { chromium } from "playwright-core";
import { existsSync, mkdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const OUT = process.env.OUT ?? path.join(here, "shots", "alwayson");
mkdirSync(OUT, { recursive: true });
const CHROME =
  process.env.CHROME ??
  [`${process.env.USERPROFILE}/.t3/tools/chrome-headless-shell/win64/157.0.8103.78/chrome-headless-shell.exe`, "C:/Program Files/Google/Chrome/Application/chrome.exe"].find((p) => existsSync(p));
const APP = process.env.APP ?? "http://127.0.0.1:1721";
const PORT = process.env.PORT ?? "7971";
const MOCK = `http://127.0.0.1:${PORT}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const mock = async (p) => (await fetch(`${MOCK}${p}`)).json();
const check = (ok, what) => {
  if (!ok) throw new Error(what);
  console.log(`  ok  ${what}`);
};

await mock("/mock/alwayson?on=0");
await mock("/mock/voice?state=release");

const browser = await chromium.launch({ executablePath: CHROME });
const errors = [];
for (const theme of ["dark", "light"]) {
  const page = await browser.newPage({ viewport: { width: 1240, height: 820 }, colorScheme: theme });
  page.on("pageerror", (e) => errors.push(String(e)));
  page.on("console", (m) => m.type() === "error" && !/WebSocket|ERR_CONNECTION/.test(m.text()) && errors.push(m.text()));
  const shot = (name) => page.screenshot({ path: path.join(OUT, `${name}-${theme}.png`) });
  await page.goto(`${APP}/?port=${PORT}&view=home`);
  await page.waitForSelector(".home__core:not([disabled])", { timeout: 20_000 });
  await sleep(1200);
  const core = page.locator(".home__core");
  const box0 = await core.boundingBox();
  const status = () => page.locator(".home__state").innerText();
  await shot("home-idle");

  if (theme === "dark") {
    // A short click talks (voice.listen) and doesn't switch always-on.
    const before = await mock("/mock/alwayson");
    await core.click();
    await sleep(400);
    let now = await mock("/mock/alwayson");
    check(now.switches === before.switches && !now.alwaysOn, "a short click doesn't switch always-on");
    check(now.listens === before.listens + 1, "a short click still talks");
    // The mock's listening ends after 2.5 s and a spoken reply follows; wait for it to finish, and start afresh.
    await page.waitForSelector(".home.is-idle", { timeout: 40_000 });
    await page.keyboard.press("Control+n");
    await sleep(500);

    // Held: the ring draws round, and at ~0.7 s it switches on; the click that ends the hold doesn't also talk.
    const c = await core.boundingBox();
    await page.mouse.move(c.x + c.width / 2, c.y + c.height / 2);
    await page.mouse.down();
    await sleep(420);
    check(await core.evaluate((el) => el.classList.contains("is-holding")), "holding draws the ring");
    await shot("home-holding");
    await sleep(500);
    await page.mouse.up();
    await sleep(500);
    now = await mock("/mock/alwayson");
    check(now.alwaysOn && now.switches === before.switches + 1, "a long press switches always-on on");
    check(now.listens === before.listens + 1, "the click that ends a long press doesn't also talk");
    check((await status()) === "Always listening", "the status line says “Always listening”");
    check(await page.locator(".home.is-always").count(), "the sphere has its always-on look");
    await sleep(1500);
    await shot("home-always");

    // Listening in always-on, then idle again.
    await mock("/mock/voice?state=listening&level=0.6&transcript=What's%20on%20my%20calendar%20tomorrow");
    await sleep(700);
    await shot("home-always-listening");
    await mock("/mock/voice?state=release");
    await sleep(500);

    // A press let go early does nothing.
    await page.mouse.move(c.x + c.width / 2, c.y + c.height / 2);
    await page.mouse.down();
    await sleep(300);
    await page.mouse.move(5, 5);
    await page.mouse.up();
    await sleep(400);
    now = await mock("/mock/alwayson");
    check(now.alwaysOn && now.switches === before.switches + 1, "a press dragged off the sphere doesn't switch");

    // Held again: off.
    await page.mouse.move(c.x + c.width / 2, c.y + c.height / 2);
    await page.mouse.down();
    await sleep(450);
    await shot("home-holding-off");
    await sleep(450);
    await page.mouse.up();
    await sleep(500);
    now = await mock("/mock/alwayson");
    check(!now.alwaysOn && now.switches === before.switches + 2, "a second long press switches it off");
    check((await status()) === "", "the status line is empty again");

    // Keyboard: Shift+Enter on the focused sphere.
    await core.focus();
    await page.keyboard.press("Shift+Enter");
    await sleep(400);
    now = await mock("/mock/alwayson");
    check(now.alwaysOn && now.switches === before.switches + 3, "Shift+Enter on the sphere switches it");
    await page.keyboard.press("Shift+Enter");
    await sleep(400);
    check(!(await mock("/mock/alwayson")).alwaysOn, "Shift+Enter again switches it off");

    const box1 = await core.boundingBox();
    check(Math.abs(box1.x - box0.x) < 1 && Math.abs(box1.y - box0.y) < 1 && Math.abs(box1.width - box0.width) < 1, "the sphere didn't move or resize");

    // Switched by voice elsewhere: Home follows.
    await mock("/mock/alwayson?on=1");
    await sleep(400);
    check((await status()) === "Always listening", "a switch by voice shows on Home");
  } else {
    await mock("/mock/alwayson?on=1");
    await sleep(1500);
    await shot("home-always");
  }

  // Settings → Voice.
  await page.evaluate(() => sessionStorage.setItem("jarvis.settings.section", "voice"));
  await page.goto(`${APP}/?port=${PORT}&view=settings`);
  await page.waitForSelector(".settings", { timeout: 20_000 });
  await sleep(900);
  await page.locator("text=Stop by itself").first().scrollIntoViewIfNeeded();
  await sleep(300);
  await shot("settings-voice");

  if (theme === "dark") {
    // The palette offers it.
    await page.keyboard.press("Control+k");
    await sleep(300);
    await page.keyboard.type("listen");
    await sleep(300);
    await shot("palette");
    check(await page.locator(".palette >> text=Stop always listening").count(), "the palette offers “Stop always listening”");
    await page.keyboard.press("Escape");
    await page.locator(".settings").click({ position: { x: 5, y: 5 } }).catch(() => {});
    await page.keyboard.press("Shift+?");
    await sleep(400);
    await shot("shortcuts");
    check(await page.locator("text=Always listening on or off").count(), "the ? list explains the sphere's keys");
    await page.keyboard.press("Escape");
  }
  const wide = await page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth);
  if (wide) throw new Error(`${theme}: the page scrolls sideways`);
  await page.close();

  // The popup.
  const o = await browser.newPage({ viewport: { width: 1000, height: 640 }, colorScheme: theme });
  o.on("pageerror", (e) => errors.push(String(e)));
  await o.goto(`${APP}/?window=overlay&port=${PORT}`);
  await o.waitForSelector(".overlay__orb", { timeout: 20_000 });
  await sleep(1500);
  check((await o.locator(".overlay__state-text").innerText()) === "Always listening", `${theme}: the popup says “Always listening”`);
  await o.screenshot({ path: path.join(OUT, `overlay-always-${theme}.png`) });
  if (theme === "dark") {
    const ob = await o.locator(".overlay__orb").boundingBox();
    await o.mouse.move(ob.x + ob.width / 2, ob.y + ob.height / 2);
    await o.mouse.down();
    await sleep(450);
    await o.screenshot({ path: path.join(OUT, `overlay-holding-${theme}.png`) });
    await sleep(450);
    await o.mouse.up();
    await sleep(500);
    check(!(await mock("/mock/alwayson")).alwaysOn, "holding the popup's sphere switches it off");
    await mock("/mock/alwayson?on=1");
  }
  await o.close();
}
await mock("/mock/alwayson?on=0");
await browser.close();
if (errors.length) {
  console.error([...new Set(errors)].join("\n"));
  process.exit(1);
}
console.log(`ok: screenshots in ${OUT}`);
