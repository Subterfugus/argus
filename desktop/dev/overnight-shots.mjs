#!/usr/bin/env node
/**
 * Screenshots and checks for the 1.12 desktop pass (held notices and setup on Home, grouped Settings with search
 * and the checklist, the palette, the "?" list, Activity → Watching, pinned chats and Undo, Memory → Projects,
 * Money's add forms and filter, the Coding wall button), against the mock core. Prereqs (spare ports; never
 * 7717/7718):
 *   npx vite --port 1671 --strictPort --host 127.0.0.1
 *   node dev/mock-core.mjs --port 7911
 * Then: node dev/overnight-shots.mjs     Env: APP (default http://127.0.0.1:1671), PORT (7911), CHROME, OUT (dev/shots/overnight)
 * Each step is checked; the script exits 1 listing the ones that failed, and any page errors.
 */
import { chromium } from "playwright-core";
import { existsSync, mkdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const OUT = process.env.OUT ?? path.join(here, "shots", "overnight");
mkdirSync(OUT, { recursive: true });
const CHROME =
  process.env.CHROME ??
  [`${process.env.USERPROFILE}/.t3/tools/chrome-headless-shell/win64/157.0.8103.78/chrome-headless-shell.exe`, "C:/Program Files/Google/Chrome/Application/chrome.exe"].find((p) => existsSync(p));
const APP = process.env.APP ?? "http://127.0.0.1:1671";
const PORT = process.env.PORT ?? "7911";
const MOCK = `http://127.0.0.1:${PORT}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const browser = await chromium.launch({ executablePath: CHROME });
const ctx = await browser.newContext({ viewport: { width: 1240, height: 820 } });
const page = await ctx.newPage();
const errors = [];
const failed = [];
page.on("pageerror", (e) => errors.push(String(e)));
page.on("console", (m) => m.type() === "error" && !/WebSocket|ERR_CONNECTION/.test(m.text()) && errors.push(m.text()));
const shot = (name) => page.screenshot({ path: path.join(OUT, `${name}.png`) });
const open = async (view, extra = "") => {
  await page.goto(`${APP}/?port=${PORT}&view=${view}${extra}`);
  await page.waitForSelector(".wc--close", { timeout: 20_000 });
  await sleep(900);
};
async function step(name, fn) {
  try {
    await fn();
    console.log(`ok   ${name}`);
  } catch (e) {
    failed.push(`${name}: ${e instanceof Error ? e.message.split("\n")[0] : e}`);
    console.log(`FAIL ${name}`);
    await shot(`fail-${name}`).catch(() => {});
  }
}

await step("home-idle", async () => {
  // Home is only the sphere and the command line (no Next up, waiting or setup lines since 1.12.1).
  await open("home");
  await page.waitForSelector(".home__command textarea", { timeout: 10_000 });
  if (await page.locator(".home__waiting, .home__next, .home__starters").count()) throw new Error("Home shows more than the sphere and the command line");
  await shot("home-idle");
});

await step("home-reply-weather", async () => {
  await open("home");
  const box = page.locator(".home__command textarea");
  await box.fill("what's the weather");
  await box.press("Enter");
  await sleep(4500);
  await shot("home-reply");
});

await step("home-draft-survives-reload", async () => {
  await open("home");
  await page.locator(".home__command textarea").fill("half-typed thought");
  await sleep(700);
  await open("home");
  const v = await page.locator(".home__command textarea").inputValue();
  if (v !== "half-typed thought") throw new Error(`draft was "${v}"`);
  await page.locator(".home__command textarea").fill("");
  await sleep(600);
});

await step("settings-checklist", async () => {
  await open("settings");
  await page.waitForSelector("text=Finish setting up", { timeout: 10_000 });
  await shot("settings-checklist");
});

await step("settings-search", async () => {
  await page.keyboard.press("Control+f");
  await page.keyboard.type("wake");
  await sleep(400);
  await shot("settings-search");
  await page.keyboard.press("Enter");
  await page.waitForSelector(".row.is-found", { timeout: 5000 });
  await sleep(300);
  await shot("settings-search-found");
});

await step("settings-shortcuts-unclaimed", async () => {
  await open("settings", "&section=shortcuts&unclaimed=overlay");
  await page.waitForSelector("text=another app had the key", { timeout: 8000 });
  await shot("settings-shortcuts-unclaimed");
  // The rail stops advertising the overlay key.
  if (await page.locator(".rail__hint", { hasText: "Overlay" }).count()) throw new Error("rail still shows the overlay key");
});

await step("palette", async () => {
  await open("home");
  await page.keyboard.press("Control+k");
  await page.waitForSelector(".palette", { timeout: 5000 });
  await shot("palette");
  await page.keyboard.type("echo");
  await sleep(300);
  await shot("palette-echo");
  await page.keyboard.press("Escape");
});

await step("shortcuts-overlay", async () => {
  await open("activity");
  await page.keyboard.press("Shift+Slash");
  await page.waitForSelector("text=Keyboard shortcuts", { timeout: 5000 });
  await shot("shortcuts");
  await page.keyboard.press("Escape");
});

await step("activity-watching", async () => {
  await open("activity");
  await page.getByRole("button", { name: "More sections" }).click();
  await page.getByRole("menuitem", { name: "Watchers" }).click();
  await page.waitForSelector("#act-watching", { timeout: 8000 });
  await page.locator("#act-watching").scrollIntoViewIfNeeded();
  await sleep(300);
  await shot("activity-watching");
});

await step("chat-pin-undo", async () => {
  await open("chat");
  await page.waitForSelector(".conv", { timeout: 10_000 });
  const first = page.locator(".conv").nth(2);
  // A row's actions are in its "…" menu (a portal on body).
  await first.hover();
  await first.locator(".conv__menu-btn").click();
  await page.getByRole("menuitem", { name: "Pin to the top" }).click();
  await page.waitForSelector(".chat__bucket:text-is('Pinned')", { timeout: 5000 });
  const victim = page.locator(".conv").nth(3);
  const title = (await victim.locator(".conv__title").textContent().catch(() => "")) ?? "";
  await victim.hover();
  await victim.locator(".conv__menu-btn").click();
  await page.getByRole("menuitem", { name: "Delete" }).click();
  await page.waitForSelector(".toast >> text=Undo", { timeout: 5000 });
  await shot("chat-pinned-undo");
  await page.locator(".toast").getByRole("button", { name: "Undo" }).click();
  if (title) await page.waitForSelector(`.conv__title:text-is(${JSON.stringify(title.trim())})`, { timeout: 5000 });
});

await step("memory-projects", async () => {
  await open("memory");
  await page.waitForSelector("#mem-projects-h", { timeout: 10_000 });
  await shot("memory-projects");
  await page.locator(".proj__head", { hasText: "Garden" }).click();
  await page.waitForSelector(".proj__body", { timeout: 5000 });
  await page.getByRole("combobox", { name: /Status of Garden/ }).selectOption("paused");
  await page.waitForSelector(".proj__status-word:text-is('Paused')", { timeout: 5000 });
  await shot("memory-project-open");
});

await step("money-forms", async () => {
  await open("money");
  await page.getByRole("button", { name: "Add expense" }).click();
  await page.locator(".money__add-amount").fill("12.50");
  await page.getByLabel("Where the money went").fill("Corner cafe");
  await shot("money-add-expense");
  await page.getByRole("button", { name: "Add", exact: true }).click();
  await page.waitForSelector("text=Corner cafe", { timeout: 5000 });
  await page.getByRole("button", { name: "Bills", exact: true }).click();
  await page.getByRole("button", { name: "Add bill" }).click();
  await page.getByLabel("Bill name").fill("Gym");
  await page.locator(".money__add-amount").fill("30");
  await shot("money-add-bill");
  await page.getByRole("button", { name: "Add", exact: true }).click();
  await page.waitForSelector(".money__bill .money__name:has-text('Gym')", { timeout: 5000 });
  await page.getByRole("button", { name: "Transactions", exact: true }).click();
  await page.getByRole("searchbox", { name: /Filter transactions/ }).fill("cafe");
  await page.locator(".money__record .money__name").filter({ hasText: "Corner cafe" }).waitFor();
  if (await page.locator(".money__record").count() !== 1) throw new Error("Transaction filter left other rows visible");
  await shot("money-filter");
});

await step("coding", async () => {
  await open("coding");
  await page.waitForSelector("text=Agent wall", { timeout: 8000 });
  await shot("coding");
});

await step("offline-composer", async () => {
  await page.goto(`${APP}/?port=1&view=chat`);
  await page.waitForSelector(".sections__trigger", { timeout: 20_000 });
  await sleep(4000);
  const ta = page.locator(".composer textarea");
  if (await ta.isDisabled()) throw new Error("composer disabled while offline");
  await ta.fill("typed while offline");
  await shot("chat-offline");
});

void MOCK;
await browser.close();
if (errors.length) console.log(`page errors:\n  ${[...new Set(errors)].join("\n  ")}`);
if (failed.length) {
  console.log(`failed:\n  ${failed.join("\n  ")}`);
  process.exit(1);
}
console.log(`all steps passed; shots in ${OUT}`);
