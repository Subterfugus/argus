#!/usr/bin/env node
/**
 * Screenshots of the Guide page (the list, a chapter, search, a link to another chapter, a link into Settings, F1, the
 * palette) and of Settings → Argus's Chrome → Research (the switch, the never-open list: remove, add, back to
 * Argus's list). Prereqs (spare ports; never 7717/7718):
 *   npx vite --port 1751 --strictPort --host 127.0.0.1
 *   node dev/mock-core.mjs --port 7996
 * Then: node dev/guide-shots.mjs     Env: APP (default http://127.0.0.1:1751), PORT (7996), CHROME, OUT (dev/shots/guide)
 */
import { chromium } from "playwright-core";
import { existsSync, mkdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const OUT = process.env.OUT ?? path.join(here, "shots", "guide");
mkdirSync(OUT, { recursive: true });
const CHROME =
  process.env.CHROME ??
  [`${process.env.USERPROFILE}/.t3/tools/chrome-headless-shell/win64/157.0.8103.78/chrome-headless-shell.exe`, "C:/Program Files/Google/Chrome/Application/chrome.exe"].find((p) => existsSync(p));
const APP = process.env.APP ?? "http://127.0.0.1:1751";
const PORT = process.env.PORT ?? "7996";
if (PORT === "7717" || PORT === "7718") throw new Error("never the live Argus's ports");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const fail = (m) => {
  throw new Error(m);
};

const browser = await chromium.launch({ executablePath: CHROME });
const errors = [];
const sizes = [
  { name: "wide", width: 1240, height: 820 },
  { name: "narrow", width: 900, height: 700 },
];

for (const size of sizes) {
  const page = await browser.newPage({ viewport: { width: size.width, height: size.height } });
  page.on("pageerror", (e) => errors.push(String(e)));
  page.on("console", (m) => m.type() === "error" && errors.push(m.text()));
  const shot = (name) => page.screenshot({ path: path.join(OUT, `${name}-${size.name}.png`) });

  // F1 from Home opens the guide at its first chapter.
  await page.goto(`${APP}/?port=${PORT}`);
  await page.waitForSelector("[placeholder='Ask anything']", { timeout: 20_000 });
  await sleep(600);
  await page.keyboard.press("F1");
  await page.waitForSelector(".guide__title", { timeout: 10_000 });
  if ((await page.locator(".guide__title").innerText()) !== "Welcome") fail("F1 should open the guide at Welcome");
  const chapters = await page.locator(".guide .settings__nav-item").count();
  if (chapters < 20) fail(`only ${chapters} chapters listed`);
  await sleep(300);
  await shot("welcome");

  // No sideways scroll, and the reading column stays a readable width.
  const over = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  if (over > 1) fail(`the page scrolls sideways by ${over}px`);
  const col = await page.locator(".guide__text").evaluate((el) => el.getBoundingClientRect().width);
  if (col > 760) fail(`the reading column is ${Math.round(col)}px wide`);

  // A link to another chapter.
  await page.locator(".guide__text a", { hasText: "Phone calls" }).first().click();
  await page.waitForFunction(() => document.querySelector(".guide__title")?.textContent === "Phone calls");
  await sleep(200);
  await shot("calls");
  await page.locator(".settings__body").evaluate((el) => el.scrollTo({ top: el.scrollHeight }));
  await sleep(200);
  await shot("calls-end");
  // Next / Previous at the foot.
  const next = await page.locator(".guide__turn-next").innerText();
  if (!/Next/.test(next)) fail("no Next at the foot of a chapter");
  await page.locator(".guide__turn-next").click();
  await page.waitForFunction(() => document.querySelector(".guide__title")?.textContent === "Money");
  if ((await page.locator(".settings__body").evaluate((el) => el.scrollTop)) > 4) fail("a new chapter should open at its top");

  // Search: inside the chapters, with the headings where the words are; Enter opens the first.
  await page.keyboard.press("Control+f");
  await page.keyboard.type("never open");
  await page.waitForSelector(".guide__hit");
  await sleep(150);
  await shot("search");
  if (!(await page.locator(".guide__hits .settings__nav-item").first().innerText()).includes("Research")) fail("“never open” should find Research first");
  await page.locator(".guide__hit", { hasText: "The never-open list" }).click();
  await page.waitForFunction(() => document.querySelector(".guide__title")?.textContent === "Research");
  await sleep(250);
  const headingTop = await page.locator("#the-never-open-list").evaluate((el) => el.getBoundingClientRect().top);
  if (headingTop < 0 || headingTop > size.height - 80) fail(`the heading asked for isn't in view (top ${Math.round(headingTop)})`);
  await shot("research-heading");
  await page.locator(".settings__search input").fill("zzqx");
  await page.waitForSelector(".guide__none");
  await shot("search-none");
  await page.locator(".settings__search-clear").click();

  // A link into Settings opens that page, at the setting it names.
  await page.locator(".guide__to-settings", { hasText: "Settings → Argus's Chrome" }).first().click();
  await page.waitForSelector(".row__label:text-is('Let research use this browser')", { timeout: 10_000 });
  await sleep(500);
  await shot("settings-research");

  // ── Settings → Argus's Chrome → Research ──
  const row = (label) => page.locator(".row", { has: page.locator(`.row__label:text-is("${label}")`) });
  // A mock left with a list of the owner's own by an earlier run: back to Argus's list first.
  if (/your own list|No sites/.test(await row("Never open for research").locator(".row__hint").innerText())) {
    await row("Never open for research").getByRole("button", { name: "Edit" }).click();
    await page.locator(".sitelist__add").getByRole("button", { name: /Use .*'s list/ }).click();
    await page.waitForFunction(() => /webmail and account pages/.test(document.body.innerText));
    await row("Never open for research").getByRole("button", { name: "Done" }).click();
  }
  if (!/15 sites: webmail and account pages/.test(await row("Never open for research").locator(".row__hint").innerText())) fail("the never-open hint for Argus's own list");
  await row("Never open for research").getByRole("button", { name: "Edit" }).click();
  await page.waitForSelector(".sitelist__item");
  await sleep(150);
  await page.locator(".sitelist").scrollIntoViewIfNeeded();
  await shot("never-list");
  // Add a site (typed as a whole address), then it's the owner's own list.
  await page.locator(".sitelist__add input").fill("https://www.Bank.example.com/login");
  await page.locator(".sitelist__add").getByRole("button", { name: "Add" }).click();
  await page.waitForSelector(".sitelist__item:has-text('bank.example.com')");
  if (!/16 sites, your own list/.test(await row("Never open for research").locator(".row__hint").innerText())) fail("the hint after adding a site");
  await page.locator(".sitelist__item", { hasText: "icloud.com" }).getByRole("button").click();
  await page.waitForFunction(() => ![...document.querySelectorAll(".sitelist__item")].some((el) => el.textContent.includes("icloud.com")));
  await page.locator(".sitelist__add input").fill("not a site");
  await sleep(100);
  if (!(await page.locator(".sitelist__add").getByRole("button", { name: "Add" }).isDisabled())) fail("Add should be off for something that isn't a site");
  await shot("never-list-own");
  // It survives a reload, and "Use Argus's list" brings the built-in one back.
  await page.goto(`${APP}/?port=${PORT}&view=settings&section=chrome`);
  await page.waitForSelector(".row__label:text-is('Never open for research')", { timeout: 20_000 });
  await sleep(500);
  if (!/15 sites, your own list/.test(await row("Never open for research").locator(".row__hint").innerText())) fail("the list after a reload");
  await row("Never open for research").getByRole("button", { name: "Edit" }).click();
  await page.locator(".sitelist__add").getByRole("button", { name: /Use .*'s list/ }).click();
  await page.waitForFunction(() => /webmail and account pages/.test(document.body.innerText));
  // The switch.
  await row("Let research use this browser").getByRole("switch").click();
  await page.waitForFunction(() => /Off\. Research reads only what a plain download gets\./.test(document.body.innerText));
  await shot("research-off");
  await row("Let research use this browser").getByRole("switch").click();
  await page.waitForFunction(() => /On\. Research reads here when a page needs it\./.test(document.body.innerText));

  // The palette finds the guide and its chapters.
  await page.keyboard.press("Control+k");
  await page.keyboard.type("guide");
  await sleep(350);
  await shot("palette");
  await page.keyboard.press("Escape");
  await page.keyboard.press("Control+k");
  await page.keyboard.type("sign-ins with proton");
  await sleep(350);
  await page.keyboard.press("Enter");
  await page.waitForFunction(() => document.querySelector(".guide__title")?.textContent === "Sign-ins with Proton Pass", null, { timeout: 5000 });

  // Every chapter renders (a long one each for the eye).
  for (const id of ["approvals", "keys", "whats-new"]) {
    await page.goto(`${APP}/?port=${PORT}&view=guide`);
    await page.waitForSelector(".guide__title");
    await page.evaluate((c) => sessionStorage.setItem("jarvis.guide.chapter", c), id);
    await page.reload();
    await page.waitForSelector(".guide__title");
    await sleep(400);
    await page.screenshot({ path: path.join(OUT, `chapter-${id}-${size.name}.png`), fullPage: false });
  }
  await page.close();
}

await browser.close();
if (errors.length) {
  console.error("page errors:\n" + [...new Set(errors)].join("\n"));
  process.exit(1);
}
console.log(`guide shots OK → ${OUT}`);
