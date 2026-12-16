#!/usr/bin/env node
/**
 * Computer use against the mock core: the banner (computer.html) in each phase, the task's one card and its single
 * step line in the overlay, the Settings rows (Autonomy → Using your screen, Shortcuts → the stop key), and that
 * the overlay takes computer.state events without errors.
 * Prereqs (spare ports; never 7717/7718):
 *   npx vite --port 1711 --strictPort --host 127.0.0.1
 *   node dev/mock-core.mjs --port 7951
 * Then: node dev/computer-shots.mjs     Env: APP (default http://127.0.0.1:1711), PORT (7951), CHROME, OUT (dev/shots/computer)
 */
import { chromium } from "playwright-core";
import { existsSync, mkdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const OUT = process.env.OUT ?? path.join(here, "shots", "computer");
mkdirSync(OUT, { recursive: true });
const CHROME =
  process.env.CHROME ??
  [`${process.env.USERPROFILE}/.t3/tools/chrome-headless-shell/win64/157.0.8103.78/chrome-headless-shell.exe`, "C:/Program Files/Google/Chrome/Application/chrome.exe"].find((p) => existsSync(p));
const APP = process.env.APP ?? "http://127.0.0.1:1711";
const PORT = process.env.PORT ?? "7951";
const MOCK = `http://127.0.0.1:${PORT}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const browser = await chromium.launch({ executablePath: CHROME });
const errors = [];
const watch = (page) => {
  page.on("pageerror", (e) => errors.push(String(e)));
  page.on("console", (m) => m.type() === "error" && errors.push(m.text()));
};

// 1. The banner at its real size (640×40 logical), at 2× so the PNG is legible.
const LONG = "rename every photo in the Holiday 2026 folder in Explorer by the date it was taken, oldest first, and put the blurry ones in a subfolder";
for (const [name, q, width] of [
  ["acting", "phase=acting&steps=4", 640],
  ["thinking", "phase=thinking&steps=5", 640],
  ["asking", "phase=asking&steps=9", 640],
  ["long-task", `phase=acting&steps=23&task=${encodeURIComponent(LONG)}`, 640],
  ["narrow", "phase=acting&steps=12", 420],
]) {
  const page = await browser.newPage({ viewport: { width, height: 40 }, deviceScaleFactor: 2 });
  watch(page);
  await page.goto(`${APP}/computer.html?${q}`);
  await page.waitForSelector(".cb-stop", { timeout: 20_000 });
  await sleep(300);
  const over = await page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth || document.documentElement.scrollHeight > 40);
  if (over) throw new Error(`banner ${name}: content spills out of the strip`);
  await page.screenshot({ path: path.join(OUT, `banner-${name}.png`) });
  await page.close();
}

// 2. The overlay: one card for the task, then one line that follows the steps, then the reply.
{
  const o = await browser.newPage({ viewport: { width: 1000, height: 640 } });
  watch(o);
  await o.goto(`${APP}/?window=overlay&port=${PORT}`);
  await o.waitForSelector("textarea", { timeout: 20_000 });
  await sleep(800);
  // The overlay relays computer.state to the banner (a no-op in a browser); it must take them quietly.
  for (const phase of ["thinking", "acting", "asking"]) await fetch(`${MOCK}/mock/computer?phase=${phase}`);
  await fetch(`${MOCK}/mock/computer?on=0`);
  await o.fill("textarea", "Add a total row to my budget spreadsheet in Excel on my screen");
  await o.keyboard.press("Enter");
  await o.waitForSelector("text=Let Argus use your screen to", { timeout: 10_000 });
  await sleep(400);
  await o.screenshot({ path: path.join(OUT, "overlay-card.png") });
  if (await o.locator("text=Don't ask again").count()) throw new Error("a dangerous card offers “Don't ask again” (core never remembers one)");
  await o.getByRole("button", { name: "Approve" }).click();
  await o.waitForSelector("text=step 4", { timeout: 10_000 });
  await sleep(150);
  await o.screenshot({ path: path.join(OUT, "overlay-step-line.png") });
  await o.waitForSelector("text=4,182.50", { timeout: 15_000 });
  await sleep(1200);
  await o.screenshot({ path: path.join(OUT, "overlay-done.png") });
  await o.close();
}

// 3. Settings: Autonomy → Using your screen (folded and opened), Shortcuts → the stop key.
{
  const page = await browser.newPage({ viewport: { width: 1240, height: 820 } });
  watch(page);
  await page.goto(`${APP}/?port=${PORT}&view=settings&section=autonomy`);
  await page.waitForSelector("text=Moving your mouse and typing", { timeout: 20_000 });
  const row = page.locator(".row", { hasText: "Moving your mouse and typing" }).first();
  await row.scrollIntoViewIfNeeded();
  await page.evaluate(() => document.querySelector(".settings__body")?.scrollBy({ top: 120 }));
  await sleep(400);
  await page.screenshot({ path: path.join(OUT, "settings-autonomy.png") });
  const more = row.getByRole("button", { name: /More/ });
  if (await more.count()) {
    await more.first().click();
    await sleep(300);
    await page.screenshot({ path: path.join(OUT, "settings-autonomy-more.png") });
  }
  await page.goto(`${APP}/?port=${PORT}&view=settings&section=shortcuts`);
  await page.waitForSelector("text=Stop Argus using your screen", { timeout: 20_000 });
  await sleep(400);
  await page.screenshot({ path: path.join(OUT, "settings-shortcuts.png") });
  const wide = await page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth);
  if (wide) throw new Error("Settings scrolls sideways");
  await page.close();
}

await browser.close();
if (errors.length) {
  console.error("page errors:\n" + [...new Set(errors)].join("\n"));
  process.exit(1);
}
console.log(`ok: screenshots in ${OUT}`);
