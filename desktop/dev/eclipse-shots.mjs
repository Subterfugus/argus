#!/usr/bin/env node
/**
 * The Eclipse look (src/looks) on every page, in every voice state and as its simple version, against the mock core, on
 * the real graphics card (the headless shell's software rendering is refused by the scene, on purpose).
 *   npx vite --port 1801 --strictPort --host 127.0.0.1
 *   node dev/mock-core.mjs --port 8101
 * Then: node dev/eclipse-shots.mjs [name,name...]     Env: APP, PORT, CHROME, SIZES=1440x900,960x640  LOOK=classic
 * PNGs in dev/shots/eclipse/. Also prints page errors, anything wider than the window, and (name "times", best alone) how
 * long one frame takes to draw at each step of quality.
 */
import { chromium } from "playwright-core";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const APP = process.env.APP ?? "http://127.0.0.1:1801", PORT = process.env.PORT ?? "8101", LOOK = process.env.LOOK ?? "eclipse";
const OUT = path.join(path.dirname(fileURLToPath(import.meta.url)), "shots", "eclipse");
mkdirSync(OUT, { recursive: true });
const only = process.argv[2]?.split(",");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const mock = (p) => fetch(`http://127.0.0.1:${PORT}${p}`);
const browser = await chromium.launch({
  executablePath: process.env.CHROME ?? "C:/Program Files/Google/Chrome/Application/chrome.exe",
  args: ["--use-angle=d3d11", "--ignore-gpu-blocklist"],
});
let bad = 0;
const complain = (...a) => (bad++, console.log(...a));

const VOICE = {
  listening: "/mock/voice?state=listening&level=0.7&transcript=Will%20I%20need%20a%20jacket%20this%20weekend",
  thinking: "/mock/voice?state=thinking",
  speaking: "/mock/voice?state=speaking&level=0.7",
};
const pages = ["home", "chat", "calendar", "activity", "memory", "coding", "devices", "money", "settings", "guide", "browser"];
const jobs = [
  ...pages.map((v) => ({ name: v, query: `view=${v}` })),
  { name: "appearance", query: "view=settings&section=appearance" },
  { name: "invite", query: "view=home&look=classic&invite=look" },
  { name: "flat", query: "view=home&ecl=flat" },
  ...[0, 2, 5, 6].map((d) => ({ name: `calendar-day${d}`, query: "view=calendar", day: d })),
  { name: "low", query: "view=home&eclq=2" },
  {
    name: "reply",
    query: "view=home",
    act: async (page) => {
      await page.locator(".home__command textarea").fill("turn on the lights");
      await page.keyboard.press("Enter");
      await sleep(5000);
    },
  },
  {
    name: "chat-open",
    query: "view=chat",
    act: async (page) => {
      await page.locator(".conv__main").first().click();
      await sleep(1500);
    },
  },
  ...Object.keys(VOICE).map((v) => ({ name: v, query: "view=home", voice: v })),
];

for (const size of (process.env.SIZES ?? "1440x900,960x640").split(",")) {
  const [width, height] = size.split("x").map(Number);
  const ctx = await browser.newContext({ viewport: { width, height } });
  const run = async (j) => {
    const page = await (j.day === undefined ? ctx : await browser.newContext({ viewport: { width, height } })).newPage(); // a set clock stays with its context
    page.on("pageerror", (e) => complain(`${j.name} ${size}: ${String(e).slice(0, 300)}`));
    page.on("console", (m) => /error|warning/.test(m.type()) && !/WebSocket|ERR_CONNECTION|GPU stall|GL Driver Message/.test(m.text()) && complain(`${j.name} ${size}: ${m.text().slice(0, 300)}`));
    if (j.day !== undefined) await page.clock.setFixedTime(new Date(2026, 11, 21 + j.day, 10));
    await page.goto(`${APP}/?port=${PORT}&${/look=/.test(j.query) ? "" : `look=${LOOK}&`}${j.query}`);
    await page.waitForSelector(".wc--close", { timeout: 20_000 });
    if (LOOK === "eclipse" && !/ecl=flat|look=classic/.test(j.query)) await page.waitForSelector(".ecl canvas.is-up", { timeout: 25_000, state: "attached" }).catch(() => j.name === "browser" || complain(`${j.name}: the scene never came up`));
    await sleep(3600); // the way in (Stage.tsx ARRIVE)
    if (j.voice) {
      await mock(VOICE[j.voice]);
      await sleep(2600);
    }
    await j.act?.(page).catch((e) => complain(`${j.name}: ${e.message.split("\n")[0]}`));
    await page.screenshot({ path: path.join(OUT, `${LOOK === "classic" ? "classic-" : ""}${j.name}-${width}.png`) });
    const wide = await page.evaluate(() => [...document.querySelectorAll(".main *, .topbar *")].filter((e) => e.checkVisibility() && e.getBoundingClientRect().right > innerWidth + 1 && !e.closest("svg, canvas, .thread__scroll, .leaflet-container")).slice(0, 3).map((e) => e.className || e.tagName));
    if (wide.length) complain(`${j.name} ${size}: past the right edge: ${wide.join(", ")}`);
    if (j.voice) await mock("/mock/voice?state=idle");
    await page.close();
    console.log(`ok ${j.name} ${size}`);
  };
  if (LOOK === "eclipse" && (!only || only.includes("times"))) {
    const page = await ctx.newPage();
    await page.goto(`${APP}/?port=${PORT}&look=eclipse&view=home&eclq=0`);
    await page.waitForSelector(".ecl canvas.is-up", { timeout: 25_000, state: "attached" });
    await sleep(1500);
    for (const q of [0, 1, 2, 3]) {
      const [mid, worst] = await page.evaluate(async (q) => {
        const scene = window.eclipse, gl = document.querySelector(".ecl canvas").getContext("webgl2"), draw = scene.draw, took = [];
        scene.setQuality(q);
        scene.draw = (f) => {
          const at = performance.now();
          draw(f);
          gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(4)); // waits for the card to finish
          took.push(performance.now() - at);
        };
        await new Promise((r) => setTimeout(r, 2500));
        scene.draw = draw;
        const t = took.slice(8).sort((a, b) => a - b);
        return [t[t.length >> 1], t[Math.floor(t.length * 0.95)]];
      }, q);
      console.log(`times ${size}: step ${q} ${mid.toFixed(1)} ms a frame (95%: ${worst.toFixed(1)})`);
    }
    await page.close();
  }
  const list = jobs.filter((j) => !only || only.includes(j.name)), quiet = list.filter((j) => !j.voice && !j.act);
  await Promise.all([1, 2, 3].map(async () => { for (let j; (j = quiet.shift()); ) await run(j); }));
  for (const j of list.filter((j) => j.voice || j.act)) await run(j); // these change what every page shows
  await ctx.close();
}
await browser.close();
console.log(bad ? `${bad} problem(s)` : "no problems");
