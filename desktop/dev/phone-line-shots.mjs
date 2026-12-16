#!/usr/bin/env node
/**
 * Settings → Calls for me → Google Voice: in a browser window, signing in inside the app, and moved in (1.19.2).
 *   npx vite --port 1761 --strictPort --host 127.0.0.1 ; node dev/mock-core.mjs --port 8011
 * Then: node dev/phone-line-shots.mjs   Env: APP, PORT, CHROME, OUT (dev/shots/phone-line). Restart the mock to run it again.
 */
import { chromium } from "playwright-core";
import { existsSync, mkdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const OUT = process.env.OUT ?? path.join(path.dirname(fileURLToPath(import.meta.url)), "shots", "phone-line");
mkdirSync(OUT, { recursive: true });
const CHROME = process.env.CHROME ?? ["C:/Program Files/Google/Chrome/Application/chrome.exe"].find((p) => existsSync(p));
const APP = process.env.APP ?? "http://127.0.0.1:1761";
const PORT = process.env.PORT ?? "8011";
if (PORT === "7717" || PORT === "7718") throw new Error("never the live Argus's ports");
const browser = await chromium.launch({ executablePath: CHROME, headless: true });
const page = await browser.newPage({ viewport: { width: 1240, height: 820 } });
const errors = [];
page.on("pageerror", (e) => errors.push(String(e)));
await page.goto(`${APP}/?port=${PORT}&view=settings&section=calls`);
const row = page.locator(".row", { has: page.locator(".row__label:text-is('Google Voice')") });
const shot = async (name) => {
  await row.scrollIntoViewIfNeeded();
  await page.waitForTimeout(300);
  await page.screenshot({ path: path.join(OUT, `${name}.png`) });
};
await row.getByRole("button", { name: /^Move into/ }).waitFor({ timeout: 20_000 });
await shot("1-browser-window");
await row.getByRole("button", { name: /^Move into/ }).click();
await row.getByRole("button", { name: "Show the sign-in" }).waitFor({ timeout: 10_000 });
await shot("2-signing-in");
await row.getByRole("button", { name: "Open Google Voice" }).waitFor({ timeout: 20_000 });
await shot("3-inside-the-app");
await browser.close();
if (errors.length) throw new Error(errors.join("\n"));
console.log("ok", OUT);
