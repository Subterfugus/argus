#!/usr/bin/env node
/**
 * Screenshots of the content pages (Conversations, Activity, Calendar, Memory, Coding, Money, reply widgets and
 * Home's reply caption) at 1240×820 and 900×700, against the mock core. Prereqs (spare ports; never 7717/7718):
 *   npx vite --port 1691 --strictPort --host 127.0.0.1
 *   node dev/mock-core.mjs --port 7931
 * Then: node dev/deslop-b-shots.mjs [label]     Env: APP, PORT, CHROME; PNGs in dev/shots/deslop-b/<label>/
 */
import { chromium } from "playwright-core";
import { existsSync, mkdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const label = process.argv[2] ?? "after";
const only = process.argv[3] ? new Set(process.argv[3].split(",")) : null;
const OUT = path.join(here, "shots", "deslop-b", label);
mkdirSync(OUT, { recursive: true });
const CHROME =
  process.env.CHROME ??
  [`${process.env.USERPROFILE}/.t3/tools/chrome-headless-shell/win64/157.0.8103.78/chrome-headless-shell.exe`, "C:/Program Files/Google/Chrome/Application/chrome.exe"].find((p) => existsSync(p));
const APP = process.env.APP ?? "http://127.0.0.1:1691";
const PORT = process.env.PORT ?? "7931";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const browser = await chromium.launch({ executablePath: CHROME });
const errors = [];
const failed = [];

const SIZES = [
  { tag: "w", width: 1240, height: 820 },
  { tag: "n", width: 900, height: 700 },
];

for (const size of SIZES) {
  const ctx = await browser.newContext({ viewport: { width: size.width, height: size.height } });
  const page = await ctx.newPage();
  page.on("pageerror", (e) => errors.push(String(e)));
  page.on("console", (m) => m.type() === "error" && !/WebSocket|ERR_CONNECTION/.test(m.text()) && errors.push(m.text()));
  const shot = (name, opts = {}) => page.screenshot({ path: path.join(OUT, `${name}-${size.tag}.png`), ...opts });
  const open = async (view) => {
    await page.goto(`${APP}/?port=${PORT}&view=${view}`);
    await page.waitForSelector(".wc--close", { timeout: 20_000 });
    await sleep(900);
  };
  const step = async (name, fn) => {
    if (only && !only.has(name)) return;
    try {
      await fn();
      console.log(`ok   ${name} ${size.tag}`);
    } catch (e) {
      failed.push(`${name} ${size.tag}: ${e instanceof Error ? e.message.split("\n").slice(0, 12).join(" | ") : e}`);
      console.log(`FAIL ${name} ${size.tag}`);
      await shot(`fail-${name}`).catch(() => {});
    }
  };
  const send = async (text, wait = 4500) => {
    const box = page.locator(".thread textarea[aria-label=Message]");
    await box.fill(text);
    await box.press("Enter");
    await sleep(wait);
  };
  const newChat = async () => {
    await page.keyboard.press("Control+n");
    await sleep(300);
  };

  await step("chat", async () => {
    await open("chat");
    await newChat();
    await shot("chat-new");
    await send("What's on my plate today?");
    await send("Will I need a jacket this weekend?");
    await send("Tell me about this project");
    await shot("chat-thread");
    await page.locator(".msg--assistant").last().hover();
    await sleep(300);
    await shot("chat-thread-hover");
    await send("Clean my temp files", 1800);
    await shot("chat-confirm");
    await page.locator(".thread .confirm button").filter({ hasText: /Decline|Deny/ }).click();
    await sleep(1500);
    await shot("chat-denied");
    // the list's hover card
    await page.locator("aside[aria-label=Conversations] .conv__main").nth(2).hover({ position: { x: 40, y: 12 } });
    await sleep(900);
    await shot("chat-list-hover");
  });

  await step("chat-search", async () => {
    await open("chat");
    await page.locator("input[aria-label='Search chats']").fill("weather");
    await sleep(1200);
    await shot("chat-search");
  });

  await step("visuals", async () => {
    await open("chat");
    await newChat();
    await send("visual demo", 5000);
    await shot("visuals-demo-bottom");
    await page.evaluate(() => (document.querySelector(".thread__scroll").scrollTop = 0));
    await sleep(200);
    await shot("visuals-demo-top");
    await send("compare gpu table", 3500);
    await send("forecast chart", 3500);
    await shot("visuals-table-chart");
    await send("tell me about lovelace", 3500);
    await shot("visuals-card");
    await send("Analyze Nvidia", 4000);
    await shot("visuals-stock");
  });

  await step("home", async () => {
    await open("home");
    const box = page.locator(".home__command textarea");
    await box.fill("what's on my plate today");
    await box.press("Enter");
    await sleep(4500);
    await shot("home-reply");
    await box.fill("will I need a jacket");
    await box.press("Enter");
    await sleep(4500);
    await shot("home-reply-weather");
  });

  await step("activity", async () => {
    await open("activity");
    await shot("activity");
    await page.evaluate(() => (document.querySelector(".activity__pane:not([hidden])").scrollTop = 640));
    await sleep(300);
    await shot("activity-mid");
    await page.evaluate(() => (document.querySelector(".activity__pane:not([hidden])").scrollTop = 1300));
    await sleep(300);
    await shot("activity-mid2");
    await page.evaluate(() => (document.querySelector(".activity__pane:not([hidden])").scrollTop = 0));
    await page.getByRole("button", { name: "Reminders", exact: true }).click();
    await page.getByRole("button", { name: "New reminder" }).click();
    await sleep(400);
    await shot("activity-form");
    await page.keyboard.press("Escape");
    await page.evaluate(() => document.querySelectorAll(".activity__pane:not([hidden])").forEach((el) => (el.scrollTop = 99999)));
    await sleep(300);
    await shot("activity-bottom");
  });

  await step("calendar", async () => {
    await open("calendar");
    await shot("calendar-month");
    await page.keyboard.press("w");
    await sleep(600);
    await shot("calendar-week");
    const alarm = page.locator(".cal-row.is-alarm").first();
    if (await alarm.count()) {
      await alarm.click();
      await sleep(600);
      await shot("calendar-alarm");
      await page.keyboard.press("Escape");
    }
    await page.keyboard.press("d");
    await sleep(600);
    await shot("calendar-day");
  });

  for (const v of ["memory", "coding", "money"]) {
    await step(v, async () => {
      await open(v);
      await shot(v);
    });
  }
  await ctx.close();
}

await browser.close();
if (errors.length) console.log("page errors:\n" + [...new Set(errors)].join("\n"));
if (failed.length) {
  console.log("failed:\n" + failed.join("\n"));
  process.exit(1);
}
