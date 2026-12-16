/**
 * Screenshots of the voice agent's strips and settings against the mock core (no real Argus):
 *   npx vite --port 1533 --strictPort --host 127.0.0.1
 *   node dev/mock-core.mjs --port 7793
 * Then: node dev/voice-shots.mjs     Env: APP (default http://127.0.0.1:1533), PORT (7793), CHROME, OUT (dev/shots)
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
const APP = process.env.APP ?? "http://127.0.0.1:1533";
const PORT = process.env.PORT ?? "7793";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const mock = (p) => fetch(`http://127.0.0.1:${PORT}${p}`).then((r) => r.json());

const browser = await chromium.launch({ executablePath: CHROME });
const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
const errors = [];
page.on("pageerror", (e) => errors.push(String(e)));
await page.goto(`${APP}/?port=${PORT}&view=chat`);
await sleep(1500);
await mock("/mock/factcheck?on=1&claims=2");
await mock("/mock/call?hold=1");
await sleep(600);
await page.screenshot({ path: path.join(OUT, "voice-factcheck-call.png") });
const listening = await page.getByText("Fact-check is listening").count();
const onHold = await page.getByText(/on hold \d+:\d\d · hold music/).count();
// A note for Argus on the call (call.note).
const tell = page.getByRole("textbox", { name: /something for this call/ });
await tell.fill("Also ask if Sunday works");
await tell.press("Enter");
await sleep(400);
const passedOn = await page.getByText("Passed on: Also ask if Sunday works").count();
await page.screenshot({ path: path.join(OUT, "voice-call-tell.png") });
await page.getByRole("button", { name: "Stop listening" }).click();
await sleep(400);
const ended = await page.getByText("Fact-check ended").count();
await mock("/mock/call?hold=0");
await mock("/mock/readaloud?on=1");
await sleep(400);
await page.screenshot({ path: path.join(OUT, "voice-readaloud.png") });
await page.getByRole("button", { name: "Pause" }).click();
await sleep(300);
const paused = await page.getByText(/^Paused · Rivers of Europe/).count();
await page.goto(`${APP}/?port=${PORT}&view=settings`);
await sleep(1200);
await page.getByText("Voice", { exact: true }).first().click().catch(() => {});
await sleep(500);
const aec = await page.getByText("Echo cancellation").count();
const followUp = await page.getByText("Keep listening after a reply").count();
const sounds = await page.getByText("Sounds", { exact: true }).count();
await page.screenshot({ path: path.join(OUT, "voice-settings.png"), fullPage: true });
console.log(JSON.stringify({ listening, onHold, passedOn, ended, paused, aec, followUp, sounds, errors }));
await browser.close();
