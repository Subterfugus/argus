#!/usr/bin/env node
/**
 * Screenshots of first-time setup (1.20): every onboarding step, Settings → Finish setting up (needed, then optional
 * extras) and the two one-time warnings, at 1240×820 and 960×640 (the dashboard's minimum), against the mock core.
 * Prereqs (spare ports; never 7717/7718):
 *   npx vite --port 1771 --strictPort --host 127.0.0.1
 *   node dev/mock-core.mjs --port 8021
 *   node dev/mock-core.mjs --port 8022 --empty      (optional: the phone-only pairing warning)
 * Then: node dev/setup-shots.mjs [filter...]   Env: APP, PORT, PORT2, CHROME, OUT (dev/shots/setup)
 */
import { chromium } from "playwright-core";
import { existsSync, mkdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const OUT = process.env.OUT ?? path.join(here, "shots", "setup");
mkdirSync(OUT, { recursive: true });
const CHROME =
  process.env.CHROME ??
  ["C:/Program Files/Google/Chrome/Application/chrome.exe", "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe"].find((p) => existsSync(p));
const APP = process.env.APP ?? "http://127.0.0.1:1771";
const PORT = process.env.PORT ?? "8021";
const PORT2 = process.env.PORT2 ?? "8022";
const filters = process.argv.slice(2);
const want = (n) => !filters.length || filters.some((f) => n.includes(f));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const mock = (port, q) => fetch(`http://127.0.0.1:${port}${q}`).then((r) => r.ok);

const STEPS = ["welcome", "role", "persona", "brain", "voice", "models", "mic", "phone", "done"];
const SIZES = [
  ["w", { width: 1240, height: 820 }],
  ["s", { width: 960, height: 640 }],
];

const browser = await chromium.launch({ executablePath: CHROME });
const errors = [];
const problems = [];
for (const [tag, viewport] of SIZES) {
  const ctx = await browser.newContext({ viewport });
  const page = await ctx.newPage();
  page.on("pageerror", (e) => errors.push(String(e)));
  const shot = (name) => page.screenshot({ path: path.join(OUT, `${name}-${tag}.png`) });
  /** Nothing may hang off the right edge. (A long step scrolls above the footer, as it always has.) */
  const fits = async (name) => {
    const bad = await page.evaluate(() => {
      const out = [];
      for (const el of document.querySelectorAll(".onb__card *, .modal *, .settings__body *")) {
        const r = el.getBoundingClientRect();
        if (r.width && r.right > innerWidth + 1) out.push(`${el.className || el.tagName} sticks out to ${Math.round(r.right)}`);
      }
      return out.slice(0, 3);
    });
    for (const b of bad) problems.push(`${name}-${tag}: ${b}`);
  };

  for (const step of STEPS) {
    const name = `onboarding-${step}`;
    if (!want(name)) continue;
    await page.goto(`${APP}/?port=${PORT}&view=home&onboarding=1&step=${step}`);
    await page.waitForSelector(".onb__card", { timeout: 20_000 });
    await sleep(step === "brain" || step === "models" ? 1600 : 1000);
    if (step === "role") await page.locator(".sat-choice__opt").first().click();
    await sleep(300);
    await shot(name);
    await fits(name);
  }

  // An optional step's button: "Skip for now" until something is done there, then Continue.
  if (want("onboarding-persona-typed")) {
    await page.goto(`${APP}/?port=${PORT}&view=home&onboarding=1&step=persona`);
    await page.waitForSelector(".onb__card input", { timeout: 20_000 });
    await sleep(600);
    const before = (await page.locator(".onb__foot .btn").last().textContent())?.trim();
    await page.locator(".onb__card input").first().fill("Sam");
    await sleep(200);
    const after = (await page.locator(".onb__foot .btn").last().textContent())?.trim();
    if (before !== "Skip for now" && before !== "Continue") problems.push(`persona button read “${before}” before typing`);
    if (after !== "Continue") problems.push(`persona button read “${after}” after typing`);
    await shot("onboarding-persona-typed");
  }

  // Finish setting up: the brain needed (Claude and ChatGPT signed out), then the extras.
  if (want("checklist")) {
    await mock(PORT, "/mock/setup?onboarded=1&claude=0&codex=0&provider=claude");
    await mock(PORT, "/mock/checklist?done=phone,news");
    await page.goto(`${APP}/?port=${PORT}&view=settings&section=setup`);
    await page.waitForSelector(".settings", { timeout: 20_000 });
    await sleep(1400);
    await shot("checklist-needed");
    await fits("checklist-needed");
    const groups = await page.locator(".group__title").allTextContents();
    if (!groups.includes("Needed") || !groups.includes("Optional extras")) problems.push(`checklist groups: ${groups.join(", ")}`);
    await mock(PORT, "/mock/setup?onboarded=1&claude=1&provider=local");
    await sleep(1200);
    await shot("checklist-optional");
    const after = await page.locator(".group__title").allTextContents();
    if (after.includes("Needed")) problems.push("Needed still shown with Claude signed in");
  }

  // The two warnings (the preview shows them only when asked with ?warn=).
  for (const [name, port, q] of [
    ["warning-autonomy", PORT, "warn=autonomy"],
    ["warning-pairing", PORT, "warn=pairing"],
    ["warning-pairing-phone", PORT2, "warn=pairing"],
  ]) {
    if (!want(name)) continue;
    if (port === PORT2 && !(await mock(PORT2, "/mock/setup?onboarded=1").catch(() => false))) continue;
    await page.goto(`${APP}/?port=${port}&view=home&${q}`);
    const ok = await page.waitForSelector(".modal .warn-once", { timeout: 20_000 }).catch(() => null);
    if (!ok) {
      problems.push(`${name}: no warning shown`);
      continue;
    }
    await sleep(500);
    await shot(name);
    await fits(name);
    await page.locator(".modal .btn--primary").click();
    await sleep(300);
    if (await page.locator(".modal .warn-once").count()) problems.push(`${name}: still open after OK`);
  }
  await ctx.close();
}
await browser.close();
if (errors.length) console.log("page errors:\n" + [...new Set(errors)].join("\n"));
if (problems.length) console.log("problems:\n" + problems.join("\n"));
console.log(`shots in ${OUT}`);
process.exit(errors.length || problems.length ? 1 : 0);
