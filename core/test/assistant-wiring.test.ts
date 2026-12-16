/**
 * The assistant upgrade's wiring between features: new mail and phone notifications to the money ledger and the
 * package watchers, every new notice source through the judgement layer (NoticeEngine.raise / pulled), the local
 * model's `more_tools` gateway, the briefing's registered sections and its short spoken form, and email thread
 * digests. Fictional data only (example.com, 555-2xxx).
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import { test } from "node:test";
import { Core } from "../src/core.ts";
import { briefingSections } from "../src/briefing/registry.ts";
import { gatherBriefingFull } from "../src/briefing.ts";
import { mailBridge, mailForMoney, mailForShipping, phoneShippingText } from "../src/mail/bridges.ts";
import type { NewMail } from "../src/mail/index.ts";
import { threadDigest } from "../src/mail/tools.ts";
import type { MailMessage } from "../src/mail/types.ts";
import { ingestTransactionText } from "../src/money/index.ts";
import { ingestShippingText } from "../src/watchers/index.ts";
import { NoticeEngine, type NoticeDeps } from "../src/notices/engine.ts";
import type { Notice } from "../src/notices/policy.ts";
import { Judge } from "../src/proactive/judge.ts";
import { defaultSettings, sanitizeSettings } from "../src/settings.ts";
import { localGatewayTool } from "../src/tools/gateway.ts";
import { ToolError, type ToolDef } from "../src/tools/types.ts";
import { createLogger } from "../src/util/log.ts";
import { tempDir } from "./tmp-dirs.ts";

const log = createLogger("test");

function mail(o: Partial<NewMail>): NewMail {
  return {
    account: "g_1",
    accountEmail: "owner@example.com",
    provider: "google",
    id: "m1",
    threadId: "t1",
    from: { name: "Example Shop", email: "orders@shop.example.com" },
    to: [{ email: "owner@example.com" }],
    subject: "",
    date: Date.UTC(2026, 10, 22, 14),
    text: "",
    newText: "",
    snippet: "",
    labels: ["INBOX"],
    bulk: false,
    attachments: [],
    ...o,
  };
}

function makeCore() {
  const dataDir = tempDir("jarvis-wiring-");
  const core = new Core({ dataDir, log, dev: true, noVoice: true, noLlm: true });
  (core.hub as { emit: unknown }).emit = () => {};
  (core.t3 as { available: unknown }).available = () => false;
  return {
    core,
    async done() {
      await core.shutdown().catch(() => {});
      fs.rmSync(dataDir, { recursive: true, force: true });
    },
  };
}

// ───────────── mail and phone → money and watchers ─────────────

test("mail bridge: receipts and bank alerts go to the ledger; personal mail and newsletters don't", () => {
  const alert = mailForMoney(mail({ subject: "Transaction alert", newText: "You made a purchase of $42.17 at Example Coffee with your card ending in 4321.", from: { email: "alerts@bank.example.com" } }));
  assert.equal(alert?.source, "email");
  assert.match(alert!.text, /\$42\.17/);
  assert.equal(alert?.sender, "alerts@bank.example.com");
  assert.equal(mailForMoney(mail({ subject: "Your order receipt", newText: "Total $18.00" }))?.source, "receipt");
  assert.equal(mailForMoney(mail({ subject: "Lunch on Friday?", newText: "Shall we meet at noon? Sam" })), null, "personal mail never reaches the ledger's model");
  assert.equal(mailForMoney(mail({ subject: "Big autumn sale", newText: "Everything $10 off, use your credit card", bulk: true })), null, "a newsletter only counts when its subject says receipt/payment");
});

test("mail bridge: shipping mail and delivery notifications go to the package watchers", () => {
  assert.ok(mailForShipping(mail({ subject: "Your order has shipped", text: "UPS tracking number: 1Z999AA10123456784" })));
  assert.equal(mailForShipping(mail({ subject: "Minutes from Tuesday", text: "Notes attached." })), null);
  assert.match(phoneShippingText({ title: "Out for delivery", text: "Your parcel 1Z999AA10123456784 arrives today" })!, /1Z999AA10123456784/);
  assert.equal(phoneShippingText({ title: "Sam", text: "See you at 7" }), null);
});

test("mail bridge end to end on a real core: a shipping mail starts a package watcher, a bank alert lands in the ledger", async () => {
  const t = makeCore();
  try {
    const listener = mailBridge({ money: (i) => ingestTransactionText(i), shipping: (x) => ingestShippingText(x) });
    await listener(mail({ subject: "Your Example Kettle order has shipped", text: "UPS tracking number: 1Z999AA10123456784. In transit." }));
    assert.ok(t.core.watchers.list().some((w) => w.kind === "package" && w.target.includes("1Z999AA10123456784")), "a package watcher");
    await listener(mail({ subject: "Transaction alert", newText: "Example Bank: $42.17 purchase at EXAMPLE COFFEE on card ending 4321.", from: { email: "alerts@bank.example.com" } }));
    assert.ok(t.core.money.transactions({}).some((x) => Math.abs(x.amount - 42.17) < 0.001), "the charge is in the ledger");
  } finally {
    await t.done();
  }
});

// ───────────── notices: one API ─────────────

function engine(o: { meeting?: boolean } = {}) {
  let now = Date.UTC(2026, 10, 23, 15);
  const given: { title: string; source: string }[] = [];
  const pulled: Notice[] = [];
  const told: string[] = [];
  const settings = sanitizeSettings(defaultSettings());
  const meeting = { id: "e1", feedId: "jarvis", title: "Standup", start: now - 5 * 60_000, end: now + 25 * 60_000 };
  const deps: NoticeDeps = {
    log,
    settings: () => settings,
    now: () => now,
    events: async () => (o.meeting ? [meeting] : []),
    geocode: async () => null,
    route: async () => null,
    phoneFix: async () => null,
    quiet: () => false,
    canSpeak: () => true,
    desktopConnected: () => true,
    onlinePhones: () => [],
    deliver: (n) => given.push({ title: n.title, source: String(n.source) }),
    record: () => {},
    judge: new Judge({ log, now: () => now, model: async () => null, batchMs: 1 }),
    pulled: [{ due: () => pulled.splice(0), markTold: (k) => void told.push(k) }],
  };
  return { e: new NoticeEngine(deps), given, pulled, told, advance: (ms: number) => (now += ms) };
}

test("pulled sources (the money ledger) go through raise: held during a meeting, given after, told once", async () => {
  const h = engine({ meeting: true });
  await h.e.tick();
  h.pulled.push({ key: "money:bill:b1:2026-11-24", source: "money", title: "Bill due", body: "Rent, $1,200.00, is due tomorrow.", speech: "Rent is due tomorrow.", urgent: false, createdAt: 0 });
  await h.e.tick();
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(h.told, ["money:bill:b1:2026-11-24"], "marked told when handed over");
  assert.equal(h.given.length, 0, "not during the meeting");
  assert.ok(h.e.heldNotices().some((x) => x.notice.key === "money:bill:b1:2026-11-24"), "held with why");
  h.advance(30 * 60_000);
  await h.e.tick();
  assert.equal(h.given.length, 1, "given once the meeting is over");
  await h.e.tick();
  assert.equal(h.given.length, 1, "and not again");
});

test("urgent notices still break through: a person picked up a held call during a meeting", async () => {
  const h = engine({ meeting: true });
  await h.e.tick();
  const d = await h.e.raise({ source: "call", title: "Call with Example Clinic", body: "A person picked up after 12 minutes on hold.", urgent: true, importance: 5, urgency: 5 });
  assert.equal(d.act, "deliver");
  assert.equal(h.given[0]?.source, "call");
});

// ───────────── the local model's gateway ─────────────

test("more_tools routes to the real tool, and a call without its required args says what they are", () => {
  const watch: ToolDef = {
    name: "watch",
    description: "Watch something over time.",
    parameters: { type: "object", properties: { kind: { type: "string" }, target: { type: "string" } }, required: ["kind", "target"] },
    risk: "safe",
    label: () => "Watching",
    run: async () => "ok",
  };
  const gw = localGatewayTool((n) => (n === "watch" ? watch : undefined));
  assert.equal(gw.hidden, true, "cloud brains never see it");
  assert.deepEqual(gw.route!({ tool: "watch", args: { kind: "price", target: "https://shop.example.com/kettle" } }), { name: "watch", args: { kind: "price", target: "https://shop.example.com/kettle" } });
  assert.deepEqual(gw.route!(JSON.stringify({ tool: "watch", kind: "quote", target: "BTC" })).args, { kind: "quote", target: "BTC" }, "args flattened beside tool work too");
  assert.throws(() => gw.route!({ tool: "watch" }), (e: unknown) => e instanceof ToolError && /needs kind, target/.test(e.message) && /"target"/.test(e.message));
  assert.throws(() => gw.route!({ tool: "run_powershell", args: {} }), ToolError, "only the gated tools");
});

// ───────────── the briefing ─────────────

test("a core registers every feature's briefing section; the PC's health is in the briefing's own PC section", async () => {
  const t = makeCore();
  try {
    const ids = briefingSections().map((s) => s.id);
    for (const id of ["proactive", "mail", "money", "watchers", "study"]) assert.ok(ids.includes(id), id);
    assert.ok(!ids.includes("system"), "the monitor's section is folded into the core's own system section, not registered twice");
  } finally {
    await t.done();
  }
});

test("a short briefing speaks only what matters; the rest is written only", async () => {
  const t = makeCore();
  try {
    t.core.settings.patch({ briefing: { length: "short" } });
    const news = { fetch: async () => "", webSearch: async () => null };
    const extra = [
      { id: "x-high", title: "Something due now", gather: async () => ({ id: "x-high", title: "Something due now", lines: ["The rent is due today."], priority: 70 }) },
      { id: "x-low", title: "Study: 6 cards due", gather: async () => ({ id: "x-low", title: "Study: 6 cards due", lines: ["Spanish (6)"], priority: 20 }) },
    ];
    const b = await gatherBriefingFull(t.core, { news, extra });
    assert.ok(b.lines.includes("## Something due now"));
    assert.ok(!b.lines.includes("## Study: 6 cards due"), "a low-priority section isn't in the spoken data");
    assert.ok(b.lines.some((l) => /not to be spoken: .*Study: 6 cards due/.test(l)));
    assert.ok(b.visuals.some((v) => v.name === "briefing_x-low"), "but it is in the written briefing");
    t.core.settings.patch({ briefing: { length: "detailed" } });
    const d = await gatherBriefingFull(t.core, { news, extra });
    assert.ok(d.lines.includes("## Study: 6 cards due"), "a detailed briefing says it");
  } finally {
    await t.done();
  }
});

// ───────────── email threads ─────────────

test("an email thread summary without a model is catch_up's digest: questions for the user, who wrote, waiting on them", () => {
  const base = { account: "g_1", threadId: "t1", to: [], cc: [], replyTo: [], snippet: "", unread: false, labels: [], hasAttachments: false, bulk: false, attachments: [], subject: "Venue" };
  const msgs: MailMessage[] = [
    { ...base, id: "a", from: { name: "Priya", email: "priya@example.com" }, date: Date.UTC(2026, 10, 21, 9), text: "We booked the hall for the 4th. Can you bring the projector?" },
    { ...base, id: "b", from: { name: "Owner", email: "owner@example.com" }, date: Date.UTC(2026, 10, 21, 10), text: "Sure, I'll ask Sam." },
    { ...base, id: "c", from: { name: "Priya", email: "priya@example.com" }, date: Date.UTC(2026, 10, 21, 11), text: "Great. Could you also confirm the time by Friday?" },
  ];
  const out = threadDigest(msgs, ["owner@example.com"], '"Venue"', Date.UTC(2026, 10, 22));
  assert.match(out, /"Venue": 3 messages from Priya \(2\)/);
  assert.match(out, /Questions for the user/);
  assert.match(out, /Waiting on the user: yes/);
});

test("a fresh install's briefing: every registered section is quiet or says something sane, at every length", async () => {
  const t = makeCore();
  try {
    const failed: string[] = [];
    for (const s of briefingSections()) {
      const r = await s.gather().catch((e: Error) => (failed.push(`${s.id}: ${e.message}`), null));
      if (r) {
        assert.ok(r.lines.length > 0 && r.lines.every((l) => typeof l === "string" && l.trim() && !/undefined|NaN|\[object/.test(l)), `${s.id}: ${JSON.stringify(r.lines)}`);
        assert.ok(r.priority >= 0 && r.priority <= 100, s.id);
      }
    }
    assert.deepEqual(failed, [], "no section throws on empty data");
    const offline = { fetch: async () => Promise.reject(new Error("offline")), webSearch: async () => null };
    for (const length of ["short", "normal", "detailed"] as const) {
      const b = await gatherBriefingFull(t.core, { news: offline, length });
      assert.match(b.lines[0]!, /^BRIEFING REQUEST/);
      assert.ok(!b.lines.some((l) => /undefined|NaN|\[object/.test(l)), b.lines.join("\n"));
      assert.ok(!b.visuals.some((v) => v.name === "briefing_news"), "no news widget when no feed answered");
    }
  } finally {
    await t.done();
  }
});
