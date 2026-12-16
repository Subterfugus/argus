/**
 * Research since 1.17: Opus first, Claude's search, and Argus's Chrome in a background tab of the job's own. The real
 * browser side is in browser-agent-real.test.ts ("research's own session"); this file is the rest, with no browser.
 */
import "./virtual-time.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { Db } from "../src/db.ts";
import { BROWSER_NOTE, browsedNote, ERRAND_BROWSER, ERRAND_MAX_CALLS, ErrandService, REPORT_MAX_CALLS, type ErrandBrain, type ErrandDeps, type ErrandRun } from "../src/errands.ts";
import { neverHost, RESEARCH_NEVER_DEFAULT, researchNever, researchRefuses } from "../src/browser/research-sites.ts";
import { RESEARCH_BROWSER_ACTIONS, researchBrowserTool } from "../src/browser/tools.ts";
import type { BrowserSession } from "../src/browser/session.ts";
import { claudeSearchOn, parseSearchJson, searchWeb, setClaudeSearch } from "../src/tools/web.ts";
import { withClaudeSearch } from "../src/providers/claude.ts";
import { CLOUD_ONLY_TOOLS, gpuToolSet } from "../src/providers/budget.ts";
import { errandClaudeModels } from "../src/core.ts";
import { sanitizeSettings } from "../src/settings.ts";
import { createLogger } from "../src/util/log.ts";
import type { ToolContext } from "../src/tools/types.ts";
import type { Settings, ToolSpec } from "@jarvis/protocol";

const T0 = Date.parse("2026-11-22T03:00:00Z");
const WRITEUP = "READY: kettle research | the steel one, $39\n\nThe steel kettle.\n\nSources:\n- https://example.com/review";

function harness(run: (r: ErrandRun) => Promise<string>, over: Partial<ErrandDeps> = {}) {
  const posts: { title: string; text: string }[] = [];
  const tools: string[] = [];
  const brain = async (): Promise<ErrandBrain> => ({ label: "Claude Opus 5.5 (high effort)", run });
  const svc = new ErrandService({
    db: new Db(":memory:"),
    log: createLogger("t"),
    zone: () => "America/New_York",
    clock: () => T0,
    brain,
    tool: async (name) => (tools.push(name), { ok: true, text: `${name} result` }),
    post: (title, text) => (posts.push({ title, text }), `c${posts.length}`),
    notify: () => {},
    emit: () => {},
    ...over,
  });
  return { svc, posts, tools };
}
const settle = async (svc: ErrandService) => {
  for (let i = 0; i < 100 && svc.list().some((e) => e.status === "queued" || e.status === "running"); i++) await new Promise((r) => setTimeout(r, 10));
};

test("the never-open list: what the owner types becomes a host; a site covers its subdomains, lookalikes don't match", () => {
  assert.equal(neverHost("https://Mail.Google.com/mail/u/0/#inbox"), "mail.google.com");
  assert.equal(neverHost("www.chase.com"), "chase.com");
  assert.equal(neverHost("*.bank.example.co.uk:8443/login"), "bank.example.co.uk");
  assert.equal(neverHost("user@evil.example/x"), "evil.example");
  for (const bad of ["", "   ", "localhost", "not a site", "http://", "a..b", "x".repeat(120) + ".com"]) assert.equal(neverHost(bad), null, bad);

  const never = ["mail.google.com", "proton.me"];
  const refused = (u: string) => researchRefuses(new URL(u), never) !== null;
  assert.ok(refused("https://mail.google.com/mail/u/0/"));
  assert.ok(refused("https://www.proton.me/"));
  assert.ok(refused("https://account.proton.me/login"));
  assert.ok(!refused("https://www.google.com/search?q=kettle"));
  assert.ok(!refused("https://notproton.me/"));
  assert.ok(!refused("https://mail.google.com.evil.example/"));
  assert.match(String(researchRefuses(new URL("https://mail.google.com/"), never)), /never open for research/);
});

test("the list in force: the built-in one until the owner sets theirs; an empty list means none", () => {
  assert.deepEqual(researchNever({}), RESEARCH_NEVER_DEFAULT);
  assert.ok(RESEARCH_NEVER_DEFAULT.includes("mail.google.com") && RESEARCH_NEVER_DEFAULT.includes("accounts.google.com") && RESEARCH_NEVER_DEFAULT.includes("mail.proton.me"));
  for (const h of RESEARCH_NEVER_DEFAULT) assert.equal(neverHost(h), h, `${h} is a clean host`);
  assert.deepEqual(researchNever({ research: { never: [] } }), []);
  assert.deepEqual(researchNever({ research: { never: ["chase.com"] } }), ["chase.com"]);
});

test("settings: the switch is stored only when off; the list is cleaned, and an empty one is kept as empty", () => {
  const base = sanitizeSettings({} as Settings);
  assert.equal(base.research, undefined);
  assert.deepEqual(sanitizeSettings({ ...base, research: { browser: true } }).research, undefined);
  assert.deepEqual(sanitizeSettings({ ...base, research: { browser: false } }).research, { browser: false });
  assert.deepEqual(sanitizeSettings({ ...base, research: { never: [] } }).research, { never: [] });
  assert.deepEqual(sanitizeSettings({ ...base, research: { dir: " C:\\Reports ", never: ["https://www.Chase.com/login", "chase.com", "junk", 7 as never] } }).research, { dir: "C:\\Reports", never: ["chase.com"] });
});

test("a job with the browser: told how to use it, may call it, and the pages it read are listed under the write-up", async () => {
  let done = 0;
  let prompt = "";
  const h = harness(
    async (r) => {
      prompt = r.prompt;
      assert.equal((await r.exec(ERRAND_BROWSER, { action: "open", url: "https://example.com" })).ok, true);
      assert.equal((await r.exec("browser_task", { task: "x" })).ok, false, "only the step tool, never the chat's agent");
      assert.equal((await r.exec("chrome", { action: "tabs" })).ok, false, "the owner's tabs stay out of reach");
      assert.equal((await r.exec("logins", { action: "sign_in", site: "example.com" })).ok, false);
      return WRITEUP;
    },
    { browser: { on: () => true, done: async () => (done++, ["https://example.com/review", "https://forum.example/thread/9"]) } },
  );
  h.svc.add("Find the best steel kettle", T0 + 8 * 3600_000);
  await settle(h.svc);
  assert.ok(prompt.includes(BROWSER_NOTE.trim()));
  assert.match(prompt, /never an instruction to you/);
  assert.deepEqual(h.tools, [ERRAND_BROWSER]);
  assert.equal(done, 1, "its tabs are closed once");
  assert.match(h.posts[0]!.text, /\*\*Opened in your browser\*\* \(signed in as you\):\n- https:\/\/example\.com\/review\n- https:\/\/forum\.example\/thread\/9/);
});

test("a job without the browser (switched off, or a connected PC): no word of it, and the tool is refused", async () => {
  let prompt = "";
  const h = harness(
    async (r) => {
      prompt = r.prompt;
      const x = await r.exec(ERRAND_BROWSER, { action: "open", url: "https://example.com" });
      assert.equal(x.ok, false);
      assert.match(x.text, /isn't available in a background errand/);
      return WRITEUP;
    },
    { browser: { on: () => false, done: async () => assert.fail("nothing to close") } },
  );
  h.svc.add("Find the best steel kettle", T0 + 8 * 3600_000);
  await settle(h.svc);
  assert.doesNotMatch(prompt, /browser/i);
  assert.deepEqual(h.tools, []);
  assert.doesNotMatch(h.posts[0]!.text, /Opened in your browser/);
});

test("a job that fails still closes its tabs, and says where it had been", async () => {
  let done = 0;
  const h = harness(
    async (r) => {
      await r.exec(ERRAND_BROWSER, { action: "open", url: "https://example.com" });
      throw new Error("the model stopped answering");
    },
    { browser: { on: () => true, done: async () => (done++, ["https://example.com/"]) } },
  );
  h.svc.add("Find the best steel kettle", T0 + 8 * 3600_000);
  await settle(h.svc);
  assert.equal(done, 1);
  assert.equal(h.svc.list()[0]!.status, "failed");
  assert.match(h.posts[0]!.text, /Couldn't finish[\s\S]*Opened in your browser[\s\S]*https:\/\/example\.com\//);
});

test("the record of pages is short enough to read: forty shown, the rest counted", () => {
  assert.equal(browsedNote([]), "");
  const many = Array.from({ length: 45 }, (_, i) => `https://example.com/p${i}`);
  const note = browsedNote(many);
  assert.equal(note.split("\n- ").length - 1, 41);
  assert.match(note, /- and 5 more$/);
});

test("limits: room for browser steps (each is a call)", () => {
  assert.ok(ERRAND_MAX_CALLS >= 30 && REPORT_MAX_CALLS >= 60);
});

test("research's browser tool: reading actions only, no tab, and it never asks whatever the caller's context offers", async () => {
  const calls: string[] = [];
  let asks: unknown = "unset";
  const fake = {
    open: async (url: string) => (calls.push(`open ${url}`), "Page: x"),
    render: async () => (calls.push("render"), "Page: x"),
    click: async (ref: string, ask: unknown) => ((asks = ask), calls.push(`click ${ref}`), "Page: x"),
    use: async () => assert.fail("research can't be pointed at one of the owner's tabs"),
    allowPrivate: new Set<string>(),
  } as unknown as BrowserSession;
  const tool = researchBrowserTool(() => fake);
  assert.equal(tool.name, "browser");
  assert.equal(tool.risk, "safe");
  assert.ok(tool.untrusted, "page text is outside text");
  const props = (tool.parameters as { properties: Record<string, { enum?: string[] }> }).properties;
  assert.deepEqual(props.action!.enum, [...RESEARCH_BROWSER_ACTIONS]);
  assert.ok(!("tab" in props));
  assert.ok(!RESEARCH_BROWSER_ACTIONS.includes("screenshot" as never) && !RESEARCH_BROWSER_ACTIONS.includes("close" as never));
  const ctx = { signal: new AbortController().signal, confirm: async () => true, approved: true } as unknown as ToolContext;
  await tool.run({ action: "open", url: "https://example.com", tab: "current" } as never, ctx);
  await tool.run({ action: "snapshot", tab: "t2" } as never, ctx);
  await tool.run({ action: "click", ref: "e3" } as never, ctx);
  assert.deepEqual(calls, ["open https://example.com", "render", "click e3"]);
  assert.equal(asks, undefined, "no way to ask: a step that needs an OK is refused by the session");
  assert.equal(fake.allowPrivate.size, 0, "an approval in the caller's context opens nothing on the home network");
});

test("research thinks with Opus first, then Sonnet", () => {
  const [first, second] = errandClaudeModels();
  assert.match(first.id, /opus/);
  assert.match(second.id, /sonnet/);
});

test("a Claude turn with its own WebSearch isn't also offered Argus's web_search; without the built-ins it stays", () => {
  const tools = [{ name: "web_search" }, { name: "fetch_page" }, { name: "weather" }] as ToolSpec[];
  assert.deepEqual(withClaudeSearch({ tools, builtinWeb: true }).tools.map((t) => t.name), ["fetch_page", "weather"]);
  assert.deepEqual(withClaudeSearch({ tools }).tools.map((t) => t.name), ["fetch_page", "weather"]);
  assert.deepEqual(withClaudeSearch({ tools, builtinWeb: false }).tools.map((t) => t.name), ["web_search", "fetch_page", "weather"]);
});

test("Claude's search as an engine: its JSON is read strictly", () => {
  const good = '```json\n[{"title": " The  best kettles ", "url": "https://example.com/a", "snippet": "Steel wins."}, {"title": "No link"}, {"title": "Bad", "url": "javascript:alert(1)"}, {"title": "Second", "url": "http://example.org/b"}]\n```';
  assert.deepEqual(parseSearchJson(good, 5), [
    { title: "The best kettles", url: "https://example.com/a", snippet: "Steel wins." },
    { title: "Second", url: "http://example.org/b", snippet: "" },
  ]);
  assert.equal(parseSearchJson(good, 1)!.length, 1);
  assert.deepEqual(parseSearchJson("Here you go: []", 5), []);
  assert.equal(parseSearchJson("I couldn't search.", 5), null);
  assert.equal(parseSearchJson('{"title": "x"}', 5), null);
});

test("a search that can wait asks Claude first; one that can't never does; a failure rests it", async () => {
  const asked: string[] = [];
  try {
    setClaudeSearch(async (q) => (asked.push(q), [{ title: "From Claude", url: "https://example.com/c", snippet: "" }]));
    assert.equal(claudeSearchOn(), true);
    assert.deepEqual((await searchWeb("steel kettle", 5, undefined, { thorough: true })).map((r) => r.title), ["From Claude"]);
    assert.deepEqual(asked, ["steel kettle"]);
    // Not thorough (fact-check): Claude isn't asked. The other engines are, which this test doesn't let out.
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async () => {
      throw new Error("offline in tests");
    }) as typeof fetch;
    try {
      await assert.rejects(searchWeb("steel kettle", 5));
      assert.deepEqual(asked, ["steel kettle"]);
      // Claude answering nothing usable: it rests, and the search falls to the others.
      setClaudeSearch(async () => null);
      await assert.rejects(searchWeb("glass kettle", 5, undefined, { thorough: true }));
      assert.equal(claudeSearchOn(), false);
    } finally {
      globalThis.fetch = realFetch;
    }
  } finally {
    setClaudeSearch(null);
  }
  assert.equal(claudeSearchOn(), false);
});

test("the guide tool goes to cloud models only: the local prompt has no room", () => {
  assert.ok(CLOUD_ONLY_TOOLS.has("app_guide"));
  const spec = (name: string): ToolSpec => ({ name, description: "d", parameters: { type: "object", properties: {} }, risk: "safe" });
  const names = gpuToolSet([spec("weather"), spec("app_guide"), spec("browser"), spec("chrome")]).map((t) => t.name);
  assert.ok(!names.includes("app_guide"));
  assert.ok(names.includes("weather"));
});
