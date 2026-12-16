#!/usr/bin/env node
/**
 * Screenshots and checks for the 2026-11-24 brain work against the mock core: Settings → Autonomy → Remembered
 * approvals (Forget one), a notice toast with buttons (press one), and the Memory page's "after Argus read…" and
 * "was: …" lines. Prereqs (spare ports; never 7717/7718):
 *   npx vite --port 1641 --strictPort --host 127.0.0.1
 *   node dev/mock-core.mjs --port 7881
 * Then: node dev/brain-shots.mjs     Env: APP (default http://127.0.0.1:1641), PORT (7881), CHROME, OUT (dev/shots)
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
const APP = process.env.APP ?? "http://127.0.0.1:1641";
const PORT = process.env.PORT ?? "7881";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const browser = await chromium.launch({ executablePath: CHROME });
const errors = [];
for (const theme of ["dark", "light"]) {
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 }, colorScheme: theme });
  page.on("pageerror", (e) => errors.push(String(e)));
  page.on("console", (m) => m.type() === "error" && errors.push(m.text()));

  await page.goto(`${APP}/?port=${PORT}&view=settings&section=autonomy`);
  await page.waitForSelector("text=Remembered approvals", { timeout: 20_000 });
  await page.waitForSelector("text=Write file", { timeout: 10_000 });
  await sleep(400);
  await page.locator("text=Remembered approvals").scrollIntoViewIfNeeded();
  await page.screenshot({ path: path.join(OUT, `autonomy-remembered-${theme}.png`), fullPage: true });

  // A notice with buttons: shown long enough to answer, and a press says what happened.
  await fetch(`http://127.0.0.1:${PORT}/mock/notify?actions=1`);
  await page.waitForSelector(".toast__actions", { timeout: 5000 });
  await sleep(300);
  await page.screenshot({ path: path.join(OUT, `notice-buttons-${theme}.png`), clip: { x: 900, y: 0, width: 540, height: 1000 } });
  await page.locator(".toast__actions").getByRole("button", { name: "Done" }).click();
  await page.waitForSelector("text=Done: send Sam the doc.", { timeout: 5000 });

  if (theme === "dark") {
    // Forget one remembered approval: it leaves the list.
    await page.locator(".row", { hasText: "Lights set" }).getByRole("button", { name: "Forget" }).click();
    await page.waitForSelector("text=Argus will ask before “Lights set” again", { timeout: 5000 });
    await page.waitForFunction(() => ![...document.querySelectorAll(".row")].some((e) => e.textContent?.includes("Lights set")), null, { timeout: 5000 });
  }

  await page.goto(`${APP}/?port=${PORT}&view=memory`);
  await page.waitForSelector("text=Works at Initech as a designer", { timeout: 15_000 });
  await page.waitForSelector("text=was: Works at Acme as a designer", { timeout: 5000 });
  await sleep(300);
  await page.screenshot({ path: path.join(OUT, `memory-origin-${theme}.png`), fullPage: true });
  await page.close();
}

await browser.close();
if (errors.length) {
  console.error("page errors:\n" + errors.join("\n"));
  process.exit(1);
}
console.log(`ok: screenshots in ${OUT}`);
