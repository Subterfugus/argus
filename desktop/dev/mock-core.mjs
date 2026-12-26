#!/usr/bin/env node
/**
 * Mock Argus core for UI development and screenshots. Implements the wire protocol in
 * protocol/src/index.ts with fake but realistic data: welcome, every rpc, streamed replies
 * with tool chips, a confirm.request for risky actions, voice.state cycles and setup progress.
 *
 *   node dev/mock-core.mjs [--port 7717] [--fresh] [--empty] [--quiet]
 *     --fresh   not onboarded, models missing (first-run flow)
 *     --empty   no conversations/memories/devices (empty states)
 *     --many    180 extra older chats (paging past 100, search)
 *
 * Control endpoints (for screenshot scripts):
 *   GET /mock/voice?state=listening&level=0.6&transcript=...   pin a voice state
 *   GET /mock/turn?text=...&voice=1                            run a full chat turn
 *   GET /mock/briefing?voice=1                                 run a briefing turn (with its widgets)
 *   GET /mock/confirm                                          emit a confirm.request
 *   GET /mock/notify[?actions=1]                               a notify toast (with a commitment's buttons)
 *   GET /mock/setup?onboarded=0|1[&claude=0|1][&codex=0|1][&provider=claude]
 *   GET /mock/factcheck?on=1|0[&claims=2]   /mock/readaloud?on=1|0[&paused=1]   /mock/call?hold=1|0   voice agent strips
 *   GET /mock/mail?empty=1                  Settings → Email & calendars with nothing set up
 *   GET /mock/chrome?state=open|closed|noport|none[&old=1][&shortcuts=1]   Settings → Argus's Chrome
 *   GET /mock/vault?state=ready|not-installed|signed-out|locked|keyring|vault-missing[&recent=0][&console=signIn]
 *     Settings → Passwords (Proton Pass); a turn like "sign in to github" shows the sign-in card
 *   GET /mock/computer?phase=acting|thinking|asking[&task=&steps=]  /mock/computer?on=0   computer-use state
 *     (a turn like "add a total row in Excel on my screen" shows its card and step line)
 *   GET /mock/browser?task=&steps=N[&step=][&more=N][&browser=chrome][&conversation=<id>]  /mock/browser?on=0
 *     /mock/browser?stopFails=1|0: browser.stop answers with an error (a Stop that can't reach the PC)
 *     a browser job's state (browser.job, 1.19); a turn like "look this up in the browser" runs one step by step
 *   GET /mock/held?n=1[&conversation=<id>][&text=][&refuse=1|0]   messages restored from a backup (QueuedMessage.held)
 *     in a chat (default: the newest); n=0 clears them; refuse=1 makes chat.queueRelease answer with an error
 *   GET /mock/wall?n=4[&live=0][&bare=1]  /mock/wall/finish?i=0[&failed=1]  /mock/wall/open?open=1   agent wall (mock-agentwall.mjs)
 *   Stock widgets: a turn like "analyze Nvidia", "compare Nvidia and AMD", "how has SPY done", "Coca-Cola dividend"
 *   answers with stock_analysis widgets made from core's recorded fixtures (dev/mock-stock.json; rebuild it with
 *   core/scripts/stock-fixtures.ts --mock-only).
 */
import http from "node:http";
import { readFileSync, readdirSync } from "node:fs";
import { createHash } from "node:crypto";
import path from "node:path";
import zlib from "node:zlib";
import { randomUUID } from "node:crypto";
import { WebSocketServer } from "ws";
import { createWallMock } from "./mock-agentwall.mjs";
import { moneyRpc } from "./mock-money.mjs";

/** The real guide (docs/guide), read the way core/src/guide.ts reads it. */
let guideCache = null;
function mockGuide() {
  if (guideCache) return guideCache;
  const dir = path.resolve(import.meta.dirname, "..", "..", "docs", "guide");
  const chapters = [];
  for (const f of readdirSync(dir).filter((x) => x.endsWith(".md")).sort()) {
    const text = readFileSync(path.join(dir, f), "utf8").replace(/\r\n/g, "\n");
    const m = /^---\n([\s\S]*?)\n---\n?/.exec(text);
    if (!m) continue;
    const head = {};
    for (const line of m[1].split("\n")) {
      const kv = /^([a-z]+):\s*(.+)$/i.exec(line.trim());
      if (kv) head[kv[1].toLowerCase()] = kv[2].trim();
    }
    if (!head.title || !head.group) continue;
    chapters.push({ id: f.replace(/\.md$/, "").replace(/^\d+-/, ""), title: head.title, group: head.group, summary: head.summary ?? "", markdown: text.slice(m[0].length).trim() });
  }
  return (guideCache = { rev: createHash("sha256").update(JSON.stringify(chapters)).digest("hex").slice(0, 16), chapters });
}

const STOCK = JSON.parse(readFileSync(new URL("./mock-stock.json", import.meta.url), "utf8"));

const args = process.argv.slice(2);
const flag = (n) => args.includes(`--${n}`);
const opt = (n, d) => {
  const i = args.indexOf(`--${n}`);
  return i >= 0 ? args[i + 1] : d;
};
const PORT = Number(opt("port", 7717));
const FRESH = flag("fresh");
const EMPTY = flag("empty");
const QUIET = flag("quiet");
/** --slow: replies stream slowly (to see queued messages and Stop). */
const SLOW = flag("slow");
/** --screen-step-ms N: how long each computer_task step takes (time to look at the banner or the phone's notification). */
const COMPUTER_STEP_MS = Number(opt("screen-step-ms", 500));
/** --browser-step-ms N: how long each browser_task step takes (time to look at the phone's browser-job notification). */
const BROWSER_STEP_MS = Number(opt("browser-step-ms", 500));

/**
 * A made-up browser screenshot as a PNG (Argus's Chrome, `chrome screenshot`): a tab strip, an address bar, a product
 * picture and lines of text, drawn as rectangles so the mock needs no image files. Built once.
 */
let screenshotCache = "";
function mockScreenshot() {
  if (screenshotCache) return screenshotCache;
  const W = 960;
  const H = 600;
  const px = Buffer.alloc(W * H * 3, 0xff);
  const rect = (x, y, w, h, [r, g, b]) => {
    for (let j = Math.max(0, y); j < Math.min(H, y + h); j++)
      for (let i = Math.max(0, x); i < Math.min(W, x + w); i++) px.set([r, g, b], (j * W + i) * 3);
  };
  rect(0, 0, W, 44, [222, 225, 230]); // tab strip
  rect(12, 8, 220, 36, [255, 255, 255]); // the tab in front
  rect(28, 22, 150, 8, [90, 94, 100]);
  rect(0, 44, W, 48, [255, 255, 255]);
  rect(16, 54, W - 32, 28, [241, 243, 244]); // address bar
  rect(32, 64, 260, 8, [95, 99, 104]);
  rect(0, 92, W, 1, [218, 220, 224]);
  rect(40, 124, 380, 380, [236, 239, 241]); // product picture
  rect(150, 220, 160, 190, [176, 190, 197]);
  rect(190, 190, 80, 34, [144, 164, 174]);
  rect(470, 130, 330, 22, [32, 33, 36]); // title
  rect(470, 172, 120, 26, [13, 101, 45]); // price
  for (let k = 0; k < 6; k++) rect(470, 226 + k * 26, k === 5 ? 260 : 440, 10, [95, 99, 104]); // description
  rect(470, 410, 200, 48, [26, 115, 232]); // "Add to basket"
  rect(520, 428, 100, 12, [255, 255, 255]);
  const raw = Buffer.alloc((W * 3 + 1) * H);
  for (let j = 0; j < H; j++) px.copy(raw, j * (W * 3 + 1) + 1, j * W * 3, (j + 1) * W * 3);
  const chunk = (type, data) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(zlib.crc32(td));
    return Buffer.concat([len, td, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(W, 0);
  ihdr.writeUInt32BE(H, 4);
  ihdr.set([8, 2, 0, 0, 0], 8);
  screenshotCache = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", zlib.deflateSync(raw)),
    chunk("IEND", Buffer.alloc(0)),
  ]).toString("base64");
  return screenshotCache;
}
/**
 * --satellite: this is a laptop connected to "Home-PC" (the main PC). Everything else answers as the main PC's
 * data, as the real laptop core relays it. --locked: the main PC has "Let my other PCs change settings" off.
 */
const SATELLITE = flag("satellite");
const LOCKED = flag("locked");
/** --old-pc: the welcome lacks `lockedTurns`, as a core from before locked phone turns were enforced. */
const OLD_PC = flag("old-pc");
/** --no-browser-job (implied by --old-pc): a core before 1.19, which has no `browser.job` / `browser.stop` and sends no
 *  `browser.job` events. */
const NO_BROWSER_JOB = OLD_PC || flag("no-browser-job");
/** --log-rpc: print chat.send, alarms.report, browser.job/stop and computer.stop params (what a phone sent), one JSON line each. */
const LOG_RPC = flag("log-rpc");
const MAIN = "Home-PC";
const satellite = SATELLITE
  ? { mode: "satellite", state: "connected", mainName: MAIN, host: "100.64.0.20", connectedAt: Date.now() - 42 * 60_000, deviceName: "Sam-Laptop" }
  : { mode: "main" };
const log = (...a) => !QUIET && console.log("[mock]", ...a);

const now = Date.now();
const min = 60_000;
/** How many timers.ack calls came in (GET /mock/acks). */
let timerAcks = 0;
const hour = 60 * min;
const day = 24 * hour;
/** The next h:mm on a weekday (for the mock wake-up call). */
function nextClock(h, m) {
  const d = new Date(now);
  d.setHours(h, m, 0, 0);
  while (d.getTime() <= now || d.getDay() === 0 || d.getDay() === 6) d.setDate(d.getDate() + 1);
  return d.getTime();
}

// ───────────────────────── State ─────────────────────────

let settings = {
  persona: { name: "Argus", preset: "butler", userName: "Sam", honorific: "sir", voice: "bm_george", speechRate: 1.0 },
  provider: "local",
  model: "qwen3.6-35b-a3b",
  fastModel: "qwen3.5:2b-q4_K_M",
  autonomy: "auto",
  voice: {
    enabled: true,
    wakeWord: true,
    wakeSensitivity: 0.5,
    pushToTalkHotkey: "Ctrl+Alt+Space",
    overlayHotkey: "Alt+J",
    speakReplies: true,
  },
  location: { name: "Calgary, Alberta, Canada", lat: 51.05, lon: -114.07 },
  units: "metric",
  launchAtLogin: true,
  remoteAccess: true,
  phoneApproval: false,
  trustPhone: true,
  trustPcs: !LOCKED,
  gamingMode: false,
  appearance: { orb: "ice", scene: "void" },
  announce: { speak: false, quietHours: { enabled: false, start: "22:30", end: "07:00" } },
  briefing: { auto: false, length: "normal", interests: ["Calgary Flames", "Space"] },
  // Scheduled calls ring this (fictional) number.
  calls: { enabled: true, maxMinutes: 3, via: "gvweb", maxHoldMinutes: 60, myNumber: "+14155552100" },
  vault: { vaultName: "Argus", alwaysOk: [{ site: "github.com" }, { site: "bbc.co.uk", account: "sam@example.com" }], autoLockHours: 0 },
};
settings.voice.wakeVerify = true;

// ── 1.3 mock state: timers, activity, calendar, lights ──
let timers = [
  { id: "tm1", kind: "reminder", label: "Submit the stats assignment", dueAt: now + 42 * min, createdAt: now - hour },
  { id: "tm2", kind: "routine", label: "Morning briefing", prompt: "Give me my briefing", dueAt: now + 14 * hour, createdAt: now - 3 * day, repeat: { freq: "weekdays", time: "07:30" } },
  { id: "tm3", kind: "timer", label: "Laundry", dueAt: now + 18 * min, createdAt: now - 12 * min },
  { id: "tm4", kind: "reminder", label: "Take vitamins", dueAt: now + 9 * min, createdAt: now - 5 * day, repeat: { freq: "daily", time: "09:00" }, callAfterMin: 10 },
  { id: "tm5", kind: "routine", label: "Weekly review", prompt: "What did I get done this week?", dueAt: now + 3 * day, createdAt: now - 20 * day, repeat: { freq: "weekly", days: [5], time: "17:00" }, paused: true },
];
/** Cancelled items, kept so activity.undo can bring them back (like core's timerRestore). */
const cancelledTimers = new Map();
function logActivity(a) {
  const item = { id: randomUUID(), at: Date.now(), risk: "safe", status: "done", ...a };
  activity.unshift(item);
  broadcast("activity.added", item);
  return item;
}
function cancelMockTimer(id) {
  const t = timers.find((x) => x.id === id);
  if (!t) throw new Error("That timer or reminder is no longer pending.");
  timers = timers.filter((x) => x.id !== id);
  broadcast("timers.updated", sortedTimers());
  broadcast("calendar.updated", { alerts: [] });
  const a = logActivity({ tool: "cancel_timer", label: `${t.repeat ? "Stopped" : "Cancelled"} "${t.label}"`, undoable: true });
  cancelledTimers.set(a.id, t);
  return { ok: true, activityId: a.id };
}
const sortedTimers = () => [...timers].sort((a, b) => a.dueAt - b.dueAt);
// Proactive (mock): context reminders, commitments, goals, held notices.
timers.push(
  { id: "tm6", kind: "reminder", label: "Ask Sam about the lease", dueAt: 0, createdAt: now - hour, context: { on: "person", name: "Sam" } },
  { id: "tm7", kind: "reminder", label: "Check the playlist", dueAt: 0, createdAt: now - 2 * hour, context: { on: "app", name: "Spotify" } },
  // Scheduled calls to the user (routines with `call`).
  { id: "tm8", kind: "routine", label: "Wake up", prompt: "wake me up", call: { purpose: "wake me up", kind: "wake" }, dueAt: nextClock(6, 30), createdAt: now - 4 * day, repeat: { freq: "weekdays", time: "06:30" } },
  { id: "tm9", kind: "routine", label: "Leave for the dentist", prompt: "remind me to leave for the dentist", call: { purpose: "remind me to leave for the dentist", kind: "reminder" }, dueAt: now + 2 * hour + 25 * min, createdAt: now - hour },
  { id: "tm10", kind: "routine", label: "Check-in", prompt: "check in on my week", call: { purpose: "check in on my week", kind: "checkin" }, dueAt: now + 4 * day, createdAt: now - 9 * day, repeat: { freq: "weekly", days: [0], time: "19:00" }, paused: true },
  // A paused one-off reminder: Activity offers Resume on it (it can only have been paused elsewhere, e.g. by voice).
  { id: "tm11", kind: "reminder", label: "Renew the car registration", dueAt: now + 2 * day, createdAt: now - 2 * day, paused: true },
);
const CALL_LABELS = { wake: "Wake up", briefing: "Briefing", checkin: "Check-in" };
let commitments = [
  { id: "cm1", text: "Send Sam the budget doc", who: "user", person: "Sam", dueAt: now + 3 * hour, dueKind: "time", importance: 3, status: "open", createdAt: now - day, origin: "auto", conversationId: "c1" },
  { id: "cm2", text: "Check back on the printer driver", who: "jarvis", dueAt: now - day, dueKind: "day", importance: 2, status: "open", createdAt: now - 2 * day, origin: "auto" },
  { id: "cm3", text: "Book the car service", who: "user", importance: 3, status: "open", createdAt: now - 3 * day, origin: "tool" },
];
let goals = [
  { id: "gl1", title: "Run", target: 3, unit: "runs", period: "week", createdAt: now - 30 * day, progress: 2, streak: 3, best: 5, history: [1, 3, 3, 2, 3, 3, 3, 2].map((amount, i) => ({ label: `W${i + 1}`, amount })) },
  { id: "gl2", title: "Read", target: 20, unit: "pages", period: "day", createdAt: now - 9 * day, progress: 24, streak: 6, best: 6, history: [20, 22, 18, 25, 20, 30, 21, 24].map((amount, i) => ({ label: `D${i + 1}`, amount })) },
];
if (EMPTY) commitments = goals = [];
const openCommitments = () => commitments.filter((c) => c.status === "open");
function proactiveRpc(method, params) {
  switch (method) {
    case "commitments.list":
      return openCommitments();
    case "commitments.update": {
      const c = commitments.find((x) => x.id === params.id);
      if (!c) throw new Error("No such commitment.");
      c.status = params.status;
      broadcast("commitments.updated", openCommitments());
      return c;
    }
    case "goals.list":
      return goals;
    case "goals.log": {
      const g = goals.find((x) => x.id === params.id);
      if (!g) throw new Error("No such goal.");
      g.progress += params.amount ?? 1;
      g.history[g.history.length - 1].amount = g.progress;
      broadcast("goals.updated", goals);
      return g;
    }
    case "goals.remove":
      goals = goals.filter((x) => x.id !== params.id);
      broadcast("goals.updated", goals);
      return { ok: true };
    case "notices.held":
      return heldNotices;
    case "notices.dismiss":
      heldNotices = heldNotices.filter((h) => !(params.keys ?? []).includes(h.key));
      return heldNotices;
  }
}
let heldNotices = EMPTY
  ? []
  : [
      { key: "h1", source: "mail", title: "Two emails from the landlord", body: "About the lease renewal", why: "you were typing in VS Code", at: now - 20 * min, importance: 3 },
      { key: "h2", source: "watcher", title: "Example Kettle K2 is $39.99", body: "Down from $44.99 at shop.example.com.", why: "you were in a meeting (Standup)", at: now - 50 * min, importance: 3 },
      { key: "h3", source: "errand", title: "Your flight research is ready", body: "Three options under $400, in Conversations.", why: "it can wait: kept for your briefing", at: now - 2 * hour, importance: 2 },
    ];
// Proton Pass (vault.status, vault.recent): GET /mock/vault?state=...[&recent=0][&console=signIn] sets it. No real vault.
const VAULT_MESSAGES = {
  ready: "Ready: 7 logins in \"Argus\".",
  "not-installed": "Proton Pass's command line (pass-cli) isn't installed on this PC.",
  "signed-out": "Proton Pass isn't signed in on this PC.",
  locked: "Proton Pass is locked.",
  keyring: "Proton Pass's saved sign-in can't be read (Windows Credential Manager). Sign in again; Argus clears the old one first.",
  "vault-missing": "There's no vault named \"Argus\" in Proton Pass. Make one there and put the logins Argus may use in it.",
  unavailable: "Proton Pass is used on the main PC; this PC is connected to it.",
};
const VAULT_SITES = [
  { site: "amazon.com", accounts: [{ title: "Amazon", username: "sam@example.com" }] },
  { site: "bbc.co.uk", accounts: [{ title: "BBC", username: "sam@example.com" }] },
  { site: "github.com", accounts: [{ title: "GitHub", username: "sam-dev" }, { title: "GitHub (work)", username: "s.lee@work.example" }] },
  { site: "safeway.com", accounts: [{ title: "Safeway", username: "sam@example.com" }] },
  { site: "netflix.com", accounts: [{ title: "Netflix", username: "sam@example.com" }] },
  { site: "xcelenergy.com", accounts: [{ title: "Xcel Energy", username: "slee2100" }] },
];
const vaultState = { state: SATELLITE ? "unavailable" : "ready", console: null, recent: true, sessionLock: false };
function vaultStatus() {
  const st = vaultState.state;
  return {
    state: st,
    message: VAULT_MESSAGES[st] ?? "",
    vaultName: settings.vault?.vaultName ?? "Argus",
    ...(st === "not-installed" || st === "unavailable" ? {} : { version: "1.4.2" }),
    ...(["ready", "vault-missing", "locked"].includes(st) ? { account: "sam@example.com", sessionLock: vaultState.sessionLock } : {}),
    ...(st === "ready" ? { logins: 7, sites: VAULT_SITES } : {}),
    console: vaultState.console,
    checkedAt: Date.now() - 20_000,
  };
}
// Logins saved in Argus (vault.own...): GET /mock/vault?own=0 empties them. Never holds a password.
const OWN_LOGINS = () => [
  { id: "lg_1", site: "github.com", url: "https://github.com/login", username: "sam-dev", hasCode: true, updatedAt: Date.now() - 3 * 24 * 3600_000 },
  { id: "lg_2", site: "opentable.com", url: "https://www.opentable.com", username: "sam@example.com", hasCode: false, updatedAt: Date.now() - 5 * 60_000 },
];
let ownLogins = OWN_LOGINS();
function vaultRecent() {
  if (!vaultState.recent) return [];
  const t = Date.now();
  return [
    { id: "vs_1", at: t - 12 * 60_000, site: "github.com", account: "sam-dev", title: "GitHub", outcome: "submitted", approvedBy: "Always OK", detail: "Signed in to github.com as sa… with the password and a one-time code from Proton Pass." },
    { id: "vs_2", at: t - 3 * 3600_000, site: "xcelenergy.com", account: "slee2100", title: "Xcel Energy", outcome: "2fa", approvedBy: "On this PC", detail: "Filled the sign-in for xcelenergy.com as sl…; xcelenergy.com is asking for a one-time code, and this login has none saved in Proton Pass." },
    { id: "vs_3", at: t - 26 * 3600_000, site: "amazon.com", account: "sam@example.com", title: "Amazon", outcome: "declined", approvedBy: "On Galaxy S21 FE", detail: "You said no." },
    { id: "vs_4", at: t - 50 * 3600_000, site: "safeway.com", account: "sam@example.com", title: "Safeway", outcome: "failed", approvedBy: "On this PC", detail: "The page is on safeway-deals.example, but that login is for safeway.com." },
  ];
}
function setVault(q) {
  vaultState.state = q.get("state") ?? "ready";
  vaultState.recent = q.get("recent") !== "0";
  ownLogins = q.get("own") === "0" ? [] : OWN_LOGINS();
  vaultState.console = q.get("console") || null;
  vaultState.sessionLock = q.get("lock") === "1";
  return vaultStatus();
}
// Argus's Chrome (chrome.status): GET /mock/chrome?state=open|closed|noport|none[&old=1][&shortcuts=1] sets it.
const chromeState = { browser: "Google Chrome", profileDir: "C:\\Users\\you\\AppData\\Local\\Argus Chrome", running: true, visible: true, tabs: 6, shortcuts: { startMenu: false, desktop: false }, oldLocation: false };
/** Research's built-in never-open list (core: browser/research-sites.ts). */
const MOCK_NEVER = ["mail.google.com", "accounts.google.com", "myaccount.google.com", "outlook.live.com", "outlook.office.com", "outlook.office365.com", "login.live.com", "login.microsoftonline.com", "account.microsoft.com", "mail.proton.me", "account.proton.me", "pass.proton.me", "mail.yahoo.com", "login.yahoo.com", "icloud.com"];
/** /mock/search?claude=0: Claude isn't signed in, so searches use the other engines. */
let mockClaudeSearch = true;
function setChrome(q) {
  const state = q.get("state") ?? "open";
  chromeState.browser = state === "none" ? null : "Google Chrome";
  chromeState.running = state === "open" || state === "noport";
  chromeState.visible = state === "open";
  chromeState.tabs = state === "open" ? 6 : 0;
  chromeState.oldLocation = q.get("old") === "1";
  chromeState.profileDir = chromeState.oldLocation ? "C:\\Users\\you\\AppData\\Local\\Argus\\agent-browser" : "C:\\Users\\you\\AppData\\Local\\Argus Chrome";
  const sc = q.get("shortcuts") === "1";
  chromeState.shortcuts = { startMenu: sc, desktop: sc };
  return chromeState;
}
// "Finish setting up" (setup.checklist): GET /mock/checklist?done=mail,files changes what's done.
let checklistDone = new Set(EMPTY ? [] : ["claude", "phone"]);
const checklistItems = () =>
  [
    // The same words as core/src/setup-checklist.ts.
    ["claude", "Sign in to Claude", "Lets Argus work in the browser and on your screen, and does research and calls best, even if ChatGPT answers your chats.", "models"],
    ["voice", "Add a Google voice key", "Google's natural voices, free up to a million characters a month. Without a key, the Windows voice speaks.", "voice"],
    ["phone", "Pair your phone", "The Android app: chat, talk, alarms and approvals from your phone.", "devices"],
    ["phoneNotices", "Pick the phone apps Argus may read", "For “what did I miss” over texts and chats. In the phone's Settings → Speaking up, pick the apps and allow notification access.", "notices"],
    ["mail", "Connect an email account", "Gmail or Outlook mail and calendars, triage and meeting alerts.", "mail"],
    ["files", "Choose folders to search", "Lets Argus answer from your own documents.", "files"],
    ["news", "Follow some news topics", "Your briefing's news, ranked by what you care about.", "notifications"],
    ["money", "Forward card alerts from the phone", "Spending and bills fill in by themselves.", "money"],
    ["browser", "Sign in to sites in Argus's browser", "Argus can then use those sites for you.", "browser"],
  ].map(([id, label, detail, section]) => ({ id, label, detail, section, done: checklistDone.has(id) }));

// ── 1.7 mock lists ──
const li = (text, done = false, ago = hour) => ({ id: randomUUID(), text, done, createdAt: now - ago, ...(done ? { doneAt: now - ago / 2 } : {}) });
let lists = [
  { id: "ls_todo", name: "To-do", createdAt: now - 9 * day, updatedAt: now - 20 * min, items: [li("Renew passport"), li("Email Prof. Hale about the extension"), li("Book dentist"), li("Pay the electricity bill", true)] },
  { id: "ls_shop", name: "Shopping", createdAt: now - 6 * day, updatedAt: now - 4 * min, items: [li("Oat milk"), li("Eggs"), li("Sourdough"), li("Coffee beans"), li("Bananas", true), li("Dish soap", true)] },
  { id: "ls_pack", name: "Packing", createdAt: now - 2 * day, updatedAt: now - day, items: [li("Rain jacket"), li("Phone charger"), li("Hiking boots")] },
];
if (EMPTY) lists = [];
const listKey = (n) => String(n ?? "").toLowerCase().replace(/\b(my|the|list)\b/g, "").replace(/[^a-z0-9]/g, "").replace(/^(groceries|grocery)$/, "shopping").replace(/^(todo|todos|tasks)$/, "todo");
const findList = (ref) => lists.find((l) => l.id === ref) ?? lists.find((l) => listKey(l.name) === listKey(ref));
const needList = (ref) => {
  const l = findList(ref);
  if (!l) throw new Error(`There's no "${ref}" list.`);
  return l;
};
const removedLists = new Map();
const emitLists = () => broadcast("lists.updated", [...lists].sort((a, b) => b.updatedAt - a.updatedAt));
function listsRpc(method, params) {
  switch (method) {
    case "lists.list":
      return [...lists].sort((a, b) => b.updatedAt - a.updatedAt);
    case "lists.get":
      return needList(params.list);
    case "lists.add": {
      let l = findList(params.list);
      if (!l) lists.push((l = { id: randomUUID(), name: String(params.list).trim().replace(/^./, (c) => c.toUpperCase()), createdAt: Date.now(), updatedAt: Date.now(), items: [] }));
      for (const t of params.items ?? []) if (String(t).trim()) l.items.push({ id: randomUUID(), text: String(t).trim(), done: false, createdAt: Date.now() });
      l.updatedAt = Date.now();
      emitLists();
      return l;
    }
    case "lists.update": {
      const l = needList(params.list);
      if (!params.itemId) l.name = String(params.name);
      else {
        const it = l.items.find((i) => i.id === params.itemId);
        if (!it) throw new Error("That item is no longer on the list.");
        if (typeof params.text === "string") it.text = params.text.trim();
        if (typeof params.done === "boolean") (it.done = params.done), params.done ? (it.doneAt = Date.now()) : delete it.doneAt;
        if (typeof params.index === "number") {
          l.items = l.items.filter((x) => x !== it);
          l.items.splice(Math.max(0, Math.min(l.items.length, params.index)), 0, it);
        }
      }
      l.updatedAt = Date.now();
      emitLists();
      return l;
    }
    case "lists.remove": {
      const l = needList(params.list);
      const before = { ...l, items: [...l.items] };
      let label;
      if (!params.itemId) (lists = lists.filter((x) => x !== l)), (label = `Deleted the ${l.name} list`);
      else {
        const it = l.items.find((i) => i.id === params.itemId);
        l.items = l.items.filter((i) => i !== it);
        label = `Removed ${it?.text} from ${l.name}`;
      }
      emitLists();
      const a = logActivity({ tool: "list", label, undoable: true });
      removedLists.set(a.id, before);
      return { ok: true, activityId: a.id };
    }
    case "lists.clearDone": {
      const l = needList(params.list);
      const removed = l.items.filter((i) => i.done).length;
      if (!removed) return { list: l, removed: 0 };
      const before = { ...l, items: [...l.items] };
      l.items = l.items.filter((i) => !i.done);
      emitLists();
      const a = logActivity({ tool: "list", label: `Cleared ${removed} done from ${l.name}`, undoable: true });
      removedLists.set(a.id, before);
      return { list: l, removed, activityId: a.id };
    }
  }
  return undefined;
}
let activity = [
  { id: "ac1", at: now - 6 * min, tool: "write_file", label: "Wrote C:\\Users\\Sam\\notes\\todo.md", risk: "risky", status: "done", undoable: true, conversationId: undefined, detail: "Wrote 1.2 KB" },
  { id: "ac2", at: now - 25 * min, tool: "set_reminder", label: "Reminder: Submit the stats assignment", risk: "safe", status: "done", undoable: true },
  { id: "ac3", at: now - 2 * hour, tool: "run_powershell", label: "Cleared the temp folder", risk: "dangerous", status: "done", detail: "Removed 1,284 files (2.1 GB)" },
  { id: "ac4", at: now - 3 * hour, tool: "phone_send_sms", label: "Text to Mom", risk: "risky", status: "denied", device: "Sam's S24+" },
  { id: "ac5", at: now - day, tool: "open_app", label: "Opened Spotify", risk: "safe", status: "done" },
  { id: "ac6", at: now - day - hour, tool: "t3_start_thread", label: "Started a T3 thread in jarvis", risk: "risky", status: "error", detail: "T3 Code isn't running" },
];
const bkName = (t, kind) => `jarvis-${new Date(t).toISOString().replace(/[-:]/g, "").replace("T", "-").slice(0, 15)}-${kind}.db`;
let mockMirror = null;
let mockRestore = null;
let backups = FRESH ? [] : [0, 1, 2].map((i) => ({ name: bkName(now - i * day - 3 * hour, "daily"), at: now - i * day - 3 * hour, bytes: 41_200_000 - i * 350_000, kind: "daily" }));
let calFeeds = [{ id: "cf1", name: "School", host: "canvas.instructure.com", ok: true, lastFetchedAt: now - 5 * min, eventCount: 23 }];
const calEvents = () => {
  const t0 = new Date();
  t0.setHours(0, 0, 0, 0);
  const at = (d, h, m = 0) => t0.getTime() + d * day + h * hour + m * min;
  return [
    { id: "ev1", feedId: "cf1", title: "STAT 213 lecture", start: at(0, 10), end: at(0, 11, 15), location: "ST 140" },
    { id: "ev2", feedId: "cf1", title: "Problem set 6", start: at(0, 23, 59), due: true },
    { id: "ev3", feedId: "cf1", title: "CPSC 331 lab", start: at(1, 14), end: at(1, 16), location: "MS 239" },
    { id: "ev4", feedId: "cf1", title: "Essay draft", start: at(2, 23, 59), due: true },
    { id: "ev5", feedId: "cf1", title: "Reading week", start: at(4, 0), allDay: true },
    ...ownEvents,
    ...alarmEntries(at),
  ];
};
// Argus's own calendar (mock): New event → Add, and edits or deletes of those (core: calendar/index.ts).
let ownEvents = [];
// Alarms on the calendar (mock): what Argus set to go off, past and to come (core: alarms/calendar.ts).
let mockPhoneAlarms = [
  { id: "pa1", kind: "alarm", label: "Gym", hour: 6, minute: 45, day: 1, state: "pending" },
  { id: "pa2", kind: "alarm", label: "", hour: 7, minute: 0, day: -1, state: "fired" },
  { id: "pa3", kind: "timer", label: "Pasta", hour: 19, minute: 12, day: -1, state: "fired" },
  { id: "pa4", kind: "alarm", label: "Flight", hour: 4, minute: 30, day: 3, state: "cancelled" },
];
const ALARM_WORD = { reminder: "Reminder", timer: "Timer", routine: "Routine", call: "Call", "phone-alarm": "Phone alarm", "phone-timer": "Phone timer" };
const alarmEntry = (info, start, notes) => {
  const word = ALARM_WORD[info.kind];
  const label = info.label && info.label.toLowerCase() !== word.toLowerCase() ? `: ${info.label}` : "";
  const st = info.state === "cancelled" ? " (cancelled)" : info.state === "missed" ? " (missed)" : "";
  return { id: `alarm:${info.id}:${start}`, feedId: "alarms", title: `${word}${label}${st}`, start, end: start, source: "feed", calendarName: "Alarms & reminders", alarm: info, ...(notes ? { notes } : {}) };
};
function alarmEntries(at) {
  const out = [];
  for (const t of timers) {
    if (!t.dueAt || t.context || t.place) continue;
    const kind = t.call ? "call" : t.kind;
    out.push(alarmEntry({ kind, id: t.id, label: t.label, state: t.paused ? "paused" : "pending", ...(t.repeat ? { repeat: `every ${t.repeat.freq === "weekdays" ? "weekday" : t.repeat.freq === "daily" ? "day" : "week"} at ${t.repeat.time}` } : {}) }, t.dueAt, t.call ? `Argus phones you: ${t.call.purpose}` : t.prompt ? `Argus runs: ${t.prompt}` : undefined));
  }
  // History: a reminder that went off this morning, one that was missed, one cancelled.
  out.push(alarmEntry({ kind: "reminder", id: "tmh1", label: "Call the bank", state: "fired" }, at(0, 9, 30)));
  out.push(alarmEntry({ kind: "reminder", id: "tmh2", label: "Water the plants", state: "missed" }, at(-1, 18)));
  out.push(alarmEntry({ kind: "reminder", id: "tmh3", label: "Book the MOT", state: "cancelled" }, at(1, 12)));
  for (const a of mockPhoneAlarms) {
    const kind = a.kind === "timer" ? "phone-timer" : "phone-alarm";
    const notes = `${a.kind === "timer" ? "A 10 min timer" : "An alarm"} in the clock app on Sam's S24+. It rings only on the phone.`;
    out.push(alarmEntry({ kind, id: a.id, label: a.label, state: a.state, device: "Sam's S24+" }, at(a.day, a.hour, a.minute), notes));
  }
  return out;
}
let lights = { provider: "aidot", signedIn: false, devices: [] };
const MOCK_PRESETS = [
  { id: "bright", name: "Bright", builtIn: true, look: { on: true, brightness: 100, colorTemp: 5000 } },
  { id: "focus", name: "Focus", builtIn: true, look: { on: true, brightness: 90, colorTemp: 5600 } },
  { id: "relax", name: "Relax", builtIn: true, look: { on: true, brightness: 45, colorTemp: 2700 } },
  { id: "movie", name: "Movie", builtIn: true, look: { on: true, brightness: 12, colorTemp: 2400 } },
  { id: "night", name: "Night light", builtIn: true, look: { on: true, brightness: 3, colorTemp: 2200 } },
  { id: "off", name: "All off", builtIn: true, look: { on: false } },
];
let savedPresets = [
  { id: "p_demo", name: "Gaming", lights: [{ id: "l1", name: "Desk", on: true, brightness: 70, color: "#7c4dff" }, { id: "l2", name: "Shelf", on: true, brightness: 60, color: "#00e5ff" }, { id: "l3", name: "Ceiling", on: false }] },
];
const mockLights = () => ({
  provider: "aidot",
  signedIn: true,
  account: "sa***@example.com",
  devices: [
    { id: "l1", name: "Desk lamp", room: "Bedroom", online: true, on: false, brightness: 60, colorTemp: 3000, colorTempRange: [2700, 6500], supportsColor: false },
    { id: "l2", name: "Ceiling", room: "Bedroom", online: true, on: false, brightness: 80, colorTemp: 4000, colorTempRange: [2700, 6500], color: "#ffd8a8", supportsColor: true },
    { id: "l3", name: "Hall", room: "Hallway", online: false, on: false, unreachableSince: Date.now() - 4 * 86_400_000 },
  ],
});

const providers = [
  {
    id: "local",
    label: "Local",
    available: true,
    detail: "llama-server on RTX 4070 Ti SUPER",
    models: [{ id: "qwen3.6-35b-a3b", label: "Qwen3.6 35B A3B", tier: "standard", installed: !FRESH, sizeBytes: 21_400_000_000, recommended: true }],
  },
  {
    id: "ollama",
    label: "Ollama",
    available: true,
    detail: "Ollama 0.40.16",
    models: [
      { id: "gemma4:12b-it-q4_K_M", label: "Gemma 4 12B", tier: "standard", installed: true, sizeBytes: 8_000_000_000 },
      { id: "qwen3.5:2b-q4_K_M", label: "Qwen3.5 2B (fast)", tier: "standard", installed: !FRESH, sizeBytes: 1_900_000_000 },
      { id: "gpt-oss:20b", label: "gpt-oss 20B", tier: "standard", installed: false, sizeBytes: 14_000_000_000 },
    ],
  },
  {
    id: "claude",
    label: "Claude Code",
    available: true,
    plan: "Claude Pro",
    detail: "Signed in as sam@…",
    models: [
      { id: "claude-opus-5-5", label: "Claude Opus 5.5", tier: "frontier" },
      { id: "claude-fable-5-2", label: "Claude Fable 5.2", tier: "frontier" },
      { id: "claude-sonnet-5-5", label: "Claude Sonnet 5.5", tier: "standard" },
      { id: "claude-haiku-5-5", label: "Claude Haiku 5.5", tier: "standard" },
    ],
  },
  {
    id: "codex",
    label: "Codex",
    available: false,
    detail: "Run `codex login` to connect",
    models: [
      { id: "gpt-6.1-terra", label: "GPT-6.1 Terra", tier: "frontier" },
      { id: "gpt-6.3-astra", label: "GPT-6.3 Astra", tier: "frontier" },
      { id: "gpt-6.2-sol", label: "GPT-6.2 sol", tier: "frontier" },
      { id: "gpt-6.2-terra", label: "GPT-6.2 terra", tier: "frontier" },
    ],
  },
];

let setup = {
  ollama: "ready",
  llm: FRESH ? "missing" : "ready",
  models: [
    { id: "qwen3.5:2b-q4_K_M", state: FRESH ? "missing" : "ready" },
    { id: "embeddinggemma-2:270m-q8_0-text", state: FRESH ? "missing" : "ready" },
  ],
  voiceModels: [
    { id: "kws", label: "Wake word (Hey Argus)", state: FRESH ? "missing" : "ready" },
    { id: "parakeet", label: "Speech recognition (Parakeet)", state: FRESH ? "missing" : "ready" },
    { id: "tts", label: "Google voice (Chirp 3: HD)", state: FRESH ? "missing" : "ready" },
  ],
  claude: !FRESH,
  codex: false,
  claudeInstalled: !FRESH,
  codexInstalled: true,
  helpers: !FRESH,
  t3: true,
  onboarded: !FRESH,
};

// A gaming laptop in --fresh mode (small model recommended), the reference desktop otherwise.
const hardware = FRESH
  ? {
      gpu: { name: "NVIDIA GeForce RTX 4060 Laptop GPU", vendor: "nvidia", vramMiB: 8188 },
      ramMiB: 16_064,
      cpu: "Intel Core i7-13650HX",
      threads: 20,
      freeDiskMiB: 211_000,
      recommended: "small",
      tiers: [
        { id: "large", label: "Qwen3.6 35B (large)", downloadBytes: 24_166_357_000, installed: false, fits: false, note: "Needs an NVIDIA graphics card with 12 GB or more and 32 GB of RAM." },
        { id: "small", label: "Qwen3.5 9B (small)", downloadBytes: 6_435_847_000, installed: false, fits: true, note: "Runs on your GeForce RTX 4060 Laptop GPU. Quick and private, but noticeably less capable than Claude or GPT." },
      ],
    }
  : {
      gpu: { name: "NVIDIA GeForce RTX 4070 Ti SUPER", vendor: "nvidia", vramMiB: 16376 },
      ramMiB: 32_535,
      cpu: "Intel Core i7-14700F",
      threads: 28,
      freeDiskMiB: 28_194,
      recommended: "large",
      tiers: [
        { id: "large", label: "Qwen3.6 35B (large)", downloadBytes: 0, installed: true, fits: true, note: "Fast on your GeForce RTX 4070 Ti SUPER, handles everyday tasks well, and works offline." },
        { id: "small", label: "Qwen3.5 9B (small)", downloadBytes: 0, installed: true, fits: true, note: "Runs on your GeForce RTX 4070 Ti SUPER. Quick and private, but noticeably less capable than Claude or GPT." },
      ],
    };

async function simulateConnect(provider) {
  const installedKey = provider === "claude" ? "claudeInstalled" : "codexInstalled";
  if (!setup[installedKey]) {
    setup.connect = { provider, phase: "installing" };
    broadcast("setup.status", setup);
    await sleep(2500);
    setup[installedKey] = true;
  }
  setup.connect = { provider, phase: "signing-in", detail: "Finish signing in in your browser." };
  broadcast("setup.status", setup);
  await sleep(3500);
  setup[provider] = true;
  delete setup.connect;
  broadcast("setup.status", setup);
}

async function simulateLlm(tier) {
  const files = (tier === "large"
    ? [["llama-cuda", "llama.cpp (NVIDIA)", 363_881_254], ["cudart", "CUDA runtime", 391_443_627], ["qwen36-35b", "Qwen3.6 35B-A3B", 17_730_509_792], ["qwen35-9b", "Qwen3.5 9B", 5_680_522_464]]
    : [["llama-cuda", "llama.cpp (NVIDIA)", 363_881_254], ["cudart", "CUDA runtime", 391_443_627], ["qwen35-9b", "Qwen3.5 9B", 5_680_522_464]]
  ).map(([id, label, bytes]) => ({ id, label, bytes, done: 0, state: "waiting" }));
  setup.llmDownload = { tier, files };
  for (const f of files) {
    f.state = "downloading";
    for (let p = 0; p <= 1.0001; p += 0.06 + Math.random() * 0.05) {
      f.done = Math.round(Math.min(1, p) * f.bytes);
      broadcast("setup.status", setup);
      await sleep(300);
    }
    f.state = "ready";
    f.done = f.bytes;
  }
  setup.llm = "idle";
  broadcast("setup.status", setup);
}

const voices = [
  ["bm_george", "George", "british", "male"],
  ["bm_lewis", "Lewis", "british", "male"],
  ["bm_daniel", "Daniel", "british", "male"],
  ["bm_fable", "Fable", "british", "male"],
  ["bf_emma", "Emma", "british", "female"],
  ["bf_isabella", "Isabella", "british", "female"],
  ["bf_alice", "Alice", "british", "female"],
  ["bf_lily", "Lily", "british", "female"],
  ["am_michael", "Michael", "american", "male"],
  ["am_adam", "Adam", "american", "male"],
  ["am_onyx", "Onyx", "american", "male"],
  ["af_heart", "Heart", "american", "female"],
  ["af_bella", "Bella", "american", "female"],
  ["af_nova", "Nova", "american", "female"],
].map(([id, label, accent, gender]) => ({ id, label, accent, gender }));

// ───────── Briefing widgets — mirrors core/src/briefing.ts gatherBriefingFull() ─────────
/** A WeatherVisual like core/src/tools/web/weather.ts weatherWidget(): a cold November day in Calgary, rain mid-afternoon. */
function mockWeather() {
  const h0 = process.env.MOCK_WX_HOUR ? Number(process.env.MOCK_WX_HOUR) : new Date().getHours();
  const label = (h) => `${h % 12 || 12}${h < 12 ? "am" : "pm"}`;
  // °C by hour of day: coldest before dawn, a high of 6 around 2pm.
  const tempAt = (h) => Math.round(-4 + 10 * Math.max(0, Math.sin(((h - 8) / 12) * Math.PI)) - (h < 8 ? (8 - h) * 0.15 : 0));
  const codeAt = (h) => (h >= 13 && h <= 15 ? 61 : (h >= 11 && h < 13) || (h >= 16 && h <= 19) ? 3 : h >= 8 && h < 11 ? 2 : 0);
  const rainAt = (h) => ({ 12: 20, 13: 50, 14: 70, 15: 45, 16: 20 })[h] ?? 0;
  const isDay = (h) => h >= 8 && h < 17;
  const hours = Array.from({ length: 12 }, (_, i) => {
    const h = (h0 + i) % 24;
    const p = rainAt(h);
    return { time: i === 0 ? "Now" : label(h), temp: tempAt(h), code: codeAt(h), isDay: isDay(h), ...(p ? { precip: p } : {}) };
  });
  const dayName = (k) => new Date(Date.now() + k * day).toLocaleDateString("en-US", { weekday: "short" });
  const c = codeAt(h0);
  return {
    kind: "weather",
    place: "Calgary, Alberta",
    unit: "°C",
    now: { temp: tempAt(h0), feels: tempAt(h0) - 5, code: c, isDay: isDay(h0), condition: { 0: isDay(h0) ? "Clear sky" : "Clear", 2: "Partly cloudy", 3: "Overcast", 61: "Light rain" }[c], humidity: 64, wind: "18 km/h" },
    today: { high: 6, low: -5, precipChance: 70, sunrise: "7:58am", sunset: "4:41pm", rain: "Rain likely 1pm–3pm (max 70%)" },
    hours,
    days: [
      { day: dayName(1), high: 9, low: -2, code: 1, precipChance: 0 },
      { day: dayName(2), high: 3, low: -7, code: 71, precipChance: 60 },
      { day: dayName(3), high: -1, low: -11, code: 0, precipChance: 0 },
    ],
    caption: "Open-Meteo",
  };
}

/** The briefing's widgets as preset tool calls, in core's order (weather, today, due, coming up, agents, news). */
function briefingWidgets() {
  const clock = (ms) => new Date(ms).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  const dayAndClock = (ms) => {
    const d = new Date(ms);
    const t = new Date();
    const tm = new Date(t.getFullYear(), t.getMonth(), t.getDate() + 1);
    if (d.toDateString() === t.toDateString()) return clock(ms);
    return `${d.toDateString() === tm.toDateString() ? "Tomorrow" : d.toLocaleDateString("en-US", { weekday: "short" })} ${clock(ms)}`;
  };
  const t0 = new Date();
  t0.setHours(0, 0, 0, 0);
  const at = (d, h, m = 0) => t0.getTime() + d * day + h * hour + m * min;
  const upcoming = sortedTimers().filter((t) => t.kind !== "timer" || t.dueAt - Date.now() > 60_000);
  const v = [
    ["briefing_weather", "Weather", mockWeather()],
    [
      "briefing_calendar",
      "Today",
      {
        kind: "timeline",
        title: "Today",
        items: [
          { date: clock(at(0, 9, 30)), title: "Standup", detail: "Google Meet" },
          { date: clock(at(0, 10)), title: "STAT 213 lecture", detail: "ST 140" },
          { date: clock(at(0, 12, 30)), title: "Lunch with Priya", detail: "Monogram, Kensington" },
          { date: clock(at(0, 16)), title: "Dentist", detail: "Kensington Dental" },
        ],
      },
    ],
    [
      "briefing_deadlines",
      "Due soon",
      {
        kind: "timeline",
        title: "Due soon",
        items: [
          { date: dayAndClock(at(0, 23, 59)), title: "Problem set 6" },
          { date: dayAndClock(at(2, 23, 59)), title: "Essay draft" },
        ],
      },
    ],
    ["briefing_reminders", "Coming up", { kind: "timeline", title: "Coming up", items: upcoming.map((t) => ({ date: dayAndClock(t.dueAt), title: t.label, ...(t.repeat ? { detail: "Every weekday at 07:30" } : {}) })) }],
    [
      "briefing_agents",
      "Coding agents",
      {
        kind: "table",
        title: "Coding agents",
        columns: ["Thread", "Project", "Status"],
        rows: [
          ["Migrate blog to content collections", "website", "Needs you"],
          ["Desktop app: Tauri shell and overlay", "jarvis", "Running"],
          ["Core: voice pipeline", "jarvis", "Running"],
          ["Android: pairing and QR scanner", "jarvis", "Finished"],
        ],
      },
    ],
    [
      "briefing_calendar-changes",
      "Calendar changes",
      { kind: "card", title: "Calendar changes since your last briefing", body: "New: \"Dentist\" Tomorrow 3:00 PM at 12 Example St.\nMoved: \"Study group\" from 4:00 PM to 6:00 PM.\nGone from the calendar: \"Lab safety talk\" (was Fri 9:00 AM)." },
    ],
    [
      "briefing_news",
      "News",
      {
        kind: "card",
        title: "News for you",
        subtitle: "You follow Calgary Flames, Space",
        links: [
          { label: "Bank of Canada holds its key rate at 2.25% as inflation cools", url: "https://example.com/news/mock1", detail: "BBC News, CBC, The Guardian · 2h ago · a top story across 3 outlets" },
          { label: "Artemis IV crew named for the first lunar Gateway docking", url: "https://example.com/news/mock2", detail: "Ars Technica, NASA · 5h ago · because you follow Space" },
          { label: "Calgary Flames beat Edmonton 4–2 in the Battle of Alberta", url: "https://example.com/news/mock3", detail: "Sportsnet · 9h ago · because you follow Calgary Flames" },
          { label: "Calgary council approves the Green Line extension", url: "https://example.com/news/mock4", detail: "Calgary Herald · 6h ago · news from Calgary" },
        ],
      },
    ],
  ];
  return v.map(([name, label, visual], i) => ({ id: `briefing_${i}`, name, label, args: {}, status: "done", visual }));
}
const BRIEFING_REPLY =
  "Good morning, sir. It's a crisp **−4 °C** in Calgary, climbing to 6 with rain likely early this afternoon, so take an umbrella to the dentist at four.\n\nStandup is at half nine, then your STAT lecture and lunch with Priya. **Problem set 6** is due tonight, and the essay draft the day after tomorrow.\n\nIn T3 Code, the blog migration in *website* is waiting for your approval, and two *jarvis* threads are still running.\n\nAnd in the news: the Bank of Canada held rates, and the Flames beat Edmonton four–two.";

let mockBrave = false;
const conversations = new Map(); // id -> { summary, messages }
function seedConversation(title, ageMs, provider, model, turns) {
  const id = randomUUID();
  const t0 = now - ageMs;
  const messages = [];
  turns.forEach(([role, text, extra], i) => {
    messages.push({ id: randomUUID(), conversationId: id, role, text, createdAt: t0 + i * 9000, ...(role === "assistant" ? { provider, model } : { source: "desktop-text" }), ...extra });
  });
  conversations.set(id, {
    // Like core 1.5: a chat on the default model follows the default; one on another model was picked (pinned).
    summary: { id, title, createdAt: t0, updatedAt: t0 + turns.length * 9000, provider, model, messageCount: messages.length, settledAt: null, pinned: !(provider === settings.provider && model === settings.model) },
    messages,
  });
}

if (!EMPTY) {
  seedConversation("Morning briefing", 2 * hour, "local", "qwen3.6-35b-a3b", [
    ["user", "Briefing, please.", { source: "system" }],
    ["assistant", BRIEFING_REPLY, { toolCalls: briefingWidgets() }],
  ]);
  seedConversation("Clean up Downloads folder", 5 * hour, "claude", "claude-opus-5-5", [
    ["user", "Can you clear out installers older than a month from my Downloads?"],
    [
      "assistant",
      "Done. I removed **14 installers** older than 30 days, freeing **6.2 GB**. The three newest (Ollama, T3 Code nightly, Steam) are still there in case you need to reinstall.",
      { toolCalls: [
        { id: "d", name: "find_files", label: "Found 17 installers", args: {}, status: "done", result: "17 files, 6.9 GB" },
        { id: "e", name: "run_powershell", label: "Deleted 14 old installers", args: {}, status: "done", result: "Removed 14 files" },
      ] },
    ],
  ]);
  seedConversation("Rust ring buffer question", 1 * day + 3 * hour, "claude", "claude-sonnet-5-5", [
    ["user", "What's the simplest lock-free SPSC ring buffer crate for an audio callback?"],
    ["assistant", "Use **`ringbuf`**. Split it once into a producer and consumer, move the producer into the cpal callback, and only call `push_slice` there:\n\n```rust\nlet rb = HeapRb::<f32>::new(48_000);\nlet (mut prod, mut cons) = rb.split();\n// in the callback\nprod.push_slice(data);\n```\n\nNo allocation, no locks, and `pop_slice` on the worker thread drains it."],
  ]);
  seedConversation("Dinner reservation reminder", 2 * day, "local", "qwen3.6-35b-a3b", [
    ["user", "Remind me Friday at 5 to book dinner for Saturday", { source: "desktop-voice" }],
    ["assistant", "Reminder set for Friday at 5 pm, sir: book dinner for Saturday.", { toolCalls: [{ id: "f", name: "set_reminder", label: "Reminder for Fri 5:00 pm", args: {}, status: "done" }] }],
  ]);
  seedConversation("Why is the PC fan loud", 4 * day, "local", "qwen3.6-35b-a3b", [
    ["user", "Why is my fan so loud right now?"],
    ["assistant", "The GPU is at 92% from **Ollama** holding a model warm while also generating, and Chrome is using 18% CPU across 41 tabs. It should settle within a minute once the reply finishes.", { toolCalls: [{ id: "g", name: "system_status", label: "Checked system status", args: {}, status: "done" }] }],
  ]);
  seedConversation("Kokoro vs Supertonic", 9 * day, "claude", "claude-opus-5-5", [
    ["user", "Is Supertonic worth switching to from Kokoro?"],
    ["assistant", "Not for you yet. Supertonic is faster on CPU, but Kokoro's British voices (George and Lewis) are the reason the butler persona sounds right."],
  ]);
  seedConversation("Flight to Vancouver", 21 * day, "local", "gemma4:12b-it-q4_K_M", [
    ["user", "Find a Friday evening flight to Vancouver"],
    ["assistant", "I can search, but booking needs you. The 6:40 pm WestJet looks best."],
  ]);
}

let memories = EMPTY
  ? []
  : [
      ["Sam prefers metric units and 24-hour time on the desktop", "preference", "explicit", 30],
      ["Works on the Argus project in ~/.t3/projects/jarvis", "project", "auto", 1],
      ["The Garden renovation project is waiting on Megan's quote for the decking", "project", "auto", 2],
      ["Planning the Garden renovation with Megan, aiming for May", "project", "explicit", 9],
      ["Takes his coffee black, no sugar", "preference", "explicit", 12],
      ["Sister is Megan; birthday is March 14", "person", "explicit", 40],
      ["Has an RTX 4070 Ti SUPER with 16 GB VRAM", "fact", "auto", 3],
      ["Prefers British English spelling in written replies", "preference", "auto", 6],
      ["Galaxy S24 is his phone; usually on Tailscale", "fact", "auto", 2],
      ["Works at Initech as a designer", "fact", "auto", 1, { origin: "after Argus read an email", replaced: "Works at Acme as a designer" }],
      ["Wants the morning briefing to skip sports unless the Flames played", "preference", "explicit", 8],
      ["Garage door code is in 1Password, not to be spoken aloud", "note", "explicit", 50],
    ].map(([text, kind, source, ageDays, extra]) => ({ id: randomUUID(), text, kind, source, createdAt: now - ageDays * day, lastUsedAt: now - day, ...(extra ?? {}) }));

// ADDITIVE (knowledge, learning): the file index and study decks (Settings → My files, Study; Memory → Projects).
let fileIndex = {
  state: EMPTY ? "off" : "indexing",
  folders: EMPTY ? [] : [{ path: "C:\\Users\\you\\Documents", exists: true, files: 1284 }],
  exclude: EMPTY ? [] : ["Archive", "*.csv"],
  suggested: ["C:\\Users\\you\\Desktop"].concat(EMPTY ? ["C:\\Users\\you\\Documents"] : []),
  files: EMPTY ? 0 : 1284,
  chunks: EMPTY ? 0 : 9320,
  embedded: EMPTY ? 0 : 7400,
  queued: EMPTY ? 0 : 37,
  failed: EMPTY ? 0 : 3,
  keywordOnly: false,
  lastScanAt: now - 40 * 60_000,
  current: EMPTY ? undefined : "C:\\Users\\you\\Documents\\Lease 2026.pdf",
  bytes: EMPTY ? 0 : 61_800_000,
  ...(EMPTY ? {} : { ocr: true, onlineOnly: 214 }),
};
let decks = EMPTY
  ? []
  : [
      { id: "deck_1", name: "Spanish verbs", source: "topic", cards: 40, due: 12, learned: 18, createdAt: now - 9 * day, lastStudiedAt: now - day, nextDue: now - 3600_000 },
      { id: "deck_2", name: "Biology: cells", source: "file: C:\\Users\\you\\Documents\\bio notes.md", cards: 22, due: 0, learned: 9, createdAt: now - 3 * day, lastStudiedAt: now - 2 * 3600_000, nextDue: now + 2 * day },
    ];
// Like core/src/memory/projects.ts, much simplified: a quoted name or a known one, and the newest status word.
const MOCK_STATUS = [
  ["done", /\b(finished|done|shipped)\b/i],
  ["blocked", /\b(blocked|stuck|waiting (on|for))\b/i],
  ["paused", /\b(paused|on hold)\b/i],
  ["active", /\b(working on|planning|in progress|building)\b/i],
];
const projectsOf = () => {
  const groups = new Map();
  for (const m of [...memories].sort((a, b) => b.createdAt - a.createdAt)) {
    if (m.kind !== "project") continue;
    const name = m.text.match(/[“"]([^”"]{2,40})[”"]/)?.[1] ?? (/Argus/.test(m.text) ? "Argus" : /Garden/.test(m.text) ? "Garden renovation" : m.text.slice(0, 30));
    const g = groups.get(name) ?? { name, items: [] };
    g.items.push(m);
    groups.set(name, g);
  }
  return [...groups.values()].map((g) => {
    let status = "active";
    for (const m of g.items) {
      const hit = MOCK_STATUS.find(([, re]) => re.test(m.text));
      if (hit) {
        status = hit[0];
        break;
      }
    }
    const people = [...new Set(g.items.flatMap((m) => m.text.match(/\b(Megan|Sam)\b/g) ?? []))];
    return { name: g.name, status, people, memoryIds: g.items.map((m) => m.id), notes: g.items.map((m) => m.text), updatedAt: Math.max(...g.items.map((m) => m.createdAt)) };
  });
};

let devices = EMPTY
  ? []
  : [
      { id: "s24", name: "Sam's S24", kind: "android", appVersion: "1.0.0", updateWaiting: "1.11.0", pairedAt: now - 12 * day, lastSeenAt: now - 4 * min, online: true },
      ...(SATELLITE ? [{ id: "lap", name: "Sam-Laptop", kind: "pc", appVersion: "1.10.2", updateWaiting: "1.11.0", pairedAt: now - 30 * day, lastSeenAt: now, online: true }] : []),
    ];

const t3 = EMPTY
  ? []
  : [
      { id: "t1", projectId: "p1", projectName: "jarvis", title: "Desktop app: Tauri shell and overlay", status: "running", updatedAt: now - 2 * min, lastMessage: "Implementing the cpal capture worker and resampler" },
      { id: "t2", projectId: "p1", projectName: "jarvis", title: "Core: voice pipeline", status: "running", updatedAt: now - 6 * min, lastMessage: "Wiring Silero VAD endpointing into the STT queue" },
      { id: "t3", projectId: "p2", projectName: "website", title: "Migrate blog to content collections", status: "waiting", updatedAt: now - 40 * min, lastMessage: "Ready to run the migration script. Approve to continue?" },
      { id: "t4", projectId: "p1", projectName: "jarvis", title: "Android: pairing and QR scanner", status: "idle", updatedAt: now - 3 * hour, lastMessage: "Pairing flow complete; all tests pass." },
      { id: "t5", projectId: "p2", projectName: "website", title: "Fix footer links on mobile", status: "error", updatedAt: now - 1 * day, lastMessage: "Build failed: Cannot find module '@/components/Footer'" },
    ];

let voiceState = settings.voice.enabled ? "idle" : "off";
let enrolled = false;
/** Always-on listening: voice.alwaysOn, /mock/alwayson?on=1|0. */
let alwaysOn = false;
/** How often voice.alwaysOn switched it, for the shot script's long-press check (/mock/alwayson reports it). */
let alwaysOnSwitches = 0;
/** voice.listen calls (a click on the sphere), to tell a click from a long press. */
let listenCount = 0;
let pinnedVoice = null;
let pinTimer = null;
let lastTranscript = null;
const pendingConfirms = new Map(); // confirmId -> resolve
let mockGrants = [
  { name: "write_file", label: "Write file", grantedAt: Date.now() - 3 * 86400_000 },
  { name: "lights_set", label: "Lights set", grantedAt: Date.now() - 20 * 86400_000 },
];

// ───────────────────────── Transport ─────────────────────────

const clients = new Set();
const audioOut = new Set();

function send(ws, msg) {
  if (ws.readyState === 1) ws.send(JSON.stringify(msg));
}
// ── voice agent: fact-check, read-aloud, a call on hold (all pretend) ──
let factCheck = { active: false, heardSeconds: 0, checked: 0, checking: 0, claims: [] };
let readAloud = { active: false };
let mockCall = null;
const MOCK_CLAIMS = [
  { id: "fc1", claim: "The Great Wall of China can be seen from the Moon with the naked eye.", verdict: "false", note: "Astronauts say it can't be seen from the Moon; even from low orbit it is barely visible.", sources: [{ title: "Example Encyclopedia: Great Wall", url: "https://example.com/great-wall" }, { title: "Example Space Agency FAQ", url: "https://example.com/space-faq" }], heardAt: Date.now() - 60_000 },
  { id: "fc2", claim: "Bananas grow on trees.", verdict: "misleading", note: "The banana plant is a giant herb; its 'trunk' is rolled leaves.", sources: [{ title: "Example Botany", url: "https://example.com/banana" }], heardAt: Date.now() - 30_000 },
  { id: "fc3", claim: "The new bridge cost 40 million dollars.", verdict: "unverified", note: "No source found for the cost.", sources: [], heardAt: Date.now() - 10_000 },
];
function setFactCheck(on, claims) {
  factCheck = on
    ? { active: true, startedAt: Date.now(), endsAt: Date.now() + 30 * 60_000, topic: "the debate", heardSeconds: 95, checked: 7, checking: 1, claims: MOCK_CLAIMS.slice(0, claims) }
    : { active: false, heardSeconds: 95, checked: 7, checking: 0, claims: MOCK_CLAIMS.slice(0, claims) };
  broadcast("factcheck.state", factCheck);
  return factCheck;
}
function broadcast(ev, data) {
  if (ev === "conversation.updated") data = pub(data);
  // Always-on listening (1.14) rides on every voice.state, as in core.
  if (ev === "voice.state") data = { ...data, alwaysOn };
  for (const ws of clients) send(ws, { t: "ev", ev, data });
}
/** Computer use (core's ComputerUse.state()): null when no task runs; changes go out as `computer.state`. */
let computerState = null;
/** Why computer.stop ended the running mock task (its loop stops at the next step), or null. */
let computerStopped = null;
function setComputer(s) {
  computerState = s;
  broadcast("computer.state", s ?? { active: false, task: "", phase: "thinking", steps: 0, stopKey: "Ctrl+Alt+End" });
}
/** A browser job (core's BrowserJobs.state(): BrowserJobState, or null when none runs); changes go out as `browser.job`. */
let browserJob = null;
/** Why browser.stop ended the running mock job (its loop stops at the next step), or null. */
let browserStopped = null;
/** A turn's browser_task loop is running (it clears the job itself when it ends). */
let browserLoopOn = false;
/** /mock/browser?stopFails=1: browser.stop answers with an error, as when the PC can't be reached (a phone says so). */
let browserStopFails = false;
function setBrowserJob(s) {
  browserJob = s;
  // Core sends null itself when the last job ends (BrowserJobs.emit), not an inactive state.
  if (!NO_BROWSER_JOB) broadcast("browser.job", s);
}
const wall = createWallMock({ emit: (ws, ev, data) => send(ws, { t: "ev", ev, data }) });
/** A summary as core 1.5 reports it: an unpinned chat shows the default model (what answers next). */
// --many: a long history (180 older chats) for paging past the first 100 and for search.
if (!EMPTY && flag("many")) {
  const TOPICS = [
    ["Physics problem set", "Can you check my answer for the inclined plane question? I got 4.2 m/s for the block at the bottom.", "Close: with friction μ = 0.2 the block reaches **3.9 m/s**. You dropped the friction term in the energy balance; the work against friction is μ·m·g·cos θ·d."],
    ["Pasta for four", "What can I make tonight with spinach, garlic, lemon and a box of orecchiette?", "Orecchiette with garlicky spinach: brown four cloves of garlic in olive oil, wilt the spinach, toss with the pasta, lemon zest, a splash of pasta water and parmesan. Twenty minutes."],
    ["Router keeps dropping", "The Wi-Fi drops every evening around nine, any idea why?", "Probably channel congestion when the neighbours get home. Your router is on channel 6 with eleven other networks. Switch the 2.4 GHz band to channel 1 or move devices to 5 GHz."],
    ["Essay outline: Gatsby", "Help me outline an essay on the green light in The Great Gatsby.", "Three parts: the light as Gatsby's longing for Daisy, as the American Dream receding, and its quiet disappearance once he meets her again. Close on the final paragraph's boats against the current."],
    ["Budget for October", "How much did I spend on groceries and takeout this month?", "Groceries came to 312 and takeout to 148. Takeout is up 40 percent on September, mostly Friday nights."],
    ["Gym routine", "Build me a three day split I can do in 45 minutes.", "Day one push, day two pull, day three legs. Each: two compound lifts for four sets, then two accessories for three sets. Keep rests under ninety seconds to fit 45 minutes."],
    ["Car service booking", "When is the car due for its next service?", "The last service was in March at 48,200 km. At your pace you'll hit the 10,000 km interval around mid-December."],
    ["Spanish vocab drill", "Quiz me on ten kitchen words in Spanish.", "Here we go: cuchillo, tenedor, cuchara, olla, sartén, horno, nevera, fregadero, taza, plato. Tell me the English for each."],
    ["Tax return questions", "Can I claim my home office if I'm a student with a part-time job?", "Only if your employer requires you to work from home and signs the form. Tuition credits are the bigger win for you this year."],
    ["Plant watering schedule", "How often should I water the fiddle leaf fig in winter?", "About every ten to fourteen days in winter, when the top two inches of soil are dry. Less light means it drinks less."],
  ];
  for (let i = 0; i < 180; i++) {
    const [title, ask, answer] = TOPICS[i % TOPICS.length];
    const round = Math.floor(i / TOPICS.length);
    seedConversation(round ? `${title} (${round + 1})` : title, 30 * day + i * 19 * hour, i % 3 ? "claude" : "local", i % 3 ? "claude-opus-5-5" : "qwen3.6-35b-a3b", [
      ["user", ask, i % 4 === 0 ? { source: "desktop-voice" } : undefined],
      ["assistant", answer],
      ["user", round % 2 ? "Thanks, that's clear." : "Perfect, add that to my notes."],
      ["assistant", "Done, sir."],
    ]);
  }
}

// ── conversations.search (like core 1.7: every word as a prefix, best message's snippet) ──
const fold = (t) => t.normalize("NFD").replace(/\p{M}+/gu, "").toLowerCase();
const WORDS = /[\p{L}\p{N}]+/gu;
function mockSnippet(text, terms, width = 160) {
  const t = text.replace(/\*\*|__|`+/g, "").replace(/\s+/g, " ").trim();
  const all = [...t.matchAll(WORDS)].filter((m) => terms.some((q) => fold(m[0]).startsWith(q))).map((m) => [m.index, m.index + m[0].length]);
  const first = all[0]?.[0] ?? 0;
  let start = 0;
  let end = t.length;
  if (t.length > width) {
    start = Math.max(0, Math.min(first - Math.floor(width * 0.3), t.length - width));
    end = Math.min(t.length, start + width);
    if (start > 0) {
      const sp = t.indexOf(" ", start);
      if (sp >= 0 && sp < first) start = sp + 1;
    }
    if (end < t.length) {
      const sp = t.lastIndexOf(" ", end);
      if (sp > Math.max(start, first)) end = sp;
    }
  }
  const pre = start > 0 ? "…" : "";
  return {
    text: pre + t.slice(start, end) + (end < t.length ? "…" : ""),
    ranges: all.filter(([a, b]) => a >= start && b <= end).map(([a, b]) => [a - start + pre.length, b - start + pre.length]),
  };
}
function mockSearch(query, limit = 20, offset = 0) {
  const terms = [...new Set([...String(query).matchAll(WORDS)].map((m) => fold(m[0])))].slice(0, 8);
  if (!terms.length) return [];
  const has = (text) => {
    const words = [...text.matchAll(WORDS)].map((m) => fold(m[0]));
    return terms.every((q) => words.some((w) => w.startsWith(q)));
  };
  const out = [];
  for (const c of conversations.values()) {
    const msgs = c.messages.filter((m) => (m.role === "user" || m.role === "assistant") && m.source !== "system" && has(m.text));
    const titleMatch = c.summary.title !== "New conversation" && has(c.summary.title);
    if (!msgs.length && !titleMatch) continue;
    const best = msgs.sort((a, b) => a.text.length - b.text.length)[0];
    const age = (Date.now() - c.summary.updatedAt) / day;
    const score = (msgs.length ? 5 : 0) + (titleMatch ? 3 : 0) + Math.log1p(msgs.length);
    out.push({
      score: score / Math.sqrt(1 + age / 30),
      hit: {
        conversation: pub(c.summary),
        titleMatch,
        matches: msgs.length,
        ...(best ? { messageId: best.id, role: best.role, snippet: mockSnippet(best.text, terms) } : {}),
      },
    });
  }
  return out.sort((a, b) => b.score - a.score).slice(offset, offset + limit).map((x) => x.hit);
}

function pub(summary) {
  return summary.pinned === false ? { ...summary, provider: settings.provider, model: settings.model } : summary;
}

// ── 1.5: per-chat queue of messages sent while a reply streams; active turns (for Stop) ──
const activeTurns = new Map(); // conversationId -> { aborted }
const queues = new Map(); // conversationId -> [{ view, params, assistantId }]
const queueItems = (cid) => (queues.get(cid) ?? []).map((q) => q.view);
const emitQueue = (cid) => broadcast("chat.queue", { conversationId: cid, items: queueItems(cid) });
// Like core: a message restored from a backup (view.held) never sends by itself and doesn't make new ones wait;
// only chat.queueRelease puts it back in the sending order (at the end).
function mustQueue(cid) {
  const t = activeTurns.get(cid);
  return !!queues.get(cid)?.some((q) => !q.view.held) || (!!t && !t.aborted);
}
function drain(cid) {
  const t = activeTurns.get(cid);
  if (t && !t.aborted) return;
  const q = queues.get(cid);
  if (!q?.length) return;
  const next = q.findIndex((x) => !x.view.held);
  if (next < 0) return;
  const [item] = q.splice(next, 1);
  if (!q.length) queues.delete(cid);
  emitQueue(cid);
  void runTurn({ ...item.params, conversationId: cid, ids: { user: item.view.id, assistant: item.assistantId } });
}
function setVoice(state, level) {
  voiceState = state;
  broadcast("voice.state", { state, level });
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const summaries = () => [...conversations.values()].map((c) => pub(c.summary)).sort((a, b) => b.updatedAt - a.updatedAt);

// ───────────────────────── Chat simulation ─────────────────────────

// ───────── Visual answers (maps, charts, cards…) — mirrors core/src/tools/{geo,knowledge,visual}.ts ─────────
const hours24 = Array.from({ length: 25 }, (_, i) => {
  const h = (9 + i) % 24;
  return `${h % 12 || 12}${h < 12 ? "am" : "pm"}`;
});
const VISUALS = {
  weather: mockWeather(),
  tempChart: {
    kind: "chart",
    type: "area",
    title: "Calgary · 4°C, overcast",
    labels: hours24,
    series: [{ name: "Temperature", values: [4, 4.5, 5.2, 5.8, 6, 5.6, 4.9, 3.8, 3, 2.4, 1.9, 1.5, 1.1, 0.8, 0.6, 0.3, 0.1, 0, 0.2, 0.9, 1.8, 2.9, 3.7, 4.4, 4.8] }],
    unit: "°C",
    zero: false,
    caption: "Next 24 hours · rain chance up to 70% · Open-Meteo",
  },
  route: {
    kind: "map",
    title: "Calgary Tower → Calgary International Airport (YYC)",
    markers: [
      { lat: 51.0443, lon: -114.0631, label: "Calgary Tower", role: "origin" },
      { lat: 51.1315, lon: -114.0106, label: "Calgary International Airport", role: "destination" },
    ],
    route: {
      points: [
        [51.0443, -114.0631], [51.0447, -114.056], [51.045, -114.045], [51.047, -114.039], [51.056, -114.038], [51.065, -114.033],
        [51.076, -114.03], [51.087, -114.03], [51.098, -114.029], [51.11, -114.025], [51.12, -114.022], [51.126, -114.015], [51.1315, -114.0106],
      ],
      distanceM: 17900,
      durationS: 1260,
      mode: "driving",
      steps: ["Start on 9 Avenue SW (450 m)", "Turn left onto Macleod Trail SE (300 m)", "Take the ramp to Deerfoot Trail N (900 m)", "Continue on Deerfoot Trail NE (11 km)", "Take the exit towards Airport Trail (1.2 km)", "Turn left onto Airport Road NE (2.1 km)", "Arrive at the destination"],
    },
    fit: true,
    caption: "Typical driving time, no live traffic · routing by OSRM",
  },
  nearby: {
    kind: "map",
    title: "Cafes near Kensington, Calgary",
    markers: [
      { lat: 51.0527, lon: -114.0862, label: "Kensington", role: "you" },
      { lat: 51.0531, lon: -114.0874, label: "Higher Ground", detail: "110 m · cafe · Mo-Su 07:00-21:00", role: "place" },
      { lat: 51.0522, lon: -114.0839, label: "Phil & Sebastian", detail: "170 m · coffee shop", role: "place" },
      { lat: 51.0541, lon: -114.0898, label: "Sidewalk Citizen", detail: "290 m · bakery cafe", role: "place" },
      { lat: 51.0506, lon: -114.0822, label: "Analog Coffee", detail: "360 m · cafe · Mo-Fr 07:00-17:00", role: "place" },
      { lat: 51.0553, lon: -114.0805, label: "Monogram", detail: "480 m · cafe", role: "place" },
    ],
    fit: true,
  },
  card: {
    kind: "card",
    title: "Ada Lovelace",
    subtitle: "English mathematician (1815–1852)",
    body: "Augusta Ada King, Countess of Lovelace, was an English mathematician and writer chiefly known for work on Charles Babbage's proposed mechanical general-purpose computer, the Analytical Engine. She was the first to recognise that the machine had applications beyond pure calculation.",
    image: { url: "https://thumb.wikimedia.org/wikipedia/commons/thumb/4/4c/Ada_Lovelace_daguerreotype_by_Antoine_Claudet_1843_-_cropped.png/330px-Ada_Lovelace_daguerreotype_by_Antoine_Claudet_1843_-_cropped.png", alt: "Ada Lovelace" },
    facts: [
      { label: "Born", value: "10 Dec 1815, London" },
      { label: "Known for", value: "First published algorithm" },
      { label: "Notes", value: "Note G (1843)" },
    ],
    links: [{ label: "Wikipedia", url: "https://en.wikipedia.org/wiki/Ada_Lovelace" }],
    caption: "From Wikipedia, CC BY-SA",
  },
  table: {
    kind: "table",
    title: "GPU options for the local model",
    columns: ["Card", "VRAM", "Tokens/s", "Price"],
    rows: [["RTX 5070 Ti", "16 GB", "78", "$749"], ["RTX 5080", "16 GB", "96", "$999"], ["RTX 5090", "32 GB", "141", "$1,999"], ["RX 9070 XT", "16 GB", "64", "$599"]],
    align: ["left", "right", "right", "right"],
    caption: "35B MoE, Q4, 8k context",
  },
  steps: { kind: "checklist", style: "steps", title: "Pair your phone", items: [{ text: "Open Argus on the phone", detail: "Install it from the Devices page if you haven't." }, { text: "Tap Pair with PC" }, { text: "Scan the QR code on this screen" }, { text: "Approve the device here", detail: "It appears under Devices once connected." }] },
  checklist: { kind: "checklist", style: "checklist", title: "Weekend packing", items: [{ text: "Rain jacket", done: true }, { text: "Umbrella" }, { text: "Phone charger" }, { text: "Hiking boots", detail: "Trails will be muddy after Saturday's rain." }] },
  timeline: { kind: "timeline", title: "Apollo 11", items: [{ date: "16 Jul 1969", title: "Launch", detail: "Saturn V lifts off from Kennedy Space Center." }, { date: "20 Jul", title: "Lunar landing", detail: "Eagle lands in the Sea of Tranquility." }, { date: "21 Jul", title: "First steps" }, { date: "24 Jul", title: "Splashdown", detail: "Pacific Ocean, recovered by USS Hornet." }] },
  diagram: { kind: "diagram", title: "How a voice turn flows", direction: "LR", nodes: [{ id: "wake", label: "Wake word" }, { id: "stt", label: "Speech to text" }, { id: "llm", label: "Model + tools" }, { id: "tts", label: "Text to speech" }, { id: "ui", label: "Overlay" }], edges: [{ from: "wake", to: "stt" }, { from: "stt", to: "llm" }, { from: "llm", to: "tts", label: "reply" }, { from: "llm", to: "ui", label: "visuals" }] },
  quiz: { kind: "quiz", question: "Which planet has the shortest day?", options: ["Earth", "Jupiter", "Mars", "Venus"], answer: 1, explanation: "Jupiter spins once every 9 h 56 min." },
};

function visualPlan(t) {
  if (/\b(nvidia|nvda|amd|coca|spy|s&p|stocks?|shares)\b/.test(t)) {
    if (/compare|\bvs\b|versus| and amd|amd and /.test(t))
      return {
        tools: [{ name: "stock_analysis", label: "Comparing Nvidia, AMD", result: "Compared", visual: STOCK.stocks }],
        reply: "**AMD** has had the far better year, but you pay for it: about **90×** earnings against Nvidia's **16×**, and its price implies ~26% cash-flow growth a year. Nvidia is the cheaper, more profitable business right now, just with a rougher few months.",
      };
    const v = /coca|dividend/.test(t) ? STOCK.dividend : /spy|s&p/.test(t) ? STOCK.etf : STOCK.stock;
    return {
      tools: [{ name: "stock_analysis", label: `Analysing ${v.name}`, result: "Analysed", visual: v }],
      reply: `${v.name} is at **$${v.price}**. The full analysis is below: chart, key stats, financials, valuation and both cases.`,
    };
  }
  if (/route|directions|airport|drive to/.test(t))
    return {
      tools: [{ name: "directions", label: "Getting directions to the airport", result: "17.9 km, about 21 min", visual: VISUALS.route }],
      reply: "About **21 minutes** by car, sir, mostly up Deerfoot Trail. Leave by 4:30 if you want a margin for the evening traffic.",
    };
  if (/coffee|cafe|nearby|near me/.test(t))
    return {
      tools: [{ name: "nearby_places", label: "Looking for cafe nearby", result: "5 cafes within 500 m", visual: VISUALS.nearby }],
      reply: "Five within a short walk. **Higher Ground** is closest and open until nine.",
    };
  if (/forecast|chart/.test(t))
    return {
      tools: [{ name: "show_chart", label: "Drawing a chart", result: "Shown", visual: VISUALS.tempChart }],
      reply: "It peaks around **6 °C** this afternoon and dips just below freezing overnight.",
    };
  if (/who was|lovelace|wikipedia|tell me about/.test(t))
    return {
      tools: [{ name: "wikipedia", label: "Looking up Ada Lovelace on Wikipedia", result: "Ada Lovelace — English mathematician", visual: VISUALS.card }],
      reply: "Often called the first computer programmer: her notes on Babbage's engine included what's regarded as the first published algorithm.",
    };
  if (/compare|gpu|table/.test(t))
    return { tools: [{ name: "show_table", label: "Building a table", result: "Shown", visual: VISUALS.table }], reply: "The **5080** is the sweet spot; the 5090 only pays off if you want the larger context." };
  if (/shopping list|what's on my|whats on my/.test(t)) {
    const l = findList("shopping");
    return {
      tools: [{ name: "list", label: "Checking the shopping list", result: "Shown", visual: { kind: "checklist", style: "checklist", title: l.name, listId: l.id, items: l.items.map((i) => ({ id: i.id, text: i.text, ...(i.done ? { done: true } : {}) })) } }],
      reply: "Four things still to get.",
    };
  }
  if (/visual demo|show me everything/.test(t))
    return {
      tools: ["steps", "checklist", "timeline", "diagram", "quiz"].map((k) => ({ name: k === "checklist" ? "show_steps" : `show_${k}`, label: "Drawing", result: "Shown", visual: VISUALS[k] })),
      reply: "Here's a quick tour of what I can put in the chat.",
    };
  return null;
}

function plan(text) {
  const t = text.toLowerCase();
  // A browser job (browser_task, 1.19): one line whose label follows the steps, and `browser.job` for phones. First, so
  // "book a table" doesn't become the table widget.
  if (/in the browser|browser_task/.test(t)) {
    const task = "Find a table for two at 7 on Friday at Luigi's and book it";
    // core: `Working in the browser: ${truncate(task, 50)}` and then ` · step N, <session.lastStep>` after each step.
    const label = `Working in the browser: ${task.length > 50 ? task.slice(0, 49) + "…" : task}`;
    const steps = ["", "Clicking “Reservations”", "Choosing “2 people”", "Typing into “Date”", "Clicking “Find a table”", "Clicking “7:00 PM”"];
    return {
      tools: [
        {
          name: "browser_task",
          browserTask: task,
          label,
          browserSteps: steps,
          progress: steps.map((st, i) => `${label} · step ${i + 1}${st ? `, ${st}` : ""}`),
          result: "Luigi's has a table for two at 7:00 PM on Friday. I stopped before booking: that needs your OK.\n\n(6 browser steps, Claude Opus 5.5.)",
        },
      ],
      reply: "Luigi's has a table for two at **7:00 PM on Friday**. Want me to book it?",
    };
  }
  const v = visualPlan(t);
  if (v) return v;
  // "Turn the lights off" (the phone's Lights off / Lights on shortcuts send exactly that): a short answer, as core's
  // quick path gives, so the Assist sheet's closing by itself can be seen.
  if (/^(turn (the )?lights? (on|off)|lights? (on|off))\.?$/.test(t.trim()))
    return {
      tools: [{ name: "lights_set", label: "Lights", result: "Done." }],
      reply: /\bon\b/.test(t) ? "Lights on." : "Lights off.",
    };
  // "Any weather alerts?": the widget with NWS alerts and days asked for more than a week out (weather `date`).
  if (/weather alert|storm/.test(t))
    return {
      tools: [{ name: "weather", label: "Checking the weather", result: "Winter Storm Warning until Wed 6pm", visual: { ...mockWeather(), place: "Denver, Colorado", caption: "Open-Meteo · alerts: National Weather Service", alerts: [{ event: "Winter Storm Warning", until: "Wed 6pm", severe: true }, { event: "Wind Advisory", until: "Tue 9pm" }], days: [{ day: "Thu 3", high: 2, low: -6, code: 73, precipChance: 80 }, { day: "Fri 4", high: 4, low: -4, code: 3, precipChance: 20 }] } }],
      reply: "There's a **winter storm warning** until Wednesday at 6 pm, sir, and a wind advisory tonight.",
    };
  if (/weather|jacket|rain|cold|warm/.test(t))
    return {
      tools: [{ name: "weather", label: "Checking the weather in Calgary", result: "Sat 4 °C, rain after 3 pm; Sun 9 °C, clear", visual: VISUALS.weather }],
      reply: "Yes, sir. Saturday tops out at **4 °C** with rain from mid-afternoon, so a proper jacket and an umbrella. Sunday is kinder: clear and 9 °C.",
    };
  if (/plate|today|schedule|briefing/.test(t))
    return {
      tools: [
        { name: "set_reminder", label: "Checked reminders", result: "1 reminder today" },
        { name: "t3_list_threads", label: "Checked coding threads", result: "2 running, 1 waiting" },
      ],
      reply: "A light day, sir.\n\n- **5:00 pm:** book dinner for Saturday\n- **T3 Code:** two threads running in *jarvis*; *website* is waiting for your approval\n- Nothing else on the calendar I can see.",
    };
  if (/t3|thread|coding/.test(t))
    return {
      tools: [{ name: "t3_list_threads", label: "Checked coding threads", result: "5 threads" }],
      reply: "Two threads are running in **jarvis**: the desktop shell and the voice pipeline, both making steady progress. In **website**, the blog migration is waiting for your approval, and the footer fix failed on a missing import.",
    };
  if (/pc|holding|status|fan|gpu|cpu/.test(t))
    return {
      tools: [{ name: "system_status", label: "Checked system status", result: "CPU 7%, RAM 41%, GPU 3%" }],
      reply: "All calm. CPU **7%**, memory **41%** of 32 GB, GPU nearly idle at **3%**, and 61 GB free on C:. Uptime is 3 days, 4 hours.",
    };
  // Proton Pass: the sign-in card (vault/index.ts card()), then one line, never a secret.
  if (/sign (me )?in|log (me )?in|proton pass/.test(t)) {
    return {
      tools: [{ name: "logins", label: "Signing in to github.com with Proton Pass", result: "Signed in to github.com as s…@… with the password and a one-time code from Proton Pass." }],
      confirm: {
        title: "Sign in to github.com as s…@… with Proton Pass?",
        detail: [
          "Login: GitHub (work) (s…@…)",
          "In Argus's Chrome, tab t2: https://github.com/login",
          "Argus types it into the page itself, only on github.com over https. The password never goes to the AI or the chat.",
          "To stop being asked for github.com, add it to the always-OK list in Settings → Passwords.",
        ].join("\n"),
        risk: "dangerous",
      },
      reply: "You're signed in to GitHub with your work account, sir. It used the one-time code from Proton Pass too.",
    };
  }
  // Argus's Chrome: a tab's screenshot comes back as the call's image visual (1.15; the phone shows it).
  if (/screenshot|my chrome|my tab|page i'm on/.test(t))
    return {
      tools: [
        {
          name: "chrome",
          label: "Looking at the tab in front",
          result: "Screenshot of t2 · Example Kettle K2 · shop.example.com",
          visual: { kind: "image", base64: mockScreenshot(), mime: "image/png", alt: "Screenshot of Example Kettle K2 · shop.example.com" },
        },
      ],
      reply: "That's the **Example Kettle K2** product page in your Chrome: $39.99, in stock, with free delivery on Thursday.",
    };
  // Computer use: one card for the task, then one quiet line whose label follows the steps (ToolContext.progress).
  if (/my screen|in excel|spreadsheet|computer_task/.test(t)) {
    const task = "add a Total row to the budget sheet in Excel";
    const label = "Using your screen: add a Total row to the budget sheet in E…";
    return {
      tools: [
        {
          name: "computer_task",
          task,
          label,
          progress: [`${label} · step 1, screenshot`, `${label} · step 4, click (812, 431)`, `${label} · step 9, type “=SUM(B2:B13)”`],
          result: "Added a Total row (row 14) with =SUM(B2:B13) in column B: 4,182.50.\n\n(11 steps on the screen, Using your screen: add a Total row to the budget sheet in E….)",
        },
      ],
      confirm: {
        title: `Let Argus use your screen to ${task}?`,
        detail: "Argus will move your mouse and type until it's done. Stop it any time with Ctrl+Alt+End or the Stop on the banner.\nIt still asks before sending, paying, deleting, installing, changing settings, running commands or typing passwords.",
        risk: "dangerous",
      },
      reply: "Done, sir. Row 14 of the budget sheet now totals column B: **4,182.50**. I didn't save the file.",
    };
  }
  // A tool that fails, then a reply that ends in an error (the chip's cross, the red line under the reply, Try again).
  if (/fail|broken/.test(t))
    return {
      tools: [
        { name: "fetch_page", label: "Reading example.com", result: "Read 4,210 characters" },
        { name: "web_search", label: "Searching the web", failed: "The search service didn't answer (timed out after 25 s)." },
      ],
      reply: "I read the page, but the search for newer sources failed.",
      error: "Claude stopped: you've reached your usage limit. It resets at 6:00 PM.",
    };
  if (/open|spotify|launch/.test(t))
    return { tools: [{ name: "open_app", label: "Opening Spotify", result: "Launched Spotify" }], reply: "Spotify is open, sir." };
  if (/clean|delete|powershell|temp|run /.test(t))
    return {
      tools: [{ name: "run_powershell", label: "Clearing temp files", result: "Removed 2,318 files (3.4 GB)" }],
      confirm: {
        title: "Run PowerShell command?",
        detail: 'Get-ChildItem "$env:TEMP" -Recurse -ErrorAction SilentlyContinue |\n  Where-Object LastWriteTime -lt (Get-Date).AddDays(-7) |\n  Remove-Item -Recurse -Force',
        risk: "dangerous",
      },
      reply: "Done. I cleared **2,318** temporary files older than a week, freeing **3.4 GB**.",
    };
  if (/remember/.test(t))
    return { tools: [{ name: "remember", label: "Saved to memory", result: "Saved" }], reply: "Noted, sir. I'll remember that." };
  return {
    tools: [],
    reply:
      "Certainly. Here's the short version:\n\n1. **Local first.** Everything runs on this PC unless you pick a cloud model.\n2. **Voice or text.** Say “Hey Argus”, hold `Ctrl+Alt+Space`, or press `Alt+J`.\n3. **Ask before acting.** Risky actions wait for your approval.\n\nAnything specific you'd like me to look into?",
  };
}

function attachmentsFrom(files) {
  return (files ?? []).map((f) => {
    const bytes = Math.round((f.dataBase64?.length ?? 0) * 0.75);
    const image = /^image\//.test(f.mime);
    return { id: randomUUID(), name: f.name, mime: f.mime, bytes, kind: image ? "image" : /^text\//.test(f.mime) ? "text" : "document", ...(image && f.thumb ? { thumb: f.thumb } : {}), ...(!image ? { chars: 4200 } : {}) };
  });
}

async function runTurn({ conversationId, text, source = "desktop-text", provider, model, voice = false, files, reuseUser, presetCalls, planned, ids }) {
  let conv = conversationId && conversations.get(conversationId);
  if (!conv) {
    const id = randomUUID();
    const title = text.length > 42 ? `${text.slice(0, 40).trim()}…` : text;
    conv = { summary: { id, title: title.charAt(0).toUpperCase() + title.slice(1), createdAt: Date.now(), updatedAt: Date.now(), provider: provider ?? settings.provider, model: model ?? settings.model, messageCount: 0, pinned: !!provider }, messages: [] };
    conversations.set(id, conv);
  }
  if (provider) Object.assign(conv.summary, { provider, model: model ?? conv.summary.model, pinned: true });
  else if (conv.summary.pinned === false) Object.assign(conv.summary, { provider: settings.provider, model: settings.model });
  const cid = conv.summary.id;
  const attachments = attachmentsFrom(files);
  const user = reuseUser ?? { id: ids?.user ?? randomUUID(), conversationId: cid, role: "user", text, createdAt: Date.now(), source, ...(attachments.length ? { attachments } : {}) };
  const asst = { id: ids?.assistant ?? randomUUID(), conversationId: cid, role: "assistant", text: "", createdAt: Date.now() + 1, provider: conv.summary.provider, model: conv.summary.model, toolCalls: [] };
  if (conv.summary.provider === "local") asst.modelLabel = settings.gamingMode ? "Qwen3.5 9B (CPU, gaming mode)" : "Qwen3.6 35B A3B";
  const turn = { aborted: false };
  activeTurns.set(cid, turn);
  if (reuseUser) conv.messages.push(asst);
  else conv.messages.push(user, asst);
  conv.summary.updatedAt = Date.now();
  conv.summary.messageCount = conv.messages.length;
  if (!reuseUser) broadcast("message.created", user);
  broadcast("conversation.updated", conv.summary);
  const result = { conversationId: cid, userMessageId: user.id, assistantMessageId: asst.id };

  (async () => {
    await sleep(120);
    broadcast("message.created", asst);
    // Like core's TurnOptions.presetCalls: finished calls (the briefing's widgets) shown from the start.
    for (const call of presetCalls ?? []) {
      asst.toolCalls.push(call);
      broadcast("tool.update", { conversationId: cid, messageId: asst.id, call: { ...call } });
    }
    if (!pinnedVoice) setVoice("thinking");
    const p = planned ?? (files?.length ? { tools: [], reply: `I've read **${files.map((f) => f.name).join(", ")}**. Here's what stands out:\n\n- The main argument is in section 2.\n- There are three deadlines mentioned.\n\nWant a summary of any part?` } : plan(text));
    await sleep(SLOW ? 1500 : 500);
    let denied = false;
    for (const tool of p.tools) {
      const call = { id: randomUUID(), name: tool.name, label: tool.label, args: {}, status: "running" };
      if (p.confirm) {
        call.status = "pending-confirmation";
        broadcast("tool.update", { conversationId: cid, messageId: asst.id, call: { ...call } });
        const confirmId = randomUUID();
        const approved = await new Promise((resolve) => {
          pendingConfirms.set(confirmId, resolve);
          broadcast("confirm.request", { confirmId, conversationId: cid, toolName: tool.name, ...p.confirm, expiresAt: Date.now() + 120_000 });
          setTimeout(() => pendingConfirms.has(confirmId) && (pendingConfirms.delete(confirmId), resolve(false)), 120_000);
        });
        broadcast("confirm.resolved", { confirmId, approved });
        if (!approved) {
          denied = true;
          call.status = "denied";
          asst.toolCalls.push(call);
          broadcast("tool.update", { conversationId: cid, messageId: asst.id, call: { ...call } });
          break;
        }
        call.status = "running";
      }
      broadcast("tool.update", { conversationId: cid, messageId: asst.id, call: { ...call } });
      // Computer use: the banner's (and, since 1.15, the phone's notification's) state follows the steps.
      const screenTask = tool.name === "computer_task" ? tool.task ?? tool.label : null;
      computerStopped = null;
      // A browser job (1.19), as core's browser_task: begin (steps 0), then after each step the chat line and the job move.
      const browserTask = tool.name === "browser_task" ? tool.browserTask : null;
      if (browserTask) {
        browserStopped = null;
        browserLoopOn = true;
        setBrowserJob({ active: true, task: browserTask, steps: 0, conversationId: cid, browser: "app" });
      }
      for (const [i, step] of (tool.progress ?? []).entries()) {
        if (screenTask && computerStopped) break;
        if (screenTask) setComputer({ active: true, task: screenTask, phase: i % 2 ? "thinking" : "acting", steps: Number(/step (\d+)/.exec(step)?.[1] ?? i + 1), conversationId: cid, stopKey: "Ctrl+Alt+End" });
        if (browserTask) {
          // Stop aborts the loop at once in core; the step under way still finishes. Wake early to see it.
          for (let w = 0; w < (SLOW ? 1200 : BROWSER_STEP_MS) && !browserStopped; w += 100) await sleep(100);
          if (browserStopped) break;
        } else await sleep(SLOW ? 1200 : COMPUTER_STEP_MS);
        call.label = step;
        broadcast("tool.update", { conversationId: cid, messageId: asst.id, call: { ...call } });
        if (browserTask && browserJob) setBrowserJob({ ...browserJob, steps: i + 1, ...(tool.browserSteps?.[i] ? { step: tool.browserSteps[i] } : {}) });
      }
      await sleep(900);
      if (screenTask) setComputer(null);
      if (browserTask) {
        browserLoopOn = false;
        setBrowserJob(null);
      }
      if (tool.progress) call.label = tool.label;
      call.status = tool.failed ? "error" : "done";
      call.result = tool.failed ? tool.failed : screenTask && computerStopped ? `Stopped: ${computerStopped}.` : browserTask && browserStopped ? `Stopped: ${browserStopped}.` : tool.result;
      if (tool.visual) call.visual = tool.visual;
      asst.toolCalls.push(call);
      broadcast("tool.update", { conversationId: cid, messageId: asst.id, call: { ...call } });
    }
    const reply = denied ? "Understood, sir. I've left everything as it was." : p.reply;
    if (voice && !pinnedVoice) setVoice("speaking", 0.5);
    const words = reply.split(/(?<=\s)/);
    let speakTick = 0;
    for (let i = 0; i < words.length && !turn.aborted; i += 2) {
      const delta = words.slice(i, i + 2).join("");
      asst.text += delta;
      broadcast("message.delta", { conversationId: cid, messageId: asst.id, delta });
      if (voice && !pinnedVoice && speakTick++ % 2 === 0) broadcast("voice.state", { state: "speaking", level: 0.25 + Math.random() * 0.6 });
      await sleep(SLOW ? 260 : 45);
    }
    if (turn.aborted && !asst.text) asst.text = "(stopped)";
    if (p.error && !turn.aborted && !denied) asst.error = p.error;
    broadcast("message.done", { ...asst });
    conv.summary.updatedAt = Date.now();
    broadcast("conversation.updated", conv.summary);
    if (activeTurns.get(cid) === turn) activeTurns.delete(cid);
    drain(cid);
    if (voice && !pinnedVoice) {
      for (let i = 0; i < 20; i++) {
        broadcast("voice.state", { state: "speaking", level: 0.2 + Math.random() * 0.7 });
        await sleep(66);
      }
    }
    if (!pinnedVoice) setVoice(settings.voice.enabled ? "idle" : "off");
  })();
  return result;
}

let pttTimer = null;
function pttDown() {
  if (pinnedVoice) return;
  setVoice("listening", 0.1);
  for (const ws of audioOut) send(ws, { t: "overlay", reason: "ptt" });
  broadcast("overlay.show", { reason: "ptt" });
  const words = "will I need a jacket this weekend".split(" ");
  let i = 0;
  clearInterval(pttTimer);
  pttTimer = setInterval(() => {
    broadcast("voice.state", { state: "listening", level: 0.2 + Math.random() * 0.7 });
    if (i < words.length * 4 && i % 4 === 0) broadcast("voice.transcript", { text: words.slice(0, i / 4 + 1).join(" "), final: false });
    i++;
  }, 66);
}
async function pttUp() {
  if (pinnedVoice) return;
  clearInterval(pttTimer);
  setVoice("transcribing");
  await sleep(400);
  const text = "Will I need a jacket this weekend?";
  broadcast("voice.transcript", { text, final: true });
  await runTurn({ text, source: "desktop-voice", voice: true });
}

async function simulateInstall() {
  const step = async (item, key, active) => {
    if (item.state === "ready") return;
    item.state = active;
    for (let p = 0; p <= 1.0001; p += 0.04 + Math.random() * 0.05) {
      item.progress = Math.min(1, p);
      broadcast("setup.status", setup);
      await sleep(260);
    }
    item.state = "ready";
    delete item.progress;
    broadcast("setup.status", setup);
    void key;
  };
  await Promise.all([
    (async () => {
      for (const m of setup.models) await step(m, "models", "pulling");
    })(),
    (async () => {
      for (const v of setup.voiceModels) await step(v, "voice", "downloading");
    })(),
  ]);
  broadcast("setup.status", setup);
}

// ───────────────────────── RPC ─────────────────────────

function deepMerge(a, b) {
  const out = { ...a };
  for (const [k, v] of Object.entries(b ?? {})) out[k] = v && typeof v === "object" && !Array.isArray(v) && a[k] && typeof a[k] === "object" ? deepMerge(a[k], v) : v;
  return out;
}

// ───────── Briefing topics and watchers (core/src/briefing.ts briefingPrefs, core/src/watchers) ─────────
const mockFeedback = { more: ["ai"], less: ["celebrity"] };
function mockBriefingPrefs() {
  const interests = settings.briefing?.interests ?? [];
  const suggested = ["Astronomy", "Home server", "Formula 1"].filter((t) => !interests.some((x) => x.toLowerCase() === t.toLowerCase()));
  return { interests, suggested, more: mockFeedback.more, less: mockFeedback.less };
}
/** Deleted chats, for conversations.restore (core keeps them 10 minutes). */
const trash = new Map();
let mockWatchers = [
  { id: "w1", kind: "price", label: "Example Kettle K2", status: "active", target: "https://shop.example.com/kettle-k2", url: "https://shop.example.com/kettle-k2", lastValue: "$39.99", lastChecked: Date.now() - 2 * 3600_000, nextAt: Date.now() + 4 * 3600_000, fails: 0, lastHit: { at: Date.now() - 50 * 60_000, title: "Example Kettle K2 is $39.99" } },
  { id: "w4", kind: "news", label: "Calgary Flames trade news", status: "failing", target: "Calgary Flames trade", lastChecked: Date.now() - 5 * 3600_000, nextAt: Date.now() + 3600_000, fails: 8, note: "The news search didn't answer (8 tries)." },
  { id: "w2", kind: "package", label: "UPS parcel", status: "active", target: "1Z999AA10123456784", lastValue: "Out for delivery", lastChecked: Date.now() - 1800_000, nextAt: Date.now() + 9000_000, fails: 0 },
  { id: "w3", kind: "quote", label: "BTC", status: "paused", target: "BTC", lastValue: "$91,200", lastChecked: Date.now() - 86400_000, fails: 0 },
];


/** /mock/held: messages that were waiting when a restored backup was made (QueuedMessage.held). */
let releaseRefused = false;
const HELD_TEXTS = ["Turn the bedroom lights off at 11", "And add oat milk to the shopping list", "Email Priya the slides from Tuesday"];
function setHeld(q) {
  if (q.has("refuse")) releaseRefused = q.get("refuse") === "1";
  const newest = [...conversations.values()].sort((a, b) => b.summary.updatedAt - a.summary.updatedAt)[0];
  const cid = q.get("conversation") ?? newest?.summary.id;
  if (!cid || !conversations.has(cid)) return { ok: false, error: "no such conversation" };
  const n = Math.max(0, Math.min(Number(q.get("n") ?? 1), 10));
  // n=0 clears the held ones; any other n replaces them (messages already waiting to send stay).
  const kept = (queues.get(cid) ?? []).filter((x) => !x.view.held);
  const held = Array.from({ length: n }, (_, i) => ({
    view: { id: randomUUID(), conversationId: cid, text: q.get("text") ?? HELD_TEXTS[i % HELD_TEXTS.length], createdAt: Date.now() - (n - i) * 60_000, source: "desktop-text", held: true },
    params: { conversationId: cid, text: q.get("text") ?? HELD_TEXTS[i % HELD_TEXTS.length], source: "desktop-text" },
    assistantId: randomUUID(),
  }));
  const items = [...held, ...kept];
  if (items.length) queues.set(cid, items);
  else queues.delete(cid);
  emitQueue(cid);
  return { ok: true, conversationId: cid, items: queueItems(cid), releaseRefused };
}

// ── mail (Settings → Email & calendars): a stand-in for src/mail's RPCs ──
const mail = {
  clients: { google: { clientIdHint: "123456…com", hasSecret: true }, microsoft: null },
  accounts: [
    { id: "g_1", provider: "google", email: "owner@example.com", state: "ok", lastPoll: Date.now() - 3 * 60_000, needsYou: 2 },
    { id: "m_1", provider: "microsoft", email: "work@example.com", state: "reconnect", detail: "its sign-in expired or was revoked", needsYou: 0 },
  ],
  config: { pollMinutes: 5, triage: true, notify: true, calendarNotices: true, workStart: "09:00", workEnd: "17:30", workDays: [1, 2, 3, 4, 5], bufferMin: 10 },
  rules: [{ id: "r1", text: 'Mail from "news@shop.example.com": archive it' }],
  flows: new Map(),
};
async function handleRpc(ws, method, params) {
  switch (method) {
    case "chat.send": {
      const cid = params.conversationId;
      if (cid && conversations.has(cid) && mustQueue(cid)) {
        const view = { id: randomUUID(), conversationId: cid, text: params.text, createdAt: Date.now(), source: params.source ?? "desktop-text" };
        const assistantId = randomUUID();
        queues.set(cid, [...(queues.get(cid) ?? []), { view, params, assistantId }]);
        emitQueue(cid);
        return { conversationId: cid, userMessageId: view.id, assistantMessageId: assistantId, queued: true };
      }
      return runTurn(params);
    }
    case "chat.cancel": {
      const t = params.conversationId && activeTurns.get(params.conversationId);
      if (t) {
        t.aborted = true;
        drain(params.conversationId); // Stop keeps the queue: the next waiting message starts
      }
      return { ok: true };
    }
    case "chat.queue":
      return params?.conversationId ? queueItems(params.conversationId) : [...queues.keys()].flatMap(queueItems);
    case "chat.queueEdit": {
      const item = queues.get(params.conversationId)?.find((q) => q.view.id === params.id);
      if (!item) throw new Error("That message was already sent.");
      item.view = { ...item.view, text: String(params.text).trim() };
      item.params = { ...item.params, text: item.view.text };
      emitQueue(params.conversationId);
      return item.view;
    }
    case "chat.queueRelease": {
      const q = queues.get(params.conversationId) ?? [];
      // core's words (core/src/chat.ts releaseQueued)
      const i = q.findIndex((x) => x.view.id === params.id);
      if (i < 0) throw new Error("That message was already sent or removed.");
      if (!q[i].view.held) throw new Error("That message isn't on hold.");
      if (releaseRefused) throw new Error("That message was sent from your PC. Send it from there.");
      const [item] = q.splice(i, 1);
      const { held: _held, ...view } = item.view;
      item.view = { ...view, createdAt: Date.now() };
      q.push(item);
      emitQueue(params.conversationId);
      drain(params.conversationId);
      return { ok: true };
    }
    case "chat.queueRemove": {
      const q = queues.get(params.conversationId) ?? [];
      const i = q.findIndex((x) => x.view.id === params.id);
      if (i < 0) throw new Error("That message was already sent.");
      q.splice(i, 1);
      if (!q.length) queues.delete(params.conversationId);
      emitQueue(params.conversationId);
      return { ok: true };
    }
    case "conversations.setModel": {
      const c = conversations.get(params.id);
      if (!c) throw new Error("Conversation not found");
      if (params.provider) Object.assign(c.summary, { provider: params.provider, model: params.model, pinned: true });
      else c.summary.pinned = false;
      broadcast("conversation.updated", c.summary);
      return pub(c.summary);
    }
    case "conversations.list":
      if (params?.pinnedOnly) return summaries().filter((c) => c.pinnedAt).sort((a, b) => b.pinnedAt - a.pinnedAt);
      return summaries()
        .filter((c) => params?.before == null || c.updatedAt < params.before)
        .slice(0, params?.limit ?? 50);
    case "conversations.pin": {
      const c = conversations.get(params.id);
      if (!c) throw new Error("Conversation not found.");
      c.summary.pinnedAt = params.pinned === false ? null : Date.now();
      broadcast("conversation.updated", pub(c.summary));
      return pub(c.summary);
    }
    case "conversations.restore": {
      const c = trash.get(params.id);
      if (!c) throw new Error("That chat can't be brought back any more.");
      trash.delete(params.id);
      conversations.set(params.id, c);
      broadcast("conversation.updated", pub(c.summary));
      return pub(c.summary);
    }
    case "conversations.search":
      await sleep(SLOW ? 900 : 60);
      return mockSearch(params?.query ?? "", params?.limit, params?.offset);
    case "conversations.get": {
      const c = conversations.get(params.id);
      if (!c) throw new Error("Conversation not found");
      await sleep(180);
      const end = params.beforeId ? c.messages.findIndex(m => m.id === params.beforeId) : -1;
      const rows = end >= 0 ? c.messages.slice(0, end) : c.messages;
      const more = !!params.limit && rows.length > params.limit;
      return { conversation: pub(c.summary), messages: more ? rows.slice(-params.limit) : rows, more };

    }
    case "conversations.delete": {
      const c = conversations.get(params.id);
      if (c) trash.set(params.id, c);
      conversations.delete(params.id);
      broadcast("conversation.deleted", { id: params.id });
      return { ok: true };
    }
    case "conversations.settle": {
      const c = conversations.get(params.id);
      if (c) {
        c.summary.settledAt = params.settled ? Date.now() : null;
        broadcast("conversation.updated", c.summary);
      }
      return { ok: true };
    }
    case "conversations.rename": {
      const c = conversations.get(params.id);
      if (c) c.summary.title = params.title;
      return { ok: true };
    }
    case "grants.list":
      if (SATELLITE && LOCKED) throw new Error(`Change this on ${MAIN}.`);
      return mockGrants;
    case "grants.revoke": {
      const before = mockGrants.length;
      mockGrants = mockGrants.filter((g) => g.name !== params.name);
      return { ok: mockGrants.length < before };
    }
    case "notices.act":
      return params.action === "drop" ? { ok: true, text: "Dropped: send Sam the doc." } : params.action === "snooze" ? { ok: true, text: "I'll remind you in an hour." } : { ok: true, text: "Done: send Sam the doc." };
    case "computer.state":
      return computerState;
    // 1.19: a browser job (a turn like "look this up in the browser", or /mock/browser). --no-browser-job: a core before it.
    case "browser.job":
      if (NO_BROWSER_JOB) throw new Error(`Unknown method ${method}`);
      return browserJob;
    case "browser.stop": {
      if (NO_BROWSER_JOB) throw new Error(`Unknown method ${method}`);
      if (browserStopFails) throw new Error("timed out");
      // As core: the job ends at its next step and `browser.job` null follows then, not here.
      const was = !!browserJob && !browserStopped;
      if (was) browserStopped = params?.reason ?? "you pressed Stop";
      // A job set by /mock/browser has no loop to end it.
      if (was && !browserLoopOn) setBrowserJob(null);
      return { stopped: was };
    }
    case "computer.stop": {
      const was = !!computerState;
      if (was) computerStopped = params?.reason ?? "stopped";
      setComputer(null);
      return { stopped: was };
    }
    case "confirm.respond": {
      const r = pendingConfirms.get(params.confirmId);
      pendingConfirms.delete(params.confirmId);
      r?.(params.approved);
      return { ok: true };
    }
    case "chat.prewarm":
      return { ok: true };
    case "settings.get":
      return settings;
    case "settings.set":
      if (SATELLITE && "trustPcs" in (params.patch ?? {})) throw new Error(`Only ${MAIN} can change that, in its own Settings.`);
      if (SATELLITE && LOCKED && Object.keys(params.patch ?? {}).some((k) => !["voice", "launchAtLogin"].includes(k)))
        throw new Error(`Change this on ${MAIN}. It doesn't let paired PCs change its settings.`);
      settings = deepMerge(settings, params.patch);
      if (params.patch?.voice?.enabled !== undefined && !pinnedVoice) setVoice(settings.voice.enabled ? "idle" : "off");
      broadcast("settings.updated", settings);
      return settings;
    case "backups.list":
      return {
        backups,
        lastError: null,
        // /mock/backups?restore=failed shows a failed restore in Settings → Backups.
        lastRestore: mockRestore === "failed" ? { result: "failed", name: backups[1]?.name, at: now - hour, error: "That backup is damaged (it fails SQLite's integrity check)." } : mockRestore === "restored" ? { result: "restored", name: backups[1]?.name, at: now - hour, carried: true } : null,
        mirror: { dir: mockMirror, lastAt: mockMirror ? backups[0]?.at ?? null : null, lastError: null },
      };
    case "backups.setMirror": {
      if (SATELLITE) throw new Error(`Pick the second backup folder on ${MAIN}: it's a folder on that PC.`);
      const dir = typeof params.dir === "string" && params.dir.trim() ? params.dir.trim() : null;
      if (dir && !/^[a-z]:\\|^\\\\/i.test(dir)) throw new Error("Pick a folder (a full path, like D:\\Backups).");
      await sleep(300);
      mockMirror = dir;
      return { dir: mockMirror, lastAt: mockMirror ? backups[0]?.at ?? null : null, lastError: null };
    }
    case "backups.create": {
      await sleep(900);
      const b = { name: bkName(Date.now(), "manual"), at: Date.now(), bytes: 41_300_000, kind: "manual" };
      backups = [b, ...backups].slice(0, 7);
      return b;
    }
    case "backups.restore": {
      if (!backups.some((b) => b.name === params.name)) throw new Error("That backup isn't there any more.");
      await sleep(700);
      backups = [{ name: bkName(Date.now(), "before-restore"), at: Date.now(), bytes: 41_300_000, kind: "before-restore" }, ...backups].slice(0, 7);
      return { restarting: true };
    }
    case "search.status":
      return { engine: mockBrave ? "brave" : "duckduckgo", braveKey: mockBrave, claude: mockClaudeSearch };
    case "search.setBraveKey":
      mockBrave = !!params.key;
      return { engine: mockBrave ? "brave" : "duckduckgo", braveKey: mockBrave, claude: mockClaudeSearch };
    case "providers.list":
      return providers.map(p => p.id === "codex" || p.id === "claude" ? { ...p, available: setup[p.id] } : p);
    case "memory.list": {
      const q = params?.query?.toLowerCase();
      return q ? memories.filter((m) => m.text.toLowerCase().includes(q)) : memories;
    }
    case "memory.add": {
      const m = { id: randomUUID(), text: params.text, kind: params.kind ?? "fact", source: "explicit", createdAt: Date.now() };
      memories = [m, ...memories];
      return m;
    }
    case "memory.delete":
      memories = memories.filter((m) => m.id !== params.id);
      return { ok: true };
    case "memory.update": {
      const m = memories.find((x) => x.id === params.id);
      if (!m) throw new Error("That memory no longer exists.");
      if (params.text != null) m.text = params.text.trim();
      if (params.kind) m.kind = params.kind;
      m.source = "explicit";
      return m;
    }
    case "memory.restore": {
      if (!memories.some((m) => m.id === params.item.id)) memories = [params.item, ...memories];
      return params.item;
    }
    case "devices.list":
      return devices;
    case "devices.revoke":
      devices = devices.filter((d) => d.id !== params.id);
      broadcast("devices.updated", devices);
      return { ok: true };
    case "pairing.create":
      return {
        payload: { v: 1, name: "Home-PC", hosts: ["100.64.0.20", "192.168.1.20", "home-pc"], port: 7718, fp: "9f2c4b1ad0e87c6a5b43f1e2d9c8b7a6f5e4d3c2b1a09f8e7d6c5b4a39281706", code: "K7Q-4MX" },
        expiresAt: Date.now() + 5 * min,
        text:
          "jarvis1:" +
          Buffer.from(JSON.stringify({ v: 1, name: "Home-PC", hosts: ["100.64.0.20", "192.168.1.20", "home-pc"], port: 7718, fp: "9f2c4b1ad0e87c6a5b43f1e2d9c8b7a6f5e4d3c2b1a09f8e7d6c5b4a39281706", code: "K7Q-4MX" })).toString("base64url"),
      };
    case "voice.ptt":
      params.down ? pttDown() : void pttUp();
      return { ok: true };
    case "voice.listen":
      listenCount++;
      pttDown();
      setTimeout(() => void pttUp(), 2500);
      return { ok: true };
    case "voice.stop":
      if (!pinnedVoice) setVoice("idle");
      return { ok: true };
    case "voice.diagnostics":
      return { enrolled, turns: 0, interruptions: 0, ducks: 0, errors: 0, empty: 0, disconnected: 0, filtered: 0, partialMs: 396, pauseMs: 0, intervals: [] };
    case "voice.speaker":
      if (params.action !== "cancel") enrolled = params.action === "enroll";
      return { enrolled };
    case "voice.alwaysOn":
      if (typeof params?.on === "boolean") {
        if (!settings.voice.enabled) throw new Error("Voice is turned off in Settings → Voice.");
        if (params.on !== alwaysOn) alwaysOnSwitches++;
        alwaysOn = params.on;
        broadcast("voice.state", { state: pinnedVoice ?? voiceState });
      }
      return { alwaysOn };
    case "voice.voices":
      await sleep(150);
      return voices;
    case "voice.preview":
      // The mock never plays audio; it logs the request so a test can check what would have been spoken.
      console.log("[mock] voice.preview", JSON.stringify(params));
      return { ok: true };
    case "persona.prompt":
      if (!params?.preset || params.preset === "custom") throw new Error(`Unknown personality "${params?.preset}".`);
      return { text: `You are ${settings.persona.name}, ${settings.persona.userName || "the user"}'s personal assistant (${params.preset}, mock text).` };
    case "voice.speak":
      return { streamId: randomUUID() };
    case "setup.status":
      return setup;
    case "setup.install":
      if (typeof params?.helpers === "boolean") setup.helpers = params.helpers;
      if (params?.llm) void simulateLlm(params.llm);
      if (setup.helpers === false) setup.models = [];
      void simulateInstall();
      return { ok: true };
    case "setup.hardware":
      await sleep(300);
      return hardware;
    case "setup.connect":
      void simulateConnect(params.provider);
      return { ok: true };
    case "setup.complete":
      setup.onboarded = true;
      broadcast("setup.status", setup);
      return { ok: true };
    case "t3.threads":
      await sleep(250);
      return t3;
    case "system.stats":
      return stats();
    case "chat.retry":
    case "chat.edit": {
      const c = conversations.get(params.conversationId);
      if (!c) throw new Error("Conversation not found");
      let idx;
      if (method === "chat.edit") {
        idx = c.messages.findIndex((m) => m.id === params.messageId);
        if (idx < 0 || c.messages[idx].role !== "user") throw new Error("That message can't be edited.");
      } else {
        idx = c.messages.map((m) => m.role).lastIndexOf("user");
        if (idx < 0) throw new Error("Nothing to answer again.");
      }
      const user = c.messages[idx];
      const removed = c.messages.slice(idx + 1).map((m) => m.id);
      c.messages = c.messages.slice(0, idx + 1);
      if (removed.length) broadcast("messages.removed", { conversationId: c.summary.id, messageIds: removed });
      if (method === "chat.edit") {
        user.text = params.text;
        broadcast("message.updated", { ...user });
      }
      // "Try again with…" (chat.retry with a model): that model answers and the chat keeps it, as in core.
      const pick = method === "chat.retry" && params.provider ? { provider: params.provider, model: params.model } : {};
      return runTurn({ conversationId: c.summary.id, text: user.text, reuseUser: user, ...pick });
    }
    case "timers.list":
      return sortedTimers();
    case "timers.cancel":
      return cancelMockTimer(params.id);
    case "timers.skip": {
      const t = timers.find((x) => x.id === params.id);
      if (!t) throw new Error("That timer or reminder is no longer pending.");
      if (!t.repeat) return cancelMockTimer(params.id);
      t.dueAt += t.repeat.freq === "weekly" ? 7 * day : day;
      broadcast("timers.updated", sortedTimers());
      return { ok: true, timer: t };
    }
    case "timers.update": {
      const t = timers.find((x) => x.id === params.id);
      if (!t) throw new Error("That timer or reminder is no longer pending.");
      if (params.label !== undefined) t.label = params.label;
      if (params.prompt !== undefined) {
        t.prompt = params.prompt;
        if (t.call) t.call = { ...t.call, purpose: params.prompt };
      }
      if (params.at !== undefined) t.dueAt = params.at;
      if (params.repeat === null) delete t.repeat;
      else if (params.repeat) {
        t.repeat = params.repeat;
        if (params.at === undefined && params.repeat.time) {
          // Rough next run (the real core uses recurrence.ts): the next HH:MM.
          const [h, m] = params.repeat.time.split(":").map(Number);
          const d = new Date();
          d.setHours(h, m, 0, 0);
          if (d.getTime() <= Date.now()) d.setDate(d.getDate() + 1);
          t.dueAt = d.getTime();
        }
      }
      if (params.paused !== undefined) {
        if (params.paused) t.paused = true;
        else delete t.paused;
      }
      broadcast("timers.updated", sortedTimers());
      return t;
    }
    case "timers.ack":
      timerAcks++;
      return { ok: true, cancelled: false };
    case "timers.snooze": {
      const t = timers.find((x) => x.id === params.id);
      if (!t) throw new Error("That timer has already gone off.");
      t.dueAt = Math.max(t.dueAt, Date.now()) + params.minutes * min;
      broadcast("timers.updated", sortedTimers());
      return t;
    }
    case "timers.create": {
      const t = { id: randomUUID(), kind: params.kind, label: params.label, prompt: params.prompt, repeat: params.repeat, dueAt: params.at ?? Date.now() + hour, createdAt: Date.now() };
      if (params.call) {
        if (!settings.calls?.enabled) throw new Error("Calls for me is turned off. Turn it on in Settings → Calls for me first.");
        if (!settings.calls?.myNumber) throw new Error("Enter Your number in Settings → Calls for me first.");
        const p = String(params.call.purpose).trim();
        t.call = { purpose: p, kind: params.call.kind };
        t.prompt = p;
        t.label = params.label || CALL_LABELS[params.call.kind] || p.replace(/^(remind me to|to)\s+/i, "").replace(/^\w/, (c) => c.toUpperCase());
        if (params.repeat?.time && params.at === undefined) {
          const [h, m] = params.repeat.time.split(":").map(Number);
          const d = new Date();
          d.setHours(h, m, 0, 0);
          const ok = (x) => (params.repeat.days?.length ? params.repeat.days.includes(x.getDay()) : params.repeat.freq !== "weekdays" || (x.getDay() > 0 && x.getDay() < 6));
          while (d.getTime() <= Date.now() || !ok(d)) d.setDate(d.getDate() + 1);
          t.dueAt = d.getTime();
        }
      }
      timers.push(t);
      broadcast("timers.updated", sortedTimers());
      return t;
    }
    case "lists.list":
    case "lists.get":
    case "lists.add":
    case "lists.update":
    case "lists.remove":
    case "lists.clearDone":
      return listsRpc(method, params);
    case "commitments.list":
    case "commitments.update":
    case "goals.list":
    case "goals.log":
    case "goals.remove":
    case "notices.held":
    case "notices.dismiss":
      return proactiveRpc(method, params);
    case "setup.checklist":
      return checklistItems();
    case "guide.get": {
      const g = mockGuide();
      return params?.rev && params.rev === g.rev ? { rev: g.rev, unchanged: true } : g;
    }
    case "browser.openProfile":
      if (SATELLITE) throw new Error(`Argus's Chrome is on ${MAIN}. Sign in to sites there.`);
      checklistDone.add("browser");
      return { ok: true };
    case "chrome.status":
      return { ...chromeState, research: { never: Array.isArray(settings.research?.never) ? settings.research.never : MOCK_NEVER, builtIn: !Array.isArray(settings.research?.never) } };
    case "vault.status":
      return vaultStatus();
    case "vault.recent":
      return vaultRecent().slice(0, params?.limit ?? 20);
    case "vault.own":
      return ownLogins;
    case "vault.save": {
      if (SATELLITE) throw new Error(`Logins are saved on ${MAIN}. Add or change them there.`);
      let u;
      try {
        u = new URL(/^https?:/i.test(params.url) ? params.url : `https://${params.url}`);
      } catch {}
      if (!u?.hostname.includes(".")) throw new Error("That isn't a website address. Use one like example.com or https://example.com/login.");
      const old = ownLogins.find((l) => l.id === params.id);
      const item = { id: old?.id ?? `lg_${Date.now()}`, site: u.hostname.replace(/^www\./, ""), url: u.origin + (u.pathname === "/" ? "" : u.pathname), username: params.username, hasCode: params.totp === undefined ? !!old?.hasCode : !!params.totp, updatedAt: Date.now() };
      ownLogins = [...ownLogins.filter((l) => l.id !== item.id), item].sort((a, b) => a.site.localeCompare(b.site));
      return ownLogins;
    }
    case "vault.remove":
      return (ownLogins = ownLogins.filter((l) => l.id !== params.id));
    case "vault.typed":
      return null;
    case "vault.answer":
      return { ok: true };
    case "vault.forPage":
      return [];
    case "vault.lock":
      if (vaultState.state === "ready") vaultState.state = vaultState.sessionLock ? "locked" : "signed-out";
      return vaultStatus();
    case "vault.setSites": {
      if (SATELLITE && LOCKED) throw new Error(`Change this on ${MAIN}. It doesn't let paired PCs change its settings.`);
      const sites = (Array.isArray(params?.sites) ? params.sites : []).filter((x) => x && typeof x.site === "string" && x.site.trim()).map((x) => ({ site: x.site.trim().toLowerCase().replace(/^https?:\/\//, "").replace(/^www\./, "").replace(/\/.*$/, ""), ...(x.account ? { account: x.account } : {}) }));
      settings = { ...settings, vault: { ...settings.vault, alwaysOk: sites } };
      broadcast("settings.updated", settings);
      return sites;
    }
    case "vault.install":
    case "vault.signIn":
    case "vault.unlock": {
      if (SATELLITE) throw new Error(`Proton Pass is set up on ${MAIN}. Do it there.`);
      if (vaultState.console) throw new Error("A Proton Pass window is already open. Finish there (or close it) first.");
      const kind = method.slice(6);
      vaultState.console = kind;
      setTimeout(() => {
        vaultState.console = null;
        vaultState.state = kind === "install" ? "signed-out" : "ready";
      }, 6000);
      return { ok: true };
    }
    case "chrome.open": {
      if (SATELLITE) throw new Error(`Argus's Chrome is on ${MAIN}. Open it there; Argus works in it from here too.`);
      if (!chromeState.browser) throw new Error("No Chromium-based browser found (Chrome, Edge or Brave).");
      if (chromeState.running && !chromeState.visible) throw new Error("Argus's Chrome is open in a way Argus can't see (it was started without Argus's shortcut). Close that Chrome window, then open it again from the Argus's Chrome shortcut, or ask me to open it.");
      const started = !chromeState.running;
      Object.assign(chromeState, { running: true, visible: true, tabs: Math.max(1, chromeState.tabs) });
      checklistDone.add("browser");
      return { started };
    }
    case "chrome.shortcuts":
      if (SATELLITE) throw new Error(`Argus's Chrome is on ${MAIN}. Make its shortcuts there.`);
      chromeState.shortcuts = { startMenu: true, desktop: true };
      return chromeState;
    case "call.current":
      // The mock never places calls (/mock/call shows a pretend one on hold).
      return mockCall;
    case "call.note": {
      // A note for Argus on the pretend call: kept as a note line, as the real session does.
      const text = String(params?.text ?? "").trim().slice(0, 300);
      if (!mockCall || !text) return { ok: false };
      mockCall = { ...mockCall, lines: [...mockCall.lines, { who: "note", text: `From Sam: ${text}`, at: Date.now() }] };
      broadcast("call.state", mockCall);
      return { ok: true };
    }
    case "factcheck.status":
      return factCheck;
    case "factcheck.start":
      return setFactCheck(true, 0);
    case "factcheck.stop":
      return setFactCheck(false, factCheck.claims.length);
    case "factcheck.dismiss":
      factCheck = { active: false, heardSeconds: 0, checked: 0, checking: 0, claims: [] };
      broadcast("factcheck.state", factCheck);
      return factCheck;
    case "readaloud.status":
      return readAloud;
    case "readaloud.control":
      if (params.action === "stop") readAloud = { active: false };
      else if (params.action === "pause" || params.action === "resume") readAloud = { ...readAloud, state: params.action === "pause" ? "paused" : "reading" };
      broadcast("readaloud.state", readAloud);
      return readAloud;
    case "activity.waiting":
      return t3.filter((t) => t.status === "waiting");
    case "activity.request":
      return t3.find((t) => t.id === params.threadId && t.status === "waiting") ?? null;
    case "automations.list":
      return [];
    case "activity.list":
      return activity.filter((a) => !params?.before || a.at < params.before).slice(0, params?.limit ?? 100);
    case "activity.undo": {
      const a = activity.find((x) => x.id === params.id);
      if (!a?.undoable) throw new Error("That can't be undone.");
      a.status = "undone";
      a.undoable = false;
      const backList = removedLists.get(a.id);
      if (backList) {
        removedLists.delete(a.id);
        lists = [...lists.filter((l) => l.id !== backList.id), backList];
        a.detail = "Put it back.";
        emitLists();
      }
      const back = cancelledTimers.get(a.id);
      if (back) {
        cancelledTimers.delete(a.id);
        timers.push(back);
        a.detail = "Brought it back.";
        broadcast("timers.updated", sortedTimers());
      }
      broadcast("activity.added", a);
      return a;
    }
    case "mail.status":
      return mail;
    case "mail.setClient":
      if (params.provider === "google") mail.clients.google = params.clientId ? { clientIdHint: `${params.clientId.slice(0, 6)}…${params.clientId.slice(-4)}`, hasSecret: !!params.clientSecret } : null;
      else mail.clients.microsoft = params.clientId ? { clientIdHint: `${params.clientId.slice(0, 6)}…${params.clientId.slice(-4)}` } : null;
      return mail;
    case "mail.connect": {
      const flowId = `f${Date.now()}`;
      mail.flows.set(flowId, { at: Date.now(), provider: params.provider });
      return params.device ? { flowId, userCode: "ABCD-EFGH", verificationUri: "https://microsoft.com/devicelogin" } : { flowId, url: "about:blank" };
    }
    case "mail.connectStatus": {
      const f = mail.flows.get(params.flowId);
      if (!f) return { state: "failed", error: "That sign-in isn't open any more." };
      if (Date.now() - f.at < 4000) return { state: "waiting" };
      mail.flows.delete(params.flowId);
      const email = f.provider === "google" ? "second@example.com" : "work@example.com";
      mail.accounts = [...mail.accounts.filter((a) => a.email !== email), { id: `x_${Date.now()}`, provider: f.provider, email, state: "new", needsYou: 0 }];
      return { state: "done", email };
    }
    case "mail.cancelConnect":
      mail.flows.delete(params.flowId);
      return { ok: true };
    case "mail.disconnect":
      mail.accounts = mail.accounts.filter((a) => a.id !== params.id);
      return mail;
    case "mail.setConfig":
      mail.config = { ...mail.config, ...params };
      return mail;
    case "mail.removeRule":
      mail.rules = mail.rules.filter((r) => r.id !== params.id);
      return mail;
    case "mail.checkNow":
      await sleep(600);
      for (const a of mail.accounts) if (a.state === "ok" || a.state === "new") Object.assign(a, { state: "ok", lastPoll: Date.now() });
      return mail;
    case "calendar.feeds":
      return calFeeds;
    case "calendar.addFeed": {
      await sleep(700);
      let host;
      try {
        host = new URL(params.url.replace(/^webcal:/i, "https:")).host;
      } catch {
        throw new Error("That isn't a calendar link. Copy the full address that ends in .ics.");
      }
      const f = { id: randomUUID(), name: params.name || host, host, ok: true, lastFetchedAt: Date.now(), eventCount: 12 };
      calFeeds = [...calFeeds, f];
      return f;
    }
    case "calendar.removeFeed":
      calFeeds = calFeeds.filter((f) => f.id !== params.id);
      return { ok: true };
    case "calendar.events":
      return calEvents();
    case "calendar.create": {
      await sleep(300);
      const e = params.event ?? {};
      if (!e.title?.trim()) throw new Error("Give the event a name.");
      const event = { id: `j_${randomUUID().slice(0, 8)}`, feedId: "jarvis", source: "jarvis", calendarName: "Argus", title: e.title.trim(), start: e.start, end: e.end ?? e.start, ...(e.allDay ? { allDay: true } : {}), ...(e.location ? { location: e.location } : {}), ...(e.notes ? { notes: e.notes } : {}), ...(e.alerts ? { alerts: e.alerts } : {}), ...(e.repeat ? { repeat: e.repeat } : {}) };
      ownEvents = [...ownEvents, event];
      broadcast("calendar.updated", { alerts: [] });
      return { event, conflicts: calEvents().filter((x) => x.id !== event.id && x.feedId !== "alarms" && x.end > event.start && x.start < event.end) };
    }
    case "calendar.update": {
      const i = ownEvents.findIndex((x) => x.id === params.eventId);
      if (i < 0) throw new Error("That event isn't on Argus's calendar.");
      const c = { ...params.changes };
      if (c.repeat === null) delete c.repeat;
      ownEvents[i] = { ...ownEvents[i], ...c };
      broadcast("calendar.updated", { alerts: [] });
      return { event: ownEvents[i], conflicts: [] };
    }
    case "calendar.delete":
      ownEvents = ownEvents.filter((x) => x.id !== params.eventId);
      broadcast("calendar.updated", { alerts: [] });
      return { ok: true };
    case "alarms.cancel": {
      const a = mockPhoneAlarms.find((x) => x.id === params.id);
      if (!a || a.state !== "pending") throw new Error("There's no phone alarm or timer with that id.");
      await sleep(400);
      a.state = "cancelled";
      broadcast("calendar.updated", { alerts: [] });
      return { ok: true, text: `Asked the clock app to turn off the ${String(a.hour).padStart(2, "0")}:${String(a.minute).padStart(2, "0")} alarm.` };
    }
    case "alarms.report":
      return { ok: true, used: (params.items ?? []).map((i) => i.key) };
    case "lights.status":
      return lights;
    case "lights.signIn":
      await sleep(900);
      if (!params.password) throw new Error("Enter your AiDot password.");
      lights = mockLights();
      broadcast("lights.updated", lights);
      return lights;
    case "lights.signOut":
      lights = { provider: "aidot", signedIn: false, devices: [] };
      broadcast("lights.updated", lights);
      return lights;
    case "lights.refresh":
      await sleep(500);
      return lights;
    case "lights.set": {
      for (const d of lights.devices) {
        if ((params.id && d.id === params.id) || (params.room && d.room === params.room)) {
          for (const k of ["on", "brightness", "colorTemp", "color"]) if (params[k] !== undefined) d[k] = params[k];
        }
      }
      broadcast("lights.updated", lights);
      return lights;
    }
    case "lights.ignore": {
      const d = lights.devices.find((x) => x.id === params.id);
      if (!d) throw new Error("That light isn't on the account any more.");
      if (params.ignored) d.ignored = true;
      else delete d.ignored;
      broadcast("lights.updated", lights);
      return lights;
    }
    case "lights.presets":
      return [...MOCK_PRESETS, ...savedPresets];
    case "lights.applyPreset": {
      await sleep(400);
      const p = [...MOCK_PRESETS, ...savedPresets].find((x) => x.id === params.id);
      if (!p) throw new Error(`No lighting preset called "${params.id}".`);
      for (const d of lights.devices) {
        if (params.room && d.room !== params.room) continue;
        const l = p.look ?? p.lights?.find((x) => x.id === d.id);
        if (l) for (const k of ["on", "brightness", "colorTemp", "color"]) if (l[k] !== undefined) d[k] = l[k];
      }
      broadcast("lights.updated", lights);
      return lights;
    }
    case "lights.savePreset": {
      const name = String(params.name ?? "").trim();
      if (!name) throw new Error("Give the preset a name.");
      savedPresets = savedPresets.filter((x) => x.name.toLowerCase() !== name.toLowerCase());
      savedPresets.push({ id: `p_${Date.now()}`, name, lights: lights.devices.filter((d) => d.online).map((d) => ({ id: d.id, name: d.name, on: !!d.on, brightness: d.brightness, ...(d.color ? { color: d.color } : { colorTemp: d.colorTemp }) })) });
      const list = [...MOCK_PRESETS, ...savedPresets];
      broadcast("lights.presets", list);
      return list;
    }
    case "lights.deletePreset": {
      savedPresets = savedPresets.filter((x) => x.id !== params.id);
      const list = [...MOCK_PRESETS, ...savedPresets];
      broadcast("lights.presets", list);
      return list;
    }
    case "t3.send":
      await sleep(300);
      return { ok: true };
    case "presence.active":
      return {};
    case "briefing.prefs":
      return mockBriefingPrefs();
    case "briefing.forgetFeedback":
      mockFeedback.more = [];
      mockFeedback.less = [];
      return mockBriefingPrefs();
    case "research.open":
      return { ok: true };
    case "watchers.list":
      return mockWatchers;
    case "watchers.pause": {
      const w = mockWatchers.find((x) => x.id === params.id);
      if (w) w.status = params.paused ? "paused" : "active";
      return mockWatchers;
    }
    case "watchers.remove":
      mockWatchers = mockWatchers.filter((x) => x.id !== params.id);
      return mockWatchers;
    case "briefing.run": {
      const r = await runTurn({ text: "Briefing, please.", source: "system", voice: true, presetCalls: briefingWidgets(), planned: { tools: [], reply: BRIEFING_REPLY } });
      return { conversationId: r.conversationId };
    }
    case "agentwall.watch":
      return wall.watch(ws, !!params.on);
    case "files.status":
      return fileIndex;
    case "files.setConfig": {
      const folders = (params.folders ?? fileIndex.folders.map((f) => f.path)).map((p) => String(p).trim()).filter(Boolean);
      if (folders.some((p) => !/^[A-Za-z]:[\\/]/.test(p))) throw new Error("There's no folder at that path.");
      fileIndex = {
        ...fileIndex,
        folders: folders.map((p) => fileIndex.folders.find((f) => f.path === p) ?? { path: p, exists: true, files: 0 }),
        exclude: params.exclude ?? fileIndex.exclude,
        // Code projects (folders with a .git below a picked one): in the mock, including them adds files.
        includeCode: params.includeCode ?? fileIndex.includeCode,
        ...(params.includeCode !== undefined && params.includeCode !== !!fileIndex.includeCode ? { files: fileIndex.files + (params.includeCode ? 960 : -960) } : {}),
        suggested: fileIndex.suggested.filter((s) => !folders.includes(s)),
        state: folders.length ? "scanning" : "off",
      };
      if (!folders.length) Object.assign(fileIndex, { files: 0, chunks: 0, embedded: 0, queued: 0, failed: 0, bytes: 0, current: undefined });
      setTimeout(() => {
        fileIndex = { ...fileIndex, state: fileIndex.folders.length ? "idle" : "off", queued: 0, current: undefined, lastScanAt: Date.now() };
        broadcast("files.status", fileIndex);
      }, 1500);
      return fileIndex;
    }
    case "files.rescan":
      fileIndex = { ...fileIndex, state: "scanning" };
      setTimeout(() => broadcast("files.status", (fileIndex = { ...fileIndex, state: "idle", lastScanAt: Date.now() })), 1200);
      return fileIndex;
    case "files.open":
      return { ok: true };
    case "study.decks":
      return decks;
    case "study.deleteDeck":
      decks = decks.filter((d) => d.id !== params.id);
      broadcast("study.decks", decks);
      return { ok: true };
    case "memory.projects":
      return projectsOf();
    case "satellite.status":
      return satellite;
    case "calls.gv.status":
    case "calls.gv.signin": {
      // In a browser window until "Move into Argus": the sign-in window is open for 6 s, then the line is in the app.
      if (method === "calls.gv.signin" && !gvMock.inApp) gvMock.until ||= Date.now() + 6000;
      if (gvMock.until && Date.now() > gvMock.until) Object.assign(gvMock, { inApp: true, until: 0 });
      const where = gvMock.inApp ? { browser: "Argus", inApp: true } : { browser: "Brave", canMoveIn: true, ...(gvMock.until ? { signingIn: true } : {}) };
      return { ...where, running: true, signedIn: true, account: "sam.test@example.com", checkedAt: Date.now(), cable: "ok" };
    }
    case "voice.google":
      // On a laptop: this PC has no key of its own (it borrows the main PC's voice); { on: "main" } is the main PC's.
      return SATELLITE && params.on !== "main"
        ? { configured: false, month: "2026-11", chars: 0, cap: 950_000, speaking: "main-pc" }
        : { configured: true, keyHint: "AIzaSyB…x7Qa", month: "2026-11", chars: 184_220, cap: 950_000, speaking: "google" };
    default:
      if (method.startsWith("money.")) return moneyRpc(method, params, (data) => broadcast("money.updated", data));
      throw new Error(`Unknown method ${method}`);
  }
}

const gvMock = { inApp: false, until: 0 };

const stats = () => ({
  cpu: 5 + Math.random() * 8,
  ram: 41 + Math.random() * 2,
  gpu: 2 + Math.random() * 4,
  vram: 38,
  netDown: 120_000,
  netUp: 18_000,
  ramUsedMiB: 13_420,
  ramTotalMiB: 32_535,
  vramUsedMiB: 6_220,
  vramTotalMiB: 16_376,
  gpuName: "NVIDIA GeForce RTX 4070 Ti SUPER",
  gpuTempC: 44 + Math.round(Math.random() * 3),
  llm: { state: "ready", model: "Qwen3.6-35B-A3B-Q4_K_M.gguf", onCpu: false },
});

// ───────────────────────── Servers ─────────────────────────

const server = http.createServer((req, res) => {
  const url = new URL(req.url ?? "/", "http://x");
  const json = (o) => {
    res.writeHead(200, { "content-type": "application/json", "access-control-allow-origin": "*" });
    res.end(JSON.stringify(o));
  };
  if (url.pathname === "/health") return json({ ok: true, version: "0.0.0-mock" });
  if (url.pathname === "/mock/voice") {
    const state = url.searchParams.get("state");
    if (state === "release" || !state) {
      pinnedVoice = null;
      clearInterval(pinTimer);
      setVoice("idle");
      return json({ ok: true });
    }
    pinnedVoice = state;
    const level = Number(url.searchParams.get("level") ?? 0.5);
    setVoice(state, level);
    clearInterval(pinTimer);
    pinTimer = setInterval(() => pinnedVoice && broadcast("voice.state", { state: pinnedVoice, level: Math.max(0, Math.min(1, level + (Math.random() - 0.5) * 0.5)) }), 66);
    const tr = url.searchParams.get("transcript");
    lastTranscript = tr ? { text: tr, final: false } : null;
    if (tr) broadcast("voice.transcript", lastTranscript);
    return json({ ok: true });
  }
  if (url.pathname === "/mock/alwayson") {
    // ?on=1|0 switches it as if by voice; without it, reports the state and how often voice.alwaysOn switched it.
    const on = url.searchParams.get("on");
    if (on === "1" || on === "0") {
      alwaysOn = on === "1";
      broadcast("voice.state", { state: pinnedVoice ?? voiceState });
    }
    return json({ alwaysOn, switches: alwaysOnSwitches, listens: listenCount });
  }
  if (url.pathname === "/mock/browser") {
    // ?task=…&steps=N[&step=…][&more=N][&browser=chrome][&conversation=<id>]  or  ?on=0: a browser job (browser.job).
    // &stopFails=1|0 (on its own too): browser.stop fails from now on, or works again.
    const fails = url.searchParams.get("stopFails");
    if (fails === "1" || fails === "0") {
      browserStopFails = fails === "1";
      if ([...url.searchParams.keys()].length === 1) return json({ ok: true, stopFails: browserStopFails, state: browserJob });
    }
    if (url.searchParams.get("on") === "0") setBrowserJob(null);
    else {
      const q = (k) => url.searchParams.get(k);
      setBrowserJob({
        active: true,
        task: q("task") ?? "Compare prices for the Example Kettle K2",
        steps: Number(q("steps") ?? 3),
        ...(q("step") ?? "Clicking “Add to basket”" ? { step: q("step") ?? "Clicking “Add to basket”" } : {}),
        conversationId: q("conversation") ?? [...conversations.values()][0]?.summary?.id,
        browser: q("browser") === "chrome" ? "chrome" : "app",
        ...(Number(q("more")) > 0 ? { more: Number(q("more")) } : {}),
      });
    }
    return json({ ok: true, state: browserJob });
  }
  if (url.pathname === "/mock/computer") {
    // ?phase=acting|thinking|asking[&task=…&steps=N]  or  ?on=0: the computer-use banner's state (computer.state).
    if (url.searchParams.get("on") === "0") setComputer(null);
    else
      setComputer({
        active: true,
        task: url.searchParams.get("task") ?? "add a Total row to the budget sheet in Excel",
        phase: url.searchParams.get("phase") ?? "acting",
        steps: Number(url.searchParams.get("steps") ?? 4),
        monitor: { x: 0, y: 0, width: 1920, height: 1080 },
        stopKey: "Ctrl+Alt+End",
      });
    return json({ ok: true, state: computerState });
  }
  if (url.pathname === "/mock/turn") {
    // ?conversation=<id> continues that chat (a phone or a routine adding to it while the desktop isn't showing it).
    void runTurn({ conversationId: url.searchParams.get("conversation") ?? undefined, text: url.searchParams.get("text") ?? "Hello", voice: url.searchParams.get("voice") === "1", source: url.searchParams.get("voice") === "1" ? "desktop-voice" : "desktop-text" }).then(json);
    return;
  }
  if (url.pathname === "/mock/briefing") {
    void runTurn({ text: "Briefing, please.", source: "system", voice: url.searchParams.get("voice") === "1", presetCalls: briefingWidgets(), planned: { tools: [], reply: BRIEFING_REPLY } }).then(json);
    return;
  }
  if (url.pathname === "/mock/acks") return json({ n: timerAcks });
  if (url.pathname === "/mock/held") return json(setHeld(url.searchParams));
  if (url.pathname === "/mock/notify") {
    // ?actions=1: a commitment's nudge with its buttons (notices.act answers them). ?call=10: a reminder that turns
    // into a call in 10 minutes unless it's answered.
    const callIn = Number(url.searchParams.get("call")) || 0;
    // ?restored=1[&conversation=<id>]: core's notice after a backup restore that left held messages in one chat.
    if (url.searchParams.get("restored") === "1") {
      const newest = [...conversations.values()].sort((a, b) => b.summary.updatedAt - a.summary.updatedAt)[0];
      const conversationId = url.searchParams.get("conversation") ?? newest?.summary.id;
      broadcast("notify", { id: randomUUID(), title: "Restored from a backup", body: "1 message that was waiting is on hold: it may already have been sent. Send or skip it in its chat.", level: "warning", conversationId });
      return json({ ok: true, conversationId });
    }
    const actions = url.searchParams.get("actions") === "1" ? [{ id: "done", label: "Done" }, { id: "snooze", label: "In an hour" }, { id: "drop", label: "Drop" }] : undefined;
    broadcast("notify", { id: randomUUID(), title: url.searchParams.get("title") ?? (actions ? "Send Sam the doc" : "Reminder"), body: url.searchParams.get("body") ?? (actions ? "You said you'd send Sam the doc today. Done?" : `Submit the stats assignment${callIn ? ` · I'll call you in ${callIn} min unless you answer this.` : ""}`), level: "info", ...(actions ? { actions } : { timerId: "tm1" }), ...(callIn ? { callInMin: callIn } : {}) });
    return json({ ok: true });
  }
  if (url.pathname === "/mock/chrome") return json(setChrome(url.searchParams));
  if (url.pathname === "/mock/vault") return json(setVault(url.searchParams));
  if (url.pathname === "/mock/checklist") {
    checklistDone = new Set((url.searchParams.get("done") ?? "").split(",").filter(Boolean));
    broadcast("settings.updated", settings);
    return json(checklistItems());
  }
  if (url.pathname === "/mock/setup") {
    setup.onboarded = url.searchParams.get("onboarded") !== "0";
    for (const k of ["claude", "codex"]) if (url.searchParams.has(k)) setup[k] = url.searchParams.get(k) === "1";
    if (url.searchParams.has("provider")) {
      settings.provider = url.searchParams.get("provider");
      broadcast("settings.updated", settings);
    }
    broadcast("setup.status", setup);
    return json(setup);
  }
  if (url.pathname === "/mock/factcheck") return json(setFactCheck(url.searchParams.get("on") !== "0", Number(url.searchParams.get("claims") ?? 2)));
  if (url.pathname === "/mock/mail") {
    // empty=1: nothing set up yet (no OAuth clients, no accounts), as on a fresh install.
    if (url.searchParams.get("empty") === "1") Object.assign(mail, { clients: { google: null, microsoft: null }, accounts: [], rules: [] });
    return json(mail);
  }
  if (url.pathname === "/mock/readaloud") {
    readAloud = url.searchParams.get("on") === "0" ? { active: false } : { active: true, title: "Rivers of Europe", state: url.searchParams.get("paused") === "1" ? "paused" : "reading", paragraph: 3, paragraphs: 14, speed: 1 };
    broadcast("readaloud.state", readAloud);
    return json(readAloud);
  }
  if (url.pathname === "/mock/call") {
    const now = Date.now();
    mockCall = url.searchParams.get("hold") === "0" ? null : {
      callId: "mock-call", conversationId: "mock", name: "Example Bank", number: "(312) 555-2368", goal: "ask why the bill went up",
      state: "connected", startedAt: now - 400_000, answeredAt: now - 390_000, maxSeconds: 180, onHoldSince: now - 372_000, holdSound: "music",
      lines: [{ who: "them", text: "For billing, press 2.", at: now - 388_000 }, { who: "note", text: "Pressed 2", at: now - 380_000 }, { who: "them", text: "Your call is important to us. Please stay on the line.", at: now - 372_000 }],
    };
    if (mockCall) broadcast("call.state", mockCall);
    return json(mockCall);
  }
  if (url.pathname === "/mock/backups") {
    mockRestore = url.searchParams.get("restore");
    if (url.searchParams.has("mirror")) mockMirror = url.searchParams.get("mirror") || null;
    return json({ mockRestore, mockMirror });
  }
  if (url.pathname === "/mock/wall") return json(wall.setCount(Number(url.searchParams.get("n") ?? 4), url.searchParams.get("live") !== "0", Number(url.searchParams.get("bare") ?? -1)));
  if (url.pathname === "/mock/wall/finish") return json(wall.finish(Number(url.searchParams.get("i") ?? 0), url.searchParams.get("failed") === "1"));
  if (url.pathname === "/mock/wall/open") {
    broadcast("agentwall.window", { open: url.searchParams.get("open") !== "0" });
    return json({ ok: true });
  }
  res.writeHead(404);
  res.end();
});

const wss = new WebSocketServer({ noServer: true });
server.on("upgrade", (req, socket, head) => {
  const url = new URL(req.url ?? "/", "http://x");
  if (!["/ws", "/audio/in", "/audio/out"].includes(url.pathname)) return socket.destroy();
  wss.handleUpgrade(req, socket, head, (ws) => {
    if (url.pathname === "/audio/in") {
      let frames = 0;
      ws.on("message", (data, isBinary) => {
        if (isBinary) {
          if (++frames % 250 === 0) log(`audio/in: ${frames} frames`);
          return;
        }
        const m = JSON.parse(String(data));
        log("audio/in", m);
        if (m.t === "ptt") m.down ? pttDown() : void pttUp();
        if (m.t === "cancel" && !pinnedVoice) setVoice("idle");
      });
      return;
    }
    if (url.pathname === "/audio/out") {
      audioOut.add(ws);
      ws.on("message", (d) => log("audio/out <-", String(d)));
      ws.on("close", () => audioOut.delete(ws));
      return;
    }
    let authed = false;
    ws.on("message", async (data) => {
      let msg;
      try {
        msg = JSON.parse(String(data));
      } catch {
        return;
      }
      if (!authed) {
        // A phone pairing through phone-front.mjs: any code is taken.
        if (msg.t === "pair") return send(ws, { t: "paired", token: `mock-${randomUUID()}`, desktopName: "Home-PC" });
        if (msg.t !== "hello") return ws.close(4401, "hello first");
        authed = true;
        clients.add(ws);
        log(`hello from ${msg.device?.name}`);
        send(ws, { t: "welcome", protocol: 1, coreVersion: "0.0.0-mock", desktopName: SATELLITE ? "Sam-Laptop" : "Home-PC", settings, voiceState: pinnedVoice ?? voiceState, ...(alwaysOn ? { alwaysOn } : {}), ...(SATELLITE ? { satellite } : {}), ...(OLD_PC ? {} : { lockedTurns: true }) });
        if (pinnedVoice && lastTranscript) send(ws, { t: "ev", ev: "voice.transcript", data: lastTranscript });
        return;
      }
      if (msg.t === "rpc") {
        if (LOG_RPC && ["chat.send", "alarms.report", "browser.job", "browser.stop", "computer.state", "computer.stop"].includes(msg.method)) console.log(`[rpc] ${msg.method} ${JSON.stringify(msg.params ?? {})}`);
        try {
          const result = await handleRpc(ws, msg.method, msg.params ?? {});
          send(ws, { t: "rpc.result", id: msg.id, ok: true, result });
        } catch (e) {
          send(ws, { t: "rpc.result", id: msg.id, ok: false, error: e instanceof Error ? e.message : String(e) });
        }
      }
    });
    ws.on("close", () => {
      clients.delete(ws);
      wall.drop(ws);
    });
  });
});

setInterval(() => broadcast("stats", stats()), 2000).unref();

server.listen(PORT, "127.0.0.1", () => {
  console.log(`JARVIS_CORE_READY ${PORT}`);
  log(`mock core on ws://127.0.0.1:${PORT}/ws${FRESH ? " (fresh install)" : ""}${EMPTY ? " (empty)" : ""}`);
});
