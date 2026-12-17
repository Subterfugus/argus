#!/usr/bin/env node
/**
 * Screenshots of scheduled calls: Settings → Calls for me (Your number, the Scheduled calls list, the Add a call form,
 * a time being changed), and Activity → Coming up with calls in it. Prereqs (spare ports; never 7717/7718):
 *   npx vite --port 1571 --strictPort --host 127.0.0.1
 *   node dev/mock-core.mjs --port 7851
 * Then: node dev/calls-shots.mjs     Env: APP (default http://127.0.0.1:1571), PORT (7851), CHROME, OUT (dev/shots)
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
const APP = process.env.APP ?? "http://127.0.0.1:1571";
const PORT = process.env.PORT ?? "7851";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const browser = await chromium.launch({ executablePath: CHROME });
const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
const errors = [];
page.on("pageerror", (e) => errors.push(String(e)));
page.on("console", (m) => m.type() === "error" && !/Failed to load resource/.test(m.text()) && errors.push(m.text()));

const section = page.locator("text=Scheduled calls").first();
async function settings() {
  await page.goto(`${APP}/?port=${PORT}&view=settings&section=calls`);
  await section.waitFor({ timeout: 20_000 });
  await sleep(700);
}

await settings();
await page.screenshot({ path: path.join(OUT, "calls-settings.png"), fullPage: true });
await section.scrollIntoViewIfNeeded();
await sleep(300);
await page.screenshot({ path: path.join(OUT, "calls-scheduled.png") });

// The Add a call form, filled as a weekly check-in.
await page.getByRole("button", { name: "Add a call" }).click();
const form = page.getByRole("form", { name: "Add a call" });
await form.locator("select").first().selectOption("checkin");
await form.locator("select").nth(1).selectOption("weekly");
await sleep(300);
await form.scrollIntoViewIfNeeded();
await page.screenshot({ path: path.join(OUT, "calls-add.png") });
await form.getByRole("button", { name: "Schedule call" }).click();
await page.locator("text=Call scheduled").first().waitFor({ timeout: 5000 });
await sleep(500);
await section.scrollIntoViewIfNeeded();
await page.screenshot({ path: path.join(OUT, "calls-added.png") });

// Changing a repeating call's time.
await page.getByRole("button", { name: "Change time" }).first().click();
await sleep(300);
await page.screenshot({ path: path.join(OUT, "calls-edit-time.png") });

// Activity → Coming up, with calls among the timers.
await page.goto(`${APP}/?port=${PORT}&view=activity`);
await page.getByRole("button", { name: "Reminders", exact: true }).click();
await page.locator("text=Coming up").first().waitFor({ timeout: 20_000 });
await sleep(700);
await page.screenshot({ path: path.join(OUT, "calls-activity.png"), fullPage: true });
if (!(await page.locator("text=Call: Wake up").count())) errors.push("Activity doesn't show 'Call: Wake up'");

await browser.close();
if (errors.length) {
  console.error(errors.join("\n"));
  process.exit(1);
}
console.log(`Saved to ${OUT}`);
