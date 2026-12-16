#!/usr/bin/env node
/**
 * Screenshots of Settings → Argus's Chrome (open, closed, opened without its shortcut, still in the old folder,
 * no browser), its Open and shortcut buttons, the Ctrl+K item, and the page on a PC connected to a main PC. Prereqs
 * (spare ports; never 7717/7718):
 *   npx vite --port 1701 --strictPort --host 127.0.0.1
 *   node dev/mock-core.mjs --port 7941
 *   node dev/mock-core.mjs --port 7942 --satellite        (optional: the connected-PC shots)
 * Then: node dev/chrome-shots.mjs     Env: APP (default http://127.0.0.1:1701), PORT (7941), SAT (7942), CHROME, OUT (dev/shots/chrome)
 */
import { chromium } from "playwright-core";
import { existsSync, mkdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const OUT = process.env.OUT ?? path.join(here, "shots", "chrome");
mkdirSync(OUT, { recursive: true });
const CHROME =
  process.env.CHROME ??
  [`${process.env.USERPROFILE}/.t3/tools/chrome-headless-shell/win64/157.0.8103.78/chrome-headless-shell.exe`, "C:/Program Files/Google/Chrome/Application/chrome.exe"].find((p) => existsSync(p));
const APP = process.env.APP ?? "http://127.0.0.1:1701";
const PORT = process.env.PORT ?? "7941";
const SAT = process.env.SAT ?? "7942";
for (const p of [PORT, SAT]) if (p === "7717" || p === "7718") throw new Error("never the live Argus's ports");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const mock = (q, port = PORT) => fetch(`http://127.0.0.1:${port}/mock/chrome?${q}`).then((r) => r.json());
const fail = (m) => {
  throw new Error(m);
};

const browser = await chromium.launch({ executablePath: CHROME });
const errors = [];
const sizes = [
  { name: "wide", width: 1240, height: 820 },
  { name: "narrow", width: 900, height: 700 },
];

async function settings(page, port = PORT) {
  await page.goto(`${APP}/?port=${port}&view=settings&section=chrome`);
  await page.waitForSelector(".row__label:text-is('Status')", { timeout: 20_000 });
  await sleep(500);
}
const hint = (page, label) => page.locator(".row", { has: page.locator(`.row__label:text-is("${label}")`) }).locator(".row__hint").innerText();

for (const size of sizes) {
  const page = await browser.newPage({ viewport: { width: size.width, height: size.height } });
  page.on("pageerror", (e) => errors.push(String(e)));
  page.on("console", (m) => m.type() === "error" && !/Couldn't open Argus's Chrome|chrome\.open/.test(m.text()) && errors.push(m.text()));

  // Open, with tabs.
  await mock("state=open");
  await settings(page);
  if (!/Open, 6 tabs\./.test(await hint(page, "Status"))) fail("status line for an open Chrome");
  await page.screenshot({ path: path.join(OUT, `settings-open-${size.name}.png`), fullPage: true });

  // Shortcuts: made on click, then said so.
  await page.locator(".row", { hasText: "Desktop and Start menu" }).getByRole("button", { name: "Add shortcuts" }).click();
  await page.waitForSelector("text=Shortcuts added", { timeout: 5000 });
  if (!/On the Start menu and the desktop/.test(await hint(page, "Desktop and Start menu"))) fail("shortcut hint after adding");
  await sleep(300);
  await page.screenshot({ path: path.join(OUT, `settings-shortcuts-${size.name}.png`), fullPage: true });

  // Closed: Open starts it (a toast says to sign in there).
  await mock("state=closed");
  await settings(page);
  if (!/Closed\./.test(await hint(page, "Status"))) fail("status line for a closed Chrome");
  await page.locator(".row", { has: page.locator(".row__label:text-is('Status')") }).getByRole("button", { name: "Open" }).click();
  await page.waitForSelector("text=Argus's Chrome is open", { timeout: 5000 });
  await sleep(300);
  await page.screenshot({ path: path.join(OUT, `settings-opened-${size.name}.png`), fullPage: true });

  // Opened without the shortcut (no debugging port): a warning, and Open says why it can't.
  await mock("state=noport");
  await settings(page);
  if (!/started without its shortcut/.test(await hint(page, "Status"))) fail("no-port warning");
  await page.screenshot({ path: path.join(OUT, `settings-noport-${size.name}.png`), fullPage: true });

  // Still in the install folder.
  await mock("state=closed&old=1");
  await settings(page);
  if (!/Still inside the app's folder/.test(await hint(page, "Profile folder"))) fail("old-location note");
  await page.screenshot({ path: path.join(OUT, `settings-oldfolder-${size.name}.png`), fullPage: true });

  // The "What Argus may do there" fold opens.
  await mock("state=open");
  await settings(page);
  const more = page.getByRole("button", { name: /More/ }).last();
  if (await more.count()) {
    await more.click();
    await page.waitForSelector("text=asks every time before it pays", { timeout: 3000 });
  }
  await page.screenshot({ path: path.join(OUT, `settings-more-${size.name}.png`), fullPage: true });
  await page.close();
}

// Ctrl+K: "chrome" finds the action.
{
  const page = await browser.newPage({ viewport: { width: 1240, height: 820 } });
  page.on("pageerror", (e) => errors.push(String(e)));
  await page.goto(`${APP}/?port=${PORT}&view=settings&section=persona`);
  await sleep(1500);
  await page.keyboard.press("Control+k");
  await page.keyboard.type("chrome");
  await page.waitForSelector("text=Open Argus's Chrome", { timeout: 5000 });
  await sleep(300);
  await page.screenshot({ path: path.join(OUT, "palette.png") });
  await page.close();
}

// On a PC connected to a main PC: the main PC's status; opening happens there.
const satUp = await fetch(`http://127.0.0.1:${SAT}/mock/chrome?state=open`).then(() => true, () => false);
if (satUp) {
  const page = await browser.newPage({ viewport: { width: 1240, height: 820 } });
  page.on("pageerror", (e) => errors.push(String(e)));
  await settings(page, SAT);
  const open = page.locator(".row", { has: page.locator(".row__label:text-is('Status')") }).getByRole("button");
  if (!(await open.isDisabled())) fail("Open should be off on a connected PC");
  if (!/Home-PC/.test(await page.locator(".group__desc").first().innerText())) fail("the page names the main PC");
  await page.screenshot({ path: path.join(OUT, "settings-satellite.png"), fullPage: true });
  await page.close();
} else console.log(`(no satellite mock on ${SAT}: skipped the connected-PC shot)`);

await browser.close();
if (errors.length) {
  console.error("page errors:\n" + errors.join("\n"));
  process.exit(1);
}
console.log(`ok: screenshots in ${OUT}`);
