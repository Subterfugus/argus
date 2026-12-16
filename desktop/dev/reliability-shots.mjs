#!/usr/bin/env node
/**
 * Screenshots of Settings → Backups (a second folder, a failed restore) and the "core can't start" banner.
 * Prereqs (spare ports; never 7717/7718):
 *   npx vite --port 1661 --strictPort --host 127.0.0.1
 *   node dev/mock-core.mjs --port 7901
 * Then: node dev/reliability-shots.mjs     Env: APP (default http://127.0.0.1:1661), PORT (7901), DEAD_PORT (7902,
 * nothing listening), CHROME, OUT (dev/shots)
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
const APP = process.env.APP ?? "http://127.0.0.1:1661";
const PORT = process.env.PORT ?? "7901";
const DEAD_PORT = process.env.DEAD_PORT ?? "7902";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const errors = [];

await fetch(`http://127.0.0.1:${PORT}/mock/backups?restore=failed&mirror=${encodeURIComponent("D:\\Argus backups")}`);
const browser = await chromium.launch({ executablePath: CHROME });
const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
page.on("pageerror", (e) => errors.push(String(e)));
page.on("console", (m) => m.type() === "error" && !/Failed to load resource|WebSocket/.test(m.text()) && errors.push(m.text()));

await page.goto(`${APP}/?port=${PORT}&view=settings&section=backups`);
await page.locator("text=didn't happen").waitFor({ timeout: 20_000 });
await page.locator("text=Each backup is copied to D:\\Argus backups").waitFor();
await sleep(500);
await page.screenshot({ path: path.join(OUT, "backups-mirror-failed-restore.png"), fullPage: true });

// Change the folder: a relative path is refused with a toast, a full one is saved.
await page.getByRole("button", { name: "Change" }).click();
const input = page.getByLabel("Second backup folder");
await input.fill("backups");
await page.getByRole("button", { name: "Save" }).click();
await page.locator("text=Couldn't use that folder").waitFor();
await input.fill("E:\\Argus");
await sleep(300);
await page.screenshot({ path: path.join(OUT, "backups-mirror-edit.png"), fullPage: true });
await page.getByRole("button", { name: "Save" }).click();
await page.locator("text=Each backup is copied to E:\\Argus").waitFor();

// A restore that worked.
await fetch(`http://127.0.0.1:${PORT}/mock/backups?restore=restored`);
await page.goto(`${APP}/?port=${PORT}&view=settings&section=backups`);
await page.locator("text=Paired devices and remembered permissions stayed").waitFor({ timeout: 20_000 });

// Core can't start (nothing on DEAD_PORT; the app's status says failed): the banner names the reason.
const msg = "Argus's database (jarvis.db) is damaged: file is not a database. Restore a backup to start again.";
await page.goto(`${APP}/?port=${DEAD_PORT}&core=failed&fatal=db-damaged&msg=${encodeURIComponent(msg)}`);
await page.locator("text=Argus's database is damaged").first().waitFor({ timeout: 20_000 });
await sleep(500);
await page.screenshot({ path: path.join(OUT, "core-failed-banner.png") });
await page.goto(`${APP}/?port=${DEAD_PORT}&core=failed&fatal=db-newer&msg=${encodeURIComponent("This database was written by a newer Argus. Update Argus to the latest version to open it.")}`);
await page.locator("text=This Argus is older than its data").first().waitFor({ timeout: 20_000 });

await fetch(`http://127.0.0.1:${PORT}/mock/backups?restore=&mirror=`);
await browser.close();
if (errors.length) {
  console.error("page errors:\n" + errors.join("\n"));
  process.exit(1);
}
console.log(`ok: screenshots in ${OUT}`);
