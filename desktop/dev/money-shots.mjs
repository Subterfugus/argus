#!/usr/bin/env node
/**
 * Screenshots of the Money page's Budgets against the mock core, plus a check that adding, changing and removing a
 * budget work, and the statement import's questions (which column is which; spent or received). Prereqs (spare ports; never 7717/7718):
 *   npx vite --port 1653 --strictPort --host 127.0.0.1
 *   node dev/mock-core.mjs --port 7893
 * Then: node dev/money-shots.mjs     Env: APP (default http://127.0.0.1:1653), PORT (7893), CHROME, OUT (dev/shots)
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
const APP = process.env.APP ?? "http://127.0.0.1:1653";
const PORT = process.env.PORT ?? "7893";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const browser = await chromium.launch({ executablePath: CHROME });
const errors = [];
for (const [name, width, scheme] of [
  ["money-budgets", 1440, "dark"],
  ["money-budgets-narrow", 900, "light"],
]) {
  const page = await browser.newPage({ viewport: { width, height: 1100 }, colorScheme: scheme });
  page.on("pageerror", (e) => errors.push(String(e)));
  page.on("console", (m) => m.type() === "error" && errors.push(m.text()));
  await page.goto(`${APP}/?port=${PORT}&view=money`);
  await page.waitForSelector("#money-budgets", { timeout: 20_000 });
  await sleep(600);
  await page.screenshot({ path: path.join(OUT, `${name}.png`), fullPage: true });
  await page.close();
}

const page = await browser.newPage({ viewport: { width: 1440, height: 1100 } });
page.on("pageerror", (e) => errors.push(String(e)));
await page.goto(`${APP}/?port=${PORT}&view=money`);
await page.waitForSelector("#money-budgets", { timeout: 20_000 });
const section = page.locator("section", { has: page.locator("#money-budgets") });
const names = async () => section.locator(".money__budgets .money__bar-name").allTextContents();
// Add Food (groceries + dining).
await section.getByLabel("Category").selectOption("Food");
await section.getByLabel("Monthly amount").fill("500");
await section.getByRole("button", { name: "Add budget" }).click();
await page.waitForFunction(() => [...document.querySelectorAll(".money__budgets .money__bar-name")].some((e) => e.textContent === "Food"), null, { timeout: 5000 });
// Over budget is marked (Dining: the mock spends more than $15).
if ((await section.locator("li.is-over").count()) < 1) throw new Error("no over-budget row");
// Change Groceries to 100.
await section.getByRole("button", { name: "Change the Groceries budget" }).click();
await section.getByLabel("Monthly budget for Groceries").fill("100");
await page.keyboard.press("Enter");
await page.waitForFunction(() => [...document.querySelectorAll(".money__budgets li")].some((e) => e.textContent?.includes("Groceries") && e.textContent?.includes("of $100")), null, { timeout: 5000 });
// Remove Shopping.
await section.getByRole("button", { name: "Remove the Shopping budget" }).click();
await page.waitForFunction(() => ![...document.querySelectorAll(".money__budgets .money__bar-name")].some((e) => e.textContent === "Shopping"), null, { timeout: 5000 });
console.log("budgets now:", (await names()).join(", "));
await sleep(300);
await section.screenshot({ path: path.join(OUT, "money-budgets-after.png") });

// Importing a CSV that doesn't say which way its amounts go: the question, at both widths and themes; then answered.
const csv = (text, name = "checking.csv") => ({ name, mimeType: "text/csv", buffer: Buffer.from(text) });
const plain = "Date,Description,Amount\n2026-11-03,EXAMPLE PAYROLL,2200.00\n2026-11-04,EXAMPLE BAKERY,-12.00\n";
for (const [name, width, height, scheme] of [
  ["money-import-sign", 1240, 820, "dark"],
  ["money-import-sign-narrow", 900, 700, "light"],
]) {
  const p = await browser.newPage({ viewport: { width, height }, colorScheme: scheme });
  p.on("pageerror", (e) => errors.push(String(e)));
  await p.goto(`${APP}/?port=${PORT}&view=money`);
  await p.waitForSelector("#money-budgets", { timeout: 20_000 });
  await p.locator('input[type="file"]').setInputFiles(csv(plain));
  const ask = p.getByRole("dialog", { name: "Which way the money went" });
  await ask.waitFor({ timeout: 5000 });
  await sleep(300);
  await p.screenshot({ path: path.join(OUT, `${name}.png`) });
  if (name === "money-import-sign") {
    // Cancel closes it and imports nothing; the same file again asks again; Spent imports it.
    await ask.getByRole("button", { name: "Cancel" }).click();
    await ask.waitFor({ state: "detached", timeout: 3000 });
    await p.locator('input[type="file"]').setInputFiles(csv(plain));
    await ask.waitFor({ timeout: 5000 });
    await ask.getByRole("button", { name: "Received" }).click();
    await p.getByText("Imported checking.csv").waitFor({ timeout: 5000 });
    if (await ask.count()) throw new Error("the question stayed open after the answer");
    await sleep(300);
    await p.screenshot({ path: path.join(OUT, "money-import-done.png") });
    // Unknown columns first, then the sign question for the same file (no second pick).
    await p.locator('input[type="file"]').setInputFiles(csv("When,What,How much\n2026-11-10,EXAMPLE DELI,9.25\n", "export.csv"));
    const cols = p.getByRole("dialog", { name: "Which columns are which" });
    await cols.waitFor({ timeout: 5000 });
    await cols.getByRole("button", { name: "Import" }).click();
    await ask.waitFor({ timeout: 5000 });
    if (await cols.count()) throw new Error("the column question stayed open under the sign question");
    await sleep(200);
    await p.screenshot({ path: path.join(OUT, "money-import-mapped-sign.png") });
    await ask.getByRole("button", { name: "Spent" }).click();
    await p.getByText("Imported export.csv").waitFor({ timeout: 5000 });
  }
  await p.close();
}
await browser.close();
if (errors.length) {
  console.error("page errors:\n" + errors.join("\n"));
  process.exit(1);
}
console.log(`ok: screenshots in ${OUT}`);
