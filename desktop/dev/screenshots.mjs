#!/usr/bin/env node
/**
 * Screenshot the UI in a headless browser against dev/mock-core.mjs.
 * Prereqs (each in its own terminal):
 *   npx vite                                   (http://127.0.0.1:1420)
 *   node dev/mock-core.mjs --port 7799
 *   node dev/mock-core.mjs --port 7798 --empty
 *   node dev/mock-core.mjs --port 7797 --fresh
 * Then: node dev/screenshots.mjs [filter...]
 * Env: CHROME=<path to chrome / chrome-headless-shell>, OUT=<dir> (default dev/shots)
 */
import { chromium } from "playwright-core";
import { mkdirSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";

const here = path.dirname(fileURLToPath(import.meta.url));
const OUT = process.env.OUT ?? path.join(here, "shots");
mkdirSync(OUT, { recursive: true });
const CHROME =
  process.env.CHROME ??
  [
    `${process.env.USERPROFILE}/.t3/tools/chrome-headless-shell/win64/157.0.8103.78/chrome-headless-shell.exe`,
    "C:/Program Files/Google/Chrome/Application/chrome.exe",
  ].find((p) => existsSync(p));

const APP = process.env.APP ?? "http://127.0.0.1:1420";
const MOCK = "http://127.0.0.1:7799";
const VISUAL_PORT = process.env.VISUAL_PORT ?? "7799";
const filters = process.argv.slice(2);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const mock = (p, base = MOCK) => fetch(base + p).then((r) => r.json()).catch(() => null);

const DASH = { width: 1240, height: 820 };
const OVERLAY = { width: 1000, height: 640 };

/** @type {{name:string,url:string,viewport?:{width:number,height:number},before?:()=>Promise<void>,act?:(page:import('playwright-core').Page)=>Promise<void>,wait?:number,clipOverlay?:boolean}[]} */
const shots = [
  { name: "orbs", url: "/?window=orbs", viewport: { width: 1280, height: 600 }, wait: 1500 },
  { name: "overlay-idle", url: "/?window=overlay&port=7799", viewport: OVERLAY, before: () => mock("/mock/voice?state=release"), wait: 900 },
  {
    name: "overlay-listening",
    url: "/?window=overlay&port=7799",
    viewport: OVERLAY,
    before: () => mock("/mock/voice?state=listening&level=0.75&transcript=" + encodeURIComponent("will I need a jacket this")),
    wait: 1200,
  },
  {
    name: "overlay-reply",
    url: "/?window=overlay&port=7799",
    viewport: OVERLAY,
    before: () => mock("/mock/voice?state=release"),
    act: async (page) => {
      await page.fill("textarea", "Will I need a jacket this weekend?");
      await page.keyboard.press("Enter");
      await sleep(4200);
    },
  },
  {
    name: "overlay-confirm",
    url: "/?window=overlay&port=7799",
    viewport: OVERLAY,
    act: async (page) => {
      await page.fill("textarea", "Clean up my temp files");
      await page.keyboard.press("Enter");
      await sleep(1800);
    },
  },
  {
    name: "overlay-thinking",
    url: "/?window=overlay&port=7799",
    viewport: OVERLAY,
    before: () => mock("/mock/voice?state=thinking"),
    act: async (page) => {
      await page.fill("textarea", "How are my T3 coding threads doing?");
      await page.keyboard.press("Enter");
      await sleep(1100);
    },
    after: () => mock("/mock/voice?state=release"),
  },
  { name: "home", url: "/?window=dashboard&port=7799&view=home", viewport: DASH, wait: 1600 },
  {
    name: "home-reply",
    url: "/?window=dashboard&port=7799&view=home",
    viewport: DASH,
    act: async (page) => {
      await page.fill(".home__command textarea", "Will I need a jacket this weekend?");
      await page.keyboard.press("Enter");
      await sleep(4200);
    },
  },
  { name: "home-small", url: "/?window=dashboard&port=7799&view=home", viewport: { width: 960, height: 640 }, wait: 1600 },
  { name: "chat-new", url: "/?window=dashboard&port=7799&view=chat", viewport: DASH, wait: 1400 },
  {
    name: "chat-thread",
    url: "/?window=dashboard&port=7799&view=chat",
    viewport: DASH,
    act: async (page) => {
      await page.click(".conv__main >> nth=0");
      await sleep(900);
    },
  },
  {
    name: "chat-picker",
    url: "/?window=dashboard&port=7799&view=chat",
    viewport: DASH,
    act: async (page) => {
      await page.click(".conv__main >> nth=1");
      await sleep(700);
      await page.click(".picker__btn");
      await sleep(400);
    },
  },
  {
    name: "chat-streaming",
    url: "/?window=dashboard&port=7799&view=chat",
    viewport: DASH,
    act: async (page) => {
      await page.fill(".composer textarea", "Clean up my temp files");
      await page.keyboard.press("Enter");
      await sleep(1800);
    },
  },
  { name: "memory", url: "/?window=dashboard&port=7799&view=memory", viewport: DASH, wait: 1000 },
  { name: "coding", url: "/?window=dashboard&port=7799&view=coding", viewport: DASH, wait: 1200 },
  { name: "devices", url: "/?window=dashboard&port=7799&view=devices", viewport: DASH, wait: 1000 },
  {
    name: "devices-pair",
    url: "/?window=dashboard&port=7799&view=devices",
    viewport: DASH,
    act: async (page) => {
      await sleep(600);
      await page.click("text=Pair a device >> nth=0");
      await sleep(900);
    },
  },
  ...["persona", "voice", "models", "autonomy", "shortcuts", "audio", "location", "system"].map((s) => ({
    name: `settings-${s}`,
    url: `/?window=dashboard&port=7799&view=settings&section=${s}`,
    viewport: DASH,
    wait: 1100,
  })),
  ...["welcome", "persona", "voice", "mic", "phone", "done"].map((s) => ({
    name: `onboarding-${s}`,
    url: `/?window=dashboard&port=7799&onboarding=1&step=${s}`,
    viewport: DASH,
    wait: 1300,
  })),
  {
    name: "onboarding-models",
    url: `/?window=dashboard&port=7797&step=models`,
    viewport: DASH,
    wait: 2600,
  },
  { name: "onboarding-brain-desktop", url: `/?window=dashboard&port=7799&onboarding=1&step=brain`, viewport: DASH, wait: 1500 },
  { name: "onboarding-brain-laptop", url: `/?window=dashboard&port=7797&step=brain`, viewport: DASH, wait: 1500 },
  {
    name: "onboarding-brain-signing-in",
    url: `/?window=dashboard&port=7797&step=brain`,
    viewport: DASH,
    act: async (page) => {
      await sleep(1200);
      await page.click("text=Install and sign in");
      await sleep(3200);
    },
  },
  {
    name: "onboarding-brain-signed-in",
    url: `/?window=dashboard&port=7797&step=brain`,
    viewport: DASH,
    act: async (page) => {
      await sleep(1500);
    },
  },
  {
    name: "onboarding-brain-off",
    url: `/?window=dashboard&port=7797&step=brain`,
    viewport: DASH,
    act: async (page) => {
      await sleep(1200);
      await page.click("[role=radio][data-value=off]");
      await sleep(500);
    },
  },
  { name: "empty-chat", url: "/?window=dashboard&port=7798&view=chat", viewport: DASH, wait: 1200 },
  { name: "empty-memory", url: "/?window=dashboard&port=7798&view=memory", viewport: DASH, wait: 1000 },
  { name: "empty-devices", url: "/?window=dashboard&port=7798&view=devices", viewport: DASH, wait: 1000 },
  { name: "empty-coding", url: "/?window=dashboard&port=7798&view=coding", viewport: DASH, wait: 1000 },
  { name: "core-down", url: "/?window=dashboard&port=7790&view=chat", viewport: DASH, wait: 2600 },
  { name: "overlay-core-down", url: "/?window=overlay&port=7790", viewport: OVERLAY, wait: 1500 },
  { name: "narrow", url: "/?window=dashboard&port=7799&view=chat", viewport: { width: 980, height: 660 }, wait: 1200 },
  // Visual answers (maps, charts, cards…). Mock core port: VISUAL_PORT (default 7799).
  ...[
    ["visual-map-route", "How long is the drive to the airport?", 5200],
    ["visual-map-nearby", "Any good coffee near me?", 5200],
    ["visual-chart", "Show me the forecast as a chart", 4200],
    ["visual-card", "Who was Ada Lovelace?", 4800],
    ["visual-table", "Compare GPUs for the local model", 4200],
    ["visual-demo", "visual demo", 8000],
  ].map(([name, prompt, ms]) => ({
    name: `chat-${name}`,
    url: `/?window=dashboard&port=${VISUAL_PORT}&view=chat`,
    viewport: DASH,
    act: async (page) => {
      await page.fill(".composer textarea", prompt);
      await page.keyboard.press("Enter");
      await sleep(ms);
      await page.locator(name === "visual-demo" ? ".viz--diagram" : ".viz").first().scrollIntoViewIfNeeded().catch(() => {});
      await sleep(400);
    },
  })),
  {
    name: "overlay-visual-map",
    url: `/?window=overlay&port=${VISUAL_PORT}`,
    viewport: OVERLAY,
    act: async (page) => {
      await page.fill("textarea", "Directions to the airport");
      await page.keyboard.press("Enter");
      await sleep(5200);
    },
  },
  {
    name: "overlay-visual-chart",
    url: `/?window=overlay&port=${VISUAL_PORT}`,
    viewport: OVERLAY,
    act: async (page) => {
      await page.fill("textarea", "Will I need a jacket this weekend?");
      await page.keyboard.press("Enter");
      await sleep(4600);
    },
  },
  {
    name: "home-visual-card",
    url: `/?window=dashboard&port=${VISUAL_PORT}&view=home`,
    viewport: DASH,
    act: async (page) => {
      await page.fill(".home__command textarea", "Who was Ada Lovelace?");
      await page.keyboard.press("Enter");
      await sleep(4800);
    },
  },
];

const browser = await chromium.launch({
  executablePath: CHROME,
  args: ["--use-angle=swiftshader", "--enable-unsafe-swiftshader", "--ignore-gpu-blocklist"],
});
const selected = shots.filter((s) => !filters.length || filters.some((f) => s.name.includes(f)));
for (const s of selected) {
  const ctx = await browser.newContext({ viewport: s.viewport ?? DASH, deviceScaleFactor: 1, colorScheme: "dark" });
  const page = await ctx.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  page.on("console", (m) => m.type() === "error" && errors.push(m.text()));
  await s.before?.();
  await page.goto(APP + s.url, { waitUntil: "networkidle" });
  if (s.wait) await sleep(s.wait);
  await sleep(500);
  await s.act?.(page);
  const file = path.join(OUT, `${s.name}.png`);
  await page.screenshot({ path: file });
  await s.after?.();
  console.log(`${s.name}.png${errors.length ? `  ERRORS: ${errors.slice(0, 3).join(" | ")}` : ""}`);
  await ctx.close();
}
await browser.close();
