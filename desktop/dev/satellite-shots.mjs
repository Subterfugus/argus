#!/usr/bin/env node
/**
 * Screenshots of the pages a laptop connected to a main PC now shows with the main PC's data (Email & calendars,
 * Money, Autonomy, Voice, Models, Backups, Devices), plus Autonomy when the main PC doesn't let paired PCs change
 * settings. Prereqs (spare ports; never 7717/7718):
 *   npx vite --port 1561 --strictPort --host 127.0.0.1
 *   node dev/mock-core.mjs --port 7841 --satellite
 *   node dev/mock-core.mjs --port 7842 --satellite --locked
 * Then: node dev/satellite-shots.mjs     Env: APP (default http://127.0.0.1:1561), PORT (7841), LOCKED_PORT (7842),
 * CHROME, OUT (dev/shots)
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
const APP = process.env.APP ?? "http://127.0.0.1:1561";
const PORT = process.env.PORT ?? "7841";
const LOCKED_PORT = process.env.LOCKED_PORT ?? "7842";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const browser = await chromium.launch({ executablePath: CHROME });
const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
const errors = [];
page.on("pageerror", (e) => errors.push(String(e)));
page.on("console", (m) => m.type() === "error" && !/Failed to load resource/.test(m.text()) && errors.push(m.text()));

async function shot(query, waitFor, name) {
  await page.goto(`${APP}/?${query}`);
  await page.waitForSelector(waitFor, { timeout: 20_000 });
  await sleep(700);
  await page.screenshot({ path: path.join(OUT, name), fullPage: true });
}

await shot(`port=${PORT}&view=settings&section=mail`, "text=Kept on Home-PC", "satellite-mail.png");

await shot(`port=${PORT}&view=money`, "text=It stays on Home-PC", "satellite-money.png");
await shot(`port=${PORT}&view=settings&section=autonomy`, "text=From your other PCs", "satellite-autonomy.png");
await shot(`port=${PORT}&view=settings&section=voice`, "text=Google voice on Home-PC", "satellite-voice.png");
// The page scrolls inside its own container: show the main PC's key and usage.
await page.locator("text=Google voice on Home-PC").scrollIntoViewIfNeeded();
await sleep(300);
await page.screenshot({ path: path.join(OUT, "satellite-voice-main.png") });
await shot(`port=${PORT}&view=settings&section=models`, "text=Kept on Home-PC", "satellite-models.png");
await shot(`port=${PORT}&view=settings&section=backups`, "text=Kept on Home-PC", "satellite-backups.png");
await shot(`port=${PORT}&view=devices`, "text=Paired with Home-PC", "satellite-devices.png");

// Gmail can't be connected from a laptop (Google's sign-in comes back to the main PC's browser).
await page.goto(`${APP}/?port=${PORT}&view=settings&section=mail`);
await page.locator("text=Kept on Home-PC").waitFor();
if (await page.getByRole("button", { name: "Gmail", exact: true }).isEnabled()) errors.push("Gmail connect should be disabled on a laptop");

// The main PC doesn't let paired PCs change its settings: the page says so, and a change is refused with a toast.
await shot(`port=${LOCKED_PORT}&view=settings&section=autonomy`, "text=doesn't let this PC change its settings", "satellite-autonomy-locked.png");

await browser.close();
if (errors.length) {
  console.error("page errors:\n" + errors.join("\n"));
  process.exit(1);
}
console.log(`ok: screenshots in ${OUT}`);
