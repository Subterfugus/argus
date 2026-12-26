/**
 * Eclipse themes against the seeded mock core. Same servers as dev/sections-check.mjs.
 * CHROME=... node dev/looks-check.mjs
 * The simple scene makes these checks independent of graphics hardware. See eclipse-shots.mjs for 3D.
 */
import assert from "node:assert/strict";
import { chromium } from "playwright-core";

const app = process.env.APP ?? "http://127.0.0.1:1692";
const port = process.env.PORT ?? "7963";
assert.equal(new URL(app).hostname, "127.0.0.1");
assert.equal((await (await fetch("http://127.0.0.1:" + port + "/health")).json()).version, "0.0.0-mock");
const browser = await chromium.launch({ executablePath: process.env.CHROME });
try {
  const page = await browser.newPage({ viewport: { width: 960, height: 640 }, reducedMotion: "reduce" });
  page.setDefaultTimeout(12_000);
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  const url = app + "/?port=" + port + "&ecl=flat";
  // Old preferences, preview links and invitations must never bring the previous shell back.
  await page.addInitScript(() => {
    localStorage.setItem("jarvis.look", "classic");
    localStorage.setItem("jarvis.navigation.pinned", "1");
  });
  await page.goto(url + "&view=settings&section=appearance&look=classic&invite=look");
  const disc = page.locator(".ecl-flat");
  const theme = (name) => page.getByRole("radio", { name, exact: true });
  const ring = () => disc.evaluate((e) => getComputedStyle(e).boxShadow);
  const glow = async (rgb) => {
    await page.waitForFunction((rgb) => {
      const disc = document.querySelector(".ecl-flat");
      return disc && getComputedStyle(disc, "::before").backgroundImage.includes(rgb);
    }, rgb);
  };
  const command = async (name) => {
    await page.keyboard.press("Control+k");
    await page.getByLabel("Search commands").fill(name + " theme");
    await page.getByText(name + " theme", { exact: true }).click();
  };
  await disc.waitFor();
  assert.equal(await page.locator("html").getAttribute("data-look"), "eclipse");
  assert.equal(await page.locator(".rail, .look-cards, .look-invite, .orb-swatches").count(), 0);
  const original = "Original Eclipse";
  const colours = [
    ["Sakura Night", "255, 146, 189"], ["Aurora", "124, 242, 200"], ["Frost", "227, 232, 239"],
    ["Embers", "255, 164, 99"], ["Deep Space", "180, 157, 255"], ["Crimson", "255, 107, 107"], ["Void", "143, 211, 255"],
  ];
  // The scene can be ready before the Settings page finishes loading.
  await theme(original).waitFor();
  assert.equal(await page.getByRole("radio").count(), colours.length + 1);
  assert(await theme(original).isChecked());
  await glow("214, 214, 255");
  const originalRing = await ring();
  for (const [name, rgb] of colours) {
    await theme(name).click();
    await glow(rgb);
    assert(await theme(name).isChecked());
    assert.notEqual(await ring(), originalRing);
  }
  await page.reload();
  await glow("143, 211, 255");
  assert(await theme("Void").isChecked());
  await theme(original).click();
  await glow("214, 214, 255");
  assert.equal(await ring(), originalRing);
  await page.keyboard.press("Control+1");
  await page.locator(".home__core").waitFor();
  await page.keyboard.press("Control+k");
  await page.getByLabel("Search commands").fill("Classic");
  assert.equal(await page.getByText("Classic look", { exact: true }).count(), 0);
  await page.keyboard.press("Escape");
  await command("Aurora");
  await glow("124, 242, 200");
  await command(original);
  await glow("214, 214, 255");
  await page.reload();
  await theme(original).waitFor();
  await glow("214, 214, 255");
  assert(await theme(original).isChecked());
  assert.deepEqual(errors, []);
  console.log("Eclipse only, original lighting, seven colours, persistence and commands passed");
} finally {
  await browser.close();
}
