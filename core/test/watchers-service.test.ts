import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Db } from "../src/db.ts";
import { createLogger } from "../src/util/log.ts";
import { activeWatchers, FAILING_AFTER, ingestShippingText, MAX_WATCHERS, WatcherService } from "../src/watchers/service.ts";
import { briefingSection } from "../src/watchers/briefing.ts";
import { parseEvery, watcherTools } from "../src/watchers/tools.ts";
import type { FetchedText, WatcherDeps, WatcherNotice } from "../src/watchers/types.ts";
import type { ToolContext, ToolResult } from "../src/tools/types.ts";

const FIX = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "watchers");
const read = (f: string) => fs.readFileSync(path.join(FIX, f), "utf8");
const KETTLE = "https://shop.example.com/p/example-kettle";
/** Mon 23 Nov 2026, 10:00 New York. */
const T0 = Date.parse("2026-11-23T15:00:00Z");
const H = 3600_000;

function harness(over: Partial<WatcherDeps> = {}) {
  const clock = { now: T0 };
  const raised: WatcherNotice[] = [];
  let answer: "delivered" | "held" | "dropped" = "delivered";
  const pages: Record<string, FetchedText | Error> = {};
  const calls: string[] = [];
  const svc = new WatcherService({
    db: new Db(":memory:"),
    log: createLogger("t"),
    clock: () => clock.now,
    fetch: async (url) => {
      calls.push(url);
      const key = Object.keys(pages).find((k) => url.includes(k));
      const p = key ? pages[key] : new Error(`no page for ${url}`);
      if (p instanceof Error) throw p;
      return { ...p, url };
    },
    raise: (n) => {
      raised.push(n);
      return answer;
    },
    ...over,
  });
  const page = (k: string, text: string, status = 200) => (pages[k] = { status, url: k, contentType: "text/html", text });
  return {
    svc,
    clock,
    raised,
    calls,
    page,
    fail: (k: string, e = new Error("connect ECONNREFUSED")) => (pages[k] = e),
    answer: (a: typeof answer) => (answer = a),
  };
}

const kettleAt = (price: string) => read("product-jsonld.html").replace("49.99", price);

test("add validates, checks the first reading, and records a drop once with a stable key", async () => {
  const h = harness();
  assert.throws(() => h.svc.add("price", "not a link"), /link/);
  assert.throws(() => h.svc.add("nope" as never, "x"), /Unknown kind/);
  h.page("shop.example.com", kettleAt("49.99"));
  const { watcher, existed } = h.svc.add("price", KETTLE);
  assert.equal(existed, false);
  assert.equal(watcher.label, "shop.example.com");
  assert.equal(watcher.nextAt, T0 + 2000, "first check soon");
  const first = await h.svc.checkNow(watcher.id);
  assert.equal(first.events.length, 0);
  assert.equal(first.view.label, "Example Kettle 1.7 L", "label from the page when none was given");
  assert.equal(first.view.lastValue, "$49.99");
  assert.equal(first.view.nextAt, T0 + 6 * H);
  assert.equal(first.view.lastHit, undefined, "nothing found yet");
  h.page("shop.example.com", kettleAt("39.99"));
  const drop = await h.svc.checkNow(watcher.id);
  assert.equal(h.raised.length, 1);
  // Activity → Watching shows the last find.
  assert.equal(drop.view.lastHit?.at, T0);
  assert.ok(drop.view.lastHit?.title, "the hit has a title");
  assert.deepEqual(h.svc.list()[0].lastHit, drop.view.lastHit);
  assert.equal(h.raised[0].key, `watch:${watcher.id}:drop:1:3999`);
  assert.equal(h.raised[0].body, "The Example Kettle 1.7 L is down to $39.99 from $49.99.");
  assert.equal(h.raised[0].url, KETTLE);
  assert.equal(h.raised[0].urgent, false);
  assert.equal(h.raised[0].expiresAt, T0 + 12 * H);
  await h.svc.checkNow(watcher.id);
  assert.equal(h.raised.length, 1, "same price: nothing new");
  assert.equal(h.svc.hitsSince(0).length, 1);
  // Watching the same page again updates it.
  const again = h.svc.add("price", `${KETTLE}?utm_source=mail`, { targetPrice: 35, label: "Kettle" });
  assert.equal(again.existed, true);
  assert.equal(again.watcher.id, watcher.id);
  assert.equal(again.watcher.label, "Kettle");
  assert.equal(h.svc.list().length, 1);
});

test("held notices are re-offered each tick until delivered or expired", async () => {
  const h = harness();
  h.page("shop.example.com", kettleAt("49.99"));
  const { watcher } = h.svc.add("price", KETTLE, { label: "Example Kettle" });
  await h.svc.checkNow(watcher.id);
  h.answer("held");
  h.page("shop.example.com", kettleAt("39.99"));
  await h.svc.checkNow(watcher.id);
  assert.equal(h.raised.length, 1);
  await h.svc.tick();
  assert.equal(h.raised.length, 2);
  assert.equal(h.raised[1].key, h.raised[0].key, "the same notice, same key");
  h.answer("delivered");
  await h.svc.tick();
  assert.equal(h.raised.length, 3);
  await h.svc.tick();
  assert.equal(h.raised.length, 3, "delivered: not offered again");
  // One that never gets through stops at its expiry.
  h.answer("held");
  h.page("shop.example.com", kettleAt("29.99"));
  await h.svc.checkNow(watcher.id);
  h.clock.now += 13 * H;
  await h.svc.tick(); // the watcher is due again too, at the same price
  assert.equal(h.raised.filter((r) => r.key.includes(":drop:2:")).length, 1, "expired: not offered again");
});

test("tick checks only what's due, a few at a time, one at a time", async () => {
  const h = harness();
  let running = 0;
  let maxRunning = 0;
  const svc = new WatcherService({
    db: new Db(":memory:"),
    log: createLogger("t"),
    clock: () => h.clock.now,
    raise: () => "delivered",
    fetch: async (url) => {
      running++;
      maxRunning = Math.max(maxRunning, running);
      await new Promise((r) => setTimeout(r, 5));
      running--;
      return { status: 200, url, contentType: "application/json", text: JSON.stringify({ chart: { result: [{ meta: { regularMarketPrice: 10, previousClose: 10, currency: "USD" } }] } }) };
    },
  });
  for (const s of ["AAA", "BBB", "CCC", "DDD", "EEE"]) svc.add("quote", s);
  h.clock.now += 5000;
  await Promise.all([svc.tick(), svc.tick()]);
  const checked = svc.list().filter((w) => w.lastChecked);
  assert.equal(checked.length, 3, "at most 3 per tick");
  assert.equal(maxRunning, 1);
  await svc.tick();
  assert.equal(svc.list().filter((w) => w.lastChecked).length, 5);
  await svc.tick();
  assert.equal(svc.list().filter((w) => w.lastChecked === h.clock.now).length, 5, "none due again yet");
});

test("failures back off (interval × 2^fails, max a day), then 'failing' with one notice", async () => {
  const h = harness();
  h.fail("shop.example.com");
  const { watcher } = h.svc.add("price", KETTLE, { label: "Example Kettle", intervalMs: H });
  const waits: number[] = [];
  for (let i = 1; i <= FAILING_AFTER + 1; i++) {
    const r = await h.svc.checkNow(watcher.id);
    assert.match(r.error!, /ECONNREFUSED/);
    waits.push((r.view.nextAt - h.clock.now) / H);
    assert.equal(r.view.fails, i);
  }
  assert.deepEqual(waits, [2, 4, 8, 16, 24, 24, 24, 24, 24]);
  const w = h.svc.get(watcher.id)!;
  assert.equal(w.status, "failing");
  assert.match(w.note!, /^Check failed: connect ECONNREFUSED/);
  assert.equal(h.raised.length, 1, "one 'can't check' notice");
  assert.match(h.raised[0].body, /The last 8 checks of "Example Kettle" failed/);
  h.page("shop.example.com", kettleAt("49.99"));
  const ok = await h.svc.checkNow(watcher.id);
  assert.equal(ok.view.status, "active");
  assert.equal(ok.view.fails, 0);
});

test("limits: minimum interval and the most watchers", () => {
  const h = harness();
  const r = h.svc.add("news", "example topic", { intervalMs: 60_000 });
  assert.match(r.note!, /every 5 minutes/);
  assert.equal(parseEvery("every 30 minutes"), 30 * 60_000);
  assert.equal(parseEvery("hourly"), H);
  assert.equal(parseEvery("daily"), 24 * H);
  assert.equal(parseEvery("2h"), 2 * H);
  assert.equal(parseEvery("every half an hour"), 30 * 60_000);
  assert.throws(() => parseEvery("whenever"), /how often/);
  for (let i = 1; i < MAX_WATCHERS; i++) h.svc.add("news", `topic number ${i}`);
  assert.throws(() => h.svc.add("news", "one too many"), /Already watching 50/);
});

test("pause, resume, remove, and find by words", async () => {
  const h = harness();
  h.svc.add("news", "Acme Robotics");
  const k = h.svc.add("price", KETTLE, { label: "Example Kettle" }).watcher;
  assert.equal(h.svc.find("the kettle")?.id, k.id);
  assert.equal(h.svc.find(k.id)?.id, k.id);
  assert.equal(h.svc.find("robotics news")?.kind, "news");
  assert.equal(h.svc.find("bananas"), undefined, "two watchers, no match");
  assert.ok(h.svc.pause(k.id));
  assert.ok(!h.svc.pause(k.id));
  h.clock.now += 5000;
  h.page("shop.example.com", kettleAt("49.99"));
  h.page("news.google.com", read("news-1.xml"));
  await h.svc.tick();
  assert.ok(!h.calls.some((u) => u.includes("shop.example.com")), "paused: not checked");
  assert.ok(h.svc.resume(k.id));
  assert.equal(h.svc.get(k.id)?.status, "active");
  assert.ok(h.svc.remove(k.id));
  assert.equal(h.svc.get(k.id), undefined);
  assert.ok(!h.svc.remove(k.id));
});

test("ingestShippingText creates a package watcher, then updates it with a notice", () => {
  const h = harness();
  assert.equal(activeWatchers(), h.svc);
  const a = ingestShippingText("Your Example Kettle order has shipped! UPS tracking number: 1Z999AA10123456784. In transit.");
  assert.deepEqual(a, { found: 1, updated: 0 });
  const w = h.svc.list()[0];
  assert.equal(w.kind, "package");
  assert.equal(w.label, "Example Kettle");
  assert.equal(w.lastValue, "in transit");
  assert.equal(w.url, "https://www.ups.com/track?tracknum=1Z999AA10123456784");
  assert.equal(h.raised.length, 0, "the user already has that email");
  const b = ingestShippingText("Your UPS package 1Z999AA10123456784 was delivered");
  assert.deepEqual(b, { found: 1, updated: 1 });
  assert.equal(h.raised.length, 1);
  assert.equal(h.raised[0].key, `watch:${w.id}:status:delivered`);
  assert.equal(h.raised[0].body, "The Example Kettle package was delivered.");
  assert.deepEqual(ingestShippingText("Your UPS package 1Z999AA10123456784 is in transit"), { found: 1, updated: 0 }, "never goes back");
  assert.deepEqual(ingestShippingText("Call 555-201-2345 about the delivery"), { found: 0, updated: 0 });
});

test("a delivered package is done three days later", async () => {
  const h = harness();
  h.page("ups.com", read("carrier-delivered.html"));
  const { watcher } = h.svc.add("package", "1Z999AA10123456784");
  await h.svc.checkNow(watcher.id);
  assert.equal(h.svc.get(watcher.id)?.lastValue, "delivered");
  assert.equal(h.raised[0].title, "UPS package …6784: delivered");
  h.clock.now += 3 * 24 * H + 1;
  await h.svc.checkNow(watcher.id);
  assert.equal(h.svc.get(watcher.id)?.status, "done");
});

test("a blocked carrier page is not a failure", async () => {
  const h = harness();
  h.page("ups.com", read("carrier-blocked.html"), 403);
  const { watcher } = h.svc.add("package", "1Z999AA10123456784");
  const r = await h.svc.checkNow(watcher.id);
  assert.equal(r.error, undefined);
  assert.equal(r.view.fails, 0);
  assert.equal(r.view.status, "active");
  assert.match(r.view.note!, /Open the link/);
});

test("briefingSection: hits since the last briefing first, then status lines", async () => {
  const h = harness();
  assert.equal(await briefingSection(), null, "nothing yet");
  ingestShippingText("USPS: your package 9361 2898 7870 0317 6337 95 is out for delivery");
  const s1 = (await briefingSection())!;
  assert.equal(s1.priority, 30);
  assert.deepEqual(s1.lines, ["The USPS package …3795 is out for delivery."]);
  h.page("shop.example.com", kettleAt("49.99"));
  const { watcher } = h.svc.add("price", KETTLE, { label: "Example Kettle" });
  await h.svc.checkNow(watcher.id);
  h.clock.now += H;
  h.page("shop.example.com", kettleAt("39.99"));
  await h.svc.checkNow(watcher.id);
  const s2 = (await briefingSection())!;
  assert.equal(s2.id, "watchers");
  assert.equal(s2.priority, 60);
  assert.equal(s2.lines[0], `Price drop: The Example Kettle 1.7 L is down to $39.99 from $49.99. ${KETTLE}`);
  assert.equal(s2.lines.length, 2);
  assert.equal((await briefingSection(h.clock.now))?.priority, 30, "since now: status only");
});

const ctx = {} as ToolContext;
const run = async (svc: WatcherService, name: string, args: Record<string, unknown>) => {
  const t = watcherTools(svc).find((x) => x.name === name)!;
  const r = await t.run(args, ctx);
  return typeof r === "string" ? { text: r } : (r as ToolResult);
};

test("tools: watch gives the first reading as untrusted text; list, pause and remove", async () => {
  const h = harness();
  const tools = watcherTools(h.svc);
  assert.deepEqual(tools.map((t) => [t.name, t.risk]), [["watch", "safe"], ["list_watchers", "safe"], ["pause_watcher", "safe"], ["remove_watcher", "safe"]]);
  assert.equal(tools[1].untrusted, "watched pages and feeds");
  h.page("shop.example.com", kettleAt("49.99"));
  const w = await run(h.svc, "watch", { kind: "price", target: KETTLE, target_price: 40, every: "hourly" });
  assert.equal(w.untrusted, "a watched page");
  assert.match(w.text, /^Watching it: \[w_[0-9a-z]+\] price: Example Kettle 1\.7 L \(https:\/\/shop\.example\.com\/p\/example-kettle\) · active · last: \$49\.99 · checked just now · next in 1 h$/m);
  h.page("api.adsbdb.com", read("adsbdb-baw117.json"));
  h.page("api.adsb.lol", read("adsblol-none.json"));
  const f = await run(h.svc, "watch", { kind: "flight", target: "BA 117", date: "tomorrow" });
  assert.match(f.text, /best effort/i);
  assert.match(f.text, /no schedule, gate or delay/);
  const bad = await run(h.svc, "watch", { kind: "quote", target: "EXMP" });
  assert.match(bad.text, /first check didn't work .*it will retry later/);
  const list = await run(h.svc, "list_watchers", {});
  assert.equal(list.text.split("\n").filter((l) => l.startsWith("[")).length, 3);
  assert.match(list.text, /flight: BA 117 \(BA 117 on \d{4}-\d{2}-\d{2}\) · active · last: not airborne yet/);
  assert.match((await run(h.svc, "pause_watcher", { which: "kettle" })).text, /^Paused watching Example Kettle 1\.7 L\.$/);
  assert.match((await run(h.svc, "pause_watcher", { which: "kettle", resume: true })).text, /^Resumed/);
  assert.match((await run(h.svc, "remove_watcher", { which: "BA 117" })).text, /^Stopped watching BA 117\.$/);
  await assert.rejects(run(h.svc, "remove_watcher", { which: "zebras" }), /No watcher matches/);
  assert.equal((await run(h.svc, "list_watchers", { kind: "news" })).text, "Not watching any news.");
});

test("watchers survive a restart (same database)", async () => {
  const db = new Db(":memory:");
  const deps = { db, log: createLogger("t"), clock: () => T0, raise: () => "delivered" as const, fetch: async () => ({ status: 200, url: KETTLE, contentType: "text/html", text: kettleAt("49.99") }) };
  const a = new WatcherService(deps);
  const { watcher } = a.add("price", KETTLE);
  await a.checkNow(watcher.id);
  a.dispose();
  assert.equal(activeWatchers(), null);
  const b = new WatcherService(deps);
  assert.equal(b.get(watcher.id)?.lastValue, "$49.99");
  b.dispose();
});
