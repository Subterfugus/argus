#!/usr/bin/env node
/**
 * Screenshots for 1.16: Settings → Speaking up → Coding agents and Also tell me about (and that a choice is saved),
 * Calls for me → When a reminder goes unanswered, and a reminder's
 * toast on the PC with its "In 10 min" / "Got it" buttons, plain and with a call waiting on it. Prereqs (spare
 * ports; never 7717/7718):
 *   npx vite --port 1741 --strictPort --host 127.0.0.1
 *   node dev/mock-core.mjs --port 7995
 * Then: node dev/followups-shots.mjs     Env: APP (default http://127.0.0.1:1741), PORT (7995), CHROME, OUT (dev/shots/followups-116)
 */
import { chromium } from "playwright-core";
import { existsSync, mkdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const OUT = process.env.OUT ?? path.join(here, "shots", "followups-116");
mkdirSync(OUT, { recursive: true });
const CHROME =
  process.env.CHROME ??
  [`${process.env.USERPROFILE}/.t3/tools/chrome-headless-shell/win64/157.0.8103.78/chrome-headless-shell.exe`, "C:/Program Files/Google/Chrome/Application/chrome.exe"].find((p) => existsSync(p));
const APP = process.env.APP ?? "http://127.0.0.1:1741";
const PORT = process.env.PORT ?? "7995";
if (PORT === "7717" || PORT === "7718") throw new Error("never the live Argus's ports");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const fail = (m) => {
  throw new Error(m);
};

const browser = await chromium.launch({ executablePath: CHROME });
const errors = [];
for (const size of [
  { name: "wide", width: 1240, height: 820 },
  { name: "narrow", width: 900, height: 700 },
]) {
  const page = await browser.newPage({ viewport: { width: size.width, height: size.height } });
  page.on("pageerror", (e) => errors.push(String(e)));
  page.on("console", (m) => m.type() === "error" && errors.push(m.text()));

  await page.goto(`${APP}/?port=${PORT}&view=settings&section=notices`);
  const row = page.locator(".row", { has: page.locator(".row__label:text-is('Coding agents')") });
  await row.waitFor({ timeout: 20_000 });
  await sleep(400);
  await row.scrollIntoViewIfNeeded();
  await page.screenshot({ path: path.join(OUT, `speaking-up-${size.name}.png`), fullPage: true });
  // Nothing may stick out of the page sideways (the three choices are the widest control on it).
  const over = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  if (over > 1) fail(`Speaking up scrolls sideways by ${over}px at ${size.name}`);
  const box = await row.boundingBox();
  if (!box || box.x + box.width > size.width + 1) fail(`the Coding agents row runs off the page at ${size.name}`);

  // Picking one is saved and is still picked after a reload.
  await row.getByRole("radio", { name: "Only when one needs me" }).or(row.getByRole("button", { name: "Only when one needs me" })).first().click();
  await sleep(500);
  await page.reload();
  await row.waitFor({ timeout: 20_000 });
  await sleep(400);
  const picked = row.locator("[aria-checked='true'], [aria-pressed='true']");
  if (!/Only when one needs me/.test((await picked.first().innerText().catch(() => "")) || "")) fail(`"Only when one needs me" wasn't kept at ${size.name}`);
  await row.scrollIntoViewIfNeeded();
  await page.screenshot({ path: path.join(OUT, `speaking-up-waiting-${size.name}.png`), fullPage: true });
  await row.getByRole("radio", { name: "All", exact: true }).or(row.getByRole("button", { name: "All", exact: true })).first().click();
  await sleep(300);

  // Also tell me about: one kind switched off stays off after a reload, and comes back on.
  const watchers = page.locator(".row", { has: page.locator(".row__label:text-is('Watchers')") });
  await watchers.scrollIntoViewIfNeeded();
  const sw = watchers.getByRole("switch");
  if ((await sw.getAttribute("aria-checked")) !== "true") fail(`Watchers isn't on to begin with at ${size.name}`);
  await sw.click();
  await sleep(500);
  await page.reload();
  await watchers.waitFor({ timeout: 20_000 });
  await sleep(400);
  if ((await sw.getAttribute("aria-checked")) !== "false") fail(`Watchers switched off wasn't kept at ${size.name}`);
  await watchers.scrollIntoViewIfNeeded();
  await page.screenshot({ path: path.join(OUT, `also-tell-me-${size.name}.png`), fullPage: true });
  await sw.click();
  await sleep(300);
  if ((await sw.getAttribute("aria-checked")) !== "true") fail(`Watchers didn't come back on at ${size.name}`);

  // Calls for me → When a reminder goes unanswered: the three choices, kept after a reload.
  await page.goto(`${APP}/?port=${PORT}&view=settings&section=calls`);
  const unanswered = page.locator(".row", { has: page.locator(".row__label:text-is('When a reminder goes unanswered')") });
  await unanswered.waitFor({ timeout: 20_000 });
  await unanswered.getByRole("radio", { name: "Always", exact: true }).or(unanswered.getByRole("button", { name: "Always", exact: true })).first().click();
  await sleep(500);
  await page.reload();
  await unanswered.waitFor({ timeout: 20_000 });
  await sleep(400);
  if (!/Always/.test((await unanswered.locator("[aria-checked='true'], [aria-pressed='true']").first().innerText().catch(() => "")) || "")) fail(`"Always" wasn't kept at ${size.name}`);
  await unanswered.scrollIntoViewIfNeeded();
  await page.screenshot({ path: path.join(OUT, `calls-unanswered-${size.name}.png`), fullPage: true });
  const overCalls = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  if (overCalls > 1) fail(`Calls for me scrolls sideways by ${overCalls}px at ${size.name}`);
  await unanswered.getByRole("radio", { name: "Only when I ask" }).or(unanswered.getByRole("button", { name: "Only when I ask" })).first().click();
  await sleep(300);

  // Calls for me → On a call with you: everything by default; a narrower choice is kept after a reload.
  const onCall = page.locator(".row", { has: page.locator(".row__label:text-is('On a call with you')") });
  await onCall.waitFor({ timeout: 20_000 });
  const chosen = async () => (await onCall.locator("[aria-checked='true'], [aria-pressed='true']").first().innerText().catch(() => "")) || "";
  if (!/Look up and do/.test(await chosen())) fail(`On a call with you didn't start at "Look up and do" at ${size.name}: "${await chosen()}"`);
  await onCall.getByRole("radio", { name: "Look things up", exact: true }).or(onCall.getByRole("button", { name: "Look things up", exact: true })).first().click();
  await sleep(500);
  await page.reload();
  await onCall.waitFor({ timeout: 20_000 });
  await sleep(400);
  if (!/Look things up/.test(await chosen())) fail(`"Look things up" wasn't kept at ${size.name}`);
  await onCall.scrollIntoViewIfNeeded();
  await page.screenshot({ path: path.join(OUT, `calls-on-call-${size.name}.png`), fullPage: true });
  await onCall.getByRole("radio", { name: "Look up and do", exact: true }).or(onCall.getByRole("button", { name: "Look up and do", exact: true })).first().click();
  await sleep(300);

  // Calls for me → Answer when I call: off until switched on, kept after a reload; its long text stays behind More.
  const answerMe = page.locator(".row", { has: page.locator(".row__label:text-is('Answer when I call')") });
  const answerSw = answerMe.getByRole("switch");
  if ((await answerSw.getAttribute("aria-checked")) !== "false") fail(`Answer when I call wasn't off to begin with at ${size.name}`);
  await answerSw.click();
  await sleep(500);
  await page.reload();
  await answerMe.waitFor({ timeout: 20_000 });
  await sleep(400);
  if ((await answerSw.getAttribute("aria-checked")) !== "true") fail(`Answer when I call wasn't kept at ${size.name}`);
  await answerMe.scrollIntoViewIfNeeded();
  await page.screenshot({ path: path.join(OUT, `calls-answer-me-${size.name}.png`), fullPage: true });
  await answerSw.click();
  await sleep(300);

  // Calls for me → Answer my texts: off until switched on, kept after a reload.
  const textMe = page.locator(".row", { has: page.locator(".row__label:text-is('Answer my texts')") });
  const textSw = textMe.getByRole("switch");
  if ((await textSw.getAttribute("aria-checked")) !== "false") fail(`Answer my texts wasn't off to begin with at ${size.name}`);
  await textSw.click();
  await sleep(500);
  await page.reload();
  await textMe.waitFor({ timeout: 20_000 });
  await sleep(400);
  if ((await textSw.getAttribute("aria-checked")) !== "true") fail(`Answer my texts wasn't kept at ${size.name}`);
  await textMe.scrollIntoViewIfNeeded();
  await page.screenshot({ path: path.join(OUT, `calls-text-me-${size.name}.png`), fullPage: true });
  await textSw.click();
  await sleep(300);

  // A reminder's toast: it can be snoozed or answered, and stays long enough to do it.
  await page.goto(`${APP}/?port=${PORT}`);
  await sleep(1500);
  await fetch(`http://127.0.0.1:${PORT}/mock/notify`);
  const toast = page.locator(".toast", { hasText: "Submit the stats assignment" });
  await toast.waitFor({ timeout: 5000 });
  for (const b of ["In 10 min", "Got it"]) if (!(await toast.getByRole("button", { name: b }).count())) fail(`no "${b}" on a reminder's toast`);
  await sleep(5000);
  if (!(await toast.count())) fail("a reminder's toast went before it could be answered");
  await page.screenshot({ path: path.join(OUT, `reminder-toast-${size.name}.png`) });
  await toast.getByRole("button", { name: "Got it" }).click();
  await sleep(400);
  if (await toast.count()) fail("Got it didn't close the toast");

  await fetch(`http://127.0.0.1:${PORT}/mock/notify?call=10`);
  const calling = page.locator(".toast", { hasText: "I'll call you in 10 min unless you answer this." });
  await calling.waitFor({ timeout: 5000 });
  await sleep(300);
  await page.screenshot({ path: path.join(OUT, `reminder-toast-call-${size.name}.png`) });
  await calling.getByRole("button", { name: "In 10 min" }).click();
  await page.waitForSelector("text=Snoozed for 10 minutes", { timeout: 5000 });

  // Closing it with its ✕ counts as seen (timers.ack), like Got it.
  await fetch(`http://127.0.0.1:${PORT}/mock/notify?call=10`);
  await calling.waitFor({ timeout: 5000 });
  const before = (await fetch(`http://127.0.0.1:${PORT}/mock/acks`).then((r) => r.json())).n;
  await calling.getByRole("button", { name: "Dismiss" }).click();
  await sleep(500);
  const after = (await fetch(`http://127.0.0.1:${PORT}/mock/acks`).then((r) => r.json())).n;
  if (after !== before + 1) fail(`closing a reminder's toast sent ${after - before} timers.ack (wanted 1)`);
  await page.close();
}
await browser.close();
if (errors.length) fail(`page errors:\n${errors.join("\n")}`);
console.log(`ok → ${OUT}`);
