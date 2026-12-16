#!/usr/bin/env node
/**
 * Screenshots of the weather widget with National Weather Service alerts (and days a week out), wide and in a
 * narrow window, against the mock core. Prereqs (spare ports; never 7717/7718):
 *   npx vite --port 1651 --strictPort --host 127.0.0.1
 *   node dev/mock-core.mjs --port 7891
 * Then: node dev/weather-shots.mjs     Env: APP (default http://127.0.0.1:1651), PORT (7891), CHROME, OUT (dev/shots)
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
const APP = process.env.APP ?? "http://127.0.0.1:1651";
const PORT = process.env.PORT ?? "7891";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const browser = await chromium.launch({ executablePath: CHROME });
const errors = [];
const checks = {};
for (const [name, viewport, scene, query = "view=chat"] of [
  ["wide-void", { width: 1300, height: 1800 }, "void"],
  ["wide-sakura", { width: 1300, height: 1800 }, "sakura"],
  ["narrow", { width: 420, height: 1800 }, "void", "window=overlay"],
]) {
  const page = await browser.newPage({ viewport, deviceScaleFactor: 1 });
  page.on("pageerror", (e) => errors.push(String(e)));
  page.on("console", (m) => m.type() === "error" && !/WebSocket|ERR_CONNECTION/.test(m.text()) && errors.push(m.text()));
  await page.goto(`${APP}/?port=${PORT}&${query}`);
  await sleep(1500);
  await page.evaluate((s) => (document.documentElement.dataset.scene = s), scene);
  const box = page.locator('.composer textarea, textarea[aria-label="Message Argus"]').first();
  await box.fill("Any weather alerts?");
  await box.press("Enter");
  await page.waitForSelector(".wx-alerts", { timeout: 20_000 });
  await sleep(600);
  const w = page.locator(".viz--weather").last();
  checks[`${name}.alerts`] = await w.locator(".wx-alert").count();
  checks[`${name}.severe`] = await w.locator(".wx-alert--severe").count();
  checks[`${name}.overflow`] = await w.evaluate((el) => el.scrollWidth > el.clientWidth + 1);
  checks[`${name}.days`] = await w.locator(".wx-day, .wx-days li, [class*='wx-day']").count();
  await w.scrollIntoViewIfNeeded();
  await w.screenshot({ path: path.join(OUT, `weather-alerts-${name}.png`) });
  await page.close();
}
await browser.close();
console.log(JSON.stringify({ checks, errors }, null, 1));
