/**
 * Proton Pass (src/vault) without a browser: the pass-cli wrapper against a stand-in (test/fixtures/fake-pass-cli.mjs;
 * never the real CLI or a real vault), the status states, the always-OK list and who may change it, the card that
 * asks even in `full`, a declined card in Recent sign-ins, lock and auto-lock, and the console scripts.
 * The fills themselves are in vault-fill-real.test.ts.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import type { ConfirmRequest, Settings } from "@jarvis/protocol";
import { Core, pcSettingsPatch, phoneSettingsPatch } from "../src/core.ts";
import { Db } from "../src/db.ts";
import { defaultSettings, sanitizeSettings, sanitizeVault } from "../src/settings.ts";
import type { Client } from "../src/server.ts";
import type { BrowserSession } from "../src/browser/session.ts";
import type { Logger } from "../src/util/log.ts";
import { createLogger } from "../src/util/log.ts";
import { classify, PassCli, PassError } from "../src/vault/passcli.ts";
import { consoleScript } from "../src/vault/console.ts";
import { VaultService } from "../src/vault/index.ts";
import { tempDir } from "./tmp-dirs.ts";

const FAKE = path.join(import.meta.dirname, "fixtures", "fake-pass-cli.mjs");
/** The stand-in is a node script: starting one took over 10 s while the whole suite was starting browsers. A backstop. */
const FAKE_LIMIT_MS = 60_000;
const PW = "hunter2-correct-horse";
const OTHER_PW = "personal-vault-secret";

interface FakeItem {
  id: string;
  title: string;
  username?: string;
  email?: string;
  password?: string;
  urls?: string[];
  totp_uri?: string;
  totp?: string;
  modify_time?: string;
  type?: string;
}
function fake(state: Record<string, unknown>) {
  const dir = tempDir("jarvis-vault-");
  const stateFile = path.join(dir, "state.json");
  const logFile = path.join(dir, "calls.jsonl");
  const write = (s: Record<string, unknown>) => fs.writeFileSync(stateFile, JSON.stringify(s));
  write(state);
  return {
    dir,
    write,
    read: () => JSON.parse(fs.readFileSync(stateFile, "utf8")) as Record<string, unknown>,
    calls: () =>
      fs.existsSync(logFile)
        ? fs
            .readFileSync(logFile, "utf8")
            .trim()
            .split("\n")
            .filter(Boolean)
            .map((l) => JSON.parse(l) as { args: string[]; reason: string | null })
        : [],
    env: { FAKE_PASS_STATE: stateFile, FAKE_PASS_LOG: logFile },
  };
}
/** Runs `fn` with the fake's state in the environment pass-cli children inherit. */
async function withEnv<T>(env: Record<string, string>, fn: () => Promise<T>): Promise<T> {
  Object.assign(process.env, env);
  try {
    return await fn();
  } finally {
    for (const k of Object.keys(env)) delete process.env[k];
  }
}

const VAULTS: Record<string, FakeItem[]> = {
  Argus: [
    { id: "g1", title: "GitHub (work)", email: "mark@example.com", password: PW, urls: ["https://github.com/login"], totp_uri: "otpauth://totp/x?secret=JBSWY3DPEHPK3PXP", totp: "123456" },
    { id: "g2", title: "GitHub (me)", username: "octocat", password: PW, urls: ["https://github.com"] },
    { id: "b1", title: "BBC", email: "casey@example.com", password: PW, urls: ["https://account.bbc.co.uk/signin"] },
    { id: "n1", title: "A note", type: "note" },
  ],
  Personal: [{ id: "p1", title: "Bank", username: "me", password: OTHER_PW, urls: ["https://bank.example.com"] }],
};

function captureLog(into: string[]): Logger {
  const rec = (lvl: string) => (msg: string, data?: Record<string, unknown>) => into.push(`${lvl} ${msg} ${data ? JSON.stringify(data) : ""}`);
  const l: Logger = { debug: rec("debug"), info: rec("info"), warn: rec("warn"), error: rec("error"), child: () => l };
  return l;
}

const noBrowser = {
  tabs: async () => [],
  tab: async () => assert.fail("no browser in this test"),
  open: async () => {
    throw new Error("no browser in this test");
  },
  current: async () => assert.fail("no browser in this test"),
  use: async () => assert.fail("no browser in this test"),
} as unknown as BrowserSession;

function service(f: ReturnType<typeof fake>, over: Partial<ConstructorParameters<typeof VaultService>[0]> = {}) {
  const logged: string[] = [];
  const log = captureLog(logged);
  let settings: Settings = { ...defaultSettings(), vault: { vaultName: "Argus", alwaysOk: [], autoLockHours: 0 } };
  const consoles: string[] = [];
  let closeConsole: () => void = () => {};
  const db = new Db(":memory:");
  let now = 1_000_000;
  const v = new VaultService({
    log,
    db,
    dataDir: f.dir,
    settings: () => settings,
    patchSettings: (p) => (settings = { ...settings, ...p } as Settings),
    session: () => noBrowser,
    satellite: () => false,
    cli: new PassCli({ log: log.child("pass-cli"), command: [process.execPath, FAKE], timeoutMs: FAKE_LIMIT_MS }),
    console: (kind, cmd, closed) => {
      consoles.push(`${kind} ${cmd.length ? "cli" : "none"}`);
      closeConsole = closed;
    },
    now: () => now,
    ...over,
  });
  return {
    v,
    db,
    logged,
    consoles,
    closeConsole: () => closeConsole(),
    settings: () => settings,
    setSettings: (s: Partial<Settings>) => (settings = { ...settings, ...s }),
    advance: (ms: number) => (now += ms),
    f,
  };
}

test("pass-cli: lists one vault's logins without secrets, reads fields one by one, and wipes the password", async () => {
  const f = fake({ state: "ready", account: "owner@example.com", requireReason: true, vaults: VAULTS });
  await withEnv(f.env, async () => {
    const logged: string[] = [];
    const cli = new PassCli({ log: captureLog(logged), command: [process.execPath, FAKE], timeoutMs: FAKE_LIMIT_MS });
    assert.equal(await cli.version(), "1.4.2");
    assert.deepEqual(await cli.info(), { email: "owner@example.com", username: "owner", sessionHasLock: false });
    const items = await cli.listLogins("Argus");
    assert.deepEqual(
      items.map((i) => [i.id, i.shareId, i.title]),
      [
        ["g1", "share-Argus", "GitHub (work)"],
        ["g2", "share-Argus", "GitHub (me)"],
        ["b1", "share-Argus", "BBC"],
      ],
    );
    assert.equal(await cli.field("share-Argus", "g1", "urls", "listing"), "https://github.com/login");
    assert.equal(await cli.field("share-Argus", "g1", "username", "listing"), null, "a missing field is null");
    await assert.rejects(cli.field("share-Argus", "g1", "password" as never, "x"), /only reads usernames/);
    const login = await cli.viewLogin("share-Argus", "g1", "Argus is signing you in to github.com");
    assert.equal(login.password, PW);
    assert.equal(login.hasTotp, true);
    assert.deepEqual(login.urls, ["https://github.com/login"]);
    login.wipe();
    assert.equal(login.password, "");
    assert.ok(!JSON.stringify(login).includes("JBSWY3DPEHPK3PXP"), "the TOTP secret isn't kept");
    assert.equal(await cli.totp("share-Argus", "g1", "code"), "123456");
    // An item asked for by another vault's share id isn't there.
    await assert.rejects(cli.viewLogin("share-Argus", "p1", "x"), (e: unknown) => e instanceof PassError && e.kind === "not-found");
    const calls = f.calls();
    assert.ok(calls.filter((c) => c.args[1] === "view" || c.args[1] === "totp").every((c) => c.reason), "every item read carries PROTON_PASS_AGENT_REASON");
    assert.ok(calls.filter((c) => c.args[1] === "list").every((c) => c.args.includes("Argus") && !c.args.includes("Personal")));
    assert.ok(!logged.join("\n").includes(PW));
  });
});

test("pass-cli: errors are classified and never carry what stdout had", async () => {
  assert.equal(classify("Error: This operation requires an authenticated client", 1), "signed-out");
  assert.equal(classify("Error: Could not access the keyring: NoStorageAccess", 1), "keyring");
  assert.equal(classify("Error: Session is locked. Run `pass-cli session unlock` first", 1), "locked");
  assert.equal(classify("Error: Error finding vault", 1), "vault-missing");
  assert.equal(classify("Error: Item not found", 1), "not-found");
  assert.equal(classify("boom", null), "timeout");
  const f = fake({ state: "signed-out", vaults: VAULTS });
  await withEnv(f.env, async () => {
    const cli = new PassCli({ log: captureLog([]), command: [process.execPath, FAKE], timeoutMs: FAKE_LIMIT_MS });
    await assert.rejects(cli.info(), (e: unknown) => e instanceof PassError && e.kind === "signed-out" && /isn't signed in/.test(e.message));
    const missing = new PassCli({ log: captureLog([]), command: null });
    assert.equal(missing.installed(), false);
    await assert.rejects(missing.info(), (e: unknown) => e instanceof PassError && e.kind === "not-installed");
    const gone = new PassCli({ log: captureLog([]), command: [path.join(f.dir, "no-such-pass-cli.exe")] });
    await assert.rejects(gone.info(), (e: unknown) => e instanceof PassError && e.kind === "not-installed");
  });
});

test("status: each state the owner can be in, the vault named in settings, and the list of sites", async () => {
  const f = fake({ state: "ready", account: "owner@example.com", vaults: VAULTS });
  await withEnv(f.env, async () => {
    const s = service(f);
    let st = await s.v.status(true);
    assert.equal(st.state, "ready", st.message);
    assert.equal(st.logins, 3);
    assert.equal(st.account, "owner@example.com");
    assert.match(st.message, /3 logins in "Argus"/);
    const entries = await s.v.logins();
    assert.deepEqual(
      (await s.v.status()).sites,
      [
        { site: "bbc.co.uk", accounts: [{ title: "BBC", username: "casey@example.com" }] },
        {
          site: "github.com",
          accounts: [
            { title: "GitHub (work)", username: "mark@example.com" },
            { title: "GitHub (me)", username: "octocat" },
          ],
        },
      ],
    );
    assert.equal(entries.length, 3);
    // Listed again: unchanged logins aren't read again.
    const before = f.calls().length;
    await s.v.logins();
    assert.equal(f.calls().length - before, 1, "only the list itself");
    assert.ok(!JSON.stringify(st).includes(PW) && !JSON.stringify(entries).includes(PW));
    assert.ok(!f.calls().some((c) => c.args.includes("--output") && c.args[1] === "view"), "listing never reads a whole item (with its password)");

    for (const [state, want, re] of [
      ["signed-out", "signed-out", /isn't signed in/],
      ["keyring", "keyring", /Credential Manager/],
      ["locked", "locked", /locked/],
    ] as const) {
      f.write({ state, vaults: VAULTS });
      st = await s.v.status(true);
      assert.equal(st.state, want);
      assert.match(st.message, re);
      assert.equal(st.sites, undefined);
    }
    f.write({ state: "ready", vaults: VAULTS });
    s.setSettings({ vault: { vaultName: "Work stuff", alwaysOk: [], autoLockHours: 0 } });
    st = await s.v.status();
    assert.equal(st.state, "vault-missing");
    assert.match(st.message, /no vault named "Work stuff"/);

    const none = service(f, { cli: new PassCli({ log: captureLog([]), command: null }) });
    assert.equal((await none.v.status()).state, "not-installed");
    const sat = service(f, { satellite: () => true });
    assert.equal((await sat.v.status()).state, "unavailable");
  });
});

test("the logins tool: find shows usernames only; sign_in asks with a card unless the site is always OK; it says which login when there are several", async () => {
  const f = fake({ state: "ready", account: "owner@example.com", vaults: VAULTS });
  await withEnv(f.env, async () => {
    const s = service(f);
    const tool = s.v.tool();
    const ctx = { conversationId: "c1", callId: "x", signal: new AbortController().signal, log: captureLog([]), dataDir: f.dir, settings: s.settings, voice: false, services: null } as const;
    const found = (await tool.run({ action: "find" }, ctx)) as string;
    assert.match(found, /"GitHub \(work\)": mark@example\.com on github\.com/);
    assert.match(found, /"BBC": casey@example\.com on bbc\.co\.uk/);
    assert.ok(!found.includes(PW) && !found.includes(OTHER_PW) && !found.includes("Bank"), "only the Argus vault, and no password");

    await assert.rejects(async () => tool.check!({ action: "sign_in", site: "github.com" }, ctx), /2 logins for github\.com: "GitHub \(work\)" \(mark@example\.com\); "GitHub \(me\)" \(octocat\)\. Ask the user which one/);
    await assert.rejects(async () => tool.check!({ action: "sign_in", site: "bank.example.com" }, ctx), /no saved login for example\.com.*There are logins for: github\.com, bbc\.co\.uk/);
    await assert.rejects(async () => tool.check!({ action: "sign_in", site: "javascript:alert(1)" }, ctx), /isn't a website/);
    await assert.rejects(async () => tool.check!({ action: "sign_in" }, ctx), /Which site\?/);
    // A name the vault knows stands for its site ("BBC" → bbc.co.uk, "my github" → github.com); others still refused.
    assert.deepEqual(await tool.check!({ action: "sign_in", site: "the BBC site" }, ctx), { risk: "dangerous", always: true });
    await assert.rejects(async () => tool.check!({ action: "sign_in", site: "my GitHub" }, ctx), /2 logins for github\.com/);
    assert.match((await tool.run({ action: "find", site: "bbc" }, ctx)) as string, /Logins for bbc\.co\.uk/);
    await assert.rejects(async () => tool.check!({ action: "sign_in", site: "netflix" }, ctx), /isn't a website, and no saved login is named like it \(it has: github\.com, bbc\.co\.uk\)/);

    const args = { action: "sign_in" as const, site: "https://gist.github.com/x", account: "octocat" };
    assert.deepEqual(await tool.check!(args, ctx), { risk: "dangerous", always: true });
    const card = await tool.prepare!(args, ctx);
    assert.equal(card!.title, "Sign in to github.com as oc… with Proton Pass?");
    assert.match(card!.detail, /Opens https:\/\/github\.com in Argus's browser first/);
    assert.match(card!.detail, /The password never goes to the AI or the chat/);

    // Always OK for the site, or for one account on it.
    s.v.setSites([{ site: "github.com", account: "OCTOCAT" }]);
    assert.equal(await tool.check!(args, ctx), undefined);
    assert.deepEqual(await tool.check!({ ...args, account: "mark@example.com" }, ctx), { risk: "dangerous", always: true }, "another account still asks");
    s.v.setSites(["www.bbc.co.uk", { site: "evil" }, { site: "co.uk" }, "github.com", "GitHub.com"]);
    assert.deepEqual(s.settings().vault!.alwaysOk, [{ site: "bbc.co.uk" }, { site: "github.com" }], "sites are stored as registrable domains, nonsense dropped");
    assert.equal(await tool.check!({ action: "code", site: "bbc.co.uk" }, ctx), undefined);
  });
});

test("Take over: no sign-in card, and nothing read from Proton Pass, while the owner holds the built-in browser", async () => {
  const f = fake({ state: "ready", account: "owner@example.com", vaults: VAULTS });
  await withEnv(f.env, async () => {
    let held = true;
    const holding = { ...noBrowser, ownerHolds: () => held } as unknown as BrowserSession;
    const s = service(f, { session: () => holding });
    const tool = s.v.tool();
    const ctx = { conversationId: "c1", callId: "x", signal: new AbortController().signal, log: captureLog([]), dataDir: f.dir, settings: s.settings, voice: false, services: null } as const;
    const args = { action: "sign_in" as const, site: "bbc.co.uk" };
    await assert.rejects(async () => tool.check!(args, ctx), /took over the browser/);
    // Approved before the owner took over: the run stops before reading the login or typing.
    held = false;
    assert.deepEqual(await tool.check!(args, ctx), { risk: "dangerous", always: true });
    held = true;
    await assert.rejects(async () => tool.run(args, ctx), /took over the browser/);
    assert.ok(!f.calls().some((c) => c.args.includes("--output") && c.args.includes("view") && c.args.includes("json")), "the password was never read");
  });
});

test("Core: a sign-in asks even under `full`, isn't remembered, and a no is in Recent sign-ins; the list is the desktop's to change", async () => {
  const f = fake({ state: "ready", account: "owner@example.com", vaults: VAULTS });
  await withEnv(f.env, async () => {
    const dataDir = tempDir("jarvis-vault-core-");
    const core = new Core({ dataDir, log: createLogger("test"), dev: true, noVoice: true, noLlm: true, passCli: new PassCli({ log: createLogger("test"), command: [process.execPath, FAKE], timeoutMs: FAKE_LIMIT_MS }) });
    const confirms: ConfirmRequest[] = [];
    (core.hub as { emit: unknown }).emit = (ev: string, data: unknown) => {
      if (ev === "confirm.request") confirms.push(data as ConfirmRequest);
    };
    (core.hub as { emitTo: unknown }).emitTo = () => {};
    (core.audio as { toast: unknown }).toast = () => {};
    (core.audio as { overlay: unknown }).overlay = () => {};
    (core.computer as { browser: unknown }).browser = noBrowser;
    const results: string[] = [];
    core.providers.claude.runTurn = async (_i, h) => {
      const r = await (h as unknown as { exec(n: string, a: unknown): Promise<{ ok: boolean; result: { text: string } }> }).exec("logins", { action: "sign_in", site: "bbc.co.uk" });
      results.push(r.result.text);
      h.onDelta("done");
      return { text: "done" };
    };
    core.settings.patch({ ollamaHelpers: false, autonomy: "full" });
    const rpc = (method: string, params: unknown, c: Client) => (core.hub as unknown as { handlers: Map<string, (p: unknown, c: Client) => unknown> }).handlers.get(method)!(params, c);
    const desk: Client = { id: "c_desk", auth: "local", remote: false, tools: [], connectedAt: 1, alive: true, ws: {} as never, device: { id: "desktop", name: "desktop", kind: "desktop", appVersion: "1.15.0" } };
    const phone: Client = { id: "c_phone", auth: "device", remote: true, tools: [], connectedAt: 1, alive: true, ws: {} as never, device: { id: "phone1", name: "Pixel", kind: "android", appVersion: "1.15.0" } };
    try {
      const a = (await rpc("chat.send", { text: "sign me in to the BBC", provider: "claude", model: "claude-opus-5-5" }, desk)) as { conversationId: string };
      for (let i = 0; i < 150 && !confirms.length; i++) await new Promise((r) => setTimeout(r, 20));
      assert.equal(confirms.length, 1, "asked, though autonomy is full and Opus is answering");
      assert.equal(confirms[0]!.title, "Sign in to bbc.co.uk as c…@… with Proton Pass?");
      assert.equal(confirms[0]!.risk, "dangerous");
      assert.ok(!JSON.stringify(confirms[0]).includes(PW));
      rpc("confirm.respond", { confirmId: confirms[0]!.confirmId, approved: false, remember: true }, desk);
      await core.chat.turnDone(a.conversationId);
      assert.equal(core.confirm.isGranted("logins"), false, "never remembered");
      const recent = (await rpc("vault.recent", {}, phone)) as { outcome: string; approvedBy: string; site: string }[];
      assert.deepEqual(recent.map((r) => [r.site, r.outcome, r.approvedBy]), [["bbc.co.uk", "declined", "On this PC"]]);
      assert.ok(!f.calls().some((c) => c.args[1] === "view" && c.args.includes("--output")), "a declined sign-in never reads the password");

      // The phone sees the setup; only the desktop (or a trusted paired PC) changes the list.
      const st = (await rpc("vault.status", {}, phone)) as { state: string };
      assert.equal(st.state, "ready");
      await assert.rejects(async () => rpc("vault.setSites", { sites: ["bbc.co.uk"] }, phone), /Only the desktop app/);
      await rpc("settings.set", { patch: { vault: { alwaysOk: [{ site: "bbc.co.uk" }] } } }, phone);
      assert.deepEqual(core.settings.get().vault?.alwaysOk, [], "a phone's settings patch drops the vault");
      await rpc("vault.setSites", { sites: ["bbc.co.uk"] }, desk);
      assert.deepEqual(core.settings.get().vault?.alwaysOk, [{ site: "bbc.co.uk" }]);
      // The model has no way to add to it: jarvis_settings doesn't know the vault.
      const js = core.registry.get("jarvis_settings")!;
      assert.ok(!JSON.stringify(js.parameters).match(/vault|password|always/i));
      for (const m of ["vault.install", "vault.signIn", "vault.unlock"]) await assert.rejects(async () => rpc(m, {}, phone), /Only the desktop app/);
    } finally {
      core.timers.dispose();
      core.chat.cancelAll();
      core.confirm.cancelAll();
      core.fileIndex.stop();
      core.db.close();
    }
  });
});

test("settings: the vault section is sanitized, kept from phones, and changeable by a trusted paired PC", () => {
  assert.deepEqual(sanitizeVault(undefined), { vaultName: "Argus", alwaysOk: [], autoLockHours: 0 });
  assert.deepEqual(sanitizeVault({ vaultName: "  Work   logins ", alwaysOk: ["https://Mail.Google.com/x", { site: "x.github.io", account: " me@x.io " }], autoLockHours: 999 }), {
    vaultName: "Work logins",
    alwaysOk: [{ site: "google.com" }, { site: "x.github.io", account: "me@x.io" }],
    autoLockHours: 168,
  });
  assert.equal(sanitizeVault({ vaultName: "", autoLockHours: -3 }).autoLockHours, 0);
  assert.equal(sanitizeSettings({ ...defaultSettings(), vault: { vaultName: 5 } } as never).vault?.vaultName, "Argus");
  assert.deepEqual(phoneSettingsPatch({ vault: { alwaysOk: [{ site: "evil.io" }] }, units: "imperial" }), { units: "imperial" });
  const cur = { ...defaultSettings(), trustPcs: true };
  assert.deepEqual(pcSettingsPatch({ vault: { autoLockHours: 4 } }, cur), { vault: { autoLockHours: 4 } });
  assert.throws(() => pcSettingsPatch({ vault: { autoLockHours: 4 } }, { ...cur, trustPcs: false }), /Only the desktop app/);
});

test("lock, auto-lock, and the console windows", async () => {
  const f = fake({ state: "ready", account: "owner@example.com", vaults: VAULTS });
  await withEnv(f.env, async () => {
    const s = service(f);
    assert.equal((await s.v.status(true)).state, "ready");
    // No lock code: Lock signs Proton Pass out on this PC.
    assert.equal((await s.v.lock()).state, "signed-out");
    assert.ok(f.calls().some((c) => c.args.join(" ") === "logout"));
    // With a lock code: the CLI's own lock.
    f.write({ state: "ready", lock: true, vaults: VAULTS });
    assert.equal((await s.v.status(true)).sessionLock, true);
    assert.equal((await s.v.lock()).state, "locked");

    // Auto-lock after N idle hours.
    f.write({ state: "ready", vaults: VAULTS });
    s.setSettings({ vault: { vaultName: "Argus", alwaysOk: [], autoLockHours: 2 } });
    assert.equal((await s.v.status(true)).state, "ready");
    assert.equal(await s.v.autoLock(), false);
    s.advance(2 * 3_600_000 + 1);
    assert.equal(await s.v.autoLock(), true);
    assert.equal((f.read() as { state: string }).state, "signed-out");

    // Sign in: a console window (one at a time), and a keyring problem is cleared first.
    f.write({ state: "keyring", vaults: VAULTS });
    assert.equal((await s.v.status(true)).state, "keyring");
    await s.v.signInConsole();
    assert.ok(f.calls().some((c) => c.args.join(" ") === "logout --force"));
    assert.deepEqual(s.consoles, ["signIn cli"]);
    assert.equal((await s.v.status()).console, "signIn");
    await assert.rejects(s.v.install(), /already open/);
    s.closeConsole();
    assert.equal((await s.v.status()).console, null);
    await s.v.install();
    assert.deepEqual(s.consoles, ["signIn cli", "install cli"]);
  });
  // What the windows run: Proton's installer from proton.me, and pass-cli's own login; nothing typed by Argus.
  const install = consoleScript("install", []);
  assert.match(install, /https:\/\/proton\.me\/download\/pass-cli\/install\.ps1/);
  const signIn = consoleScript("signIn", ["C:\\Users\\o'brien\\pass-cli.exe"]);
  assert.match(signIn, /& 'C:\\Users\\o''brien\\pass-cli\.exe' login/);
  assert.ok(!/PROTON_PASS_PASSWORD|--password/i.test(signIn), "no password is passed in");
  assert.match(consoleScript("unlock", ["pass-cli.exe"]), /'pass-cli\.exe' session unlock/);
});
