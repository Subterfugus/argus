/**
 * Keeping the Google Voice window able to ring (calls/gvweb/minder.ts): when a page that hangs or reads as nothing
 * gets help, in what order, how often, and when an idle page is refreshed. A fake clock; no browser.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { ACT_GAP_MS, BAD_ACT_MS, LOOK_TIMEOUT_MS, PageMinder, QUIET_AFTER_RING_MS, REFRESH_MS, RETRY_GAP_MS, withTimeout } from "../src/calls/gvweb/minder.ts";
import { callLogText } from "../src/calls/manager.ts";

function clock() {
  let t = 1_000_000;
  return { now: () => t, tick: (ms: number) => (t += ms) };
}

test("a page that reads fine needs nothing, and a ring is just a ring", () => {
  const c = clock();
  const m = new PageMinder(c.now);
  for (let i = 0; i < 100; i++) {
    c.tick(2000);
    assert.equal(m.saw(i % 10 ? "ok" : "ringing"), null);
  }
  assert.equal(m.badFor(), 0);
});

test("a blank page gets a moment (it may be loading), then reload, reconnect, a fresh tab, then those two in turn", () => {
  const c = clock();
  const m = new PageMinder(c.now);
  const helps: string[] = [];
  for (let s = 0; s < 600; s += 2) {
    c.tick(2000);
    const h = m.saw("blank");
    if (h) helps.push(`${s + 2}:${h}`);
  }
  const at = helps.map((h) => Number(h.split(":")[0]));
  assert.ok(at[0]! >= BAD_ACT_MS / 1000, `the first help waits ${BAD_ACT_MS} ms: ${helps}`);
  assert.deepEqual(helps.slice(0, 3).map((h) => h.split(":")[1]), ["reload", "reconnect", "replace"]);
  assert.ok(at[1]! - at[0]! >= ACT_GAP_MS / 1000 && at[2]! - at[1]! >= ACT_GAP_MS / 1000, `steps are ${ACT_GAP_MS} ms apart: ${helps}`);
  for (let i = 3; i < helps.length; i++) assert.ok(at[i]! - at[i - 1]! >= RETRY_GAP_MS / 1000, `then every ${RETRY_GAP_MS} ms: ${helps}`);
  assert.deepEqual(helps.slice(3, 5).map((h) => h.split(":")[1]), ["reconnect", "replace"]);
  assert.ok(m.badFor() >= 590_000);
});

test("a read that hung gets help at once (it already took its timeout), and a good read starts over", () => {
  const c = clock();
  const m = new PageMinder(c.now);
  c.tick(LOOK_TIMEOUT_MS);
  assert.equal(m.saw("stalled"), "reload");
  c.tick(LOOK_TIMEOUT_MS);
  assert.equal(m.saw("stalled"), "reconnect");
  c.tick(2000);
  assert.equal(m.saw("ok"), null);
  assert.equal(m.badFor(), 0);
  c.tick(LOOK_TIMEOUT_MS);
  assert.equal(m.saw("stalled"), "reload", "after a good read the steps start from the gentlest again");
});

test("nothing to judge (on a call, window closed, signed out) neither helps nor clears", () => {
  const c = clock();
  const m = new PageMinder(c.now);
  c.tick(2000);
  m.saw("blank");
  c.tick(60_000);
  assert.equal(m.saw("skip"), null);
  assert.ok(m.badFor() >= 60_000);
});

test("an idle page is refreshed every few hours, never soon after a ring or while it's bad, and the counts restart", () => {
  const c = clock();
  const m = new PageMinder(c.now);
  c.tick(REFRESH_MS - 60_000);
  m.saw("ok");
  assert.equal(m.refreshDue(), false);
  c.tick(30_000);
  m.saw("ringing");
  c.tick(60_000);
  m.saw("ok");
  assert.equal(m.refreshDue(), false, "a ring a minute ago");
  c.tick(QUIET_AFTER_RING_MS);
  assert.equal(m.refreshDue(), true);
  m.saw("blank");
  assert.equal(m.refreshDue(), false, "a bad page gets help instead");
  m.saw("ok");
  const counts = m.loaded();
  assert.equal(counts.looks, 5);
  assert.equal(counts.blank, 1);
  assert.equal(m.refreshDue(), false);
  assert.equal(m.loaded().looks, 0);
});

test("help that reloads counts as a load (no refresh right after it)", () => {
  const c = clock();
  const m = new PageMinder(c.now);
  c.tick(REFRESH_MS);
  c.tick(LOOK_TIMEOUT_MS);
  assert.equal(m.saw("stalled"), "reload");
  m.saw("ok");
  c.tick(QUIET_AFTER_RING_MS);
  assert.equal(m.refreshDue(), false);
});

test("withTimeout gives up on a promise that never settles", async () => {
  await assert.rejects(withTimeout(new Promise(() => {}), 20), /longer than/);
  assert.equal(await withTimeout(Promise.resolve(7), 1000), 7);
});

test("a call's outcome in the log keeps no digits", () => {
  assert.equal(callLogText("Couldn't call (415) 555-2100:\nyour default speaker\tis CABLE Input."), "Couldn't call (###) ###-####: your default speaker is CABLE Input.");
  assert.ok(callLogText("x".repeat(1000)).length <= 300);
  // An error that quotes the page can name a contact: what's in quotes stays out of the log.
  assert.equal(
    callLogText(`The call couldn't be placed: Google Voice asked to call a different number ("Call Mom?"), so Argus didn't place the call.`),
    `The call couldn't be placed: Google Voice asked to call a different number ("…"), so Argus didn't place the call.`,
  );
  assert.equal(callLogText("offered “Call Sam Lee (415) 555-2100”"), 'offered "…"');
});
