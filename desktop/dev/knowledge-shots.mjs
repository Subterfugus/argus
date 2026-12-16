#!/usr/bin/env node
/**
 * Screenshots of Settings → My files, Settings → Study and Memory (Projects) against the mock core, plus a
 * check that adding a folder and removing an exclude work. Prereqs (spare ports; never 7717/7718):
 *   npx vite --port 1561 --strictPort --host 127.0.0.1
 *   node dev/mock-core.mjs --port 7841
 * Then: node dev/knowledge-shots.mjs     Env: APP (default http://127.0.0.1:1561), PORT (7841), CHROME, OUT (dev/shots)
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
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const browser = await chromium.launch({ executablePath: CHROME });
const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
const errors = [];
page.on("pageerror", (e) => errors.push(String(e)));
page.on("console", (m) => m.type() === "error" && errors.push(m.text()));

await page.goto(`${APP}/?port=${PORT}&view=settings&section=files`);
await page.waitForSelector("text=Folders", { timeout: 20_000 });
await page.waitForSelector("text=1,284 files", { timeout: 10_000 });
await sleep(600);
await page.screenshot({ path: path.join(OUT, "settings-files.png"), fullPage: true });

// OCR and online-only files are described; including code projects reads more files, and back.
await page.waitForSelector("text=scanned PDFs", { timeout: 5000 });
await page.waitForSelector("text=Online only", { timeout: 5000 });
const code = page.getByRole("switch", { name: "Include code projects" });
await code.click();
await page.waitForSelector("dd:text-is('2,244')", { timeout: 5000 });
if ((await code.getAttribute("aria-checked")) !== "true") throw new Error("the code switch didn't turn on");
await code.click();
await page.waitForSelector("dd:text-is('1,284')", { timeout: 5000 });

// Add the suggested Desktop folder; it shows in the list.
await page.locator(".row", { hasText: "Desktop" }).getByRole("button", { name: "Add" }).click();
await page.waitForSelector(".feed__name:text-is('Desktop')", { timeout: 5000 });
const rows = await page.locator(".feed-list").first().locator(".feed").count();
if (rows !== 2) throw new Error(`expected 2 folders, got ${rows}`);
// A bad path is refused with a toast.
await page.fill("#files-add", "not a path");
await page.keyboard.press("Enter");
await page.waitForSelector("text=Couldn't add that folder", { timeout: 5000 });
// Remove an exclude.
await page.getByRole("button", { name: "Stop leaving out *.csv" }).click();
await page.waitForFunction(() => ![...document.querySelectorAll(".feed__name")].some((e) => e.textContent === "*.csv"), null, { timeout: 5000 });
await sleep(1800); // the mock's scan finishes
await page.screenshot({ path: path.join(OUT, "settings-files-after.png"), fullPage: true });

await page.goto(`${APP}/?port=${PORT}&view=settings&section=study`);
await page.waitForSelector("text=Spanish verbs", { timeout: 15_000 });
await sleep(400);
await page.screenshot({ path: path.join(OUT, "settings-study.png"), fullPage: true });
await page.getByRole("button", { name: "Delete Spanish verbs" }).click();
await page.getByRole("button", { name: "Delete", exact: true }).click();
await page.waitForFunction(() => ![...document.querySelectorAll(".feed__name")].some((e) => e.textContent === "Spanish verbs"), null, { timeout: 5000 });

await page.goto(`${APP}/?port=${PORT}&view=memory`);
await page.waitForSelector("text=Projects", { timeout: 15_000 });
await sleep(400);
await page.screenshot({ path: path.join(OUT, "memory-projects.png"), fullPage: true });

await browser.close();
if (errors.length) {
  console.error("page errors:\n" + errors.join("\n"));
  process.exit(1);
}
console.log(`ok: screenshots in ${OUT}`);
