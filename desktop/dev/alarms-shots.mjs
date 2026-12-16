#!/usr/bin/env node
/**
 * Screenshots of the Calendar page with the reminders and alarms Argus set (CalendarEvent.alarm) against the mock
 * core, plus a check that a phone alarm opens its own details (not the linked-calendar sheet) and cancels.
 * Prereqs (spare ports; never 7717/7718):
 *   npx vite --port 1591 --strictPort --host 127.0.0.1
 *   node dev/mock-core.mjs --port 7961
 * Then: node dev/alarms-shots.mjs     Env: APP (default http://127.0.0.1:1591), PORT (7961), CHROME, OUT (dev/shots)
 */
import { chromium } from "playwright-core";
import { existsSync, mkdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const OUT = process.env.OUT ?? path.join(here, "shots");
mkdirSync(OUT, { recursive: true });
const CHROME =
  process.env.CHROME ??
  [`${process.env.USERPROFILE}/.t3/tools/chrome-headless-shell/win64/157.0.8103.78/chrome-headless-shell.exe`, "C:/Program Files/Google/Chrome/Application/chrome.exe"].find((p) => existsSync(p));
const APP = process.env.APP ?? "http://127.0.0.1:1591";
const PORT = process.env.PORT ?? "7961";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const browser = await chromium.launch({ executablePath: CHROME });
const errors = [];
for (const theme of ["dark", "light"]) {
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 }, colorScheme: theme });
  page.on("pageerror", (e) => errors.push(String(e)));
  page.on("console", (m) => m.type() === "error" && errors.push(m.text()));
  await page.goto(`${APP}/?port=${PORT}&view=calendar`);
  await page.waitForSelector(".calendar", { timeout: 20_000 });
  await page.keyboard.press("w");
  await page.waitForSelector(".cal-row.is-alarm", { timeout: 10_000 });
  await sleep(500);
  await page.screenshot({ path: path.join(OUT, `calendar-alarms-week-${theme}.png`), fullPage: true });
  await page.keyboard.press("m");
  await page.waitForSelector(".cal-chip.is-alarm", { timeout: 10_000 });
  await sleep(400);
  await page.screenshot({ path: path.join(OUT, `calendar-alarms-month-${theme}.png`), fullPage: true });
  await page.keyboard.press("w");
  await page.waitForSelector(".cal-row.is-alarm", { timeout: 10_000 });
  if (theme === "dark") {
    // A phone alarm opens its own details with Cancel; cancelling asks the mock's alarms.cancel and the row updates.
    await page.locator(".cal-row.is-alarm", { hasText: "Phone alarm · Gym" }).first().click();
    await page.waitForSelector("text=it rings there only", { timeout: 5000 });
    if (await page.locator("text=Add an Argus copy").count()) throw new Error("an alarm opened the linked-calendar sheet");
    await sleep(300);
    await page.screenshot({ path: path.join(OUT, "calendar-alarm-details.png") });
    await page.getByRole("button", { name: "Cancel phone alarm" }).click();
    await page.waitForSelector("text=Asked the clock app", { timeout: 5000 });
    await page.waitForSelector(".cal-row.is-alarm.is-cancelled >> text=Phone alarm · Gym", { timeout: 5000 });
    // A past one has no Cancel.
    await page.locator(".cal-row.is-alarm.is-fired").first().click();
    await page.waitForSelector(".modal, [role=dialog]", { timeout: 5000 });
    if (await page.getByRole("button", { name: /^Cancel / }).count()) throw new Error("a past alarm offered Cancel");
    await page.keyboard.press("Escape");
  }
  // No page scrolls sideways.
  const wide = await page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth);
  if (wide) throw new Error(`${theme}: the page scrolls sideways`);
  await page.close();
}
await browser.close();
if (errors.length) {
  console.error(errors.join("\n"));
  process.exit(1);
}
console.log(`ok: screenshots in ${OUT}`);
