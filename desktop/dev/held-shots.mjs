#!/usr/bin/env node
/**
 * Messages restored from a backup (QueuedMessage.held) in a chat on the Conversations page, at 1240×820 and 900×700,
 * against the mock core: their note and Send / Skip, next to messages waiting to send (whose numbers skip the held
 * ones), Send (chat.queueRelease) and Skip (chat.queueRemove) doing their job, a refused Send's error, and Home and
 * the popup leaving them out. Prereqs (spare ports; never 7717/7718):
 *   npx vite --port 1781 --strictPort --host 127.0.0.1
 *   node dev/mock-core.mjs --port 7999
 * Then: node dev/held-shots.mjs     Env: APP (default http://127.0.0.1:1781), PORT (7999), CHROME, OUT (dev/shots/held)
 */
import { chromium } from "playwright-core";
import { existsSync, mkdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const OUT = process.env.OUT ?? path.join(here, "shots", "held");
mkdirSync(OUT, { recursive: true });
const CHROME =
  process.env.CHROME ??
  [`${process.env.USERPROFILE}/.t3/tools/chrome-headless-shell/win64/157.0.8103.78/chrome-headless-shell.exe`, "C:/Program Files/Google/Chrome/Application/chrome.exe"].find((p) => existsSync(p));
const APP = process.env.APP ?? "http://127.0.0.1:1781";
const PORT = process.env.PORT ?? "7999";
if (PORT === "7717" || PORT === "7718") throw new Error("never the live Argus's ports");
const MOCK = `http://127.0.0.1:${PORT}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const mock = async (q) => (await fetch(`${MOCK}/mock/held?${q}`)).json();
const fail = (m) => {
  throw new Error(m);
};

const browser = await chromium.launch({ executablePath: CHROME });
const errors = [];
const failed = [];
for (const size of [
  { tag: "w", width: 1240, height: 820 },
  { tag: "n", width: 900, height: 700 },
]) {
  const ctx = await browser.newContext({ viewport: { width: size.width, height: size.height } });
  const page = await ctx.newPage();
  page.on("pageerror", (e) => errors.push(String(e)));
  page.on("console", (m) => m.type() === "error" && !/WebSocket|ERR_CONNECTION/.test(m.text()) && errors.push(m.text()));
  const shot = (name) => page.screenshot({ path: path.join(OUT, `${name}-${size.tag}.png`) });
  const step = async (name, fn) => {
    try {
      await fn();
      console.log(`ok   ${name} ${size.tag}`);
    } catch (e) {
      failed.push(`${name} ${size.tag}: ${e instanceof Error ? e.message.split("\n").slice(0, 8).join(" | ") : e}`);
      console.log(`FAIL ${name} ${size.tag}`);
      await shot(`fail-${name}`).catch(() => {});
    }
  };
  const held = page.locator(".thread .msg--held");

  await page.goto(`${APP}/?port=${PORT}&view=chat`);
  await page.waitForSelector("aside[aria-label=Conversations] .conv__main", { timeout: 20_000 });
  await sleep(800);
  await page.locator("aside[aria-label=Conversations] .conv__main").first().click();
  await page.mouse.move(size.width - 40, 70); // off the chat list, so its hover card doesn't cover the thread
  await sleep(900);
  const cid = (await mock("n=0&refuse=0")).conversationId;

  await step("one", async () => {
    await mock(`n=1&conversation=${cid}`);
    await held.first().waitFor({ timeout: 5000 });
    await sleep(400);
    const text = await held.first().innerText();
    if (!/From the backup you restored\. It may already have been sent\./.test(text)) fail(`note missing: ${text}`);
    if (/Waiting to send/.test(text)) fail("a held message says Waiting to send");
    if (await held.first().locator("[aria-label='Edit queued message'], [aria-label='Remove queued message']").count()) fail("a held message has Edit or the bin");
    await page.locator(".thread__scroll").evaluate((el) => (el.scrollTop = el.scrollHeight));
    await sleep(900); // the thread scrolls smoothly
    await shot("held-one");
  });

  await step("with-waiting", async () => {
    await mock(`n=2&conversation=${cid}`);
    // Three quick messages: the first is answered, the other two wait and are numbered 1 and 2, not after the held ones.
    const box = page.locator(".thread textarea[aria-label=Message]");
    for (const t of ["What's the weather tomorrow?", "And on Saturday?", "Thanks"]) {
      await box.fill(t);
      await box.press("Enter");
      await sleep(150);
    }
    await sleep(500);
    const waiting = await page.locator(".thread .msg__queued").allInnerTexts();
    if (waiting.join("|") !== "Waiting to send|Waiting to send (2)") fail(`waiting labels: ${waiting.join("|")}`);
    if ((await held.count()) !== 2) fail(`held shown: ${await held.count()}`);
    await page.locator(".thread__scroll").evaluate((el) => (el.scrollTop = el.scrollHeight));
    await sleep(900); // the thread scrolls smoothly
    await shot("held-with-waiting");
    // The new messages went ahead: once the replies are done, the held ones are still there, unsent.
    await page.waitForFunction(() => !document.querySelector(".thread .msg__queued"), null, { timeout: 30_000 });
    await sleep(4500);
    if ((await held.count()) !== 2) fail(`held ones sent by themselves: ${await held.count()} left`);
    await page.locator(".thread__scroll").evaluate((el) => (el.scrollTop = el.scrollHeight));
    await sleep(900); // the thread scrolls smoothly
    await shot("held-after-replies");
  });

  await step("send", async () => {
    await mock(`n=1&conversation=${cid}&text=${encodeURIComponent("Turn the bedroom lights off at 11")}`);
    await held.first().waitFor({ timeout: 5000 });
    await held.first().getByRole("button", { name: "Send" }).click();
    await page.waitForFunction(() => !document.querySelector(".thread .msg--held"), null, { timeout: 5000 });
    // It is sent as a normal message: it shows in the thread as the user's own and gets a reply.
    await page.locator(".thread .msg--user:not(.msg--queued)", { hasText: "Turn the bedroom lights off at 11" }).last().waitFor({ timeout: 8000 });
    await sleep(4500);
    await page.locator(".thread__scroll").evaluate((el) => (el.scrollTop = el.scrollHeight));
    await shot("held-sent");
  });

  await step("skip", async () => {
    await mock(`n=1&conversation=${cid}&text=${encodeURIComponent("Email Priya the slides from Tuesday")}`);
    await held.first().waitFor({ timeout: 5000 });
    await held.first().getByRole("button", { name: "Skip" }).click();
    await page.waitForFunction(() => !document.querySelector(".thread .msg--held"), null, { timeout: 5000 });
    await sleep(1500);
    const sent = await page.locator(".thread .msg--user", { hasText: "Email Priya the slides from Tuesday" }).count();
    if (sent) fail("a skipped message was sent");
  });

  await step("refused", async () => {
    await mock(`n=1&conversation=${cid}&refuse=1`);
    await held.first().waitFor({ timeout: 5000 });
    await held.first().getByRole("button", { name: "Send" }).click();
    await page.getByText("That message was sent from your PC. Send it from there.").waitFor({ timeout: 5000 });
    await sleep(300);
    if ((await held.count()) !== 1) fail("a refused Send took the message away");
    if (await held.first().getByRole("button", { name: "Send" }).isDisabled()) fail("Send stayed disabled after a refusal");
    await shot("held-refused");
    await mock(`n=0&conversation=${cid}&refuse=0`);
  });

  await step("notice-opens-chat", async () => {
    // Core's "Restored from a backup" notice names the chat: its toast's Open chat goes there, from any page.
    await mock(`n=1&conversation=${cid}`);
    await page.goto(`${APP}/?port=${PORT}&view=activity`);
    await sleep(1800);
    await fetch(`${MOCK}/mock/notify?restored=1&conversation=${cid}`);
    const open = page.getByRole("button", { name: "Open chat" });
    await open.waitFor({ timeout: 5000 });
    await shot("held-notice");
    await open.click();
    await held.first().waitFor({ timeout: 5000 });
    await sleep(600);
    await shot("held-notice-opened");
  });

  await step("home-and-popup", async () => {
    await mock(`n=1&conversation=${cid}`);
    await page.goto(`${APP}/?port=${PORT}&view=home`);
    await sleep(1800);
    if (await page.locator(".msg--held").count()) fail("Home shows a held message");
    await page.goto(`${APP}/overlay.html?port=${PORT}`).catch(() => {});
    await sleep(1500);
    if (await page.locator(".msg--held").count()) fail("the popup shows a held message");
    await mock(`n=0&conversation=${cid}`);
  });
  await ctx.close();
}
await browser.close();
if (errors.length) console.log("page errors:\n" + [...new Set(errors)].join("\n"));
if (failed.length) {
  console.log("failed:\n" + failed.join("\n"));
  process.exit(1);
}
console.log(`PNGs in ${OUT}`);
