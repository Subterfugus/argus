/**
 * Integration checks for the desktop shell, with the seeded mock core only.
 * Run vite preview on 1692, mock-core.mjs --port 7963, then CHROME=... node dev/sections-check.mjs.
 * Set LOOK=eclipse to run the same checks with the optional look and its low-power scene: there the pages are the words
 * along the top (TopBar.tsx) instead of the Sections menu and the rail.
 */
import assert from "node:assert/strict";
import { chromium } from "playwright-core";

const app = process.env.APP ?? "http://127.0.0.1:1692";
const port = process.env.PORT ?? "7963";
assert.equal(new URL(app).hostname, "127.0.0.1");
assert(!["7717", "7718"].includes(port));
const browser = await chromium.launch({ executablePath: process.env.CHROME });
try {
  const page = await browser.newPage({ viewport: { width: 960, height: 640 }, reducedMotion: "reduce" });
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  page.setDefaultTimeout(10_000);
  const button = (name) => page.getByRole("button", { name, exact: true });
  const item = (name) => page.getByRole("menuitem", { name, exact: true });
  const choose = async (name) => {
    await button("Sections").click();
    await item(name).click();
  };
  const checkPage = async (name) => {
    const main = page.getByRole("main", { name, exact: true });
    await main.waitFor();
    await page.locator(".sections__menu").waitFor({ state: "hidden" });
    assert(await main.evaluate((el) => el.scrollWidth <= el.clientWidth + 1), name + " overflows");
  };

  // Move the waiting thread into Running on refresh without modifying the shared fixture.
  let changeStatus = false;
  await page.routeWebSocket(`ws://127.0.0.1:${port}/ws`, (socket) => {
    const core = socket.connectToServer();
    core.onMessage((message) => {
      const data = JSON.parse(message.toString());
      if (changeStatus && data.t === "rpc.result" && Array.isArray(data.result)) {
        const thread = data.result.find((row) => row.id === "t3" && row.status === "waiting");
        if (thread) {
          thread.status = "running";
          socket.send(JSON.stringify(data));
          return;
        }
      }
      socket.send(message);
    });
  });
  const eclipse = process.env.LOOK === "eclipse";
  await page.goto(app + "/?port=" + port + (eclipse ? "&look=eclipse&ecl=flat" : ""));
  if (eclipse) await page.locator(".ecl-flat").waitFor();
  const bar = page.locator(".topbar");
  if (eclipse) {
    // The rail kept for Classic stays away; the words fit, and every one can be clicked, at any width.
    await page.evaluate(() => localStorage.setItem("jarvis.navigation.pinned", "1"));
    await page.reload();
    await bar.waitFor();
    assert.deepEqual(await bar.locator(".topbar__pages button").allTextContents(), ["Home", "Conversations", "Browser", "Activity", "Calendar", "Memory", "Coding", "Devices", "Money", "Settings"]);
    assert.equal(await button("Sections").count() + (await page.locator(".dash-brand").count()), 0);
    for (const width of [1920, 1440, 1280, 1180, 1040, 960]) {
      await page.setViewportSize({ width, height: 640 });
      await page.waitForTimeout(100); // widths in vw follow a frame later
      const wrong = await page.evaluate(() => {
        const all = [...document.querySelectorAll(".topbar button, .wc")].map((el) => ({ el, box: el.getBoundingClientRect() }));
        const last = (i) => (i ? all[i - 1].box.right : 0);
        const hit = ({ left, top, width, height }) => document.elementFromPoint(left + width / 2, top + height / 2);
        return all.filter(({ el, box }, i) => box.left < last(i) - 0.5 || box.height > 48 || !el.contains(hit(box))).map(({ el }) => el.ariaLabel || el.textContent);
      });
      assert.deepEqual(wrong, [], "the bar at " + width);
      assert(await page.evaluate(() => document.elementFromPoint(4, 28).hasAttribute("data-tauri-drag-region")), "nothing to drag the window by");
    }
    await bar.getByRole("button", { name: "Conversations", exact: true }).click();
  } else {
    const prompt = page.locator(".home__command textarea");
    await prompt.fill("draft");
    await button("Sections").click();
    await page.keyboard.press("ArrowDown");
    assert(await item("Conversations").evaluate((el) => el === document.activeElement));
    await page.keyboard.press("Escape");
    assert.equal(await prompt.inputValue(), "draft");
    assert(await button("Sections").evaluate((el) => el === document.activeElement));
    await prompt.fill("");
    await choose("Conversations");
  }

  await checkPage("Conversations");
  assert.equal(await page.locator(".rail").count(), 0);
  await page.locator(".conv__main").first().click();
  await button("Hide chats").click();
  assert(await page.locator(".chat--focused .thread").evaluate((el) => el.clientWidth > el.parentElement.clientWidth / 2), "Focus mode should fill the conversation pane");
  if (!eclipse) {
    await choose("Pin navigation rail");
    await page.locator(".rail").waitFor();
  }
  await page.reload();
  await page.locator(".home").waitFor();
  assert.equal(await page.locator(".rail").count(), 0);
  await page.keyboard.press("Control+2");
  await checkPage("Conversations");
  await button("Show chats").click();
  await page.locator(".chat__list input:focus").waitFor();
  const rail = eclipse ? bar : page.getByRole("navigation", { name: "Sections", exact: true });
  if (eclipse) assert.equal(await page.locator(".rail").count(), 0);
  else assert.equal(await rail.locator("button").count(), 11);
  for (const name of ["Browser", "Activity", "Calendar", "Memory", "Coding", "Devices", "Money", "Settings", "Guide"]) {
    await rail.getByRole("button", { name, exact: true }).click();
    await checkPage(name);
    assert.equal(await rail.locator('[aria-current="page"]').evaluate((el) => el.ariaLabel || el.textContent), name);
    if (name === "Activity") {
      await button("More sections").click();
      await item("Watchers").click();
      await page.locator("#act-watching").waitFor();
      await button("Reminders").click();
      await button("New reminder").click();
      await page.locator(".reminder-form").waitFor();
      await page.keyboard.press("Escape");
      await page.locator(".reminder-form").waitFor({ state: "hidden" });
    } else if (name === "Memory") {
      await page.locator(".proj__head").first().click();
      await page.locator(".proj__body").waitFor();
      await page.getByLabel("Filter by kind").selectOption("fact");
      assert.equal(await page.locator(".proj__head").count(), 0);
      await button("Remember").click();
      await page.getByLabel("New memory").fill("a draft");
      await page.keyboard.press("Escape");
      await page.getByLabel("New memory").waitFor({ state: "hidden" });
    } else if (name === "Coding") {
      await page.locator(".t3-row__main").first().click();
      await button("Summarise").waitFor();
      await button("Reply").first().click();
      await page.locator(".t3-reply input").fill("a draft");
      changeStatus = true;
      await button("More coding actions").click();
      await item("Refresh").click();
      await page.locator(".t3-status--warm").waitFor({ state: "hidden" });
      assert.equal(await page.locator(".t3-reply input").inputValue(), "a draft");
      await button("Cancel reply").click();
      await page.getByLabel("Filter by project").selectOption({ label: "website" });
      assert.deepEqual(await page.locator(".t3-row__project").allTextContents(), ["website", "website"]);
    } else if (name === "Devices") {
      await page.locator(".device-resources button").click();
      await page.locator(".host-stats").waitFor();
      await page.locator(".device-list .device").first().click();
      await button("Revoke").click();
      await button("Keep").click();
    } else if (name === "Money") {
      await page.locator(".money__tools").waitFor();
      await button("Money options").click();
      await item("Show source and account").click();
      await page.locator(".money__account").first().waitFor();
    } else if (name === "Settings") {
      await page.locator(".settings__search input").fill("sensitivity");
      await page.locator(".settings__nav-item--hit").first().click();
      await page.locator("details[open] .row__label").filter({ hasText: "Wake word sensitivity" }).waitFor();
      assert.equal(await page.locator('.reading__toggle[aria-expanded="true"]').count(), 1);
    } else if (name === "Guide") {
      await page.locator(".guide__title").waitFor();
      await page.keyboard.press("Control+f");
      await page.locator(".settings__search input:focus").waitFor();
    }
    console.log(name, "passed");
  }
  if (!eclipse) {
    await choose("Unpin navigation rail");
    await page.locator(".rail").waitFor({ state: "hidden" });
  }
  await button("Search and commands").click();
  await page.locator(".palette").waitFor();
  await page.keyboard.press("Escape");
  await (eclipse ? button("Keyboard shortcuts").click() : choose("Keyboard shortcuts"));
  await page.locator(".keys").waitFor();
  await page.keyboard.press("Escape");
  await page.keyboard.press("Control+1");
  await checkPage("Home");
  assert.deepEqual(errors, []);
  console.log("Navigation and shortcuts passed");
} finally {
  await browser.close();
}
