#!/usr/bin/env node
/**
 * Settings → Passwords (saved logins, Proton Pass) and the sign-in card, against the mock core (no real Proton Pass, no real vault).
 * Prereqs (spare ports; never 7717/7718):
 *   npx vite --port 1731 --strictPort --host 127.0.0.1
 *   node dev/mock-core.mjs --port 7981
 * Then: node dev/vault-shots.mjs     Env: APP (default http://127.0.0.1:1731), PORT (7981), CHROME, OUT (dev/shots/vault)
 * Checks: adding, changing and removing a saved login, its bad address said in the form, each Proton Pass state's word and button, adding and removing an always-OK site, Lock now, the console note, the card's
 * text with no "Don't ask again", and no page scrolling sideways.
 */
import { chromium } from "playwright-core";
import { existsSync, mkdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const OUT = process.env.OUT ?? path.join(here, "shots", "vault");
mkdirSync(OUT, { recursive: true });
const CHROME =
  process.env.CHROME ??
  [`${process.env.USERPROFILE}/.t3/tools/chrome-headless-shell/win64/157.0.8103.78/chrome-headless-shell.exe`, "C:/Program Files/Google/Chrome/Application/chrome.exe"].find((p) => existsSync(p));
const APP = process.env.APP ?? "http://127.0.0.1:1731";
const PORT = process.env.PORT ?? "7981";
if (PORT === "7717" || PORT === "7718") throw new Error("never the live Argus's ports");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const mock = (q) => fetch(`http://127.0.0.1:${PORT}/mock/vault?${q}`).then((r) => r.json());
const fail = (m) => {
  throw new Error(m);
};

const browser = await chromium.launch({ executablePath: CHROME });
const errors = [];
const watch = (page) => {
  page.on("pageerror", (e) => errors.push(String(e)));
  page.on("console", (m) => m.type() === "error" && errors.push(m.text()));
};
const sizes = [
  { name: "wide", width: 1240, height: 820 },
  { name: "narrow", width: 900, height: 700 },
];
const row = (page, label) => page.locator(".row", { has: page.locator(`.row__label:text-is("${label}")`) });
async function open(page) {
  await page.goto(`${APP}/?port=${PORT}&view=settings&section=passwords`);
  await page.waitForSelector(".row__label:text-is('Proton Pass')", { timeout: 20_000 });
  await sleep(600);
}
async function noSideScroll(page, what) {
  if (await page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth)) fail(`${what}: the page scrolls sideways`);
}

for (const size of sizes) {
  const page = await browser.newPage({ viewport: { width: size.width, height: size.height } });
  watch(page);

  // Ready, with sites and history.
  await mock("state=ready");
  await open(page);
  const hint = await row(page, "Proton Pass").locator(".row__hint").innerText();
  if (!/^Ready\./.test(hint) || !/sam@example\.com/.test(hint)) fail(`ready hint: ${hint}`);
  if (!(await row(page, "Proton Pass").getByRole("button", { name: "Lock now" }).count())) fail("no Lock now when ready");
  if (!(await page.locator(".feed__name", { hasText: "github.com" }).count())) fail("always-OK list missing github.com");
  if (!(await page.locator("text=You said no").count())) fail("recent sign-ins missing a declined one");
  await page.screenshot({ path: path.join(OUT, `passwords-ready-${size.name}.png`), fullPage: true });
  await noSideScroll(page, `ready ${size.name}`);
  await page.locator(".group__title:text-is('Recent sign-ins')").evaluate((el) => el.scrollIntoView({ block: "start" }));
  await sleep(300);
  await page.screenshot({ path: path.join(OUT, `passwords-recent-${size.name}.png`) });

  // The saved logins, with nothing said about a password.
  const own = page.locator(".group", { has: page.locator(".group__title:text-is('Saved logins')") });
  if ((await own.locator(".feed").count()) !== 2) fail("saved logins aren't listed");
  if (size.name === "wide") {
    await own.getByRole("button", { name: "Add", exact: true }).click();
    const form = page.locator(".vault-form");
    if (!(await form.getByRole("button", { name: "Save" }).isDisabled())) fail("Save is on with an empty form");
    await form.getByLabel("Website").fill("nonsense");
    await form.getByLabel("Username or email").fill("sam@example.com");
    await form.getByLabel("Password").fill("made-up-1");
    await form.getByRole("button", { name: "Save" }).click();
    await form.locator("[role=alert]", { hasText: "isn't a website address" }).waitFor({ timeout: 5000 });
    await page.screenshot({ path: path.join(OUT, "login-add.png") });
    await form.getByLabel("Website").fill("safeway.com");
    await form.getByRole("button", { name: "Save" }).click();
    await form.waitFor({ state: "detached", timeout: 5000 });
    await own.locator(".feed", { hasText: "safeway.com" }).getByRole("button").click();
    if ((await form.getByLabel("Password").inputValue()) !== "") fail("the form shows a saved password");
    await page.screenshot({ path: path.join(OUT, "login-edit.png") });
    await form.getByRole("button", { name: "Remove" }).click();
    await form.getByRole("button", { name: "Confirm removal" }).click();
    await own.locator(".feed", { hasText: "safeway.com" }).waitFor({ state: "detached", timeout: 5000 });
    await mock("state=not-installed&own=0&recent=0");
    await open(page);
    await page.locator("text=Nothing saved yet.").waitFor({ timeout: 5000 });
    await page.screenshot({ path: path.join(OUT, "passwords-new.png"), fullPage: true });
    await mock("state=ready");
    await open(page);
  }

  if (size.name === "wide") {
    // The safety text, folded behind More.
    await page.locator(".group").first().getByRole("button", { name: "More" }).click();
    await page.waitForSelector("text=never github.com.evil.io", { timeout: 3000 });
    await sleep(200);
    await page.screenshot({ path: path.join(OUT, "passwords-more.png"), fullPage: true });

    // Add a site from the vault, then remove it.
    const sel = page.locator("#vault-add");
    const opts = await sel.locator("option").allInnerTexts();
    const safeway = opts.find((o) => o.startsWith("safeway.com"));
    if (!safeway) fail(`no safeway.com to add: ${opts.join(" | ")}`);
    await sel.selectOption({ label: safeway });
    await row(page, "Add a site").getByRole("button", { name: "Add" }).click();
    await page.getByRole("button", { name: "Remove safeway.com" }).waitFor({ timeout: 5000 });
    await page.getByRole("button", { name: "Remove safeway.com" }).click();
    await page.getByRole("button", { name: "Remove safeway.com" }).waitFor({ state: "detached", timeout: 5000 });

    // Lock now: signed out (no lock code), and the button becomes Sign in.
    await row(page, "Proton Pass").getByRole("button", { name: "Lock now" }).click();
    await page.waitForSelector(".row__hint >> text=Signed out.", { timeout: 5000 });
    if (!(await row(page, "Proton Pass").getByRole("button", { name: "Sign in" }).count())) fail("no Sign in after locking");
  }

  // Each other state: its word and its button.
  for (const [state, word, button] of [
    ["not-installed", "Not installed.", "Install"],
    ["signed-out", "Signed out.", "Sign in"],
    ["locked", "Locked.", "Unlock"],
    ["keyring", "Needs signing in again.", "Sign in"],
    ["vault-missing", "No vault.", "Check again"],
  ]) {
    await mock(`state=${state}&recent=${state === "not-installed" ? 0 : 1}`);
    await open(page);
    const h = await row(page, "Proton Pass").locator(".row__hint").innerText();
    if (!h.startsWith(word)) fail(`${state}: ${h}`);
    if (!(await row(page, "Proton Pass").getByRole("button", { name: button }).count())) fail(`${state}: no ${button} button`);
    if (state === "not-installed" || size.name === "wide") await page.screenshot({ path: path.join(OUT, `passwords-${state}-${size.name}.png`), fullPage: true });
    await noSideScroll(page, `${state} ${size.name}`);
  }

  // Sign in opens a console on this PC: the row says so until it closes.
  if (size.name === "wide") {
    await mock("state=signed-out");
    await open(page);
    await row(page, "Proton Pass").getByRole("button", { name: "Sign in" }).click();
    await page.waitForSelector("text=Finish it there", { timeout: 8000 });
    await page.screenshot({ path: path.join(OUT, "passwords-console.png"), fullPage: true });
    await page.waitForSelector(".row__hint >> text=Ready.", { timeout: 15_000 });
  }
  await page.close();
}

// The sign-in card in the chat: the title, the four lines, and no "Don't ask again".
{
  await mock("state=ready");
  const page = await browser.newPage({ viewport: { width: 1240, height: 820 } });
  watch(page);
  await page.goto(`${APP}/?port=${PORT}&view=chat`);
  await page.waitForSelector("textarea", { timeout: 20_000 });
  await sleep(600);
  await page.fill("textarea", "Sign in to GitHub with my work account");
  await page.keyboard.press("Enter");
  await page.waitForSelector("text=Sign in to github.com as s…@… with Proton Pass?", { timeout: 10_000 });
  await sleep(400);
  for (const t of ["Login: GitHub (work)", "only on github.com over https", "always-OK list in Settings → Passwords"]) if (!(await page.locator(`text=${t}`).count())) fail(`card line missing: ${t}`);
  if (await page.locator("text=Don't ask again").count()) fail("a sign-in card offers “Don't ask again”");
  await page.screenshot({ path: path.join(OUT, "chat-card.png") });
  await page.getByRole("button", { name: "Approve" }).click();
  await page.waitForSelector("text=signed in to GitHub", { timeout: 10_000 });
  await sleep(600);
  await page.screenshot({ path: path.join(OUT, "chat-done.png") });
  await page.close();
}

await browser.close();
if (errors.length) {
  console.error(errors.join("\n"));
  process.exit(1);
}
console.log(`ok: screenshots in ${OUT}`);
