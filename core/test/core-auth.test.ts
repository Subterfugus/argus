import { test } from "node:test";
import assert from "node:assert/strict";
import { AuthStore, generatePairCode, loadOrCreateLocalToken, normalizePairCode, PAIR_ALPHABET, PAIR_TTL_MS } from "../src/auth.ts";
import { Db } from "../src/db.ts";
import { certFingerprint, loadOrCreateTls } from "../src/tls.ts";
import { createLogger } from "../src/util/log.ts";
import { tempDir } from "./tmp-dirs.ts";

const phone = { id: "dev-1", name: "Casey's S24", kind: "android" as const, appVersion: "1.0" };

test("pair codes use the unambiguous alphabet", () => {
  for (let i = 0; i < 200; i++) {
    const c = generatePairCode();
    assert.equal(c.length, 6);
    for (const ch of c) assert.ok(PAIR_ALPHABET.includes(ch), ch);
  }
  assert.equal(normalizePairCode(" ab-c 2d3 "), "ABC2D3");
});

test("local token persists and is accepted only on loopback", () => {
  const dir = tempDir("jv-auth-");
  const t1 = loadOrCreateLocalToken(dir);
  const t2 = loadOrCreateLocalToken(dir);
  assert.equal(t1, t2);
  assert.ok(t1.length >= 64);
  const db = new Db(":memory:");
  const auth = new AuthStore(db, t1);
  assert.deepEqual(auth.verify(t1, { allowLocal: true }), { kind: "local" });
  assert.equal(auth.verify(t1, { allowLocal: false }), null, "local token never works on the remote listener");
  assert.equal(auth.verify("nope", { allowLocal: true }), null);
  assert.equal(auth.verify("", { allowLocal: true }), null);
  db.close();
});

test("pairing: one-time code → long-lived token; revoke", () => {
  const db = new Db(":memory:");
  const auth = new AuthStore(db, "x".repeat(64));
  const { code } = auth.createPairCode();
  const { token } = auth.pair(code.toLowerCase(), phone);
  assert.ok(token.length > 30);
  assert.deepEqual(auth.verify(token, { allowLocal: false }), { kind: "device", deviceId: "dev-1" });
  assert.equal(auth.pairedKind("dev-1"), "android", "what it was paired as (a paired PC can't connect as a phone)");
  assert.equal(auth.pairedKind("nobody"), undefined);
  assert.throws(() => auth.pair(code, phone), /Invalid or expired/, "codes are single use");
  // token is stored hashed
  const row = db.get<{ token_hash: string }>("SELECT token_hash FROM devices WHERE id = 'dev-1'")!;
  assert.notEqual(row.token_hash, token);
  assert.equal(auth.listDevices(() => true)[0].name, "Casey's S24");
  // re-pairing the same device replaces its token
  const { token: t2 } = auth.pair(auth.createPairCode().code, phone);
  assert.equal(auth.verify(token, { allowLocal: false }), null);
  assert.ok(auth.verify(t2, { allowLocal: false }));
  assert.ok(auth.revoke("dev-1"));
  assert.equal(auth.verify(t2, { allowLocal: false }), null);
  db.close();
});

test("pairing: expiry and brute-force lockout", () => {
  let now = 1_000_000;
  const db = new Db(":memory:");
  const auth = new AuthStore(db, "x".repeat(64), () => now);
  const { code } = auth.createPairCode();
  now += PAIR_TTL_MS + 1;
  assert.throws(() => auth.pair(code, phone), /Invalid or expired/);
  const fresh = auth.createPairCode().code;
  // An attacker's wrong guesses lock out only the attacker's source…
  for (let i = 0; i < 5; i++) assert.throws(() => auth.pair("ZZZZZZ", phone, "10.0.0.66"), /Invalid/);
  assert.throws(() => auth.pair(fresh, phone, "10.0.0.66"), /Too many attempts/);
  // …and never invalidate the owner's valid code from another source.
  assert.ok(auth.pair(fresh, phone, "100.64.0.40").token);
  now += 5 * 60_000 + 1;
  assert.throws(() => auth.pair("ZZZZZZ", phone, "10.0.0.66"), /Invalid/, "lock expires");
  // Many-source guessing slows everyone down (one miss locks a source) but never refuses a correct code: a
  // stranger on the network can't stop the owner pairing (before 1.8.2 it locked pairing for everyone, and
  // relocked on every later miss).
  const owner = auth.createPairCode().code;
  for (let i = 0; i < 40; i++) assert.throws(() => auth.pair("ZZZZZZ", phone, `10.1.0.${i}`), /Invalid/);
  assert.throws(() => auth.pair("ZZZZZZ", phone, "10.2.0.1"), /Invalid/);
  assert.throws(() => auth.pair("ZZZZZZ", phone, "10.2.0.1"), /Too many attempts/, "one miss is enough to lock a source now");
  for (let i = 0; i < 20; i++) assert.throws(() => auth.pair("ZZZZZZ", phone, `10.3.0.${i}`), /Invalid/);
  assert.ok(auth.pair(owner, phone, "100.64.0.40").token, "the owner's code still pairs, without a fresh QR");
  db.close();
});

test("pairing: a flood of sources can't grow memory without bound", () => {
  const now = 1_000_000;
  const db = new Db(":memory:");
  const auth = new AuthStore(db, "x".repeat(64), () => now);
  auth.createPairCode();
  for (let i = 0; i < 12_000; i++) assert.throws(() => auth.pair("ZZZZZZ", phone, `src-${i}`));
  const a = auth as unknown as { bySource: Map<string, unknown>; globalFailures: number[] };
  assert.ok(a.bySource.size <= 10_000, `sources ${a.bySource.size}`);
  assert.ok(a.globalFailures.length <= 1000, `failures ${a.globalFailures.length}`);
  db.close();
});

test("tls identity: stable fingerprint, hex lowercase without colons", async () => {
  const dir = tempDir("jv-tls-");
  const log = createLogger("test");
  const a = await loadOrCreateTls(dir, log);
  const b = await loadOrCreateTls(dir, log);
  assert.match(a.fingerprint, /^[0-9a-f]{64}$/);
  assert.equal(a.fingerprint, b.fingerprint);
  assert.equal(certFingerprint(a.cert), a.fingerprint);
});
