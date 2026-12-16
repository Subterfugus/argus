#!/usr/bin/env node
/**
 * Screenshots of the app's frame (rail, Settings sections, Devices, palette, "?" list, onboarding, the overlay)
 * at 1240×820 and 900×700, against the mock core. Prereqs (spare ports; never 7717/7718):
 *   npx vite --port 1681 --strictPort --host 127.0.0.1
 *   node dev/mock-core.mjs --port 7921
 * Then: node dev/deslop-frame-shots.mjs [filter...]   Env: APP, PORT, CHROME, OUT (dev/shots/deslop-a/after)
 */
import { chromium } from "playwright-core";
import { existsSync, mkdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const OUT = process.env.OUT ?? path.join(here, "shots", "deslop-a", "after");
mkdirSync(OUT, { recursive: true });
const CHROME =
  process.env.CHROME ??
  [`${process.env.USERPROFILE}/.t3/tools/chrome-headless-shell/win64/157.0.8103.78/chrome-headless-shell.exe`, "C:/Program Files/Google/Chrome/Application/chrome.exe"].find((p) => existsSync(p));
const APP = process.env.APP ?? "http://127.0.0.1:1681";
const PORT = process.env.PORT ?? "7921";
const filters = process.argv.slice(2);
const want = (n) => !filters.length || filters.some((f) => n.includes(f));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const SECTIONS = ["setup", "persona", "appearance", "location", "voice", "audio", "notifications", "notices", "models", "mail", "calendar", "files", "study", "calls", "money", "shortcuts", "lights", "system", "backups", "autonomy"];
const SIZES = [
  ["w", { width: 1240, height: 820 }],
  ["n", { width: 900, height: 700 }],
];

const browser = await chromium.launch({ executablePath: CHROME });
const errors = [];
for (const [tag, viewport] of SIZES) {
  const ctx = await browser.newContext({ viewport });
  const page = await ctx.newPage();
  page.on("pageerror", (e) => errors.push(String(e)));
  const shot = (name) => page.screenshot({ path: path.join(OUT, `${name}-${tag}.png`) });
  const open = async (view, extra = "") => {
    await page.goto(`${APP}/?port=${PORT}&view=${view}${extra}`);
    await page.waitForSelector(".wc--close", { timeout: 20_000 });
    await sleep(900);
  };
  for (const s of SECTIONS) {
    const name = `settings-${s}`;
    if (!want(name)) continue;
    await page.goto(`${APP}/?port=${PORT}&view=settings`);
    await page.waitForSelector(".wc--close", { timeout: 20_000 });
    await page.evaluate((id) => sessionStorage.setItem("jarvis.settings.section", id), s);
    await page.reload();
    await page.waitForSelector(".settings", { timeout: 20_000 });
    await sleep(1100);
    await shot(name);
    // the rest of a long section, a screen at a time (wide only)
    if (tag === "w") {
      for (let i = 1; i <= 4; i++) {
        const more = await page.evaluate(() => {
          const b = document.querySelector(".settings__body");
          if (!b || b.scrollTop + b.clientHeight >= b.scrollHeight - 4) return false;
          b.scrollBy({ top: b.clientHeight - 80 });
          return true;
        });
        if (!more) break;
        await sleep(250);
        await shot(`${name}-${i}`);
      }
    }
  }
  if (want("settings-search")) {
    await open("settings");
    await page.keyboard.press("Control+f");
    await page.keyboard.type("wake");
    await sleep(300);
    await shot("settings-search");
  }
  if (want("devices")) {
    await open("devices");
    await shot("devices");
  }
  if (want("palette")) {
    await open("calendar");
    await page.keyboard.press("Control+k");
    await sleep(400);
    await shot("palette");
    await page.keyboard.type("voice");
    await sleep(300);
    await shot("palette-query");
    await page.keyboard.press("Escape");
  }
  if (want("shortcuts")) {
    await open("calendar");
    await page.keyboard.press("Shift+?");
    await sleep(400);
    await shot("shortcuts-overlay");
    await page.keyboard.press("Escape");
  }
  if (want("rail")) {
    await open("activity");
    await shot("rail-activity");
  }
  if (want("onboarding")) {
    for (const step of ["welcome", "role", "persona", "brain", "voice", "models", "mic", "phone", "done"]) {
      await page.goto(`${APP}/?port=${PORT}&view=home&onboarding=1&step=${step}`);
      await sleep(1600);
      await shot(`onboarding-${step}`);
    }
  }
  if (want("overlay") && tag === "w") {
    const o = await ctx.newPage();
    await o.setViewportSize({ width: 1000, height: 640 });
    await o.goto(`${APP}/?window=overlay&port=${PORT}`);
    await sleep(1500);
    await o.screenshot({ path: path.join(OUT, `overlay-idle.png`) });
    await o.fill("textarea", "Will I need a jacket this weekend?");
    await o.keyboard.press("Enter");
    await sleep(4500);
    await o.screenshot({ path: path.join(OUT, `overlay-reply.png`) });
    await o.close();
  }
  await ctx.close();
}
await browser.close();
if (errors.length) console.log("page errors:\n" + [...new Set(errors)].join("\n"));
console.log("done ->", OUT);
