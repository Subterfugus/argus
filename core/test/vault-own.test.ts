/**
 * Logins saved in Argus itself (src/vault/own.ts, totp.ts) and the offers to save one: the file never holds a plain
 * secret, a login can't be pointed at another site by editing it, and the logins tool works with no Proton Pass at all.
 * Fills in a real browser are in vault-fill-real.test.ts.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { Settings } from "@jarvis/protocol";
import type { BrowserSession } from "../src/browser/session.ts";
import { Db } from "../src/db.ts";
import { defaultSettings } from "../src/settings.ts";
import type { ToolContext } from "../src/tools/types.ts";
import { psw } from "../src/util/psworker.ts";
import type { Logger } from "../src/util/log.ts";
import { PassCli, VaultService } from "../src/vault/index.ts";
import { dpapi, OwnLogins, savedUrl, type KeyWrapper } from "../src/vault/own.ts";
import { parseTotp, totpCode } from "../src/vault/totp.ts";
import { tempDir } from "./tmp-dirs.ts";

const PW = "made-up-Pa55 \"word\"";
const KEY = "JBSWY3DPEHPK3PXP";

function capture(into: string[] = []): Logger {
  const rec = (msg: string, data?: Record<string, unknown>) => void into.push(`${msg} ${data ? JSON.stringify(data) : ""}`);
  const l: Logger = { debug: rec, info: rec, warn: rec, error: rec, child: () => l };
  return l;
}
/** Stands in for Windows: the "wrapped" key is only a name for it. */
function wrapper(): KeyWrapper {
  const keys = new Map<string, Buffer>();
  return {
    create: async () => {
      const key = randomBytes(32);
      const wrapped = `w${keys.size}`;
      keys.set(wrapped, key);
      return { key, wrapped };
    },
    unwrap: async (w) => keys.get(w) ?? Promise.reject(new Error("another account's key")),
  };
}
const files = (dir: string) => fs.readdirSync(dir).map((f) => fs.readFileSync(path.join(dir, f), "utf8")).join("\n");

test("own logins: saved encrypted, read back after a restart, changed in place, removed for good", async () => {
  const dir = tempDir("jarvis-own-");
  const wrap = wrapper();
  const logged: string[] = [];
  const a = new OwnLogins({ dir, log: capture(logged), wrap });
  assert.deepEqual(a.list(), []);
  const gh = await a.save({ url: "github.com/login?next=/x#y", username: " sam-dev ", password: PW, totp: KEY });
  await a.save({ url: "https://www.example.co.uk/", username: "sam@example.com", password: "second" });
  assert.deepEqual(a.list().map((l) => [l.sites[0], l.urls[0], l.username, l.hasTotp]), [
    ["example.co.uk", "https://www.example.co.uk", "sam@example.com", false],
    ["github.com", "https://github.com/login", "sam-dev", true],
  ]);
  for (const s of [PW, JSON.stringify(PW).slice(1, -1), KEY, "second"]) assert.ok(!files(dir).includes(s) && !files(dir).includes(Buffer.from(s).toString("base64")), "no plain secret on disk");

  // A new core on the same file.
  const b = new OwnLogins({ dir, log: capture(logged), wrap });
  let v = await b.view(gh.id);
  assert.equal(v.password, PW);
  assert.match(v.totp(), /^\d{6}$/);
  v.wipe();
  assert.equal(v.password, "");
  assert.throws(() => v.totp());

  // Left out = kept; the same site and username again = the same login; "" removes the code key.
  await b.save({ id: gh.id, url: "https://github.com/login", username: "sam-dev2" });
  v = await b.view(gh.id);
  assert.deepEqual([v.username, v.password, v.hasTotp], ["sam-dev2", PW, true]);
  const again = await b.save({ url: "https://gist.github.com", username: "SAM-DEV2", password: "newer", totp: "" });
  assert.equal(again.id, gh.id);
  v = await b.view(gh.id);
  assert.deepEqual([v.password, v.hasTotp, b.list().length], ["newer", false, 2]);
  assert.equal(await b.same(gh.id, "newer"), true);
  assert.equal(await b.same(gh.id, PW), false);

  assert.equal(b.remove(gh.id), true);
  assert.equal(b.remove(gh.id), false);
  assert.ok(!files(dir).includes(gh.id), "not in the .bak either");
  await assert.rejects(b.view(gh.id), /was removed/);
  assert.ok(!logged.join("\n").includes(PW));
});

test("own logins: what can't be saved is said plainly, and nothing is stored", async () => {
  const dir = tempDir("jarvis-own-");
  const o = new OwnLogins({ dir, log: capture(), wrap: wrapper() });
  await assert.rejects(o.save({ url: "nonsense", username: "a", password: "b" }), /isn't a website address/);
  await assert.rejects(o.save({ url: "example.com", username: " ", password: "b" }), /Add the username/);
  await assert.rejects(o.save({ url: "example.com", username: "a" }), /Add the password/);
  await assert.rejects(o.save({ url: "example.com", username: "a", password: "b", totp: "12 34" }), /one-time code key/);
  assert.deepEqual(o.list(), []);
  for (const bad of ["https://sam:pw@example.com", "co.uk", ""]) assert.equal(savedUrl(bad), null, bad);
});

test("own logins: editing the file to point a login at another site gives no password", async () => {
  const dir = tempDir("jarvis-own-");
  const wrap = wrapper();
  const { id } = await new OwnLogins({ dir, log: capture(), wrap }).save({ url: "github.com", username: "sam", password: PW });
  const file = path.join(dir, "logins.json");
  const good = fs.readFileSync(file, "utf8");
  for (const [from, to] of [["github.com", "evil.io"], ['"sam"', '"eve"']] as const) {
    fs.writeFileSync(file, good.replaceAll(from, to));
    await assert.rejects(new OwnLogins({ dir, log: capture(), wrap }).view(id), /Windows can't open these saved logins/);
  }
  // Copied to another PC or Windows account: the key doesn't open.
  fs.writeFileSync(file, good);
  await assert.rejects(new OwnLogins({ dir, log: capture(), wrap: wrapper() }).view(id), /another Windows account/);
});

test("own logins: a damaged file falls back to the copy before it, and is never written over when both are bad", async () => {
  const dir = tempDir("jarvis-own-");
  const wrap = wrapper();
  const o = new OwnLogins({ dir, log: capture(), wrap });
  const { id } = await o.save({ url: "github.com", username: "sam", password: PW });
  await o.save({ url: "example.com", username: "sam", password: "x" });
  const file = path.join(dir, "logins.json");
  fs.writeFileSync(file, "{ half a fi");
  const back = new OwnLogins({ dir, log: capture(), wrap });
  assert.deepEqual(back.list().map((l) => l.id), [id]);
  await back.save({ url: "example.org", username: "sam", password: "y" });
  assert.equal(new OwnLogins({ dir, log: capture(), wrap }).list().length, 2);

  fs.writeFileSync(file, "bad");
  fs.writeFileSync(`${file}.bak`, "bad");
  const lost = new OwnLogins({ dir, log: capture(), wrap });
  assert.throws(() => lost.list(), /damaged/);
  await assert.rejects(lost.save({ url: "example.com", username: "a", password: "b" }), /damaged/);
  assert.equal(fs.readFileSync(file, "utf8"), "bad");
});

test("Windows wraps the key and opens it again (real DPAPI)", { skip: process.platform === "win32" ? false : "Windows only" }, async () => {
  try {
    const { key, wrapped } = await dpapi.create();
    assert.equal(key.length, 32);
    assert.ok(!wrapped.includes(key.toString("base64").slice(0, 20)));
    assert.ok((await dpapi.unwrap(wrapped)).equals(key));
    await assert.rejects(dpapi.unwrap("'); calc; ('"), /not a wrapped key/);
  } finally {
    psw.dispose();
  }
});

test("one-time codes: RFC 6238's own vectors, a key as sites print it, and an otpauth link", () => {
  const b32 = (s: string) => {
    let bits = "";
    for (const c of Buffer.from(s)) bits += c.toString(2).padStart(8, "0");
    return (bits.match(/.{1,5}/g) ?? []).map((x) => "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567"[parseInt(x.padEnd(5, "0"), 2)]).join("");
  };
  const seed = { SHA1: "12345678901234567890", SHA256: "12345678901234567890123456789012", SHA512: "1234567890123456789012345678901234567890123456789012345678901234" };
  for (const [at, alg, code] of [
    [59, "SHA1", "94287082"],
    [59, "SHA256", "46119246"],
    [59, "SHA512", "90693936"],
    [1111111109, "SHA1", "07081804"],
    [20000000000, "SHA1", "65353130"],
    [20000000000, "SHA512", "47863826"],
  ] as const)
    assert.equal(totpCode(parseTotp(`otpauth://totp/x?secret=${b32(seed[alg])}&digits=8&algorithm=${alg}`)!, at * 1000), code);
  assert.equal(totpCode(parseTotp("gezd gnbv gy3t qojq gezd gnbv gy3t qojq")!, 59_000), "287082");
  for (const bad of ["", "123456", "otpauth://hotp/x?secret=JBSWY3DPEHPK3PXP", "otpauth://totp/x?secret=1", "otpauth://totp/x?secret=JBSWY3DPEHPK3PXP&digits=99"]) assert.equal(parseTotp(bad), null, bad);
});

// ───────────── the service, with no Proton Pass on the PC ─────────────

function service() {
  const dir = tempDir("jarvis-own-svc-");
  const logged: string[] = [];
  let settings: Settings = { ...defaultSettings(), vault: { vaultName: "Argus", alwaysOk: [], autoLockHours: 0 } };
  let now = 1_000_000;
  const db = new Db(":memory:");
  const v = new VaultService({
    log: capture(logged),
    db,
    dataDir: dir,
    keyWrapper: wrapper(),
    settings: () => settings,
    patchSettings: (p) => (settings = { ...settings, ...p } as Settings),
    session: () => ({ tabs: async () => [] }) as unknown as BrowserSession,
    satellite: () => false,
    cli: new PassCli({ log: capture(logged), command: null }),
    console: () => assert.fail("no console window"),
    now: () => now,
  });
  const ctx = { conversationId: "c1", callId: "x", signal: new AbortController().signal, log: capture(logged), dataDir: dir, settings: () => settings, voice: false, services: null } as unknown as ToolContext;
  return { v, dir, logged, ctx, db, settings: () => settings, advance: (ms: number) => (now += ms) };
}

test("logins tool with no Proton Pass: finds Argus's own logins, asks every time, and names no secret", async () => {
  const s = service();
  await s.v.saveOwn({ url: "github.com/login", username: "sam@example.com", password: PW, totp: KEY });
  const tool = s.v.tool();
  const found = String(await tool.run({ action: "find" }, s.ctx));
  assert.match(found, /github\.com/);
  assert.match(found, /sam@example\.com/);
  const args = { action: "sign_in" as const, site: "github" };
  assert.deepEqual(await tool.check!(args, s.ctx), { risk: "dangerous", always: true });
  const card = await tool.prepare!(args, s.ctx);
  assert.equal(card!.title, "Sign in to github.com as s…@… with your saved login?");
  await assert.rejects(async () => tool.prepare!({ action: "sign_in", site: "example.com" }, s.ctx), /no saved login for example\.com/);
  for (const t of [found, JSON.stringify(card), JSON.stringify(s.v.ownList()), s.logged.join("\n")]) assert.ok(!t.includes(PW) && !t.includes(KEY));

  // Always OK for this account goes when the login does.
  s.v.setSites([{ site: "github.com", account: "sam@example.com" }]);
  assert.equal(await tool.check!(args, s.ctx), undefined);
  s.v.removeOwn(s.v.ownList()[0]!.id);
  assert.deepEqual(s.settings().vault!.alwaysOk, []);
  s.db.close();
});

test("offers: a new sign-in is offered once and saved on yes; a saved one isn't; a changed password is an update", async () => {
  const s = service();
  const url = "https://github.com/session?x=1";
  const o = (await s.v.typed({ url, username: "sam", password: PW }))!;
  assert.deepEqual({ ...o, id: "" }, { id: "", site: "github.com", username: "sam", changed: false });
  assert.deepEqual(s.v.ownList(), [], "nothing is saved before the yes");
  await s.v.answerTyped(o.id, "save");
  assert.deepEqual(s.v.ownList().map((l) => [l.site, l.username]), [["github.com", "sam"]]);
  assert.equal(await s.v.typed({ url, username: "Sam", password: PW }), null, "already saved");
  assert.equal(await s.v.typed({ url, password: PW }), null, "already saved, the page didn't say who");

  const up = (await s.v.typed({ url, username: "sam", password: "changed" }))!;
  assert.equal(up.changed, true);
  await s.v.answerTyped(up.id, "save");
  assert.equal(s.v.ownList().length, 1);
  assert.equal(await s.v.typed({ url, username: "sam", password: "changed" }), null);
  assert.deepEqual(s.v.forPage("https://gist.github.com/x").map((l) => l.username), ["sam"]);
  assert.deepEqual(s.v.forPage("https://github.com.evil.io/"), []);
  assert.deepEqual(s.v.forPage("http://github.com/"), []);
  assert.ok(!s.logged.join("\n").includes(PW));
  s.db.close();
});

test("offers: username on the page before, a page with none, no, never, http, and one left unanswered", async () => {
  const s = service();
  // Two steps: the first says who, the second has the password.
  assert.equal(await s.v.typed({ url: "https://accounts.example.com/id", username: "sam@example.com" }), null);
  assert.equal((await s.v.typed({ url: "https://login.example.com/pw", password: "p1" }))!.username, "sam@example.com");
  // That name isn't kept for another site, or for next time.
  const blank = (await s.v.typed({ url: "https://example.org/pw", password: "p2" }))!;
  assert.equal(blank.username, "");
  await assert.rejects(s.v.answerTyped(blank.id, "save"), /Add the username/);
  await s.v.answerTyped(blank.id, "save", "casey");
  assert.deepEqual(s.v.ownList().map((l) => [l.site, l.username]), [["example.org", "casey"]]);

  const no = (await s.v.typed({ url: "https://example.net", username: "a", password: "p" }))!;
  await s.v.answerTyped(no.id, "no");
  await assert.rejects(s.v.answerTyped(no.id, "save"), /isn't waiting any more/);
  const never = (await s.v.typed({ url: "https://example.net", username: "a", password: "p" }))!;
  await s.v.answerTyped(never.id, "never");
  assert.equal(await s.v.typed({ url: "https://www.example.net", username: "b", password: "q" }), null);
  assert.equal(await s.v.typed({ url: "http://example.com", username: "a", password: "p" }), null);
  assert.equal(s.v.ownList().length, 1);
  s.db.close();
});
