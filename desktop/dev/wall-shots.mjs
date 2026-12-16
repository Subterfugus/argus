#!/usr/bin/env node
/**
 * Screenshots of the agent wall against the mock core, at 2560×1440: nine panes, four panes, and one pane open.
 * Prereqs (spare ports; never 7717/7718):
 *   npx vite --port 1531 --strictPort --host 127.0.0.1
 *   node dev/mock-core.mjs --port 7791
 * Then: node dev/wall-shots.mjs     Env: APP (default http://127.0.0.1:1531), PORT (7791), CHROME, OUT (dev/shots)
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
  [`${process.env.USERPROFILE}/.t3/tools/chrome-headless-shell/win64/157.0.8103.78/chrome-headless-shell.exe`, "C:/Program Files/Google/Chrome/Application/chrome.exe"].find((p) =>
    existsSync(p),
  );
const APP = process.env.APP ?? "http://127.0.0.1:1531";
const PORT = process.env.PORT ?? "7791";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const mock = (p) => fetch(`http://127.0.0.1:${PORT}${p}`).then((r) => r.json());

const browser = await chromium.launch({ executablePath: CHROME });
const page = await browser.newPage({ viewport: { width: 2560, height: 1440 } });
const shots = [
  { name: "wall-9", n: 9 },
  { name: "wall-4", n: 4 },
  { name: "wall-9-open-4", n: 9, key: "4" },
];
for (const s of shots) {
  await mock(`/mock/wall?n=${s.n}&live=0`);
  await page.goto(`${APP}/agentwall.html?port=${PORT}`);
  await page.waitForSelector(".aw-tile", { timeout: 15_000 });
  await sleep(1200);
  if (s.key) {
    await page.keyboard.press(s.key);
    await sleep(600);
  }
  const file = path.join(OUT, `${s.name}.png`);
  await page.screenshot({ path: file });
  console.log(file);
}
await browser.close();
