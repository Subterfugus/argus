/**
 * Look selection against the seeded mock core. Use the same servers as dev/sections-check.mjs.
 * CHROME=... node dev/looks-check.mjs
 * The simple scene makes the UI checks independent of graphics hardware. Use eclipse-shots.mjs for the 3D scene.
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
  const button = (name) => page.getByRole("button", { name, exact: true });
  const card = page.locator(".look-invite");
  const radio = (name) => page.getByRole("radio", { name: new RegExp("^" + name) });
  const classic = async () => {
    await page.locator(".ecl").waitFor({ state: "detached" });
    assert.equal(await page.locator("html").getAttribute("data-look"), null);
  };
  const eclipse = async () => {
    await page.locator(".ecl-flat").waitFor();
    assert.equal(await page.locator("html").getAttribute("data-look"), "eclipse");
  };
  const command = async (name) => {
    await page.keyboard.press("Control+k");
    await page.getByLabel("Search commands").fill(name + " look");
    await page.getByText(name + " look", { exact: true }).click();
  };

  await page.goto(url + "&view=settings&section=appearance");
  await radio("Classic").waitFor();
  await classic();
  assert(await radio("Classic").isChecked());
  assert.equal(await page.evaluate(() => localStorage.getItem("jarvis.look")), null);
  const scene = await page.locator("html").getAttribute("data-scene");
  const requests = await page.evaluate(() => performance.getEntriesByType("resource").map((e) => e.name));
  assert(!requests.some((src) => /\/(Stage|scene)-[^/]+\.js$/.test(src)), "Classic loaded the 3D scene");
  await radio("Classic").press("ArrowRight");
  await eclipse();
  assert(await radio("Eclipse").isChecked());
  assert(await page.locator(".scene-cards").isHidden());
  await page.reload();
  await eclipse();
  await radio("Classic").click();
  await classic();
  await page.locator(".scene-cards").waitFor();
  assert.equal(await page.locator("html").getAttribute("data-scene"), scene);
  await command("Eclipse");
  await eclipse();
  await command("Classic");
  await classic();
  console.log("Appearance, keyboard, persistence and commands passed");

  // Only simulate the invitation's graphics capability probe. No rendering APIs are needed for ecl=flat.
  await page.addInitScript(() => {
    const context = HTMLCanvasElement.prototype.getContext;
    HTMLCanvasElement.prototype.getContext = function (kind, options) {
      if (kind === "webgl2" && options?.failIfMajorPerformanceCaveat) return { getExtension: () => null };
      return context.call(this, kind, options);
    };
  });
  const invite = url + "&invite=look";
  await page.evaluate(() => {
    localStorage.removeItem("jarvis.look");
    localStorage.removeItem("jarvis.look.invited");
  });
  await page.goto(invite);
  await button("Not now").click();
  assert.equal(await page.evaluate(() => localStorage.getItem("jarvis.look")), null);
  await classic();
  assert.equal(await page.evaluate(() => localStorage.getItem("jarvis.look.invited")), "1");
  await page.reload();
  await button("Try it").click();
  await eclipse();
  await button("Switch back").click();
  await classic();
  await page.reload();
  await button("Try it").click();
  await button("Keep it").click();
  await page.goto(url);
  await eclipse();
  await command("Classic");
  await classic();
  await page.goto(invite + "&view=browser");
  await page.locator(".bw__bar").waitFor();
  await page.waitForTimeout(600);
  assert.equal(await card.count(), 0);
  await page.keyboard.press("Control+1");
  await card.waitFor();
  await command("Eclipse");
  await eclipse();
  await command("Classic");
  await classic();
  assert.equal(await card.count(), 0, "an answered invitation returned");
  assert.deepEqual(errors, []);
  console.log("Dismissing, trying, keeping and reversing Eclipse passed");
} finally {
  await browser.close();
}
