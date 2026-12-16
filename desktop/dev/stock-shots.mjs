#!/usr/bin/env node
/**
 * Screenshots of the stock widgets (stock_analysis: one stock, an ETF, a compare) against the mock core, wide in the
 * chat and narrow in the overlay, in the default theme and one other, plus the chart's crosshair, the 5Y range, the
 * S&P 500 overlay and keyboard use. Prereqs (spare ports; never 7717/7718):
 *   npx vite --port 1571 --strictPort --host 127.0.0.1
 *   node dev/mock-core.mjs --port 7851
 * Then: node dev/stock-shots.mjs     Env: APP (default http://127.0.0.1:1571), PORT (7851), CHROME, OUT (dev/shots), SCENE (sakura)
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
const APP = process.env.APP ?? "http://127.0.0.1:1571";
const PORT = process.env.PORT ?? "7851";
const SCENE = process.env.SCENE ?? "sakura";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));


const browser = await chromium.launch({ executablePath: CHROME });
const errors = [];
const checks = {};
const shots = [];

async function open(viewport, query) {
  const page = await browser.newPage({ viewport, deviceScaleFactor: 1 });
  page.on("pageerror", (e) => errors.push(String(e)));
  page.on("console", (m) => m.type() === "error" && !/WebSocket|ERR_CONNECTION/.test(m.text()) && errors.push(m.text()));
  await page.goto(`${APP}/?port=${PORT}&${query}`);
  await sleep(1500);
  return page;
}

async function turn(page, text, selector) {
  const before = await page.locator(selector).count();
  // Typed like a user, so the reply lands in the chat on screen.
  const box = page.locator(".composer textarea, textarea[aria-label=\"Message Argus\"]").first();
  await box.fill(text);
  await box.press("Enter");
  await page.waitForFunction(([s, n]) => document.querySelectorAll(s).length > n, [selector, before], { timeout: 20_000 });
  await sleep(700);
  return page.locator(selector).last();
}

// Pinned: the app's own effect puts the saved scene back on <html> whenever settings re-render.
const scene = (page, id) =>
  page.evaluate((s) => {
    const html = document.documentElement;
    window.__pinScene?.disconnect();
    html.dataset.scene = s;
    window.__pinScene = new MutationObserver(() => html.dataset.scene !== s && (html.dataset.scene = s));
    window.__pinScene.observe(html, { attributes: true, attributeFilter: ["data-scene"] });
  }, id);

// The overlay scrolls its chat inside a fixed-height window; let every ancestor grow so a whole widget fits on the page.
const unclip = (loc) =>
  loc.evaluate((el) => {
    for (let a = el.parentElement; a && a !== document.documentElement; a = a.parentElement) {
      Object.assign(a.style, { overflow: "visible", maxHeight: "none", height: "auto" });
    }
  });

async function shot(loc, name) {
  await loc.scrollIntoViewIfNeeded();
  await sleep(250);
  const file = path.join(OUT, name);
  await loc.screenshot({ path: file });
  shots.push(file);
}

// ── wide: the chat ──
for (const sc of ["void", SCENE]) {
  const page = await open({ width: 1400, height: 3400 }, "view=chat");
  await scene(page, sc);
  const one = await turn(page, "Analyze Nvidia", ".viz--stock:not(.viz--stocks)");
  await scene(page, sc);
  await shot(one, `stock-wide-${sc}.png`);
  if (sc === "void") {
    // Crosshair: hover the middle of the chart; the readout shows a date and a price.
    const svg = one.locator(".stk-chart__svg").first();
    const box = await svg.boundingBox();
    await page.mouse.move(box.x + box.width * 0.55, box.y + box.height * 0.5);
    await sleep(200);
    checks.crosshair = await one.locator(".stk-tip").count();
    checks.crosshairText = await one.locator(".stk-tip").innerText().catch(() => "");
    await shot(one.locator(".stk-chart").first(), "stock-crosshair.png");
    // 5Y with the S&P 500.
    await one.getByRole("radio", { name: "5Y" }).click();
    await one.getByRole("button", { name: "vs S&P 500" }).click();
    await page.mouse.move(box.x + box.width * 0.3, box.y + box.height * 0.5);
    await sleep(200);
    checks.benchInTip = (await one.locator(".stk-tip").innerText().catch(() => "")).includes("S&P 500");
    await shot(one.locator(".stk-chart").first().locator(".."), "stock-5y-vs-spx.png");
    // Keyboard: focus the range group, arrow to 1D; focus the chart, End shows the last point.
    await page.mouse.move(0, 0);
    await one.getByRole("radio", { name: "5Y" }).focus();
    for (let i = 0; i < 6; i++) await page.keyboard.press("ArrowLeft");
    checks.keyboardRange = await one.getByRole("radio", { name: "1D" }).getAttribute("aria-checked");
    await svg.focus();
    await page.keyboard.press("End");
    await sleep(150);
    checks.keyboardTip = await one.locator(".stk-tip").count();
    await shot(one.locator(".stk-chart").first().locator(".."), "stock-1d-keyboard.png");
    // Financial bars' hover readout.
    const fin = one.locator(".stk-fin svg");
    const fb = await fin.boundingBox();
    await page.mouse.move(fb.x + fb.width * 0.9, fb.y + fb.height * 0.5);
    await sleep(150);
    checks.finTip = await one.locator(".stk-fin .viz-tip-box").count();
    await page.mouse.move(0, 0);
  }
  const cmp = await turn(page, "Compare Nvidia and AMD", ".viz--stocks");
  await scene(page, sc);
  await shot(cmp, `stocks-wide-${sc}.png`);
  if (sc === "void") {
    const svg = cmp.locator(".stk-chart__svg");
    const box = await svg.boundingBox();
    await page.mouse.move(box.x + box.width * 0.6, box.y + box.height * 0.5);
    await sleep(200);
    checks.compareTipRows = await cmp.locator(".stk-tip .viz-tip-box__row").count();
    await shot(cmp.locator(".stk-chart"), "stocks-crosshair.png");
    await page.mouse.move(0, 0);
    checks.bestCells = await cmp.locator("td.is-best").count();
    const etf = await turn(page, "How has SPY done this year?", ".viz--stock:not(.viz--stocks)");
    await shot(etf, "stock-etf-wide.png");
    checks.etfNoFinancials = (await etf.locator(".stk-fin").count()) === 0;
    const ko = await turn(page, "Coca-Cola dividend stock", ".viz--stock:not(.viz--stocks)");
    await shot(ko, "stock-dividend-wide.png");
  }
  await page.close();
}

// ── narrow: the overlay (~380 px) ──
for (const sc of ["void", SCENE]) {
  const page = await open({ width: 420, height: 4200 }, "window=overlay");
  await scene(page, sc);
  const one = await turn(page, "Analyze Nvidia", ".viz--stock:not(.viz--stocks)");
  await scene(page, sc);
  checks[`narrowWidth-${sc}`] = Math.round((await one.boundingBox()).width);
  checks[`narrowOverflow-${sc}`] = await one.evaluate((el) => el.scrollWidth - el.clientWidth);
  await unclip(one);
  await shot(one, `stock-narrow-${sc}.png`);
  const cmp = await turn(page, "Compare Nvidia and AMD", ".viz--stocks");
  await scene(page, sc);
  await unclip(cmp);
  await shot(cmp, `stocks-narrow-${sc}.png`);
  await page.close();
}

await browser.close();
console.log(JSON.stringify({ checks, errors, shots }, null, 1));
if (errors.length) process.exit(1);
